import type { PgBoss } from 'pg-boss';
import { errorFields, type logEvent } from '#lib/server/log';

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

/** Logs the jobs still waiting in the legacy queues, then deletes the queues
 * with their jobs; nothing is deleted when they could not be counted. */
export async function retireLegacyQueues(
	boss: Pick<PgBoss, 'getDb' | 'deleteQueue'>,
	log: typeof logEvent
): Promise<void> {
	const legacyJobs = await legacyQueueJobs(boss).catch((err: unknown) => {
		log('warn', 'worker.legacy_queue_check_failed', errorFields(err));
		return null;
	});
	if (!legacyJobs) return;
	for (const { queue, jobs } of legacyJobs)
		log('warn', 'worker.legacy_queue_jobs', { queue, jobs });
	for (const queue of LEGACY_QUEUES) {
		await boss.deleteQueue(queue).catch((err: unknown) => {
			log('warn', 'worker.legacy_queue_delete_failed', { queue, ...errorFields(err) });
		});
	}
}
