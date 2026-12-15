import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { asc, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { JobWithMetadata } from 'pg-boss';
import * as schema from '../../src/lib/server/db/schema';
import {
	chapters,
	notifications,
	sceneAudioChunks,
	scenes,
	speechUsage,
	stories,
	universes
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ObjectNotFoundError, type AssetObjectStore } from '../../src/lib/server/assets';
import { encryptSecret } from '../../src/lib/server/crypto';
import { saveEgressPolicy } from '../../src/lib/server/llm/egress';
import { saveSavedAudioLimit } from '../../src/lib/server/settings';
import { saveChunk, type SpeechAudioStore } from '../../src/lib/server/tts/saved-audio';
import { deleteChapter } from '../../src/lib/server/scene-lifecycle';
import {
	CHANGED_MESSAGE,
	CONNECTION_CHANGED_MESSAGE,
	CHAPTER_DELETED_MESSAGE,
	estimateNarration,
	narrate,
	narrationExpect,
	narrationSetup,
	NO_BASE_URL_MESSAGE,
	NO_BUCKET_MESSAGE,
	NO_KEY_MESSAGE,
	NO_PRICE_MESSAGE,
	NO_SERVICE_MESSAGE,
	SAVING_OFF_MESSAGE,
	STOPPED_READ_MS,
	STORY_DELETED_MESSAGE
} from '../../src/lib/server/tts/narrate';
import { narrationSendOptions } from '../../src/lib/server/queues';
import { WriterStopError } from '../../src/lib/server/llm/providers/types';
import { speechChunkHash, speechChunks } from '../../src/lib/speech-text';
import { createHandlers, type WorkerDeps } from '../../src/worker/handlers';
import { setVoiceConfig, setVoiceKey } from './voice-profile';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { seedStory, seedUser } from './seed';

// Narrating a chapter or a story ahead of time: the estimate counts only what
// is not saved yet, the run saves every chunk, and it stops cleanly at the
// spend cap, the saved-audio limit and a Stop. The speech service is a fake
// server over HTTP, the bucket a map.

process.env.APP_SECRET = process.env.APP_SECRET || 'speech-narrate-secret';

const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
const db = drizzle(pool, { schema }) as unknown as Database;

const MODEL = 'eleven_multilingual_v2';
const FORMAT = 'mp3_44100_64';
const ONE = 'First paragraph of one.\n\nSecond paragraph of one.\n\nThird paragraph of one.';
const TWO = 'First paragraph of two.\n\nSecond paragraph of two.';
const THREE = 'Only paragraph of three, outside the chapter.';
const AUDIO = 'AUDIO-BYTES';

type Seen = { url: string; body: Record<string, unknown> };
let server: Server;
let fakeEndpoint: string;
let seen: Seen[] = [];
let handler: (req: IncomingMessage, res: ServerResponse) => void;

const objects = new Map<string, Buffer>();
const store: AssetObjectStore = {
	async put(key, body) {
		objects.set(key, body);
	},
	async upload() {
		throw new Error('not used');
	},
	async get(key) {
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
let storyId: string;
let chapterId: string;
let sceneIds: string[];

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
	server = createServer((req, res) => {
		let body = '';
		req.on('data', (part) => (body += part));
		req.on('end', () => {
			seen.push({ url: req.url ?? '', body: body ? JSON.parse(body) : {} });
			handler(req, res);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	fakeEndpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

async function setVoice(extra: Record<string, unknown> = {}) {
	await setVoiceConfig(db, ownerId, {
		provider: 'elevenlabs',
		endpoint: fakeEndpoint,
		apiKeyEnc: encryptSecret('sk-key'),
		voice: { id: 'voice-1', name: 'Narrator' },
		...extra
	});
}

const speechCalls = () => seen.filter((call) => call.url.includes('/v1/text-to-speech/'));

beforeEach(async () => {
	await pool.query(
		'truncate table scene_audio_chunks, pending_object_deletions, speech_usage, notifications, scenes, chapters, stories, universes, users cascade'
	);
	objects.clear();
	await saveSavedAudioLimit(db, null);
	await saveEgressPolicy(db, { policy: 'open', allowlist: [] });
	const owner = await seedUser(db, { email: 'narrate@example.com', displayName: 'N' });
	ownerId = owner.id;
	const [universe] = await db.insert(universes).values({ ownerId, name: 'U' }).returning();
	const story = await seedStory(db, ownerId, { universeId: universe.id, title: 'Tides' });
	storyId = story.id;
	const [chapter] = await db
		.insert(chapters)
		.values({ storyId, position: 0, title: 'Arrival' })
		.returning();
	chapterId = chapter.id;
	const rows = await db
		.insert(scenes)
		.values([
			{ storyId, chapterId, positionInChapter: 0, globalPosition: 1, bodyMd: ONE },
			{ storyId, chapterId, positionInChapter: 1, globalPosition: 2, bodyMd: TWO },
			{ storyId, globalPosition: 3, bodyMd: THREE }
		])
		.returning({ id: scenes.id });
	sceneIds = rows.map((row) => row.id);
	await setVoice({ pricePer1kCharsUsd: 1 });
	seen = [];
	handler = (req, res) => {
		if (req.url?.startsWith('/v1/user/subscription')) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ character_count: 900, character_limit: 1000 }));
			return;
		}
		res.writeHead(200, {
			'content-type': 'audio/mpeg',
			'request-id': `req-${speechCalls().length}`
		});
		res.end(AUDIO);
	};
});

afterAll(async () => {
	await pool.query(`delete from app_settings where key in ('llm-egress', 'saved_audio_limit')`);
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	await pool.end();
});

const texts = (body: string) => speechChunks(body, 10_000).map((chunk) => chunk.text);
const hashOf = (text: string) =>
	speechChunkHash(text, {
		provider: 'elevenlabs',
		server: fakeEndpoint,
		voice: 'voice-1',
		model: MODEL,
		format: FORMAT
	});
const length = (text: string) => Array.from(text).length;

async function saveDirect(sceneId: string, text: string, requestId: string | null = null) {
	await saveChunk(db, audio, {
		userId: ownerId,
		sceneId,
		hash: hashOf(text),
		voiceKey: hashOf(''),
		contentType: 'audio/mpeg',
		requestId,
		characters: length(text),
		bytes: Buffer.from(AUDIO)
	});
}

function run(
	opts: {
		chapter?: boolean;
		signal?: AbortSignal;
		store?: SpeechAudioStore | null;
		expect?: { voiceKey: string; price: number | null; profileId?: string };
	} = {}
) {
	return narrate(
		db,
		{
			userId: ownerId,
			scope: opts.chapter ? { storyId, chapterId } : { storyId },
			expect: opts.expect,
			timeZone: 'UTC',
			signal: opts.signal
		},
		{ audio: opts.store === undefined ? audio : opts.store }
	);
}

const savedRows = () => db.select().from(sceneAudioChunks).orderBy(asc(sceneAudioChunks.createdAt));

describe('estimateNarration', () => {
	it('counts only the chunks not saved yet, and what the service says is left', async () => {
		const [first] = texts(ONE);
		await saveDirect(sceneIds[0], first);
		const estimate = await estimateNarration(
			db,
			ownerId,
			{ storyId, chapterId },
			{ timeZone: 'UTC', audio }
		);
		if (!estimate.available) throw new Error(estimate.message);
		const unsaved = [...texts(ONE).slice(1), ...texts(TWO)];
		const characters = unsaved.reduce((sum, text) => sum + length(text), 0);
		expect(estimate.scenes).toBe(2);
		expect(estimate.chunks).toBe(5);
		expect(estimate.saved).toBe(1);
		expect(estimate.characters).toBe(characters);
		expect(estimate.costUsd).toBeCloseTo(characters / 1000);
		expect(estimate.credits?.remaining).toBe(100);
		expect(estimate.voiceName).toBe('Narrator');
		// Nothing was read aloud for the estimate.
		expect(speechCalls()).toHaveLength(0);
	});

	it('names no cost without a price', async () => {
		await setVoice();
		const estimate = await estimateNarration(db, ownerId, { storyId }, { timeZone: 'UTC', audio });
		if (!estimate.available) throw new Error(estimate.message);
		expect(estimate.costUsd).toBeNull();
		expect(estimate.scenes).toBe(3);
	});

	it('counts a repeated paragraph once', async () => {
		await db
			.update(scenes)
			.set({ bodyMd: 'Same.\n\nOther.\n\nSame.' })
			.where(eq(scenes.id, sceneIds[0]));
		const estimate = await estimateNarration(
			db,
			ownerId,
			{ storyId, chapterId },
			{ timeZone: 'UTC', audio }
		);
		if (!estimate.available) throw new Error(estimate.message);
		const unsaved = ['Same.', 'Other.', ...texts(TWO)];
		expect(estimate.chunks).toBe(5);
		expect(estimate.saved).toBe(0);
		expect(estimate.characters).toBe(unsaved.reduce((sum, text) => sum + length(text), 0));
	});

	it('says the key or the base URL is missing rather than asking for a service', async () => {
		await setVoiceConfig(db, ownerId, {
			provider: 'elevenlabs',
			endpoint: fakeEndpoint,
			voice: { id: 'voice-1', name: 'Narrator' }
		});
		expect(await estimateNarration(db, ownerId, { storyId }, { timeZone: 'UTC', audio })).toEqual({
			available: false,
			message: NO_KEY_MESSAGE
		});
		await setVoiceConfig(db, ownerId, {
			provider: 'openai-compatible',
			endpoint: '',
			voice: { id: 'alloy', name: 'Alloy' }
		});
		expect(await estimateNarration(db, ownerId, { storyId }, { timeZone: 'UTC', audio })).toEqual({
			available: false,
			message: NO_BASE_URL_MESSAGE
		});
	});

	it('is not offered with a spend cap and no price', async () => {
		await setVoice({ spendCapUsd: 5 });
		expect(await estimateNarration(db, ownerId, { storyId }, { timeZone: 'UTC', audio })).toEqual({
			available: false,
			message: NO_PRICE_MESSAGE
		});
	});

	it('is not offered without a bucket, with saving off, or with a device voice', async () => {
		expect(
			await estimateNarration(db, ownerId, { storyId }, { timeZone: 'UTC', audio: null })
		).toEqual({ available: false, message: NO_BUCKET_MESSAGE });
		await saveSavedAudioLimit(db, 0);
		expect(await estimateNarration(db, ownerId, { storyId }, { timeZone: 'UTC', audio })).toEqual({
			available: false,
			message: SAVING_OFF_MESSAGE
		});
		await saveSavedAudioLimit(db, null);
		await setVoiceConfig(db, ownerId, {
			provider: 'elevenlabs',
			endpoint: fakeEndpoint,
			apiKeyEnc: encryptSecret('sk-key')
		});
		expect(await estimateNarration(db, ownerId, { storyId }, { timeZone: 'UTC', audio })).toEqual({
			available: false,
			message: NO_SERVICE_MESSAGE
		});
	});
});

describe('narrate', () => {
	it('saves every chunk of the chapter, in order, with continuity within a scene', async () => {
		const before = await db.select({ bodyMd: scenes.bodyMd }).from(scenes);
		const result = await run({ chapter: true });
		expect(result).toMatchObject({ outcome: 'done', scenes: 2, completed: 2, made: 5 });
		const rows = await savedRows();
		expect(rows.map((row) => row.hash).sort()).toEqual(
			[...texts(ONE), ...texts(TWO)].map(hashOf).sort()
		);
		expect(rows.every((row) => objects.get(row.storageKey)?.toString() === AUDIO)).toBe(true);
		// The scene outside the chapter was not read.
		expect(rows.some((row) => row.sceneId === sceneIds[2])).toBe(false);

		const calls = speechCalls();
		expect(calls.map((call) => call.body.text)).toEqual([...texts(ONE), ...texts(TWO)]);
		expect(calls.map((call) => call.body.previous_request_ids ?? [])).toEqual([
			[],
			['req-1'],
			['req-1', 'req-2'],
			// A new scene starts afresh.
			[],
			['req-4']
		]);
		// Every request was held against the month and settled.
		expect(await db.select().from(speechUsage)).toHaveLength(5);
		// No scene text changed.
		expect(await db.select({ bodyMd: scenes.bodyMd }).from(scenes)).toEqual(before);
	});

	it('skips what is saved, carrying a saved chunk on for continuity', async () => {
		const [first] = texts(ONE);
		await saveDirect(sceneIds[0], first, 'saved-1');
		const result = await run({ chapter: true });
		expect(result).toMatchObject({ outcome: 'done', made: 4 });
		const calls = speechCalls();
		expect(calls[0].body.text).toBe(texts(ONE)[1]);
		expect(calls[0].body.previous_request_ids).toEqual(['saved-1']);
		// Run again: nothing left to read.
		seen = [];
		expect(await run({ chapter: true })).toMatchObject({ outcome: 'done', made: 0 });
		expect(speechCalls()).toHaveLength(0);
	});

	it('stops cleanly at the spend cap, keeping what it saved', async () => {
		const [first, second] = texts(ONE);
		// Room for the first two paragraphs and no more.
		const cap = (length(first) + length(second) + 1) / 1000;
		await setVoice({ pricePer1kCharsUsd: 1, spendCapUsd: cap });
		const result = await run();
		expect(result.outcome).toBe('cap');
		expect(result.message).toMatch(/monthly spend cap/);
		expect(result.made).toBe(2);
		expect(await savedRows()).toHaveLength(2);
		expect(speechCalls()).toHaveLength(2);
		expect(await db.select().from(speechUsage)).toHaveLength(2);
	});

	it('stops cleanly at the saved-audio limit, before reading what it could not save', async () => {
		await saveSavedAudioLimit(db, AUDIO.length * 2);
		const result = await run();
		expect(result.outcome).toBe('limit');
		expect(result.message).toMatch(/saved audio reached the limit/);
		expect(result.made).toBe(2);
		expect(speechCalls()).toHaveLength(2);
		expect(await savedRows()).toHaveLength(2);
	});

	it('stops when it is cancelled, keeping what it saved', async () => {
		const controller = new AbortController();
		const reply = handler;
		handler = (req, res) => {
			// The writer presses Stop while the second paragraph is being read.
			if (speechCalls().length === 2) {
				controller.abort();
				res.destroy();
				return;
			}
			reply(req, res);
		};
		const result = await run({ signal: controller.signal });
		expect(result.outcome).toBe('stopped');
		expect(result.made).toBe(1);
		expect(await savedRows()).toHaveLength(1);
	});

	it('finishes and saves a reply already arriving when it is stopped, then stops', async () => {
		const controller = new AbortController();
		const reply = handler;
		handler = (req, res) => {
			if (speechCalls().length !== 2) return reply(req, res);
			// The writer presses Stop once the second reply has started.
			res.writeHead(200, { 'content-type': 'audio/mpeg', 'request-id': 'req-2' });
			res.write('AUDIO-');
			setTimeout(() => controller.abort(), 50);
			setTimeout(() => res.end('BYTES'), 100);
		};
		const result = await run({ signal: controller.signal });
		expect(result).toMatchObject({ outcome: 'stopped', made: 2 });
		const rows = await savedRows();
		expect(rows.map((row) => row.hash)).toEqual(texts(ONE).slice(0, 2).map(hashOf));
		expect(rows.every((row) => objects.get(row.storageKey)?.toString() === AUDIO)).toBe(true);
		// Nothing more was bought, and each request was held and settled once.
		expect(speechCalls()).toHaveLength(2);
		expect(await db.select().from(speechUsage)).toHaveLength(2);
	});

	it('keeps a reply when it is stopped after the service answered, while the usage is settled', async () => {
		const controller = new AbortController();
		const reply = handler;
		handler = (req, res) => {
			if (speechCalls().length !== 2) return reply(req, res);
			res.writeHead(200, { 'content-type': 'audio/mpeg', 'request-id': 'req-2' });
			res.write('AUDIO-');
			setTimeout(() => controller.abort(), 100);
			setTimeout(() => res.end('BYTES'), 500);
		};
		// Settling the usage takes a while, so the Stop lands during it, while
		// the rest of the reply is still on its way.
		await pool.query(`create function test_slow_settle() returns trigger language plpgsql as $$
			begin perform pg_sleep(0.3); return new; end $$`);
		await pool.query(`create trigger test_slow_settle before update on speech_usage
			for each row execute function test_slow_settle()`);
		try {
			const result = await run({ signal: controller.signal });
			expect(result).toMatchObject({ outcome: 'stopped', made: 2 });
			expect(await savedRows()).toHaveLength(2);
			expect(speechCalls()).toHaveLength(2);
		} finally {
			await pool.query('drop trigger if exists test_slow_settle on speech_usage');
			await pool.query('drop function if exists test_slow_settle()');
		}
	});

	it('gives up on a reply that goes silent partway, saving nothing', async () => {
		handler = (_req, res) => {
			res.writeHead(200, { 'content-type': 'audio/mpeg', 'request-id': 'req-1' });
			res.write('AUDIO-');
		};
		const result = await narrate(
			db,
			{ userId: ownerId, scope: { storyId }, timeZone: 'UTC' },
			{ audio, idleMs: 50 }
		);
		expect(result).toMatchObject({ outcome: 'failed', retryable: true, made: 0 });
		expect(await savedRows()).toHaveLength(0);
	});

	it('gives up on a reply still trickling in at the deadline, saving nothing', async () => {
		handler = (_req, res) => {
			res.writeHead(200, { 'content-type': 'audio/mpeg', 'request-id': 'req-1' });
			const drip = setInterval(() => {
				if (res.destroyed) clearInterval(drip);
				else res.write('A');
			}, 10);
			res.on('close', () => clearInterval(drip));
		};
		const result = await narrate(
			db,
			{ userId: ownerId, scope: { storyId }, timeZone: 'UTC' },
			{ audio, idleMs: 1_000, deadlineMs: 100 }
		);
		expect(result).toMatchObject({ outcome: 'failed', retryable: true, made: 0 });
		expect(await savedRows()).toHaveLength(0);
	});

	it('refuses without a bucket, and when the settings changed since the estimate', async () => {
		expect(await run({ store: null })).toMatchObject({
			outcome: 'unavailable',
			message: NO_BUCKET_MESSAGE,
			made: 0
		});
		expect(
			await run({ expect: { voiceKey: hashOf(''), price: 2 } }) // the writer saw $2
		).toMatchObject({ outcome: 'changed', message: CHANGED_MESSAGE, made: 0 });
		expect(speechCalls()).toHaveLength(0);
		expect(await savedRows()).toHaveLength(0);
	});

	it('holds a job, and a retry of it, to the voice connection it was started on', async () => {
		const ready = await narrationSetup(db, ownerId, storyId, { audio });
		if (!ready.ok) throw new Error(ready.message);
		const started = narrationExpect(ready);
		expect(started.profileId).toBeTruthy();
		expect(await run({ expect: { ...started, profileId: randomUUID() } })).toMatchObject({
			outcome: 'changed',
			message: CONNECTION_CHANGED_MESSAGE,
			made: 0
		});
		expect(speechCalls()).toHaveLength(0);
		expect(await run({ expect: started })).toMatchObject({ outcome: 'done' });
	});

	// Runs the whole story, calling change once the first scene is done.
	function runChanging(change: () => Promise<void>) {
		return narrate(
			db,
			{
				userId: ownerId,
				scope: { storyId },
				timeZone: 'UTC',
				onProgress: async ({ completed }) => {
					if (completed === 1) await change();
				}
			},
			{ audio }
		);
	}

	it('stops at the next scene when the cap is lowered while it runs', async () => {
		await setVoice({ pricePer1kCharsUsd: 1, spendCapUsd: 100 });
		const result = await runChanging(() => setVoice({ pricePer1kCharsUsd: 1, spendCapUsd: 0.01 }));
		expect(result).toMatchObject({ outcome: 'cap', completed: 1, made: 3 });
		expect(speechCalls()).toHaveLength(3);
	});

	it('stops at the next scene when the key is taken out while it runs', async () => {
		const result = await runChanging(async () => {
			await setVoiceConfig(db, ownerId, {
				provider: 'elevenlabs',
				endpoint: fakeEndpoint,
				voice: { id: 'voice-1', name: 'Narrator' },
				pricePer1kCharsUsd: 1
			});
		});
		expect(result).toMatchObject({
			outcome: 'unavailable',
			message: NO_KEY_MESSAGE,
			completed: 1,
			made: 3
		});
		expect(speechCalls()).toHaveLength(3);
	});

	it('stops at the next scene when the voice or price changes while it runs', async () => {
		const result = await runChanging(() => setVoice({ pricePer1kCharsUsd: 2 }));
		expect(result).toMatchObject({ outcome: 'changed', message: CHANGED_MESSAGE, made: 3 });
	});

	// Points the Voice at a copy of the connection in use, with the same
	// service, key, price and picks: only the connection differs.
	async function switchToCopy() {
		const {
			rows: [owner]
		} = await pool.query(
			'select narration_profile_id as id, voice_config as config from users where id = $1',
			[ownerId]
		);
		const {
			rows: [copy]
		} = await pool.query(
			`insert into connection_profiles (type, user_id, name, provider, endpoint, api_key_enc, models)
			 select type, user_id, 'Copy', provider, endpoint, api_key_enc, models
			 from connection_profiles where id = $1 returning id`,
			[owner.id]
		);
		const byProfile = { ...owner.config.byProfile, [copy.id]: owner.config.byProfile[owner.id] };
		await pool.query(
			'update users set narration_profile_id = $2, voice_config = $3 where id = $1',
			[ownerId, copy.id, { ...owner.config, byProfile }]
		);
	}

	it('stops at the next scene when the voice connection is switched while it runs', async () => {
		const result = await runChanging(switchToCopy);
		expect(result).toMatchObject({
			outcome: 'changed',
			message: CONNECTION_CHANGED_MESSAGE,
			completed: 1,
			made: 3
		});
	});

	it('holds a job queued before the connection was recorded to the one it started on', async () => {
		const ready = await narrationSetup(db, ownerId, storyId, { audio });
		if (!ready.ok) throw new Error(ready.message);
		const { voiceKey, price } = narrationExpect(ready);
		const result = await narrate(
			db,
			{
				userId: ownerId,
				scope: { storyId },
				expect: { voiceKey, price },
				timeZone: 'UTC',
				onProgress: async ({ completed }) => {
					if (completed === 1) await switchToCopy();
				}
			},
			{ audio }
		);
		expect(result).toMatchObject({ outcome: 'changed', message: CONNECTION_CHANGED_MESSAGE });
	});

	it('stops at the next paragraph when the voice connection is switched partway through a scene', async () => {
		changeDuringFirst(switchToCopy);
		const result = await run();
		expect(result).toMatchObject({
			outcome: 'changed',
			message: CONNECTION_CHANGED_MESSAGE,
			made: 1
		});
		expect(speechCalls()).toHaveLength(1);
	});

	// Changes the settings while the first paragraph is read.
	function changeDuringFirst(change: () => Promise<unknown>) {
		const reply = handler;
		handler = (req, res) => {
			if (speechCalls().length !== 1) return reply(req, res);
			void change().then(() => reply(req, res));
		};
	}

	it('stops at the next paragraph when the cap is lowered partway through a scene', async () => {
		await setVoice({ pricePer1kCharsUsd: 1, spendCapUsd: 100 });
		changeDuringFirst(() => setVoice({ pricePer1kCharsUsd: 1, spendCapUsd: 0.01 }));
		const result = await run();
		expect(result).toMatchObject({ outcome: 'cap', completed: 0, made: 1 });
		expect(speechCalls()).toHaveLength(1);
	});

	it('stops at the next paragraph when the key is taken out partway through a scene', async () => {
		changeDuringFirst(() => setVoiceKey(db, ownerId, null));
		const result = await run();
		expect(result).toMatchObject({ outcome: 'unavailable', message: NO_KEY_MESSAGE, made: 1 });
		expect(speechCalls()).toHaveLength(1);
	});

	it('stops at the next paragraph when the price changes partway through a scene', async () => {
		changeDuringFirst(() => setVoice({ pricePer1kCharsUsd: 2 }));
		const result = await run();
		expect(result).toMatchObject({ outcome: 'changed', message: CHANGED_MESSAGE, made: 1 });
		expect(speechCalls()).toHaveLength(1);
	});

	it('buys nothing more for a scene moved to the trash while it is read, and does not count it', async () => {
		changeDuringFirst(() =>
			pool.query('update scenes set deleted_at = now() where id = $1', [sceneIds[0]])
		);
		const result = await run();
		expect(result).toMatchObject({ outcome: 'done', scenes: 2, completed: 2 });
		expect(speechCalls().map((call) => call.body.text)).toEqual([
			texts(ONE)[0],
			...texts(TWO),
			...texts(THREE)
		]);
	});

	it('does not count a scene moved to the trash while its last paragraph is read', async () => {
		const reply = handler;
		handler = (req, res) => {
			if (speechCalls().length !== 6) return reply(req, res);
			void pool
				.query('update scenes set deleted_at = now() where id = $1', [sceneIds[2]])
				.then(() => reply(req, res));
		};
		const result = await run();
		expect(result).toMatchObject({ outcome: 'done', scenes: 2, completed: 2, made: 6 });
	});

	it('reads a reply for only a short while once it is stopped', async () => {
		const controller = new AbortController();
		handler = (_req, res) => {
			res.writeHead(200, { 'content-type': 'audio/mpeg', 'request-id': 'req-1' });
			const drip = setInterval(() => {
				if (res.destroyed) clearInterval(drip);
				else res.write('A');
			}, 10);
			res.on('close', () => clearInterval(drip));
			setTimeout(() => controller.abort(), 50);
		};
		const result = await narrate(
			db,
			{ userId: ownerId, scope: { storyId }, timeZone: 'UTC', signal: controller.signal },
			{ audio, idleMs: 60_000, deadlineMs: 60_000, stoppedMs: 100 }
		);
		expect(result).toMatchObject({ outcome: 'stopped', made: 0 });
		expect(await savedRows()).toHaveLength(0);
		expect(speechCalls()).toHaveLength(1);
	});

	it("still reads a slow reply to the end and saves it after a writer's Stop", async () => {
		const controller = new AbortController();
		handler = (_req, res) => {
			res.writeHead(200, { 'content-type': 'audio/mpeg', 'request-id': 'req-1' });
			res.write('SLOW-');
			setTimeout(() => controller.abort(new WriterStopError()), 50);
			setTimeout(() => res.end('REPLY'), 400);
		};
		const result = await narrate(
			db,
			{ userId: ownerId, scope: { storyId }, timeZone: 'UTC', signal: controller.signal },
			{ audio, idleMs: 60_000, deadlineMs: 60_000, stoppedMs: 100 }
		);
		expect(result).toMatchObject({ outcome: 'stopped', made: 1 });
		const rows = await savedRows();
		expect(rows).toHaveLength(1);
		expect(objects.get(rows[0].storageKey)?.toString()).toBe('SLOW-REPLY');
	});

	it('stops when the voice connection is switched to none partway through a scene', async () => {
		changeDuringFirst(() => setVoiceConfig(db, ownerId, { provider: null }));
		const result = await run();
		expect(result).toMatchObject({
			outcome: 'changed',
			message: CONNECTION_CHANGED_MESSAGE,
			made: 1
		});
		expect(speechCalls()).toHaveLength(1);
	});

	it('stops reading after a stop before the queue would retry', () => {
		expect(STOPPED_READ_MS).toBeLessThan(narrationSendOptions('user').retryDelay * 1000);
	});

	it('stops for good when the audio cannot be saved, rather than buying it again', async () => {
		const put = store.put;
		store.put = async () => {
			throw new Error('bucket refused');
		};
		try {
			const result = await run();
			expect(result).toMatchObject({ outcome: 'failed', retryable: false, made: 0 });
			expect(result.message).toMatch(/could not be saved/);
			expect(speechCalls()).toHaveLength(1);
		} finally {
			store.put = put;
		}
	});

	it('goes on to the next scene when a scene is deleted while it is read', async () => {
		const reply = handler;
		handler = (req, res) => {
			if (speechCalls().length !== 1) return reply(req, res);
			void pool
				.query('delete from scenes where id = $1', [sceneIds[0]])
				.then(() => reply(req, res));
		};
		const progress: { completed: number; total: number }[] = [];
		const result = await narrate(
			db,
			{
				userId: ownerId,
				scope: { storyId, chapterId },
				timeZone: 'UTC',
				onProgress: async (step) => {
					progress.push(step);
				}
			},
			{ audio }
		);
		// The deleted scene leaves the count rather than counting as narrated.
		expect(result).toMatchObject({ outcome: 'done', scenes: 1, completed: 1, made: 2 });
		expect(progress.at(-1)).toEqual({ completed: 1, total: 1 });
		const rows = await savedRows();
		expect(rows.every((row) => row.sceneId === sceneIds[1])).toBe(true);
		expect(speechCalls().map((call) => call.body.text)).toEqual([texts(ONE)[0], ...texts(TWO)]);
	});

	it('reads a repeated paragraph once and counts only what it saved', async () => {
		await db
			.update(scenes)
			.set({ bodyMd: 'Same.\n\nOther.\n\nSame.\n\nLast.' })
			.where(eq(scenes.id, sceneIds[0]));
		const result = await run({ chapter: true });
		expect(result).toMatchObject({ outcome: 'done', made: 5 });
		const calls = speechCalls();
		expect(calls.map((call) => call.body.text)).toEqual([
			'Same.',
			'Other.',
			'Last.',
			...texts(TWO)
		]);
		// The repeat passes on its first reading's id, once.
		expect(calls[2].body.previous_request_ids).toEqual(['req-2', 'req-1']);
		expect(await db.select().from(speechUsage)).toHaveLength(5);
	});

	it('does not count a chunk a listener saved while it was read', async () => {
		const reply = handler;
		handler = (req, res) => {
			if (speechCalls().length !== 1) return reply(req, res);
			void saveDirect(sceneIds[0], texts(ONE)[0]).then(() => reply(req, res));
		};
		const result = await run({ chapter: true });
		expect(result).toMatchObject({ outcome: 'done', made: 4 });
		expect(await savedRows()).toHaveLength(5);
	});

	it('refuses with a spend cap and no price, sending nothing', async () => {
		await setVoice({ spendCapUsd: 5 });
		expect(await run()).toMatchObject({ outcome: 'unavailable', message: NO_PRICE_MESSAGE });
		expect(speechCalls()).toHaveLength(0);
		expect(await db.select().from(speechUsage)).toHaveLength(0);
	});

	it('says the story was deleted when it is deleted while it runs', async () => {
		const reply = handler;
		handler = (req, res) => {
			if (speechCalls().length !== 1) return reply(req, res);
			void pool
				.query('update stories set deleted_at = now() where id = $1', [storyId])
				.then(() => reply(req, res));
		};
		const result = await run();
		expect(result).toMatchObject({ outcome: 'deleted', message: STORY_DELETED_MESSAGE });
		// Nothing more is bought once the story is gone, even within the scene.
		expect(speechCalls()).toHaveLength(1);
	});

	it('says the chapter was deleted when it is deleted while it runs', async () => {
		const reply = handler;
		handler = (req, res) => {
			if (speechCalls().length !== 1) return reply(req, res);
			void deleteChapter(db, ownerId, chapterId).then(() => reply(req, res));
		};
		const result = await run({ chapter: true });
		expect(result).toMatchObject({ outcome: 'deleted', message: CHAPTER_DELETED_MESSAGE });
		expect(speechCalls()).toHaveLength(1);
	});

	it('counts only scenes with something to read', async () => {
		await db.insert(scenes).values({ storyId, globalPosition: 4, bodyMd: 'TODO: later' });
		const estimate = await estimateNarration(db, ownerId, { storyId }, { timeZone: 'UTC', audio });
		if (!estimate.available) throw new Error(estimate.message);
		expect(estimate.scenes).toBe(3);
		expect(await run()).toMatchObject({ outcome: 'done', scenes: 3, completed: 3 });
	});

	it('passes a service failure on in plain words', async () => {
		handler = (_req, res) => {
			res.writeHead(401, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ detail: { status: 'invalid_api_key' } }));
		};
		const result = await run();
		expect(result.outcome).toBe('failed');
		expect(result.retryable).toBe(false);
		expect(result.message).toMatch(/API key/);
		// A refused request was not billed.
		expect(await db.select().from(speechUsage)).toHaveLength(0);
	});
});

describe('the narrate job', () => {
	function harness() {
		const completed: { id: string; data: unknown }[] = [];
		const boss = {
			async complete(_queue: string, id: string, data: unknown) {
				completed.push({ id, data });
				return null;
			},
			async send() {
				return null;
			},
			async getJobById() {
				return null;
			}
		} as unknown as WorkerDeps['boss'];
		const handlers = createHandlers({
			db,
			boss,
			origin: 'https://codex.test',
			services: { narrate: (database, input) => narrate(database, input, { audio }) }
		});
		return { handlers, completed };
	}

	function job<T>(data: T): JobWithMetadata<T> {
		return {
			id: randomUUID(),
			name: 'speech-narrate',
			data,
			signal: new AbortController().signal,
			startedOn: new Date(),
			retryCount: 0,
			retryLimit: 2
		} as JobWithMetadata<T>;
	}

	async function titles(): Promise<string[]> {
		const rows = await db.select().from(notifications).where(eq(notifications.userId, ownerId));
		return rows.map((row) => (row.payload as { title: string }).title);
	}

	it('tells the writer when the narration is done', async () => {
		const { handlers, completed } = harness();
		await handlers.narrate([job({ userId: ownerId, storyId, chapterId, timeZone: 'UTC' })]);
		expect(completed).toEqual([]);
		expect(await savedRows()).toHaveLength(5);
		expect(await titles()).toEqual([
			'Finished narrating "Tides: Arrival". Press Play in a scene to listen.'
		]);
	});

	it('settles as failed with the reason when it stops at the cap', async () => {
		await setVoice({ pricePer1kCharsUsd: 1, spendCapUsd: 0.001 });
		const { handlers, completed } = harness();
		const queued = job({ userId: ownerId, storyId, timeZone: 'UTC' });
		await handlers.narrate([queued]);
		expect(completed).toHaveLength(1);
		expect(completed[0].id).toBe(queued.id);
		expect(completed[0].data).toMatchObject({
			failed: true,
			reason: expect.stringMatching(/spend cap/),
			completed: 0,
			total: 3
		});
		const [title] = await titles();
		expect(title).toMatch(/^Narrating "Tides" stopped before the end\. /);
	});

	it('says there was no text rather than that everything was narrated', async () => {
		await db.update(scenes).set({ bodyMd: '' });
		const { handlers } = harness();
		await handlers.narrate([job({ userId: ownerId, storyId, timeZone: 'UTC' })]);
		expect(await titles()).toEqual([
			'There was no text to narrate in "Tides", so nothing was read.'
		]);
	});

	it('does not say there was no text when every scene was deleted while it ran', async () => {
		const reply = handler;
		handler = (req, res) => {
			if (speechCalls().length !== 1) return reply(req, res);
			void pool.query('delete from scenes where chapter_id is null').then(() => reply(req, res));
		};
		await db.delete(scenes).where(eq(scenes.chapterId, chapterId));
		const { handlers } = harness();
		await handlers.narrate([job({ userId: ownerId, storyId, timeZone: 'UTC' })]);
		expect(await titles()).toEqual(['Narrating "Tides" ended because its scenes were deleted.']);
	});

	it('settles as failed, saying why, when the story is deleted before it starts', async () => {
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, storyId));
		const { handlers, completed } = harness();
		const queued = job({ userId: ownerId, storyId, timeZone: 'UTC' });
		await handlers.narrate([queued]);
		expect(completed).toEqual([
			{ id: queued.id, data: { failed: true, reason: STORY_DELETED_MESSAGE } }
		]);
		expect(speechCalls()).toHaveLength(0);
		expect(await titles()).toEqual(['Narrating did not start because the story was deleted.']);
	});

	it('settles as failed, saying why, when the chapter is deleted before it starts', async () => {
		await deleteChapter(db, ownerId, chapterId);
		const { handlers, completed } = harness();
		const queued = job({ userId: ownerId, storyId, chapterId, timeZone: 'UTC' });
		await handlers.narrate([queued]);
		expect(completed).toEqual([
			{ id: queued.id, data: { failed: true, reason: CHAPTER_DELETED_MESSAGE } }
		]);
		expect(speechCalls()).toHaveLength(0);
		expect(await titles()).toEqual([
			'Narrating a chapter of "Tides" did not start because the chapter was deleted.'
		]);
	});

	it('says the story was deleted rather than finished', async () => {
		const { handlers, completed } = harness();
		const reply = handler;
		handler = (req, res) => {
			if (speechCalls().length !== 1) return reply(req, res);
			void pool
				.query('update stories set deleted_at = now() where id = $1', [storyId])
				.then(() => reply(req, res));
		};
		await handlers.narrate([job({ userId: ownerId, storyId, timeZone: 'UTC' })]);
		expect(completed[0].data).toMatchObject({ failed: true, reason: STORY_DELETED_MESSAGE });
		expect(await titles()).toEqual(['Narrating "Tides" stopped because the story was deleted.']);
	});

	it('says the chapter was deleted rather than finished', async () => {
		const { handlers, completed } = harness();
		const reply = handler;
		handler = (req, res) => {
			if (speechCalls().length !== 1) return reply(req, res);
			void deleteChapter(db, ownerId, chapterId).then(() => reply(req, res));
		};
		await handlers.narrate([job({ userId: ownerId, storyId, chapterId, timeZone: 'UTC' })]);
		expect(completed[0].data).toMatchObject({ failed: true, reason: CHAPTER_DELETED_MESSAGE });
		expect(await titles()).toEqual([
			'Narrating "Tides: Arrival" stopped because the chapter was deleted.'
		]);
	});

	function throwingHarness(state: string | null = null) {
		const completed: { id: string; data: unknown }[] = [];
		const boss = {
			async complete(_queue: string, id: string, data: unknown) {
				completed.push({ id, data });
				return null;
			},
			async send() {
				return null;
			},
			async getJobById() {
				return state ? { state, startedOn: new Date() } : null;
			}
		} as unknown as WorkerDeps['boss'];
		const handlers = createHandlers({
			db,
			boss,
			origin: 'https://codex.test',
			services: {
				narrate: async (_db, input) => {
					// After a stop, wait for the run signal to settle as the real
					// run would before its read fails.
					if (input.signal?.aborted === false && state) {
						await new Promise((resolve) => setTimeout(resolve, 20));
					}
					throw new Error('connection terminated');
				}
			}
		});
		return { handlers, completed };
	}

	it('says nothing when it throws after the writer stopped it', async () => {
		const { handlers, completed } = throwingHarness('cancelled');
		await handlers.narrate([expiredJob(2)]);
		expect(completed).toEqual([]);
		expect(await titles()).toEqual([]);
	});

	it('treats a throw after an expiry as the expiry, not as a failure', async () => {
		const { handlers, completed } = throwingHarness('active');
		await expect(handlers.narrate([expiredJob(0)])).rejects.toThrow('connection terminated');
		expect(await titles()).toEqual([]);
		await handlers.narrate([expiredJob(2)]);
		expect(completed).toEqual([]);
		const [title] = await titles();
		expect(title).toMatch(/^Narrating "Tides" stopped before the end because it took too long/);
	});

	it('runs again after an unexpected error, saying nothing until the last try', async () => {
		const { handlers, completed } = throwingHarness();
		await expect(
			handlers.narrate([job({ userId: ownerId, storyId, timeZone: 'UTC' })])
		).rejects.toThrow('connection terminated');
		expect(completed).toEqual([]);
		expect(await titles()).toEqual([]);
	});

	it('settles as failed and tells the writer when the last try fails unexpectedly', async () => {
		const { handlers, completed } = throwingHarness();
		const last = { ...job({ userId: ownerId, storyId, timeZone: 'UTC' }), retryCount: 2 };
		await handlers.narrate([last]);
		expect(completed).toEqual([
			{ id: last.id, data: { failed: true, reason: expect.stringMatching(/went wrong/) } }
		]);
		const [title] = await titles();
		expect(title).toMatch(/^Narrating "Tides" stopped before the end\. Something went wrong/);
	});

	it('says nothing and records no failure when it is stopped', async () => {
		const completed: unknown[] = [];
		const boss = {
			async complete(_queue: string, id: string, data: unknown) {
				completed.push({ id, data });
				return null;
			},
			async send() {
				return null;
			},
			async getJobById() {
				return { state: 'cancelled', startedOn: new Date() };
			}
		} as unknown as WorkerDeps['boss'];
		const handlers = createHandlers({
			db,
			boss,
			origin: 'https://codex.test',
			services: {
				narrate: async () => ({ outcome: 'stopped', scenes: 3, completed: 1, made: 2 })
			}
		});
		await handlers.narrate([job({ userId: ownerId, storyId, timeZone: 'UTC' })]);
		expect(completed).toEqual([]);
		expect(await titles()).toEqual([]);
	});

	function stoppedHarness(state: string) {
		const boss = {
			async complete() {
				return null;
			},
			async send() {
				return null;
			},
			async getJobById() {
				return { state, startedOn: new Date() };
			}
		} as unknown as WorkerDeps['boss'];
		return createHandlers({
			db,
			boss,
			origin: 'https://codex.test',
			services: {
				narrate: async (_db, input) => {
					await new Promise((resolve) => setTimeout(resolve, 20));
					expect(input.signal?.aborted).toBe(true);
					return { outcome: 'stopped', scenes: 3, completed: 1, made: 2 };
				}
			}
		});
	}

	function expiredJob(retryCount: number) {
		const controller = new AbortController();
		controller.abort();
		return {
			...job({ userId: ownerId, storyId, timeZone: 'UTC' }),
			retryCount,
			signal: controller.signal
		};
	}

	it('tells the writer when the last try runs out of time', async () => {
		await stoppedHarness('active').narrate([expiredJob(2)]);
		const [title] = await titles();
		expect(title).toMatch(/^Narrating "Tides" stopped before the end because it took too long/);
	});

	it('says nothing when a try that will run again runs out of time', async () => {
		await stoppedHarness('active').narrate([expiredJob(0)]);
		expect(await titles()).toEqual([]);
	});

	it('says nothing when the writer stops the last try', async () => {
		await stoppedHarness('cancelled').narrate([expiredJob(2)]);
		expect(await titles()).toEqual([]);
	});

	it('is run again when the service is busy, saying nothing yet', async () => {
		handler = (_req, res) => {
			res.writeHead(503, { 'content-type': 'application/json' });
			res.end('{}');
		};
		const { handlers, completed } = harness();
		await expect(
			handlers.narrate([job({ userId: ownerId, storyId, timeZone: 'UTC' })])
		).rejects.toThrow();
		expect(completed).toEqual([]);
		expect(await titles()).toEqual([]);
	});
});
