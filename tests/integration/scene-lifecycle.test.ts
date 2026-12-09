import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, asc, eq, isNull } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	chapters,
	characters,
	entityMentions,
	notes,
	reviewComments,
	reviewThreads,
	revisions,
	sceneMarkers,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import {
	createChapter,
	createScene,
	deleteChapter,
	destroyScene,
	listTrashedScenes,
	moveChapter,
	renameChapter,
	restoreScene,
	setChapterRole,
	trashScene
} from '../../src/lib/server/scene-lifecycle';
import { rebuildSceneMentions } from '../../src/lib/server/mentions';
import { applySceneOrder } from '../../src/lib/server/scene-order';
import { recordRevision } from '../../src/lib/server/revisions';
import {
	addComment,
	createSuggestion,
	createThread,
	ensureSuggestionThread
} from '../../src/lib/server/review';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let strangerId: string;
let universeId: string;
let storyId: string;
let chapterA: string;
let chapterB: string;
let s1: string;
let s2: string;
let s3: string;

async function liveScenes() {
	return await db
		.select({
			id: scenes.id,
			chapterId: scenes.chapterId,
			globalPosition: scenes.globalPosition
		})
		.from(scenes)
		.where(and(eq(scenes.storyId, storyId), isNull(scenes.deletedAt)))
		.orderBy(asc(scenes.globalPosition));
}

async function mentionRows(sceneId: string) {
	return await db
		.select({ id: entityMentions.id })
		.from(entityMentions)
		.where(and(eq(entityMentions.sourceType, 'scene'), eq(entityMentions.sourceId, sceneId)));
}

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table entity_mentions, scene_markers, revisions, scenes, chapters, characters, stories, universes, users cascade'
	);

	const [owner] = await db
		.insert(users)
		.values({ email: 'life@example.com', displayName: 'L', passwordHash: 'x', role: 'user' })
		.returning();
	ownerId = owner.id;
	const [stranger] = await db
		.insert(users)
		.values({ email: 'life2@example.com', displayName: 'L2', passwordHash: 'x', role: 'user' })
		.returning();
	strangerId = stranger.id;
	const [universe] = await db.insert(universes).values({ ownerId, name: 'Lifeland' }).returning();
	universeId = universe.id;
	const [story] = await db
		.insert(stories)
		.values({ universeId, ownerId, title: 'Cycles' })
		.returning();
	storyId = story.id;
	const [a] = await db.insert(chapters).values({ storyId, position: 1, title: 'One' }).returning();
	const [b] = await db.insert(chapters).values({ storyId, position: 2 }).returning();
	chapterA = a.id;
	chapterB = b.id;
	const rows = await db
		.insert(scenes)
		.values([
			{
				storyId,
				chapterId: chapterA,
				positionInChapter: 1,
				globalPosition: 1,
				title: 'First',
				bodyMd: 'Aldric walks in.'
			},
			{
				storyId,
				chapterId: chapterA,
				positionInChapter: 2,
				globalPosition: 2,
				title: 'Second'
			},
			{ storyId, chapterId: null, globalPosition: 3, title: 'Loose' }
		])
		.returning();
	[s1, s2, s3] = rows.map((row) => row.id);
	await db.insert(characters).values({ universeId, ownerId, name: 'Aldric' });
});

afterAll(async () => {
	await pool.end();
});

describe('trashScene', () => {
	it('hides the scene and drops its mention rows', async () => {
		await rebuildSceneMentions(db, s1);
		expect((await mentionRows(s1)).length).toBeGreaterThan(0);

		expect(await trashScene(db, ownerId, s1)).toBe(true);
		expect((await liveScenes()).map((row) => row.id)).toEqual([s2, s3]);
		expect(await mentionRows(s1)).toHaveLength(0);
		expect((await listTrashedScenes(db, storyId)).map((row) => row.id)).toEqual([s1]);
	});

	it('guards ownership and double deletion', async () => {
		await trashScene(db, ownerId, s1);
		expect(await trashScene(db, strangerId, s2)).toBe(false);
		expect(await trashScene(db, ownerId, s1)).toBe(false);
	});

	it('keeps the scene order valid without the trashed scene', async () => {
		await trashScene(db, ownerId, s1);
		const result = await applySceneOrder(db, storyId, {
			chapters: [
				{ id: chapterA, sceneIds: [s2] },
				{ id: chapterB, sceneIds: [] }
			],
			orphanSceneIds: [s3]
		});
		expect(result.ok).toBe(true);
	});

	it('a rebuild queued before the deletion cannot bring mentions back', async () => {
		await trashScene(db, ownerId, s1);
		const result = await rebuildSceneMentions(db, s1);
		expect(result).toEqual({ ok: true, count: 0 });
		expect(await mentionRows(s1)).toHaveLength(0);
	});
});

describe('restoreScene', () => {
	it('returns the scene to its chapter at the end of the story order', async () => {
		await trashScene(db, ownerId, s1);
		expect(await restoreScene(db, ownerId, s1)).toBe(true);
		const live = await liveScenes();
		expect(live.map((row) => row.id)).toEqual([s2, s3, s1]);
		expect(live[2].chapterId).toBe(chapterA);
		expect(await listTrashedScenes(db, storyId)).toHaveLength(0);
	});

	it('only works from the trash', async () => {
		expect(await restoreScene(db, ownerId, s1)).toBe(false);
	});

	it('lands unfiled when the chapter is gone', async () => {
		await trashScene(db, ownerId, s1);
		await deleteChapter(db, ownerId, chapterA);
		expect(await restoreScene(db, ownerId, s1)).toBe(true);
		const live = await liveScenes();
		expect(live.find((row) => row.id === s1)?.chapterId).toBe(null);
	});
});

describe('destroyScene', () => {
	it('refuses a live scene and a stranger', async () => {
		expect(await destroyScene(db, ownerId, s1)).toBe(false);
		await trashScene(db, ownerId, s1);
		expect(await destroyScene(db, strangerId, s1)).toBe(false);
	});

	it('removes the scene and everything it owns', async () => {
		await trashScene(db, ownerId, s1);
		await db.insert(sceneMarkers).values({ sceneId: s1, ownerId, kind: 'todo' });
		await recordRevision(db, 'scene', s1, 'Aldric walks in.');
		const [note] = await db
			.insert(notes)
			.values({ ownerId, universeId, storyId, sceneId: s1, title: 'Scene note' })
			.returning();

		expect(await destroyScene(db, ownerId, s1)).toBe(true);
		// The note outlives the scene as a plain story note.
		const [kept] = await db.select().from(notes).where(eq(notes.id, note.id));
		expect(kept.sceneId).toBeNull();
		expect(kept.storyId).toBe(storyId);
		expect(await db.select().from(scenes).where(eq(scenes.id, s1))).toHaveLength(0);
		expect(await db.select().from(sceneMarkers).where(eq(sceneMarkers.sceneId, s1))).toHaveLength(
			0
		);
		expect(await db.select().from(revisions).where(eq(revisions.entityId, s1))).toHaveLength(0);
	});
	// A chapter-wide pattern note sits on the chapter's first scene; its edits
	// may be on the others, each discussed in a thread on its own scene.
	it("takes a pass edit's discussion with it, and leaves the note on another scene as it was", async () => {
		await db.update(scenes).set({ bodyMd: 'Kara runs on.' }).where(eq(scenes.id, s2));
		const note = await createThread(db, {
			storyId,
			sceneId: s1,
			anchor: null,
			author: { assistant: true },
			body: 'Pattern note (verbs): plain motion.'
		});
		if (!note.ok) throw new Error(note.reason);
		const edit = await createSuggestion(db, {
			storyId,
			sceneId: s2,
			author: { assistant: true },
			range: { start: 5, end: 9 },
			replacement: 'walks',
			patternThreadId: note.threadId
		});
		if (!edit.ok) throw new Error(edit.reason);
		const discussion = await ensureSuggestionThread(db, {
			storyId,
			suggestionId: edit.suggestionId
		});
		if (!discussion.ok) throw new Error(discussion.reason);
		const said = await addComment(db, {
			storyId,
			threadId: discussion.threadId,
			author: { userId: ownerId },
			body: 'Kara never walks.'
		});
		if (!said.ok) throw new Error(said.reason);
		const commentOf = async () =>
			(await db.select().from(reviewComments).where(eq(reviewComments.id, said.commentId)))[0];

		// The trash keeps it all, so a restore brings the discussion back as it was.
		await trashScene(db, ownerId, s2);
		await restoreScene(db, ownerId, s2);
		expect((await commentOf())?.threadId).toBe(discussion.threadId);

		await trashScene(db, ownerId, s2);
		expect(await destroyScene(db, ownerId, s2)).toBe(true);
		expect(await commentOf()).toBeUndefined();
		expect(
			await db.select().from(reviewThreads).where(eq(reviewThreads.id, discussion.threadId))
		).toHaveLength(0);
		const left = await db
			.select({ body: reviewComments.bodyMd })
			.from(reviewComments)
			.where(eq(reviewComments.threadId, note.threadId));
		expect(left.map((row) => row.body)).toEqual(['Pattern note (verbs): plain motion.']);
	});
});

describe('create', () => {
	// A story of its own with no chapters or scenes yet.
	let createStory: string;
	beforeEach(async () => {
		const [story] = await db
			.insert(stories)
			.values({ universeId, ownerId, title: 'Blank' })
			.returning();
		createStory = story.id;
	});

	it('guards ownership of the story', async () => {
		expect(await createChapter(db, strangerId, createStory)).toBe(null);
		expect(await createScene(db, strangerId, createStory)).toBe(null);
	});

	it('appends a chapter at the end of the list', async () => {
		const first = await createChapter(db, ownerId, createStory);
		const second = await createChapter(db, ownerId, createStory);
		expect(first).not.toBe(null);
		const list = await db
			.select({ id: chapters.id })
			.from(chapters)
			.where(eq(chapters.storyId, createStory))
			.orderBy(asc(chapters.position));
		expect(list.map((row) => row.id)).toEqual([first, second]);
	});

	it('adds a scene to a chapter and to the unfiled list', async () => {
		const chapterId = await createChapter(db, ownerId, createStory);
		const inChapter = await createScene(db, ownerId, createStory, chapterId);
		expect(inChapter).not.toBe(null);
		const [filed] = await db
			.select({ chapterId: scenes.chapterId, positionInChapter: scenes.positionInChapter })
			.from(scenes)
			.where(eq(scenes.id, inChapter!));
		expect(filed.chapterId).toBe(chapterId);
		expect(filed.positionInChapter).not.toBe(null);

		const unfiled = await createScene(db, ownerId, createStory);
		const [orphan] = await db
			.select({ chapterId: scenes.chapterId, positionInChapter: scenes.positionInChapter })
			.from(scenes)
			.where(eq(scenes.id, unfiled!));
		expect(orphan.chapterId).toBe(null);
		expect(orphan.positionInChapter).toBe(null);
	});

	it('rejects a chapter that belongs to another story', async () => {
		const [other] = await db
			.insert(stories)
			.values({ universeId, ownerId, title: 'Other' })
			.returning();
		const [foreign] = await db
			.insert(chapters)
			.values({ storyId: other.id, position: 1 })
			.returning();
		expect(await createScene(db, ownerId, createStory, foreign.id)).toBe(null);
	});
});

describe('chapters', () => {
	it('renames, clears back to the default, and guards ownership', async () => {
		expect(await renameChapter(db, ownerId, chapterB, '  Act Two  ')).toBe(true);
		let [row] = await db.select().from(chapters).where(eq(chapters.id, chapterB));
		expect(row.title).toBe('Act Two');
		expect(await renameChapter(db, strangerId, chapterB, 'Mine')).toBe(false);
		expect(await renameChapter(db, ownerId, chapterB, '')).toBe(true);
		[row] = await db.select().from(chapters).where(eq(chapters.id, chapterB));
		expect(row.title).toBe(null);
	});

	it('sets and clears a role in place, and guards ownership', async () => {
		const order = async () =>
			await db
				.select({ id: chapters.id, role: chapters.role })
				.from(chapters)
				.where(eq(chapters.storyId, storyId))
				.orderBy(asc(chapters.position));
		const before = (await order()).map((row) => row.id);
		expect(await setChapterRole(db, ownerId, chapterB, 'epilogue')).toBe(true);
		expect(await order()).toEqual([
			{ id: chapterA, role: null },
			{ id: chapterB, role: 'epilogue' }
		]);
		expect((await order()).map((row) => row.id)).toEqual(before);
		expect(await setChapterRole(db, strangerId, chapterB, 'prologue')).toBe(false);
		expect(await setChapterRole(db, ownerId, chapterB, null)).toBe(true);
		expect((await order())[1].role).toBeNull();
	});

	it('refuses a role the database does not know', async () => {
		await expect(
			pool.query(`update chapters set role = 'interlude' where id = $1`, [chapterB])
		).rejects.toThrow(/chapters_role_check/);
	});

	it('moves chapters and treats the ends as no-ops', async () => {
		const [c] = await db.insert(chapters).values({ storyId, position: 3, title: 'C' }).returning();
		const order = async () =>
			(
				await db
					.select({ id: chapters.id })
					.from(chapters)
					.where(eq(chapters.storyId, storyId))
					.orderBy(asc(chapters.position))
			).map((row) => row.id);
		expect(await moveChapter(db, ownerId, c.id, 'up')).toBe(true);
		expect(await order()).toEqual([chapterA, c.id, chapterB]);
		expect(await moveChapter(db, ownerId, c.id, 'up')).toBe(true);
		expect(await order()).toEqual([c.id, chapterA, chapterB]);
		expect(await moveChapter(db, ownerId, c.id, 'up')).toBe(true);
		expect(await order()).toEqual([c.id, chapterA, chapterB]);
		expect(await moveChapter(db, ownerId, chapterB, 'down')).toBe(true);
		expect(await order()).toEqual([c.id, chapterA, chapterB]);
	});

	it('deleting a chapter unfiles its scenes and renumbers the rest', async () => {
		const [c] = await db.insert(chapters).values({ storyId, position: 3, title: 'C' }).returning();
		await db
			.update(scenes)
			.set({ chapterId: chapterB, positionInChapter: 1 })
			.where(eq(scenes.id, s2));
		expect(await deleteChapter(db, ownerId, chapterB)).toBe(true);
		const [moved] = await db
			.select({ chapterId: scenes.chapterId, positionInChapter: scenes.positionInChapter })
			.from(scenes)
			.where(eq(scenes.id, s2));
		expect(moved.chapterId).toBe(null);
		expect(moved.positionInChapter).toBe(null);
		const rest = await db
			.select({ id: chapters.id, position: chapters.position })
			.from(chapters)
			.where(eq(chapters.storyId, storyId))
			.orderBy(asc(chapters.position));
		expect(rest).toEqual([
			{ id: chapterA, position: 1 },
			{ id: c.id, position: 2 }
		]);
		expect(await deleteChapter(db, strangerId, c.id)).toBe(false);
	});

	// A chapter summary reads the chapter's title and scenes, not its place in
	// the story; a moved updated_at would make every renumbered chapter's
	// Assistant summary look out of date and cost a call each.
	it('moving or deleting a chapter leaves the others unchanged', async () => {
		const [c] = await db.insert(chapters).values({ storyId, position: 3, title: 'C' }).returning();
		const stamps = async () =>
			Object.fromEntries(
				(
					await db
						.select({ id: chapters.id, at: chapters.updatedAt })
						.from(chapters)
						.where(eq(chapters.storyId, storyId))
				).map((row) => [row.id, row.at.getTime()])
			);
		const before = await stamps();
		await new Promise((resolve) => setTimeout(resolve, 2));
		expect(await moveChapter(db, ownerId, c.id, 'up')).toBe(true);
		expect(await stamps()).toEqual(before);
		expect(await deleteChapter(db, ownerId, chapterA)).toBe(true);
		delete before[chapterA];
		expect(await stamps()).toEqual(before);
	});
});
