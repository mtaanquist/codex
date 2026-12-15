import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { removeGalleryImage, updateGalleryImage } from '#lib/server/entity-gallery';
import { rateLimitWrites } from '#lib/server/write-guard';
import { throwActionError } from '#lib/server/action-result';
import { readJson } from '#lib/server/validation';
import { saveInOrder } from '#lib/server/autosave-order';
import { parseSaveOrder } from '#lib/save-order';

// One gallery image: PATCH changes its caption and/or description, DELETE removes it.
// The page-hide save may race the regular one, so saves run in order per image and an
// older one is refused (409), or 503 when held too long (see saveInOrder). Gallery saves
// keep their own order ('gallery:' bucket), apart from autosaved forms.

export const PATCH: RequestHandler = async ({ params, request, locals }) => {
	rateLimitWrites(locals.user!.id);
	const { caption, description, order } = await readJson<{
		caption?: unknown;
		description?: unknown;
		order?: unknown;
	}>(request);
	const saveOrder = parseSaveOrder(order);
	if (
		(caption !== undefined && typeof caption !== 'string') ||
		(description !== undefined && typeof description !== 'string') ||
		saveOrder === 'invalid'
	) {
		error(400, 'The request was not understood.');
	}
	const save = async () => {
		const result = await updateGalleryImage(db, locals.user!.id, params.id, params.imageId, {
			caption,
			descriptionMd: description
		});
		if (!result.ok) throwActionError(result);
		return Response.json({ ok: true });
	};
	if (!saveOrder) return save();
	const outcome = await saveInOrder(
		`gallery:${locals.user!.id}`,
		{ form: `${params.imageId}-${saveOrder.source}`, seq: saveOrder.seq, press: false },
		save,
		{ signal: request.signal }
	);
	if (outcome.ran) return outcome.value;
	return new Response(null, { status: outcome.why === 'older' ? 409 : 503 });
};

export const DELETE: RequestHandler = async ({ params, locals }) => {
	rateLimitWrites(locals.user!.id);
	const result = await removeGalleryImage(db, locals.user!.id, params.id, params.imageId);
	if (!result.ok) throwActionError(result);
	return Response.json({ ok: true });
};
