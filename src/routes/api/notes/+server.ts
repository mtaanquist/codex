import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import {
	countSpotNotes,
	listAllNotes,
	listCardNotes,
	listSceneNotes,
	listStoryNotes,
	listUniverseNotes
} from '#lib/server/notes';
import { isUuid } from '#lib/slug';

const LISTS = new Map([
	['scene', listSceneNotes],
	['story', listStoryNotes],
	['universe', listUniverseNotes]
]);

// The notes card's list; with ?count the badge's number for one spot, and with
// ?of one of the lists the pages show (see freshNotes).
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
	const of = url.searchParams.get('of');
	if (of === 'all') return Response.json({ notes: await listAllNotes(db, userId) });
	const list = LISTS.get(of ?? '');
	if (list) {
		const listed = id('id');
		return Response.json({ notes: listed ? await list(db, listed, userId) : [] });
	}
	const at = { spot, chat: id('chat'), story: id('story'), universe: id('universe') };
	return Response.json({
		notes: await listCardNotes(db, userId, at, url.searchParams.get('q') ?? '')
	});
};
