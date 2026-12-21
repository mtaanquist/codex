import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { readChanges } from '#lib/server/sync-changes';
import { syncLimit } from '#lib/server/rate-limit';

// What changed in the signed-in account's stories since ?cursor= (everything
// without one), a page at a time, for the device's offline copy of ?account=.
export const GET: RequestHandler = async ({ url, locals }) => {
	if (!syncLimit(locals.user!.id).allowed) error(429, 'Too many syncs in a short time.');
	// Another account's tab: its copy must not fill with this session's stories.
	const account = url.searchParams.get('account');
	if (account !== null && account !== locals.user!.id) {
		return Response.json({ wrongAccount: true }, { status: 409 });
	}
	return Response.json(await readChanges(db, locals.user!.id, url.searchParams.get('cursor')));
};
