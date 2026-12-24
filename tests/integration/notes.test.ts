import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, asc, eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { notes, refusedEdits, revisions, stories, universes } from '../../src/lib/server/db/schema';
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
import { getHistoryEntry, restoreRefusedEdit } from '../../src/lib/server/refused-edit-restore';
import { deleteStoryWithin } from '../../src/lib/server/story-delete';
import { purgeUniverseWithin } from '../../src/lib/server/universe-lifecycle';
import type { Database } from '../../src/lib/server/auth';
import { noteFields, noteFieldsText } from '../../src/lib/record-fields';
import { textHash } from '../../src/lib/text-hash';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { seedStory, seedUser } from './seed';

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

	const owner = await seedUser(db, { email: 'notes@example.com', displayName: 'N' });
	ownerId = owner.id;
	const stranger = await seedUser(db, { email: 'other@example.com', displayName: 'O' });
	strangerId = stranger.id;
	const [universe] = await db.insert(universes).values({ ownerId, name: 'U' }).returning();
	universeId = universe.id;
	const [story] = await db.insert(stories).values({ universeId, ownerId, title: 'S' }).returning();
	storyId = story.id;
});

beforeEach(async () => {
	await pool.query('truncate table notes, revisions, refused_edits cascade');
});

afterAll(async () => {
	await pool.end();
});

describe('note title length', () => {
	it('refuses a longer title past the limit, but keeps saving under a stored long one', async () => {
		const id = await createStoryNote(db, ownerId, universeId, storyId, {
			title: 'x'.repeat(10_600),
			bodyMd: 'One.'
		});
		const save = (length: number, bodyMd: string) =>
			saveNote(db, id, ownerId, { title: 'x'.repeat(length), bodyMd });
		expect(await save(10_601, 'Two.')).toMatchObject({ ok: false, code: 'invalid' });
		expect(await save(10_600, 'Two.')).toEqual({ ok: true });
		expect(await save(599, 'Three.')).toEqual({ ok: true });
		// An undo brings the longer one back.
		expect(await save(600, 'Three.')).toEqual({ ok: true });
		expect(await getNote(db, id, ownerId)).toMatchObject({ bodyMd: 'Three.' });
	});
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

	const kept = async (id: string) =>
		await db
			.select({ bodyMd: refusedEdits.bodyMd, title: refusedEdits.title })
			.from(refusedEdits)
			.where(eq(refusedEdits.entityId, id))
			.orderBy(asc(refusedEdits.createdAt));

	it('keeps each refused version apart from History, a retry once', async () => {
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
		expect(await kept(id)).toEqual([
			{ bodyMd: 'Typed here.', title: 'Old plan' },
			{ bodyMd: 'Typed here, and more.', title: 'Old plan' }
		]);
		// History holds only text the note really had.
		expect(await history(id)).toEqual([{ bodyMd: 'Newer.', reason: 'autosave', label: null }]);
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
		expect((await kept(id)).map((row) => row.bodyMd)).toEqual(['X', 'Z']);
	});

	it('records an accepted save that matches a refused version', async () => {
		const id = await createStoryNote(db, ownerId, universeId, storyId);
		await saveNote(db, id, ownerId, { title: null, bodyMd: 'Elsewhere.' });
		await saveNote(db, id, ownerId, { title: null, bodyMd: 'Mine.', baseHashes: [base(null, '')] });
		await saveNote(db, id, ownerId, {
			title: null,
			bodyMd: 'Mine.',
			baseHashes: [base(null, 'Elsewhere.')]
		});
		// History ends on it, though a refused copy of the same text is kept.
		expect((await history(id)).at(-1)).toMatchObject({ bodyMd: 'Mine.', reason: 'autosave' });
	});

	it('restores a refused version over the note, keeping what it replaces', async () => {
		const id = await createStoryNote(db, ownerId, universeId, storyId);
		await saveNote(db, id, ownerId, { title: 'Theirs', bodyMd: 'Elsewhere.' });
		await saveNote(db, id, ownerId, {
			title: 'Mine',
			bodyMd: 'Mine.',
			baseHashes: [base(null, '')]
		});
		const [row] = await db
			.select({ id: refusedEdits.id })
			.from(refusedEdits)
			.where(eq(refusedEdits.entityId, id));
		const preview = await getHistoryEntry(db, ownerId, row.id, 'note', id);
		expect(preview).toMatchObject({ bodyMd: 'Mine.', refused: true });
		expect(await getHistoryEntry(db, strangerId, row.id, 'note', id)).toBeNull();
		expect(await restoreRefusedEdit(db, strangerId, row.id)).toMatchObject({ ok: false });
		expect(await restoreRefusedEdit(db, ownerId, row.id)).toMatchObject({ ok: true });
		expect(await getNote(db, id, ownerId)).toMatchObject({ title: 'Mine', bodyMd: 'Mine.' });
		expect(await history(id)).toEqual([
			{ bodyMd: 'Elsewhere.', reason: 'autosave', label: null },
			{
				bodyMd: 'Elsewhere.',
				reason: 'checkpoint',
				label: 'Replaced from another window (title "Theirs")'
			},
			{ bodyMd: 'Mine.', reason: 'autosave', label: null }
		]);
		expect(await kept(id)).toEqual([]);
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

	// An editor numbers its saves (see save-order). A save that stalled and was
	// aborted can reach the server after its retry landed.
	const editor = 'note-copy-aaaa';

	it('drops a late save that a newer one from the same editor landed before', async () => {
		const id = await createStoryNote(db, ownerId, universeId, storyId);
		await saveNote(db, id, ownerId, {
			title: null,
			bodyMd: 'Typed, and more.',
			baseHashes: [base(null, ''), base(null, 'Typed.')],
			order: { source: editor, seq: 2 }
		});
		const late = await saveNote(db, id, ownerId, {
			title: null,
			bodyMd: 'Typed.',
			baseHashes: [base(null, '')],
			order: { source: editor, seq: 1 }
		});
		expect(late).toEqual({ ok: true, superseded: true });
		expect(await getNote(db, id, ownerId)).toMatchObject({ bodyMd: 'Typed, and more.' });
		expect(await kept(id)).toEqual([]);
	});

	it('does not let a late save put back text the writer took out', async () => {
		const id = await createStoryNote(db, ownerId, universeId, storyId);
		// The writer typed X, then deleted it: the later save sends the blank note,
		// which already matches, so its fingerprint check cannot tell them apart.
		await saveNote(db, id, ownerId, {
			title: null,
			bodyMd: '',
			baseHashes: [base(null, ''), base(null, 'X')],
			order: { source: editor, seq: 2 }
		});
		await saveNote(db, id, ownerId, {
			title: null,
			bodyMd: 'X',
			baseHashes: [base(null, '')],
			order: { source: editor, seq: 1 }
		});
		expect(await getNote(db, id, ownerId)).toMatchObject({ bodyMd: '' });
	});

	it('still checks a save from another editor against the stored note', async () => {
		const id = await createStoryNote(db, ownerId, universeId, storyId);
		await saveNote(db, id, ownerId, {
			title: null,
			bodyMd: 'Desktop.',
			baseHashes: [base(null, '')],
			order: { source: editor, seq: 5 }
		});
		expect(
			await saveNote(db, id, ownerId, {
				title: null,
				bodyMd: 'Laptop.',
				baseHashes: [base(null, '')],
				order: { source: 'note-copy-bbbb', seq: 1 }
			})
		).toMatchObject({ ok: false, conflict: { bodyMd: 'Desktop.' } });
		expect((await kept(id)).map((row) => row.bodyMd)).toEqual(['Laptop.']);
		// A restore is not an editor's autosave: the stored order stays, so the
		// first editor's late saves are still told apart.
		const [row] = await db.select({ id: refusedEdits.id }).from(refusedEdits);
		expect(await restoreRefusedEdit(db, ownerId, row.id)).toMatchObject({ ok: true });
		const [stored] = await db
			.select({ bodyMd: notes.bodyMd, saveSource: notes.saveSource, saveSeq: notes.saveSeq })
			.from(notes)
			.where(eq(notes.id, id));
		expect(stored).toEqual({ bodyMd: 'Laptop.', saveSource: editor, saveSeq: 5 });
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
	it('removes the note, its revisions and refused edits, owner-guarded', async () => {
		const id = await createUniverseNote(db, ownerId, universeId);
		await saveNote(db, id, ownerId, { title: 'Gone', bodyMd: 'soon' });
		await saveNote(db, id, ownerId, {
			title: null,
			bodyMd: 'refused',
			baseHashes: [textHash(noteFieldsText(noteFields(null, '')))]
		});
		expect(await db.select().from(refusedEdits).where(eq(refusedEdits.entityId, id))).toHaveLength(
			1
		);
		expect(await deleteNote(db, id, strangerId)).toBe(false);
		expect(await deleteNote(db, id, ownerId)).toBe(true);
		expect(await getNote(db, id, ownerId)).toBeNull();
		expect(await listRevisions(db, 'note', id)).toHaveLength(0);
		expect(await db.select().from(refusedEdits).where(eq(refusedEdits.entityId, id))).toEqual([]);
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
	it('story delete removes the story notes, their revisions and refused edits', async () => {
		const extraStory = await seedStory(db, ownerId, { universeId, title: 'Doomed' });
		const noteId = await createStoryNote(db, ownerId, universeId, extraStory.id);
		await saveNote(db, noteId, ownerId, { title: 'x', bodyMd: 'y' });
		await saveNote(db, noteId, ownerId, { title: null, bodyMd: 'z', baseHashes: ['stale'] });

		await db.transaction((tx) => deleteStoryWithin(tx, extraStory.id));
		expect(await getNote(db, noteId, ownerId)).toBeNull();
		expect(await listRevisions(db, 'note', noteId)).toHaveLength(0);
		expect(await db.select().from(refusedEdits).where(eq(refusedEdits.entityId, noteId))).toEqual(
			[]
		);
	});

	it('universe purge removes universe notes, their revisions and refused edits', async () => {
		const [doomed] = await db.insert(universes).values({ ownerId, name: 'Doomed' }).returning();
		const noteId = await createUniverseNote(db, ownerId, doomed.id);
		await saveNote(db, noteId, ownerId, { title: 'x', bodyMd: 'y' });
		await saveNote(db, noteId, ownerId, { title: null, bodyMd: 'z', baseHashes: ['stale'] });

		await db.transaction((tx) => purgeUniverseWithin(tx, doomed.id));
		expect(await db.select().from(notes).where(eq(notes.id, noteId))).toHaveLength(0);
		expect(
			await db
				.select()
				.from(revisions)
				.where(and(eq(revisions.entityType, 'note'), eq(revisions.entityId, noteId)))
		).toHaveLength(0);
		expect(await db.select().from(refusedEdits).where(eq(refusedEdits.entityId, noteId))).toEqual(
			[]
		);
	});
});
