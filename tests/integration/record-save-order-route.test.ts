import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import {
	characters,
	entityCategories,
	loreEntries,
	notes,
	places,
	universes
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';
import { seedScene, seedStory, seedUser } from './seed';

// The note and entry autosave endpoints read the save order (see save-order):
// a malformed one is refused, and a late save is answered superseded.

vi.mock('#lib/server/db', () => import('./mock-db'));

vi.mock('#lib/server/jobs', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/jobs')>()),
	queueUniverseMentions: vi.fn(async () => {})
}));

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { MAX_PROSE_CHARS } = await import('#lib/server/prose-limit');
const { resetRateLimits } = await import('#lib/server/rate-limit');
const sceneRoute = await import('../../src/routes/api/scenes/[id=uuid]/+server');
const noteRoute = await import('../../src/routes/api/notes/[id=uuid]/+server');
const characterRoute = await import('../../src/routes/api/characters/[id=uuid]/+server');
const placeRoute = await import('../../src/routes/api/places/[id=uuid]/+server');
const loreRoute = await import('../../src/routes/api/lore/[id=uuid]/+server');

// Each route types its own event; the tests build it by hand.
type Put = (event: never) => Response | Promise<Response>;

let userId: string;
let noteId: string;
const entities: { name: string; put: Put; id: string; body: Record<string, unknown> }[] = [];

async function call(put: Put, id: string, body: unknown): Promise<Response> {
	try {
		return await put({
			params: { id },
			request: new Request(`http://localhost/api/x/${id}`, {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			}),
			locals: { user: { id: userId }, session: null }
		} as never);
	} catch (thrown) {
		const status = (thrown as { status?: number }).status;
		if (typeof status !== 'number') throw thrown;
		return new Response(null, { status });
	}
}

const editor = 'route-copy-aaaa';

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table scenes, stories, notes, characters, places, lore_entries, entity_categories, revisions, refused_edits, universes, users cascade'
	);
	resetRateLimits();
	const user = await seedUser(db, { email: 'order@example.com', displayName: 'O' });
	userId = user.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: userId, name: 'U' })
		.returning({ id: universes.id });
	const universeId = universe.id;
	const [note] = await db
		.insert(notes)
		.values({ ownerId: userId, universeId })
		.returning({ id: notes.id });
	noteId = note.id;
	const [category] = await db
		.insert(entityCategories)
		.values({ universeId, ownerId: userId, name: 'Cat', sortOrder: 0 })
		.returning();
	const [character] = await db
		.insert(characters)
		.values({ universeId, ownerId: userId, name: 'Alice' })
		.returning();
	const [place] = await db
		.insert(places)
		.values({ universeId, ownerId: userId, name: 'Halden' })
		.returning();
	const [lore] = await db
		.insert(loreEntries)
		.values({ universeId, ownerId: userId, title: 'Toll', categoryId: category.id })
		.returning();
	entities.length = 0;
	entities.push(
		{ name: 'character', put: characterRoute.PUT, id: character.id, body: { name: 'Alice' } },
		{ name: 'place', put: placeRoute.PUT, id: place.id, body: { name: 'Halden' } },
		{ name: 'lore', put: loreRoute.PUT, id: lore.id, body: { name: 'Toll' } }
	);
});

describe('over-long text', () => {
	it('is refused by the scene and note autosaves', async () => {
		const scene = await seedScene(db, (await seedStory(db, userId)).id, { bodyMd: 'Kept.' });
		const bodyMd = 'x'.repeat(MAX_PROSE_CHARS + 1);
		expect((await call(sceneRoute.PUT, scene.id, { bodyMd, baseHashes: [] })).status).toBe(413);
		expect((await call(noteRoute.PUT, noteId, { bodyMd, baseHashes: [] })).status).toBe(413);
	});
});

describe('note PUT save order', () => {
	it('refuses a malformed order', async () => {
		for (const order of [{ source: 'x', seq: 1 }, { source: editor, seq: 0 }, 'late']) {
			const response = await call(noteRoute.PUT, noteId, { bodyMd: 'Typed.', order });
			expect(response.status).toBe(400);
		}
	});

	it('answers superseded for a save older than one it landed', async () => {
		const newer = await call(noteRoute.PUT, noteId, {
			bodyMd: 'Typed, and more.',
			order: { source: editor, seq: 2 }
		});
		expect(await newer.json()).not.toHaveProperty('superseded');
		const late = await call(noteRoute.PUT, noteId, {
			bodyMd: 'Typed.',
			order: { source: editor, seq: 1 }
		});
		expect(late.status).toBe(200);
		expect(await late.json()).toMatchObject({ superseded: true });
	});
});

describe('entity PUT save order', () => {
	it('refuses a malformed order, for every kind', async () => {
		for (const entity of entities) {
			const response = await call(entity.put, entity.id, {
				...entity.body,
				bodyMd: 'Typed.',
				order: { source: editor, seq: 1.5 }
			});
			expect(response.status, entity.name).toBe(400);
		}
	});

	it('answers superseded for a save older than one it landed, for every kind', async () => {
		for (const entity of entities) {
			const newer = await call(entity.put, entity.id, {
				...entity.body,
				bodyMd: 'Typed, and more.',
				order: { source: editor, seq: 2 }
			});
			expect(await newer.json(), entity.name).not.toHaveProperty('superseded');
			const late = await call(entity.put, entity.id, {
				...entity.body,
				bodyMd: 'Typed.',
				order: { source: editor, seq: 1 }
			});
			expect(late.status, entity.name).toBe(200);
			expect(await late.json(), entity.name).toMatchObject({ superseded: true });
		}
	});
});

describe('text and ids the database cannot take', () => {
	it('are refused as bad input, for notes and every kind of entry', async () => {
		const bodyMd = 'Ty\u0000ped.';
		expect((await call(noteRoute.PUT, noteId, { bodyMd })).status).toBe(400);
		for (const entity of entities) {
			for (const bad of [{ bodyMd }, { categoryId: 'x' }, { storyId: 'x', storyNotesMd: '' }]) {
				const body = { ...entity.body, bodyMd: 'Typed.', ...bad };
				expect((await call(entity.put, entity.id, body)).status, entity.name).toBe(400);
			}
		}
	});
});
