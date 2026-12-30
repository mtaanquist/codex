import { and, asc, eq, inArray, isNull, or } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { entityCategories, entityRelationships, relationTypes } from './db/schema.ts';
import type { EntityKind } from '../entity-snapshot.ts';
import {
	ENTITY_TYPES,
	entityInUniverse,
	entityNameColumn,
	entityRelationshipRows,
	entityTable,
	ownedLiveEntity,
	type EntityType
} from './entity-lookups.ts';
import { recordEntityRevision } from './revisions.ts';
import { isUniqueViolation } from './db-errors.ts';
import { inLiveUniverse } from './universe-scope.ts';
import type { ActionFailure } from './action-result.ts';

function toEntityType(kind: EntityKind): EntityType {
	return kind === 'lore' ? 'lore_entry' : kind;
}

// The built-in library plus the universe's own types, in picker order.
export async function listRelationTypes(db: Database, universeId: string) {
	return await db
		.select({
			id: relationTypes.id,
			key: relationTypes.key,
			forwardLabel: relationTypes.forwardLabel,
			bidirectional: relationTypes.bidirectional,
			fromType: relationTypes.fromType,
			toType: relationTypes.toType,
			category: relationTypes.category
		})
		.from(relationTypes)
		.where(or(isNull(relationTypes.universeId), eq(relationTypes.universeId, universeId)))
		.orderBy(asc(relationTypes.sortOrder), asc(relationTypes.key));
}

export type RelationshipView = {
	id: string;
	// The label as seen from this entity's side: forward when the entity is
	// the source (or the relation is symmetric), reverse otherwise.
	label: string;
	otherType: EntityType;
	otherId: string;
	otherName: string;
	notesMd: string | null;
};

// Both directions of an entity's universe-wide relationships, display-ready.
export async function listEntityRelationships(
	db: Database,
	universeId: string,
	entity: { kind: EntityKind; id: string }
): Promise<RelationshipView[]> {
	const rows = await entityRelationshipRows(db, universeId, toEntityType(entity.kind), entity.id, [
		asc(relationTypes.sortOrder),
		asc(entityRelationships.createdAt)
	]);
	return rows.map(({ id, label, otherType, otherId, otherName, notesMd }) => ({
		id,
		label,
		otherType,
		otherId,
		otherName,
		notesMd
	}));
}

// The editor's hover card shows a few related entities as chips. One pass
// over the universe's relationships builds every entity's list at once,
// with each related entity's name and badge colour (its category's, when
// it has one).
export async function relatedEntitySummaries(
	db: Database,
	universeId: string,
	// Whether a related entity may be named.
	keep: (id: string) => boolean
): Promise<Map<string, { name: string; color: string | null }[]>> {
	const rows = await db
		.select({
			fromType: entityRelationships.fromType,
			fromId: entityRelationships.fromId,
			toType: entityRelationships.toType,
			toId: entityRelationships.toId
		})
		.from(entityRelationships)
		.where(
			and(
				eq(entityRelationships.universeId, universeId),
				// Universe-wide truth only; story-scoped rows are a later step.
				isNull(entityRelationships.storyId)
			)
		)
		.orderBy(asc(entityRelationships.createdAt));
	if (rows.length === 0) return new Map();

	const idsByType: Record<EntityType, Set<string>> = {
		character: new Set(),
		place: new Set(),
		lore_entry: new Set()
	};
	for (const row of rows) {
		idsByType[row.fromType as EntityType].add(row.fromId);
		idsByType[row.toType as EntityType].add(row.toId);
	}
	const summaries = new Map<string, { name: string; color: string | null }>();
	for (const type of ENTITY_TYPES) {
		const ids = [...idsByType[type]];
		if (ids.length === 0) continue;
		const table = entityTable(type);
		const found = await db
			.select({ id: table.id, name: entityNameColumn(table), color: entityCategories.color })
			.from(table)
			.leftJoin(entityCategories, eq(table.categoryId, entityCategories.id))
			.where(and(inArray(table.id, ids), isNull(table.deletedAt)));
		for (const row of found) summaries.set(row.id, { name: row.name, color: row.color });
	}

	const related = new Map<string, { name: string; color: string | null }[]>();
	const seen = new Set<string>();
	const add = (id: string, otherId: string) => {
		// Two relationships between the same pair make one chip.
		if (seen.has(`${id}:${otherId}`)) return;
		seen.add(`${id}:${otherId}`);
		const other = summaries.get(otherId);
		if (!other || !keep(otherId)) return;
		const list = related.get(id) ?? [];
		list.push(other);
		related.set(id, list);
	};
	for (const row of rows) {
		add(row.fromId, row.toId);
		add(row.toId, row.fromId);
	}
	return related;
}

export type RelationshipSave = {
	fromKind: EntityKind;
	fromId: string;
	relationTypeId: string;
	toId: string;
	notesMd?: string;
};

const DUPLICATE_RELATIONSHIP: ActionFailure = {
	ok: false,
	code: 'conflict',
	reason: 'That relationship already exists.'
};

export async function createRelationship(
	db: Database,
	userId: string,
	save: RelationshipSave
): Promise<{ ok: true; id: string } | ActionFailure> {
	const fromType = toEntityType(save.fromKind);

	if (save.fromId === save.toId) {
		return { ok: false, code: 'invalid', reason: 'An entry cannot be related to itself.' };
	}

	// The source entity anchors ownership and the universe.
	const fromTable = entityTable(fromType);
	const [fromEntity] = await db
		.select({ universeId: fromTable.universeId })
		.from(fromTable)
		.where(ownedLiveEntity(fromTable, save.fromId, userId));
	if (!fromEntity) return { ok: false, code: 'not_found', reason: 'That entry does not exist.' };
	const universeId = fromEntity.universeId;

	const [relationType] = await db
		.select()
		.from(relationTypes)
		.where(
			and(
				eq(relationTypes.id, save.relationTypeId),
				or(isNull(relationTypes.universeId), eq(relationTypes.universeId, universeId))
			)
		);
	if (!relationType)
		return { ok: false, code: 'not_found', reason: 'That relation type does not exist.' };
	if (relationType.fromType !== fromType) {
		return {
			ok: false,
			code: 'invalid',
			reason: 'That relation does not start from this kind of entry.'
		};
	}
	if (!(await entityInUniverse(db, universeId, relationType.toType, save.toId))) {
		return { ok: false, code: 'not_found', reason: 'The other entry does not exist.' };
	}

	// One row per declared relation; for symmetric relations the swapped
	// order is the same relation.
	const duplicateSides = [
		and(eq(entityRelationships.fromId, save.fromId), eq(entityRelationships.toId, save.toId))
	];
	if (relationType.bidirectional) {
		duplicateSides.push(
			and(eq(entityRelationships.fromId, save.toId), eq(entityRelationships.toId, save.fromId))
		);
	}
	const [duplicate] = await db
		.select({ id: entityRelationships.id })
		.from(entityRelationships)
		.where(
			and(
				eq(entityRelationships.relationTypeId, relationType.id),
				isNull(entityRelationships.storyId),
				or(...duplicateSides)
			)
		);
	if (duplicate) return DUPLICATE_RELATIONSHIP;

	// The application duplicate check above closes the common case; the partial
	// unique index on (relation_type_id, from_id, to_id) for universe-wide rows
	// closes the check-then-insert race between two concurrent identical
	// requests, surfacing here as a unique violation.
	try {
		const id = await db.transaction(async (tx) => {
			const [row] = await tx
				.insert(entityRelationships)
				.values({
					universeId,
					ownerId: userId,
					fromType,
					fromId: save.fromId,
					toType: relationType.toType,
					toId: save.toId,
					relationTypeId: relationType.id,
					notesMd: save.notesMd?.trim() || null
				})
				.returning({ id: entityRelationships.id });
			// The relationship set is part of both entities' revision snapshots,
			// so the change lands on both timelines, in the same transaction.
			await recordEntityRevision(tx, fromType, save.fromId);
			await recordEntityRevision(tx, relationType.toType as EntityType, save.toId);
			return row.id;
		});
		return { ok: true, id };
	} catch (err) {
		if (isUniqueViolation(err)) return DUPLICATE_RELATIONSHIP;
		throw err;
	}
}

export async function deleteRelationship(db: Database, relationshipId: string, userId: string) {
	// The delete and both timeline snapshots commit together, so neither
	// entity's history is updated without the relationship actually going.
	return await db.transaction(async (tx) => {
		const [deleted] = await tx
			.delete(entityRelationships)
			.where(
				and(
					eq(entityRelationships.id, relationshipId),
					eq(entityRelationships.ownerId, userId),
					inLiveUniverse(entityRelationships.universeId)
				)
			)
			.returning({
				fromType: entityRelationships.fromType,
				fromId: entityRelationships.fromId,
				toType: entityRelationships.toType,
				toId: entityRelationships.toId
			});
		if (!deleted) return false;
		// As with creation, the change registers on both linked timelines.
		await recordEntityRevision(tx, deleted.fromType as EntityType, deleted.fromId);
		await recordEntityRevision(tx, deleted.toType as EntityType, deleted.toId);
		return true;
	});
}
