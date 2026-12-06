import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { scenes, speechUsage, stories, universes, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { speechChunkHash, speechChunks } from '../../src/lib/speech-text';
import { ensureTestDatabase } from './test-db';

// Listening to a scene in a service voice: the real endpoint against the test
// database, with the speech service played by a fake server over HTTP.

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});

process.env.APP_SECRET = process.env.APP_SECRET || 'speech-listen-secret';

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { encryptSecret } = await import('#lib/server/crypto');
const { saveEgressPolicy } = await import('#lib/server/llm/egress');
const { speechSpendThisMonth } = await import('#lib/server/tts/usage');
const { GET } = await import('../../src/routes/api/scenes/[id=uuid]/speech/[chunk]/+server');
const speechInfo = await import('../../src/routes/api/speech/+server');

const KEY = 'sk_listen-key';
const MODEL = 'eleven_multilingual_v2';
const FORMAT = 'mp3_44100_64';
const BODY = 'The first paragraph.\n\nThe *second* paragraph, longer.\n\nTODO: not read\n\nThird.';

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;
let server: Server;
let fakeEndpoint: string;
let handler: Handler;
let seen: { url: string; body: Record<string, unknown> }[] = [];

let ownerId: string;
let strangerId: string;
let sceneId: string;
let storyId: string;
let universeId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
	server = createServer((req, res) => {
		let body = '';
		req.on('data', (part) => (body += part));
		req.on('end', () => {
			seen.push({ url: req.url ?? '', body: body ? JSON.parse(body) : {} });
			handler(req, res, body);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	fakeEndpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

function voiceConfig(extra: Record<string, unknown> = {}) {
	return {
		provider: 'elevenlabs',
		endpoint: fakeEndpoint,
		apiKeyEnc: encryptSecret(KEY),
		voice: { id: 'voice-1', name: 'Narrator' },
		...extra
	};
}

async function setVoice(userId: string, extra: Record<string, unknown> = {}) {
	await db
		.update(users)
		.set({ voiceConfig: voiceConfig(extra) })
		.where(eq(users.id, userId));
}

beforeEach(async () => {
	await pool.query(
		'truncate table speech_usage, scenes, chapters, stories, universes, users cascade'
	);
	await saveEgressPolicy(db, { policy: 'open', allowlist: [] });
	const [owner] = await db
		.insert(users)
		.values({ email: 'listen@example.com', displayName: 'L', passwordHash: 'x', role: 'user' })
		.returning();
	ownerId = owner.id;
	const [stranger] = await db
		.insert(users)
		.values({ email: 'listen2@example.com', displayName: 'L2', passwordHash: 'x', role: 'user' })
		.returning();
	strangerId = stranger.id;
	const [universe] = await db.insert(universes).values({ ownerId, name: 'U' }).returning();
	const [story] = await db
		.insert(stories)
		.values({ universeId: universe.id, ownerId, title: 'S' })
		.returning();
	const [scene] = await db
		.insert(scenes)
		.values({ storyId: story.id, globalPosition: 1, bodyMd: BODY })
		.returning();
	sceneId = scene.id;
	storyId = story.id;
	universeId = universe.id;
	await setVoice(ownerId, { pricePer1kCharsUsd: 1, spendCapUsd: 1 });
	seen = [];
	handler = (_req, res) => {
		res.writeHead(200, {
			'content-type': 'audio/mpeg',
			'request-id': `req-${seen.length}`,
			'character-cost': '20'
		});
		res.end('AUDIO');
	};
});

afterAll(async () => {
	await pool.query(`delete from app_settings where key = 'llm-egress'`);
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	await pool.end();
});

const chunkTexts = () => speechChunks(BODY, 10_000).map((chunk) => chunk.text);
const hashOf = (text: string, voice = 'voice-1') =>
	speechChunkHash(text, {
		provider: 'elevenlabs',
		server: fakeEndpoint,
		voice,
		model: MODEL,
		format: FORMAT
	});

async function listen(
	chunk: number,
	opts: {
		user?: string;
		hash?: string;
		prev?: string;
		scene?: string;
		signal?: AbortSignal;
		timeZone?: string;
		header?: string | null;
	} = {}
) {
	const url = new URL(`http://codex.test/api/scenes/${opts.scene ?? sceneId}/speech/${chunk}`);
	url.searchParams.set('hash', opts.hash ?? hashOf(chunkTexts()[chunk] ?? ''));
	if (opts.prev) url.searchParams.set('prev', opts.prev);
	const header = opts.header === undefined ? '1' : opts.header;
	const request = new Request(url, {
		signal: opts.signal,
		headers: header === null ? {} : { 'x-codex-speech': header }
	});
	const res = (await GET({
		params: { id: opts.scene ?? sceneId, chunk: String(chunk) },
		url,
		request,
		locals: { user: { id: opts.user ?? ownerId } },
		cookies: { get: () => opts.timeZone }
	} as never)) as Response;
	return res;
}

async function usageRows() {
	return db.select().from(speechUsage).orderBy(speechUsage.createdAt);
}

describe('GET /api/scenes/[id]/speech/[chunk]', () => {
	it('reads the saved chunk aloud and records what it billed', async () => {
		const res = await listen(1);
		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toBe('audio/mpeg');
		expect(res.headers.get('x-speech-request-id')).toBe('req-1');
		expect(await res.text()).toBe('AUDIO');
		// The text came from the stored scene, markdown and TODO lines removed.
		expect(seen[0].url).toContain('/v1/text-to-speech/voice-1/stream');
		expect(seen[0].body.text).toBe('The second paragraph, longer.');
		const [row] = await usageRows();
		expect(row).toMatchObject({
			userId: ownerId,
			sceneId,
			characters: 20,
			estimated: false,
			costUsd: 0.02,
			requestId: 'req-1',
			voiceId: 'voice-1'
		});
	});

	it('refuses a request without the player header, before anything is sent', async () => {
		expect((await listen(0, { header: null })).status).toBe(403);
		expect((await listen(0, { header: '0' })).status).toBe(403);
		expect(seen).toHaveLength(0);
		expect(await usageRows()).toHaveLength(0);
	});

	it('passes on only an audio content type', async () => {
		handler = (_req, res) => {
			res.writeHead(200, { 'content-type': 'audio/mpeg; charset=binary', 'request-id': 'r' });
			res.end('AUDIO');
		};
		expect((await listen(0)).headers.get('content-type')).toBe('audio/mpeg; charset=binary');
		handler = (_req, res) => {
			res.writeHead(200, { 'content-type': 'application/octet-stream', 'request-id': 'r' });
			res.end('AUDIO');
		};
		const res = await listen(0);
		expect(res.headers.get('content-type')).toBe('audio/mpeg');
		await res.text();
	});

	it('keeps the reservation when the service accepted but answered with no audio', async () => {
		handler = (_req, res) => {
			res.writeHead(200, { 'content-type': 'text/html' });
			res.end('<html>proxy page</html>');
		};
		const res = await listen(0);
		expect(res.status).toBe(502);
		expect((await res.json()).kind).toBe('bad-reply');
		const [row] = await usageRows();
		expect(row.characters).toBe(20);
		expect(row.estimated).toBe(true);
	});

	it('passes the previous request ids on, and refuses malformed ones', async () => {
		await (await listen(1, { prev: 'req-a,req-b' })).text();
		expect(seen[0].body.previous_request_ids).toEqual(['req-a', 'req-b']);
		expect((await listen(1, { prev: 'a,b,c,d' })).status).toBe(400);
		expect((await listen(1, { prev: 'has space' })).status).toBe(400);
		expect(seen).toHaveLength(1);
	});

	it('refuses with 409 when the saved text differs from what the player expects', async () => {
		const res = await listen(0, { hash: hashOf('The first paragraph, edited.') });
		expect(res.status).toBe(409);
		expect((await res.json()).kind).toBe('changed');
		expect(seen).toHaveLength(0);
		expect(await usageRows()).toHaveLength(0);
	});

	it('refuses a chunk index past the end of the saved scene', async () => {
		const res = await listen(3, { hash: hashOf('Fourth.') });
		expect(res.status).toBe(409);
		expect(seen).toHaveLength(0);
	});

	it('refuses a hash made for another voice', async () => {
		const res = await listen(0, { hash: hashOf(chunkTexts()[0], 'voice-2') });
		expect(res.status).toBe(409);
	});

	it('refuses a writer who cannot open the scene, without spending their credits', async () => {
		await setVoice(strangerId);
		const res = await listen(0, { user: strangerId });
		expect(res.status).toBe(404);
		expect(seen).toHaveLength(0);
		expect(await usageRows()).toHaveLength(0);
	});

	it('refuses when no service voice is set', async () => {
		await db.update(users).set({ voiceConfig: {} }).where(eq(users.id, ownerId));
		const res = await listen(0);
		expect(res.status).toBe(400);
		expect((await res.json()).kind).toBe('no-service');
	});

	it('refuses once this month has spent the cap, before anything is sent', async () => {
		await db.insert(speechUsage).values({
			userId: ownerId,
			provider: 'elevenlabs',
			model: MODEL,
			voiceId: 'voice-1',
			characters: 990,
			estimated: false,
			pricePer1kCharsUsd: 1,
			costUsd: 0.99
		});
		// "The first paragraph." is 20 characters: $0.02, over the $0.01 left.
		const res = await listen(0);
		expect(res.status).toBe(402);
		const body = await res.json();
		expect(body.kind).toBe('cap');
		expect(body.message).toContain('monthly spend cap');
		expect(seen).toHaveLength(0);
	});

	it('reads nothing with a cap of 0', async () => {
		await setVoice(ownerId, { pricePer1kCharsUsd: 1, spendCapUsd: 0 });
		const res = await listen(0);
		expect(res.status).toBe(402);
		expect((await res.json()).message).toContain('Your monthly spend cap is $0');
		expect(seen).toHaveLength(0);
	});

	it('refuses with a cap and no price, before anything is sent', async () => {
		await setVoice(ownerId, { spendCapUsd: 5 });
		const res = await listen(0);
		expect(res.status).toBe(402);
		const body = await res.json();
		expect(body.kind).toBe('no-price');
		expect(body.message).toContain('no price per 1,000 characters');
		expect(seen).toHaveLength(0);
		expect(await db.select().from(speechUsage)).toHaveLength(0);
	});

	it('does not count last month toward the cap', async () => {
		await db.insert(speechUsage).values({
			userId: ownerId,
			provider: 'elevenlabs',
			model: MODEL,
			voiceId: 'voice-1',
			characters: 5000,
			estimated: false,
			pricePer1kCharsUsd: 1,
			costUsd: 5,
			createdAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
		});
		const res = await listen(0);
		expect(res.status).toBe(200);
		await res.text();
	});

	it('lets only one of two requests at once take the last of the allowance', async () => {
		// $0.03 left; each chunk costs $0.02.
		await setVoice(ownerId, { pricePer1kCharsUsd: 1, spendCapUsd: 0.05 });
		await db.insert(speechUsage).values({
			userId: ownerId,
			provider: 'elevenlabs',
			model: MODEL,
			voiceId: 'voice-1',
			characters: 20,
			estimated: false,
			pricePer1kCharsUsd: 1,
			costUsd: 0.02
		});
		// A slow insert widens the gap between the check and the reservation, so
		// without the lock every request would read the same spend and pass.
		await pool.query(`create function test_slow_insert() returns trigger language plpgsql as $$
			begin perform pg_sleep(0.2); return new; end $$`);
		await pool.query(`create trigger test_slow_insert before insert on speech_usage
			for each row execute function test_slow_insert()`);
		try {
			const results = await Promise.all([listen(0), listen(0), listen(0)]);
			const statuses = results.map((res) => res.status).sort();
			expect(statuses).toEqual([200, 402, 402]);
			await Promise.all(results.map((res) => res.text()));
			expect(seen).toHaveLength(1);
		} finally {
			await pool.query('drop trigger if exists test_slow_insert on speech_usage');
			await pool.query('drop function if exists test_slow_insert()');
		}
	});

	it('records characters without a price or a cap, and does not block', async () => {
		await setVoice(ownerId);
		const res = await listen(0);
		expect(res.status).toBe(200);
		await res.text();
		const [row] = await usageRows();
		expect(row.characters).toBe(20);
		expect(row.costUsd).toBeNull();
		expect(await speechSpendThisMonth(db, ownerId, 'UTC')).toEqual({ costUsd: 0, characters: 20 });
	});

	it('counts characters read before a price was set at the price now, against the cap', async () => {
		// 990 characters read with no price, then a $1 price and a $1 cap.
		await db.insert(speechUsage).values({
			userId: ownerId,
			provider: 'elevenlabs',
			model: MODEL,
			voiceId: 'voice-1',
			characters: 990,
			estimated: false,
			pricePer1kCharsUsd: null,
			costUsd: null
		});
		await setVoice(ownerId, { pricePer1kCharsUsd: 1, spendCapUsd: 1 });
		expect(await speechSpendThisMonth(db, ownerId, 'UTC', 1)).toEqual({
			costUsd: 0.99,
			characters: 990
		});
		// "The first paragraph." is 20 characters: $0.02, over the $0.01 left.
		const res = await listen(0);
		expect(res.status).toBe(402);
		expect((await res.json()).kind).toBe('cap');
		expect(seen).toHaveLength(0);
	});

	it('says why in plain words when the service refuses, and records nothing', async () => {
		handler = (_req, res) => {
			res.writeHead(401, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ detail: { status: 'quota_exceeded', message: 'Out of credits' } }));
		};
		const res = await listen(0);
		expect(res.status).toBe(502);
		const body = await res.json();
		expect(body.kind).toBe('quota');
		expect(body.message).toContain('credits');
		expect(await usageRows()).toHaveLength(0);
	});

	it('names a bad key and a missing voice', async () => {
		handler = (_req, res) => res.writeHead(401).end('{"detail":{"status":"invalid_api_key"}}');
		expect((await (await listen(0)).json()).kind).toBe('auth');
		handler = (_req, res) => res.writeHead(404).end('{"detail":{"status":"voice_not_found"}}');
		expect((await (await listen(0)).json()).kind).toBe('voice-not-found');
	});

	it('cuts the reply off, not short, when the service drops partway', async () => {
		handler = (_req, res) => {
			res.writeHead(200, { 'content-type': 'audio/mpeg', 'request-id': 'req-x' });
			res.write('PART');
			setTimeout(() => res.destroy(), 20);
		};
		const res = await listen(0);
		expect(res.status).toBe(200);
		await expect(res.text()).rejects.toThrow();
		// The service answered, so the request was billed and stays counted.
		const [row] = await usageRows();
		expect(row.requestId).toBe('req-x');
		expect(row.costUsd).toBeCloseTo(0.02);
	});

	it('frees the reservation of a request stopped before it was sent', async () => {
		const controller = new AbortController();
		controller.abort();
		const res = await listen(0, { signal: controller.signal });
		expect(res.status).toBe(499);
		expect(await usageRows()).toHaveLength(0);
		expect(seen).toHaveLength(0);
	});

	it('keeps the reservation of a request stopped after it was sent', async () => {
		const controller = new AbortController();
		handler = () => controller.abort();
		const res = await listen(0, { signal: controller.signal });
		expect(res.status).toBe(499);
		expect(await usageRows()).toHaveLength(1);
	});

	it('closes the request to the service when the listener goes away', async () => {
		let closed = false;
		handler = (req, res) => {
			res.writeHead(200, { 'content-type': 'audio/mpeg' });
			res.write('PART');
			res.on('close', () => (closed = true));
		};
		const controller = new AbortController();
		const res = await listen(0, { signal: controller.signal });
		const reader = res.body!.getReader();
		await reader.read();
		controller.abort();
		await reader.cancel().catch(() => {});
		await vi.waitFor(() => expect(closed).toBe(true));
	});
});

describe('GET /api/speech', () => {
	it('gives the service voice without the key, or null for the device voice', async () => {
		const res = await speechInfo.GET({
			locals: { user: { id: ownerId } },
			url: new URL(`http://codex.test/api/speech?scene=${sceneId}`)
		} as never);
		const text = await res.text();
		expect(text).not.toContain(KEY);
		expect(JSON.parse(text).service).toEqual({
			service: 'ElevenLabs',
			provider: 'elevenlabs',
			server: fakeEndpoint,
			voiceId: 'voice-1',
			voiceName: 'Narrator',
			model: MODEL,
			format: FORMAT,
			limit: 10_000
		});
		await db
			.update(users)
			.set({ voiceConfig: voiceConfig({ voice: undefined }) })
			.where(eq(users.id, ownerId));
		const device = await speechInfo.GET({
			locals: { user: { id: ownerId } },
			url: new URL(`http://codex.test/api/speech?scene=${sceneId}`)
		} as never);
		expect((await device.json()).service).toBeNull();
	});

	it('offers the service voice once its key is removed, playing saved audio only', async () => {
		await db
			.update(users)
			.set({ voiceConfig: voiceConfig({ apiKeyEnc: null }) })
			.where(eq(users.id, ownerId));
		const res = await speechInfo.GET({
			locals: { user: { id: ownerId } },
			url: new URL(`http://codex.test/api/speech?scene=${sceneId}`)
		} as never);
		const body = await res.json();
		expect(body.service).toMatchObject({ provider: 'elevenlabs', voiceId: 'voice-1' });
		expect(body.notice).toMatch(/no API key saved/);
		// Nothing saved here: the paragraph is refused as before, with why.
		const refused = await listen(0);
		expect(refused.status).toBe(400);
		expect(await refused.json()).toMatchObject({
			kind: 'no-service',
			message: expect.stringMatching(/no API key saved/)
		});
		expect(seen).toHaveLength(0);
	});
});

describe('the voice chosen for the story or universe', () => {
	const info = async (scene?: string, user = ownerId) => {
		const url = new URL('http://codex.test/api/speech');
		if (scene) url.searchParams.set('scene', scene);
		return speechInfo.GET({ locals: { user: { id: user } }, url } as never);
	};
	const setScopeVoice = async (
		table: typeof stories | typeof universes,
		id: string,
		voice: Record<string, unknown>
	) => {
		await db.update(table).set({ voiceConfig: { voice } }).where(eq(table.id, id));
	};
	const storyVoice = () => ({
		kind: 'provider',
		provider: 'elevenlabs',
		endpoint: fakeEndpoint,
		id: 'story-v',
		name: 'Teller'
	});

	it('gives the player the voice chosen for the scene, and the chunk endpoint reads with it', async () => {
		await setScopeVoice(universes, universeId, {
			kind: 'provider',
			provider: 'elevenlabs',
			endpoint: fakeEndpoint,
			id: 'uni-v',
			name: 'Uni'
		});
		expect((await (await info(sceneId)).json()).service).toMatchObject({ voiceId: 'uni-v' });
		await setScopeVoice(stories, storyId, storyVoice());
		const body = await (await info(sceneId)).json();
		expect(body).toMatchObject({
			service: { voiceId: 'story-v', voiceName: 'Teller' },
			deviceVoiceName: null,
			notice: null
		});

		// The account voice's hash no longer matches: the player reads again.
		expect((await listen(0)).status).toBe(409);
		const res = await listen(0, { hash: hashOf(chunkTexts()[0], 'story-v') });
		expect(res.status).toBe(200);
		await res.text();
		expect(seen[0].url).toContain('/v1/text-to-speech/story-v/');
	});

	it('gives a device voice by name, and the chunk endpoint sends the player back to read it', async () => {
		await setScopeVoice(stories, storyId, { kind: 'device', name: 'Samantha' });
		expect(await (await info(sceneId)).json()).toEqual({
			service: null,
			deviceVoiceName: 'Samantha',
			notice: null
		});
		const res = await listen(0, { hash: hashOf(chunkTexts()[0]) });
		expect(res.status).toBe(409);
		expect((await res.json()).kind).toBe('voice-changed');
		expect(seen).toHaveLength(0);
	});

	it('falls back to the account voice when the chosen one is from another service', async () => {
		await setScopeVoice(stories, storyId, { ...storyVoice(), provider: 'retired-service' });
		const body = await (await info(sceneId)).json();
		expect(body.service).toMatchObject({ voiceId: 'voice-1' });
		// A voice from an unknown service does not parse at all, so it reads
		// as no choice; one from a known service the account left is named.
		expect(body.notice).toBeNull();
	});

	it('passes over a voice saved for another server of the same service', async () => {
		await setScopeVoice(stories, storyId, {
			...storyVoice(),
			endpoint: 'https://speech.example.com'
		});
		const body = await (await info(sceneId)).json();
		expect(body.service).toMatchObject({ voiceId: 'voice-1' });
		expect(body.notice).toMatch(/no longer use/);
		// The chunk endpoint agrees: the story's voice is not sent anywhere.
		expect((await listen(0, { hash: hashOf(chunkTexts()[0], 'story-v') })).status).toBe(409);
		expect(seen).toHaveLength(0);
	});

	it('names a story voice passed over after the account left its service', async () => {
		await setScopeVoice(stories, storyId, storyVoice());
		await db.update(users).set({ voiceConfig: {} }).where(eq(users.id, ownerId));
		const body = await (await info(sceneId)).json();
		expect(body.service).toBeNull();
		expect(body.notice).toMatch(
			/chosen for this story belongs to a voice service you no longer use/
		);
	});

	it('refuses a scene the writer cannot open', async () => {
		expect((await info(sceneId, strangerId)).status).toBe(404);
		expect((await info('not-a-uuid')).status).toBe(404);
		expect((await info()).status).toBe(404);
	});
});

describe('listening through an OpenAI-compatible speech server', () => {
	const OAI = { model: 'tts-1', format: 'mp3' };
	const oaiHash = (text: string, voice = 'af_bella', format = OAI.format) =>
		speechChunkHash(text, {
			provider: 'openai-compatible',
			server: `${fakeEndpoint}/v1`,
			voice,
			model: OAI.model,
			format
		});
	const oaiTexts = () => speechChunks(BODY, 4096).map((chunk) => chunk.text);

	async function setServer(extra: Record<string, unknown> = {}) {
		await db
			.update(users)
			.set({
				voiceConfig: {
					provider: 'openai-compatible',
					endpoint: `${fakeEndpoint}/v1`,
					apiKeyEnc: null,
					voice: { id: 'af_bella', name: 'af_bella' },
					pricePer1kCharsUsd: 0,
					...extra
				}
			})
			.where(eq(users.id, ownerId));
	}

	it('is offered with no key, cut to the protocol limit', async () => {
		await setServer();
		const res = await speechInfo.GET({
			locals: { user: { id: ownerId } },
			url: new URL(`http://codex.test/api/speech?scene=${sceneId}`)
		} as never);
		expect((await res.json()).service).toEqual({
			service: 'OpenAI-compatible speech server',
			provider: 'openai-compatible',
			server: `${fakeEndpoint}/v1`,
			voiceId: 'af_bella',
			voiceName: 'af_bella',
			model: 'tts-1',
			format: 'mp3',
			limit: 4096
		});
	});

	it('reads the chunk with no key and no request id, and counts the characters as estimated', async () => {
		await setServer();
		let auth: string | undefined = 'unset';
		handler = (req, res) => {
			auth = req.headers.authorization;
			res.writeHead(200, { 'content-type': 'application/octet-stream' });
			res.write('AU');
			setTimeout(() => res.end('DIO'), 10);
		};
		const text = oaiTexts()[1];
		const res = await listen(1, { hash: oaiHash(text) });
		expect(res.status).toBe(200);
		// A bare octet-stream is sent on as the format's audio type.
		expect(res.headers.get('content-type')).toBe('audio/mpeg');
		expect(res.headers.get('x-speech-request-id')).toBeNull();
		expect(await res.text()).toBe('AUDIO');
		expect(auth).toBeUndefined();
		expect(seen[0].url).toBe('/v1/audio/speech');
		expect(seen[0].body).toEqual({
			model: 'tts-1',
			input: 'The second paragraph, longer.',
			voice: 'af_bella',
			response_format: 'mp3'
		});
		const [row] = await usageRows();
		expect(row).toMatchObject({
			characters: Array.from(text).length,
			estimated: true,
			requestId: null,
			costUsd: 0
		});
	});

	it('sends the key when one is saved, and maps the format to its type', async () => {
		await setServer({ apiKeyEnc: encryptSecret(KEY), format: 'flac' });
		let auth: string | undefined;
		handler = (req, res) => {
			auth = req.headers.authorization;
			res.writeHead(200, { 'content-length': '5' });
			res.end('AUDIO');
		};
		const text = oaiTexts()[0];
		const res = await listen(0, {
			hash: oaiHash(text, 'af_bella', 'flac')
		});
		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toBe('audio/flac');
		expect(auth).toBe(`Bearer ${KEY}`);
	});

	it('tells the writer what to ask the site admin when the server is not allowed', async () => {
		await setServer();
		await pool.query(`delete from app_settings where key = 'llm-egress'`);
		const res = await listen(0, { hash: oaiHash(oaiTexts()[0]) });
		expect(res.status).toBe(502);
		expect(await res.json()).toEqual({
			kind: 'egress',
			message:
				'Codex is not allowed to connect to 127.0.0.1, because it is on a private or local network. Ask your site admin to allow it in the admin panel, under AI: either choose "Only allow the hosts listed below" and list 127.0.0.1 together with every other service writers use, since nothing else can be reached then, or choose "Allow any address" if only people the admin trusts use this Codex.'
		});
		expect(seen).toHaveLength(0);
		expect(await usageRows()).toHaveLength(0);
	});

	it('refuses a hash made for the same voice on another server', async () => {
		await setServer();
		const text = oaiTexts()[0];
		const other = speechChunkHash(text, {
			provider: 'openai-compatible',
			server: 'http://other.lan:8880',
			voice: 'af_bella',
			model: OAI.model,
			format: OAI.format
		});
		expect((await listen(0, { hash: other })).status).toBe(409);
		// Another server on the same host, under another path.
		const sameHost = speechChunkHash(text, {
			provider: 'openai-compatible',
			server: `${fakeEndpoint}/piper/v1`,
			voice: 'af_bella',
			model: OAI.model,
			format: OAI.format
		});
		expect((await listen(0, { hash: sameHost })).status).toBe(409);
		expect(seen).toHaveLength(0);
	});

	it('is not offered without a base URL', async () => {
		await setServer({ endpoint: '' });
		const res = await speechInfo.GET({
			locals: { user: { id: ownerId } },
			url: new URL(`http://codex.test/api/speech?scene=${sceneId}`)
		} as never);
		expect((await res.json()).service).toBeNull();
	});
});
