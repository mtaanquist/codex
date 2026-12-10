import { and, eq, sql } from 'drizzle-orm';
import type { Database } from './auth';
import { recordEntityRevision } from './revisions';
import {
	categoryInUniverse,
	entityAliasColumn,
	entityNameColumn,
	entityNaming,
	entityTable,
	ownedLiveEntity,
	ownsStoryInUniverse
} from './entity-lookups';
import { characterStoryNotes, loreStoryNotes, placeStoryNotes } from './db/schema';
import type { EntityDetail } from '#lib/entity-snapshot';
import { entityFields, entityFieldsText, type EntityFields } from '#lib/record-fields';
import { textHash } from '#lib/text-hash';
import type { ActionFailure } from './action-result.ts';

// One save path for all three entity kinds. The flow carries real invariants
// that must not drift between kinds: validate everything BEFORE anything is
// written (review finding #191), compare name and tags to decide whether the
// universe-wide mention reindex is needed, and commit the entity update, its
// History snapshot, and the story-note upsert in one transaction.

export type EntitySaveKind = 'character' | 'place' | 'lore';

export type EntitySave = {
	// The display name; lore stores it as "title".
	name: string;
	// The mention-detection tags: aliases for characters and places,
	// keywords for lore.
	tags: string[];
	summaryMd: string | null;
	bodyMd: string;
	// Quick details; undefined leaves them unchanged.
	details?: EntityDetail[];
	// Optional grouping; null clears it, undefined leaves it unchanged. A
	// lore entry always has a category (NOT NULL in the schema), so null is
	// refused there.
	categoryId?: string | null;
	// When present, the per-story "In this book" notes are upserted too.
	storyId?: string;
	storyNotesMd?: string;
	// Fingerprints of the fields the editor saved or may have saved (see
	// save-bases and record-fields). When the stored entity is none of them it
	// was changed elsewhere, and the save is refused; absent skips the check.
	baseHashes?: string[] | null;
	// The writer chose to keep this version over a newer one: the stored
	// version is kept in History first.
	overwrite?: boolean;
};

export type EntitySaveResult =
	| { ok: true; universeId: string; mentionsAffected: boolean }
	// The stored fields, the same ones the save carries.
	| { ok: false; conflict: EntityFields }
	| ActionFailure;

const NOUN: Record<EntitySaveKind, { label: string; nameNoun: string }> = {
	character: { label: 'character', nameNoun: 'name' },
	place: { label: 'place', nameNoun: 'name' },
	lore: { label: 'lore entry', nameNoun: 'title' }
};

const ENTITY_TYPE = { character: 'character', place: 'place', lore: 'lore_entry' } as const;

// The per-story "In this book" notes live in one table per kind.
async function upsertStoryNotes(
	tx: Database,
	kind: EntitySaveKind,
	id: string,
	storyId: string,
	notesMd: string
) {
	const set = { notesMd, updatedAt: sql`now()` };
	if (kind === 'character') {
		await tx
			.insert(characterStoryNotes)
			.values({ characterId: id, storyId, notesMd })
			.onConflictDoUpdate({
				target: [characterStoryNotes.characterId, characterStoryNotes.storyId],
				set
			});
	} else if (kind === 'place') {
		await tx
			.insert(placeStoryNotes)
			.values({ placeId: id, storyId, notesMd })
			.onConflictDoUpdate({ target: [placeStoryNotes.placeId, placeStoryNotes.storyId], set });
	} else {
		await tx
			.insert(loreStoryNotes)
			.values({ loreEntryId: id, storyId, notesMd })
			.onConflictDoUpdate({ target: [loreStoryNotes.loreEntryId, loreStoryNotes.storyId], set });
	}
}

async function storyNotes(
	tx: Database,
	kind: EntitySaveKind,
	id: string,
	storyId: string
): Promise<string> {
	const table =
		kind === 'character'
			? characterStoryNotes
			: kind === 'place'
				? placeStoryNotes
				: loreStoryNotes;
	const owner =
		'characterId' in table
			? table.characterId
			: 'placeId' in table
				? table.placeId
				: table.loreEntryId;
	const [row] = await tx
		.select({ notesMd: table.notesMd })
		.from(table)
		.where(and(eq(owner, id), eq(table.storyId, storyId)));
	return row?.notesMd ?? '';
}

function adapter(db: Database, kind: EntitySaveKind, entityId: string, userId: string) {
	const type = ENTITY_TYPE[kind];
	const table = entityTable(type);
	return {
		async load() {
			const [row] = await db
				.select({
					id: table.id,
					universeId: table.universeId,
					name: entityNameColumn(table),
					tags: entityAliasColumn(table)
				})
				.from(table)
				.where(ownedLiveEntity(table, entityId, userId));
			return row ?? null;
		},
		// The fields as stored, read under the row lock, with the optional ones
		// the save carries.
		async stored(tx: Database, id: string, save: EntitySave): Promise<EntityFields> {
			const [row] = await tx
				.select({
					name: entityNameColumn(table),
					tags: entityAliasColumn(table),
					summaryMd: table.summaryMd,
					bodyMd: table.bodyMd,
					details: table.details,
					categoryId: table.categoryId
				})
				.from(table)
				.where(eq(table.id, id))
				.for('update');
			const fields: EntityFields = {
				name: row.name,
				tags: row.tags,
				summaryMd: row.summaryMd,
				bodyMd: row.bodyMd
			};
			if (save.details !== undefined) fields.details = row.details;
			if (save.categoryId !== undefined) fields.categoryId = row.categoryId;
			if (save.storyId !== undefined) {
				fields.storyNotesMd = await storyNotes(tx, kind, id, save.storyId);
			}
			return fields;
		},
		async update(tx: Database, id: string, fields: Record<string, unknown>) {
			const { name, tags, ...rest } = fields;
			await tx
				.update(table)
				.set({ ...entityNaming(type, name as string, tags as string[]), ...rest })
				.where(eq(table.id, id));
			await recordEntityRevision(tx, type, id);
		},
		upsertNotes: (tx: Database, id: string, storyId: string, notesMd: string) =>
			upsertStoryNotes(tx, kind, id, storyId, notesMd)
	};
}

export async function saveEntity(
	db: Database,
	kind: EntitySaveKind,
	entityId: string,
	userId: string,
	save: EntitySave
): Promise<EntitySaveResult> {
	const { label, nameNoun } = NOUN[kind];
	const rows = adapter(db, kind, entityId, userId);
	const entity = await rows.load();
	if (!entity) return { ok: false, code: 'not_found', reason: `That ${label} does not exist.` };

	const next = entityFields({
		...save,
		// The notes are written whenever a story is named, blank when none came.
		storyNotesMd: save.storyId !== undefined ? (save.storyNotesMd ?? '') : undefined
	});
	const { name, tags } = next;
	if (!name) return { ok: false, code: 'invalid', reason: `Give the ${label} a ${nameNoun}.` };

	// Only a changed name or tag set can add or remove mentions; body and
	// summary edits should not trigger a universe-wide reindex.
	const mentionsAffected =
		name !== entity.name ||
		tags.length !== entity.tags.length ||
		tags.some((tag, index) => tag !== entity.tags[index]);

	if (kind === 'lore' && save.categoryId === null) {
		return { ok: false, code: 'invalid', reason: 'Choose a category for the lore entry.' };
	}
	if (
		save.categoryId != null &&
		!(await categoryInUniverse(db, save.categoryId, entity.universeId))
	) {
		return { ok: false, code: 'not_found', reason: 'That category does not exist.' };
	}

	// Validate the optional story BEFORE anything is written: the old
	// ordering persisted the save, then reported failure and skipped the
	// mention reindex (review finding #191).
	if (
		save.storyId !== undefined &&
		!(await ownsStoryInUniverse(db, save.storyId, userId, entity.universeId))
	) {
		return { ok: false, code: 'not_found', reason: 'That story does not exist.' };
	}

	// One transaction so the entity update, its History snapshot (a full
	// snapshot, so tag, summary, category, and detail changes register even
	// when the body is untouched), and the story-note upsert commit together.
	return await db.transaction(async (tx) => {
		// The story before the entity, the order row-locks.ts sets: the note
		// insert below takes this same lock for its foreign key, and taking it
		// after the entity row would cross a universe purge.
		if (save.storyId !== undefined) {
			await tx.execute(sql`select id from stories where id = ${save.storyId} for key share`);
		}
		// Tidied as a save would be, so a stored value the editor shows tidied
		// (a summary with trailing space) is not taken for a change elsewhere.
		const stored = entityFields(await rows.stored(tx, entity.id, save));
		const storedText = entityFieldsText(stored);
		if (
			save.baseHashes &&
			storedText !== entityFieldsText(next) &&
			!save.baseHashes.includes(textHash(storedText))
		) {
			return { ok: false as const, conflict: stored };
		}
		if (save.overwrite) {
			await recordEntityRevision(
				tx,
				ENTITY_TYPE[kind],
				entity.id,
				'checkpoint',
				'Replaced from another window'
			);
		}
		await rows.update(tx, entity.id, {
			name,
			tags,
			summaryMd: next.summaryMd,
			bodyMd: next.bodyMd,
			...(next.details !== undefined ? { details: next.details } : {}),
			...(save.categoryId !== undefined ? { categoryId: save.categoryId } : {})
		});
		if (save.storyId !== undefined) {
			await rows.upsertNotes(tx, entity.id, save.storyId, save.storyNotesMd ?? '');
		}
		return { ok: true as const, universeId: entity.universeId, mentionsAffected };
	});
}
