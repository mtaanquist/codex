import { and, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { refusedEdits, scenes, stories, universes } from './db/schema.ts';
import { remapMarkerAnchors, updateMarkerAnchors } from './markers.ts';
import { labelWithTitle, recordRevision, REPLACED_LABEL } from './revisions.ts';
import { BY_WRITER, recordActivityEvent } from './activity-events.ts';
import { pruneRefusedEdits, recordRefusedEdit, settleCopiesOf } from './refused-edits.ts';
import { builtBeforeRestructure, withTextSinceRestructure } from './scene-restructure.ts';
import { inLiveStory, storyLive } from './universe-scope.ts';
import { supersededSave, withLanded, type SaveOrder } from '#lib/save-order';
import { textHash } from '#lib/text-hash';
import { titleTooLong } from '#lib/record-fields';
import { wordCount } from '#lib/word-count';

export type SceneSave = {
	// Undefined leaves the stored title as it is.
	title?: string | null;
	bodyMd: string;
	// Marker anchors as the editor mapped them; null maps the stored ones
	// through the change.
	anchors: { id: string; anchorStart: number; anchorEnd: number }[] | null;
	// Fingerprints of the text the editor last saw. The save goes through only
	// when the stored text matches one of them; null skips the check.
	baseHashes: string[] | null;
	// The same for the title (the fingerprint of the title, '' for none), so a
	// copy that fell behind a rename elsewhere does not put the old title back.
	// Null or absent skips the check.
	titleHashes?: string[] | null;
	// The writer chose to keep this version over a newer one. The stored text
	// is kept in History first.
	overwrite: boolean;
	// Which editor copy is saving, and which of its saves this is (see
	// save-order). Null for a save that is not an editor's autosave.
	order?: SaveOrder | null;
	// The id of a refused edit being restored, kept already: a scene in the
	// trash, or changed since it was compared, keeps no second copy of it.
	// Refused as partial when a merge or split marked that copy so before the
	// scene's lock was taken.
	alreadyKept?: string;
	// The text of a scene merged into this one, sent by a device that kept it
	// offline: refused, it waits as a copy to take from (refused-edits partial).
	partial?: boolean;
};

export type SceneSaveResult =
	// bodyChanged is false when the stored text already matched, so the caller
	// can skip the mention rebuild. superseded: a later save from the same
	// editor copy landed first, so this older one changed nothing.
	| { ok: true; wordCount: number; bodyChanged: boolean; superseded?: true }
	// keptId: the refused text, kept as the scene's conflict copy (refused-edits);
	// null for alreadyKept text, whose row holds it already.
	// setAside: that copy repeats one the writer set aside; it stays in History.
	| {
			ok: false;
			conflict: { bodyMd: string; title: string | null };
			keptId: string | null;
			setAside?: true;
			// The save was built on the text from before a merge or split: it holds
			// only part of the scene now, so the editor must not offer to keep it.
			partial?: true;
	  }
	// inTrash: the scene, or its story or universe, is in the trash (or the scene
	// was merged away); the save's text was kept as a refused edit.
	| { ok: false; missing: true; inTrash?: true }
	| { ok: false; titleTooLong: true };

function recordRename(tx: Database, sceneId: string, previousTitle: string | null) {
	return recordActivityEvent(tx, {
		...BY_WRITER,
		action: 'renamed',
		itemKind: 'scene',
		itemId: sceneId,
		previousTitle
	});
}

// A save to a scene in the trash, or merged away (a merge bins the scene it
// folds in): the text is kept as a refused edit, so it comes back with the
// scene. Each editor copy keeps one row for the time in the trash, updated
// with its latest text, so a stale tab's autosaves add no rows; all the
// scene's refused edits share one cap (refused-edits.ts). 'live' when the
// scene was restored before the lock was taken, 'gone' when it is deleted for
// good.
async function keepTrashedSave(
	tx: Database,
	sceneId: string,
	save: SceneSave
): Promise<'kept' | 'live' | 'gone'> {
	const [binned] = await tx
		.select({
			ownerId: stories.ownerId,
			bodyMd: scenes.bodyMd,
			title: scenes.title,
			saveSource: scenes.saveSource,
			saveSeq: scenes.saveSeq,
			live: sql<boolean>`${scenes.deletedAt} is null and ${inLiveStory(scenes.storyId)}`,
			// When the scene, or its story or universe, went to the trash.
			trashedAt: sql<string>`greatest(${scenes.deletedAt}, ${stories.deletedAt}, ${universes.deletedAt})::text`
		})
		.from(scenes)
		.innerJoin(stories, eq(scenes.storyId, stories.id))
		.innerJoin(universes, eq(stories.universeId, universes.id))
		.where(eq(scenes.id, sceneId))
		.for('update', { of: scenes });
	if (!binned) return 'gone';
	if (binned.live) return 'live';
	// Older than a save of the same copy the scene took before the trash: the
	// scene holds newer text than it carries.
	if (save.alreadyKept || supersededSave(binned, save.order)) return 'kept';
	const title = save.title === undefined ? null : (save.title ?? '');
	const order = save.order;
	// This spell in the trash's own rows: other refused edits may be pruned
	// or purged on their own clock.
	const thisSpell = and(
		eq(refusedEdits.entityType, 'scene'),
		eq(refusedEdits.entityId, sceneId),
		isNotNull(refusedEdits.saveSource),
		sql`${refusedEdits.createdAt} >= ${binned.trashedAt}::timestamptz`
	);
	// Undone back to the scene's own text: nothing new to keep. A row the
	// copy kept before stays as it was.
	if (binned.bodyMd === save.bodyMd && (save.title === undefined || binned.title === save.title)) {
		return 'kept';
	}
	const [mine] = await tx
		.select({ id: refusedEdits.id, saveSeq: refusedEdits.saveSeq })
		.from(refusedEdits)
		.where(
			order
				? and(thisSpell, eq(refusedEdits.saveSource, order.source))
				: // Not an editor's autosave (a restore, a page from before saves
					// were numbered): the same text is kept once.
					and(
						thisSpell,
						sql`${refusedEdits.bodyMd} = ${save.bodyMd}`,
						sql`${refusedEdits.title} is not distinct from ${title}`
					)
		)
		// A second trash (the scene, then its story) moves the boundary, so
		// more than one row of the copy may match after a restore.
		.orderBy(desc(refusedEdits.saveSeq), desc(refusedEdits.createdAt), desc(refusedEdits.id))
		.limit(1);
	if (mine && !order) return 'kept';
	if (mine && order) {
		// An older save of this copy that arrived late changes nothing.
		if (mine.saveSeq !== null && order.seq <= mine.saveSeq) return 'kept';
		// Its created_at moves too, so it counts as the newest for the prune.
		await tx
			.update(refusedEdits)
			.set({
				bodyMd: save.bodyMd,
				title,
				saveSeq: order.seq,
				createdAt: sql`clock_timestamp()`,
				// Ages from this write, not from a settled_at set before (migration 0161).
				settledAt: null
			})
			.where(eq(refusedEdits.id, mine.id));
	} else {
		await tx.insert(refusedEdits).values({
			ownerId: binned.ownerId,
			entityType: 'scene',
			entityId: sceneId,
			bodyMd: save.bodyMd,
			title,
			// '' for a save without a number, so it still counts as one into the trash.
			saveSource: order?.source ?? '',
			saveSeq: order?.seq ?? null
		});
	}
	await pruneRefusedEdits(tx, 'scene', sceneId);
	return 'kept';
}

// The autosave write for one scene. The check, the update and the revision
// share one transaction under the scene's row lock, so two tabs cannot
// interleave and History always ends on the stored text. The row lock comes
// before recordRevision's advisory lock, the same order split and merge use:
// both lock their scenes first and work on the text as read under the lock.
export async function saveSceneBody(
	db: Database,
	sceneId: string,
	save: SceneSave
): Promise<SceneSaveResult> {
	return await db.transaction(async (tx) => {
		// Checked again under the lock: a merge or trash that held it first
		// may have binned the scene since the caller's ownership check.
		const lockLive = async () => {
			const [row] = await tx
				.select({
					bodyMd: scenes.bodyMd,
					title: scenes.title,
					storyId: scenes.storyId,
					saveSource: scenes.saveSource,
					saveSeq: scenes.saveSeq,
					landedSaves: scenes.landedSaves,
					textsSinceRestructure: scenes.textsSinceRestructure
				})
				.from(scenes)
				.where(and(eq(scenes.id, sceneId), isNull(scenes.deletedAt), inLiveStory(scenes.storyId)))
				.for('update');
			// Read again in a statement of its own: the condition above misses a
			// trash that committed while the lock was awaited (see storyLive).
			return row && (await storyLive(tx, row.storyId)) ? row : undefined;
		};
		let current: Awaited<ReturnType<typeof lockLive>> | undefined = await lockLive();
		if (!current) {
			let trash = await keepTrashedSave(tx, sceneId, save);
			// Restored meanwhile: locked live, it takes the save as usual; trashed again before
			// that lock, it is kept like any other, however often the two alternate (#2631, #2641).
			while (trash === 'live' && !(current = await lockLive())) {
				trash = await keepTrashedSave(tx, sceneId, save);
			}
			if (trash === 'kept')
				return { ok: false as const, missing: true as const, inTrash: true as const };
			if (!current) return { ok: false as const, missing: true as const };
		}
		if (save.alreadyKept) {
			const [copy] = await tx
				.select({ partial: refusedEdits.partial })
				.from(refusedEdits)
				.where(eq(refusedEdits.id, save.alreadyKept));
			if (copy?.partial)
				return {
					ok: false as const,
					conflict: { bodyMd: current.bodyMd, title: current.title },
					keptId: null,
					partial: true as const
				};
		}
		if (supersededSave(current, save.order)) {
			return {
				ok: true as const,
				wordCount: wordCount(current.bodyMd),
				bodyChanged: false,
				superseded: true as const
			};
		}
		const order = save.order;
		const bodyChanged = current.bodyMd !== save.bodyMd;
		const title = save.title === undefined ? current.title : save.title;
		// This save's text and title are the scene's from here on (see savedLanded).
		const landed = order
			? withLanded(current.landedSaves, order, textHash(save.bodyMd), textHash(title ?? ''))
			: null;
		const titleChanged = current.title !== title;
		if (
			(save.baseHashes && bodyChanged && !save.baseHashes.includes(textHash(current.bodyMd))) ||
			// A part of the scene never lands over the whole: it waits as a copy to take from.
			(save.partial && bodyChanged) ||
			(save.titleHashes &&
				titleChanged &&
				!save.titleHashes.includes(textHash(current.title ?? '')))
		) {
			// Kept so nothing typed in that window is lost (see refused-edits).
			const [story] = await tx
				.select({ ownerId: stories.ownerId })
				.from(stories)
				.where(eq(stories.id, current.storyId));
			// Built on a text from before a merge or split: one part of it now.
			const partial =
				save.partial || builtBeforeRestructure(current.textsSinceRestructure, save.baseHashes);
			const keptId = save.alreadyKept
				? null
				: await recordRefusedEdit(tx, {
						ownerId: story.ownerId,
						entityType: 'scene',
						entityId: sceneId,
						bodyMd: save.bodyMd,
						// Only a title the save sent: null when it sent none, '' when it
						// cleared the title.
						title: save.title === undefined ? null : (save.title ?? ''),
						partial
					});
			// The same text as a copy the writer already set aside: it is not asked about again.
			const [kept] = keptId
				? await tx
						.select({ declined: refusedEdits.declined })
						.from(refusedEdits)
						.where(eq(refusedEdits.id, keptId))
				: [];
			return {
				ok: false as const,
				conflict: { bodyMd: current.bodyMd, title: current.title },
				keptId,
				...(kept?.declined ? { setAside: true as const } : {}),
				...(partial ? { partial: true as const } : {})
			};
		}
		// After the conflict check, which keeps the words; a chosen older version is taken as it is.
		if (!save.overwrite && titleTooLong(title, current.title)) {
			return { ok: false as const, titleTooLong: true as const };
		}
		const count = wordCount(save.bodyMd);
		if (bodyChanged || titleChanged) await settleCopiesOf(tx, sceneId, save.bodyMd, title);
		// An idle editor keeps resending the same text. History already ends on
		// it and the anchors have nothing to move through, so only a new title
		// is worth a write.
		if (!bodyChanged) {
			// The order is kept even so: this save may be the one that put the
			// text back, with an older one still on its way. Not through the
			// query builder, which would stamp updated_at, the prose clock.
			if (order && !titleChanged) {
				await tx.execute(sql`
					update scenes set save_source = ${order.source}, save_seq = ${order.seq},
						landed_saves = ${JSON.stringify(landed)}::jsonb
					where id = ${sceneId}
				`);
			}
			if (titleChanged && save.overwrite) {
				await recordRevision(tx, 'scene', sceneId, current.bodyMd, 'checkpoint', {
					label: labelWithTitle(REPLACED_LABEL, current.title)
				});
			}
			if (titleChanged) {
				// Mentions read only the body, so an index that was current stays
				// current; one already behind keeps its pending rebuild. One
				// database-clock reading for every stamp, as $onUpdate uses for
				// every other save (see db-clock.ts).
				await tx.execute(sql`
					update scenes set
						title = ${title},
						save_source = coalesce(${order?.source ?? null}, scenes.save_source),
						save_seq = coalesce(${order?.seq ?? null}::integer, scenes.save_seq),
						landed_saves = coalesce(${landed && JSON.stringify(landed)}::jsonb, scenes.landed_saves),
						updated_at = t.at,
						touched_at = t.at,
						mentions_indexed_at = case
							when scenes.mentions_indexed_at >= scenes.updated_at then t.at
							else scenes.mentions_indexed_at end
					from (select clock_timestamp() as at) as t
					where scenes.id = ${sceneId}
				`);
				await recordRename(tx, sceneId, current.title);
			}
			return { ok: true as const, wordCount: count, bodyChanged: false };
		}
		if (save.overwrite) {
			await recordRevision(tx, 'scene', sceneId, current.bodyMd, 'checkpoint', {
				label: titleChanged ? labelWithTitle(REPLACED_LABEL, current.title) : REPLACED_LABEL
			});
		}
		await tx
			.update(scenes)
			.set({
				title,
				bodyMd: save.bodyMd,
				wordCount: count,
				textsSinceRestructure: withTextSinceRestructure(save.bodyMd),
				...(order && landed
					? { saveSource: order.source, saveSeq: order.seq, landedSaves: landed }
					: {})
			})
			.where(eq(scenes.id, sceneId));
		await recordRevision(tx, 'scene', sceneId, save.bodyMd, 'autosave', {
			before: current.bodyMd
		});
		if (titleChanged) await recordRename(tx, sceneId, current.title);
		// The Write editor sends anchors only for the markers it highlights. Any
		// other anchored marker (one the worker's sweep placed after the editor
		// loaded it detached, one made in another tab, a resolved one) is mapped
		// through the diff, as every marker is for a save without anchors (the
		// review centre's).
		await remapMarkerAnchors(
			tx,
			sceneId,
			current.bodyMd,
			save.bodyMd,
			save.anchors?.map((anchor) => anchor.id)
		);
		if (save.anchors) await updateMarkerAnchors(tx, sceneId, save.anchors, save.bodyMd.length);
		return { ok: true as const, wordCount: count, bodyChanged: true };
	});
}
