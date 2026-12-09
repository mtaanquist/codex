import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { series, stories, universes, users } from '../../src/lib/server/db/schema';
import {
	createSeries,
	deleteSeries,
	listSeries,
	reorderSeries,
	setStorySeries,
	STORY_MOVED,
	storyReadingOrder,
	updateSeries
} from '../../src/lib/server/series';
import { restoreStory, trashStory } from '../../src/lib/server/story-lifecycle';
import { purgeUniverse } from '../../src/lib/server/universe-lifecycle';
import { purgeAccount } from '../../src/lib/server/account-deletion';
import { asc, sql } from 'drizzle-orm';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let otherId: string;
let universeId: string;
let otherUniverseId: string;
let bookIds: string[];

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

afterAll(async () => {
	await pool.end();
});

beforeEach(async () => {
	await pool.query('truncate table series, stories, universes, users cascade');
	const [owner] = await db
		.insert(users)
		.values({ email: 'series@example.com', displayName: 'S', passwordHash: 'x', role: 'user' })
		.returning();
	ownerId = owner.id;
	const [other] = await db
		.insert(users)
		.values({ email: 'other@example.com', displayName: 'O', passwordHash: 'x', role: 'user' })
		.returning();
	otherId = other.id;
	const [universe] = await db.insert(universes).values({ ownerId, name: 'U' }).returning();
	universeId = universe.id;
	const [second] = await db.insert(universes).values({ ownerId, name: 'V' }).returning();
	otherUniverseId = second.id;
	bookIds = [];
	for (const title of ['One', 'Two', 'Three']) {
		const [story] = await db
			.insert(stories)
			.values({ universeId, ownerId, title, slug: title.toLowerCase() })
			.returning();
		bookIds.push(story.id);
	}
});

async function newSeries(title = 'The Saga'): Promise<string> {
	const created = await createSeries(db, ownerId, universeId, { title, descriptionMd: null });
	if (!created?.ok) throw new Error('series not created');
	return created.id;
}

const titles = async (id: string) =>
	(await listSeries(db, universeId)).find((s) => s.id === id)!.stories.map((s) => s.title);

describe('series', () => {
	it('creates, renames and lists a series with its stories in order and numbered', async () => {
		const id = await newSeries();
		for (const book of [bookIds[1], bookIds[0]]) {
			expect(await setStorySeries(db, ownerId, book, id)).toEqual({ ok: true });
		}
		expect(await updateSeries(db, ownerId, id, { title: ' Saga ', descriptionMd: '  ' })).toEqual({
			ok: true
		});
		const [row] = await listSeries(db, universeId);
		expect(row.title).toBe('Saga');
		expect(row.descriptionMd).toBeNull();
		expect(row.stories.map((s) => [s.title, s.number])).toEqual([
			['Two', 1],
			['One', 2]
		]);
	});

	it('rejects an empty or overlong title', async () => {
		expect(
			await createSeries(db, ownerId, universeId, { title: ' ', descriptionMd: null })
		).toEqual({ ok: false, reason: 'The series needs a title.' });
		const long = await createSeries(db, ownerId, universeId, {
			title: 'x'.repeat(201),
			descriptionMd: null
		});
		expect(long?.ok).toBe(false);
	});

	it('does not let another user create, edit or join a series', async () => {
		expect(
			await createSeries(db, otherId, universeId, { title: 'Mine', descriptionMd: null })
		).toBeNull();
		const id = await newSeries();
		expect(await updateSeries(db, otherId, id, { title: 'X', descriptionMd: null })).toBeNull();
		expect(await setStorySeries(db, otherId, bookIds[0], id)).toBeNull();
		expect(await reorderSeries(db, otherId, id, [])).toBeNull();
		expect(await deleteSeries(db, otherId, id)).toBe(false);
	});

	it('only takes stories from its own universe', async () => {
		const [elsewhere] = await db
			.insert(stories)
			.values({ universeId: otherUniverseId, ownerId, title: 'Far', slug: 'far' })
			.returning();
		const id = await newSeries();
		expect(await setStorySeries(db, ownerId, elsewhere.id, id)).toEqual({
			ok: false,
			reason: 'Pick a series from this universe.'
		});
		const [row] = await db.select().from(stories).where(eq(stories.id, elsewhere.id));
		expect(row.seriesId).toBeNull();
	});

	it('keeps a story in place when it rejoins its own series, and clears it on leaving', async () => {
		const id = await newSeries();
		for (const book of bookIds) await setStorySeries(db, ownerId, book, id);
		await setStorySeries(db, ownerId, bookIds[0], id);
		expect(await titles(id)).toEqual(['One', 'Two', 'Three']);
		await setStorySeries(db, ownerId, bookIds[0], null);
		const [row] = await db.select().from(stories).where(eq(stories.id, bookIds[0]));
		expect(row.seriesId).toBeNull();
		expect(row.positionInSeries).toBeNull();
		expect(await titles(id)).toEqual(['Two', 'Three']);
	});

	it('moves a story only while it is still in the series given as from', async () => {
		const first = await newSeries('First');
		const second = await newSeries('Second');
		await setStorySeries(db, ownerId, bookIds[0], second);
		expect(await setStorySeries(db, ownerId, bookIds[0], null, { from: first })).toEqual({
			ok: false,
			reason: STORY_MOVED
		});
		expect(await titles(second)).toEqual(['One']);
		expect(await setStorySeries(db, ownerId, bookIds[0], null, { from: second })).toEqual({
			ok: true
		});
		expect(await titles(second)).toEqual([]);
	});

	it("the database keeps a story out of another universe's series", async () => {
		const [elsewhere] = await db
			.insert(stories)
			.values({ universeId: otherUniverseId, ownerId, title: 'Far', slug: 'far' })
			.returning();
		const id = await newSeries();
		await expect(
			db
				.update(stories)
				.set({ seriesId: id, positionInSeries: 1 })
				.where(eq(stories.id, elsewhere.id))
		).rejects.toThrow();
		await expect(
			db.update(stories).set({ seriesId: id }).where(eq(stories.id, bookIds[0]))
		).rejects.toThrow();
	});

	it('reorders, and refuses a list that does not match the live stories', async () => {
		const id = await newSeries();
		for (const book of bookIds) await setStorySeries(db, ownerId, book, id);
		const [one, two, three] = bookIds;
		expect(await reorderSeries(db, ownerId, id, [three, one, two])).toEqual({ ok: true });
		expect(await titles(id)).toEqual(['Three', 'One', 'Two']);
		for (const bad of [
			[three, one],
			[three, one, one],
			[three, one, two, two]
		]) {
			expect((await reorderSeries(db, ownerId, id, bad))?.ok).toBe(false);
		}
		expect(await titles(id)).toEqual(['Three', 'One', 'Two']);
	});

	it('numbers by live stories, and a restored story comes back after a reorder at the end', async () => {
		const id = await newSeries();
		for (const book of bookIds) await setStorySeries(db, ownerId, book, id);
		const [one, two, three] = bookIds;
		await trashStory(db, ownerId, one);
		const [row] = await listSeries(db, universeId);
		expect(row.stories.map((s) => [s.title, s.number])).toEqual([
			['Two', 1],
			['Three', 2]
		]);
		expect(await reorderSeries(db, ownerId, id, [three, two])).toEqual({ ok: true });
		await restoreStory(db, ownerId, one);
		expect(await titles(id)).toEqual(['Three', 'Two', 'One']);
	});

	it('restores a story after the books there at the last reorder, before ones added since', async () => {
		const id = await newSeries();
		const [a, b, c] = bookIds;
		for (const book of bookIds) await setStorySeries(db, ownerId, book, id);
		await trashStory(db, ownerId, b);
		expect(await reorderSeries(db, ownerId, id, [c, a])).toEqual({ ok: true });
		const [d] = await db
			.insert(stories)
			.values({ universeId, ownerId, title: 'Four', slug: 'four' })
			.returning();
		await setStorySeries(db, ownerId, d.id, id);
		await restoreStory(db, ownerId, b);
		expect(await titles(id)).toEqual(['Three', 'One', 'Two', 'Four']);
	});

	it('deleting a series keeps its stories, outside any series', async () => {
		const id = await newSeries();
		await setStorySeries(db, ownerId, bookIds[0], id);
		expect(await deleteSeries(db, ownerId, id)).toBe(true);
		const [row] = await db.select().from(stories).where(eq(stories.id, bookIds[0]));
		expect(row.seriesId).toBeNull();
		expect(row.positionInSeries).toBeNull();
		expect(await listSeries(db, universeId)).toEqual([]);
	});

	it('adding, removing, reordering and deleting do not mark stories as edited', async () => {
		const past = new Date('2020-01-01T00:00:00Z');
		await pool.query('update stories set updated_at = $1', [past]);
		const stamps = async () =>
			(await db.select({ updatedAt: stories.updatedAt }).from(stories)).map((r) =>
				r.updatedAt.toISOString()
			);
		const untouched = bookIds.map(() => past.toISOString());
		const id = await newSeries();
		for (const book of bookIds) await setStorySeries(db, ownerId, book, id);
		expect(await stamps()).toEqual(untouched);
		await reorderSeries(db, ownerId, id, [bookIds[2], bookIds[0], bookIds[1]]);
		expect(await stamps()).toEqual(untouched);
		await setStorySeries(db, ownerId, bookIds[0], null);
		expect(await stamps()).toEqual(untouched);
		expect(await deleteSeries(db, ownerId, id)).toBe(true);
		expect(await stamps()).toEqual(untouched);
	});

	it('a trashed universe blocks changes, and a purge removes its series', async () => {
		const id = await newSeries();
		await setStorySeries(db, ownerId, bookIds[0], id);
		await db.update(universes).set({ deletedAt: new Date() }).where(eq(universes.id, universeId));
		expect(await updateSeries(db, ownerId, id, { title: 'X', descriptionMd: null })).toBeNull();
		expect(await purgeUniverse(db, universeId)).toBe(true);
		expect(await db.select().from(series)).toEqual([]);
	});

	it('gives two stories joining at once distinct places', async () => {
		const id = await newSeries();
		await Promise.all(bookIds.map((book) => setStorySeries(db, ownerId, book, id)));
		const rows = await db.select().from(stories).where(eq(stories.seriesId, id));
		expect(new Set(rows.map((r) => r.positionInSeries)).size).toBe(3);
	});

	it('lists no series and refuses a move while the universe is in the trash', async () => {
		const id = await newSeries();
		await setStorySeries(db, ownerId, bookIds[0], id);
		await db.update(universes).set({ deletedAt: new Date() }).where(eq(universes.id, universeId));
		expect(await listSeries(db, universeId)).toEqual([]);
		expect(await setStorySeries(db, ownerId, bookIds[0], null)).toBeNull();
		expect(
			await createSeries(db, ownerId, universeId, { title: 'X', descriptionMd: null })
		).toBeNull();
	});

	it('an account purge removes its series', async () => {
		const id = await newSeries();
		await setStorySeries(db, ownerId, bookIds[0], id);
		await db
			.update(users)
			.set({ deletionScheduledAt: sql`now() - interval '1 minute'` })
			.where(eq(users.id, ownerId));
		await purgeAccount(db, ownerId, null);
		expect(await db.select().from(series)).toEqual([]);
		expect(await db.select().from(users).where(eq(users.id, ownerId))).toEqual([]);
	});

	it('reads stories series by series, then those in no series', async () => {
		const first = await newSeries('First');
		const second = await newSeries('Second');
		const [, two, three] = bookIds;
		const [four] = await db
			.insert(stories)
			.values({ universeId, ownerId, title: 'Four', slug: 'four' })
			.returning();
		// Positions 1, 2 in each series would interleave if sorted by position alone.
		await setStorySeries(db, ownerId, three, second);
		await setStorySeries(db, ownerId, two, first);
		await setStorySeries(db, ownerId, four.id, second);
		const rows = await db
			.select({ title: stories.title })
			.from(stories)
			.where(eq(stories.universeId, universeId))
			.orderBy(storyReadingOrder(), asc(stories.title));
		expect(rows.map((r) => r.title)).toEqual(['Two', 'Three', 'Four', 'One']);
	});
});
