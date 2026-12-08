import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { isHttpError } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import { series, stories, universes, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';

// The series forms on the universe settings page, the read-only series line in a
// story's Details, and the library's series data.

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
const { listSeries, storySeriesPlace } = await import('../../src/lib/server/series');
const universePage = await import('../../src/routes/universes/[id]/[[section]]/+page.server');
const storySettings =
	await import('../../src/routes/stories/[id]/settings/[[section]]/+page.server');
const libraryPage = await import('../../src/routes/+page.server');

type User = { id: string; displayName: string };
let owner: User;
let stranger: User;
let universeId: string;
let otherUniverseId: string;
let bookIds: string[];
let elsewhereStoryId: string;

function post(
	user: User,
	fields: Record<string, string | string[]>,
	params: Record<string, string> = {}
) {
	const body = new FormData();
	for (const [key, value] of Object.entries(fields)) {
		for (const one of Array.isArray(value) ? value : [value]) body.append(key, one);
	}
	return {
		request: new Request('http://localhost/', { method: 'POST', body }),
		params,
		locals: { user, session: null }
	} as never;
}

type Action = (event: never) => unknown;
const onUniverse = (action: Action, fields: Record<string, string | string[]>, user = owner) =>
	action(post(user, fields, { id: universeId })) as Promise<Record<string, unknown>>;

// The status of an action's fail(), or of the error it throws.
async function status(run: Promise<unknown>): Promise<number> {
	try {
		const result = (await run) as { status?: number };
		return result?.status ?? 200;
	} catch (err) {
		if (isHttpError(err)) return err.status;
		throw err;
	}
}

async function makeSeries(title = 'Saga', universe = universeId): Promise<string> {
	const [row] = await db
		.insert(series)
		.values({ universeId: universe, ownerId: owner.id, title })
		.returning();
	return row.id;
}

const order = async (seriesId: string) =>
	(await listSeries(db, universeId)).find((s) => s.id === seriesId)!.stories.map((s) => s.title);

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table series, stories, universes, users cascade');
	[owner, stranger] = await db
		.insert(users)
		.values([
			{ email: 'series-owner@example.com', displayName: 'O', passwordHash: 'x', role: 'user' },
			{ email: 'series-other@example.com', displayName: 'S', passwordHash: 'x', role: 'user' }
		])
		.returning();
	const [universe, other] = await db
		.insert(universes)
		.values([
			{ ownerId: owner.id, name: 'Ardenfall', slug: 'ardenfall' },
			{ ownerId: owner.id, name: 'Elsewhere', slug: 'elsewhere' }
		])
		.returning();
	universeId = universe.id;
	otherUniverseId = other.id;
	bookIds = [];
	for (const title of ['One', 'Two', 'Three']) {
		const [story] = await db
			.insert(stories)
			.values({ universeId, ownerId: owner.id, title, slug: title.toLowerCase() })
			.returning();
		bookIds.push(story.id);
	}
	const [elsewhere] = await db
		.insert(stories)
		.values({ universeId: otherUniverseId, ownerId: owner.id, title: 'Far', slug: 'far' })
		.returning();
	elsewhereStoryId = elsewhere.id;
});

afterAll(async () => {
	await pool.end();
});

describe('the universe page series forms', () => {
	it('creates a series, and refuses an empty title', async () => {
		const made = await onUniverse(universePage.actions.createSeries, {
			title: ' The Long Road ',
			description: ''
		});
		expect(made).toMatchObject({ action: 'series' });
		const [row] = await db.select().from(series).where(eq(series.universeId, universeId));
		expect(row).toMatchObject({ title: 'The Long Road', descriptionMd: null, ownerId: owner.id });
		expect(await status(onUniverse(universePage.actions.createSeries, { title: '  ' }))).toBe(400);
	});

	it('refuses every series action on another user universe', async () => {
		const id = await makeSeries();
		const cases: [Action, Record<string, string | string[]>][] = [
			[universePage.actions.createSeries, { title: 'Mine' }],
			[universePage.actions.updateSeries, { seriesId: id, title: 'Mine' }],
			[universePage.actions.deleteSeries, { seriesId: id }],
			[universePage.actions.setStorySeries, { seriesId: id, storyId: bookIds[0] }],
			[universePage.actions.reorderSeries, { seriesId: id, storyId: [] }]
		];
		for (const [action, fields] of cases) {
			expect(await status(onUniverse(action, fields, stranger))).toBe(404);
		}
		expect(await db.select().from(series)).toHaveLength(1);
	});

	it('renames and describes a series, and refuses one from another universe', async () => {
		const id = await makeSeries();
		await onUniverse(universePage.actions.updateSeries, {
			seriesId: id,
			title: 'Saga Two',
			description: 'Second run.'
		});
		const [row] = await db.select().from(series).where(eq(series.id, id));
		expect(row).toMatchObject({ title: 'Saga Two', descriptionMd: 'Second run.' });

		const foreign = await makeSeries('Far Saga', otherUniverseId);
		expect(
			await status(onUniverse(universePage.actions.updateSeries, { seriesId: foreign, title: 'X' }))
		).toBe(404);
		expect(
			await status(onUniverse(universePage.actions.updateSeries, { seriesId: 'nope', title: 'X' }))
		).toBe(404);
		expect(
			await status(onUniverse(universePage.actions.updateSeries, { seriesId: id, title: '' }))
		).toBe(400);
	});

	it('adds, orders and removes stories', async () => {
		const id = await makeSeries();
		for (const book of [bookIds[0], bookIds[1], bookIds[2]]) {
			await onUniverse(universePage.actions.setStorySeries, { seriesId: id, storyId: book });
		}
		expect(await order(id)).toEqual(['One', 'Two', 'Three']);

		await onUniverse(universePage.actions.reorderSeries, {
			seriesId: id,
			storyId: [bookIds[2], bookIds[0], bookIds[1]]
		});
		expect(await order(id)).toEqual(['Three', 'One', 'Two']);

		await onUniverse(universePage.actions.setStorySeries, { seriesId: '', storyId: bookIds[0] });
		expect(await order(id)).toEqual(['Three', 'Two']);
	});

	it('refuses a stale order, a bad id, and a story from another universe', async () => {
		const id = await makeSeries();
		await onUniverse(universePage.actions.setStorySeries, { seriesId: id, storyId: bookIds[0] });
		await onUniverse(universePage.actions.setStorySeries, { seriesId: id, storyId: bookIds[1] });
		// Leaves out a story in the series.
		expect(
			await status(
				onUniverse(universePage.actions.reorderSeries, { seriesId: id, storyId: [bookIds[1]] })
			)
		).toBe(409);
		expect(
			await status(
				onUniverse(universePage.actions.reorderSeries, { seriesId: id, storyId: ['x', 'y'] })
			)
		).toBe(400);
		expect(
			await status(
				onUniverse(universePage.actions.setStorySeries, {
					seriesId: id,
					storyId: elsewhereStoryId
				})
			)
		).toBe(404);
		expect(await order(id)).toEqual(['One', 'Two']);
	});

	it('shows a refused remove by the series it came from', async () => {
		const id = await makeSeries();
		const result = (await onUniverse(universePage.actions.setStorySeries, {
			seriesId: '',
			fromSeriesId: id,
			storyId: elsewhereStoryId
		})) as unknown as { status: number; data: { seriesId: string | null } };
		expect(result.status).toBe(404);
		expect(result.data.seriesId).toBe(id);
	});

	it('refuses a remove shown for a series the story has since left', async () => {
		const first = await makeSeries();
		const second = await makeSeries();
		await onUniverse(universePage.actions.setStorySeries, {
			seriesId: second,
			storyId: bookIds[0]
		});
		const stale = { seriesId: '', fromSeriesId: first, storyId: bookIds[0] };
		expect(await status(onUniverse(universePage.actions.setStorySeries, stale))).toBe(409);
		expect(await order(second)).toEqual(['One']);
		await onUniverse(universePage.actions.deleteSeries, { seriesId: first });
		expect(await status(onUniverse(universePage.actions.setStorySeries, stale))).toBe(409);
		expect(await order(second)).toEqual(['One']);
	});

	it('refuses an add for a story that joined another series meanwhile', async () => {
		const first = await makeSeries();
		const second = await makeSeries();
		await onUniverse(universePage.actions.setStorySeries, { seriesId: first, storyId: bookIds[0] });
		expect(
			await status(
				onUniverse(universePage.actions.setStorySeries, { seriesId: second, storyId: bookIds[0] })
			)
		).toBe(409);
		expect(await order(first)).toEqual(['One']);
		expect(await order(second)).toEqual([]);
	});

	it('refuses an add for a story trashed meanwhile', async () => {
		const id = await makeSeries();
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, bookIds[0]));
		const result = (await onUniverse(universePage.actions.setStorySeries, {
			seriesId: id,
			storyId: bookIds[0]
		})) as { status: number; data: { message: string } };
		expect(result.status).toBe(404);
		expect(result.data.message).toBe('That story is no longer there.');
		const [story] = await db.select().from(stories).where(eq(stories.id, bookIds[0]));
		expect(story.seriesId).toBeNull();
	});

	it('deletes a series and leaves its stories in the universe', async () => {
		const id = await makeSeries();
		await onUniverse(universePage.actions.setStorySeries, { seriesId: id, storyId: bookIds[0] });
		await onUniverse(universePage.actions.deleteSeries, { seriesId: id });
		expect(await db.select().from(series)).toHaveLength(0);
		const [story] = await db.select().from(stories).where(eq(stories.id, bookIds[0]));
		expect(story).toMatchObject({ universeId, seriesId: null, deletedAt: null });
	});
});

describe('the story Details page', () => {
	const seriesPlace = async (slug: string) =>
		(
			(await storySettings.load({
				params: { id: slug },
				locals: { user: owner, session: null }
			} as never)) as { seriesPlace: unknown }
		).seriesPlace;

	it('shows the story place in its series read only, and nothing when in none', async () => {
		const id = await makeSeries();
		await onUniverse(universePage.actions.setStorySeries, { seriesId: id, storyId: bookIds[2] });
		await onUniverse(universePage.actions.setStorySeries, { seriesId: id, storyId: bookIds[0] });
		expect(await seriesPlace('one')).toEqual({ seriesId: id, title: 'Saga', number: 2 });
		expect(await seriesPlace('two')).toBeNull();
		// It has no action to move the story.
		expect('setSeries' in storySettings.actions).toBe(false);
	});
});

describe('the standalone-stories universe', () => {
	it('holds no series: making one or adding a story to one is refused', async () => {
		await db.update(universes).set({ standalone: true }).where(eq(universes.id, universeId));
		expect(
			await status(
				onUniverse(universePage.actions.createSeries, { title: 'Saga', description: '' })
			)
		).toBe(400);
		expect(await db.select().from(series)).toHaveLength(0);
		// A series made before the universe was marked standalone.
		const id = await makeSeries();
		expect(
			await status(
				onUniverse(universePage.actions.setStorySeries, { seriesId: id, storyId: bookIds[0] })
			)
		).toBe(400);
		expect(await order(id)).toEqual([]);
	});
});

describe('the library', () => {
	it('carries each story series and the writer series', async () => {
		const id = await makeSeries();
		await onUniverse(universePage.actions.setStorySeries, { seriesId: id, storyId: bookIds[2] });
		const data = (await libraryPage.load({ locals: { user: owner } } as never)) as {
			series: { id: string; universeId: string; title: string }[];
			stories: { id: string; seriesId: string | null }[];
		};
		expect(data.series).toEqual([{ id, universeId, title: 'Saga' }]);
		expect(data.stories.find((s) => s.id === bookIds[2])?.seriesId).toBe(id);
		expect(data.stories.find((s) => s.id === bookIds[0])?.seriesId).toBeNull();
	});

	it("leaves out a trashed universe's series and another writer's", async () => {
		await makeSeries('Far Saga', otherUniverseId);
		await db
			.update(universes)
			.set({ deletedAt: new Date() })
			.where(eq(universes.id, otherUniverseId));
		const [theirs] = await db
			.insert(universes)
			.values({ ownerId: stranger.id, name: 'Theirs', slug: 'theirs' })
			.returning();
		await db.insert(series).values({ universeId: theirs.id, ownerId: stranger.id, title: 'X' });
		const id = await makeSeries();
		const data = (await libraryPage.load({ locals: { user: owner } } as never)) as {
			series: { id: string }[];
		};
		expect(data.series.map((s) => s.id)).toEqual([id]);
	});
});

describe('storySeriesPlace', () => {
	it('gives the series and the reading number among live stories, or null', async () => {
		const id = await makeSeries();
		for (const book of bookIds) {
			await onUniverse(universePage.actions.setStorySeries, { seriesId: id, storyId: book });
		}
		await onUniverse(universePage.actions.reorderSeries, {
			seriesId: id,
			storyId: [bookIds[2], bookIds[0], bookIds[1]]
		});
		expect(await storySeriesPlace(db, bookIds[0])).toEqual({
			seriesId: id,
			title: 'Saga',
			number: 2
		});
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, bookIds[2]));
		expect((await storySeriesPlace(db, bookIds[0]))?.number).toBe(1);
		// Agrees with listSeries for every live member.
		const [row] = await listSeries(db, universeId);
		for (const member of row.stories) {
			expect((await storySeriesPlace(db, member.id))?.number).toBe(member.number);
		}
		expect(await storySeriesPlace(db, elsewhereStoryId)).toBeNull();
		// A trashed story, or a story in a trashed universe, has no place.
		expect(await storySeriesPlace(db, bookIds[2])).toBeNull();
		await db.update(universes).set({ deletedAt: new Date() }).where(eq(universes.id, universeId));
		expect(await storySeriesPlace(db, bookIds[0])).toBeNull();
	});
});
