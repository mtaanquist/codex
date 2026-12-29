import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { searchAll } from '#lib/server/search';
import { searchNotes } from '#lib/server/notes';
import { noteName } from '#lib/note-name';
import type { SearchResult } from '#lib/wire-types';
import { rateLimit } from '#lib/server/rate-limit';

// The command palette's search box. Owner-scoped; an empty query returns
// nothing rather than everything.
export const GET: RequestHandler = async ({ url, locals }) => {
	if (!rateLimit(`search:${locals.user!.id}`, 120, 60 * 1000).allowed) {
		error(429, 'Too many searches. Wait a minute.');
	}
	const query = url.searchParams.get('q') ?? '';
	// Notes are added here and not in searchAll, which the Assistant uses too: it
	// sees a note that belongs to no story only when the writer attaches it.
	const [results, notes] = await Promise.all([
		searchAll(db, locals.user!.id, query),
		query.trim() ? searchNotes(db, locals.user!.id, query, 5) : []
	]);
	return Response.json({
		results: [
			...results,
			...notes.map((note): SearchResult => ({
				type: 'note',
				id: note.id,
				label: noteName(note),
				sublabel: note.storyTitle ?? note.universeName,
				href: note.href
			}))
		]
	});
};
