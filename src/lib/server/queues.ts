// pg-boss queue names, the one list both sides import: the app's send-only
// handle (jobs.ts) and the worker's createQueue/work calls. jobs.ts cannot
// be imported by the worker (it reads $env), which is how the names ended
// up duplicated as literals and free to drift; this module has no imports
// at all, so it is safe everywhere.
export const MENTIONS_SCENE_QUEUE = 'mentions-scene';
export const MENTIONS_UNIVERSE_QUEUE = 'mentions-universe';
export const RECONCILE_MENTIONS_QUEUE = 'reconcile-mentions';
// Places markers a save detached past its comparison budget (see
// remapPendingMarkers in markers.ts).
export const REMAP_MARKERS_QUEUE = 'remap-markers';
export const BACKUP_QUEUE = 'run-backup';
export const EMAIL_QUEUE = 'send-email';
// Transactional emails that exhaust their retries land here so an operator
// can see what was dropped instead of it vanishing into pg-boss's failed rows.
export const EMAIL_DEAD_LETTER_QUEUE = 'send-email-dead-letter';
export const EXPORT_ARTIFACTS_QUEUE = 'export-artifacts';
export const USER_EXPORT_QUEUE = 'user-export';
// The digest queues are short: one waiting job per singletonKey (the
// recipient), so a burst of notifications queues one digest, not one each.
// Under the default policy the key did nothing, and a policy cannot change
// after the queue exists, hence the new names (#2523).
export const DIGEST_QUEUE_OPTIONS = { policy: 'short' } as const;
export const NOTIFICATION_DIGEST_QUEUE = 'notification-digest-v2';
export const REVIEWER_DIGEST_QUEUE = 'reviewer-digest-v2';
// LEGACY, remove in a later release: the default-policy digest queues, still
// worked so digests queued before the upgrade go out.
export const LEGACY_NOTIFICATION_DIGEST_QUEUE = 'notification-digest';
export const LEGACY_REVIEWER_DIGEST_QUEUE = 'reviewer-digest';
export const PURGE_ACCOUNTS_QUEUE = 'purge-accounts';
export const PURGE_UNIVERSES_QUEUE = 'purge-universes';
// Removes bucket objects whose rows were deleted longer ago than the backup
// retention window (see sweepDeletedObjects in assets.ts).
export const SWEEP_DELETED_OBJECTS_QUEUE = 'sweep-deleted-objects';
// Deletes uploaded images nothing references any more and gives their bytes
// back (see sweepUnusedAssets in unused-assets.ts).
export const SWEEP_UNUSED_ASSETS_QUEUE = 'sweep-unused-assets';
// Queued only by the nightly schedule. One run queued and one running at
// most, so they never pile up; a run reads the whole database, so it is
// given hours rather than the default quarter hour (its long reads lift the
// worker's statement limit to fit inside it, see unused-assets.ts). A failed
// run is not retried: the likely cause is a migration that cancelled it, and
// the next night's run starts over anyway.
export const SWEEP_UNUSED_ASSETS_QUEUE_OPTIONS = {
	policy: 'stately',
	expireInSeconds: 6 * 60 * 60,
	retryLimit: 0
} as const;
export const MIGRATE_ASSETS_QUEUE = 'migrate-assets';
// The Assistant queues are exclusive: one queued or running job per
// singletonKey (a review scope, a story's summary pass, a universe's enrichment,
// one character's arc, one scene's draft). Under pg-boss's default policy a singletonKey does not
// stop a second job. A policy cannot change after the queue exists, which is why
// review and summaries moved to new names (#986).
export const ASSISTANT_QUEUE_OPTIONS = { policy: 'exclusive' } as const;
export const ASSISTANT_REVIEW_QUEUE = 'assistant-review-v2';
export const ASSISTANT_SUMMARIES_QUEUE = 'assistant-summaries-v2';
export const ASSISTANT_ENRICH_QUEUE = 'assistant-enrich';
// A scene the Assistant drafts from the writer's brief (see llm/scene-draft.ts).
export const ASSISTANT_DRAFT_QUEUE = 'assistant-draft';
// The Assistant answering the writer in a review thread it opened (see
// llm/review-reply.ts). Its own queue, so a reply does not wait behind the
// writer's running review: the worker runs one job per writer on each queue.
// Stately, not exclusive: per conversation (singletonKey) one job may wait
// while another runs, so a question written while the Assistant is answering
// the last one is answered next instead of turned away. A second question
// while one waits joins it, since the waiting job reads the thread when it
// starts.
export const ASSISTANT_REPLY_QUEUE = 'assistant-reply';
export const ASSISTANT_REPLY_QUEUE_OPTIONS = { policy: 'stately' } as const;
// Embeds a story's or a universe's scenes for search by meaning (see
// llm/embeddings/scene-index.ts). Exclusive like the Assistant queues: one
// queued or running job per singletonKey. The sweep queues a story whose
// index has fallen behind.
export const EMBEDDINGS_INDEX_QUEUE = 'embeddings-index';
export const RECONCILE_EMBEDDINGS_QUEUE = 'reconcile-embeddings';
// A save queues its story's upkeep this long after, so a burst of autosaves
// is one run.
export const EMBEDDINGS_SAVE_DELAY_SECONDS = 60;
// Narrates a chapter or a whole story ahead of time in the writer's service
// voice, saving every chunk (see tts/narrate.ts). Exclusive like the
// Assistant queues, keyed on the story: one narration per story at a time.
export const NARRATION_QUEUE = 'speech-narrate';
// A whole book read by a server on the writer's own computer can take longer
// than it plays. A job that does expire is run again and skips what it saved.
export const NARRATION_JOB_EXPIRY_SECONDS = 24 * 60 * 60;
// Sweeps the recorded progress of long-finished Assistant runs (see
// review-runs.ts); the rows are disposable, so nothing is lost with them.
export const PURGE_REVIEW_RUNS_QUEUE = 'purge-review-runs';
// Deletes expired and long-revoked sessions (see purgeSessions in auth.ts).
export const PURGE_SESSIONS_QUEUE = 'purge-sessions';

// pg-boss expires an active job after 15 minutes by default and hands it to a
// worker again, so a long Assistant run would be started a second time while
// the first is still going: the same scenes billed twice, and two executions
// writing the same run state. A story review is minutes per scene on local
// hardware, so these jobs are given six hours instead. A run whose worker
// genuinely died misses its heartbeat and is retried (resuming through the
// recorded progress).
export const ASSISTANT_JOB_EXPIRY_SECONDS = 6 * 60 * 60;
// The worker refreshes a running job's heartbeat every half of this; a job
// whose worker stops refreshing (killed, crashed) is failed and retried within
// about a minute instead of sitting active until it expires. Used by the long
// jobs: Assistant runs and exports.
export const JOB_HEARTBEAT_SECONDS = 60;
// Assistant jobs the worker runs at once, across writers. Each writer still
// gets one at a time (see assistantSendOptions in jobs.ts).
export const ASSISTANT_JOB_CONCURRENCY = 4;

// How long a notification digest waits before sending, so a busy thread
// lands as one email instead of one per comment. Lives here (not jobs.ts,
// which reads $env) so the worker can import it too.
export const DIGEST_DELAY_SECONDS = 600;

// The send options of a narration: long, and grouped by writer so the worker
// runs one of a writer's narrations at a time (they share one spend cap).
export function narrationSendOptions(userId: string) {
	return {
		expireInSeconds: NARRATION_JOB_EXPIRY_SECONDS,
		heartbeatSeconds: JOB_HEARTBEAT_SECONDS,
		// A busy service is given a minute, then longer, before the next try.
		retryLimit: 2,
		retryDelay: 60,
		retryBackoff: true,
		group: { id: userId }
	};
}

// The send options of an indexing job, from the app or the worker's sweep:
// long like an Assistant run, and grouped by writer so the worker runs one of
// a writer's index jobs at a time.
export function embeddingsSendOptions(userId: string) {
	return {
		expireInSeconds: ASSISTANT_JOB_EXPIRY_SECONDS,
		heartbeatSeconds: JOB_HEARTBEAT_SECONDS,
		retryLimit: 2,
		group: { id: userId }
	};
}

// A universe's full index, the writer's or one started on its own: the
// singleton key holds one unfinished index per universe (the queue is
// exclusive, so the key does hold).
export function universeIndexSendOptions(userId: string, universeId: string) {
	return { singletonKey: `universe:${userId}:${universeId}`, ...embeddingsSendOptions(userId) };
}

// The singleton key of a reply job: one review thread.
export function replyKey(threadId: string): string {
	return `reply:${threadId}`;
}
