import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { desc, eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	reviewSuggestions,
	revisions,
	sceneMarkers,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import { saveSceneBody } from '../../src/lib/server/scene-save';
import { textHash } from '../../src/lib/text-hash';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

// #2270: reopening an accepted edit to put back the original or change the
// wording, and a rejected pattern-note edit back to pending. Nothing the
// writer typed after the accept may be dropped or overwritten.

process.env.APP_SECRET = process.env.APP_SECRET || 'review-reopen-test-secret';

const {
	ACCEPTED_BEFORE_REOPEN,
	FOLLOW_UP_EXISTS,
	FOLLOWED_EDIT_UNDONE,
	FOLLOWED_EDIT_NOT_ACCEPTED,
	REOPEN_OVERLAPS,
	PASSAGE_CHANGED_SINCE_ACCEPT,
	SCENE_IN_TRASH,
	SUGGESTION_CHANGED,
	acceptedPatternEdit,
	createSuggestion,
	createThread,
	decideSuggestion,
	followUpExists,
	getOwnNote,
	listOwnNotes,
	listSuggestions,
	placeAcceptedEdit,
	reopenRejectedSuggestion,
	reviseAcceptedSuggestion
} = await import('../../src/lib/server/review');

let pool: pg.Pool;
let db: Database;
let authorId: string;
let strangerId: string;
let storyId: string;
let sceneId: string;

const BODY = 'The quick brown fox jumps over the lazy dog.';
const ACCEPTED = BODY.replace('quick', 'swift');

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table review_suggestions, review_comments, review_threads, scene_markers, revisions, scenes, chapters, stories, universes, users cascade'
	);
	const [author] = await db
		.insert(users)
		.values({ email: 'a@example.com', displayName: 'Avery', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	authorId = author.id;
	const [stranger] = await db
		.insert(users)
		.values({ email: 's@example.com', displayName: 'Sam', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	strangerId = stranger.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: authorId, name: 'U' })
		.returning({ id: universes.id });
	const [story] = await db
		.insert(stories)
		.values({ universeId: universe.id, ownerId: authorId, title: 'S' })
		.returning({ id: stories.id });
	storyId = story.id;
	const [scene] = await db
		.insert(scenes)
		.values({ storyId, globalPosition: 1, bodyMd: BODY })
		.returning({ id: scenes.id });
	sceneId = scene.id;
});

afterAll(async () => {
	await pool.end();
});

async function sceneBody(): Promise<string> {
	const [row] = await db
		.select({ bodyMd: scenes.bodyMd })
		.from(scenes)
		.where(eq(scenes.id, sceneId));
	return row.bodyMd;
}

async function setBody(bodyMd: string) {
	await db.update(scenes).set({ bodyMd }).where(eq(scenes.id, sceneId));
}

async function row(id: string) {
	const [found] = await db.select().from(reviewSuggestions).where(eq(reviewSuggestions.id, id));
	return found;
}

const stampOf = async (id: string) =>
	(await listSuggestions(db, storyId)).find((s) => s.id === id)!.stamp;

let notes = 0;

// An Assistant edit, in a pattern note unless loose is set.
async function stage(word: string, replacement: string, loose = false): Promise<string> {
	let patternThreadId: string | undefined;
	if (!loose) {
		const note = await createThread(db, {
			storyId,
			sceneId,
			anchor: null,
			author: { assistant: true },
			body: `Pattern note (speed ${++notes}): fast words.`
		});
		if (!note.ok) throw new Error(note.reason);
		patternThreadId = note.threadId;
	}
	const start = (await sceneBody()).indexOf(word);
	const made = await createSuggestion(db, {
		storyId,
		sceneId,
		author: { assistant: true },
		range: { start, end: start + word.length },
		replacement,
		patternThreadId
	});
	if (!made.ok) throw new Error(made.reason);
	return made.suggestionId;
}

async function accepted(word = 'quick', replacement = 'swift', loose = false): Promise<string> {
	const id = await stage(word, replacement, loose);
	const result = await decideSuggestion(db, authorId, storyId, id, true);
	if (!result.ok) throw new Error(result.reason);
	return id;
}

const undo = async (id: string, seen?: string) =>
	reviseAcceptedSuggestion(db, authorId, storyId, id, { undo: true }, seen ?? (await stampOf(id)));
const reword = async (id: string, wording: string, seen?: string) =>
	reviseAcceptedSuggestion(db, authorId, storyId, id, { wording }, seen ?? (await stampOf(id)));

describe('an accept remembers where it landed', () => {
	it('records the revision and the offset of the replacement', async () => {
		const id = await accepted();
		const found = await row(id);
		expect(found.appliedStart).toBe(BODY.indexOf('quick'));
		const [revision] = await db
			.select()
			.from(revisions)
			.where(eq(revisions.id, found.appliedRevisionId!));
		expect(revision.bodyMd).toBe(ACCEPTED);
		expect(revision.reason).toBe('suggestion');
		const [view] = await listSuggestions(db, storyId);
		expect(view.reopenable).toBe(true);
		// Where the accepted words now sit, for the pass list's paragraph.
		expect(view.anchor).toEqual({ start: 4, end: 9 });
	});
});

describe('where an accepted edit now sits', () => {
	it('is found from its landing, also at the very start of the scene', async () => {
		const id = await accepted('The quick', 'A swift');
		await setBody(`${BODY.replace('The quick', 'A swift')} It barks.`);
		const view = (await listSuggestions(db, storyId)).find((s) => s.id === id)!;
		expect(view.anchor).toEqual({ start: 0, end: 'A swift'.length });
		expect(view.position).toBe(0);
	});

	it('still says where it is after the writer changed the accepted words', async () => {
		const id = await accepted('quick', 'swift and sure');
		await setBody(`Morning. ${(await sceneBody()).replace('swift and sure', 'swift and steady')}`);
		const view = (await listSuggestions(db, storyId)).find((s) => s.id === id)!;
		expect(view.anchor).toBeNull();
		expect(view.position).toBe('Morning. The '.length);
	});

	it('marks nothing for a removal, but says where it was', async () => {
		const id = await accepted('quick ', '');
		await setBody(`Morning. ${await sceneBody()}`);
		const view = (await listSuggestions(db, storyId)).find((s) => s.id === id)!;
		expect(view.anchor).toBeNull();
		expect(view.position).toBe('Morning. The '.length);
	});
});

describe('putting back the original', () => {
	it('restores the original, rejects the edit and records a revision', async () => {
		const id = await accepted();
		const result = await undo(id);
		expect(result).toMatchObject({ ok: true, sceneId, bodyMd: BODY, baseHash: textHash(ACCEPTED) });
		expect(await sceneBody()).toBe(BODY);
		const found = await row(id);
		// The landing stays, marking it as put back, so it can be reopened.
		expect(found.status).toBe('rejected');
		expect(found.appliedRevisionId).not.toBeNull();
		const [latest] = await db
			.select()
			.from(revisions)
			.where(eq(revisions.entityId, sceneId))
			.orderBy(desc(revisions.createdAt))
			.limit(1);
		expect(latest).toMatchObject({
			bodyMd: BODY,
			reason: 'suggestion',
			label: 'Put back the original'
		});
	});

	it('keeps what the writer typed elsewhere since the accept', async () => {
		const id = await accepted();
		await setBody(`Morning. ${ACCEPTED} It barks.`);
		expect(await undo(id)).toMatchObject({ ok: true });
		expect(await sceneBody()).toBe(`Morning. ${BODY} It barks.`);
	});

	it('keeps text typed right against the accepted words', async () => {
		const id = await accepted();
		await setBody(ACCEPTED.replace('swift', 'very swift'));
		expect(await undo(id)).toMatchObject({ ok: true });
		expect(await sceneBody()).toBe(BODY.replace('quick', 'very quick'));
	});

	it('refuses when the writer changed the accepted words, leaving the text alone', async () => {
		const id = await accepted();
		const typed = ACCEPTED.replace('swift', 'swoft');
		await setBody(typed);
		expect(await undo(id)).toEqual({ ok: false, reason: PASSAGE_CHANGED_SINCE_ACCEPT });
		expect(await sceneBody()).toBe(typed);
		expect((await row(id)).status).toBe('accepted');
	});

	it('refuses when the accepted words were deleted', async () => {
		const id = await accepted();
		await setBody('The brown fox jumps over the lazy dog.');
		expect(await undo(id)).toEqual({ ok: false, reason: PASSAGE_CHANGED_SINCE_ACCEPT });
		expect(await sceneBody()).toBe('The brown fox jumps over the lazy dog.');
	});

	it('puts back a removal at the spot the words were taken out', async () => {
		const id = await accepted('quick ', '');
		expect(await sceneBody()).toBe('The brown fox jumps over the lazy dog.');
		await setBody('The brown fox jumps over the lazy dog. Then it rests.');
		expect(await undo(id)).toMatchObject({ ok: true });
		expect(await sceneBody()).toBe(`${BODY} Then it rests.`);
	});

	it('also works on an accepted edit outside a pattern note', async () => {
		const id = await accepted('quick', 'swift', true);
		expect(await undo(id)).toMatchObject({ ok: true });
		expect(await sceneBody()).toBe(BODY);
	});

	it('moves marker anchors with the change', async () => {
		const id = await accepted('quick', 'very swift');
		const after = await sceneBody();
		const phrase = 'lazy dog';
		const start = after.indexOf(phrase);
		const [marker] = await db
			.insert(sceneMarkers)
			.values({ sceneId, ownerId: authorId, anchorStart: start, anchorEnd: start + phrase.length })
			.returning({ id: sceneMarkers.id });
		expect(await undo(id)).toMatchObject({ ok: true });
		const [moved] = await db.select().from(sceneMarkers).where(eq(sceneMarkers.id, marker.id));
		expect((await sceneBody()).slice(moved.anchorStart!, moved.anchorEnd!)).toBe(phrase);
	});

	it('can be accepted again after a reopen, and put back again', async () => {
		const id = await accepted();
		expect(await undo(id)).toMatchObject({ ok: true });
		expect(await reopenRejectedSuggestion(db, authorId, storyId, id)).toEqual({ ok: true });
		expect(await decideSuggestion(db, authorId, storyId, id, true)).toMatchObject({ ok: true });
		expect(await sceneBody()).toBe(ACCEPTED);
		expect(await undo(id)).toMatchObject({ ok: true });
		expect(await sceneBody()).toBe(BODY);
	});
});

describe('changing the wording', () => {
	it('swaps in the new wording and keeps the edit accepted', async () => {
		const id = await accepted();
		await setBody(`${ACCEPTED} It barks.`);
		expect(await reword(id, 'nimble')).toMatchObject({ ok: true });
		expect(await sceneBody()).toBe(`${BODY.replace('quick', 'nimble')} It barks.`);
		const found = await row(id);
		expect(found).toMatchObject({ status: 'accepted', replacement: 'nimble' });
		const [labelled] = await db
			.select()
			.from(revisions)
			.where(eq(revisions.entityId, sceneId))
			.orderBy(desc(revisions.createdAt))
			.limit(1);
		expect(labelled.label).toBe('Changed wording');
		const [revision] = await db
			.select()
			.from(revisions)
			.where(eq(revisions.id, found.appliedRevisionId!));
		expect(revision.bodyMd.slice(found.appliedStart!, found.appliedStart! + 6)).toBe('nimble');
	});

	it('can be reworded twice, then the original put back', async () => {
		const id = await accepted();
		expect(await reword(id, 'nimble')).toMatchObject({ ok: true });
		expect(await reword(id, 'fleet')).toMatchObject({ ok: true });
		expect(await sceneBody()).toBe(BODY.replace('quick', 'fleet'));
		expect(await undo(id)).toMatchObject({ ok: true });
		expect(await sceneBody()).toBe(BODY);
	});

	it('refuses an edit outside a pattern note, empty wording, and the same wording', async () => {
		const loose = await accepted('quick', 'swift', true);
		expect(await reword(loose, 'nimble')).toMatchObject({ ok: false });
		const id = await accepted('lazy', 'sleepy');
		expect(await reword(id, '  ')).toMatchObject({ ok: false });
		expect(await reword(id, 'sleepy')).toMatchObject({ ok: false });
		expect(await sceneBody()).toBe(ACCEPTED.replace('lazy', 'sleepy'));
	});

	it('refuses a second change sent from a page that had not seen the first', async () => {
		const id = await accepted();
		const seen = await stampOf(id);
		expect(await reword(id, 'nimble', seen)).toMatchObject({ ok: true });
		expect(await undo(id, seen)).toEqual({ ok: false, reason: SUGGESTION_CHANGED });
		expect(await sceneBody()).toBe(BODY.replace('quick', 'nimble'));
	});
});

describe('refusals', () => {
	it('refuses a pending or rejected edit', async () => {
		const pending = await stage('quick', 'swift');
		expect(await undo(pending)).toMatchObject({ ok: false });
		await decideSuggestion(db, authorId, storyId, pending, false);
		expect(await undo(pending)).toMatchObject({ ok: false });
		expect(await sceneBody()).toBe(BODY);
	});

	it('leaves an accept from before the change closed', async () => {
		const id = await accepted();
		await db
			.update(reviewSuggestions)
			.set({ appliedRevisionId: null, appliedStart: null })
			.where(eq(reviewSuggestions.id, id));
		expect(await undo(id)).toEqual({ ok: false, reason: ACCEPTED_BEFORE_REOPEN });
		expect(await sceneBody()).toBe(ACCEPTED);
		const [view] = await listSuggestions(db, storyId);
		expect(view.reopenable).toBe(false);
	});

	it('refuses someone who does not own the story', async () => {
		const id = await accepted();
		expect(
			await reviseAcceptedSuggestion(db, strangerId, storyId, id, { undo: true })
		).toMatchObject({ ok: false });
		expect(await reopenRejectedSuggestion(db, strangerId, storyId, id)).toMatchObject({
			ok: false
		});
		expect(await sceneBody()).toBe(ACCEPTED);
	});

	it('refuses in a story that is in the trash', async () => {
		const id = await accepted();
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, storyId));
		expect(await undo(id, 'x')).toMatchObject({ ok: false });
		expect(await sceneBody()).toBe(ACCEPTED);
	});

	it('refuses every decision on a scene in the trash', async () => {
		const acceptedId = await accepted();
		const rejectedId = await stage('lazy', 'sleepy');
		await decideSuggestion(db, authorId, storyId, rejectedId, false);
		const pending = await stage('brown', 'tan');
		await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, sceneId));
		const trashed = { ok: false, reason: SCENE_IN_TRASH };
		expect(await undo(acceptedId)).toEqual(trashed);
		expect(await reword(acceptedId, 'nimble')).toEqual(trashed);
		expect(await reopenRejectedSuggestion(db, authorId, storyId, rejectedId)).toEqual(trashed);
		expect(await decideSuggestion(db, authorId, storyId, pending, true)).toEqual(trashed);
		expect(await decideSuggestion(db, authorId, storyId, pending, false)).toEqual(trashed);
		expect(await sceneBody()).toBe(ACCEPTED);
		expect((await row(pending)).status).toBe('pending');
		expect((await row(rejectedId)).status).toBe('rejected');
	});
});

describe('line breaks the save changed', () => {
	it('puts back the original when the scene went from CRLF to LF since', async () => {
		const crlf = 'First line.\r\nThe quick fox.\r\nLast line.';
		await setBody(crlf);
		const id = await accepted('quick fox.', 'swift fox.');
		expect(await sceneBody()).toBe(crlf.replace('quick', 'swift'));
		await setBody('First line.\nThe swift fox.\nLast line.');
		expect(await undo(id)).toMatchObject({ ok: true });
		expect(await sceneBody()).toBe('First line.\nThe quick fox.\nLast line.');
	});
});

describe('the re-read finds the edit where it landed', () => {
	it('places a reworded edit at its new wording', async () => {
		const id = await accepted('The quick', 'A swift');
		expect(await reword(id, 'One nimble')).toMatchObject({ ok: true });
		await setBody(`Morning. ${await sceneBody()}`);
		const edit = await acceptedPatternEdit(db, authorId, id);
		const body = await sceneBody();
		const spot = placeAcceptedEdit(edit!);
		expect(spot && body.slice(spot.start, spot.end)).toBe('One nimble');
	});
});

describe('reopening a rejected edit', () => {
	it('sets a rejected pattern-note edit back to pending without touching the text', async () => {
		const id = await stage('quick', 'swift');
		await decideSuggestion(db, authorId, storyId, id, false);
		const [before] = await listSuggestions(db, storyId);
		expect(before.reopenable).toBe(true);
		expect(await reopenRejectedSuggestion(db, authorId, storyId, id)).toEqual({ ok: true });
		expect(await row(id)).toMatchObject({ status: 'pending', decidedAt: null });
		expect(await sceneBody()).toBe(BODY);
	});

	it('refuses a pending or accepted edit, and one outside a pattern note', async () => {
		const pending = await stage('quick', 'swift');
		expect(await reopenRejectedSuggestion(db, authorId, storyId, pending)).toMatchObject({
			ok: false
		});
		const acceptedId = await accepted('lazy', 'sleepy');
		expect(await reopenRejectedSuggestion(db, authorId, storyId, acceptedId)).toMatchObject({
			ok: false
		});
		const loose = await stage('brown', 'tan', true);
		await decideSuggestion(db, authorId, storyId, loose, false);
		expect(await reopenRejectedSuggestion(db, authorId, storyId, loose)).toMatchObject({
			ok: false
		});
	});
});

describe('reopening an edit that was put back', () => {
	it('offers any edit put back with Undo again, also one outside a pattern note', async () => {
		const id = await accepted('quick', 'swift', true);
		expect(await undo(id)).toMatchObject({ ok: true });
		const [view] = await listSuggestions(db, storyId);
		expect(view).toMatchObject({ status: 'rejected', reopenable: true });
		expect(await reopenRejectedSuggestion(db, authorId, storyId, id)).toEqual({ ok: true });
		expect(await row(id)).toMatchObject({
			status: 'pending',
			appliedRevisionId: null,
			appliedStart: null
		});
		expect(await sceneBody()).toBe(BODY);
		// Accepted again, from the start.
		expect(await decideSuggestion(db, authorId, storyId, id, true)).toMatchObject({ ok: true });
		expect(await sceneBody()).toBe(ACCEPTED);
	});

	it('still refuses an edit outside a pattern note that was rejected outright', async () => {
		const id = await stage('quick', 'swift', true);
		await decideSuggestion(db, authorId, storyId, id, false);
		const [view] = await listSuggestions(db, storyId);
		expect(view.reopenable).toBe(false);
		expect(await reopenRejectedSuggestion(db, authorId, storyId, id)).toMatchObject({ ok: false });
	});

	it('offers the proposal again after an accept in the writer own wording', async () => {
		const id = await stage('quick', 'swift');
		const seen = await stampOf(id);
		expect(await decideSuggestion(db, authorId, storyId, id, true, 'nimble', seen)).toMatchObject({
			ok: true
		});
		expect(await row(id)).toMatchObject({ replacement: 'nimble', proposedReplacement: 'swift' });
		const [landing] = await db
			.select({ label: revisions.label })
			.from(revisions)
			.where(eq(revisions.id, (await row(id)).appliedRevisionId!));
		expect(landing.label).toBe('Your wording');
		expect(await undo(id)).toMatchObject({ ok: true });
		const [view] = await listSuggestions(db, storyId);
		expect(view.reopenable).toBe(true);
		expect(await reopenRejectedSuggestion(db, authorId, storyId, id)).toEqual({ ok: true });
		expect(await row(id)).toMatchObject({
			status: 'pending',
			replacement: 'swift',
			proposedReplacement: null
		});
	});

	it('shows the proposal, not the writer own wording, once put back', async () => {
		const id = await accepted();
		expect(await reword(id, 'nimble')).toMatchObject({ ok: true });
		expect(await undo(id)).toMatchObject({ ok: true });
		const [view] = await listSuggestions(db, storyId);
		expect(view).toMatchObject({ status: 'rejected', replacement: 'swift' });
		const own = await getOwnNote(db, storyId, { assistant: true }, id);
		expect(own?.edits[0]).toMatchObject({ status: 'rejected', replacement: 'swift' });
	});

	it('offers the proposal again after new wording, however many times reworded', async () => {
		const id = await accepted();
		expect((await row(id)).proposedReplacement).toBeNull();
		expect(await reword(id, 'nimble')).toMatchObject({ ok: true });
		expect(await reword(id, 'fleet')).toMatchObject({ ok: true });
		expect(await row(id)).toMatchObject({ replacement: 'fleet', proposedReplacement: 'swift' });
		expect(await undo(id)).toMatchObject({ ok: true });
		expect(await reopenRejectedSuggestion(db, authorId, storyId, id)).toEqual({ ok: true });
		expect(await row(id)).toMatchObject({ replacement: 'swift', proposedReplacement: null });
	});

	it('keeps nothing aside for an accept as proposed, wording sent or not', async () => {
		const id = await stage('quick', 'swift');
		const seen = await stampOf(id);
		expect(await decideSuggestion(db, authorId, storyId, id, true, 'swift', seen)).toMatchObject({
			ok: true
		});
		expect((await row(id)).proposedReplacement).toBeNull();
		expect(await undo(id)).toMatchObject({ ok: true });
		expect(await reopenRejectedSuggestion(db, authorId, storyId, id)).toEqual({ ok: true });
		expect((await row(id)).replacement).toBe('swift');
	});

	it('refuses while another waiting change overlaps the passage', async () => {
		const id = await stage('quick brown', 'swift tan');
		await decideSuggestion(db, authorId, storyId, id, false);
		const other = await stage('brown', 'tan');
		expect(await reopenRejectedSuggestion(db, authorId, storyId, id)).toEqual({
			ok: false,
			reason: REOPEN_OVERLAPS
		});
		// One elsewhere in the scene is no reason to refuse.
		await decideSuggestion(db, authorId, storyId, other, false);
		await stage('lazy', 'sleepy');
		expect(await reopenRejectedSuggestion(db, authorId, storyId, id)).toEqual({ ok: true });
	});

	it('refuses a reopen when the scene goes to the trash while it waits', async () => {
		const id = await stage('quick', 'swift');
		await decideSuggestion(db, authorId, storyId, id, false);
		const holder = await pool.connect();
		try {
			await holder.query('begin');
			await holder.query('select id from scenes where id = $1 for update', [sceneId]);
			const reopen = reopenRejectedSuggestion(db, authorId, storyId, id);
			await new Promise((resolve) => setTimeout(resolve, 300));
			await holder.query('update scenes set deleted_at = now() where id = $1', [sceneId]);
			await holder.query('commit');
			expect(await reopen).toEqual({ ok: false, reason: SCENE_IN_TRASH });
		} finally {
			holder.release();
		}
		expect((await row(id)).status).toBe('rejected');
	});

	it('reopens only one of two overlapping edits reopened at once', async () => {
		const first = await stage('quick brown', 'swift tan');
		const second = await stage('brown', 'tan');
		await decideSuggestion(db, authorId, storyId, first, false);
		await decideSuggestion(db, authorId, storyId, second, false);
		// Two tabs reopen at the same moment, while a save holds the scene.
		const holder = await pool.connect();
		try {
			await holder.query('begin');
			await holder.query('select id from scenes where id = $1 for update', [sceneId]);
			const both = Promise.all([
				reopenRejectedSuggestion(db, authorId, storyId, first),
				reopenRejectedSuggestion(db, authorId, storyId, second)
			]);
			await new Promise((resolve) => setTimeout(resolve, 300));
			await holder.query('commit');
			const results = await both;
			expect(results.filter((r) => r.ok)).toHaveLength(1);
			expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: REOPEN_OVERLAPS }]);
		} finally {
			holder.release();
		}
		const statuses = [(await row(first)).status, (await row(second)).status].sort();
		expect(statuses).toEqual(['pending', 'rejected']);
	});
});

describe('list_review_notes on loose edits (#2377)', () => {
	it('lists what was proposed for a rejected loose edit, and flags a withdrawn one', async () => {
		const reworded = await stage('quick', 'swift', true);
		const withdrawn = await stage('lazy', 'sleepy', true);
		// As an edit kept by Clear after its note was deleted, put back after an
		// accept in the writer's own wording, might be left.
		await db
			.update(reviewSuggestions)
			.set({ status: 'rejected', replacement: 'my own words', proposedReplacement: 'swift' })
			.where(eq(reviewSuggestions.id, reworded));
		await db
			.update(reviewSuggestions)
			.set({ status: 'rejected', withdrawnAt: new Date() })
			.where(eq(reviewSuggestions.id, withdrawn));
		const listed = (await listOwnNotes(db, storyId, { assistant: true })).edits.map((edit) => ({
			id: edit.id,
			replacement: edit.replacement,
			withdrawn: edit.withdrawn
		}));
		expect(listed).toEqual(
			expect.arrayContaining([
				{ id: reworded, replacement: 'swift', withdrawn: undefined },
				{ id: withdrawn, replacement: 'sleepy', withdrawn: true }
			])
		);
	});
});

describe('follow-ups of an edit that was put back', () => {
	async function followUp(follows: string, word: string, replacement: string) {
		const start = (await sceneBody()).indexOf(word);
		return createSuggestion(db, {
			storyId,
			sceneId,
			author: { assistant: true },
			range: { start, end: start + word.length },
			replacement,
			patternThreadId: (await row(follows)).patternThreadId!,
			followsSuggestionId: follows
		});
	}

	it('rejects a follow-up still waiting when the edit is put back', async () => {
		const id = await accepted();
		const made = await followUp(id, 'lazy', 'sleepy');
		if (!made.ok) throw new Error(made.reason);
		expect(await undo(id)).toMatchObject({ ok: true });
		expect(await row(made.suggestionId)).toMatchObject({
			status: 'rejected',
			decidedByUserId: authorId,
			withdrawnAt: expect.any(Date)
		});
	});

	it('tells the Assistant reading its note back which follow-ups were withdrawn', async () => {
		const id = await accepted();
		const withdrawn = await followUp(id, 'lazy', 'sleepy');
		if (!withdrawn.ok) throw new Error(withdrawn.reason);
		expect(await undo(id)).toMatchObject({ ok: true });
		const note = (await row(id)).patternThreadId!;
		const read = async () =>
			(await getOwnNote(db, storyId, { assistant: true }, note))!.edits.map((edit) => ({
				id: edit.id,
				status: edit.status,
				withdrawn: edit.withdrawn
			}));
		expect(await read()).toEqual(
			expect.arrayContaining([
				{ id: withdrawn.suggestionId, status: 'rejected', withdrawn: true },
				{ id, status: 'rejected', withdrawn: undefined }
			])
		);
		// One the writer turned down themselves carries no flag.
		expect(await reopenRejectedSuggestion(db, authorId, storyId, id)).toEqual({ ok: true });
		expect(await decideSuggestion(db, authorId, storyId, id, true)).toMatchObject({ ok: true });
		const turnedDown = await followUp(id, 'brown', 'tan');
		if (!turnedDown.ok) throw new Error(turnedDown.reason);
		await decideSuggestion(db, authorId, storyId, turnedDown.suggestionId, false);
		expect(await read()).toContainEqual({
			id: turnedDown.suggestionId,
			status: 'rejected',
			withdrawn: undefined
		});
		// The listing counts the withdrawn one apart from the writer's rejections.
		const listed = await listOwnNotes(db, storyId, { assistant: true });
		expect(listed.notes.find((entry) => entry.id === note)?.edits).toEqual({
			pending: 0,
			accepted: 1,
			rejected: 1,
			withdrawn: 1
		});
	});

	it('tells the review page why a closed follow-up offers no Reopen (#2374)', async () => {
		const id = await accepted();
		const withdrawn = await followUp(id, 'lazy', 'sleepy');
		if (!withdrawn.ok) throw new Error(withdrawn.reason);
		expect(await undo(id)).toMatchObject({ ok: true });
		const flags = async (suggestionId: string) => {
			const found = (await listSuggestions(db, storyId)).find((s) => s.id === suggestionId)!;
			return {
				reopenable: found.reopenable,
				withdrawn: found.withdrawn,
				followedNotAccepted: found.followedNotAccepted
			};
		};
		expect(await flags(withdrawn.suggestionId)).toEqual({
			reopenable: false,
			withdrawn: true,
			followedNotAccepted: undefined
		});
		// One the writer turned down waits on the edit it follows.
		expect(await reopenRejectedSuggestion(db, authorId, storyId, id)).toEqual({ ok: true });
		expect(await decideSuggestion(db, authorId, storyId, id, true)).toMatchObject({ ok: true });
		const turnedDown = await followUp(id, 'brown', 'tan');
		if (!turnedDown.ok) throw new Error(turnedDown.reason);
		await decideSuggestion(db, authorId, storyId, turnedDown.suggestionId, false);
		expect(await flags(turnedDown.suggestionId)).toEqual({
			reopenable: true,
			withdrawn: undefined,
			followedNotAccepted: undefined
		});
		expect(await undo(id)).toMatchObject({ ok: true });
		expect(await flags(turnedDown.suggestionId)).toEqual({
			reopenable: false,
			withdrawn: undefined,
			followedNotAccepted: true
		});
	});

	it('counts a rejected follow-up with no decider recorded as an answer', async () => {
		const id = await accepted();
		const made = await followUp(id, 'lazy', 'sleepy');
		if (!made.ok) throw new Error(made.reason);
		// As a rejection by some other path might leave it.
		await db
			.update(reviewSuggestions)
			.set({ status: 'rejected', decidedByUserId: null })
			.where(eq(reviewSuggestions.id, made.suggestionId));
		expect(await followUpExists(db, id, { assistant: true })).toBe(true);
		expect(await reopenRejectedSuggestion(db, authorId, storyId, made.suggestionId)).toEqual({
			ok: true
		});
	});

	it('stages none once the edit is put back, as a re-read still running would', async () => {
		const id = await accepted();
		expect(await undo(id)).toMatchObject({ ok: true });
		expect(await followUp(id, 'lazy', 'sleepy')).toEqual({
			ok: false,
			reason: FOLLOWED_EDIT_UNDONE
		});
	});

	it('lets the edit be followed up again once reopened and accepted again', async () => {
		const id = await accepted();
		const made = await followUp(id, 'lazy', 'sleepy');
		if (!made.ok) throw new Error(made.reason);
		expect(await undo(id)).toMatchObject({ ok: true });
		expect(await reopenRejectedSuggestion(db, authorId, storyId, id)).toEqual({ ok: true });
		expect(await decideSuggestion(db, authorId, storyId, id, true)).toMatchObject({ ok: true });
		expect(await followUpExists(db, id, { assistant: true })).toBe(false);
		expect(await followUp(id, 'brown', 'tan')).toMatchObject({ ok: true });
	});

	it('still counts a follow-up the writer turned down', async () => {
		const id = await accepted();
		const made = await followUp(id, 'lazy', 'sleepy');
		if (!made.ok) throw new Error(made.reason);
		await decideSuggestion(db, authorId, storyId, made.suggestionId, false);
		expect(await followUpExists(db, id, { assistant: true })).toBe(true);
		expect(await followUp(id, 'brown', 'tan')).toEqual({ ok: false, reason: FOLLOW_UP_EXISTS });
	});

	it('never reopens a follow-up the undo withdrew', async () => {
		const id = await accepted();
		const made = await followUp(id, 'lazy', 'sleepy');
		if (!made.ok) throw new Error(made.reason);
		expect(await undo(id)).toMatchObject({ ok: true });
		const view = (await listSuggestions(db, storyId)).find((s) => s.id === made.suggestionId)!;
		expect(view.reopenable).toBe(false);
		expect(await reopenRejectedSuggestion(db, authorId, storyId, made.suggestionId)).toEqual({
			ok: false,
			reason: FOLLOWED_EDIT_NOT_ACCEPTED
		});
		// Not once the edit is accepted again either: a new re-read follows that.
		expect(await reopenRejectedSuggestion(db, authorId, storyId, id)).toEqual({ ok: true });
		expect(await decideSuggestion(db, authorId, storyId, id, true)).toMatchObject({ ok: true });
		expect(await reopenRejectedSuggestion(db, authorId, storyId, made.suggestionId)).toEqual({
			ok: false,
			reason: FOLLOWED_EDIT_NOT_ACCEPTED
		});
	});

	it('reopens a turned-down follow-up only while its edit stays accepted', async () => {
		const id = await accepted();
		const made = await followUp(id, 'lazy', 'sleepy');
		if (!made.ok) throw new Error(made.reason);
		await decideSuggestion(db, authorId, storyId, made.suggestionId, false);
		expect(await undo(id)).toMatchObject({ ok: true });
		const view = (await listSuggestions(db, storyId)).find((s) => s.id === made.suggestionId)!;
		expect(view.reopenable).toBe(false);
		expect(await reopenRejectedSuggestion(db, authorId, storyId, made.suggestionId)).toEqual({
			ok: false,
			reason: FOLLOWED_EDIT_NOT_ACCEPTED
		});
		expect(await reopenRejectedSuggestion(db, authorId, storyId, id)).toEqual({ ok: true });
		expect(await decideSuggestion(db, authorId, storyId, id, true)).toMatchObject({ ok: true });
		expect(await reopenRejectedSuggestion(db, authorId, storyId, made.suggestionId)).toEqual({
			ok: true
		});
	});

	it('stages one follow-up per edit, as two re-reads of one edit would try', async () => {
		const id = await accepted();
		const [first, second] = await Promise.all([
			followUp(id, 'lazy', 'sleepy'),
			followUp(id, 'brown', 'tan')
		]);
		const results = [first, second];
		expect(results.filter((r) => r.ok)).toHaveLength(1);
		expect(results.find((r) => !r.ok)).toEqual({ ok: false, reason: FOLLOW_UP_EXISTS });
	});
});

describe('racing the autosave', () => {
	it('never drops text an autosave stored, whichever lands first', async () => {
		for (let round = 0; round < 15; round++) {
			await pool.query('delete from review_suggestions');
			await setBody(BODY);
			const id = await accepted();
			const seen = await stampOf(id);
			const typed = `${ACCEPTED} Round ${round}.`;
			const [undone, saved] = await Promise.all([
				undo(id, seen),
				saveSceneBody(db, sceneId, {
					title: null,
					bodyMd: typed,
					anchors: null,
					baseHashes: [textHash(ACCEPTED)],
					overwrite: false
				})
			]);
			const body = await sceneBody();
			// A save that went through is in the text; one that lost the race was
			// refused as a conflict, so the editor still holds it.
			if (saved.ok) expect(body).toContain(`Round ${round}.`);
			else expect('conflict' in saved).toBe(true);
			expect(undone.ok).toBe(true);
			expect(body).not.toContain('swift');
		}
	});

	it('refuses the undo when the autosave typed onto the accepted words first', async () => {
		const id = await accepted();
		const seen = await stampOf(id);
		const typed = ACCEPTED.replace('swift', 'swiftest');
		expect(
			await saveSceneBody(db, sceneId, {
				title: null,
				bodyMd: typed,
				anchors: null,
				baseHashes: [textHash(ACCEPTED)],
				overwrite: false
			})
		).toMatchObject({ ok: true });
		expect(await undo(id, seen)).toMatchObject({ ok: false });
		expect(await sceneBody()).toBe(typed);
	});
});
