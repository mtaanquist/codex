import { and, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { refusedEdits, scenes } from './db/schema.ts';
import { inLiveStory } from './universe-scope.ts';
import type { RefusedEntityFields } from '#lib/entity-snapshot';

// Edits a save refused because the item changed in another window or on
// another device. The editor shows the conflict and holds the writer's text,
// but the writer may leave, so the server keeps what each refused save
// carried. They show in the item's History panel under their own heading,
// where the writer can preview and restore them (refused-edit-restore.ts).
// They never enter revisions, which hold only text the item really had.
// A scene's refused edit is its conflict copy (#2051): it waits in the
// story's "Scenes with two versions" list until the writer picks a version.

export type RefusedEntityType = 'scene' | 'character' | 'place' | 'lore_entry' | 'note';

// How long a refused edit is kept. The writer sees the conflict as it happens;
// this is the safety net for one they left behind.
export const REFUSED_EDIT_DAYS = 90;
// The most kept, and shown in History, for one item, of every kind (a
// conflict, a save into a scene in the trash): past it the oldest go.
export const REFUSED_EDITS_PER_ITEM = 40;
// The most conflict copies one scene keeps waiting for a choice (a stale
// offline replayer could add any number): past it the oldest but the first
// are settled into History, where the count and age limits above apply. The
// first (likely the genuine one) keeps waiting, so a flood cannot prune it unseen.
export const WAITING_COPIES_PER_SCENE = 200;

// A scene's conflict copy the writer has not chosen on yet.
const waiting = () =>
	sql<boolean>`(${refusedEdits.entityType} = 'scene' and ${refusedEdits.saveSource} is null and ${refusedEdits.settledAt} is null)`;

// A copy the writer set aside within the last day: spared by the count prune
// and listed in History whatever the count.
const justDeclined = () =>
	sql<boolean>`(${refusedEdits.declined} and ${refusedEdits.settledAt} > now() - interval '1 day')`;

// When a refused edit came to rest in History, for its order there, its age
// and the count prune: a copy that waited counts from when it was settled, so
// one settled by the cap is kept like a new one.
// The count prune keeps saves into the trash before any conflict copy: such a
// save may be the only copy of its text.
const inHistorySince = () =>
	sql<Date>`coalesce(${refusedEdits.settledAt}, ${refusedEdits.createdAt})`;

export type RefusedEdit = {
	ownerId: string;
	entityType: RefusedEntityType;
	entityId: string;
	bodyMd: string;
	title?: string | null;
	fields?: RefusedEntityFields | null;
	// A scene's text from before it was merged into this one (see partial).
	partial?: boolean;
	// The conflict copy a device already got kept of this save (a parked
	// outbox copy, local-copies kept): while it is there, no second one.
	alreadyKept?: string | null;
};

/**
 * Keeps a refused edit, once: the same one refused again (a retry) adds no row.
 * Returns its id.
 */
export async function recordRefusedEdit(db: Database, edit: RefusedEdit): Promise<string> {
	const title = edit.title ?? null;
	const fields = edit.fields ?? null;
	if (edit.alreadyKept) {
		const [kept] = await db
			.select({ id: refusedEdits.id })
			.from(refusedEdits)
			.where(
				and(
					eq(refusedEdits.id, edit.alreadyKept),
					eq(refusedEdits.entityType, edit.entityType),
					eq(refusedEdits.entityId, edit.entityId)
				)
			);
		if (kept) return kept.id;
	}
	const [same] = await db
		.select({ id: refusedEdits.id })
		.from(refusedEdits)
		.where(
			and(
				eq(refusedEdits.entityType, edit.entityType),
				eq(refusedEdits.entityId, edit.entityId),
				// Not a save into the trash (scene-save.ts), which never waits for a choice.
				isNull(refusedEdits.saveSource),
				sql`${refusedEdits.bodyMd} = ${edit.bodyMd}`,
				sql`${refusedEdits.title} is not distinct from ${title}`,
				sql`${refusedEdits.fields} is not distinct from ${fields === null ? null : JSON.stringify(fields)}::jsonb`
			)
		)
		.limit(1);
	if (same) {
		// Seen again: it counts from now for pruning and sorts as the newest,
		// and waits for a choice again, unless the writer already declined it:
		// then it is back in History from now. A copy in History marked partial
		// by a merge or split takes this save's own answer: it was computed now.
		await db
			.update(refusedEdits)
			.set({
				createdAt: sql`clock_timestamp()`,
				settledAt: sql`case when ${refusedEdits.declined} then clock_timestamp() end`,
				partial: sql`case when ${refusedEdits.settledAt} is null then ${refusedEdits.partial} or ${edit.partial ?? false} else ${edit.partial ?? false} end`
			})
			.where(eq(refusedEdits.id, same.id));
		return same.id;
	}
	const [row] = await db
		.insert(refusedEdits)
		.values({
			ownerId: edit.ownerId,
			entityType: edit.entityType,
			entityId: edit.entityId,
			bodyMd: edit.bodyMd,
			title,
			fields,
			partial: edit.partial ?? false
		})
		.returning({ id: refusedEdits.id });
	await pruneRefusedEdits(db, edit.entityType, edit.entityId);
	return row.id;
}

/**
 * Keeps the item's newest REFUSED_EDITS_PER_ITEM refused edits, besides
 * conflict copies still waiting for the writer's choice, which are never
 * dropped: past WAITING_COPIES_PER_SCENE the oldest but the first stop waiting
 * and join History.
 */
export async function pruneRefusedEdits(
	db: Database,
	entityType: RefusedEntityType,
	entityId: string
): Promise<void> {
	await db.execute(sql`
		delete from refused_edits where id in (
			select id from refused_edits
			where entity_type = ${entityType} and entity_id = ${entityId} and not ${waiting()}
				-- A copy the writer just set aside stays a day at least, whatever the count:
				-- each one is a writer's choice, so they cannot flood it.
				and not ${justDeclined()}
			order by save_source is not null desc, ${inHistorySince()} desc, id desc
			offset ${REFUSED_EDITS_PER_ITEM}
		)
	`);
	await db.execute(sql`
		update refused_edits set settled_at = clock_timestamp() where id in (
			select id from refused_edits
			where entity_type = ${entityType} and entity_id = ${entityId} and ${waiting()}
				and id <> (
					select id from refused_edits
					where entity_type = ${entityType} and entity_id = ${entityId} and ${waiting()}
					order by created_at, id
					limit 1
				)
			order by created_at desc, id desc
			offset ${WAITING_COPIES_PER_SCENE - 1}
		)
	`);
}

// waiting: a scene's conflict copy the writer has not chosen on yet.
export type RefusedEditRow = {
	id: string;
	title: string | null;
	createdAt: Date;
	waiting: boolean;
	// Typed into the scene while it was in the trash, not a conflict.
	inTrash: boolean;
	// Holds only part of the scene: copied from, never kept over it.
	partial: boolean;
};

/** The item's refused edits, newest first, for its History panel: every
 * waiting conflict copy, and the newest REFUSED_EDITS_PER_ITEM of the rest. */
export async function listRefusedEdits(
	db: Database,
	ownerId: string,
	entityType: RefusedEntityType,
	entityId: string
): Promise<RefusedEditRow[]> {
	const item = and(
		eq(refusedEdits.ownerId, ownerId),
		eq(refusedEdits.entityType, entityType),
		eq(refusedEdits.entityId, entityId)
	);
	const newestRested = db
		.select({ id: refusedEdits.id })
		.from(refusedEdits)
		.where(and(item, sql`not ${waiting()}`))
		.orderBy(desc(inHistorySince()), desc(refusedEdits.id))
		.limit(REFUSED_EDITS_PER_ITEM);
	return await db
		.select({
			id: refusedEdits.id,
			title: refusedEdits.title,
			// When it was typed; History orders by when it came to rest there.
			createdAt: refusedEdits.createdAt,
			waiting: waiting(),
			inTrash: sql<boolean>`${refusedEdits.saveSource} is not null`,
			partial: refusedEdits.partial
		})
		.from(refusedEdits)
		// A waiting copy is never cut: it may be the only place its text is. One
		// just set aside is listed as long as the prune spares it.
		.where(and(item, or(waiting(), justDeclined(), inArray(refusedEdits.id, newestRested))))
		.orderBy(desc(inHistorySince()), desc(refusedEdits.id));
}

export type ChangedElsewhereRow = {
	id: string;
	sceneId: string;
	sceneTitle: string | null;
	createdAt: Date;
	partial: boolean;
};

/** The story's scene conflict copies still waiting for the writer's choice,
 * newest first: all of them, so none goes unseen (pruneRefusedEdits caps each scene).
 * shortcut: no list limit, so the bound is the waiting cap per scene times the
 * story's scenes; page it if a story ever holds that many waiting copies. */
export async function listChangedElsewhere(
	db: Database,
	ownerId: string,
	storyId: string
): Promise<ChangedElsewhereRow[]> {
	return await db
		.select({
			id: refusedEdits.id,
			sceneId: scenes.id,
			sceneTitle: scenes.title,
			createdAt: refusedEdits.createdAt,
			partial: refusedEdits.partial
		})
		.from(refusedEdits)
		.innerJoin(scenes, eq(scenes.id, refusedEdits.entityId))
		.where(
			and(
				eq(refusedEdits.ownerId, ownerId),
				eq(refusedEdits.entityType, 'scene'),
				waiting(),
				eq(scenes.storyId, storyId),
				isNull(scenes.deletedAt),
				inLiveStory(scenes.storyId)
			)
		)
		.orderBy(desc(refusedEdits.createdAt), desc(refusedEdits.id));
}

/** A save landed with this text and title (in its transaction, the scene
 * locked): the scene's copies that wait with the same words are no conflict
 * (a save sent twice), so they settle into History. */
export async function settleCopiesOf(
	db: Database,
	sceneId: string,
	bodyMd: string,
	title: string | null
): Promise<void> {
	await db
		.update(refusedEdits)
		.set({ settledAt: sql`clock_timestamp()` })
		.where(
			and(
				eq(refusedEdits.entityId, sceneId),
				waiting(),
				eq(refusedEdits.bodyMd, bodyMd),
				sql`coalesce(${refusedEdits.title}, ${title ?? ''}) = ${title ?? ''}`
			)
		);
}

/**
 * A conflict copy is settled: it leaves the "Scenes with two versions" list
 * and stays in History. declined: the writer chose the scene's text over it,
 * so the same text refused again is not asked about again. False when it is
 * not kept.
 */
export async function settleRefusedEdit(
	db: Database,
	ownerId: string,
	id: string,
	declined = false
): Promise<boolean> {
	const rows = await db
		.update(refusedEdits)
		.set({
			// Set aside now (it was settled before, not declined): it counts from now,
			// so the prune spares it for its day (justDeclined).
			settledAt: declined
				? sql`case when ${refusedEdits.declined} then coalesce(${refusedEdits.settledAt}, clock_timestamp()) else clock_timestamp() end`
				: sql`coalesce(${refusedEdits.settledAt}, clock_timestamp())`,
			...(declined ? { declined: true } : {})
		})
		.where(
			and(
				eq(refusedEdits.id, id),
				eq(refusedEdits.ownerId, ownerId),
				// Conflict copies only: a save into the trash keeps its place in History.
				eq(refusedEdits.entityType, 'scene'),
				isNull(refusedEdits.saveSource)
			)
		)
		.returning({ id: refusedEdits.id });
	return rows.length > 0;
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

/** Scenes merged into toId (fromIds), or toId split: their copies still
 * waiting for a choice wait in toId's list (and every copy of toId is marked partial), so trashing (and later deleting)
 * the merged-away scenes takes none of them. Each holds the text of one part
 * as it was, so they are marked partial: keeping one would replace the whole
 * scene, and the writer is offered to copy from it instead. */
export async function partWaitingCopies(db: Database, fromIds: string[], toId: string) {
	await db
		.update(refusedEdits)
		.set({ entityId: toId, partial: true })
		.where(
			and(
				eq(refusedEdits.entityType, 'scene'),
				inArray(refusedEdits.entityId, [...fromIds, toId]),
				waiting()
			)
		);
	// toId's copies already in History hold its whole text from before too:
	// restored, one would replace the whole scene with a part of it now.
	await db
		.update(refusedEdits)
		.set({ partial: true })
		.where(and(eq(refusedEdits.entityType, 'scene'), eq(refusedEdits.entityId, toId)));
	await pruneRefusedEdits(db, 'scene', toId);
}

/** Drops the refused edits of items that are deleted for good. */
export async function deleteRefusedEdits(db: Database, entityIds: string[]): Promise<void> {
	if (entityIds.length === 0) return;
	await db.delete(refusedEdits).where(inArray(refusedEdits.entityId, entityIds));
}

/** Drops refused edits in History longer than REFUSED_EDIT_DAYS, except copies still waiting. */
export async function purgeRefusedEdits(db: Database): Promise<number> {
	const removed = await db
		.delete(refusedEdits)
		.where(
			and(
				lt(inHistorySince(), sql`now() - make_interval(days => ${REFUSED_EDIT_DAYS})`),
				sql`not ${waiting()}`
			)
		)
		.returning({ id: refusedEdits.id });
	return removed.length;
}
