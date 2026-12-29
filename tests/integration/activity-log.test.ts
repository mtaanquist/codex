import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { eq } from 'drizzle-orm';
import * as schema from '../../src/lib/server/db/schema';
import {
	characters,
	entityCategories,
	loreEntries,
	notes,
	places,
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
import { seedScene } from './seed';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let otherId: string;
let storyId: string;
let sceneId: string;
let aliceId: string;
let noteId: string;
let universeId: string;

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
		'truncate table revisions, notes, scenes, chapters, characters, places, lore_entries, entity_categories, stories, universes, users cascade'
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
	universeId = universe.id;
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
	const scene = await seedScene(db, storyId, {
		globalPosition: 1,
		title: 'Arrival',
		status: 'draft',
		wordCount: 0
	});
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
	const otherScene = await seedScene(db, otherStory.id, {
		globalPosition: 1,
		status: 'draft',
		wordCount: 0
	});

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
		// An entity first saved in the window has nothing to compare with; a
		// null count is read from the body.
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
			['note', dayOf(daysAgo(0)), null, 'Ideas', 'Alpha'],
			['scene', dayOf(daysAgo(0)), -10, 'Arrival', 'Alpha'],
			['scene', dayOf(daysAgo(1)), 80, 'Arrival', 'Alpha'],
			['character', dayOf(daysAgo(2)), null, 'Alice', 'Harbour']
		]);
		expect(activity.rows[0].words).toBe(12);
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

	it('leaves out a trashed scene, and a trashed universe with its entries and notes', async () => {
		await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, sceneId));
		const [universeNote] = await db
			.insert(notes)
			.values({ ownerId, universeId, title: 'Tides', bodyMd: '' })
			.returning();
		await db.insert(revisions).values({
			entityType: 'note',
			entityId: universeNote.id,
			bodyMd: '',
			wordCount: 3,
			createdAt: daysAgo(3)
		});
		expect((await accountActivity(db, ownerId, 'UTC')).rows.map((row) => row.name)).toEqual([
			'Ideas',
			'Alice',
			'Tides'
		]);
		await db.update(universes).set({ deletedAt: new Date() }).where(eq(universes.id, universeId));
		expect((await accountActivity(db, ownerId, 'UTC')).rows).toEqual([]);
	});

	it('leaves out scenes of a live story in a trashed universe', async () => {
		const kinds = async () =>
			(await accountActivity(db, ownerId, 'UTC')).rows.map((row) => row.kind);
		expect(await kinds()).toContain('scene');
		await db.update(universes).set({ deletedAt: new Date() }).where(eq(universes.id, universeId));
		expect(await kinds()).not.toContain('scene');
	});

	it("never shows another writer's entries or notes", async () => {
		const [theirs] = await db
			.insert(universes)
			.values({ ownerId: otherId, name: 'Theirs', slug: 'theirs' })
			.returning();
		const [category] = await db
			.insert(entityCategories)
			.values({ universeId: theirs.id, ownerId: otherId, name: 'Lore', sortOrder: 0 })
			.returning();
		const [character] = await db
			.insert(characters)
			.values({ universeId: theirs.id, ownerId: otherId, name: 'Bob', bodyMd: '' })
			.returning();
		const [place] = await db
			.insert(places)
			.values({ universeId: theirs.id, ownerId: otherId, name: 'Quay', bodyMd: '' })
			.returning();
		const [lore] = await db
			.insert(loreEntries)
			.values({
				universeId: theirs.id,
				ownerId: otherId,
				categoryId: category.id,
				title: 'Tide law',
				bodyMd: ''
			})
			.returning();
		const [note] = await db
			.insert(notes)
			.values({ ownerId: otherId, universeId: theirs.id, title: 'Plans', bodyMd: '' })
			.returning();
		await db.insert(revisions).values(
			[
				['character', character.id],
				['place', place.id],
				['lore_entry', lore.id],
				['note', note.id]
			].map(([entityType, entityId]) => ({
				entityType: entityType as 'character' | 'place' | 'lore_entry' | 'note',
				entityId,
				bodyMd: '',
				wordCount: 7,
				createdAt: daysAgo(0)
			}))
		);
		const names = (await accountActivity(db, ownerId, 'UTC')).rows.map((row) => row.name);
		expect(names).toEqual(['Ideas', 'Arrival', 'Arrival', 'Alice']);
		const own = (await accountActivity(db, otherId, 'UTC')).rows.map((row) => row.kind).sort();
		expect(own).toEqual(['character', 'lore_entry', 'note', 'place', 'scene']);
	});

	it('cuts the window at local midnight and files saves under the local day', async () => {
		const zone = 'America/Los_Angeles';
		const [category] = await db
			.insert(entityCategories)
			.values({ universeId, ownerId, name: 'Lore', sortOrder: 0 })
			.returning();
		const [place] = await db
			.insert(places)
			.values({ universeId, ownerId, name: 'Quay', bodyMd: '' })
			.returning();
		const [lore] = await db
			.insert(loreEntries)
			.values({ universeId, ownerId, categoryId: category.id, title: 'Tide law', bodyMd: '' })
			.returning();
		const local = (date: Date) => date.toLocaleDateString('en-CA', { timeZone: zone });
		// Local midnight 29 days back, as the server works it out.
		const { rows } = await pool.query<{ bound: Date }>(
			`select (((now() at time zone $1)::date - 29)::timestamp at time zone $1) as bound`,
			[zone]
		);
		const bound = rows[0].bound.getTime();
		const minute = 60 * 1000;
		// 03:00 UTC today is still yesterday evening in Los Angeles.
		const early = daysAgo(0, 3);
		await db.insert(revisions).values([
			{ entityType: 'place', entityId: place.id, bodyMd: '', wordCount: 10, createdAt: daysAgo(3) },
			{ entityType: 'place', entityId: place.id, bodyMd: '', wordCount: 25, createdAt: early },
			// Just before the window: the baseline. Just inside: the first day.
			{
				entityType: 'lore_entry',
				entityId: lore.id,
				bodyMd: '',
				wordCount: 50,
				createdAt: new Date(bound - minute)
			},
			{
				entityType: 'lore_entry',
				entityId: lore.id,
				bodyMd: '',
				wordCount: 60,
				createdAt: new Date(bound + minute)
			}
		]);
		const activity = await accountActivity(db, ownerId, zone);
		const placeRows = activity.rows.filter((row) => row.kind === 'place');
		expect(placeRows.map((row) => [row.day, row.change])).toEqual([
			[local(early), 15],
			[local(daysAgo(3)), null]
		]);
		const loreRows = activity.rows.filter((row) => row.kind === 'lore_entry');
		expect(loreRows.map((row) => [row.day, row.change])).toEqual([
			[local(new Date(bound + minute)), 10]
		]);
	});

	it('shows a note that belongs to no story or universe', async () => {
		const [loose] = await db
			.insert(notes)
			.values({ ownerId, title: 'Loose', bodyMd: 'One two.' })
			.returning();
		await db.insert(revisions).values({
			entityType: 'note',
			entityId: loose.id,
			bodyMd: 'One two.',
			wordCount: 2,
			createdAt: daysAgo(0)
		});
		const { rows } = await accountActivity(db, ownerId, 'UTC');
		expect(rows.find((row) => row.name === 'Loose')).toMatchObject({
			context: null,
			storySlug: null,
			universeSlug: null
		});
	});

	it('leaves out an empty first save', async () => {
		const [empty] = await db
			.insert(notes)
			.values({ ownerId, storyId, title: 'Blank', bodyMd: '' })
			.returning();
		await db.insert(revisions).values({
			entityType: 'note',
			entityId: empty.id,
			bodyMd: '',
			wordCount: 0,
			createdAt: daysAgo(0)
		});
		const names = (await accountActivity(db, ownerId, 'UTC')).rows.map((row) => row.name);
		expect(names).not.toContain('Blank');
	});

	it('falls back to UTC for a zone the database does not know', async () => {
		const activity = await accountActivity(db, ownerId, 'Nowhere/Atlantis');
		expect(activity.rows).toEqual((await accountActivity(db, ownerId, 'UTC')).rows);
	});
});
