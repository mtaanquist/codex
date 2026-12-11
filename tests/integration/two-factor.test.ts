import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { users } from '../../src/lib/server/db/schema';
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
	verifyUserTotp,
	cancelPendingEnrollment,
	checkSignInCode,
	clearTotpLock,
	TOTP_CHALLENGE_ATTEMPT_LIMIT,
	TOTP_LOCK_THRESHOLD,
	TOTP_WARN_AT
} from '../../src/lib/server/two-factor';
import { signToken } from '../../src/lib/server/crypto';
import { totpCode } from '../../src/lib/server/totp';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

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
	const [user] = await db
		.insert(users)
		.values({ email: 'tfa@example.com', displayName: 'T', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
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

describe('verification', () => {
	it('accepts a fresh code and rejects a wrong one', async () => {
		const { secret } = await enroll();
		// The code that confirmed enrolment is spent; sign in with the next step.
		const next = totpCode(secret, Date.now() + 30_000);
		expect(await verifyUserTotp(db, userId, next)).toBe(true);
		expect(await verifyUserTotp(db, userId, '000000')).toBe(false);
	});

	it('rejects a replayed code within the drift window (single use)', async () => {
		const { secret } = await enroll();
		const code = totpCode(secret, Date.now() + 30_000);
		expect(await verifyUserTotp(db, userId, code)).toBe(true);
		// Same code again, still inside its validity window: a replay, refused.
		expect(await verifyUserTotp(db, userId, code)).toBe(false);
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
			await pool.query<{ failed_codes: number; locked_until: Date | null }>(
				'select failed_codes, locked_until from user_totp where user_id = $1',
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
		// A fresh password step gets a fresh challenge, and a right code clears the count.
		const fresh = await issueTotpChallenge(db, userId);
		expect(await checkSignInCode(db, userId, next, { challenge: fresh })).toEqual({
			status: 'right'
		});
		expect((await lockRow()).failed_codes).toBe(0);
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

	it('locks code entry across challenges, longer each time, and a recovery code still works', async () => {
		const { secret, recoveryCodes } = await enroll();
		expect(await miss(TOTP_LOCK_THRESHOLD - 1)).toMatchObject({ lockedNow: false });
		expect(await miss(1)).toMatchObject({ status: 'wrong', lockedNow: true, challengeSpent: true });
		const firstLock = (await lockRow()).locked_until!.getTime() - Date.now();
		expect(firstLock).toBeGreaterThan(14 * 60_000);

		// Locked: even a right code is not tried, at the code prompt or the link step.
		const right = totpCode(secret, Date.now() + 30_000);
		const challenge = await issueTotpChallenge(db, userId);
		expect(await checkSignInCode(db, userId, right, { challenge })).toMatchObject({
			status: 'locked'
		});
		expect(await checkSignInCode(db, userId, right)).toMatchObject({ status: 'locked' });

		// The lock runs out; the next run of misses locks for longer.
		await pool.query(`update user_totp set locked_until = now() - interval '1 second'`);
		await miss(TOTP_LOCK_THRESHOLD);
		expect((await lockRow()).locked_until!.getTime() - Date.now()).toBeGreaterThan(firstLock * 1.9);

		// The owner's recovery code gets in through the lock and clears it.
		const again = await issueTotpChallenge(db, userId);
		expect(
			await checkSignInCode(db, userId, recoveryCodes[0], { recovery: true, challenge: again })
		).toEqual({ status: 'right' });
		expect(await lockRow()).toEqual({ failed_codes: 0, locked_until: null });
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

	it('a password reset lifts the lock and kills the live challenge, but keeps the escalation', async () => {
		const { secret } = await enroll();
		await miss(TOTP_LOCK_THRESHOLD);
		const firstLock = (await lockRow()).locked_until!.getTime() - Date.now();
		const live = await issueTotpChallenge(db, userId);
		await clearTotpLock(db, userId);
		expect(await checkSignInCode(db, userId, '000000', { challenge: live })).toEqual({
			status: 'expired'
		});
		// One guess per reset: the first miss locks again, for longer.
		expect(await miss(1)).toMatchObject({ status: 'wrong', lockedNow: true });
		expect((await lockRow()).locked_until!.getTime() - Date.now()).toBeGreaterThan(firstLock * 1.9);
		await clearTotpLock(db, userId);
		const challenge = await issueTotpChallenge(db, userId);
		expect(
			await checkSignInCode(db, userId, totpCode(secret, Date.now() + 30_000), { challenge })
		).toEqual({ status: 'right' });
		expect((await lockRow()).failed_codes).toBe(0);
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

	it('warns once a stretch reaches five misses, not again in the same stretch', async () => {
		await enroll();
		const warned: boolean[] = [];
		for (let i = 0; i < 2 * TOTP_LOCK_THRESHOLD; i++) {
			const result = await miss(1);
			if (result?.status === 'wrong') warned.push(result.warnNow);
			// Lift each lock so the stretch can go on.
			await pool.query('update user_totp set locked_until = null');
		}
		expect(warned.flatMap((w, i) => (w ? [i + 1] : []))).toEqual([TOTP_WARN_AT]);
		// A new stretch after a quiet spell warns again.
		await pool.query(`update user_totp set last_failed_at = now() - interval '8 days'`);
		for (let i = 1; i < TOTP_WARN_AT; i++) await miss(1);
		expect(await miss(1)).toMatchObject({ warnNow: true });
	});

	it('forgets misses short of a lock once the last one is a day old', async () => {
		await enroll();
		await miss(TOTP_LOCK_THRESHOLD - 1);
		// A miss 23 hours after the last one still counts, and locks.
		await pool.query(`update user_totp set last_failed_at = now() - interval '23 hours'`);
		expect(await miss(1)).toMatchObject({ lockedNow: true });
		await pool.query(
			`update user_totp set failed_codes = 3, locked_until = null, last_failed_at = now() - interval '25 hours'`
		);
		expect(await miss(1)).toMatchObject({ lockedNow: false });
		expect((await lockRow()).failed_codes).toBe(1);
	});

	it('keeps the escalation after a lock until a quiet week', async () => {
		await enroll();
		await miss(TOTP_LOCK_THRESHOLD);
		const firstLock = (await lockRow()).locked_until!.getTime() - Date.now();
		// Waiting out the lock and a day more does not buy a fresh run.
		await pool.query(
			`update user_totp set locked_until = null, last_failed_at = now() - interval '25 hours'`
		);
		await miss(TOTP_LOCK_THRESHOLD - 1);
		expect((await lockRow()).failed_codes).toBe(2 * TOTP_LOCK_THRESHOLD - 1);
		expect(await miss(1)).toMatchObject({ lockedNow: true });
		expect((await lockRow()).locked_until!.getTime() - Date.now()).toBeGreaterThan(firstLock * 1.9);
		// Seven quiet days forget it.
		await pool.query(
			`update user_totp set locked_until = null, last_failed_at = now() - interval '7 days 1 hour'`
		);
		await miss(1);
		expect((await lockRow()).failed_codes).toBe(1);
	});

	it('a reset forgets misses short of a lock', async () => {
		await enroll();
		await miss(TOTP_LOCK_THRESHOLD - 1);
		await clearTotpLock(db, userId);
		expect((await lockRow()).failed_codes).toBe(0);
		expect(await miss(1)).toMatchObject({ lockedNow: false });
	});
});
