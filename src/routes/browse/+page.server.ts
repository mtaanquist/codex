import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import { browseEnabled } from '#lib/server/settings';
import { browseAuthors, browseStories, resolveFilters } from '#lib/server/browse';
import { listEntries } from '#lib/server/tags';
import { addressKey, rateLimit } from '#lib/server/rate-limit';
import { browseIndexable, parseBrowseQuery } from '#lib/browse';

const SEARCHES_PER_MINUTE = 30;
// Filter and paging requests run several queries too, so they have a looser
// limit of their own.
const PAGES_PER_MINUTE = 120;

export const load: PageServerLoad = async ({ url, getClientAddress, setHeaders }) => {
	if (!(await browseEnabled(db))) error(404, 'Not found');
	const query = parseBrowseQuery(url.searchParams);
	const ip = getClientAddress();
	const limits = [
		{
			result: rateLimit(`browse:pages:${addressKey(ip)}`, PAGES_PER_MINUTE, 60_000),
			message: 'Too many pages opened from this address just now. Wait a minute and try again.'
		},
		...(query.q
			? [
					{
						result: rateLimit(`browse:ip:${addressKey(ip)}`, SEARCHES_PER_MINUTE, 60_000),
						message: 'Too many searches just now. Wait a minute and try again.'
					}
				]
			: [])
	];
	for (const { result, message } of limits) {
		if (!result.allowed) {
			setHeaders({ 'retry-after': String(result.retryAfterSeconds) });
			error(429, message);
		}
	}
	const filters = await resolveFilters(db, query);
	const [{ books, next }, authors, genres, fandoms, warnings] = await Promise.all([
		browseStories(db, query, filters),
		query.after ? Promise.resolve([]) : browseAuthors(db, query, filters),
		listEntries(db, 'genre'),
		listEntries(db, 'fandom'),
		listEntries(db, 'warning')
	]);
	return {
		query: { ...query, after: query.after !== null },
		filters: {
			genre: filters.genre?.name ?? null,
			fandom: filters.fandom?.name ?? null,
			tag: filters.tag ? { name: filters.tag.name, slug: filters.tag.slug } : null
		},
		// The surviving entries' slugs, so the boxes show a filter that came in
		// by an old slug, and the page has one canonical address per filter.
		resolved: {
			genre: filters.genre?.slug ?? null,
			fandom: filters.fandom?.slug ?? null,
			tag: filters.tag?.slug ?? null
		},
		books,
		next,
		authors,
		lists: {
			genres: genres.map(({ name, slug }) => ({ name, slug })),
			fandoms: fandoms.map(({ name, slug }) => ({ name, slug })),
			warnings: warnings.map(({ name, slug }) => ({ name, slug }))
		},
		// A filter naming nothing that exists is an empty page; keep it out of
		// search engines.
		indexable:
			books.length > 0 &&
			browseIndexable(query) &&
			Boolean(query.genre) === Boolean(filters.genre) &&
			Boolean(query.fandom) === Boolean(filters.fandom) &&
			Boolean(query.tag) === Boolean(filters.tag)
	};
};
