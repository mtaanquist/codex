import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { removeGalleryImage, updateGalleryImage } from '#lib/server/entity-gallery';
import { rateLimitWrites } from '#lib/server/write-guard';
import { throwActionError } from '#lib/server/action-result';
import { readJson } from '#lib/server/validation';
import { saveInOrder } from '#lib/server/autosave-order';
import { parseSaveOrder } from '#lib/save-order';

// One gallery image: PATCH changes its caption and/or description, DELETE
// takes it out of the gallery.
//
// The page-hide save resends an image whose regular save is still on its way,
// and the two can arrive in either order. Each save carries its saver's name
// and number, and runs after an earlier one for the same image; one older
// than a save already seen is refused (409), so the older text never lands
// last. One held too long behind an earlier save gets 503, so the browser
// sends it again (see saveInOrder). Gallery saves keep their order apart from
// autosaved forms ('gallery:' bucket), so a page with many images does not
// push out the order of the writer's forms, or the other way round.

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
