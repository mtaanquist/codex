import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { PgBoss } from 'pg-boss';
import pg from 'pg';
import { ASSISTANT_QUEUE_OPTIONS, EMBEDDINGS_INDEX_QUEUE } from '../../src/lib/server/queues';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

// Stopping a writer's index jobs on a move to another model or server, against
// a real pg-boss on the test database (its maintenance timers off).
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
	const { TEST_DATABASE_URL: url } = await import('./test-db');
	return { db: drizzle(new pg.Pool({ connectionString: url })) };
});

let boss: PgBoss;
let pool: pg.Pool;
const jobs = await import('../../src/lib/server/jobs');

async function states(userId: string): Promise<string[]> {
	const { rows } = await pool.query<{ state: string }>(
		`select state from pgboss.job where name = $1 and data @> $2::jsonb order by created_on`,
		[EMBEDDINGS_INDEX_QUEUE, JSON.stringify({ userId })]
	);
	return rows.map((row) => row.state);
}

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	boss = new PgBoss(TEST_DATABASE_URL);
	boss.on('error', (error) => console.error(error));
	await boss.start();
	await boss.createQueue(EMBEDDINGS_INDEX_QUEUE, ASSISTANT_QUEUE_OPTIONS);
});

afterAll(async () => {
	for (const b of bosses) await b.stop({ graceful: false });
	await pool.end();
});

let userId: string;
beforeEach(() => {
	userId = randomUUID();
});

describe('stopping index jobs after a move', () => {
	it('counts a full index, but not a story upkeep that was only waiting', async () => {
		const send = (data: object, startAfter?: number) =>
			boss.send(
				EMBEDDINGS_INDEX_QUEUE,
				{ userId, ...data },
				{
					singletonKey: randomUUID(),
					group: { id: userId },
					...(startAfter ? { startAfter } : {})
				}
			);
		await send({ storyId: randomUUID() }, 60);
		expect(await jobs.cancelEmbeddingsJobs(userId)).toBe(0);
		expect(await states(userId)).toEqual(['cancelled']);

		await send({ storyId: randomUUID() }, 60);
		await send({ universeId: randomUUID(), expect: { model: 'm', server: 's' } });
		expect(await jobs.cancelEmbeddingsJobs(userId)).toBe(1);
		expect(await states(userId)).toEqual(['cancelled', 'cancelled', 'cancelled']);
	});

	it('counts a story upkeep that was running', async () => {
		await boss.send(
			EMBEDDINGS_INDEX_QUEUE,
			{ userId, storyId: randomUUID() },
			{ singletonKey: randomUUID(), group: { id: userId } }
		);
		// Started, as a worker would; fetching could take another file's job.
		await pool.query(
			`update pgboss.job set state = 'active', started_on = now()
			where name = $1 and data @> $2::jsonb`,
			[EMBEDDINGS_INDEX_QUEUE, JSON.stringify({ userId })]
		);
		expect(await states(userId)).toEqual(['active']);
		expect(await jobs.cancelEmbeddingsJobs(userId)).toBe(1);
	});
});
