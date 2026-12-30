import { and, asc, eq } from 'drizzle-orm';
import type { ActionFailure } from './action-result.ts';
import type { Database } from './auth.ts';
import {
	characters,
	characterStoryMemberships,
	entityCategories,
	loreEntries,
	places,
	placeStoryMemberships
} from './db/schema.ts';
import type { EntityType } from './entity-lookups.ts';
import { titleTooLong } from '../record-fields.ts';

const KIND_NOUN: Record<EntityType, string> = {
	character: 'a character',
	place: 'a place',
	lore_entry: 'a lore entry'
};

/** What the writer is told before they make a second entry of a name. */
export function nameTakenMessage(existing: { name: string; type: EntityType }): string {
	return `This universe already has ${KIND_NOUN[existing.type]} that goes by that name: "${existing.name}". Add it again to have both.`;
}

type Scope = { universeId: string; ownerId: string; storyId?: string };

/**
 * Creates an entity by name: the Plan sidebars, the editor's
 * create-from-selection popover, the story import and an accepted proposal. A
 * character or place created while working in a story is declared a member of
 * it; a lore entry files under the chosen category, or the universe's first
 * when none is named. The caller owns the access check on the scope.
 */
export async function createStoryEntity(
	db: Database,
	scope: Scope,
	type: EntityType,
	rawName: string,
	opts: { categoryId?: string; summaryMd?: string } = {}
): Promise<{ ok: true; id: string } | ActionFailure> {
	const name = rawName.replace(/\s+/g, ' ').trim();
	if (!name) return { ok: false, code: 'invalid', reason: 'The selection is empty.' };
	if (titleTooLong(name)) {
		return { ok: false, code: 'invalid', reason: 'That selection is too long for a name.' };
	}
	const { categoryId, summaryMd } = opts;
	const { universeId, ownerId, storyId } = scope;
	const base = { universeId, ownerId, summaryMd };
	if (type === 'character') {
		const id = await db.transaction(async (tx) => {
			const [character] = await tx
				.insert(characters)
				.values({ ...base, name })
				.returning({ id: characters.id });
			if (storyId) {
				await tx.insert(characterStoryMemberships).values({ characterId: character.id, storyId });
			}
			return character.id;
		});
		return { ok: true, id };
	}
	if (type === 'place') {
		const id = await db.transaction(async (tx) => {
			const [place] = await tx
				.insert(places)
				.values({ ...base, name })
				.returning({ id: places.id });
			if (storyId) await tx.insert(placeStoryMemberships).values({ placeId: place.id, storyId });
			return place.id;
		});
		return { ok: true, id };
	}
	const [category] = categoryId
		? await db
				.select({ id: entityCategories.id })
				.from(entityCategories)
				.where(
					and(eq(entityCategories.id, categoryId), eq(entityCategories.universeId, universeId))
				)
		: await db
				.select({ id: entityCategories.id })
				.from(entityCategories)
				.where(eq(entityCategories.universeId, universeId))
				.orderBy(asc(entityCategories.sortOrder))
				.limit(1);
	if (!category) {
		return {
			ok: false,
			code: categoryId ? 'not_found' : 'invalid',
			reason: categoryId
				? 'That category does not exist.'
				: 'Add a lore category to this universe first.'
		};
	}
	const [entry] = await db
		.insert(loreEntries)
		.values({
			...base,
			categoryId: category.id,
			title: name
		})
		.returning({ id: loreEntries.id });
	return { ok: true, id: entry.id };
}
