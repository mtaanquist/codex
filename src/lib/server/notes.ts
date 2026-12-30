import type { NewNote, NoteCardItem, NoteListItem, NoteOriginKind } from '#lib/wire-types';
import { and, asc, desc, eq, ilike, isNull, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database } from './auth';
import {
	assistantChats,
	characters,
	loreEntries,
	notes,
	places,
	revisions,
	scenes,
	stories,
	universes
} from './db/schema';
import { entityTable } from './entity-lookups';
import { likePattern } from './sql-like';
import { isUuid } from '#lib/slug';
import { labelWithTitle, recordRevision, REPLACED_LABEL } from './revisions';
import { BY_WRITER, recordActivityEvent } from './activity-events';
import { deleteRefusedEdits, recordRefusedEdit } from './refused-edits';
import { inLiveUniverse, noteIsLive, storyIsLive } from './universe-scope';
import type { ActionFailure } from './action-result';
import {
	noteFields,
	noteFieldsText,
	TITLE_TOO_LONG,
	titleTooLong,
	type NoteFields
} from '#lib/record-fields';
import { textHash } from '#lib/text-hash';
import { supersededSave, withLanded, type SaveOrder } from '#lib/save-order';

// Freeform writer notes. Universe notes have story_id null; story notes carry
// both the story and its universe; one with neither belongs to no story. The list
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

// How much of a note's text its list line gets.
const EXCERPT = 200;

// What the note was made on, while it is still there: its name now, and where
// to open it. Ids are unique across the tables, so the kind need not match.
const originScene = alias(scenes, 'origin_scene');
const originStory = alias(stories, 'origin_story');
const originCharacter = alias(characters, 'origin_character');
const originPlace = alias(places, 'origin_place');
const originLore = alias(loreEntries, 'origin_lore');
const originUniverse = alias(universes, 'origin_universe');
const originChat = alias(assistantChats, 'origin_chat');
// A note attached to a scene before origins were kept was made on it.
const originId = sql`coalesce(${notes.originId}, case when ${notes.originKind} is null then ${notes.sceneId} end)`;

// The one query behind every list of notes.
async function noteRows(
	db: Database,
	userId: string,
	where: SQL | undefined,
	opts: { q?: string; group?: SQL<number>; limit?: number } = {}
): Promise<(NoteListItem & { group: number })[]> {
	const find = opts.q?.trim() ?? '';
	// Around the match, when the text holds it. An untitled note goes by its
	// first line, so its excerpt starts there.
	const from = find
		? sql`case when ${notes.title} is null then 1 else greatest(strpos(lower(${notes.bodyMd}), lower(${find})) - 40, 1) end`
		: sql`1`;
	const query = db
		.select({
			id: notes.id,
			title: notes.title,
			pinned: notes.pinned,
			updatedAt: notes.updatedAt,
			excerpt: sql<string>`substr(${notes.bodyMd}, ${from}, ${EXCERPT})`,
			storyId: notes.storyId,
			storyTitle: stories.title,
			storySlug: stories.slug,
			universeId: notes.universeId,
			universeName: universes.name,
			universeSlug: universes.slug,
			originKind: notes.originKind,
			originId: sql<string | null>`${originId}`,
			originName: sql<
				string | null
			>`coalesce(${originScene.title}, ${originCharacter.name}, ${originPlace.name}, ${originLore.title}, nullif(${originChat.title}, ''), ${notes.originName})`,
			originScene: sql<
				string | null
			>`case when ${originScene.deletedAt} is null and ${originStory.deletedAt} is null and ${inLiveUniverse(originStory.universeId)} then ${originStory.slug} end`,
			originPlan: sql<
				string | null
			>`case when ${originUniverse.deletedAt} is null then ${originUniverse.slug} end`,
			group: (opts.group ?? sql<number>`0`).mapWith(Number)
		})
		.from(notes)
		.leftJoin(stories, eq(stories.id, notes.storyId))
		.leftJoin(universes, eq(universes.id, notes.universeId))
		.leftJoin(originScene, eq(originScene.id, originId))
		.leftJoin(originStory, eq(originStory.id, originScene.storyId))
		.leftJoin(
			originCharacter,
			and(eq(originCharacter.id, originId), isNull(originCharacter.deletedAt))
		)
		.leftJoin(originPlace, and(eq(originPlace.id, originId), isNull(originPlace.deletedAt)))
		.leftJoin(originLore, and(eq(originLore.id, originId), isNull(originLore.deletedAt)))
		.leftJoin(
			originUniverse,
			sql`${originUniverse.id} = coalesce(${originCharacter.universeId}, ${originPlace.universeId}, ${originLore.universeId})`
		)
		.leftJoin(originChat, eq(originChat.id, originId))
		.where(
			and(
				eq(notes.ownerId, userId),
				noteIsLive(),
				where,
				find
					? or(ilike(notes.title, likePattern(find)), ilike(notes.bodyMd, likePattern(find)))
					: undefined
			)
		)
		.orderBy(...(opts.group ? [asc(opts.group)] : []), desc(notes.pinned), desc(notes.updatedAt));
	const rows = await (opts.limit ? query.limit(opts.limit) : query);
	return rows.map(({ storySlug, universeSlug, ...row }) => ({
		id: row.id,
		title: row.title,
		pinned: row.pinned,
		updatedAt: row.updatedAt,
		excerpt: row.excerpt,
		storyId: row.storyId,
		storyTitle: row.storyTitle,
		universeId: row.universeId,
		universeName: row.universeName,
		href: `${
			storySlug
				? `/stories/${storySlug}/notes`
				: universeSlug
					? `/universes/${universeSlug}/notes`
					: '/notes'
		}?note=${row.id}`,
		origin:
			row.originKind || row.originId
				? {
						kind: row.originKind ?? 'scene',
						id: row.originId,
						name: row.originName ?? 'Untitled scene',
						href: row.originScene
							? `/stories/${row.originScene}?scene=${row.originId}`
							: row.originPlan
								? `/universes/${row.originPlan}/plan?entity=${row.originId}`
								: null
					}
				: null,
		group: row.group
	}));
}

/** A story's own notes, newest-edited first within pinned and unpinned. */
export async function listStoryNotes(
	db: Database,
	storyId: string,
	userId: string
): Promise<NoteListItem[]> {
	return noteRows(db, userId, eq(notes.storyId, storyId));
}

/** A universe's own notes: those not attached to any story. */
export async function listUniverseNotes(
	db: Database,
	universeId: string,
	userId: string
): Promise<NoteListItem[]> {
	return noteRows(db, userId, and(eq(notes.universeId, universeId), isNull(notes.storyId)));
}

/** The notes attached to one scene, for the Notes panel beside the prose. */
export async function listSceneNotes(
	db: Database,
	sceneId: string,
	userId: string
): Promise<NoteListItem[]> {
	return noteRows(db, userId, eq(notes.sceneId, sceneId));
}

/** Every note the user has, whatever it belongs to. */
export async function listAllNotes(db: Database, userId: string): Promise<NoteListItem[]> {
	return noteRows(db, userId, undefined);
}

/** The notes whose title or text holds the query, for the command palette. */
export async function searchNotes(
	db: Database,
	userId: string,
	q: string,
	limit: number
): Promise<NoteListItem[]> {
	return noteRows(db, userId, undefined, { q, limit });
}

// Where the writer is, as the notes card asks: ids of the open scene or Plan
// entry, the open chat, and the story and universe around them.
export type NoteSpot = {
	spot: string | null;
	chat: string | null;
	story: string | null;
	universe: string | null;
};

const madeOn = (id: string) => or(eq(notes.originId, id), eq(notes.sceneId, id))!;
const GROUPS = ['spot', 'chat', 'story', 'universe', 'other'] as const;
// The card shows this many; search and the All notes page reach the rest.
const CARD_NOTES = 50;

/** The notes card's list: this spot first, then its story and universe, then
 * everywhere else, narrowed to a search when there is one. */
export async function listCardNotes(
	db: Database,
	userId: string,
	at: NoteSpot,
	q: string
): Promise<NoteCardItem[]> {
	const group = sql<number>`case
		when ${at.spot ? madeOn(at.spot) : sql`false`} then 0
		when ${at.chat ? madeOn(at.chat) : sql`false`} then 1
		when ${at.story ? eq(notes.storyId, at.story) : sql`false`} then 2
		when ${at.universe ? and(eq(notes.universeId, at.universe), isNull(notes.storyId))! : sql`false`} then 3
		else 4 end`;
	const rows = await noteRows(db, userId, undefined, { q, group, limit: CARD_NOTES });
	return rows.map((row) => ({ ...row, group: GROUPS[row.group] }));
}

/** How many notes were made on one spot, for the top bar's badge. */
export async function countSpotNotes(db: Database, userId: string, spot: string): Promise<number> {
	return db.$count(notes, and(eq(notes.ownerId, userId), noteIsLive(), madeOn(spot)));
}

/** One note as the notes card opens it: its list row and its whole text. */
export async function openCardNote(
	db: Database,
	noteId: string,
	userId: string
): Promise<(NoteListItem & { bodyMd: string }) | null> {
	const note = await getNote(db, noteId, userId);
	const [row] = await noteRows(db, userId, eq(notes.id, noteId));
	return note && row ? { ...row, title: note.title, bodyMd: note.bodyMd } : null;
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

/** Creates a blank note on a Notes page and returns its id. The caller checks
 * ownership of the story or universe it belongs to, if any. */
export async function createNote(
	db: Database,
	userId: string,
	belongs: { universeId: string | null; storyId: string | null },
	// The page it is made on.
	originName: string
): Promise<string> {
	const [row] = await db
		.insert(notes)
		.values({ ownerId: userId, ...belongs, originKind: 'page', originName })
		.returning({ id: notes.id });
	return row.id;
}

type Tx = Pick<Database, 'select' | 'insert'>;

// What a note asks to belong to, as far as it is the user's and live. A story
// brings its universe.
async function ownedBelongs(
	tx: Tx,
	userId: string,
	ask: { storyId: string | null; universeId: string | null }
): Promise<{ storyId: string | null; universeId: string | null }> {
	if (ask.storyId) {
		const [story] = await tx
			.select({ storyId: stories.id, universeId: stories.universeId })
			.from(stories)
			.where(and(eq(stories.id, ask.storyId), eq(stories.ownerId, userId), storyIsLive()));
		if (story) return story;
	}
	if (ask.universeId) {
		const [universe] = await tx
			.select({ id: universes.id })
			.from(universes)
			.where(
				and(
					eq(universes.id, ask.universeId),
					eq(universes.ownerId, userId),
					isNull(universes.deletedAt)
				)
			);
		if (universe) return { storyId: null, universeId: universe.id };
	}
	return { storyId: null, universeId: null };
}

// The scene a note is attached to: the one it was made on, while it belongs to
// that scene's story.
async function attachedScene(
	tx: Tx,
	sceneId: string | null,
	storyId: string | null
): Promise<string | null> {
	if (!sceneId || !storyId) return null;
	const [scene] = await tx
		.select({ id: scenes.id })
		.from(scenes)
		.where(and(eq(scenes.id, sceneId), eq(scenes.storyId, storyId), isNull(scenes.deletedAt)));
	return scene?.id ?? null;
}

// Whether the user owns what the origin names, so a note never shows the name
// of someone else's scene or entry.
async function ownsOrigin(tx: Tx, userId: string, { kind, id }: NewNote['origin']) {
	if (!id || kind === 'page') return false;
	if (kind === 'scene') {
		const rows = await tx
			.select({ id: scenes.id })
			.from(scenes)
			.innerJoin(stories, eq(stories.id, scenes.storyId))
			.where(and(eq(scenes.id, id), eq(stories.ownerId, userId)));
		return rows.length > 0;
	}
	if (kind === 'chat') {
		const rows = await tx
			.select({ id: assistantChats.id })
			.from(assistantChats)
			.where(and(eq(assistantChats.id, id), eq(assistantChats.userId, userId)));
		return rows.length > 0;
	}
	const table = entityTable(kind === 'lore' ? 'lore_entry' : kind);
	const rows = await tx
		.select({ id: table.id })
		.from(table)
		.where(and(eq(table.id, id), eq(table.ownerId, userId), isNull(table.deletedAt)));
	return rows.length > 0;
}

// Makes the note a first save carries, unless it is there already (the save
// sent again). What it named may be gone or in the trash by now, for one typed
// offline: the note is then made without it, never refused, as it holds text.
async function insertNewNote(tx: Tx, noteId: string, userId: string, note: NewNote) {
	const belongs = await ownedBelongs(tx, userId, note);
	const { kind, id, name } = note.origin;
	const originId = (await ownsOrigin(tx, userId, note.origin)) ? id : null;
	await tx
		.insert(notes)
		.values({
			id: noteId,
			ownerId: userId,
			...belongs,
			sceneId: await attachedScene(tx, kind === 'scene' ? originId : null, belongs.storyId),
			originKind: kind,
			originId,
			originName: name
		})
		.onConflictDoNothing();
}

const MAX_ORIGIN_NAME = 500;
const ORIGIN_KINDS: readonly unknown[] = [
	'scene',
	'character',
	'place',
	'lore',
	'chat',
	'page'
] satisfies NoteOriginKind[];

/** The note a request asks to have made, or null when it is not one. */
export function readNewNote(value: unknown): NewNote | null {
	if (typeof value !== 'object' || value === null) return null;
	const { storyId, universeId, origin } = value as Record<string, unknown>;
	if (typeof origin !== 'object' || origin === null) return null;
	const { kind, id, name } = origin as Record<string, unknown>;
	if (!ORIGIN_KINDS.includes(kind) || typeof name !== 'string') return null;
	const uuid = (at: unknown) => (typeof at === 'string' && isUuid(at) ? at : null);
	return {
		storyId: uuid(storyId),
		universeId: uuid(universeId),
		origin: { kind: kind as NoteOriginKind, id: uuid(id), name: name.slice(0, MAX_ORIGIN_NAME) }
	};
}

/** Moves a note to another story or universe, or to none. */
export async function moveNote(
	db: Database,
	noteId: string,
	userId: string,
	ask: { storyId: string | null; universeId: string | null }
): Promise<{ ok: true } | ActionFailure> {
	const belongs = await ownedBelongs(db, userId, ask);
	if (belongs.storyId !== ask.storyId || (ask.universeId && !belongs.universeId)) {
		return { ok: false, code: 'not_found', reason: 'That story or universe does not exist.' };
	}
	const [note] = await db
		.select({
			madeOn: sql<string | null>`${originId}`,
			originKind: notes.originKind,
			sceneTitle: scenes.title
		})
		.from(notes)
		.leftJoin(scenes, eq(scenes.id, notes.sceneId))
		.where(and(eq(notes.id, noteId), eq(notes.ownerId, userId), noteIsLive()));
	if (!note) return { ok: false, code: 'not_found', reason: 'That note does not exist.' };
	const sceneId = await attachedScene(db, note.madeOn, belongs.storyId);
	await db
		.update(notes)
		.set({
			...belongs,
			sceneId,
			// A note from before origins were kept: its scene was the only record.
			...(note.madeOn && !note.originKind
				? {
						originKind: 'scene' as const,
						originId: note.madeOn,
						originName: note.sceneTitle ?? 'Untitled scene'
					}
				: {})
		})
		.where(and(eq(notes.id, noteId), eq(notes.ownerId, userId)));
	return { ok: true };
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
	// The first save of a note made in the notes card: makes it if it is not there.
	create?: NewNote | null;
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
	if (!save.create && !(await getNote(db, noteId, userId)))
		return { ok: false, code: 'not_found', reason: 'That note does not exist.' };
	const next = noteFields(save.title, save.bodyMd);
	// Before the note is made: refused after, it would stay behind empty.
	if (save.create && !save.overwrite && titleTooLong(next.title, null)) {
		if (!(await getNote(db, noteId, userId)))
			return { ok: false, code: 'invalid', reason: TITLE_TOO_LONG };
	}
	return await db.transaction(async (tx) => {
		if (save.create) await insertNewNote(tx, noteId, userId, save.create);
		// Read under the row lock, so two tabs cannot both pass the check.
		const [current] = await tx
			.select({
				title: notes.title,
				bodyMd: notes.bodyMd,
				saveSource: notes.saveSource,
				saveSeq: notes.saveSeq,
				landedSaves: notes.landedSaves
			})
			.from(notes)
			.where(and(eq(notes.id, noteId), eq(notes.ownerId, userId), noteIsLive()))
			.for('update', { of: notes });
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
		// After the conflict check, which keeps the words; a chosen older version is taken as it is.
		if (!save.overwrite && titleTooLong(next.title, current.title)) {
			return { ok: false as const, code: 'invalid' as const, reason: TITLE_TOO_LONG };
		}
		if (save.overwrite) {
			await recordRevision(tx, 'note', noteId, current.bodyMd, 'checkpoint', {
				label: labelWithTitle(REPLACED_LABEL, stored.title)
			});
		}
		const { order } = save;
		await tx
			.update(notes)
			.set({
				...next,
				...(order
					? {
							saveSource: order.source,
							saveSeq: order.seq,
							// These fields are the note's from here on (see savedLanded).
							landedSaves: withLanded(current.landedSaves, order, textHash(noteFieldsText(next)))
						}
					: {})
			})
			.where(eq(notes.id, noteId));
		await recordRevision(tx, 'note', noteId, next.bodyMd, 'autosave', {
			before: current.bodyMd
		});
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
		await deleteRefusedEdits(tx, 'note', [noteId]);
	});
	return true;
}
