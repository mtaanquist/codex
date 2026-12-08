import { error, type RequestHandler } from '@sveltejs/kit';
import {
	readAssistantPayload,
	requireAssistantStory,
	requireAssistantUniverse
} from '#lib/server/llm/assistant-route';
import { listRunningAssistantJobs, queueAssistantReview, runningJobTitle } from '#lib/server/jobs';
import { parseCategories, parsePatternScope, runPatternScope } from '#lib/review-shape';
import { db } from '#lib/server/db';
import { estimateStoryReview, wholeBookCheck } from '#lib/server/llm/estimate';
import { AssistantDisabledError } from '#lib/server/llm/gateway';
import { overlappingReviews } from '#lib/server/review-overlap';

// Queues a background Assistant review (it fans over many scenes, too long for a
// request). The owner is notified when it finishes, and the response carries the
// job id so the caller can poll it to completion. The review modal posts here
// for the chapter and story copyedit levels; the /continuity-review command
// posts here too, with mode 'continuity' and either a story focus or the whole
// universe. The scene level runs inline through /api/assistant/review.

export const POST: RequestHandler = async ({ request, locals }) => {
	const { userId, payload } = await readAssistantPayload<{
		storyId?: unknown;
		universeId?: unknown;
		chapterId?: unknown;
		categories?: unknown;
		patterns?: unknown;
		mode?: unknown;
		estimate?: unknown;
		wholeBook?: unknown;
		startOver?: unknown;
	}>(request, locals);
	const mode = payload.mode === 'continuity' ? 'continuity' : 'full';

	// Whether the whole-book pattern pass can be offered for this story: it reads
	// the scenes and counts them, and contacts no endpoint.
	if (payload.wholeBook === true) {
		const story = await requireAssistantStory(userId, payload.storyId);
		const wholeBook = await wholeBookCheck(db, { userId, storyId: story.id });
		return new Response(JSON.stringify({ wholeBook }), {
			headers: { 'content-type': 'application/json' }
		});
	}

	// The pre-flight estimate: the same request with estimate true asks what the
	// run would send and cost, queues nothing, and contacts no endpoint. It sizes
	// the copyedit and its pattern pass, so the continuity mode and the
	// whole-universe scope are refused here rather than answered with a figure
	// for something else.
	if (payload.estimate === true) {
		if (mode === 'continuity' || typeof payload.universeId === 'string') {
			error(400, 'An estimate is not available for this review type.');
		}
		const story = await requireAssistantStory(userId, payload.storyId);
		const chapterId = typeof payload.chapterId === 'string' ? payload.chapterId : undefined;
		const categories = parseCategories(payload.categories);
		const patterns = parsePatternScope(payload.patterns);
		try {
			const estimate = await estimateStoryReview(db, {
				userId,
				storyId: story.id,
				chapterId,
				categories,
				patterns,
				startOver: payload.startOver === true
			});
			// The writer's reviews already queued or running over the same ground,
			// for the window to warn about before starting another.
			const running = overlappingReviews(await listRunningAssistantJobs(userId), {
				storyId: story.id,
				universeId: story.universeId,
				chapterId,
				categories,
				patterns: runPatternScope(categories, patterns, chapterId)
			});
			return new Response(JSON.stringify({ ...estimate, ...(running.length ? { running } : {}) }), {
				headers: { 'content-type': 'application/json' }
			});
		} catch (err) {
			// No reviewer model configured: the run itself would refuse the same way,
			// so say that instead of returning an estimate with an empty model.
			if (err instanceof AssistantDisabledError) error(400, err.message);
			throw err;
		}
	}

	let jobId: string | 'coalesced' | null;
	if (mode === 'continuity' && typeof payload.universeId === 'string') {
		const universe = await requireAssistantUniverse(userId, payload.universeId);
		jobId = await queueAssistantReview({
			userId,
			universeId: universe.id,
			categories: [],
			mode: 'continuity'
		});
	} else if (mode === 'continuity') {
		const story = await requireAssistantStory(userId, payload.storyId);
		jobId = await queueAssistantReview({
			userId,
			storyId: story.id,
			categories: [],
			mode: 'continuity'
		});
	} else {
		const chapterId = typeof payload.chapterId === 'string' ? payload.chapterId : undefined;
		const categories = parseCategories(payload.categories);
		const patterns = runPatternScope(categories, parsePatternScope(payload.patterns), chapterId);
		const story = await requireAssistantStory(userId, payload.storyId);
		jobId = await queueAssistantReview({
			userId,
			storyId: story.id,
			chapterId,
			categories,
			...(patterns ? { patterns } : {}),
			// Carrying on from a stopped run is the default; only a literal true
			// from the review window starts over.
			...(payload.startOver === true ? { startOver: true as const } : {})
		});
	}
	if (jobId === 'coalesced') {
		error(
			409,
			'A review of this scope is already queued or running. It carries on; this request started nothing new.'
		);
	}
	if (!jobId) error(503, 'Could not start the review. Try again in a moment.');

	const title = await runningJobTitle(userId, jobId);
	return new Response(JSON.stringify({ ok: true, jobId, title }), {
		headers: { 'content-type': 'application/json' }
	});
};
