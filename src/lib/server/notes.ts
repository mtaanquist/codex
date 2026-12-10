import type { NoteListItem } from '#lib/wire-types';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { Database } from './auth';
import { notes, revisions } from './db/schema';
import { recordRevision } from './revisions';
import { BY_WRITER, recordActivityEvent } from './activity-events';
import { noteIsLive } from './universe-scope';
import type { ActionFailure } from './action-result';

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

/** Creates a blank story note (carrying its universe) and returns its id. The
 * caller checks story ownership. */
export async function createStoryNote(
	db: Database,
	userId: string,
	universeId: string,
	storyId: string
): Promise<string> {
	const [row] = await db
		.insert(notes)
		.values({ ownerId: userId, universeId, storyId })
		.returning({ id: notes.id });
	return row.id;
}

/** Creates a blank story note attached to one scene and returns its id. The
 * caller checks story ownership and that the scene belongs to the story. */
export async function createSceneNote(
	db: Database,
	userId: string,
	universeId: string,
	storyId: string,
	sceneId: string
): Promise<string> {
	const [row] = await db
		.insert(notes)
		.values({ ownerId: userId, universeId, storyId, sceneId })
		.returning({ id: notes.id });
	return row.id;
}

/** Saves a note's title and body, recording a body-only revision. */
export async function saveNote(
	db: Database,
	noteId: string,
	userId: string,
	save: { title: string | null; bodyMd: string }
): Promise<{ ok: true } | ActionFailure> {
	const note = await getNote(db, noteId, userId);
	if (!note) return { ok: false, code: 'not_found', reason: 'That note does not exist.' };
	const title = save.title?.trim() || null;
	await db.transaction(async (tx) => {
		const [before] = await tx
			.select({ title: notes.title })
			.from(notes)
			.where(eq(notes.id, noteId))
			.for('update');
		await tx.update(notes).set({ title, bodyMd: save.bodyMd }).where(eq(notes.id, noteId));
		await recordRevision(tx, 'note', noteId, save.bodyMd);
		if (before && title !== before.title) {
			await recordActivityEvent(tx, {
				...BY_WRITER,
				action: 'renamed',
				itemKind: 'note',
				itemId: noteId,
				previousTitle: before.title
			});
		}
	});
	return { ok: true };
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
		await tx
			.delete(revisions)
			.where(and(eq(revisions.entityType, 'note'), eq(revisions.entityId, noteId)));
		await tx.delete(notes).where(eq(notes.id, noteId));
	});
	return true;
}
