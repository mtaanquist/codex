import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { refusedEdits } from './db/schema.ts';
import type { RefusedEntityFields } from '#lib/entity-snapshot';

// Edits a save refused because the item changed in another window or on
// another device. The editor shows the conflict and holds the writer's text,
// but the writer may leave, so the server keeps what each refused save
// carried. They show in the item's History panel under their own heading,
// where the writer can preview and restore them (refused-edit-restore.ts).
// They never enter revisions, which hold only text the item really had.

export type RefusedEntityType = 'scene' | 'character' | 'place' | 'lore_entry' | 'note';

// How long a refused edit is kept. The writer sees the conflict as it happens;
// this is the safety net for one they left behind.
export const REFUSED_EDIT_DAYS = 90;
// The most kept for one item: past it the oldest go. Saves into a scene in
// the trash (save_source set, see scene-save.ts) are capped on their own, so
// neither kind pushes the other out and History shows both caps' worth.
export const REFUSED_EDITS_PER_ITEM = 20;

export type RefusedEdit = {
	ownerId: string;
	entityType: RefusedEntityType;
	entityId: string;
	bodyMd: string;
	title?: string | null;
	fields?: RefusedEntityFields | null;
};

/** Keeps a refused edit, once: the same one refused again (a retry) adds no row. */
export async function recordRefusedEdit(db: Database, edit: RefusedEdit): Promise<void> {
	const title = edit.title ?? null;
	const fields = edit.fields ?? null;
	const [same] = await db
		.select({ id: refusedEdits.id })
		.from(refusedEdits)
		.where(
			and(
				eq(refusedEdits.entityType, edit.entityType),
				eq(refusedEdits.entityId, edit.entityId),
				sql`${refusedEdits.bodyMd} = ${edit.bodyMd}`,
				sql`${refusedEdits.title} is not distinct from ${title}`,
				sql`${refusedEdits.fields} is not distinct from ${fields === null ? null : JSON.stringify(fields)}::jsonb`
			)
		)
		.limit(1);
	if (same) {
		// Seen again: it counts from now for pruning and sorts as the newest.
		await db
			.update(refusedEdits)
			.set({ createdAt: sql`clock_timestamp()` })
			.where(eq(refusedEdits.id, same.id));
		return;
	}
	await db.insert(refusedEdits).values({
		ownerId: edit.ownerId,
		entityType: edit.entityType,
		entityId: edit.entityId,
		bodyMd: edit.bodyMd,
		title,
		fields
	});
	await db.execute(sql`
		delete from refused_edits where id in (
			select id from refused_edits
			where entity_type = ${edit.entityType} and entity_id = ${edit.entityId}
				and save_source is null
			order by created_at desc, id desc
			offset ${REFUSED_EDITS_PER_ITEM}
		)
	`);
}

export type RefusedEditRow = { id: string; title: string | null; createdAt: Date };

/** The item's refused edits, newest first, for its History panel. */
export async function listRefusedEdits(
	db: Database,
	ownerId: string,
	entityType: RefusedEntityType,
	entityId: string
): Promise<RefusedEditRow[]> {
	return await db
		.select({ id: refusedEdits.id, title: refusedEdits.title, createdAt: refusedEdits.createdAt })
		.from(refusedEdits)
		.where(
			and(
				eq(refusedEdits.ownerId, ownerId),
				eq(refusedEdits.entityType, entityType),
				eq(refusedEdits.entityId, entityId),
				// Not a row left by a copy that undid its edit (see scene-save.ts).
				sql`coalesce(${refusedEdits.saveSeq}, 0) >= 0`
			)
		)
		.orderBy(desc(refusedEdits.createdAt))
		// Both caps' worth (see REFUSED_EDITS_PER_ITEM): every row kept.
		.limit(2 * REFUSED_EDITS_PER_ITEM);
}

/** One refused edit of the writer's, for the given item. */
export async function getRefusedEdit(
	db: Database,
	ownerId: string,
	id: string,
	item?: { entityType: RefusedEntityType; entityId: string }
) {
	const [row] = await db
		.select()
		.from(refusedEdits)
		.where(
			and(
				eq(refusedEdits.id, id),
				eq(refusedEdits.ownerId, ownerId),
				...(item
					? [eq(refusedEdits.entityType, item.entityType), eq(refusedEdits.entityId, item.entityId)]
					: [])
			)
		);
	return row ?? null;
}

/** Drops the refused edits of items that are deleted for good. */
export async function deleteRefusedEdits(db: Database, entityIds: string[]): Promise<void> {
	if (entityIds.length === 0) return;
	await db.delete(refusedEdits).where(inArray(refusedEdits.entityId, entityIds));
}

/** Drops refused edits older than REFUSED_EDIT_DAYS. */
export async function purgeRefusedEdits(db: Database): Promise<number> {
	const removed = await db
		.delete(refusedEdits)
		.where(lt(refusedEdits.createdAt, sql`now() - make_interval(days => ${REFUSED_EDIT_DAYS})`))
		.returning({ id: refusedEdits.id });
	return removed.length;
}
