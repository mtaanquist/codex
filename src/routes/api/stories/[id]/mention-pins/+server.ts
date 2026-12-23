import { error } from '@sveltejs/kit';
import { throwActionError } from '#lib/server/action-result';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { rateLimitWrites } from '#lib/server/write-guard';
import { clearMentionPin, setMentionPin } from '#lib/server/mention-pins';
import { ownedStory } from '#lib/server/story-access';
import { queueUniverseMentions } from '#lib/server/jobs';
import { readJson } from '#lib/server/validation';
import { isUuid } from '#lib/slug';

const TYPES = ['character', 'place', 'lore_entry'] as const;

// Pins which entity an ambiguous name means in this story. A changed pin moves existing
// index rows, so the universe's scenes rebuild. Best-effort; the reconcile sweep self-heals.
export const POST: RequestHandler = async ({ params, request, locals }) => {
	rateLimitWrites(locals.user!.id);
	const payload = await readJson<{
		name?: unknown;
		targetType?: unknown;
		targetId?: unknown;
	}>(request);
	if (
		typeof payload.name !== 'string' ||
		!TYPES.includes(payload.targetType as (typeof TYPES)[number]) ||
		typeof payload.targetId !== 'string' ||
		!isUuid(payload.targetId)
	) {
		error(400, 'name, targetType, and targetId are required');
	}
	const { story } = await ownedStory(params.id, locals.user!.id);
	const result = await setMentionPin(
		db,
		locals.user!.id,
		story.id,
		payload.name,
		payload.targetType as (typeof TYPES)[number],
		payload.targetId
	);
	if (!result.ok) {
		throwActionError(result);
	}
	await queueUniverseMentions(story.universeId);
	return Response.json({ ok: true });
};

export const DELETE: RequestHandler = async ({ params, request, locals }) => {
	rateLimitWrites(locals.user!.id);
	const payload = await readJson<{ name?: unknown }>(request);
	if (typeof payload.name !== 'string') error(400, 'name is required');
	const { story } = await ownedStory(params.id, locals.user!.id);
	const removed = await clearMentionPin(db, locals.user!.id, story.id, payload.name);
	if (!removed) error(404, 'pin not found');
	await queueUniverseMentions(story.universeId);
	return Response.json({ ok: true });
};
