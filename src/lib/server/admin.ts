import { and, count, desc, eq, isNotNull, isNull, lt, ne, sql } from 'drizzle-orm';
import type { Database } from './auth';
import {
	authTokens,
	inviteCodes,
	publications,
	sessions,
	stories,
	universes,
	users,
	userTotp
} from './db/schema.ts';
import { hashPassword } from './password.ts';
import { isUniqueViolation } from './db-errors.ts';
import { revokeTokens } from './tokens.ts';
import type { Role } from '../roles.ts';
import { revokeAllGrants } from './mcp/oauth.ts';
import { currentNotTakenDown } from './publication-scope.ts';

export type CreateAdminResult = { ok: true; id: string } | { ok: false; reason: string };

// Creates the first site admin, pre-verified and pre-approved so it can sign
// in before the email-verification and approval gates apply to everyone else.
// A one-shot bootstrap: once any admin exists it refuses, since further admins
// are managed from inside the app.
export async function createFirstAdmin(
	db: Database,
	input: { email: string; password: string; displayName: string }
): Promise<CreateAdminResult> {
	const email = input.email.trim().toLowerCase();
	const displayName = input.displayName.trim();
	if (!email || !input.password || !displayName) {
		return { ok: false, reason: 'Email, password, and display name are all required.' };
	}

	const [{ admins }] = await db
		.select({ admins: count() })
		.from(users)
		.where(eq(users.role, 'admin'));
	if (admins > 0) {
		return {
			ok: false,
			reason: 'An admin already exists. Manage further admins from inside the app.'
		};
	}

	const passwordHash = await hashPassword(input.password);
	try {
		const [row] = await db
			.insert(users)
			.values({
				email,
				displayName,
				passwordHash,
				role: 'admin',
				emailVerifiedAt: sql`now()`,
				approvedAt: sql`now()`
			})
			.returning({ id: users.id });
		return { ok: true, id: row.id };
	} catch (err) {
		// Another account already uses this email.
		if (isUniqueViolation(err)) {
			return { ok: false, reason: 'An account with that email already exists.' };
		}
		throw err;
	}
}

// Approves a pending account. Scoped to still-pending non-admin rows so a
// double-click or a stale form cannot re-approve or touch an admin. The
// explicit approval also waives a still-unconfirmed email - the operator
// vouching for the account outranks the emailed link, and an instance
// without an email relay can let people in at all. Invite-code and open
// sign-ups are approved at registration, not here, so they still confirm
// their email the normal way.
export async function approveUser(db: Database, userId: string): Promise<boolean> {
	const [row] = await db
		.update(users)
		.set({
			approvedAt: sql`now()`,
			signupNote: null,
			emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, now())`
		})
		.where(and(eq(users.id, userId), isNull(users.approvedAt), ne(users.role, 'admin')))
		.returning({ id: users.id });
	return Boolean(row);
}

// Marks an account's email confirmed by the operator's word, for accounts
// stuck behind a verification mail that never arrived (no relay configured,
// or approved before approval started waiving the check).
export async function confirmUserEmail(db: Database, userId: string): Promise<boolean> {
	const [row] = await db
		.update(users)
		.set({ emailVerifiedAt: sql`now()` })
		.where(and(eq(users.id, userId), isNull(users.emailVerifiedAt)))
		.returning({ id: users.id });
	return Boolean(row);
}

// Rejects a pending account by deleting it. Only ever a brand-new sign-up with
// no content of its own; its outstanding tokens go first to clear the foreign
// key. Refuses to delete an already-approved account or an admin.
export async function rejectUser(db: Database, userId: string): Promise<boolean> {
	return db.transaction(async (tx) => {
		const [pending] = await tx
			.select({ id: users.id })
			.from(users)
			.where(and(eq(users.id, userId), isNull(users.approvedAt), ne(users.role, 'admin')));
		if (!pending) return false;
		await tx.delete(authTokens).where(eq(authTokens.userId, userId));
		await tx.delete(users).where(eq(users.id, userId));
		return true;
	});
}

export type AdminUser = {
	id: string;
	email: string;
	displayName: string;
	role: Role;
	emailVerifiedAt: Date | null;
	approvedAt: Date | null;
	// What they wrote when asking for the account, if anything.
	signupNote: string | null;
	suspendedAt: Date | null;
	deletionScheduledAt: Date | null;
	publicArchiveEnabled: boolean;
	inviteAllowance: number;
	handle: string | null;
	twoFactorEnabled: boolean;
	// False for an account made through a sign-in provider that has not set
	// one; only a password reset link gets it in if the provider goes away.
	hasPassword: boolean;
	createdAt: Date;
	// Null when the account has never signed in.
	lastActiveAt: Date | null;
};

// Every account on the instance, newest first, for the admin accounts list.
export async function listAllUsers(db: Database): Promise<AdminUser[]> {
	return db
		.select({
			id: users.id,
			email: users.email,
			displayName: users.displayName,
			role: users.role,
			emailVerifiedAt: users.emailVerifiedAt,
			approvedAt: users.approvedAt,
			signupNote: users.signupNote,
			suspendedAt: users.suspendedAt,
			deletionScheduledAt: users.deletionScheduledAt,
			publicArchiveEnabled: users.publicArchiveEnabled,
			inviteAllowance: users.inviteAllowance,
			handle: users.handle,
			twoFactorEnabled: sql<boolean>`${userTotp.confirmedAt} is not null`,
			// The same test as isPasswordSet.
			hasPassword: sql<boolean>`coalesce(${users.passwordHash}, '') <> ''`,
			createdAt: users.createdAt,
			// The newest session activity, or the last sign-in once the daily sweep
			// has purged the sessions. greatest() skips nulls. last_seen_at is only
			// refreshed every few minutes (auth.ts), so this can lag by that much.
			lastActiveAt: sql<Date | null>`greatest(
				(select max(${sessions.lastSeenAt}) from ${sessions} where ${sessions.userId} = ${users.id}),
				${users.lastLoginAt}
			)`.mapWith(users.lastLoginAt)
		})
		.from(users)
		.leftJoin(userTotp, eq(userTotp.userId, users.id))
		.orderBy(desc(users.createdAt));
}

export type InstanceStats = {
	writers: number;
	pending: number;
	universes: number;
	stories: number;
	publishedEditions: number;
};

// Headline counts for the admin overview. Active writers are approved and not
// suspended; pending are non-admin accounts still awaiting approval. Universe
// and story counts are instance-wide. Published editions are current ones
// that are up.
export async function instanceStats(db: Database): Promise<InstanceStats> {
	const [writers] = await db
		.select({ n: count() })
		.from(users)
		.where(
			and(isNotNull(users.approvedAt), isNull(users.suspendedAt), isNull(users.deletionScheduledAt))
		);
	const [pending] = await db
		.select({ n: count() })
		.from(users)
		.where(and(isNull(users.approvedAt), ne(users.role, 'admin')));
	const [universeCount] = await db.select({ n: count() }).from(universes);
	const [storyCount] = await db.select({ n: count() }).from(stories);
	const [editionCount] = await db
		.select({ n: count() })
		.from(publications)
		.where(currentNotTakenDown());
	return {
		writers: writers.n,
		pending: pending.n,
		universes: universeCount.n,
		stories: storyCount.n,
		publishedEditions: editionCount.n
	};
}

// Enables or disables a user's public archive (their permission to publish).
export async function setUserArchive(
	db: Database,
	userId: string,
	enabled: boolean
): Promise<boolean> {
	const [row] = await db
		.update(users)
		.set({ publicArchiveEnabled: enabled })
		.where(eq(users.id, userId))
		.returning({ id: users.id });
	return Boolean(row);
}

// Makes an account a moderator or a plain user again. Admins are left alone:
// this is not a way to grant or take away admin.
export async function setUserRole(
	db: Database,
	userId: string,
	role: 'moderator' | 'user'
): Promise<boolean> {
	const [row] = await db
		.update(users)
		.set({ role })
		.where(and(eq(users.id, userId), ne(users.role, 'admin')))
		.returning({ id: users.id });
	return !!row;
}

// Suspends or unsuspends an account. Suspending blocks sign-in and revokes the
// account's live sessions, unused sign-in links, invite codes and connected apps then
// and there, so unsuspending later cannot bring old access back to life; it never touches an admin.
export async function setUserSuspended(
	db: Database,
	userId: string,
	suspended: boolean
): Promise<boolean> {
	return await db.transaction(async (tx) => {
		const [row] = await tx
			.update(users)
			.set({ suspendedAt: suspended ? sql`now()` : null })
			.where(and(eq(users.id, userId), ne(users.role, 'admin')))
			.returning({ id: users.id });
		if (!row) return false;
		if (suspended) {
			await tx
				.update(sessions)
				.set({ revokedAt: sql`now()` })
				.where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
			await revokeTokens(tx, userId, 'sign_in');
			// Connected apps and personal access tokens go the same way.
			await revokeAllGrants(tx, userId);
			// Invite codes that would still let someone in; used-up ones stay as a record.
			await tx
				.delete(inviteCodes)
				.where(
					and(eq(inviteCodes.createdBy, userId), lt(inviteCodes.usedCount, inviteCodes.maxUses))
				);
		}
		return true;
	});
}
