import { fail, redirect } from '@sveltejs/kit';
import { db } from './db';
import { deleteNote, getNote, setNotePinned, type Note } from './notes';
import { listRevisions, type RevisionRow } from './revisions';
import { listRefusedEdits, type RefusedEditRow } from './refused-edits';
import { getHistoryEntry } from './refused-edit-restore';
import { isUuid } from '#lib/slug';
import { formText } from './validation';

// The Notes page, shared by the story, universe and all-notes scopes. Each route owns
// its access check and which notes it may open.

type NotesScope = {
	// Where the page lives, for redirecting back to it.
	notesPath: string;
	// Makes a new note in this scope and returns its id.
	createNote: () => Promise<string>;
};

// The structural slice of the route's RequestEvent the actions need; the All
// notes route has no [id] param.
type NotesEvent<Params> = {
	request: Request;
	params: Params;
	locals: App.Locals;
};

// The note picked by ?note=, when `belongs` lets this page open it, with its
// History and the entry picked by ?revision=.
export async function selectedNote(userId: string, url: URL, belongs: (note: Note) => boolean) {
	// Guard the uuid casts: a tampered query value would throw in Postgres
	// and 500 instead of being ignored.
	const noteId = url.searchParams.get('note');
	let selected: (Note & { readAt: string }) | null = null;
	if (noteId && isUuid(noteId)) {
		// Before the read: see note-session.
		const readAt = new Date().toISOString();
		const note = await getNote(db, noteId, userId);
		if (note && belongs(note)) selected = { ...note, readAt };
	}

	let revisionRows: RevisionRow[] = [];
	let refusedRows: RefusedEditRow[] = [];
	let revisionPreview = null;
	if (selected) {
		revisionRows = await listRevisions(db, 'note', selected.id);
		refusedRows = await listRefusedEdits(db, userId, 'note', selected.id);
		const revisionId = url.searchParams.get('revision');
		if (revisionId && isUuid(revisionId)) {
			revisionPreview = await getHistoryEntry(db, userId, revisionId, 'note', selected.id);
		}
	}
	return { selected, revisionRows, refusedRows, revisionPreview };
}

// resolveScope 404s on a foreign id and runs before anything else.
export function notesActions<Params = { id: string }>(
	resolveScope: (event: NotesEvent<Params>) => Promise<NotesScope>
) {
	return {
		createNote: async (event: NotesEvent<Params>) => {
			const scope = await resolveScope(event);
			const id = await scope.createNote();
			redirect(303, `${scope.notesPath}?note=${id}`);
		},
		setPinned: async (event: NotesEvent<Params>) => {
			const scope = await resolveScope(event);
			const data = await event.request.formData();
			const noteId = formText(data, 'noteId');
			const pinned = data.get('pinned') === 'true';
			if (!isUuid(noteId) || !(await setNotePinned(db, noteId, event.locals.user!.id, pinned))) {
				return fail(400, { scope: 'note', message: 'Could not update that note.' });
			}
			redirect(303, `${scope.notesPath}?note=${noteId}`);
		},
		deleteNote: async (event: NotesEvent<Params>) => {
			const scope = await resolveScope(event);
			const noteId = formText(await event.request.formData(), 'noteId');
			if (!isUuid(noteId) || !(await deleteNote(db, noteId, event.locals.user!.id))) {
				return fail(400, { scope: 'note', message: 'Could not delete that note.' });
			}
			redirect(303, scope.notesPath);
		}
	};
}
