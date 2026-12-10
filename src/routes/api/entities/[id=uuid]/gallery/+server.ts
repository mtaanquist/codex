import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { effectiveAssetConfig, s3AssetStore } from '#lib/server/assets';
import { addGalleryImage, listGallery, reorderGallery } from '#lib/server/entity-gallery';
import { rateLimitUploads, rateLimitWrites } from '#lib/server/write-guard';
import { throwActionError } from '#lib/server/action-result';
import { formText, readJson } from '#lib/server/validation';
import { ASSETS_OFF_MESSAGE } from '#lib/server/asset-storage-message';
import { isUuid } from '#lib/slug';

// An entity's gallery: GET lists it, POST uploads an image (multipart form:
// file, caption, description), PUT sets the order ({ ids }). Owner-scoped in
// the helpers.

export const GET: RequestHandler = async ({ params, locals }) => {
	const images = await listGallery(db, locals.user!.id, params.id);
	if (!images) error(404, 'This entry no longer exists. Reload the page.');
	return Response.json({ images });
};

export const POST: RequestHandler = async ({ params, request, locals }) => {
	rateLimitUploads(locals.user!.id);
	const config = await effectiveAssetConfig(db);
	if (!config) error(503, ASSETS_OFF_MESSAGE);
	const data = await request.formData();
	const file = data.get('file');
	if (!(file instanceof File) || file.size === 0) error(400, 'Choose an image to upload.');
	const result = await addGalleryImage(
		db,
		s3AssetStore(config),
		config,
		locals.user!.id,
		params.id,
		{
			filename: file.name,
			contentType: file.type,
			bytes: Buffer.from(await file.arrayBuffer()),
			caption: formText(data, 'caption'),
			descriptionMd: formText(data, 'description')
		}
	);
	if (!result.ok) throwActionError(result);
	return Response.json({ id: result.id }, { status: 201 });
};

export const PUT: RequestHandler = async ({ params, request, locals }) => {
	rateLimitWrites(locals.user!.id);
	const { ids } = await readJson<{ ids?: unknown }>(request);
	if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && isUuid(id))) {
		error(400, 'The request was not understood.');
	}
	const result = await reorderGallery(db, locals.user!.id, params.id, ids as string[]);
	if (!result.ok) throwActionError(result);
	return Response.json({ ok: true });
};
