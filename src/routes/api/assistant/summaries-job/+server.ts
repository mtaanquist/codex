import { error, json, type RequestHandler } from '@sveltejs/kit';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '#lib/server/db';
import { scenes } from '#lib/server/db/schema';
import { readAssistantPayload, requireAssistantStory } from '#lib/server/llm/assistant-route';
import { queueAssistantSummaries, runningJobTitle } from '#lib/server/jobs';
import { sceneSummaryOutOfDate } from '#lib/server/summary-currency';
import { isUuid } from '#lib/slug';

// A live scene of the story (whose owner is checked before), for its summary.
async function sceneOf(storyId: string, sceneId: unknown) {
	const [scene] =
		typeof sceneId === 'string' && isUuid(sceneId)
			? await db
					.select({
						id: scenes.id,
						bodyMd: scenes.bodyMd,
						summaryMd: scenes.summaryMd,
						summaryGeneratedAt: scenes.summaryGeneratedAt,
						updatedAt: scenes.updatedAt
					})
					.from(scenes)
					.where(and(eq(scenes.id, sceneId), eq(scenes.storyId, storyId), isNull(scenes.deletedAt)))
			: [];
	if (!scene) error(404, 'Scene not found');
	return scene;
}

// The summary of one scene as it is stored, for its dialog.
export const GET: RequestHandler = async ({ url, locals }) => {
	const story = await requireAssistantStory(locals.user!.id, url.searchParams.get('storyId'));
	const scene = await sceneOf(story.id, url.searchParams.get('sceneId'));
	const summary = scene.summaryMd?.trim() ?? '';
	return json({
		summary,
		// The writer's own is never written over.
		writersOwn: !!summary && !scene.summaryGeneratedAt,
		outOfDate: sceneSummaryOutOfDate(scene),
		empty: !scene.bodyMd.trim()
	});
};

// Queues whole-story summary maintenance as a background job (it reads every
// scene, too long for a request). The Assistant drafts missing scene and chapter
// summaries and refreshes the ones it wrote when the prose has changed, leaving
// any summary the writer wrote by hand alone. With a sceneId it writes that
// scene's summary again, changed or not. The owner is notified when it finishes.

export const POST: RequestHandler = async ({ request, locals }) => {
	const { userId, payload } = await readAssistantPayload<{ storyId?: unknown; sceneId?: unknown }>(
		request,
		locals
	);
	const story = await requireAssistantStory(userId, payload.storyId);
	const sceneId =
		payload.sceneId === undefined ? undefined : (await sceneOf(story.id, payload.sceneId)).id;

	const jobId = await queueAssistantSummaries({ userId, storyId: story.id, sceneId });
	if (jobId === 'coalesced') {
		error(
			409,
			sceneId
				? 'The Assistant is already writing this summary. It carries on; this started nothing new.'
				: 'A summary update for this story is already queued or running. To cover edits made after it starts, update summaries again when it finishes.'
		);
	}
	if (!jobId) error(503, 'Could not start the summary pass. Try again in a moment.');

	return json({ ok: true, jobId, title: await runningJobTitle(userId, jobId) });
};
