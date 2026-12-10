import { and, eq, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { characterStoryNotes, loreStoryNotes, placeStoryNotes } from './db/schema.ts';
import type { EntityType } from './entity-lookups.ts';

// An entity's "In this book" notes for one story. They live in one table per
// kind, keyed by the entity and the story.

function notesTable(type: EntityType) {
	if (type === 'character') {
		return { table: characterStoryNotes, owner: characterStoryNotes.characterId };
	}
	if (type === 'place') return { table: placeStoryNotes, owner: placeStoryNotes.placeId };
	return { table: loreStoryNotes, owner: loreStoryNotes.loreEntryId };
}

export async function readStoryNotes(
	db: Database,
	type: EntityType,
	id: string,
	storyId: string
): Promise<string> {
	const { table, owner } = notesTable(type);
	const [row] = await db
		.select({ notesMd: table.notesMd })
		.from(table)
		.where(and(eq(owner, id), eq(table.storyId, storyId)));
	return row?.notesMd ?? '';
}

export async function upsertStoryNotes(
	db: Database,
	type: EntityType,
	id: string,
	storyId: string,
	notesMd: string
): Promise<void> {
	const set = { notesMd, updatedAt: sql`now()` };
	if (type === 'character') {
		await db
			.insert(characterStoryNotes)
			.values({ characterId: id, storyId, notesMd })
			.onConflictDoUpdate({
				target: [characterStoryNotes.characterId, characterStoryNotes.storyId],
				set
			});
	} else if (type === 'place') {
		await db
			.insert(placeStoryNotes)
			.values({ placeId: id, storyId, notesMd })
			.onConflictDoUpdate({ target: [placeStoryNotes.placeId, placeStoryNotes.storyId], set });
	} else {
		await db
			.insert(loreStoryNotes)
			.values({ loreEntryId: id, storyId, notesMd })
			.onConflictDoUpdate({ target: [loreStoryNotes.loreEntryId, loreStoryNotes.storyId], set });
	}
}
