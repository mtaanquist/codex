import type { Actions, PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import { ownedUniverse } from '#lib/server/universe-access';
import { createNote, listUniverseNotes } from '#lib/server/notes';
import { notesActions, selectedNote } from '#lib/server/notes-page';

export const load: PageServerLoad = async ({ params, locals, url }) => {
	const universe = await ownedUniverse(params.id, locals.user!.id);
	const universeNotes = await listUniverseNotes(db, universe.id, locals.user!.id);

	// Universe notes only: a story note belongs to its story's view.
	const panel = await selectedNote(
		locals.user!.id,
		url,
		(note) => note.universeId === universe.id && note.storyId === null
	);

	return { universe, universeNotes, ...panel };
};

export const actions: Actions = notesActions(async ({ params, locals }) => {
	const universe = await ownedUniverse(params.id, locals.user!.id);
	return {
		notesPath: `/universes/${universe.slug}/notes`,
		createNote: () =>
			createNote(
				db,
				locals.user!.id,
				{ universeId: universe.id, storyId: null },
				`${universe.name} - Notes`
			)
	};
});
