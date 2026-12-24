import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import { scenes, stories, universes, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';
import { seedUser } from './seed';
import { saveAccountLlmConfig } from './llm-seed';

// The route that asks the Assistant to answer in a review thread, against the
// test database with the queue stubbed.

vi.mock('#lib/server/db', () => import('./mock-db'));
vi.mock('#lib/server/notify', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/notify')>()),
	notifyThreadReviewers: vi.fn(async () => {}),
	notifySuggestionDiscussion: vi.fn(async () => {})
}));

process.env.APP_SECRET = process.env.APP_SECRET || 'review-reply-route-secret';

type Queued = { userId: string; storyId: string; threadId: string; suggestionId?: string };
const queued: Queued[] = [];
let queueReply: string | 'coalesced' | null = 'job-1';
vi.mock('#lib/server/jobs', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/jobs')>()),
	queueAssistantReply: vi.fn(async (input: Queued) => {
		queued.push(input);
		return queueReply;
	})
}));

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { notifySuggestionDiscussion, notifyThreadReviewers } = await import('#lib/server/notify');
const { resetRateLimits } = await import('#lib/server/rate-limit');
const { addComment, createSuggestion, createThread, ensureSuggestionThread } =
	await import('#lib/server/review');
const route = await import('../../src/routes/api/assistant/review-reply/+server');
const page = await import('../../src/routes/stories/[id]/review/+page.server');

const BODY = 'The quick brown fox jumps over the lazy dog.';
let ownerId: string;
let strangerId: string;
let storyId: string;
let noteId: string;
let editId: string;
// The edit's own discussion thread, holding the writer's question.
let editThreadId: string;

async function call(asUser: string, body: unknown): Promise<{ status: number; json?: unknown }> {
	try {
		const response = await route.POST({
			request: new Request('http://localhost/api/assistant/review-reply', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			}),
			locals: { user: { id: asUser }, session: null }
		} as never);
		return { status: response.status, json: await response.json() };
	} catch (thrown) {
		const status = (thrown as { status?: number }).status;
		if (typeof status !== 'number') throw thrown;
		return { status };
	}
}

async function user(email: string): Promise<string> {
	const row = await seedUser(db, { email, displayName: email });
	await saveAccountLlmConfig(db, row.id, {
		enabled: true,
		assistantName: 'Muse',
		persona: 'balanced',
		endpoint: 'https://api.example.com/v1',
		apiKey: 'sk',
		models: { chat: 'chat-model' }
	});
	return row.id;
}

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table review_suggestions, review_comments, review_threads, revisions, scenes, stories, universes, users cascade'
	);
	resetRateLimits();
	queued.length = 0;
	queueReply = 'job-1';
	ownerId = await user('owner@example.com');
	strangerId = await user('stranger@example.com');
	const [universe] = await db
		.insert(universes)
		.values({ ownerId, name: 'U' })
		.returning({ id: universes.id });
	const [story] = await db
		.insert(stories)
		.values({ universeId: universe.id, ownerId, title: 'S' })
		.returning({ id: stories.id });
	storyId = story.id;
	const [scene] = await db
		.insert(scenes)
		.values({ storyId, globalPosition: 1, bodyMd: BODY })
		.returning({ id: scenes.id });
	const note = await createThread(db, {
		storyId,
		sceneId: scene.id,
		anchor: null,
		author: { assistant: true },
		body: 'Pattern note: plain adjectives.'
	});
	if (!note.ok) throw new Error(note.reason);
	noteId = note.threadId;
	const edit = await createSuggestion(db, {
		storyId,
		sceneId: scene.id,
		author: { assistant: true },
		range: { start: 4, end: 9 },
		replacement: 'swift',
		patternThreadId: noteId
	});
	if (!edit.ok) throw new Error(edit.reason);
	editId = edit.suggestionId;
	editThreadId = await askAbout(editId, 'Why swift?');
});

// The writer's question under an edit, in its discussion thread.
async function askAbout(suggestionId: string, body: string): Promise<string> {
	const thread = await ensureSuggestionThread(db, { body: 'A reply.', storyId, suggestionId });
	if (!thread.ok) throw new Error(thread.reason);
	const asked = await addComment(db, {
		storyId,
		threadId: thread.threadId,
		author: { userId: ownerId },
		body
	});
	if (!asked.ok) throw new Error(asked.reason);
	return thread.threadId;
}

describe('POST /api/assistant/review-reply', () => {
	it("queues the answer in a pass edit's own thread and returns the job", async () => {
		expect(await call(ownerId, { threadId: editThreadId })).toEqual({
			status: 200,
			json: { jobId: 'job-1' }
		});
		expect(queued).toEqual([{ userId: ownerId, storyId, threadId: editThreadId }]);
	});

	it("posts the guided pass's question about an edit in that edit's thread", async () => {
		const form = new FormData();
		form.set('suggestionId', editId);
		form.set('body', 'And shorter?');
		const url = new URL(`http://localhost/stories/${storyId}/review`);
		const replied = (await page.actions.replySuggestion({
			params: { id: storyId },
			url,
			request: new Request(url, { method: 'POST', body: form }),
			locals: { user: { id: ownerId, displayName: 'Owner' }, session: null }
		} as unknown as Parameters<typeof page.actions.replySuggestion>[0])) as { threadId?: string };
		expect(replied.threadId).toBe(editThreadId);
	});

	it('tells reviewers of a reply by the pen name', async () => {
		await db.update(users).set({ penName: 'A. Vane' }).where(eq(users.id, ownerId));
		const act = async (action: 'reply' | 'replySuggestion', fields: Record<string, string>) => {
			const url = new URL(`http://localhost/stories/${storyId}/review`);
			await page.actions[action]({
				params: { id: storyId },
				url,
				request: new Request(url, { method: 'POST', body: new URLSearchParams(fields) }),
				locals: { user: { id: ownerId, displayName: 'Owner' }, session: null }
			} as never);
		};
		await act('reply', { threadId: noteId, body: 'Yes.' });
		await act('replySuggestion', { suggestionId: editId, body: 'Yes.' });
		for (const notify of [notifyThreadReviewers, notifySuggestionDiscussion]) {
			expect(vi.mocked(notify).mock.lastCall?.[2].title).toMatch(/^A\. Vane replied/);
		}
	});

	it('refuses a malformed thread id', async () => {
		expect((await call(ownerId, { threadId: 'nope' })).status).toBe(400);
		expect(queued).toEqual([]);
	});

	it('answers 404 to anyone but the owner, and for a thread that does not exist', async () => {
		expect((await call(strangerId, { threadId: editThreadId })).status).toBe(404);
		expect((await call(ownerId, { threadId: crypto.randomUUID() })).status).toBe(404);
		expect(queued).toEqual([]);
	});

	it('refuses a thread the Assistant did not open', async () => {
		const [scene] = await db.select({ id: scenes.id }).from(scenes);
		const mine = await createThread(db, {
			storyId,
			sceneId: scene.id,
			anchor: null,
			author: { userId: ownerId },
			body: 'My own note.'
		});
		if (!mine.ok) throw new Error(mine.reason);
		expect((await call(ownerId, { threadId: mine.threadId })).status).toBe(400);
		expect(queued).toEqual([]);
	});

	it('answers a reply on its own standalone edit, posted through the card (#2345)', async () => {
		const [scene] = await db.select({ id: scenes.id }).from(scenes);
		const lone = await createSuggestion(db, {
			storyId,
			sceneId: scene.id,
			author: { assistant: true },
			range: { start: 10, end: 15 },
			replacement: 'russet'
		});
		if (!lone.ok) throw new Error(lone.reason);
		// The card's reply form: the first reply creates the edit's thread, so
		// the writer's comment is its first.
		const form = new FormData();
		form.set('suggestionId', lone.suggestionId);
		form.set('body', 'Why russet?');
		const url = new URL(`http://localhost/stories/${storyId}/review`);
		const replied = (await page.actions.replySuggestion({
			params: { id: storyId },
			url,
			request: new Request(url, { method: 'POST', body: form }),
			locals: { user: { id: ownerId, displayName: 'Owner' }, session: null }
		} as unknown as Parameters<typeof page.actions.replySuggestion>[0])) as { threadId?: string };
		expect(typeof replied.threadId).toBe('string');
		expect((await call(ownerId, { threadId: replied.threadId })).status).toBe(200);
		expect(queued).toEqual([{ userId: ownerId, storyId, threadId: replied.threadId }]);
	});

	it('refuses a reply on an edit the writer suggested', async () => {
		const [scene] = await db.select({ id: scenes.id }).from(scenes);
		const own = await createSuggestion(db, {
			storyId,
			sceneId: scene.id,
			author: { userId: ownerId },
			range: { start: 10, end: 15 },
			replacement: 'russet'
		});
		if (!own.ok) throw new Error(own.reason);
		const thread = await ensureSuggestionThread(db, {
			body: 'A reply.',
			storyId,
			suggestionId: own.suggestionId
		});
		if (!thread.ok) throw new Error(thread.reason);
		await addComment(db, {
			storyId,
			threadId: thread.threadId,
			author: { userId: ownerId },
			body: 'A note to self.'
		});
		expect((await call(ownerId, { threadId: thread.threadId })).status).toBe(400);
		expect(queued).toEqual([]);
	});

	it("refuses a thread whose scene is in the trash, also an edit's (#2338)", async () => {
		const [scene] = await db.select({ id: scenes.id }).from(scenes);
		const [other] = await db
			.insert(scenes)
			.values({ storyId, globalPosition: 2, bodyMd: BODY })
			.returning({ id: scenes.id });
		const otherEdit = await createSuggestion(db, {
			storyId,
			sceneId: other.id,
			author: { assistant: true },
			range: { start: 4, end: 9 },
			replacement: 'swift',
			patternThreadId: noteId
		});
		if (!otherEdit.ok) throw new Error(otherEdit.reason);
		const otherThread = await askAbout(otherEdit.suggestionId, 'Why here?');
		await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, other.id));
		// That edit's scene is trashed, and its thread with it; the note's own
		// scene is not.
		expect((await call(ownerId, { threadId: otherThread })).status).toBe(404);
		expect((await call(ownerId, { threadId: editThreadId })).status).toBe(200);
		await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, scene.id));
		expect((await call(ownerId, { threadId: noteId })).status).toBe(404);
		expect((await call(ownerId, { threadId: editThreadId })).status).toBe(404);
		expect(queued).toHaveLength(1);
	});

	it('says a question joins the answer already waiting, and when nothing could be queued', async () => {
		queueReply = 'coalesced';
		expect((await call(ownerId, { threadId: editThreadId })).status).toBe(409);
		queueReply = null;
		expect((await call(ownerId, { threadId: editThreadId })).status).toBe(503);
	});
});
