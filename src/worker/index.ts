import { PgBoss } from 'pg-boss';
import {
	BACKUP_QUEUE,
	EMAIL_QUEUE,
	EMAIL_DEAD_LETTER_QUEUE,
	EXPORT_ARTIFACTS_QUEUE,
	MENTIONS_SCENE_QUEUE,
	MENTIONS_UNIVERSE_QUEUE,
	MIGRATE_ASSETS_QUEUE,
	DIGEST_QUEUE_OPTIONS,
	NOTIFICATION_DIGEST_QUEUE,
	PURGE_ACCOUNTS_QUEUE,
	PURGE_REVIEW_RUNS_QUEUE,
	PURGE_SESSIONS_QUEUE,
	PURGE_UNIVERSES_QUEUE,
	SWEEP_DELETED_OBJECTS_QUEUE,
	SWEEP_UNUSED_ASSETS_QUEUE,
	SWEEP_UNUSED_ASSETS_QUEUE_OPTIONS,
	RECONCILE_MENTIONS_QUEUE,
	REMAP_MARKERS_QUEUE,
	REVIEWER_DIGEST_QUEUE,
	USER_EXPORT_QUEUE,
	ASSISTANT_JOB_CONCURRENCY,
	ASSISTANT_REVIEW_QUEUE,
	ASSISTANT_SUMMARIES_QUEUE,
	ASSISTANT_ENRICH_QUEUE,
	ASSISTANT_DRAFT_QUEUE,
	ASSISTANT_REPLY_QUEUE,
	ASSISTANT_REPLY_QUEUE_OPTIONS,
	ASSISTANT_QUEUE_OPTIONS,
	EMBEDDINGS_INDEX_QUEUE,
	NARRATION_QUEUE,
	RECONCILE_EMBEDDINGS_QUEUE
} from '../lib/server/queues.ts';
import { createPool } from '../lib/server/db/pool.ts';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../lib/server/db/schema.ts';
import { backupConfig, effectiveBackupConfig } from '../lib/server/backups.ts';
import { createHandlers } from './handlers.ts';
import { registerSchedules } from './schedules.ts';
import { LEGACY_QUEUES, legacyQueueJobs } from './legacy-queues.ts';
import { stopWorker } from './shutdown.ts';
import { resolveOrigin } from '../lib/server/origin-rule.ts';
import { errorFields, logEvent } from '../lib/server/log.ts';

// Background job processor. Runs directly under Node's native TypeScript
// support, so there is no build step; relative imports carry .ts extensions.
// Digest links need an absolute origin. Like the app, the worker refuses to
// start without ORIGIN outside development.
const origin = resolveOrigin(
	process.env.ORIGIN,
	'http://localhost:5173',
	process.env.NODE_ENV !== 'production'
);

const connectionString = process.env.DATABASE_URL ?? 'postgres://codex:codex@localhost:5432/codex';

// Jobs run longer statements than web requests (purges, reindexing), so the
// per-statement limit is looser than the app's.
const db = drizzle(createPool(connectionString, { statementTimeoutMs: 300_000 }), { schema });
const boss = new PgBoss(connectionString);

const handlers = createHandlers({ db, boss, origin });

boss.on('error', (error) => {
	logEvent('error', 'pgboss.error', errorFields(error));
});

await boss.start();
await boss.createQueue(MENTIONS_SCENE_QUEUE);
await boss.createQueue(MENTIONS_UNIVERSE_QUEUE);
await boss.createQueue(RECONCILE_MENTIONS_QUEUE);
await boss.createQueue(REMAP_MARKERS_QUEUE);
await boss.createQueue(EXPORT_ARTIFACTS_QUEUE);
await boss.createQueue(BACKUP_QUEUE);
await boss.createQueue(EMAIL_QUEUE);
await boss.createQueue(EMAIL_DEAD_LETTER_QUEUE);
await boss.createQueue(PURGE_ACCOUNTS_QUEUE);
await boss.createQueue(PURGE_UNIVERSES_QUEUE);
await boss.createQueue(SWEEP_DELETED_OBJECTS_QUEUE);
await boss.createQueue(SWEEP_UNUSED_ASSETS_QUEUE, SWEEP_UNUSED_ASSETS_QUEUE_OPTIONS);
await boss.createQueue(PURGE_REVIEW_RUNS_QUEUE);
await boss.createQueue(PURGE_SESSIONS_QUEUE);
await boss.createQueue(NOTIFICATION_DIGEST_QUEUE, DIGEST_QUEUE_OPTIONS);
await boss.createQueue(REVIEWER_DIGEST_QUEUE, DIGEST_QUEUE_OPTIONS);
await boss.createQueue(MIGRATE_ASSETS_QUEUE);
await boss.createQueue(USER_EXPORT_QUEUE);
await boss.createQueue(ASSISTANT_REVIEW_QUEUE, ASSISTANT_QUEUE_OPTIONS);
await boss.createQueue(ASSISTANT_SUMMARIES_QUEUE, ASSISTANT_QUEUE_OPTIONS);
await boss.createQueue(ASSISTANT_ENRICH_QUEUE, ASSISTANT_QUEUE_OPTIONS);
await boss.createQueue(ASSISTANT_DRAFT_QUEUE, ASSISTANT_QUEUE_OPTIONS);
await boss.createQueue(ASSISTANT_REPLY_QUEUE, ASSISTANT_REPLY_QUEUE_OPTIONS);
await boss.createQueue(EMBEDDINGS_INDEX_QUEUE, ASSISTANT_QUEUE_OPTIONS);
await boss.createQueue(RECONCILE_EMBEDDINGS_QUEUE);
await boss.createQueue(NARRATION_QUEUE, ASSISTANT_QUEUE_OPTIONS);
// Digests releases before 4.4.0 queued, which no worker sends any more: said
// in the log, so one left there (4.4.0 ran too briefly) is not lost unseen.
const legacyJobs = await legacyQueueJobs(boss).catch((err: unknown) => {
	logEvent('warn', 'worker.legacy_queue_check_failed', errorFields(err));
	return null;
});
for (const { queue, jobs } of legacyJobs ?? []) {
	logEvent('warn', 'worker.legacy_queue_jobs', { queue, jobs });
}
// Then the queues go, their jobs with them, once their counts are in the log.
if (legacyJobs) {
	for (const queue of LEGACY_QUEUES) {
		await boss.deleteQueue(queue).catch((err: unknown) => {
			logEvent('warn', 'worker.legacy_queue_delete_failed', { queue, ...errorFields(err) });
		});
	}
}

// Each Assistant queue runs several jobs at once, but one per writer (the job's
// group), so one writer's slow or hung endpoint does not hold up anyone else.
// The limits are per queue: a writer can have one job running on each. The
// metadata carries the start time and retry count shouldNotifyWriter reads.
const ASSISTANT_WORK_OPTIONS = {
	localConcurrency: ASSISTANT_JOB_CONCURRENCY,
	localGroupConcurrency: 1,
	includeMetadata: true as const
};

await boss.work(MENTIONS_SCENE_QUEUE, handlers.mentionsScene);
await boss.work(MENTIONS_UNIVERSE_QUEUE, handlers.mentionsUniverse);
await boss.work(RECONCILE_MENTIONS_QUEUE, handlers.reconcileMentions);
await boss.work(REMAP_MARKERS_QUEUE, handlers.remapMarkers);
await boss.work(EXPORT_ARTIFACTS_QUEUE, handlers.exportArtifacts);
await boss.work(MIGRATE_ASSETS_QUEUE, handlers.migrateAssets);
await boss.work(USER_EXPORT_QUEUE, handlers.userExport);
await boss.work(ASSISTANT_REVIEW_QUEUE, ASSISTANT_WORK_OPTIONS, handlers.assistantReview);
await boss.work(ASSISTANT_SUMMARIES_QUEUE, ASSISTANT_WORK_OPTIONS, handlers.assistantSummaries);
await boss.work(ASSISTANT_ENRICH_QUEUE, ASSISTANT_WORK_OPTIONS, handlers.assistantEnrich);
await boss.work(ASSISTANT_DRAFT_QUEUE, ASSISTANT_WORK_OPTIONS, handlers.assistantDraft);
await boss.work(ASSISTANT_REPLY_QUEUE, ASSISTANT_WORK_OPTIONS, handlers.assistantReply);
await boss.work(EMBEDDINGS_INDEX_QUEUE, ASSISTANT_WORK_OPTIONS, handlers.embeddingsIndex);
await boss.work(RECONCILE_EMBEDDINGS_QUEUE, handlers.reconcileEmbeddings);
await boss.work(NARRATION_QUEUE, ASSISTANT_WORK_OPTIONS, handlers.narrate);
await boss.work(BACKUP_QUEUE, handlers.backup);
await boss.work(EMAIL_QUEUE, handlers.email);
await boss.work(EMAIL_DEAD_LETTER_QUEUE, handlers.emailDeadLetter);
await boss.work(NOTIFICATION_DIGEST_QUEUE, handlers.notificationDigest);
await boss.work(REVIEWER_DIGEST_QUEUE, handlers.reviewerDigest);
await boss.work(PURGE_ACCOUNTS_QUEUE, handlers.purgeAccounts);
await boss.work(PURGE_UNIVERSES_QUEUE, handlers.purgeUniverses);
await boss.work(SWEEP_DELETED_OBJECTS_QUEUE, handlers.sweepDeletedObjects);
await boss.work(SWEEP_UNUSED_ASSETS_QUEUE, handlers.sweepUnusedAssets);
await boss.work(PURGE_REVIEW_RUNS_QUEUE, handlers.purgeReviewRuns);
await boss.work(PURGE_SESSIONS_QUEUE, handlers.purgeSessions);

await registerSchedules(boss);

// Off-site backups, only when the bucket is configured (saved settings or
// environment). The schedule lives in pg-boss, so it is cleared when the
// configuration goes away; the app re-applies it when settings are saved.
// A failed settings read falls back to the environment instead of crashing
// the process; the next start reconciles fully.
const backups = await effectiveBackupConfig(db).catch((error) => {
	logEvent('warn', 'backup.settings_failed', errorFields(error));
	return backupConfig();
});
if (backups) {
	await boss.schedule(BACKUP_QUEUE, backups.cron, { trigger: 'scheduled' }, { tz: 'UTC' });
	logEvent('info', 'backup.scheduled', {
		cron: backups.cron,
		keepRecentHours: backups.keepRecentHours,
		keepDays: backups.keepDays
	});
} else {
	await boss.unschedule(BACKUP_QUEUE);
}

logEvent('info', 'worker.started');

// Running jobs get until the stop timeout to finish; then pg-boss fails them
// into a retry so they are picked up again on the next start.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	process.on(signal, () => {
		logEvent('info', 'worker.stopping', { signal });
		void stopWorker(boss).then(
			() => process.exit(0),
			(error) => {
				logEvent('error', 'worker.stop_failed', errorFields(error));
				process.exit(1);
			}
		);
	});
}
