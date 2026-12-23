import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { throwActionError } from '#lib/server/action-result';
import { declareMembership, removeMembership } from '#lib/server/membership';
import { readJson } from '#lib/server/validation';
import { ownedStory } from '#lib/server/story-access';
import { rateLimitWrites } from '#lib/server/write-guard';
import { isUuid } from '#lib/slug';

// Declares or removes an entity's membership of the story, depending on
// the boolean in the payload.
export const PUT: RequestHandler = async ({ params, request, locals }) => {
	rateLimitWrites(locals.user!.id);
	const payload = await readJson<{
		kind?: unknown;
		entityId?: unknown;
		member?: unknown;
	}>(request);
	if (
		(payload.kind !== 'character' && payload.kind !== 'place') ||
		typeof payload.entityId !== 'string' ||
		!isUuid(payload.entityId) ||
		typeof payload.member !== 'boolean'
	) {
		error(400, 'kind, entityId and member are required');
	}
	const { story } = await ownedStory(params.id, locals.user!.id);
	const result = payload.member
		? await declareMembership(db, locals.user!.id, payload.kind, payload.entityId, story.id)
		: await removeMembership(db, locals.user!.id, payload.kind, payload.entityId, story.id);
	if (!result.ok) throwActionError(result);
	return Response.json({ ok: true });
};
