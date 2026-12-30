import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	characters,
	characterStoryMemberships,
	entityCategories,
	loreEntries,
	scenes,
	stories,
	universes
} from '../../src/lib/server/db/schema';
import { searchAll } from '../../src/lib/server/search';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { seedUser } from './seed';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let strangerId: string;
let universeId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table users cascade');

	const owner = await seedUser(db, { email: 'find@example.com', displayName: 'F' });
	ownerId = owner.id;
	const stranger = await seedUser(db, { email: 'find2@example.com', displayName: 'F2' });
	strangerId = stranger.id;

	const [universe] = await db
		.insert(universes)
		.values({ ownerId, name: 'The Ashlands', slug: 'the-ashlands' })
		.returning();
	universeId = universe.id;
	const [story] = await db
		.insert(stories)
		.values({ universeId: universe.id, ownerId, title: 'Book of Ash', slug: 'book-of-ash' })
		.returning();
	await db
		.insert(scenes)
		.values({ storyId: story.id, globalPosition: 1, title: 'The toll-gate at dusk' });
	await db.insert(scenes).values({
		storyId: story.id,
		globalPosition: 2,
		title: 'Embers',
		bodyMd: 'The brazier guttered. Marra counted the obsidian coins twice before the gate opened.'
	});
	await db.insert(scenes).values({
		storyId: story.id,
		globalPosition: 3,
		title: 'Cut',
		bodyMd: 'A trashed line about obsidian that must never surface.',
		deletedAt: new Date()
	});
	await db.insert(characters).values({
		universeId: universe.id,
		ownerId,
		name: 'Marra',
		aliases: ['the Ash Queen']
	});
	const [category] = await db
		.insert(entityCategories)
		.values({ universeId: universe.id, ownerId, name: 'Lore', sortOrder: 0 })
		.returning();
	await db.insert(loreEntries).values({
		universeId: universe.id,
		ownerId,
		categoryId: category.id,
		title: 'The Long Winter',
		keywords: ['ashfall']
	});
});

afterAll(async () => {
	await pool.end();
});

describe('searchAll', () => {
	it('finds everything by substring, case-insensitively', async () => {
		const results = await searchAll(db, ownerId, 'ash');
		const labels = results.map((result) => `${result.type}:${result.label}`);
		expect(labels).toContain('universe:The Ashlands');
		expect(labels).toContain('story:Book of Ash');
		expect(labels).toContain('character:Marra'); // via the alias
		expect(labels).toContain('lore:The Long Winter'); // via the keyword
	});

	it('matches scene titles and links into the story', async () => {
		const results = await searchAll(db, ownerId, 'toll');
		expect(results).toHaveLength(1);
		expect(results[0].type).toBe('scene');
		// Search links carry the story slug; the scene stays a query id.
		expect(results[0].href).toMatch(/^\/stories\/book-of-ash\?scene=[0-9a-f-]{36}$/);
		expect(results[0].sublabel).toBe('Book of Ash');
	});

	it('is owner-scoped and treats wildcards as literals', async () => {
		expect(await searchAll(db, strangerId, 'ash')).toEqual([]);
		expect(await searchAll(db, ownerId, '%')).toEqual([]);
		expect(await searchAll(db, ownerId, '  ')).toEqual([]);
	});

	it('finds prose passages with a snippet, skipping trashed scenes', async () => {
		const results = await searchAll(db, ownerId, 'OBSIDIAN');
		const passages = results.filter((result) => result.type === 'passage');
		expect(passages).toHaveLength(1);
		expect(passages[0].label).toContain('obsidian coins');
		expect(passages[0].sublabel).toBe('Embers - Book of Ash');
		expect(passages[0].href).toMatch(/^\/stories\/book-of-ash\?scene=[0-9a-f-]{36}$/);
	});

	it('leaves a word cut at the edge out of the snippet (#3064)', async () => {
		const [passage] = await searchAll(db, ownerId, 'coins');
		expect(passage.label).toBe(
			'guttered. Marra counted the obsidian coins twice before the gate opened.'
		);
	});

	it('finds names, aliases and prose whatever the style of an apostrophe', async () => {
		const [story] = await db.select({ id: stories.id }).from(stories);
		await db.insert(characters).values([
			{ universeId, ownerId, name: "T'ren", aliases: ['the Fen\u2019s heir'] },
			{ universeId, ownerId, name: 'T\u2019ren' },
			{ universeId, ownerId, name: 'Thren' }
		]);
		await db.insert(scenes).values({
			storyId: story.id,
			globalPosition: 4,
			bodyMd: 'Rain fell on the lower road all night. Then T\u2019ren came down the stairs.'
		});
		for (const query of ["t'ren", 'T\u2019ren']) {
			const results = await searchAll(db, ownerId, query);
			expect(results.map((result) => result.type)).toEqual(['passage', 'character', 'character']);
			expect(results[0].label).toContain('T\u2019ren came down');
		}
		expect((await searchAll(db, ownerId, "fen's")).map((result) => result.label)).toEqual([
			"T'ren"
		]);
	});

	it('skips prose passages for queries shorter than three characters', async () => {
		// "ob" is inside "obsidian" but too short to search prose with.
		const results = await searchAll(db, ownerId, 'ob');
		expect(results.filter((result) => result.type === 'passage')).toEqual([]);
		const three = await searchAll(db, ownerId, 'obs');
		expect(three.filter((result) => result.type === 'passage')).toHaveLength(1);
	});

	it('tells entries of one name apart by their stories (#3062)', async () => {
		const [twin] = await db
			.insert(characters)
			.values({ universeId, ownerId, name: 'Marra' })
			.returning();
		const [story] = await db.select().from(stories).where(eq(stories.title, 'Book of Ash'));
		await db.insert(characterStoryMemberships).values({ characterId: twin.id, storyId: story.id });
		const found = async () =>
			(await searchAll(db, ownerId, 'marra', { assistant: true }))
				.filter((result) => result.type === 'character')
				.map((result) => [result.id === twin.id, result.sublabel, result.stories]);
		expect((await found()).sort()).toEqual([
			[false, 'The Ashlands', []],
			[true, 'The Ashlands - Book of Ash', [{ id: story.id, title: 'Book of Ash' }]]
		]);

		const shown = (await searchAll(db, ownerId, 'marra')).map((result) => result.sublabel);
		expect(shown).toContain('The Ashlands - in no story');

		// A story the Assistant is turned off for is not named to it.
		await db.update(stories).set({ llmConfig: { enabled: false } });
		expect((await found()).map(([, , inStories]) => inStories)).toEqual([[], []]);
	});

	it('restricts to one universe when given (the Assistant search_text tool)', async () => {
		// A second universe whose name and story also match "ash", so the filter,
		// not the absence of matches, is what narrows the results.
		const [other] = await db
			.insert(universes)
			.values({ ownerId, name: 'Ash Mirror', slug: 'ash-mirror' })
			.returning();
		await db
			.insert(stories)
			.values({ universeId: other.id, ownerId, title: 'Ash Reflected', slug: 'ash-reflected' });

		const unfiltered = await searchAll(db, ownerId, 'ash');
		expect(unfiltered.some((r) => r.label === 'Ash Mirror')).toBe(true);
		expect(unfiltered.some((r) => r.label === 'The Ashlands')).toBe(true);

		const filtered = await searchAll(db, ownerId, 'ash', { universeId });
		// Only the first universe's hits survive; the other universe is excluded.
		expect(filtered.some((r) => r.label === 'Ash Mirror')).toBe(false);
		expect(filtered.some((r) => r.label === 'Ash Reflected')).toBe(false);
		expect(filtered.some((r) => r.label === 'The Ashlands')).toBe(true);
		expect(filtered.some((r) => r.label === 'Book of Ash')).toBe(true);
	});
});
