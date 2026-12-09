import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	reviewComments,
	reviewSuggestions,
	reviewThreads,
	scenes,
	stories,
	storyDrafts,
	universes,
	users
} from '../../src/lib/server/db/schema';
import { saveDraft } from '../../src/lib/server/story-drafts';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

process.env.APP_SECRET = process.env.APP_SECRET || 'review-test-secret';

const {
	addComment,
	clearReviews,
	reviewSeenCutoff,
	createReviewInvitation,
	createSuggestion,
	createThread,
	decideSuggestion,
	deleteSuggestion,
	ensureReviewer,
	ensureSuggestionThread,
	setThreadResolved
} = await import('../../src/lib/server/review');

let pool: pg.Pool;
let db: Database;
let authorId: string;
let storyId: string;
let otherStoryId: string;
let sceneId: string;
let otherSceneId: string;
let reviewerId: string;

const BODY = 'The quick brown fox jumps over the lazy dog.';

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
	await pool.query(
		'truncate table story_drafts, review_suggestions, review_comments, review_threads, reviewers, review_invitations, revisions, scenes, chapters, stories, universes, users cascade'
	);
	const [author] = await db
		.insert(users)
		.values({ email: 'a@example.com', displayName: 'Avery', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	authorId = author.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: authorId, name: 'U' })
		.returning({ id: universes.id });
	const [story, other] = await db
		.insert(stories)
		.values([
			{ universeId: universe.id, ownerId: authorId, title: 'S', slug: 's' },
			{ universeId: universe.id, ownerId: authorId, title: 'T', slug: 't' }
		])
		.returning({ id: stories.id });
	storyId = story.id;
	otherStoryId = other.id;
	const [scene, otherScene] = await db
		.insert(scenes)
		.values([
			{ storyId, globalPosition: 1, bodyMd: BODY },
			{ storyId: otherStoryId, globalPosition: 1, bodyMd: BODY }
		])
		.returning({ id: scenes.id });
	sceneId = scene.id;
	otherSceneId = otherScene.id;
	const invitation = await createReviewInvitation(db, { storyId, createdBy: authorId });
	const reviewer = await ensureReviewer(db, invitation.id, { displayName: 'Robin' });
	reviewerId = reviewer!.id;
});

async function thread(story = storyId, scene = sceneId, body = 'A note.', on: Database = db) {
	const made = await createThread(on, {
		storyId: story,
		sceneId: scene,
		anchor: null,
		author: { userId: authorId },
		body
	});
	if (!made.ok) throw new Error(made.reason);
	return made.threadId;
}

async function suggestion(word: string) {
	const start = BODY.indexOf(word);
	const made = await createSuggestion(db, {
		storyId,
		sceneId,
		author: { reviewerId },
		range: { start, end: start + word.length },
		replacement: word.toUpperCase()
	});
	if (!made.ok) throw new Error(made.reason);
	return made.suggestionId;
}

// One of each: an open thread, a resolved thread, a pending suggestion with
// a discussion, a rejected suggestion with a discussion, and a thread on
// another story.
async function seed() {
	const open = await thread();
	const resolved = await thread(storyId, sceneId, 'Done with this.');
	await setThreadResolved(db, authorId, storyId, resolved, true);
	const pending = await suggestion('quick');
	const rejected = await suggestion('lazy');
	for (const id of [pending, rejected]) {
		const discussion = await ensureSuggestionThread(db, { storyId, suggestionId: id });
		if (!discussion.ok) throw new Error(discussion.reason);
		await addComment(db, {
			storyId,
			threadId: discussion.threadId,
			author: { reviewerId },
			body: 'Why?'
		});
	}
	await decideSuggestion(db, authorId, storyId, rejected, false);
	const elsewhere = await thread(otherStoryId, otherSceneId);
	return { open, resolved, pending, rejected, elsewhere };
}

// The page-load cutoff as of now. reviewSeenCutoff also moves back to the
// oldest open transaction of any other session in the database, so a
// connection left open elsewhere in the run would make these tests keep notes
// they expect cleared (#2150). Only the in-flight test needs that part.
async function seenNow(): Promise<string> {
	const { rows } = await db.execute<{ at: string }>(
		sql`select to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at`
	);
	return rows[0].at;
}

const threadIds = async () =>
	(await db.select({ id: reviewThreads.id }).from(reviewThreads)).map((row) => row.id).sort();
const suggestionIds = async () =>
	(await db.select({ id: reviewSuggestions.id }).from(reviewSuggestions))
		.map((row) => row.id)
		.sort();

describe('clearReviews', () => {
	it('keeps a note that was still being saved when the page was read', async () => {
		await seed();
		let inFlight = '';
		let seenAt = '';
		await db.transaction(async (tx) => {
			inFlight = await thread(storyId, sceneId, 'Saving.', tx as unknown as Database);
			seenAt = await reviewSeenCutoff(db);
		});
		await clearReviews(db, storyId, 'all', seenAt);
		expect(await threadIds()).toContain(inFlight);
	});

	it('keeps notes and replies posted after the page was read', async () => {
		const seeded = await seed();
		const seenAt = await seenNow();
		const fresh = await thread(storyId, sceneId, 'Posted since.');
		const late = await suggestion('brown');
		await addComment(db, {
			storyId,
			threadId: seeded.resolved,
			author: { reviewerId },
			body: 'One more thing.'
		});
		const [rejectedThread] = await db
			.select({ id: reviewThreads.id })
			.from(reviewThreads)
			.where(eq(reviewThreads.suggestionId, seeded.rejected));
		await addComment(db, {
			storyId,
			threadId: rejectedThread.id,
			author: { reviewerId },
			body: 'Still think so.'
		});
		await clearReviews(db, storyId, 'all', seenAt);
		const [lateThread] = await db
			.select({ id: reviewThreads.id })
			.from(reviewThreads)
			.where(eq(reviewThreads.suggestionId, late));
		expect(await threadIds()).toEqual(
			[
				seeded.resolved,
				rejectedThread.id,
				fresh,
				seeded.elsewhere,
				...(lateThread ? [lateThread.id] : [])
			].sort()
		);
		expect(await suggestionIds()).toEqual([seeded.rejected, late].sort());
		const kept = await db.select({ body: reviewComments.bodyMd }).from(reviewComments);
		expect(kept.map((row) => row.body)).toEqual(
			expect.arrayContaining(['One more thing.', 'Still think so.', 'Done with this.'])
		);
	});

	it('clears finished notes and keeps open ones', async () => {
		const seeded = await seed();
		const [pendingThread] = await db
			.select({ id: reviewThreads.id })
			.from(reviewThreads)
			.where(eq(reviewThreads.suggestionId, seeded.pending));
		await clearReviews(db, storyId, 'finished', await seenNow());
		expect(await threadIds()).toEqual([seeded.open, pendingThread.id, seeded.elsewhere].sort());
		expect(await suggestionIds()).toEqual([seeded.pending]);
	});

	it('clears everything on the story and nothing on other stories', async () => {
		const seeded = await seed();
		await clearReviews(db, storyId, 'all', await seenNow());
		expect(await threadIds()).toEqual([seeded.elsewhere]);
		expect(await suggestionIds()).toEqual([]);
		const comments = await db.select({ threadId: reviewComments.threadId }).from(reviewComments);
		expect(comments.map((row) => row.threadId)).toEqual([seeded.elsewhere]);
	});

	it('leaves notes on scenes in the deleted list with those scenes', async () => {
		const open = await thread();
		await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, sceneId));
		await clearReviews(db, storyId, 'all', await seenNow());
		expect(await threadIds()).toEqual([open]);
	});

	// A pattern note with one decided edit, on the given scene, whose note may
	// sit on another; comment() writes in the edit's own discussion thread.
	async function discussedPassEdit(noteScene = sceneId) {
		const note = await createThread(db, {
			storyId,
			sceneId: noteScene,
			anchor: null,
			author: { assistant: true },
			body: 'Pattern note (speed): fast words.'
		});
		if (!note.ok) throw new Error(note.reason);
		const start = BODY.indexOf('quick');
		const edit = await createSuggestion(db, {
			storyId,
			sceneId,
			author: { assistant: true },
			range: { start, end: start + 'quick'.length },
			replacement: 'swift',
			patternThreadId: note.threadId
		});
		if (!edit.ok) throw new Error(edit.reason);
		await decideSuggestion(db, authorId, storyId, edit.suggestionId, false);
		const discussion = await ensureSuggestionThread(db, {
			storyId,
			suggestionId: edit.suggestionId
		});
		if (!discussion.ok) throw new Error(discussion.reason);
		const comment = async (body: string) => {
			const made = await addComment(db, {
				storyId,
				threadId: discussion.threadId,
				author: { userId: authorId },
				body
			});
			if (!made.ok) throw new Error(made.reason);
			return made.commentId;
		};
		return {
			noteId: note.threadId,
			editId: edit.suggestionId,
			discussionId: discussion.threadId,
			comment
		};
	}

	const bodiesIn = async (threadId: string) =>
		(
			await db
				.select({ body: reviewComments.bodyMd })
				.from(reviewComments)
				.where(eq(reviewComments.threadId, threadId))
				.orderBy(reviewComments.createdAt)
		).map((row) => row.body);

	it('keeps a decided pass edit discussed since the page was read, with its discussion', async () => {
		const { noteId, editId, discussionId, comment } = await discussedPassEdit();
		await comment('Too fast.');
		const seenAt = await reviewSeenCutoff(db);
		await comment('Still too fast.');
		await clearReviews(db, storyId, 'finished', seenAt);
		expect(await threadIds()).toEqual(expect.arrayContaining([noteId, discussionId]));
		expect(await suggestionIds()).toEqual([editId]);
		expect(await bodiesIn(discussionId)).toEqual(['Too fast.', 'Still too fast.']);
	});

	it('takes the discussion of a cleared pass edit with it, and leaves the note as it was', async () => {
		const { noteId, editId, discussionId, comment } = await discussedPassEdit();
		await comment('Too fast.');
		await clearReviews(db, storyId, 'finished', await reviewSeenCutoff(db));
		// The open note stays, its own opening comment with it.
		const left = await threadIds();
		expect(left).toContain(noteId);
		expect(left).not.toContain(discussionId);
		expect(await suggestionIds()).not.toContain(editId);
		expect(await bodiesIn(noteId)).toEqual(['Pattern note (speed): fast words.']);
		expect(await bodiesIn(discussionId)).toEqual([]);
	});

	it("clears a pass edit with its discussion when its note sits in the deleted list, leaving the note's words", async () => {
		const [second] = await db
			.insert(scenes)
			.values({ storyId, globalPosition: 2, bodyMd: BODY })
			.returning({ id: scenes.id });
		const { noteId, editId, discussionId, comment } = await discussedPassEdit(second.id);
		await comment('Too fast.');
		await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, second.id));
		await clearReviews(db, storyId, 'all', await reviewSeenCutoff(db));
		// The edit and its discussion sat on a live scene; the note stays with
		// its scene, its words untouched.
		expect(await suggestionIds()).not.toContain(editId);
		expect(await threadIds()).toEqual([noteId]);
		expect(await bodiesIn(noteId)).toEqual(['Pattern note (speed): fast words.']);
		expect(await bodiesIn(discussionId)).toEqual([]);
	});

	it("keeps a pass edit's discussion when its note is cleared and the edit stays", async () => {
		const { noteId, editId, discussionId, comment } = await discussedPassEdit();
		await comment('Too fast.');
		await setThreadResolved(db, authorId, storyId, noteId, true);
		const seenAt = await reviewSeenCutoff(db);
		await comment('Really too fast.');
		await clearReviews(db, storyId, 'finished', seenAt);
		expect(await threadIds()).toEqual([discussionId]);
		expect(await suggestionIds()).toEqual([editId]);
		expect(await bodiesIn(discussionId)).toEqual(['Too fast.', 'Really too fast.']);
	});

	it('leaves saved drafts as they were', async () => {
		await seed();
		const saved = await saveDraft(db, authorId, storyId, { label: 'First draft', note: '' });
		if (!saved.ok) throw new Error(saved.reason);
		const [before] = await db.select().from(storyDrafts);
		await clearReviews(db, storyId, 'all', await seenNow());
		const [after] = await db.select().from(storyDrafts);
		expect(after).toEqual(before);
	});
});

describe('deleteSuggestion', () => {
	// clearReviews locks the suggestion, then its thread. A retraction that took
	// them the other way round could deadlock against it.
	it('locks the suggestion before its discussion thread', async () => {
		const id = await suggestion('quick');
		const discussion = await ensureSuggestionThread(db, { storyId, suggestionId: id });
		if (!discussion.ok) throw new Error(discussion.reason);
		const clearing = await pool.connect();
		try {
			await clearing.query('begin');
			await clearing.query('select id from review_suggestions where id = $1 for update', [id]);
			const retracting = deleteSuggestion(db, { reviewerId }, storyId, id);
			await new Promise((resolve) => setTimeout(resolve, 200));
			// The retraction is waiting on the suggestion, so the thread is free.
			await clearing.query("set local lock_timeout = '1s'");
			await clearing.query('select id from review_threads where id = $1 for update', [
				discussion.threadId
			]);
			await clearing.query('commit');
			expect(await retracting).toEqual({ ok: true });
		} finally {
			clearing.release();
		}
	});
});
