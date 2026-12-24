// The assistant-review job: a story, chapter or universe reviewed unattended.
import type { JobWithMetadata } from 'pg-boss';
import { and, eq, isNull } from 'drizzle-orm';
import * as schema from '../lib/server/db/schema.ts';
import type { ReviewFailure } from '../lib/server/db/schema.ts';
import { logEvent } from '../lib/server/log.ts';
import { MAX_FAILURES_IN_A_ROW } from '../lib/server/llm/enrich.ts';
import { failureMessage } from '../lib/server/llm/scene-review.ts';
import { ReviewRunLoadError } from '../lib/server/review-runs.ts';
import { storyIsLive } from '../lib/server/universe-scope.ts';
import { capContinueAdvice, capStopPhrase } from '../lib/format.ts';
import { withJobRunSignal } from './job-guard.ts';
import type { HandlerContext } from './handler-context.ts';
import type { AssistantReviewData } from './handlers.ts';

// The first distinct thing that went wrong in a run, for the notification
// title. The whole list rides on the job status the review modal polls.
function firstFailure(failures: ReviewFailure[] | undefined): string {
	return [...new Set((failures ?? []).map((failure) => failure.message))][0] ?? '';
}

// What a run that stopped early still left behind, for the notification that
// says it stopped.
function staged(notes: number): string {
	if (notes === 0) return '';
	return `, with ${notes} note${notes === 1 ? '' : 's'} left`;
}

// A review that could not read its earlier progress fails the attempt, so
// pg-boss runs it again rather than the review starting over (#1113). The
// last attempt reports it like any other error.
function retryLoadFailure(err: unknown, job: JobWithMetadata<AssistantReviewData>): void {
	if (
		err instanceof ReviewRunLoadError &&
		!job.signal?.aborted &&
		job.retryCount < job.retryLimit
	) {
		throw err;
	}
}

// Whole-story or single-chapter Assistant review: fan over the scenes in
// scope, stage the Assistant's notes through the review tools, then tell
// the owner it is ready (or that the endpoint could not be reached).
// Matches the inline single-scene endpoint, just unattended and over many
// scenes.
export async function assistantReviewJobs(
	ctx: HandlerContext,
	jobs: JobWithMetadata<AssistantReviewData>[]
) {
	const { db, boss, services, notifyWriter } = ctx;
	for (const job of jobs) {
		const { userId, storyId, universeId, chapterId, categories, mode, patterns } = job.data;

		// A universe-wide continuity pass: no single story owns it. The notes
		// land on each owning story's scene; the writer is pointed at the
		// universe Plan page to follow them.
		if (mode === 'continuity' && universeId) {
			const [universe] = await db
				.select({
					ownerId: schema.universes.ownerId,
					name: schema.universes.name
				})
				.from(schema.universes)
				.where(and(eq(schema.universes.id, universeId), isNull(schema.universes.deletedAt)));
			if (!universe || universe.ownerId !== userId) {
				logEvent('warn', 'assistant.continuity_skipped', {
					universeId,
					userId,
					reason: universe ? 'not owner' : 'gone'
				});
				continue;
			}
			// Stored links use the id: a slug can pass to another row on a
			// rename or once this one is trashed.
			const href = `/universes/${universeId}/plan`;
			let title: string;
			try {
				const result = await withJobRunSignal(boss, job, (signal) =>
					services.reviewUniverseContinuity(db, {
						userId,
						universeId,
						jobId: job.id,
						signal
					})
				);
				if (!result.ran) {
					title = `There was nothing to compare for continuity in "${universe.name}".`;
				} else if (result.notes === 0) {
					title = `The Assistant found no continuity issues across "${universe.name}".`;
				} else {
					title = `The Assistant left ${result.notes} continuity note${result.notes === 1 ? '' : 's'} across "${universe.name}".`;
				}
				if (result.capped) {
					title = `The continuity pass on "${universe.name}" stopped ${capStopPhrase(result.spentUsd ?? 0, result.spentEstimated)}${staged(result.notes)}. ${capContinueAdvice(result.spentUsd ?? 0, 'run the review again', result.overCap)}`;
				}
				const problem = firstFailure(result.failures);
				if (problem) title += ` ${problem}`;
			} catch (err) {
				retryLoadFailure(err, job);
				title = `The Assistant could not run the continuity pass on "${universe.name}": ${failureMessage(err)}`;
			}
			await notifyWriter(job.name, job, userId, 'assistant_review', {
				title,
				href
			});
			logEvent('info', 'assistant.continuity', { universeId });
			continue;
		}

		if (!storyId) {
			logEvent('warn', 'assistant.review_skipped', { userId, reason: 'no scope' });
			continue;
		}
		const [story] = await db
			.select({
				ownerId: schema.stories.ownerId,
				title: schema.stories.title
			})
			.from(schema.stories)
			.where(and(eq(schema.stories.id, storyId), storyIsLive()));
		// Re-check ownership at run time: the story may have been deleted or
		// trashed since.
		if (!story || story.ownerId !== userId) {
			logEvent('warn', 'assistant.review_skipped', {
				storyId,
				userId,
				reason: story ? 'not owner' : 'gone'
			});
			continue;
		}
		const href = `/stories/${storyId}/review`;

		// A standalone story continuity pass: the consistency run alone, with
		// no per-scene copyedit passes before it.
		if (mode === 'continuity') {
			let title: string;
			try {
				const result = await withJobRunSignal(boss, job, (signal) =>
					services.reviewStoryContinuity(db, {
						userId,
						storyId,
						jobId: job.id,
						signal
					})
				);
				// The capped wording replaces the outcome line, so it is built
				// before the suffixes rather than over the top of them.
				if (result.capped) {
					title = `The continuity pass on "${story.title}" stopped ${capStopPhrase(result.spentUsd ?? 0, result.spentEstimated)}${staged(result.notes)}. ${capContinueAdvice(result.spentUsd ?? 0, 'run the review again', result.overCap)}`;
				} else if (!result.ran) {
					title = `"${story.title}" needs at least two scenes for a continuity pass.`;
				} else if (result.notes === 0) {
					title = `The Assistant found no continuity issues in "${story.title}".`;
				} else {
					title = `The Assistant left ${result.notes} continuity note${result.notes === 1 ? '' : 's'} on "${story.title}".`;
				}
				if (result.summariesRefreshed) title += ' Summaries were refreshed first.';
				const problem = firstFailure(result.failures);
				if (problem) title += ` ${problem}`;
			} catch (err) {
				retryLoadFailure(err, job);
				title = `The Assistant could not run the continuity pass on "${story.title}": ${failureMessage(err)}`;
			}
			await notifyWriter(job.name, job, userId, 'assistant_review', {
				title,
				href
			});
			logEvent('info', 'assistant.continuity', { storyId });
			continue;
		}

		// Like both continuity branches: an error that escapes the review must
		// still reach the writer, or the job fails with nothing said.
		let title: string;
		let done: Record<string, number | boolean>;
		try {
			const result = await withJobRunSignal(boss, job, (signal) =>
				services.reviewStoryScenes(db, {
					userId,
					storyId,
					chapterId,
					categories,
					patterns,
					// Only a literal true starts over; anything else carries on.
					startOver: job.data.startOver === true,
					jobId: job.id,
					signal
				})
			);
			const problem = firstFailure(result.failures);
			if (result.capped) {
				title = `The review of "${story.title}" stopped after ${result.reviewed} of ${result.total} scenes, ${capStopPhrase(result.spentUsd ?? 0, result.spentEstimated)}. ${capContinueAdvice(result.spentUsd ?? 0, 'run the review again', result.overCap)}`;
			} else if (result.aborted) {
				title = `The review of "${story.title}" was stopped before it finished.`;
			} else if (result.reviewed === 0 && result.failed > 0) {
				title = `The Assistant could not review "${story.title}": ${problem}`;
			} else if (result.stoppedFailing) {
				title = `The review of "${story.title}" stopped after ${result.reviewed} of ${result.total} scenes, because ${MAX_FAILURES_IN_A_ROW} in a row failed. Check the endpoint in your settings, then run the review again to continue.`;
			} else if (result.total === 0) {
				title = `There is no text to review in ${chapterId ? 'that chapter of ' : ''}"${story.title}" yet.`;
			} else if (result.notes === 0) {
				title = `The Assistant reviewed "${story.title}" and had no notes to add.`;
			} else {
				title = `The Assistant left ${result.notes} note${result.notes === 1 ? '' : 's'} on "${story.title}".`;
			}
			if (result.summariesRefreshed) title += ' Summaries were refreshed first.';
			if (result.failed > 0 && result.reviewed > 0) {
				title += ` ${result.failed} scene${result.failed === 1 ? '' : 's'} failed: ${problem}`;
			} else if (result.failed === 0 && problem) {
				title += ` ${problem}`;
			}
			done = { reviewed: result.reviewed, failed: result.failed, notes: result.notes };
		} catch (err) {
			retryLoadFailure(err, job);
			title = `The Assistant could not review "${story.title}": ${failureMessage(err)}`;
			done = { threw: true };
		}
		await notifyWriter(job.name, job, userId, 'assistant_review', {
			title,
			href
		});
		logEvent('info', 'assistant.review', { storyId, ...done });
	}
}
