import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { throwActionError } from '#lib/server/action-result';
import { rateLimitWrites } from '#lib/server/write-guard';
import { ownedStory } from '#lib/server/story-access';
import { mergeScenes } from '#lib/server/scene-split-merge';
import { queueSceneMentions } from '#lib/server/jobs';
import { readJson } from '#lib/server/validation';
import { isUuid } from '#lib/slug';

// Merges the named scenes, in story order, into the earliest of them.
export const POST: RequestHandler = async ({ params, request, locals }) => {
	rateLimitWrites(locals.user!.id);
	const { story } = await ownedStory(params.id, locals.user!.id);
	const payload = await readJson<{ sceneIds?: unknown }>(request);
	const sceneIds = Array.isArray(payload.sceneIds)
		? payload.sceneIds.filter((id): id is string => typeof id === 'string')
		: [];
	if (!sceneIds.every(isUuid)) error(400, 'sceneIds must name scenes');
	const result = await mergeScenes(db, locals.user!.id, story.id, sceneIds);
	if (!result.ok) throwActionError(result);
	await queueSceneMentions(result.targetSceneId);
	return Response.json({ ok: true, targetSceneId: result.targetSceneId });
};
