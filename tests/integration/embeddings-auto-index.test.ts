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
import { saveAccountLlmConfig } from './llm-seed';

// A universe's first search index starting on its own once the writer has
// embeddings ready and Index universes automatically on: from the worker's
// sweep, and from an import, which queues on a real pg-boss on the test
// database (its maintenance timers off).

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
const { saveStoryLlmOverride } = await import('../../src/lib/server/llm/config');
const { embeddingsView, saveEmbeddingsConfig } =
	await import('../../src/lib/server/llm/embeddings/config');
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
const { queueEmbeddingsIndex } = await import('../../src/lib/server/jobs');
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
	return row.llmConfig as {
		embeddingIndexDeleted?: string[];
		embeddingAutoIndexHeld?: unknown;
		embeddings?: { autoIndex?: boolean };
	};
}
const deletedList = async () => (await llmConfigOf(userId)).embeddingIndexDeleted ?? [];

// As embeddings set up before the setting existed were stored: no autoIndex.
async function setUpBeforeTheSetting(id: string) {
	await pool.query(
		`update users set llm_config = llm_config #- '{embeddings,autoIndex}' where id = $1`,
		[id]
	);
}

async function universeWithText(owner: string, name: string, bodyMd = `The ${name}.`) {
	const [u] = await db
		.insert(universes)
		.values({ ownerId: owner, name })
		.returning({ id: universes.id });
	const [st] = await db
		.insert(stories)
		.values({ universeId: u.id, ownerId: owner, title: name })
		.returning({ id: stories.id });
	await makeScene(st.id, bodyMd);
	return u.id;
}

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
					autoClaimedAt: expect.any(String)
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

	it('stops a queued first index whose index is deleted after the worker found it', async () => {
		await makeScene(storyId, 'The sea.');
		const sweep = harness();
		await sweep.handlers.reconcileEmbeddings();
		// Delete index lands just before the worker reads the claim.
		const racing = new Proxy(db, {
			get(target, key, receiver) {
				if (key !== 'execute') return Reflect.get(target, key, receiver);
				return async (query: Parameters<Database['execute']>[0]) => {
					if (JSON.stringify(query).includes('as unchanged from embedding_indexes')) {
						await removeEmbeddingIndex(db, userId, universeId);
					}
					return target.execute(query);
				};
			}
		});
		const { handlers, completed } = harness(racing);
		const run = job(firstIndexes(sweep.sent)[0].data);
		await handlers.embeddingsIndex([run]);
		expect(inputs).toEqual([]);
		expect(completed).toEqual([
			{ id: run.id, data: { failed: true, reason: expect.stringMatching(/deleted/) } }
		]);
		expect(await indexRow()).toBeNull();
	});

	it("runs as the writer's when they select Index right after the worker found no row", async () => {
		await makeScene(storyId, 'The sea.');
		const sweep = harness();
		await sweep.handlers.reconcileEmbeddings();
		// Delete index lands before the claim is read, and the writer's Index
		// right after, joining the job that is already active.
		const racing = new Proxy(db, {
			get(target, key, receiver) {
				if (key !== 'execute') return Reflect.get(target, key, receiver);
				return async (query: Parameters<Database['execute']>[0]) => {
					if (!JSON.stringify(query).includes('as unchanged from embedding_indexes')) {
						return target.execute(query);
					}
					await removeEmbeddingIndex(db, userId, universeId);
					const result = await target.execute(query);
					await enableEmbeddingIndex(db, userId, universeId);
					return result;
				};
			}
		});
		const { handlers, completed } = harness(racing);
		await handlers.embeddingsIndex([job(firstIndexes(sweep.sent)[0].data)]);
		expect(completed).toEqual([]);
		expect(inputs.flat().length).toBeGreaterThan(0);
		expect((await indexRow())?.completedAt).not.toBeNull();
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
		// The first writer's estimate throws, which startAutoIndex does not catch.
		const failing = new Proxy(db, {
			get(target, key, receiver) {
				if (key !== 'execute') return Reflect.get(target, key, receiver);
				return (query: Parameters<Database['execute']>[0]) => {
					const text = JSON.stringify(query);
					if (text.includes('count(*)::int as scenes') && text.includes(userId)) {
						return Promise.reject(new Error('estimate failed'));
					}
					return target.execute(query);
				};
			}
		});
		const { handlers, sent } = harness(failing);
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent).map((s) => s.data.userId)).toEqual([other.id]);
		expect(await indexRow()).toBeNull();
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

describe('the Index universes automatically setting', () => {
	it('is on for a writer who sets up embeddings now', async () => {
		expect((await llmConfigOf(userId)).embeddings?.autoIndex).toBe(true);
		expect((await embeddingsView(db, userId)).autoIndex).toBe(true);
		// Before the first save the page shows it on, as the save will store it.
		const [fresh] = await db
			.insert(users)
			.values({
				email: `f-${randomUUID()}@example.com`,
				displayName: 'F',
				passwordHash: 'x',
				role: 'user'
			})
			.returning({ id: users.id });
		expect((await embeddingsView(db, fresh.id)).autoIndex).toBe(true);
		// Unless the writer turns it off in that first save.
		await saveEmbeddingsConfig(db, fresh.id, { enabled: true, autoIndex: false });
		expect((await embeddingsView(db, fresh.id)).autoIndex).toBe(false);
	});

	it('is off for embeddings set up before it, until the writer turns it on', async () => {
		await makeScene(storyId, 'The sea.');
		await setUpBeforeTheSetting(userId);
		expect((await embeddingsView(db, userId)).autoIndex).toBe(false);
		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([]);
		expect(await indexRow()).toBeNull();
		expect(await startAutoIndex(db, userId, universeId, async () => 'job')).toBe('skipped');

		// Another save of the settings keeps it off.
		await saveEmbeddingsConfig(db, userId, { model: 'fake-embed' });
		expect((await llmConfigOf(userId)).embeddings?.autoIndex).toBe(false);
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([]);

		await saveEmbeddingsConfig(db, userId, { autoIndex: true });
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent).map((s) => s.data.universeId)).toEqual([universeId]);
	});

	it('stops a queued first index the writer turned the setting off for', async () => {
		await makeScene(storyId, 'The sea.');
		const { handlers, sent, completed } = harness();
		await handlers.reconcileEmbeddings();
		await saveEmbeddingsConfig(db, userId, { autoIndex: false });
		const run = job(firstIndexes(sent)[0].data);
		await handlers.embeddingsIndex([run]);
		expect(inputs).toEqual([]);
		expect(completed).toEqual([
			{ id: run.id, data: { failed: true, reason: expect.stringMatching(/turned off/) } }
		]);
		expect((await embeddingIndexStatus(db, userId))[0]).toMatchObject({
			state: 'partial',
			indexed: 0
		});
	});
});

describe('the writer selecting Index while a first index is queued', () => {
	it('runs the queued job as theirs, without the size check', async () => {
		const id = await makeScene(storyId, 'The sea.');
		const { handlers, sent, completed } = harness();
		await handlers.reconcileEmbeddings();
		const [queued] = firstIndexes(sent);
		// The universe grows past what a first index may send without asking,
		// then the writer sees the estimate and selects Index. The route turns
		// the index on again (a new created_at). Its own job cancels an automatic
		// one still waiting; this is one that had already started, or slipped
		// past the cancel, so it runs as the writer's.
		await db.update(scenes).set({ bodyMd: LONG }).where(eq(scenes.id, id));
		await enableEmbeddingIndex(db, userId, universeId);
		await handlers.embeddingsIndex([job(queued.data)]);
		expect(completed).toEqual([]);
		expect(inputs.flat().length).toBeGreaterThan(0);
		expect((await indexRow())?.completedAt).not.toBeNull();
	});
});

describe('universes held back by the total', () => {
	// Each under what a first index may send without asking, two together over.
	const half = 'The sea. '.repeat(Math.ceil((EMBED_CONFIRM_TOKENS * 4 * 0.6) / 9));

	it('are not counted again until the set of universes waiting changes', async () => {
		const first = await makeScene(storyId, half);
		const second = await universeWithText(userId, 'Second', half);
		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([]);
		expect((await llmConfigOf(userId)).embeddingAutoIndexHeld).toEqual([universeId, second].sort());
		// The page shows them as waiting for the writer, not for the next sweep.
		const status = await embeddingIndexStatus(db, userId);
		expect(status.map((s) => [s.state, s.held])).toEqual([
			['off', true],
			['off', true]
		]);
		// Only while the setting is on: off, nothing starts on its own anyway.
		await saveEmbeddingsConfig(db, userId, { autoIndex: false });
		expect((await embeddingIndexStatus(db, userId)).every((s) => !s.held)).toBe(true);
		await saveEmbeddingsConfig(db, userId, { autoIndex: true });

		// Shorter text alone does not change the set, so it is not counted and
		// nothing starts.
		await db.update(scenes).set({ bodyMd: 'The sea.' }).where(eq(scenes.id, first));
		const counts: string[] = [];
		const counting = new Proxy(db, {
			get(target, key, receiver) {
				if (key !== 'execute') return Reflect.get(target, key, receiver);
				return (query: Parameters<Database['execute']>[0]) => {
					const text = JSON.stringify(query);
					if (text.includes('sum(length(s.body_md))')) counts.push(text);
					return target.execute(query);
				};
			}
		});
		expect(await universesToAutoIndex(counting)).toEqual([]);
		expect(counts).toEqual([]);
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([]);

		// A universe that gets its first text changes the set: all are counted,
		// and now fit together.
		const third = await universeWithText(userId, 'Third');
		await handlers.reconcileEmbeddings();
		expect(
			firstIndexes(sent)
				.map((s) => s.data.universeId)
				.sort()
		).toEqual([universeId, second, third].sort());
		// Nothing is held back now, so the old set is forgotten.
		expect((await llmConfigOf(userId)).embeddingAutoIndexHeld).toBeUndefined();
		expect((await embeddingIndexStatus(db, userId)).every((s) => !s.held)).toBe(true);
	});

	it('does not include a universe the next sweep will start', async () => {
		await makeScene(storyId, 'The sea.');
		expect((await embeddingIndexStatus(db, userId))[0]).toMatchObject({
			state: 'off',
			held: false
		});
	});

	it('are forgotten once the writer has no candidates left', async () => {
		await makeScene(storyId, half);
		await universeWithText(userId, 'Second', half);
		const { handlers, sent } = harness();
		await handlers.reconcileEmbeddings();
		expect((await llmConfigOf(userId)).embeddingAutoIndexHeld).toHaveLength(2);
		// Both universes emptied: they stay listed, but nothing waits now.
		await db.update(scenes).set({ deletedAt: new Date() });
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toEqual([]);
		expect((await llmConfigOf(userId)).embeddingAutoIndexHeld).toBeUndefined();
		const status = await embeddingIndexStatus(db, userId);
		expect(status.map((s) => [s.state, s.held])).toEqual([
			['off', false],
			['off', false]
		]);
	});

	it('drop a value stored before the ids were kept', async () => {
		const stored = async () =>
			pool.query(
				`update users set llm_config = llm_config || '{"embeddingAutoIndexHeld": "0f3a"}' where id = $1`,
				[userId]
			);
		const { handlers, sent } = harness();
		// With no candidates.
		await stored();
		await handlers.reconcileEmbeddings();
		expect((await llmConfigOf(userId)).embeddingAutoIndexHeld).toBeUndefined();
		// With candidates that all start.
		await stored();
		await makeScene(storyId, 'The sea.');
		await handlers.reconcileEmbeddings();
		expect(firstIndexes(sent)).toHaveLength(1);
		expect((await llmConfigOf(userId)).embeddingAutoIndexHeld).toBeUndefined();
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
			expect.objectContaining({ userId, universeId: fresh.id, autoClaimedAt: expect.any(String) })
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

	it('starts nothing when its claim times out, and the sweep picks it up later', async () => {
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
		expect(
			await db.select().from(embeddingIndexes).where(eq(embeddingIndexes.universeId, fresh.id))
		).toEqual([]);

		expect(await universesToAutoIndex(db, { userId })).toEqual([{ userId, universeId: fresh.id }]);
	});

	it("cancels a waiting automatic job when the writer's own index is queued", async () => {
		const old = { model: 'fake-embed', server: 'custom http://embeddings.test', price: 0.000001 };
		const auto = await queueEmbeddingsIndex({
			userId,
			universeId,
			expect: old,
			autoClaimedAt: new Date().toISOString()
		});
		expect(auto).toEqual(expect.any(String));
		// After a price change the writer's job carries the new price, and runs
		// in place of the automatic one instead of joining it.
		const own = await queueEmbeddingsIndex({
			userId,
			universeId,
			expect: { ...old, price: 0.000002 }
		});
		expect(own).toEqual(expect.any(String));
		expect(own).not.toBe('coalesced');
		const { rows } = await pool.query<{ id: string; state: string }>(
			`select id, state from pgboss.job where name = $1 and id = any($2::uuid[])`,
			[EMBEDDINGS_INDEX_QUEUE, [auto, own]]
		);
		expect(new Map(rows.map((row) => [row.id, row.state]))).toEqual(
			new Map([
				[auto, 'cancelled'],
				[own, 'created']
			])
		);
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
