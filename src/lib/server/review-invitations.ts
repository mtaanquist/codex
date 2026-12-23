// Review invitations and reviewer access: the invite links an owner shares,
// and the reviewer cookie that a visitor through one is known by.
import { randomBytes } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { reviewInvitations, reviewers, stories } from './db/schema.ts';
import { hashToken } from './tokens.ts';
import { storyIsLive } from './universe-scope.ts';
import { signToken, verifyToken } from './crypto.ts';
import { EMAIL_RE } from './signup.ts';

const REVIEWER_COOKIE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const REVIEWER_COOKIE = 'reviewer';

export async function createReviewInvitation(
	db: Database,
	input: {
		storyId: string;
		createdBy: string;
		email?: string;
		canSuggest?: boolean;
		expiresAt?: Date | null;
	}
): Promise<{ id: string; token: string }> {
	const token = randomBytes(32).toString('base64url');
	const [row] = await db
		.insert(reviewInvitations)
		.values({
			storyId: input.storyId,
			createdBy: input.createdBy,
			tokenHash: hashToken(token),
			email: input.email?.trim() || null,
			canSuggest: input.canSuggest ?? true,
			expiresAt: input.expiresAt ?? null
		})
		.returning({ id: reviewInvitations.id });
	return { id: row.id, token };
}

/** A where-clause condition for a query with reviewInvitations in its FROM: the
 * link is neither revoked nor expired. */
export function invitationIsOpen(): SQL | undefined {
	return and(
		isNull(reviewInvitations.revokedAt),
		or(isNull(reviewInvitations.expiresAt), gt(reviewInvitations.expiresAt, sql`now()`))
	);
}

// The author's view: every invitation for the story with who has joined
// under it, newest first.
export async function listReviewInvitations(db: Database, storyId: string) {
	const invitations = await db
		.select()
		.from(reviewInvitations)
		.where(eq(reviewInvitations.storyId, storyId))
		.orderBy(desc(reviewInvitations.createdAt));
	if (invitations.length === 0) return [];
	const guestRows = await db
		.select({
			invitationId: reviewers.invitationId,
			displayName: reviewers.displayName,
			lastSeenAt: reviewers.lastSeenAt
		})
		.from(reviewers)
		.where(
			inArray(
				reviewers.invitationId,
				invitations.map((invitation) => invitation.id)
			)
		);
	return invitations.map((invitation) => ({
		...invitation,
		guests: guestRows.filter((guest) => guest.invitationId === invitation.id)
	}));
}

export async function revokeReviewInvitation(
	db: Database,
	userId: string,
	invitationId: string
): Promise<boolean> {
	const updated = await db
		.update(reviewInvitations)
		.set({ revokedAt: sql`now()` })
		.where(
			and(
				eq(reviewInvitations.id, invitationId),
				eq(reviewInvitations.createdBy, userId),
				isNull(reviewInvitations.revokedAt)
			)
		)
		.returning({ id: reviewInvitations.id });
	return updated.length > 0;
}

// Resolves a magic-link token to its invitation and story when it still
// grants access. Distinguishes a dead link from a stale one so the landing
// page can say which. A story in a trashed universe reads as an unknown link.
export async function invitationByToken(db: Database, token: string) {
	const [row] = await db
		.select({
			invitation: reviewInvitations,
			storyTitle: stories.title,
			storyOwnerId: stories.ownerId
		})
		.from(reviewInvitations)
		.innerJoin(stories, eq(reviewInvitations.storyId, stories.id))
		.where(and(eq(reviewInvitations.tokenHash, hashToken(token)), storyIsLive()));
	if (!row) return { status: 'unknown' as const };
	if (row.invitation.revokedAt) return { status: 'revoked' as const };
	if (row.invitation.expiresAt && row.invitation.expiresAt < new Date()) {
		return { status: 'expired' as const };
	}
	return { status: 'ok' as const, ...row };
}

// Finds or creates the reviewer identity for this invitation: a signed-in
// user reviews as themselves (one row per invitation), a guest gets a fresh
// row under the name they give.
// A light shape check; the address only ever receives reply digests, so a
// bad one just means no email.

export async function ensureReviewer(
	db: Database,
	invitationId: string,
	identity: { userId: string; displayName: string } | { displayName: string; email?: string }
) {
	if ('userId' in identity) {
		// Upsert against the partial unique index so two concurrent first
		// requests settle on one row instead of splitting attribution.
		const [created] = await db
			.insert(reviewers)
			.values({
				invitationId,
				userId: identity.userId,
				displayName: identity.displayName
			})
			.onConflictDoNothing()
			.returning();
		if (created) return created;
		const [existing] = await db
			.select()
			.from(reviewers)
			.where(and(eq(reviewers.invitationId, invitationId), eq(reviewers.userId, identity.userId)));
		return existing;
	}
	const displayName = identity.displayName.trim();
	if (!displayName) return null;
	// Optional: a guest who leaves an email hears about author replies.
	const email = identity.email?.trim().toLowerCase() ?? '';
	const [row] = await db
		.insert(reviewers)
		.values({
			invitationId,
			displayName,
			email: EMAIL_RE.test(email) ? email : null
		})
		.returning();
	return row;
}

// The signed cookie that ties a browser to its reviewer row across visits.
export function issueReviewerToken(reviewerId: string): string {
	return signToken(`reviewer.${reviewerId}.${Date.now() + REVIEWER_COOKIE_TTL_MS}`);
}

export function readReviewerToken(token: string | undefined): string | null {
	if (!token) return null;
	const payload = verifyToken(token);
	if (!payload) return null;
	const [purpose, reviewerId, expiresAt] = payload.split('.');
	if (purpose !== 'reviewer' || !reviewerId) return null;
	if (!Number.isFinite(Number(expiresAt)) || Date.now() > Number(expiresAt)) return null;
	return reviewerId;
}

// The guard for everything a guest does: the reviewer must exist and their
// invitation must still grant access to this story, whose universe must not
// be in the trash. Touches last_seen_at.
export async function reviewerAccess(db: Database, reviewerId: string, storyId: string) {
	const [row] = await db
		.select({ reviewer: reviewers, invitation: reviewInvitations })
		.from(reviewers)
		.innerJoin(reviewInvitations, eq(reviewers.invitationId, reviewInvitations.id))
		.innerJoin(stories, eq(reviewInvitations.storyId, stories.id))
		.where(
			and(
				eq(reviewers.id, reviewerId),
				eq(reviewInvitations.storyId, storyId),
				storyIsLive(),
				invitationIsOpen()
			)
		);
	if (!row) return null;
	await db
		.update(reviewers)
		.set({ lastSeenAt: sql`now()` })
		.where(eq(reviewers.id, reviewerId));
	return row;
}
