// Client-side Assistant actions shared by the story page, the review pane, the
// command palette, and the review modal, so the fetch-and-feedback logic lives
// once. Server-side gating is re-checked by every endpoint; these just drive the
// requests and report progress through the activity center.
import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import type { ResolvedPathname } from '$app/types';
import { apiErrorMessage, pluralSuffix } from '#lib/format';
import {
	flashActivity,
	resolveActivity,
	startActivity,
	trackJob,
	type JobScope,
	labelJob
} from '#lib/activity.svelte';
import type { PatternScope, ReviewCategory } from '#lib/review-shape';
import { withQuery } from '#lib/href';
import type { JobKind } from '#lib/job-kinds';

// Asks the Assistant to review one scene inline. Stages comments and suggested
// edits, then opens the review page when anything was staged. An empty category
// set is the sparing pass; a non-empty set is an exhaustive pass over those
// categories.
export async function reviewSceneWithAssistant(
	sceneId: string,
	reviewHref: ResolvedPathname,
	categories: ReviewCategory[] = [],
	label = 'this scene'
): Promise<void> {
	const activityId = startActivity(`Reviewing ${label}...`);
	let response: Response;
	try {
		response = await fetch('/api/assistant/review', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ sceneId, categories })
		});
	} catch {
		resolveActivity(activityId, {
			state: 'failed',
			label: 'The Assistant could not review the scene',
			detail: 'Check your connection and try again.'
		});
		return;
	}
	if (!response.ok) {
		resolveActivity(activityId, {
			state: 'failed',
			label: 'The Assistant could not review the scene',
			detail: await apiErrorMessage(response, 'The Assistant could not review the scene.')
		});
		return;
	}
	const { staged } = (await response.json()) as { staged: number };
	if (staged > 0) {
		resolveActivity(activityId, {
			state: 'done',
			label: `Review ready: ${staged} note${pluralSuffix(staged)}`,
			detail: 'Open the review page to read them.',
			href: reviewHref
		});
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- callers pass a resolve() path; lint has no type information in .ts files
		await goto(reviewHref);
	} else {
		resolveActivity(activityId, {
			state: 'done',
			label: 'Reviewed',
			detail: 'The Assistant read the scene and had no notes to add.'
		});
	}
}

// Why a job never got a job id. 'network' means the request never landed;
// 'rejected' means the server refused to queue it (including the duplicate that
// is coalesced into a run already going). The message is what the server said,
// so a caller can show it rather than guessing. unconfirmed: the server said
// yes but its answer could not be read, so the job may be running.
export type JobStartFailure = {
	reason: 'network' | 'rejected';
	status?: number;
	message: string;
	unconfirmed?: boolean;
};

// Handed the queued job id so a caller can follow the job's own progress
// alongside the activity card. A null id always comes with the reason it is
// null, so a caller can tell "never started" from "finished with nothing".
export type JobIdHandler = (jobId: string | null, failure?: JobStartFailure) => void;

// Posts to a job endpoint and tracks the queued job to completion in the
// activity center, flashing a failure card if the request never lands. A 409
// means the same job is already queued or running: the card for that job is
// picked up instead. The
// caller supplies the endpoint, its payload, the activity labels, and the
// fallback messages for a network blip and a server rejection.
// How long starting a background job may take before the page gives up on
// the answer. Queuing is quick; this only bounds a request that hangs.
const START_TIME_LIMIT_MS = 30_000;
export const UNCONFIRMED_START_MESSAGE =
	'The site did not confirm that it started. If it did, it shows in Background jobs in a moment.';
export const START_NOT_CONFIRMED_LABEL = 'Start not confirmed';
export const NOT_RUNNING_MESSAGE =
	'The site did not confirm the start, and nothing like it is running now. Try again.';

// Whether a running job is over what a start asked for. A job over a
// universe carries no story or chapter (see findRunningAssistantJobs), so a
// start naming a story in it counts as a match. Otherwise the story, chapter
// and scene must be the same, a missing chapter meaning the whole story (a
// chapter review and a story review are different jobs), and so must the
// mode when the start names one (a continuity check is not a full review).
export function sameScope(job: JobScope, scope: JobScope | undefined): boolean {
	if (!scope) return true;
	if (scope.mode && scope.mode !== (job.mode ?? 'full')) return false;
	if (job.universeId) return !scope.universeId || scope.universeId === job.universeId;
	if (scope.universeId) return false;
	return (
		(!scope.storyId || scope.storyId === job.storyId) &&
		(scope.chapterId ?? null) === (job.chapterId ?? null) &&
		(scope.sceneId ?? null) === (job.sceneId ?? null)
	);
}

async function launchJob(opts: {
	url: string;
	payload: unknown;
	kind: Parameters<typeof trackJob>[0]['kind'];
	failLabel: string;
	startFallback: string;
	track: Omit<Parameters<typeof trackJob>[0], 'jobId' | 'kind'>;
	onJobId?: JobIdHandler;
	// Refusals that need no card: the caller shows them itself (through
	// onJobId, or a note of its own for a 409).
	quietStatuses?: number[];
}): Promise<void> {
	const lost = () => {
		const message = 'Check your connection and try again.';
		opts.onJobId?.(null, { reason: 'network', message });
		flashActivity('failed', opts.failLabel, message);
	};
	let response: Response;
	let body: { jobId?: string | null; title?: string | null } = {};
	try {
		// Covers reading the reply too, so a caller waiting on onJobId (a prompt
		// that stays open while it starts) is always answered.
		response = await fetch(opts.url, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(opts.payload),
			signal: AbortSignal.timeout(START_TIME_LIMIT_MS)
		});
	} catch {
		lost();
		return;
	}
	if (response.ok) {
		try {
			body = await response.json();
		} catch {
			// The server said yes, so the job may well be running: its card is
			// picked up from the jobs list rather than a failure shown. With no
			// such job running, a card says the start was not confirmed.
			opts.onJobId?.(null, {
				reason: 'network',
				message: UNCONFIRMED_START_MESSAGE,
				unconfirmed: true
			});
			const running = await resumeRunningJobs();
			if (!running.some((job) => job.kind === opts.kind && sameScope(job, opts.track.scope))) {
				flashActivity('done', START_NOT_CONFIRMED_LABEL, NOT_RUNNING_MESSAGE);
			}
			return;
		}
	}
	if (!response.ok) {
		const message = await apiErrorMessage(response, opts.startFallback);
		opts.onJobId?.(null, { reason: 'rejected', status: response.status, message });
		if (response.status === 409) {
			// The request joined a job that is already queued or running, so its own
			// card is shown rather than a failure, with a note unless the caller
			// shows that itself.
			if (!opts.quietStatuses?.includes(409)) flashActivity('done', 'Already running', message);
			void resumeRunningJobs();
			return;
		}
		if (opts.quietStatuses?.includes(response.status)) return;
		flashActivity('failed', opts.failLabel, message);
		return;
	}
	const jobId = typeof body?.jobId === 'string' ? body.jobId : null;
	const title = typeof body?.title === 'string' ? body.title : null;
	if (jobId) opts.onJobId?.(jobId);
	else opts.onJobId?.(null, { reason: 'rejected', message: opts.startFallback });
	// A job the server names is labelled as the jobs list labels it, so the card
	// does not change name when the list is next read (see resumeRunningJobs).
	const named = title ? jobLabels(opts.kind, opts.track.scope?.mode ?? 'full', `"${title}"`) : {};
	await trackJob({ jobId, kind: opts.kind, ...opts.track, ...named });
}

// Queues a whole-chapter or whole-story review (a background job, too long to
// run inline) and tracks it to completion in the activity center. The writer is
// also notified when its notes land on the review page.
export async function startBackgroundReview(opts: {
	storyId: string;
	chapterId?: string;
	categories: ReviewCategory[];
	patterns?: PatternScope;
	// Read every scene instead of carrying on from a review that stopped.
	startOver?: boolean;
	label: string;
	reviewHref: string;
	onJobId?: JobIdHandler;
}): Promise<void> {
	await launchJob({
		url: '/api/assistant/review-job',
		payload: {
			storyId: opts.storyId,
			chapterId: opts.chapterId,
			categories: opts.categories,
			patterns: opts.patterns,
			...(opts.startOver ? { startOver: true } : {})
		},
		kind: 'review',
		onJobId: opts.onJobId,
		failLabel: `Could not review ${opts.label}`,
		startFallback: 'Could not start the review.',
		track: {
			...jobLabels('review', 'full', opts.label),
			scope: { storyId: opts.storyId, chapterId: opts.chapterId, mode: 'full' },
			href: opts.reviewHref
		}
	});
}

// Queues a standalone continuity pass and tracks it to completion. A story
// focus checks one story; the universe surface checks every story against the
// others. Findings stage as review notes on the owning story's scenes, and the
// writer is notified when they land.
export async function startContinuityReview(opts: {
	scope: { storyId: string } | { universeId: string };
	label: string;
	reviewHref?: string;
}): Promise<void> {
	await launchJob({
		url: '/api/assistant/review-job',
		payload: { ...opts.scope, mode: 'continuity' },
		kind: 'review',
		failLabel: `Could not check continuity in ${opts.label}`,
		startFallback: 'Could not start the continuity pass.',
		track: {
			...jobLabels('review', 'continuity', opts.label),
			scope: { ...opts.scope, mode: 'continuity' },
			href: opts.reviewHref
		}
	});
}

// Kicks off the background summary pass and tracks it to completion in the
// activity center; the writer is also notified when it ends. With a scene, only
// that one's summary is written, again if need be; resolves when the job settles.
export async function startSummariesJob(
	storyId: string,
	scene?: { id: string; label: string }
): Promise<void> {
	const labels = jobLabels('summaries', 'full', scene?.label);
	await launchJob({
		url: '/api/assistant/summaries-job',
		payload: { storyId, sceneId: scene?.id },
		kind: 'summaries',
		failLabel: labels.failedLabel,
		startFallback: 'Could not start the summary pass.',
		track: { ...labels, scope: { storyId, sceneId: scene?.id } }
	});
}

// Kicks off the background enrichment pass over a universe's entries (the story
// focus runs over its universe) and tracks it in the activity center; the writer
// is also notified when it ends.
export async function startEnrichJob(
	scope: { storyId: string } | { universeId: string },
	label: string
): Promise<void> {
	await launchJob({
		url: '/api/assistant/enrich-job',
		payload: scope,
		kind: 'enrich',
		failLabel: `Could not suggest details for ${label}`,
		startFallback: 'Could not start the pass.',
		track: { ...jobLabels('enrich', 'full', label), scope }
	});
}

// Queues a rewrite of one character's arc and waits for it to finish, tracked
// in the activity center. Resolves when the job settles, so the caller can
// reload the page data to show the new arc.
export async function startArcJob(opts: {
	characterId: string;
	universeId: string;
	name: string;
}): Promise<void> {
	await launchJob({
		url: '/api/assistant/arc-job',
		payload: { characterId: opts.characterId },
		kind: 'arc',
		failLabel: `Could not write the arc for ${opts.name}`,
		startFallback: 'Could not start writing the arc.',
		track: { ...jobLabels('arc', 'full', opts.name), scope: { universeId: opts.universeId } }
	});
}

// Queues a full-text read of one entry (the "Suggest details" button) and
// waits for it to finish, tracked in the activity center. Resolves when the
// job settles, so the caller can reload the page data to show the suggestions.
// request is how the endpoint is told the scope (a universe by id or slug).
export async function startDetailsJob(opts: {
	entityId: string;
	request: { storyId: string } | { universeId: string };
	scope: { storyId: string } | { universeId: string };
	mode: 'scenes' | 'book';
	name: string;
}): Promise<void> {
	await launchJob({
		url: '/api/assistant/enrich',
		payload: { ...opts.request, entityId: opts.entityId, mode: opts.mode },
		kind: 'details',
		failLabel: `Could not suggest details for ${opts.name}`,
		startFallback: 'Could not start the read.',
		track: { ...jobLabels('details', 'full', opts.name), scope: opts.scope }
	});
}

// Asks the Assistant to answer in a review thread it opened, after the writer
// wrote there, and waits for the answer, tracked in the activity center.
// Resolves when the job settles, so the caller can show the answer.
export async function startReviewReply(opts: {
	storyId: string;
	threadId: string;
	label: string;
}): Promise<void> {
	const { storyId, threadId } = opts;
	await launchJob({
		url: '/api/assistant/review-reply',
		payload: { threadId },
		kind: 'reply',
		failLabel: `Could not ask the Assistant in the review of ${opts.label}`,
		startFallback: 'Could not ask the Assistant.',
		// A question that joined an answer still waiting to start: the form's
		// "is replying..." note already covers it.
		quietStatuses: [409],
		track: {
			...jobLabels('reply', 'full', opts.label),
			scope: { storyId, threadId },
			href: resolve('/stories/[id]/review', { id: storyId })
		}
	});
}

// Where a search index's progress shows: the Embeddings part of the account
// page.
const EMBEDDINGS_INDEX_PATH = `${resolve('/account/[[section]]', { section: 'assistant' })}#assistant-embeddings-index`;

// Queues the full search index of the writer's stories in a universe and
// tracks it in the activity center. Resolves when the job settles. estimated
// is the model, server and price of the estimate the writer saw: the server
// refuses with 412 when the settings no longer match it, which onJobId hears
// and no failure card shows.
export async function startEmbeddingsIndex(opts: {
	universeId: string;
	name: string;
	estimated: { model: string; server: string; price: number | null };
	onJobId?: JobIdHandler;
}): Promise<void> {
	await launchJob({
		url: '/api/assistant/embeddings-index',
		payload: { universeId: opts.universeId, estimated: opts.estimated },
		kind: 'embeddings',
		onJobId: opts.onJobId,
		quietStatuses: [412],
		failLabel: `Could not index ${opts.name}`,
		startFallback: 'Could not start indexing.',
		track: {
			...jobLabels('embeddings', 'full', opts.name),
			scope: { universeId: opts.universeId },
			href: EMBEDDINGS_INDEX_PATH
		}
	});
}

// Queues the narration of a chapter or a whole story and tracks it in the
// activity center. expect is the voice and price of the estimate the writer
// confirmed: the server refuses with 412 when they no longer match, which
// onJobId hears and no failure card shows.
export async function startNarration(opts: {
	storyId: string;
	chapterId?: string;
	label: string;
	expect: { voiceKey: string; price: number | null; profileId?: string };
	onJobId?: JobIdHandler;
}): Promise<void> {
	await launchJob({
		url: '/api/speech/narrate',
		payload: { storyId: opts.storyId, chapterId: opts.chapterId, expect: opts.expect },
		kind: 'narration',
		onJobId: opts.onJobId,
		quietStatuses: [412],
		failLabel: `Could not narrate ${opts.label}`,
		startFallback: 'Could not start narrating.',
		track: {
			...jobLabels('narration', 'full', opts.label),
			scope: { storyId: opts.storyId, chapterId: opts.chapterId },
			href: resolve('/stories/[id]', { id: opts.storyId })
		}
	});
}

// Where a scene's draft shows: the scene in Write, with the draft open in the
// Assistant panel.
export function sceneDraftPath(storyId: string, sceneId: string): ResolvedPathname {
	// "show" opens the draft the scene has and nothing else: a link followed
	// after the draft was decided does not open a new form.
	return withQuery(resolve('/stories/[id]', { id: storyId }), { scene: sceneId, draft: 'show' });
}

// Asks for a scene draft. The server stages the draft and queues the job that
// writes it; the returned promise settles when that job does, so the caller
// can read the draft back. A refusal comes back as the server's own words.
export async function startSceneDraft(opts: {
	storyId: string;
	sceneId: string;
	brief: string;
	targetWords: number;
	pov: string;
	label: string;
}): Promise<{ ok: true; jobId: string; done: Promise<void> } | { ok: false; message: string }> {
	let response: Response;
	try {
		response = await fetch('/api/assistant/draft', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				storyId: opts.storyId,
				sceneId: opts.sceneId,
				brief: opts.brief,
				targetWords: opts.targetWords,
				pov: opts.pov
			})
		});
	} catch {
		return { ok: false, message: 'Check your connection and try again.' };
	}
	if (!response.ok) {
		return { ok: false, message: await apiErrorMessage(response, 'Could not start the draft.') };
	}
	const { jobId, title } = (await response.json()) as { jobId: string; title?: string | null };
	return {
		ok: true,
		jobId,
		done: followSceneDraft({ ...opts, jobId, label: named(title, opts.label) })
	};
}

// The label for a job the server names: as the jobs list labels it, so the
// card does not change name when the list is next read (see resumeRunningJobs).
function named(title: string | null | undefined, label: string): string {
	return title ? `"${title}"` : label;
}

// Follows a scene draft's job in the activity center, for one just started or
// one found still running after a reload.
export function followSceneDraft(opts: {
	jobId: string;
	storyId: string;
	sceneId: string;
	label: string;
}): Promise<void> {
	return trackJob({
		jobId: opts.jobId,
		kind: 'draft',
		...jobLabels('draft', 'full', opts.label),
		scope: { storyId: opts.storyId, sceneId: opts.sceneId },
		href: sceneDraftPath(opts.storyId, opts.sceneId)
	});
}

// Where a chapter's drafts show: the story in Write, with the chapter's drafts
// open in the Assistant panel.
function chapterDraftPath(storyId: string, chapterId: string): ResolvedPathname {
	return withQuery(resolve('/stories/[id]', { id: storyId }), { draftChapter: chapterId });
}

// Asks for a chapter draft: one background job that drafts the chosen scenes
// in order. A refusal comes back as the server's own words. skipped counts the
// scenes left out because they already had a draft waiting.
export async function startChapterDraft(opts: {
	storyId: string;
	chapterId: string;
	brief: string;
	targetWords: number;
	pov: string;
	scenes: { sceneId: string; brief: string }[];
	label: string;
}): Promise<{ ok: true; jobId: string; skipped: number } | { ok: false; message: string }> {
	let response: Response;
	try {
		response = await fetch('/api/assistant/draft/chapter', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				storyId: opts.storyId,
				chapterId: opts.chapterId,
				brief: opts.brief,
				targetWords: opts.targetWords,
				pov: opts.pov,
				scenes: opts.scenes
			})
		});
	} catch {
		return { ok: false, message: 'Check your connection and try again.' };
	}
	if (!response.ok) {
		return { ok: false, message: await apiErrorMessage(response, 'Could not start the draft.') };
	}
	const { jobId, skipped, title } = (await response.json()) as {
		jobId: string;
		skipped: unknown[];
		title?: string | null;
	};
	void followChapterDraft({ ...opts, jobId, label: named(title, opts.label) });
	return { ok: true, jobId, skipped: skipped.length };
}

// Follows a chapter draft's job in the activity center, for one just started
// or one found still running after a reload.
export function followChapterDraft(opts: {
	jobId: string;
	storyId: string;
	chapterId: string;
	label: string;
}): Promise<void> {
	return trackJob({
		jobId: opts.jobId,
		kind: 'draft',
		...jobLabels('draft', 'full', opts.label),
		scope: { storyId: opts.storyId, chapterId: opts.chapterId },
		href: chapterDraftPath(opts.storyId, opts.chapterId)
	});
}

// The activity card's three labels for a job. label names what the job is over
// ("your story", or a quoted title for a job picked up after a reload); a
// summary pass started from the panel needs none.
function jobLabels(
	kind: JobKind,
	mode: 'full' | 'continuity',
	label?: string
): { runningLabel: string; doneLabel: string; failedLabel: string } {
	if (kind === 'draft') {
		return {
			runningLabel: `Drafting ${label}...`,
			doneLabel: `Draft of ${label} ready`,
			failedLabel: `Could not draft ${label}`
		};
	}
	if (kind === 'narration') {
		return {
			runningLabel: `Narrating ${label}...`,
			doneLabel: `Finished narrating ${label}`,
			failedLabel: `Could not finish narrating ${label}`
		};
	}
	if (kind === 'reply') {
		return {
			runningLabel: `Answering in the review of ${label}...`,
			doneLabel: `Answered in the review of ${label}`,
			failedLabel: `Could not answer in the review of ${label}`
		};
	}
	if (kind === 'embeddings') {
		return {
			runningLabel: `Indexing ${label} for search...`,
			doneLabel: `Finished indexing ${label}`,
			failedLabel: `Could not finish indexing ${label}`
		};
	}
	if (kind === 'details') {
		return {
			runningLabel: `Reading your story for details about ${label}...`,
			// A finished read may have found nothing new; the notification says.
			doneLabel: `Finished reading for details about ${label}`,
			failedLabel: `Could not suggest details for ${label}`
		};
	}
	if (kind === 'arc') {
		return {
			runningLabel: `Writing the arc for ${label}...`,
			// The job may write the arc, find it up to date, or find it changed
			// again while it checked; the notification says which.
			doneLabel: `Finished with the arc for ${label}`,
			failedLabel: `Could not write the arc for ${label}`
		};
	}
	if (kind === 'enrich') {
		return {
			runningLabel: `Suggesting details for the entries in ${label}...`,
			// A finished pass may have found nothing new; the notification says.
			doneLabel: `Finished suggesting details for the entries in ${label}`,
			failedLabel: `Could not suggest details for ${label}`
		};
	}
	if (kind === 'summaries') {
		const of = label ? ` for ${label}` : '';
		return {
			runningLabel: `Updating summaries${of}...`,
			doneLabel: `Summaries${of} updated`,
			failedLabel: `Could not update summaries${of}`
		};
	}
	if (mode === 'continuity') {
		return {
			runningLabel: `Checking continuity in ${label}...`,
			doneLabel: `Continuity check of ${label} ready`,
			failedLabel: `Could not check continuity in ${label}`
		};
	}
	return {
		runningLabel: `Reviewing ${label}...`,
		doneLabel: `Review of ${label} ready`,
		failedLabel: `Could not review ${label}`
	};
}

// A job the server still has queued or running (GET /api/jobs).
export type RunningJob = JobScope & {
	id: string;
	kind: JobKind;
	mode: 'full' | 'continuity';
	title: string;
	startedAt?: string;
};

// Picks up the writer's unfinished Assistant jobs after a page load, so their
// activity cards and the story's run note come back. Jobs this tab already
// follows are skipped by trackJob. Returns the jobs found (none when the list
// could not be read).
export async function resumeRunningJobs(): Promise<RunningJob[]> {
	let jobs: RunningJob[];
	try {
		const response = await fetch('/api/jobs');
		if (!response.ok) return [];
		jobs = ((await response.json()) as { jobs: RunningJob[] }).jobs;
	} catch {
		return [];
	}
	for (const job of jobs) {
		const { id, kind, mode, title, storyId, chapterId, sceneId, universeId, threadId } = job;
		const queued = job.startedAt ? Date.parse(job.startedAt) : NaN;
		const labels = jobLabels(kind, mode, `"${title}"`);
		void trackJob({
			jobId: id,
			kind,
			startedAt: Number.isFinite(queued) ? queued : undefined,
			scope: {
				storyId,
				chapterId,
				sceneId,
				universeId,
				mode,
				...(threadId ? { threadId } : {})
			},
			...labels,
			href:
				(kind === 'review' || kind === 'reply') && storyId
					? resolve('/stories/[id]/review', { id: storyId })
					: kind === 'draft' && storyId && sceneId
						? sceneDraftPath(storyId, sceneId)
						: kind === 'draft' && storyId && chapterId
							? chapterDraftPath(storyId, chapterId)
							: kind === 'embeddings'
								? EMBEDDINGS_INDEX_PATH
								: kind === 'narration' && storyId
									? resolve('/stories/[id]', { id: storyId })
									: undefined
		});
		// One this tab started itself gets its title in the background jobs list.
		labelJob(id, labels.runningLabel);
	}
	return jobs;
}

// How soon a tab coming back into view checks for new jobs again.
const RECHECK_AFTER_MS = 10_000;

// Resumes the running jobs now, and again whenever the tab comes back into
// view, so a job started in another tab shows here as well. Returns the
// cleanup that stops listening.
export function watchRunningJobs(): () => void {
	let lastCheck = Date.now();
	void resumeRunningJobs();
	const onVisible = () => {
		if (document.visibilityState !== 'visible') return;
		if (Date.now() - lastCheck < RECHECK_AFTER_MS) return;
		lastCheck = Date.now();
		void resumeRunningJobs();
	};
	document.addEventListener('visibilitychange', onVisible);
	return () => document.removeEventListener('visibilitychange', onVisible);
}
