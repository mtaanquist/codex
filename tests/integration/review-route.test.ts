import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import { readFileSync } from 'node:fs';
import {
	chapters,
	reviewers,
	reviewSuggestions,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';
import { seedUser } from './seed';

// The guest review page's actions, called as the real handlers with a
// reviewer cookie, against the test database.

process.env.APP_SECRET = process.env.APP_SECRET || 'review-test-secret';

vi.mock('#lib/server/db', () => import('./mock-db'));
vi.mock('#lib/server/notify', () => ({ notifyReviewActivity: vi.fn(async () => undefined) }));

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { resetRateLimits } = await import('#lib/server/rate-limit');
const { createReviewInvitation, ensureReviewer, issueReviewerToken } =
	await import('../../src/lib/server/review');
const { saveIdentity, setPenNameIfUnset } = await import('../../src/lib/server/account');
const page = await import('../../src/routes/review/[token]/+page.server');

const BODY = 'The quick brown fox jumps over the lazy dog.';

let authorId: string;
let storyId: string;
let sceneId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table users cascade');
	resetRateLimits();
	const author = await seedUser(db, { email: 'a@example.com', displayName: 'Avery' });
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

function event(token: string, cookie: string | undefined, form: FormData, ip = '127.0.0.1') {
	const url = new URL(`http://localhost/review/${token}`);
	return {
		params: { token },
		url,
		request: new Request(url, { method: 'POST', body: form }),
		locals: { user: null, session: null },
		cookies: { get: vi.fn(() => cookie), set: vi.fn(), delete: vi.fn(), getAll: vi.fn(() => []) },
		getClientAddress: () => ip
	} as unknown as Parameters<NonNullable<typeof page.actions.suggest>>[0];
}

function suggestForm() {
	const form = new FormData();
	form.set('sceneId', sceneId);
	form.set('start', '4');
	form.set('end', '9');
	form.set('replacement', 'slow');
	return form;
}

describe('load', () => {
	it('gives a guest chapter titles but not the chapter summaries', async () => {
		const [chapter] = await db
			.insert(chapters)
			.values({ storyId, title: 'One', position: 1, summaryMd: 'The secret ending.' })
			.returning({ id: chapters.id });
		await pool.query('update scenes set chapter_id = $1, position_in_chapter = 1 where id = $2', [
			chapter.id,
			sceneId
		]);
		const invitation = await createReviewInvitation(db, {
			storyId,
			createdBy: authorId,
			canSuggest: false
		});
		const reviewer = await ensureReviewer(db, invitation.id, { displayName: 'Robin' });
		const cookie = issueReviewerToken(reviewer!.id);
		const data = (await page.load({
			params: { token: invitation.token },
			locals: { user: null, session: null },
			cookies: { get: vi.fn(() => cookie), set: vi.fn() }
		} as unknown as Parameters<typeof page.load>[0])) as { chapters?: unknown[] };
		expect(data.chapters).toEqual([{ id: chapter.id, title: 'One', role: null }]);
		expect(JSON.stringify(data)).not.toContain('The secret ending.');
	});
});

describe('a signed-in reviewer', () => {
	it('joins under their pen name', async () => {
		await db.update(users).set({ penName: 'A. Vane' }).where(eq(users.id, authorId));
		const invitation = await createReviewInvitation(db, { storyId, createdBy: authorId });
		const data = await page.load({
			params: { token: invitation.token },
			locals: { user: { id: authorId, displayName: 'Avery' }, session: null },
			cookies: { get: vi.fn(), set: vi.fn() }
		} as unknown as Parameters<typeof page.load>[0]);
		expect(data).toMatchObject({ state: 'review', reviewerName: 'A. Vane' });
	});

	it('goes by a pen name set after joining, and guests keep their own', async () => {
		const invitation = await createReviewInvitation(db, { storyId, createdBy: authorId });
		await ensureReviewer(db, invitation.id, { userId: authorId, displayName: 'Avery' });
		await ensureReviewer(db, invitation.id, { displayName: 'Robin' });
		await saveIdentity(db, authorId, { displayName: 'Avery', penName: 'A. Vane' });
		const names = async () =>
			(await db.select({ name: reviewers.displayName }).from(reviewers))
				.map((row) => row.name)
				.sort();
		expect(await names()).toEqual(['A. Vane', 'Robin']);

		// What the migration does for accounts that joined before.
		await db.update(reviewers).set({ displayName: 'Avery' }).where(eq(reviewers.userId, authorId));
		const migration = readFileSync('drizzle/0171_reviewers-shown-name.sql', 'utf8');
		await pool.query(migration);
		expect(await names()).toEqual(['A. Vane', 'Robin']);

		// The pen name picked when first publishing.
		await db.update(users).set({ penName: null }).where(eq(users.id, authorId));
		await setPenNameIfUnset(db, authorId, 'Vane');
		expect(await names()).toEqual(['Robin', 'Vane']);
	});
});

describe('a guest on two stories', () => {
	it('keeps who they are on the first when they join the second', async () => {
		const jar = new Map<string, string>();
		const cookies = {
			get: (name: string) => jar.get(name),
			set: (name: string, value: string) => void jar.set(name, value)
		};
		const [first] = await db.select().from(stories);
		const [other] = await db
			.insert(stories)
			.values({ universeId: first.universeId, ownerId: authorId, title: 'S2' })
			.returning();
		const links = [];
		for (const id of [storyId, other.id]) {
			links.push(await createReviewInvitation(db, { storyId: id, createdBy: authorId }));
		}
		const join = (token: string, displayName: string) => {
			const form = new FormData();
			form.set('displayName', displayName);
			return page.actions.join({ ...event(token, undefined, form), cookies } as never);
		};
		const load = (token: string) =>
			page.load({ params: { token }, locals: { user: null, session: null }, cookies } as never);
		await join(links[0].token, 'Robin');
		await join(links[1].token, 'Rob');
		expect(await load(links[0].token)).toMatchObject({ state: 'review', reviewerName: 'Robin' });
		expect(await load(links[1].token)).toMatchObject({ state: 'review', reviewerName: 'Rob' });
		// Another link to the first story finds the same reviewer.
		const again = await createReviewInvitation(db, { storyId, createdBy: authorId });
		expect(await load(again.token)).toMatchObject({ state: 'review', reviewerName: 'Robin' });
		expect([...jar.keys()].join()).not.toContain(storyId);
	});
});

describe('load after a scene is trashed', () => {
	it('sends no comment or suggestion on it', async () => {
		const invitation = await createReviewInvitation(db, { storyId, createdBy: authorId });
		const reviewer = await ensureReviewer(db, invitation.id, { displayName: 'Robin' });
		const cookie = issueReviewerToken(reviewer!.id);
		const comment = suggestForm();
		comment.set('body', 'Too fast.');
		await page.actions.comment(event(invitation.token, cookie, comment));
		await page.actions.suggest(event(invitation.token, cookie, suggestForm()));
		const load = () =>
			page.load({
				params: { token: invitation.token },
				locals: { user: null, session: null },
				cookies: { get: vi.fn(() => cookie), set: vi.fn() }
			} as unknown as Parameters<typeof page.load>[0]);
		expect(await load()).toMatchObject({ threads: [{}], suggestions: [{}] });

		await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, sceneId));
		expect(await load()).toMatchObject({ threads: [], suggestions: [] });
	});
});

describe('suggest action', () => {
	it('follows the link in the URL, not the invitation the cookie was issued under', async () => {
		const commentOnly = await createReviewInvitation(db, {
			storyId,
			createdBy: authorId,
			canSuggest: false
		});
		const withSuggestions = await createReviewInvitation(db, {
			storyId,
			createdBy: authorId,
			canSuggest: true
		});
		const reviewer = await ensureReviewer(db, commentOnly.id, { displayName: 'Robin' });
		const cookie = issueReviewerToken(reviewer!.id);

		const result = await page.actions.suggest(event(withSuggestions.token, cookie, suggestForm()));
		expect(result).toEqual({ suggested: true });
		expect(await db.select().from(reviewSuggestions)).toHaveLength(1);
	});

	it('refuses a suggestion through a comment-only link', async () => {
		const withSuggestions = await createReviewInvitation(db, {
			storyId,
			createdBy: authorId,
			canSuggest: true
		});
		const commentOnly = await createReviewInvitation(db, {
			storyId,
			createdBy: authorId,
			canSuggest: false
		});
		const reviewer = await ensureReviewer(db, withSuggestions.id, { displayName: 'Robin' });
		const cookie = issueReviewerToken(reviewer!.id);

		const result = await page.actions.suggest(event(commentOnly.token, cookie, suggestForm()));
		expect(result).toMatchObject({ status: 403 });
		expect(await db.select().from(reviewSuggestions)).toHaveLength(0);
	});

	it('refuses a range that does not hold the passage the reviewer selected', async () => {
		const invitation = await createReviewInvitation(db, { storyId, createdBy: authorId });
		const reviewer = await ensureReviewer(db, invitation.id, { displayName: 'Robin' });
		const cookie = issueReviewerToken(reviewer!.id);
		const form = suggestForm();
		form.set('original', 'brown');
		const result = await page.actions.suggest(event(invitation.token, cookie, form));
		expect(result).toMatchObject({ status: 400 });
		expect(await db.select().from(reviewSuggestions)).toHaveLength(0);
		form.set('original', 'quick');
		expect(await page.actions.suggest(event(invitation.token, cookie, form))).toEqual({
			suggested: true
		});
	});
});

describe('comment action limit', () => {
	function commentForm() {
		const form = new FormData();
		form.set('sceneId', sceneId);
		form.set('body', 'A note.');
		return form;
	}

	it('refuses the 31st comment from one reviewer, not from another', async () => {
		const invitation = await createReviewInvitation(db, { storyId, createdBy: authorId });
		const first = await ensureReviewer(db, invitation.id, { displayName: 'Robin' });
		const second = await ensureReviewer(db, invitation.id, { displayName: 'Sam' });
		const cookie = issueReviewerToken(first!.id);

		for (let i = 0; i < 30; i++) {
			const result = await page.actions.comment(event(invitation.token, cookie, commentForm()));
			expect(result).toEqual({ commented: true });
		}
		const refused = await page.actions.comment(event(invitation.token, cookie, commentForm()));
		expect(refused).toMatchObject({ status: 429 });

		const other = await page.actions.comment(
			event(invitation.token, issueReviewerToken(second!.id), commentForm())
		);
		expect(other).toEqual({ commented: true });
	});
});

describe('join action limit', () => {
	function joinForm() {
		const form = new FormData();
		form.set('displayName', 'Robin');
		return form;
	}

	// Each join makes a new reviewer with its own comment budget, so joining
	// is limited per client address.
	it('refuses the 11th join from one address, not from another', async () => {
		const invitation = await createReviewInvitation(db, { storyId, createdBy: authorId });
		for (let i = 0; i < 10; i++) {
			const result = await page.actions.join(
				event(invitation.token, undefined, joinForm(), '198.51.100.7')
			);
			expect(result).toEqual({ joined: true });
		}
		const refused = await page.actions.join(
			event(invitation.token, undefined, joinForm(), '198.51.100.7')
		);
		expect(refused).toMatchObject({ status: 429 });
		expect(await db.select().from(reviewers)).toHaveLength(10);

		const other = await page.actions.join(
			event(invitation.token, undefined, joinForm(), '192.0.2.200')
		);
		expect(other).toEqual({ joined: true });
	});
});
