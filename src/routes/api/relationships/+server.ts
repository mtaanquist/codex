import { error } from '@sveltejs/kit';
import { throwActionError } from '#lib/server/action-result';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { rateLimitWrites } from '#lib/server/write-guard';
import { createRelationship } from '#lib/server/relationships';
import { checkProseLength, readJson } from '#lib/server/validation';
import { isUuid } from '#lib/slug';

const KINDS = ['character', 'place', 'lore'] as const;

export const POST: RequestHandler = async ({ request, locals }) => {
	rateLimitWrites(locals.user!.id);
	const payload = await readJson<{
		fromKind?: unknown;
		fromId?: unknown;
		relationTypeId?: unknown;
		toId?: unknown;
		notesMd?: unknown;
	}>(request);
	if (
		!KINDS.includes(payload.fromKind as (typeof KINDS)[number]) ||
		typeof payload.fromId !== 'string' ||
		!isUuid(payload.fromId) ||
		typeof payload.relationTypeId !== 'string' ||
		!isUuid(payload.relationTypeId) ||
		typeof payload.toId !== 'string' ||
		!isUuid(payload.toId)
	) {
		error(400, 'fromKind, fromId, relationTypeId and toId are required');
	}

	if (typeof payload.notesMd === 'string') checkProseLength(payload.notesMd);
	const result = await createRelationship(db, locals.user!.id, {
		fromKind: payload.fromKind as (typeof KINDS)[number],
		fromId: payload.fromId,
		relationTypeId: payload.relationTypeId,
		toId: payload.toId,
		notesMd: typeof payload.notesMd === 'string' ? payload.notesMd : undefined
	});
	if (!result.ok) {
		throwActionError(result);
	}
	return Response.json({ id: result.id }, { status: 201 });
};
