import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { scenes, stories, universes, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';

// Series on the public pages and Browse: which books a reader sees, how they
// are numbered, and that a book readers cannot see leaves no trace.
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
const { publishStory, takedownPublication } = await import('../../src/lib/server/publish');
const { createSeries, reorderSeries, setStorySeries } = await import('../../src/lib/server/series');
const { browseStories, removeFromBrowse, resolveFilters } =
	await import('../../src/lib/server/browse');
const { parseBrowseQuery } = await import('../../src/lib/browse');
const seriesPage = await import('../../src/routes/@[handle]/series/[series=uuid]/+page.server');
const storyPage = await import('../../src/routes/@[handle]/[story=ref]/+page.server');

let ownerId: string;
let universeId: string;
let seriesId: string;

async function user(email: string, handle: string) {
	const [row] = await db
		.insert(users)
		.values({
			email,
			displayName: handle,
			passwordHash: 'x',
			role: 'user',
			handle,
			publicArchiveEnabled: true
		})
		.returning();
	return row;
}

// A story in the series, published and public (and listed in Browse) unless
// told otherwise.
async function book(
	title: string,
	options: { visibility?: 'public' | 'unlisted' | 'private'; publish?: boolean } = {}
) {
	const [story] = await db
		.insert(stories)
		.values({
			universeId,
			ownerId,
			title,
			slug: title.toLowerCase().replace(/ /g, '-'),
			visibility: 'public',
			listedInBrowse: true
		})
		.returning();
	await db.insert(scenes).values({ storyId: story.id, globalPosition: 1, bodyMd: 'Words.' });
	let publicationId: string | null = null;
	if (options.publish !== false) {
		const published = await publishStory(db, ownerId, story.id);
		if (!published.ok) throw new Error(published.reason);
		publicationId = published.publicationId;
	}
	if (options.visibility && options.visibility !== 'public') {
		await db
			.update(stories)
			.set({ visibility: options.visibility })
			.where(eq(stories.id, story.id));
	}
	expect(await setStorySeries(db, ownerId, story.id, seriesId)).toEqual({ ok: true });
	return { id: story.id, slug: story.slug, publicationId };
}

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table series, publication_assets, publications, scenes, chapters, stories, universes, users, app_settings cascade'
	);
	const owner = await user('series-public@example.com', 'inkwright');
	ownerId = owner.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId, name: 'Ember Reach', slug: 'ember-reach' })
		.returning();
	universeId = universe.id;
	const created = await createSeries(db, ownerId, universeId, {
		title: 'The Ash Cycle',
		descriptionMd: 'Three books.'
	});
	if (!created?.ok) throw new Error('series not created');
	seriesId = created.id;
});

afterAll(async () => {
	await pool.end();
});

async function outcome<T>(run: () => Promise<T>) {
	try {
		return { data: await run() };
	} catch (thrown) {
		return { status: (thrown as { status?: number }).status };
	}
}

const loadSeries = (handle: string, id: string) =>
	outcome(
		() =>
			seriesPage.load({ params: { handle, series: id } } as never) as Promise<{
				title: string;
				descriptionMd: string | null;
				books: { title: string; number: number; storyId: string }[];
			}>
	);

type StoryData = {
	series: {
		id: string;
		title: string;
		number: number;
		previous: { title: string; story: string } | null;
		next: { title: string; story: string } | null;
	} | null;
};
const loadStory = (story: string) =>
	outcome(
		() =>
			storyPage.load({
				params: { handle: 'inkwright', story },
				url: new URL(`http://localhost/@inkwright/${story}`),
				setHeaders: () => {}
			} as never) as Promise<StoryData>
	);

async function browseSeries() {
	const query = parseBrowseQuery(new URLSearchParams());
	const result = await browseStories(db, query, await resolveFilters(db, query));
	return Object.fromEntries(result.books.map((b) => [b.title, b.series]));
}

describe('the public series page', () => {
	it('lists the public books in reading order, numbered among themselves', async () => {
		const one = await book('Ash One');
		await book('Secret Two', { visibility: 'private' });
		await book('Hidden Three', { visibility: 'unlisted' });
		await book('Draft Four', { publish: false });
		const five = await book('Ash Five');

		const page = await loadSeries('inkwright', seriesId);
		expect(page.data?.title).toBe('The Ash Cycle');
		expect(page.data?.descriptionMd).toBe('Three books.');
		expect(page.data?.books.map((b) => [b.number, b.title])).toEqual([
			[1, 'Ash One'],
			[2, 'Ash Five']
		]);

		// Reordering changes the numbers.
		const all = (
			await db.select({ id: stories.id }).from(stories).where(eq(stories.seriesId, seriesId))
		).map((row) => row.id);
		const order = [five.id, ...all.filter((id) => id !== five.id && id !== one.id), one.id];
		expect(await reorderSeries(db, ownerId, seriesId, order)).toEqual({ ok: true });
		expect((await loadSeries('inkwright', seriesId)).data?.books.map((b) => b.title)).toEqual([
			'Ash Five',
			'Ash One'
		]);
	});

	it('is a 404 when no book is public, so the title never leaks', async () => {
		await book('Secret', { visibility: 'private' });
		await book('Hidden', { visibility: 'unlisted' });
		expect(await loadSeries('inkwright', seriesId)).toEqual({ status: 404 });
	});

	it("is a 404 under another author's handle", async () => {
		await book('Ash One');
		await user('other@example.com', 'someone');
		expect(await loadSeries('someone', seriesId)).toEqual({ status: 404 });
	});

	it('drops a taken down book, and a trashed universe takes the page down', async () => {
		const one = await book('Ash One');
		await book('Ash Two');
		await takedownPublication(db, one.publicationId!, null, 'other');
		expect((await loadSeries('inkwright', seriesId)).data?.books.map((b) => b.title)).toEqual([
			'Ash Two'
		]);
		await db.update(universes).set({ deletedAt: new Date() }).where(eq(universes.id, universeId));
		expect(await loadSeries('inkwright', seriesId)).toEqual({ status: 404 });
	});

	it('keeps a book removed from Browse, as the shelf does', async () => {
		const one = await book('Ash One');
		await book('Ash Two');
		const mod = await user('mod@example.com', 'moddy');
		expect(await removeFromBrowse(db, one.id, mod.id, 'spam')).toBe(true);
		expect((await loadSeries('inkwright', seriesId)).data?.books.map((b) => b.title)).toEqual([
			'Ash One',
			'Ash Two'
		]);
	});
});

describe('hidden siblings and suspended authors', () => {
	it('is a 404 while the author is suspended', async () => {
		await book('Ash One');
		await db.update(users).set({ suspendedAt: new Date() }).where(eq(users.id, ownerId));
		expect(await loadSeries('inkwright', seriesId)).toEqual({ status: 404 });
	});

	it('leaves no gap for a trashed book, on the page or on Browse', async () => {
		await book('Ash One');
		const trashed = await book('Trashed');
		await book('Ash Two');
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, trashed.id));
		expect((await loadSeries('inkwright', seriesId)).data?.books.map((b) => b.number)).toEqual([
			1, 2
		]);
		expect((await browseSeries())['Ash Two']?.number).toBe(2);
	});

	it('gives a book the same number on Browse as on the page after a takedown', async () => {
		await book('Ash One');
		const down = await book('Taken down');
		await book('Ash Two');
		await takedownPublication(db, down.publicationId!, null, 'other');
		const page = await loadSeries('inkwright', seriesId);
		const onPage = page.data?.books.find((b) => b.title === 'Ash Two')?.number;
		expect(onPage).toBe(2);
		expect((await browseSeries())['Ash Two']?.number).toBe(onPage);
	});
});

describe('the public story page', () => {
	it('names the book number on the adult gate', async () => {
		await book('Ash One');
		const adult = await book('Ash Two');
		await pool.query('update publications set is_adult = true where story_id = $1', [adult.id]);
		const gate = (await loadStory(adult.slug)).data as StoryData & { gate: boolean };
		expect(gate.gate).toBe(true);
		expect(gate.series?.number).toBe(2);
		expect(gate.series?.title).toBe('The Ash Cycle');
	});

	it('names the book number and links the neighbouring public books', async () => {
		const one = await book('Ash One');
		await book('Secret', { visibility: 'private' });
		const two = await book('Ash Two');
		const three = await book('Ash Three');

		const middle = await loadStory(two.slug);
		expect(middle.data?.series).toEqual({
			id: seriesId,
			title: 'The Ash Cycle',
			number: 2,
			previous: { title: 'Ash One', story: one.slug },
			next: { title: 'Ash Three', story: three.slug }
		});
		const first = await loadStory(one.slug);
		expect(first.data?.series?.previous).toBeNull();
		expect(first.data?.series?.next?.title).toBe('Ash Two');
		expect((await loadStory(three.slug)).data?.series?.next).toBeNull();
	});

	it('gives an unlisted book no series, and its neighbours skip it', async () => {
		const one = await book('Ash One');
		const hidden = await book('Hidden', { visibility: 'unlisted' });
		await book('Ash Two');
		expect((await loadStory(hidden.id)).data?.series).toBeNull();
		expect((await loadStory(one.slug)).data?.series?.next?.title).toBe('Ash Two');
	});
});

describe('Browse cards', () => {
	it('carry the series and the public number, not counting hidden books', async () => {
		await book('Secret', { visibility: 'private' });
		await book('Hidden', { visibility: 'unlisted' });
		await book('Ash One');
		const blocked = await book('Ash Two');
		await book('Ash Three');
		const mod = await user('mod@example.com', 'moddy');
		await removeFromBrowse(db, blocked.id, mod.id, 'spam');

		const cards = await browseSeries();
		// The removed book is off Browse but still on the series page, so the
		// numbers match that page.
		expect(cards).toEqual({
			'Ash One': { id: seriesId, title: 'The Ash Cycle', number: 1 },
			'Ash Three': { id: seriesId, title: 'The Ash Cycle', number: 3 }
		});
	});

	it('carry no series for a story outside one', async () => {
		const loose = await book('Loose');
		await setStorySeries(db, ownerId, loose.id, null);
		expect(await browseSeries()).toEqual({ Loose: null });
	});
});
