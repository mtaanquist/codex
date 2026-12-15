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

// The Assistant answering in its own review thread after the author replies there, as a
// background job (see answerReviewThread); the page shows the reply when it lands. Its
// scoped tools (reply_in_thread, update_suggestion) have server-fixed targets, and its
// reads are held to this story. Only the owner can trigger it, so a guest never spends
// the owner's endpoint.
export const POST: RequestHandler = async ({ request, locals }) => {
	const { userId, payload } = await readAssistantPayload<{
		threadId?: unknown;
	}>(request, locals);
	const threadId = typeof payload.threadId === 'string' ? payload.threadId : '';
	if (!isUuid(threadId)) error(400, 'threadId is required.');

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
		await checkReviewReplyTarget(db, { storyId: story.id, threadId });
	} catch (err) {
		if (err instanceof ReviewReplyRefused) error(err.status, err.message);
		throw err;
	}

	const jobId = await queueAssistantReply({
		userId,
		storyId: story.id,
		threadId
	});
	// A reply in this thread is already waiting to start; it reads the
	// thread when it does, so this question is answered with it.
	if (jobId === 'coalesced') {
		error(409, 'The Assistant will answer this together with your last question.');
	}
	if (!jobId) error(503, 'Could not ask the Assistant. Try again in a moment.');
	return Response.json({ jobId });
};
