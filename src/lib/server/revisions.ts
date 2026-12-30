import { and, asc, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { advisoryLock } from './row-locks.ts';
import type { Database } from './auth.ts';
import {
	entityCategories,
	entityRelationships,
	notes,
	relationTypes,
	reviewSuggestions,
	reviewThreads,
	revisions,
	scenes,
	stories
} from './db/schema.ts';
import { wordCount } from '#lib/word-count';
import {
	snapshotsEqual,
	type EntitySnapshot,
	type SnapshotRelationship
} from '#lib/entity-snapshot';
import {
	ENTITY_TYPES,
	entityAliasColumn,
	entityInUniverse,
	entityNameColumn,
	entityNaming,
	entityRelationshipRows,
	entityTable,
	ownedLiveEntity,
	ownsStoryInUniverse,
	type EntityType
} from './entity-lookups.ts';
import { remapMarkerAnchors } from './markers.ts';
import { settleCopiesOf } from './refused-edits.ts';
import { withTextSinceRestructure } from './scene-restructure.ts';
import { sceneInTrash } from './scene-access.ts';
import { readStoryNotes, upsertStoryNotes } from './entity-story-notes.ts';
import { noteIsLive, storyIsLive, storyLive } from './universe-scope.ts';
import type { ActionFailure } from './action-result.ts';

export type RevisionEntityType =
	'scene' | 'character' | 'place' | 'lore_entry' | 'chapter' | 'note';

export type RevisionReason = 'autosave' | 'checkpoint' | 'restore' | 'suggestion' | 'import';

// Consecutive autosaves within this window roll the same revision row forward
// instead of appending, so a writing burst leaves one timeline entry rather
// than one per pause. A gap longer than this starts a fresh autosave entry.
const AUTOSAVE_COALESCE_MS = 2 * 60 * 1000;
// The longest stretch one entry covers, so steady writing with no such gap still
// leaves earlier text to go back to.
const AUTOSAVE_ENTRY_MS = 10 * 60 * 1000;

// A scene revision pinned as the base of a review thread or suggestion is the
// exact text those anchors diff against, so it must never be coalesced into:
// rolling its body forward would silently re-anchor every pinned comment and
// mis-apply accepted suggestions. Only scene revisions are ever pinned.
async function isPinnedBaseRevision(db: Database, revisionId: string): Promise<boolean> {
	const [thread] = await db
		.select({ id: reviewThreads.id })
		.from(reviewThreads)
		.where(eq(reviewThreads.baseRevisionId, revisionId))
		.limit(1);
	if (thread) return true;
	const [suggestion] = await db
		.select({ id: reviewSuggestions.id })
		.from(reviewSuggestions)
		.where(eq(reviewSuggestions.baseRevisionId, revisionId))
		.limit(1);
	return Boolean(suggestion);
}

// Records a revision. An autosave skips when nothing changed and otherwise rolls into
// the latest entry while that is a recent autosave; checkpoints always insert. Rows are
// stamped with the write's time, not the transaction's start, so a split that waited on
// the scene lock sorts after the autosave it waited for. Any reason but autosave returns
// the new row's id.
export async function recordRevision(
	db: Database,
	entityType: RevisionEntityType,
	entityId: string,
	bodyMd: string,
	reason: RevisionReason = 'autosave',
	// before: the text this replaces, for an item that has no History yet (imported before
	// imports recorded one).
	options: { label?: string; snapshot?: EntitySnapshot | null; before?: string } = {}
): Promise<{ recorded: boolean; id?: string }> {
	const snapshot = options.snapshot ?? null;
	const words = wordCount(bodyMd);
	if (reason !== 'autosave') {
		const [row] = await db
			.insert(revisions)
			.values({
				entityType,
				entityId,
				bodyMd,
				wordCount: words,
				snapshot,
				reason,
				label: options.label?.trim() || null,
				createdAt: sql`clock_timestamp()`
			})
			.returning({ id: revisions.id });
		return { recorded: true, id: row.id };
	}
	// Read-latest then coalesce-or-insert is a check-then-act race: two tabs
	// saving the same entity at once could both read the same latest row and
	// both write. A per-entity transaction-scoped advisory lock serialises them,
	// so the second save sees the first's result.
	return await db.transaction(async (tx) => {
		await advisoryLock(tx, entityType, entityId);
		const [latest] = await tx
			.select({
				id: revisions.id,
				// Compared in the database so a long body is not read back each save.
				sameBody: sql<boolean>`${revisions.bodyMd} = ${bodyMd}`,
				snapshot: revisions.snapshot,
				reason: revisions.reason,
				createdAt: revisions.createdAt,
				startedAt: revisions.startedAt
			})
			.from(revisions)
			.where(and(eq(revisions.entityType, entityType), eq(revisions.entityId, entityId)))
			.orderBy(desc(revisions.createdAt))
			.limit(1);
		if (!latest && options.before !== undefined && options.before !== bodyMd) {
			await recordFirstText(tx, entityType, entityId, options.before);
		}
		if (latest && latest.sameBody && snapshotsEqual(latest.snapshot, snapshot)) {
			return { recorded: false };
		}
		if (
			latest &&
			latest.reason === 'autosave' &&
			Date.now() - latest.createdAt.getTime() < AUTOSAVE_COALESCE_MS &&
			Date.now() - (latest.startedAt ?? latest.createdAt).getTime() < AUTOSAVE_ENTRY_MS &&
			!(entityType === 'scene' && (await isPinnedBaseRevision(tx, latest.id)))
		) {
			await tx
				.update(revisions)
				.set({
					bodyMd,
					wordCount: words,
					snapshot,
					// An entry from before the column has only its last save to go by.
					startedAt: latest.startedAt ?? latest.createdAt,
					createdAt: sql`clock_timestamp()`
				})
				.where(eq(revisions.id, latest.id));
			return { recorded: true };
		}
		await tx.insert(revisions).values({
			entityType,
			entityId,
			bodyMd,
			wordCount: words,
			snapshot,
			reason,
			label: options.label?.trim() || null,
			startedAt: sql`clock_timestamp()`,
			createdAt: sql`clock_timestamp()`
		});
		return { recorded: true };
	});
}

// History starts on text a scene or note was created with (an import, a saved draft),
// or the first edit would leave nothing to go back to. Its own reason, so the counts of
// words written (insights.ts, activity-log.ts) start from it instead of adding it.
export async function recordFirstText(
	tx: Database,
	entityType: RevisionEntityType,
	entityId: string,
	bodyMd: string,
	label?: string
): Promise<void> {
	if (bodyMd) await recordRevision(tx, entityType, entityId, bodyMd, 'import', { label });
}

// A scene text change made outside the editor (a review accept, a restore),
// under the caller's row lock; `before` is the body read under that lock. The
// autosave and find and replace write their own way (save order, exact anchors).
export async function writeSceneText(
	tx: Database,
	sceneId: string,
	before: string,
	after: string,
	reason: Exclude<RevisionReason, 'autosave'>,
	label?: string
): Promise<{ recorded: boolean; id?: string }> {
	const [{ title }] = await tx
		.update(scenes)
		.set({
			bodyMd: after,
			wordCount: wordCount(after),
			textsSinceRestructure: withTextSinceRestructure(after)
		})
		.where(eq(scenes.id, sceneId))
		.returning({ title: scenes.title });
	// The scene holds a waiting copy's text now: nothing left to choose (as saveSceneBody).
	await settleCopiesOf(tx, sceneId, after, title);
	await remapMarkerAnchors(tx, sceneId, before, after);
	return await recordRevision(tx, 'scene', sceneId, after, reason, { label });
}

function isSnapshotType(type: RevisionEntityType): type is EntityType {
	return type === 'character' || type === 'place' || type === 'lore_entry';
}

// Serializes the entity's universe-wide relationship rows (both directions),
// ordered by row id so equal sets compare equal. Display strings are
// captured as they are now, so a preview stays readable after the type or
// target is renamed or removed; the ids are what restore works from.
async function snapshotRelationships(
	db: Database,
	universeId: string,
	type: EntityType,
	id: string
): Promise<SnapshotRelationship[]> {
	// One to an entry in the trash is still the writer's: left out here, a later
	// restore of this revision would delete it.
	const order = [asc(entityRelationships.id)];
	const rows = await entityRelationshipRows(db, universeId, type, id, order, true);
	return rows.map((row): SnapshotRelationship => ({
		relationTypeId: row.relationTypeId,
		role: row.isFrom ? 'from' : 'to',
		otherType: row.otherType,
		otherId: row.otherId,
		notesMd: row.notesMd,
		label: row.label,
		otherName: row.otherName
	}));
}

async function categoryNameById(db: Database, categoryId: string | null): Promise<string | null> {
	if (!categoryId) return null;
	const [row] = await db
		.select({ name: entityCategories.name })
		.from(entityCategories)
		.where(eq(entityCategories.id, categoryId));
	return row?.name ?? null;
}

// Labels for checkpoints of stored text a save replaced: the version kept
// when a writer keeps their own over another window's, and the "In this book"
// notes a restore replaces. A note's or scene's title is not part of its
// History, so a differing title rides in the label.
export const REPLACED_LABEL = 'Replaced from another window';
const BEFORE_RESTORE_LABEL = 'Before restore';

export function labelWithTitle(label: string, title: string | null): string {
	return `${label} (${title ? `title "${title}"` : 'no title'})`;
}

// The entity's current state, snapshot-shaped, plus the context callers
// need: the body for the revision row, the universe and owner for mention
// rebuilds and relationship rows.
export async function buildEntitySnapshot(
	db: Database,
	type: EntityType,
	id: string
): Promise<{
	snapshot: EntitySnapshot;
	bodyMd: string;
	universeId: string;
	ownerId: string;
} | null> {
	const table = entityTable(type);
	const [row] = await db
		.select({
			bodyMd: table.bodyMd,
			universeId: table.universeId,
			ownerId: table.ownerId,
			name: entityNameColumn(table),
			tags: entityAliasColumn(table),
			summaryMd: table.summaryMd,
			categoryId: table.categoryId,
			details: table.details
		})
		.from(table)
		.where(eq(table.id, id));
	if (!row) return null;
	const { bodyMd, universeId, ownerId, details } = row;
	const base: Pick<EntitySnapshot, 'name' | 'aliases' | 'keywords' | 'summaryMd' | 'categoryId'> = {
		name: row.name,
		...(type === 'lore_entry' ? { keywords: row.tags } : { aliases: row.tags }),
		summaryMd: row.summaryMd,
		categoryId: row.categoryId
	};

	const snapshot: EntitySnapshot = {
		...base,
		categoryName: await categoryNameById(db, base.categoryId),
		details,
		relationships: await snapshotRelationships(db, universeId, type, id)
	};
	return { snapshot, bodyMd, universeId, ownerId };
}

// Captures a full revision of the entity's current state: the body plus the
// structured snapshot, under the usual autosave coalescing rules. This is
// what makes alias, summary, category, detail, and relationship changes
// register in History even when the body itself is untouched.
export async function recordEntityRevision(
	db: Database,
	type: EntityType,
	id: string,
	reason: RevisionReason = 'autosave',
	label?: string
): Promise<{ recorded: boolean }> {
	const built = await buildEntitySnapshot(db, type, id);
	if (!built) return { recorded: false };
	return await recordRevision(db, type, id, built.bodyMd, reason, {
		label,
		snapshot: built.snapshot
	});
}

export type RevisionRow = {
	id: string;
	reason: string | null;
	label: string | null;
	createdAt: Date;
};

// The timeline for one open item, newest first: its newest autosaves, up to the
// limit, and every other entry, so a checkpoint never drops off the list.
// Bodies stay out of the listing; they are fetched one at a time for preview
// and diff.
// shortcut: older autosaves are kept but not listed, page the list when a
// writer reaches the limit (at most some 80 hours of writing on one item).
export async function listRevisions(
	db: Database,
	entityType: RevisionEntityType,
	entityId: string,
	autosaves = 500
): Promise<RevisionRow[]> {
	const item = and(eq(revisions.entityType, entityType), eq(revisions.entityId, entityId));
	const newestAutosaves = db
		.select({ id: revisions.id })
		.from(revisions)
		.where(and(item, eq(revisions.reason, 'autosave')))
		.orderBy(desc(revisions.createdAt))
		.limit(autosaves);
	return await db
		.select({
			id: revisions.id,
			reason: revisions.reason,
			label: revisions.label,
			createdAt: revisions.createdAt
		})
		.from(revisions)
		.where(
			and(
				item,
				or(
					sql`${revisions.reason} is distinct from 'autosave'`,
					inArray(revisions.id, newestAutosaves)
				)
			)
		)
		.orderBy(desc(revisions.createdAt));
}

export async function getRevision(
	db: Database,
	revisionId: string,
	entityType: RevisionEntityType,
	entityId: string
) {
	const [row] = await db
		.select()
		.from(revisions)
		.where(
			and(
				eq(revisions.id, revisionId),
				// Scoped to the entity, so a revision id cannot leak another
				// item's text past the caller's ownership check.
				eq(revisions.entityType, entityType),
				eq(revisions.entityId, entityId)
			)
		);
	return row;
}

// Loads the current body of any revisable entity, with an ownership check
// appropriate to its type. Scenes own nothing directly, so ownership flows
// through the story.
export async function ownedEntityBody(
	db: Database,
	userId: string,
	entityType: RevisionEntityType,
	entityId: string
): Promise<{ bodyMd: string } | null> {
	if (entityType === 'scene') {
		const [row] = await db
			.select({ bodyMd: scenes.bodyMd })
			.from(scenes)
			.innerJoin(stories, eq(scenes.storyId, stories.id))
			.where(and(eq(scenes.id, entityId), eq(stories.ownerId, userId), storyIsLive()));
		return row ?? null;
	}
	if (isSnapshotType(entityType)) {
		const table = entityTable(entityType);
		const [row] = await db
			.select({ bodyMd: table.bodyMd })
			.from(table)
			.where(ownedLiveEntity(table, entityId, userId));
		return row ?? null;
	}
	if (entityType === 'note') {
		const [row] = await db
			.select({ bodyMd: notes.bodyMd })
			.from(notes)
			.where(and(eq(notes.id, entityId), eq(notes.ownerId, userId), noteIsLive()));
		return row ?? null;
	}
	// Chapters have no revisable body yet.
	return null;
}

export const SCENE_IN_TRASH: ActionFailure = {
	ok: false,
	code: 'conflict',
	reason: 'This scene is in the trash. Restore it from the trash first, then try again.'
};

export const STORY_IN_TRASH: ActionFailure = {
	ok: false,
	code: 'conflict',
	reason:
		'This story, or its universe, is in the trash. Restore it from the trash first, then try again.'
};

const ITEM_NOT_FOUND: ActionFailure = {
	ok: false,
	code: 'not_found',
	reason: 'That item does not exist.'
};

// Locks a revisable item's row for the rest of the transaction, so a delete
// for good either finished first (false: the item is gone) or waits, and then
// takes the History written meanwhile with the item.
async function lockRevisable(
	tx: Database,
	entityType: RevisionEntityType,
	entityId: string
): Promise<{ bodyMd: string } | null> {
	const table =
		entityType === 'scene'
			? scenes
			: entityType === 'note'
				? notes
				: isSnapshotType(entityType)
					? entityTable(entityType)
					: null;
	if (!table) return null;
	const [row] = await tx
		.select({ bodyMd: table.bodyMd })
		.from(table)
		.where(eq(table.id, entityId))
		.for('update');
	return row ?? null;
}

// A manual checkpoint of the entity's current state, with an optional name.
export async function createCheckpoint(
	db: Database,
	userId: string,
	entityType: RevisionEntityType,
	entityId: string,
	label?: string
): Promise<{ ok: true } | ActionFailure> {
	const entity = await ownedEntityBody(db, userId, entityType, entityId);
	if (!entity) return ITEM_NOT_FOUND;
	return await db.transaction(async (tx) => {
		const current = await lockRevisable(tx, entityType, entityId);
		if (!current) return ITEM_NOT_FOUND;
		if (isSnapshotType(entityType)) {
			await recordEntityRevision(tx, entityType, entityId, 'checkpoint', label);
		} else {
			await recordRevision(tx, entityType, entityId, current.bodyMd, 'checkpoint', { label });
		}
		return { ok: true as const };
	});
}

// Returns the snapshot's category id when it can still be applied: null
// passes through (clearing is a real state), an id only if the category
// still exists in the universe; a deleted one leaves the current category.
async function restorableCategory(
	db: Database,
	universeId: string,
	snapshot: EntitySnapshot
): Promise<{ categoryId: string | null } | Record<string, never>> {
	if (snapshot.categoryId === null) return { categoryId: null };
	const [row] = await db
		.select({ id: entityCategories.id })
		.from(entityCategories)
		.where(
			and(eq(entityCategories.id, snapshot.categoryId), eq(entityCategories.universeId, universeId))
		);
	return row ? { categoryId: row.id } : {};
}

// Reconciles the entity's universe-wide relationship rows to the snapshot's
// set: rows not in the snapshot go, missing ones are recreated when their
// relation type and target still exist, and ones whose type or target is
// gone are skipped. Returns the other entities whose relationship set
// changed, so their timelines register the change too.
async function reconcileRelationships(
	db: Database,
	context: { universeId: string; ownerId: string },
	type: EntityType,
	id: string,
	desired: SnapshotRelationship[]
): Promise<{ type: EntityType; id: string }[]> {
	const keyOf = (relationship: Omit<SnapshotRelationship, 'label' | 'otherName'>) =>
		[
			relationship.relationTypeId,
			relationship.role,
			relationship.otherType,
			relationship.otherId,
			relationship.notesMd ?? ''
		].join('|');

	const currentRows = await db
		.select()
		.from(entityRelationships)
		.where(
			and(
				eq(entityRelationships.universeId, context.universeId),
				isNull(entityRelationships.storyId),
				or(
					and(eq(entityRelationships.fromType, type), eq(entityRelationships.fromId, id)),
					and(eq(entityRelationships.toType, type), eq(entityRelationships.toId, id))
				)
			)
		);
	const current = currentRows.map((row) => {
		const isFrom = row.fromType === type && row.fromId === id;
		return {
			row,
			otherType: (isFrom ? row.toType : row.fromType) as EntityType,
			otherId: isFrom ? row.toId : row.fromId,
			key: keyOf({
				relationTypeId: row.relationTypeId,
				role: isFrom ? 'from' : 'to',
				otherType: (isFrom ? row.toType : row.fromType) as EntityType,
				otherId: isFrom ? row.toId : row.fromId,
				notesMd: row.notesMd
			})
		};
	});

	const touched = new Map<string, { type: EntityType; id: string }>();
	const desiredKeys = new Set(desired.map(keyOf));
	for (const entry of current) {
		if (desiredKeys.has(entry.key)) continue;
		// The other entry is in the trash: this comes back with it, whole.
		if (!(await entityInUniverse(db, context.universeId, entry.otherType, entry.otherId))) continue;
		await db.delete(entityRelationships).where(eq(entityRelationships.id, entry.row.id));
		touched.set(`${entry.otherType}:${entry.otherId}`, {
			type: entry.otherType,
			id: entry.otherId
		});
	}

	const currentKeys = new Set(current.map((entry) => entry.key));
	for (const relationship of desired) {
		if (currentKeys.has(keyOf(relationship))) continue;
		const [relationType] = await db
			.select()
			.from(relationTypes)
			.where(
				and(
					eq(relationTypes.id, relationship.relationTypeId),
					or(isNull(relationTypes.universeId), eq(relationTypes.universeId, context.universeId))
				)
			);
		if (!relationType) continue;
		const fromType = relationship.role === 'from' ? type : relationship.otherType;
		const toType = relationship.role === 'from' ? relationship.otherType : type;
		if (relationType.fromType !== fromType || relationType.toType !== toType) continue;
		if (
			!(await entityInUniverse(
				db,
				context.universeId,
				relationship.otherType,
				relationship.otherId
			))
		) {
			continue;
		}
		await db.insert(entityRelationships).values({
			universeId: context.universeId,
			ownerId: context.ownerId,
			fromType,
			fromId: relationship.role === 'from' ? id : relationship.otherId,
			toType,
			toId: relationship.role === 'from' ? relationship.otherId : id,
			relationTypeId: relationship.relationTypeId,
			notesMd: relationship.notesMd
		});
		touched.set(`${relationship.otherType}:${relationship.otherId}`, {
			type: relationship.otherType,
			id: relationship.otherId
		});
	}
	return [...touched.values()];
}

// Restore never rewrites history: the content comes back and a 'restore' revision lands
// on top (none when the scene already reads so). An entity snapshot restores the whole
// entity, an older body-only row just the body; parts pointing at things deleted since
// are skipped, not recreated.
export async function restoreRevision(
	db: Database,
	userId: string,
	revisionId: string,
	entityType: RevisionEntityType,
	entityId: string
): Promise<{ ok: true; universeId?: string; mentionsAffected?: boolean } | ActionFailure> {
	const entity = await ownedEntityBody(db, userId, entityType, entityId);
	if (!entity) {
		// The writer's scene, in a story or universe in the trash.
		return entityType === 'scene' && (await sceneInTrash(db, userId, entityId))
			? STORY_IN_TRASH
			: ITEM_NOT_FOUND;
	}
	const revision = await getRevision(db, revisionId, entityType, entityId);
	if (!revision) return { ok: false, code: 'not_found', reason: 'That revision does not exist.' };

	if (entityType === 'scene') {
		// One transaction so the body and its 'restore' snapshot commit together.
		return await db.transaction(async (tx) => {
			// Gone since the check above (deleted for good): nothing to restore,
			// and no History to leave behind.
			const [current] = await tx
				.select({ bodyMd: scenes.bodyMd, storyId: scenes.storyId, deletedAt: scenes.deletedAt })
				.from(scenes)
				.where(eq(scenes.id, entityId))
				.for('update');
			if (!current) return ITEM_NOT_FOUND;
			// Checked under the lock: the scene, its story or universe may have gone
			// to the trash (or the scene into a merge) since the check above.
			if (current.deletedAt) return SCENE_IN_TRASH;
			if (!(await storyLive(tx, current.storyId))) return STORY_IN_TRASH;
			// Already this text: writing it again would only mark the scene's
			// summary out of date and pay for the same summary twice.
			if (current.bodyMd === revision.bodyMd) return { ok: true as const };
			await writeSceneText(tx, entityId, current.bodyMd, revision.bodyMd, 'restore');
			return { ok: true as const };
		});
	}
	if (entityType === 'note') {
		// Notes restore body-only, like scenes; the title is not revisioned.
		return await db.transaction(async (tx) => {
			if (!(await lockRevisable(tx, entityType, entityId))) return ITEM_NOT_FOUND;
			await tx.update(notes).set({ bodyMd: revision.bodyMd }).where(eq(notes.id, entityId));
			await recordRevision(tx, entityType, entityId, revision.bodyMd, 'restore');
			return { ok: true as const };
		});
	}
	if (!isSnapshotType(entityType)) {
		return { ok: false, code: 'invalid', reason: 'That cannot be restored.' };
	}

	const before = await buildEntitySnapshot(db, entityType, entityId);
	if (!before) return ITEM_NOT_FOUND;
	const snapshot = revision.snapshot;
	const category = snapshot ? await restorableCategory(db, before.universeId, snapshot) : {};

	// One transaction: the entity update, the relationship reconcile, and every
	// revision snapshot commit together, so a failure part-way cannot leave the
	// entity restored with a half-reconciled relationship set or no 'restore'
	// entry on the timeline.
	const restored = await db.transaction(async (tx) => {
		// Lore always has a category, so a cleared or deleted one keeps the
		// current category rather than setting null.
		const restoredCategory =
			entityType !== 'lore_entry'
				? category
				: 'categoryId' in category && category.categoryId !== null
					? { categoryId: category.categoryId }
					: {};
		// Notes for a story the entity can still be in: one in its universe
		// that is not in the trash. The story is locked before the entity, the
		// order row-locks.ts sets (see saveEntity).
		const notesStory =
			snapshot?.storyNotes &&
			(await ownsStoryInUniverse(tx, snapshot.storyNotes.storyId, userId, before.universeId))
				? snapshot.storyNotes
				: null;
		if (notesStory) {
			await tx.execute(sql`select id from stories where id = ${notesStory.storyId} for key share`);
		}
		if (!(await lockRevisable(tx, entityType, entityId))) return false;
		if (notesStory) {
			// The notes being replaced are not in the entity's usual History, so
			// they are kept in an entry of their own first.
			const current = await readStoryNotes(tx, entityType, entityId, notesStory.storyId);
			if (current !== notesStory.notesMd) {
				await recordRevision(tx, entityType, entityId, before.bodyMd, 'checkpoint', {
					label: BEFORE_RESTORE_LABEL,
					snapshot: { ...before.snapshot, storyNotes: { ...notesStory, notesMd: current } }
				});
			}
		}
		const table = entityTable(entityType);
		await tx
			.update(table)
			.set({
				bodyMd: revision.bodyMd,
				...(snapshot
					? {
							...entityNaming(
								entityType,
								snapshot.name,
								(entityType === 'lore_entry' ? snapshot.keywords : snapshot.aliases) ?? []
							),
							summaryMd: snapshot.summaryMd,
							details: snapshot.details,
							...restoredCategory
						}
					: {})
			})
			.where(eq(table.id, entityId));

		if (notesStory) {
			await upsertStoryNotes(tx, entityType, entityId, notesStory.storyId, notesStory.notesMd);
		}

		if (snapshot) {
			const touched = await reconcileRelationships(
				tx,
				{ universeId: before.universeId, ownerId: before.ownerId },
				entityType,
				entityId,
				snapshot.relationships
			);
			for (const other of touched) {
				await recordEntityRevision(tx, other.type, other.id);
			}
		}

		await recordEntityRevision(tx, entityType, entityId, 'restore');
		return true;
	});
	if (!restored) return ITEM_NOT_FOUND;
	const mentionsAffected = snapshot
		? JSON.stringify([snapshot.name, snapshot.aliases ?? [], snapshot.keywords ?? []]) !==
			JSON.stringify([
				before.snapshot.name,
				before.snapshot.aliases ?? [],
				before.snapshot.keywords ?? []
			])
		: false;
	return { ok: true, universeId: before.universeId, mentionsAffected };
}

export type TimelineRow = RevisionRow & {
	entityType: RevisionEntityType;
	entityId: string;
	entityName: string | null;
	// Set for scene rows in the universe timeline; entities carry null.
	storyTitle?: string | null;
	storySlug?: string | null;
};

type TimelineSource = { type: RevisionEntityType; entities: SQL };

// The newest `limit` revisions across a set of entities, newest first. Each
// source yields entity_id, entity_name, story_title and story_slug; a lateral
// limit per entity walks the timeline index, so the cost is bounded by
// entities times `limit` rather than by the whole history (a filter on the
// reason can read an entity's whole history). Rows with the same
// timestamp keep the order of `sources` (the order the per-type lists were
// merged in before), then the id, so the listing is stable. The entries a story
// was imported with are left out: one import would fill the whole list.
async function recentRevisions(
	db: Database,
	sources: TimelineSource[],
	limit: number,
	only: SQL = sql``
): Promise<TimelineRow[]> {
	const parts = sources.map(
		({ type, entities }, ord) => sql`
			select r.id, r.reason, r.label, r.created_at, ${ord}::int as ord, ${type}::text as entity_type,
				e.entity_id, e.entity_name, e.story_title, e.story_slug
			from (${entities}) e
			cross join lateral (
				select rv.id, rv.reason, rv.label, rv.created_at
				from revisions rv
				where rv.entity_type = ${type} and rv.entity_id = e.entity_id
					and rv.reason is distinct from 'import' ${only}
				order by rv.created_at desc, rv.id desc
				limit ${limit}
			) r`
	);
	const result = await db.execute(sql`
		select * from (${sql.join(parts, sql` union all `)}) x
		order by x.created_at desc, x.ord asc, x.id desc
		limit ${limit}
	`);
	return result.rows.map((row) => {
		const r = row as {
			id: string;
			reason: string | null;
			label: string | null;
			created_at: Date | string;
			entity_type: RevisionEntityType;
			entity_id: string;
			entity_name: string | null;
			story_title: string | null;
			story_slug: string | null;
		};
		return {
			id: r.id,
			reason: r.reason,
			label: r.label,
			createdAt: new Date(r.created_at),
			entityType: r.entity_type,
			entityId: r.entity_id,
			entityName: r.entity_name,
			...(r.story_title !== null ? { storyTitle: r.story_title, storySlug: r.story_slug } : {})
		};
	});
}

// Recent changes across a story's prose, for its settings page. A trashed
// scene's history stays out, the same as the universe timeline.
export async function storyTimeline(
	db: Database,
	storyId: string,
	limit = 50
): Promise<TimelineRow[]> {
	return recentRevisions(
		db,
		[
			{
				type: 'scene',
				entities: sql`
					select id as entity_id, title as entity_name,
						null::text as story_title, null::text as story_slug
					from scenes where story_id = ${storyId} and deleted_at is null`
			}
		],
		limit
	);
}

export const TIMELINE_FILTERS = ['all', 'checkpoints', 'week', 'world'] as const;
export type TimelineFilter = (typeof TIMELINE_FILTERS)[number];

// Recent changes across a universe's scenes and entities, for its settings
// page. The filter is applied before the limit, so an old checkpoint is found
// under any number of autosaves.
export async function universeTimeline(
	db: Database,
	universeId: string,
	limit = 50,
	filter: TimelineFilter = 'all'
): Promise<TimelineRow[]> {
	const entity = (type: EntityType) => {
		const table = entityTable(type);
		return {
			type,
			entities: sql`
				select ${table.id} as entity_id, ${entityNameColumn(table)} as entity_name,
					null::text as story_title, null::text as story_slug
				from ${table} where ${table.universeId} = ${universeId}
					and ${table.deletedAt} is null`
		};
	};
	return recentRevisions(
		db,
		[
			{
				type: 'scene' as const,
				entities: sql`
					select s.id as entity_id, s.title as entity_name,
						st.title as story_title, st.slug as story_slug
					from scenes s join stories st on st.id = s.story_id
					where st.universe_id = ${universeId} and st.deleted_at is null
						and s.deleted_at is null`
			},
			...ENTITY_TYPES.map(entity)
		].filter((source) => filter !== 'world' || source.type !== 'scene'),
		limit,
		filter === 'checkpoints'
			? sql`and rv.reason = 'checkpoint'`
			: filter === 'week'
				? sql`and rv.created_at > now() - interval '7 days'`
				: undefined
	);
}

// The footer's total: every revision the timeline can list, so no imports. One join
// per entity type, so each counts from the timeline index instead of an OR
// over the whole table.
export async function universeRevisionCount(db: Database, universeId: string): Promise<number> {
	const entityCounts = sql.join(
		ENTITY_TYPES.map((type) => {
			const table = entityTable(type);
			return sql`+ (select count(*) from ${table}
				join revisions r on r.entity_type = ${type} and r.entity_id = ${table.id}
				where ${table.universeId} = ${universeId} and ${table.deletedAt} is null
					and r.reason is distinct from 'import')`;
		}),
		sql` `
	);
	const result = await db.execute(sql`
		select (
			(select count(*) from scenes s join stories st on st.id = s.story_id
				join revisions r on r.entity_type = 'scene' and r.entity_id = s.id
				where st.universe_id = ${universeId} and st.deleted_at is null
					and r.reason is distinct from 'import')
			${entityCounts}
		)::int as total
	`);
	return (result.rows[0] as { total: number }).total;
}
