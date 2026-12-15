import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { scenes, stories, universes, users } from '../../src/lib/server/db/schema';
import { recordRevision, restoreRevision, SCENE_IN_TRASH } from '../../src/lib/server/revisions';
import { restoreDraftScene, saveDraft } from '../../src/lib/server/story-drafts';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

// #2571, #2572: the scene text writers outside the editor (review accept and
// undo, saved-draft restore, revision restore) refuse a scene in the trash,
// and check the story is live under the scene's lock, so a story trashed
// while they wait on it does not take the write.

process.env.APP_SECRET = process.env.APP_SECRET || 'scene-writer-liveness-secret';
const { createSuggestion, decideSuggestion, reviseAcceptedSuggestion, listSuggestions } =
	await import('../../src/lib/server/review');

const BODY = 'The quick brown fox jumps over the lazy dog.';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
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
		'truncate table review_suggestions, review_threads, story_drafts, revisions, scenes, stories, universes, users cascade'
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
// waits on the row trashes the story and lets go.
async function trashStoryWhileLocked<T>(write: () => Promise<T>): Promise<T> {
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
		await holder.query('update stories set deleted_at = now() where id = $1', [storyId]);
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

describe('a story trashed while the writer waits on the scene (#2572)', () => {
	it('takes no accept', async () => {
		const id = await suggestion();
		const result = await trashStoryWhileLocked(() =>
			decideSuggestion(db, ownerId, storyId, id, true)
		);
		expect(result.ok).toBe(false);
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
		expect(result.ok).toBe(false);
		expect(await sceneBody()).toBe(accepted);
	});

	it('takes no revision restore', async () => {
		const revisionId = await olderRevision();
		const result = await trashStoryWhileLocked(() =>
			restoreRevision(db, ownerId, revisionId, 'scene', sceneId)
		);
		expect(result).toEqual(SCENE_IN_TRASH);
		expect(await sceneBody()).toBe(BODY);
	});

	it('takes no saved-draft restore', async () => {
		const draftId = await savedDraftWith('Saved text.');
		const result = await trashStoryWhileLocked(() =>
			restoreDraftScene(db, storyId, draftId, sceneId)
		);
		expect(result).toMatchObject({ ok: false, code: 'conflict' });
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
		expect(await restoreDraftScene(db, storyId, draftId, sceneId)).toMatchObject({
			ok: false,
			code: 'conflict'
		});
		expect(await db.select().from(scenes).where(eq(scenes.storyId, storyId))).toHaveLength(1);
	});
});
