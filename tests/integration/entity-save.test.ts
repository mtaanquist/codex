import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	characters,
	characterStoryNotes,
	entityCategories,
	loreEntries,
	loreStoryNotes,
	places,
	refusedEdits,
	revisions,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import { ENTITY_TYPE, saveEntity, type EntitySaveKind } from '../../src/lib/server/entity-save';
import { restoreRevision } from '../../src/lib/server/revisions';
import { getHistoryEntry, restoreRefusedEdit } from '../../src/lib/server/refused-edit-restore';
import type { Database } from '../../src/lib/server/auth';
import { entityFields, entityFieldsText, type EntityFields } from '../../src/lib/record-fields';
import { MAX_PROSE_CHARS } from '../../src/lib/server/prose-limit';
import { entityTable } from '../../src/lib/server/entity-lookups';
import { textHash } from '../../src/lib/text-hash';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

// The three kinds share one save flow; these assert the behaviours that must
// stay identical across them (the per-kind details live in the kind tests).

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let categoryId: string;
let universeId: string;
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
	universeId = universe.id;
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

	it('refuses a new text past its limit, but never one already stored', async () => {
		for (const kind of KINDS) {
			const save = (fields: object) =>
				saveEntity(db, kind, ids[kind], ownerId, { ...BASE, name: 'A', tags: [], ...fields });
			const refused = { ok: false, code: 'invalid' };
			const long = 'x'.repeat(MAX_PROSE_CHARS + 1);
			expect(await save({ name: 'x'.repeat(10_001) })).toMatchObject(refused);
			expect(await save({ summaryMd: long })).toMatchObject(refused);
			expect(await save({ tags: [long] })).toMatchObject(refused);
			expect(await save({ storyId, storyNotesMd: long })).toMatchObject(refused);
			await db
				.update(entityTable(ENTITY_TYPE[kind]))
				.set({ summaryMd: long })
				.where(eq(entityTable(ENTITY_TYPE[kind]).id, ids[kind]));
			expect(await save({ summaryMd: long, bodyMd: 'More.' })).toMatchObject({ ok: true });
		}
	});

	it('keeps the words of a window that still shows a long name shortened elsewhere', async () => {
		const long = 'x'.repeat(600);
		await db.update(characters).set({ name: long }).where(eq(characters.id, ids.character));
		const save = (name: string, bodyMd: string, overwrite = false) =>
			saveEntity(db, 'character', ids.character, ownerId, {
				...BASE,
				name,
				bodyMd,
				tags: [],
				overwrite,
				// What this window opened; none once the writer keeps its version.
				baseHashes: overwrite ? null : [textHash('long name')]
			});
		await saveEntity(db, 'character', ids.character, ownerId, { ...BASE, name: 'Al', tags: [] });
		expect(await save(long, 'Typed here.')).toMatchObject({ conflict: { name: 'Al' } });
		const { rows } = await pool.query('select body_md from refused_edits');
		expect(rows).toEqual([{ body_md: 'Typed here.' }]);
		// The writer keeps this window's version.
		expect(await save(long, 'Typed here.', true)).toMatchObject({ ok: true });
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

	it('refuses a story the saver owns in another universe', async () => {
		const [other] = await db.insert(universes).values({ ownerId, name: 'Other' }).returning();
		const [foreign] = await db
			.insert(stories)
			.values({ universeId: other.id, ownerId, title: 'Foreign' })
			.returning();
		for (const kind of KINDS) {
			const result = await saveEntity(db, kind, ids[kind], ownerId, {
				...BASE,
				name: NAMES[kind],
				tags: [],
				storyId: foreign.id,
				storyNotesMd: 'cross-universe'
			});
			expect(result).toMatchObject({ ok: false, code: 'not_found' });
		}
		const { rows } = await pool.query(
			`select (select count(*) from character_story_notes)
				+ (select count(*) from place_story_notes)
				+ (select count(*) from lore_story_notes) as n`
		);
		expect(Number(rows[0].n)).toBe(0);
	});

	it('upserts one row of story notes per entity and story', async () => {
		for (const kind of KINDS) {
			for (const notes of ['First.', 'Second.']) {
				const result = await saveEntity(db, kind, ids[kind], ownerId, {
					...BASE,
					name: NAMES[kind],
					tags: [],
					storyId,
					storyNotesMd: notes
				});
				expect(result.ok).toBe(true);
			}
		}
		for (const table of ['character_story_notes', 'place_story_notes', 'lore_story_notes']) {
			const { rows } = await pool.query(`select notes_md from ${table} where story_id = $1`, [
				storyId
			]);
			expect(rows.map((row) => row.notes_md)).toEqual(['Second.']);
		}
	});

	it('moves lore between categories of its universe, never into another', async () => {
		const [faction] = await db
			.insert(entityCategories)
			.values({ universeId, ownerId, name: 'Factions', sortOrder: 1 })
			.returning();
		const moved = await saveEntity(db, 'lore', ids.lore, ownerId, {
			...BASE,
			name: NAMES.lore,
			tags: [],
			categoryId: faction.id
		});
		expect(moved.ok).toBe(true);
		const [other] = await db.insert(universes).values({ ownerId, name: 'Other' }).returning();
		const [foreign] = await db
			.insert(entityCategories)
			.values({ universeId: other.id, ownerId, name: 'Foreign', sortOrder: 0 })
			.returning();
		const refused = await saveEntity(db, 'lore', ids.lore, ownerId, {
			...BASE,
			name: NAMES.lore,
			tags: [],
			categoryId: foreign.id
		});
		expect(refused).toMatchObject({ ok: false });
		const [lore] = await db.select().from(loreEntries).where(eq(loreEntries.id, ids.lore));
		expect(lore.categoryId).toBe(faction.id);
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

	it('keeps a refused version apart with its story notes, and restores it', async () => {
		const kind = 'character';
		await saveEntity(db, kind, ids[kind], ownerId, {
			...opened(kind),
			bodyMd: 'Newer.',
			storyId
		});
		const attempt = {
			...opened(kind),
			name: 'Alys',
			bodyMd: 'Typed here.',
			storyNotesMd: 'Notes typed here.',
			baseHashes: [hashOf(opened(kind))],
			storyId
		};
		expect(await saveEntity(db, kind, ids[kind], ownerId, attempt)).toMatchObject({ ok: false });
		// A retry keeps no second copy.
		await saveEntity(db, kind, ids[kind], ownerId, attempt);
		const kept = await db.select().from(refusedEdits).where(eq(refusedEdits.entityId, ids[kind]));
		expect(kept).toHaveLength(1);
		expect(kept[0]).toMatchObject({ entityType: 'character', bodyMd: 'Typed here.', title: null });
		expect(kept[0].fields).toMatchObject({
			name: 'Alys',
			storyNotes: { storyId, storyTitle: 'S', notesMd: 'Notes typed here.' }
		});
		// History holds only what the entry really had.
		const history = await db
			.select({ bodyMd: revisions.bodyMd })
			.from(revisions)
			.where(eq(revisions.entityId, ids[kind]));
		expect(history.map((row) => row.bodyMd)).not.toContain('Typed here.');
		const [character] = await db.select().from(characters).where(eq(characters.id, ids[kind]));
		expect(character).toMatchObject({ name: 'Alice', bodyMd: 'Newer.' });

		expect(await getHistoryEntry(db, ownerId, kept[0].id, 'character', ids[kind])).toMatchObject({
			refused: true,
			snapshot: { name: 'Alys', storyNotes: { notesMd: 'Notes typed here.' } }
		});
		expect(await restoreRefusedEdit(db, ownerId, kept[0].id)).toMatchObject({
			ok: true,
			mentionsUniverseId: expect.any(String)
		});
		const [restored] = await db.select().from(characters).where(eq(characters.id, ids[kind]));
		expect(restored).toMatchObject({ name: 'Alys', bodyMd: 'Typed here.' });
		const [notes] = await db
			.select()
			.from(characterStoryNotes)
			.where(eq(characterStoryNotes.characterId, ids[kind]));
		expect(notes.notesMd).toBe('Notes typed here.');
		// What it replaced is kept in History first.
		const [replaced] = await db
			.select()
			.from(revisions)
			.where(
				and(eq(revisions.entityId, ids[kind]), eq(revisions.label, 'Replaced from another window'))
			);
		expect(replaced).toMatchObject({ bodyMd: 'Newer.' });
		expect(replaced.snapshot).toMatchObject({
			name: 'Alice',
			storyNotes: { storyId, notesMd: '' }
		});
		expect(await db.select().from(refusedEdits)).toEqual([]);
	});

	it('keeps the story notes a restore replaces, unless they already match', async () => {
		const kind = 'lore';
		const first = { ...opened(kind), storyNotesMd: 'First notes.' };
		await saveEntity(db, kind, ids[kind], ownerId, { ...first, storyId });
		// Kept over a version from another window: 'First notes.' go to History.
		await saveEntity(db, kind, ids[kind], ownerId, {
			...first,
			storyNotesMd: 'Notes written since.',
			baseHashes: [hashOf(first)],
			overwrite: true,
			storyId
		});
		const [replaced] = await db
			.select()
			.from(revisions)
			.where(
				and(eq(revisions.entityId, ids[kind]), eq(revisions.label, 'Replaced from another window'))
			);
		await restoreRevision(db, ownerId, replaced.id, 'lore_entry', ids[kind]);
		const [notes] = await db
			.select()
			.from(loreStoryNotes)
			.where(eq(loreStoryNotes.loreEntryId, ids[kind]));
		expect(notes.notesMd).toBe('First notes.');
		const [before] = await db
			.select()
			.from(revisions)
			.where(and(eq(revisions.entityId, ids[kind]), eq(revisions.label, 'Before restore')));
		expect(before.snapshot?.storyNotes?.notesMd).toBe('Notes written since.');
		// Restoring the same notes again keeps no second copy.
		await restoreRevision(db, ownerId, replaced.id, 'lore_entry', ids[kind]);
		const befores = await db
			.select()
			.from(revisions)
			.where(and(eq(revisions.entityId, ids[kind]), eq(revisions.label, 'Before restore')));
		expect(befores).toHaveLength(1);
	});

	it('waits for a book in the trash before restoring its notes', async () => {
		const kind = 'character';
		await saveEntity(db, kind, ids[kind], ownerId, { ...opened(kind), bodyMd: 'Newer.', storyId });
		await saveEntity(db, kind, ids[kind], ownerId, {
			...opened(kind),
			bodyMd: 'Typed here.',
			storyNotesMd: 'Notes typed here.',
			baseHashes: [hashOf(opened(kind))],
			storyId
		});
		const [kept] = await db.select().from(refusedEdits);
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, storyId));
		expect(await restoreRefusedEdit(db, ownerId, kept.id)).toMatchObject({
			ok: false,
			code: 'conflict',
			reason: expect.stringContaining('in the trash')
		});
		// Nothing changed, and the version is still kept.
		const [character] = await db.select().from(characters).where(eq(characters.id, ids[kind]));
		expect(character.bodyMd).toBe('Newer.');
		expect(await db.select().from(refusedEdits)).toHaveLength(1);

		await db.update(stories).set({ deletedAt: null }).where(eq(stories.id, storyId));
		expect(await restoreRefusedEdit(db, ownerId, kept.id)).toMatchObject({ ok: true });
		const [notes] = await db
			.select()
			.from(characterStoryNotes)
			.where(eq(characterStoryNotes.characterId, ids[kind]));
		expect(notes.notesMd).toBe('Notes typed here.');
	});

	it('restores the rest when the book is gone for good', async () => {
		const kind = 'place';
		await saveEntity(db, kind, ids[kind], ownerId, { ...opened(kind), bodyMd: 'Newer.' });
		await db.insert(refusedEdits).values({
			ownerId,
			entityType: 'place',
			entityId: ids[kind],
			bodyMd: 'Typed here.',
			fields: {
				name: 'Halden',
				tags: [],
				summaryMd: null,
				storyNotes: { storyId: randomUUID(), storyTitle: 'Gone', notesMd: 'Lost book notes.' }
			}
		});
		const [kept] = await db.select().from(refusedEdits);
		expect(await restoreRefusedEdit(db, ownerId, kept.id)).toMatchObject({ ok: true });
		const [place] = await db.select().from(places).where(eq(places.id, ids[kind]));
		expect(place.bodyMd).toBe('Typed here.');
	});

	it('previews the stored details and relationships a refused save left alone', async () => {
		const kind = 'character';
		const details = [{ label: 'Age', value: '30' }];
		await saveEntity(db, kind, ids[kind], ownerId, { ...opened(kind), details });
		// No details in this save: the editor did not send them.
		await saveEntity(db, kind, ids[kind], ownerId, {
			name: NAMES[kind],
			tags: [],
			summaryMd: null,
			bodyMd: 'Typed here.',
			baseHashes: ['stale']
		});
		const [kept] = await db.select().from(refusedEdits);
		const preview = await getHistoryEntry(db, ownerId, kept.id, 'character', ids[kind]);
		expect(preview?.snapshot).toMatchObject({ details, relationships: [] });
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

	it('drops a late save that a newer one from the same editor landed before, for every kind', async () => {
		const TABLE = { character: 'characters', place: 'places', lore: 'lore_entries' } as const;
		const editor = 'entity-copy-aaaa';
		for (const kind of KINDS) {
			const typed = { ...opened(kind), bodyMd: 'Typed.' };
			// The retry, sent while the first save was still out, lands first.
			expect(
				await saveEntity(db, kind, ids[kind], ownerId, {
					...opened(kind),
					bodyMd: 'Typed, and more.',
					baseHashes: [hashOf(opened(kind)), hashOf(typed)],
					storyId,
					order: { source: editor, seq: 2 }
				})
			).toMatchObject({ ok: true });
			const late = await saveEntity(db, kind, ids[kind], ownerId, {
				...typed,
				baseHashes: [hashOf(opened(kind))],
				storyId,
				order: { source: editor, seq: 1 }
			});
			expect(late).toMatchObject({ ok: true, superseded: true, mentionsAffected: false });
			// A late save that matches the stored fields must not land either: the
			// writer took the text out again after it was sent.
			expect(
				await saveEntity(db, kind, ids[kind], ownerId, {
					...opened(kind),
					baseHashes: [hashOf({ ...opened(kind), bodyMd: 'Typed, and more.' })],
					storyId,
					order: { source: editor, seq: 4 }
				})
			).toMatchObject({ ok: true });
			await saveEntity(db, kind, ids[kind], ownerId, {
				...typed,
				baseHashes: [hashOf(opened(kind))],
				storyId,
				order: { source: editor, seq: 3 }
			});
			const { rows } = await pool.query(`select body_md from ${TABLE[kind]} where id = $1`, [
				ids[kind]
			]);
			expect(rows[0].body_md).toBe('');
		}
		expect(await db.select().from(refusedEdits)).toEqual([]);
	});

	it('leaves the stored order alone on a restore, for every kind', async () => {
		const TABLE = { character: 'characters', place: 'places', lore: 'lore_entries' } as const;
		const editor = 'entity-copy-aaaa';
		for (const kind of KINDS) {
			await saveEntity(db, kind, ids[kind], ownerId, {
				...opened(kind),
				bodyMd: 'Desktop.',
				baseHashes: [hashOf(opened(kind))],
				storyId,
				order: { source: editor, seq: 5 }
			});
			expect(
				await saveEntity(db, kind, ids[kind], ownerId, {
					...opened(kind),
					bodyMd: 'Laptop.',
					baseHashes: [hashOf(opened(kind))],
					storyId,
					order: { source: 'entity-copy-bbbb', seq: 1 }
				})
			).toMatchObject({ ok: false });
			const [row] = await db
				.select({ id: refusedEdits.id })
				.from(refusedEdits)
				.where(eq(refusedEdits.entityId, ids[kind]));
			expect(await restoreRefusedEdit(db, ownerId, row.id)).toMatchObject({ ok: true });
			// A restore is not an editor's autosave: the stored order stays, so the
			// first editor's late saves are still told apart.
			const { rows } = await pool.query(
				`select body_md, save_source, save_seq from ${TABLE[kind]} where id = $1`,
				[ids[kind]]
			);
			expect(rows[0], kind).toEqual({
				body_md: 'Laptop.',
				save_source: editor,
				save_seq: 5
			});
		}
	});
});
