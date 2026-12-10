import { and, eq, isNull, sql } from 'drizzle-orm';
import type { ActionFailure } from './action-result.ts';
import type { Database } from './auth.ts';
import { chapters, scenes } from './db/schema.ts';
import { lockStoryScenes } from './row-locks.ts';
import { BY_WRITER, recordActivityEvent } from './activity-events.ts';
import { chapterShown } from './chapter-sql.ts';

export type SceneOrder = {
	chapters: { id: string; sceneIds: string[] }[];
	orphanSceneIds: string[];
};

// The order names every chapter and scene, so a mismatch almost always means
// the page is out of date (a scene added or trashed elsewhere).
const STALE_ORDER = 'The story changed since this page loaded. Reload and try again.';

// The scenes whose place relative to the others changed between two orders:
// everything outside a longest run that kept its relative order. Moving one
// scene from the start to the end names only that scene, though every other
// scene's rank shifts. Scenes missing from `was` count as moved.
export function movedScenes(was: string[], now: string[]): string[] {
	const rank = new Map(was.map((id, i) => [id, i]));
	const ranks = now.map((id) => rank.get(id) ?? -1);
	// Longest strictly increasing run of old ranks (patience sorting), kept as
	// indexes into `now` so the run can be walked back.
	const tails: number[] = [];
	const prev: number[] = new Array(now.length).fill(-1);
	ranks.forEach((r, i) => {
		if (r < 0) return;
		let lo = 0;
		let hi = tails.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (ranks[tails[mid]] < r) lo = mid + 1;
			else hi = mid;
		}
		if (lo > 0) prev[i] = tails[lo - 1];
		tails[lo] = i;
	});
	const kept = new Set<number>();
	for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) kept.add(i);
	return now.filter((_, i) => !kept.has(i));
}

// Applies a full ordering of a story's scenes: every chapter and every scene
// must appear exactly once. Renumbering the whole story keeps the positions
// consistent no matter what moved; stories are small enough that this costs
// nothing.
export async function applySceneOrder(
	db: Database,
	storyId: string,
	order: SceneOrder
): Promise<{ ok: true } | ActionFailure> {
	return await db.transaction(async (tx) => {
		// Read under the lock, so a scene a split adds meanwhile makes the
		// order stale rather than being left out of it.
		await lockStoryScenes(tx, storyId);
		return await applyLocked(tx, storyId, order);
	});
}

async function applyLocked(
	tx: Database,
	storyId: string,
	order: SceneOrder
): Promise<{ ok: true } | ActionFailure> {
	const chapterRows = await tx
		.select({ id: chapters.id })
		.from(chapters)
		.where(eq(chapters.storyId, storyId));
	// Trashed scenes sit outside the order until restored.
	const sceneRows = await tx
		.select({ id: scenes.id, chapterId: scenes.chapterId, globalPosition: scenes.globalPosition })
		.from(scenes)
		.where(and(eq(scenes.storyId, storyId), isNull(scenes.deletedAt)));

	const chapterIds = new Set(chapterRows.map((row) => row.id));
	const orderedChapterIds = new Set(order.chapters.map((chapter) => chapter.id));
	if (
		orderedChapterIds.size !== order.chapters.length ||
		chapterIds.size !== orderedChapterIds.size ||
		[...orderedChapterIds].some((id) => !chapterIds.has(id))
	) {
		return { ok: false, code: 'conflict', reason: STALE_ORDER };
	}

	const sceneIds = new Set(sceneRows.map((row) => row.id));
	const orderedSceneIds = [
		...order.chapters.flatMap((chapter) => chapter.sceneIds),
		...order.orphanSceneIds
	];
	if (
		new Set(orderedSceneIds).size !== orderedSceneIds.length ||
		sceneIds.size !== orderedSceneIds.length ||
		orderedSceneIds.some((id) => !sceneIds.has(id))
	) {
		return { ok: false, code: 'conflict', reason: STALE_ORDER };
	}

	// One UPDATE over unnested arrays instead of a statement per scene.
	const ids: string[] = [];
	const targetChapters: (string | null)[] = [];
	const chapterPositions: (number | null)[] = [];
	const globalPositions: number[] = [];
	let globalPosition = 0;
	for (const chapter of order.chapters) {
		chapter.sceneIds.forEach((sceneId, index) => {
			globalPosition += 1;
			ids.push(sceneId);
			targetChapters.push(chapter.id);
			chapterPositions.push(index + 1);
			globalPositions.push(globalPosition);
		});
	}
	for (const sceneId of order.orphanSceneIds) {
		globalPosition += 1;
		ids.push(sceneId);
		targetChapters.push(null);
		chapterPositions.push(null);
		globalPositions.push(globalPosition);
	}
	if (ids.length > 0) {
		// array[...] constructors, since a bare array parameter binds as a
		// record rather than a Postgres array.
		const column = (values: (string | number | null)[]) =>
			sql.join(
				values.map((value) => sql`${value}`),
				sql`, `
			);
		// Compared by reading order among live scenes, not the stored number:
		// renumbering closes the gap a trashed scene left without changing it.
		const was = [...sceneRows]
			.sort((a, b) => a.globalPosition - b.globalPosition)
			.map((row) => row.id);
		const moved = movedScenes(was, ids);
		// A scene dropped into another chapter was moved too, even when its
		// reading order stays the same.
		const chapterWas = new Map(sceneRows.map((row) => [row.id, row.chapterId]));
		const rechaptered = ids.filter((id, i) => (chapterWas.get(id) ?? null) !== targetChapters[i]);
		// Only what the writer moved counts as a change; the scenes it shifted
		// keep their touched_at.
		const touched = [...new Set([...moved, ...rechaptered])];
		await tx.execute(sql`
			update scenes set
				chapter_id = v.chapter_id,
				position_in_chapter = v.position_in_chapter,
				global_position = v.global_position,
				touched_at = case
					when scenes.id = any(array[${column(touched)}]::uuid[])
					then clock_timestamp() else scenes.touched_at end
			from (
				select
					unnest(array[${column(ids)}]::uuid[]) as id,
					unnest(array[${column(targetChapters)}]::uuid[]) as chapter_id,
					unnest(array[${column(chapterPositions)}]::int[]) as position_in_chapter,
					unnest(array[${column(globalPositions)}]::int[]) as global_position
			) as v
			where scenes.id = v.id
		`);
		// Into the activity log, with the chapter for a scene that changed one.
		const target = new Map(ids.map((id, i) => [id, targetChapters[i]]));
		const rechapteredSet = new Set(rechaptered);
		const labels = new Map(
			(
				await tx
					.select({ id: chapters.id, title: chapterShown })
					.from(chapters)
					.where(eq(chapters.storyId, storyId))
			).map((row) => [row.id, row.title])
		);
		const place = new Map(ids.map((id, i) => [id, chapterPositions[i]]));
		order.orphanSceneIds.forEach((id, i) => place.set(id, i + 1));
		for (const id of touched) {
			const chapterId = target.get(id) ?? null;
			const where = chapterId ? (labels.get(chapterId) ?? null) : 'Unfiled scenes';
			// A scene put in another chapter names it; one moved within its
			// chapter names its new place there.
			const destination = rechapteredSet.has(id)
				? where
				: where && place.get(id)
					? `place ${place.get(id)} in ${where}`
					: null;
			await recordActivityEvent(tx, {
				...BY_WRITER,
				action: 'moved',
				itemKind: 'scene',
				itemId: id,
				destination
			});
		}
	}
	return { ok: true };
}
