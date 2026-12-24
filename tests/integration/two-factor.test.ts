import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';

import {
	beginEnrollment,
	confirmEnrollment,
	consumeRecoveryCode,
	consumeTotpChallenge,
	disableTotp,
	isTotpEnabled,
	issueTotpChallenge,
	readTotpChallenge,
	recoveryCodesRemaining,
	regenerateRecoveryCodes,
	totpStatus,
	cancelPendingEnrollment,
	checkSignInCode,
	endTotpChallenge,
	TOTP_CHALLENGE_ATTEMPT_LIMIT,
	TOTP_FAILURE_WINDOW_MS,
	TOTP_LOCK_THRESHOLD,
	TOTP_WARN_AT
} from '../../src/lib/server/two-factor';
import { signToken } from '../../src/lib/server/crypto';
import { totpCode } from '../../src/lib/server/totp';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { seedUser } from './seed';

// crypto.ts derives its key from APP_SECRET; the secret value itself is
// irrelevant to the tests, only that it is set.
process.env.APP_SECRET = process.env.APP_SECRET || 'two-factor-test-secret';

let pool: pg.Pool;
let db: Database;
let userId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table totp_recovery_codes, user_totp, users cascade');
	const user = await seedUser(db, { email: 'tfa@example.com', displayName: 'T' });
	userId = user.id;
});

afterAll(async () => {
	await pool.end();
});

async function enroll() {
	const begin = await beginEnrollment(db, userId, 'tfa@example.com');
	if (!begin.ok) throw new Error('enrolment refused');
	const confirm = await confirmEnrollment(db, userId, totpCode(begin.secret));
	if (!confirm.ok) throw new Error('confirmation failed');
	return { secret: begin.secret, recoveryCodes: confirm.recoveryCodes };
}

describe('enrolment', () => {
	it('moves off -> pending -> on and issues recovery codes', async () => {
		expect((await totpStatus(db, userId)).status).toBe('off');

		const begin = await beginEnrollment(db, userId, 'tfa@example.com');
		expect(begin.ok).toBe(true);
		if (!begin.ok) return;
		expect(begin.otpauthUri).toContain('otpauth://totp/');
		expect((await totpStatus(db, userId)).status).toBe('pending');
		expect(await isTotpEnabled(db, userId)).toBe(false);

		expect((await confirmEnrollment(db, userId, '000000')).ok).toBe(false);

		const confirm = await confirmEnrollment(db, userId, totpCode(begin.secret));
		expect(confirm.ok).toBe(true);
		if (!confirm.ok) return;
		expect(confirm.recoveryCodes).toHaveLength(10);
		expect((await totpStatus(db, userId)).status).toBe('on');
		expect(await isTotpEnabled(db, userId)).toBe(true);
		expect(await recoveryCodesRemaining(db, userId)).toBe(10);
	});

	it('refuses to restart enrolment once two-factor is on', async () => {
		await enroll();
		expect(await beginEnrollment(db, userId, 'tfa@example.com')).toMatchObject({ ok: false });
	});

	it('confirming again does not rotate the recovery codes', async () => {
		const { secret, recoveryCodes } = await enroll();
		// A double-submit of confirm must not delete the codes the user just saw.
		const again = await confirmEnrollment(db, userId, totpCode(secret));
		expect(again.ok).toBe(false);
		expect(await consumeRecoveryCode(db, userId, recoveryCodes[0])).toBe(true);
	});
});

describe('enrolment submits at once', () => {
	it('confirms once, with the recovery codes of the one that went through', async () => {
		const begin = await beginEnrollment(db, userId, 'tfa@example.com');
		if (!begin.ok) throw new Error(begin.reason);
		const code = totpCode(begin.secret);
		const results = await Promise.all([1, 2, 3].map(() => confirmEnrollment(db, userId, code)));
		const won = results.filter((result) => result.ok);
		expect(won).toHaveLength(1);
		// A double click shows the last answer, which must not hide that it is on.
		for (const lost of results) {
			if (!lost.ok) expect(lost.reason).toContain('make new ones');
		}
		expect(await consumeRecoveryCode(db, userId, won[0].recoveryCodes[0])).toBe(true);
	});

	it('never turns two-factor off again by a setup started beside the confirmation', async () => {
		for (let i = 0; i < 10; i++) {
			await disableTotp(db, userId);
			const begin = await beginEnrollment(db, userId, 'tfa@example.com');
			if (!begin.ok) throw new Error(begin.reason);
			const [confirm, restart] = await Promise.all([
				confirmEnrollment(db, userId, totpCode(begin.secret)),
				beginEnrollment(db, userId, 'tfa@example.com')
			]);
			// Exactly one of them wins.
			expect(confirm.ok).toBe(!restart.ok);
			expect(await isTotpEnabled(db, userId)).toBe(confirm.ok);
		}
	});
});

describe('verification', () => {
	it('accepts a fresh code and rejects a wrong one', async () => {
		const { secret } = await enroll();
		// The code that confirmed enrolment is spent; sign in with the next step.
		const next = totpCode(secret, Date.now() + 30_000);
		expect(await checkSignInCode(db, userId, next)).toEqual({ status: 'right' });
		expect(await checkSignInCode(db, userId, '000000')).not.toEqual({ status: 'right' });
	});

	it('rejects a replayed code within the drift window (single use)', async () => {
		const { secret } = await enroll();
		const code = totpCode(secret, Date.now() + 30_000);
		expect(await checkSignInCode(db, userId, code)).toEqual({ status: 'right' });
		// Same code again, still inside its validity window: a replay, refused.
		expect(await checkSignInCode(db, userId, code)).not.toEqual({ status: 'right' });
	});
});

describe('recovery codes', () => {
	it('spends a code once and rejects reuse or garbage', async () => {
		const { recoveryCodes } = await enroll();
		const [first] = recoveryCodes;
		expect(await consumeRecoveryCode(db, userId, first)).toBe(true);
		expect(await consumeRecoveryCode(db, userId, first)).toBe(false);
		expect(await consumeRecoveryCode(db, userId, 'NOTACODE')).toBe(false);
		expect(await recoveryCodesRemaining(db, userId)).toBe(9);
	});

	it('regenerating invalidates the old codes', async () => {
		const { recoveryCodes } = await enroll();
		const fresh = await regenerateRecoveryCodes(db, userId);
		expect(fresh).toHaveLength(10);
		expect(await consumeRecoveryCode(db, userId, recoveryCodes[0])).toBe(false);
		expect(await consumeRecoveryCode(db, userId, fresh![0])).toBe(true);
	});
});

describe('disable', () => {
	it('removes the secret and the recovery codes', async () => {
		await enroll();
		await disableTotp(db, userId);
		expect((await totpStatus(db, userId)).status).toBe('off');
		expect(await recoveryCodesRemaining(db, userId)).toBe(0);
	});
});

describe('challenge token', () => {
	it('round-trips a fresh token and rejects tampered or expired ones', async () => {
		await enroll();
		const token = await issueTotpChallenge(db, userId);
		expect(readTotpChallenge(token)).toBe(userId);
		expect(readTotpChallenge(token + 'x')).toBeNull();
		expect(readTotpChallenge(undefined)).toBeNull();
		// A token whose expiry is already in the past, but correctly signed.
		const expired = signToken(`${userId}.${Date.now() - 1000}.nonce`);
		expect(readTotpChallenge(expired)).toBeNull();
	});

	it('is single-use: consuming spends the nonce', async () => {
		await enroll();
		const token = await issueTotpChallenge(db, userId);
		expect(await consumeTotpChallenge(db, token)).toBe(userId);
		// A second use finds the nonce already cleared.
		expect(await consumeTotpChallenge(db, token)).toBeNull();
	});

	it('a new challenge invalidates the previous one', async () => {
		await enroll();
		const first = await issueTotpChallenge(db, userId);
		const second = await issueTotpChallenge(db, userId);
		// Only the most recent challenge can still be spent.
		expect(await consumeTotpChallenge(db, first)).toBeNull();
		expect(await consumeTotpChallenge(db, second)).toBe(userId);
	});
});

describe('cancelPendingEnrollment', () => {
	it('clears a pending setup but can never strip confirmed two-factor', async () => {
		const begin = await beginEnrollment(db, userId, 'tfa@example.com');
		expect(begin.ok).toBe(true);
		expect(await cancelPendingEnrollment(db, userId)).toBe(true);
		expect((await totpStatus(db, userId)).status).toBe('off');

		// Once confirmed, the cancel path is a no-op; only the password-gated
		// disable removes live two-factor (regression: it used to call
		// disableTotp and wipe a confirmed enrolment).
		const { recoveryCodes } = await enroll();
		expect(await cancelPendingEnrollment(db, userId)).toBe(false);
		expect((await totpStatus(db, userId)).status).toBe('on');
		expect(await recoveryCodesRemaining(db, userId)).toBe(recoveryCodes.length);
	});
});

describe('sign-in code guard (#2522)', () => {
	const WRONG = '000000';
	const lockRow = async () =>
		(
			await pool.query<{
				failed_codes: number;
				locked_until: Date | null;
				failed_window_started_at: Date | null;
			}>(
				'select failed_codes, locked_until, failed_window_started_at from user_totp where user_id = $1',
				[userId]
			)
		).rows[0];
	// Misses spread over fresh challenges, as an attacker re-entering the
	// password would.
	async function miss(n: number) {
		let last;
		for (let i = 0; i < n; i++) {
			const challenge = await issueTotpChallenge(db, userId);
			last = await checkSignInCode(db, userId, WRONG, { challenge });
		}
		return last;
	}

	it('kills a challenge after its misses, so the password is needed again', async () => {
		const { secret } = await enroll();
		const challenge = await issueTotpChallenge(db, userId);
		for (let i = 1; i < TOTP_CHALLENGE_ATTEMPT_LIMIT; i++) {
			expect(await checkSignInCode(db, userId, WRONG, { challenge })).toEqual({
				status: 'wrong',
				lockedNow: false,
				warnNow: false,
				challengeSpent: false
			});
		}
		expect(await checkSignInCode(db, userId, WRONG, { challenge })).toMatchObject({
			challengeSpent: true
		});
		const next = totpCode(secret, Date.now() + 30_000);
		expect(await checkSignInCode(db, userId, next, { challenge })).toEqual({ status: 'expired' });
		// A fresh password step gets a fresh challenge; the right code is not
		// counted, and does not clear the misses before it.
		const fresh = await issueTotpChallenge(db, userId);
		expect(await checkSignInCode(db, userId, next, { challenge: fresh })).toEqual({
			status: 'right'
		});
		expect((await lockRow()).failed_codes).toBe(TOTP_CHALLENGE_ATTEMPT_LIMIT);
	});

	it('refuses a stale challenge without spending a recovery code', async () => {
		const { recoveryCodes } = await enroll();
		const stale = await issueTotpChallenge(db, userId);
		await issueTotpChallenge(db, userId);
		expect(
			await checkSignInCode(db, userId, recoveryCodes[0], { recovery: true, challenge: stale })
		).toEqual({ status: 'expired' });
		expect(await recoveryCodesRemaining(db, userId)).toBe(10);
	});

	it('locks after ten misses in a window until the window ends, and a recovery code still gets in', async () => {
		const { secret, recoveryCodes } = await enroll();
		expect(await miss(TOTP_LOCK_THRESHOLD - 1)).toMatchObject({ lockedNow: false });
		expect(await miss(1)).toMatchObject({ status: 'wrong', lockedNow: true, challengeSpent: true });
		const row = await lockRow();
		expect(row.locked_until!.getTime() - Date.now()).toBeGreaterThan(
			TOTP_FAILURE_WINDOW_MS - 60_000
		);

		// Locked: even a right code is not tried, at the code prompt or the link step.
		const right = totpCode(secret, Date.now() + 30_000);
		const challenge = await issueTotpChallenge(db, userId);
		expect(await checkSignInCode(db, userId, right, { challenge })).toMatchObject({
			status: 'locked'
		});
		expect(await checkSignInCode(db, userId, right)).toMatchObject({ status: 'locked' });

		// The owner's recovery code gets in through the lock, which stays.
		const again = await issueTotpChallenge(db, userId);
		expect(
			await checkSignInCode(db, userId, recoveryCodes[0], { recovery: true, challenge: again })
		).toEqual({ status: 'right' });
		expect(await lockRow()).toEqual(row);
	});

	it('counts wrong recovery codes during a lock only against the challenge', async () => {
		await enroll();
		await miss(TOTP_LOCK_THRESHOLD);
		const locked = await lockRow();
		const challenge = await issueTotpChallenge(db, userId);
		for (let i = 1; i < TOTP_CHALLENGE_ATTEMPT_LIMIT; i++) {
			expect(
				await checkSignInCode(db, userId, 'AAAAA-AAAAA', { recovery: true, challenge })
			).toEqual({ status: 'wrong', lockedNow: false, warnNow: false, challengeSpent: false });
		}
		expect(await checkSignInCode(db, userId, 'AAAAA-AAAAA', { recovery: true, challenge })).toEqual(
			{ status: 'wrong', lockedNow: false, warnNow: false, challengeSpent: true }
		);
		expect(await lockRow()).toEqual(locked);
	});

	it('a password reset kills the live challenge but leaves the window and lock', async () => {
		const { recoveryCodes } = await enroll();
		await miss(TOTP_LOCK_THRESHOLD);
		const locked = await lockRow();
		const live = await issueTotpChallenge(db, userId);
		await endTotpChallenge(db, userId);
		// A recovery code is still tried during a lock, so it shows the challenge is gone.
		expect(
			await checkSignInCode(db, userId, recoveryCodes[0], { recovery: true, challenge: live })
		).toEqual({ status: 'expired' });
		expect(await lockRow()).toEqual(locked);
	});

	it('retries the count when the lock runs out mid-check', async () => {
		const { secret } = await enroll();
		const challenge = await issueTotpChallenge(db, userId);
		await pool.query(`update user_totp set locked_until = now() + interval '1 hour'`);
		// The first update sees the lock; the lock runs out just before the read after it.
		const expiring = new Proxy(db, {
			get(target, prop, receiver) {
				if (prop !== 'select') return Reflect.get(target, prop, receiver);
				return (...cols: Parameters<Database['select']>) => ({
					from: (...from: Parameters<ReturnType<Database['select']>['from']>) => ({
						where: async (...where: unknown[]) => {
							await pool.query(`update user_totp set locked_until = now() - interval '1 second'`);
							return (target.select(...cols).from(...from).where as (...w: unknown[]) => unknown)(
								...where
							);
						}
					})
				});
			}
		});
		expect(
			await checkSignInCode(expiring, userId, totpCode(secret, Date.now() + 30_000), { challenge })
		).toEqual({ status: 'right' });
	});

	it('warns once at the fifth miss in a window, and again in the next window', async () => {
		await enroll();
		const warnedAt = async () => {
			const at: number[] = [];
			for (let i = 1; i <= TOTP_LOCK_THRESHOLD; i++) {
				const result = await miss(1);
				if (result?.status === 'wrong' && result.warnNow) at.push(i);
			}
			return at;
		};
		expect(await warnedAt()).toEqual([TOTP_WARN_AT]);
		// The window ends (and its lock with it); the next one warns again.
		await pool.query(
			`update user_totp set failed_window_started_at = now() - interval '25 hours', locked_until = now() - interval '1 hour'`
		);
		expect(await warnedAt()).toEqual([TOTP_WARN_AT]);
	});

	it('locks a full day from the tenth miss, so a window boundary allows no second run', async () => {
		await enroll();
		await miss(1);
		// The other nine come just before the window would end.
		await pool.query(
			`update user_totp set failed_window_started_at = now() - interval '23 hours 59 minutes'`
		);
		expect(await miss(TOTP_LOCK_THRESHOLD - 1)).toMatchObject({ lockedNow: true });
		const row = await lockRow();
		expect(row.locked_until!.getTime() - Date.now()).toBeGreaterThan(
			TOTP_FAILURE_WINDOW_MS - 60_000
		);
		// Past the old window's end, codes are still refused.
		expect(await miss(1)).toMatchObject({ status: 'locked' });
	});

	it('warns at the first miss past five when none landed on five', async () => {
		await enroll();
		await miss(TOTP_WARN_AT - 1);
		// A right code's claim in flight held the fifth place, so this miss is the sixth.
		await pool.query('update user_totp set failed_codes = failed_codes + 1');
		expect(await miss(1)).toMatchObject({ warnNow: true });
		expect(await miss(1)).toMatchObject({ warnNow: false });
	});

	it('refuses a replayed right code without counting it as a miss', async () => {
		const { secret } = await enroll();
		const code = totpCode(secret, Date.now() + 30_000);
		const first = await issueTotpChallenge(db, userId);
		expect(await checkSignInCode(db, userId, code, { challenge: first })).toEqual({
			status: 'right'
		});
		const again = await issueTotpChallenge(db, userId);
		expect(await checkSignInCode(db, userId, code, { challenge: again })).toEqual({
			status: 'wrong',
			lockedNow: false,
			warnNow: false,
			challengeSpent: false
		});
		expect((await lockRow()).failed_codes).toBe(0);
	});

	it('spends the challenge when a replay is its last miss', async () => {
		const { secret } = await enroll();
		const code = totpCode(secret, Date.now() + 30_000);
		expect(
			await checkSignInCode(db, userId, code, { challenge: await issueTotpChallenge(db, userId) })
		).toEqual({ status: 'right' });
		const challenge = await issueTotpChallenge(db, userId);
		for (let i = 1; i < TOTP_CHALLENGE_ATTEMPT_LIMIT; i++) {
			await checkSignInCode(db, userId, WRONG, { challenge });
		}
		expect(await checkSignInCode(db, userId, code, { challenge })).toEqual({
			status: 'wrong',
			lockedNow: false,
			warnNow: false,
			challengeSpent: true
		});
		expect(await checkSignInCode(db, userId, WRONG, { challenge })).toEqual({ status: 'expired' });
	});

	it('a replay on the tenth claim neither locks nor warns', async () => {
		const { secret } = await enroll();
		const code = totpCode(secret, Date.now() + 30_000);
		expect(
			await checkSignInCode(db, userId, code, { challenge: await issueTotpChallenge(db, userId) })
		).toEqual({ status: 'right' });
		await miss(TOTP_LOCK_THRESHOLD - 1);
		expect(
			await checkSignInCode(db, userId, code, { challenge: await issueTotpChallenge(db, userId) })
		).toMatchObject({ status: 'wrong', lockedNow: false, warnNow: false });
		const row = await lockRow();
		expect(row.failed_codes).toBe(TOTP_LOCK_THRESHOLD - 1);
		expect(row.locked_until).toBeNull();
		// The next real miss is the tenth, and locks.
		expect(await miss(1)).toMatchObject({ lockedNow: true });
	});

	it('a right code mid-window keeps the count, so it buys no fresh guesses', async () => {
		const { secret } = await enroll();
		await miss(TOTP_WARN_AT - 1);
		const before = await lockRow();
		const challenge = await issueTotpChallenge(db, userId);
		expect(
			await checkSignInCode(db, userId, totpCode(secret, Date.now() + 30_000), { challenge })
		).toEqual({ status: 'right' });
		expect(await lockRow()).toEqual(before);
		expect(await miss(1)).toMatchObject({ warnNow: true });
		expect(await miss(TOTP_LOCK_THRESHOLD - TOTP_WARN_AT)).toMatchObject({ lockedNow: true });
	});

	it('starts a new window at 1 once the last one is more than a day old', async () => {
		await enroll();
		await miss(TOTP_LOCK_THRESHOLD - 1);
		await pool.query(`update user_totp set failed_window_started_at = now() - interval '25 hours'`);
		expect(await miss(1)).toMatchObject({ lockedNow: false });
		const row = await lockRow();
		expect(row.failed_codes).toBe(1);
		expect(Date.now() - row.failed_window_started_at!.getTime()).toBeLessThan(60_000);
	});
});
