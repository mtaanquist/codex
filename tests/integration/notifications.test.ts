import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	notifications,
	reviewComments,
	reviewers,
	reviewInvitations,
	reviewSuggestions,
	reviewThreads,
	revisions,
	universes,
	users
} from '../../src/lib/server/db/schema';
import {
	listNotifications,
	markNotificationsRead,
	notifyAdmins,
	notifyReviewActivity,
	notifySuggestionDiscussion,
	notifyThreadReviewers,
	notifyUsers
} from '../../src/lib/server/notify';
import { NOTIFICATION_DAYS, purgeNotifications } from '../../src/lib/server/notify-core';
import {
	applyReviewerOptOut,
	buildReviewerDigest,
	buildUserDigest,
	claimReviewerDigest,
	claimUserDigest,
	markEmailed,
	markReviewerNotified,
	reviewerOptOutToken,
	reviewerOptOutTarget
} from '../../src/lib/server/notification-digest';
import { addComment, clearReviews } from '../../src/lib/server/review';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { seedScene, seedStory } from './seed';

// Opt-out tokens are signed with APP_SECRET; any stable value will do here.
process.env.APP_SECRET = process.env.APP_SECRET || 'notifications-test-secret';

let pool: pg.Pool;
let db: Database;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table notifications, stories, universes, users cascade');
});

afterAll(async () => {
	await pool.end();
});

async function makeUser(
	email: string,
	options: { role?: 'admin' | 'user'; preferences?: Record<string, unknown> } = {}
) {
	const [user] = await db
		.insert(users)
		.values({
			email,
			displayName: email.split('@')[0],
			passwordHash: 'x',
			role: options.role ?? 'user',
			preferences: options.preferences ?? {}
		})
		.returning();
	return user;
}

// Runs two claims while another session holds a row both must update, and
// lets go once both are waiting, so they overlap for certain.
async function claimTwiceAtOnce<T>(lockRow: string, params: unknown[], claim: () => Promise<T>) {
	const holder = await pool.connect();
	await holder.query('begin');
	await holder.query(lockRow, params);
	const claims = Promise.all([claim(), claim()]);
	await expect
		.poll(async () => {
			const { rows } = await pool.query(
				`select count(*)::int as n from pg_stat_activity
				 where datname = current_database() and wait_event_type = 'Lock'`
			);
			return rows[0].n;
		})
		.toBe(2);
	await holder.query('commit');
	holder.release();
	return claims;
}

describe('notifyUsers', () => {
	it('stamps each row from the recipient preference matrix', async () => {
		const both = await makeUser('both@example.com');
		const noEmail = await makeUser('noemail@example.com', {
			preferences: { notifications: { review_activity: { email: false } } }
		});
		const neither = await makeUser('neither@example.com', {
			preferences: { notifications: { review_activity: { inApp: false, email: false } } }
		});

		await notifyUsers(db, [both.id, noEmail.id, neither.id], 'review_activity', {
			title: 'Maren commented on "Halden"',
			href: '/stories/halden/review'
		});

		const rows = await db.select().from(notifications);
		expect(rows).toHaveLength(2);
		const forBoth = rows.find((row) => row.userId === both.id)!;
		expect(forBoth.inApp).toBe(true);
		expect(forBoth.emailWanted).toBe(true);
		const forNoEmail = rows.find((row) => row.userId === noEmail.id)!;
		expect(forNoEmail.inApp).toBe(true);
		expect(forNoEmail.emailWanted).toBe(false);
		expect(rows.some((row) => row.userId === neither.id)).toBe(false);
	});

	it('notifyAdmins reaches admins only', async () => {
		const admin = await makeUser('boss@example.com', { role: 'admin' });
		await makeUser('writer@example.com');
		await notifyAdmins(db, 'account_pending', { title: 'Someone signed up', href: '/admin' });
		const rows = await db.select().from(notifications);
		expect(rows).toHaveLength(1);
		expect(rows[0].userId).toBe(admin.id);
	});
});

describe('notifyReviewActivity', () => {
	it('links the feedback page by story id, which does not move with a rename', async () => {
		const owner = await makeUser('owner@example.com');
		const [universe] = await db
			.insert(universes)
			.values({ ownerId: owner.id, name: 'Mythos' })
			.returning();
		const story = await seedStory(db, owner.id, { universeId: universe.id, title: 'The Toll' });

		await notifyReviewActivity(
			db,
			story.id,
			'Guest',
			'commented',
			{ threadId: randomUUID() },
			'A note.'
		);

		const [row] = await db.select().from(notifications).where(eq(notifications.userId, owner.id));
		expect((row.payload as { href: string }).href).toBe(`/stories/${story.id}/review`);
	});
});

describe('the bell', () => {
	it('lists in-app rows newest first and counts unread, scoped to the user', async () => {
		const me = await makeUser('me@example.com');
		const other = await makeUser('other@example.com');
		await db.insert(notifications).values([
			{ userId: me.id, kind: 'review_activity', payload: { title: 'First' } },
			{ userId: me.id, kind: 'review_activity', payload: { title: 'Hidden' }, inApp: false },
			{ userId: other.id, kind: 'review_activity', payload: { title: 'Not mine' } }
		]);

		const bell = await listNotifications(db, me.id);
		expect(bell.unread).toBe(1);
		expect(bell.items.map((item) => item.title)).toEqual(['First']);

		await markNotificationsRead(db, me.id, [bell.items[0].id]);
		expect((await listNotifications(db, me.id)).unread).toBe(0);

		await db
			.insert(notifications)
			.values([{ userId: me.id, kind: 'review_reply', payload: { title: 'Second' } }]);
		await markNotificationsRead(db, me.id, null);
		expect((await listNotifications(db, me.id)).unread).toBe(0);
		// Neither call touched the other user's row, named or not.
		const [theirs] = (await listNotifications(db, other.id)).items;
		await markNotificationsRead(db, me.id, [theirs.id]);
		expect((await listNotifications(db, other.id)).unread).toBe(1);
	});

	it('loses only old rows that are read or were never in it', async () => {
		const me = await makeUser('me@example.com');
		const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
		const row = (title: string, days: number, rest: { readAt?: Date; inApp?: boolean } = {}) => ({
			userId: me.id,
			kind: 'review_activity' as const,
			payload: { title },
			createdAt: daysAgo(days),
			...rest
		});
		await db
			.insert(notifications)
			.values([
				row('Old and read', NOTIFICATION_DAYS + 1, { readAt: daysAgo(1) }),
				row('Old, email only', NOTIFICATION_DAYS + 1, { inApp: false }),
				row('Old and unread', NOTIFICATION_DAYS + 1),
				row('Recent and read', NOTIFICATION_DAYS - 1, { readAt: daysAgo(1) })
			]);
		expect(await purgeNotifications(db)).toBe(2);
		expect((await listNotifications(db, me.id)).items.map((item) => item.title)).toEqual([
			'Recent and read',
			'Old and unread'
		]);
	});
});

describe('buildUserDigest', () => {
	it('composes one email from unsent rows and goes quiet once marked', async () => {
		const me = await makeUser('me@example.com');
		await db.insert(notifications).values([
			{
				userId: me.id,
				kind: 'review_activity',
				payload: { title: 'Maren commented on "Halden"', detail: 'Pacing.', href: '/x' },
				emailWanted: true
			},
			{
				userId: me.id,
				kind: 'review_activity',
				payload: { title: 'Maren suggested an edit on "Halden"' },
				emailWanted: true
			},
			// In-app only; never emailed.
			{ userId: me.id, kind: 'review_reply', payload: { title: 'Quiet' } }
		]);

		const digest = await buildUserDigest(db, me.id, 'https://codex.test');
		expect(digest).not.toBeNull();
		expect(digest!.email.to).toBe('me@example.com');
		expect(digest!.email.subject).toBe('2 updates on your Codex work');
		expect(digest!.email.text).toContain('Maren commented on "Halden"');
		expect(digest!.email.text).toContain('https://codex.test/x');
		expect(digest!.email.text).not.toContain('Quiet');

		await markEmailed(db, digest!.ids);
		expect(await buildUserDigest(db, me.id, 'https://codex.test')).toBeNull();
	});

	it('hands the rows to one of two digest jobs running at once', async () => {
		const me = await makeUser('me@example.com');
		await db.insert(notifications).values({
			userId: me.id,
			kind: 'review_activity',
			payload: { title: 'Maren commented on "Halden"' },
			emailWanted: true
		});
		const claims = await claimTwiceAtOnce(
			'select 1 from notifications where user_id = $1 for update',
			[me.id],
			() => claimUserDigest(db, me.id, 'https://codex.test')
		);
		expect(claims.filter(Boolean)).toHaveLength(1);
	});

	it('leaves out review notes that were cleared before it went out', async () => {
		const me = await makeUser('me@example.com');
		const [universe] = await db
			.insert(universes)
			.values({ ownerId: me.id, name: 'Mythos' })
			.returning();
		const story = await seedStory(db, me.id, { universeId: universe.id, title: 'Halden' });
		const scene = await seedScene(db, story.id, { globalPosition: 1, bodyMd: 'Text.' });
		const [resolved, open] = await db
			.insert(reviewThreads)
			.values([
				{ storyId: story.id, sceneId: scene.id, resolvedAt: new Date() },
				{ storyId: story.id, sceneId: scene.id }
			])
			.returning();
		const [base] = await db
			.insert(revisions)
			.values({ entityType: 'scene', entityId: scene.id, bodyMd: 'Text.' })
			.returning();
		const [accepted] = await db
			.insert(reviewSuggestions)
			.values({
				storyId: story.id,
				sceneId: scene.id,
				assistant: true,
				baseRevisionId: base.id,
				rangeStart: 0,
				rangeEnd: 4,
				replacement: 'Words',
				status: 'accepted'
			})
			.returning();
		const row = (title: string, about: { threadId: string } | { suggestionId: string }) => ({
			userId: me.id,
			kind: 'review_activity' as const,
			payload: { title, ...about },
			emailWanted: true
		});
		await db.insert(notifications).values([
			row('On the resolved thread', { threadId: resolved.id }),
			row('On the open thread', { threadId: open.id }),
			row('On the accepted suggestion', { suggestionId: accepted.id }),
			{
				userId: me.id,
				kind: 'export_ready',
				payload: { title: 'Export ready' },
				emailWanted: true
			}
		]);

		await clearReviews(db, story.id, 'finished', new Date(Date.now() + 60_000).toISOString());

		const digest = await buildUserDigest(db, me.id, 'https://codex.test');
		expect(digest!.email.text).toContain('On the open thread');
		expect(digest!.email.text).toContain('Export ready');
		expect(digest!.email.text).not.toContain('On the resolved thread');
		expect(digest!.email.text).not.toContain('On the accepted suggestion');
		expect(digest!.ids).toHaveLength(2);
	});

	it('leaves out a guest comment whose thread was cleared, end to end', async () => {
		const me = await makeUser('me@example.com', {
			preferences: { notifications: { review_activity: { email: true } } }
		});
		const [universe] = await db
			.insert(universes)
			.values({ ownerId: me.id, name: 'Mythos' })
			.returning();
		const story = await seedStory(db, me.id, { universeId: universe.id, title: 'Halden' });
		const scene = await seedScene(db, story.id, { globalPosition: 1, bodyMd: 'Text.' });
		const [cleared, kept] = await db
			.insert(reviewThreads)
			.values([
				{ storyId: story.id, sceneId: scene.id, resolvedAt: new Date() },
				{ storyId: story.id, sceneId: scene.id }
			])
			.returning();
		await notifyReviewActivity(
			db,
			story.id,
			'Maren',
			'commented',
			{ threadId: cleared.id },
			'Gone.'
		);
		await notifyReviewActivity(db, story.id, 'Maren', 'replied', { threadId: kept.id }, 'Kept.');

		await clearReviews(db, story.id, 'finished', new Date(Date.now() + 60_000).toISOString());

		const digest = await buildUserDigest(db, me.id, 'https://codex.test');
		expect(digest!.email.text).toContain('Kept.');
		expect(digest!.email.text).not.toContain('Gone.');
		// The skipped row no longer waits for an email.
		const pending = await db
			.select()
			.from(notifications)
			.where(eq(notifications.emailWanted, true));
		expect(pending).toHaveLength(1);
	});

	it('leaves out a reply that was deleted while its thread stays', async () => {
		const me = await makeUser('me@example.com', {
			preferences: { notifications: { review_activity: { email: true } } }
		});
		const [universe] = await db
			.insert(universes)
			.values({ ownerId: me.id, name: 'Mythos' })
			.returning();
		const story = await seedStory(db, me.id, { universeId: universe.id, title: 'Halden' });
		const scene = await seedScene(db, story.id, { globalPosition: 1, bodyMd: 'Text.' });
		const [thread] = await db
			.insert(reviewThreads)
			.values({ storyId: story.id, sceneId: scene.id })
			.returning();
		await db
			.insert(reviewComments)
			.values({ threadId: thread.id, authorUserId: me.id, bodyMd: 'First.' });
		const reply = await addComment(db, {
			storyId: story.id,
			threadId: thread.id,
			author: { userId: me.id },
			body: 'Retracted.'
		});
		if (!reply.ok) throw new Error(reply.reason);
		await notifyReviewActivity(
			db,
			story.id,
			'Maren',
			'replied',
			{ threadId: thread.id, commentId: reply.commentId },
			'Retracted.'
		);

		const kept = await addComment(db, {
			storyId: story.id,
			threadId: thread.id,
			author: { userId: me.id },
			body: 'Still here.'
		});
		if (!kept.ok) throw new Error(kept.reason);
		await notifyReviewActivity(
			db,
			story.id,
			'Maren',
			'replied',
			{ threadId: thread.id, commentId: kept.commentId },
			'Still here.'
		);

		await db.delete(reviewComments).where(eq(reviewComments.id, reply.commentId));

		const digest = await buildUserDigest(db, me.id, 'https://codex.test');
		expect(digest?.ids).toHaveLength(1);
		expect(digest?.email.text).toContain('Still here.');
		expect(digest?.email.text).not.toContain('Retracted.');
	});
});

describe('reviewer digests', () => {
	async function seedReview() {
		const owner = await makeUser('owner@example.com');
		const [universe] = await db
			.insert(universes)
			.values({ ownerId: owner.id, name: 'Mythos' })
			.returning();
		const story = await seedStory(db, owner.id, { universeId: universe.id, title: 'Halden' });
		const scene = await seedScene(db, story.id, { globalPosition: 1, bodyMd: 'Text.' });
		const [invitation] = await db
			.insert(reviewInvitations)
			.values({ storyId: story.id, createdBy: owner.id, tokenHash: 'hash' })
			.returning();
		const [guest] = await db
			.insert(reviewers)
			.values({ invitationId: invitation.id, displayName: 'Maren', email: 'maren@example.com' })
			.returning();
		const [thread] = await db
			.insert(reviewThreads)
			.values({ storyId: story.id, sceneId: scene.id })
			.returning();
		await db
			.insert(reviewComments)
			.values({ threadId: thread.id, authorReviewerId: guest.id, bodyMd: 'Pacing drags.' });
		return { owner, story, thread, guest };
	}

	it('gathers author replies since the watermark, then goes quiet', async () => {
		const { owner, thread, guest } = await seedReview();
		await db
			.insert(reviewComments)
			.values({ threadId: thread.id, authorUserId: owner.id, bodyMd: 'Will tighten.' });

		await db.update(users).set({ penName: 'A. Vane' }).where(eq(users.id, owner.id));
		const digest = await buildReviewerDigest(db, guest.id, 'https://codex.test');
		expect(digest).not.toBeNull();
		expect(digest!.email.to).toBe('maren@example.com');
		expect(digest!.email.subject).toBe('A. Vane replied on "Halden"');
		expect(digest!.email.text).toContain('Will tighten.');
		expect(digest!.email.text).toContain('/review-email-opt-out?token=');

		await markReviewerNotified(db, guest.id, digest!.upTo);
		expect(await buildReviewerDigest(db, guest.id, 'https://codex.test')).toBeNull();
	});

	it('hands the replies to one of two digest jobs running at once', async () => {
		const { owner, thread, guest } = await seedReview();
		await db
			.insert(reviewComments)
			.values({ threadId: thread.id, authorUserId: owner.id, bodyMd: 'Will tighten.' });
		const claims = await claimTwiceAtOnce(
			'select 1 from reviewers where id = $1 for update',
			[guest.id],
			() => claimReviewerDigest(db, guest.id, 'https://codex.test')
		);
		expect(claims.filter(Boolean)).toHaveLength(1);
	});

	it('keeps a reply from the same millisecond as the last digested one', async () => {
		const { owner, thread, guest } = await seedReview();
		// Two replies 300 microseconds apart, inside one millisecond.
		const { rows } = await db.execute<{ base: string }>(
			sql`select (date_trunc('milliseconds', now()) + interval '1 hour')::text as base`
		);
		const at = (micros: number) =>
			sql`${rows[0].base}::timestamptz + make_interval(secs => ${micros} / 1000000.0)`;
		await db.insert(reviewComments).values({
			threadId: thread.id,
			authorUserId: owner.id,
			bodyMd: 'First.',
			createdAt: at(100)
		});
		const digest = await buildReviewerDigest(db, guest.id, 'https://codex.test');
		await db.insert(reviewComments).values({
			threadId: thread.id,
			authorUserId: owner.id,
			bodyMd: 'Second.',
			createdAt: at(400)
		});
		await markReviewerNotified(db, guest.id, digest!.upTo);

		const next = await buildReviewerDigest(db, guest.id, 'https://codex.test');
		expect(next?.email.text).toContain('Second.');
		expect(next?.email.text).not.toContain('First.');
	});

	it('stays silent for opted-out and account-linked reviewers', async () => {
		const { owner, thread, guest } = await seedReview();
		await db
			.insert(reviewComments)
			.values({ threadId: thread.id, authorUserId: owner.id, bodyMd: 'Reply.' });

		// Checking the link is read-only: it names the reviewer without opting
		// them out, so a mail scanner's GET cannot silently unsubscribe them.
		expect(reviewerOptOutTarget(reviewerOptOutToken(guest.id))).toBe(guest.id);
		expect(reviewerOptOutTarget('garbage.token')).toBeNull();
		expect(await buildReviewerDigest(db, guest.id, 'https://codex.test')).not.toBeNull();

		expect(await applyReviewerOptOut(db, reviewerOptOutToken(guest.id))).toBe(true);
		expect(await buildReviewerDigest(db, guest.id, 'https://codex.test')).toBeNull();
		expect(await applyReviewerOptOut(db, 'garbage.token')).toBe(false);
	});

	it('notifyThreadReviewers reaches account reviewers through the bell', async () => {
		const { thread } = await seedReview();
		const accountReviewer = await makeUser('reader@example.com');
		const [invitation] = await db.select().from(reviewInvitations);
		const [linked] = await db
			.insert(reviewers)
			.values({
				invitationId: invitation.id,
				displayName: 'Reader',
				userId: accountReviewer.id
			})
			.returning();
		await db
			.insert(reviewComments)
			.values({ threadId: thread.id, authorReviewerId: linked.id, bodyMd: 'Me too.' });

		await notifyThreadReviewers(db, thread.id, { title: 'The author replied' });
		const rows = await db
			.select()
			.from(notifications)
			.where(eq(notifications.userId, accountReviewer.id));
		expect(rows).toHaveLength(1);
		expect(rows[0].kind).toBe('review_reply');
	});

	it('tells no one whose link was revoked or expired, nor of a story in the trash', async () => {
		const { owner, story, thread, guest } = await seedReview();
		const account = await makeUser('reader@example.com');
		const [invitation] = await db.select().from(reviewInvitations);
		const [linked] = await db
			.insert(reviewers)
			.values({ invitationId: invitation.id, displayName: 'Reader', userId: account.id })
			.returning();
		const [revision] = await db
			.insert(revisions)
			.values({ entityType: 'scene', entityId: thread.sceneId, bodyMd: 'Text.' })
			.returning();
		const [suggestion] = await db
			.insert(reviewSuggestions)
			.values({
				storyId: story.id,
				sceneId: thread.sceneId,
				reviewerId: linked.id,
				baseRevisionId: revision.id,
				rangeStart: 0,
				rangeEnd: 4,
				replacement: 'Words'
			})
			.returning();
		await db.insert(reviewComments).values([
			{ threadId: thread.id, authorReviewerId: linked.id, bodyMd: 'Me too.' },
			{ threadId: thread.id, authorUserId: owner.id, bodyMd: 'Private now.' }
		]);
		const heard = async () => {
			await db.delete(notifications);
			await notifyThreadReviewers(db, thread.id, { title: 'Replied' });
			await notifySuggestionDiscussion(
				db,
				{ suggestionId: suggestion.id, threadId: thread.id },
				{ title: 'Replied' }
			);
			return {
				bell: (await db.select().from(notifications)).length,
				email: (await buildReviewerDigest(db, guest.id, 'https://codex.test')) !== null
			};
		};
		expect(await heard()).toEqual({ bell: 2, email: true });

		const past = new Date(Date.now() - 1000);
		await db.update(reviewInvitations).set({ revokedAt: past });
		expect(await heard()).toEqual({ bell: 0, email: false });
		// Their account joined again through a new link to the same story.
		const [renewed] = await db
			.insert(reviewInvitations)
			.values({ storyId: story.id, createdBy: owner.id, tokenHash: 'renewed' })
			.returning();
		await db
			.insert(reviewers)
			.values({ invitationId: renewed.id, displayName: 'Reader', userId: account.id });
		expect(await heard()).toEqual({ bell: 2, email: false });
		await db.update(reviewInvitations).set({ revokedAt: null, expiresAt: past });
		expect(await heard()).toEqual({ bell: 0, email: false });

		await db.update(reviewInvitations).set({ expiresAt: null });
		await db.update(universes).set({ deletedAt: past });
		expect((await heard()).email).toBe(false);
	});
});
