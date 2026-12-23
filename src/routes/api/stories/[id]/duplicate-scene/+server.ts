import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { throwActionError } from '#lib/server/action-result';
import { rateLimitWrites } from '#lib/server/write-guard';
import { ownedStory } from '#lib/server/story-access';
import { duplicateScene } from '#lib/server/scene-split-merge';
import { queueSceneMentions } from '#lib/server/jobs';
import { readJson } from '#lib/server/validation';
import { isUuid } from '#lib/slug';

// Duplicates a scene as a full copy directly after the original.
export const POST: RequestHandler = async ({ params, request, locals }) => {
	rateLimitWrites(locals.user!.id);
	await ownedStory(params.id, locals.user!.id);
	const payload = await readJson<{ sceneId?: unknown }>(request);
	if (typeof payload.sceneId !== 'string' || !isUuid(payload.sceneId)) {
		error(400, 'sceneId must name a scene');
	}
	const result = await duplicateScene(db, locals.user!.id, payload.sceneId);
	if (!result.ok) throwActionError(result);
	await queueSceneMentions(result.newSceneId);
	return Response.json({ ok: true, newSceneId: result.newSceneId });
};
