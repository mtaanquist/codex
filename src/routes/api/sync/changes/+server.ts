import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { readChanges } from '#lib/server/sync-changes';
import { syncLimit } from '#lib/server/rate-limit';

// What changed in the signed-in account's stories since ?cursor= (everything
// without one), a page at a time, for the device's offline copy of ?account=.
export const GET: RequestHandler = async ({ url, locals, setHeaders }) => {
	// Every story's text: never kept in the browser's cache, which sign-out does not wipe.
	setHeaders({ 'cache-control': 'no-store' });
	const limit = syncLimit(locals.user!.id);
	if (!limit.allowed) {
		return Response.json(
			{ message: 'Too many syncs in a short time.' },
			{ status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } }
		);
	}
	// Another account's tab: its copy must not fill with this session's stories.
	const account = url.searchParams.get('account');
	if (account !== null && account !== locals.user!.id) {
		return Response.json({ wrongAccount: true }, { status: 409 });
	}
	return Response.json(await readChanges(db, locals.user!.id, url.searchParams.get('cursor')));
};
