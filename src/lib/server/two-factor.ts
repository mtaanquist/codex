import { randomBytes } from 'node:crypto';
import { and, eq, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { Database } from './auth';
import { totpRecoveryCodes, userTotp } from './db/schema';
import { decryptSecret, encryptSecret, signToken, verifyToken } from './crypto';
import {
	generateRecoveryCodes,
	generateSecret,
	hashRecoveryCode,
	matchTotpStep,
	otpauthUri
} from './totp';

// Database-facing two-factor logic: enrolment, verification, recovery codes,
// and the short-lived challenge that carries a half-finished sign-in (password
// accepted, code still owed) between the login form and the code prompt.

const ISSUER = 'Codex';
const CHALLENGE_TTL_MS = 10 * 60 * 1000;

export const TOTP_CHALLENGE_COOKIE = 'totp_challenge';

// Code attempts per account (keyed totp:<user id>), so the six-digit space
// cannot be brute forced: a handful of tries per window makes guessing
// infeasible. Shared by every place a sign-in asks for the code.
export const TOTP_CODE_LIMIT = 10;
export const TOTP_CODE_WINDOW_MS = 5 * 60 * 1000;
// Codes per address at the code prompt, so one host cannot spread guesses
// over many accounts.
export const TOTP_IP_LIMIT = 30;

// The persistent guard (#2522), on the user_totp row so restarts do not reset
// it. Wrong codes a challenge takes before it dies (the password is asked
// again), and wrong codes in a row that lock code entry. Each lock lasts twice
// the one before, from TOTP_LOCK_BASE_MS up to TOTP_LOCK_MAX_MS, until a right
// code or a password reset clears the count.
export const TOTP_CHALLENGE_ATTEMPT_LIMIT = 5;
export const TOTP_LOCK_THRESHOLD = 10;
// Misses in one stretch at which the owner is warned, so slow guessing that
// never reaches a lock (it is forgotten after a quiet day) is not silent.
export const TOTP_WARN_AT = 5;
const TOTP_LOCK_BASE_MS = 15 * 60 * 1000;
const TOTP_LOCK_MAX_MS = 24 * 60 * 60 * 1000;
// Misses short of a lock are forgotten once the last one is older than
// TOTP_FAILURE_MEMORY_MS, so an owner's old typos do not add up to a lock.
// Once a lock has happened, the count and its escalation stay until
// TOTP_LOCKED_MEMORY_MS passes with no miss, so waiting out the longest lock
// does not buy a fresh run of guesses.
export const TOTP_FAILURE_MEMORY_MS = 24 * 60 * 60 * 1000;
export const TOTP_LOCKED_MEMORY_MS = 7 * 24 * 60 * 60 * 1000;

export type TotpStatus = 'off' | 'pending' | 'on';

export async function totpStatus(
	db: Database,
	userId: string
): Promise<{ status: TotpStatus; confirmedAt: Date | null }> {
	const [row] = await db
		.select({ confirmedAt: userTotp.confirmedAt })
		.from(userTotp)
		.where(eq(userTotp.userId, userId));
	if (!row) return { status: 'off', confirmedAt: null };
	return { status: row.confirmedAt ? 'on' : 'pending', confirmedAt: row.confirmedAt };
}

export async function isTotpEnabled(db: Database, userId: string): Promise<boolean> {
	const [row] = await db
		.select({ userId: userTotp.userId })
		.from(userTotp)
		.where(and(eq(userTotp.userId, userId), isNotNull(userTotp.confirmedAt)));
	return Boolean(row);
}

// Starts (or restarts) enrolment: stores a fresh encrypted secret, unconfirmed,
// and returns it with the otpauth URI for the QR code. Refused if two-factor is
// already on, so an active secret is never silently replaced.
export async function beginEnrollment(
	db: Database,
	userId: string,
	accountEmail: string
): Promise<{ ok: true; secret: string; otpauthUri: string } | { ok: false; reason: string }> {
	if (await isTotpEnabled(db, userId)) {
		return { ok: false, reason: 'Two-factor authentication is already on.' };
	}
	const secret = generateSecret();
	const encrypted = encryptSecret(secret);
	await db
		.insert(userTotp)
		.values({ userId, secret: encrypted })
		.onConflictDoUpdate({
			target: userTotp.userId,
			set: { secret: encrypted, confirmedAt: null, lastUsedAt: null, createdAt: sql`now()` }
		});
	return { ok: true, secret, otpauthUri: otpauthUri(secret, accountEmail, ISSUER) };
}

// The in-progress enrolment's secret and otpauth URI, so the setup screen can
// redraw the QR while confirmation is still pending. Null once confirmed or if
// setup never started.
export async function pendingEnrollment(
	db: Database,
	userId: string,
	accountEmail: string
): Promise<{ secret: string; otpauthUri: string } | null> {
	const [row] = await db
		.select()
		.from(userTotp)
		.where(and(eq(userTotp.userId, userId), isNull(userTotp.confirmedAt)));
	if (!row) return null;
	const secret = decryptSecret(row.secret);
	return { secret, otpauthUri: otpauthUri(secret, accountEmail, ISSUER) };
}

// Confirms enrolment with a code from the app, turning two-factor on and
// issuing the recovery codes (returned once, in the clear, to show the user).
// One-shot: it only acts on an unconfirmed row, so a double-submit cannot
// rotate the recovery codes out from under a user who copied the first set.
export async function confirmEnrollment(
	db: Database,
	userId: string,
	code: string
): Promise<{ ok: true; recoveryCodes: string[] } | { ok: false; reason: string }> {
	const [row] = await db
		.select()
		.from(userTotp)
		.where(and(eq(userTotp.userId, userId), isNull(userTotp.confirmedAt)));
	if (!row) return { ok: false, reason: 'Start setup again.' };
	const step = matchTotpStep(decryptSecret(row.secret), code);
	if (step === null) {
		return { ok: false, reason: 'That code is not right. Check your app and try again.' };
	}
	const recoveryCodes = generateRecoveryCodes();
	await db.transaction(async (tx) => {
		// The confirming code's step is recorded so it cannot be replayed at the
		// next sign-in.
		await tx
			.update(userTotp)
			.set({ confirmedAt: sql`now()`, lastUsedAt: sql`now()`, lastUsedStep: step })
			.where(eq(userTotp.userId, userId));
		await tx.delete(totpRecoveryCodes).where(eq(totpRecoveryCodes.userId, userId));
		await tx
			.insert(totpRecoveryCodes)
			.values(recoveryCodes.map((c) => ({ userId, codeHash: hashRecoveryCode(c) })));
	});
	return { ok: true, recoveryCodes };
}

// Verifies a code against the confirmed secret (sign-in challenge). Single-use:
// the matched step must be higher than the last one accepted, and the gate is
// the UPDATE's WHERE so two parallel sign-ins cannot both spend the same code.
export async function verifyUserTotp(db: Database, userId: string, code: string): Promise<boolean> {
	const [row] = await db
		.select()
		.from(userTotp)
		.where(and(eq(userTotp.userId, userId), isNotNull(userTotp.confirmedAt)));
	if (!row) return false;
	const step = matchTotpStep(decryptSecret(row.secret), code);
	if (step === null) return false;
	const [updated] = await db
		.update(userTotp)
		.set({ lastUsedAt: sql`now()`, lastUsedStep: step })
		.where(
			and(
				eq(userTotp.userId, userId),
				or(isNull(userTotp.lastUsedStep), lt(userTotp.lastUsedStep, step))
			)
		)
		.returning({ userId: userTotp.userId });
	return Boolean(updated);
}

// Spends a recovery code if it matches an unused one. The update's WHERE does
// the matching atomically, so the same code cannot be used twice.
export async function consumeRecoveryCode(
	db: Database,
	userId: string,
	code: string
): Promise<boolean> {
	const [row] = await db
		.update(totpRecoveryCodes)
		.set({ usedAt: sql`now()` })
		.where(
			and(
				eq(totpRecoveryCodes.userId, userId),
				eq(totpRecoveryCodes.codeHash, hashRecoveryCode(code)),
				isNull(totpRecoveryCodes.usedAt)
			)
		)
		.returning({ id: totpRecoveryCodes.id });
	return Boolean(row);
}

export async function recoveryCodesRemaining(db: Database, userId: string): Promise<number> {
	const [row] = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(totpRecoveryCodes)
		.where(and(eq(totpRecoveryCodes.userId, userId), isNull(totpRecoveryCodes.usedAt)));
	return row?.n ?? 0;
}

// Replaces every recovery code with a fresh set, invalidating the old ones.
export async function regenerateRecoveryCodes(
	db: Database,
	userId: string
): Promise<string[] | null> {
	if (!(await isTotpEnabled(db, userId))) return null;
	const recoveryCodes = generateRecoveryCodes();
	await db.transaction(async (tx) => {
		await tx.delete(totpRecoveryCodes).where(eq(totpRecoveryCodes.userId, userId));
		await tx
			.insert(totpRecoveryCodes)
			.values(recoveryCodes.map((c) => ({ userId, codeHash: hashRecoveryCode(c) })));
	});
	return recoveryCodes;
}

// Abandons an UNCONFIRMED enrolment only: the scope on confirmed_at is the
// server-side guard, so this can never strip live two-factor (that path is
// disableTotp, behind a password re-check). Returns whether a pending row
// was actually cleared.
export async function cancelPendingEnrollment(db: Database, userId: string): Promise<boolean> {
	const cleared = await db
		.delete(userTotp)
		.where(and(eq(userTotp.userId, userId), isNull(userTotp.confirmedAt)))
		.returning({ userId: userTotp.userId });
	return cleared.length > 0;
}

export async function disableTotp(db: Database, userId: string): Promise<void> {
	await db.transaction(async (tx) => {
		await tx.delete(totpRecoveryCodes).where(eq(totpRecoveryCodes.userId, userId));
		await tx.delete(userTotp).where(eq(userTotp.userId, userId));
	});
}

// A signed, ten-minute token standing in for "this user cleared the password
// step and still owes a code". It carries the user id, an expiry, and a random
// nonce stored server-side; the signature stops forgery, and the nonce makes
// the challenge single-use: a new password step overwrites it (killing any
// earlier challenge) and accepting a code clears it (so a captured cookie
// cannot be replayed).
export async function issueTotpChallenge(db: Database, userId: string): Promise<string> {
	const nonce = randomBytes(18).toString('base64url');
	await db
		.update(userTotp)
		.set({ challenge: nonce, challengeFailures: 0 })
		.where(eq(userTotp.userId, userId));
	return signToken(`${userId}.${Date.now() + CHALLENGE_TTL_MS}.${nonce}`);
}

function parseTotpChallenge(token: string | undefined): { userId: string; nonce: string } | null {
	if (!token) return null;
	const payload = verifyToken(token);
	if (!payload) return null;
	const parts = payload.split('.');
	if (parts.length !== 3) return null;
	const [userId, expiresAt, nonce] = parts;
	if (!userId || !nonce) return null;
	if (!Number.isFinite(Number(expiresAt)) || Date.now() > Number(expiresAt)) return null;
	return { userId, nonce };
}

// The unprivileged check the code-prompt page uses to decide whether to render:
// signature and expiry only, no database round-trip and no consumption.
export function readTotpChallenge(token: string | undefined): string | null {
	return parseTotpChallenge(token)?.userId ?? null;
}

// Spends the challenge once a code has been accepted: the nonce must still match
// the one stored for the user, and it is cleared in the same statement so the
// cookie cannot be used a second time. Returns the user id, or null if the
// challenge was already spent or superseded by a newer one.
export async function consumeTotpChallenge(
	db: Database,
	token: string | undefined
): Promise<string | null> {
	const parsed = parseTotpChallenge(token);
	if (!parsed) return null;
	const [row] = await db
		.update(userTotp)
		.set({ challenge: null })
		.where(and(eq(userTotp.userId, parsed.userId), eq(userTotp.challenge, parsed.nonce)))
		.returning({ userId: userTotp.userId });
	return row?.userId ?? null;
}

export const TOTP_LOCKED_MESSAGE =
	'Too many wrong codes. Code entry is paused for this account; try again later, use a recovery code, or reset your password.';
// For the miss that sets the lock, which also spends the challenge.
export const TOTP_LOCKED_NOW_MESSAGE =
	'Too many wrong codes. Code entry is paused for this account. Sign in again with your password and use a recovery code, try again later, or reset your password.';

// Whether code entry is locked now. The code prompt asks first, so a code
// refused for the lock does not spend the account's in-memory budget.
export async function isTotpLocked(db: Database, userId: string): Promise<boolean> {
	const [row] = await db
		.select({ userId: userTotp.userId })
		.from(userTotp)
		.where(and(eq(userTotp.userId, userId), sql`${userTotp.lockedUntil} > now()`));
	return Boolean(row);
}

export type SignInCodeResult =
	| { status: 'right' }
	// lockedNow: this miss locked code entry (tell the owner). warnNow: this
	// miss reached TOTP_WARN_AT (warn the owner). challengeSpent: the challenge
	// took its last miss, so the password must be entered again.
	| { status: 'wrong'; lockedNow: boolean; warnNow: boolean; challengeSpent: boolean }
	| { status: 'locked'; until: Date }
	// The challenge cookie is invalid, spent, superseded or out of misses.
	| { status: 'expired' };

// Checks a code at sign-in under the persistent guard, for every sign-in that
// asks for one (the code prompt and the provider link confirm step). The miss
// is counted before the code is checked, in one conditional update, so
// parallel posts cannot get past the caps; a right code clears the count. With
// a challenge token the miss also counts against that challenge. Old misses
// are forgotten (see TOTP_FAILURE_MEMORY_MS). A recovery
// code is still tried while locked: it cannot be guessed, and it lets the
// owner in while someone holding the password keeps the account locked.
export async function checkSignInCode(
	db: Database,
	userId: string,
	code: string,
	opts: { recovery?: boolean; challenge?: string | undefined } = {}
): Promise<SignInCodeResult> {
	let nonce: string | undefined;
	if ('challenge' in opts) {
		const parsed = parseTotpChallenge(opts.challenge);
		if (!parsed || parsed.userId !== userId) return { status: 'expired' };
		nonce = parsed.nonce;
	}
	const threshold = sql.raw(String(TOTP_LOCK_THRESHOLD));
	const ago = (ms: number) => sql`now() - ${sql.raw(`interval '${ms} milliseconds'`)}`;
	const failed = sql`(case
		when ${userTotp.lastFailedAt} < ${ago(TOTP_LOCKED_MEMORY_MS)} then 0
		when ${userTotp.failedCodes} < ${threshold}
			and ${userTotp.lastFailedAt} < ${ago(TOTP_FAILURE_MEMORY_MS)} then 0
		else ${userTotp.failedCodes} end + 1)`;
	const mine = and(
		eq(userTotp.userId, userId),
		isNotNull(userTotp.confirmedAt),
		nonce ? eq(userTotp.challenge, nonce) : undefined,
		nonce ? lt(userTotp.challengeFailures, TOTP_CHALLENGE_ATTEMPT_LIMIT) : undefined
	);
	const counts = {
		failedCodes: userTotp.failedCodes,
		challengeFailures: userTotp.challengeFailures
	};
	const claim = () =>
		db
			.update(userTotp)
			.set({
				failedCodes: failed,
				lastFailedAt: sql`now()`,
				challengeFailures: nonce ? sql`${userTotp.challengeFailures} + 1` : undefined,
				lockedUntil: sql`case when ${failed} % ${threshold} = 0
				then now() + least(
					${sql.raw(String(TOTP_LOCK_BASE_MS))} * power(2, least(${failed} / ${threshold} - 1, 10)),
					${sql.raw(String(TOTP_LOCK_MAX_MS))}
				) * interval '1 millisecond'
				else ${userTotp.lockedUntil} end`
			})
			.where(and(mine, or(isNull(userTotp.lockedUntil), lte(userTotp.lockedUntil, sql`now()`))))
			.returning(counts);
	let [claimed] = await claim();
	let duringLock = false;
	if (!claimed && opts.recovery) {
		// Locked: a recovery miss counts only against the challenge, so it can
		// neither stretch the lock nor mail the owner again.
		[claimed] = await db
			.update(userTotp)
			.set({ challengeFailures: sql`${userTotp.challengeFailures} + 1` })
			.where(and(mine, sql`${userTotp.lockedUntil} > now()`))
			.returning(counts);
		duringLock = Boolean(claimed);
		// The lock ran out between the two updates.
		if (!claimed) [claimed] = await claim();
	}
	if (!claimed && !opts.recovery) {
		const [row] = await db
			.select({ lockedUntil: userTotp.lockedUntil })
			.from(userTotp)
			.where(eq(userTotp.userId, userId));
		if (row?.lockedUntil && row.lockedUntil > new Date()) {
			return { status: 'locked', until: row.lockedUntil };
		}
		// The lock ran out between the update and this read.
		if (row?.lockedUntil) [claimed] = await claim();
	}
	if (!claimed) {
		return nonce
			? { status: 'expired' }
			: { status: 'wrong', lockedNow: false, warnNow: false, challengeSpent: false };
	}

	const ok = opts.recovery
		? await consumeRecoveryCode(db, userId, code)
		: await verifyUserTotp(db, userId, code);
	if (ok) {
		await db
			.update(userTotp)
			.set({ failedCodes: 0, lockedUntil: null })
			.where(eq(userTotp.userId, userId));
		return { status: 'right' };
	}
	const lockedNow = !duringLock && claimed.failedCodes % TOTP_LOCK_THRESHOLD === 0;
	const challengeSpent =
		Boolean(nonce) && (lockedNow || claimed.challengeFailures >= TOTP_CHALLENGE_ATTEMPT_LIMIT);
	if (challengeSpent) {
		await db
			.update(userTotp)
			.set({ challenge: null })
			.where(and(eq(userTotp.userId, userId), eq(userTotp.challenge, nonce!)));
	}
	const warnNow = !duringLock && claimed.failedCodes === TOTP_WARN_AT;
	return { status: 'wrong', lockedNow, warnNow, challengeSpent };
}

// A password reset is the owner taking the account back, so it lifts any
// code lock and kills the live challenge. An account that has been locked
// keeps the escalation: the next miss locks again, for longer, so someone who
// also holds the mailbox gets one guess per reset, not a fresh run of them.
// Fewer misses than that are forgotten, so an owner's old typo costs nothing.
export async function clearTotpLock(db: Database, userId: string): Promise<void> {
	const threshold = sql.raw(String(TOTP_LOCK_THRESHOLD));
	await db
		.update(userTotp)
		.set({
			failedCodes: sql`case when ${userTotp.failedCodes} >= ${threshold}
				then (${userTotp.failedCodes} / ${threshold} + 1) * ${threshold} - 1 else 0 end`,
			lockedUntil: null,
			challenge: null,
			challengeFailures: 0
		})
		.where(eq(userTotp.userId, userId));
}
