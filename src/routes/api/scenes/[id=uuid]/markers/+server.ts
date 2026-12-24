import { error } from '@sveltejs/kit';
import { throwActionError } from '#lib/server/action-result';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { rateLimitWrites } from '#lib/server/write-guard';
import { createMarker } from '#lib/server/markers';
import { checkProseLength, readJson } from '#lib/server/validation';

// Turns the editor's current selection into a checkable marker. baseHash is
// the fingerprint of the text the anchors count into; a 409 means the scene
// holds another text by now, and carries that text and title.
export const POST: RequestHandler = async ({ params, request, locals }) => {
	rateLimitWrites(locals.user!.id);
	const payload = await readJson<{
		anchorStart?: unknown;
		anchorEnd?: unknown;
		bodyMd?: unknown;
		baseHash?: unknown;
	}>(request);
	if (typeof payload.anchorStart !== 'number' || typeof payload.anchorEnd !== 'number') {
		error(400, 'anchorStart and anchorEnd must be numbers');
	}
	if (typeof payload.bodyMd === 'string') checkProseLength(payload.bodyMd);
	const result = await createMarker(
		db,
		locals.user!.id,
		params.id,
		payload.anchorStart,
		payload.anchorEnd,
		typeof payload.bodyMd === 'string' ? payload.bodyMd : undefined,
		typeof payload.baseHash === 'string' ? payload.baseHash : undefined
	);
	if (!result.ok) {
		if (result.scene) {
			return Response.json({ message: result.reason, ...result.scene }, { status: 409 });
		}
		throwActionError(result);
	}
	return Response.json({ id: result.id }, { status: 201 });
};
