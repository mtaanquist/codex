import { and, eq } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { entityCategories, refusedEdits, stories } from './db/schema.ts';
import { categoryInUniverse, entityTable, ownsStoryInUniverse } from './entity-lookups.ts';
import { saveEntity, type EntitySaveKind } from './entity-save.ts';
import { saveNote } from './notes.ts';
import { getRefusedEdit, type RefusedEntityType } from './refused-edits.ts';
import { ownedScene, sceneInTrash } from './scene-access.ts';
import { saveSceneBody } from './scene-save.ts';
import { buildEntitySnapshot, getRevision, SCENE_IN_TRASH } from './revisions.ts';
import type { ActionFailure } from './action-result.ts';
import type { EntitySnapshot } from '#lib/entity-snapshot';

// Previewing and restoring a refused edit (see refused-edits.ts). Apart from
// that module because restoring goes through the save paths, which record
// refused edits themselves.

const KIND: Record<'character' | 'place' | 'lore_entry', EntitySaveKind> = {
	character: 'character',
	place: 'place',
	lore_entry: 'lore'
};

// A refused edit shaped like a revision for the History preview.
export type RefusedPreview = {
	id: string;
	label: string | null;
	createdAt: Date;
	bodyMd: string;
	snapshot: EntitySnapshot | null;
	refused: true;
	// Holds only part of a scene: copied from, never restored over it.
	partial: boolean;
};

async function getRefusedPreview(
	db: Database,
	userId: string,
	id: string,
	entityType: RefusedEntityType,
	entityId: string
): Promise<RefusedPreview | null> {
	const row = await getRefusedEdit(db, userId, id, { entityType, entityId });
	if (!row) return null;
	return {
		id: row.id,
		// '' is a scene title the save cleared (see refused_edits.title).
		label: row.title === '' ? 'title cleared' : row.title ? `title "${row.title}"` : null,
		createdAt: row.createdAt,
		bodyMd: row.bodyMd,
		snapshot: row.fields ? await previewSnapshot(db, entityType, entityId, row.fields) : null,
		refused: true,
		partial: row.partial
	};
}

// What restoring would leave: the refused fields over the stored ones the
// save did not carry (details or category it left alone, relationships).
async function previewSnapshot(
	db: Database,
	entityType: RefusedEntityType,
	entityId: string,
	fields: NonNullable<(typeof refusedEdits.$inferSelect)['fields']>
): Promise<EntitySnapshot> {
	const stored =
		entityType === 'scene' || entityType === 'note'
			? null
			: ((await buildEntitySnapshot(db, entityType, entityId))?.snapshot ?? null);
	const categoryId =
		fields.categoryId !== undefined ? fields.categoryId : (stored?.categoryId ?? null);
	let categoryName: string | null = null;
	if (categoryId) {
		const [category] = await db
			.select({ name: entityCategories.name })
			.from(entityCategories)
			.where(eq(entityCategories.id, categoryId));
		categoryName = category?.name ?? null;
	}
	return {
		name: fields.name,
		...(entityType === 'character' ? { aliases: fields.tags } : {}),
		...(entityType === 'lore_entry' ? { keywords: fields.tags } : {}),
		summaryMd: fields.summaryMd,
		categoryId,
		categoryName,
		details: fields.details ?? stored?.details ?? [],
		relationships: stored?.relationships ?? [],
		...(fields.storyNotes ? { storyNotes: fields.storyNotes } : {})
	};
}

export type RefusedRestoreResult =
	| {
			ok: true;
			entityType: RefusedEntityType;
			entityId: string;
			// What the caller queues: a scene's mentions and embeddings, or a
			// universe's mentions after a name or tag change.
			sceneChanged?: { storyId: string };
			mentionsUniverseId?: string;
	  }
	| ActionFailure;

const GONE: ActionFailure = {
	ok: false,
	code: 'not_found',
	reason: 'That version is no longer kept.'
};

const SCENE_CHANGED: ActionFailure = {
	ok: false,
	code: 'conflict',
	reason:
		'This scene changed again since you compared the two versions. The comparison now shows its latest text: choose again.'
};

const PARTIAL: ActionFailure = {
	ok: false,
	code: 'conflict',
	reason:
		'This copy holds the text from before the scene was merged or split, so keeping it would replace the whole scene. Copy what you need from it instead.'
};

const BOOK_IN_TRASH: ActionFailure = {
	ok: false,
	code: 'conflict',
	reason:
		'The book these "In this book" notes belong to is in the trash. Restore the book first, then try again.'
};

// The story the refused "In this book" notes were for: live, in the trash, or
// gone for good (or never the writer's, in this universe).
async function notesStoryState(
	db: Database,
	userId: string,
	storyId: string,
	universeId: string
): Promise<'live' | 'trash' | 'gone'> {
	if (await ownsStoryInUniverse(db, storyId, userId, universeId)) return 'live';
	const [row] = await db
		.select({ id: stories.id })
		.from(stories)
		.where(
			and(eq(stories.id, storyId), eq(stories.ownerId, userId), eq(stories.universeId, universeId))
		);
	return row ? 'trash' : 'gone';
}

/**
 * Saves a refused edit over the item as the writer's own save would, keeping
 * the stored version in History first ("Replaced from another window"), then
 * drops it from the refused list. seen: the fingerprints of the scene text and
 * title the writer compared it with; a scene changed since is left as it is.
 */
export async function restoreRefusedEdit(
	db: Database,
	userId: string,
	id: string,
	seen?: { baseHashes: string[] | null; titleHashes: string[] | null }
): Promise<RefusedRestoreResult> {
	const row = await getRefusedEdit(db, userId, id);
	if (!row) return GONE;
	const done = async () => {
		await db.delete(refusedEdits).where(eq(refusedEdits.id, row.id));
		return { ok: true as const, entityType: row.entityType, entityId: row.entityId };
	};

	if (row.entityType === 'note') {
		const result = await saveNote(db, row.entityId, userId, {
			title: row.title,
			bodyMd: row.bodyMd,
			overwrite: true
		});
		if (!result.ok) return 'conflict' in result ? GONE : result;
		return await done();
	}

	if (row.entityType === 'scene') {
		// Waiting or in History, it holds only part of the scene: copied from, never restored over it.
		if (row.partial) return PARTIAL;
		const scene = await ownedScene(db, userId, row.entityId);
		if (!scene) return (await sceneInTrash(db, userId, row.entityId)) ? SCENE_IN_TRASH : GONE;
		const result = await saveSceneBody(db, row.entityId, {
			// Null: the refused save left the title as it was; '' cleared it.
			title: row.title === null ? undefined : row.title || null,
			bodyMd: row.bodyMd,
			anchors: null,
			baseHashes: seen?.baseHashes ?? null,
			titleHashes: seen?.titleHashes ?? null,
			overwrite: true,
			alreadyKept: row.id
		});
		if (!result.ok && 'conflict' in result) return result.partial ? PARTIAL : SCENE_CHANGED;
		// Trashed since the check above; the row stays to restore later.
		if (!result.ok) return 'inTrash' in result && result.inTrash ? SCENE_IN_TRASH : GONE;
		return {
			...(await done()),
			...(result.bodyChanged ? { sceneChanged: { storyId: scene.storyId } } : {})
		};
	}

	const fields = row.fields;
	if (!fields) return GONE;
	const [entity] = await db
		.select({ universeId: entityTable(row.entityType).universeId })
		.from(entityTable(row.entityType))
		.where(eq(entityTable(row.entityType).id, row.entityId));
	if (!entity) return GONE;
	// Notes for a book in the trash wait until it is back; a book or category
	// deleted for good is left out rather than failing the restore.
	let notes = fields.storyNotes;
	if (notes) {
		const state = await notesStoryState(db, userId, notes.storyId, entity.universeId);
		if (state === 'trash') return BOOK_IN_TRASH;
		if (state === 'gone') notes = undefined;
	}
	const categoryId =
		fields.categoryId && !(await categoryInUniverse(db, fields.categoryId, entity.universeId))
			? undefined
			: fields.categoryId;
	const result = await saveEntity(db, KIND[row.entityType], row.entityId, userId, {
		name: fields.name,
		tags: fields.tags,
		summaryMd: fields.summaryMd,
		bodyMd: row.bodyMd,
		details: fields.details,
		categoryId,
		storyId: notes?.storyId,
		storyNotesMd: notes?.notesMd,
		overwrite: true
	});
	if (!result.ok) return 'conflict' in result ? GONE : result;
	return {
		...(await done()),
		...(result.mentionsAffected ? { mentionsUniverseId: result.universeId } : {})
	};
}

/** The History entry a preview link names: a revision, or a refused edit. */
export async function getHistoryEntry(
	db: Database,
	userId: string,
	id: string,
	entityType: RefusedEntityType,
	entityId: string
) {
	return (
		(await getRevision(db, id, entityType, entityId)) ??
		(await getRefusedPreview(db, userId, id, entityType, entityId))
	);
}
