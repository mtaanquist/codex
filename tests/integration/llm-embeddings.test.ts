import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { assistantUsage, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { seedEmbeddings, seedUser } from './seed';
import { saveAccountLlmConfig } from './llm-seed';

process.env.APP_SECRET = process.env.APP_SECRET || 'llm-embeddings-test-secret';

const { accountLlmView } = await import('../../src/lib/server/llm/config');
const { embed, testEmbeddings, EmbeddingsDisabledError, EMBED_BATCH_SIZE, embeddingsView } =
	await import('../../src/lib/server/llm/embeddings');
const { saveEmbeddingsConfig, saveEmbeddingsDimensions } =
	await import('../../src/lib/server/llm/embeddings/config');
const { setUseProfile, updateProfile } = await import('../../src/lib/server/connection-profiles');
const { ModelChangedError } = await import('../../src/lib/server/llm/embeddings/embed');
const { egressHttpRequest } = await import('../../src/lib/server/llm/egress');
const { SpendCapError, SpendMeter } = await import('../../src/lib/server/llm/spend');
const { RETRY_DELAYS_MS } = await import('../../src/lib/server/llm/retry');

// The embeddings setting and embed(), against the test database and a fake
// embeddings server on loopback, reached through the real egress transport.

let pool: pg.Pool;
let db: Database;
let userId: string;
let server: Server;
let base: string;
let other: Server;
let otherBase: string;
let otherPort: number;
let requests: { input: string[]; authorization?: string; port?: number }[] = [];
let failNext = 0;
// Whether the fake server reports token counts with its reply.
let reportUsage = true;
// Runs while a request is in flight, before the server replies.
let duringRequest: (() => Promise<void>) | null = null;

const http = egressHttpRequest({ policy: 'open', allowlist: [] });
const noSleep = async () => {};

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
	const handler: Parameters<typeof createServer>[1] = (req, res) => {
		let raw = '';
		req.on('data', (chunk) => (raw += chunk));
		req.on('end', async () => {
			const { input } = JSON.parse(raw) as { input: string[] };
			if (duringRequest) await duringRequest();
			requests.push({
				input,
				authorization: req.headers.authorization,
				port: req.socket.localPort
			});
			if (failNext > 0) {
				failNext -= 1;
				res.writeHead(500).end('busy');
				return;
			}
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify({
					data: input.map((text, index) => ({ embedding: [text.length, index, 0.5, 1], index })),
					...(reportUsage
						? { usage: { prompt_tokens: input.length * 10, total_tokens: input.length * 10 } }
						: {})
				})
			);
		});
	};
	server = createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
	// Another server, on another port of the same machine.
	other = createServer(handler);
	await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
	otherPort = (other.address() as AddressInfo).port;
	otherBase = `http://127.0.0.1:${otherPort}/v1`;
});

beforeEach(async () => {
	await pool.query('truncate table assistant_usage, app_settings, users cascade');
	const user = await seedUser(db, { email: 'w@example.com', displayName: 'Wren' });
	userId = user.id;
	requests = [];
	failNext = 0;
	reportUsage = true;
	duringRequest = null;
});

afterAll(async () => {
	server.closeAllConnections();
	server.close();
	other.closeAllConnections();
	other.close();
	await pool.end();
});

// The Assistant on (its kill switch off) on Claude, which has no embeddings
// endpoint of its own.
async function assistantOn(enabled = true) {
	await saveAccountLlmConfig(db, userId, {
		enabled,
		assistantName: '',
		persona: 'balanced',
		provider: 'anthropic',
		endpoint: '',
		apiKey: 'sk-ant',
		models: {},
		spendCapUsd: 1
	});
}

// An Embeddings profile on the fake server, put in use.
async function setUp(
	fields: Omit<NonNullable<Parameters<typeof seedEmbeddings>[2]>, 'pricePerToken'> & {
		pricePerToken?: number | null;
	} = {}
) {
	const { pricePerToken = 0.0000001, ...rest } = fields;
	return seedEmbeddings(db, userId, {
		endpoint: base,
		apiKey: 'local-key',
		model: 'nomic-embed-text',
		pricePerToken: pricePerToken ?? undefined,
		...rest
	});
}

describe('the embeddings setting', () => {
	it('is off by default and never exposes the key', async () => {
		const view = await embeddingsView(db, userId);
		expect(view).toMatchObject({ enabled: false, ready: false, hasKey: false, profileId: null });
		await assistantOn();
		await setUp();
		const after = await embeddingsView(db, userId);
		expect(after).toMatchObject({
			enabled: true,
			ready: true,
			hasKey: true,
			model: 'nomic-embed-text',
			pricePerToken: 0.0000001
		});
		expect(JSON.stringify(after)).not.toContain('local-key');
		const [row] = await db.select({ c: users.llmConfig }).from(users).where(eq(users.id, userId));
		expect(JSON.stringify(row.c)).not.toContain('local-key');
	});

	it("sits beside the Assistant settings without either save undoing the other, and stops with the Assistant's off switch", async () => {
		await assistantOn();
		await setUp();
		await assistantOn(false);
		expect(await embeddingsView(db, userId)).toMatchObject({
			model: 'nomic-embed-text',
			ready: false
		});
		await saveEmbeddingsConfig(db, userId, { model: 'mxbai-embed-large' });
		expect((await accountLlmView(db, userId)).provider).toBe('anthropic');
		await assistantOn();
		expect((await embeddingsView(db, userId)).model).toBe('mxbai-embed-large');
	});

	it("sends a profile's key only to its server, and remembers the model picked under each profile", async () => {
		await assistantOn();
		const first = await setUp();
		await saveEmbeddingsConfig(db, userId, { model: 'mxbai-embed-large' });
		await setUp({ endpoint: otherBase, apiKey: '', model: 'other-model' });
		expect(await embeddingsView(db, userId)).toMatchObject({
			hasKey: false,
			model: 'other-model',
			pricePerToken: 0.0000001
		});
		await embed(db, userId, ['a'], {}, { http, sleep: noSleep });
		expect(requests.at(-1)).toMatchObject({ port: otherPort, authorization: undefined });
		// Back on the first profile: its key and its model.
		await setUseProfile(db, userId, 'embeddings', first);
		expect(await embeddingsView(db, userId)).toMatchObject({
			hasKey: true,
			model: 'mxbai-embed-large',
			pricePerToken: undefined
		});
		await embed(db, userId, ['a'], {}, { http, sleep: noSleep });
		expect(requests.at(-1)?.authorization).toBe('Bearer local-key');
		// Each usage row names the profile it went through.
		const rows = await db.select().from(assistantUsage);
		expect(rows.at(-1)?.profileId).toBe(first);
	});

	it('refuses a model saved for another profile than the one in use', async () => {
		const first = await setUp();
		await setUp({ endpoint: otherBase });
		expect(
			await saveEmbeddingsConfig(db, userId, { model: 'x', shownProfileId: first })
		).toMatchObject({ ok: false, stale: true });
		await setUseProfile(db, userId, 'embeddings', null);
		expect(await saveEmbeddingsConfig(db, userId, { model: 'x' })).toMatchObject({ ok: false });
		expect(await saveEmbeddingsConfig(db, userId, { enabled: false })).toEqual({ ok: true });
	});

	it('refuses to send once the model or server is not the one a run expects (#1918)', async () => {
		await assistantOn();
		await setUp();
		const { server: current } = await embeddingsView(db, userId);
		const expecting = (expected: { model: string; server: string }) =>
			embed(db, userId, ['a'], { expect: expected }, { http, sleep: noSleep });
		await expect(
			expecting({ model: 'nomic-embed-text', server: 'custom http://gone.example' })
		).rejects.toThrow(ModelChangedError);
		await expect(expecting({ model: 'old-model', server: current })).rejects.toThrow(
			ModelChangedError
		);
		expect(requests).toEqual([]);
		const sent = await expecting({ model: 'nomic-embed-text', server: current });
		expect(sent.server).toBe(current);
		expect(requests).toHaveLength(1);
	});

	it('is not ready on a preset provider until a key is saved', async () => {
		await assistantOn();
		const id = await setUp({ provider: 'openai', apiKey: '', model: 'text-embedding-3-small' });
		expect((await embeddingsView(db, userId)).ready).toBe(false);
		await updateProfile(db, userId, id, { apiKey: 'sk-x' });
		expect((await embeddingsView(db, userId)).ready).toBe(true);
	});

	it('stores a tested size only while the base URL is the one tested, on the model tested', async () => {
		const profileId = await setUp();
		await saveEmbeddingsDimensions(
			db,
			userId,
			{ profileId, endpoint: 'http://x.test/v1', model: 'nomic-embed-text' },
			8
		);
		expect((await embeddingsView(db, userId)).dimensions).toBeUndefined();
		await saveEmbeddingsDimensions(
			db,
			userId,
			{ profileId, endpoint: base, model: 'other-model' },
			8
		);
		expect((await embeddingsView(db, userId)).dimensions).toBeUndefined();
		await saveEmbeddingsDimensions(
			db,
			userId,
			{ profileId, endpoint: base, model: 'nomic-embed-text' },
			8
		);
		expect((await embeddingsView(db, userId)).dimensions).toBe(8);
	});
});

describe('testEmbeddings', () => {
	it('reports and stores the vector size, before embeddings are switched on', async () => {
		await setUp({ enabled: false });
		const result = await testEmbeddings(db, userId, { http });
		expect(result).toEqual({ ok: true, dimensions: 4 });
		expect((await embeddingsView(db, userId)).dimensions).toBe(4);
		// A test is not a billed run, so it leaves no usage row.
		expect(await db.select().from(assistantUsage)).toHaveLength(0);
		// A new model clears the size until it is tested again.
		await setUp({ model: 'mxbai-embed-large' });
		expect((await embeddingsView(db, userId)).dimensions).toBeUndefined();
	});

	it('says what is missing, and what the endpoint said', async () => {
		expect(await testEmbeddings(db, userId, { http })).toEqual({
			ok: false,
			reason: 'Enter a base URL first.'
		});
		await setUp();
		failNext = 1;
		const failed = await testEmbeddings(db, userId, { http });
		expect(failed.ok).toBe(false);
		expect(!failed.ok && failed.reason).toMatch(/Endpoint returned 500/);
	});

	it('is refused by the egress guard for a private address by default', async () => {
		await setUp();
		const result = await testEmbeddings(db, userId);
		expect(result.ok).toBe(false);
		expect(!result.ok && result.reason).toMatch(
			/^Codex is not allowed to connect to 127\.0\.0\.1, because it is on a private or local network\./
		);
	});
});

describe('embed', () => {
	it('is refused while the Assistant kill switch is engaged, and while off', async () => {
		await setUp();
		await expect(embed(db, userId, ['a'], {}, { http })).rejects.toBeInstanceOf(
			EmbeddingsDisabledError
		);
		await assistantOn();
		await setUp({ enabled: false });
		await expect(embed(db, userId, ['a'], {}, { http })).rejects.toBeInstanceOf(
			EmbeddingsDisabledError
		);
		expect(requests).toHaveLength(0);
	});

	it('is refused for a story muted for the Assistant', async () => {
		await assistantOn();
		await setUp();
		const story = await pool.query<{ id: string }>(
			`with u as (
				insert into universes (owner_id, name, slug) values ($1, 'U', 'u') returning id
			)
			insert into stories (universe_id, owner_id, title, slug, llm_config)
			select u.id, $1, 'S', 's', '{"enabled": false}'::jsonb from u returning id`,
			[userId]
		);
		await expect(
			embed(db, userId, ['a'], { storyId: story.rows[0].id }, { http })
		).rejects.toBeInstanceOf(EmbeddingsDisabledError);
		expect(requests).toHaveLength(0);
	});

	it('returns one vector per text in order, in batches, with a priced usage row per request', async () => {
		await assistantOn();
		await setUp();
		const texts = Array.from({ length: EMBED_BATCH_SIZE + 2 }, (_, i) => `text ${i}`);
		const result = await embed(db, userId, texts, {}, { http });
		expect(result.model).toBe('nomic-embed-text');
		expect(result.dimensions).toBe(4);
		expect(result.vectors).toHaveLength(texts.length);
		expect(result.vectors[EMBED_BATCH_SIZE + 1]).toEqual([
			texts[EMBED_BATCH_SIZE + 1].length,
			1,
			0.5,
			1
		]);
		expect(requests.map((r) => r.input.length)).toEqual([EMBED_BATCH_SIZE, 2]);
		expect(requests[0].authorization).toBe('Bearer local-key');
		const rows = await db.select().from(assistantUsage);
		expect(rows).toHaveLength(2);
		expect(rows.every((row) => row.role === 'embeddings' && row.provider === 'custom')).toBe(true);
		expect(rows.map((row) => row.promptTokens).sort()).toEqual([20, EMBED_BATCH_SIZE * 10]);
		expect(rows[0].price).toEqual({ prompt: 0.0000001, completion: 0 });
	});

	it('records null token counts when the server reports none (#2224)', async () => {
		await assistantOn();
		await setUp();
		reportUsage = false;
		await embed(db, userId, ['a text'], {}, { http });
		const rows = await db.select().from(assistantUsage);
		expect(rows).toEqual([
			expect.objectContaining({
				role: 'embeddings',
				model: 'nomic-embed-text',
				provider: 'custom',
				promptTokens: null,
				completionTokens: null,
				estimated: false
			})
		]);
	});

	it('stops a long run when the kill switch is engaged during a request (#1965)', async () => {
		await assistantOn();
		await setUp();
		const texts = Array.from({ length: EMBED_BATCH_SIZE + 2 }, (_, i) => `text ${i}`);
		duringRequest = () => assistantOn(false);
		await expect(embed(db, userId, texts, {}, { http })).rejects.toBeInstanceOf(
			EmbeddingsDisabledError
		);
		expect(requests).toHaveLength(1);
		// The request that was sent is still recorded.
		expect(await db.select().from(assistantUsage)).toHaveLength(1);
	});

	it('stops a long run when its story is muted during a request (#1965)', async () => {
		await assistantOn();
		await setUp();
		const story = await pool.query<{ id: string }>(
			`with u as (
				insert into universes (owner_id, name, slug) values ($1, 'U', 'u') returning id
			)
			insert into stories (universe_id, owner_id, title, slug)
			select u.id, $1, 'S', 's' from u returning id`,
			[userId]
		);
		const storyId = story.rows[0].id;
		const texts = Array.from({ length: EMBED_BATCH_SIZE + 2 }, (_, i) => `text ${i}`);
		duringRequest = async () => {
			await pool.query(
				`update stories set llm_config = '{"enabled": false}'::jsonb where id = $1`,
				[storyId]
			);
		};
		await expect(embed(db, userId, texts, { storyId }, { http })).rejects.toBeInstanceOf(
			EmbeddingsDisabledError
		);
		expect(requests).toHaveLength(1);
	});

	it('retries a server that is busy for a moment', async () => {
		await assistantOn();
		await setUp();
		failNext = 1;
		const result = await embed(db, userId, ['a'], {}, { http, sleep: noSleep });
		expect(result.vectors).toHaveLength(1);
		expect(requests).toHaveLength(2);
	});

	it('stops waiting to retry when the signal aborts', async () => {
		await assistantOn();
		await setUp();
		failNext = 1;
		const controller = new AbortController();
		const stalled = () => {
			controller.abort(new Error('timed out'));
			return new Promise<void>(() => {});
		};
		await expect(
			embed(db, userId, ['a'], { signal: controller.signal }, { http, sleep: stalled })
		).rejects.toThrow('timed out');
		expect(requests).toHaveLength(1);
	});

	it('clears the retry timer when the signal aborts during the wait', async () => {
		await assistantOn();
		await setUp();
		failNext = 1;
		const controller = new AbortController();
		const timers: unknown[] = [];
		const realSet = globalThis.setTimeout;
		const set = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
			fn: () => void,
			ms?: number
		) => {
			const timer = realSet(fn, ms);
			if (ms === RETRY_DELAYS_MS[0]) {
				timers.push(timer);
				queueMicrotask(() => controller.abort(new Error('timed out')));
			}
			return timer;
		}) as typeof setTimeout);
		const clear = vi.spyOn(globalThis, 'clearTimeout');
		try {
			await expect(
				embed(db, userId, ['a'], { signal: controller.signal }, { http })
			).rejects.toThrow('timed out');
			expect(timers).toHaveLength(1);
			expect(clear).toHaveBeenCalledWith(timers[0]);
		} finally {
			set.mockRestore();
			clear.mockRestore();
		}
		expect(requests).toHaveLength(1);
	});

	it('does not resend once the kill switch is engaged during a failed request (#1976)', async () => {
		await assistantOn();
		await setUp();
		failNext = 1;
		duringRequest = () => assistantOn(false);
		await expect(embed(db, userId, ['a'], {}, { http, sleep: noSleep })).rejects.toBeInstanceOf(
			EmbeddingsDisabledError
		);
		expect(requests).toHaveLength(1);
	});

	it('does not resend once the model changes during a failed request (#1976)', async () => {
		await assistantOn();
		await setUp();
		const view = await embeddingsView(db, userId);
		failNext = 1;
		duringRequest = async () => {
			await setUp({ model: 'mxbai-embed-large' });
		};
		await expect(
			embed(
				db,
				userId,
				['a'],
				{ expect: { model: view.model, server: view.server } },
				{ http, sleep: noSleep }
			)
		).rejects.toBeInstanceOf(ModelChangedError);
		expect(requests).toHaveLength(1);
	});

	it('does not resend to the old server after a switch, when the caller expects nothing (#1985)', async () => {
		await assistantOn();
		await setUp();
		failNext = 1;
		duringRequest = async () => {
			await setUp({ endpoint: otherBase, apiKey: 'other-key' });
		};
		await expect(
			embed(db, userId, ['the query'], {}, { http, sleep: noSleep })
		).rejects.toBeInstanceOf(ModelChangedError);
		expect(requests).toHaveLength(1);
		expect(requests.some((r) => r.port === otherPort)).toBe(false);
	});

	it('sends no later batch to the old server after a switch, when the caller expects nothing (#1985)', async () => {
		await assistantOn();
		await setUp();
		const texts = Array.from({ length: EMBED_BATCH_SIZE + 2 }, (_, i) => `text ${i}`);
		duringRequest = async () => {
			duringRequest = null;
			await setUp({ endpoint: otherBase, apiKey: 'other-key' });
		};
		await expect(embed(db, userId, texts, {}, { http })).rejects.toBeInstanceOf(ModelChangedError);
		expect(requests).toHaveLength(1);
	});

	it('does not resend once its story is muted during a failed request (#1986)', async () => {
		await assistantOn();
		await setUp();
		const story = await pool.query<{ id: string }>(
			`with u as (
				insert into universes (owner_id, name, slug) values ($1, 'U', 'u') returning id
			)
			insert into stories (universe_id, owner_id, title, slug)
			select u.id, $1, 'S', 's' from u returning id`,
			[userId]
		);
		const storyId = story.rows[0].id;
		failNext = 1;
		duringRequest = async () => {
			await pool.query(
				`update stories set llm_config = '{"enabled": false}'::jsonb where id = $1`,
				[storyId]
			);
		};
		await expect(
			embed(db, userId, ['a'], { storyId }, { http, sleep: noSleep })
		).rejects.toBeInstanceOf(EmbeddingsDisabledError);
		expect(requests).toHaveLength(1);
	});

	it('never sends a request again once it succeeded, even when recording it fails (#1888)', async () => {
		await assistantOn();
		await setUp({ pricePerToken: 0.001 });
		class FailingMeter extends SpendMeter {
			override record(...args: Parameters<InstanceType<typeof SpendMeter>['record']>) {
				super.record(...args);
				throw new Error('could not record');
			}
		}
		const meter = new FailingMeter({ capUsd: 1 });
		await expect(embed(db, userId, ['a'], { meter }, { http, sleep: noSleep })).rejects.toThrow(
			'could not record'
		);
		expect(requests).toHaveLength(1);
		expect(meter.spentUsd).toBeCloseTo(0.01);
	});

	it('counts against a spend meter, and holds back a request that could pass the cap', async () => {
		await assistantOn();
		await setUp({ pricePerToken: 0.001 });
		const meter = new SpendMeter({ capUsd: 0.05 });
		// Two texts: 20 tokens reported, at 0.001 a token.
		await embed(db, userId, ['first', 'second'], { meter }, { http });
		expect(meter.spentUsd).toBeCloseTo(0.02);
		// 120 characters count as 40 tokens at most: 0.04 more would pass 0.05.
		await expect(embed(db, userId, ['x'.repeat(120)], { meter }, { http })).rejects.toBeInstanceOf(
			SpendCapError
		);
		expect(meter.capReached).toBe(true);
		expect(requests).toHaveLength(1);
	});

	it("never holds a request back at the Assistant's price for a model of the same name (#1909)", async () => {
		await assistantOn();
		await setUp({ pricePerToken: null });
		// The Assistant's price list has a costly model by the same name, which
		// the request would pass the cap at; it is not the embeddings price.
		const meter = new SpendMeter({
			capUsd: 0.01,
			pricing: { 'nomic-embed-text': { prompt: 1, completion: 1 } }
		});
		await embed(db, userId, ['a'], { meter }, { http });
		expect(requests).toHaveLength(1);
		expect(meter.capReached).toBe(false);
		expect(meter.notAppliedMessage).toMatch(/embeddings model has no price/);
	});

	it('holds back an unpriced request once the cap is reached', async () => {
		await assistantOn();
		await setUp({ pricePerToken: null });
		const meter = new SpendMeter({ capUsd: 0.01 });
		meter.hold();
		await expect(embed(db, userId, ['a'], { meter }, { http })).rejects.toBeInstanceOf(
			SpendCapError
		);
		expect(requests).toHaveLength(0);
	});

	it('says the cap could not be applied when the model has no price', async () => {
		await assistantOn();
		await setUp({ pricePerToken: null });
		const meter = new SpendMeter({ capUsd: 1 });
		await embed(db, userId, ['a'], { meter }, { http });
		expect(meter.notApplied).toBe(true);
		expect(meter.notAppliedMessage).toMatch(/embeddings model has no price/);
		const [row] = await db.select().from(assistantUsage);
		expect(row.price).toBeNull();
	});
});
