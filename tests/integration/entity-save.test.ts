import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, asc, eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	characters,
	characterStoryNotes,
	entityCategories,
	loreEntries,
	loreStoryNotes,
	places,
	revisions,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import { saveEntity, type EntitySaveKind } from '../../src/lib/server/entity-save';
import { restoreRevision } from '../../src/lib/server/revisions';
import type { Database } from '../../src/lib/server/auth';
import { entityFields, entityFieldsText, type EntityFields } from '../../src/lib/record-fields';
import { textHash } from '../../src/lib/text-hash';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

// The three kinds share one save flow; these assert the behaviours that must
// stay identical across them (the per-kind details live in the kind tests).

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let categoryId: string;
let storyId: string;
const ids: Record<EntitySaveKind, string> = { character: '', place: '', lore: '' };

const BASE = { summaryMd: null, bodyMd: 'A body.' };

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table revisions, characters, places, lore_entries, entity_categories, stories, universes, users cascade'
	);
	const [owner] = await db
		.insert(users)
		.values({ email: 'kinds@example.com', displayName: 'K', passwordHash: 'x', role: 'user' })
		.returning();
	ownerId = owner.id;
	const [universe] = await db.insert(universes).values({ ownerId, name: 'U' }).returning();
	const [story] = await db
		.insert(stories)
		.values({ universeId: universe.id, ownerId, title: 'S' })
		.returning();
	storyId = story.id;
	const [category] = await db
		.insert(entityCategories)
		.values({ universeId: universe.id, ownerId, name: 'Cat', sortOrder: 0 })
		.returning();
	categoryId = category.id;
	const [character] = await db
		.insert(characters)
		.values({ universeId: universe.id, ownerId, name: 'Alice' })
		.returning();
	ids.character = character.id;
	const [place] = await db
		.insert(places)
		.values({ universeId: universe.id, ownerId, name: 'Halden' })
		.returning();
	ids.place = place.id;
	const [lore] = await db
		.insert(loreEntries)
		.values({ universeId: universe.id, ownerId, title: 'Toll', categoryId: category.id })
		.returning();
	ids.lore = lore.id;
});

afterAll(async () => {
	await pool.end();
});

const KINDS: EntitySaveKind[] = ['character', 'place', 'lore'];
const NAMES: Record<EntitySaveKind, string> = {
	character: 'Alice',
	place: 'Halden',
	lore: 'Toll'
};

describe('saveEntity across kinds', () => {
	it('reports mentionsAffected only when the name or tags change', async () => {
		for (const kind of KINDS) {
			const unchanged = await saveEntity(db, kind, ids[kind], ownerId, {
				...BASE,
				name: NAMES[kind],
				tags: []
			});
			expect(unchanged).toMatchObject({ ok: true, mentionsAffected: false });

			const renamed = await saveEntity(db, kind, ids[kind], ownerId, {
				...BASE,
				name: `${NAMES[kind]} II`,
				tags: []
			});
			expect(renamed).toMatchObject({ ok: true, mentionsAffected: true });

			const tagged = await saveEntity(db, kind, ids[kind], ownerId, {
				...BASE,
				name: `${NAMES[kind]} II`,
				tags: ['Sobriquet']
			});
			expect(tagged).toMatchObject({ ok: true, mentionsAffected: true });
		}
	});

	it('refuses a foreign story before writing anything', async () => {
		for (const kind of KINDS) {
			const result = await saveEntity(db, kind, ids[kind], ownerId, {
				...BASE,
				name: 'Renamed in vain',
				tags: [],
				storyId: crypto.randomUUID(),
				storyNotesMd: 'never lands'
			});
			expect(result).toMatchObject({ ok: false, code: 'not_found' });
		}
		// Nothing persisted for any kind.
		const [character] = await db.select().from(characters).where(eq(characters.id, ids.character));
		expect(character.name).not.toBe('Renamed in vain');
	});

	it('refuses a blank name and an unknown category the same way', async () => {
		for (const kind of KINDS) {
			expect(
				await saveEntity(db, kind, ids[kind], ownerId, { ...BASE, name: '  ', tags: [] })
			).toMatchObject({ ok: false });
			expect(
				await saveEntity(db, kind, ids[kind], ownerId, {
					...BASE,
					name: NAMES[kind],
					tags: [],
					categoryId: crypto.randomUUID()
				})
			).toMatchObject({ ok: false, code: 'not_found' });
		}
	});

	it('clears the category for characters and places but refuses it for lore', async () => {
		for (const kind of ['character', 'place'] as const) {
			const set = await saveEntity(db, kind, ids[kind], ownerId, {
				...BASE,
				name: NAMES[kind],
				tags: [],
				categoryId
			});
			expect(set).toMatchObject({ ok: true });
			const cleared = await saveEntity(db, kind, ids[kind], ownerId, {
				...BASE,
				name: NAMES[kind],
				tags: [],
				categoryId: null
			});
			expect(cleared).toMatchObject({ ok: true });
		}
		expect(
			await saveEntity(db, 'lore', ids.lore, ownerId, {
				...BASE,
				name: NAMES.lore,
				tags: [],
				categoryId: null
			})
		).toMatchObject({ ok: false, code: 'invalid' });
		// The lore entry keeps its category.
		const [lore] = await db.select().from(loreEntries).where(eq(loreEntries.id, ids.lore));
		expect(lore.categoryId).toBe(categoryId);
	});

	it('hides everything from a non-owner', async () => {
		for (const kind of KINDS) {
			const result = await saveEntity(db, kind, ids[kind], crypto.randomUUID(), {
				...BASE,
				name: 'Thief',
				tags: []
			});
			expect(result).toMatchObject({ ok: false });
		}
	});
});

describe('saveEntity conflict check', () => {
	const hashOf = (fields: Parameters<typeof entityFields>[0]) =>
		textHash(entityFieldsText(entityFields(fields)));
	// What an editor at story scope opened with: no summary, a body, no details.
	const opened = (kind: EntitySaveKind) => ({
		name: NAMES[kind],
		tags: [],
		summaryMd: null,
		bodyMd: '',
		details: [],
		storyNotesMd: ''
	});

	it('refuses a save from a tab that has not seen a newer edit, for every kind', async () => {
		for (const kind of KINDS) {
			// Another tab wrote a description.
			expect(
				await saveEntity(db, kind, ids[kind], ownerId, {
					...opened(kind),
					bodyMd: 'Newer, from the desktop.',
					baseHashes: [hashOf(opened(kind))],
					storyId
				})
			).toMatchObject({ ok: true });
			const stale = await saveEntity(db, kind, ids[kind], ownerId, {
				...opened(kind),
				name: `${NAMES[kind]} the Elder`,
				baseHashes: [hashOf(opened(kind))],
				storyId
			});
			expect(stale).toEqual({
				ok: false,
				conflict: {
					...opened(kind),
					bodyMd: 'Newer, from the desktop.'
				} satisfies EntityFields
			});
		}
		const [character] = await db.select().from(characters).where(eq(characters.id, ids.character));
		expect(character).toMatchObject({ name: 'Alice', bodyMd: 'Newer, from the desktop.' });
	});

	it('counts a change to the story notes, details or category as a newer edit', async () => {
		const kind = 'character';
		const start = { ...opened(kind), categoryId: null };
		await saveEntity(db, kind, ids[kind], ownerId, {
			...start,
			storyId,
			storyNotesMd: 'Elsewhere.'
		});
		expect(
			await saveEntity(db, kind, ids[kind], ownerId, {
				...start,
				bodyMd: 'Typed here.',
				baseHashes: [hashOf(start)],
				storyId
			})
		).toMatchObject({ ok: false, conflict: { storyNotesMd: 'Elsewhere.' } });
		const seen = { ...start, storyNotesMd: 'Elsewhere.' };
		await saveEntity(db, kind, ids[kind], ownerId, {
			...seen,
			details: [{ label: 'Age', value: '40' }],
			categoryId,
			storyId
		});
		expect(
			await saveEntity(db, kind, ids[kind], ownerId, {
				...seen,
				bodyMd: 'Typed here.',
				baseHashes: [hashOf(seen)],
				storyId
			})
		).toMatchObject({
			ok: false,
			conflict: { details: [{ label: 'Age', value: '40' }], categoryId }
		});
	});

	it('takes a save that matches the stored fields however they were typed', async () => {
		const kind = 'place';
		await saveEntity(db, kind, ids[kind], ownerId, { ...opened(kind), bodyMd: 'Stored.', storyId });
		expect(
			await saveEntity(db, kind, ids[kind], ownerId, {
				...opened(kind),
				name: ` ${NAMES[kind]} `,
				tags: [' ', ''],
				summaryMd: '  ',
				bodyMd: 'Stored.',
				details: [{ label: ' ', value: '' }],
				baseHashes: ['abc'],
				storyId
			})
		).toMatchObject({ ok: true });
	});

	it('keeps the replaced version in History when the writer keeps their own', async () => {
		const kind = 'lore';
		const first = { ...opened(kind), bodyMd: 'Desktop text.' };
		await saveEntity(db, kind, ids[kind], ownerId, { ...first, storyId });
		const result = await saveEntity(db, kind, ids[kind], ownerId, {
			...first,
			bodyMd: 'Laptop text.',
			baseHashes: [hashOf(first)],
			overwrite: true,
			storyId
		});
		expect(result).toMatchObject({ ok: true });
		const rows = await pool.query(
			'select body_md, reason from revisions where entity_id = $1 order by created_at',
			[ids.lore]
		);
		expect(rows.rows.map((row) => [row.body_md, row.reason])).toEqual(
			expect.arrayContaining([
				['Desktop text.', 'checkpoint'],
				['Laptop text.', 'autosave']
			])
		);
	});

	it('keeps a refused version in History with its story notes, and restores them', async () => {
		const kind = 'character';
		await saveEntity(db, kind, ids[kind], ownerId, {
			...opened(kind),
			bodyMd: 'Newer.',
			storyId
		});
		const refused = await saveEntity(db, kind, ids[kind], ownerId, {
			...opened(kind),
			name: 'Alys',
			bodyMd: 'Typed here.',
			storyNotesMd: 'Notes typed here.',
			baseHashes: [hashOf(opened(kind))],
			storyId
		});
		expect(refused).toMatchObject({ ok: false });
		const rows = await db
			.select()
			.from(revisions)
			.where(eq(revisions.entityId, ids[kind]))
			.orderBy(asc(revisions.createdAt));
		const kept = rows.at(-1)!;
		expect(kept).toMatchObject({
			bodyMd: 'Typed here.',
			reason: 'checkpoint',
			label: 'Not saved: changed in another window'
		});
		expect(kept.snapshot).toMatchObject({
			name: 'Alys',
			storyNotes: { storyId, storyTitle: 'S', notesMd: 'Notes typed here.' }
		});
		// The stored entry is in History too, and unchanged.
		expect(rows.at(-2)).toMatchObject({ bodyMd: 'Newer.', reason: 'autosave' });
		const [character] = await db.select().from(characters).where(eq(characters.id, ids[kind]));
		expect(character).toMatchObject({ name: 'Alice', bodyMd: 'Newer.' });

		expect(await restoreRevision(db, ownerId, kept.id, kind, ids[kind])).toMatchObject({
			ok: true
		});
		const [restored] = await db.select().from(characters).where(eq(characters.id, ids[kind]));
		expect(restored).toMatchObject({ name: 'Alys', bodyMd: 'Typed here.' });
		const [notes] = await db
			.select()
			.from(characterStoryNotes)
			.where(eq(characterStoryNotes.characterId, ids[kind]));
		expect(notes.notesMd).toBe('Notes typed here.');
		// The notes the restore replaced (none here) were kept first.
		const [before] = await db
			.select()
			.from(revisions)
			.where(and(eq(revisions.entityId, ids[kind]), eq(revisions.label, 'Before restore')));
		expect(before.snapshot?.storyNotes).toEqual({ storyId, storyTitle: 'S', notesMd: '' });
	});

	it('keeps the story notes a restore replaces, unless they already match', async () => {
		const kind = 'lore';
		await saveEntity(db, kind, ids[kind], ownerId, {
			...opened(kind),
			storyNotesMd: 'First notes.',
			storyId
		});
		await saveEntity(db, kind, ids[kind], ownerId, {
			...opened(kind),
			bodyMd: 'Typed here.',
			storyNotesMd: 'Refused notes.',
			baseHashes: [hashOf(opened(kind))],
			storyId
		});
		await saveEntity(db, kind, ids[kind], ownerId, {
			...opened(kind),
			storyNotesMd: 'Notes written since.',
			storyId
		});
		const [kept] = await db
			.select()
			.from(revisions)
			.where(
				and(
					eq(revisions.entityId, ids[kind]),
					eq(revisions.label, 'Not saved: changed in another window')
				)
			);
		await restoreRevision(db, ownerId, kept.id, 'lore_entry', ids[kind]);
		const [before] = await db
			.select()
			.from(revisions)
			.where(and(eq(revisions.entityId, ids[kind]), eq(revisions.label, 'Before restore')));
		expect(before.snapshot?.storyNotes?.notesMd).toBe('Notes written since.');
		// Restoring that entry brings them back, and keeps the refused ones.
		await restoreRevision(db, ownerId, before.id, 'lore_entry', ids[kind]);
		const [notes] = await db
			.select()
			.from(loreStoryNotes)
			.where(eq(loreStoryNotes.loreEntryId, ids[kind]));
		expect(notes.notesMd).toBe('Notes written since.');
		const befores = await db
			.select()
			.from(revisions)
			.where(and(eq(revisions.entityId, ids[kind]), eq(revisions.label, 'Before restore')));
		expect(befores.map((row) => row.snapshot?.storyNotes?.notesMd).sort()).toEqual([
			'Notes written since.',
			'Refused notes.'
		]);
	});

	it('keeps the replaced story notes in History when the writer keeps their own', async () => {
		const kind = 'place';
		const first = { ...opened(kind), storyNotesMd: 'Desktop notes.' };
		await saveEntity(db, kind, ids[kind], ownerId, { ...first, storyId });
		await saveEntity(db, kind, ids[kind], ownerId, {
			...first,
			storyNotesMd: 'Laptop notes.',
			baseHashes: [hashOf(first)],
			overwrite: true,
			storyId
		});
		const [checkpoint] = await db
			.select()
			.from(revisions)
			.where(and(eq(revisions.entityId, ids[kind]), eq(revisions.reason, 'checkpoint')));
		expect(checkpoint.label).toBe('Replaced from another window');
		expect(checkpoint.snapshot?.storyNotes?.notesMd).toBe('Desktop notes.');
	});
});
