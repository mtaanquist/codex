import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	chapters,
	characters,
	notes,
	scenes,
	syncDeletions,
	syncOps
} from '../../src/lib/server/db/schema';
import {
	deleteChapter,
	destroyScene,
	renameChapter,
	trashScene
} from '../../src/lib/server/scene-lifecycle';
import { applySceneOrder } from '../../src/lib/server/scene-order';
import { addComment, createThread, deleteComment } from '../../src/lib/server/review';
import {
	purgeSyncRecords,
	readChanges,
	SYNC_KEEP_DAYS,
	type SyncChanges
} from '../../src/lib/server/sync-changes';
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
		'truncate table review_comments, review_threads, review_suggestions, revisions, scenes, chapters, characters, stories, universes, sync_deletions, sync_ops, users cascade'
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

	// The cursor is the xmin of the whole cluster, so a transaction open
	// elsewhere (another test file) can bring a row twice: these check what
	// must come, and the stamp itself for what must not.
	it('sends what changed since the cursor, and does not stamp bookkeeping', async () => {
		const stamp = async () =>
			(await db.select({ x: scenes.syncXid }).from(scenes).where(eq(scenes.id, sceneId)))[0].x;
		const { cursor } = await syncAll(ownerId, null);
		const before = await stamp();
		// The mention watermark is not something the copy holds.
		await db.update(scenes).set({ mentionsIndexedAt: new Date() }).where(eq(scenes.id, sceneId));
		expect(await stamp()).toBe(before);
		// Nor does a renumber that leaves a scene or chapter where it was.
		const chapterStamp = async () =>
			(await db.select({ x: chapters.syncXid }).from(chapters).where(eq(chapters.id, chapterId)))[0]
				.x;
		const chapterBefore = await chapterStamp();
		const order = { chapters: [{ id: chapterId, sceneIds: [sceneId] }], orphanSceneIds: [] };
		expect(await applySceneOrder(db, storyId, order)).toEqual({ ok: true });
		await db.update(chapters).set({ position: 1 }).where(eq(chapters.id, chapterId));
		expect(await stamp()).toBe(before);
		expect(await chapterStamp()).toBe(chapterBefore);

		await renameChapter(db, ownerId, chapterId, 'Renamed');
		const next = await syncAll(ownerId, cursor);
		expect(next.all.flatMap((page) => page.chapters)).toEqual([
			expect.objectContaining({ id: chapterId, title: 'Renamed' })
		]);

		await trashScene(db, ownerId, sceneId);
		expect(await stamp()).not.toBe(before);
		const trashed = await syncAll(ownerId, next.cursor);
		expect(trashed.all[0].scenes.map((row) => [row.id, row.deletedAt !== null])).toEqual([
			[sceneId, true]
		]);
	});

	it('sends a change whose transaction was still open when the last sync read', async () => {
		const { cursor } = await syncAll(ownerId, null);
		const writer = await pool.connect();
		try {
			await writer.query('begin');
			await writer.query(`update scenes set body_md = 'The fox hid.' where id = $1`, [sceneId]);
			// This sync cannot see the change and must not step past it.
			const during = await syncAll(ownerId, cursor);
			expect(during.all.flatMap((page) => page.scenes.map((row) => row.bodyMd))).not.toContain(
				'The fox hid.'
			);
			await writer.query('commit');
			const after = await syncAll(ownerId, during.cursor);
			expect(after.all.flatMap((page) => page.scenes)).toContainEqual(
				expect.objectContaining({ id: sceneId, bodyMd: 'The fox hid.' })
			);
		} finally {
			writer.release();
		}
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

		// Another account using the id (devices choose ids) does not hide the deletion.
		const theirs = await seedStory(db, otherId, { title: 'Theirs too' });
		await seedScene(db, theirs.id, { id: sceneId, bodyMd: 'Same id.' });
		const still = await syncAll(ownerId, cursor);
		expect(still.all.flatMap((page) => page.deleted)).toContainEqual({
			kind: 'scene',
			id: sceneId
		});
		await db.delete(scenes).where(eq(scenes.id, sceneId));

		await seedScene(db, storyId, { id: sceneId, bodyMd: 'Back.' });
		const again = await syncAll(ownerId, cursor);
		expect(again.all.flatMap((page) => page.deleted)).toEqual([{ kind: 'chapter', id: chapterId }]);
		expect(ids(again.all, 'scenes')).toEqual([sceneId]);
	});

	it('sends notes, their changes and their deletion', async () => {
		const [note] = await db
			.insert(notes)
			.values({ ownerId, storyId, title: 'Idea', bodyMd: 'A fox.' })
			.returning();
		await db.insert(notes).values({ ownerId: otherId, bodyMd: 'Not yours.' });
		const { all, cursor } = await syncAll(ownerId, null);
		expect(all.flatMap((page) => page.notes)).toEqual([
			expect.objectContaining({ id: note.id, storyId, title: 'Idea', bodyMd: 'A fox.' })
		]);

		await db.update(notes).set({ bodyMd: 'Two foxes.' }).where(eq(notes.id, note.id));
		const next = await syncAll(ownerId, cursor);
		expect(next.all.flatMap((page) => page.notes)).toEqual([
			expect.objectContaining({ id: note.id, bodyMd: 'Two foxes.' })
		]);

		await db.delete(notes).where(eq(notes.id, note.id));
		const gone = await syncAll(ownerId, next.cursor);
		expect(gone.all.flatMap((page) => page.deleted)).toEqual([{ kind: 'note', id: note.id }]);
	});

	it('does not take another account’s cursor', async () => {
		const { cursor } = await syncAll(ownerId, null);
		const theirs = await readChanges(db, otherId, cursor);
		expect(theirs.reset).toBe(true);
		expect(theirs.scenes.map((row) => row.id)).toEqual([otherSceneId]);
		expect((await readChanges(db, ownerId, 'not a cursor')).reset).toBe(true);
	});

	it('does not take a cursor from another cluster, or one past any transaction id', async () => {
		const { cursor } = await syncAll(ownerId, null);
		const state = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
		const forged = (fields: object) =>
			Buffer.from(JSON.stringify({ ...state, ...fields })).toString('base64url');
		expect((await readChanges(db, ownerId, forged({}))).reset).toBe(false);
		// Restored from a dump into another cluster, whose ids start again.
		expect((await readChanges(db, ownerId, forged({ a: `${ownerId}@1` }))).reset).toBe(true);
		// Restored into a database dropped and created again in the same cluster.
		const [cluster, epoch] = state.a.split('@').slice(1);
		const otherDb = `${cluster.replace(/\.\d+$/, '.1')}`;
		expect(otherDb).not.toBe(cluster);
		expect(
			(await readChanges(db, ownerId, forged({ a: `${ownerId}@${otherDb}@${epoch}` }))).reset
		).toBe(true);
		// Every application of the sync migrations writes an epoch (0167).
		expect(epoch).toMatch(/^[0-9a-f-]{36}$/);
		const tooBig = (2n ** 64n).toString();
		expect((await readChanges(db, ownerId, forged({ since: tooBig }))).reset).toBe(true);
		// From before the database was rolled back: past every transaction here.
		const ahead = '9000000000000000000';
		expect((await readChanges(db, ownerId, forged({ since: ahead }))).reset).toBe(true);
		expect(
			(await readChanges(db, ownerId, forged({ upTo: ahead, kind: 0, after: null }))).reset
		).toBe(true);
	});

	it(`starts again from a cursor older than ${SYNC_KEEP_DAYS} days, whose deletions are gone`, async () => {
		const { cursor } = await syncAll(ownerId, null);
		const state = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
		const aged = (days: number) =>
			Buffer.from(
				JSON.stringify({ ...state, sinceAt: state.sinceAt - days * 86_400_000 })
			).toString('base64url');
		expect((await readChanges(db, ownerId, aged(SYNC_KEEP_DAYS - 2))).reset).toBe(false);
		const old = await readChanges(db, ownerId, aged(SYNC_KEEP_DAYS));
		expect(old.reset).toBe(true);
		expect(old.scenes.map((row) => row.id)).toContain(sceneId);
	});

	it(`purges deletions, and clears op answers, older than ${SYNC_KEEP_DAYS} days`, async () => {
		const longAgo = sql`now() - make_interval(days => ${SYNC_KEEP_DAYS + 1})`;
		await db.insert(syncDeletions).values([
			{ ownerId, kind: 'scene', rowId: crypto.randomUUID(), createdAt: longAgo },
			{ ownerId, kind: 'scene', rowId: crypto.randomUUID() }
		]);
		const answer = { id: 'x', status: 'applied' };
		await db.insert(syncOps).values([
			{ ownerId, opId: crypto.randomUUID(), result: answer, createdAt: longAgo },
			{ ownerId, opId: crypto.randomUUID(), result: answer }
		]);
		// Refused because the story was already deleted for good: its words go.
		const refused = { id: 'y', status: 'refused', body: 'Words of a deleted story.' };
		await db.insert(syncOps).values([
			{ ownerId, opId: crypto.randomUUID(), storyId: crypto.randomUUID(), result: refused },
			{ ownerId, opId: crypto.randomUUID(), storyId, result: refused }
		]);
		expect(await purgeSyncRecords(db)).toBe(3);
		expect(await db.select().from(syncDeletions)).toHaveLength(1);
		// The key rows stay, so neither op can apply twice.
		const ops = await db.select().from(syncOps);
		expect(ops.map((row) => row.result)).toEqual(expect.arrayContaining([answer, null, refused]));
		expect(ops).toHaveLength(3);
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
		const { all } = await syncAll(ownerId, null);
		expect(all.length).toBeGreaterThan(1);
		expect(all.slice(0, -1).every((page) => page.more)).toBe(true);
		const seen = ids(all, 'scenes');
		expect(new Set(seen).size).toBe(seen.length);
		expect(new Set(seen)).toEqual(new Set([sceneId, ...many.map((row) => row.id)]));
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
