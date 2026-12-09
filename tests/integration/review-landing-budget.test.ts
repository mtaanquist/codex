import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { scenes, stories, universes, users } from '../../src/lib/server/db/schema';
import { createAnchorMapper, WRITER_DIFF_BUDGET } from '../../src/lib/review-anchor';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

// #2309: placing accepted edits from where each accept landed costs one
// comparison per accept. On a page with many accepts in a scene that changed
// since, those must not use up the comparing the page can afford before the
// pending edits and the comments are placed.

process.env.APP_SECRET = process.env.APP_SECRET || 'review-landing-budget-test-secret';

const { createSuggestion, createThread, decideSuggestion, listSuggestions, listThreads } =
	await import('../../src/lib/server/review');

let pool: pg.Pool;
let db: Database;
let authorId: string;
let storyId: string;
let sceneId: string;

// Prose that does not repeat itself, so the comparison is a fair one.
const WORDS =
	'river stone lantern ember quiet harbour window shadow morning cedar thread copper meadow whisper garden silver orchard candle bramble falcon'.split(
		' '
	);
function prose(seed: number, words: number): string {
	let state = seed;
	const out: string[] = [];
	for (let i = 0; i < words; i++) {
		state = (state * 1103515245 + 12345) % 2147483648;
		out.push(WORDS[state % WORDS.length]);
	}
	return `${out.join(' ')}.`;
}

const ACCEPTS = 30;
// Thirty paragraphs of about 420 characters: a scene of about 12,800.
const PARAGRAPHS = Array.from({ length: ACCEPTS }, (_, i) => `alpha${i} ${prose(i + 1, 60)}`);
const BODY = PARAGRAPHS.join('\n\n');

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

async function stage(word: string, replacement: string): Promise<string> {
	const start = (await sceneBody()).indexOf(word);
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

describe('a page with many accepted edits', () => {
	it('still places a pending edit and a comment after the writer edited the scene', async () => {
		for (let i = 0; i < ACCEPTS; i++) {
			const id = await stage(`alpha${i} `, `beta${i} `);
			const decided = await decideSuggestion(db, authorId, storyId, id, true);
			if (!decided.ok) throw new Error(decided.reason);
		}
		// The writer types on, a comment and an edit are left, then the writer
		// rewrites the two paragraphs they are in, keeping the words they are
		// on, so every pair of texts on the page differs there.
		await db
			.update(scenes)
			.set({ bodyMd: `${await sceneBody()} Then it rained.` })
			.where(eq(scenes.id, sceneId));
		const pending = await stage('beta16 ', 'gamma16 ');
		await db
			.update(scenes)
			.set({ bodyMd: `${await sceneBody()} It stopped.` })
			.where(eq(scenes.id, sceneId));
		const before = await sceneBody();
		const marked = before.indexOf('beta16 ') + 20;
		const quoted = before.slice(marked, marked + 30);
		const thread = await createThread(db, {
			storyId,
			sceneId,
			anchor: { start: marked, end: marked + 30 },
			author: { userId: authorId },
			body: 'This word.'
		});
		if (!thread.ok) throw new Error(thread.reason);
		const now = await sceneBody();
		const middle = now.split('\n\n');
		middle[14] = prose(1000, 60);
		middle[15] = `beta15 ${prose(999, 60)}`;
		middle[16] = `${middle[16].slice(0, 200)} ${prose(998, 30)}`;
		await db
			.update(scenes)
			.set({ bodyMd: middle.join('\n\n') })
			.where(eq(scenes.id, sceneId));

		// As the review page loads them: one mapper for both lists.
		const anchors = createAnchorMapper(WRITER_DIFF_BUDGET);
		const [threads, suggestions] = await Promise.all([
			listThreads(db, storyId, anchors, { userId: authorId }),
			listSuggestions(db, storyId, { userId: authorId }, anchors)
		]);
		const body = middle.join('\n\n');

		const view = suggestions.find((s) => s.id === pending)!;
		expect(view.anchorNotSought).toBeUndefined();
		expect(view.anchor).not.toBeNull();
		expect(body.slice(view.anchor!.start, view.anchor!.end)).toBe('beta16 ');

		const comment = threads.find((t) => t.id === thread.threadId)!;
		expect(comment.anchorNotSought).toBeUndefined();
		expect(body.slice(comment.anchor!.start, comment.anchor!.end)).toBe(quoted);

		// The accepted edits are still pointed at, from where they landed.
		const accepted = suggestions.filter((s) => s.status === 'accepted');
		expect(accepted).toHaveLength(ACCEPTS);
		for (const edit of accepted) {
			if (edit.anchor)
				expect(body.slice(edit.anchor.start, edit.anchor.end)).toBe(edit.replacement);
		}
		// All but the two in the paragraphs rewritten around them.
		expect(accepted.filter((edit) => edit.anchor !== null)).toHaveLength(ACCEPTS - 2);
	}, 60_000);
});
