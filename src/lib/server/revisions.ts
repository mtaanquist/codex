import { and, asc, desc, eq, isNull, or, sql, type SQL } from 'drizzle-orm';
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
	entityTable,
	namesByType,
	ownedLiveEntity,
	ownsStoryInUniverse,
	type EntityType
} from './entity-lookups.ts';
import { remapMarkerAnchors } from './markers.ts';
import { readStoryNotes, upsertStoryNotes } from './entity-story-notes.ts';
import { noteIsLive, storyIsLive } from './universe-scope.ts';
import type { ActionFailure } from './action-result.ts';

export type RevisionEntityType =
	'scene' | 'character' | 'place' | 'lore_entry' | 'chapter' | 'note';

export type RevisionReason = 'autosave' | 'checkpoint' | 'restore' | 'suggestion';

// Consecutive autosaves within this window roll the same revision row forward
// instead of appending, so a writing burst leaves one timeline entry rather
// than one per pause. A gap longer than this starts a fresh autosave entry.
const AUTOSAVE_COALESCE_MS = 2 * 60 * 1000;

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

// Records a revision. An autosave skips when nothing changed (body, and for
// entities the structured snapshot), and otherwise coalesces into the latest
// entry when that entry is a recent autosave (rolling its content and
// timestamp forward); past the window, or when the latest entry is a
// checkpoint, it appends a new row. Checkpoints always insert: the point of
// one is the marker, even on unchanged text. Rows are stamped with the time
// of the write, not of the transaction's start, so a split or merge that
// waited on the scene lock still sorts after the autosave it waited for.
// Any reason but autosave returns the new row's id (an accept records where
// it landed with it).
export async function recordRevision(
	db: Database,
	entityType: RevisionEntityType,
	entityId: string,
	bodyMd: string,
	reason: RevisionReason = 'autosave',
	options: { label?: string; snapshot?: EntitySnapshot | null } = {}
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
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${entityType}:${entityId}`}))`);
		const [latest] = await tx
			.select({
				id: revisions.id,
				// Compared in the database so a long body is not read back each save.
				sameBody: sql<boolean>`${revisions.bodyMd} = ${bodyMd}`,
				snapshot: revisions.snapshot,
				reason: revisions.reason,
				createdAt: revisions.createdAt
			})
			.from(revisions)
			.where(and(eq(revisions.entityType, entityType), eq(revisions.entityId, entityId)))
			.orderBy(desc(revisions.createdAt))
			.limit(1);
		if (latest && latest.sameBody && snapshotsEqual(latest.snapshot, snapshot)) {
			return { recorded: false };
		}
		if (
			latest &&
			latest.reason === 'autosave' &&
			Date.now() - latest.createdAt.getTime() < AUTOSAVE_COALESCE_MS &&
			!(entityType === 'scene' && (await isPinnedBaseRevision(tx, latest.id)))
		) {
			await tx
				.update(revisions)
				.set({ bodyMd, wordCount: words, snapshot, createdAt: sql`clock_timestamp()` })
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
			createdAt: sql`clock_timestamp()`
		});
		return { recorded: true };
	});
}

export function isSnapshotType(type: RevisionEntityType): type is EntityType {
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
	const rows = await db
		.select({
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
				isNull(entityRelationships.storyId),
				or(
					and(eq(entityRelationships.fromType, type), eq(entityRelationships.fromId, id)),
					and(eq(entityRelationships.toType, type), eq(entityRelationships.toId, id))
				)
			)
		)
		.orderBy(asc(entityRelationships.id));

	const serialized = rows.map((row): SnapshotRelationship => {
		const isFrom = row.fromType === type && row.fromId === id;
		return {
			relationTypeId: row.relationTypeId,
			role: isFrom ? 'from' : 'to',
			otherType: (isFrom ? row.toType : row.fromType) as EntityType,
			otherId: isFrom ? row.toId : row.fromId,
			notesMd: row.notesMd,
			label: isFrom || row.bidirectional ? row.forwardLabel : (row.reverseLabel ?? ''),
			otherName: ''
		};
	});
	for (const otherType of ['character', 'place', 'lore_entry'] as const) {
		const ids = serialized
			.filter((relationship) => relationship.otherType === otherType)
			.map((relationship) => relationship.otherId);
		const names = await namesByType(db, otherType, ids);
		for (const relationship of serialized) {
			if (relationship.otherType === otherType) {
				relationship.otherName = names.get(relationship.otherId) ?? 'Unknown';
			}
		}
	}
	return serialized;
}

async function categoryNameById(db: Database, categoryId: string | null): Promise<string | null> {
	if (!categoryId) return null;
	const [row] = await db
		.select({ name: entityCategories.name })
		.from(entityCategories)
		.where(eq(entityCategories.id, categoryId));
	return row?.name ?? null;
}

// History labels for the two sides of a conflict between windows: the version
// a save refused because the item changed elsewhere, and the stored version a
// writer replaced by keeping their own. A note's or scene's title is not part
// of its History, so a differing title rides in the label.
export const REFUSED_LABEL = 'Not saved: changed in another window';
export const REPLACED_LABEL = 'Replaced from another window';
// Kept before a restore replaces an entity's "In this book" notes.
export const BEFORE_RESTORE_LABEL = 'Before restore';

// A where-clause condition, for a revisions alias, that leaves out the refused
// versions recordRefusedEdit keeps: they never were the item's text, so word
// counts and activity read past them.
export function notRefusedRevision(alias: string): SQL {
	return sql.raw(
		`not (${alias}.reason = 'checkpoint' and coalesce(${alias}.label, '') like '${REFUSED_LABEL}%')`
	);
}

export function labelWithTitle(label: string, title: string | null): string {
	return `${label} (${title ? `title "${title}"` : 'no title'})`;
}

/**
 * Keeps a version a save refused (the item changed in another window) in
 * History, without changing the item, so nothing the writer typed is lost
 * even if they leave the page. The stored text is recorded first if History
 * does not hold it yet, so the other window's version can be restored too.
 * Word counts and the activity log skip these entries (notRefusedRevision).
 * Every refused version gets its own entry, so one window's never replaces
 * another's, but one already kept is not kept again: a retry adds nothing.
 */
export async function recordRefusedEdit(
	db: Database,
	entityType: RevisionEntityType,
	entityId: string,
	stored: { bodyMd: string; snapshot?: EntitySnapshot | null },
	refused: { bodyMd: string; snapshot?: EntitySnapshot | null; label?: string }
): Promise<void> {
	const label = refused.label ?? REFUSED_LABEL;
	const snapshot = refused.snapshot ?? null;
	await db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${entityType}:${entityId}`}))`);
		const kept = await tx
			.select({ snapshot: revisions.snapshot })
			.from(revisions)
			.where(
				and(
					eq(revisions.entityType, entityType),
					eq(revisions.entityId, entityId),
					eq(revisions.reason, 'checkpoint'),
					eq(revisions.label, label),
					sql`${revisions.bodyMd} = ${refused.bodyMd}`
				)
			);
		if (kept.some((row) => snapshotsEqual(row.snapshot ?? null, snapshot))) return;
		// The stored text, unless History already ends on it (refused entries
		// aside).
		const [latest] = await tx
			.select({
				sameBody: sql<boolean>`${revisions.bodyMd} = ${stored.bodyMd}`,
				snapshot: revisions.snapshot
			})
			.from(revisions)
			.where(
				and(
					eq(revisions.entityType, entityType),
					eq(revisions.entityId, entityId),
					notRefusedRevision('revisions')
				)
			)
			.orderBy(desc(revisions.createdAt), desc(revisions.id))
			.limit(1);
		if (!latest?.sameBody || !snapshotsEqual(latest.snapshot ?? null, stored.snapshot ?? null)) {
			await recordRevision(tx, entityType, entityId, stored.bodyMd, 'autosave', {
				snapshot: stored.snapshot ?? null
			});
		}
		await tx.insert(revisions).values({
			entityType,
			entityId,
			bodyMd: refused.bodyMd,
			wordCount: wordCount(refused.bodyMd),
			snapshot,
			label,
			reason: 'checkpoint',
			createdAt: sql`clock_timestamp()`
		});
	});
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

// The timeline for one open item, newest first. Bodies stay out of the
// listing; they are fetched one at a time for preview and diff.
export async function listRevisions(
	db: Database,
	entityType: RevisionEntityType,
	entityId: string,
	limit = 50
): Promise<RevisionRow[]> {
	return await db
		.select({
			id: revisions.id,
			reason: revisions.reason,
			label: revisions.label,
			createdAt: revisions.createdAt
		})
		.from(revisions)
		.where(and(eq(revisions.entityType, entityType), eq(revisions.entityId, entityId)))
		.orderBy(desc(revisions.createdAt))
		.limit(limit);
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

const ITEM_NOT_FOUND: ActionFailure = {
	ok: false,
	code: 'not_found',
	reason: 'That item does not exist.'
};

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
	if (isSnapshotType(entityType)) {
		await recordEntityRevision(db, entityType, entityId, 'checkpoint', label);
	} else {
		await recordRevision(db, entityType, entityId, entity.bodyMd, 'checkpoint', { label });
	}
	return { ok: true };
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

// Restore never overwrites history: the entity gets the revision's content
// and a new 'restore' revision lands on top of the timeline (a scene that
// already has the revision's text is left as it is, with no new row). An entity
// revision with a snapshot restores the whole entity - name, aliases or
// keywords, summary, category, details, and the relationship set - while
// older body-only rows restore the body and leave the rest as it is. Parts
// of a snapshot that point at things deleted since (a category, a relation
// type, a related entity) are skipped rather than recreated.
export async function restoreRevision(
	db: Database,
	userId: string,
	revisionId: string,
	entityType: RevisionEntityType,
	entityId: string
): Promise<{ ok: true; universeId?: string; mentionsAffected?: boolean } | ActionFailure> {
	const entity = await ownedEntityBody(db, userId, entityType, entityId);
	if (!entity) return ITEM_NOT_FOUND;
	const revision = await getRevision(db, revisionId, entityType, entityId);
	if (!revision) return { ok: false, code: 'not_found', reason: 'That revision does not exist.' };

	if (entityType === 'scene') {
		// One transaction so the body and its 'restore' snapshot commit together.
		await db.transaction(async (tx) => {
			const [current] = await tx
				.select({ bodyMd: scenes.bodyMd })
				.from(scenes)
				.where(eq(scenes.id, entityId))
				.for('update');
			// Already this text: writing it again would only mark the scene's
			// summary out of date and pay for the same summary twice.
			if (current?.bodyMd === revision.bodyMd) return;
			await tx
				.update(scenes)
				.set({ bodyMd: revision.bodyMd, wordCount: wordCount(revision.bodyMd) })
				.where(eq(scenes.id, entityId));
			if (current) await remapMarkerAnchors(tx, entityId, current.bodyMd, revision.bodyMd);
			await recordRevision(tx, entityType, entityId, revision.bodyMd, 'restore');
		});
		return { ok: true };
	}
	if (entityType === 'note') {
		// Notes restore body-only, like scenes; the title is not revisioned.
		await db.transaction(async (tx) => {
			await tx.update(notes).set({ bodyMd: revision.bodyMd }).where(eq(notes.id, entityId));
			await recordRevision(tx, entityType, entityId, revision.bodyMd, 'restore');
		});
		return { ok: true };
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
	await db.transaction(async (tx) => {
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
	});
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
// entities times `limit` rather than by the whole history. Rows with the same
// timestamp keep the order of `sources` (the order the per-type lists were
// merged in before), then the id, so the listing is stable.
async function recentRevisions(
	db: Database,
	sources: TimelineSource[],
	limit: number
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

// Recent changes across a universe's scenes and entities, for its settings
// page.
export async function universeTimeline(
	db: Database,
	universeId: string,
	limit = 50
): Promise<TimelineRow[]> {
	const entity = (type: EntityType) => {
		const table = entityTable(type);
		return {
			type,
			entities: sql`
				select ${table.id} as entity_id, ${entityNameColumn(table)} as entity_name,
					null::text as story_title, null::text as story_slug
				from ${table} where ${table.universeId} = ${universeId}`
		};
	};
	return recentRevisions(
		db,
		[
			{
				type: 'scene',
				entities: sql`
					select s.id as entity_id, s.title as entity_name,
						st.title as story_title, st.slug as story_slug
					from scenes s join stories st on st.id = s.story_id
					where st.universe_id = ${universeId} and st.deleted_at is null
						and s.deleted_at is null`
			},
			...ENTITY_TYPES.map(entity)
		],
		limit
	);
}

// The footer's total: every revision recorded across the universe. One join
// per entity type, so each counts from the timeline index instead of an OR
// over the whole table.
export async function universeRevisionCount(db: Database, universeId: string): Promise<number> {
	const entityCounts = sql.join(
		ENTITY_TYPES.map((type) => {
			const table = entityTable(type);
			return sql`+ (select count(*) from ${table}
				join revisions r on r.entity_type = ${type} and r.entity_id = ${table.id}
				where ${table.universeId} = ${universeId})`;
		}),
		sql` `
	);
	const result = await db.execute(sql`
		select (
			(select count(*) from scenes s join stories st on st.id = s.story_id
				join revisions r on r.entity_type = 'scene' and r.entity_id = s.id
				where st.universe_id = ${universeId} and st.deleted_at is null)
			${entityCounts}
		)::int as total
	`);
	return (result.rows[0] as { total: number }).total;
}
