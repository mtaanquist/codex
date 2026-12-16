import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	assistantDrafts,
	refusedEdits,
	reviewSuggestions,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import {
	recordRevision,
	restoreRevision,
	SCENE_IN_TRASH,
	STORY_IN_TRASH
} from '../../src/lib/server/revisions';
import { saveSceneBody } from '../../src/lib/server/scene-save';
import { fillSceneFromDraft } from '../../src/lib/server/scene-drafts';
import { restoreDraftScene, saveDraft } from '../../src/lib/server/story-drafts';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

// #2571, #2572, #2576: the scene text writers (the autosave, review accept and
// undo, saved-draft restore, revision restore) refuse a scene in the trash,
// and check the story is live under the scene's lock, so a story or universe
// trashed while they wait on it does not take the write.

// Lets a test stand in for storyLive's next answers, to force a race between
// statements of one transaction; it passes through otherwise.
const liveness = vi.hoisted(() => ({ next: [] as (() => Promise<boolean>)[] }));
vi.mock('../../src/lib/server/universe-scope', async (importOriginal) => {
	const real = await importOriginal<typeof import('../../src/lib/server/universe-scope')>();
	return {
		...real,
		storyLive: (...args: Parameters<typeof real.storyLive>) =>
			liveness.next.shift()?.() ?? real.storyLive(...args)
	};
});

process.env.APP_SECRET = process.env.APP_SECRET || 'scene-writer-liveness-secret';
const { createSuggestion, decideSuggestion, reviseAcceptedSuggestion, listSuggestions } =
	await import('../../src/lib/server/review');

const BODY = 'The quick brown fox jumps over the lazy dog.';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let universeId: string;
let storyId: string;
let sceneId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table review_suggestions, review_threads, story_drafts, refused_edits, revisions, scenes, stories, universes, users cascade'
	);
	const [owner] = await db
		.insert(users)
		.values({ email: 'live@example.com', displayName: 'L', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	ownerId = owner.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId, name: 'U' })
		.returning({ id: universes.id });
	universeId = universe.id;
	const [story] = await db
		.insert(stories)
		.values({ universeId: universe.id, ownerId, title: 'S' })
		.returning({ id: stories.id });
	storyId = story.id;
	const [scene] = await db
		.insert(scenes)
		.values({ storyId, globalPosition: 1, bodyMd: BODY })
		.returning({ id: scenes.id });
	sceneId = scene.id;
});

afterEach(() => {
	liveness.next.length = 0;
});

afterAll(async () => {
	await pool.end();
});

async function sceneBody(): Promise<string> {
	const [row] = await db
		.select({ bodyMd: scenes.bodyMd })
		.from(scenes)
		.where(eq(scenes.id, sceneId));
	return row.bodyMd;
}

// A ready Assistant draft for the scene, emptied so the draft may fill it.
async function readyDraft(): Promise<{ id: string }> {
	await db.update(scenes).set({ bodyMd: '' }).where(eq(scenes.id, sceneId));
	const [draft] = await db
		.insert(assistantDrafts)
		.values({
			userId: ownerId,
			storyId,
			sceneId,
			brief: 'Brief.',
			targetWords: 500,
			status: 'ready',
			textMd: 'Drafted text.'
		})
		.returning({ id: assistantDrafts.id });
	return draft;
}

async function draftStatus(id: string): Promise<string> {
	const [row] = await db
		.select({ status: assistantDrafts.status })
		.from(assistantDrafts)
		.where(eq(assistantDrafts.id, id));
	return row.status;
}

async function suggestion(): Promise<string> {
	const start = (await sceneBody()).indexOf('quick');
	const made = await createSuggestion(db, {
		storyId,
		sceneId,
		author: { assistant: true },
		range: { start, end: start + 'quick'.length },
		replacement: 'swift'
	});
	if (!made.ok) throw new Error(made.reason);
	return made.suggestionId;
}

async function olderRevision(): Promise<string> {
	const revision = await recordRevision(db, 'scene', sceneId, 'Older text.', 'checkpoint');
	return revision.id!;
}

async function savedDraftWith(text: string): Promise<string> {
	await db.update(scenes).set({ bodyMd: text }).where(eq(scenes.id, sceneId));
	const saved = await saveDraft(db, ownerId, storyId, { label: 'Before', note: '' });
	if (!saved.ok) throw new Error(saved.reason);
	await db.update(scenes).set({ bodyMd: BODY }).where(eq(scenes.id, sceneId));
	return saved.id;
}

// Holds the scene's row as an autosave would, starts the write, and once it
// waits on the row trashes the story (or its universe) and lets go.
async function trashStoryWhileLocked<T>(
	write: () => Promise<T>,
	trash = 'update stories set deleted_at = now() where id = $1'
): Promise<T> {
	const holder = await pool.connect();
	try {
		await holder.query('begin');
		await holder.query('select id from scenes where id = $1 for update', [sceneId]);
		const written = write();
		await expect
			.poll(
				async () =>
					(
						await pool.query(
							`select count(*)::int as n from pg_stat_activity
							where datname = current_database() and wait_event_type = 'Lock'`
						)
					).rows[0].n,
				{ timeout: 3000 }
			)
			.toBeGreaterThan(0);
		await holder.query(trash, [trash.includes('universes') ? universeId : storyId]);
		await holder.query('commit');
		return await written;
	} finally {
		holder.release();
	}
}

describe('a scene in the trash', () => {
	it('takes no revision restore (#2571)', async () => {
		const revisionId = await olderRevision();
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		expect(await restoreRevision(db, ownerId, revisionId, 'scene', sceneId)).toEqual(
			SCENE_IN_TRASH
		);
		expect(await sceneBody()).toBe(BODY);
	});
});

describe('a story in the trash', () => {
	it('is named when a revision restore comes for one of its scenes', async () => {
		const revisionId = await olderRevision();
		await db
			.update(stories)
			.set({ deletedAt: sql`now()` })
			.where(eq(stories.id, storyId));
		expect(await restoreRevision(db, ownerId, revisionId, 'scene', sceneId)).toEqual(
			STORY_IN_TRASH
		);
		expect(await sceneBody()).toBe(BODY);
	});

	it('is named when a suggestion in it is decided or an accept undone (#2584)', async () => {
		const accepted = await suggestion();
		expect(await decideSuggestion(db, ownerId, storyId, accepted, true)).toMatchObject({
			ok: true
		});
		const body = await sceneBody();
		const start = body.indexOf('swift');
		const made = await createSuggestion(db, {
			storyId,
			sceneId,
			author: { assistant: true },
			range: { start, end: start + 'swift'.length },
			replacement: 'fast'
		});
		if (!made.ok) throw new Error(made.reason);
		const pending = made.suggestionId;
		const seen = (await listSuggestions(db, storyId)).find((s) => s.id === accepted)!.stamp;
		await db
			.update(stories)
			.set({ deletedAt: sql`now()` })
			.where(eq(stories.id, storyId));
		const refused = { ok: false, reason: STORY_IN_TRASH.reason };
		expect(await decideSuggestion(db, ownerId, storyId, pending, true)).toEqual(refused);
		expect(await decideSuggestion(db, ownerId, storyId, pending, false)).toEqual(refused);
		expect(
			await reviseAcceptedSuggestion(db, ownerId, storyId, accepted, { undo: true }, seen)
		).toEqual(refused);
		// Not the owner: still nothing to see.
		expect(await decideSuggestion(db, crypto.randomUUID(), storyId, pending, true)).toEqual({
			ok: false,
			reason: 'That suggestion does not exist.'
		});
		expect(await sceneBody()).toBe(body);
		const [still] = await db
			.select({ status: reviewSuggestions.status })
			.from(reviewSuggestions)
			.where(eq(reviewSuggestions.id, pending));
		expect(still.status).toBe('pending');
	});

	it('is named when its universe is in the trash and a suggestion is decided', async () => {
		const id = await suggestion();
		await db
			.update(universes)
			.set({ deletedAt: sql`now()` })
			.where(eq(universes.id, universeId));
		expect(await decideSuggestion(db, ownerId, storyId, id, true)).toEqual({
			ok: false,
			reason: STORY_IN_TRASH.reason
		});
		expect(await sceneBody()).toBe(BODY);
	});
});

describe('a story trashed while the writer waits on the scene (#2572)', () => {
	it('takes no accept', async () => {
		const id = await suggestion();
		const result = await trashStoryWhileLocked(() =>
			decideSuggestion(db, ownerId, storyId, id, true)
		);
		expect(result).toEqual({ ok: false, reason: STORY_IN_TRASH.reason });
		expect(await sceneBody()).toBe(BODY);
	});

	it('takes no undo of an accept', async () => {
		const id = await suggestion();
		expect(await decideSuggestion(db, ownerId, storyId, id, true)).toMatchObject({ ok: true });
		const accepted = await sceneBody();
		const seen = (await listSuggestions(db, storyId)).find((s) => s.id === id)!.stamp;
		const result = await trashStoryWhileLocked(() =>
			reviseAcceptedSuggestion(db, ownerId, storyId, id, { undo: true }, seen)
		);
		expect(result).toEqual({ ok: false, reason: STORY_IN_TRASH.reason });
		expect(await sceneBody()).toBe(accepted);
	});

	it('takes no revision restore', async () => {
		const revisionId = await olderRevision();
		const result = await trashStoryWhileLocked(() =>
			restoreRevision(db, ownerId, revisionId, 'scene', sceneId)
		);
		expect(result).toEqual(STORY_IN_TRASH);
		expect(await sceneBody()).toBe(BODY);
	});

	it('takes no saved-draft restore', async () => {
		const draftId = await savedDraftWith('Saved text.');
		const result = await trashStoryWhileLocked(() =>
			restoreDraftScene(db, storyId, draftId, sceneId)
		);
		expect(result).toEqual(STORY_IN_TRASH);
		expect(await sceneBody()).toBe(BODY);
	});

	it('keeps an autosave as a refused edit (#2576)', async () => {
		const result = await trashStoryWhileLocked(() =>
			saveSceneBody(db, sceneId, {
				bodyMd: 'Typed while the story went to the trash.',
				anchors: null,
				baseHashes: null,
				overwrite: false
			})
		);
		expect(result).toEqual({ ok: false, missing: true, inTrash: true });
		expect(await sceneBody()).toBe(BODY);
		const kept = await db.select().from(refusedEdits).where(eq(refusedEdits.entityId, sceneId));
		expect(kept.map((row) => row.bodyMd)).toEqual(['Typed while the story went to the trash.']);
	});

	it('takes no Assistant draft fill, and keeps no refused edit (#2615)', async () => {
		const draft = await readyDraft();
		const result = await trashStoryWhileLocked(() => fillSceneFromDraft(db, ownerId, draft.id));
		expect(result).toEqual(STORY_IN_TRASH);
		expect(await sceneBody()).toBe('');
		expect(await db.select().from(refusedEdits)).toEqual([]);
		expect(await draftStatus(draft.id)).toBe('ready');
	});

	it('names the trash a draft fill finds before it locks anything (#2650)', async () => {
		const draft = await readyDraft();
		await db
			.update(stories)
			.set({ deletedAt: sql`now()` })
			.where(eq(stories.id, storyId));
		expect(await fillSceneFromDraft(db, ownerId, draft.id)).toEqual(STORY_IN_TRASH);
		await db.update(stories).set({ deletedAt: null }).where(eq(stories.id, storyId));
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		expect(await fillSceneFromDraft(db, ownerId, draft.id)).toEqual(SCENE_IN_TRASH);
		expect(await db.select().from(refusedEdits)).toEqual([]);
		expect(await draftStatus(draft.id)).toBe('ready');
	});

	it('keeps an autosave when the story is restored and trashed again under it (#2631)', async () => {
		liveness.next.push(
			// A trash the lock waited on: the save then finds the story restored...
			async () => false,
			// ...and trashed again before it locks the scene live.
			async () => {
				await pool.query('update stories set deleted_at = now() where id = $1', [storyId]);
				return false;
			}
		);
		const result = await saveSceneBody(db, sceneId, {
			bodyMd: 'Typed between a restore and a trash.',
			anchors: null,
			baseHashes: null,
			overwrite: false
		});
		expect(liveness.next).toEqual([]);
		expect(result).toEqual({ ok: false, missing: true, inTrash: true });
		expect(await sceneBody()).toBe(BODY);
		const kept = await db.select().from(refusedEdits).where(eq(refusedEdits.entityId, sceneId));
		expect(kept.map((row) => row.bodyMd)).toEqual(['Typed between a restore and a trash.']);
	});

	it('lands an autosave when the story is live again after a second look (#2641)', async () => {
		// Twice a trash the lock waited on, and each time the story is found restored.
		liveness.next.push(
			async () => false,
			async () => false
		);
		const result = await saveSceneBody(db, sceneId, {
			bodyMd: 'Typed while the story came and went.',
			anchors: null,
			baseHashes: null,
			overwrite: false
		});
		expect(liveness.next).toEqual([]);
		expect(result).toMatchObject({ ok: true });
		expect(await sceneBody()).toBe('Typed while the story came and went.');
	});

	it('names the trash when the story goes there just before the fill saves (#2648)', async () => {
		const draft = await readyDraft();
		liveness.next.push(
			// The fill's own check finds the story live...
			async () => true,
			// ...and it is trashed before the save locks the scene.
			async () => {
				await pool.query('update stories set deleted_at = now() where id = $1', [storyId]);
				return false;
			}
		);
		expect(await fillSceneFromDraft(db, ownerId, draft.id)).toEqual(STORY_IN_TRASH);
		expect(liveness.next).toEqual([]);
		expect(await sceneBody()).toBe('');
		const kept = await db.select().from(refusedEdits).where(eq(refusedEdits.entityId, sceneId));
		expect(kept.map((row) => row.bodyMd)).toEqual(['Drafted text.']);
		expect(await draftStatus(draft.id)).toBe('ready');
	});

	it('takes no accept when the universe goes to the trash', async () => {
		const id = await suggestion();
		const result = await trashStoryWhileLocked(
			() => decideSuggestion(db, ownerId, storyId, id, true),
			'update universes set deleted_at = now() where id = $1'
		);
		expect(result).toEqual({ ok: false, reason: STORY_IN_TRASH.reason });
		expect(await sceneBody()).toBe(BODY);
	});

	it('takes no revision restore when the universe goes to the trash', async () => {
		const revisionId = await olderRevision();
		const result = await trashStoryWhileLocked(
			() => restoreRevision(db, ownerId, revisionId, 'scene', sceneId),
			'update universes set deleted_at = now() where id = $1'
		);
		expect(result).toEqual(STORY_IN_TRASH);
		expect(await sceneBody()).toBe(BODY);
	});

	it('makes no new scene from a saved draft in a trashed story', async () => {
		const draftId = await savedDraftWith('Saved text.');
		await db
			.update(scenes)
			.set({ deletedAt: sql`now()` })
			.where(eq(scenes.id, sceneId));
		await db
			.update(stories)
			.set({ deletedAt: sql`now()` })
			.where(eq(stories.id, storyId));
		expect(await restoreDraftScene(db, storyId, draftId, sceneId)).toEqual(STORY_IN_TRASH);
		expect(await db.select().from(scenes).where(eq(scenes.storyId, storyId))).toHaveLength(1);
	});
});
