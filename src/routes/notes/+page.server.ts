import type { Actions, PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import { createNote, listAllNotes } from '#lib/server/notes';
import { notesActions, selectedNote } from '#lib/server/notes-page';

// Every note the writer has; any of them opens here.
export const load: PageServerLoad = async ({ locals, url }) => ({
	notes: await listAllNotes(db, locals.user!.id),
	...(await selectedNote(locals.user!.id, url, () => true))
});

export const actions: Actions = notesActions<object>(async ({ locals }) => ({
	notesPath: '/notes',
	createNote: () =>
		createNote(db, locals.user!.id, { universeId: null, storyId: null }, 'All notes')
}));
