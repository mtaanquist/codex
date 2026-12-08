import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { PgBoss, type JobWithMetadata } from 'pg-boss';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import {
	embeddingIndexes,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import * as schema from '../../src/lib/server/db/schema';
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
			super({ connectionString, supervise: false, schedule: false, max: 2 });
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
	startAutoIndex,
	universesToAutoIndex,
	EMBED_CONFIRM_TOKENS
} = await import('../../src/lib/server/llm/embeddings/scene-index');
const { runImport } = await import('../../src/lib/server/import-story');
const { createHandlers } = await import('../../src/worker/handlers');
type WorkerDeps = import('../../src/worker/handlers').WorkerDeps;
type EmbeddingsIndexData = import('../../src/worker/handlers').EmbeddingsIndexData;
type AutoIndexJob = import('../../src/lib/server/llm/embeddings/scene-index').AutoIndexJob;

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

function harness(on: Database = db) {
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
		db: on,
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

async function llmConfigOf(id: string) {
	const [row] = await db.select({ llmConfig: users.llmConfig }).from(users).where(eq(users.id, id));
	return row.llmConfig as { embeddingIndexDeleted?: string[]; embeddingAutoIndexSince?: string };
}
const deletedList = async () => (await llmConfigOf(userId)).embeddingIndexDeleted ?? [];
const startedSince = async (id: string) => (await llmConfigOf(id)).embeddingAutoIndexSince;

// Until this many queries of this database wait on a row lock.
async function waitForLockWait(count = 1) {
	for (let i = 0; i < 200; i++) {
		const { rows } = await pool.query(
			`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`
		);
		if (rows.length >= count) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error('Nothing waited on a lock.');
}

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
		expect((await indexRow())?.completedAt).toBeNull();
		const [status] = await embeddingIndexStatus(db, userId);
		expect(status).toMatchObject({ universeId, state: 'partial', indexed: 0, scenes: 1 });
		expect((await estimateEmbeddingIndex(db, userId, { universeId })).confirm).toBe(true);

		// It stays waiting: later sweeps do not start it.
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([]);
		expect(await universesToAutoIndex(db)).toEqual([]);
	});

	it('does not let a large universe hold up the small ones', async () => {
		await makeScene(storyId, LONG);
		const [small] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Small' })
			.returning({ id: universes.id });
		const [smallStory] = await db
			.insert(stories)
			.values({ universeId: small.id, ownerId: userId, title: 'Small' })
			.returning({ id: stories.id });
		await makeScene(smallStory.id, 'The fire.');
		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent).map((s) => s.data.universeId)).toEqual([small.id]);
		const states = new Map(
			(await embeddingIndexStatus(db, userId)).map((s) => [s.universeId, s.state])
		);
		expect(states.get(universeId)).toBe('partial');
	});

	it('starts nothing when universes together are too large, until what is left fits', async () => {
		// Each under what a first index may send without asking, together over.
		const half = 'The sea. '.repeat(Math.ceil((EMBED_CONFIRM_TOKENS * 4 * 0.6) / 9));
		await makeScene(storyId, half);
		const [second] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Second' })
			.returning({ id: universes.id });
		const [secondStory] = await db
			.insert(stories)
			.values({ universeId: second.id, ownerId: userId, title: 'Second' })
			.returning({ id: stories.id });
		await makeScene(secondStory.id, half);
		expect((await estimateEmbeddingIndex(db, userId, { universeId })).confirm).toBe(false);

		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([]);
		expect(await indexRow()).toBeNull();
		expect((await embeddingIndexStatus(db, userId)).map((s) => s.state)).toEqual(['off', 'off']);
		// An import into one of them starts nothing either.
		expect(await universesToAutoIndex(db, { userId, universeId: second.id })).toEqual([]);

		// The writer indexes one; the other now fits and starts on its own.
		await enableEmbeddingIndex(db, userId, universeId);
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent).map((s) => s.data.universeId)).toEqual([second.id]);
	});

	it('leaves a universe that grew large before its claim waiting for the writer', async () => {
		await makeScene(storyId, LONG);
		expect(await startAutoIndex(db, userId, universeId, async () => 'job')).toBe('waiting');
		expect((await embeddingIndexStatus(db, userId))[0]).toMatchObject({
			state: 'partial',
			indexed: 0
		});
	});

	it('does not run a queued first index that grew too large before it started', async () => {
		const id = await makeScene(storyId, 'The sea.');
		const { handlers, sent, completed } = harness();
		await handlers.reconcileEmbeddings();
		const [queued] = firstIndexes(sent);
		await db.update(scenes).set({ bodyMd: LONG }).where(eq(scenes.id, id));
		const run = job(queued.data);
		await handlers.embeddingsIndex([run]);
		expect(inputs).toEqual([]);
		expect(completed).toEqual([
			{ id: run.id, data: { failed: true, reason: expect.stringMatching(/too large/) } }
		]);
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('partial');
	});

	it('reports a model change, not a size, for a queued first index', async () => {
		await makeScene(storyId, 'The sea.');
		const { handlers, sent, completed } = harness();
		await handlers.reconcileEmbeddings();
		const [queued] = firstIndexes(sent);
		// Under the new model every scene counts as one to read, and there is
		// more than a first index may send without asking.
		await makeScene(storyId, LONG, 1);
		await saveEmbeddingsConfig(db, userId, { model: 'other-embed', mayClear: ['price'] });
		const run = job(queued.data);
		await handlers.embeddingsIndex([run]);
		expect(inputs).toEqual([]);
		expect(completed).toEqual([
			{ id: run.id, data: { failed: true, reason: expect.stringMatching(/model|server/i) } }
		]);
		expect(completed[0].data).not.toMatchObject({ reason: expect.stringMatching(/too large/) });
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
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('deleted');

		// Saving the Assistant or embeddings settings keeps the mark.
		await setUpEmbeddings(userId);
		expect(await deletedList()).toEqual([universeId]);
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toHaveLength(1);

		// Indexing it again from the account page clears that, and keeps it on.
		await enableEmbeddingIndex(db, userId, universeId);
		expect(await deletedList()).toEqual([]);
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('partial');
	});

	it('drops universes that are gone from the deleted list', async () => {
		const [gone] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Gone' })
			.returning({ id: universes.id });
		await removeEmbeddingIndex(db, userId, gone.id);
		expect(await deletedList()).toEqual([gone.id]);
		await db.delete(universes).where(eq(universes.id, gone.id));
		await removeEmbeddingIndex(db, userId, universeId);
		expect(await deletedList()).toEqual([universeId]);
	});

	it('treats a writer who indexed by hand before as having chosen the rest', async () => {
		// As left by an earlier version: one universe indexed, another whose
		// index was deleted then, with nothing recorded, and no start marker.
		await makeScene(storyId, 'The sea.');
		const [kept] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Kept' })
			.returning({ id: universes.id });
		const [keptStory] = await db
			.insert(stories)
			.values({ universeId: kept.id, ownerId: userId, title: 'Kept' })
			.returning({ id: stories.id });
		await makeScene(keptStory.id, 'The fire.');
		await db.insert(embeddingIndexes).values({ userId, universeId: kept.id });
		await pool.query(
			`update users set llm_config = llm_config - 'embeddingAutoIndexSince' - 'embeddingIndexDeleted' where id = $1`,
			[userId]
		);

		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([]);
		expect(await deletedList()).toEqual([universeId]);
		expect(await startedSince(userId)).toBeTruthy();

		// Universes made after that index on their own.
		const [later] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Later' })
			.returning({ id: universes.id });
		const [laterStory] = await db
			.insert(stories)
			.values({ universeId: later.id, ownerId: userId, title: 'Later' })
			.returning({ id: stories.id });
		await makeScene(laterStory.id, 'The love.');
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent).map((s) => s.data.universeId)).toEqual([later.id]);
	});

	it('starts a writer with no index rows with nothing on the deleted list', async () => {
		await makeScene(storyId, 'The sea.');
		await pool.query(
			`update users set llm_config = llm_config - 'embeddingAutoIndexSince' where id = $1`,
			[userId]
		);
		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toHaveLength(1);
		expect(await deletedList()).toEqual([]);
		expect(await startedSince(userId)).toBeTruthy();
	});

	it('settles a new writer before their first Index, so the rest still index on their own', async () => {
		// Ready, but met by no sweep yet.
		await makeScene(storyId, 'The sea.');
		await pool.query(
			`update users set llm_config = llm_config - 'embeddingAutoIndexSince' where id = $1`,
			[userId]
		);
		const [other] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Other' })
			.returning({ id: universes.id });
		const [otherStory] = await db
			.insert(stories)
			.values({ universeId: other.id, ownerId: userId, title: 'Other' })
			.returning({ id: stories.id });
		await makeScene(otherStory.id, 'The fire.');

		await enableEmbeddingIndex(db, userId, universeId);
		expect(await startedSince(userId)).toBeTruthy();
		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent).map((s) => s.data.universeId)).toEqual([other.id]);
		expect(await deletedList()).toEqual([]);
		expect((await embeddingIndexStatus(db, userId)).map((s) => s.state)).not.toContain('deleted');
	});

	it('settles a writer with index rows from before at their first Index, keeping that one', async () => {
		await makeScene(storyId, 'The sea.');
		const [kept] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Kept' })
			.returning({ id: universes.id });
		const [chosen] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Chosen' })
			.returning({ id: universes.id });
		const [chosenStory] = await db
			.insert(stories)
			.values({ universeId: chosen.id, ownerId: userId, title: 'Chosen' })
			.returning({ id: stories.id });
		await makeScene(chosenStory.id, 'The fire.');
		await db.insert(embeddingIndexes).values({ userId, universeId: kept.id });
		await pool.query(
			`update users set llm_config = llm_config - 'embeddingAutoIndexSince' - 'embeddingIndexDeleted' where id = $1`,
			[userId]
		);

		// Index on Chosen before any sweep.
		await enableEmbeddingIndex(db, userId, chosen.id);
		expect(await startedSince(userId)).toBeTruthy();
		expect(await deletedList()).toEqual([universeId]);
		const states = new Map(
			(await embeddingIndexStatus(db, userId)).map((s) => [s.universeId, s.state])
		);
		expect(states.get(universeId)).toBe('deleted');
		expect(states.get(chosen.id)).toBe('partial');
		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([]);
	});

	it('carries on with other writers when settling one fails', async () => {
		await makeScene(storyId, 'The sea.');
		const [other] = await db
			.insert(users)
			.values({
				email: `o-${randomUUID()}@example.com`,
				displayName: 'O',
				passwordHash: 'x',
				role: 'user'
			})
			.returning({ id: users.id });
		await setUpEmbeddings(other.id);
		const [otherUniverse] = await db
			.insert(universes)
			.values({ ownerId: other.id, name: 'Other' })
			.returning({ id: universes.id });
		const [otherStory] = await db
			.insert(stories)
			.values({ universeId: otherUniverse.id, ownerId: other.id, title: 'Other' })
			.returning({ id: stories.id });
		await makeScene(otherStory.id, 'The fire.');
		// This writer is not settled yet, and settling waits on a held row.
		await pool.query(
			`update users set llm_config = llm_config - 'embeddingAutoIndexSince' where id = $1`,
			[userId]
		);
		const failing = new pg.Pool({
			connectionString: TEST_DATABASE_URL,
			max: 2,
			options: '-c lock_timeout=300'
		});
		const holder = await pool.connect();
		try {
			await holder.query('begin');
			await holder.query('select 1 from users where id = $1 for update', [userId]);
			const { handlers, sent } = harness(drizzle(failing, { schema }));
			await handlers.reconcileEmbeddings();
			expect(firstIndexes(sent).map((s) => s.data.userId)).toEqual([other.id]);
		} finally {
			await holder.query('rollback');
			holder.release();
			await failing.end();
		}
		expect(await startedSince(userId)).toBeFalsy();
		// The next sweep settles it and starts its universe.
		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent).map((s) => s.data.userId)).toEqual([userId]);
	});

	it('claims a universe with nothing left to read once, and finishes it', async () => {
		// A story moved in from an indexed universe keeps its passages.
		await makeScene(storyId, 'The sea.');
		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		await handlers.embeddingsIndex([job(firstIndexes(sent)[0].data)]);
		const [moved] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Moved' })
			.returning({ id: universes.id });
		await db.update(stories).set({ universeId: moved.id }).where(eq(stories.id, storyId));
		expect((await estimateEmbeddingIndex(db, userId, { universeId: moved.id })).scenes).toBe(0);

		await handlers.reconcileEmbeddings();
		const queued = firstIndexes(sent).filter((s) => s.data.universeId === moved.id);
		expect(queued).toHaveLength(1);
		inputs = [];
		await handlers.embeddingsIndex([job(queued[0].data)]);
		expect(inputs).toEqual([]);
		expect(await storyIndexOwner(db, storyId)).toBe(userId);

		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent).filter((s) => s.data.universeId === moved.id)).toHaveLength(1);
		expect(await universesToAutoIndex(db)).toEqual([]);
	});

	it('settles a writer from before who deletes every index before being met', async () => {
		// Rows for A and B from before; Saltmarsh never indexed (or deleted then).
		await makeScene(storyId, 'The sea.');
		const made: string[] = [];
		for (const name of ['A', 'B']) {
			const [u] = await db
				.insert(universes)
				.values({ ownerId: userId, name })
				.returning({ id: universes.id });
			const [st] = await db
				.insert(stories)
				.values({ universeId: u.id, ownerId: userId, title: name })
				.returning({ id: stories.id });
			await makeScene(st.id, `The ${name}.`);
			await db.insert(embeddingIndexes).values({ userId, universeId: u.id });
			made.push(u.id);
		}
		await pool.query(
			`update users set llm_config = llm_config - 'embeddingAutoIndexSince' - 'embeddingIndexDeleted' where id = $1`,
			[userId]
		);
		await saveEmbeddingsConfig(db, userId, { enabled: false });
		for (const id of made) await removeEmbeddingIndex(db, userId, id);
		await saveEmbeddingsConfig(db, userId, { enabled: true });

		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([]);
		expect([...(await deletedList())].sort()).toEqual([universeId, ...made].sort());
	});

	it('keeps one row when the writer selects Index while an automatic start claims', async () => {
		await makeScene(storyId, 'The sea.');
		const holder = await pool.connect();
		let started: Promise<string>;
		let enabled: Promise<void>;
		try {
			await holder.query('begin');
			await holder.query('select 1 from users where id = $1 for update', [userId]);
			started = startAutoIndex(db, userId, universeId, async () => 'job');
			enabled = enableEmbeddingIndex(db, userId, universeId);
			await waitForLockWait(2);
			await holder.query('commit');
		} finally {
			holder.release();
		}
		const [outcome] = await Promise.all([started, enabled]);
		expect(['queued', 'skipped']).toContain(outcome);
		const rows = await db
			.select()
			.from(embeddingIndexes)
			.where(eq(embeddingIndexes.userId, userId));
		expect(rows).toHaveLength(1);
		expect(rows[0].completedAt).toBeNull();
		expect(await deletedList()).toEqual([]);
	});

	it('gives up a claim on a users row held too long, adding no row', async () => {
		await makeScene(storyId, 'The sea.');
		const logs: string[] = [];
		const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
			logs.push(String(line));
		});
		const holder = await pool.connect();
		try {
			await holder.query('begin');
			await holder.query('select 1 from users where id = $1 for update', [userId]);
			expect(await startAutoIndex(db, userId, universeId, async () => 'job')).toBe('skipped');
		} finally {
			await holder.query('rollback');
			holder.release();
			spy.mockRestore();
		}
		expect(await indexRow()).toBeNull();
		expect(logs.some((line) => JSON.parse(line).event === 'embeddings.auto_index_busy')).toBe(true);
	});

	it("takes each writer's universes in turn, up to the limit", async () => {
		const [other] = await db
			.insert(users)
			.values({
				email: `o-${randomUUID()}@example.com`,
				displayName: 'O',
				passwordHash: 'x',
				role: 'user'
			})
			.returning({ id: users.id });
		await setUpEmbeddings(other.id);
		async function universeWithText(owner: string, name: string) {
			const [u] = await db
				.insert(universes)
				.values({ ownerId: owner, name })
				.returning({ id: universes.id });
			const [st] = await db
				.insert(stories)
				.values({ universeId: u.id, ownerId: owner, title: name })
				.returning({ id: stories.id });
			await makeScene(st.id, `The ${name}.`);
			return u.id;
		}
		await makeScene(storyId, 'The sea.');
		const mine = [
			universeId,
			await universeWithText(userId, 'Two'),
			await universeWithText(userId, 'Three')
		].sort();
		const theirs = await universeWithText(other.id, 'Theirs');

		const firsts = [
			{ userId, universeId: mine[0] },
			{ userId: other.id, universeId: theirs }
		].sort((a, b) => a.userId.localeCompare(b.userId));
		expect(await universesToAutoIndex(db, { limit: 2 })).toEqual(firsts);
		expect(await universesToAutoIndex(db)).toEqual([
			...firsts,
			{ userId, universeId: mine[1] },
			{ userId, universeId: mine[2] }
		]);
	});

	it('keeps two writers apart', async () => {
		await makeScene(storyId, 'The sea.');
		const [other] = await db
			.insert(users)
			.values({
				email: `o-${randomUUID()}@example.com`,
				displayName: 'O',
				passwordHash: 'x',
				role: 'user'
			})
			.returning({ id: users.id });
		const [otherUniverse] = await db
			.insert(universes)
			.values({ ownerId: other.id, name: 'Other' })
			.returning({ id: universes.id });
		const [otherStory] = await db
			.insert(stories)
			.values({ universeId: otherUniverse.id, ownerId: other.id, title: 'Other' })
			.returning({ id: stories.id });
		await makeScene(otherStory.id, 'The fire.');
		// The other writer also has a story in this writer's universe.
		const [shared] = await db
			.insert(stories)
			.values({ universeId, ownerId: other.id, title: 'Shared' })
			.returning({ id: stories.id });
		await makeScene(shared.id, 'The love.');

		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent).map((s) => [s.data.userId, s.data.universeId])).toEqual([
			[userId, universeId]
		]);
		expect(await startedSince(other.id)).toBeFalsy();
		await handlers.embeddingsIndex([job(firstIndexes(sent)[0].data)]);
		// Only this writer's own story was read.
		expect(inputs).toEqual([['The sea.']]);
	});

	it('leaves a universe for the next sweep when the job could not be queued', async () => {
		await makeScene(storyId, 'The sea.');
		expect(await startAutoIndex(db, userId, universeId, async () => null)).toBe('skipped');
		expect(await indexRow()).toBeNull();
		expect(
			await startAutoIndex(db, userId, universeId, async () => {
				throw new Error('queue down');
			})
		).toBe('skipped');
		expect(await indexRow()).toBeNull();

		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toHaveLength(1);
	});

	it('keeps a row the writer turned on while the job could not be queued', async () => {
		await makeScene(storyId, 'The sea.');
		const outcome = await startAutoIndex(db, userId, universeId, async () => {
			await enableEmbeddingIndex(db, userId, universeId);
			return null;
		});
		expect(outcome).toBe('skipped');
		expect(await indexRow()).not.toBeNull();
	});

	it('skips a queued first index whose index the writer deleted before it ran', async () => {
		await makeScene(storyId, 'The sea.');
		const { handlers, sent, completed } = harness();
		await handlers.reconcileEmbeddings();
		await removeEmbeddingIndex(db, userId, universeId);
		await handlers.embeddingsIndex([job(firstIndexes(sent)[0].data)]);
		expect(inputs).toEqual([]);
		expect(completed).toEqual([]);
		expect(await indexRow()).toBeNull();
	});

	it('keeps a universe deleted when Delete index lands between its claim and its queue', async () => {
		await makeScene(storyId, 'The sea.');
		let queuedJob: AutoIndexJob | null = null;
		const outcome = await startAutoIndex(db, userId, universeId, async (data) => {
			await removeEmbeddingIndex(db, userId, universeId);
			queuedJob = data;
			return 'job';
		});
		expect(outcome).toBe('queued');
		expect(await indexRow()).toBeNull();
		expect(await deletedList()).toEqual([universeId]);

		// The job it queued sends nothing, and no sweep claims the universe again.
		const { handlers, sent, completed } = harness();
		await handlers.embeddingsIndex([job(queuedJob!)]);
		expect(inputs).toEqual([]);
		expect(completed).toEqual([]);
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([]);
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('deleted');
	});

	it('keeps a universe deleted when its queue fails after Delete index', async () => {
		await makeScene(storyId, 'The sea.');
		const outcome = await startAutoIndex(db, userId, universeId, async () => {
			await removeEmbeddingIndex(db, userId, universeId);
			return null;
		});
		expect(outcome).toBe('skipped');
		expect(await indexRow()).toBeNull();
		expect(await deletedList()).toEqual([universeId]);
	});

	it('starts nothing when the settings change before it claims the universe', async () => {
		await makeScene(storyId, 'The sea.');
		// Hold the users row, so the start waits at its claim, then change the
		// model before letting it go.
		const holder = await pool.connect();
		try {
			await holder.query('begin');
			await holder.query('select 1 from users where id = $1 for update', [userId]);
			const started = startAutoIndex(db, userId, universeId, async () => 'job');
			await waitForLockWait();
			await holder.query(
				`update users set llm_config = jsonb_set(llm_config, '{embeddings,model}', '"other-embed"') where id = $1`,
				[userId]
			);
			await holder.query('commit');
			expect(await started).toBe('skipped');
		} finally {
			holder.release();
		}
		expect(await indexRow()).toBeNull();
	});

	it('carries on with other universes when one fails', async () => {
		await makeScene(storyId, 'The sea.');
		const [other] = await db
			.insert(users)
			.values({
				email: `o-${randomUUID()}@example.com`,
				displayName: 'O',
				passwordHash: 'x',
				role: 'user'
			})
			.returning({ id: users.id });
		await setUpEmbeddings(other.id);
		const [otherUniverse] = await db
			.insert(universes)
			.values({ ownerId: other.id, name: 'Other' })
			.returning({ id: universes.id });
		const [otherStory] = await db
			.insert(stories)
			.values({ universeId: otherUniverse.id, ownerId: other.id, title: 'Other' })
			.returning({ id: stories.id });
		await makeScene(otherStory.id, 'The fire.');
		// Both writers already past their first sweep.
		await pool.query(
			`update users set llm_config = llm_config || '{"embeddingAutoIndexSince": "x"}'::jsonb`
		);

		// The first writer's claim times out on a held users row.
		const failing = new pg.Pool({
			connectionString: TEST_DATABASE_URL,
			max: 2,
			options: '-c lock_timeout=300'
		});
		const holder = await pool.connect();
		try {
			await holder.query('begin');
			await holder.query('select 1 from users where id = $1 for update', [userId]);
			const { handlers, sent } = harness(drizzle(failing, { schema }));
			await handlers.reconcileEmbeddings();
			expect(firstIndexes(sent).map((s) => s.data.userId)).toEqual([other.id]);
		} finally {
			await holder.query('rollback');
			holder.release();
			await failing.end();
		}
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

	it('starts nothing when settling the writer times out, and the sweep picks it up later', async () => {
		await pool.query(
			`update users set llm_config = llm_config - 'embeddingAutoIndexSince' where id = $1`,
			[userId]
		);
		const [fresh] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Busy' })
			.returning({ id: universes.id });
		// Held as a settings save holds it; the import's own writes do not need it.
		const holder = await pool.connect();
		try {
			await holder.query('begin');
			await holder.query('select 1 from users where id = $1 for no key update', [userId]);
			await runImport(db, { id: fresh.id, ownerId: userId }, plan('The gate opened.'));
		} finally {
			await holder.query('rollback');
			holder.release();
		}
		expect(await queuedFor(userId)).toEqual([]);
		expect(await startedSince(userId)).toBeFalsy();
		expect(
			await db.select().from(embeddingIndexes).where(eq(embeddingIndexes.universeId, fresh.id))
		).toEqual([]);

		expect(await universesToAutoIndex(db, { userId })).toEqual([{ userId, universeId: fresh.id }]);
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
