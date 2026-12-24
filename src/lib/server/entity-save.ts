import { eq, sql } from 'drizzle-orm';
import type { Database } from './auth';
import {
	buildEntitySnapshot,
	recordEntityRevision,
	recordRevision,
	REPLACED_LABEL
} from './revisions';
import { recordRefusedEdit } from './refused-edits.ts';
import { MAX_PROSE_CHARS } from './prose-limit.ts';
import type { EntitySnapshot, RefusedEntityFields } from '#lib/entity-snapshot';
import {
	categoryInUniverse,
	entityAliasColumn,
	entityNameColumn,
	entityNaming,
	entityTable,
	ownedLiveEntity,
	ownsStoryInUniverse
} from './entity-lookups';
import { entityCategories, stories } from './db/schema';
import { readStoryNotes, upsertStoryNotes } from './entity-story-notes';
import type { EntityDetail } from '#lib/entity-snapshot';
import {
	entityFields,
	entityFieldsText,
	TITLE_TOO_LONG,
	titleTooLong,
	type EntityFields
} from '#lib/record-fields';
import { textHash } from '#lib/text-hash';
import { supersededSave, withLanded, type LandedSave, type SaveOrder } from '#lib/save-order';
import type { ActionFailure } from './action-result.ts';
import { BY_WRITER, recordActivityEvent } from './activity-events.ts';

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
	// Which editor copy is saving, and which of its saves this is (see
	// save-order). Null or absent for a save that is not an editor's autosave.
	order?: SaveOrder | null;
};

export type EntitySaveResult =
	// superseded: a later save from the same editor copy landed first, so this
	// older one changed nothing.
	| { ok: true; universeId: string; mentionsAffected: boolean; superseded?: true }
	// The stored fields, the same ones the save carries.
	| { ok: false; conflict: EntityFields }
	| ActionFailure;

const NOUN: Record<EntitySaveKind, { label: string; nameNoun: string }> = {
	character: { label: 'character', nameNoun: 'name' },
	place: { label: 'place', nameNoun: 'name' },
	lore: { label: 'lore entry', nameNoun: 'title' }
};

export const ENTITY_TYPE = { character: 'character', place: 'place', lore: 'lore_entry' } as const;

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
		// the save carries, and the save order. Null when the row went since it
		// was loaded (a universe purge).
		async stored(
			tx: Database,
			id: string,
			save: EntitySave
		): Promise<{
			fields: EntityFields;
			order: Parameters<typeof supersededSave>[0] & { landedSaves: LandedSave[] };
		} | null> {
			const [row] = await tx
				.select({
					saveSource: table.saveSource,
					saveSeq: table.saveSeq,
					landedSaves: table.landedSaves,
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
			if (!row) return null;
			const fields: EntityFields = {
				name: row.name,
				tags: row.tags,
				summaryMd: row.summaryMd,
				bodyMd: row.bodyMd
			};
			if (save.details !== undefined) fields.details = row.details;
			if (save.categoryId !== undefined) fields.categoryId = row.categoryId;
			if (save.storyId !== undefined) {
				fields.storyNotesMd = await readStoryNotes(tx, type, id, save.storyId);
			}
			return { fields, order: row };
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
			upsertStoryNotes(tx, type, id, storyId, notesMd)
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
	const type = ENTITY_TYPE[kind];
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
		const locked = await rows.stored(tx, entity.id, save);
		if (!locked) {
			return {
				ok: false as const,
				code: 'not_found' as const,
				reason: `That ${label} does not exist.`
			};
		}
		if (supersededSave(locked.order, save.order)) {
			return {
				ok: true as const,
				universeId: entity.universeId,
				mentionsAffected: false,
				superseded: true as const
			};
		}
		const raw = locked.fields;
		const previousName = raw.name;
		const stored = entityFields(raw);
		const storedText = entityFieldsText(stored);
		if (
			save.baseHashes &&
			storedText !== entityFieldsText(next) &&
			!save.baseHashes.includes(textHash(storedText))
		) {
			// Kept so nothing typed in that window is lost (see refused-edits).
			await recordRefusedEdit(tx, {
				ownerId: userId,
				entityType: type,
				entityId: entity.id,
				bodyMd: next.bodyMd,
				fields: await refusedFieldsOf(tx, next, save.storyId)
			});
			return { ok: false as const, conflict: stored };
		}
		// After the conflict check, which keeps the words; a chosen older version is taken as it is.
		if (!save.overwrite) {
			if (titleTooLong(name, stored.name)) {
				return { ok: false as const, code: 'invalid' as const, reason: TITLE_TOO_LONG };
			}
			// Text already stored longer (an import) may stay, or shrink.
			const tooLong = (text?: string | null, before?: string | null) =>
				(text?.length ?? 0) > Math.max(MAX_PROSE_CHARS, before?.length ?? 0);
			if (
				tooLong(next.summaryMd, stored.summaryMd) ||
				tooLong(next.storyNotesMd, stored.storyNotesMd) ||
				tooLong(tags.join(''), stored.tags.join(''))
			) {
				return {
					ok: false as const,
					code: 'invalid' as const,
					reason: 'That is too long to save.'
				};
			}
		}
		if (save.overwrite) {
			// The version being replaced, with its story notes when the save
			// writes them.
			const current = await buildEntitySnapshot(tx, type, entity.id);
			if (current) {
				await recordRevision(tx, type, entity.id, current.bodyMd, 'checkpoint', {
					label: REPLACED_LABEL,
					snapshot: await snapshotOf(tx, current.snapshot, stored, save.storyId)
				});
			}
		}
		await rows.update(tx, entity.id, {
			name,
			tags,
			summaryMd: next.summaryMd,
			bodyMd: next.bodyMd,
			...(next.details !== undefined ? { details: next.details } : {}),
			...(save.categoryId !== undefined ? { categoryId: save.categoryId } : {}),
			...(save.order
				? {
						saveSource: save.order.source,
						saveSeq: save.order.seq,
						// These fields are the entry's from here on (see savedLanded).
						landedSaves: withLanded(
							locked.order.landedSaves,
							save.order,
							textHash(entityFieldsText(next))
						)
					}
				: {})
		});
		if (save.storyId !== undefined) {
			await rows.upsertNotes(tx, entity.id, save.storyId, save.storyNotesMd ?? '');
		}
		if (name !== previousName) {
			await recordActivityEvent(tx, {
				...BY_WRITER,
				action: 'renamed',
				itemKind: kind === 'lore' ? 'lore_entry' : kind,
				itemId: entity.id,
				previousTitle: previousName
			});
		}
		return { ok: true as const, universeId: entity.universeId, mentionsAffected };
	});
}

// A History snapshot of these fields over the stored entity's (relationships
// and anything the save does not carry stay as stored), with the story notes
// when the save writes them.
async function snapshotOf(
	tx: Database,
	base: EntitySnapshot,
	fields: EntityFields,
	storyId: string | undefined
): Promise<EntitySnapshot> {
	const snapshot: EntitySnapshot = {
		...base,
		name: fields.name,
		...(base.keywords ? { keywords: fields.tags } : { aliases: fields.tags }),
		summaryMd: fields.summaryMd
	};
	if (fields.details) snapshot.details = fields.details;
	if (fields.categoryId !== undefined && fields.categoryId !== base.categoryId) {
		snapshot.categoryId = fields.categoryId;
		snapshot.categoryName = fields.categoryId
			? ((
					await tx
						.select({ name: entityCategories.name })
						.from(entityCategories)
						.where(eq(entityCategories.id, fields.categoryId))
				)[0]?.name ?? null)
			: null;
	}
	if (storyId !== undefined && fields.storyNotesMd !== undefined) {
		snapshot.storyNotes = {
			storyId,
			storyTitle: await storyTitle(tx, storyId),
			notesMd: fields.storyNotesMd
		};
	}
	return snapshot;
}

// What a refused save carried besides the body, with the story's title for
// the "In this book" notes.
async function refusedFieldsOf(
	tx: Database,
	fields: EntityFields,
	storyId: string | undefined
): Promise<RefusedEntityFields> {
	const refused: RefusedEntityFields = {
		name: fields.name,
		tags: fields.tags,
		summaryMd: fields.summaryMd
	};
	if (fields.details !== undefined) refused.details = fields.details;
	if (fields.categoryId !== undefined) refused.categoryId = fields.categoryId;
	if (storyId !== undefined && fields.storyNotesMd !== undefined) {
		refused.storyNotes = {
			storyId,
			storyTitle: await storyTitle(tx, storyId),
			notesMd: fields.storyNotesMd
		};
	}
	return refused;
}

async function storyTitle(tx: Database, storyId: string): Promise<string> {
	const [story] = await tx
		.select({ title: stories.title })
		.from(stories)
		.where(eq(stories.id, storyId));
	return story?.title ?? '';
}
