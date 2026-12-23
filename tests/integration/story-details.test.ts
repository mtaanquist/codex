import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { stories } from '../../src/lib/server/db/schema';
import { saveStoryDetails } from '../../src/lib/server/story-details';
import { textHash } from '../../src/lib/text-hash';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { seedStory, seedUser } from './seed';

// A details form posts every field, so a page left open must not write its
// older text over a field another window changed since.

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let story: { id: string };

const loaded = {
	title: 'Salt Road',
	author: null,
	brief: 'Old brief.',
	descriptionMd: null,
	styleNotes: null,
	coverColor: null
};
const bases = () =>
	new Map([
		['title', [textHash('Salt Road')]],
		['brief', [textHash('Old brief.')]]
	]);
const row = async () => (await db.select().from(stories).where(eq(stories.id, story.id)))[0];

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
	await pool.query('truncate table users cascade');
	ownerId = (await seedUser(db, { email: 'd@example.com', displayName: 'D' })).id;
	story = await seedStory(db, ownerId, { title: 'Salt Road' });
	await saveStoryDetails(db, ownerId, story, loaded);
	// Another window renames the story and rewrites the brief.
	await saveStoryDetails(db, ownerId, story, {
		...loaded,
		title: 'Silver Road',
		brief: 'A long new brief.'
	});
});

describe('saveStoryDetails from a page loaded before another change', () => {
	it('keeps the fields this page did not change, the title and its address too', async () => {
		const posted = { ...loaded, author: 'A. Vane' };
		expect(await saveStoryDetails(db, ownerId, story, posted, bases())).toBe('silver-road');
		expect(await row()).toMatchObject({
			title: 'Silver Road',
			slug: 'silver-road',
			author: 'A. Vane',
			brief: 'A long new brief.'
		});
	});

	it('saves nothing when a field was changed in both, and answers with the stored text', async () => {
		const posted = { ...loaded, author: 'A. Vane', brief: 'My brief.' };
		expect(await saveStoryDetails(db, ownerId, story, posted, bases())).toEqual({
			conflicts: [{ name: 'brief', stored: 'A long new brief.' }]
		});
		expect(await row()).toMatchObject({ author: null, brief: 'A long new brief.' });
	});
});
