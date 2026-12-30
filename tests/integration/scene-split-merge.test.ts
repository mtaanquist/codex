import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, asc, eq, isNull } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	chapters,
	revisions,
	sceneMarkers,
	scenes,
	stories,
	universes
} from '../../src/lib/server/db/schema';
import { textHash } from '../../src/lib/text-hash';
import {
	duplicateScene,
	locateSplitInStory,
	mergeScenes,
	splitScene
} from '../../src/lib/server/scene-split-merge';
import { recordRevision } from '../../src/lib/server/revisions';
import { MAX_PROSE_CHARS } from '../../src/lib/server/validation';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL, waitForLock } from './test-db';
import { seedScene, seedStory, seedUser } from './seed';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let strangerId: string;
let storyId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
	await pool.query('truncate table scene_markers, scenes, stories, universes, users cascade');

	const owner = await seedUser(db, { email: 'cut@example.com', displayName: 'C' });
	ownerId = owner.id;
	const stranger = await seedUser(db, { email: 'not-cut@example.com', displayName: 'N' });
	strangerId = stranger.id;
	const [universe] = await db.insert(universes).values({ ownerId, name: 'U' }).returning();
	const story = await seedStory(db, ownerId, { universeId: universe.id, title: 'S' });
	storyId = story.id;
});

beforeEach(async () => {
	await pool.query('truncate table revisions, scene_markers, scenes, chapters cascade');
});

afterAll(async () => {
	await pool.end();
});

async function history(sceneId: string) {
	return await db
		.select({ bodyMd: revisions.bodyMd, reason: revisions.reason, label: revisions.label })
		.from(revisions)
		.where(eq(revisions.entityId, sceneId))
		.orderBy(asc(revisions.createdAt));
}

async function makeChapter() {
	const stamp = new Date('2026-11-01T10:00:00Z');
	const [chapter] = await db
		.insert(chapters)
		.values({
			storyId,
			position: 1,
			summaryMd: 'From the Assistant',
			summaryGeneratedAt: stamp,
			updatedAt: stamp
		})
		.returning();
	return chapter;
}

async function makeScene(globalPosition: number, bodyMd: string, title: string | null = null) {
	const scene = await seedScene(db, storyId, { globalPosition, bodyMd, title });
	return scene;
}

describe('splitScene', () => {
	it('moves the text after the cut into a new scene directly after', async () => {
		const before = await makeScene(1, 'Stays put.');
		const scene = await makeScene(2, 'First half stays. Second half moves.', 'The night');
		const after = await makeScene(3, 'Also stays put.');

		const cut = 'First half stays. '.length;
		const result = await splitScene(db, ownerId, scene.id, cut);
		expect(result.ok).toBe(true);
		if (!result.ok) return;

		const rows = await db
			.select()
			.from(scenes)
			.where(and(eq(scenes.storyId, storyId), isNull(scenes.deletedAt)))
			.orderBy(asc(scenes.globalPosition));
		expect(rows.map((row) => row.bodyMd)).toEqual([
			'Stays put.',
			'First half stays.',
			'Second half moves.',
			'Also stays put.'
		]);
		const created = rows[2];
		expect(created.id).toBe(result.newSceneId);
		expect(created.title).toBeNull();
		expect(created.status).toBe(scene.status);
		expect(created.wordCount).toBe(3);
		expect(rows[1].wordCount).toBe(3);
		// The scenes around the cut kept their order.
		expect(rows[0].id).toBe(before.id);
		expect(rows[3].id).toBe(after.id);
	});

	it('keeps the text from before the split in History', async () => {
		const full = 'First half stays. Second half moves.';
		const scene = await makeScene(1, full);
		// The last autosave holds the whole text, moments before the split.
		await recordRevision(db, 'scene', scene.id, full);
		const result = await splitScene(db, ownerId, scene.id, 'First half stays. '.length);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(await history(scene.id)).toEqual([
			{ bodyMd: full, reason: 'autosave', label: null },
			{ bodyMd: 'First half stays.', reason: 'checkpoint', label: 'Split into two scenes' }
		]);
		expect(await history(result.newSceneId)).toEqual([
			{
				bodyMd: 'Second half moves.',
				reason: 'checkpoint',
				label: 'Split from the scene before'
			}
		]);
	});

	it("drops the Assistant's summary of the whole scene, and keeps the writer's (#3066)", async () => {
		const text = 'First half stays. Second half moves.';
		const summaryAfterSplit = async (position: number, summaryGeneratedAt: Date | null) => {
			const scene = await makeScene(position, text);
			await db
				.update(scenes)
				.set({ summaryMd: 'Both halves.', summaryGeneratedAt })
				.where(eq(scenes.id, scene.id));
			expect((await splitScene(db, ownerId, scene.id, 18)).ok).toBe(true);
			const [row] = await db.select().from(scenes).where(eq(scenes.id, scene.id));
			return [row.summaryMd, row.summaryGeneratedAt];
		};
		expect(await summaryAfterSplit(1, new Date())).toEqual([null, null]);
		expect(await summaryAfterSplit(5, null)).toEqual(['Both halves.', null]);
	});

	it('writes nothing to the chapter when the new scene joins it', async () => {
		const chapter = await makeChapter();
		const [scene] = await db
			.insert(scenes)
			.values({
				storyId,
				chapterId: chapter.id,
				positionInChapter: 1,
				globalPosition: 1,
				bodyMd: 'One half. Other half.'
			})
			.returning();
		const [before] = await db.select().from(chapters).where(eq(chapters.id, chapter.id));
		const result = await splitScene(db, ownerId, scene.id, 'One half. '.length);
		expect(result.ok).toBe(true);
		const [after] = await db.select().from(chapters).where(eq(chapters.id, chapter.id));
		expect(after).toEqual(before);
	});

	it('moves markers with their text and clamps one straddling the cut', async () => {
		const body = 'Alpha beta. Gamma delta.';
		const scene = await makeScene(1, body, null);
		const cut = 'Alpha beta. '.length;
		const inHead = { anchorStart: 0, anchorEnd: 5 };
		const inTail = { anchorStart: cut, anchorEnd: cut + 5 };
		const straddling = { anchorStart: 6, anchorEnd: cut + 5 };
		for (const anchors of [inHead, inTail, straddling]) {
			await db.insert(sceneMarkers).values({ sceneId: scene.id, ownerId, ...anchors });
		}

		const result = await splitScene(db, ownerId, scene.id, cut);
		expect(result.ok).toBe(true);
		if (!result.ok) return;

		const headMarkers = await db
			.select()
			.from(sceneMarkers)
			.where(eq(sceneMarkers.sceneId, scene.id))
			.orderBy(asc(sceneMarkers.anchorStart));
		const tailMarkers = await db
			.select()
			.from(sceneMarkers)
			.where(eq(sceneMarkers.sceneId, result.newSceneId));
		expect(headMarkers).toHaveLength(2);
		// The straddler is clamped to the trimmed first half ('Alpha beta.').
		expect(headMarkers[1]).toMatchObject({ anchorStart: 6, anchorEnd: 'Alpha beta.'.length });
		expect(tailMarkers).toHaveLength(1);
		// 'Gamma' starts the new scene once the seam whitespace is shed.
		expect(tailMarkers[0]).toMatchObject({ anchorStart: 0, anchorEnd: 5 });
	});

	it('refuses an edge cut, a foreign scene, and a missing scene', async () => {
		const scene = await makeScene(1, 'Some text.');
		expect(await splitScene(db, ownerId, scene.id, 0)).toMatchObject({ ok: false });
		expect(await splitScene(db, ownerId, scene.id, 'Some text.'.length)).toMatchObject({
			ok: false
		});
		expect(await splitScene(db, strangerId, scene.id, 4)).toMatchObject({ ok: false });
		expect(await splitScene(db, ownerId, '00000000-0000-4000-8000-000000000000', 4)).toMatchObject({
			ok: false
		});
	});

	it('sheds the seam whitespace whichever side of a paragraph break the cut lands', async () => {
		// A cut at either edge of the blank line between paragraphs must leave
		// the first scene with no trailing blank and the new scene opening with
		// its text, not an empty line.
		const body = 'First paragraph ends here.\n\nSecond paragraph starts here.';
		for (const offset of ['First paragraph ends here.'.length, body.indexOf('Second paragraph')]) {
			const scene = await makeScene(1, body);
			const result = await splitScene(db, ownerId, scene.id, offset);
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			const [head] = await db.select().from(scenes).where(eq(scenes.id, scene.id));
			const [tail] = await db.select().from(scenes).where(eq(scenes.id, result.newSceneId));
			expect(head.bodyMd).toBe('First paragraph ends here.');
			expect(tail.bodyMd).toBe('Second paragraph starts here.');
			await pool.query('truncate table scene_markers, scenes cascade');
		}
	});

	it('refuses to split when a save lands while the split waits on the scene', async () => {
		const scene = await makeScene(1, 'First half stays. Second half moves.');
		// An autosave holds the row; the split starts and has to wait for it.
		const holder = await pool.connect();
		let result;
		try {
			await holder.query('begin');
			await holder.query('select id from scenes where id = $1 for update', [scene.id]);
			const splitting = splitScene(db, ownerId, scene.id, 'First half stays. '.length);
			await waitForLock(pool);
			await holder.query('update scenes set body_md = $1 where id = $2', [
				'A new opening. First half stays. Second half moves.',
				scene.id
			]);
			await holder.query('commit');
			result = await splitting;
		} finally {
			holder.release();
		}
		expect(result).toMatchObject({ ok: false, code: 'conflict' });
		const rows = await db.select().from(scenes).where(eq(scenes.storyId, storyId));
		expect(rows.map((row) => row.bodyMd)).toEqual([
			'A new opening. First half stays. Second half moves.'
		]);
	});

	it('splits a body stored with Windows line endings at the place the editor shows', async () => {
		// The editor reads the text with plain newlines, so its cursor offset,
		// fingerprint, and marker anchors all count each line break as one.
		const stored = 'First line.\r\nStill first.\r\n\r\nSecond part.\r\nEnds here.';
		const shown = stored.replace(/\r\n/g, '\n');
		const scene = await makeScene(1, stored);
		const at = shown.indexOf('Second');
		await db.insert(sceneMarkers).values([
			{ sceneId: scene.id, ownerId, anchorStart: 0, anchorEnd: 'First line.'.length },
			{ sceneId: scene.id, ownerId, anchorStart: at, anchorEnd: at + 'Second part'.length }
		]);

		const result = await splitScene(db, ownerId, scene.id, at, textHash(shown));
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const [head] = await db.select().from(scenes).where(eq(scenes.id, scene.id));
		const [tail] = await db.select().from(scenes).where(eq(scenes.id, result.newSceneId));
		expect(head.bodyMd).toBe('First line.\nStill first.');
		expect(tail.bodyMd).toBe('Second part.\nEnds here.');
		const [headMarker] = await db
			.select()
			.from(sceneMarkers)
			.where(eq(sceneMarkers.sceneId, scene.id));
		const [tailMarker] = await db
			.select()
			.from(sceneMarkers)
			.where(eq(sceneMarkers.sceneId, tail.id));
		expect(head.bodyMd.slice(headMarker.anchorStart!, headMarker.anchorEnd!)).toBe('First line.');
		expect(tail.bodyMd.slice(tailMarker.anchorStart!, tailMarker.anchorEnd!)).toBe('Second part');
	});

	it('splits a body stored with Windows line endings at an offset in the stored text', async () => {
		// The Assistant's split locates its passage in the stored text.
		const stored = 'First line.\r\n\r\nSecond part.';
		const scene = await makeScene(1, stored);
		const result = await splitScene(db, ownerId, scene.id, stored.indexOf('Second'));
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const [head] = await db.select().from(scenes).where(eq(scenes.id, scene.id));
		const [tail] = await db.select().from(scenes).where(eq(scenes.id, result.newSceneId));
		expect([head.bodyMd, tail.bodyMd]).toEqual(['First line.', 'Second part.']);
	});

	it('moves a marker that starts in the seam whitespace with its text', async () => {
		const scene = await makeScene(1, 'Hello.\n\nWorld');
		// From the second newline into "Wo"; the cut lands just before "World".
		await db
			.insert(sceneMarkers)
			.values({ sceneId: scene.id, ownerId, anchorStart: 7, anchorEnd: 10 });
		const result = await splitScene(db, ownerId, scene.id, 8);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const markers = await db.select().from(sceneMarkers);
		expect(markers).toHaveLength(1);
		expect(markers[0]).toMatchObject({ sceneId: result.newSceneId, anchorStart: 0, anchorEnd: 2 });
	});

	it('keeps a marker that covers only the seam whitespace visible', async () => {
		const scene = await makeScene(1, 'Hello.\n\nWorld');
		// Just the blank line between the paragraphs; the cut lands before "World".
		await db
			.insert(sceneMarkers)
			.values({ sceneId: scene.id, ownerId, anchorStart: 6, anchorEnd: 8 });
		const result = await splitScene(db, ownerId, scene.id, 8);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const markers = await db.select().from(sceneMarkers);
		expect(markers).toHaveLength(1);
		expect(markers[0]).toMatchObject({ sceneId: result.newSceneId, anchorStart: 0, anchorEnd: 1 });
	});

	it('gives each of two splits in one story its own place in the order', async () => {
		const first = await makeScene(1, 'One a. One b.');
		const second = await makeScene(2, 'Two a. Two b.');
		await makeScene(3, 'Three.');
		// An autosave holds the second scene while both splits start; once it
		// lets go, one split must not shift the scenes while the other is
		// placing its new scene among them.
		const holder = await pool.connect();
		let results;
		try {
			await holder.query('begin');
			await holder.query('select id from scenes where id = $1 for update', [second.id]);
			const splitSecond = splitScene(db, ownerId, second.id, 'Two a. '.length);
			await waitForLock(pool, 1);
			const splitFirst = splitScene(db, ownerId, first.id, 'One a. '.length);
			await waitForLock(pool, 2);
			await holder.query('commit');
			results = await Promise.all([splitSecond, splitFirst]);
		} finally {
			holder.release();
		}
		expect(results.map((result) => result.ok)).toEqual([true, true]);
		const rows = await db
			.select()
			.from(scenes)
			.where(eq(scenes.storyId, storyId))
			.orderBy(asc(scenes.globalPosition));
		expect(rows.map((row) => row.globalPosition)).toEqual([1, 2, 3, 4, 5]);
		expect(rows.map((row) => row.bodyMd)).toEqual([
			'One a.',
			'One b.',
			'Two a.',
			'Two b.',
			'Three.'
		]);
	});

	it('refuses to split a scene whose story was deleted while the split waited', async () => {
		const scene = await makeScene(1, 'First half. Second half.');
		const holder = await pool.connect();
		let result;
		try {
			await holder.query('begin');
			await holder.query('select id from scenes where id = $1 for update', [scene.id]);
			const splitting = splitScene(db, ownerId, scene.id, 'First half. '.length);
			await waitForLock(pool);
			await holder.query('update stories set deleted_at = now() where id = $1', [storyId]);
			await holder.query('commit');
			result = await splitting;
		} finally {
			holder.release();
			await pool.query('update stories set deleted_at = null where id = $1', [storyId]);
		}
		expect(result).toMatchObject({ ok: false, code: 'not_found' });
		const rows = await db.select().from(scenes).where(eq(scenes.storyId, storyId));
		expect(rows.map((row) => row.bodyMd)).toEqual(['First half. Second half.']);
	});

	it('refuses to split text other than the text the cut was placed in', async () => {
		const body = 'First half stays. Second half moves.';
		const scene = await makeScene(1, body);
		const cut = 'First half stays. '.length;
		expect(
			await splitScene(db, ownerId, scene.id, cut, textHash('Some older text here.'))
		).toMatchObject({ ok: false, code: 'conflict' });
		const [kept] = await db.select().from(scenes).where(eq(scenes.id, scene.id));
		expect(kept.bodyMd).toBe(body);
		expect(await splitScene(db, ownerId, scene.id, cut, textHash(body))).toMatchObject({
			ok: true
		});
	});
});

describe('duplicateScene', () => {
	// A copied summary keeps whether the Assistant wrote it, so the summary job
	// still refreshes it (or still leaves the writer's own alone).
	it('copies who wrote the summary along with it', async () => {
		const generated = await makeScene(1, 'Generated summary.');
		const stamp = new Date('2026-11-01T10:00:00Z');
		await db
			.update(scenes)
			.set({ summaryMd: 'From the Assistant', summaryGeneratedAt: stamp })
			.where(eq(scenes.id, generated.id));
		const handWritten = await makeScene(2, 'Own summary.');
		await db
			.update(scenes)
			.set({ summaryMd: 'From the writer' })
			.where(eq(scenes.id, handWritten.id));

		const first = await duplicateScene(db, ownerId, generated.id);
		const second = await duplicateScene(db, ownerId, handWritten.id);
		if (!first.ok || !second.ok) throw new Error('duplicate failed');
		const [copy] = await db.select().from(scenes).where(eq(scenes.id, first.newSceneId));
		expect(copy.summaryGeneratedAt?.toISOString()).toBe(stamp.toISOString());
		const [own] = await db.select().from(scenes).where(eq(scenes.id, second.newSceneId));
		expect(own.summaryMd).toBe('From the writer');
		expect(own.summaryGeneratedAt).toBeNull();
	});

	it('copies the scene in full directly after the original', async () => {
		const before = await makeScene(1, 'Stays first.');
		const scene = await makeScene(2, 'Template body.', 'Session skeleton');
		await db
			.update(scenes)
			.set({ status: 'outline', summaryMd: 'A recurring shape', storyTime: 'Day 1' })
			.where(eq(scenes.id, scene.id));
		const after = await makeScene(3, 'Stays last.');

		const result = await duplicateScene(db, ownerId, scene.id);
		expect(result.ok).toBe(true);
		if (!result.ok) return;

		const rows = await db
			.select()
			.from(scenes)
			.where(and(eq(scenes.storyId, storyId), isNull(scenes.deletedAt)))
			.orderBy(asc(scenes.globalPosition));
		expect(rows.map((row) => row.bodyMd)).toEqual([
			'Stays first.',
			'Template body.',
			'Template body.',
			'Stays last.'
		]);
		// The copy lands directly after its source, between it and the next scene.
		expect(rows[0].id).toBe(before.id);
		expect(rows[1].id).toBe(scene.id);
		expect(rows[3].id).toBe(after.id);

		const copy = rows[2];
		expect(copy.id).toBe(result.newSceneId);
		expect(copy.title).toBe('Session skeleton (copy)');
		expect(copy.status).toBe('outline');
		expect(copy.summaryMd).toBe('A recurring shape');
		expect(copy.storyTime).toBe('Day 1');
		expect(copy.wordCount).toBe(2);
		// The source is untouched.
		const [original] = await db.select().from(scenes).where(eq(scenes.id, scene.id));
		expect(original.title).toBe('Session skeleton');
		expect(original.bodyMd).toBe('Template body.');
	});

	it('copies markers onto the new scene at the same anchors', async () => {
		const scene = await makeScene(1, 'Alpha beta gamma.', 'With markers');
		await db
			.insert(sceneMarkers)
			.values({ sceneId: scene.id, ownerId, kind: 'todo', anchorStart: 0, anchorEnd: 5 });

		const result = await duplicateScene(db, ownerId, scene.id);
		expect(result.ok).toBe(true);
		if (!result.ok) return;

		const copyMarkers = await db
			.select()
			.from(sceneMarkers)
			.where(eq(sceneMarkers.sceneId, result.newSceneId));
		expect(copyMarkers).toHaveLength(1);
		expect(copyMarkers[0]).toMatchObject({ kind: 'todo', anchorStart: 0, anchorEnd: 5 });
		// The original's marker stays its own row.
		const sourceMarkers = await db
			.select()
			.from(sceneMarkers)
			.where(eq(sceneMarkers.sceneId, scene.id));
		expect(sourceMarkers).toHaveLength(1);
		expect(sourceMarkers[0].id).not.toBe(copyMarkers[0].id);
	});

	it('keeps an untitled scene untitled when copied', async () => {
		const scene = await makeScene(1, 'No name.', null);
		const result = await duplicateScene(db, ownerId, scene.id);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const [copy] = await db.select().from(scenes).where(eq(scenes.id, result.newSceneId));
		expect(copy.title).toBeNull();
	});

	it('copies a save that lands while the duplicate waits on the scene', async () => {
		const scene = await makeScene(1, 'Old text.');
		const holder = await pool.connect();
		let result;
		try {
			await holder.query('begin');
			await holder.query('select id from scenes where id = $1 for update', [scene.id]);
			const duplicating = duplicateScene(db, ownerId, scene.id);
			await waitForLock(pool);
			await holder.query('update scenes set body_md = $1 where id = $2', ['New text.', scene.id]);
			await holder.query('commit');
			result = await duplicating;
		} finally {
			holder.release();
		}
		if (!result.ok) throw new Error('duplicate failed');
		const [copy] = await db.select().from(scenes).where(eq(scenes.id, result.newSceneId));
		expect(copy.bodyMd).toBe('New text.');
	});

	it('refuses to copy a scene whose story was deleted while the copy waited', async () => {
		const scene = await makeScene(1, 'Text.');
		const holder = await pool.connect();
		let result;
		try {
			await holder.query('begin');
			await holder.query('select id from scenes where id = $1 for update', [scene.id]);
			const duplicating = duplicateScene(db, ownerId, scene.id);
			await waitForLock(pool);
			await holder.query('update stories set deleted_at = now() where id = $1', [storyId]);
			await holder.query('commit');
			result = await duplicating;
		} finally {
			holder.release();
			await pool.query('update stories set deleted_at = null where id = $1', [storyId]);
		}
		expect(result).toMatchObject({ ok: false, code: 'not_found' });
		expect(await db.select().from(scenes).where(eq(scenes.storyId, storyId))).toHaveLength(1);
	});

	it('writes nothing to the chapter when the copy joins it', async () => {
		const stamp = new Date('2026-11-01T10:00:00Z');
		const [chapter] = await db
			.insert(chapters)
			.values({
				storyId,
				position: 1,
				summaryMd: 'From the Assistant',
				summaryGeneratedAt: stamp,
				updatedAt: stamp
			})
			.returning();
		const scene = await seedScene(db, storyId, {
			chapterId: chapter.id,
			positionInChapter: 1,
			globalPosition: 1
		});
		const result = await duplicateScene(db, ownerId, scene.id);
		expect(result.ok).toBe(true);
		const [after] = await db.select().from(chapters).where(eq(chapters.id, chapter.id));
		expect(after).toEqual(chapter);
	});

	it('refuses a foreign scene and a missing scene', async () => {
		const scene = await makeScene(1, 'Mine.');
		expect(await duplicateScene(db, strangerId, scene.id)).toMatchObject({ ok: false });
		expect(await duplicateScene(db, ownerId, '00000000-0000-4000-8000-000000000000')).toMatchObject(
			{ ok: false }
		);
	});
});

describe('mergeScenes', () => {
	it('joins scenes in story order into the earliest, trashing the rest', async () => {
		const a = await makeScene(1, 'One.', 'Opening');
		const b = await makeScene(2, 'Two.\n');
		const c = await makeScene(3, 'Three.');

		// Picked out of order; the merge still reads 1-2-3.
		const result = await mergeScenes(db, ownerId, storyId, [c.id, a.id, b.id]);
		expect(result).toMatchObject({ ok: true, targetSceneId: a.id });

		const [target] = await db.select().from(scenes).where(eq(scenes.id, a.id));
		expect(target.bodyMd).toBe('One.\n\nTwo.\n\nThree.');
		expect(target.title).toBe('Opening');
		expect(target.wordCount).toBe(3);

		const trashed = await db
			.select()
			.from(scenes)
			.where(and(eq(scenes.storyId, storyId), isNull(scenes.deletedAt)));
		expect(trashed).toHaveLength(1);
	});

	it('keeps a save that lands while the merge waits on a scene', async () => {
		const a = await makeScene(1, 'One.');
		const b = await makeScene(2, 'Two.');
		// An autosave holds b's row; the merge starts and has to wait for it.
		const holder = await pool.connect();
		try {
			await holder.query('begin');
			await holder.query('select id from scenes where id = $1 for update', [b.id]);
			const merging = mergeScenes(db, ownerId, storyId, [a.id, b.id]);
			await waitForLock(pool);
			await holder.query('update scenes set body_md = $1 where id = $2', ['Two, revised.', b.id]);
			await holder.query('commit');
			expect((await merging).ok).toBe(true);
		} finally {
			holder.release();
		}
		const [target] = await db.select().from(scenes).where(eq(scenes.id, a.id));
		expect(target.bodyMd).toBe('One.\n\nTwo, revised.');
	});

	it('keeps the target text from before the merge in History', async () => {
		const a = await makeScene(1, 'One.');
		const b = await makeScene(2, 'Two.');
		await recordRevision(db, 'scene', a.id, 'One.');
		const result = await mergeScenes(db, ownerId, storyId, [a.id, b.id]);
		expect(result.ok).toBe(true);
		expect(await history(a.id)).toEqual([
			{ bodyMd: 'One.', reason: 'autosave', label: null },
			{ bodyMd: 'One.\n\nTwo.', reason: 'checkpoint', label: 'Merged 2 scenes' }
		]);
	});

	it('keeps markers in trimmed blank space visible and inside their own scene', async () => {
		const a = await makeScene(1, 'One.\n\n');
		const b = await makeScene(2, '\n\nTwo two.\n\n');
		await db.insert(sceneMarkers).values([
			// In the target's trailing blank space.
			{ sceneId: a.id, ownerId, anchorStart: 4, anchorEnd: 6, bodyMd: 'a-tail' },
			// In b's leading blank space.
			{ sceneId: b.id, ownerId, anchorStart: 0, anchorEnd: 2, bodyMd: 'b-lead' },
			// In b's trailing blank space.
			{ sceneId: b.id, ownerId, anchorStart: 10, anchorEnd: 12, bodyMd: 'b-tail' }
		]);

		const result = await mergeScenes(db, ownerId, storyId, [a.id, b.id]);
		expect(result.ok).toBe(true);
		const [target] = await db.select().from(scenes).where(eq(scenes.id, a.id));
		expect(target.bodyMd).toBe('One.\n\nTwo two.');
		const markers = await db.select().from(sceneMarkers).where(eq(sceneMarkers.sceneId, a.id));
		const quoted = Object.fromEntries(
			markers.map((marker) => [
				marker.bodyMd,
				target.bodyMd.slice(marker.anchorStart!, marker.anchorEnd!)
			])
		);
		expect(quoted).toEqual({ 'a-tail': '.', 'b-lead': 'T', 'b-tail': '.' });
	});

	it('keeps markers on a blank first scene visible in the merged text', async () => {
		const a = await makeScene(1, '\n\n');
		const b = await makeScene(2, 'Two two.');
		await db.insert(sceneMarkers).values([
			{ sceneId: a.id, ownerId, anchorStart: 0, anchorEnd: 2, bodyMd: 'blank' },
			{ sceneId: a.id, ownerId, anchorStart: 0, anchorEnd: 0, bodyMd: 'empty' }
		]);

		const result = await mergeScenes(db, ownerId, storyId, [a.id, b.id]);
		expect(result.ok).toBe(true);
		const [target] = await db.select().from(scenes).where(eq(scenes.id, a.id));
		expect(target.bodyMd).toBe('Two two.');
		const markers = await db.select().from(sceneMarkers).where(eq(sceneMarkers.sceneId, a.id));
		expect(markers.map((marker) => [marker.bodyMd, marker.anchorStart, marker.anchorEnd])).toEqual(
			expect.arrayContaining([
				['blank', 0, 1],
				['empty', 0, 1]
			])
		);
	});

	it('moves markers along with each merged body', async () => {
		const a = await makeScene(1, 'One.');
		const b = await makeScene(2, 'Two two.');
		await db.insert(sceneMarkers).values({ sceneId: b.id, ownerId, anchorStart: 4, anchorEnd: 8 });

		const result = await mergeScenes(db, ownerId, storyId, [a.id, b.id]);
		expect(result.ok).toBe(true);

		const markers = await db.select().from(sceneMarkers).where(eq(sceneMarkers.sceneId, a.id));
		expect(markers).toHaveLength(1);
		// 'One.' + blank line puts b's text at offset 6.
		expect(markers[0]).toMatchObject({ anchorStart: 10, anchorEnd: 14 });
	});

	it('lands markers on the same words when a body has Windows line endings', async () => {
		// Bodies imported before line endings were normalised keep their \r\n;
		// marker anchors count each one as a single character, as the editor does.
		const a = await makeScene(1, 'One.\r\nTwo.\r\nThree.\r\n');
		const b = await makeScene(2, '\r\n\r\nFour.\r\nFive five.');
		// "Five" in b as the editor shows it: '\n\nFour.\nFive five.'.
		await db.insert(sceneMarkers).values({ sceneId: b.id, ownerId, anchorStart: 8, anchorEnd: 12 });

		const result = await mergeScenes(db, ownerId, storyId, [a.id, b.id]);
		expect(result.ok).toBe(true);

		const [target] = await db.select().from(scenes).where(eq(scenes.id, a.id));
		expect(target.bodyMd).toBe('One.\nTwo.\nThree.\n\nFour.\nFive five.');
		const [marker] = await db.select().from(sceneMarkers).where(eq(sceneMarkers.sceneId, a.id));
		expect(target.bodyMd.slice(marker.anchorStart!, marker.anchorEnd!)).toBe('Five');
	});

	it('moves an unanchored marker to the target with its anchors still null', async () => {
		const a = await makeScene(1, 'One.');
		const b = await makeScene(2, 'Two two.');
		await db
			.insert(sceneMarkers)
			.values({ sceneId: b.id, ownerId, anchorStart: null, anchorEnd: null });

		const result = await mergeScenes(db, ownerId, storyId, [a.id, b.id]);
		expect(result.ok).toBe(true);

		const markers = await db.select().from(sceneMarkers).where(eq(sceneMarkers.sceneId, a.id));
		expect(markers).toHaveLength(1);
		// An unanchored marker must not come out pinned at the merge seam.
		expect(markers[0]).toMatchObject({ anchorStart: null, anchorEnd: null });
	});

	it('refuses a merge that would be too long to save, changing nothing', async () => {
		const half = 'x'.repeat(MAX_PROSE_CHARS / 2);
		const a = await makeScene(1, half);
		const b = await makeScene(2, half);
		expect(await mergeScenes(db, ownerId, storyId, [a.id, b.id])).toMatchObject({
			ok: false,
			code: 'invalid'
		});
		const live = await db
			.select({ bodyMd: scenes.bodyMd })
			.from(scenes)
			.where(and(eq(scenes.storyId, storyId), isNull(scenes.deletedAt)));
		expect(live).toEqual([{ bodyMd: half }, { bodyMd: half }]);
		expect(await history(a.id)).toEqual([]);
	});

	it('refuses fewer than two scenes, foreign scenes, and cross-story mixes', async () => {
		const a = await makeScene(1, 'One.');
		const b = await makeScene(2, 'Two.');
		expect(await mergeScenes(db, ownerId, storyId, [a.id])).toMatchObject({
			ok: false,
			code: 'invalid'
		});
		expect(await mergeScenes(db, strangerId, storyId, [a.id, b.id])).toMatchObject({
			ok: false,
			code: 'not_found'
		});

		// A scene from another story cannot ride along.
		const [story] = await db.select().from(stories).where(eq(stories.id, storyId));
		const otherStory = await seedStory(db, ownerId, { universeId: story.universeId, title: 'O' });
		const foreign = await seedScene(db, otherStory.id, { globalPosition: 1, bodyMd: 'Elsewhere.' });
		expect(await mergeScenes(db, ownerId, storyId, [a.id, foreign.id])).toMatchObject({
			ok: false
		});
	});
});

// The Assistant's split proposals anchor to the scene they were made against,
// but a confirmed earlier split moves the later passages into the new scene.
// The passage, not the scene id, is what the author confirmed, so the locate
// follows it to whichever live scene of the story holds it now.
describe('locateSplitInStory', () => {
	const BODY = 'Opening beat. MIDCUT second beat. LATECUT third beat.';

	it('locates in the proposed scene when the passage is still there', async () => {
		const scene = await makeScene(1, BODY);
		expect(await locateSplitInStory(db, ownerId, scene.id, 'MIDCUT')).toEqual({
			ok: true,
			sceneId: scene.id,
			offset: BODY.indexOf('MIDCUT'),
			baseHash: textHash(BODY)
		});
	});

	it('follows the passage into the scene a confirmed earlier split moved it to', async () => {
		// The model proposes two splits of one scene; the author confirms the
		// first, which moves the second split point into the new scene.
		const scene = await makeScene(1, BODY);
		const first = await splitScene(db, ownerId, scene.id, BODY.indexOf('MIDCUT'));
		expect(first.ok).toBe(true);
		if (!first.ok) return;

		const located = await locateSplitInStory(db, ownerId, scene.id, 'LATECUT');
		expect(located).toMatchObject({ ok: true, sceneId: first.newSceneId });
		if (!located.ok) return;

		// Confirming the second proposal completes the three-way split.
		const second = await splitScene(db, ownerId, located.sceneId, located.offset);
		expect(second.ok).toBe(true);
		const rows = await db
			.select({ bodyMd: scenes.bodyMd })
			.from(scenes)
			.where(and(eq(scenes.storyId, storyId), isNull(scenes.deletedAt)))
			.orderBy(asc(scenes.globalPosition));
		expect(rows.map((r) => r.bodyMd)).toEqual([
			'Opening beat.',
			'MIDCUT second beat.',
			'LATECUT third beat.'
		]);
	});

	it('keeps the not-found reason when no scene holds the passage', async () => {
		const scene = await makeScene(1, BODY);
		await makeScene(2, 'Another scene entirely.');
		expect(await locateSplitInStory(db, ownerId, scene.id, 'NOSUCHCUT')).toMatchObject({
			ok: false,
			reason: 'That exact text was not found in the scene.'
		});
	});

	it('refuses a passage that more than one scene holds', async () => {
		const scene = await makeScene(1, 'Original text without the cut.');
		await makeScene(2, 'A TWICECUT here.');
		await makeScene(3, 'And TWICECUT here too.');
		expect(await locateSplitInStory(db, ownerId, scene.id, 'TWICECUT')).toMatchObject({
			ok: false,
			reason:
				'That text appears in more than one scene; include more surrounding text to make it unique.'
		});
	});

	it('keeps the duplicate reason when the proposed scene holds the passage twice', async () => {
		const scene = await makeScene(1, 'A DOUBLE beat and a DOUBLE echo.');
		await makeScene(2, 'A DOUBLE elsewhere too.');
		const located = await locateSplitInStory(db, ownerId, scene.id, 'DOUBLE');
		expect(located).toMatchObject({ ok: false });
		if (located.ok) return;
		expect(located.reason).toContain('more than once');
	});

	it('finds a passage across a line break in a body stored with Windows line endings', async () => {
		const stored = 'Opening beat.\r\nStill opening.\r\n\r\nThe cut\r\nstarts here.';
		const shown = stored.replace(/\r\n/g, '\n');
		const scene = await makeScene(1, stored);
		const located = await locateSplitInStory(db, ownerId, scene.id, 'The cut\nstarts');
		expect(located).toEqual({
			ok: true,
			sceneId: scene.id,
			offset: shown.indexOf('The cut'),
			baseHash: textHash(shown)
		});
		if (!located.ok) return;
		const result = await splitScene(db, ownerId, scene.id, located.offset, located.baseHash);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const [tail] = await db.select().from(scenes).where(eq(scenes.id, result.newSceneId));
		expect(tail.bodyMd).toBe('The cut\nstarts here.');
	});

	it('is scoped to the owner and the story', async () => {
		const scene = await makeScene(1, BODY);
		expect(await locateSplitInStory(db, strangerId, scene.id, 'MIDCUT')).toMatchObject({
			ok: false,
			code: 'not_found',
			reason: 'That scene no longer exists.'
		});
	});
});
