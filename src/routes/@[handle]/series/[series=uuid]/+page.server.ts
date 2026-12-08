import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import { publicAuthorIdentity, publicSeries, publicUniverseLink } from '#lib/server/publish';
import { authorNameOrHandle } from '#lib/author-name';

// A series' public page at /@handle/series/<series id>: its title, its
// description and the author's listed stories in it, in reading order. Public
// and unguarded like the shelf, and like the shelf it shows only frozen
// editions. A series with nothing listed is a 404, so its title never leaks.
export const load: PageServerLoad = async ({ params }) => {
	const handle = params.handle.toLowerCase();
	const id = params.series.toLowerCase();
	const [found, identity] = await Promise.all([
		publicSeries(db, handle, id),
		publicAuthorIdentity(db, handle)
	]);
	if (!found) error(404, 'Not found');
	return {
		handle,
		id: found.id,
		title: found.title,
		descriptionMd: found.descriptionMd,
		books: found.books,
		universe: await publicUniverseLink(db, handle, found.universeId),
		author: authorNameOrHandle(identity, handle)
	};
};
