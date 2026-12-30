import {
	and,
	asc,
	desc,
	eq,
	inArray,
	isNull,
	or,
	sql,
	type AnyColumn,
	type SQL
} from 'drizzle-orm';
import type { SelectedFields } from 'drizzle-orm/pg-core';
import type { SelectResultFields } from 'drizzle-orm/query-builders/select.types';
import type { Database } from './auth.ts';
import {
	characters,
	characterStoryMemberships,
	entityCategories,
	entityRelationships,
	loreEntries,
	places,
	placeStoryMemberships,
	relationTypes,
	stories
} from './db/schema.ts';
import { inLiveUniverse, storyAssistantOn } from './universe-scope.ts';
import { foldedSql } from './sql-like.ts';
import { nameKey } from '../fold-quotes.ts';

// The one map from an entity type to its table, and the lookups shared by the
// entity modules, split out so none has to import the others.

export type EntityType = 'character' | 'place' | 'lore_entry';

/** Every entity type, in the order lookups by id try them. */
export const ENTITY_TYPES = [
	'character',
	'place',
	'lore_entry'
] as const satisfies readonly EntityType[];

const ENTITY_TABLES = { character: characters, place: places, lore_entry: loreEntries } as const;

export type EntityTable = (typeof ENTITY_TABLES)[EntityType];

export function entityTable<T extends EntityType>(type: T): (typeof ENTITY_TABLES)[T] {
	return ENTITY_TABLES[type];
}

// A lore entry's title and keywords play the part of a name and aliases.
export function entityNameColumn(table: EntityTable) {
	return 'name' in table ? table.name : table.title;
}

export function entityAliasColumn(table: EntityTable) {
	return 'aliases' in table ? table.aliases : table.keywords;
}

/** The update fields for an entity's name and tags, under lore's column names
 * for a lore entry. Spread into `db.update(entityTable(type)).set(...)`. */
export function entityNaming(
	type: EntityType,
	name: string,
	tags: string[]
): Record<string, unknown> {
	return type === 'lore_entry' ? { title: name, keywords: tags } : { name, aliases: tags };
}

/** A where-clause condition: the character or place is added to the story. */
export function addedToStory(type: EntityType, id: AnyColumn, storyId: string): SQL {
	return type === 'character'
		? sql`exists (select 1 from ${characterStoryMemberships} where ${characterStoryMemberships.characterId} = ${id} and ${characterStoryMemberships.storyId} = ${storyId})`
		: sql`exists (select 1 from ${placeStoryMemberships} where ${placeStoryMemberships.placeId} = ${id} and ${placeStoryMemberships.storyId} = ${storyId})`;
}

/** The live stories each of these characters or places is added to, by entry id. Lore is
 * never added to a story. forAssistant leaves out the stories the Assistant is off for. */
export async function entryStories(
	db: Database,
	type: EntityType,
	ids: string[],
	forAssistant = false
): Promise<Map<string, { id: string; title: string }[]>> {
	const found = new Map<string, { id: string; title: string }[]>();
	if (type === 'lore_entry' || ids.length === 0) return found;
	const [table, entryId] =
		type === 'character'
			? [characterStoryMemberships, characterStoryMemberships.characterId]
			: [placeStoryMemberships, placeStoryMemberships.placeId];
	const rows = await db
		.select({ entryId, id: stories.id, title: stories.title })
		.from(table)
		.innerJoin(stories, eq(stories.id, table.storyId))
		.where(
			and(
				inArray(entryId, ids),
				isNull(stories.deletedAt),
				forAssistant ? storyAssistantOn() : undefined
			)
		)
		.orderBy(asc(stories.title), asc(stories.id));
	for (const { entryId, ...story } of rows) {
		found.set(entryId, [...(found.get(entryId) ?? []), story]);
	}
	return found;
}

/** The entry of this universe that already goes by a name, as its name or as an
 * alias or keyword, whatever its kind; one with it as its name comes first.
 * See nameKey for what counts as the same name. */
export async function entryNamed(
	db: Database,
	universeId: string,
	name: string
): Promise<{ id: string; name: string; type: EntityType } | null> {
	const wanted = nameKey(name);
	let byAlias: { id: string; name: string; type: EntityType } | null = null;
	// One after another: inside a transaction they share one connection, which
	// takes one query at a time.
	for (const type of ENTITY_TYPES) {
		const table = entityTable(type);
		const label = entityNameColumn(table);
		const isName = sql<boolean>`lower(${foldedSql(label)}) = ${wanted}`;
		const [row] = await db
			.select({ id: table.id, name: label, isName })
			.from(table)
			.where(
				and(
					eq(table.universeId, universeId),
					isNull(table.deletedAt),
					sql`(${isName} or exists (select 1 from unnest(${entityAliasColumn(table)}) as tag where lower(${foldedSql(sql`tag`)}) = ${wanted}))`
				)
			)
			.orderBy(desc(isName))
			.limit(1);
		if (row?.isName) return { id: row.id, name: row.name, type };
		if (row) byAlias ??= { id: row.id, name: row.name, type };
	}
	return byAlias;
}

/** A where-clause condition: the row is this user's entity and neither it
 * nor its universe is in the trash. */
export function ownedLiveEntity(table: EntityTable, entityId: string, userId: string): SQL {
	return and(
		eq(table.id, entityId),
		eq(table.ownerId, userId),
		isNull(table.deletedAt),
		inLiveUniverse(table.universeId)
	)!;
}

/** Resolves an entity id to whichever table holds it, owner-scoped and live,
 * selecting `columns(table)`. Null when none of the tables has it for this
 * user. A caller that knows the type passes it to look in that table only. */
export async function resolveOwnedEntity<S extends SelectedFields>(
	db: Database,
	userId: string,
	entityId: string,
	columns: (table: EntityTable) => S,
	types: readonly EntityType[] = ENTITY_TYPES
): Promise<({ type: EntityType } & SelectResultFields<S>) | null> {
	for (const type of types) {
		const table = entityTable(type);
		const [row] = await db
			.select(columns(table))
			.from(table)
			.where(ownedLiveEntity(table, entityId, userId));
		if (row) return { type, ...(row as SelectResultFields<S>) };
	}
	return null;
}

/** The names of these entries, without any in the trash unless asked for. */
export async function namesByType(
	db: Database,
	type: EntityType,
	ids: string[],
	withTrashed = false
) {
	if (ids.length === 0) return new Map<string, string>();
	const table = entityTable(type);
	const rows = await db
		.select({ id: table.id, name: entityNameColumn(table) })
		.from(table)
		.where(and(inArray(table.id, ids), withTrashed ? undefined : isNull(table.deletedAt)));
	return new Map(rows.map((row) => [row.id, row.name]));
}

// An entity's universe-wide relationships in both directions, each with the
// label as seen from this entity's side (forward when it is the source or the
// relation is symmetric) and the other end's current name. One to an entry in
// the trash is left out until that entry is back, unless asked for.
export async function entityRelationshipRows(
	db: Database,
	universeId: string,
	type: EntityType,
	id: string,
	order: SQL[],
	withTrashed = false
) {
	const rows = await db
		.select({
			id: entityRelationships.id,
			relationTypeId: entityRelationships.relationTypeId,
			fromType: entityRelationships.fromType,
			fromId: entityRelationships.fromId,
			toType: entityRelationships.toType,
			toId: entityRelationships.toId,
			notesMd: entityRelationships.notesMd,
			forwardLabel: relationTypes.forwardLabel,
			reverseLabel: relationTypes.reverseLabel,
			bidirectional: relationTypes.bidirectional
		})
		.from(entityRelationships)
		.innerJoin(relationTypes, eq(entityRelationships.relationTypeId, relationTypes.id))
		.where(
			and(
				eq(entityRelationships.universeId, universeId),
				// Universe-wide truth only; story-scoped rows are a later step.
				isNull(entityRelationships.storyId),
				or(
					and(eq(entityRelationships.fromType, type), eq(entityRelationships.fromId, id)),
					and(eq(entityRelationships.toType, type), eq(entityRelationships.toId, id))
				)
			)
		)
		.orderBy(...order);

	const related = rows.map((row) => {
		const isFrom = row.fromType === type && row.fromId === id;
		return {
			id: row.id,
			relationTypeId: row.relationTypeId,
			isFrom,
			otherType: (isFrom ? row.toType : row.fromType) as EntityType,
			otherId: isFrom ? row.toId : row.fromId,
			notesMd: row.notesMd,
			label: isFrom || row.bidirectional ? row.forwardLabel : (row.reverseLabel ?? ''),
			otherName: ''
		};
	});
	for (const otherType of ENTITY_TYPES) {
		const ids = related.filter((row) => row.otherType === otherType).map((row) => row.otherId);
		const names = await namesByType(db, otherType, ids, withTrashed);
		for (const row of related) {
			if (row.otherType === otherType) row.otherName = names.get(row.otherId) ?? '';
		}
	}
	return related.filter((row) => row.otherName);
}

// Shared guards for the entity-save path: a category and a story-note target
// must both belong to the entity's universe (and the story to the saver), so a
// note cannot borrow a category or wire a note across universes.
export async function categoryInUniverse(
	db: Database,
	categoryId: string,
	universeId: string
): Promise<boolean> {
	const [row] = await db
		.select({ id: entityCategories.id })
		.from(entityCategories)
		.where(and(eq(entityCategories.id, categoryId), eq(entityCategories.universeId, universeId)));
	return Boolean(row);
}

export async function ownsStoryInUniverse(
	db: Database,
	storyId: string,
	userId: string,
	universeId: string
): Promise<boolean> {
	const [row] = await db
		.select({ id: stories.id })
		.from(stories)
		.where(
			and(
				eq(stories.id, storyId),
				eq(stories.ownerId, userId),
				eq(stories.universeId, universeId),
				isNull(stories.deletedAt)
			)
		);
	return Boolean(row);
}

export async function entityInUniverse(
	db: Database,
	universeId: string,
	type: EntityType,
	id: string
) {
	const table = entityTable(type);
	const [row] = await db
		.select({ id: table.id })
		.from(table)
		.where(and(eq(table.id, id), eq(table.universeId, universeId), isNull(table.deletedAt)));
	return Boolean(row);
}
