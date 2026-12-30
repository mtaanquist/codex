import type { Job, JobWithMetadata, PgBoss } from 'pg-boss';
import { and, eq, isNull } from 'drizzle-orm';
import {
	ASSISTANT_DRAFT_QUEUE,
	ASSISTANT_ENRICH_QUEUE,
	ASSISTANT_REPLY_QUEUE,
	DIGEST_DELAY_SECONDS,
	EMBEDDINGS_INDEX_QUEUE,
	embeddingsSendOptions,
	NOTIFICATION_DIGEST_QUEUE,
	universeIndexSendOptions
} from '../lib/server/queues.ts';
import * as schema from '../lib/server/db/schema.ts';
import type { Database } from '../lib/server/auth.ts';
import {
	rebuildSceneMentions,
	rebuildUniverseMentions,
	reconcileMentions
} from '../lib/server/mentions.ts';
import { generateEditionArtifacts } from '../lib/server/export-artifacts.ts';
import {
	dropExpiredExports,
	pruneOwnerExports,
	runUserExport
} from '../lib/server/user-exports.ts';
import { effectiveBackupConfig, runBackup } from '../lib/server/backups.ts';
import { sendEmail } from '../lib/server/email.ts';
import { resolveEmailJob, type EmailJob } from '../lib/server/token-email.ts';
import { errorFields, logEvent, redactEmail } from '../lib/server/log.ts';
import { claimReviewerDigest, claimUserDigest } from '../lib/server/notification-digest.ts';
import { listAccountsDueForPurge, purgeAccount } from '../lib/server/account-deletion.ts';
import {
	listUniversesDueForPurge,
	purgeUniverse,
	UNIVERSE_TRASH_DAYS
} from '../lib/server/universe-lifecycle.ts';
import { listStoriesDueForPurge, STORY_TRASH_DAYS } from '../lib/server/story-lifecycle.ts';
import { purgeStory } from '../lib/server/story-delete.ts';
import {
	ENTITY_TRASH_DAYS,
	listEntitiesDueForPurge,
	purgeEntity
} from '../lib/server/entity-trash.ts';
import { sweepUnusedAssets } from '../lib/server/unused-assets.ts';
import { sweepUnusedSpeechAudio } from '../lib/server/tts/audio-sweep.ts';
import { narrate, type NarrationExpect } from '../lib/server/tts/narrate.ts';
import {
	assetMigrationSource,
	clearAssetConfigCache,
	clearAssetMigrationSource,
	effectiveAssetConfig,
	migrateAssetObjects,
	objectDeletionGraceDays,
	recordAssetMigrationResult,
	assetStore,
	sameStorage,
	sweepDeletedObjects
} from '../lib/server/assets.ts';
import {
	reviewStoryScenes,
	reviewStoryContinuity,
	reviewUniverseContinuity
} from '../lib/server/llm/scene-review.ts';
import type { PatternScope, ReviewCategory } from '../lib/review-shape.ts';
import { summariseStory } from '../lib/server/llm/summaries.ts';
import {
	enrichEntityFromText,
	enrichUniverse,
	MAX_FAILURES_IN_A_ROW
} from '../lib/server/llm/enrich.ts';
import {
	AssistantDisabledError,
	NoModelError,
	ReplyCutOffError,
	ReplyRefusedError
} from '../lib/server/llm/gateway.ts';
import { EndpointReplyError } from '../lib/server/llm/providers/types.ts';
import { summariseCharacterArc } from '../lib/server/llm/arc-summary.ts';
import { answerReviewThread } from '../lib/server/llm/review-reply.ts';
import {
	failChapterDraft,
	failSceneDraft,
	runChapterDraft,
	runSceneDraft
} from '../lib/server/llm/scene-draft.ts';
import { chapterDraftHref, sceneDraftHref } from '../lib/scene-draft.ts';
import { purgeJobSpend } from '../lib/server/llm/job-spend.ts';
import { purgeActivityEvents } from '../lib/server/activity-events.ts';
import {
	completeEmbeddingIndex,
	embeddingIndexFor,
	estimateEmbeddingIndex,
	indexScenes,
	indexStopReason,
	MODEL_CHANGED_MESSAGE,
	reopenEmbeddingIndex,
	autoIndexHeldBack,
	AUTO_INDEX_GONE,
	startAutoIndex,
	storiesBehindIndex,
	storyIndexStamp,
	universesToAutoIndex,
	type IndexResult
} from '../lib/server/llm/embeddings/scene-index.ts';
import { purgeReviewRuns } from '../lib/server/review-runs.ts';
import { purgeSessions } from '../lib/server/auth.ts';
import { purgeAuthTokens } from '../lib/server/tokens.ts';
import { purgeRefusedEdits } from '../lib/server/refused-edits.ts';
import { purgeSyncRecords } from '../lib/server/sync-changes.ts';
import { remapPendingMarkers } from '../lib/server/markers.ts';
import { purgeExternalAccess } from '../lib/server/mcp/oauth.ts';
import { insertNotifications, purgeNotifications } from '../lib/server/notify-core.ts';
import { storyIsLive } from '../lib/server/universe-scope.ts';
import { chapterOrdinal, ordinalOf } from '../lib/server/chapter-sql.ts';
import { chapterInSentence } from '../lib/chapter-role.ts';
import { shouldNotifyWriter, withJobRunSignal } from './job-guard.ts';
import { capContinueAdvice, capStopPhrase } from '../lib/format.ts';
import { PICK_MODEL, type HandlerContext } from './handler-context.ts';
import { narrateJobs } from './narrate.ts';
import { assistantReviewJobs } from './review.ts';
import { characterArc } from './character-arc.ts';
import { entityDetails } from './entity-details.ts';

// The job handlers, kept apart from index.ts (which owns the pg-boss
// connection, queue setup and schedules) so tests can run them directly.

// The calls that reach outside the database (the Assistant endpoint, SMTP,
// the bucket). Tests swap them; the worker uses the real ones.
const defaultServices = {
	reviewStoryScenes,
	reviewStoryContinuity,
	reviewUniverseContinuity,
	summariseStory,
	enrichUniverse,
	enrichEntityFromText,
	summariseCharacterArc,
	runSceneDraft,
	runChapterDraft,
	answerReviewThread,
	indexScenes,
	narrate,
	sendEmail,
	assetStore
};

export type WorkerServices = typeof defaultServices;

export type WorkerDeps = {
	db: Database;
	boss: Pick<PgBoss, 'send' | 'getJobById' | 'complete'>;
	// Absolute origin for links in emails.
	origin: string;
	services?: Partial<WorkerServices>;
};

export type AssistantReviewData = {
	userId: string;
	storyId?: string;
	universeId?: string;
	chapterId?: string;
	categories?: ReviewCategory[];
	mode?: 'full' | 'continuity';
	patterns?: PatternScope;
	// The writer chose to read every scene rather than carry on from a stopped
	// run; left out (carry on) for every other caller.
	startOver?: true;
};

// sceneId set: a new summary of that scene alone.
export type AssistantSummariesData = { userId: string; storyId: string; sceneId?: string };

// characterId set: rewrite that character's arc instead of the enrichment pass.
// read set: a full-text read of one entity (the "Suggest details" button),
// from the story it names or else across the universe.
export type AssistantEnrichData = {
	userId: string;
	universeId: string;
	characterId?: string;
	read?: { entityId: string; name: string; storyId?: string; mode: 'scenes' | 'book' };
};

// An index job: the full index of a universe the writer started (universeId),
// or a story's upkeep after a save or the sweep (storyId). A full index
// carries the model and server it was started on (expect).
export type EmbeddingsIndexData = {
	userId: string;
	universeId?: string;
	storyId?: string;
	// Absent price: a job queued before the price was recorded.
	expect?: { model: string; server: string; price?: number | null };
	// A first index started on its own (see AutoIndexJob in scene-index.ts).
	autoClaimedAt?: string;
};

// A chapter (chapterId) or a whole story narrated ahead of time, with the
// voice and price of the estimate the writer confirmed and the time zone the
// spend cap's month is counted in.
export type NarrationData = {
	userId: string;
	storyId: string;
	chapterId?: string;
	expect?: NarrationExpect;
	timeZone?: string;
};

// One scene draft: the staged row (assistant_drafts) the job writes.
export type AssistantDraftData = {
	userId: string;
	storyId: string;
	sceneId: string;
	draftId: string;
};

// A chapter drafted scene by scene: the staged rows the job writes, in order,
// and what the writer said about the chapter as a whole.
export type AssistantChapterDraftData = {
	userId: string;
	storyId: string;
	chapterId: string;
	draftIds: string[];
	brief: string;
};

// The Assistant's answer in a review thread (see answerReviewThread).
export type AssistantReplyData = {
	userId: string;
	storyId: string;
	threadId: string;
};

const DRAFT_AGAIN = 'type /draft in the Assistant chat to ask again';
const CHAPTER_DRAFT_AGAIN = 'type /draft-chapter in the Assistant chat to ask again';
const KEEP_OR_DISCARD = 'Open each scene to keep or discard its draft.';

// "1 scene", "3 scenes".
function sceneCount(n: number): string {
	return `${n} ${n === 1 ? 'scene' : 'scenes'}`;
}

// "1 entry", "3 other entries", for an enrich notice.
function entries(n: number, other = false): string {
	return `${n} ${other ? 'other ' : ''}${n === 1 ? 'entry' : 'entries'}`;
}

export function createHandlers(deps: WorkerDeps) {
	const { db, boss, origin } = deps;
	const services: WorkerServices = { ...defaultServices, ...deps.services };

	// Queues each recipient's batched digest email after the shared delay.
	async function queueDigests(userIds: string[]) {
		for (const id of userIds) {
			await boss.send(
				NOTIFICATION_DIGEST_QUEUE,
				{ userId: id },
				{ startAfter: DIGEST_DELAY_SECONDS, singletonKey: id }
			);
		}
	}

	// Tells the writer how an Assistant run went, unless pg-boss is going to run
	// the job again (see job-guard.ts), so one run is one notice.
	async function notifyWriter(
		queue: string,
		job: Parameters<typeof shouldNotifyWriter>[2],
		userId: string,
		kind: Parameters<typeof insertNotifications>[2],
		payload: Parameters<typeof insertNotifications>[3]
	): Promise<void> {
		if (!(await shouldNotifyWriter(boss, queue, job))) {
			logEvent('warn', 'assistant.notice_deferred', { queue, jobId: job.id });
			return;
		}
		await queueDigests(await insertNotifications(db, [userId], kind, payload));
	}

	const ctx: HandlerContext = { db, boss, services, notifyWriter, queueDigests };

	// One scene draft. The job writes only its staged row; the notice sends the
	// writer to the scene, where the Assistant panel shows the draft to keep or
	// discard.
	async function sceneDraft(job: JobWithMetadata<AssistantDraftData>) {
		const { userId, storyId, sceneId, draftId } = job.data;
		const href = sceneDraftHref(storyId, sceneId);
		const [scene] = await db
			.select({ title: schema.scenes.title })
			.from(schema.scenes)
			.innerJoin(schema.stories, eq(schema.scenes.storyId, schema.stories.id))
			.where(and(eq(schema.scenes.id, sceneId), eq(schema.stories.ownerId, userId)));
		const name = scene?.title ? `the scene "${scene.title}"` : 'your scene';
		// Settled as completed with a failed output, which the activity card
		// reads as failed, and pg-boss does not run it again.
		const settleFailed = () => boss.complete(ASSISTANT_DRAFT_QUEUE, job, { failed: true });
		let title: string;
		try {
			const result = await withJobRunSignal(boss, job, (signal) =>
				services.runSceneDraft(db, { userId, draftId, jobId: job.id, signal })
			);
			if (result.outcome === 'missing') {
				logEvent('warn', 'assistant.draft_skipped', { draftId, userId });
				return;
			}
			if (result.outcome === 'stopped') {
				title = `The draft of ${name} was stopped before it finished, so nothing was kept.`;
			} else if (result.outcome === 'empty') {
				await settleFailed();
				title = `The Assistant did not draft ${name}. ${result.note}`;
			} else if (result.outcome === 'off') {
				await settleFailed();
				title = `The Assistant is off for this story, so it did not draft ${name}.`;
			} else if (result.outcome === 'capped') {
				await settleFailed();
				title = `The Assistant did not draft ${name}. ${result.note} Then ${DRAFT_AGAIN}.`;
			} else {
				title = `The Assistant drafted ${name} (${result.words} ${result.words === 1 ? 'word' : 'words'}). Open the scene to keep or discard the draft.`;
				if (result.cutOff) title += ' It stopped at the length limit, so it may end mid-scene.';
				if (result.capNotApplied) title += ` ${result.capNotApplied}`;
			}
			logEvent('info', 'assistant.draft', { draftId, outcome: result.outcome });
		} catch (error) {
			logEvent('error', 'assistant.draft_failed', { draftId, ...errorFields(error) });
			const settled =
				error instanceof ReplyRefusedError ||
				error instanceof EndpointReplyError ||
				error instanceof AssistantDisabledError;
			if (settled) {
				// A retry would end the same way, so say why and end here.
				const why =
					error instanceof ReplyRefusedError
						? 'The model declined to write this draft.'
						: error instanceof EndpointReplyError
							? `The endpoint did not send a reply. Check the endpoint in your settings, then ${DRAFT_AGAIN}.`
							: error instanceof NoModelError
								? `No model is chosen for the Assistant. ${PICK_MODEL}, then ${DRAFT_AGAIN}.`
								: `The Assistant is turned off. Switch it back on in your settings, then ${DRAFT_AGAIN}.`;
				await failSceneDraft(db, draftId, why);
				await settleFailed();
				await queueDigests(
					await insertNotifications(db, [userId], 'assistant_draft', {
						title: `The Assistant did not draft ${name}. ${why}`,
						href
					})
				);
				return;
			}
			// pg-boss runs it again (a passing endpoint fault, an expiry, a worker
			// shutting down), and the draft stays unsettled for that attempt.
			if (job.retryCount < job.retryLimit) throw error;
			await failSceneDraft(
				db,
				draftId,
				`The Assistant could not write this draft. Check the endpoint in your settings, then ${DRAFT_AGAIN}.`
			);
			await notifyWriter(ASSISTANT_DRAFT_QUEUE, job, userId, 'assistant_draft', {
				title: `The Assistant could not draft ${name}. Check the endpoint in your settings.`,
				href
			});
			throw error;
		}
		await notifyWriter(ASSISTANT_DRAFT_QUEUE, job, userId, 'assistant_draft', { title, href });
	}

	// A chapter drafted scene by scene. The job writes only the staged rows;
	// the notice says how many scenes were drafted and, when the run ended
	// early, why.
	async function chapterDraft(job: JobWithMetadata<AssistantChapterDraftData>) {
		const { userId, storyId, chapterId, draftIds, brief } = job.data;
		// Read once the run has ended, so the notice uses the chapter's number
		// after any scenes trashed meanwhile. An untitled chapter with no scenes
		// left has no number, so no name, and a chapter deleted meanwhile leaves
		// its scenes, and their drafts, in the story.
		const naming = async () => {
			const [chapter] = await db
				.select({
					title: schema.chapters.title,
					role: schema.chapters.role,
					ordinal: chapterOrdinal
				})
				.from(schema.chapters)
				.innerJoin(schema.stories, eq(schema.chapters.storyId, schema.stories.id))
				.where(and(eq(schema.chapters.id, chapterId), eq(schema.stories.ownerId, userId)));
			const named = chapter ? chapterInSentence(chapter, ordinalOf(chapter.ordinal)) : null;
			return {
				name: !named ? 'your chapter' : named.quoted ? `the chapter ${named.name}` : named.name,
				href: chapter ? chapterDraftHref(storyId, chapterId) : `/stories/${storyId}`
			};
		};
		const settleFailed = () => boss.complete(ASSISTANT_DRAFT_QUEUE, job, { failed: true });
		// What a run that ended on a fault leaves, for its notice.
		const kept = (drafted: number) =>
			drafted > 0
				? ` ${sceneCount(drafted)} ${drafted === 1 ? 'was' : 'were'} drafted before that. ${KEEP_OR_DISCARD}`
				: '';
		let title: string;
		let href: string;
		try {
			const result = await withJobRunSignal(boss, job, (signal) =>
				services.runChapterDraft(db, { userId, storyId, brief, draftIds, jobId: job.id, signal })
			);
			if (result.outcome === 'missing') {
				logEvent('warn', 'assistant.chapter_draft_skipped', { chapterId, userId });
				return;
			}
			const named = await naming();
			const name = named.name;
			href = named.href;
			const { drafted, total, ended } = result;
			if (!ended) {
				title =
					drafted === 0
						? `The Assistant drafted no scenes in ${name}.`
						: drafted === total
							? `The Assistant drafted ${sceneCount(drafted)} in ${name}. ${KEEP_OR_DISCARD}`
							: `The Assistant drafted ${drafted} of ${sceneCount(total)} in ${name}. ${KEEP_OR_DISCARD}`;
			} else {
				const why =
					ended === 'stopped'
						? 'You stopped it'
						: ended === 'off'
							? 'The Assistant is off for this story now'
							: ended === 'empty'
								? 'A scene came back with no text'
								: 'The next scene could have taken it past your spend cap';
				title =
					drafted === 0
						? `The Assistant drafted no scenes in ${name}. ${why}, so nothing was kept.`
						: `The Assistant drafted ${drafted} of ${sceneCount(total)} in ${name}. ${why}, so the rest were not drafted. ${KEEP_OR_DISCARD}`;
				if (ended === 'empty' && result.emptyNote) title += ` ${result.emptyNote}`;
				if (ended === 'capped') {
					title += ` ${result.cappedNote} Then ${CHAPTER_DRAFT_AGAIN}.`;
				}
				// Nothing to show for it: the activity card says so too.
				if (drafted === 0 && ended !== 'stopped') await settleFailed();
			}
			if (result.gone > 0) {
				title += ` ${sceneCount(result.gone)} ${result.gone === 1 ? 'was' : 'were'} no longer there.`;
			}
			if (result.cutOff > 0) {
				title += ` ${sceneCount(result.cutOff)} stopped at the length limit, so ${result.cutOff === 1 ? 'it' : 'they'} may end early.`;
			}
			if (result.capNotApplied) title += ` ${result.capNotApplied}`;
			logEvent('info', 'assistant.chapter_draft', { chapterId, drafted, total, ended });
		} catch (error) {
			logEvent('error', 'assistant.chapter_draft_failed', { chapterId, ...errorFields(error) });
			const { name, href } = await naming();
			const settled =
				error instanceof ReplyRefusedError ||
				error instanceof EndpointReplyError ||
				error instanceof AssistantDisabledError;
			if (settled) {
				// A retry would end the same way, so say why and end here.
				const why =
					error instanceof ReplyRefusedError
						? 'The model declined to write a scene.'
						: error instanceof EndpointReplyError
							? `The endpoint did not send a reply. Check the endpoint in your settings, then ${CHAPTER_DRAFT_AGAIN}.`
							: error instanceof NoModelError
								? `No model is chosen for the Assistant. ${PICK_MODEL}, then ${CHAPTER_DRAFT_AGAIN}.`
								: `The Assistant is turned off. Switch it back on in your settings, then ${CHAPTER_DRAFT_AGAIN}.`;
				const left = await failChapterDraft(db, userId, draftIds, why);
				await settleFailed();
				await queueDigests(
					await insertNotifications(db, [userId], 'assistant_draft', {
						title: `The Assistant did not finish drafting ${name}. ${why}${kept(left.drafted)}`,
						href
					})
				);
				return;
			}
			// pg-boss runs it again, and the retry carries on from the scene that
			// failed: the scenes already drafted are kept.
			if (job.retryCount < job.retryLimit) throw error;
			const left = await failChapterDraft(
				db,
				userId,
				draftIds,
				`The Assistant could not write this draft. Check the endpoint in your settings, then ${DRAFT_AGAIN}.`
			);
			await notifyWriter(ASSISTANT_DRAFT_QUEUE, job, userId, 'assistant_draft', {
				title: `The Assistant could not finish drafting ${name}. Check the endpoint in your settings.${kept(left.drafted)}`,
				href
			});
			throw error;
		}
		await notifyWriter(ASSISTANT_DRAFT_QUEUE, job, userId, 'assistant_draft', { title, href });
	}

	// The Assistant's answer in a review thread. The reply itself shows in the
	// thread, so only a reply that could not be written is a notice.
	async function reviewReply(job: JobWithMetadata<AssistantReplyData>) {
		const { userId, storyId } = job.data;
		const [story] = await db
			.select({ title: schema.stories.title })
			.from(schema.stories)
			.where(eq(schema.stories.id, storyId));
		const href = `/stories/${storyId}/review`;
		const about = `your comment in the review of "${story?.title ?? 'your story'}"`;
		const notifyFailure = (title: string) =>
			notifyWriter(ASSISTANT_REPLY_QUEUE, job, userId, 'assistant_reply', { title, href });
		try {
			const result = await withJobRunSignal(boss, job, (signal) =>
				services.answerReviewThread(db, {
					...job.data,
					jobId: job.id,
					signal
				})
			);
			logEvent('info', 'assistant.review_reply', {
				threadId: job.data.threadId,
				outcome: result.outcome
			});
			// A run that posted no answer is settled as failed with the reason,
			// which the page shows, rather than read as answered; a retry would
			// end the same way.
			const failed = async (title: string, notify = true) => {
				await boss.complete(ASSISTANT_REPLY_QUEUE, job, { failed: true, reason: title });
				if (notify) {
					await queueDigests(
						await insertNotifications(db, [userId], 'assistant_reply', { title, href })
					);
				}
			};
			const revised =
				'revised' in result && result.revised
					? ' It had already changed the wording of the edit, so read it again before you decide.'
					: '';
			if (result.outcome === 'capped') {
				await failed(
					`The Assistant did not answer ${about}: it stopped ${capStopPhrase(result.spentUsd, result.spentEstimated)}.${revised} Raise the cap in settings, then write in the thread again.`
				);
			} else if (result.outcome === 'nothing') {
				await failed(
					`The Assistant did not answer ${about}: the model ended without writing a reply.${revised} Write in the thread again to ask once more.`
				);
			} else if (result.outcome === 'too_long') {
				await failed(
					`The Assistant did not answer ${about}: its answer was longer than a comment can be.${revised} Write in the thread again and ask for a shorter answer.`
				);
			} else if (result.outcome === 'missing') {
				// The thread, edit, scene or story was removed or trashed; no notice.
				await failed(
					`The Assistant did not answer ${about}: the thread, its scene or the story is gone or in the trash.`,
					false
				);
			}
		} catch (error) {
			logEvent('error', 'assistant.review_reply_failed', {
				threadId: job.data.threadId,
				...errorFields(error)
			});
			if (
				error instanceof ReplyCutOffError ||
				error instanceof ReplyRefusedError ||
				error instanceof EndpointReplyError ||
				error instanceof AssistantDisabledError
			) {
				// A retry would end the same way, so say why and end here, settled
				// as completed with a failed output and the reason, which the page
				// reads as failed and shows.
				const title =
					error instanceof ReplyCutOffError
						? `The Assistant could not answer ${about}. ${error.message}`
						: error instanceof ReplyRefusedError
							? `The model declined to answer ${about}.`
							: error instanceof NoModelError
								? `No model is chosen for the Assistant, so it did not answer ${about}. ${PICK_MODEL}.`
								: error instanceof AssistantDisabledError
									? `The Assistant is off for this story, so it did not answer ${about}.`
									: `The Assistant could not answer ${about}: the endpoint did not send a reply. Check the endpoint in your settings.`;
				await boss.complete(ASSISTANT_REPLY_QUEUE, job, { failed: true, reason: title });
				await queueDigests(
					await insertNotifications(db, [userId], 'assistant_reply', { title, href })
				);
				return;
			}
			// A retry answers only if this attempt did not (an answer records the
			// writer comment it answers, and answerReviewThread skips one already
			// answered), so say nothing until the last.
			if (!job.signal?.aborted && job.retryCount < job.retryLimit) throw error;
			await notifyFailure(
				job.signal?.aborted
					? `The Assistant's answer to ${about} was stopped before it finished.`
					: `The Assistant could not answer ${about}. Check the endpoint in your settings.`
			);
			throw error;
		}
	}

	return {
		// The Assistant's answer in a review thread it opened, after the writer
		// wrote there. Only ever queued by the writer's own request.
		async assistantReply(jobs: JobWithMetadata<AssistantReplyData>[]) {
			for (const job of jobs) await reviewReply(job);
		},

		// One scene drafted from the writer's brief, or a chapter's scenes drafted
		// one by one, staged for the writer to keep or discard. Only ever queued
		// by the writer's own request.
		async assistantDraft(jobs: JobWithMetadata<AssistantDraftData | AssistantChapterDraftData>[]) {
			for (const job of jobs) {
				if ('draftIds' in job.data) {
					await chapterDraft(job as JobWithMetadata<AssistantChapterDraftData>);
				} else await sceneDraft(job as JobWithMetadata<AssistantDraftData>);
			}
		},

		async mentionsScene(jobs: Job<{ sceneId: string }>[]) {
			for (const job of jobs) {
				const result = await rebuildSceneMentions(db, job.data.sceneId);
				if (result.ok) {
					logEvent('info', 'mentions.scene', { sceneId: job.data.sceneId, count: result.count });
				} else {
					logEvent('warn', 'mentions.scene_skipped', {
						sceneId: job.data.sceneId,
						reason: result.reason
					});
				}
			}
		},

		async mentionsUniverse(jobs: Job<{ universeId: string }>[]) {
			for (const job of jobs) {
				const count = await rebuildUniverseMentions(db, job.data.universeId);
				logEvent('info', 'mentions.universe', { universeId: job.data.universeId, scenes: count });
			}
		},

		// Backstop for any rebuild job that was dropped (a failed enqueue, or a
		// worker restart mid-job): re-index scenes whose mention watermark has
		// fallen behind.
		async reconcileMentions() {
			const reindexed = await reconcileMentions(db);
			if (reindexed > 0) logEvent('info', 'mentions.reconcile', { scenes: reindexed });
		},

		// Embeds scenes for search by meaning, checked again at run time (story upkeep only
		// while the universe's index is kept current, a full index only while turned on). A
		// full index that finishes is recorded so upkeep starts; one that stops early fails and
		// waits for the writer. Upkeep that is huge, capped or fails for good hands the universe
		// back to the writer too; one a busy server failed waits for the sweep.
		async embeddingsIndex(jobs: JobWithMetadata<EmbeddingsIndexData>[]) {
			for (const job of jobs) {
				const { userId, universeId, storyId, expect } = job.data;
				let result: IndexResult;
				if (storyId) {
					const stamp = await storyIndexStamp(db, storyId);
					if (stamp?.userId !== userId) continue;
					// Upkeep the writer would be asked about as a first index goes
					// back to them instead, as does upkeep stopped at the cap, so
					// the sweep cannot spend a cap's worth every five minutes.
					if ((await estimateEmbeddingIndex(db, userId, { storyId })).confirm) {
						await reopenEmbeddingIndex(db, userId, storyId);
						logEvent('info', 'embeddings.upkeep_handed_back', { userId, storyId });
						continue;
					}
					result = await withJobRunSignal(boss, job, (signal) =>
						services.indexScenes(db, {
							userId,
							scope: { storyId },
							jobId: job.id,
							signal,
							expect: { model: stamp.model, server: stamp.server }
						})
					);
					// A move to another model or server is not the story's to hand
					// back: the universe already reads as indexed with another one.
					if (result.capped || (result.error && !result.retryable && !result.modelChanged)) {
						await reopenEmbeddingIndex(db, userId, storyId);
						logEvent('info', 'embeddings.upkeep_handed_back', { userId, storyId });
					}
				} else if (universeId && (await embeddingIndexFor(db, userId, universeId))) {
					const { autoClaimedAt } = job.data;
					const heldBack = autoClaimedAt
						? await autoIndexHeldBack(db, { userId, universeId, autoClaimedAt, expect })
						: null;
					// A row that is back means the writer selected Index just after
					// the read, and their job joined this one: it runs as theirs.
					// Checked again here to narrow that window; see assistant.md.
					const stop =
						heldBack === AUTO_INDEX_GONE
							? !(await embeddingIndexFor(db, userId, universeId))
							: heldBack !== null;
					if (heldBack && stop) {
						logEvent('info', 'embeddings.auto_index_held_back', {
							userId,
							universeId,
							reason: heldBack
						});
						await boss.complete(job.name, job.id, { failed: true, reason: heldBack });
						continue;
					}
					result = await withJobRunSignal(boss, job, (signal) =>
						services.indexScenes(db, {
							userId,
							scope: { universeId },
							jobId: job.id,
							signal,
							expect
						})
					);
					// A save that moved to another model or server after the last
					// write: what the run indexed is not current for the new one.
					if (
						result.complete &&
						!(await completeEmbeddingIndex(db, userId, universeId, result.model, result.server))
					) {
						result = {
							...result,
							complete: false,
							modelChanged: true,
							error: MODEL_CHANGED_MESSAGE
						};
					}
				} else continue;
				const { complete, ...counts } = result;
				logEvent(complete ? 'info' : 'warn', 'embeddings.index', {
					userId,
					...(storyId ? { storyId } : { universeId }),
					...counts
				});
				if (!complete && !result.aborted) {
					await boss.complete(job.name, job.id, { failed: true, reason: indexStopReason(result) });
				}
			}
		},

		async narrate(jobs: JobWithMetadata<NarrationData>[]) {
			await narrateJobs(ctx, jobs);
		},

		// Backstop for upkeep that was dropped (a save during a run, a failed
		// enqueue, a restored scene): queues each story whose kept-current index
		// has fallen behind. Also starts the first index of each universe that
		// has text and no index yet, for writers with embeddings ready (see
		// startAutoIndex): a first scene, embeddings just set up, or an import
		// whose own start was missed.
		async reconcileEmbeddings() {
			const behind = await storiesBehindIndex(db);
			for (const { userId, storyId } of behind) {
				await boss.send(
					EMBEDDINGS_INDEX_QUEUE,
					{ userId, storyId },
					{ singletonKey: `story:${storyId}`, ...embeddingsSendOptions(userId) }
				);
			}
			if (behind.length > 0) logEvent('info', 'embeddings.reconcile', { stories: behind.length });
			// One universe that fails does not hold up the rest.
			for (const { userId, universeId } of await universesToAutoIndex(db)) {
				try {
					await startAutoIndex(db, userId, universeId, async (data) => {
						const id = await boss.send(
							EMBEDDINGS_INDEX_QUEUE,
							data,
							universeIndexSendOptions(userId, universeId)
						);
						return id ?? 'coalesced';
					});
				} catch (error) {
					logEvent('error', 'embeddings.auto_index_failed', {
						userId,
						universeId,
						...errorFields(error)
					});
				}
			}
		},

		// Generates the stored export files (markdown zip, EPUB, PDF) for a freshly
		// published edition. Formats fail independently, so a PDF problem still
		// leaves the zip and EPUB downloadable.
		async exportArtifacts(jobs: Job<{ publicationId: string }>[]) {
			for (const job of jobs) {
				const result = await generateEditionArtifacts(db, job.data.publicationId);
				if (!result.ok) {
					logEvent('warn', 'exports.edition_skipped', {
						publicationId: job.data.publicationId,
						reason: result.reason
					});
					continue;
				}
				logEvent('info', 'exports.edition', {
					publicationId: job.data.publicationId,
					stored: result.stored
				});
				for (const failure of result.failed) {
					logEvent('error', 'exports.edition_failed', {
						publicationId: job.data.publicationId,
						format: failure.format,
						message: failure.error
					});
				}
			}
		},

		// Copies every stored asset and export file from the stashed previous
		// storage to the current one, after the admin re-points asset storage and
		// asks for the copy. Failures leave the stash in place for another run.
		async migrateAssets() {
			// The app saved the change; this process may still hold the old storage.
			clearAssetConfigCache();
			const source = await assetMigrationSource(db);
			const target = await effectiveAssetConfig(db);
			if (!source || !target) {
				logEvent('warn', 'assets.migration_skipped', { reason: 'no source or no storage' });
				return;
			}
			if (sameStorage(source, target)) {
				logEvent('info', 'assets.migration_skipped', { reason: 'already the storage in use' });
				await clearAssetMigrationSource(db);
				return;
			}
			const result = await migrateAssetObjects(
				db,
				services.assetStore(source),
				services.assetStore(target)
			);
			await recordAssetMigrationResult(db, { finishedAt: new Date().toISOString(), ...result });
			// Changed again meanwhile: the storage waiting now is another one.
			const waiting = await assetMigrationSource(db);
			if (result.failed === 0 && waiting && sameStorage(waiting, source)) {
				await clearAssetMigrationSource(db);
			}
			logEvent(result.failed > 0 ? 'warn' : 'info', 'assets.migration', {
				copied: result.copied,
				failed: result.failed
			});
		},

		// Builds a user-requested export (account, story, or universe archive, or a
		// story EPUB) off the web request path, stores it in the asset bucket, and
		// tells the owner it is ready to download. Old exports are swept after each
		// run.
		async userExport(jobs: Job<{ exportId: string }>[]) {
			for (const job of jobs) {
				// The storage may have been changed moments ago, on the web server.
				clearAssetConfigCache();
				const config = await effectiveAssetConfig(db);
				const store = config ? services.assetStore(config) : null;
				const result = await runUserExport(db, job.data.exportId, store, config?.prefix);
				if (!result.ok) {
					logEvent('warn', 'export.failed', { exportId: job.data.exportId, reason: result.reason });
					continue;
				}
				if (store) await pruneOwnerExports(db, store, result.ownerId);
				const digestUsers = await insertNotifications(db, [result.ownerId], 'export_ready', {
					title:
						result.missingImages > 0
							? `Your export is ready to download, but images it could not find were left out: ${result.missingImages}.`
							: 'Your export is ready to download.',
					href: `/exports/${job.data.exportId}`
				});
				await queueDigests(digestUsers);
				logEvent('info', 'export.ready', { exportId: job.data.exportId });
			}
		},

		async assistantReview(jobs: JobWithMetadata<AssistantReviewData>[]) {
			await assistantReviewJobs(ctx, jobs);
		},

		// Whole-story summary maintenance: draft and refresh scene and chapter
		// summaries (the metadata that feeds recap and context). Owner re-checked
		// at run time; the writer is notified when it is done. Like the review
		// job, the gateway is called directly with no HTTP hop.
		async assistantSummaries(jobs: JobWithMetadata<AssistantSummariesData>[]) {
			for (const job of jobs) {
				const { userId, storyId, sceneId } = job.data;
				const [story] = await db
					.select({
						ownerId: schema.stories.ownerId,
						title: schema.stories.title
					})
					.from(schema.stories)
					.where(and(eq(schema.stories.id, storyId), storyIsLive()));
				if (!story || story.ownerId !== userId) {
					logEvent('warn', 'assistant.summaries_skipped', {
						storyId,
						userId,
						reason: story ? 'not owner' : 'gone'
					});
					continue;
				}
				const result = await withJobRunSignal(boss, job, (signal) =>
					services.summariseStory(db, {
						userId,
						storyId,
						sceneId,
						jobId: job.id,
						signal
					})
				);
				const written = result.scenes + result.chapters;
				const href = `/stories/${storyId}${sceneId ? `?scene=${sceneId}` : ''}`;
				const after =
					written > 0 ? `, after ${written} ${written === 1 ? 'summary' : 'summaries'}` : '';
				let title: string;
				if (result.noModel) {
					title = `No model is chosen for the Assistant, so it stopped summarising "${story.title}"${after}. ${PICK_MODEL}, then run it again.`;
				} else if (result.disabled) {
					title = `The Assistant is turned off, so it stopped summarising "${story.title}"${after}. Switch it back on in your settings, then run it again.`;
				} else if (written === 0 && result.failed > 0) {
					title = `The Assistant could not summarise "${story.title}". Check the endpoint in your settings.`;
				} else if (result.stoppedFailing) {
					title = `The Assistant stopped summarising "${story.title}"${after}, because ${MAX_FAILURES_IN_A_ROW} in a row failed. Check the endpoint in your settings, then run it again.`;
				} else if (written === 0 && result.unusable) {
					title = `The Assistant wrote no new summary in "${story.title}".`;
				} else if (written === 0 && result.changed) {
					title = `"${story.title}" changed while the Assistant was summarising it, so nothing was saved. Run it again to bring the summaries up to date.`;
				} else if (written === 0) {
					title = `The Assistant found nothing to summarise in "${story.title}".`;
				} else {
					title = `The Assistant updated ${written} ${written === 1 ? 'summary' : 'summaries'} in "${story.title}".`;
				}
				if (result.unusable) {
					title += ` ${result.unusable} ${result.unusable === 1 ? 'summary' : 'summaries'} came back empty or cut off, so nothing was kept of ${result.unusable === 1 ? 'it' : 'them'}. Raise Longest reply for Background work in its Tune window under Account, Assistant, then run it again.`;
				}
				if (result.aborted) {
					title = `The Assistant stopped summarising "${story.title}" before it finished, after ${written} ${written === 1 ? 'summary' : 'summaries'}.`;
				}
				if (result.capped) {
					title = `The Assistant stopped summarising "${story.title}" after ${written} ${written === 1 ? 'summary' : 'summaries'}, ${capStopPhrase(result.spentUsd ?? 0, result.spentEstimated)}. ${capContinueAdvice(result.spentUsd ?? 0, undefined, result.overCap)}`;
				}
				if (result.capNotApplied) title += ` ${result.capNotApplied}`;
				await notifyWriter(job.name, job, userId, 'assistant_summaries', {
					title,
					href
				});
				logEvent('info', 'assistant.summaries', {
					storyId,
					scenes: result.scenes,
					chapters: result.chapters,
					failed: result.failed,
					...(result.changed ? { changed: result.changed } : {}),
					...(result.unusable ? { unusable: result.unusable } : {}),
					...(result.stoppedFailing ? { stoppedFailing: true } : {}),
					...(result.noModel ? { noModel: true } : {}),
					...(result.disabled ? { disabled: true } : {})
				});
				// Settled as failed, as an enrich pass that stops the same way is: a
				// retry would be refused again. So is a scene that got no new summary.
				if (
					result.noModel ||
					result.disabled ||
					result.stoppedFailing ||
					(sceneId && written === 0 && !result.aborted)
				) {
					await boss.complete(job.name, job, { failed: true });
				}
			}
		},

		// The background enrichment pass over a universe's entities: stages alias,
		// detail, and summary suggestions for every entry with new prose to read.
		// A job naming a character rewrites that character's arc instead, and one
		// naming a read reads one entry's scenes in full. Owner
		// re-checked at run time; the writer is notified when it is done.
		async assistantEnrich(jobs: JobWithMetadata<AssistantEnrichData>[]) {
			for (const job of jobs) {
				if (job.data.characterId) {
					await characterArc(ctx, job, job.data.characterId);
					continue;
				}
				if (job.data.read) {
					await entityDetails(ctx, job, job.data.read);
					continue;
				}
				const { userId, universeId } = job.data;
				const [universe] = await db
					.select({
						ownerId: schema.universes.ownerId,
						name: schema.universes.name
					})
					.from(schema.universes)
					.where(and(eq(schema.universes.id, universeId), isNull(schema.universes.deletedAt)));
				if (!universe || universe.ownerId !== userId) {
					logEvent('warn', 'assistant.enrich_skipped', {
						universeId,
						userId,
						reason: universe ? 'not owner' : 'gone'
					});
					continue;
				}
				const result = await withJobRunSignal(boss, job, (signal) =>
					services.enrichUniverse(db, {
						userId,
						universeId,
						jobId: job.id,
						signal
					})
				);
				const href = `/universes/${universeId}/plan`;
				const name = universe.name;
				const suggestions = `${result.staged} ${result.staged === 1 ? 'suggestion' : 'suggestions'}`;
				// For a pass that stopped early: what it still left behind, if anything.
				const left = result.staged > 0 ? `, with ${suggestions} left` : '';
				const readNothing = result.entities === 0 && !result.unchanged && result.failed > 0;
				let title: string;
				if (result.noModel) {
					title = `No model is chosen for the Assistant, so it stopped reading the entries in "${name}"${left}. ${PICK_MODEL}, then type /enrich to carry on.`;
				} else if (result.disabled) {
					title = `The Assistant is turned off, so it stopped reading the entries in "${name}"${left}. Switch it back on in your settings, then type /enrich to carry on.`;
				} else if (result.stoppedFailing) {
					title = `The Assistant stopped reading the entries in "${name}" after ${MAX_FAILURES_IN_A_ROW} in a row could not be read${left}. Check the endpoint in your settings, then type /enrich to carry on.`;
				} else if (result.aborted) {
					title = `The Assistant stopped reading the entries in "${name}" before it finished${left}. Type /enrich to carry on.`;
				} else if (readNothing) {
					title = `The Assistant could not read the entries in "${name}". ${result.cutOff ?? 'Check the endpoint in your settings.'}`;
				} else if (result.staged === 0) {
					title = `The Assistant found nothing new to suggest for the entries in "${name}".`;
				} else {
					title = `The Assistant left ${suggestions} on the entries in "${name}". Open an entry in Plan to accept or reject them.`;
				}
				// The entries that failed in a pass that read or passed over others. A
				// pass stopped for failing already says why.
				if ((result.entities > 0 || !!result.unchanged) && !result.stoppedFailing) {
					const cutOffs = result.cutOffs ?? 0;
					const others = result.failed - cutOffs;
					if (cutOffs > 0) {
						title += ` ${entries(cutOffs)} could not be read: ${result.cutOff}`;
					}
					if (others > 0) {
						title += ` ${entries(others, cutOffs > 0)} could not be read. Check the endpoint in your settings.`;
					}
				}
				if (result.capped) {
					const stop = capStopPhrase(result.spentUsd ?? 0, result.spentEstimated);
					title = `The Assistant stopped reading the entries in "${name}" ${stop}${left}. ${capContinueAdvice(result.spentUsd ?? 0, undefined, result.overCap)}`;
				}
				if (result.capNotApplied) title += ` ${result.capNotApplied}`;
				await notifyWriter(ASSISTANT_ENRICH_QUEUE, job, userId, 'assistant_enrich', {
					title,
					href
				});
				logEvent('info', 'assistant.enrich', {
					universeId,
					entities: result.entities,
					staged: result.staged,
					failed: result.failed,
					...(result.disabled ? { disabled: true } : {}),
					...(result.noModel ? { noModel: true } : {}),
					...(result.stoppedFailing ? { stoppedFailing: true } : {})
				});
				// A pass that stopped on a problem, or could read nothing, is settled
				// as completed with a failed output, which the activity card reads as
				// failed instead of ready. pg-boss does not run it again: a retry
				// would stop the same way.
				if (result.noModel || result.disabled || result.stoppedFailing || readNothing) {
					await boss.complete(ASSISTANT_ENRICH_QUEUE, job, { failed: true });
				}
			}
		},

		async backup(jobs: Job<{ trigger?: 'scheduled' | 'manual' }>[]) {
			for (const job of jobs) {
				const result = await runBackup(db, job.data.trigger ?? 'scheduled');
				if (!result.ok) logEvent('error', 'backup.failed', { reason: result.reason });
				else if (result.skipped) logEvent('info', 'backup.skipped', { reason: 'unchanged' });
				else logEvent('info', 'backup.uploaded', { key: result.key });
			}
		},

		async email(jobs: Job<EmailJob>[]) {
			for (const job of jobs) {
				const resolved = await resolveEmailJob(db, job.data);
				if ('skipped' in resolved) {
					// A superseded link is routine; one that expired before it could be
					// sent means the person never got a working link, so it is a warning.
					logEvent(resolved.skipped === 'expired' ? 'warn' : 'info', 'email.skipped', {
						to: redactEmail(job.data.to),
						reason: resolved.skipped
					});
					continue;
				}
				await services.sendEmail(db, resolved.message);
				// Structured, with the recipient masked and the subject (which embeds
				// story titles) omitted, so account PII does not sit in the logs.
				logEvent('info', 'email.sent', { to: redactEmail(job.data.to) });
			}
		},

		// Transactional email that exhausted its retries (a prolonged SMTP
		// outage). The send is given up, but it must not vanish: log it loudly so
		// an operator knows. A link email holds no usable link to resend; the
		// person requests a new one (sign up again, forgot password, or retry the
		// change). The recipient flow already said "check your email", so there is
		// no other signal otherwise. The token id is safe to log: it is not a
		// credential.
		async emailDeadLetter(jobs: Job<EmailJob>[]) {
			for (const job of jobs) {
				logEvent('error', 'email.dropped', {
					to: redactEmail(job.data.to),
					...('tokenId' in job.data ? { tokenId: job.data.tokenId } : {})
				});
			}
		},

		// Notification digests: one email per recipient gathering everything that
		// arrived since the last one.
		async notificationDigest(jobs: Job<{ userId: string }>[]) {
			for (const job of jobs) {
				// The rows are marked emailed before sending: a job retry after a crash
				// then finds nothing to send rather than mailing the digest twice. The
				// cost is that a hard send failure drops one digest, which the next
				// notification re-forms; an un-recallable duplicate is the worse
				// outcome.
				const digest = await claimUserDigest(db, job.data.userId, origin);
				if (!digest) continue;
				await services.sendEmail(db, digest.email);
				logEvent('info', 'notify.digest', { userId: job.data.userId, count: digest.ids.length });
			}
		},

		async reviewerDigest(jobs: Job<{ reviewerId: string }>[]) {
			for (const job of jobs) {
				// The watermark advances before sending, for the same reason as the
				// user digest above: a retry must not re-send, even at the cost of
				// dropping a digest on a hard send failure.
				const digest = await claimReviewerDigest(db, job.data.reviewerId, origin);
				if (!digest) continue;
				await services.sendEmail(db, digest.email);
				logEvent('info', 'notify.reviewer_digest', { reviewerId: job.data.reviewerId });
			}
		},

		async purgeAccounts() {
			const due = await listAccountsDueForPurge(db);
			if (due.length === 0) return;
			const config = await effectiveAssetConfig(db);
			const store = config ? services.assetStore(config) : null;
			for (const userId of due) {
				try {
					await purgeAccount(db, userId, store, { requireSchedule: true });
					logEvent('info', 'purge.account', { userId });
				} catch (error) {
					logEvent('error', 'purge.account_failed', { userId, ...errorFields(error) });
				}
			}
		},

		// Trashed universes, stories and entries past their restore window go for good.
		// Universes first: their purge takes every story inside, trashed or not.
		async purgeUniverses() {
			for (const universeId of await listUniversesDueForPurge(db)) {
				try {
					if (await purgeUniverse(db, universeId, { dueAfterDays: UNIVERSE_TRASH_DAYS })) {
						logEvent('info', 'purge.universe', { universeId });
					}
				} catch (error) {
					logEvent('error', 'purge.universe_failed', { universeId, ...errorFields(error) });
				}
			}
			for (const storyId of await listStoriesDueForPurge(db)) {
				try {
					if (await purgeStory(db, storyId, { dueAfterDays: STORY_TRASH_DAYS })) {
						logEvent('info', 'purge.story', { storyId });
					}
				} catch (error) {
					logEvent('error', 'purge.story_failed', { storyId, ...errorFields(error) });
				}
			}
			for (const { type, id } of await listEntitiesDueForPurge(db)) {
				try {
					if (await purgeEntity(db, type, id, { dueAfterDays: ENTITY_TRASH_DAYS })) {
						logEvent('info', 'purge.entity', { type, entityId: id });
					}
				} catch (error) {
					logEvent('error', 'purge.entity_failed', { type, entityId: id, ...errorFields(error) });
				}
			}
			// The images only those stories and entries used are marked by the nightly
			// unused-image sweep; none is due to go sooner than that anyway.
		},

		// Bucket objects of deleted rows, once no kept backup can still point at
		// them. Expired exports are queued first, so their archives go in this
		// same run.
		async sweepDeletedObjects() {
			// A failure here is logged and leaves the object sweep to run.
			try {
				const expiredExports = await dropExpiredExports(db);
				if (expiredExports > 0) logEvent('info', 'export.expired', { count: expiredExports });
			} catch (error) {
				logEvent('error', 'export.expired_failed', errorFields(error));
			}
			const config = await effectiveAssetConfig(db);
			if (!config) return;
			const graceDays = objectDeletionGraceDays(await effectiveBackupConfig(db));
			const result = await sweepDeletedObjects(db, services.assetStore(config), graceDays);
			if (result.removed + result.kept + result.failed > 0) {
				logEvent(result.failed > 0 ? 'warn' : 'info', 'assets.sweep', {
					removed: result.removed,
					kept: result.kept,
					failed: result.failed
				});
			}
		},

		// Uploaded images nothing references any more: marked on the first run
		// that finds them unused, deleted once unused for long enough. Their
		// rows go and their bytes come back now; the objects are queued for the
		// sweep above.
		async sweepUnusedAssets() {
			// Saved speech audio no longer used, first and apart: a failure here
			// is logged and leaves the image sweep to run.
			try {
				const audio = await sweepUnusedSpeechAudio(db);
				if (audio.count + audio.failed > 0) {
					logEvent(audio.failed > 0 ? 'warn' : 'info', 'speech.unused_sweep', audio);
				}
			} catch (error) {
				logEvent('error', 'speech.unused_sweep_failed', errorFields(error));
			}
			const progress = { count: 0, bytes: 0 };
			try {
				const result = await sweepUnusedAssets(db, progress);
				if (result.count > 0) {
					logEvent('info', 'assets.unused_sweep', { deleted: result.count, bytes: result.bytes });
				}
			} catch (error) {
				// What the run freed before it failed stays freed.
				logEvent('error', 'assets.unused_sweep_failed', {
					deleted: progress.count,
					bytes: progress.bytes,
					...errorFields(error)
				});
				throw error;
			}
		},

		// The recorded progress of a review is disposable: it serves the status
		// endpoint while a run is in flight and a resume shortly after, and
		// nothing is lost when it goes. Old rows are swept so the table does not
		// grow for good.
		async purgeReviewRuns() {
			const deleted = await purgeReviewRuns(db);
			if (deleted > 0) logEvent('info', 'purge.review_runs', { deleted });
			const spend = await purgeJobSpend(db);
			if (spend > 0) logEvent('info', 'purge.job_spend', { removed: spend });
			// Activity log events past their ACTIVITY_EVENT_DAYS go in the same pass.
			const events = await purgeActivityEvents(db);
			if (events > 0) logEvent('info', 'purge.activity_events', { removed: events });
			// So do refused edits past their REFUSED_EDIT_DAYS.
			const refused = await purgeRefusedEdits(db);
			if (refused > 0) logEvent('info', 'purge.refused_edits', { removed: refused });
			// And read notifications past their NOTIFICATION_DAYS.
			const notices = await purgeNotifications(db);
			if (notices > 0) logEvent('info', 'purge.notifications', { removed: notices });
			// And offline sync's deletions and op answers past their SYNC_KEEP_DAYS.
			const sync = await purgeSyncRecords(db);
			if (sync > 0) logEvent('info', 'purge.sync_records', { removed: sync });
		},

		async remapMarkers() {
			const placed = await remapPendingMarkers(db);
			if (placed > 0) logEvent('info', 'markers.remapped', { rows: placed });
		},

		async purgeSessions() {
			const deleted = await purgeSessions(db);
			if (deleted > 0) logEvent('info', 'purge.sessions', { deleted });
			const tokens = await purgeAuthTokens(db);
			if (tokens > 0) logEvent('info', 'purge.auth_tokens', { deleted: tokens });
			// External access rides the same daily sweep: expired tokens, old
			// codes, and clients nobody connected.
			const access = await purgeExternalAccess(db);
			if (access.tokens + access.codes + access.clients > 0) {
				logEvent('info', 'purge.external_access', access);
			}
		}
	};
}
