import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import {
	embeddingIndexes,
	sceneChunks,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';

// The search index route on the account page, and the scene save that queues
// a story's upkeep, against the test database with the queue stubbed.

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});

process.env.APP_SECRET = process.env.APP_SECRET || 'embeddings-index-route-secret';

type Queued = {
	userId: string;
	universeId: string;
	expect: { model: string; server: string; price: number | null };
};
const queued: Queued[] = [];
const cancelled: [string, string][] = [];
const upkeep: string[] = [];
let queueReply: string | 'coalesced' | null = 'job-1';
vi.mock('#lib/server/jobs', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/jobs')>()),
	queueEmbeddingsIndex: vi.fn(async (input: Queued) => {
		queued.push(input);
		return queueReply;
	}),
	cancelEmbeddingsJobs: vi.fn(async (userId: string, universeId: string) => {
		cancelled.push([userId, universeId]);
	}),
	queueStoryEmbeddings: vi.fn(async (storyId: string) => {
		upkeep.push(storyId);
	}),
	queueSceneMentions: vi.fn(async () => {})
}));

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { saveAccountLlmConfig } = await import('#lib/server/llm/config');
const { saveEmbeddingsConfig } = await import('#lib/server/llm/embeddings');
const { resetRateLimits } = await import('#lib/server/rate-limit');
const route = await import('../../src/routes/api/assistant/embeddings-index/+server');
const sceneRoute = await import('../../src/routes/api/scenes/[id=uuid]/+server');

let userId: string;
let universeId: string;
let storyId: string;
let sceneId: string;

async function call(method: 'POST' | 'DELETE', body: unknown): Promise<Response> {
	const handler = method === 'POST' ? route.POST : route.DELETE;
	try {
		return await handler({
			request: new Request('http://localhost/api/assistant/embeddings-index', {
				method,
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			}),
			locals: { user: { id: userId }, session: null }
		} as never);
	} catch (thrown) {
		const status = (thrown as { status?: number }).status;
		if (typeof status !== 'number') throw thrown;
		return new Response(null, { status });
	}
}

async function embeddingsOn(enabled = true) {
	await saveAccountLlmConfig(db, userId, {
		enabled,
		assistantName: '',
		persona: 'balanced',
		provider: 'anthropic',
		endpoint: '',
		apiKey: 'sk-ant',
		models: {}
	});
}

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table scene_chunks, embedding_indexes, scenes, stories, universes, users cascade'
	);
	resetRateLimits();
	queued.length = 0;
	cancelled.length = 0;
	upkeep.length = 0;
	queueReply = 'job-1';
	const [user] = await db
		.insert(users)
		.values({ email: 'idx@example.com', displayName: 'I', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	userId = user.id;
	await embeddingsOn();
	await saveEmbeddingsConfig(db, userId, {
		enabled: true,
		provider: 'custom',
		endpoint: 'http://embeddings.test/v1',
		apiKey: '',
		model: 'fake-embed',
		pricePerToken: 0.000001
	});
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: userId, name: 'Saltmarsh' })
		.returning({ id: universes.id });
	universeId = universe.id;
	const [story] = await db
		.insert(stories)
		.values({ universeId, ownerId: userId, title: 'Tides' })
		.returning({ id: stories.id });
	storyId = story.id;
	const [scene] = await db
		.insert(scenes)
		.values({ storyId, globalPosition: 0, bodyMd: 'x'.repeat(400) })
		.returning({ id: scenes.id });
	sceneId = scene.id;
});

// The settings the estimate is made with in beforeEach.
const ESTIMATED = {
	model: 'fake-embed',
	server: 'custom http://embeddings.test',
	price: 0.000001
};

describe('the search index route', () => {
	it('estimates without turning anything on, then starts a full index', async () => {
		const estimate = await call('POST', { universeId, estimate: true });
		expect(estimate.status).toBe(200);
		expect(await estimate.json()).toMatchObject({
			...ESTIMATED,
			scenes: 1,
			estTokens: 100,
			confirm: false
		});
		expect(await db.select().from(embeddingIndexes)).toEqual([]);
		expect(queued).toEqual([]);

		const started = await call('POST', { universeId, estimated: ESTIMATED });
		expect(await started.json()).toEqual({ ok: true, jobId: 'job-1', title: null });
		// The job carries the model, server and price the writer started it on
		// (#1929, #1952).
		expect(queued).toEqual([{ userId, universeId, expect: ESTIMATED }]);
		expect(await db.select().from(embeddingIndexes)).toHaveLength(1);
	});

	it('starts only on the settings the estimate was made with (#1942)', async () => {
		// No estimate sent back: nothing starts.
		expect((await call('POST', { universeId })).status).toBe(412);
		// The settings moved to another server and price after the estimate.
		await saveEmbeddingsConfig(db, userId, {
			enabled: true,
			provider: 'custom',
			endpoint: 'http://other.test/v1',
			apiKey: '',
			model: 'fake-embed',
			pricePerToken: 0.000002
		});
		expect((await call('POST', { universeId, estimated: ESTIMATED })).status).toBe(412);
		// Only the price differs.
		const fresh = (await (await call('POST', { universeId, estimate: true })).json()) as {
			model: string;
			server: string;
			price: number | null;
		};
		expect(fresh).toMatchObject({ server: 'custom http://other.test', price: 0.000002 });
		const stale = { model: fresh.model, server: fresh.server, price: 0.000001 };
		expect((await call('POST', { universeId, estimated: stale })).status).toBe(412);
		// No price at all reads as null, not as a missing field.
		await saveEmbeddingsConfig(db, userId, {
			enabled: true,
			provider: 'custom',
			endpoint: 'http://other.test/v1',
			apiKey: '',
			model: 'fake-embed',
			pricePerToken: null
		});
		const unpriced = (await (await call('POST', { universeId, estimate: true })).json()) as {
			price: unknown;
		};
		expect(unpriced.price).toBeNull();
		expect(
			(
				await call('POST', {
					universeId,
					estimated: { model: fresh.model, server: fresh.server }
				})
			).status
		).toBe(412);
		expect(queued).toEqual([]);
		expect(await db.select().from(embeddingIndexes)).toEqual([]);
		const started = await call('POST', {
			universeId,
			estimated: { model: fresh.model, server: fresh.server, price: null }
		});
		expect(started.status).toBe(200);
		expect(queued).toEqual([
			{
				userId,
				universeId,
				expect: { model: 'fake-embed', server: 'custom http://other.test', price: null }
			}
		]);
	});

	it('says so when a run is already going, or the queue is down', async () => {
		queueReply = 'coalesced';
		expect((await call('POST', { universeId, estimated: ESTIMATED })).status).toBe(409);
		queueReply = null;
		expect((await call('POST', { universeId, estimated: ESTIMATED })).status).toBe(503);
	});

	it('refuses to start while embeddings are off, and for a universe not the writer own', async () => {
		await embeddingsOn(false);
		expect((await call('POST', { universeId, estimate: true })).status).toBe(403);
		expect((await call('POST', { universeId, estimated: ESTIMATED })).status).toBe(403);
		expect(queued).toEqual([]);
		await embeddingsOn();
		expect((await call('POST', { universeId: crypto.randomUUID() })).status).toBe(404);
		expect((await call('POST', { universeId: 'nope' })).status).toBe(400);
	});

	it('deletes the index, cancelling its jobs first, also with embeddings off', async () => {
		await call('POST', { universeId, estimated: ESTIMATED });
		await db.insert(sceneChunks).values({
			sceneId,
			chunkIndex: 0,
			content: 'x',
			contentHash: 'h',
			model: 'fake-embed',
			server: 'custom http://embeddings.test',
			dimensions: 2,
			embedding: [1, 0],
			sceneUpdatedAt: new Date()
		});
		await embeddingsOn(false);
		const deleted = await call('DELETE', { universeId });
		expect(await deleted.json()).toEqual({ ok: true });
		// Before the rows go, and again after, for a job an automatic start
		// queued in between.
		expect(cancelled).toEqual([
			[userId, universeId],
			[userId, universeId]
		]);
		expect(await db.select().from(embeddingIndexes)).toEqual([]);
		expect(await db.select().from(sceneChunks)).toEqual([]);
	});

	it('deletes the index of a universe whose stories are all in the trash', async () => {
		await call('POST', { universeId, estimated: ESTIMATED });
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, storyId));
		expect((await call('DELETE', { universeId })).status).toBe(200);
		expect(await db.select().from(embeddingIndexes)).toEqual([]);
		// With no index left and no live story, the universe is not found.
		expect((await call('DELETE', { universeId })).status).toBe(404);
	});
});

describe('a scene save', () => {
	async function save(bodyMd: string) {
		return await sceneRoute.PUT({
			params: { id: sceneId },
			request: new Request(`http://localhost/api/scenes/${sceneId}`, {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ bodyMd })
			}),
			locals: { user: { id: userId }, session: null }
		} as never);
	}

	it('queues its story upkeep when the text changed, and not otherwise', async () => {
		expect((await save('The sea.')).status).toBe(200);
		expect(upkeep).toEqual([storyId]);
		await save('The sea.');
		expect(upkeep).toEqual([storyId]);
	});
});
