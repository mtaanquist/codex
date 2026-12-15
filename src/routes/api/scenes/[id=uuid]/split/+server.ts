import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { throwActionError } from '#lib/server/action-result';
import { rateLimitWrites } from '#lib/server/write-guard';
import { locateSplitInStory, splitScene } from '#lib/server/scene-split-merge';
import { queueSceneMentions } from '#lib/server/jobs';
import { readJson } from '#lib/server/validation';
import { BY_ASSISTANT, type EventActor } from '#lib/server/activity-events';

// Splits the scene at an offset (the editor saves first, so it is against the stored
// text) or at the start of an exact passage (`before`, the Assistant's proposal), located
// here, in whichever scene of the story holds it now. Refused when the text changes
// before the split lands.
export const POST: RequestHandler = async ({ params, request, locals }) => {
	rateLimitWrites(locals.user!.id);
	const payload = await readJson<{ offset?: unknown; before?: unknown; baseHash?: unknown }>(
		request
	);

	let targetSceneId = params.id;
	let offset: number;
	let baseHash: string | undefined;
	// A split at a passage is one the Assistant proposed in chat.
	let proposedBy: EventActor | undefined;
	if (typeof payload.before === 'string') {
		proposedBy = BY_ASSISTANT;
		const location = await locateSplitInStory(db, locals.user!.id, params.id, payload.before);
		if (!location.ok) throwActionError(location);
		targetSceneId = location.sceneId;
		offset = location.offset;
		baseHash = location.baseHash;
	} else if (typeof payload.offset === 'number') {
		offset = payload.offset;
		if (payload.baseHash !== undefined) {
			if (typeof payload.baseHash !== 'string' || payload.baseHash.length > 32) {
				error(400, 'baseHash must be a short string');
			}
			baseHash = payload.baseHash;
		}
	} else {
		error(400, 'offset must be a number');
	}

	const result = await splitScene(db, locals.user!.id, targetSceneId, offset, baseHash, proposedBy);
	if (!result.ok) throwActionError(result);
	await queueSceneMentions(targetSceneId);
	await queueSceneMentions(result.newSceneId);
	// splitSceneId names the scene that was actually cut, which the locate may
	// have re-targeted away from the requested one.
	return Response.json({ ok: true, newSceneId: result.newSceneId, splitSceneId: targetSceneId });
};
