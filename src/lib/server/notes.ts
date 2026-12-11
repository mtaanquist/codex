import type { NoteListItem } from '#lib/wire-types';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { Database } from './auth';
import { notes, revisions, scenes, stories, universes } from './db/schema';
import { labelWithTitle, recordRevision, REPLACED_LABEL } from './revisions';
import { BY_WRITER, recordActivityEvent } from './activity-events';
import { deleteRefusedEdits, recordRefusedEdit } from './refused-edits';
import { noteIsLive } from './universe-scope';
import type { ActionFailure } from './action-result';
import { noteFields, noteFieldsText, type NoteFields } from '#lib/record-fields';
import { textHash } from '#lib/text-hash';
import { supersededSave, type SaveOrder } from '#lib/save-order';

// Freeform writer notes, scoped to a universe or a story. Universe notes have
// story_id null; story notes carry both the story and its universe. The list
// order is pinned first, then most recently edited.

export type { NoteListItem } from '#lib/wire-types';

export type Note = {
	id: string;
	title: string | null;
	bodyMd: string;
	pinned: boolean;
	universeId: string | null;
	storyId: string | null;
};

const LIST_COLUMNS = {
	id: notes.id,
	title: notes.title,
	pinned: notes.pinned,
	updatedAt: notes.updatedAt
};

/** A story's own notes, newest-edited first within pinned and unpinned. */
export async function listStoryNotes(
	db: Database,
	storyId: string,
	userId: string
): Promise<NoteListItem[]> {
	return db
		.select(LIST_COLUMNS)
		.from(notes)
		.where(and(eq(notes.storyId, storyId), eq(notes.ownerId, userId), noteIsLive()))
		.orderBy(desc(notes.pinned), desc(notes.updatedAt));
}

/** A universe's own notes: those not attached to any story. */
export async function listUniverseNotes(
	db: Database,
	universeId: string,
	userId: string
): Promise<NoteListItem[]> {
	return db
		.select(LIST_COLUMNS)
		.from(notes)
		.where(
			and(
				eq(notes.universeId, universeId),
				isNull(notes.storyId),
				eq(notes.ownerId, userId),
				noteIsLive()
			)
		)
		.orderBy(desc(notes.pinned), desc(notes.updatedAt));
}

/** The notes attached to one scene, for the Notes panel beside the prose. */
export async function listSceneNotes(
	db: Database,
	sceneId: string,
	userId: string
): Promise<NoteListItem[]> {
	return db
		.select(LIST_COLUMNS)
		.from(notes)
		.where(and(eq(notes.sceneId, sceneId), eq(notes.ownerId, userId), noteIsLive()))
		.orderBy(desc(notes.pinned), desc(notes.updatedAt));
}

/** One note, owner-guarded; null when it is missing or another user's. */
export async function getNote(db: Database, noteId: string, userId: string): Promise<Note | null> {
	const [row] = await db
		.select({
			id: notes.id,
			title: notes.title,
			bodyMd: notes.bodyMd,
			pinned: notes.pinned,
			universeId: notes.universeId,
			storyId: notes.storyId
		})
		.from(notes)
		.where(and(eq(notes.id, noteId), eq(notes.ownerId, userId), noteIsLive()));
	return row ?? null;
}

/** Creates a blank universe note and returns its id. The caller checks
 * universe ownership. */
export async function createUniverseNote(
	db: Database,
	userId: string,
	universeId: string
): Promise<string> {
	const [row] = await db
		.insert(notes)
		.values({ ownerId: userId, universeId })
		.returning({ id: notes.id });
	return row.id;
}

// The first text of a note made with some, as QuickNote sends it.
export type NewNoteText = { title: string | null; bodyMd: string };

// Inserts the note, with its first text and that text's revision when given.
async function insertNote(
	db: Database,
	values: { ownerId: string; universeId: string; storyId: string; sceneId?: string },
	text?: NewNoteText
): Promise<string> {
	const fields = text ? noteFields(text.title, text.bodyMd) : null;
	const [row] = await db
		.insert(notes)
		.values({ ...values, ...fields })
		.returning({ id: notes.id });
	if (fields) await recordRevision(db, 'note', row.id, fields.bodyMd);
	return row.id;
}

/** Creates a story note (carrying its universe), blank unless text is given,
 * and returns its id. The caller checks story ownership. */
export async function createStoryNote(
	db: Database,
	userId: string,
	universeId: string,
	storyId: string,
	text?: NewNoteText
): Promise<string> {
	return insertNote(db, { ownerId: userId, universeId, storyId }, text);
}

// Locks the universe, then the scene if any, then the story, FOR SHARE, and
// says whether all are live. For share conflicts with a trash's update, so a
// trash waits for the caller's insert or lands first and is seen here. The
// order is the purges' and the scene changes' (universe, scenes, story), so
// none of them deadlocks this.
async function lockLiveParents(
	tx: Database,
	ids: { universeId: string; storyId: string; sceneId?: string }
): Promise<boolean> {
	const [universe] = await tx
		.select({ id: universes.id })
		.from(universes)
		.where(and(eq(universes.id, ids.universeId), isNull(universes.deletedAt)))
		.for('share');
	if (!universe) return false;
	if (ids.sceneId) {
		const [scene] = await tx
			.select({ id: scenes.id })
			.from(scenes)
			.where(
				and(eq(scenes.id, ids.sceneId), eq(scenes.storyId, ids.storyId), isNull(scenes.deletedAt))
			)
			.for('share');
		if (!scene) return false;
	}
	const [story] = await tx
		.select({ id: stories.id })
		.from(stories)
		.where(
			and(
				eq(stories.id, ids.storyId),
				eq(stories.universeId, ids.universeId),
				isNull(stories.deletedAt)
			)
		)
		.for('share');
	return Boolean(story);
}

/** createStoryNote, or null when the story or its universe is in the trash. */
export async function createLiveStoryNote(
	db: Database,
	userId: string,
	universeId: string,
	storyId: string,
	text?: NewNoteText
): Promise<string | null> {
	return db.transaction(async (tx) =>
		(await lockLiveParents(tx, { universeId, storyId }))
			? createStoryNote(tx, userId, universeId, storyId, text)
			: null
	);
}

/** Creates a story note attached to one scene, blank unless text is given,
 * and returns its id, or null when the scene, its story or its universe is in
 * the trash. The caller checks story ownership and that the scene belongs to
 * the story. */
export async function createSceneNote(
	db: Database,
	userId: string,
	universeId: string,
	storyId: string,
	sceneId: string,
	text?: NewNoteText
): Promise<string | null> {
	return db.transaction(async (tx) =>
		(await lockLiveParents(tx, { universeId, storyId, sceneId }))
			? insertNote(tx, { ownerId: userId, universeId, storyId, sceneId }, text)
			: null
	);
}

export type NoteSave = {
	title: string | null;
	bodyMd: string;
	// Fingerprints of the note texts the editor saved or may have saved (see
	// save-bases and record-fields). When the stored note is none of them it
	// was changed elsewhere, and the save is refused; null skips the check.
	baseHashes?: string[] | null;
	// The writer chose to keep this version over a newer one: the stored text
	// is kept in History first.
	overwrite?: boolean;
	// Which editor copy is saving, and which of its saves this is (see
	// save-order). Null or absent for a save that is not an editor's autosave.
	order?: SaveOrder | null;
};

// superseded: a later save from the same editor copy landed first, so this
// older one changed nothing.
export type NoteSaveResult =
	{ ok: true; superseded?: true } | { ok: false; conflict: NoteFields } | ActionFailure;

/** Saves a note's title and body, recording a body-only revision. */
export async function saveNote(
	db: Database,
	noteId: string,
	userId: string,
	save: NoteSave
): Promise<NoteSaveResult> {
	const note = await getNote(db, noteId, userId);
	if (!note) return { ok: false, code: 'not_found', reason: 'That note does not exist.' };
	const next = noteFields(save.title, save.bodyMd);
	return await db.transaction(async (tx) => {
		// Read under the row lock, so two tabs cannot both pass the check.
		const [current] = await tx
			.select({
				title: notes.title,
				bodyMd: notes.bodyMd,
				saveSource: notes.saveSource,
				saveSeq: notes.saveSeq
			})
			.from(notes)
			.where(eq(notes.id, noteId))
			.for('update');
		if (!current) {
			return {
				ok: false as const,
				code: 'not_found' as const,
				reason: 'That note does not exist.'
			};
		}
		if (supersededSave(current, save.order))
			return { ok: true as const, superseded: true as const };
		const stored = noteFields(current.title, current.bodyMd);
		const storedText = noteFieldsText(stored);
		if (
			save.baseHashes &&
			storedText !== noteFieldsText(next) &&
			!save.baseHashes.includes(textHash(storedText))
		) {
			// Kept so nothing typed in that window is lost (see refused-edits).
			await recordRefusedEdit(tx, {
				ownerId: userId,
				entityType: 'note',
				entityId: noteId,
				bodyMd: next.bodyMd,
				title: next.title
			});
			return { ok: false as const, conflict: stored };
		}
		if (save.overwrite) {
			await recordRevision(tx, 'note', noteId, current.bodyMd, 'checkpoint', {
				label: labelWithTitle(REPLACED_LABEL, stored.title)
			});
		}
		const { order } = save;
		await tx
			.update(notes)
			.set({ ...next, ...(order ? { saveSource: order.source, saveSeq: order.seq } : {}) })
			.where(eq(notes.id, noteId));
		await recordRevision(tx, 'note', noteId, next.bodyMd);
		if (next.title !== current.title) {
			await recordActivityEvent(tx, {
				...BY_WRITER,
				action: 'renamed',
				itemKind: 'note',
				itemId: noteId,
				previousTitle: current.title
			});
		}
		return { ok: true as const };
	});
}

/** Pins or unpins a note. */
export async function setNotePinned(
	db: Database,
	noteId: string,
	userId: string,
	pinned: boolean
): Promise<boolean> {
	const [row] = await db
		.update(notes)
		.set({ pinned })
		.where(and(eq(notes.id, noteId), eq(notes.ownerId, userId), noteIsLive()))
		.returning({ id: notes.id });
	return Boolean(row);
}

/** Deletes a note and its revision history. */
export async function deleteNote(db: Database, noteId: string, userId: string): Promise<boolean> {
	const note = await getNote(db, noteId, userId);
	if (!note) return false;
	await db.transaction(async (tx) => {
		await recordActivityEvent(tx, {
			...BY_WRITER,
			action: 'deleted',
			itemKind: 'note',
			itemId: noteId
		});
		await tx.delete(notes).where(eq(notes.id, noteId));
		// History after the row, so a revision or refused edit written by a save
		// that held it is caught.
		await tx
			.delete(revisions)
			.where(and(eq(revisions.entityType, 'note'), eq(revisions.entityId, noteId)));
		await deleteRefusedEdits(tx, [noteId]);
	});
	return true;
}
