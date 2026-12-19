import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { readChanges } from '#lib/server/sync-changes';

// What changed in the signed-in account's stories since ?cursor= (everything
// without one), a page at a time, for the device's offline copy.
export const GET: RequestHandler = async ({ url, locals }) =>
	Response.json(await readChanges(db, locals.user!.id, url.searchParams.get('cursor')));
