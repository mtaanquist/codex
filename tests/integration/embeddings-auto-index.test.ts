import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { PgBoss, type JobWithMetadata } from 'pg-boss';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import {
	embeddingIndexes,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import type { EmbeddingsProvider } from '../../src/lib/server/llm/embeddings';
import type { ImportPlan } from '../../src/lib/import-markdown';
import { ASSISTANT_QUEUE_OPTIONS, EMBEDDINGS_INDEX_QUEUE } from '../../src/lib/server/queues';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

// A universe's first search index starting on its own once the writer has
// embeddings ready: from the worker's sweep, and from an import, which queues
// on a real pg-boss on the test database (its maintenance timers off).

const bosses: PgBoss[] = [];
vi.mock('pg-boss', async (importOriginal) => {
	const actual = await importOriginal<typeof import('pg-boss')>();
	class TestBoss extends actual.PgBoss {
		constructor(connectionString: string) {
			super({ connectionString, supervise: false, schedule: false });
			bosses.push(this);
		}
	}
	return { ...actual, PgBoss: TestBoss };
});
vi.mock('$app/env/private', async () => ({
	DATABASE_URL: (await import('./test-db')).TEST_DATABASE_URL
}));
vi.mock('#lib/server/db', async () => {
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL: url } = await import('./test-db');
	const testPool = new pg.Pool({ connectionString: url });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});

process.env.APP_SECRET = process.env.APP_SECRET || 'embeddings-auto-index-secret';

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { saveAccountLlmConfig, saveStoryLlmOverride } =
	await import('../../src/lib/server/llm/config');
const { saveEmbeddingsConfig } = await import('../../src/lib/server/llm/embeddings/config');
const {
	indexScenes,
	enableEmbeddingIndex,
	removeEmbeddingIndex,
	embeddingIndexStatus,
	estimateEmbeddingIndex,
	storyIndexOwner,
	universesToAutoIndex,
	EMBED_CONFIRM_TOKENS
} = await import('../../src/lib/server/llm/embeddings/scene-index');
const { runImport } = await import('../../src/lib/server/import-story');
const { createHandlers } = await import('../../src/worker/handlers');
type WorkerDeps = import('../../src/worker/handlers').WorkerDeps;
type EmbeddingsIndexData = import('../../src/worker/handlers').EmbeddingsIndexData;

let inputs: string[][] = [];
const provider: EmbeddingsProvider = {
	async embed(request) {
		inputs.push(request.input);
		return {
			vectors: request.input.map(() => [1, 0, 0]),
			usage: { promptTokens: request.input.length * 10, completionTokens: 0 }
		};
	}
};
const deps = { provider, sleep: async () => {} };

// A story longer than a first index may send without asking.
const LONG = 'The sea. '.repeat(Math.ceil((EMBED_CONFIRM_TOKENS * 5) / 9));

let userId: string;
let universeId: string;
let storyId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
	const boss = new PgBoss(TEST_DATABASE_URL);
	boss.on('error', (error) => console.error(error));
	await boss.start();
	await boss.createQueue(EMBEDDINGS_INDEX_QUEUE, ASSISTANT_QUEUE_OPTIONS);
});

afterAll(async () => {
	for (const b of bosses) await b.stop({ graceful: false });
	await pool.end();
});

async function setUpEmbeddings(id: string) {
	await saveAccountLlmConfig(db, id, {
		enabled: true,
		assistantName: '',
		persona: 'balanced',
		provider: 'anthropic',
		endpoint: '',
		apiKey: 'sk-ant',
		models: {}
	});
	await saveEmbeddingsConfig(db, id, {
		enabled: true,
		provider: 'custom',
		endpoint: 'http://embeddings.test/v1',
		apiKey: '',
		model: 'fake-embed',
		pricePerToken: 0.000001
	});
}

async function makeScene(inStory: string, bodyMd: string, position = 0) {
	const [scene] = await db
		.insert(scenes)
		.values({ storyId: inStory, globalPosition: position, bodyMd, title: `Scene ${position}` })
		.returning({ id: scenes.id });
	return scene.id;
}

beforeEach(async () => {
	await pool.query(
		'truncate table scene_chunks, embedding_indexes, assistant_usage, assistant_job_spend, scenes, stories, universes, app_settings, users cascade'
	);
	inputs = [];
	const [user] = await db
		.insert(users)
		.values({
			email: `w-${randomUUID()}@example.com`,
			displayName: 'W',
			passwordHash: 'x',
			role: 'user'
		})
		.returning({ id: users.id });
	userId = user.id;
	await setUpEmbeddings(userId);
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
});

type Sent = { queue: string; data: EmbeddingsIndexData; options: Record<string, unknown> };

function harness() {
	const sent: Sent[] = [];
	const completed: { id: string; data: unknown }[] = [];
	const boss = {
		async complete(_queue: string, id: string, data: unknown) {
			completed.push({ id, data });
			return null;
		},
		async send(queue: string, data: EmbeddingsIndexData, options: Record<string, unknown>) {
			sent.push({ queue, data, options });
			return randomUUID();
		},
		async getJobById() {
			return null;
		}
	} as unknown as WorkerDeps['boss'];
	const handlers = createHandlers({
		db,
		boss,
		origin: 'https://codex.test',
		services: { indexScenes: (d, opts) => indexScenes(d, { ...opts, deps }) }
	});
	return { handlers, sent, completed };
}

function job<T>(data: T): JobWithMetadata<T> {
	return {
		id: randomUUID(),
		name: EMBEDDINGS_INDEX_QUEUE,
		data,
		signal: new AbortController().signal,
		startedOn: new Date(),
		retryCount: 0,
		retryLimit: 2
	} as JobWithMetadata<T>;
}

const firstIndexes = (sent: Sent[]) => sent.filter((s) => 'universeId' in s.data);
const indexRow = async () =>
	(await db.select().from(embeddingIndexes).where(eq(embeddingIndexes.userId, userId)))[0] ?? null;

describe('the sweep', () => {
	it('queues a first index when embeddings are ready, once, and the job finishes it', async () => {
		await makeScene(storyId, 'The sea was grey.');
		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([
			{
				queue: EMBEDDINGS_INDEX_QUEUE,
				data: {
					userId,
					universeId,
					expect: { model: 'fake-embed', server: 'custom http://embeddings.test', price: 0.000001 },
					auto: true
				},
				options: expect.objectContaining({ singletonKey: `universe:${userId}:${universeId}` })
			}
		]);
		expect((await indexRow())?.completedAt).toBeNull();
		expect(inputs).toEqual([]);

		// Already on: the next sweep leaves it alone.
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toHaveLength(1);

		await handlers.embeddingsIndex([job(firstIndexes(sent)[0].data)]);
		expect(inputs).toEqual([['The sea was grey.']]);
		expect(await storyIndexOwner(db, storyId)).toBe(userId);
	});

	it('picks up a universe once it gets its first scene text, not before', async () => {
		const id = await makeScene(storyId, '   ');
		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([]);
		expect(await indexRow()).toBeNull();

		await db.update(scenes).set({ bodyMd: 'The fire.' }).where(eq(scenes.id, id));
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toHaveLength(1);
	});

	it('picks up universes written before embeddings were set up', async () => {
		await saveEmbeddingsConfig(db, userId, { enabled: false });
		await makeScene(storyId, 'The sea.');
		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([]);

		await saveEmbeddingsConfig(db, userId, { enabled: true });
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toHaveLength(1);
	});

	it('leaves a large first index waiting for the writer, with its estimate', async () => {
		await makeScene(storyId, LONG);
		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([]);
		expect(inputs).toEqual([]);
		const [status] = await embeddingIndexStatus(db, userId);
		expect(status).toMatchObject({ universeId, state: 'partial', indexed: 0, scenes: 1 });
		expect((await estimateEmbeddingIndex(db, userId, { universeId })).confirm).toBe(true);

		// It stays waiting: later sweeps do not start it.
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([]);
	});

	it('does not run a queued first index that grew too large before it started', async () => {
		const id = await makeScene(storyId, 'The sea.');
		const { handlers, sent, completed } = harness();
		await handlers.reconcileEmbeddings();
		const [queued] = firstIndexes(sent);
		await db.update(scenes).set({ bodyMd: LONG }).where(eq(scenes.id, id));
		await handlers.embeddingsIndex([job(queued.data)]);
		expect(inputs).toEqual([]);
		expect(completed).toEqual([]);
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('partial');
	});

	it('does not index again a universe whose index the writer deleted', async () => {
		await makeScene(storyId, 'The sea.');
		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		await handlers.embeddingsIndex([job(firstIndexes(sent)[0].data)]);
		await removeEmbeddingIndex(db, userId, universeId);

		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toHaveLength(1);
		expect(await indexRow()).toBeNull();
		expect(await universesToAutoIndex(db)).toEqual([]);

		// Indexing it again from the account page clears that, and keeps it on.
		await enableEmbeddingIndex(db, userId, universeId);
		const [{ llmConfig }] = await db
			.select({ llmConfig: users.llmConfig })
			.from(users)
			.where(eq(users.id, userId));
		expect((llmConfig as { embeddingIndexDeleted?: string[] }).embeddingIndexDeleted).toEqual([]);
	});

	it('skips muted stories and stories and universes in the trash', async () => {
		await makeScene(storyId, 'The sea.');
		const { handlers, sent } = harness();

		await saveStoryLlmOverride(db, storyId, { enabled: false });
		await handlers.reconcileEmbeddings();
		await saveStoryLlmOverride(db, storyId, { enabled: null });

		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, storyId));
		await handlers.reconcileEmbeddings();
		await db.update(stories).set({ deletedAt: null }).where(eq(stories.id, storyId));

		await db.update(universes).set({ deletedAt: new Date() }).where(eq(universes.id, universeId));
		await handlers.reconcileEmbeddings();
		await db.update(universes).set({ deletedAt: null }).where(eq(universes.id, universeId));

		expect(firstIndexes(sent)).toEqual([]);
		expect(await indexRow()).toBeNull();

		// Trashed scenes do not count as text either.
		await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.storyId, storyId));
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([]);
	});

	it('does nothing while the Assistant is switched off', async () => {
		await makeScene(storyId, 'The sea.');
		await pool.query(
			`update users set llm_config = jsonb_set(llm_config, '{enabled}', 'false') where id = $1`,
			[userId]
		);
		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([]);
	});

	it('sends nothing on a model or server the writer did not choose', async () => {
		await makeScene(storyId, 'The sea.');
		const { handlers, sent, completed } = harness();
		await handlers.reconcileEmbeddings();
		const [queued] = firstIndexes(sent);
		// The writer moves to another model before the job starts.
		await saveEmbeddingsConfig(db, userId, { model: 'other-embed', mayClear: ['price'] });
		const run = job(queued.data);
		await handlers.embeddingsIndex([run]);
		expect(inputs).toEqual([]);
		expect(completed).toEqual([
			{ id: run.id, data: { failed: true, reason: expect.stringMatching(/model|server/i) } }
		]);
		expect(await storyIndexOwner(db, storyId)).toBeNull();
	});
});

describe('an import', () => {
	function plan(bodyMd: string): ImportPlan {
		return {
			story: { title: 'Halden', author: null, brief: null, descriptionMd: '' },
			chapters: [],
			unfiled: [{ title: null, status: null, bodyMd }],
			notes: [],
			assets: [],
			problems: []
		};
	}

	async function queuedFor(id: string) {
		const { rows } = await pool.query<{ data: Record<string, unknown> }>(
			`select data from pgboss.job where name = $1 and data @> $2::jsonb`,
			[EMBEDDINGS_INDEX_QUEUE, JSON.stringify({ userId: id })]
		);
		return rows.map((row) => row.data);
	}

	it('queues the universe first index as soon as it finishes', async () => {
		const [fresh] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Halden' })
			.returning({ id: universes.id });
		await runImport(db, { id: fresh.id, ownerId: userId }, plan('The gate opened.'));
		expect(await queuedFor(userId)).toEqual([
			expect.objectContaining({ userId, universeId: fresh.id, auto: true })
		]);
		const [row] = await db
			.select()
			.from(embeddingIndexes)
			.where(eq(embeddingIndexes.universeId, fresh.id));
		expect(row.completedAt).toBeNull();
	});

	it('leaves a long book waiting for the writer', async () => {
		const [fresh] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Long' })
			.returning({ id: universes.id });
		await runImport(db, { id: fresh.id, ownerId: userId }, plan(LONG));
		expect(await queuedFor(userId)).toEqual([]);
		const status = (await embeddingIndexStatus(db, userId)).find((s) => s.universeId === fresh.id);
		expect(status?.state).toBe('partial');
	});

	it('starts nothing when embeddings are not set up', async () => {
		await saveEmbeddingsConfig(db, userId, { enabled: false });
		const [fresh] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Off' })
			.returning({ id: universes.id });
		await runImport(db, { id: fresh.id, ownerId: userId }, plan('The gate opened.'));
		expect(await queuedFor(userId)).toEqual([]);
		expect(
			await db.select().from(embeddingIndexes).where(eq(embeddingIndexes.universeId, fresh.id))
		).toEqual([]);
	});
});
