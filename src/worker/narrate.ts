// The narrate job: a chapter or a story narrated ahead of time.
import type { JobWithMetadata } from 'pg-boss';
import { NARRATION_QUEUE } from '../lib/server/queues.ts';
import { errorFields, logEvent } from '../lib/server/log.ts';
import {
	narrationLabel,
	saveNarrationProgress,
	CHAPTER_DELETED_MESSAGE,
	STORY_DELETED_MESSAGE
} from '../lib/server/tts/narrate.ts';
import { WriterStopError } from '../lib/server/llm/providers/types.ts';
import { withJobRunSignal } from './job-guard.ts';
import type { HandlerContext } from './handler-context.ts';
import type { NarrationData, WorkerServices } from './handlers.ts';

// Why a narration that failed in an unexpected way stopped, for the activity
// card and the notice.
const NARRATION_FAILED_REASON =
	'Something went wrong on this site. What was read by then is kept, so narrate again to carry on where it stopped.';

// The notice for a narration the queue ended (an expiry, a shutdown).
function narrationTimedOut(label: string): string {
	return `Narrating ${label} stopped before the end because it took too long or the site restarted. Narrate again to carry on where it stopped.`;
}

// Narrates a chapter or a story scene by scene, saving every chunk (see
// tts/narrate.ts). A run that ends early (the spend cap, the saved-audio
// limit, a refusal) settles as failed with the reason, which the
// activity card shows; one a busy service failed is run again and skips
// what it saved.
export async function narrateJobs(ctx: HandlerContext, jobs: JobWithMetadata<NarrationData>[]) {
	const { db, boss, services, notifyWriter } = ctx;
	for (const job of jobs) {
		const { userId, storyId, chapterId, expect, timeZone } = job.data;
		const scope = chapterId ? { storyId, chapterId } : { storyId };
		const label = await narrationLabel(db, userId, scope);
		if (!label) {
			// Deleted before the job started: settled as failed so the
			// activity card says why rather than showing it finished.
			logEvent('warn', 'speech.narrate_skipped', { userId, storyId, chapterId });
			const storyLabel = chapterId && (await narrationLabel(db, userId, { storyId }));
			await boss.complete(NARRATION_QUEUE, job.id, {
				failed: true,
				reason: storyLabel ? CHAPTER_DELETED_MESSAGE : STORY_DELETED_MESSAGE
			});
			await notifyWriter(NARRATION_QUEUE, job, userId, 'narration', {
				title: storyLabel
					? `Narrating a chapter of ${storyLabel} did not start because the chapter was deleted.`
					: 'Narrating did not start because the story was deleted.',
				...(storyLabel ? { href: `/stories/${storyId}` } : {})
			});
			continue;
		}
		const href = `/stories/${storyId}`;
		let runSignal: AbortSignal | undefined;
		let result: Awaited<ReturnType<WorkerServices['narrate']>>;
		try {
			result = await withJobRunSignal(boss, job, (signal) => {
				runSignal = signal;
				return services.narrate(db, {
					userId,
					scope,
					expect,
					timeZone: timeZone ?? 'UTC',
					signal,
					onProgress: (progress) => saveNarrationProgress(db, job, progress)
				});
			});
		} catch (error) {
			const stopped = job.signal.aborted;
			logEvent(stopped ? 'warn' : 'error', 'speech.narrate_failed', {
				userId,
				storyId,
				...(chapterId ? { chapterId } : {}),
				stopped,
				...errorFields(error)
			});
			// Thrown after a Stop or an expiry: treated as that stop, not as a
			// failure.
			if (stopped) {
				if (runSignal?.reason instanceof WriterStopError) continue;
				if (job.retryCount < job.retryLimit) throw error;
				await notifyWriter(NARRATION_QUEUE, job, userId, 'narration', {
					title: narrationTimedOut(label),
					href
				});
				continue;
			}
			// Something unexpected (the database, the account deleted while it
			// ran). pg-boss runs it again, and the retry skips what was saved;
			// the last try settles as failed and says so.
			if (job.retryCount < job.retryLimit) throw error;
			await boss.complete(NARRATION_QUEUE, job.id, {
				failed: true,
				reason: NARRATION_FAILED_REASON
			});
			await notifyWriter(NARRATION_QUEUE, job, userId, 'narration', {
				title: `Narrating ${label} stopped before the end. ${NARRATION_FAILED_REASON}`,
				href
			});
			continue;
		}
		const { message, ...counts } = result;
		logEvent(result.outcome === 'done' ? 'info' : 'warn', 'speech.narrate', {
			userId,
			storyId,
			...(chapterId ? { chapterId } : {}),
			...counts
		});
		if (result.outcome === 'stopped') {
			// A Stop says nothing: the writer asked for it. The queue also
			// ends a run that took too long (or the worker shutting down);
			// pg-boss runs it again, and only the last try tells the
			// writer (see shouldNotifyWriter).
			if (!job.signal.aborted || runSignal?.reason instanceof WriterStopError) continue;
			await notifyWriter(NARRATION_QUEUE, job, userId, 'narration', {
				title: narrationTimedOut(label),
				href
			});
			continue;
		}
		if (result.outcome === 'failed' && result.retryable && job.retryCount < job.retryLimit) {
			throw new Error(message ?? 'Narration failed.');
		}
		let title: string;
		if (result.outcome === 'done') {
			title = result.empty
				? `There was no text to narrate in ${label}, so nothing was read.`
				: result.scenes === 0
					? `Narrating ${label} ended because its scenes were deleted.`
					: result.made === 0
						? `Everything in ${label} was narrated already, so nothing new was read.`
						: `Finished narrating ${label}. Press Play in a scene to listen.`;
		} else {
			await boss.complete(NARRATION_QUEUE, job.id, {
				failed: true,
				reason: message,
				completed: result.completed,
				total: result.scenes
			});
			title =
				result.outcome === 'deleted'
					? `Narrating ${label} stopped because the ${message === CHAPTER_DELETED_MESSAGE ? 'chapter' : 'story'} was deleted.`
					: `Narrating ${label} stopped before the end. ${message ?? ''}`.trim();
		}
		await notifyWriter(NARRATION_QUEUE, job, userId, 'narration', { title, href });
	}
}
