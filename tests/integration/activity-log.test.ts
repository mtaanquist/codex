import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { eq } from 'drizzle-orm';
import * as schema from '../../src/lib/server/db/schema';
import {
	characters,
	notes,
	revisions,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import { accountActivity } from '../../src/lib/server/activity-log';
import { ACTIVITY_PAGE_SIZE } from '../../src/lib/activity-log';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let otherId: string;
let storyId: string;
let sceneId: string;
let aliceId: string;
let noteId: string;

const now = new Date();
const todayNoon = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 12));
function daysAgo(days: number, hour = 12): Date {
	const date = new Date(todayNoon.getTime() - days * 24 * 60 * 60 * 1000);
	date.setUTCHours(hour);
	return date;
}
function dayOf(date: Date): string {
	return date.toISOString().slice(0, 10);
}

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table revisions, notes, scenes, chapters, characters, stories, universes, users cascade'
	);
	const [owner, other] = await db
		.insert(users)
		.values([
			{ email: 'activity@example.com', displayName: 'A', passwordHash: 'x', role: 'user' },
			{ email: 'other@example.com', displayName: 'O', passwordHash: 'x', role: 'user' }
		])
		.returning();
	ownerId = owner.id;
	otherId = other.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId, name: 'Harbour', slug: 'harbour' })
		.returning();
	const [story] = await db
		.insert(stories)
		.values({
			universeId: universe.id,
			ownerId,
			title: 'Alpha',
			slug: 'alpha',
			positionInSeries: 1
		})
		.returning();
	storyId = story.id;
	const [scene] = await db
		.insert(scenes)
		.values({ storyId, globalPosition: 1, title: 'Arrival', status: 'draft', wordCount: 0 })
		.returning();
	sceneId = scene.id;
	const [alice] = await db
		.insert(characters)
		.values({ universeId: universe.id, ownerId, name: 'Alice', bodyMd: '' })
		.returning();
	aliceId = alice.id;
	const [note] = await db
		.insert(notes)
		.values({ ownerId, storyId, title: 'Ideas', bodyMd: '' })
		.returning();
	noteId = note.id;

	const [otherUniverse] = await db
		.insert(universes)
		.values({ ownerId: otherId, name: 'Elsewhere', slug: 'elsewhere' })
		.returning();
	const [otherStory] = await db
		.insert(stories)
		.values({
			universeId: otherUniverse.id,
			ownerId: otherId,
			title: 'Theirs',
			positionInSeries: 1
		})
		.returning();
	const [otherScene] = await db
		.insert(scenes)
		.values({ storyId: otherStory.id, globalPosition: 1, status: 'draft', wordCount: 0 })
		.returning();

	await db.insert(revisions).values([
		// Before the window: the baseline for the scene.
		{ entityType: 'scene', entityId: sceneId, bodyMd: '', wordCount: 100, createdAt: daysAgo(40) },
		// Yesterday: two saves, the later one wins the day.
		{
			entityType: 'scene',
			entityId: sceneId,
			bodyMd: '',
			wordCount: 150,
			createdAt: daysAgo(1, 9)
		},
		{
			entityType: 'scene',
			entityId: sceneId,
			bodyMd: '',
			wordCount: 180,
			createdAt: daysAgo(1, 15)
		},
		// Today: words cut.
		{ entityType: 'scene', entityId: sceneId, bodyMd: '', wordCount: 170, createdAt: daysAgo(0) },
		// An entity first saved in the window counts from zero; a null count
		// is read from the body.
		{
			entityType: 'character',
			entityId: aliceId,
			bodyMd: 'A sailor from the harbour.',
			wordCount: null,
			createdAt: daysAgo(2)
		},
		{ entityType: 'note', entityId: noteId, bodyMd: '', wordCount: 12, createdAt: daysAgo(0) },
		// A save that left the count alone (a rename, a relationship) is not shown.
		{ entityType: 'character', entityId: aliceId, bodyMd: '', wordCount: 5, createdAt: daysAgo(1) },
		// Someone else's work never shows.
		{
			entityType: 'scene',
			entityId: otherScene.id,
			bodyMd: '',
			wordCount: 999,
			createdAt: daysAgo(0)
		}
	]);
});

afterAll(async () => {
	await pool.end();
});

describe('accountActivity', () => {
	it('lists each item per day with its change in words, newest first', async () => {
		const activity = await accountActivity(db, ownerId, 'UTC');
		expect(activity.hasMore).toBe(false);
		expect(
			activity.rows.map((row) => [row.kind, row.day, row.change, row.name, row.context])
		).toEqual([
			['note', dayOf(daysAgo(0)), 12, 'Ideas', 'Alpha'],
			['scene', dayOf(daysAgo(0)), -10, 'Arrival', 'Alpha'],
			['scene', dayOf(daysAgo(1)), 80, 'Arrival', 'Alpha'],
			['character', dayOf(daysAgo(2)), 5, 'Alice', 'Harbour']
		]);
		const scene = activity.rows.find((row) => row.kind === 'scene')!;
		expect(scene.storySlug).toBe('alpha');
		expect(scene.universeSlug).toBe('harbour');
	});

	it('leaves out a trashed story', async () => {
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, storyId));
		const activity = await accountActivity(db, ownerId, 'UTC');
		expect(activity.rows.map((row) => row.kind)).toEqual(['character']);
	});

	it('pages past the first page', async () => {
		const extra = await db
			.insert(notes)
			.values(
				Array.from({ length: ACTIVITY_PAGE_SIZE }, (_, i) => ({
					ownerId,
					storyId,
					title: `Note ${i}`,
					bodyMd: ''
				}))
			)
			.returning();
		await db.insert(revisions).values(
			extra.map((note) => ({
				entityType: 'note' as const,
				entityId: note.id,
				bodyMd: '',
				wordCount: 1,
				createdAt: daysAgo(5)
			}))
		);
		const first = await accountActivity(db, ownerId, 'UTC');
		expect(first.rows).toHaveLength(ACTIVITY_PAGE_SIZE);
		expect(first.hasMore).toBe(true);
		const second = await accountActivity(db, ownerId, 'UTC', 1);
		expect(second.rows).toHaveLength(4);
		expect(second.hasMore).toBe(false);
		// A huge page number is clamped, not an error.
		expect((await accountActivity(db, ownerId, 'UTC', 1e12)).rows).toEqual([]);
	});
});
