import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, eq, isNull } from 'drizzle-orm';
import pg from 'pg';
import { MIN_PASSWORD } from '../../src/lib/password';
import * as schema from '../../src/lib/server/db/schema';
import { sessions, users } from '../../src/lib/server/db/schema';
import { requestPasswordReset, resetPassword } from '../../src/lib/server/password-reset';
import { requestSignInLink } from '../../src/lib/server/sign-in-link';
import {
	confirmEmailChange,
	requestEmailChange,
	startEmailChange
} from '../../src/lib/server/account';
import { armToken, issueToken, peekToken } from '../../src/lib/server/tokens';
import { sentToken } from './token-helpers';
import { hashPassword as hashFor, verifyPassword } from '../../src/lib/server/password';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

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
	await pool.query('truncate table sessions, auth_tokens, users cascade');
	const [user] = await db
		.insert(users)
		.values({
			email: 'reset@example.com',
			displayName: 'Reset',
			passwordHash: 'old-hash',
			role: 'user',
			emailVerifiedAt: new Date(),
			approvedAt: new Date()
		})
		.returning({ id: users.id });
	userId = user.id;
});

afterAll(async () => {
	await pool.end();
});

// Requests a reset and arms its token the way the email worker does, returning
// the raw value the emailed link would carry.
async function sentReset(): Promise<string> {
	const tokenId = await requestPasswordReset(db, 'reset@example.com');
	return sentToken(db, tokenId!);
}

describe('requestPasswordReset', () => {
	// Confirming an email change locks the account and then ends its links. A
	// request that locks them the other way round deadlocks with it.
	it.each([
		['password_reset', requestPasswordReset],
		['sign_in', requestSignInLink]
	] as const)('locks the account before its %s links', async (kind, request) => {
		await request(db, 'reset@example.com');
		const other = await pool.connect();
		try {
			await other.query('begin');
			await other.query('select 1 from users where id = $1 for update', [userId]);
			const waiting = request(db, 'reset@example.com');
			await vi.waitFor(async () => {
				const { rowCount } = await pool.query(
					'select 1 from pg_stat_activity where $1::int = any(pg_blocking_pids(pid))',
					[(other as unknown as { processID: number }).processID]
				);
				expect(rowCount).toBe(1);
			}, 5000);
			// Refused at once when the waiting request already holds the link's row.
			await other.query('select 1 from auth_tokens where kind = $1 for update nowait', [kind]);
			await other.query('commit');
			expect(await waiting).toBeTruthy();
		} finally {
			other.release(true);
		}
	});

	it('reserves a token for a known address, regardless of case or padding', async () => {
		const tokenId = await requestPasswordReset(db, '  Reset@Example.com ');
		expect(tokenId).toBeTruthy();
		// The reserved row matches no link until the worker arms it.
		expect(await armToken(db, tokenId!)).toMatchObject({ ok: true, kind: 'password_reset' });
	});

	it('returns null for an unknown address without leaking', async () => {
		expect(await requestPasswordReset(db, 'nobody@example.com')).toBeNull();
	});

	it('revokes an earlier reset link when a new one is requested', async () => {
		const first = await sentReset();
		const second = await sentReset();
		// Only the most recent link is live.
		expect(await peekToken(db, 'password_reset', first)).toBeNull();
		expect(await peekToken(db, 'password_reset', second)).toBe(userId);
	});
});

describe('resetPassword', () => {
	it('kills the live two-factor challenge but leaves the miss window and lock', async () => {
		await pool.query(
			`insert into user_totp (user_id, secret, confirmed_at, challenge, challenge_failures, failed_codes, failed_window_started_at, locked_until)
			 values ($1, 'x', now(), 'nonce', 2, 10, now() - interval '1 hour', now() + interval '23 hours')`,
			[userId]
		);
		const before = (
			await pool.query('select failed_codes, failed_window_started_at, locked_until from user_totp')
		).rows;
		expect((await resetPassword(db, await sentReset(), 'brand-new-password')).ok).toBe(true);
		const { rows } = await pool.query(
			'select challenge, challenge_failures, failed_codes, failed_window_started_at, locked_until from user_totp'
		);
		// A reset buys no fresh guesses.
		expect(rows).toEqual([{ challenge: null, challenge_failures: 0, ...before[0] }]);
	});

	it('sets the new password and revokes existing sessions', async () => {
		await db
			.insert(sessions)
			.values({ userId, tokenHash: crypto.randomUUID(), expiresAt: new Date(Date.now() + 60_000) });
		const token = await sentReset();

		const result = await resetPassword(db, token, 'brand-new-password');
		expect(result.ok).toBe(true);

		const [user] = await db.select().from(users).where(eq(users.id, userId));
		expect(await verifyPassword(user.passwordHash, 'brand-new-password')).toBe(true);

		const live = await db
			.select()
			.from(sessions)
			.where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
		expect(live).toHaveLength(0);
	});

	it('confirms the address of an account that never was, and keeps an earlier date', async () => {
		const verifiedAt = async () =>
			(await db.select().from(users).where(eq(users.id, userId)))[0].emailVerifiedAt;
		await db.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, userId));
		await resetPassword(db, await sentReset(), 'brand-new-password');
		const first = await verifiedAt();
		expect(first).not.toBeNull();
		await resetPassword(db, await sentReset(), 'another-password');
		expect(await verifiedAt()).toEqual(first);
	});

	it('refuses a too-short password without consuming the token', async () => {
		const token = await sentReset();
		expect((await resetPassword(db, token, 'short')).ok).toBe(false);
		expect((await resetPassword(db, token, 'x'.repeat(MIN_PASSWORD - 1))).ok).toBe(false);
		// The link still works for a valid attempt afterwards.
		expect((await resetPassword(db, token, 'a-good-password')).ok).toBe(true);
	});

	it('refuses an unknown token and a reused one', async () => {
		expect((await resetPassword(db, 'not-real', 'a-good-password')).ok).toBe(false);
		const token = await sentReset();
		expect((await resetPassword(db, token, 'a-good-password')).ok).toBe(true);
		expect((await resetPassword(db, token, 'another-password')).ok).toBe(false);
	});

	it('revokes any sibling reset link on completion', async () => {
		// Two links outstanding at once (e.g. issued before the revoke-on-request
		// behaviour, here issued directly to simulate that). Completing one kills
		// the other so a leaked link cannot reset the password again.
		const used = await sentReset();
		const sibling = await issueToken(db, userId, 'password_reset', 60);
		expect((await resetPassword(db, used, 'a-good-password')).ok).toBe(true);
		expect(await peekToken(db, 'password_reset', sibling)).toBeNull();
	});
});

describe('password recovery ends an in-flight email change', () => {
	it('reset clears pendingEmail and kills the confirmation token', async () => {
		// The "attacker started an email change, victim resets" chain.
		await db
			.update(users)
			.set({ passwordHash: await hashFor('correct horse') })
			.where(eq(users.id, userId));
		const change = await requestEmailChange(db, userId, 'correct horse', 'attacker@evil.example');
		expect(change.ok).toBe(true);
		if (!change.ok) return;
		const changeToken = await sentToken(db, change.tokenId);

		const reset = await sentReset();
		expect((await resetPassword(db, reset, 'brand-new-password')).ok).toBe(true);

		const [row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.pendingEmail).toBeNull();
		expect(await peekToken(db, 'email_change', changeToken)).toBeNull();
		expect((await confirmEmailChange(db, changeToken)).ok).toBe(false);
		expect(row.email).toBe('reset@example.com');
	});
});
