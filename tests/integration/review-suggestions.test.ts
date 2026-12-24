import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { textHash } from '../../src/lib/text-hash';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, desc, eq } from 'drizzle-orm';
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
import { destroyStory, trashStory } from '../../src/lib/server/story-lifecycle';
import { recordRevision } from '../../src/lib/server/revisions';
import { saveSceneBody } from '../../src/lib/server/scene-save';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { paragraphStarts, phraseIn, sceneParagraphs, seeded } from '../prose';
import { seedUser } from './seed';

process.env.APP_SECRET = process.env.APP_SECRET || 'review-test-secret';

const {
	createReviewInvitation,
	createSuggestion,
	createThread,
	decideSuggestion,
	decideSuggestions,
	deleteSuggestion,
	ensureReviewer,
	listSuggestions,
	updateAssistantSuggestion
} = await import('../../src/lib/server/review');

let pool: pg.Pool;
let db: Database;
let authorId: string;
let strangerId: string;
let storyId: string;
let sceneId: string;
let reviewerId: string;

const BODY = 'The quick brown fox jumps over the lazy dog.';

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table review_suggestions, review_comments, review_threads, reviewers, review_invitations, revisions, scenes, chapters, stories, universes, users cascade'
	);
	const author = await seedUser(db, { email: 'a@example.com', displayName: 'Avery' });
	authorId = author.id;
	const stranger = await seedUser(db, { email: 's@example.com', displayName: 'Sam' });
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
	const invitation = await createReviewInvitation(db, { storyId, createdBy: authorId });
	const reviewer = await ensureReviewer(db, invitation.id, { displayName: 'Robin' });
	reviewerId = reviewer!.id;
});

afterAll(async () => {
	await pool.end();
});

async function suggest(range: { start: number; end: number }, replacement: string) {
	return await createSuggestion(db, {
		storyId,
		sceneId,
		author: { reviewerId },
		range,
		replacement
	});
}

async function sceneBody(): Promise<string> {
	const [row] = await db
		.select({ bodyMd: scenes.bodyMd })
		.from(scenes)
		.where(eq(scenes.id, sceneId));
	return row.bodyMd;
}

describe('base revision protection', () => {
	it('does not coalesce an autosave that a suggestion pinned as its base', async () => {
		const start = BODY.indexOf('quick');
		const made = await suggest({ start, end: start + 5 }, 'swift');
		expect(made).toMatchObject({ ok: true });
		const [pinned] = await db
			.select({ baseRevisionId: reviewSuggestions.baseRevisionId })
			.from(reviewSuggestions)
			.where(eq(reviewSuggestions.id, (made as { suggestionId: string }).suggestionId));

		const before = await db.select().from(revisions).where(eq(revisions.entityId, sceneId));
		// An autosave inside the coalesce window would normally roll the latest
		// autosave row forward; the pinned base must be left intact, so this
		// appends a new revision instead.
		await recordRevision(db, 'scene', sceneId, `${BODY} The fox rests.`, 'autosave');

		const [base] = await db
			.select({ bodyMd: revisions.bodyMd })
			.from(revisions)
			.where(eq(revisions.id, pinned.baseRevisionId!));
		expect(base.bodyMd).toBe(BODY);
		const after = await db.select().from(revisions).where(eq(revisions.entityId, sceneId));
		expect(after.length).toBe(before.length + 1);
	});
});

describe('author-authored suggestions', () => {
	it('attributes the author and marks it as theirs', async () => {
		const start = BODY.indexOf('lazy dog');
		const result = await createSuggestion(db, {
			storyId,
			sceneId,
			author: { userId: authorId },
			range: { start, end: start + 'lazy dog'.length },
			replacement: 'sleeping cat'
		});
		expect(result).toMatchObject({ ok: true });
		const [view] = await listSuggestions(db, storyId);
		expect(view.isOwner).toBe(true);
		expect(view.reviewerName).toBe('Avery');
		await db.update(users).set({ penName: 'A. Vane' }).where(eq(users.id, authorId));
		expect((await listSuggestions(db, storyId))[0].reviewerName).toBe('A. Vane');
		// A guest's suggestion is not flagged as the owner's.
		const guestStart = BODY.indexOf('brown fox');
		await suggest({ start: guestStart, end: guestStart + 'brown fox'.length }, 'red vixen');
		const views = await listSuggestions(db, storyId);
		expect(views.find((v) => v.replacement === 'red vixen')?.isOwner).toBe(false);
	});
});

describe('createSuggestion', () => {
	it('records a replacement pinned to a base revision', async () => {
		const start = BODY.indexOf('brown fox');
		const result = await suggest({ start, end: start + 'brown fox'.length }, 'red vixen');
		expect(result).toMatchObject({ ok: true });
		const [view] = await listSuggestions(db, storyId);
		expect(view.original).toBe('brown fox');
		expect(view.replacement).toBe('red vixen');
		expect(view.status).toBe('pending');
		expect(view.reviewerName).toBe('Robin');
		expect(view.anchor).toEqual({ start, end: start + 'brown fox'.length });
	});

	it('stores Windows line endings as plain newlines', async () => {
		const made = await suggest({ start: 0, end: 3 }, 'One.\r\n\r\nThe');
		const [row] = await db.select().from(reviewSuggestions);
		expect(made).toMatchObject({ ok: true, suggestionId: row.id });
		expect(row.replacement).toBe('One.\n\nThe');

		// One stored before that rule lands with plain newlines as well.
		await db.update(reviewSuggestions).set({ replacement: 'One.\r\n\r\nThe' });
		expect(await decideSuggestion(db, authorId, storyId, row.id, true)).toMatchObject({ ok: true });
		expect(await sceneBody()).toBe(`One.\n\n${BODY}`);
	});

	it('rejects no-ops and bad ranges', async () => {
		const start = BODY.indexOf('brown');
		expect(await suggest({ start, end: start + 5 }, 'brown')).toMatchObject({ ok: false });
		expect(await suggest({ start: 5, end: 99999 }, 'x')).toMatchObject({ ok: false });
		expect(await suggest({ start: 9, end: 5 }, 'x')).toMatchObject({ ok: false });
	});
});

describe('assistant suggestions', () => {
	async function assistantSuggest(range: { start: number; end: number }, replacement: string) {
		return await createSuggestion(db, {
			storyId,
			sceneId,
			author: { assistant: true },
			range,
			replacement
		});
	}

	it('drops a repeat of an identical pending suggestion', async () => {
		const start = BODY.indexOf('brown fox');
		const range = { start, end: start + 'brown fox'.length };
		expect(await assistantSuggest(range, 'red vixen')).toMatchObject({ ok: true });
		const repeat = await assistantSuggest(range, 'red vixen');
		expect(repeat).toMatchObject({ ok: false });
		expect((repeat as { reason: string }).reason).toMatch(/already staged/);
		expect(await listSuggestions(db, storyId)).toHaveLength(1);
	});

	it('still stages a different range or replacement, and a repeat after a decision', async () => {
		const start = BODY.indexOf('brown fox');
		const range = { start, end: start + 'brown fox'.length };
		const first = (await assistantSuggest(range, 'red vixen')) as { suggestionId: string };
		expect(await assistantSuggest(range, 'grey wolf')).toMatchObject({ ok: true });
		const lazy = BODY.indexOf('lazy');
		expect(await assistantSuggest({ start: lazy, end: lazy + 4 }, 'red vixen')).toMatchObject({
			ok: true
		});
		// Once the author has decided the first one, the Assistant may propose it
		// again against the text as it now stands.
		await decideSuggestion(db, authorId, storyId, first.suggestionId, false);
		expect(await assistantSuggest(range, 'red vixen')).toMatchObject({ ok: true });
	});

	it('does not dedupe the human paths', async () => {
		const start = BODY.indexOf('brown fox');
		const range = { start, end: start + 'brown fox'.length };
		expect(await suggest(range, 'red vixen')).toMatchObject({ ok: true });
		expect(await suggest(range, 'red vixen')).toMatchObject({ ok: true });
		expect(
			await createSuggestion(db, {
				storyId,
				sceneId,
				author: { userId: authorId },
				range,
				replacement: 'red vixen'
			})
		).toMatchObject({ ok: true });
		expect(await listSuggestions(db, storyId)).toHaveLength(3);
	});
});

describe('decideSuggestion', () => {
	it('accept applies the replacement, records a revision, and is final', async () => {
		const start = BODY.indexOf('brown fox');
		const { suggestionId } = (await suggest(
			{ start, end: start + 'brown fox'.length },
			'red vixen'
		)) as { ok: true; suggestionId: string };

		const result = await decideSuggestion(db, authorId, storyId, suggestionId, true);
		// The editor rebases its save check onto the returned text.
		expect(result).toMatchObject({
			ok: true,
			sceneId,
			bodyMd: BODY.replace('brown fox', 'red vixen'),
			baseHash: textHash(BODY)
		});
		expect(await sceneBody()).toBe(BODY.replace('brown fox', 'red vixen'));

		const [latest] = await db
			.select({ reason: revisions.reason })
			.from(revisions)
			.where(and(eq(revisions.entityType, 'scene'), eq(revisions.entityId, sceneId)))
			.orderBy(desc(revisions.createdAt))
			.limit(1);
		expect(latest.reason).toBe('suggestion');

		const [view] = await listSuggestions(db, storyId);
		expect(view.status).toBe('accepted');
		// A second decision is refused.
		expect(await decideSuggestion(db, authorId, storyId, suggestionId, false)).toMatchObject({
			ok: false
		});
	});

	it('applies at the re-anchored position after edits elsewhere', async () => {
		const start = BODY.indexOf('brown fox');
		const { suggestionId } = (await suggest(
			{ start, end: start + 'brown fox'.length },
			'red vixen'
		)) as { ok: true; suggestionId: string };
		// The author edits before the range; the suggestion still lands right.
		await db
			.update(scenes)
			.set({ bodyMd: 'Lo! ' + BODY })
			.where(eq(scenes.id, sceneId));

		expect(await decideSuggestion(db, authorId, storyId, suggestionId, true)).toMatchObject({
			ok: true
		});
		expect(await sceneBody()).toBe('Lo! ' + BODY.replace('brown fox', 'red vixen'));
	});

	it('refuses to accept once the passage was rewritten, but can reject', async () => {
		const start = BODY.indexOf('brown fox');
		const { suggestionId } = (await suggest(
			{ start, end: start + 'brown fox'.length },
			'red vixen'
		)) as { ok: true; suggestionId: string };
		await db
			.update(scenes)
			.set({ bodyMd: BODY.replace('brown fox', 'silver wolf') })
			.where(eq(scenes.id, sceneId));

		const [view] = await listSuggestions(db, storyId);
		expect(view.anchorLost).toBe(true);
		expect(await decideSuggestion(db, authorId, storyId, suggestionId, true)).toMatchObject({
			ok: false,
			reason: expect.stringContaining('has changed')
		});
		expect(await decideSuggestion(db, authorId, storyId, suggestionId, false)).toMatchObject({
			ok: true
		});
	});

	// The writer adds a paragraph above the passage that holds the same word.
	// The edit must land on the passage it was made on, or nowhere; never on
	// the new paragraph.
	for (const [base, added, word] of [
		['He sat by the window. The kettle was cold.', 'Hours passed. He slept badly.\n\n', 'He'],
		[
			'She opened the door and the snow came in.',
			'Snow fell all night and She had not slept.\n\n',
			'She'
		]
	]) {
		it(`never accepts onto a new paragraph above that holds "${word}"`, async () => {
			await db.update(scenes).set({ bodyMd: base }).where(eq(scenes.id, sceneId));
			const { suggestionId } = (await suggest({ start: 0, end: word.length }, 'They')) as {
				ok: true;
				suggestionId: string;
			};
			const now = added + base;
			await db.update(scenes).set({ bodyMd: now }).where(eq(scenes.id, sceneId));
			const [view] = await listSuggestions(db, storyId);
			if (view.anchor)
				expect(view.anchor).toEqual({ start: added.length, end: added.length + word.length });
			const result = await decideSuggestion(db, authorId, storyId, suggestionId, true);
			expect(await sceneBody()).toBe(result.ok ? added + 'They' + base.slice(word.length) : now);
		});
	}

	// Regressions from the review of the levelled comparison: an edit on a
	// short line is never accepted onto another copy of that line, one at a
	// time or several at once.
	const shortLines: [string, string, string, string][] = [
		[
			'M1',
			'She waited.\n"No."\n"No."\nHe left.',
			'She waited.\n"No, never."\n"No."\nHe left then.',
			'"No."'
		],
		[
			'M2',
			'She asked, "Will you come with me to the harbour?"\n"No."\nHe asked, "Is the road to the north still open?"\n"Not this week."',
			'She asked, "Will you come with me to the harbour?"\nHe asked, "Is the road to the north still open?"\n"No."',
			'"No."'
		]
	];
	for (const [name, base, now, original] of shortLines) {
		for (const bulk of [false, true]) {
			it(`${name}: never accepts onto another copy of a short line${bulk ? ', in bulk' : ''}`, async () => {
				await db.update(scenes).set({ bodyMd: base }).where(eq(scenes.id, sceneId));
				const start = base.indexOf(original);
				const { suggestionId } = (await suggest(
					{ start, end: start + original.length },
					'"Yes."'
				)) as { ok: true; suggestionId: string };
				await db.update(scenes).set({ bodyMd: now }).where(eq(scenes.id, sceneId));
				const [view] = await listSuggestions(db, storyId);
				expect(view.anchor).toBeNull();
				if (bulk) {
					const result = await decideSuggestions(db, authorId, storyId, [suggestionId], true);
					expect(result.decided).toEqual([]);
				} else {
					expect(await decideSuggestion(db, authorId, storyId, suggestionId, true)).toMatchObject({
						ok: false
					});
				}
				expect(await sceneBody()).toBe(now);
			});
		}
	}

	it('refuses to accept once the author edited inside the passage', async () => {
		const start = BODY.indexOf('quick brown');
		const { suggestionId } = (await suggest(
			{ start, end: start + 'quick brown'.length },
			'slow'
		)) as { ok: true; suggestionId: string };
		// Both ends of the range survive, but the author added words inside it.
		const edited = BODY.replace('quick brown', 'quick, very brown');
		await db.update(scenes).set({ bodyMd: edited }).where(eq(scenes.id, sceneId));

		const [view] = await listSuggestions(db, storyId);
		expect(view.anchorLost).toBe(true);
		expect(await decideSuggestion(db, authorId, storyId, suggestionId, true)).toMatchObject({
			ok: false,
			reason: expect.stringContaining('has changed')
		});
		expect(await sceneBody()).toBe(edited);
	});

	// A character diff can stretch the mapped range over an insertion right
	// next to it; the passage itself is untouched, so it still applies.
	it.each([
		['She walked in.', 'She slowly walked in.', 'walked in', 'strode in'],
		['She walked in.', 'She was walked in.', 'walked in', 'strode in'],
		['The quick brown fox', 'The quiet quick brown fox', 'quick brown', 'slow']
	])(
		'accepts after an insertion beside the passage (%s -> %s)',
		async (base, edited, target, replacement) => {
			await db.update(scenes).set({ bodyMd: base }).where(eq(scenes.id, sceneId));
			const start = base.indexOf(target);
			const { suggestionId } = (await suggest(
				{ start, end: start + target.length },
				replacement
			)) as { ok: true; suggestionId: string };
			await db.update(scenes).set({ bodyMd: edited }).where(eq(scenes.id, sceneId));

			const [view] = await listSuggestions(db, storyId);
			expect(view.anchorLost).toBe(false);
			expect(edited.slice(view.anchor!.start, view.anchor!.end)).toBe(target);
			expect(await decideSuggestion(db, authorId, storyId, suggestionId, true)).toMatchObject({
				ok: true
			});
			expect(await sceneBody()).toBe(edited.replace(target, replacement));
		}
	);

	it('handles pure insertions and pure deletions', async () => {
		const insertAt = BODY.indexOf('jumps');
		const insertion = (await suggest({ start: insertAt, end: insertAt }, 'nimbly ')) as {
			ok: true;
			suggestionId: string;
		};
		expect(
			await decideSuggestion(db, authorId, storyId, insertion.suggestionId, true)
		).toMatchObject({
			ok: true
		});
		expect(await sceneBody()).toContain('nimbly jumps');

		const current = await sceneBody();
		const delStart = current.indexOf(' over the lazy');
		const deletion = (await suggest(
			{ start: delStart, end: delStart + ' over the lazy dog'.length },
			''
		)) as { ok: true; suggestionId: string };
		expect(
			await decideSuggestion(db, authorId, storyId, deletion.suggestionId, true)
		).toMatchObject({
			ok: true
		});
		expect(await sceneBody()).not.toContain('lazy dog');
	});

	it('gives a decided edit that left no text the place it was, for reading order', async () => {
		const delStart = BODY.indexOf(' over the lazy');
		const deletion = (await suggest(
			{ start: delStart, end: delStart + ' over the lazy dog'.length },
			''
		)) as { ok: true; suggestionId: string };
		const insertAt = BODY.indexOf('fox');
		const insertion = (await suggest({ start: insertAt, end: insertAt }, 'red ')) as {
			ok: true;
			suggestionId: string;
		};
		await decideSuggestion(db, authorId, storyId, deletion.suggestionId, true);
		await decideSuggestion(db, authorId, storyId, insertion.suggestionId, false);
		const views = await listSuggestions(db, storyId);
		const deleted = views.find((v) => v.id === deletion.suggestionId)!;
		const rejected = views.find((v) => v.id === insertion.suggestionId)!;
		// Nothing to mark, but each still has its spot in the text.
		expect(deleted.anchor).toBeNull();
		expect(deleted.position).toBe(delStart);
		expect(rejected.anchor).toBeNull();
		expect(rejected.position).toBe(insertAt);
	});

	it('only the owner decides', async () => {
		const start = BODY.indexOf('quick');
		const { suggestionId } = (await suggest({ start, end: start + 5 }, 'swift')) as {
			ok: true;
			suggestionId: string;
		};
		expect(await decideSuggestion(db, strangerId, storyId, suggestionId, true)).toMatchObject({
			ok: false
		});
		expect(await sceneBody()).toBe(BODY);
	});
});

// Review anchors count characters in the stored text, so a body stored with
// \r\n (an old import) counts each break as two. The guest review page and
// the Assistant measure that way; the review centre's editor converts.
describe('a body stored with Windows line breaks', () => {
	const CRLF = 'Line one is here.\r\nThe cat sat on the mat.\r\nLine three.';
	const cat = CRLF.indexOf('cat');
	beforeEach(async () => {
		await db.update(scenes).set({ bodyMd: CRLF }).where(eq(scenes.id, sceneId));
	});

	it('accepts a replacement and an insertion at the stored offsets', async () => {
		const replace = (await suggest({ start: cat, end: cat + 3 }, 'dog')) as {
			ok: true;
			suggestionId: string;
		};
		const three = CRLF.indexOf('three');
		const insert = (await suggest({ start: three, end: three }, 'number ')) as {
			ok: true;
			suggestionId: string;
		};
		const listed = (await listSuggestions(db, storyId)).find((s) => s.id === replace.suggestionId);
		expect(listed?.original).toBe('cat');
		expect(listed?.anchor).toEqual({ start: cat, end: cat + 3 });
		expect(await decideSuggestion(db, authorId, storyId, replace.suggestionId, true)).toMatchObject(
			{ ok: true }
		);
		expect(await decideSuggestion(db, authorId, storyId, insert.suggestionId, true)).toMatchObject({
			ok: true
		});
		expect(await sceneBody()).toBe(
			'Line one is here.\r\nThe dog sat on the mat.\r\nLine number three.'
		);
	});

	it('accepts at the right place once the writer saved the text with plain newlines', async () => {
		const { suggestionId } = (await suggest({ start: cat, end: cat + 3 }, 'dog')) as {
			ok: true;
			suggestionId: string;
		};
		await db
			.update(scenes)
			.set({ bodyMd: CRLF.replace(/\r\n/g, '\n') })
			.where(eq(scenes.id, sceneId));
		expect(await decideSuggestion(db, authorId, storyId, suggestionId, true)).toMatchObject({
			ok: true
		});
		expect(await sceneBody()).toBe('Line one is here.\nThe dog sat on the mat.\nLine three.');
	});

	it('accepts a suggestion across a line break once the writer edited the text', async () => {
		const start = CRLF.indexOf('here.');
		const { suggestionId } = (await suggest({ start, end: cat }, 'here. The ')) as {
			ok: true;
			suggestionId: string;
		};
		const edited = CRLF.replace(/\r\n/g, '\n').replace('Line three.', 'Line three, at last.');
		await db.update(scenes).set({ bodyMd: edited }).where(eq(scenes.id, sceneId));
		const listed = (await listSuggestions(db, storyId)).find((s) => s.id === suggestionId);
		expect(listed?.anchor).toEqual({ start, end: edited.indexOf('cat') });
		expect(await decideSuggestion(db, authorId, storyId, suggestionId, true)).toMatchObject({
			ok: true
		});
		expect(await sceneBody()).toBe(
			'Line one is here. The cat sat on the mat.\nLine three, at last.'
		);
	});

	it('refuses a range that does not hold the text the writer selected', async () => {
		// Counted with plain newlines: one character short of "cat".
		const lf = CRLF.replace(/\r\n/g, '\n').indexOf('cat');
		const result = await createSuggestion(db, {
			storyId,
			sceneId,
			author: { userId: authorId },
			range: { start: lf, end: lf + 3 },
			original: 'cat',
			replacement: 'dog'
		});
		expect(result).toMatchObject({ ok: false });
		expect(await listSuggestions(db, storyId)).toEqual([]);
	});

	it('takes a selection across a line break, as the editor reads it', async () => {
		const start = CRLF.indexOf('here.');
		const result = await createSuggestion(db, {
			storyId,
			sceneId,
			author: { userId: authorId },
			range: { start, end: cat },
			original: 'here.\nThe ',
			replacement: 'here. The '
		});
		expect(result).toMatchObject({ ok: true });
	});
});

describe('accepting what the writer saw', () => {
	const CHANGED = 'This suggestion changed. Read it again.';

	async function assistantSuggests(word: string, replacement: string) {
		const start = BODY.indexOf(word);
		const made = await createSuggestion(db, {
			storyId,
			sceneId,
			author: { assistant: true },
			range: { start, end: start + word.length },
			replacement
		});
		if (!made.ok) throw new Error(made.reason);
		return made.suggestionId;
	}
	const stampOf = async (id: string) =>
		(await listSuggestions(db, storyId)).find((row) => row.id === id)!.stamp;
	const revise = (suggestionId: string, replacement: string) =>
		updateAssistantSuggestion(db, { storyId, suggestionId, replacement });

	it('refuses an accept when the replacement changed after the writer read it', async () => {
		const id = await assistantSuggests('quick', 'swift');
		const seen = await stampOf(id);
		expect(await revise(id, 'DELETED EVERYTHING')).toEqual({ ok: true });
		expect(await decideSuggestion(db, authorId, storyId, id, true, undefined, seen)).toEqual({
			ok: false,
			reason: CHANGED
		});
		expect(await sceneBody()).toBe(BODY);
		const [row] = await listSuggestions(db, storyId);
		expect(row).toMatchObject({ status: 'pending', replacement: 'DELETED EVERYTHING' });
		// Read again, it can be accepted as it now stands.
		expect(
			await decideSuggestion(db, authorId, storyId, id, true, undefined, row.stamp)
		).toMatchObject({ ok: true });
		expect(await sceneBody()).toBe(BODY.replace('quick', 'DELETED EVERYTHING'));
	});

	it('gives the same text the same stamp and other text another', async () => {
		const id = await assistantSuggests('quick', 'swift');
		const first = await stampOf(id);
		await revise(id, 'fast');
		expect(await stampOf(id)).not.toBe(first);
		await revise(id, 'swift');
		expect(await stampOf(id)).toBe(first);
	});

	it('holds the writers own wording to the suggestion they reworded', async () => {
		const made = await createThread(db, {
			storyId,
			sceneId,
			anchor: null,
			author: { assistant: true },
			body: 'Pattern note (quick): overused.'
		});
		if (!made.ok) throw new Error(made.reason);
		const start = BODY.indexOf('quick');
		const staged = await createSuggestion(db, {
			storyId,
			sceneId,
			author: { assistant: true },
			range: { start, end: start + 5 },
			replacement: 'swift',
			patternThreadId: made.threadId
		});
		if (!staged.ok) throw new Error(staged.reason);
		const seen = await stampOf(staged.suggestionId);
		await revise(staged.suggestionId, 'fast');
		expect(
			await decideSuggestion(db, authorId, storyId, staged.suggestionId, true, 'brisk', seen)
		).toEqual({ ok: false, reason: CHANGED });
		expect(await sceneBody()).toBe(BODY);
	});

	it('accepts the ones still as read and leaves out the one that changed', async () => {
		const quick = await assistantSuggests('quick', 'swift');
		const dog = await assistantSuggests('lazy dog', 'sleeping hound');
		const seen = { [quick]: await stampOf(quick), [dog]: await stampOf(dog) };
		await revise(quick, 'DELETED EVERYTHING');
		const result = await decideSuggestions(db, authorId, storyId, [quick, dog], true, seen);
		expect(result.decided).toEqual([dog]);
		expect(result.failed).toEqual([{ id: quick, reason: CHANGED }]);
		expect(await sceneBody()).toBe(BODY.replace('lazy dog', 'sleeping hound'));
	});

	it('never applies text that arrives while the accept is under way', async () => {
		// Whichever lands first, the scene holds the text the writer read or
		// nothing of this suggestion at all.
		for (let round = 0; round < 15; round++) {
			await db.update(scenes).set({ bodyMd: BODY }).where(eq(scenes.id, sceneId));
			const id = await assistantSuggests('quick', `swift${round}`);
			const seen = await stampOf(id);
			const [decided] = await Promise.all([
				decideSuggestion(db, authorId, storyId, id, true, undefined, seen),
				revise(id, 'UNSEEN')
			]);
			const body = await sceneBody();
			expect(body).not.toContain('UNSEEN');
			expect(body).toBe(decided.ok ? BODY.replace('quick', `swift${round}`) : BODY);
			await pool.query('delete from review_suggestions');
		}
	});
});

describe('decideSuggestions (several at once)', () => {
	// Round 8, 3: one mapper serves every accept in a bulk accept, and the
	// cost of finding lines and sentences is not charged to its budget, so
	// the last of 200 is placed as surely as the first.
	it('accepts 200 suggestions made on 200 versions of a long scene', async () => {
		const paragraphs = sceneParagraphs(71, 150_000).slice(0, 400);
		expect(paragraphs.length).toBe(400);
		const next = seeded(72);
		const ids: string[] = [];
		let version = [...paragraphs];
		for (let n = 0; n < 200; n++) {
			// A typo in an odd paragraph, then a suggestion in an even one.
			const k = 2 * next(200) + 1;
			version[k] = version[k].replace(/ the /, ' teh ');
			version = [...version];
			const body = version.join('\n\n');
			await db.update(scenes).set({ bodyMd: body }).where(eq(scenes.id, sceneId));
			const at = phraseIn(version[2 * n])!;
			const start = paragraphStarts(version)[2 * n] + at[0];
			const made = await suggest({ start, end: start + at[1] - at[0] }, 'X');
			if (!made.ok) throw new Error(made.reason);
			ids.push(made.suggestionId);
			// Then its paragraph's first letter changes, so placing it takes a
			// character diff.
			version[2 * n] = `Q${version[2 * n].slice(1)}`;
		}
		await db
			.update(scenes)
			.set({ bodyMd: version.join('\n\n') })
			.where(eq(scenes.id, sceneId));
		const result = await decideSuggestions(db, authorId, storyId, ids, true);
		expect(result.failed).toEqual([]);
		expect(result.decided).toHaveLength(200);
	}, 120_000);

	async function suggestWord(word: string, replacement: string) {
		const start = BODY.indexOf(word);
		const made = await suggest({ start, end: start + word.length }, replacement);
		if (!made.ok) throw new Error(made.reason);
		return made.suggestionId;
	}

	it('accepts each against the text the one before left, with one history entry each', async () => {
		const fox = await suggestWord('brown fox', 'red vixen');
		const dog = await suggestWord('lazy dog', 'sleeping hound');
		const quick = await suggestWord('quick', 'slow');

		const result = await decideSuggestions(db, authorId, storyId, [dog, fox, quick], true);
		const after = 'The slow red vixen jumps over the sleeping hound.';
		expect(result).toEqual({
			decided: [dog, fox, quick],
			failed: [],
			// The editor rebases onto the final text from the text before the first.
			accepted: { sceneId, bodyMd: after, baseHash: textHash(BODY) },
			sceneIds: [sceneId]
		});
		expect(await sceneBody()).toBe(after);
		const history = await db
			.select({ reason: revisions.reason })
			.from(revisions)
			.where(and(eq(revisions.entityType, 'scene'), eq(revisions.entityId, sceneId)));
		expect(history.filter((row) => row.reason === 'suggestion')).toHaveLength(3);
	});

	it('leaves out the one whose passage an earlier accept changed, and says so', async () => {
		const fox = await suggestWord('brown fox', 'red vixen');
		const overlap = await suggestWord('quick brown', 'slow grey');
		const dog = await suggestWord('lazy dog', 'sleeping hound');

		const result = await decideSuggestions(db, authorId, storyId, [fox, overlap, dog], true);
		expect(result.decided).toEqual([fox, dog]);
		expect(result.failed).toEqual([{ id: overlap, reason: expect.stringContaining('changed') }]);
		expect(await sceneBody()).toBe('The quick red vixen jumps over the sleeping hound.');
		expect(result.accepted?.bodyMd).toBe(await sceneBody());
		const pending = (await listSuggestions(db, storyId)).filter((s) => s.status === 'pending');
		expect(pending.map((s) => s.id)).toEqual([overlap]);
	});

	it('reports the text a change was made on, so a write in between is caught', async () => {
		const fox = await suggestWord('brown fox', 'red vixen');
		const dog = await suggestWord('lazy dog', 'sleeping hound');
		// The first accept alone, then a save from elsewhere, then the second.
		await decideSuggestions(db, authorId, storyId, [fox], true);
		const between = `${await sceneBody()} More.`;
		await db.update(scenes).set({ bodyMd: between }).where(eq(scenes.id, sceneId));
		const result = await decideSuggestions(db, authorId, storyId, [dog], true);
		// One change is its own chain: it reports the text it was made on, and
		// the editor's save check refuses a base it never saw.
		expect(result.accepted).toEqual({
			sceneId,
			bodyMd: between.replace('lazy dog', 'sleeping hound'),
			baseHash: textHash(between)
		});
	});

	it('rejects several without touching the text', async () => {
		const fox = await suggestWord('brown fox', 'red vixen');
		const dog = await suggestWord('lazy dog', 'sleeping hound');
		const result = await decideSuggestions(db, authorId, storyId, [fox, dog, fox], false);
		expect(result).toEqual({ decided: [fox, dog], failed: [], accepted: null, sceneIds: [] });
		expect(await sceneBody()).toBe(BODY);
		expect((await listSuggestions(db, storyId)).map((s) => s.status)).toEqual([
			'rejected',
			'rejected'
		]);
	});

	it('names each changed scene as it goes, so a throw part way loses none', async () => {
		const fox = await suggestWord('brown fox', 'red vixen');
		const dog = await suggestWord('lazy dog', 'sleeping hound');
		const stamps = Object.fromEntries(
			(await listSuggestions(db, storyId)).map((s) => [s.id, s.stamp])
		);
		// The second lookup of what the writer read blows up.
		const seen = new Proxy(stamps, {
			get: (target, id: string) => {
				if (id === dog) throw new Error('boom');
				return target[id];
			}
		}) as Record<string, string>;
		const changed = new Set<string>();
		await expect(
			decideSuggestions(db, authorId, storyId, [fox, dog], true, seen, changed)
		).rejects.toThrow('boom');
		expect(await sceneBody()).toBe(BODY.replace('brown fox', 'red vixen'));
		expect([...changed]).toEqual([sceneId]);
	});

	it('decides nothing for someone who does not own the story', async () => {
		const fox = await suggestWord('brown fox', 'red vixen');
		const result = await decideSuggestions(db, strangerId, storyId, [fox], true);
		expect(result.decided).toEqual([]);
		expect(result.failed).toHaveLength(1);
		expect(await sceneBody()).toBe(BODY);
	});
});

describe('deleteSuggestion (retract your own pending edit)', () => {
	it('a reviewer retracts their own pending suggestion and flags it as theirs', async () => {
		const start = BODY.indexOf('brown fox');
		const made = (await suggest({ start, end: start + 'brown fox'.length }, 'red vixen')) as {
			ok: true;
			suggestionId: string;
		};
		// The mine flag follows whoever is viewing.
		const [asReviewer] = await listSuggestions(db, storyId, { reviewerId });
		expect(asReviewer.mine).toBe(true);
		const [asAuthor] = await listSuggestions(db, storyId, { userId: authorId });
		expect(asAuthor.mine).toBe(false);

		expect(await deleteSuggestion(db, { reviewerId }, storyId, made.suggestionId)).toMatchObject({
			ok: true
		});
		expect(await listSuggestions(db, storyId)).toEqual([]);
	});

	it('refuses to delete a foreign suggestion or a decided one', async () => {
		const start = BODY.indexOf('brown fox');
		const made = (await suggest({ start, end: start + 'brown fox'.length }, 'red vixen')) as {
			ok: true;
			suggestionId: string;
		};
		// The author did not write the guest's suggestion.
		expect(
			await deleteSuggestion(db, { userId: authorId }, storyId, made.suggestionId)
		).toMatchObject({
			ok: false
		});
		// Once decided, even its own author can no longer retract it.
		const lazy = BODY.indexOf('lazy');
		const own = (await createSuggestion(db, {
			storyId,
			sceneId,
			author: { userId: authorId },
			range: { start: lazy, end: lazy + 4 },
			replacement: 'happy'
		})) as { ok: true; suggestionId: string };
		await decideSuggestion(db, authorId, storyId, own.suggestionId, false);
		expect(
			await deleteSuggestion(db, { userId: authorId }, storyId, own.suggestionId)
		).toMatchObject({
			ok: false
		});
	});
	it('says a suggestion removed while it was being retracted no longer exists', async () => {
		const start = BODY.indexOf('brown fox');
		const made = (await suggest({ start, end: start + 'brown fox'.length }, 'red vixen')) as {
			ok: true;
			suggestionId: string;
		};
		const removing = await pool.connect();
		try {
			await removing.query('begin');
			await removing.query('select id from review_suggestions where id = $1 for update', [
				made.suggestionId
			]);
			const retracting = deleteSuggestion(db, { reviewerId }, storyId, made.suggestionId);
			await new Promise((resolve) => setTimeout(resolve, 200));
			await removing.query('delete from review_suggestions where id = $1', [made.suggestionId]);
			await removing.query('commit');
			expect(await retracting).toEqual({ ok: false, reason: 'That suggestion does not exist.' });
		} finally {
			removing.release();
		}
	});
});

describe('lifecycle', () => {
	it('deleting the story removes its suggestions', async () => {
		const start = BODY.indexOf('quick');
		await suggest({ start, end: start + 5 }, 'swift');
		await trashStory(db, authorId, storyId);
		expect(await destroyStory(db, authorId, storyId)).toBe(true);
		expect(await listSuggestions(db, storyId)).toEqual([]);
	});

	it('does not deadlock against autosaves of the same scene', async () => {
		const start = BODY.indexOf('quick');
		const runs = Array.from({ length: 8 }, (_, i) => [
			saveSceneBody(db, sceneId, {
				title: null,
				bodyMd: `${BODY} ${i}`,
				anchors: null,
				baseHashes: null,
				overwrite: false
			}),
			suggest({ start, end: start + 5 }, `swift ${i}`)
		]).flat();
		const results = await Promise.allSettled(runs);
		expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
	});
});

describe('accepting a suggestion moves marker anchors', () => {
	it('keeps a marker on the same words when text is inserted before it', async () => {
		const phrase = 'lazy dog';
		const start = BODY.indexOf(phrase);
		const [marker] = await db
			.insert(sceneMarkers)
			.values({ sceneId, ownerId: authorId, anchorStart: start, anchorEnd: start + phrase.length })
			.returning({ id: sceneMarkers.id });
		const at = BODY.indexOf('brown');
		const { suggestionId } = (await suggest(
			{ start: at, end: at + 'brown'.length },
			'big brown'
		)) as {
			ok: true;
			suggestionId: string;
		};
		expect(await decideSuggestion(db, authorId, storyId, suggestionId, true)).toMatchObject({
			ok: true
		});
		const body = await sceneBody();
		const [row] = await db.select().from(sceneMarkers).where(eq(sceneMarkers.id, marker.id));
		expect(body.slice(row.anchorStart!, row.anchorEnd!)).toBe(phrase);
	});

	it('keeps a stretched anchor when the suggestion replaces the last marked word', async () => {
		const phrase = 'the lazy dog';
		const start = BODY.indexOf(phrase);
		const [marker] = await db
			.insert(sceneMarkers)
			.values({ sceneId, ownerId: authorId, anchorStart: start, anchorEnd: start + phrase.length })
			.returning({ id: sceneMarkers.id });
		const at = BODY.indexOf('dog');
		const { suggestionId } = (await suggest({ start: at, end: at + 'dog'.length }, 'cat')) as {
			ok: true;
			suggestionId: string;
		};
		expect(await decideSuggestion(db, authorId, storyId, suggestionId, true)).toMatchObject({
			ok: true
		});
		const body = await sceneBody();
		const [row] = await db.select().from(sceneMarkers).where(eq(sceneMarkers.id, marker.id));
		expect(body.slice(row.anchorStart!, row.anchorEnd!)).toBe('the lazy cat');
	});
});
