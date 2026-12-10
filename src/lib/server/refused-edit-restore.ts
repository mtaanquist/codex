import { eq } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { entityCategories, refusedEdits } from './db/schema.ts';
import { categoryInUniverse, entityTable, ownsStoryInUniverse } from './entity-lookups.ts';
import { saveEntity, type EntitySaveKind } from './entity-save.ts';
import { saveNote } from './notes.ts';
import { getRefusedEdit, type RefusedEntityType } from './refused-edits.ts';
import { ownedScene } from './scene-access.ts';
import { saveSceneBody } from './scene-save.ts';
import { getRevision } from './revisions.ts';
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
};

export async function getRefusedPreview(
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
		label: row.title ? `title "${row.title}"` : null,
		createdAt: row.createdAt,
		bodyMd: row.bodyMd,
		snapshot: row.fields ? await previewSnapshot(db, entityType, row.fields) : null,
		refused: true
	};
}

async function previewSnapshot(
	db: Database,
	entityType: RefusedEntityType,
	fields: NonNullable<(typeof refusedEdits.$inferSelect)['fields']>
): Promise<EntitySnapshot> {
	let categoryName: string | null = null;
	if (fields.categoryId) {
		const [category] = await db
			.select({ name: entityCategories.name })
			.from(entityCategories)
			.where(eq(entityCategories.id, fields.categoryId));
		categoryName = category?.name ?? null;
	}
	return {
		name: fields.name,
		...(entityType === 'character' ? { aliases: fields.tags } : {}),
		...(entityType === 'lore_entry' ? { keywords: fields.tags } : {}),
		summaryMd: fields.summaryMd,
		categoryId: fields.categoryId ?? null,
		categoryName,
		details: fields.details ?? [],
		relationships: [],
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

/**
 * Saves a refused edit over the item as the writer's own save would, keeping
 * the stored version in History first ("Replaced from another window"), then
 * drops it from the refused list.
 */
export async function restoreRefusedEdit(
	db: Database,
	userId: string,
	id: string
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
		const scene = await ownedScene(db, userId, row.entityId);
		if (!scene) return GONE;
		const result = await saveSceneBody(db, row.entityId, {
			// Null: the refused save left the title as it was.
			title: row.title ?? undefined,
			bodyMd: row.bodyMd,
			anchors: null,
			baseHashes: null,
			overwrite: true
		});
		if (!result.ok) return GONE;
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
	// A story or category removed since is left out rather than failing the
	// restore.
	const notes =
		fields.storyNotes &&
		(await ownsStoryInUniverse(db, fields.storyNotes.storyId, userId, entity.universeId))
			? fields.storyNotes
			: undefined;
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
