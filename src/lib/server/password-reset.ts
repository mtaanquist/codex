import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Database } from './auth';
import { storePassword } from './account';
import { users } from './db/schema';
import { hashPassword } from './password';
import { consumeToken, NO_USER, reserveToken, revokeTokens } from './tokens';
import { endTotpChallenge } from './two-factor';
import { MIN_PASSWORD } from '#lib/password';

const RESET_TTL_MINUTES = 60;

// Reserves a reset token for an existing account and returns its id for the
// queued email, or null when no account matches. The caller shows the same
// message either way, so it never reveals whether an email is registered.
export async function requestPasswordReset(db: Database, email: string): Promise<string | null> {
	const normalized = email.trim().toLowerCase();
	const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, normalized));
	// Run the same transaction whether or not the address is registered, so the
	// response time does not reveal which (login equalises the same way). For an
	// unknown address the revoke matches nothing and no token is issued. Revoking
	// any earlier outstanding link first keeps only the most recent one live.
	return await db.transaction(async (tx) => {
		await revokeTokens(tx, user?.id ?? NO_USER, 'password_reset');
		return user ? reserveToken(tx, user.id, 'password_reset', RESET_TTL_MINUTES) : null;
	});
}

// For a sign-up with an address whose account was never confirmed: a reset link
// rather than a new confirmation link, because the password on that account may be
// a stranger's, and confirming the address would leave it working. Null when the
// address is confirmed or unknown.
export async function requestUnconfirmedReset(db: Database, email: string): Promise<string | null> {
	const [user] = await db
		.select({ id: users.id })
		.from(users)
		.where(and(eq(users.email, email), isNull(users.emailVerifiedAt)));
	return user ? requestPasswordReset(db, email) : null;
}

export type ResetResult = { ok: true; userId: string } | { ok: false; reason: string };

// Sets a new password if the token is valid. The length is checked before the
// token is consumed, so a too-short attempt does not burn the link. On success
// every existing session is revoked, logging out anyone who held the account, and
// the email address counts as confirmed.
export async function resetPassword(
	db: Database,
	token: string,
	newPassword: string
): Promise<ResetResult> {
	if (newPassword.length < MIN_PASSWORD) {
		return { ok: false, reason: `Use a password of at least ${MIN_PASSWORD} characters.` };
	}
	const userId = await consumeToken(db, 'password_reset', token);
	if (!userId) {
		return {
			ok: false,
			reason:
				'This reset link is not valid. It may have expired or already been used. If you got more than one email, use the newest one.'
		};
	}
	const passwordHash = await hashPassword(newPassword);
	await db.transaction(async (tx) => {
		// Every session goes, this one included: the person resetting is not
		// signed in. Sibling reset links die with this one, so a second link
		// cannot reset the password again after recovery.
		await storePassword(tx, userId, passwordHash, null);
		await endTotpChallenge(tx, userId);
		// The link was mailed to the account's address, so it proves that inbox as a
		// confirmation link would.
		await tx
			.update(users)
			.set({ emailVerifiedAt: sql`now()` })
			.where(and(eq(users.id, userId), isNull(users.emailVerifiedAt)));
	});
	return { ok: true, userId };
}
