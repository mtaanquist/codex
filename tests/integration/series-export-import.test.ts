import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import { strFromU8, unzipSync, zipSync } from 'fflate';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { series, stories, universes, users } from '../../src/lib/server/db/schema';
import {
	buildStoryZip,
	buildUniverseExport,
	gatherStory,
	type AssetLoader
} from '../../src/lib/server/export';
import { parseStoryZip, type ImportPlan } from '../../src/lib/import-markdown';
import { ImportRefusedError, previewImport, runImport } from '../../src/lib/server/import-story';
import { purgeUniverse } from '../../src/lib/server/universe-lifecycle';
import { purgeAccount } from '../../src/lib/server/account-deletion';
import { createSeries, listSeries, setStorySeries } from '../../src/lib/server/series';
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

async function story(title: string, universeId = universe.id) {
	const [row] = await db
		.insert(stories)
		.values({ universeId, ownerId, title, slug: `${title.toLowerCase()}-${universeId}` })
		.returning();
	return row;
}

async function newSeries(title: string, descriptionMd: string | null = null) {
	const created = await createSeries(db, ownerId, universe.id, { title, descriptionMd });
	if (!created?.ok) throw new Error('series not created');
	return created.id;
}

async function universeZip() {
	const bytes = await zipBytes((await buildUniverseExport(db, universe, noAssets)).entries);
	const files = unzipSync(bytes);
	return { files, text: (path: string) => strFromU8(files[path]) };
}

// One story folder of a universe archive, zipped on its own as the import takes it.
function storyFolder(files: Record<string, Uint8Array>, dir: string): Uint8Array {
	return zipSync(
		Object.fromEntries(
			Object.entries(files)
				.filter(([name]) => name.startsWith(dir))
				.map(([name, data]) => [name.slice(dir.length), data])
		)
	);
}

async function seriesOf(universeId: string) {
	return (await listSeries(db, universeId)).map((row) => ({
		title: row.title,
		descriptionMd: row.descriptionMd,
		stories: row.stories.map((s) => s.title)
	}));
}

describe('universe export', () => {
	it('writes a file per series and names it in each story', async () => {
		const saga = await newSeries('Saga', 'The first saga.');
		const twin = await newSeries('Saga', 'A second series with the same title.');
		const [one, two, three] = [await story('One'), await story('Two'), await story('Three')];
		await setStorySeries(db, ownerId, two.id, saga);
		await setStorySeries(db, ownerId, one.id, saga);
		await setStorySeries(db, ownerId, three.id, twin);

		const zip = await universeZip();
		expect(zip.text('series/saga.md')).toBe('---\ntitle: "Saga"\n---\nThe first saga.');
		expect(zip.text('series/saga-2.md')).toBe(
			'---\ntitle: "Saga"\n---\nA second series with the same title.'
		);
		expect(zip.text('stories/two/story.md')).toContain(
			'series: "Saga"\nseries-position: "1"\nseries-file: "series/saga.md"'
		);
		expect(zip.text('stories/one/story.md')).toContain(
			'series: "Saga"\nseries-position: "2"\nseries-file: "series/saga.md"'
		);
		expect(zip.text('stories/three/story.md')).toContain(
			'series: "Saga"\nseries-position: "1"\nseries-file: "series/saga-2.md"'
		);
	});

	it('round-trips series and order through the story import', async () => {
		const saga = await newSeries('The Long Road', 'Three books.');
		const books = [await story('Dawn'), await story('Noon'), await story('Dusk')];
		for (const book of books) await setStorySeries(db, ownerId, book.id, saga);
		const zip = await universeZip();
		expect(zip.text('series/the-long-road.md')).toContain('Three books.');

		// Into another universe, last book first.
		const [target] = await db.insert(universes).values({ ownerId, name: 'Copy' }).returning();
		const into = { id: target.id, ownerId };
		for (const dir of ['stories/dusk/', 'stories/dawn/', 'stories/noon/']) {
			const imported = await runImport(db, into, parseStoryZip(storyFolder(zip.files, dir)));
			expect(imported.problems).toEqual([]);
		}
		expect(await seriesOf(target.id)).toEqual([
			{ title: 'The Long Road', descriptionMd: null, stories: ['Dawn', 'Noon', 'Dusk'] }
		]);

		// Into a universe that has the series already, which keeps its description.
		const [again] = await db.insert(universes).values({ ownerId, name: 'Again' }).returning();
		await createSeries(db, ownerId, again.id, {
			title: 'The Long Road',
			descriptionMd: 'Kept.'
		});
		await runImport(
			db,
			{ id: again.id, ownerId },
			parseStoryZip(storyFolder(zip.files, 'stories/noon/'))
		);
		expect(await seriesOf(again.id)).toEqual([
			{ title: 'The Long Road', descriptionMd: 'Kept.', stories: ['Noon'] }
		]);
	});
});

describe('story export and import', () => {
	it('carries the series title and reading number in story.md', async () => {
		const saga = await newSeries('Saga');
		const [one, two] = [await story('One'), await story('Two')];
		await setStorySeries(db, ownerId, one.id, saga);
		await setStorySeries(db, ownerId, two.id, saga);
		const built = await buildStoryZip(two, await gatherStory(db, two), noAssets);
		const text = strFromU8(unzipSync(await zipBytes(built.entries))['two/story.md']);
		expect(text).toContain('series: "Saga"\nseries-position: "2"\n');
		expect(text).not.toContain('series-file');

		const alone = await story('Alone');
		const plain = await buildStoryZip(alone, await gatherStory(db, alone), noAssets);
		expect(strFromU8(unzipSync(await zipBytes(plain.entries))['alone/story.md'])).not.toContain(
			'series'
		);
	});

	it('round-trips a series title with quotes, colons and other characters', async () => {
		const title = 'Book "One": the #1 saga - \\ / {x} \u00e9\u00e8 \u2603';
		const saga = await newSeries(title);
		const one = await story('One');
		await setStorySeries(db, ownerId, one.id, saga);
		const built = await buildStoryZip(one, await gatherStory(db, one), noAssets);
		const plan = parseStoryZip(await zipBytes(built.entries));
		expect(plan.story.series).toEqual({ title, number: 1 });
		const [target] = await db.insert(universes).values({ ownerId, name: 'Copy' }).returning();
		const imported = await runImport(db, { id: target.id, ownerId }, plan);
		expect(imported.problems).toEqual([]);
		expect((await seriesOf(target.id)).map((row) => row.title)).toEqual([title]);
	});

	it('leaves the story out of a series when two here share its title', async () => {
		await newSeries('Saga');
		await newSeries('Saga');
		const plan = parseStoryZip(
			zipSync({ 'x/story.md': new TextEncoder().encode('---\ntitle: "X"\nseries: "Saga"\n---\n') })
		);
		const preview = await previewImport(db, { id: universe.id, ownerId }, plan);
		expect(preview.series).toBeNull();
		expect(preview.problems).toContain(
			'More than one series here is named "Saga", so the story will not be put in one.'
		);
		const imported = await runImport(db, { id: universe.id, ownerId }, plan);
		expect(imported.problems).toContain(
			'More than one series here is named "Saga", so the story was not put in one.'
		);
		const [row] = await db.select().from(stories).where(eq(stories.id, imported.storyId));
		expect(row.seriesId).toBeNull();
		expect(await db.select().from(series)).toHaveLength(2);
	});

	it('leaves the story out of a series whose name is too long', async () => {
		const plan = parseStoryZip(
			zipSync({
				'x/story.md': new TextEncoder().encode(
					`---\ntitle: "X"\nseries: "${'a'.repeat(201)}"\n---\n`
				)
			})
		);
		const imported = await runImport(db, { id: universe.id, ownerId }, plan);
		expect(imported.problems.some((p) => p.includes('at most 200 characters'))).toBe(true);
		expect(await db.select().from(series)).toHaveLength(0);
	});
});

describe('AO3 series line', () => {
	// The plan an AO3 download gives for "Part N of The Series" (see
	// import-document.test.ts for the parsing).
	const ao3Plan = (title: string, number: number): ImportPlan => ({
		story: {
			title,
			author: null,
			brief: null,
			descriptionMd: '',
			series: { title: 'The Series', number }
		},
		chapters: [{ title: null, scenes: [{ title: null, status: null, bodyMd: 'Prose.' }] }],
		unfiled: [],
		notes: [],
		assets: [],
		problems: []
	});

	it('creates one series for imports run at once, each at its own place', async () => {
		const into = { id: universe.id, ownerId };
		const plans = ['A', 'B', 'C', 'D'].map((title) => {
			const plan = ao3Plan(title, 1);
			plan.story.series = { title: 'Together', number: null };
			return plan;
		});
		const results = await Promise.all(plans.map((plan) => runImport(db, into, plan)));
		for (const result of results) expect(result.problems).toEqual([]);
		const rows = await db.select().from(series);
		expect(rows.map((row) => row.title)).toEqual(['Together']);
		const positions = (await db.select().from(stories)).map((row) => row.positionInSeries);
		expect(new Set(positions).size).toBe(4);
		expect(positions.every((p) => p !== null)).toBe(true);
	});

	it('creates the series once and orders the parts by their numbers', async () => {
		const into = { id: universe.id, ownerId };
		const preview = await previewImport(db, into, ao3Plan('Part Three', 3));
		expect(preview.series).toEqual({ title: 'The Series', number: 3, isNew: true });
		await runImport(db, into, ao3Plan('Part Three', 3));
		expect((await previewImport(db, into, ao3Plan('Part One', 1))).series).toEqual({
			title: 'The Series',
			number: 1,
			isNew: false
		});
		await runImport(db, into, ao3Plan('Part One', 1));
		expect(await seriesOf(universe.id)).toEqual([
			{ title: 'The Series', descriptionMd: null, stories: ['Part One', 'Part Three'] }
		]);
		const rows = await db.select().from(stories);
		expect(rows.map((r) => [r.title, r.positionInSeries]).sort()).toEqual([
			['Part One', 1],
			['Part Three', 3]
		]);
	});
});

describe('import locks', () => {
	const plan = (title: string, seriesTitle = 'Saga'): ImportPlan => ({
		story: {
			title,
			author: null,
			brief: null,
			descriptionMd: '',
			series: { title: seriesTitle, number: null }
		},
		chapters: [{ title: null, scenes: [{ title: null, status: null, bodyMd: 'Prose.' }] }],
		unfiled: [],
		notes: [],
		assets: [],
		problems: []
	});

	// Until a query from another connection waits on a lock.
	async function untilWaiting() {
		for (let i = 0; i < 200; i++) {
			const { rows } = await pool.query(
				`select 1 from pg_stat_activity where datname = current_database()
				 and wait_event_type = 'Lock' and pid <> pg_backend_pid()`
			);
			if (rows.length > 0) return;
			await new Promise((done) => setTimeout(done, 10));
		}
		throw new Error('nothing waited');
	}

	it('imports outside any series when the universe went to the trash', async () => {
		await db.update(universes).set({ deletedAt: new Date() }).where(eq(universes.id, universe.id));
		const imported = await runImport(db, { id: universe.id, ownerId }, plan('One'));
		expect(imported.problems).toEqual([
			'The universe was moved to the trash during the import. The story is in it, in no series.'
		]);
		expect(await db.select().from(series)).toHaveLength(0);
	});

	it('looks again when the series it found is renamed before it is locked', async () => {
		const saga = await newSeries('Saga');
		const other = await pool.connect();
		try {
			await other.query('begin');
			await other.query('select id from series where id = $1 for update', [saga]);
			const importing = runImport(db, { id: universe.id, ownerId }, plan('One'));
			await untilWaiting();
			await other.query(`update series set title = 'Renamed' where id = $1`, [saga]);
			await other.query('commit');
			const imported = await importing;
			expect(imported.problems).toEqual([]);
		} finally {
			other.release();
		}
		expect(await seriesOf(universe.id)).toEqual([
			{ title: 'Renamed', descriptionMd: null, stories: [] },
			{ title: 'Saga', descriptionMd: null, stories: ['One'] }
		]);
	});

	it('looks again when the series it found is deleted before it is locked', async () => {
		const saga = await newSeries('Saga');
		const other = await pool.connect();
		try {
			await other.query('begin');
			await other.query('select id from series where id = $1 for update', [saga]);
			const importing = runImport(db, { id: universe.id, ownerId }, plan('One'));
			await untilWaiting();
			await other.query('delete from series where id = $1', [saga]);
			await other.query('commit');
			expect((await importing).problems).toEqual([]);
		} finally {
			other.release();
		}
		const rows = await db.select().from(series);
		expect(rows.map((row) => row.id)).not.toContain(saga);
		expect(await seriesOf(universe.id)).toEqual([
			{ title: 'Saga', descriptionMd: null, stories: ['One'] }
		]);
	});

	it('starts over when the account row is taken, and imports once it is free', async () => {
		const other = await pool.connect();
		try {
			await other.query('begin');
			await other.query('select id from users where id = $1 for no key update', [ownerId]);
			const importing = runImport(db, { id: universe.id, ownerId }, plan('One'));
			await new Promise((done) => setTimeout(done, 120));
			await other.query('commit');
			expect((await importing).problems).toEqual([]);
		} finally {
			other.release();
		}
		expect(await seriesOf(universe.id)).toEqual([
			{ title: 'Saga', descriptionMd: null, stories: ['One'] }
		]);
		expect(await db.select().from(stories)).toHaveLength(1);
	});

	it('ends cleanly beside a purge of the universe or the account', async () => {
		for (let round = 0; round < 6; round++) {
			const [doomed] = await db
				.insert(universes)
				.values({ ownerId, name: `Doomed ${round}`, deletedAt: new Date(0) })
				.returning();
			const [importing, purging] = await Promise.allSettled([
				runImport(db, { id: doomed.id, ownerId }, plan(`Story ${round}`)),
				purgeUniverse(db, doomed.id)
			]);
			expect(purging).toEqual({ status: 'fulfilled', value: true });
			if (importing.status === 'rejected') {
				expect(importing.reason).toBeInstanceOf(ImportRefusedError);
			}
			const left = await db.select().from(universes).where(eq(universes.id, doomed.id));
			expect(left).toHaveLength(0);
		}
		for (let round = 0; round < 3; round++) {
			const [user] = await db
				.insert(users)
				.values({
					email: `gone${round}@example.com`,
					displayName: 'G',
					passwordHash: 'x',
					role: 'user'
				})
				.returning();
			const [own] = await db
				.insert(universes)
				.values({ ownerId: user.id, name: 'Theirs' })
				.returning();
			const [importing, purging] = await Promise.allSettled([
				runImport(db, { id: own.id, ownerId: user.id }, plan('Theirs')),
				purgeAccount(db, user.id, null)
			]);
			expect(purging.status).toBe('fulfilled');
			if (importing.status === 'rejected') {
				expect(importing.reason).toBeInstanceOf(ImportRefusedError);
			}
			expect(await db.select().from(users).where(eq(users.id, user.id))).toHaveLength(0);
		}
	});
});
