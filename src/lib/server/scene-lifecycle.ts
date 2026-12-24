import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import {
	chapters,
	entityMentions,
	notes,
	reviewComments,
	reviewSuggestions,
	reviewThreads,
	revisions,
	sceneMarkers,
	scenes,
	stories
} from './db/schema.ts';
import { deleteRefusedEdits } from './refused-edits.ts';
import { keepTimestamps, keepUpdatedAt, ownedScene } from './scene-access.ts';
import { lockStoryChapters, lockStoryScenes } from './row-locks.ts';
import { storyIsLive } from './universe-scope.ts';
import { BY_WRITER, holdEventOwner, recordActivityEvent } from './activity-events.ts';
import { chapterShown } from './chapter-sql.ts';
import { dropSceneAudio } from './tts/saved-audio.ts';
import type { ChapterRole } from '../chapter-role.ts';

// Scene trash and chapter management. A deleted scene keeps its row (and its
// revisions, markers, and review threads) so restore is instant; only its
// mention rows go, since every panel reads those live. Delete forever removes
// everything the scene owns, mirroring the per-scene slice of story deletion.

async function ownedChapter(db: Database, userId: string, chapterId: string) {
	const [row] = await db
		.select({ id: chapters.id, storyId: chapters.storyId, position: chapters.position })
		.from(chapters)
		.innerJoin(stories, eq(chapters.storyId, stories.id))
		.where(and(eq(chapters.id, chapterId), eq(stories.ownerId, userId), storyIsLive()));
	return row ?? null;
}

/** Owner check by story id, for the create helpers that have no entity to
 * guard through yet. */
async function ownsStory(db: Database, userId: string, storyId: string): Promise<boolean> {
	const [row] = await db
		.select({ id: stories.id })
		.from(stories)
		.where(and(eq(stories.id, storyId), eq(stories.ownerId, userId), storyIsLive()));
	return Boolean(row);
}

/** Appends a chapter to the story, returning its id (null when the story is
 * not the user's). id: one made on a device that worked offline. */
export async function createChapter(
	db: Database,
	userId: string,
	storyId: string,
	id?: string
): Promise<string | null> {
	if (!(await ownsStory(db, userId, storyId))) return null;
	return await db.transaction(async (tx) => {
		// The story row, since a story with no chapters has none to lock: two
		// creates then take turns instead of reading the same maximum.
		await tx.execute(sql`select id from stories where id = ${storyId} for no key update`);
		const [chapter] = await tx
			.insert(chapters)
			.values({
				id,
				storyId,
				position: sql`(select coalesce(max(${chapters.position}), 0) + 1 from ${chapters} where ${chapters.storyId} = ${storyId})`
			})
			.returning({ id: chapters.id });
		return chapter.id;
	});
}

/** Appends a scene, to a chapter when one is given (and belongs to the story)
 * or to the unfiled list otherwise. Returns the new scene id, or null when the
 * story is not the user's or the chapter is not part of it. id: one made on a
 * device that worked offline. */
export async function createScene(
	db: Database,
	userId: string,
	storyId: string,
	chapterId: string | null = null,
	id?: string
): Promise<string | null> {
	if (!(await ownsStory(db, userId, storyId))) return null;
	return await db.transaction(async (tx) => {
		// Before the maximum positions are read, so a split shifting scenes
		// finishes first and the new scene does not share a position with one.
		await lockStoryScenes(tx, storyId);
		if (chapterId) {
			const [chapter] = await tx
				.select({ id: chapters.id })
				.from(chapters)
				.where(and(eq(chapters.id, chapterId), eq(chapters.storyId, storyId)))
				.for('key share');
			if (!chapter) return null;
		}
		const [scene] = await tx
			.insert(scenes)
			.values({
				id,
				storyId,
				chapterId,
				positionInChapter: chapterId
					? sql`(select coalesce(max(${scenes.positionInChapter}), 0) + 1 from ${scenes} where ${scenes.chapterId} = ${chapterId})`
					: null,
				globalPosition: sql`(select coalesce(max(${scenes.globalPosition}), 0) + 1 from ${scenes} where ${scenes.storyId} = ${storyId})`
			})
			.returning({ id: scenes.id });
		return scene.id;
	});
}

/** Moves a scene to the story's trash. Mention rows go at once so panels and
 * the heatmap stop counting it; everything else stays for restore. */
export async function trashScene(db: Database, userId: string, sceneId: string): Promise<boolean> {
	const scene = await ownedScene(db, userId, sceneId);
	if (!scene) return false;
	await db.transaction(async (tx) => {
		await tx
			.update(scenes)
			.set({ deletedAt: sql`now()`, ...keepUpdatedAt() })
			.where(eq(scenes.id, scene.id));
		await recordActivityEvent(tx, {
			...BY_WRITER,
			action: 'trashed',
			itemKind: 'scene',
			itemId: scene.id
		});
		await tx
			.delete(entityMentions)
			.where(and(eq(entityMentions.sourceType, 'scene'), eq(entityMentions.sourceId, scene.id)));
	});
	return true;
}

/** Brings a scene back from the trash, at the end of its chapter (or of the
 * unfiled list when the chapter is gone). The caller queues the mention
 * rebuild; the reconcile sweep is the backstop. */
export async function restoreScene(
	db: Database,
	userId: string,
	sceneId: string
): Promise<boolean> {
	const scene = await ownedScene(db, userId, sceneId, { deleted: true });
	if (!scene) return false;
	return await db.transaction(async (tx) => {
		// Before the maximum positions are read, so a split shifting scenes
		// finishes first and the restored scene does not share a position.
		await lockStoryScenes(tx, scene.storyId);
		const [current] = await tx
			.select({ chapterId: scenes.chapterId, deletedAt: scenes.deletedAt })
			.from(scenes)
			.where(eq(scenes.id, scene.id));
		if (!current?.deletedAt) return false;
		// The chapter may have been deleted while the scene sat in the trash.
		// Key share keeps it from being deleted before the update lands.
		let chapterId = current.chapterId;
		if (chapterId) {
			const [chapter] = await tx
				.select({ id: chapters.id })
				.from(chapters)
				.where(eq(chapters.id, chapterId))
				.for('key share');
			if (!chapter) chapterId = null;
		}
		// Positions are renumbered wholesale on every reorder, so appending past
		// the current maximums is enough to avoid collisions. The trash cleared
		// the scene's mentions without touching its watermark, so the watermark
		// is cleared here: the reconcile sweep then rebuilds them if the queued
		// rebuild is lost.
		await tx
			.update(scenes)
			.set({
				...keepUpdatedAt(),
				mentionsIndexedAt: null,
				deletedAt: null,
				mergedInto: null,
				chapterId,
				positionInChapter: chapterId
					? sql`(select coalesce(max(${scenes.positionInChapter}), 0) + 1 from ${scenes} where ${scenes.chapterId} = ${chapterId} and ${scenes.deletedAt} is null)`
					: null,
				globalPosition: sql`(select coalesce(max(${scenes.globalPosition}), 0) + 1 from ${scenes} where ${scenes.storyId} = ${scene.storyId})`
			})
			.where(eq(scenes.id, scene.id));
		await recordActivityEvent(tx, {
			...BY_WRITER,
			action: 'restored',
			itemKind: 'scene',
			itemId: scene.id
		});
		return true;
	});
}

/** Deletes a trashed scene for good: markers, mentions, revisions, review
 * threads and suggestions, saved audio, then the row. Notes on the scene are detached. */
export async function destroyScene(
	db: Database,
	userId: string,
	sceneId: string
): Promise<boolean> {
	const scene = await ownedScene(db, userId, sceneId, { deleted: true });
	if (!scene) return false;
	return await db.transaction(async (tx) => {
		// The event's share on the owner's row first, as the account purge
		// takes the owner before the story's rows.
		await holdEventOwner(tx, userId);
		// The scene row before its mentions, the order a mention rebuild takes.
		const [held] = await tx
			.select({ deletedAt: scenes.deletedAt })
			.from(scenes)
			.where(eq(scenes.id, scene.id))
			.for('update');
		// Restored, or already gone, while this waited for the row.
		if (!held?.deletedAt) return false;
		// Before the delete, which takes the row and its title.
		await recordActivityEvent(tx, {
			...BY_WRITER,
			action: 'destroyed',
			itemKind: 'scene',
			itemId: scene.id
		});
		// The scene's suggestions before any thread, the order clearReviews
		// takes them in. A first reply on one of them creates its discussion
		// thread, and that insert waits on this lock, so no thread appears
		// unseen while they go.
		await tx
			.select({ id: reviewSuggestions.id })
			.from(reviewSuggestions)
			.where(eq(reviewSuggestions.sceneId, scene.id))
			.orderBy(asc(reviewSuggestions.id))
			.for('update');
		// Threads before suggestions: a suggestion's discussion thread
		// references it.
		const threadRows = await tx
			.select({ id: reviewThreads.id })
			.from(reviewThreads)
			.where(eq(reviewThreads.sceneId, scene.id));
		if (threadRows.length > 0) {
			await tx.delete(reviewComments).where(
				inArray(
					reviewComments.threadId,
					threadRows.map((row) => row.id)
				)
			);
		}
		await tx.delete(reviewThreads).where(eq(reviewThreads.sceneId, scene.id));
		await tx.delete(reviewSuggestions).where(eq(reviewSuggestions.sceneId, scene.id));
		await tx.delete(sceneMarkers).where(eq(sceneMarkers.sceneId, scene.id));
		await tx
			.delete(entityMentions)
			.where(and(eq(entityMentions.sourceType, 'scene'), eq(entityMentions.sourceId, scene.id)));
		await tx
			.delete(revisions)
			.where(and(eq(revisions.entityType, 'scene'), eq(revisions.entityId, scene.id)));
		await deleteRefusedEdits(tx, 'scene', [scene.id]);
		// Notes on the scene are the writer's own words; keep them as story notes.
		await tx.update(notes).set({ sceneId: null }).where(eq(notes.sceneId, scene.id));
		await dropSceneAudio(tx, [scene.id]);
		await tx.delete(scenes).where(eq(scenes.id, scene.id));
		return true;
	});
}

export type TrashedScene = {
	id: string;
	title: string | null;
	wordCount: number;
	deletedAt: Date;
};

/** The story's trash, newest deletion first. */
export async function listTrashedScenes(db: Database, storyId: string): Promise<TrashedScene[]> {
	const rows = await db
		.select({
			id: scenes.id,
			title: scenes.title,
			wordCount: scenes.wordCount,
			deletedAt: scenes.deletedAt
		})
		.from(scenes)
		.where(and(eq(scenes.storyId, storyId), isNotNull(scenes.deletedAt)))
		.orderBy(sql`${scenes.deletedAt} desc`);
	return rows as TrashedScene[];
}

// The label a chapter shows, as the activity log names it; lock takes the row
// for the update that follows.
async function shownLabel(tx: Database, chapterId: string, lock = false): Promise<string | null> {
	const query = tx.select({ title: chapterShown }).from(chapters).where(eq(chapters.id, chapterId));
	const [row] = lock ? await query.for('no key update') : await query;
	return row?.title ?? null;
}

/** Owner-guarded chapter rename. An empty title clears back to "Chapter N". */
export async function renameChapter(
	db: Database,
	userId: string,
	chapterId: string,
	title: string
): Promise<boolean> {
	const chapter = await ownedChapter(db, userId, chapterId);
	if (!chapter) return false;
	await db.transaction(async (tx) => {
		const before = await shownLabel(tx, chapter.id, true);
		await tx
			.update(chapters)
			.set({ title: title.trim() || null })
			.where(eq(chapters.id, chapter.id));
		const after = await shownLabel(tx, chapter.id);
		if (before !== null && after !== null && before !== after) {
			await recordActivityEvent(tx, {
				...BY_WRITER,
				action: 'renamed',
				itemKind: 'chapter',
				itemId: chapter.id,
				previousTitle: before
			});
		}
	});
	return true;
}

/** Owner-guarded role change: a role name sets it, null makes the chapter a
 * regular one again. The chapter keeps its place. */
export async function setChapterRole(
	db: Database,
	userId: string,
	chapterId: string,
	role: ChapterRole | null
): Promise<boolean> {
	const chapter = await ownedChapter(db, userId, chapterId);
	if (!chapter) return false;
	await db.transaction(async (tx) => {
		const before = await shownLabel(tx, chapter.id, true);
		await tx.update(chapters).set({ role }).where(eq(chapters.id, chapter.id));
		const after = await shownLabel(tx, chapter.id);
		// A role shows in the label only on an untitled chapter.
		if (before !== null && after !== null && before !== after) {
			await recordActivityEvent(tx, {
				...BY_WRITER,
				action: 'renamed',
				itemKind: 'chapter',
				itemId: chapter.id,
				previousTitle: before
			});
		}
	});
	return true;
}

// Renumbering is not an edit to the chapter, so it leaves updated_at alone.
function keepChapterUpdatedAt() {
	return { updatedAt: sql`${chapters.updatedAt}` };
}

// Renumber the whole list; stories are small enough that this costs nothing
// and it keeps positions compact.
async function renumberChapters(tx: Database, list: { id: string }[]) {
	for (const [index, row] of list.entries()) {
		await tx
			.update(chapters)
			.set({ position: index + 1, ...keepChapterUpdatedAt() })
			.where(eq(chapters.id, row.id));
	}
}

/** Puts a chapter right after another (first when afterId is null), as a
 * device that worked offline ordered it. A neighbour no longer in the story
 * sends it to the end, and atEnd says so. Null when the chapter is not the
 * user's. */
export async function placeChapter(
	db: Database,
	userId: string,
	chapterId: string,
	afterId: string | null
): Promise<{ atEnd: boolean } | null> {
	const chapter = await ownedChapter(db, userId, chapterId);
	if (!chapter) return null;
	return await db.transaction(async (tx) => {
		// The same locks as moveChapter.
		await tx.execute(sql`select id from stories where id = ${chapter.storyId} for no key update`);
		await lockStoryChapters(tx, chapter.storyId);
		const list = (
			await tx
				.select({ id: chapters.id })
				.from(chapters)
				.where(eq(chapters.storyId, chapter.storyId))
				.orderBy(asc(chapters.position))
		).filter((row) => row.id !== chapter.id);
		const after = afterId === null ? -1 : list.findIndex((row) => row.id === afterId);
		const atEnd = after === -1 && afterId !== null;
		const at = atEnd ? list.length : after + 1;
		list.splice(at, 0, { id: chapter.id });
		await renumberChapters(tx, list);
		await recordActivityEvent(tx, {
			...BY_WRITER,
			action: 'moved',
			itemKind: 'chapter',
			itemId: chapter.id,
			destination: `place ${at + 1} of ${list.length} chapters`
		});
		return { atEnd };
	});
}

/** Swaps a chapter with its neighbour. A no-op at either end of the list. */
export async function moveChapter(
	db: Database,
	userId: string,
	chapterId: string,
	direction: 'up' | 'down'
): Promise<boolean> {
	const chapter = await ownedChapter(db, userId, chapterId);
	if (!chapter) return false;
	await db.transaction(async (tx) => {
		// The list is read under the locks, so a chapter created or deleted
		// meanwhile is counted.
		await tx.execute(sql`select id from stories where id = ${chapter.storyId} for no key update`);
		await lockStoryChapters(tx, chapter.storyId);
		const list = await tx
			.select({ id: chapters.id })
			.from(chapters)
			.where(eq(chapters.storyId, chapter.storyId))
			.orderBy(asc(chapters.position));
		const at = list.findIndex((row) => row.id === chapter.id);
		const to = direction === 'up' ? at - 1 : at + 1;
		if (at < 0 || to < 0 || to >= list.length) return;
		[list[at], list[to]] = [list[to], list[at]];
		await renumberChapters(tx, list);
		// After the renumber, so an untitled chapter is logged by its new number.
		await recordActivityEvent(tx, {
			...BY_WRITER,
			action: 'moved',
			itemKind: 'chapter',
			itemId: chapter.id,
			destination: `place ${to + 1} of ${list.length} chapters`
		});
	});
	return true;
}

/** Deletes a chapter; its scenes (trashed ones included) become unfiled and
 * keep their place in the story order. Remaining chapters renumber. */
export async function deleteChapter(
	db: Database,
	userId: string,
	chapterId: string
): Promise<boolean> {
	const chapter = await ownedChapter(db, userId, chapterId);
	if (!chapter) return false;
	await db.transaction(async (tx) => {
		await lockStoryScenes(tx, chapter.storyId);
		// Before the delete, which takes the row and its title.
		await recordActivityEvent(tx, {
			...BY_WRITER,
			action: 'deleted',
			itemKind: 'chapter',
			itemId: chapter.id
		});
		await tx
			.update(scenes)
			.set({ chapterId: null, positionInChapter: null, ...keepTimestamps() })
			.where(eq(scenes.chapterId, chapter.id));
		await lockStoryChapters(tx, chapter.storyId);
		await tx.delete(chapters).where(eq(chapters.id, chapter.id));
		const rest = await tx
			.select({ id: chapters.id })
			.from(chapters)
			.where(eq(chapters.storyId, chapter.storyId))
			.orderBy(asc(chapters.position));
		await renumberChapters(tx, rest);
	});
	return true;
}
