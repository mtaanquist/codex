import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { countSpotNotes, listCardNotes } from '#lib/server/notes';
import { isUuid } from '#lib/slug';

// The notes card's list, and with ?count the badge's number for one spot.
export const GET: RequestHandler = async ({ url, locals }) => {
	const id = (name: string) => {
		const value = url.searchParams.get(name);
		return value && isUuid(value) ? value : null;
	};
	const userId = locals.user!.id;
	const spot = id('spot');
	if (url.searchParams.has('count')) {
		return Response.json({ count: spot ? await countSpotNotes(db, userId, spot) : 0 });
	}
	const at = { spot, chat: id('chat'), story: id('story'), universe: id('universe') };
	return Response.json({
		notes: await listCardNotes(db, userId, at, url.searchParams.get('q') ?? '')
	});
};
