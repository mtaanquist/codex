// The trash for a universe's characters, places and lore entries. Deleting one
// only stamps its deleted_at: everything it holds stays, so a restore brings it
// back whole. It is kept as long as a trashed universe, then the worker purges it.
import { and, desc, eq, isNotNull, lte, or, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import {
	characterStoryMemberships,
	characterStoryNotes,
	entityGalleryImages,
	entityRelationships,
	entitySuggestions,
	loreStoryNotes,
	mentionPins,
	placeStoryMemberships,
	placeStoryNotes,
	revisions,
	syncDeletions
} from './db/schema.ts';
import {
	ENTITY_TYPES,
	entityNameColumn,
	entityTable,
	ownedLiveEntity,
	type EntityTable,
	type EntityType
} from './entity-lookups.ts';
import { deleteRefusedEdits } from './refused-edits.ts';
import { trashedFor } from './story-delete.ts';
import { UNIVERSE_TRASH_DAYS } from './universe-lifecycle.ts';
import { BY_WRITER, holdEventOwner, recordActivityEvent } from './activity-events.ts';

export const ENTITY_TRASH_DAYS = UNIVERSE_TRASH_DAYS;

// The caller has checked that the universe is the user's and live.
const inTrash = (table: EntityTable, userId: string, universeId: string) =>
	and(eq(table.ownerId, userId), eq(table.universeId, universeId), isNotNull(table.deletedAt));

/** Moves an entry of this universe to the trash; false when it is not there. The
 * caller queues the universe's mentions, as after a rename. */
export async function trashEntity(
	db: Database,
	userId: string,
	universeId: string,
	entityId: string
): Promise<boolean> {
	return db.transaction(async (tx) => {
		// Before the entry's own lock, as the account purge takes them.
		await holdEventOwner(tx, userId);
		for (const type of ENTITY_TYPES) {
			const table = entityTable(type);
			const [row] = await tx
				.update(table)
				.set({ deletedAt: sql`now()` })
				.where(and(ownedLiveEntity(table, entityId, userId), eq(table.universeId, universeId)))
				.returning({ id: table.id });
			if (!row) continue;
			// Devices drop it from their offline copies.
			await tx.insert(syncDeletions).values({
				ownerId: userId,
				kind: type === 'lore_entry' ? 'lore' : type,
				rowId: entityId
			});
			await recordActivityEvent(tx, {
				...BY_WRITER,
				action: 'trashed',
				itemKind: type,
				itemId: entityId
			});
			return true;
		}
		return false;
	});
}

/** Brings an entry back whole; the caller queues the universe's mentions. */
export async function restoreEntity(
	db: Database,
	userId: string,
	universeId: string,
	entityId: string
): Promise<boolean> {
	return db.transaction(async (tx) => {
		// Before the entry's own lock, as the account purge takes them.
		await holdEventOwner(tx, userId);
		for (const type of ENTITY_TYPES) {
			const table = entityTable(type);
			const [row] = await tx
				.update(table)
				.set({ deletedAt: null })
				.where(and(eq(table.id, entityId), inTrash(table, userId, universeId)))
				.returning({ id: table.id });
			if (!row) continue;
			await recordActivityEvent(tx, {
				...BY_WRITER,
				action: 'restored',
				itemKind: type,
				itemId: entityId
			});
			return true;
		}
		return false;
	});
}

export type TrashedEntity = {
	id: string;
	type: EntityType;
	name: string;
	deletedAt: Date;
	daysLeft: number;
};

/** The entries of a universe in the trash, newest deletion first. */
export async function listTrashedEntities(
	db: Database,
	userId: string,
	universeId: string
): Promise<TrashedEntity[]> {
	const found: TrashedEntity[] = [];
	for (const type of ENTITY_TYPES) {
		const table = entityTable(type);
		const rows = await db
			.select({ id: table.id, name: entityNameColumn(table), deletedAt: table.deletedAt })
			.from(table)
			.where(inTrash(table, userId, universeId))
			.orderBy(desc(table.deletedAt));
		for (const row of rows) {
			const deletedAt = row.deletedAt as Date;
			const elapsed = Math.floor((Date.now() - deletedAt.getTime()) / 86_400_000);
			const daysLeft = Math.max(0, ENTITY_TRASH_DAYS - elapsed);
			found.push({ ...row, type, deletedAt, daysLeft });
		}
	}
	return found.sort((a, b) => b.deletedAt.getTime() - a.deletedAt.getTime());
}

/** Deletes an entry in the trash for good, right now. Owner-guarded. */
export async function destroyEntity(
	db: Database,
	userId: string,
	universeId: string,
	entityId: string
): Promise<boolean> {
	for (const type of ENTITY_TYPES) {
		const table = entityTable(type);
		const [row] = await db
			.select({ id: table.id })
			.from(table)
			.where(and(eq(table.id, entityId), inTrash(table, userId, universeId)));
		if (row) return purgeEntity(db, type, entityId, { byWriter: true });
	}
	return false;
}

/** Entries whose trash window has elapsed and are due for the purge. */
export async function listEntitiesDueForPurge(
	db: Database
): Promise<{ type: EntityType; id: string }[]> {
	const due: { type: EntityType; id: string }[] = [];
	for (const type of ENTITY_TYPES) {
		const table = entityTable(type);
		const rows = await db
			.select({ id: table.id })
			.from(table)
			.where(lte(table.deletedAt, sql`now() - make_interval(days => ${ENTITY_TRASH_DAYS}::int)`));
		due.push(...rows.map((row) => ({ type, id: row.id })));
	}
	return due;
}

/** Hard-deletes an entry in the trash and all it holds, with no owner check;
 * false when it is no longer in the trash or, with dueAfterDays, not there that
 * long. Its images are left to the unused image sweep. Mentions still indexed
 * for it point at nothing, which every reader skips, until their scene is next
 * indexed: deleting them here could deadlock with an index run. */
export async function purgeEntity(
	db: Database,
	type: EntityType,
	entityId: string,
	options: { dueAfterDays?: number; byWriter?: boolean } = {}
): Promise<boolean> {
	const table = entityTable(type);
	return db.transaction(async (tx) => {
		const [owner] = await tx
			.select({ id: table.ownerId, universeId: table.universeId })
			.from(table)
			.where(eq(table.id, entityId));
		if (!owner) return false;
		// The owner, then the universe, as the universe and account purges take them:
		// one of those running takes turns with this.
		await holdEventOwner(tx, owner.id);
		await tx.execute(sql`select id from universes where id = ${owner.universeId} for key share`);
		// Read under its lock, so a restore either finished before this or waits.
		const [row] = await tx
			.select({
				deletedAt: table.deletedAt,
				due: trashedFor(table.deletedAt, options.dueAfterDays)
			})
			.from(table)
			.where(eq(table.id, entityId))
			.for('update');
		if (!row?.deletedAt || !row.due) return false;
		if (options.byWriter) {
			await recordActivityEvent(tx, {
				...BY_WRITER,
				action: 'destroyed',
				itemKind: type,
				itemId: entityId
			});
		}
		if (type === 'character') {
			await tx.delete(characterStoryNotes).where(eq(characterStoryNotes.characterId, entityId));
			await tx
				.delete(characterStoryMemberships)
				.where(eq(characterStoryMemberships.characterId, entityId));
		} else if (type === 'place') {
			await tx.delete(placeStoryNotes).where(eq(placeStoryNotes.placeId, entityId));
			await tx.delete(placeStoryMemberships).where(eq(placeStoryMemberships.placeId, entityId));
		} else {
			await tx.delete(loreStoryNotes).where(eq(loreStoryNotes.loreEntryId, entityId));
		}
		await tx
			.delete(entityRelationships)
			.where(or(eq(entityRelationships.fromId, entityId), eq(entityRelationships.toId, entityId)));
		await tx.delete(entityGalleryImages).where(eq(entityGalleryImages.entityId, entityId));
		await tx.delete(entitySuggestions).where(eq(entitySuggestions.entityId, entityId));
		await tx.delete(mentionPins).where(eq(mentionPins.targetId, entityId));
		await tx.delete(table).where(eq(table.id, entityId));
		await tx
			.delete(revisions)
			.where(and(eq(revisions.entityType, type), eq(revisions.entityId, entityId)));
		await deleteRefusedEdits(tx, type, [entityId]);
		return true;
	});
}
