import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { removeGalleryImage, updateGalleryImage } from '#lib/server/entity-gallery';
import { rateLimitWrites } from '#lib/server/write-guard';
import { throwActionError } from '#lib/server/action-result';
import { readJson } from '#lib/server/validation';

// One gallery image: PATCH changes its caption and/or description, DELETE
// takes it out of the gallery.

export const PATCH: RequestHandler = async ({ params, request, locals }) => {
	rateLimitWrites(locals.user!.id);
	const { caption, description } = await readJson<{ caption?: unknown; description?: unknown }>(
		request
	);
	if (
		(caption !== undefined && typeof caption !== 'string') ||
		(description !== undefined && typeof description !== 'string')
	) {
		error(400, 'The request was not understood.');
	}
	const result = await updateGalleryImage(db, locals.user!.id, params.id, params.imageId, {
		caption,
		descriptionMd: description
	});
	if (!result.ok) throwActionError(result);
	return Response.json({ ok: true });
};

export const DELETE: RequestHandler = async ({ params, locals }) => {
	rateLimitWrites(locals.user!.id);
	const result = await removeGalleryImage(db, locals.user!.id, params.id, params.imageId);
	if (!result.ok) throwActionError(result);
	return Response.json({ ok: true });
};
