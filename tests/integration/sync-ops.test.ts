import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { isHttpError } from '@sveltejs/kit';
import type pg from 'pg';
import {
	chapters,
	reviewComments,
	reviewThreads,
	refusedEdits,
	reviewSuggestions,
	scenes,
	stories,
	syncOps,
	users
} from '../../src/lib/server/db/schema';
import { purgeSyncRecords, SYNC_KEEP_DAYS } from '../../src/lib/server/sync-changes';
import type { Database } from '../../src/lib/server/auth';
import { deleteChapter, destroyScene, trashScene } from '../../src/lib/server/scene-lifecycle';
import {
	createSuggestion,
	createThread,
	decideSuggestion,
	suggestionStamp
} from '../../src/lib/server/review';
import { purgeStory } from '../../src/lib/server/story-delete';
import { textHash } from '../../src/lib/text-hash';
import { saveSceneBody } from '../../src/lib/server/scene-save';
import { mergeScenes } from '../../src/lib/server/scene-split-merge';
import { getHistoryEntry } from '../../src/lib/server/refused-edit-restore';
import { SAVE_PROTOCOL_HEADER, saveProtocolHeaders } from '../../src/lib/save-protocol';
import { ensureTestDatabase } from './test-db';
import { seedScene, seedStory, seedUser } from './seed';

// The route runs against the test database; queueing and email are stubbed.
vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});
vi.mock('#lib/server/jobs', async (importOriginal) => ({
	...(await importOriginal<object>()),
	queueSceneMentions: vi.fn(async () => {})
}));
vi.mock('#lib/server/notify', async (importOriginal) => ({
	...(await importOriginal<object>()),
	notifyThreadReviewers: vi.fn(async () => {}),
	notifySuggestionDiscussion: vi.fn(async () => {})
}));
vi.mock('#lib/server/write-guard', () => ({ rateLimitWrites: () => {} }));
// Arms the next trash to throw, to see what a failing op does to the batch.
// refuseCreate: the next scene create finds its chapter gone, as when it is
// deleted between the op's check and the insert. refusePlace: the next chapter
// move finds its chapter gone, deleted between the op's check and the move.
const failNext = vi.hoisted(() => ({
	error: null as unknown,
	refuseCreate: false,
	refusePlace: false
}));
vi.mock('../../src/lib/server/scene-lifecycle', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../src/lib/server/scene-lifecycle')>();
	return {
		...actual,
		trashScene: async (...args: Parameters<typeof actual.trashScene>) => {
			const error = failNext.error;
			failNext.error = null;
			if (error) throw error;
			return await actual.trashScene(...args);
		},
		createScene: async (...args: Parameters<typeof actual.createScene>) => {
			const refuse = failNext.refuseCreate;
			failNext.refuseCreate = false;
			return refuse ? null : await actual.createScene(...args);
		},
		placeChapter: async (...args: Parameters<typeof actual.placeChapter>) => {
			const refuse = failNext.refusePlace;
			failNext.refusePlace = false;
			return refuse ? null : await actual.placeChapter(...args);
		}
	};
});

const { db, pool } = (await import('#lib/server/db')) as unknown as { db: Database; pool: pg.Pool };
const { notifySuggestionDiscussion, notifyThreadReviewers } = await import('#lib/server/notify');
const { POST } = await import('../../src/routes/api/sync/ops/+server');

let writer: { id: string };
let otherId: string;
let storyId: string;
let chapterId: string;
let s1: string;
let s2: string;

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table review_comments, review_threads, review_suggestions, revisions, scenes, chapters, stories, universes, sync_ops, sync_deletions, activity_events, users cascade'
	);
	const user = await seedUser(db, { displayName: 'Wren' });
	writer = { id: user.id };
	otherId = (await seedUser(db)).id;
	storyId = (await seedStory(db, writer.id, { title: 'Mine' })).id;
	[{ id: chapterId }] = await db
		.insert(chapters)
		.values({ storyId, position: 1, title: 'One' })
		.returning();
	s1 = (
		await seedScene(db, storyId, {
			chapterId,
			positionInChapter: 1,
			globalPosition: 1,
			bodyMd: 'The quick fox.'
		})
	).id;
	s2 = (await seedScene(db, storyId, { chapterId, positionInChapter: 2, globalPosition: 2 })).id;
});

afterAll(async () => {
	await pool.end();
});

type Result = { id: string; status: string; message?: string; [key: string]: unknown };

async function send(
	ops: unknown[],
	headers: Record<string, string> = saveProtocolHeaders,
	account?: string
) {
	const event = {
		locals: { user: writer },
		request: new Request('http://localhost/api/sync/ops', {
			method: 'POST',
			headers,
			body: JSON.stringify({ ops, account })
		})
	};
	try {
		const response = (await POST(event as never)) as Response;
		return {
			status: response.status,
			results: ((await response.json()) as { results?: Result[] }).results ?? []
		};
	} catch (err) {
		if (isHttpError(err)) return { status: err.status, results: [] };
		throw err;
	}
}
const op = (type: string, fields: Record<string, unknown>) => ({
	id: crypto.randomUUID(),
	type,
	storyId,
	...fields
});
const liveOrder = async () =>
	(
		await db
			.select({ id: scenes.id, chapterId: scenes.chapterId })
			.from(scenes)
			.where(and(eq(scenes.storyId, storyId), isNull(scenes.deletedAt)))
			.orderBy(asc(scenes.globalPosition))
	).map((row) => [row.id, row.chapterId]);

describe('sync ops: requests', () => {
	it('refuses a page of another save protocol, and a change it does not know', async () => {
		const reply = op('scene.trash', { sceneId: s1 });
		expect((await send([reply], { [SAVE_PROTOCOL_HEADER]: '0' })).status).toBe(412);
		expect((await send([{ ...reply, type: 'scene.destroy' }])).status).toBe(400);
		expect((await send([{ ...reply, sceneId: 'not-an-id' }])).status).toBe(400);
		// MCP and scripts send none.
		expect((await send([reply], {})).status).toBe(200);
		const thread = crypto.randomUUID();
		expect(
			(await send([op('thread.reply', { threadId: thread, body: 'x'.repeat(5001) })])).status
		).toBe(400);
		const suggestionId = crypto.randomUUID();
		expect((await send([op('suggestion.accept', { suggestionId, stamp: '' })])).status).toBe(400);
	});

	it('leaves alone the changes another account queued on the device', async () => {
		const trash = op('scene.trash', { sceneId: s1 });
		expect((await send([trash], saveProtocolHeaders, otherId)).status).toBe(409);
		expect(await liveOrder()).toContainEqual([s1, chapterId]);
		expect((await send([trash], saveProtocolHeaders, writer.id)).status).toBe(200);
		// An empty send only asks whose session it is (sign-out checks it first).
		expect((await send([], saveProtocolHeaders, otherId)).status).toBe(409);
		// Even from an outdated page.
		expect((await send([], { [SAVE_PROTOCOL_HEADER]: '0' }, otherId)).status).toBe(409);
		expect((await send([], saveProtocolHeaders, writer.id)).status).toBe(200);
	});
});

describe('sync ops: order and retries', () => {
	it('applies in order, so a scene can go into a chapter made just before', async () => {
		const newChapter = crypto.randomUUID();
		const newScene = crypto.randomUUID();
		const { results } = await send([
			op('chapter.create', { chapterId: newChapter, title: 'Two' }),
			op('scene.create', { sceneId: newScene, chapterId: newChapter })
		]);
		expect(results.map((r) => r.status)).toEqual(['applied', 'applied']);
		const [scene] = await db.select().from(scenes).where(eq(scenes.id, newScene));
		expect(scene.chapterId).toBe(newChapter);
		const [chapter] = await db.select().from(chapters).where(eq(chapters.id, newChapter));
		expect(chapter.title).toBe('Two');
	});

	it('applies an op sent again only once, and answers it the same', async () => {
		const created = await createThread(db, {
			storyId,
			sceneId: s1,
			anchor: null,
			author: { userId: writer.id },
			body: 'Note'
		});
		if (!created.ok) throw new Error(created.reason);
		const reply = op('thread.reply', { threadId: created.threadId, body: 'Offline answer' });
		await db.update(users).set({ penName: 'A. Vane' }).where(eq(users.id, writer.id));
		const first = await send([reply]);
		const again = await send([reply]);
		expect(again.results).toEqual(first.results);
		expect(vi.mocked(notifyThreadReviewers).mock.lastCall?.[2].title).toMatch(/^A\. Vane replied/);
		const comments = await db
			.select()
			.from(reviewComments)
			.where(eq(reviewComments.threadId, created.threadId));
		expect(comments.map((c) => c.bodyMd)).toEqual(['Note', 'Offline answer']);
	});

	it(`still applies an op only once after its answer is cleared at ${SYNC_KEEP_DAYS} days`, async () => {
		const created = await createThread(db, {
			storyId,
			sceneId: s1,
			anchor: null,
			author: { userId: writer.id },
			body: 'Note'
		});
		if (!created.ok) throw new Error(created.reason);
		const reply = op('thread.reply', { threadId: created.threadId, body: 'Offline answer' });
		await send([reply]);
		await db
			.update(syncOps)
			.set({ createdAt: sql`now() - make_interval(days => ${SYNC_KEEP_DAYS + 1})` });
		expect(await purgeSyncRecords(db)).toBe(1);
		const [kept] = await db.select().from(syncOps).where(eq(syncOps.opId, reply.id));
		expect(kept.result).toBeNull();
		const again = await send([reply]);
		expect(again.results).toEqual([{ id: reply.id, status: 'applied' }]);
		const comments = await db
			.select()
			.from(reviewComments)
			.where(eq(reviewComments.threadId, created.threadId));
		expect(comments.map((c) => c.bodyMd)).toEqual(['Note', 'Offline answer']);
	});

	it('keeps an old answer that gives back the writer’s words', async () => {
		const created = await createThread(db, {
			storyId,
			sceneId: s1,
			anchor: null,
			author: { userId: writer.id },
			body: 'Note'
		});
		if (!created.ok) throw new Error(created.reason);
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, storyId));
		const body = 'A reply to a story in the trash.';
		const reply = op('thread.reply', { threadId: created.threadId, body });
		const first = await send([reply]);
		expect(first.results[0]).toMatchObject({ status: 'refused', body });
		await db
			.update(syncOps)
			.set({ createdAt: sql`now() - make_interval(days => ${SYNC_KEEP_DAYS + 1})` });
		expect(await purgeSyncRecords(db)).toBe(0);
		expect((await send([reply])).results).toEqual(first.results);
		// Deleted for good, the story takes the answers (and their words) with it.
		expect(await purgeStory(db, storyId)).toBe(true);
		expect(await db.select().from(syncOps)).toEqual([]);
	});
});

describe('sync ops: whose rows', () => {
	it('refuses another account’s story, and a device id another account uses', async () => {
		const theirs = await seedStory(db, otherId);
		const theirScene = await seedScene(db, theirs.id, { bodyMd: 'Theirs.' });
		const { results } = await send([
			{ ...op('scene.trash', { sceneId: theirScene.id }), storyId: theirs.id },
			op('scene.create', { sceneId: theirScene.id, chapterId: null }),
			op('scene.keep', { sceneId: theirScene.id, chapterId: null }),
			op('scene.trash', { sceneId: theirScene.id })
		]);
		expect(results.map((r) => r.status)).toEqual(['refused', 'refused', 'refused', 'refused']);
		const [row] = await db.select().from(scenes).where(eq(scenes.id, theirScene.id));
		expect(row).toMatchObject({ storyId: theirs.id, deletedAt: null, bodyMd: 'Theirs.' });
	});

	it('refuses changes to a story in the trash', async () => {
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, storyId));
		const { results } = await send([op('scene.trash', { sceneId: s1 })]);
		expect(results[0].status).toBe('refused');
		expect(results[0].message).toContain('in the trash');
	});
});

describe('sync ops: when the server moved on', () => {
	it('brings back a scene edited offline but trashed elsewhere', async () => {
		await trashScene(db, writer.id, s1);
		const { results } = await send([op('scene.keep', { sceneId: s1, chapterId })]);
		expect(results[0].status).toBe('changed');
		const [row] = await db.select().from(scenes).where(eq(scenes.id, s1));
		expect(row.deletedAt).toBeNull();
		expect(row.bodyMd).toBe('The quick fox.');
	});

	it('sends a scene merged elsewhere to the merged scene, which keeps its text as a part', async () => {
		await saveSceneBody(db, s2, {
			bodyMd: 'The lazy dog.',
			anchors: null,
			baseHashes: null,
			overwrite: false
		});
		expect(await mergeScenes(db, writer.id, storyId, [s1, s2])).toMatchObject({ ok: true });
		const { results } = await send([op('scene.keep', { sceneId: s2, chapterId })]);
		expect(results[0]).toMatchObject({ status: 'changed', mergedInto: s1 });
		// Not brought back beside the merged scene.
		const [away] = await db.select().from(scenes).where(eq(scenes.id, s2));
		expect(away.deletedAt).not.toBeNull();
		// Its offline text, sent there as the device does, waits as a partial copy.
		const saved = await saveSceneBody(db, s1, {
			bodyMd: 'The lazy dog, offline.',
			anchors: null,
			baseHashes: [textHash('The lazy dog.')],
			overwrite: false,
			partial: true
		});
		expect(saved).toMatchObject({ ok: false, keptId: expect.any(String) });
		const [copy] = await db
			.select()
			.from(refusedEdits)
			.where(eq(refusedEdits.id, (saved as { keptId: string }).keptId));
		expect(copy).toMatchObject({ entityId: s1, partial: true, settledAt: null });
		// Its History preview offers no restore over the scene.
		expect(await getHistoryEntry(db, writer.id, copy.id, 'scene', s1)).toMatchObject({
			partial: true
		});
	});

	it('keeps a part as a copy even when built on the text the merged scene holds', async () => {
		// The merge target was empty: the merged scene holds the part's text as it was.
		const saved = await saveSceneBody(db, s1, {
			bodyMd: 'The quick fox, offline.',
			anchors: null,
			baseHashes: [textHash('The quick fox.')],
			overwrite: false,
			partial: true
		});
		expect(saved).toMatchObject({ ok: false, keptId: expect.any(String) });
		const [row] = await db.select().from(scenes).where(eq(scenes.id, s1));
		expect(row.bodyMd).toBe('The quick fox.');
	});

	it('follows merges to the live scene, and brings back none whose merge ended in the trash or gone', async () => {
		const s3 = (
			await seedScene(db, storyId, { chapterId, positionInChapter: 3, globalPosition: 3 })
		).id;
		expect(await mergeScenes(db, writer.id, storyId, [s2, s3])).toMatchObject({ ok: true });
		expect(await mergeScenes(db, writer.id, storyId, [s1, s2])).toMatchObject({ ok: true });
		let { results } = await send([op('scene.keep', { sceneId: s3, chapterId })]);
		expect(results[0]).toMatchObject({ status: 'changed', mergedInto: s1 });
		// The end of the chain in the trash: s3 stays there, its text kept in its History.
		await trashScene(db, writer.id, s1);
		({ results } = await send([op('scene.keep', { sceneId: s3, chapterId })]));
		expect(results[0].status).toBe('skipped');
		const trashed = async () =>
			(await db.select().from(scenes).where(eq(scenes.id, s3)))[0]?.deletedAt ?? null;
		expect(await trashed()).not.toBeNull();
		const saved = await saveSceneBody(db, s3, {
			bodyMd: 'Offline.',
			anchors: null,
			baseHashes: [textHash('')],
			overwrite: false
		});
		expect(saved).toMatchObject({ ok: false, inTrash: true });
		// Merged away, then deleted for good: not made again beside the text it merged into.
		await destroyScene(db, writer.id, s3);
		({ results } = await send([op('scene.keep', { sceneId: s3, chapterId })]));
		expect(results[0].status).toBe('skipped');
		expect(await db.select().from(scenes).where(eq(scenes.id, s3))).toEqual([]);
	});

	it('makes again a scene edited offline but deleted for good elsewhere', async () => {
		await trashScene(db, writer.id, s1);
		await destroyScene(db, writer.id, s1);
		const { results } = await send([op('scene.keep', { sceneId: s1, chapterId })]);
		expect(results[0]).toMatchObject({ status: 'changed', recreated: true });
		const [row] = await db.select().from(scenes).where(eq(scenes.id, s1));
		expect(row).toMatchObject({ chapterId, bodyMd: '', deletedAt: null });
	});

	it('answers failed, keeping nothing, when its chapter goes while the scene is made', async () => {
		const sceneId = crypto.randomUUID();
		failNext.refuseCreate = true;
		let { results } = await send([op('scene.keep', { sceneId, chapterId })]);
		expect(results[0].status).toBe('failed');
		expect(await db.select().from(scenes).where(eq(scenes.id, sceneId))).toEqual([]);
		// Sent again, it is made.
		({ results } = await send([op('scene.keep', { sceneId, chapterId })]));
		expect(results[0]).toMatchObject({ status: 'changed', recreated: true });
	});

	it('puts a scene made offline at the end of the story when its chapter went', async () => {
		await deleteChapter(db, writer.id, chapterId);
		const sceneId = crypto.randomUUID();
		const { results } = await send([op('scene.create', { sceneId, chapterId })]);
		expect(results[0].status).toBe('changed');
		expect((await liveOrder()).at(-1)).toEqual([sceneId, null]);
	});

	it('moves on top of the server order, to the end when the neighbour is gone', async () => {
		const s3 = (
			await seedScene(db, storyId, { chapterId, positionInChapter: 3, globalPosition: 3 })
		).id;
		// s3 first in its chapter: as asked.
		let { results } = await send([op('scene.move', { sceneId: s3, chapterId, afterId: null })]);
		expect(results[0].status).toBe('applied');
		expect(await liveOrder()).toEqual([
			[s3, chapterId],
			[s1, chapterId],
			[s2, chapterId]
		]);
		// After s1, which was deleted elsewhere: the end of the chapter.
		await trashScene(db, writer.id, s1);
		({ results } = await send([op('scene.move', { sceneId: s3, chapterId, afterId: s1 })]));
		expect(results[0].status).toBe('changed');
		expect(await liveOrder()).toEqual([
			[s2, chapterId],
			[s3, chapterId]
		]);
		// Into a chapter deleted elsewhere: outside any chapter, at the end.
		const gone = crypto.randomUUID();
		({ results } = await send([op('scene.move', { sceneId: s2, chapterId: gone, afterId: null })]));
		expect(results[0].status).toBe('changed');
		expect((await liveOrder()).at(-1)).toEqual([s2, null]);
	});

	it('names the title an offline rename replaced when the chapter was renamed elsewhere', async () => {
		await db.update(chapters).set({ title: 'Online name' }).where(eq(chapters.id, chapterId));
		let { results } = await send([
			op('chapter.rename', { chapterId, title: 'Offline name', seen: '' })
		]);
		expect(results[0]).toMatchObject({ status: 'changed' });
		expect(results[0].message).toContain('“Online name”');
		const [row] = await db.select().from(chapters).where(eq(chapters.id, chapterId));
		expect(row.title).toBe('Offline name');
		// Renamed from the name the device showed: as asked.
		({ results } = await send([
			op('chapter.rename', { chapterId, title: 'Third', seen: 'Offline name' })
		]));
		expect(results[0].status).toBe('applied');
	});

	it('answers failed when its chapter goes while it is moved', async () => {
		const [two] = await db.insert(chapters).values({ storyId, position: 2 }).returning();
		failNext.refusePlace = true;
		const move = op('chapter.move', { chapterId: two.id, afterId: null });
		expect((await send([move])).results[0].status).toBe('failed');
		expect((await send([move])).results[0].status).toBe('applied');
	});

	it("refuses a scene made offline into another story's chapter", async () => {
		const theirs = await seedStory(db, writer.id, { title: 'Other' });
		const [elsewhere] = await db
			.insert(chapters)
			.values({ storyId: theirs.id, position: 1 })
			.returning();
		const sceneId = crypto.randomUUID();
		const { results } = await send([op('scene.create', { sceneId, chapterId: elsewhere.id })]);
		expect(results[0]).toMatchObject({ status: 'refused' });
		expect(results[0].message).toContain('not in this story');
		expect(await db.select().from(scenes).where(eq(scenes.id, sceneId))).toEqual([]);
	});

	it('applies the same op sent twice at once only once', async () => {
		const created = await createThread(db, {
			storyId,
			sceneId: s1,
			anchor: null,
			author: { userId: writer.id },
			body: 'Note'
		});
		if (!created.ok) throw new Error(created.reason);
		const reply = op('thread.reply', { threadId: created.threadId, body: 'Sent twice' });
		const [first, second] = await Promise.all([send([reply]), send([reply])]);
		expect(first.status).toBe(200);
		expect(second.results).toEqual(first.results);
		const comments = await db
			.select()
			.from(reviewComments)
			.where(eq(reviewComments.threadId, created.threadId));
		expect(comments.map((c) => c.bodyMd)).toEqual(['Note', 'Sent twice']);
	});

	it('puts a moved chapter at the end when the chapter it followed is gone', async () => {
		const [two] = await db.insert(chapters).values({ storyId, position: 2 }).returning();
		const [three] = await db.insert(chapters).values({ storyId, position: 3 }).returning();
		let { results } = await send([op('chapter.move', { chapterId: three.id, afterId: null })]);
		expect(results[0].status).toBe('applied');
		await deleteChapter(db, writer.id, two.id);
		({ results } = await send([op('chapter.move', { chapterId: three.id, afterId: two.id })]));
		expect(results[0].status).toBe('changed');
		const order = await db
			.select({ id: chapters.id })
			.from(chapters)
			.where(eq(chapters.storyId, storyId))
			.orderBy(asc(chapters.position));
		expect(order.map((row) => row.id)).toEqual([chapterId, three.id]);
	});

	it('skips a suggestion already decided elsewhere, and accepts one still waiting', async () => {
		const suggest = async (start: number, end: number, replacement: string) => {
			const made = await createSuggestion(db, {
				storyId,
				sceneId: s1,
				author: { userId: writer.id },
				range: { start, end },
				replacement
			});
			if (!made.ok) throw new Error(made.reason);
			return made.suggestionId;
		};
		const decided = await suggest(4, 9, 'slow');
		const waiting = await suggest(10, 13, 'hare');
		await decideSuggestion(db, writer.id, storyId, decided, false);
		const { results } = await send([
			op('suggestion.accept', { suggestionId: decided, stamp: suggestionStamp('slow') }),
			op('suggestion.accept', { suggestionId: waiting, stamp: suggestionStamp('hare') })
		]);
		expect(results[0]).toMatchObject({ status: 'skipped' });
		expect(results[1]).toMatchObject({ status: 'applied' });
		// Offline text edited beside the accept, sent on the bases the device had:
		// kept as a conflict copy, and the accepted text stays on the scene.
		const saved = await saveSceneBody(db, s1, {
			bodyMd: 'The quick fox ran.',
			anchors: null,
			baseHashes: [textHash('The quick fox.')],
			overwrite: false
		});
		expect(saved).toMatchObject({ ok: false, keptId: expect.any(String) });
		const [scene] = await db.select().from(scenes).where(eq(scenes.id, s1));
		expect(scene.bodyMd).toBe('The quick hare.');
		const rows = await db
			.select({ id: reviewSuggestions.id, status: reviewSuggestions.status })
			.from(reviewSuggestions);
		expect(Object.fromEntries(rows.map((row) => [row.id, row.status]))).toEqual({
			[decided]: 'rejected',
			[waiting]: 'accepted'
		});
	});
});

describe('sync ops: a failing op', () => {
	const trashed = async (id: string) =>
		(await db.select({ at: scenes.deletedAt }).from(scenes).where(eq(scenes.id, id)))[0].at !==
		null;

	it('stops the batch on a failure that may pass, and applies it when sent again', async () => {
		failNext.error = Object.assign(new Error('Failed query'), {
			cause: { severity: 'ERROR', code: '40001' }
		});
		const ops = [op('scene.trash', { sceneId: s1 }), op('scene.trash', { sceneId: s2 })];
		expect((await send(ops)).results).toEqual([]);
		expect([await trashed(s1), await trashed(s2)]).toEqual([false, false]);
		const { results } = await send(ops);
		expect(results.map((r) => r.status)).toEqual(['applied', 'applied']);
	});

	it('answers an op that failed on an error as failed, records nothing, and goes on', async () => {
		failNext.error = Object.assign(new Error('Failed query'), {
			cause: { severity: 'ERROR', code: '23505' }
		});
		const ops = [
			op('scene.trash', { sceneId: s1 }),
			op('scene.trash', { sceneId: s2 }),
			op('chapter.rename', { chapterId: crypto.randomUUID(), title: 'Kept words' })
		];
		const first = await send(ops);
		expect(first.results.map((r) => r.status)).toEqual(['failed', 'applied', 'skipped']);
		expect(first.results[2].title).toBe('Kept words');
		expect([await trashed(s1), await trashed(s2)]).toEqual([false, true]);
		// The cause gone, the failed op applies when sent again.
		const again = await send(ops);
		expect(again.results.map((r) => r.status)).toEqual(['applied', 'applied', 'skipped']);
		expect(await trashed(s1)).toBe(true);
	});
});

describe('sync ops: after a failed op', () => {
	it('fails the later ops on the same scene too, so they go again in order', async () => {
		failNext.error = new TypeError('a bug');
		const ops = [op('scene.trash', { sceneId: s1 }), op('scene.restore', { sceneId: s1 })];
		expect((await send(ops)).results.map((r) => r.status)).toEqual(['failed', 'failed']);
		expect((await send(ops)).results.map((r) => r.status)).toEqual(['applied', 'applied']);
		const [row] = await db.select().from(scenes).where(eq(scenes.id, s1));
		expect(row.deletedAt).toBeNull();
	});
});

describe('sync ops: review and trash', () => {
	const thread = async () => {
		const created = await createThread(db, {
			storyId,
			sceneId: s1,
			anchor: null,
			author: { userId: writer.id },
			body: 'Note'
		});
		if (!created.ok) throw new Error(created.reason);
		return created.threadId;
	};

	it('resolves and reopens a thread', async () => {
		const threadId = await thread();
		const resolvedAt = async () =>
			(
				await db
					.select({ at: reviewThreads.resolvedAt })
					.from(reviewThreads)
					.where(eq(reviewThreads.id, threadId))
			)[0].at;
		expect((await send([op('thread.resolve', { threadId })])).results[0].status).toBe('applied');
		expect(await resolvedAt()).not.toBeNull();
		expect((await send([op('thread.reopen', { threadId })])).results[0].status).toBe('applied');
		expect(await resolvedAt()).toBeNull();
		const gone = crypto.randomUUID();
		expect((await send([op('thread.resolve', { threadId: gone })])).results[0].status).toBe(
			'skipped'
		);
	});

	it('replies on a suggestion, opening its discussion', async () => {
		const made = await createSuggestion(db, {
			storyId,
			sceneId: s1,
			author: { userId: writer.id },
			range: { start: 4, end: 9 },
			replacement: 'slow'
		});
		if (!made.ok) throw new Error(made.reason);
		await db.update(users).set({ penName: 'A. Vane' }).where(eq(users.id, writer.id));
		const { results } = await send([
			op('suggestion.reply', { suggestionId: made.suggestionId, body: 'Why slow?' })
		]);
		expect(vi.mocked(notifySuggestionDiscussion).mock.lastCall?.[2].title).toMatch(
			/^A\. Vane replied/
		);
		expect(results[0]).toMatchObject({ status: 'applied', threadId: expect.any(String) });
		const comments = await db
			.select({ body: reviewComments.bodyMd })
			.from(reviewComments)
			.where(eq(reviewComments.threadId, results[0].threadId as string));
		expect(comments).toEqual([{ body: 'Why slow?' }]);
	});

	it('gives back the whole text of a reply it could not post', async () => {
		const body = 'A long reply. '.repeat(30);
		const gone = crypto.randomUUID();
		let { results } = await send([op('thread.reply', { threadId: gone, body })]);
		expect(results[0]).toMatchObject({ status: 'skipped', body });
		const threadId = await thread();
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, storyId));
		({ results } = await send([op('thread.reply', { threadId, body })]));
		expect(results[0]).toMatchObject({ status: 'refused', body });
	});

	it('trashes and restores a scene, and says when it is gone for good', async () => {
		const deletedAt = async () =>
			(await db.select({ at: scenes.deletedAt }).from(scenes).where(eq(scenes.id, s1)))[0]?.at;
		let { results } = await send([
			op('scene.trash', { sceneId: s1 }),
			op('scene.trash', { sceneId: s1 })
		]);
		expect(results.map((r) => r.status)).toEqual(['applied', 'applied']);
		expect(await deletedAt()).not.toBeNull();
		({ results } = await send([op('scene.restore', { sceneId: s1 })]));
		expect(results[0].status).toBe('applied');
		expect(await deletedAt()).toBeNull();
		await trashScene(db, writer.id, s1);
		await destroyScene(db, writer.id, s1);
		({ results } = await send([op('scene.restore', { sceneId: s1 })]));
		expect(results[0].status).toBe('skipped');
	});
});
