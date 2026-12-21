import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PgBoss } from 'pg-boss';
import { LEGACY_QUEUES, legacyQueueJobs } from '../../src/worker/legacy-queues';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

let boss: PgBoss;

beforeAll(async () => {
	await ensureTestDatabase();
	boss = new PgBoss({ connectionString: TEST_DATABASE_URL, supervise: false, schedule: false });
	boss.on('error', (error) => console.error(error));
	await boss.start();
	for (const queue of LEGACY_QUEUES) {
		await boss.createQueue(queue);
		await boss.deleteAllJobs(queue);
	}
});

afterAll(async () => {
	for (const queue of LEGACY_QUEUES) await boss.deleteAllJobs(queue);
	await boss.stop({ graceful: false });
});

describe('legacyQueueJobs', () => {
	it('counts the jobs an older release left waiting, from the job table', async () => {
		expect(await legacyQueueJobs(boss)).toEqual([]);
		await boss.send('notification-digest', {});
		await boss.send('notification-digest', {});
		expect(await legacyQueueJobs(boss)).toEqual([{ queue: 'notification-digest', jobs: 2 }]);
	});
});
