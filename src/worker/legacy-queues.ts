import type { PgBoss } from 'pg-boss';

// Digests releases before 4.4.0 queued, which no worker sends any more.
export const LEGACY_QUEUES = ['notification-digest', 'reviewer-digest'];

/** Jobs still waiting (or stuck running) in the legacy queues, by queue. Read
 * from the job table: the queue's cached counts may not be filled yet at start. */
export async function legacyQueueJobs(
	boss: Pick<PgBoss, 'getDb'>
): Promise<{ queue: string; jobs: number }[]> {
	const { rows } = await boss.getDb().executeSql(
		`select name as queue, count(*)::int as jobs from pgboss.job
			 where name = any($1) and state < 'completed' group by name`,
		[LEGACY_QUEUES]
	);
	return rows as { queue: string; jobs: number }[];
}
