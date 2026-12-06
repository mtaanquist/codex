import { error, type RequestHandler } from '@sveltejs/kit';
import { db } from '#lib/server/db';
import { embeddingsJobReason, getAssistantJobState, reviewJobState } from '#lib/server/jobs';
import { loadReviewRun } from '#lib/server/review-runs';
import { chapterDraftProgress } from '#lib/server/scene-drafts';
import { narrationJobStatus } from '#lib/server/tts/narrate';

// Where the activity center and the review modal poll a queued Assistant job
// (review, summaries, enrichment, a character arc, a details read, a scene draft, or a narration) to completion. Job ids are unguessable, and the reply
// carries only the job's progress, so a signed-in user may read any id they
// hold; the recorded progress of a review is scoped to the user who started it.
export const GET: RequestHandler = async ({ url, locals }) => {
	if (!locals.user) error(401, 'Sign in to check a job.');
	const kind = url.searchParams.get('kind');
	const id = url.searchParams.get('id');
	const known = [
		'review',
		'summaries',
		'enrich',
		'arc',
		'details',
		'draft',
		'embeddings',
		'narration'
	] as const;
	const isKind = (value: string | null): value is (typeof known)[number] =>
		known.includes(value as (typeof known)[number]);
	if (!isKind(kind) || !id) {
		error(400, 'A job kind and id are required.');
	}
	const state = await getAssistantJobState(kind, id);
	if (kind === 'draft') {
		// A chapter draft says how many of its scenes are settled.
		const progress = await chapterDraftProgress(db, locals.user.id, id);
		return Response.json(progress ? { state, phase: 'scenes', ...progress } : { state });
	}
	if (kind === 'embeddings' && state === 'failed') {
		const reason = await embeddingsJobReason(locals.user.id, id);
		return Response.json(reason ? { state, reason } : { state });
	}
	if (kind === 'narration') {
		// How many scenes are done, and why it stopped when it ended early.
		const status = await narrationJobStatus(db, locals.user.id, id);
		const progress =
			status?.total !== undefined
				? { phase: 'scenes', completed: status.completed ?? 0, total: status.total }
				: {};
		const reason = state === 'failed' && status?.reason ? { reason: status.reason } : {};
		return Response.json({ state, ...progress, ...reason });
	}
	if (kind !== 'review') return Response.json({ state });

	const run = await loadReviewRun(db, id, locals.user.id);
	if (!run) return Response.json({ state });
	return Response.json({
		state: reviewJobState(state, run.phase),
		phase: run.phase,
		completed: run.completed.length,
		total: run.total,
		currentSceneTitle: run.currentSceneTitle ?? null,
		reviewed: run.reviewed,
		failed: run.failed,
		notes: run.notes,
		failures: run.failures,
		summariesRefreshed: run.summariesRefreshed ?? false,
		aborted: run.aborted ?? false,
		capped: run.capped ?? false,
		spentUsd: run.spentUsd ?? null,
		spentEstimated: run.spentEstimated ?? false,
		overCap: run.overCap ?? false
	});
};
