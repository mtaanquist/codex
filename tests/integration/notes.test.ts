import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, asc, eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { notes, revisions, stories, universes, users } from '../../src/lib/server/db/schema';
import {
	createStoryNote,
	createUniverseNote,
	deleteNote,
	getNote,
	listStoryNotes,
	listUniverseNotes,
	saveNote,
	setNotePinned
} from '../../src/lib/server/notes';
import { createCheckpoint, listRevisions, restoreRevision } from '../../src/lib/server/revisions';
import { deleteStoryWithin } from '../../src/lib/server/story-delete';
import { purgeUniverseWithin } from '../../src/lib/server/universe-lifecycle';
import type { Database } from '../../src/lib/server/auth';
import { noteFields, noteFieldsText } from '../../src/lib/record-fields';
import { textHash } from '../../src/lib/text-hash';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let strangerId: string;
let universeId: string;
let storyId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
	await pool.query('truncate table notes, revisions, scenes, stories, universes, users cascade');

	const [owner] = await db
		.insert(users)
		.values({ email: 'notes@example.com', displayName: 'N', passwordHash: 'x', role: 'user' })
		.returning();
	ownerId = owner.id;
	const [stranger] = await db
		.insert(users)
		.values({ email: 'other@example.com', displayName: 'O', passwordHash: 'x', role: 'user' })
		.returning();
	strangerId = stranger.id;
	const [universe] = await db.insert(universes).values({ ownerId, name: 'U' }).returning();
	universeId = universe.id;
	const [story] = await db.insert(stories).values({ universeId, ownerId, title: 'S' }).returning();
	storyId = story.id;
});

beforeEach(async () => {
	await pool.query('truncate table notes, revisions cascade');
});

afterAll(async () => {
	await pool.end();
});

describe('note scoping', () => {
	it('separates universe notes from story notes', async () => {
		const uniId = await createUniverseNote(db, ownerId, universeId);
		const storyNoteId = await createStoryNote(db, ownerId, universeId, storyId);

		const universeList = await listUniverseNotes(db, universeId, ownerId);
		const storyList = await listStoryNotes(db, storyId, ownerId);
		expect(universeList.map((n) => n.id)).toEqual([uniId]);
		expect(storyList.map((n) => n.id)).toEqual([storyNoteId]);

		// The story note carries its universe; the universe note has no story.
		const storyNote = await getNote(db, storyNoteId, ownerId);
		expect(storyNote).toMatchObject({ universeId, storyId });
		const universeNote = await getNote(db, uniId, ownerId);
		expect(universeNote).toMatchObject({ universeId, storyId: null });
	});

	it('lists pinned first, then most recently edited', async () => {
		const a = await createUniverseNote(db, ownerId, universeId);
		const b = await createUniverseNote(db, ownerId, universeId);
		const c = await createUniverseNote(db, ownerId, universeId);
		// b edited last; c pinned.
		await saveNote(db, a, ownerId, { title: 'A', bodyMd: 'a' });
		await saveNote(db, b, ownerId, { title: 'B', bodyMd: 'b' });
		await setNotePinned(db, c, ownerId, true);

		const list = await listUniverseNotes(db, universeId, ownerId);
		expect(list[0].id).toBe(c); // pinned floats up
		expect(list[0].pinned).toBe(true);
		// Then the unpinned by recency of edit: b before a.
		expect(list.slice(1).map((n) => n.id)).toEqual([b, a]);
	});
});

describe('saveNote', () => {
	it('updates title and body and records a revision', async () => {
		const id = await createStoryNote(db, ownerId, universeId, storyId);
		const result = await saveNote(db, id, ownerId, { title: '  Session 1  ', bodyMd: 'They met.' });
		expect(result.ok).toBe(true);

		const note = await getNote(db, id, ownerId);
		expect(note).toMatchObject({ title: 'Session 1', bodyMd: 'They met.' });
		const history = await listRevisions(db, 'note', id);
		expect(history.length).toBe(1);
	});

	it('blanks a whitespace-only title and refuses another user', async () => {
		const id = await createUniverseNote(db, ownerId, universeId);
		await saveNote(db, id, ownerId, { title: '   ', bodyMd: 'x' });
		expect((await getNote(db, id, ownerId))?.title).toBeNull();
		expect(await saveNote(db, id, strangerId, { title: 'x', bodyMd: 'y' })).toMatchObject({
			ok: false
		});
	});
});

describe('saveNote conflict check', () => {
	const base = (title: string | null, bodyMd: string) =>
		textHash(noteFieldsText(noteFields(title, bodyMd)));

	it('saves when the editor saw the stored note', async () => {
		const id = await createStoryNote(db, ownerId, universeId, storyId);
		const result = await saveNote(db, id, ownerId, {
			title: 'Plan',
			bodyMd: 'First.',
			baseHashes: [base(null, '')]
		});
		expect(result).toEqual({ ok: true });
		expect(await getNote(db, id, ownerId)).toMatchObject({ title: 'Plan', bodyMd: 'First.' });
	});

	it('refuses a save from a tab that has not seen a newer edit, and returns the stored note', async () => {
		const id = await createStoryNote(db, ownerId, universeId, storyId);
		await saveNote(db, id, ownerId, { title: 'Plan', bodyMd: 'Newer, from the desktop.' });
		const stale = await saveNote(db, id, ownerId, {
			title: 'Old plan',
			bodyMd: 'Older, from the laptop.',
			baseHashes: [base(null, '')]
		});
		expect(stale).toEqual({
			ok: false,
			conflict: { title: 'Plan', bodyMd: 'Newer, from the desktop.' }
		});
		expect(await getNote(db, id, ownerId)).toMatchObject({
			title: 'Plan',
			bodyMd: 'Newer, from the desktop.'
		});
		// A title change alone counts as a newer edit too.
		await saveNote(db, id, ownerId, { title: 'Renamed', bodyMd: 'Newer, from the desktop.' });
		expect(
			await saveNote(db, id, ownerId, {
				title: 'Plan',
				bodyMd: 'Typed here.',
				baseHashes: [base('Plan', 'Newer, from the desktop.')]
			})
		).toMatchObject({ ok: false, conflict: { title: 'Renamed' } });
	});

	it('takes a save that already matches, or that knows the stored note', async () => {
		const id = await createStoryNote(db, ownerId, universeId, storyId);
		await saveNote(db, id, ownerId, { title: 'Plan', bodyMd: 'Same.' });
		expect(
			await saveNote(db, id, ownerId, { title: ' Plan ', bodyMd: 'Same.', baseHashes: ['abc'] })
		).toEqual({ ok: true });
		expect(
			await saveNote(db, id, ownerId, {
				title: 'Plan',
				bodyMd: 'More.',
				baseHashes: [base(null, ''), base('Plan', 'Same.')]
			})
		).toEqual({ ok: true });
	});

	const history = async (id: string) =>
		await db
			.select({ bodyMd: revisions.bodyMd, reason: revisions.reason, label: revisions.label })
			.from(revisions)
			.where(eq(revisions.entityId, id))
			.orderBy(asc(revisions.createdAt));

	it('keeps each refused version in History, a retry once', async () => {
		const id = await createStoryNote(db, ownerId, universeId, storyId);
		await saveNote(db, id, ownerId, { title: 'Plan', bodyMd: 'Newer.' });
		const refuse = (bodyMd: string) =>
			saveNote(db, id, ownerId, {
				title: 'Old plan',
				bodyMd,
				baseHashes: [base(null, '')]
			});
		expect(await refuse('Typed here.')).toMatchObject({ ok: false });
		await refuse('Typed here.');
		await refuse('Typed here, and more.');
		const label = 'Not saved: changed in another window (title "Old plan")';
		expect(await history(id)).toEqual([
			{ bodyMd: 'Newer.', reason: 'autosave', label: null },
			{ bodyMd: 'Typed here.', reason: 'checkpoint', label },
			{ bodyMd: 'Typed here, and more.', reason: 'checkpoint', label }
		]);
		// The note itself is untouched.
		expect(await getNote(db, id, ownerId)).toMatchObject({ title: 'Plan', bodyMd: 'Newer.' });
	});

	it("never lets one window's refused version replace another's", async () => {
		// B saves S2; A, still on the blank note, is refused with X.
		const id = await createStoryNote(db, ownerId, universeId, storyId);
		await saveNote(db, id, ownerId, {
			title: null,
			bodyMd: 'S2',
			baseHashes: [base(null, '')]
		});
		await saveNote(db, id, ownerId, { title: null, bodyMd: 'X', baseHashes: [base(null, '')] });
		// A loads the newer version and carries on from it.
		await saveNote(db, id, ownerId, {
			title: null,
			bodyMd: 'S2 then Y',
			baseHashes: [base(null, 'S2')]
		});
		// B, still on S2, is refused with Z.
		await saveNote(db, id, ownerId, { title: null, bodyMd: 'Z', baseHashes: [base(null, 'S2')] });
		const refused = (await history(id))
			.filter((row) => row.reason === 'checkpoint')
			.map((row) => row.bodyMd);
		expect(refused).toEqual(['X', 'Z']);
	});

	it('keeps the replaced text in History when the writer keeps their own version', async () => {
		const id = await createStoryNote(db, ownerId, universeId, storyId);
		await saveNote(db, id, ownerId, { title: null, bodyMd: 'Desktop text.' });
		const result = await saveNote(db, id, ownerId, {
			title: null,
			bodyMd: 'Laptop text.',
			baseHashes: [base(null, 'Desktop text.')],
			overwrite: true
		});
		expect(result).toEqual({ ok: true });
		const rows = await db
			.select({ bodyMd: revisions.bodyMd, reason: revisions.reason })
			.from(revisions)
			.where(eq(revisions.entityId, id));
		expect(rows).toEqual(
			expect.arrayContaining([
				{ bodyMd: 'Desktop text.', reason: 'checkpoint' },
				{ bodyMd: 'Laptop text.', reason: 'autosave' }
			])
		);
		const [checkpoint] = await db
			.select({ label: revisions.label })
			.from(revisions)
			.where(and(eq(revisions.entityId, id), eq(revisions.reason, 'checkpoint')));
		expect(checkpoint.label).toBe('Replaced from another window (no title)');
	});
});

describe('getNote and setNotePinned', () => {
	it('guards by owner', async () => {
		const id = await createUniverseNote(db, ownerId, universeId);
		expect(await getNote(db, id, strangerId)).toBeNull();
		expect(await setNotePinned(db, id, strangerId, true)).toBe(false);
		expect(await setNotePinned(db, id, ownerId, true)).toBe(true);
		expect((await getNote(db, id, ownerId))?.pinned).toBe(true);
	});
});

describe('deleteNote', () => {
	it('removes the note and its revisions, owner-guarded', async () => {
		const id = await createUniverseNote(db, ownerId, universeId);
		await saveNote(db, id, ownerId, { title: 'Gone', bodyMd: 'soon' });
		expect(await deleteNote(db, id, strangerId)).toBe(false);
		expect(await deleteNote(db, id, ownerId)).toBe(true);
		expect(await getNote(db, id, ownerId)).toBeNull();
		expect(await listRevisions(db, 'note', id)).toHaveLength(0);
	});
});

describe('note revisions', () => {
	it('restores a past version body-only', async () => {
		const id = await createUniverseNote(db, ownerId, universeId);
		await saveNote(db, id, ownerId, { title: 'Doc', bodyMd: 'First' });
		await createCheckpoint(db, ownerId, 'note', id, 'v1');
		await saveNote(db, id, ownerId, { title: 'Doc', bodyMd: 'Second' });

		const history = await listRevisions(db, 'note', id);
		const checkpoint = history.find((r) => r.reason === 'checkpoint');
		expect(checkpoint).toBeDefined();
		const result = await restoreRevision(db, ownerId, checkpoint!.id, 'note', id);
		expect(result.ok).toBe(true);
		expect((await getNote(db, id, ownerId))?.bodyMd).toBe('First');
		// The title is untouched by a body-only restore.
		expect((await getNote(db, id, ownerId))?.title).toBe('Doc');
	});
});

describe('cascade cleanup', () => {
	it('story delete removes the story notes and their revisions', async () => {
		const [extraStory] = await db
			.insert(stories)
			.values({ universeId, ownerId, title: 'Doomed' })
			.returning();
		const noteId = await createStoryNote(db, ownerId, universeId, extraStory.id);
		await saveNote(db, noteId, ownerId, { title: 'x', bodyMd: 'y' });

		await db.transaction((tx) => deleteStoryWithin(tx, extraStory.id));
		expect(await getNote(db, noteId, ownerId)).toBeNull();
		expect(await listRevisions(db, 'note', noteId)).toHaveLength(0);
	});

	it('universe purge removes universe notes and their revisions', async () => {
		const [doomed] = await db.insert(universes).values({ ownerId, name: 'Doomed' }).returning();
		const noteId = await createUniverseNote(db, ownerId, doomed.id);
		await saveNote(db, noteId, ownerId, { title: 'x', bodyMd: 'y' });

		await db.transaction((tx) => purgeUniverseWithin(tx, doomed.id));
		expect(await db.select().from(notes).where(eq(notes.id, noteId))).toHaveLength(0);
		expect(
			await db
				.select()
				.from(revisions)
				.where(and(eq(revisions.entityType, 'note'), eq(revisions.entityId, noteId)))
		).toHaveLength(0);
	});
});
