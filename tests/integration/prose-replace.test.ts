import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { asc, eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	revisions,
	sceneMarkers,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import { countProseMatches, replaceProse } from '../../src/lib/server/prose-replace';
import { runImport } from '../../src/lib/server/import-story';
import { MAX_PROSE_CHARS } from '../../src/lib/server/validation';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let universeId: string;
let otherUniverseId: string;
let hit: string;
let cold: string;
let trashed: string;
let elsewhere: string;
let markerId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table scene_markers, revisions, scenes, chapters, stories, universes, users cascade'
	);

	const [owner] = await db
		.insert(users)
		.values({ email: 'sweep@example.com', displayName: 'S', passwordHash: 'x', role: 'user' })
		.returning();
	ownerId = owner.id;
	const [universe] = await db.insert(universes).values({ ownerId, name: 'Sweepverse' }).returning();
	universeId = universe.id;
	const [other] = await db.insert(universes).values({ ownerId, name: 'Elsewhere' }).returning();
	otherUniverseId = other.id;
	const [story] = await db.insert(stories).values({ universeId, ownerId, title: 'S' }).returning();
	const [otherStory] = await db
		.insert(stories)
		.values({ universeId: otherUniverseId, ownerId, title: 'O' })
		.returning();

	// "Alice" twice as a word, once embedded; "Alicester" must not count.
	const [hitRow] = await db
		.insert(scenes)
		.values({
			storyId: story.id,
			globalPosition: 1,
			bodyMd: "Alice rode to Alicester. Alice's horse tired.",
			wordCount: 7
		})
		.returning();
	hit = hitRow.id;
	const [coldRow] = await db
		.insert(scenes)
		.values({ storyId: story.id, globalPosition: 2, bodyMd: 'Nobody here.', wordCount: 2 })
		.returning();
	cold = coldRow.id;
	const [trashedRow] = await db
		.insert(scenes)
		.values({
			storyId: story.id,
			globalPosition: 3,
			bodyMd: 'Alice in the bin.',
			wordCount: 4,
			deletedAt: new Date()
		})
		.returning();
	trashed = trashedRow.id;
	const [elsewhereRow] = await db
		.insert(scenes)
		.values({
			storyId: otherStory.id,
			globalPosition: 1,
			bodyMd: 'Alice in another universe.',
			wordCount: 4
		})
		.returning();
	elsewhere = elsewhereRow.id;

	// A marker anchored after both occurrences: on "tired" (35..40).
	const body = "Alice rode to Alicester. Alice's horse tired.";
	const [marker] = await db
		.insert(sceneMarkers)
		.values({
			sceneId: hit,
			ownerId,
			kind: 'todo',
			anchorStart: body.indexOf('tired'),
			anchorEnd: body.indexOf('tired') + 5
		})
		.returning();
	markerId = marker.id;
});

afterAll(async () => {
	await pool.end();
});

// Waits until a statement in this database is blocked on a lock.
async function waitForLockWait() {
	for (let i = 0; i < 100; i++) {
		const { rows } = await pool.query(
			`select count(*)::int as n from pg_stat_activity
			 where datname = current_database() and wait_event_type = 'Lock'`
		);
		if (rows[0].n >= 1) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error('nothing blocked');
}

async function history(sceneId: string) {
	return await db
		.select({ bodyMd: revisions.bodyMd, reason: revisions.reason, label: revisions.label })
		.from(revisions)
		.where(eq(revisions.entityId, sceneId))
		.orderBy(asc(revisions.createdAt));
}

describe('countProseMatches', () => {
	it('counts whole-word occurrences in live scenes of the universe only', async () => {
		expect(await countProseMatches(db, universeId, 'Alice')).toEqual({
			scenes: 1,
			occurrences: 2
		});
		expect(await countProseMatches(db, universeId, 'Alicester')).toEqual({
			scenes: 1,
			occurrences: 1
		});
		expect(await countProseMatches(db, universeId, 'Nobody Special')).toEqual({
			scenes: 0,
			occurrences: 0
		});
	});
});

describe('replaceProse', () => {
	it('replaces, recounts words, moves markers, records a checkpoint, and stays in scope', async () => {
		const result = await replaceProse(db, universeId, 'Alice', 'Maundy Vex');
		expect(result).toEqual({ scenes: 1, occurrences: 2, tooLong: [] });

		const [after] = await db.select().from(scenes).where(eq(scenes.id, hit));
		expect(after.bodyMd).toBe("Maundy Vex rode to Alicester. Maundy Vex's horse tired.");
		expect(after.wordCount).toBe(9);

		// The marker still wraps "tired".
		const [marker] = await db.select().from(sceneMarkers).where(eq(sceneMarkers.id, markerId));
		expect(after.bodyMd.slice(marker.anchorStart!, marker.anchorEnd!)).toBe('tired');

		// The text from before the sweep, then a checkpoint carrying its label.
		expect(await history(hit)).toEqual([
			{ bodyMd: "Alice rode to Alicester. Alice's horse tired.", reason: 'autosave', label: null },
			{ bodyMd: after.bodyMd, reason: 'checkpoint', label: 'Renamed "Alice" to "Maundy Vex"' }
		]);

		// Untouched: the cold scene, the trashed scene, the other universe.
		const [coldAfter] = await db.select().from(scenes).where(eq(scenes.id, cold));
		expect(coldAfter.bodyMd).toBe('Nobody here.');
		const [trashedAfter] = await db.select().from(scenes).where(eq(scenes.id, trashed));
		expect(trashedAfter.bodyMd).toBe('Alice in the bin.');
		const [elsewhereAfter] = await db.select().from(scenes).where(eq(scenes.id, elsewhere));
		expect(elsewhereAfter.bodyMd).toBe('Alice in another universe.');
	});
	it('replaces in a body stored with Windows line endings, keeping markers on their words', async () => {
		const stored = 'Mara rode on.\r\nMara tired.';
		const shown = stored.replace(/\r\n/g, '\n');
		const [story] = await db.select().from(stories).where(eq(stories.universeId, universeId));
		const [scene] = await db
			.insert(scenes)
			.values({ storyId: story.id, globalPosition: 5, bodyMd: stored, wordCount: 5 })
			.returning();
		const start = shown.indexOf('tired');
		const [marker] = await db
			.insert(sceneMarkers)
			.values({ sceneId: scene.id, ownerId, anchorStart: start, anchorEnd: start + 5 })
			.returning();

		expect(await replaceProse(db, universeId, 'Mara', 'Jo')).toEqual({
			scenes: 1,
			occurrences: 2,
			tooLong: []
		});
		const [after] = await db.select().from(scenes).where(eq(scenes.id, scene.id));
		expect(after.bodyMd).toBe('Jo rode on.\nJo tired.');
		const [moved] = await db.select().from(sceneMarkers).where(eq(sceneMarkers.id, marker.id));
		expect(after.bodyMd.slice(moved.anchorStart!, moved.anchorEnd!)).toBe('tired');
	});

	it('keeps the original text of an imported scene in History', async () => {
		// An import stores scenes with no revision at all.
		const imported = await runImport(
			db,
			{ id: universeId, ownerId },
			{
				story: { title: 'Imported', author: null, brief: null, descriptionMd: '' },
				chapters: [],
				unfiled: [{ title: null, status: null, bodyMd: 'May sang. May left.' }],
				notes: [],
				assets: [],
				problems: []
			}
		);
		const [scene] = await db.select().from(scenes).where(eq(scenes.storyId, imported.storyId));
		expect(await history(scene.id)).toEqual([]);

		await replaceProse(db, universeId, 'May', 'June');
		expect(await history(scene.id)).toEqual([
			{ bodyMd: 'May sang. May left.', reason: 'autosave', label: null },
			{ bodyMd: 'June sang. June left.', reason: 'checkpoint', label: 'Renamed "May" to "June"' }
		]);
	});

	it('skips and reports a scene the sweep would take past the save limit', async () => {
		const [story] = await db.select().from(stories).where(eq(stories.universeId, universeId));
		const full = `Alice ${'x'.repeat(MAX_PROSE_CHARS - 6)}`;
		const [big] = await db
			.insert(scenes)
			.values({ storyId: story.id, globalPosition: 6, title: 'Long', bodyMd: full })
			.returning();

		const result = await replaceProse(db, universeId, 'Alice', 'Alicia');
		expect(result).toEqual({
			scenes: 1,
			occurrences: 2,
			tooLong: [{ sceneId: big.id, title: 'Long' }]
		});
		const [after] = await db.select().from(scenes).where(eq(scenes.id, big.id));
		expect(after.bodyMd).toBe(full);
		expect(await history(big.id)).toEqual([]);
	});

	it('shortens a scene already past the save limit', async () => {
		const [story] = await db.select().from(stories).where(eq(stories.universeId, universeId));
		const tail = 'x'.repeat(MAX_PROSE_CHARS);
		const [big] = await db
			.insert(scenes)
			.values({ storyId: story.id, globalPosition: 6, bodyMd: `Alice ${tail}` })
			.returning();

		const result = await replaceProse(db, universeId, 'Alice', 'Al');
		expect(result.tooLong).toEqual([]);
		const [after] = await db.select().from(scenes).where(eq(scenes.id, big.id));
		expect(after.bodyMd).toBe(`Al ${tail}`);
	});

	it('keeps a zero-width marker the sweep did not touch', async () => {
		const at = "Alice rode to Alicester. Alice's horse tired.".indexOf('horse');
		const [point] = await db
			.insert(sceneMarkers)
			.values({ sceneId: hit, ownerId, kind: 'todo', anchorStart: at, anchorEnd: at })
			.returning();

		await replaceProse(db, universeId, 'Alice', 'Maundy Vex');
		const [after] = await db.select().from(scenes).where(eq(scenes.id, hit));
		const [moved] = await db.select().from(sceneMarkers).where(eq(sceneMarkers.id, point.id));
		expect(moved.anchorStart).toBe(after.bodyMd.indexOf('horse'));
		expect(moved.anchorEnd).toBe(moved.anchorStart);
	});

	it('leaves a scene trashed while the sweep waits on it', async () => {
		const holder = await pool.connect();
		try {
			await holder.query('begin');
			await holder.query('select id from scenes where id = $1 for update', [hit]);
			const sweeping = replaceProse(db, universeId, 'Alice', 'Alicia');
			await waitForLockWait();
			await holder.query('update scenes set deleted_at = now() where id = $1', [hit]);
			await holder.query('commit');
			expect(await sweeping).toEqual({ scenes: 0, occurrences: 0, tooLong: [] });
		} finally {
			holder.release();
		}
		const [after] = await db.select().from(scenes).where(eq(scenes.id, hit));
		expect(after.bodyMd).toBe("Alice rode to Alicester. Alice's horse tired.");
	});
});
