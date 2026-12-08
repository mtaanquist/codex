import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import { chapters, scenes, stories, universes, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';

// Reopening a story where the writer left off (#2236): the last-place route
// records the open scene and caret, and the Write page opens on it when no
// scene is named.

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const writePage = await import('../../src/routes/stories/[id]/+page.server');
const placeRoute = await import('../../src/routes/api/stories/[id]/last-place/+server');
const { trashScene } = await import('../../src/lib/server/scene-lifecycle');

const LONG_AGO = new Date('2026-01-01T00:00:00Z');

let ownerId: string;
let strangerId: string;
let storyId: string;
let otherStoryId: string;
let firstId: string;
let lastId: string;
let otherSceneId: string;

function put(body: unknown, as = ownerId, story = storyId) {
	return placeRoute.PUT({
		params: { id: story },
		request: new Request('http://localhost/', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		}),
		locals: { user: { id: as }, session: null }
	} as never);
}

async function status(response: Response | Promise<Response>): Promise<number> {
	try {
		return (await response).status;
	} catch (err) {
		return (err as { status: number }).status;
	}
}

async function openBare(search = '') {
	return (await writePage.load({
		params: { id: storyId },
		url: new URL(`http://localhost/stories/${storyId}${search}`),
		locals: { user: { id: ownerId, displayName: 'O' }, session: null },
		cookies: { get: vi.fn(), set: vi.fn(), delete: vi.fn(), getAll: vi.fn(() => []) }
	} as never)) as {
		selectedScene: { id: string } | null;
		resumeAt: { sceneId: string; offset: number } | null;
	};
}

async function storyRow() {
	const [row] = await db.select().from(stories).where(eq(stories.id, storyId));
	return row;
}

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table users cascade');
	const [owner, stranger] = await db
		.insert(users)
		.values([
			{ email: 'place@example.com', displayName: 'O', passwordHash: 'x', role: 'user' },
			{ email: 'other@example.com', displayName: 'S', passwordHash: 'x', role: 'user' }
		])
		.returning();
	ownerId = owner.id;
	strangerId = stranger.id;
	const [universe] = await db.insert(universes).values({ ownerId, name: 'Fen' }).returning();
	const [story, other] = await db
		.insert(stories)
		.values([
			{ universeId: universe.id, ownerId, title: 'Reeds', slug: 'reeds', updatedAt: LONG_AGO },
			{ universeId: universe.id, ownerId, title: 'Other', slug: 'other' }
		])
		.returning();
	storyId = story.id;
	otherStoryId = other.id;
	const [one, four] = await db
		.insert(chapters)
		.values([
			{ storyId, position: 1 },
			{ storyId, position: 4 }
		])
		.returning();
	const rows = await db
		.insert(scenes)
		.values([
			{ storyId, chapterId: one.id, positionInChapter: 1, globalPosition: 1, bodyMd: 'Early.' },
			{ storyId, chapterId: four.id, positionInChapter: 1, globalPosition: 2, bodyMd: 'Late.' }
		])
		.returning({ id: scenes.id });
	[firstId, lastId] = rows.map((r) => r.id);
	// The final chapter's scene was edited last, as when drafting at the end.
	await pool.query('update scenes set touched_at = $1 where id = $2', [LONG_AGO, firstId]);
	const [otherChapter] = await db
		.insert(chapters)
		.values({ storyId: otherStoryId, position: 1 })
		.returning();
	const [otherScene] = await db
		.insert(scenes)
		.values({
			storyId: otherStoryId,
			chapterId: otherChapter.id,
			positionInChapter: 1,
			globalPosition: 1,
			bodyMd: 'Elsewhere.'
		})
		.returning({ id: scenes.id });
	otherSceneId = otherScene.id;
});

describe('reopening a story where the writer left off', () => {
	it('opens the last edited scene when nothing was recorded', async () => {
		const data = await openBare();
		expect(data.selectedScene?.id).toBe(lastId);
		expect(data.resumeAt).toBeNull();
	});

	it('opens the scene last opened, with its caret, even when another was edited later', async () => {
		expect(await status(put({ sceneId: firstId, offset: null }))).toBe(204);
		expect(await status(put({ sceneId: firstId, offset: 4 }))).toBe(204);
		const data = await openBare();
		expect(data.selectedScene?.id).toBe(firstId);
		expect(data.resumeAt).toEqual({ sceneId: firstId, offset: 4 });
	});

	it('gives no caret to put back when a scene is named', async () => {
		await put({ sceneId: firstId, offset: 4 });
		const data = await openBare(`?scene=${firstId}`);
		expect(data.selectedScene?.id).toBe(firstId);
		expect(data.resumeAt).toBeNull();
	});

	it('keeps the caret when the same scene is opened again, and clears it for another', async () => {
		await put({ sceneId: firstId, offset: 4 });
		await put({ sceneId: firstId, offset: null });
		expect((await storyRow()).lastSceneOffset).toBe(4);
		await put({ sceneId: lastId, offset: null });
		const row = await storyRow();
		expect(row.lastSceneId).toBe(lastId);
		expect(row.lastSceneOffset).toBeNull();
	});

	it('does not count as editing the story', async () => {
		await put({ sceneId: firstId, offset: 2 });
		expect((await storyRow()).updatedAt.toISOString()).toBe(LONG_AGO.toISOString());
		const [scene] = await db
			.select({ touchedAt: scenes.touchedAt })
			.from(scenes)
			.where(eq(scenes.id, firstId));
		expect(scene.touchedAt?.toISOString()).toBe(LONG_AGO.toISOString());
	});

	it('falls back to the last edited scene when the recorded one is trashed', async () => {
		await put({ sceneId: firstId, offset: 4 });
		expect(await trashScene(db, ownerId, firstId)).toBe(true);
		const data = await openBare();
		expect(data.selectedScene?.id).toBe(lastId);
		expect(data.resumeAt).toBeNull();
	});

	it('refuses a scene from another story, a trashed scene, and bad input', async () => {
		expect(await status(put({ sceneId: otherSceneId, offset: 0 }))).toBe(404);
		expect(await trashScene(db, ownerId, firstId)).toBe(true);
		expect(await status(put({ sceneId: firstId, offset: 0 }))).toBe(404);
		expect(await status(put({ sceneId: 'nope', offset: 0 }))).toBe(400);
		expect(await status(put({ sceneId: lastId, offset: -1 }))).toBe(400);
		expect(await status(put({ sceneId: lastId, offset: 1.5 }))).toBe(400);
		expect(await status(put({ sceneId: lastId }))).toBe(400);
		expect((await storyRow()).lastSceneId).toBeNull();
	});

	it("refuses another writer's story", async () => {
		expect(await status(put({ sceneId: firstId, offset: 0 }, strangerId))).toBe(404);
		expect((await storyRow()).lastSceneId).toBeNull();
	});
});
