import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { eq, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../../src/lib/server/db/schema';
import {
	connectionProfiles,
	pendingObjectDeletions,
	sceneAudioChunks,
	scenes,
	speechUsage,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import {
	ObjectNotFoundError,
	sweepDeletedObjects,
	type AssetObjectStore
} from '../../src/lib/server/assets';
import { encryptSecret } from '../../src/lib/server/crypto';
import { deleteProfile, setUseProfile } from '../../src/lib/server/connection-profiles';
import { saveEgressPolicy } from '../../src/lib/server/llm/egress';
import { listenToChunk } from '../../src/lib/server/tts/listen';
import {
	keepWhole,
	saveChunk as saveChunkDirect,
	savedChunkHashes,
	type SpeechAudioStore
} from '../../src/lib/server/tts/saved-audio';
import { writeSetting, clearSetting } from '../../src/lib/server/settings';
import { sweepUnusedSpeechAudio } from '../../src/lib/server/tts/audio-sweep';
import { destroyScene } from '../../src/lib/server/scene-lifecycle';
import { purgeStory } from '../../src/lib/server/story-delete';
import { purgeUniverse } from '../../src/lib/server/universe-lifecycle';
import { purgeAccount } from '../../src/lib/server/account-deletion';
import { savedAudioLimit, saveSavedAudioLimit } from '../../src/lib/server/settings';
import { speechChunkHash, speechChunks } from '../../src/lib/speech-text';
import { scopePick, setVoiceConfig, setVoiceKey } from './voice-profile';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { seedScene, seedStory, seedUser } from './seed';

// Saved speech audio: a chunk made once is played from the bucket after
// that, unused chunks are swept, and every deletion takes its audio along.
// The speech service is a fake server over HTTP, the bucket a map.

process.env.APP_SECRET = process.env.APP_SECRET || 'speech-saved-secret';

const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
const db = drizzle(pool, { schema }) as unknown as Database;

const MODEL = 'eleven_multilingual_v2';
const FORMAT = 'mp3_44100_64';
const BODY = 'The first paragraph.\n\nThe second paragraph.\n\nThird.';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
let server: Server;
let fakeEndpoint: string;
let handler: Handler;
let calls = 0;

const objects = new Map<string, Buffer>();
// Set to make every read from the bucket fail as an unreachable bucket would.
let bucketDown = false;
const store: AssetObjectStore = {
	async put(key, body) {
		objects.set(key, body);
	},
	async upload() {
		throw new Error('not used');
	},
	async get(key) {
		if (bucketDown) throw new Error('bucket unreachable');
		const body = objects.get(key);
		if (!body) throw new ObjectNotFoundError(key);
		return Readable.from([body]);
	},
	async remove(key) {
		objects.delete(key);
	}
};
const audio: SpeechAudioStore = { store, prefix: 'test-assets' };

let ownerId: string;
let strangerId: string;
let universeId: string;
let storyId: string;
let sceneId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
	server = createServer((req, res) => {
		req.resume();
		req.on('end', () => {
			calls += 1;
			handler(req, res);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	fakeEndpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

async function setVoice(userId: string, voice: string | null = 'voice-1') {
	await setVoiceConfig(db, userId, {
		provider: 'elevenlabs',
		endpoint: fakeEndpoint,
		apiKeyEnc: encryptSecret('sk-key'),
		...(voice ? { voice: { id: voice, name: voice } } : {})
	});
}

beforeEach(async () => {
	await pool.query(
		'truncate table scene_audio_chunks, pending_object_deletions, speech_usage, scenes, chapters, stories, universes, users cascade'
	);
	objects.clear();
	await saveSavedAudioLimit(db, null);
	bucketDown = false;
	await saveEgressPolicy(db, { policy: 'open', allowlist: [] });
	const owner = await seedUser(db, { email: 'saved@example.com', displayName: 'S' });
	ownerId = owner.id;
	const stranger = await seedUser(db, { email: 'saved2@example.com', displayName: 'S2' });
	strangerId = stranger.id;
	const [universe] = await db.insert(universes).values({ ownerId, name: 'U' }).returning();
	universeId = universe.id;
	const [story] = await db.insert(stories).values({ universeId, ownerId, title: 'S' }).returning();
	storyId = story.id;
	const scene = await seedScene(db, storyId, { globalPosition: 1, bodyMd: BODY });
	sceneId = scene.id;
	await setVoice(ownerId);
	calls = 0;
	handler = (_req, res) => {
		res.writeHead(200, {
			'content-type': 'audio/mpeg',
			'request-id': `req-${calls}`,
			'character-cost': '20'
		});
		res.end('AUDIO');
	};
});

afterAll(async () => {
	await pool.query(
		`delete from app_settings where key in ('llm-egress', 'saved_audio_limit', 'asset-storage-migration')`
	);
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	await pool.end();
});

const hashOf = (text: string, voice = 'voice-1') =>
	speechChunkHash(text, {
		provider: 'elevenlabs',
		server: fakeEndpoint,
		voice,
		model: MODEL,
		format: FORMAT
	});
const chunkHash = (index: number, body = BODY) =>
	hashOf(speechChunks(body, 10_000)[index]?.text ?? '');

function listen(
	chunk: number,
	opts: {
		user?: string;
		hash?: string;
		store?: SpeechAudioStore | null;
		signal?: AbortSignal;
		idleMs?: number;
	} = {}
) {
	return listenToChunk(
		db,
		{
			userId: opts.user ?? ownerId,
			sceneId,
			chunk: String(chunk),
			hash: opts.hash ?? chunkHash(chunk),
			previous: null,
			timeZone: 'UTC',
			signal: opts.signal
		},
		{ audio: opts.store === undefined ? audio : opts.store, idleMs: opts.idleMs }
	);
}

const savedRows = () => db.select().from(sceneAudioChunks);
const queuedKeys = async () =>
	(await db.select().from(pendingObjectDeletions)).map((row) => row.storageKey).sort();

// Listens to a chunk the first time and waits for it to be saved.
async function saveChunk(index: number) {
	const before = (await savedRows()).length;
	const res = await listen(index);
	expect(res.status).toBe(200);
	await res.arrayBuffer();
	await vi.waitFor(async () => expect((await savedRows()).length).toBe(before + 1));
}

async function ageChunks(days = 8) {
	await db
		.update(sceneAudioChunks)
		.set({ lastUsedAt: sql`now() - make_interval(days => ${days})` });
}

describe('saving speech audio', () => {
	it('saves a chunk that arrived whole, then plays it from the bucket with nothing spent', async () => {
		await saveChunk(1);
		const [row] = await savedRows();
		expect(row).toMatchObject({
			userId: ownerId,
			sceneId,
			hash: chunkHash(1),
			contentType: 'audio/mpeg',
			byteSize: 5,
			requestId: 'req-1',
			characters: 20
		});
		expect(objects.get(row.storageKey)?.toString()).toBe('AUDIO');
		expect(calls).toBe(1);
		expect(await db.select().from(speechUsage)).toHaveLength(1);

		const again = await listen(1);
		expect(again.status).toBe(200);
		expect(await again.text()).toBe('AUDIO');
		// The stored request id comes back, so the next chunk stays continuous.
		expect(again.headers.get('x-speech-request-id')).toBe('req-1');
		expect(again.headers.get('content-type')).toBe('audio/mpeg');
		expect(calls).toBe(1);
		expect(await db.select().from(speechUsage)).toHaveLength(1);
	});

	it('still checks access and the hash before playing saved audio', async () => {
		await saveChunk(0);
		await setVoice(strangerId);
		expect((await listen(0, { user: strangerId })).status).toBe(404);
		expect((await listen(0, { hash: hashOf('Something else.') })).status).toBe(409);
		expect(calls).toBe(1);
	});

	it('makes the chunk again once its paragraph is edited', async () => {
		await saveChunk(0);
		const edited = 'The first paragraph, edited.\n\nThe second paragraph.\n\nThird.';
		await db.update(scenes).set({ bodyMd: edited }).where(eq(scenes.id, sceneId));
		expect((await listen(0)).status).toBe(409);
		const res = await listen(0, { hash: chunkHash(0, edited) });
		expect(res.status).toBe(200);
		await res.text();
		expect(calls).toBe(2);
	});

	it('saves nothing without a bucket and asks the service every time', async () => {
		for (let i = 0; i < 2; i++) {
			const res = await listen(0, { store: null });
			expect(await res.text()).toBe('AUDIO');
		}
		expect(calls).toBe(2);
		expect(await savedRows()).toHaveLength(0);
	});

	it('does not save a reply the service cut off partway', async () => {
		handler = (_req, res) => {
			res.writeHead(200, { 'content-type': 'audio/mpeg', 'request-id': 'req-x' });
			res.write('PART');
			setTimeout(() => res.destroy(), 20);
		};
		const res = await listen(0);
		await expect(res.text()).rejects.toThrow();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(await savedRows()).toHaveLength(0);
		expect(objects.size).toBe(0);
	});

	it('makes a chunk again when its saved object is missing', async () => {
		await saveChunk(0);
		objects.clear();
		const res = await listen(0);
		expect(await res.text()).toBe('AUDIO');
		expect(calls).toBe(2);
		await vi.waitFor(async () => expect(await savedRows()).toHaveLength(1));
		expect(objects.size).toBe(1);
	});

	it('plays saved audio when the key can no longer be read, and asks for it only on a miss', async () => {
		await saveChunk(0);
		// As after APP_SECRET changed: the stored key no longer decrypts.
		await setVoiceKey(db, ownerId, 'not-a-sealed-key');
		const saved = await listen(0);
		expect(saved.status).toBe(200);
		expect(await saved.text()).toBe('AUDIO');
		const missed = await listen(1);
		expect(missed.status).toBe(400);
		expect(((await missed.json()) as { kind: string }).kind).toBe('key');
		expect(calls).toBe(1);
	});

	it('plays saved audio once the key is removed, and refuses a miss', async () => {
		await saveChunk(0);
		await setVoiceKey(db, ownerId, null);
		const saved = await listen(0);
		expect(saved.status).toBe(200);
		expect(await saved.text()).toBe('AUDIO');
		const missed = await listen(1);
		expect(missed.status).toBe(400);
		expect(((await missed.json()) as { kind: string }).kind).toBe('no-service');
		expect(calls).toBe(1);
	});

	it('names which chunks are saved, for a cost estimate', async () => {
		await saveChunk(0);
		const saved = await savedChunkHashes(db, sceneId, [chunkHash(0), chunkHash(1)]);
		expect([...saved]).toEqual([chunkHash(0)]);
	});
});

describe('saved audio edge cases', () => {
	const toSave = (bytes: string) => ({
		userId: ownerId,
		sceneId,
		hash: chunkHash(0),
		voiceKey: 'v',
		contentType: 'audio/mpeg',
		requestId: null,
		characters: 1,
		bytes: Buffer.from(bytes)
	});

	it('does not pass on a request id older than two hours', async () => {
		await saveChunk(0);
		await db.update(sceneAudioChunks).set({ createdAt: sql`now() - interval '3 hours'` });
		const res = await listen(0);
		expect(res.headers.get('x-speech-request-id')).toBeNull();
		expect(await res.text()).toBe('AUDIO');
		expect(calls).toBe(1);
	});

	it('makes the chunk without saving when the bucket fails to answer, keeping the row', async () => {
		await saveChunk(0);
		bucketDown = true;
		const res = await listen(0);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe('AUDIO');
		expect(calls).toBe(2);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(await savedRows()).toHaveLength(1);
		expect(objects.size).toBe(1);
	});

	it('keeps the row of a missing object while a bucket migration runs', async () => {
		await saveChunk(0);
		objects.clear();
		await writeSetting(db, 'asset-storage-migration', {
			endpoint: '',
			region: 'auto',
			bucket: 'old',
			prefix: 'p',
			accessKeyId: 'a',
			secretAccessKeyEnc: encryptSecret('s')
		});
		try {
			const res = await listen(0);
			expect(await res.text()).toBe('AUDIO');
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(await savedRows()).toHaveLength(1);
			expect(objects.size).toBe(0);
		} finally {
			await clearSetting(db, 'asset-storage-migration');
		}
	});

	it('keeps one object when the same chunk is saved twice at once', async () => {
		const results = await Promise.all([
			saveChunkDirect(db, audio, toSave('ONE')),
			saveChunkDirect(db, audio, toSave('TWO'))
		]);
		expect(results.sort()).toEqual([false, true]);
		const rows = await savedRows();
		expect(rows).toHaveLength(1);
		expect([...objects.keys()]).toEqual([rows[0].storageKey]);
	});

	it('removes the object again when the scene was deleted meanwhile', async () => {
		await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, sceneId));
		await destroyScene(db, ownerId, sceneId);
		await expect(saveChunkDirect(db, audio, toSave('X'))).rejects.toThrow();
		expect(objects.size).toBe(0);
	});

	it('queues the object for the sweep until its row is in', async () => {
		const queuedAtPut: string[][] = [];
		const watching: SpeechAudioStore = {
			prefix: audio.prefix,
			store: {
				...store,
				async put(key, body, type) {
					queuedAtPut.push(await queuedKeys());
					await store.put(key, body, type);
				}
			}
		};
		expect(await saveChunkDirect(db, watching, toSave('X'))).toBe(true);
		const [row] = await savedRows();
		// Queued while only the object existed, so a crash then leaves it to the sweep.
		expect(queuedAtPut).toEqual([[row.storageKey]]);
		expect(await queuedKeys()).toEqual([]);
	});

	it('reads a reply to the end and saves it after the listener went away', async () => {
		let finish!: () => void;
		handler = (_req, res) => {
			res.writeHead(200, { 'content-type': 'audio/mpeg', 'request-id': 'r' });
			res.write('PART');
			finish = () => res.end('REST');
		};
		const controller = new AbortController();
		const res = await listen(0, { signal: controller.signal });
		const reader = res.body!.getReader();
		await reader.read();
		controller.abort();
		await reader.cancel();
		finish();
		await vi.waitFor(async () => expect(await savedRows()).toHaveLength(1));
		expect([...objects.values()].map(String)).toEqual(['PARTREST']);
		// Paid once: played from the bucket next time, nothing sent.
		const again = await listen(0);
		expect(await again.text()).toBe('PARTREST');
		expect(calls).toBe(1);
	});

	it('saves a reply when the listener goes away while the usage is settled', async () => {
		const controller = new AbortController();
		handler = (_req, res) => {
			res.writeHead(200, { 'content-type': 'audio/mpeg', 'request-id': 'r' });
			res.write('PART');
			setTimeout(() => controller.abort(), 100);
			setTimeout(() => res.end('REST'), 500);
		};
		// Settling takes a while, so the listener leaves during it.
		await pool.query(`create function test_slow_settle() returns trigger language plpgsql as $$
			begin perform pg_sleep(0.3); return new; end $$`);
		await pool.query(`create trigger test_slow_settle before update on speech_usage
			for each row execute function test_slow_settle()`);
		try {
			const res = await listen(0, { signal: controller.signal });
			await res.body!.cancel();
			await vi.waitFor(async () => expect(await savedRows()).toHaveLength(1), { timeout: 3000 });
			expect([...objects.values()].map(String)).toEqual(['PARTREST']);
			expect(calls).toBe(1);
		} finally {
			await pool.query('drop trigger if exists test_slow_settle on speech_usage');
			await pool.query('drop function if exists test_slow_settle()');
		}
	});

	it('closes the request when the listener goes away before any reply', async () => {
		let closed = false;
		const controller = new AbortController();
		handler = (req) => {
			req.socket.on('close', () => (closed = true));
			controller.abort();
		};
		const res = await listen(0, { signal: controller.signal });
		expect(res.status).toBe(499);
		await vi.waitFor(() => expect(closed).toBe(true));
		expect(await savedRows()).toHaveLength(0);
	});

	it('gives up a reply read after the listener went away once it goes silent', async () => {
		let closed = false;
		handler = (_req, res) => {
			res.writeHead(200, { 'content-type': 'audio/mpeg', 'request-id': 'r' });
			res.write('PART');
			res.on('close', () => (closed = true));
		};
		const res = await listen(0, { idleMs: 50 });
		const reader = res.body!.getReader();
		await reader.read();
		await reader.cancel();
		await vi.waitFor(() => expect(closed).toBe(true));
		expect(await savedRows()).toHaveLength(0);
		expect(objects.size).toBe(0);
		// The service answered, so the request stays counted against the cap.
		const [row] = await db.select().from(speechUsage);
		expect(row.requestId).toBe('r');
	});

	it('passes a stream over the size limit through without keeping it', async () => {
		const whole: Buffer[] = [];
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([1, 2, 3]));
				controller.enqueue(new Uint8Array([4, 5, 6]));
				controller.close();
			}
		});
		const keep = (stream: ReadableStream<Uint8Array>) =>
			keepWhole(stream, {
				maxBytes: 4,
				idleMs: 1000,
				onWhole: (b) => whole.push(b),
				stopUpstream: () => {}
			});
		const out = await new Response(keep(source)).arrayBuffer();
		expect(out.byteLength).toBe(6);
		expect(whole).toEqual([]);
		const small = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([1, 2]));
				controller.close();
			}
		});
		await new Response(keep(small)).arrayBuffer();
		expect(whole).toEqual([Buffer.from([1, 2])]);
	});

	it('hands a reply on once, never as an empty chunk, when cancelled during the last read', async () => {
		const whole: number[] = [];
		let source!: ReadableStreamDefaultController<Uint8Array>;
		const stream = new ReadableStream<Uint8Array>({ start: (c) => (source = c) });
		const out = keepWhole(stream, {
			maxBytes: 100,
			idleMs: 1000,
			onWhole: (b) => whole.push(b.length),
			stopUpstream: () => {}
		});
		const reader = out.getReader();
		source.enqueue(new Uint8Array([1, 2]));
		await reader.read();
		void reader.read().catch(() => {});
		await new Promise((resolve) => setTimeout(resolve, 10));
		const cancelled = reader.cancel();
		source.close();
		await cancelled;
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(whole).toEqual([2]);
	});

	it('gives up a background read that trickles past its deadline', async () => {
		const whole: Buffer[] = [];
		let stopped = false;
		let cancelled = false;
		let timer: ReturnType<typeof setInterval> | undefined;
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([1]));
				timer = setInterval(() => controller.enqueue(new Uint8Array([2])), 10);
			},
			cancel() {
				cancelled = true;
				clearInterval(timer);
			}
		});
		const out = keepWhole(source, {
			maxBytes: 1000,
			idleMs: 1000,
			drainMs: 80,
			onWhole: (b) => whole.push(b),
			stopUpstream: () => (stopped = true)
		});
		const reader = out.getReader();
		await reader.read();
		await reader.cancel();
		await vi.waitFor(() => expect(cancelled).toBe(true));
		clearInterval(timer);
		expect(stopped).toBe(true);
		expect(whole).toEqual([]);
	});

	it('stops reading in the background once a reply passes the size limit', async () => {
		const whole: Buffer[] = [];
		let stopped = false;
		let cancelled = false;
		let sent = 0;
		const source = new ReadableStream<Uint8Array>({
			pull(controller) {
				sent += 1;
				controller.enqueue(new Uint8Array([1, 2, 3]));
			},
			cancel() {
				cancelled = true;
			}
		});
		const out = keepWhole(source, {
			maxBytes: 8,
			idleMs: 1000,
			onWhole: (b) => whole.push(b),
			stopUpstream: () => (stopped = true)
		});
		const reader = out.getReader();
		await reader.read();
		await reader.cancel();
		await vi.waitFor(() => expect(cancelled).toBe(true));
		expect(stopped).toBe(true);
		expect(whole).toEqual([]);
		expect(sent).toBeLessThan(10);
	});
});

describe('sweeping unused speech audio', () => {
	it('removes chunks of edited paragraphs and keeps the ones still read', async () => {
		await saveChunk(0);
		await saveChunk(1);
		const edited = 'The first paragraph, edited.\n\nThe second paragraph.\n\nThird.';
		await db.update(scenes).set({ bodyMd: edited }).where(eq(scenes.id, sceneId));
		await ageChunks();
		const before = await savedRows();
		const result = await sweepUnusedSpeechAudio(db);
		expect(result).toEqual({ count: 1, bytes: 5, failed: 0 });
		const after = await savedRows();
		expect(after.map((row) => row.hash)).toEqual([chunkHash(1)]);
		const gone = before.find((row) => row.hash === chunkHash(0))!;
		expect(await queuedKeys()).toEqual([gone.storageKey]);
	});

	it('removes every chunk after a change of voice, or a switch to the device voice', async () => {
		await saveChunk(0);
		await ageChunks();
		await setVoice(ownerId, 'voice-2');
		expect((await sweepUnusedSpeechAudio(db)).count).toBe(1);

		await setVoice(ownerId);
		await saveChunk(0);
		await ageChunks();
		await setVoice(ownerId, null);
		expect((await sweepUnusedSpeechAudio(db)).count).toBe(1);
		expect(await savedRows()).toHaveLength(0);
	});

	it('keeps the chunks of a connection not in use, and frees them once it is deleted', async () => {
		await saveChunk(0);
		await ageChunks();
		const [owner] = await db.select().from(users).where(eq(users.id, ownerId));
		const first = owner.narrationProfileId!;
		const [second] = await db
			.insert(connectionProfiles)
			.values({
				type: 'narration',
				userId: ownerId,
				name: 'Other',
				provider: 'openai-compatible',
				endpoint: 'http://speech.lan/v1'
			})
			.returning();
		await setUseProfile(db, ownerId, 'narration', second.id);
		expect((await sweepUnusedSpeechAudio(db)).count).toBe(0);
		await setUseProfile(db, ownerId, 'narration', null);
		expect((await sweepUnusedSpeechAudio(db)).count).toBe(0);
		expect(await savedRows()).toHaveLength(1);
		await deleteProfile(db, ownerId, first);
		expect((await sweepUnusedSpeechAudio(db)).count).toBe(1);
	});

	const scopeVoice = (id: string, endpoint = fakeEndpoint) =>
		scopePick(db, ownerId, { kind: 'provider', provider: 'elevenlabs', endpoint, id, name: id });
	// Listens to the first chunk in the story's voice and waits for it to be saved.
	async function saveInStoryVoice(id: string) {
		await db
			.update(stories)
			.set({ voiceConfig: await scopeVoice(id) })
			.where(eq(stories.id, storyId));
		const res = await listen(0, { hash: hashOf(speechChunks(BODY, 10_000)[0].text, id) });
		expect(res.status).toBe(200);
		await res.arrayBuffer();
		await vi.waitFor(async () => expect(await savedRows()).toHaveLength(1));
	}

	it("keeps a story voice's chunks, and removes them once the story's voice changes", async () => {
		await saveInStoryVoice('story-v');
		await ageChunks();
		// The scene was saved since, so it is cut, but the chunk is still read.
		await db
			.update(scenes)
			.set({ bodyMd: BODY, updatedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		expect((await sweepUnusedSpeechAudio(db)).count).toBe(0);
		expect(await savedRows()).toHaveLength(1);

		// A universe voice under the story's changes nothing; the story's own does.
		await db
			.update(universes)
			.set({ voiceConfig: await scopeVoice('uni-v') })
			.where(eq(universes.id, universeId));
		expect((await sweepUnusedSpeechAudio(db)).count).toBe(0);
		await db
			.update(stories)
			.set({ voiceConfig: await scopeVoice('story-v2') })
			.where(eq(stories.id, storyId));
		expect((await sweepUnusedSpeechAudio(db)).count).toBe(1);
	});

	it("removes a story voice's chunks once the account points at another server", async () => {
		await saveInStoryVoice('story-v');
		await ageChunks();
		await setVoiceConfig(db, ownerId, {
			provider: 'elevenlabs',
			endpoint: 'https://speech.example.com',
			voice: { id: 'voice-1', name: 'voice-1' }
		});
		expect((await sweepUnusedSpeechAudio(db)).count).toBe(1);
	});

	it('does not cut a scene unchanged since its chunks were saved, in the same voice', async () => {
		await saveChunk(0);
		// A stray row whose text the scene no longer has, but the scene was not
		// saved since: it is not looked at.
		await db.update(sceneAudioChunks).set({ hash: 'stray' });
		await ageChunks();
		await db.update(sceneAudioChunks).set({ createdAt: sql`now()` });
		expect((await sweepUnusedSpeechAudio(db)).count).toBe(0);
	});

	it('removes a chunk not played for 90 days, even one still read', async () => {
		await saveChunk(0);
		await saveChunk(1);
		await db
			.update(sceneAudioChunks)
			.set({ lastUsedAt: sql`now() - interval '91 days'` })
			.where(eq(sceneAudioChunks.hash, chunkHash(0)));
		expect((await sweepUnusedSpeechAudio(db)).count).toBe(1);
		expect((await savedRows()).map((row) => row.hash)).toEqual([chunkHash(1)]);
		expect(await queuedKeys()).toHaveLength(1);
	});

	it('keeps an unused chunk played within the last week', async () => {
		await saveChunk(0);
		await setVoice(ownerId, 'voice-2');
		await ageChunks(6);
		expect((await sweepUnusedSpeechAudio(db)).count).toBe(0);
		expect(await savedRows()).toHaveLength(1);
	});

	it('does not remove a queued object a chunk points at again', async () => {
		await saveChunk(0);
		const [row] = await savedRows();
		await db
			.insert(pendingObjectDeletions)
			.values({ storageKey: row.storageKey, deletedAt: sql`now() - interval '10 days'` });
		const result = await sweepDeletedObjects(db, store, 1);
		expect(result).toEqual({ removed: 0, kept: 1, failed: 0 });
		expect(objects.has(row.storageKey)).toBe(true);
	});
});

describe('deleting takes saved audio along', () => {
	async function savedKey() {
		await saveChunk(0);
		return (await savedRows())[0].storageKey;
	}

	it('when a scene is deleted for good', async () => {
		const key = await savedKey();
		await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, sceneId));
		expect(await destroyScene(db, ownerId, sceneId)).toBe(true);
		expect(await savedRows()).toHaveLength(0);
		expect(await queuedKeys()).toEqual([key]);
	});

	it('when a story is deleted for good', async () => {
		const key = await savedKey();
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, storyId));
		expect(await purgeStory(db, storyId)).toBe(true);
		expect(await savedRows()).toHaveLength(0);
		expect(await queuedKeys()).toEqual([key]);
	});

	it('when a universe is deleted for good', async () => {
		const key = await savedKey();
		await db.update(universes).set({ deletedAt: new Date() }).where(eq(universes.id, universeId));
		expect(await purgeUniverse(db, universeId)).toBe(true);
		expect(await savedRows()).toHaveLength(0);
		expect(await queuedKeys()).toEqual([key]);
	});

	it('when the account is deleted, removing the objects at once', async () => {
		const key = await savedKey();
		await purgeAccount(db, ownerId, store);
		expect(await savedRows()).toHaveLength(0);
		expect(objects.has(key)).toBe(false);
		expect(await queuedKeys()).toEqual([]);
	});
});

describe('the limit on saved audio per writer', () => {
	it('is no limit until the admin sets one, and can be cleared again', async () => {
		expect(await savedAudioLimit(db)).toBeNull();
		await saveSavedAudioLimit(db, 0);
		expect(await savedAudioLimit(db)).toBe(0);
		await saveSavedAudioLimit(db, 1024);
		expect(await savedAudioLimit(db)).toBe(1024);
		await saveSavedAudioLimit(db, null);
		expect(await savedAudioLimit(db)).toBeNull();
	});

	it('keeps streaming but stops saving once the writer reaches it, and says why', async () => {
		// Each chunk is 5 bytes: the first fits under 8, the second is made at 5
		// bytes used and fits too, after that the writer is over.
		await saveSavedAudioLimit(db, 8);
		await saveChunk(0);
		const under = await listen(1);
		expect(under.headers.get('x-speech-not-saved')).toBeNull();
		await under.text();
		await vi.waitFor(async () => expect(await savedRows()).toHaveLength(2));

		const over = await listen(2);
		expect(over.status).toBe(200);
		expect(over.headers.get('x-speech-not-saved')).toBe('limit');
		expect(await over.text()).toBe('AUDIO');
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(await savedRows()).toHaveLength(2);
		expect(objects.size).toBe(2);

		// Saved chunks still play from the bucket.
		const saved = await listen(0);
		expect(await saved.text()).toBe('AUDIO');
		expect(calls).toBe(3);
	});

	it("counts only the writer's own saved audio", async () => {
		await saveSavedAudioLimit(db, 5);
		const other = await seedUser(db, { email: 'saved3@example.com', displayName: 'S3' });
		const [universe] = await db
			.insert(universes)
			.values({ ownerId: other.id, name: 'U2' })
			.returning();
		const story = await seedStory(db, other.id, { universeId: universe.id, title: 'S2' });
		const scene = await seedScene(db, story.id, { globalPosition: 1, bodyMd: 'x' });
		await db.insert(sceneAudioChunks).values({
			userId: other.id,
			sceneId: scene.id,
			hash: 'h',
			voiceKey: 'v',
			storageKey: 'other-key',
			contentType: 'audio/mpeg',
			byteSize: 100,
			characters: 1
		});
		await saveChunk(0);
	});

	it('saves nothing when the limit is 0, without a note to the writer', async () => {
		await saveSavedAudioLimit(db, 0);
		const res = await listen(0);
		expect(res.headers.get('x-speech-not-saved')).toBeNull();
		expect(await res.text()).toBe('AUDIO');
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(await savedRows()).toHaveLength(0);
		expect(objects.size).toBe(0);
	});
});
