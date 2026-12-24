import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { authTokens, users } from './db/schema.ts';

export type TokenKind =
	'email_verify' | 'password_reset' | 'deletion_cancel' | 'email_change' | 'sign_in' | 'oidc_link';

// A uuid that matches no account, used to run the same query for an unknown
// address as for a known one.
export const NO_USER = '00000000-0000-0000-0000-000000000000';

// Only the hash is ever stored, so a leaked database row cannot be turned back
// into a usable link.
export function hashToken(token: string): string {
	return createHash('sha256').update(token).digest('hex');
}

// Reserves a single-use token row and returns its id. The row starts with the
// hash of a throwaway value, so it matches no link until armToken gives it one.
// Emailed links are queued by this id and armed in the worker at send time, so
// the raw token never sits in the job queue or its dead-letter queue.
export async function reserveToken(
	db: Database,
	userId: string,
	kind: TokenKind,
	ttlMinutes: number
): Promise<string> {
	const [row] = await db
		.insert(authTokens)
		.values({
			userId,
			kind,
			tokenHash: hashToken(randomBytes(32).toString('base64url')),
			expiresAt: new Date(Date.now() + ttlMinutes * 60_000)
		})
		.returning({ id: authTokens.id });
	return row.id;
}

export type ArmResult =
	{ ok: true; token: string; kind: TokenKind } | { ok: false; reason: 'expired' | 'revoked' };

// Gives a reserved token a fresh raw value and returns it with the token's
// kind. Arming again (a retried send) replaces the value, so only the last link
// sent works. A token that cannot be armed reports why: 'expired', or
// 'revoked' for one used, superseded, or deleted with its account.
export async function armToken(db: Database, tokenId: string): Promise<ArmResult> {
	const token = randomBytes(32).toString('base64url');
	const [row] = await db
		.update(authTokens)
		.set({ tokenHash: hashToken(token) })
		.where(
			and(
				eq(authTokens.id, tokenId),
				isNull(authTokens.consumedAt),
				gt(authTokens.expiresAt, sql`now()`)
			)
		)
		.returning({ kind: authTokens.kind });
	if (row) return { ok: true, token, kind: row.kind };
	const [stale] = await db
		.select({ consumedAt: authTokens.consumedAt })
		.from(authTokens)
		.where(eq(authTokens.id, tokenId));
	return { ok: false, reason: stale && !stale.consumedAt ? 'expired' : 'revoked' };
}

// Issues a token and returns the raw value in one step. Emailed links must not
// use this (reserve and queue the id instead); tests use it to mint a token.
export async function issueToken(
	db: Database,
	userId: string,
	kind: TokenKind,
	ttlMinutes: number
): Promise<string> {
	const armed = await armToken(db, await reserveToken(db, userId, kind, ttlMinutes));
	if (!armed.ok) throw new Error('A token reserved just now could not be armed.');
	return armed.token;
}

// Checks a token without spending it: valid, unexpired, unconsumed. The
// confirmation pages peek on GET and only consume on the POSTed confirm, so
// an email link-scanner's prefetch cannot burn or trigger the action.
export async function peekToken(
	db: Database,
	kind: TokenKind,
	token: string
): Promise<string | null> {
	const [row] = await db
		.select({ userId: authTokens.userId })
		.from(authTokens)
		.where(
			and(
				eq(authTokens.tokenHash, hashToken(token)),
				eq(authTokens.kind, kind),
				isNull(authTokens.consumedAt),
				gt(authTokens.expiresAt, sql`now()`)
			)
		);
	return row?.userId ?? null;
}

// Taken before an account's tokens, as every change to it does: in one order, two
// at once wait instead of deadlocking, and an email change's link only ever
// confirms the address it was made for.
export async function lockAccount(tx: Database, userId: string): Promise<void> {
	await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update');
}

// Revokes every outstanding token of one kind for a user, e.g. a pending
// email change when the password is reset.
export async function revokeTokens(db: Database, userId: string, kind: TokenKind): Promise<void> {
	await db
		.update(authTokens)
		.set({ consumedAt: sql`now()` })
		.where(
			and(eq(authTokens.userId, userId), eq(authTokens.kind, kind), isNull(authTokens.consumedAt))
		);
}

// Consumes a token, returning its user id when it is valid, unexpired, and
// unused. The consume is the same statement as the lookup, so a token cannot
// be replayed even under a race: the second caller matches no unconsumed row.
export async function consumeToken(
	db: Database,
	kind: TokenKind,
	token: string
): Promise<string | null> {
	const [row] = await db
		.update(authTokens)
		.set({ consumedAt: sql`now()` })
		.where(
			and(
				eq(authTokens.tokenHash, hashToken(token)),
				eq(authTokens.kind, kind),
				isNull(authTokens.consumedAt),
				gt(authTokens.expiresAt, sql`now()`)
			)
		)
		.returning({ userId: authTokens.userId });
	return row?.userId ?? null;
}

// A used or expired token is kept this long (a record of a reset or sign-in
// link for anyone looking into an account), then the daily sweep deletes it.
const SPENT_TOKEN_RETENTION = '30 days';

// Run daily by the worker. Returns how many rows went.
export async function purgeAuthTokens(db: Database): Promise<number> {
	const deleted = await db
		.delete(authTokens)
		.where(
			or(
				lt(authTokens.consumedAt, sql`now() - ${SPENT_TOKEN_RETENTION}::interval`),
				lt(authTokens.expiresAt, sql`now() - ${SPENT_TOKEN_RETENTION}::interval`)
			)
		)
		.returning({ id: authTokens.id });
	return deleted.length;
}
