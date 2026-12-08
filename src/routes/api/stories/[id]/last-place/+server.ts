import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { ownedStory } from '#lib/server/story-access';
import { rememberPlace } from '#lib/server/last-place';
import { isUuid } from '#lib/slug';
import { readJson } from '#lib/server/validation';

const MAX_OFFSET = 2_147_483_647;

// Where the writer is in the story: the open scene and the caret offset, so
// the story reopens there. Not on the write rate limit: these come in the
// background while the writer types, and must not use up the budget saves need.
export const PUT: RequestHandler = async ({ params, request, locals }) => {
	const { story } = await ownedStory(params.id, locals.user!.id);
	const payload = await readJson<{ sceneId?: unknown; offset?: unknown }>(request);
	const { sceneId, offset } = payload;
	if (typeof sceneId !== 'string' || !isUuid(sceneId)) error(400, 'sceneId must be a scene id');
	if (
		offset !== null &&
		(typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > MAX_OFFSET)
	) {
		error(400, 'offset must be a whole number of characters, or null');
	}
	const stored = await rememberPlace(db, story.id, sceneId, offset);
	if (!stored) error(404, 'Scene not found');
	return new Response(null, { status: 204 });
};
