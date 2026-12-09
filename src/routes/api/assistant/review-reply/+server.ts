import { error } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { reviewThreads } from '#lib/server/db/schema';
import { ownedStory } from '#lib/server/story-access';
import { readAssistantPayload, requireAssistantGate } from '#lib/server/llm/assistant-route';
import { checkReviewReplyTarget, ReviewReplyRefused } from '#lib/server/llm/review-reply';
import { queueAssistantReply } from '#lib/server/jobs';
import { isUuid } from '#lib/slug';

// The Assistant answering in a review thread of its own (a note it opened, or
// the discussion under its own edit): triggered after the
// author replies there. The answer runs as a background job (see
// answerReviewThread), since a slow model can take minutes; the page follows
// the job and shows the reply when it lands. The run has two scoped tools,
// reply_in_thread, and update_suggestion when the thread discusses one of its
// suggestions, whose targets are fixed server-side, never taken from the
// model, plus scene reads held to this story (guests read the reply; see
// prepareReviewReply). suggestionId names the edit of a pattern note the
// author asked about. Only the story owner can trigger it, and only on
// the Assistant's own threads, so a guest reviewer can never spend the owner's
// endpoint.
export const POST: RequestHandler = async ({ request, locals }) => {
	const { userId, payload } = await readAssistantPayload<{
		threadId?: unknown;
		suggestionId?: unknown;
	}>(request, locals);
	const threadId = typeof payload.threadId === 'string' ? payload.threadId : '';
	if (!isUuid(threadId)) error(400, 'threadId is required.');
	if (
		payload.suggestionId !== undefined &&
		(typeof payload.suggestionId !== 'string' || !isUuid(payload.suggestionId))
	) {
		error(400, 'suggestionId must be an id.');
	}
	const suggestionId = payload.suggestionId as string | undefined;

	const [threadRow] = await db
		.select({ storyId: reviewThreads.storyId })
		.from(reviewThreads)
		.where(eq(reviewThreads.id, threadId));
	if (!threadRow) error(404, 'That thread does not exist.');

	// 404s unless the user owns the story the thread belongs to.
	const { story } = await ownedStory(threadRow.storyId, userId);

	await requireAssistantGate(userId, story.id);

	// Checked now so a refusal reaches the page; the job checks again when it
	// runs, against whatever the thread holds then.
	try {
		await checkReviewReplyTarget(db, { storyId: story.id, threadId, suggestionId });
	} catch (err) {
		if (err instanceof ReviewReplyRefused) error(err.status, err.message);
		throw err;
	}

	const jobId = await queueAssistantReply({
		userId,
		storyId: story.id,
		threadId,
		...(suggestionId ? { suggestionId } : {})
	});
	// A reply to this conversation is already waiting to start; it reads the
	// thread when it does, so this question is answered with it.
	if (jobId === 'coalesced') {
		error(409, 'The Assistant will answer this together with your last question.');
	}
	if (!jobId) error(503, 'Could not ask the Assistant. Try again in a moment.');
	return Response.json({ jobId });
};
