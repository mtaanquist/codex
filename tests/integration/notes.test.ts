import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, asc, eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	assistantChats,
	characters,
	notes,
	refusedEdits,
	revisions,
	scenes,
	stories,
	universes
} from '../../src/lib/server/db/schema';
import {
	countSpotNotes,
	createNote,
	deleteNote,
	getNote,
	listAllNotes,
	listCardNotes,
	listStoryNotes,
	listUniverseNotes,
	moveNote,
	openCardNote,
	readNewNote,
	saveNote,
	searchNotes,
	setNotePinned
} from '../../src/lib/server/notes';
import { createCheckpoint, listRevisions, restoreRevision } from '../../src/lib/server/revisions';
import { getHistoryEntry, restoreRefusedEdit } from '../../src/lib/server/refused-edit-restore';
import { deleteStoryWithin } from '../../src/lib/server/story-delete';
import { purgeUniverseWithin } from '../../src/lib/server/universe-lifecycle';
import { resolveAttachments, searchContext } from '../../src/lib/server/llm/attachments';
import type { NewNote } from '../../src/lib/wire-types';
import type { Database } from '../../src/lib/server/auth';
import { noteFields, noteFieldsText } from '../../src/lib/record-fields';
import { textHash } from '../../src/lib/text-hash';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { seedScene, seedStory, seedUser } from './seed';

const createStoryNote = (db: Database, userId: string, universeId: string, storyId: string) =>
	createNote(db, userId, { universeId, storyId }, 'S - Notes');
const createUniverseNote = (db: Database, userId: string, universeId: string) =>
	createNote(db, userId, { universeId, storyId: null }, 'U - Notes');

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
		const [{ id }] = await db
			.insert(notes)
			.values({ ownerId, universeId, storyId, title: 'x'.repeat(10_600), bodyMd: 'One.' })
			.returning();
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

describe('a note made in the notes card', () => {
	const page: NewNote['origin'] = { kind: 'page', id: null, name: 'Library' };
	const make = async (
		create: Partial<NewNote>,
		save: { title?: string; bodyMd?: string } = {},
		userId = ownerId,
		id = crypto.randomUUID()
	) => {
		const result = await saveNote(db, id, userId, {
			title: save.title ?? null,
			bodyMd: save.bodyMd ?? 'Text.',
			create: { storyId: null, universeId: null, origin: page, ...create }
		});
		return { id, result };
	};
	const row = async (id: string) =>
		(await db.select().from(notes).where(eq(notes.id, id))).at(0) ?? null;

	it('is made by its first save, once, and shows where it was made', async () => {
		const scene = await seedScene(db, storyId, { title: 'The gate' });
		const origin = { kind: 'scene' as const, id: scene.id, name: 'Old name' };
		const { id, result } = await make({ storyId, origin });
		expect(result).toEqual({ ok: true });
		expect(await row(id)).toMatchObject({ universeId, storyId, sceneId: scene.id });
		expect((await openCardNote(db, id, ownerId))?.origin).toMatchObject({
			kind: 'scene',
			name: 'The gate',
			href: expect.stringContaining(`?scene=${scene.id}`)
		});
		// Sent again, as after a lost answer: still one note, and moved ones stay put.
		await moveNote(db, id, ownerId, { storyId: null, universeId: null });
		await make({ storyId, origin }, { bodyMd: 'More.' }, ownerId, id);
		expect(await row(id)).toMatchObject({ bodyMd: 'More.', storyId: null, sceneId: null });

		// The scene goes; the name it had stays, without a link.
		await db.delete(scenes).where(eq(scenes.id, scene.id));
		expect((await openCardNote(db, id, ownerId))?.origin).toMatchObject({
			name: 'Old name',
			href: null
		});
	});

	it('leaves nothing behind when its first save is refused', async () => {
		const { id, result } = await make({}, { title: 'x'.repeat(10_001) });
		expect(result).toMatchObject({ ok: false, code: 'invalid' });
		expect(await row(id)).toBeNull();
	});

	it('is found by its first words to attach to a chat, until it has a title', async () => {
		const { id } = await make({}, { bodyMd: 'Lantern oil\nCosts more in winter.' });
		expect(await searchContext(db, ownerId, 'lantern')).toMatchObject([
			{ kind: 'note', id, label: 'Lantern oil' }
		]);
	});

	it('keeps text whose story is gone, foreign or in the trash, as a note with no story', async () => {
		const trashed = await seedStory(db, ownerId, { universeId, deletedAt: new Date() });
		const foreign = await seedStory(db, strangerId, { title: 'Theirs' });
		const theirScene = await seedScene(db, foreign.id, { title: 'Secret' });
		for (const story of [trashed.id, foreign.id, crypto.randomUUID()]) {
			const { id, result } = await make({
				storyId: story,
				origin: { kind: 'scene', id: theirScene.id, name: 'Guess' }
			});
			expect(result).toEqual({ ok: true });
			expect(await row(id)).toMatchObject({
				bodyMd: 'Text.',
				storyId: null,
				sceneId: null,
				originId: null
			});
			expect((await openCardNote(db, id, ownerId))?.origin?.name).toBe('Guess');
		}
	});

	it("never shows the name of another user's chat or entry", async () => {
		const foreign = await seedStory(db, strangerId, { title: 'Theirs' });
		const [chat] = await db
			.insert(assistantChats)
			.values({ userId: strangerId, storyId: foreign.id, title: 'Secret chat' })
			.returning();
		const [hero] = await db
			.insert(characters)
			.values({ universeId: foreign.universeId, ownerId: strangerId, name: 'Secret hero' })
			.returning();
		for (const [kind, id] of [
			['chat', chat.id],
			['character', hero.id]
		] as const) {
			const made = await make({ origin: { kind, id, name: 'Guess' } });
			expect((await openCardNote(db, made.id, ownerId))?.origin).toEqual({
				kind,
				id: null,
				name: 'Guess',
				href: null
			});
		}
	});

	it('leaves out notes whose story is in the trash', async () => {
		const doomed = await seedStory(db, ownerId, { universeId, title: 'Doomed' });
		const scene = await seedScene(db, doomed.id, { title: 'Last' });
		await make({ storyId: doomed.id, origin: { kind: 'scene', id: scene.id, name: 'Last' } });
		expect(await countSpotNotes(db, ownerId, scene.id)).toBe(1);
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, doomed.id));
		expect(await countSpotNotes(db, ownerId, scene.id)).toBe(0);
		expect(await listAllNotes(db, ownerId)).toEqual([]);
		expect(await searchNotes(db, ownerId, 'Text', 5)).toEqual([]);
	});

	it('names an untitled note by its first line in a search too', async () => {
		await make({}, { bodyMd: `First line\n${'filler '.repeat(50)}lantern` });
		const [found] = await searchNotes(db, ownerId, 'lantern', 5);
		expect(found.excerpt).toMatch(/^First line/);
	});

	it('keeps the scene an older note was made on when it moves', async () => {
		const scene = await seedScene(db, storyId, { title: 'Gate' });
		const [old] = await db
			.insert(notes)
			.values({ ownerId, universeId, storyId, sceneId: scene.id, bodyMd: 'Old.' })
			.returning();
		await moveNote(db, old.id, ownerId, { storyId: null, universeId: null });
		expect((await openCardNote(db, old.id, ownerId))?.origin).toMatchObject({
			id: scene.id,
			name: 'Gate'
		});
		await moveNote(db, old.id, ownerId, { storyId, universeId: null });
		expect(await row(old.id)).toMatchObject({ sceneId: scene.id });
	});

	it("does not touch another user's note of the same id", async () => {
		const { id } = await make({}, { bodyMd: 'Mine.' });
		const { result } = await make({}, { bodyMd: 'Taken.' }, strangerId, id);
		expect(result).toMatchObject({ ok: false, code: 'not_found' });
		expect(await row(id)).toMatchObject({ bodyMd: 'Mine.', ownerId });
	});

	it('lists this spot first, then the story, the universe and everywhere else', async () => {
		const [hero] = await db
			.insert(characters)
			.values({ universeId, ownerId, name: 'Orrin' })
			.returning();
		const origin = { kind: 'character' as const, id: hero.id, name: 'Orrin' };
		const spot = (await make({ storyId, origin })).id;
		const story = (await make({ storyId })).id;
		const universe = (await make({ universeId })).id;
		const other = (await make({}, { title: 'Ferry prices', bodyMd: 'Two coppers a head.' })).id;
		const [talk] = await db
			.insert(assistantChats)
			.values({ userId: ownerId, storyId, title: 'Talk' })
			.returning();
		const chat = (await make({ storyId, origin: { kind: 'chat', id: talk.id, name: 'Talk' } })).id;
		const at = { spot: hero.id, chat: talk.id, story: storyId, universe: universeId };
		const listed = await listCardNotes(db, ownerId, at, '');
		expect(listed.map((note) => [note.id, note.group])).toEqual([
			[spot, 'spot'],
			[chat, 'chat'],
			[story, 'story'],
			[universe, 'universe'],
			[other, 'other']
		]);
		expect(listed[0].origin?.href).toContain(`/plan?entity=${hero.id}`);
		expect(await countSpotNotes(db, ownerId, hero.id)).toBe(1);
		expect(await countSpotNotes(db, strangerId, hero.id)).toBe(0);
		// By title and by text, wherever it belongs.
		for (const q of ['ferry', 'COPPERS'])
			expect((await listCardNotes(db, ownerId, at, q)).map((note) => note.id)).toEqual([other]);
		expect(await searchNotes(db, strangerId, 'ferry', 5)).toEqual([]);
		expect(await listAllNotes(db, ownerId)).toHaveLength(5);

		// An entry in the trash is named, but there is no page to open.
		await db
			.update(characters)
			.set({ name: 'Orrin Vale', deletedAt: new Date() })
			.where(eq(characters.id, hero.id));
		expect((await openCardNote(db, spot, ownerId))?.origin).toMatchObject({
			name: 'Orrin Vale',
			href: null
		});
	});

	it('moves only to a story or universe of the user', async () => {
		const foreign = await seedStory(db, strangerId, { title: 'Theirs' });
		const { id } = await make({});
		expect(
			await moveNote(db, id, ownerId, { storyId: foreign.id, universeId: null })
		).toMatchObject({ ok: false });
		expect(
			await moveNote(db, id, ownerId, { storyId: null, universeId: foreign.universeId })
		).toMatchObject({ ok: false });
		expect(await moveNote(db, id, strangerId, { storyId: null, universeId: null })).toMatchObject({
			ok: false
		});
		expect(await moveNote(db, id, ownerId, { storyId, universeId: null })).toEqual({ ok: true });
		expect(await row(id)).toMatchObject({ storyId, universeId });
	});

	it('outlives a deleted story when it belongs to none, and reaches the Assistant when attached', async () => {
		const doomed = await seedStory(db, ownerId, { universeId, title: 'Doomed' });
		const scene = await seedScene(db, doomed.id, { title: 'Last' });
		const { id } = await make({ origin: { kind: 'scene', id: scene.id, name: 'Last' } });
		await db.transaction((tx) => deleteStoryWithin(tx, doomed.id));
		expect(await row(id)).toMatchObject({ bodyMd: 'Text.' });
		const attached = await resolveAttachments(
			db,
			ownerId,
			[{ kind: 'note', id, label: 'Note' }],
			1000
		);
		expect(attached.map((item) => item.text)).toEqual(['Text.']);
	});

	it('reads only a well-formed request', () => {
		expect(readNewNote({ storyId, origin: { kind: 'page', name: 'Library' } })).toEqual({
			storyId,
			universeId: null,
			origin: page
		});
		for (const bad of [null, 'x', {}, { origin: { kind: 'planet', name: 'x' } }])
			expect(readNewNote(bad)).toBeNull();
	});
});
