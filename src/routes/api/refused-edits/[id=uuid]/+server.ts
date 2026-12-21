import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { getRefusedEdit } from '#lib/server/refused-edits';
import { ownedScene } from '#lib/server/scene-access';

// A scene's conflict copy with the scene's text now, for the dialog that
// compares the two side by side.
export const GET: RequestHandler = async ({ params, locals, setHeaders }) => {
	// The writer's text: not kept in the browser's cache past sign-out.
	setHeaders({ 'cache-control': 'no-store' });
	const copy = await getRefusedEdit(db, locals.user!.id, params.id);
	if (!copy || copy.entityType !== 'scene') error(404, 'That version is no longer kept.');
	const scene = await ownedScene(db, locals.user!.id, copy.entityId);
	if (!scene) error(404, 'This scene, or its story or universe, is in the trash.');
	return Response.json({
		id: copy.id,
		sceneId: scene.id,
		createdAt: copy.createdAt,
		// Null: the refused save left the title as it was; '' cleared it.
		title: copy.title,
		bodyMd: copy.bodyMd,
		// From before the scene was merged or split: offered to copy from only.
		partial: copy.partial,
		current: { title: scene.title, bodyMd: scene.bodyMd }
	});
};
