import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { throwActionError } from '#lib/server/action-result';
import { createStoryEntity, nameTakenMessage } from '#lib/server/create-entity';
import { entryNamed } from '#lib/server/entity-lookups';
import { queueUniverseMentions } from '#lib/server/jobs';
import { ownedStory } from '#lib/server/story-access';
import { readJson } from '#lib/server/validation';
import { rateLimitWrites } from '#lib/server/write-guard';
import { isUuid } from '#lib/slug';

const TYPES = ['character', 'place', 'lore_entry'] as const;

// Create-from-selection in the scene editor: an entity by name alone. The
// universe rebuild picks the new name up across every scene.
export const POST: RequestHandler = async ({ params, request, locals }) => {
	rateLimitWrites(locals.user!.id);
	const { story, universe } = await ownedStory(params.id, locals.user!.id);
	const payload = await readJson<{
		type?: unknown;
		name?: unknown;
		categoryId?: unknown;
		sameName?: unknown;
	}>(request);
	if (!TYPES.includes(payload.type as (typeof TYPES)[number]) || typeof payload.name !== 'string') {
		error(400, 'type and name are required');
	}
	if (typeof payload.categoryId === 'string' && !isUuid(payload.categoryId)) {
		error(400, 'categoryId must name a category');
	}
	// Asked once, as the Plan sidebar does: two entries may share a name.
	if (payload.sameName !== true) {
		const existing = await entryNamed(db, universe.id, payload.name);
		if (existing) error(409, nameTakenMessage(existing));
	}
	const result = await createStoryEntity(
		db,
		{ universeId: universe.id, ownerId: locals.user!.id, storyId: story.id },
		payload.type as (typeof TYPES)[number],
		payload.name,
		{ categoryId: typeof payload.categoryId === 'string' ? payload.categoryId : undefined }
	);
	if (!result.ok) throwActionError(result);
	await queueUniverseMentions(universe.id);
	return Response.json({ ok: true, id: result.id });
};
