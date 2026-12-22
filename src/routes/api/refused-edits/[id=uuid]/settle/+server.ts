import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { settleRefusedEdit } from '#lib/server/refused-edits';
import { rateLimitWrites } from '#lib/server/write-guard';

// The writer keeps the scene's text over a conflict copy. Nothing is
// overwritten: the copy leaves the "Scenes with two versions" list and stays in History.
// declined: the writer chose the scene's version in the dialog (an editor
// settling its own copies once its text landed sends nothing).
export const POST: RequestHandler = async ({ params, locals, request }) => {
	rateLimitWrites(locals.user!.id);
	const declined = (await request.json().catch(() => null))?.declined === true;
	if (!(await settleRefusedEdit(db, locals.user!.id, params.id, declined)))
		error(404, 'That version is no longer kept.');
	return Response.json({ ok: true });
};
