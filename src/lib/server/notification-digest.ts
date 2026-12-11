import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import {
	notifications,
	reviewComments,
	reviewers,
	reviewInvitations,
	reviewSuggestions,
	reviewThreads,
	stories,
	users
} from './db/schema.ts';
import { signToken, verifyToken } from './crypto.ts';
import type { EmailMessage } from './email.ts';
import { teaser } from '../notifications.ts';

// The email half of notifications, run from the worker: a scheduled digest
// gathers everything unsent for one recipient and composes one email. Runs
// in the worker, so the origin for links arrives as a parameter.

export type Digest = { email: EmailMessage; ids: string[] };

// A review notification whose note (or reply) was cleared or deleted before
// the digest went out stays in the bell but is left out of the email. Rows
// that name no note pass. The ids are cast to uuid so the primary keys serve the lookup;
// every writer stores a uuid it has already checked.
const reviewNoteGone = sql`(
	(${notifications.payload}->>'threadId' is not null
		and not exists (select 1 from ${reviewThreads} where ${reviewThreads.id} = (${notifications.payload}->>'threadId')::uuid))
	or (${notifications.payload}->>'suggestionId' is not null
		and not exists (select 1 from ${reviewSuggestions} where ${reviewSuggestions.id} = (${notifications.payload}->>'suggestionId')::uuid))
	or (${notifications.payload}->>'commentId' is not null
		and not exists (select 1 from ${reviewComments} where ${reviewComments.id} = (${notifications.payload}->>'commentId')::uuid))
)`;

export async function buildUserDigest(
	db: Database,
	userId: string,
	origin: string
): Promise<Digest | null> {
	const [user] = await db
		.select({ email: users.email, displayName: users.displayName })
		.from(users)
		.where(eq(users.id, userId));
	if (!user?.email) return null;
	const unsent = and(
		eq(notifications.userId, userId),
		eq(notifications.emailWanted, true),
		isNull(notifications.emailedAt)
	);
	// Rows about a note that is gone stop waiting for an email, so later
	// digests do not check them again.
	await db.update(notifications).set({ emailWanted: false }).where(and(unsent, reviewNoteGone));
	const rows = await db
		.select()
		.from(notifications)
		.where(unsent)
		.orderBy(asc(notifications.createdAt));
	if (rows.length === 0) return null;

	const lines: string[] = [];
	for (const row of rows) {
		lines.push(`- ${row.payload.title}`);
		if (row.payload.detail) lines.push(`  "${row.payload.detail}"`);
		if (row.payload.href) lines.push(`  ${origin}${row.payload.href}`);
	}
	const subject =
		rows.length === 1 ? rows[0].payload.title : `${rows.length} updates on your Codex work`;
	const text = [
		`Hi ${user.displayName},`,
		'',
		rows.length === 1
			? 'While you were away:'
			: `${rows.length} things happened while you were away:`,
		'',
		...lines,
		'',
		'You can choose which updates reach you by email on your account page.'
	].join('\n');
	return { email: { to: user.email, subject, text }, ids: rows.map((row) => row.id) };
}

export async function markEmailed(db: Database, ids: string[]): Promise<void> {
	if (ids.length === 0) return;
	await db
		.update(notifications)
		.set({ emailedAt: sql`now()` })
		.where(inArray(notifications.id, ids));
}

// Builds a user's digest and marks its rows emailed in one transaction under a
// per-user lock, so two digest jobs running at once cannot both send the rows.
export async function claimUserDigest(
	db: Database,
	userId: string,
	origin: string
): Promise<Digest | null> {
	return db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`digest:${userId}`}))`);
		const digest = await buildUserDigest(tx, userId, origin);
		if (digest) await markEmailed(tx, digest.ids);
		return digest;
	});
}

const OPT_OUT_PREFIX = 'reviewer-optout:';

export function reviewerOptOutToken(reviewerId: string): string {
	return signToken(`${OPT_OUT_PREFIX}${reviewerId}`);
}

// The reviewer id a valid opt-out link points at, or null. Read-only, so the
// opt-out page can check the link on GET without spending it (a mail scanner's
// prefetch must not silently opt the reviewer out).
export function reviewerOptOutTarget(token: string): string | null {
	const payload = verifyToken(token);
	if (!payload?.startsWith(OPT_OUT_PREFIX)) return null;
	return payload.slice(OPT_OUT_PREFIX.length);
}

// Applies an opt-out link; returns whether it pointed at a real reviewer.
export async function applyReviewerOptOut(db: Database, token: string): Promise<boolean> {
	const reviewerId = reviewerOptOutTarget(token);
	if (!reviewerId) return false;
	const updated = await db
		.update(reviewers)
		.set({ emailOptOutAt: sql`now()` })
		.where(eq(reviewers.id, reviewerId))
		.returning({ id: reviewers.id });
	return updated.length > 0;
}

// upTo is the last digested reply's created_at as Postgres text, so the
// watermark keeps its microseconds.
export type ReviewerDigest = { email: EmailMessage; reviewerId: string; upTo: string };

// Author replies for a guest reviewer (email, no account): everything the
// story's owner wrote in threads this reviewer commented in since the last
// digest. The review page is only reachable through the reviewer's own
// link, which is stored hash-only, so the email points at the link they
// already have rather than carrying one.
export async function buildReviewerDigest(
	db: Database,
	reviewerId: string,
	origin: string
): Promise<ReviewerDigest | null> {
	const [reviewer] = await db.select().from(reviewers).where(eq(reviewers.id, reviewerId));
	if (!reviewer?.email || reviewer.userId || reviewer.emailOptOutAt) return null;

	const [invitation] = await db
		.select({ storyId: reviewInvitations.storyId, title: stories.title })
		.from(reviewInvitations)
		.innerJoin(stories, eq(reviewInvitations.storyId, stories.id))
		.where(and(eq(reviewInvitations.id, reviewer.invitationId), isNull(stories.deletedAt)));
	if (!invitation) return null;

	const replies = await db
		.select({
			body: reviewComments.bodyMd,
			createdAt: sql<string>`${reviewComments.createdAt}::text`,
			authorName: users.displayName
		})
		.from(reviewComments)
		.innerJoin(reviewThreads, eq(reviewComments.threadId, reviewThreads.id))
		.innerJoin(users, eq(reviewComments.authorUserId, users.id))
		.where(
			and(
				eq(reviewThreads.storyId, invitation.storyId),
				// Compared in SQL: a JS Date would drop the microseconds.
				sql`${reviewComments.createdAt} > (select coalesce(${reviewers.lastNotifiedAt}, ${reviewers.createdAt}) from ${reviewers} where ${reviewers.id} = ${reviewerId})`,
				inArray(
					reviewComments.threadId,
					db
						.select({ id: reviewComments.threadId })
						.from(reviewComments)
						.where(eq(reviewComments.authorReviewerId, reviewerId))
				)
			)
		)
		.orderBy(asc(reviewComments.createdAt));
	if (replies.length === 0) return null;

	const lines = replies.map((reply) => `- ${reply.authorName}: "${teaser(reply.body)}"`);
	const subject =
		replies.length === 1
			? `${replies[0].authorName} replied on "${invitation.title}"`
			: `${replies.length} replies on "${invitation.title}"`;
	const text = [
		`Hi ${reviewer.displayName},`,
		'',
		`The author replied to your comments on "${invitation.title}":`,
		'',
		...lines,
		'',
		'Open your review link to read and answer them.',
		'',
		`No more emails about this review: ${origin}/review-email-opt-out?token=${reviewerOptOutToken(reviewerId)}`
	].join('\n');
	return {
		email: { to: reviewer.email, subject, text },
		reviewerId,
		upTo: replies[replies.length - 1].createdAt
	};
}

// The reviewer's claim, under a per-reviewer lock like claimUserDigest: the
// watermark is overwritten, not compared, so two jobs at once would both send.
export async function claimReviewerDigest(
	db: Database,
	reviewerId: string,
	origin: string
): Promise<ReviewerDigest | null> {
	return db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext(${`reviewer-digest:${reviewerId}`}))`
		);
		const digest = await buildReviewerDigest(tx, reviewerId, origin);
		if (digest) await markReviewerNotified(tx, reviewerId, digest.upTo);
		return digest;
	});
}

export async function markReviewerNotified(
	db: Database,
	reviewerId: string,
	upTo: string
): Promise<void> {
	await db
		.update(reviewers)
		.set({ lastNotifiedAt: sql`${upTo}::timestamptz` })
		.where(eq(reviewers.id, reviewerId));
}
