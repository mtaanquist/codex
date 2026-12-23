import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { markNotificationsRead } from '#lib/server/notify';
import { readJson } from '#lib/server/validation';
import { isUuid } from '#lib/slug';

// Far more than a page shows.
const MAX_IDS = 1000;

// Marks notifications read: {ids: [...]} for specific ones, {all: true}
// for everything unread.
export const POST: RequestHandler = async ({ request, locals }) => {
	const payload = await readJson<{ ids?: unknown; all?: unknown }>(request);
	if (payload.all === true) {
		await markNotificationsRead(db, locals.user!.id, null);
	} else if (
		Array.isArray(payload.ids) &&
		payload.ids.length <= MAX_IDS &&
		payload.ids.every((id) => typeof id === 'string' && isUuid(id))
	) {
		await markNotificationsRead(db, locals.user!.id, payload.ids);
	} else {
		error(400, 'Send ids or all.');
	}
	return Response.json({ ok: true });
};
