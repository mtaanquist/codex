import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import { strFromU8, unzipSync, zipSync } from 'fflate';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { series, stories, universes, users } from '../../src/lib/server/db/schema';
import {
	buildAccountExport,
	buildStoryZip,
	buildUniverseExport,
	gatherStory,
	type AssetLoader
} from '../../src/lib/server/export';
import { parseStoryZip } from '../../src/lib/import-markdown';
import { runImport } from '../../src/lib/server/import-story';
import { createSeries, setStorySeries, storySeriesPlace } from '../../src/lib/server/series';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { zipBytes } from '../../src/lib/server/zip-stream';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let universe: typeof universes.$inferSelect;

const noAssets: AssetLoader = async () => [];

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
	await pool.query('truncate table series, scenes, chapters, stories, universes, users cascade');
	const [owner] = await db
		.insert(users)
		.values({ email: 'series-io@example.com', displayName: 'S', passwordHash: 'x', role: 'user' })
		.returning();
	ownerId = owner.id;
	[universe] = await db.insert(universes).values({ ownerId, name: 'Mythos' }).returning();
});

async function story(title: string) {
	const [row] = await db
		.insert(stories)
		.values({ universeId: universe.id, ownerId, title, slug: title.toLowerCase() })
		.returning();
	return row;
}

async function newSeries(title: string, descriptionMd: string | null = null) {
	const created = await createSeries(db, ownerId, universe.id, { title, descriptionMd });
	if (!created?.ok) throw new Error('series not created');
	return created.id;
}

// story.md as the single-story export (runUserExport) builds it.
async function storyMd(row: typeof stories.$inferSelect) {
	const content = { ...(await gatherStory(db, row)), series: await storySeriesPlace(db, row.id) };
	const files = unzipSync(await zipBytes((await buildStoryZip(row, content, noAssets)).entries));
	const path = Object.keys(files).find((name) => name.endsWith('/story.md'))!;
	return strFromU8(files[path]);
}

describe('universe export', () => {
	it('writes a file per series and names it in each story', async () => {
		const saga = await newSeries('Saga', 'The first saga.');
		const twin = await newSeries('Saga', 'A second series with the same title.');
		const [one, two, three] = [await story('One'), await story('Two'), await story('Three')];
		await setStorySeries(db, ownerId, two.id, saga);
		await setStorySeries(db, ownerId, one.id, saga);
		await setStorySeries(db, ownerId, three.id, twin);
		await story('Alone');

		const bytes = await zipBytes((await buildUniverseExport(db, universe, noAssets)).entries);
		const files = unzipSync(bytes);
		const text = (path: string) => strFromU8(files[path]);
		expect(text('series/saga.md')).toBe('---\ntitle: "Saga"\n---\nThe first saga.');
		expect(text('series/saga-2.md')).toBe(
			'---\ntitle: "Saga"\n---\nA second series with the same title.'
		);
		expect(text('stories/two/story.md')).toContain(
			'series: "Saga"\nseries-position: "1"\nseries-file: "series/saga.md"'
		);
		expect(text('stories/one/story.md')).toContain(
			'series: "Saga"\nseries-position: "2"\nseries-file: "series/saga.md"'
		);
		expect(text('stories/three/story.md')).toContain(
			'series: "Saga"\nseries-position: "1"\nseries-file: "series/saga-2.md"'
		);
		expect(text('stories/alone/story.md')).not.toContain('series');
	});

	it('puts the series folder under each universe in the account export', async () => {
		const saga = await newSeries('Saga', 'Told in order.');
		const one = await story('One');
		await setStorySeries(db, ownerId, one.id, saga);
		const files = unzipSync(
			await zipBytes((await buildAccountExport(db, ownerId, noAssets)).entries)
		);
		expect(strFromU8(files['universes/mythos/series/saga.md'])).toBe(
			'---\ntitle: "Saga"\n---\nTold in order.'
		);
		expect(strFromU8(files['universes/mythos/stories/one/story.md'])).toContain(
			'series: "Saga"\nseries-position: "1"\nseries-file: "series/saga.md"'
		);
	});
});

describe('story export', () => {
	it('carries the series title and reading number in story.md', async () => {
		const saga = await newSeries('Saga');
		const [one, two] = [await story('One'), await story('Two')];
		await setStorySeries(db, ownerId, one.id, saga);
		await setStorySeries(db, ownerId, two.id, saga);
		const text = await storyMd(two);
		expect(text).toContain('series: "Saga"\nseries-position: "2"\n');
		expect(text).not.toContain('series-file');
		expect(await storyMd(await story('Alone'))).not.toContain('series');
		// Print, review and publish gather stories too and leave the series out.
		expect((await gatherStory(db, two)).series).toBeUndefined();
	});

	it('leaves the series out for a story in the trash or in a trashed universe', async () => {
		const saga = await newSeries('Saga');
		const [one, two] = [await story('One'), await story('Two')];
		await setStorySeries(db, ownerId, one.id, saga);
		await setStorySeries(db, ownerId, two.id, saga);
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, one.id));
		expect(await storyMd(one)).not.toContain('series');
		// The live story counts only live ones before it.
		expect(await storyMd(two)).toContain('series: "Saga"\nseries-position: "1"\n');
		await db.update(universes).set({ deletedAt: new Date() }).where(eq(universes.id, universe.id));
		expect(await storyMd(two)).not.toContain('series');
	});

	it('writes a title with quotes, colons and other characters so it reads back', async () => {
		const title = 'Book "One": the #1 saga - \\ / {x} \u00e9\u00e8 \u2603';
		const saga = await newSeries(title);
		const one = await story('One');
		await setStorySeries(db, ownerId, one.id, saga);
		expect(await storyMd(one)).toContain(`series: ${JSON.stringify(title)}\n`);
	});
});

describe('story import', () => {
	it('ignores the series front matter: the story comes in outside any series', async () => {
		// A story.md naming a series this universe has, as a universe export
		// writes it: the story still comes in outside any series.
		const saga = await newSeries('Saga');
		const member = await story('One');
		await setStorySeries(db, ownerId, member.id, saga);
		const plan = parseStoryZip(
			zipSync({
				'two/story.md': new TextEncoder().encode(
					'---\ntitle: "Two"\nseries: "Saga"\nseries-position: "2"\nseries-file: "series/saga.md"\n---\n'
				)
			})
		);
		expect(plan.problems).toEqual([]);
		const imported = await runImport(db, { id: universe.id, ownerId }, plan);
		expect(imported.problems).toEqual([]);
		const [row] = await db.select().from(stories).where(eq(stories.id, imported.storyId));
		expect(row.title).toBe('Two');
		expect(row.seriesId).toBeNull();
		expect(row.positionInSeries).toBeNull();
		expect((await db.select().from(series)).map((s) => s.title)).toEqual(['Saga']);

		// One naming a series this universe lacks makes none.
		const named = parseStoryZip(
			zipSync({
				'x/story.md': new TextEncoder().encode(
					'---\ntitle: "X"\nseries: "Elsewhere"\nseries-position: "3"\n---\n'
				)
			})
		);
		await runImport(db, { id: universe.id, ownerId }, named);
		expect((await db.select().from(series)).map((s) => s.title)).toEqual(['Saga']);
	});
});
