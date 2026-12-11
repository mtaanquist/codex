import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { scenes, stories } from './db/schema.ts';
import { remapMarkerAnchors, updateMarkerAnchors } from './markers.ts';
import { labelWithTitle, recordRevision, REPLACED_LABEL } from './revisions.ts';
import { BY_WRITER, recordActivityEvent } from './activity-events.ts';
import { recordRefusedEdit } from './refused-edits.ts';
import { inLiveStory } from './universe-scope.ts';
import { supersededSave, type SaveOrder } from '#lib/save-order';
import { textHash } from '#lib/text-hash';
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
};

export type SceneSaveResult =
	// bodyChanged is false when the stored text already matched, so the caller
	// can skip the mention rebuild. superseded: a later save from the same
	// editor copy landed first, so this older one changed nothing.
	| { ok: true; wordCount: number; bodyChanged: boolean; superseded?: true }
	| { ok: false; conflict: { bodyMd: string; title: string | null } }
	// inTrash: the scene is in the trash (or merged away); the save's text was
	// kept as a refused edit.
	| { ok: false; missing: true; inTrash?: true };

function recordRename(tx: Database, sceneId: string, previousTitle: string | null) {
	return recordActivityEvent(tx, {
		...BY_WRITER,
		action: 'renamed',
		itemKind: 'scene',
		itemId: sceneId,
		previousTitle
	});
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
		const [current] = await tx
			.select({
				bodyMd: scenes.bodyMd,
				title: scenes.title,
				storyId: scenes.storyId,
				saveSource: scenes.saveSource,
				saveSeq: scenes.saveSeq
			})
			.from(scenes)
			// Checked again under the lock: a merge or trash that held it first
			// may have binned the scene since the caller's ownership check.
			.where(and(eq(scenes.id, sceneId), isNull(scenes.deletedAt), inLiveStory(scenes.storyId)))
			.for('update');
		if (!current) {
			// In the trash, or merged away (a merge bins the scene it folds in):
			// the text is kept as a refused edit, so it comes back with the scene.
			const [binned] = await tx
				.select({ ownerId: stories.ownerId, bodyMd: scenes.bodyMd, title: scenes.title })
				.from(scenes)
				.innerJoin(stories, eq(scenes.storyId, stories.id))
				.where(eq(scenes.id, sceneId));
			if (!binned) return { ok: false as const, missing: true as const };
			if (
				binned.bodyMd !== save.bodyMd ||
				(save.title !== undefined && binned.title !== save.title)
			) {
				await recordRefusedEdit(tx, {
					ownerId: binned.ownerId,
					entityType: 'scene',
					entityId: sceneId,
					bodyMd: save.bodyMd,
					title: save.title === undefined ? null : (save.title ?? '')
				});
			}
			return { ok: false as const, missing: true as const, inTrash: true as const };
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
		const titleChanged = current.title !== title;
		if (
			(save.baseHashes && bodyChanged && !save.baseHashes.includes(textHash(current.bodyMd))) ||
			(save.titleHashes &&
				titleChanged &&
				!save.titleHashes.includes(textHash(current.title ?? '')))
		) {
			// Kept so nothing typed in that window is lost (see refused-edits).
			const [story] = await tx
				.select({ ownerId: stories.ownerId })
				.from(stories)
				.where(eq(stories.id, current.storyId));
			await recordRefusedEdit(tx, {
				ownerId: story.ownerId,
				entityType: 'scene',
				entityId: sceneId,
				bodyMd: save.bodyMd,
				// Only a title the save sent: null when it sent none, '' when it
				// cleared the title.
				title: save.title === undefined ? null : (save.title ?? '')
			});
			return {
				ok: false as const,
				conflict: { bodyMd: current.bodyMd, title: current.title }
			};
		}
		const count = wordCount(save.bodyMd);
		// An idle editor keeps resending the same text. History already ends on
		// it and the anchors have nothing to move through, so only a new title
		// is worth a write.
		if (!bodyChanged) {
			// The order is kept even so: this save may be the one that put the
			// text back, with an older one still on its way. Not through the
			// query builder, which would stamp updated_at, the prose clock.
			if (order && !titleChanged) {
				await tx.execute(sql`
					update scenes set save_source = ${order.source}, save_seq = ${order.seq}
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
				...(order ? { saveSource: order.source, saveSeq: order.seq } : {})
			})
			.where(eq(scenes.id, sceneId));
		await recordRevision(tx, 'scene', sceneId, save.bodyMd);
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
