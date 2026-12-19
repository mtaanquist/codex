import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { chapters, characters, scenes } from '../../src/lib/server/db/schema';
import {
	deleteChapter,
	destroyScene,
	renameChapter,
	trashScene
} from '../../src/lib/server/scene-lifecycle';
import { addComment, createThread, deleteComment } from '../../src/lib/server/review';
import { readChanges, type SyncChanges } from '../../src/lib/server/sync-changes';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { seedScene, seedStory, seedUser } from './seed';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let otherId: string;
let storyId: string;
let universeId: string;
let chapterId: string;
let sceneId: string;
let otherSceneId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table review_comments, review_threads, review_suggestions, revisions, scenes, chapters, characters, stories, universes, sync_deletions, users cascade'
	);
	ownerId = (await seedUser(db)).id;
	otherId = (await seedUser(db)).id;
	const story = await seedStory(db, ownerId, { title: 'Mine' });
	storyId = story.id;
	universeId = story.universeId;
	[{ id: chapterId }] = await db
		.insert(chapters)
		.values({ storyId, position: 1, title: 'One' })
		.returning();
	sceneId = (
		await seedScene(db, storyId, {
			chapterId,
			positionInChapter: 1,
			bodyMd: 'The fox ran.'
		})
	).id;
	await db.insert(characters).values({ universeId, ownerId, name: 'Fox', aliases: ['Reynard'] });
	const other = await seedStory(db, otherId, { title: 'Theirs' });
	otherSceneId = (await seedScene(db, other.id, { bodyMd: 'Not yours.' })).id;
});

afterAll(async () => {
	await pool.end();
});

// Every page of one sync, merged; the cursor to start the next sync from.
async function syncAll(
	owner: string,
	cursor: string | null
): Promise<{ all: SyncChanges[]; cursor: string }> {
	const all: SyncChanges[] = [];
	for (;;) {
		const page = await readChanges(db, owner, cursor);
		all.push(page);
		cursor = page.cursor;
		if (!page.more) return { all, cursor };
	}
}
const ids = (pages: SyncChanges[], key: 'scenes' | 'chapters' | 'stories') =>
	pages.flatMap((page) => page[key].map((row) => row.id));

describe('changes endpoint', () => {
	it('fills from nothing with the account’s own rows only', async () => {
		const { all } = await syncAll(ownerId, null);
		const [page] = all;
		expect(page.reset).toBe(false);
		expect(ids(all, 'stories')).toEqual([storyId]);
		expect(ids(all, 'chapters')).toEqual([chapterId]);
		expect(ids(all, 'scenes')).toEqual([sceneId]);
		expect(page.scenes[0].bodyMd).toBe('The fox ran.');
		expect(page.characters.map((row) => row.aliases)).toEqual([['Reynard']]);
		expect(JSON.stringify(all)).not.toContain(otherSceneId);
		expect(page.deleted).toEqual([]);
	});

	it('sends only what changed since the cursor, and not bookkeeping', async () => {
		const { cursor } = await syncAll(ownerId, null);
		const quiet = await syncAll(ownerId, cursor);
		expect(ids(quiet.all, 'scenes')).toEqual([]);
		expect(ids(quiet.all, 'stories')).toEqual([]);

		// The mention watermark is not something the copy holds.
		await db.update(scenes).set({ mentionsIndexedAt: new Date() }).where(eq(scenes.id, sceneId));
		await renameChapter(db, ownerId, chapterId, 'Renamed');
		const next = await syncAll(ownerId, quiet.cursor);
		expect(ids(next.all, 'chapters')).toEqual([chapterId]);
		expect(next.all[0].chapters[0].title).toBe('Renamed');
		expect(ids(next.all, 'scenes')).toEqual([]);

		await trashScene(db, ownerId, sceneId);
		const trashed = await syncAll(ownerId, next.cursor);
		expect(trashed.all[0].scenes.map((row) => [row.id, row.deletedAt !== null])).toEqual([
			[sceneId, true]
		]);
	});

	it('lists rows deleted for good, and not a scene whose id is in use again', async () => {
		const { cursor } = await syncAll(ownerId, null);
		await trashScene(db, ownerId, sceneId);
		await destroyScene(db, ownerId, sceneId);
		await deleteChapter(db, ownerId, chapterId);
		const next = await syncAll(ownerId, cursor);
		expect(next.all.flatMap((page) => page.deleted)).toEqual(
			expect.arrayContaining([
				{ kind: 'scene', id: sceneId },
				{ kind: 'chapter', id: chapterId }
			])
		);

		await seedScene(db, storyId, { id: sceneId, bodyMd: 'Back.' });
		const again = await syncAll(ownerId, cursor);
		expect(again.all.flatMap((page) => page.deleted)).toEqual([{ kind: 'chapter', id: chapterId }]);
		expect(ids(again.all, 'scenes')).toEqual([sceneId]);
	});

	it('does not take another account’s cursor', async () => {
		const { cursor } = await syncAll(ownerId, null);
		const theirs = await readChanges(db, otherId, cursor);
		expect(theirs.reset).toBe(true);
		expect(theirs.scenes.map((row) => row.id)).toEqual([otherSceneId]);
		expect((await readChanges(db, ownerId, 'not a cursor')).reset).toBe(true);
	});

	it('pages a large fill without losing or repeating rows', async () => {
		const many = await db
			.insert(scenes)
			.values(
				Array.from({ length: 650 }, (_, i) => ({
					storyId,
					globalPosition: i + 2,
					bodyMd: `Scene ${i}`
				}))
			)
			.returning({ id: scenes.id });
		const { all, cursor } = await syncAll(ownerId, null);
		expect(all.length).toBeGreaterThan(1);
		expect(all.slice(0, -1).every((page) => page.more)).toBe(true);
		const seen = ids(all, 'scenes');
		expect(new Set(seen).size).toBe(seen.length);
		expect(new Set(seen)).toEqual(new Set([sceneId, ...many.map((row) => row.id)]));
		expect(ids((await syncAll(ownerId, cursor)).all, 'scenes')).toEqual([]);
	});

	it('sends a scene’s review notes again when a note or the text changes', async () => {
		const { cursor } = await syncAll(ownerId, null);
		const created = await createThread(db, {
			storyId,
			sceneId,
			anchor: { start: 4, end: 7 },
			author: { userId: ownerId },
			body: 'Which fox?'
		});
		if (!created.ok) throw new Error(created.reason);
		const first = await syncAll(ownerId, cursor);
		const [review] = first.all[0].reviews;
		expect(review.sceneId).toBe(sceneId);
		expect(review.threads[0].anchor).toEqual({ start: 4, end: 7 });

		const reply = await addComment(db, {
			storyId,
			threadId: created.threadId,
			author: { userId: ownerId },
			body: 'The red one.'
		});
		if (!reply.ok) throw new Error(reply.reason);
		const second = await syncAll(ownerId, first.cursor);
		expect(second.all[0].reviews[0].threads[0].comments).toHaveLength(2);

		await deleteComment(db, { userId: ownerId }, storyId, reply.commentId);
		const third = await syncAll(ownerId, second.cursor);
		expect(third.all[0].reviews[0].threads[0].comments).toHaveLength(1);

		await db.update(scenes).set({ bodyMd: 'A fox ran.' }).where(eq(scenes.id, sceneId));
		const fourth = await syncAll(ownerId, third.cursor);
		expect(fourth.all[0].reviews[0].threads[0].anchor).toEqual({ start: 2, end: 5 });
	});
});
