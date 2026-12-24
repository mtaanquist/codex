import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { asc, eq, sql } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	refusedEdits,
	revisions,
	sceneMarkers,
	scenes,
	stories,
	universes
} from '../../src/lib/server/db/schema';
import { saveSceneBody, type SceneSave } from '../../src/lib/server/scene-save';
import { mergeScenes, splitScene } from '../../src/lib/server/scene-split-merge';
import {
	listChangedElsewhere,
	listRefusedEdits,
	REFUSED_EDITS_PER_ITEM,
	settleRefusedEdit
} from '../../src/lib/server/refused-edits';
import { getHistoryEntry, restoreRefusedEdit } from '../../src/lib/server/refused-edit-restore';
import { textHash } from '../../src/lib/text-hash';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { seedScene, seedStory, seedUser } from './seed';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let storyId: string;
let sceneId: string;

const START = 'The gate opened.';

function save(overrides: Partial<SceneSave>): SceneSave {
	return {
		title: null,
		bodyMd: START,
		anchors: null,
		baseHashes: [textHash(START)],
		overwrite: false,
		...overrides
	};
}

async function stored(id = sceneId) {
	const [row] = await db.select().from(scenes).where(eq(scenes.id, id));
	return row;
}

// The scene's refused edits, oldest first.
async function kept() {
	return await db
		.select({ bodyMd: refusedEdits.bodyMd, title: refusedEdits.title })
		.from(refusedEdits)
		.where(eq(refusedEdits.entityId, sceneId))
		.orderBy(asc(refusedEdits.createdAt));
}

async function history() {
	return await db
		.select({ bodyMd: revisions.bodyMd, reason: revisions.reason })
		.from(revisions)
		.where(eq(revisions.entityId, sceneId))
		.orderBy(asc(revisions.createdAt));
}

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
	await pool.query(
		'truncate table revisions, scene_markers, scenes, stories, universes, users cascade'
	);
	const owner = await seedUser(db, { email: 'save@example.com', displayName: 'Save' });
	ownerId = owner.id;
	const [universe] = await db.insert(universes).values({ ownerId, name: 'U' }).returning();
	const story = await seedStory(db, ownerId, { universeId: universe.id, title: 'S' });
	storyId = story.id;
});

beforeEach(async () => {
	await pool.query('truncate table revisions, refused_edits, scene_markers, scenes cascade');
	const scene = await seedScene(db, storyId, { globalPosition: 1, title: 'Gate', bodyMd: START });
	sceneId = scene.id;
});

afterAll(async () => {
	await pool.end();
});

// The scene had text and no History, as one imported before imports recorded it.
const FIRST = { bodyMd: START, reason: 'import' };

describe('saveSceneBody', () => {
	it('saves when the editor saw the stored text', async () => {
		const result = await saveSceneBody(db, sceneId, save({ bodyMd: 'The gate opened wide.' }));
		expect(result).toEqual({ ok: true, wordCount: 4, bodyChanged: true });
		expect((await stored()).bodyMd).toBe('The gate opened wide.');
		expect(await history()).toEqual([
			FIRST,
			{ bodyMd: 'The gate opened wide.', reason: 'autosave' }
		]);
	});

	it('refuses a save from an editor that has not seen the newer text', async () => {
		// Another device wrote 500 words; this tab still holds the old text.
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Newer words from the desktop.' }));
		const stale = await saveSceneBody(db, sceneId, save({ bodyMd: 'The gate opened!' }));
		expect(stale).toEqual({
			ok: false,
			conflict: { bodyMd: 'Newer words from the desktop.', title: null },
			keptId: expect.any(String)
		});
		expect((await stored()).bodyMd).toBe('Newer words from the desktop.');
		// History holds only the stored text; the refused one is kept apart.
		expect((await history()).map((row) => row.bodyMd)).toEqual([
			START,
			'Newer words from the desktop.'
		]);
		expect(await kept()).toEqual([{ bodyMd: 'The gate opened!', title: '' }]);
	});

	it('keeps a refused version once however often it is retried', async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Newer words from the desktop.' }));
		await saveSceneBody(db, sceneId, save({ bodyMd: 'The gate opened!' }));
		await saveSceneBody(db, sceneId, save({ bodyMd: 'The gate opened!' }));
		expect(await kept()).toHaveLength(1);
	});

	it("never lets one window's refused version replace another's", async () => {
		const s2 = 'S2';
		await saveSceneBody(db, sceneId, save({ bodyMd: s2 }));
		await saveSceneBody(db, sceneId, save({ bodyMd: 'X' }));
		await saveSceneBody(db, sceneId, save({ bodyMd: 'S2 then Y', baseHashes: [textHash(s2)] }));
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Z', baseHashes: [textHash(s2)] }));
		expect((await kept()).map((row) => row.bodyMd)).toEqual(['X', 'Z']);
	});

	it('records an accepted save that matches a refused version', async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Elsewhere.' }));
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Mine.' }));
		await saveSceneBody(
			db,
			sceneId,
			save({ bodyMd: 'Mine.', baseHashes: [textHash('Elsewhere.')] })
		);
		// History ends on it, though a refused copy of the same text is kept.
		expect((await history()).at(-1)).toEqual({ bodyMd: 'Mine.', reason: 'autosave' });
		expect(await kept()).toHaveLength(1);
	});

	it('restores a refused version, keeping the text it replaces', async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Elsewhere.' }));
		await saveSceneBody(db, sceneId, save({ title: 'Mine', bodyMd: 'Mine.' }));
		const [row] = await db.select({ id: refusedEdits.id }).from(refusedEdits);
		expect(await getHistoryEntry(db, ownerId, row.id, 'scene', sceneId)).toMatchObject({
			bodyMd: 'Mine.',
			label: 'title "Mine"',
			refused: true,
			partial: false
		});
		expect(await restoreRefusedEdit(db, ownerId, row.id)).toMatchObject({
			ok: true,
			sceneChanged: { storyId }
		});
		expect(await stored()).toMatchObject({ title: 'Mine', bodyMd: 'Mine.' });
		expect(await history()).toEqual([
			FIRST,
			{ bodyMd: 'Elsewhere.', reason: 'autosave' },
			{ bodyMd: 'Elsewhere.', reason: 'checkpoint' },
			{ bodyMd: 'Mine.', reason: 'autosave' }
		]);
		expect(await kept()).toEqual([]);
	});

	it('accepts either fingerprint while an earlier save is still in flight', async () => {
		const inFlight = 'The gate opened, slowly.';
		const closing = 'The gate opened, slowly, at dawn.';
		const bases = [textHash(START), textHash(inFlight)];
		// The close-tab save lands first, then the older one arrives.
		expect(await saveSceneBody(db, sceneId, save({ bodyMd: closing, baseHashes: bases }))).toEqual(
			expect.objectContaining({ ok: true })
		);
		expect(await saveSceneBody(db, sceneId, save({ bodyMd: inFlight }))).toMatchObject({
			ok: false
		});
		expect((await stored()).bodyMd).toBe(closing);
	});

	it('keeps the replaced text in History when the writer keeps their own version', async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Desktop text.' }));
		const result = await saveSceneBody(
			db,
			sceneId,
			save({ bodyMd: 'Laptop text.', baseHashes: [textHash('Desktop text.')], overwrite: true })
		);
		expect(result).toMatchObject({ ok: true });
		expect((await stored()).bodyMd).toBe('Laptop text.');
		const bodies = (await history()).map((row) => row.bodyMd);
		expect(bodies).toContain('Desktop text.');
		expect(bodies.at(-1)).toBe('Laptop text.');
	});

	it('refuses a stale title from an editor that has not seen a rename elsewhere', async () => {
		// Another tab renamed the scene; this one still has the old title.
		await saveSceneBody(db, sceneId, save({ title: 'Iron Gate', titleHashes: [textHash('Gate')] }));
		const stale = await saveSceneBody(
			db,
			sceneId,
			save({ title: 'Gate', bodyMd: 'The gate opened!', titleHashes: [textHash('Gate')] })
		);
		expect(stale).toEqual({
			ok: false,
			conflict: { bodyMd: START, title: 'Iron Gate' },
			keptId: expect.any(String)
		});
		expect(await stored()).toMatchObject({ title: 'Iron Gate', bodyMd: START });
		// The same rename typed here goes through, and so does a save that knows it.
		expect(
			await saveSceneBody(
				db,
				sceneId,
				save({ title: 'Wooden Gate', titleHashes: [textHash('Iron Gate')] })
			)
		).toMatchObject({ ok: true });
		expect((await stored()).title).toBe('Wooden Gate');
	});

	it('refuses a title past the limit, after a conflict has kept the words', async () => {
		// Typed offline before there was a limit: the text beside it is not held back.
		expect(
			await saveSceneBody(db, sceneId, save({ title: 'x'.repeat(501), bodyMd: START }))
		).toMatchObject({ ok: true });
		await saveSceneBody(db, sceneId, save({ title: 'Gate' }));
		const long = 'x'.repeat(10_001);
		expect(await saveSceneBody(db, sceneId, save({ title: long }))).toEqual({
			ok: false,
			titleTooLong: true
		});
		expect(
			await saveSceneBody(db, sceneId, save({ title: long, bodyMd: 'X', baseHashes: ['stale'] }))
		).toMatchObject({ ok: false, keptId: expect.any(String) });
		expect(await kept()).toEqual([{ bodyMd: 'X', title: long }]);
	});

	it('keeps the refused title only when the save changed it', async () => {
		await saveSceneBody(db, sceneId, save({ title: 'Iron Gate', titleHashes: [textHash('Gate')] }));
		await saveSceneBody(db, sceneId, save({ title: 'Old Gate', titleHashes: [textHash('Gate')] }));
		await saveSceneBody(
			db,
			sceneId,
			save({ title: undefined, bodyMd: 'X', baseHashes: ['stale'] })
		);
		expect(await kept()).toEqual([
			{ bodyMd: START, title: 'Old Gate' },
			{ bodyMd: 'X', title: null }
		]);
	});

	it('tells a cleared title from one the save left alone, and restores each', async () => {
		await saveSceneBody(db, sceneId, save({ title: undefined, bodyMd: 'Elsewhere.' }));
		await saveSceneBody(db, sceneId, save({ title: null, bodyMd: 'Cleared.' }));
		await saveSceneBody(db, sceneId, save({ title: undefined, bodyMd: 'Untouched.' }));
		expect(await kept()).toEqual([
			{ bodyMd: 'Cleared.', title: '' },
			{ bodyMd: 'Untouched.', title: null }
		]);
		const rows = await db.select().from(refusedEdits).orderBy(asc(refusedEdits.createdAt));
		expect(await restoreRefusedEdit(db, ownerId, rows[1].id)).toMatchObject({ ok: true });
		expect(await stored()).toMatchObject({ title: 'Gate', bodyMd: 'Untouched.' });
		expect(await getHistoryEntry(db, ownerId, rows[0].id, 'scene', sceneId)).toMatchObject({
			label: 'title cleared'
		});
		expect(await restoreRefusedEdit(db, ownerId, rows[0].id)).toMatchObject({ ok: true });
		expect(await stored()).toMatchObject({ title: null, bodyMd: 'Cleared.' });
	});

	it('says so when the scene of a refused version is in the trash', async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Elsewhere.' }));
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Mine.' }));
		const [row] = await db.select().from(refusedEdits);
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		expect(await restoreRefusedEdit(db, ownerId, row.id)).toMatchObject({
			ok: false,
			reason: expect.stringContaining('in the trash')
		});
		expect(await kept()).toHaveLength(1);
	});

	it('leaves the title alone when the save names none', async () => {
		const result = await saveSceneBody(
			db,
			sceneId,
			save({ title: undefined, bodyMd: 'The gate opened wide.' })
		);
		expect(result).toMatchObject({ ok: true, bodyChanged: true });
		expect(await stored()).toMatchObject({ title: 'Gate', bodyMd: 'The gate opened wide.' });
	});

	it('lets a save through when the text already matches, whatever the fingerprint', async () => {
		const result = await saveSceneBody(db, sceneId, save({ baseHashes: ['stale'] }));
		expect(result).toMatchObject({ ok: true });
	});

	it('writes nothing when the text and title are unchanged', async () => {
		await saveSceneBody(db, sceneId, save({ title: 'Gate', bodyMd: 'The gate opened wide.' }));
		const before = await stored();
		const result = await saveSceneBody(
			db,
			sceneId,
			save({ title: 'Gate', bodyMd: 'The gate opened wide.', baseHashes: ['stale'] })
		);
		expect(result).toEqual({ ok: true, wordCount: 4, bodyChanged: false });
		expect((await stored()).updatedAt).toEqual(before.updatedAt);
		expect(await history()).toHaveLength(2);
	});

	it('saves a new title on unchanged text without touching History', async () => {
		// The mention index is current for the stored text.
		await pool.query('update scenes set mentions_indexed_at = now() where id = $1', [sceneId]);
		const result = await saveSceneBody(db, sceneId, save({ title: 'The Gate' }));
		expect(result).toMatchObject({ ok: true, bodyChanged: false });
		const row = await stored();
		expect(row.title).toBe('The Gate');
		// No rebuild is queued, so the index must not look stale.
		expect(row.mentionsIndexedAt!.getTime()).toBeGreaterThanOrEqual(row.updatedAt.getTime());
		expect(await history()).toEqual([]);
	});

	it('keeps a pending mention rebuild pending on a title-only save', async () => {
		await saveSceneBody(db, sceneId, save({ title: 'The Gate' }));
		expect((await stored()).mentionsIndexedAt).toBeNull();
	});

	it('reports a scene that is gone', async () => {
		const result = await saveSceneBody(db, crypto.randomUUID(), save({}));
		expect(result).toEqual({ ok: false, missing: true });
	});

	it('reports a trashed scene as gone instead of saving into it, keeping the text', async () => {
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		const result = await saveSceneBody(db, sceneId, save({ bodyMd: 'Late tab.' }));
		expect(result).toEqual({ ok: false, missing: true, inTrash: true });
		expect((await stored()).bodyMd).toBe(START);
		expect(await history()).toEqual([]);
		expect(await kept()).toEqual([{ bodyMd: 'Late tab.', title: '' }]);
		// History tells it apart from a conflict copy.
		expect(await listRefusedEdits(db, ownerId, 'scene', sceneId)).toMatchObject([
			{ waiting: false, inTrash: true }
		]);
	});

	it('reports a scene in a trashed story as gone', async () => {
		await db
			.update(stories)
			.set({ deletedAt: sql`now()` })
			.where(eq(stories.id, storyId));
		try {
			const result = await saveSceneBody(db, sceneId, save({ bodyMd: 'Late tab.' }));
			expect(result).toEqual({ ok: false, missing: true, inTrash: true });
			expect((await stored()).bodyMd).toBe(START);
			expect(await kept()).toEqual([{ bodyMd: 'Late tab.', title: '' }]);
		} finally {
			await db.update(stories).set({ deletedAt: null }).where(eq(stories.id, storyId));
		}
	});

	it('does not land a save that waited on the lock while a merge trashed the scene', async () => {
		// The merge holds the row lock and trashes the scene; the save queued
		// behind it must see the trash once the lock is free.
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		let locked!: () => void;
		const isLocked = new Promise<void>((resolve) => (locked = resolve));
		const merge = db.transaction(async (tx) => {
			await tx.select().from(scenes).where(eq(scenes.id, sceneId)).for('update');
			await tx
				.update(scenes)
				.set({ deletedAt: sql`now()` })
				.where(eq(scenes.id, sceneId));
			locked();
			await held;
		});
		await isLocked;
		const saving = saveSceneBody(db, sceneId, save({ bodyMd: 'Second tab.' }));
		await new Promise((resolve) => setTimeout(resolve, 50));
		release();
		await merge;
		expect(await saving).toEqual({ ok: false, missing: true, inTrash: true });
		expect((await stored()).bodyMd).toBe(START);
		expect(await kept()).toEqual([{ bodyMd: 'Second tab.', title: '' }]);
	});

	it('skips the check for a save without fingerprints', async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Elsewhere.' }));
		const result = await saveSceneBody(db, sceneId, save({ bodyMd: 'Old tab.', baseHashes: null }));
		expect(result).toMatchObject({ ok: true });
		expect((await stored()).bodyMd).toBe('Old tab.');
	});

	// #1334: the save sent as the page is left puts the text back as it was,
	// and lands before an older save still on its way. The fingerprints cannot
	// tell the two apart; the save numbers can.
	it('drops an older save from the same editor that lands after a later one', async () => {
		const editor = 'editor-copy-a';
		const before = await stored();
		const leave = await saveSceneBody(
			db,
			sceneId,
			save({ title: 'Gate', order: { source: editor, seq: 2 } })
		);
		expect(leave).toEqual({ ok: true, wordCount: 3, bodyChanged: false });
		// The older save was made from the same text, so its fingerprint matches.
		const late = await saveSceneBody(
			db,
			sceneId,
			save({ bodyMd: 'The gate opened wide.', order: { source: editor, seq: 1 } })
		);
		expect(late).toEqual({ ok: true, wordCount: 3, bodyChanged: false, superseded: true });
		const row = await stored();
		expect(row.bodyMd).toBe(START);
		expect(await history()).toEqual([]);
		// Keeping the order did not move the prose clock.
		expect(row.updatedAt).toEqual(before.updatedAt);
	});

	it('keeps the order without touching the prose clock, and takes a later save', async () => {
		const before = await stored();
		await saveSceneBody(
			db,
			sceneId,
			save({ title: 'Gate', order: { source: 'editor-copy-a', seq: 4 } })
		);
		const kept = await stored();
		expect(kept.updatedAt).toEqual(before.updatedAt);
		expect([kept.saveSource, kept.saveSeq]).toEqual(['editor-copy-a', 4]);
		const next = await saveSceneBody(
			db,
			sceneId,
			save({ bodyMd: 'The gate opened wide.', order: { source: 'editor-copy-a', seq: 5 } })
		);
		expect(next).toMatchObject({ ok: true, bodyChanged: true });
		// Another editor is held to its fingerprints, not to this one's number.
		const other = await saveSceneBody(
			db,
			sceneId,
			save({
				bodyMd: 'The gate shut.',
				baseHashes: [textHash('The gate opened wide.')],
				order: { source: 'editor-copy-b', seq: 1 }
			})
		);
		expect(other).toMatchObject({ ok: true, bodyChanged: true });
		expect((await stored()).saveSource).toBe('editor-copy-b');
	});

	it('keeps the order on a title-only save', async () => {
		await saveSceneBody(
			db,
			sceneId,
			save({ title: 'The Gate', order: { source: 'editor-copy-a', seq: 7 } })
		);
		const row = await stored();
		expect([row.title, row.saveSource, row.saveSeq]).toEqual(['The Gate', 'editor-copy-a', 7]);
		await saveSceneBody(db, sceneId, save({ title: 'Gate two' }));
		expect((await stored()).saveSeq).toBe(7);
	});

	it('leaves marker anchors alone when none are sent, and moves them when they are', async () => {
		const [marker] = await db
			.insert(sceneMarkers)
			.values({ sceneId, ownerId, anchorStart: 4, anchorEnd: 8 })
			.returning();
		await saveSceneBody(db, sceneId, save({ bodyMd: 'The gate opened at last.' }));
		let [row] = await db.select().from(sceneMarkers).where(eq(sceneMarkers.id, marker.id));
		expect([row.anchorStart, row.anchorEnd]).toEqual([4, 8]);

		await saveSceneBody(
			db,
			sceneId,
			save({
				bodyMd: 'A gate opened at last.',
				baseHashes: [textHash('The gate opened at last.')],
				anchors: [{ id: marker.id, anchorStart: 2, anchorEnd: 6 }]
			})
		);
		[row] = await db.select().from(sceneMarkers).where(eq(sceneMarkers.id, marker.id));
		expect([row.anchorStart, row.anchorEnd]).toEqual([2, 6]);
	});
});

describe('conflict copies (#2051)', () => {
	// A save refused because another device or tab changed the scene, as an
	// offline replay with no editor open would send it.
	async function refused(bodyMd: string) {
		const result = await saveSceneBody(db, sceneId, save({ bodyMd }));
		if (result.ok || !('keptId' in result) || !result.keptId)
			throw new Error('expected a conflict');
		return result.keptId;
	}
	const waiting = async () => (await listChangedElsewhere(db, ownerId, storyId)).map((r) => r.id);

	it('keeps the refused text as a copy that waits in the story list until the writer chooses', async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Typed on the laptop.' }));
		const id = await refused('Typed offline on the phone.');
		expect((await stored()).bodyMd).toBe('Typed on the laptop.');
		expect(await listChangedElsewhere(db, ownerId, storyId)).toEqual([
			{ id, sceneId, sceneTitle: null, createdAt: expect.any(Date), partial: false }
		]);
		expect(await listRefusedEdits(db, ownerId, 'scene', sceneId)).toMatchObject([
			{ id, waiting: true, inTrash: false }
		]);
		// Settled by an editor whose text then landed: not declined, so the same
		// text refused again waits again.
		expect(await settleRefusedEdit(db, ownerId, id)).toBe(true);
		expect(await waiting()).toEqual([]);
		expect(await refused('Typed offline on the phone.')).toBe(id);
		expect(await waiting()).toEqual([id]);
		// Keeping the scene's text overwrites nothing; the copy stays in History.
		expect(await settleRefusedEdit(db, ownerId, id, true)).toBe(true);
		expect(await waiting()).toEqual([]);
		expect((await stored()).bodyMd).toBe('Typed on the laptop.');
		expect(await listRefusedEdits(db, ownerId, 'scene', sceneId)).toMatchObject([
			{ id, waiting: false }
		]);
		// Refused again (a replay sent twice): still one copy, and not asked
		// about again, since the writer already kept the scene's text over it.
		expect(
			await saveSceneBody(db, sceneId, save({ bodyMd: 'Typed offline on the phone.' }))
		).toMatchObject({ ok: false, keptId: id, setAside: true });
		expect(await waiting()).toEqual([]);
	});

	it('lists every waiting copy of the story, past any list limit', async () => {
		const copies = Array.from({ length: 250 }, (_, i) => ({
			ownerId,
			entityType: 'scene' as const,
			entityId: sceneId,
			bodyMd: `Copy ${i}`,
			createdAt: new Date(Date.UTC(2026, 0, 1, 0, i))
		}));
		await db.insert(refusedEdits).values(copies);
		const listed = await listChangedElsewhere(db, ownerId, storyId);
		expect(listed).toHaveLength(250);
		// The oldest, the first the cap protects, is there.
		expect(listed.at(-1)?.createdAt.getTime()).toBe(Date.UTC(2026, 0, 1, 0, 0));
	});

	it('keeping the copy puts it in the scene and the other version in History', async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Typed on the laptop.' }));
		const id = await refused('Typed offline on the phone.');
		expect(await restoreRefusedEdit(db, ownerId, id)).toMatchObject({ ok: true });
		expect((await stored()).bodyMd).toBe('Typed offline on the phone.');
		expect(await history()).toContainEqual({
			bodyMd: 'Typed on the laptop.',
			reason: 'checkpoint'
		});
		expect(await waiting()).toEqual([]);
	});

	it('keeps the copy only over the text the writer compared it with', async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Typed on the laptop.' }));
		const id = await refused('Typed offline on the phone.');
		const seen = { baseHashes: [textHash('Typed on the laptop.')], titleHashes: [textHash('')] };
		// Changed again after the dialog opened: nothing is overwritten.
		await saveSceneBody(
			db,
			sceneId,
			save({ bodyMd: 'Laptop, later.', baseHashes: [textHash('Typed on the laptop.')] })
		);
		expect(await restoreRefusedEdit(db, ownerId, id, seen)).toMatchObject({
			ok: false,
			code: 'conflict'
		});
		expect((await stored()).bodyMd).toBe('Laptop, later.');
		expect(await waiting()).toEqual([id]);
		const now = { baseHashes: [textHash('Laptop, later.')], titleHashes: [textHash('')] };
		expect(await restoreRefusedEdit(db, ownerId, id, now)).toMatchObject({ ok: true });
		expect((await stored()).bodyMd).toBe('Typed offline on the phone.');
	});

	it('keeps no second copy of a save into the trash compared over a scene changed since', async () => {
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Into the trash.' }));
		await db.update(scenes).set({ deletedAt: null }).where(eq(scenes.id, sceneId));
		const [row] = await listRefusedEdits(db, ownerId, 'scene', sceneId);
		const stale = { baseHashes: [textHash('Not the text.')], titleHashes: [textHash('')] };
		expect(await restoreRefusedEdit(db, ownerId, row.id, stale)).toMatchObject({
			ok: false,
			code: 'conflict'
		});
		expect(await listRefusedEdits(db, ownerId, 'scene', sceneId)).toEqual([row]);
		expect(await waiting()).toEqual([]);
		// Not a conflict copy: nothing to settle, and its time in History stays.
		expect(await settleRefusedEdit(db, ownerId, row.id)).toBe(false);
		expect(await listRefusedEdits(db, ownerId, 'scene', sceneId)).toEqual([row]);
	});

	it('a copy of a scene merged into another waits in the merged scene', async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Typed on the laptop.' }));
		const id = await refused('Typed offline on the phone.');
		const first = await seedScene(db, storyId, { globalPosition: 0, bodyMd: 'Before.' });
		expect(await mergeScenes(db, ownerId, storyId, [first.id, sceneId])).toMatchObject({
			ok: true,
			targetSceneId: first.id
		});
		expect(await listChangedElsewhere(db, ownerId, storyId)).toMatchObject([
			{ id, sceneId: first.id }
		]);
		// It holds one part's text: it cannot replace the merged scene, waiting
		// or settled into History, only be copied from.
		const merged = await stored(first.id);
		expect(await restoreRefusedEdit(db, ownerId, id)).toMatchObject({
			ok: false,
			code: 'conflict'
		});
		expect((await stored(first.id)).bodyMd).toBe(merged.bodyMd);
		expect(await settleRefusedEdit(db, ownerId, id)).toBe(true);
		expect(await restoreRefusedEdit(db, ownerId, id)).toMatchObject({ code: 'conflict' });
		expect((await stored(first.id)).bodyMd).toBe(merged.bodyMd);
	});

	it('marks a refused save partial only when built on a text from before a merge or split', async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'One. Two.' }));
		const keptOn = async (bodyMd: string, base: string) => {
			const result = await saveSceneBody(
				db,
				sceneId,
				save({ bodyMd, baseHashes: [textHash(base)] })
			);
			if (result.ok || !('keptId' in result) || !result.keptId)
				throw new Error('expected a conflict');
			const [row] = await db.select().from(refusedEdits).where(eq(refusedEdits.id, result.keptId));
			// The answer says so too, so the editor offers no Keep mine (#2706).
			expect('partial' in result && result.partial === true).toBe(row.partial);
			return row.partial;
		};
		// Never merged or split: an ordinary conflict.
		expect(await keptOn('Typed.', 'Long ago.')).toBe(false);
		expect(await splitScene(db, ownerId, sceneId, 'One.'.length, undefined)).toMatchObject({
			ok: true
		});
		// A tab or device still on the text from before the split.
		expect(await keptOn('One. Two. Typed.', 'One. Two.')).toBe(true);
		// Tab A saves twice in a row (its autosaves share one History entry);
		// tab B built on A's first save meets an ordinary conflict.
		await saveSceneBody(db, sceneId, save({ bodyMd: 'One, A.', baseHashes: [textHash('One.')] }));
		await saveSceneBody(
			db,
			sceneId,
			save({ bodyMd: 'One, A2.', baseHashes: [textHash('One, A.')] })
		);
		expect(await keptOn('One, B.', 'One, A.')).toBe(false);
		// After a merge, only the merged text and what followed count: a stale tab
		// of the merged scene is partial, an editor built on the merged text is not.
		const other = await seedScene(db, storyId, { globalPosition: 9, bodyMd: 'Three.' });
		expect(await mergeScenes(db, ownerId, storyId, [sceneId, other.id])).toMatchObject({
			ok: true
		});
		expect(await keptOn('One, A3.', 'One, A2.')).toBe(true);
		// Any older text of the merged scene too (V1 before V2, then the merge).
		expect(await keptOn('One, A4.', 'One, A.')).toBe(true);
		const merged = (await stored()).bodyMd;
		await saveSceneBody(
			db,
			sceneId,
			save({ bodyMd: `${merged} More.`, baseHashes: [textHash(merged)] })
		);
		expect(await keptOn(`${merged} Mine.`, merged)).toBe(false);
	});

	// #2727 item 5: a merge that marked the copy partial after the restore read it.
	it('refuses to restore a copy marked partial by the time the scene is locked', async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Merged text.' }));
		const id = await refused('Old part.');
		await db.update(refusedEdits).set({ partial: true }).where(eq(refusedEdits.id, id));
		expect(
			await saveSceneBody(
				db,
				sceneId,
				save({ bodyMd: 'Old part.', baseHashes: null, overwrite: true, alreadyKept: id })
			)
		).toMatchObject({ ok: false, partial: true });
		expect((await stored()).bodyMd).toBe('Merged text.');
	});

	it("marks the merged scene's own copies, and a split scene's, as holding part of it", async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Typed on the laptop. Then more.' }));
		const id = await refused('Typed offline on the phone.');
		const partial = async () =>
			(await db.select().from(refusedEdits).where(eq(refusedEdits.id, id)))[0].partial;
		expect(await partial()).toBe(false);
		expect(
			await splitScene(db, ownerId, sceneId, 'Typed on the laptop.'.length, undefined)
		).toMatchObject({ ok: true });
		expect(await partial()).toBe(true);
		expect(await waiting()).toEqual([id]);
		// Refused again, the copy stays marked.
		expect(await refused('Typed offline on the phone.')).toBe(id);
		expect(await partial()).toBe(true);
	});

	// PR 2728 review 2: a copy already in History before the merge.
	it('does not restore a copy settled before a merge over the merged scene', async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Typed on the laptop.' }));
		const id = await refused('Typed offline on the phone.');
		expect(await settleRefusedEdit(db, ownerId, id, true)).toBe(true);
		const other = await seedScene(db, storyId, { globalPosition: 9, bodyMd: 'Three.' });
		expect(await mergeScenes(db, ownerId, storyId, [sceneId, other.id])).toMatchObject({
			ok: true
		});
		const merged = (await stored()).bodyMd;
		expect(
			await restoreRefusedEdit(db, ownerId, id, {
				baseHashes: [textHash(merged)],
				titleHashes: null
			})
		).toMatchObject({ ok: false, code: 'conflict' });
		expect((await stored()).bodyMd).toBe(merged);
	});

	it('settles a copy of the text a split or merge leaves the scene holding', async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Typed on the laptop. Then more.' }));
		await refused('Typed on the laptop.');
		expect(
			await splitScene(db, ownerId, sceneId, 'Typed on the laptop.'.length, undefined)
		).toMatchObject({ ok: true });
		expect(await waiting()).toEqual([]);
		// A copy typed elsewhere as the two scenes read once merged.
		await refused('Typed on the laptop.\n\nThree.');
		const other = await seedScene(db, storyId, { globalPosition: 9, bodyMd: 'Three.' });
		expect(await mergeScenes(db, ownerId, storyId, [sceneId, other.id])).toMatchObject({
			ok: true
		});
		expect((await stored()).bodyMd).toBe('Typed on the laptop.\n\nThree.');
		expect(await waiting()).toEqual([]);
	});

	it('settles a copy of the text the scene already holds', async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Typed on the laptop.' }));
		const id = await refused('Typed offline on the phone.');
		expect(await waiting()).toEqual([id]);
		// The same text reached the scene another way (a save sent twice).
		await saveSceneBody(
			db,
			sceneId,
			save({
				bodyMd: 'Typed offline on the phone.',
				baseHashes: [textHash('Typed on the laptop.')]
			})
		);
		expect(await waiting()).toEqual([]);
		// Settled, not hidden: it stays out once the scene moves on.
		await saveSceneBody(
			db,
			sceneId,
			save({ bodyMd: 'Later.', baseHashes: [textHash('Typed offline on the phone.')] })
		);
		expect(await waiting()).toEqual([]);
		expect(await listRefusedEdits(db, ownerId, 'scene', sceneId)).toMatchObject([
			{ id, waiting: false }
		]);
		// Refused again over the newer text: a conflict again, so it waits again.
		expect(await refused('Typed offline on the phone.')).toBe(id);
		expect(await waiting()).toEqual([id]);
	});

	it("lists only the writer's own copies of live scenes, and no save into the trash", async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Typed on the laptop.' }));
		const id = await refused('Typed offline on the phone.');
		const stranger = await seedUser(db, { email: 'stranger@example.com', displayName: 'X' });
		expect(await listChangedElsewhere(db, stranger.id, storyId)).toEqual([]);
		expect(await settleRefusedEdit(db, stranger.id, id)).toBe(false);
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Into the trash.' }));
		expect(await waiting()).toEqual([]);
		await db.update(scenes).set({ deletedAt: null }).where(eq(scenes.id, sceneId));
		expect(await waiting()).toEqual([id]);
	});
});

// #1139, #1194: stored stamps come from the database clock, so an app server
// whose clock runs ahead (or behind) cannot order two writes the wrong way.
describe('saves stamp the database clock', () => {
	const dbTime = async () =>
		new Date((await pool.query<{ at: string }>('select clock_timestamp() as at')).rows[0].at);

	async function withAppClockAhead(run: () => Promise<void>) {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(Date.now() + 3_600_000);
		try {
			await run();
		} finally {
			vi.useRealTimers();
		}
	}

	it('a title-only save stamps updated_at and the mention index from the database', async () => {
		await pool.query('update scenes set mentions_indexed_at = updated_at where id = $1', [sceneId]);
		const before = await dbTime();
		await withAppClockAhead(async () => {
			expect((await saveSceneBody(db, sceneId, save({ title: 'Renamed' }))).ok).toBe(true);
		});
		const after = await dbTime();
		const row = await stored();
		expect(row.title).toBe('Renamed');
		for (const at of [row.updatedAt, row.mentionsIndexedAt!, row.touchedAt!]) {
			expect(at.getTime()).toBeGreaterThanOrEqual(before.getTime());
			expect(at.getTime()).toBeLessThanOrEqual(after.getTime());
		}
	});

	it('a body save stamps updated_at from the database', async () => {
		const before = await dbTime();
		await withAppClockAhead(async () => {
			expect((await saveSceneBody(db, sceneId, save({ bodyMd: 'The gate shut.' }))).ok).toBe(true);
		});
		const after = await dbTime();
		const { updatedAt } = await stored();
		expect(updatedAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
		expect(updatedAt.getTime()).toBeLessThanOrEqual(after.getTime());
	});
});

describe('a save to a scene in the trash', () => {
	it("keeps nothing older than the copy's last save before the trash, or already kept", async () => {
		await saveSceneBody(
			db,
			sceneId,
			save({ bodyMd: 'Newer.', order: { source: 'stale-tab-1', seq: 5 } })
		);
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		const late = await saveSceneBody(
			db,
			sceneId,
			save({ bodyMd: 'Older.', baseHashes: null, order: { source: 'stale-tab-1', seq: 4 } })
		);
		expect(late).toEqual({ ok: false, missing: true, inTrash: true });
		// A refused edit being restored is kept already.
		const restore = await saveSceneBody(
			db,
			sceneId,
			save({ bodyMd: 'Restored.', baseHashes: null, alreadyKept: crypto.randomUUID() })
		);
		expect(restore).toEqual({ ok: false, missing: true, inTrash: true });
		expect(await kept()).toEqual([]);
	});

	it("ages a copy's row from its latest save, whatever settled it before", async () => {
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		const typed = (bodyMd: string, seq: number) =>
			saveSceneBody(db, sceneId, save({ bodyMd, order: { source: 'trash-tab-1', seq } }));
		await typed('First.', 1);
		// As migration 0161 left rows written before it.
		await db
			.update(refusedEdits)
			.set({ settledAt: sql`now() - interval '80 days'` })
			.where(eq(refusedEdits.entityId, sceneId));
		await typed('Second.', 2);
		const [row] = await db.select().from(refusedEdits).where(eq(refusedEdits.entityId, sceneId));
		expect(row).toMatchObject({ bodyMd: 'Second.', settledAt: null });
	});

	it('takes the save as usual for a scene restored while it waited on the lock', async () => {
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		let locked!: () => void;
		const isLocked = new Promise<void>((resolve) => (locked = resolve));
		const restore = db.transaction(async (tx) => {
			await tx.select().from(scenes).where(eq(scenes.id, sceneId)).for('update');
			await tx.update(scenes).set({ deletedAt: null }).where(eq(scenes.id, sceneId));
			locked();
			await held;
		});
		await isLocked;
		const saving = saveSceneBody(db, sceneId, save({ bodyMd: 'Restored meanwhile.' }));
		// The live lookup passed the trashed row by; the trash path's lookup
		// (the one reading when it went to the trash) waits on the lock.
		for (;;) {
			const { rows } = await pool.query(
				`select 1 from pg_stat_activity where wait_event_type = 'Lock' and query like '%greatest(%'`
			);
			if (rows.length > 0) break;
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		release();
		await restore;
		expect(await saving).toMatchObject({ ok: true, bodyChanged: true });
		expect((await stored()).bodyMd).toBe('Restored meanwhile.');
		expect(await kept()).toEqual([]);
	});

	it('keeps an unnumbered save even when an older refused edit holds the same text', async () => {
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Same.', baseHashes: ['x'.repeat(32)] }));
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Same.' }));
		// Kept once for the trash: the same again adds nothing.
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Same.' }));
		expect((await kept()).map((row) => row.bodyMd)).toEqual(['Same.', 'Same.']);
	});

	it("leaves a copy's row as it was when the copy undoes back to the scene's text", async () => {
		const order = (seq: number) => ({ source: 'stale-tab-1', seq });
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		await saveSceneBody(db, sceneId, save({ title: 'Gate', bodyMd: 'Typo.', order: order(1) }));
		await saveSceneBody(db, sceneId, save({ title: 'Gate', bodyMd: START, order: order(2) }));
		expect((await kept()).map((row) => row.bodyMd)).toEqual(['Typo.']);
	});

	it('keeps a newer save of the copy that arrived before an older undo', async () => {
		const order = (seq: number) => ({ source: 'stale-tab-1', seq });
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		await saveSceneBody(db, sceneId, save({ title: 'Gate', bodyMd: 'Newer.', order: order(3) }));
		await saveSceneBody(db, sceneId, save({ title: 'Gate', bodyMd: START, order: order(2) }));
		expect((await kept()).map((row) => row.bodyMd)).toEqual(['Newer.']);
	});

	// #2727 item 6: "stays in History" holds for a copy just set aside.
	it('keeps a copy the writer just set aside however many saves into the trash follow', async () => {
		const declined = (await saveSceneBody(
			db,
			sceneId,
			save({ bodyMd: 'Set aside.', baseHashes: ['x'.repeat(32)] })
		)) as { keptId: string };
		// Settled long ago, then set aside: it counts from the setting aside.
		expect(await settleRefusedEdit(db, ownerId, declined.keptId)).toBe(true);
		await db
			.update(refusedEdits)
			.set({ settledAt: sql`now() - interval '2 days'` })
			.where(eq(refusedEdits.id, declined.keptId));
		expect(await settleRefusedEdit(db, ownerId, declined.keptId, true)).toBe(true);
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		for (let copy = 0; copy <= REFUSED_EDITS_PER_ITEM; copy++) {
			const order = { source: `flood-${copy}`, seq: 1 };
			await saveSceneBody(db, sceneId, save({ bodyMd: `Trash ${copy}.`, order }));
		}
		const ids = (
			await db
				.select({ id: refusedEdits.id })
				.from(refusedEdits)
				.where(eq(refusedEdits.entityId, sceneId))
		).map((row) => row.id);
		expect(ids).toContain(declined.keptId);
		expect(ids).toHaveLength(REFUSED_EDITS_PER_ITEM + 1);
		// And History lists it.
		const listed = await listRefusedEdits(db, ownerId, 'scene', sceneId);
		expect(listed.map((row) => row.id)).toContain(declined.keptId);
	});

	it('keeps the newest refused edits of every kind, and History lists them all', async () => {
		for (let i = 0; i < 15; i++) {
			await saveSceneBody(
				db,
				sceneId,
				save({ bodyMd: `Conflict ${i}.`, baseHashes: ['x'.repeat(32)] })
			);
		}
		// Chosen on as they came, so they count toward the cap (a waiting copy
		// never goes) in the order they were typed.
		await db.update(refusedEdits).set({ settledAt: refusedEdits.createdAt });
		for (let spell = 0; spell < 3; spell++) {
			await db
				.update(scenes)
				.set({ deletedAt: sql`now()` })
				.where(eq(scenes.id, sceneId));
			for (let copy = 0; copy < 10; copy++) {
				const order = { source: `spell-${spell}-copy-${copy}`, seq: 1 };
				await saveSceneBody(db, sceneId, save({ bodyMd: `Spell ${spell} copy ${copy}.`, order }));
			}
			await db.update(scenes).set({ deletedAt: null }).where(eq(scenes.id, sceneId));
		}
		const stored = await db
			.select({ id: refusedEdits.id })
			.from(refusedEdits)
			.where(eq(refusedEdits.entityId, sceneId));
		expect(stored).toHaveLength(REFUSED_EDITS_PER_ITEM);
		const listed = await listRefusedEdits(db, ownerId, 'scene', sceneId);
		expect(listed.map((row) => row.id).sort()).toEqual(stored.map((row) => row.id).sort());
		// 45 were kept in all: the oldest five went, whatever their kind.
		const texts = (await kept()).map((row) => row.bodyMd);
		expect(texts[0]).toBe('Conflict 5.');
		expect(texts.at(-1)).toBe('Spell 2 copy 9.');
	});

	it('keeps nothing for a save that changes nothing', async () => {
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		const idle = await saveSceneBody(db, sceneId, save({ title: 'Gate', bodyMd: START }));
		expect(idle).toEqual({ ok: false, missing: true, inTrash: true });
		expect(await kept()).toEqual([]);
	});

	it('keeps one row per editor copy, and every refused edit from before', async () => {
		const tab = (seq: number, source = 'stale-tab-1') => ({ source, seq });
		for (const text of ['Elsewhere one.', 'Elsewhere two.']) {
			await saveSceneBody(db, sceneId, save({ bodyMd: text, baseHashes: ['x'.repeat(32)] }));
		}
		await db
			.update(scenes)
			.set({ saveSource: 'live-tab-01', saveSeq: 7 })
			.where(eq(scenes.id, sceneId));
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		// Two stale copies alternate, more saves than the per-item limit.
		for (let seq = 1; seq <= 15; seq++) {
			await saveSceneBody(db, sceneId, save({ bodyMd: `One ${seq}.`, order: tab(seq) }));
			await saveSceneBody(
				db,
				sceneId,
				save({ bodyMd: `Two ${seq}.`, order: tab(seq, 'stale-tab-2') })
			);
		}
		// An older save of a copy arriving late changes nothing.
		await saveSceneBody(db, sceneId, save({ bodyMd: 'One 3.', order: tab(3) }));
		expect((await kept()).map((row) => row.bodyMd)).toEqual([
			'Elsewhere one.',
			'Elsewhere two.',
			'One 15.',
			'Two 15.'
		]);
		// The scene's live save order is left alone.
		expect(await stored()).toMatchObject({ saveSource: 'live-tab-01', saveSeq: 7 });
	});

	it('updates the newest row of a copy after a second trash moved the boundary', async () => {
		const order = (seq: number) => ({ source: 'stale-tab-1', seq });
		// Trash times come from the database clock, as in the app: a client Date
		// is cut to milliseconds and can fall before a row stamped just before it.
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		await saveSceneBody(db, sceneId, save({ bodyMd: 'Scene in the trash.', order: order(1) }));
		await db
			.update(stories)
			.set({ deletedAt: sql`now()` })
			.where(eq(stories.id, storyId));
		try {
			await saveSceneBody(db, sceneId, save({ bodyMd: 'Story in the trash.', order: order(2) }));
			await db.update(stories).set({ deletedAt: null }).where(eq(stories.id, storyId));
			// Both rows are since the scene's own trash now.
			await saveSceneBody(db, sceneId, save({ bodyMd: 'Latest.', order: order(3) }));
			expect((await kept()).map((row) => row.bodyMd)).toEqual(['Scene in the trash.', 'Latest.']);
		} finally {
			await db.update(stories).set({ deletedAt: null }).where(eq(stories.id, storyId));
		}
	});

	it('starts a new row for a copy once the scene went back and to the trash again', async () => {
		const order = (seq: number) => ({ source: 'stale-tab-1', seq });
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		await saveSceneBody(db, sceneId, save({ bodyMd: 'In the trash.', order: order(1) }));
		await db.update(scenes).set({ deletedAt: null }).where(eq(scenes.id, sceneId));
		const live = await saveSceneBody(db, sceneId, save({ bodyMd: 'Back.', order: order(2) }));
		expect(live).toMatchObject({ ok: true, bodyChanged: true });
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		await saveSceneBody(
			db,
			sceneId,
			save({ bodyMd: 'Trashed again.', baseHashes: [textHash('Back.')], order: order(3) })
		);
		expect((await kept()).map((row) => row.bodyMd)).toEqual(['In the trash.', 'Trashed again.']);
	});
});
