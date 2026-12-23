import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { throwActionError } from '#lib/server/action-result';
import { queueSceneMentions, queueUniverseMentions } from '#lib/server/jobs';
import { restoreRevision, type RevisionEntityType } from '#lib/server/revisions';
import { readJson } from '#lib/server/validation';
import { rateLimitWrites } from '#lib/server/write-guard';
import { isUuid } from '#lib/slug';

const REVISABLE = ['scene', 'character', 'place', 'lore_entry', 'note'] as const;

// Replaces the entity's text with the revision's; a new 'restore' revision
// lands on top of the timeline, so nothing is overwritten. A scene that
// already has that text is left untouched.
export const POST: RequestHandler = async ({ params, request, locals }) => {
	rateLimitWrites(locals.user!.id);
	const payload = await readJson<{ entityType?: unknown; entityId?: unknown }>(request);
	if (
		!REVISABLE.includes(payload.entityType as (typeof REVISABLE)[number]) ||
		typeof payload.entityId !== 'string' ||
		!isUuid(payload.entityId)
	) {
		error(400, 'entityType and entityId are required');
	}
	const entityType = payload.entityType as RevisionEntityType;
	const result = await restoreRevision(
		db,
		locals.user!.id,
		params.id,
		entityType,
		payload.entityId
	);
	if (!result.ok) throwActionError(result);
	if (entityType === 'scene') {
		await queueSceneMentions(payload.entityId);
	}
	// A restored name or alias set can add or remove mentions anywhere in
	// the universe.
	if (result.mentionsAffected && result.universeId) {
		await queueUniverseMentions(result.universeId);
	}
	return Response.json({ ok: true });
};
