import { and, desc, eq, exists, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database } from './auth';
import {
	notifications,
	reviewComments,
	reviewers,
	reviewInvitations,
	reviewSuggestions,
	reviewThreads,
	stories,
	users
} from './db/schema';
import { queueNotificationDigest, queueReviewerDigest } from './jobs';
import { insertNotifications } from './notify-core';
import { invitationIsOpen, storyIsLive } from './universe-scope';
import {
	teaser,
	type NotificationItem,
	type NotificationKind,
	type NotificationPayload
} from '#lib/notifications';

// The fan-out behind every notification: one event in, per-user rows out,
// each stamped with the channels that user's preference matrix allows. The
// row insert lives in notify-core (worker-safe); this adds the digest queueing
// that the app side wants. Nothing sends from here - email rides the digest.

export async function notifyUsers(
	db: Database,
	userIds: string[],
	kind: NotificationKind,
	payload: NotificationPayload
): Promise<void> {
	const digestUsers = await insertNotifications(db, userIds, kind, payload);
	for (const userId of digestUsers) await queueNotificationDigest(userId);
}

export async function notifyAdmins(
	db: Database,
	kind: NotificationKind,
	payload: NotificationPayload
): Promise<void> {
	const admins = await db.select({ id: users.id }).from(users).where(eq(users.role, 'admin'));
	await notifyUsers(
		db,
		admins.map((row) => row.id),
		kind,
		payload
	);
}

// A guest did something on the author's story: comment, reply, or
// suggestion. One notification to the owner, linking the feedback page by
// id (a slug can pass to another story); nothing for a story whose universe is in the trash.
export async function notifyReviewActivity(
	db: Database,
	storyId: string,
	reviewerName: string,
	what: 'commented' | 'replied' | 'suggested an edit',
	about: { threadId: string; commentId?: string } | { suggestionId: string },
	body?: string
): Promise<void> {
	const [story] = await db
		.select({ ownerId: stories.ownerId, title: stories.title })
		.from(stories)
		.where(and(eq(stories.id, storyId), storyIsLive()));
	if (!story) return;
	await notifyUsers(db, [story.ownerId], 'review_activity', {
		...about,
		title: `${reviewerName} ${what} on "${story.title}"`,
		detail: body ? teaser(body) : undefined,
		href: `/stories/${storyId}/review`
	});
}

// The shared fan-out for reviewer-facing replies: reviewers with accounts get
// the bell and their own digest, guests with an email get the reviewer
// digest, guests without stay silent.
type ReviewerRow = {
	reviewerId: string;
	userId: string | null;
	email: string | null;
	optedOut: Date | null;
};

async function fanOutToReviewers(
	db: Database,
	rows: ReviewerRow[],
	payload: NotificationPayload
): Promise<void> {
	const accountIds = rows.filter((row) => row.userId).map((row) => row.userId!);
	await notifyUsers(db, accountIds, 'review_reply', payload);
	for (const row of rows) {
		if (!row.userId && row.email && !row.optedOut) await queueReviewerDigest(row.reviewerId);
	}
}

// The reviewers a condition names who can still open the review the thread is in.
// Those whose link was revoked or has expired hear nothing from it, unless they
// have an account and joined through another link that is open.
async function openReviewers(
	db: Database,
	threadId: string,
	which: SQL | undefined
): Promise<ReviewerRow[]> {
	const joined = alias(reviewers, 'joined');
	const story = db
		.select({ id: reviewThreads.storyId })
		.from(reviewThreads)
		.where(eq(reviewThreads.id, threadId));
	const canOpen = db
		.select({ id: joined.id })
		.from(joined)
		.innerJoin(reviewInvitations, eq(joined.invitationId, reviewInvitations.id))
		.where(
			and(
				or(eq(joined.id, reviewers.id), eq(joined.userId, reviewers.userId)),
				inArray(reviewInvitations.storyId, story),
				invitationIsOpen()
			)
		);
	return db
		.select({
			reviewerId: reviewers.id,
			userId: reviewers.userId,
			email: reviewers.email,
			optedOut: reviewers.emailOptOutAt
		})
		.from(reviewers)
		.where(and(which, exists(canOpen)));
}

function commentedIn(db: Database, threadId: string): SQL {
	return inArray(
		reviewers.id,
		db
			.select({ id: reviewComments.authorReviewerId })
			.from(reviewComments)
			.where(eq(reviewComments.threadId, threadId))
	);
}

// Review replies fan out to everyone who commented in the thread except the
// author.
export async function notifyThreadReviewers(
	db: Database,
	threadId: string,
	payload: NotificationPayload
): Promise<void> {
	await fanOutToReviewers(
		db,
		await openReviewers(db, threadId, commentedIn(db, threadId)),
		payload
	);
}

// A reply in a suggestion's discussion reaches the suggestion's own reviewer
// (who may not have commented in the fresh thread yet) and everyone who has.
export async function notifySuggestionDiscussion(
	db: Database,
	target: { suggestionId: string; threadId: string },
	payload: NotificationPayload
): Promise<void> {
	const ofSuggestion = inArray(
		reviewers.id,
		db
			.select({ id: reviewSuggestions.reviewerId })
			.from(reviewSuggestions)
			.where(eq(reviewSuggestions.id, target.suggestionId))
	);
	const rows = await openReviewers(
		db,
		target.threadId,
		or(ofSuggestion, commentedIn(db, target.threadId))
	);
	await fanOutToReviewers(db, rows, payload);
}

const BELL_LIMIT = 20;

// What the bell shows: the recent in-app rows and the unread count.
export async function listNotifications(
	db: Database,
	userId: string
): Promise<{ unread: number; items: NotificationItem[] }> {
	// The list and the unread count are independent; the bell loads on every
	// page, so run them together rather than back to back.
	const [rows, [count]] = await Promise.all([
		db
			.select()
			.from(notifications)
			.where(and(eq(notifications.userId, userId), eq(notifications.inApp, true)))
			.orderBy(desc(notifications.createdAt))
			.limit(BELL_LIMIT),
		db
			.select({ unread: sql<number>`count(*)::int` })
			.from(notifications)
			.where(
				and(
					eq(notifications.userId, userId),
					eq(notifications.inApp, true),
					isNull(notifications.readAt)
				)
			)
	]);
	return {
		unread: count?.unread ?? 0,
		items: rows.map((row) => ({
			id: row.id,
			kind: row.kind,
			title: row.payload.title,
			detail: row.payload.detail ?? null,
			href: row.payload.href ?? null,
			read: row.readAt !== null,
			createdAt: row.createdAt.toISOString()
		}))
	};
}

// Marks the given notifications read, or every unread one when ids is null.
// Scoped to the owner, so a stray id cannot touch someone else's rows.
export async function markNotificationsRead(
	db: Database,
	userId: string,
	ids: string[] | null
): Promise<void> {
	const scope = [eq(notifications.userId, userId), isNull(notifications.readAt)];
	if (ids !== null) {
		if (ids.length === 0) return;
		scope.push(inArray(notifications.id, ids));
	}
	await db
		.update(notifications)
		.set({ readAt: sql`now()` })
		.where(and(...scope));
}
