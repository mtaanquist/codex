import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { isRedirect } from '@sveltejs/kit';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { hashPassword } from '../../src/lib/server/password';
import { totpCode } from '../../src/lib/server/totp';
import { requestPasswordReset } from '../../src/lib/server/password-reset';
import { ensureTestDatabase } from './test-db';
import { sentToken } from './token-helpers';

// The password and two-factor sign-in actions, called as the real handlers
// against the test database: the limiter wiring and the order of the
// two-factor step (rate limits, guarded check, consume).

process.env.APP_SECRET = process.env.APP_SECRET || 'login-route-test-secret';

vi.mock('#lib/server/db', () => import('./mock-db'));

const queueEmail = vi.fn<(message: { to: string; subject: string }) => Promise<void>>(
	async () => {}
);
vi.mock('#lib/server/jobs', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/jobs')>()),
	queueEmail
}));

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { rateLimit, resetRateLimits } = await import('#lib/server/rate-limit');
const {
	beginEnrollment,
	confirmEnrollment,
	recoveryCodesRemaining,
	TOTP_CHALLENGE_COOKIE,
	TOTP_CODE_LIMIT,
	TOTP_CODE_WINDOW_MS,
	TOTP_IP_LIMIT,
	TOTP_LOCKED_MESSAGE,
	TOTP_LOCKED_NOW_MESSAGE
} = await import('../../src/lib/server/two-factor');
const loginPage = await import('../../src/routes/login/+page.server');
const linkPage = await import('../../src/routes/login/link/+page.server');
const resetPage = await import('../../src/routes/forgot-password/+page.server');
const newPasswordPage = await import('../../src/routes/reset-password/+page.server');
const signupPage = await import('../../src/routes/signup/+page.server');
const totpPage = await import('../../src/routes/login/totp/+page.server');

const PASSWORD = 'correct horse battery';
const EMAIL = 'tfa-login@example.com';

let userId: string;
let secret: string;
let recoveryCodes: string[];

function cookieJar(initial: Record<string, string> = {}) {
	const store = new Map(Object.entries(initial));
	return {
		store,
		get: (name: string) => store.get(name),
		set: (name: string, value: string) => void store.set(name, value),
		delete: (name: string) => void store.delete(name)
	};
}

function event(fields: Record<string, string>, cookies = cookieJar(), ip = '203.0.113.1') {
	const form = new FormData();
	for (const [key, value] of Object.entries(fields)) form.set(key, value);
	return {
		request: { formData: async () => form, headers: new Headers() },
		cookies,
		getClientAddress: () => ip
	};
}

// Runs an action, turning a thrown redirect into a value so tests can assert
// on where it went.
async function run(
	action: unknown,
	ev: unknown
): Promise<{ status: number; location?: string; message?: string }> {
	try {
		const result = (await (action as (e: unknown) => Promise<unknown>)(ev)) as {
			status: number;
			data?: { message?: string };
		};
		return { status: result.status, message: result.data?.message };
	} catch (err) {
		if (isRedirect(err)) return { status: err.status, location: err.location };
		throw err;
	}
}

// Signs in with the password and returns the jar holding the challenge cookie.
async function passwordStep() {
	const jar = cookieJar();
	const res = await run(
		loginPage.actions.default,
		event({ email: EMAIL, password: PASSWORD }, jar)
	);
	expect(res.location).toBe('/login/totp');
	expect(jar.get(TOTP_CHALLENGE_COOKIE)).toBeTruthy();
	return jar;
}

function submitCode(jar: ReturnType<typeof cookieJar>, code: string, mode = 'code') {
	return run(totpPage.actions.default, event({ code, mode }, jar));
}

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table users cascade');
	resetRateLimits();
	const [user] = await db
		.insert(users)
		.values({
			email: EMAIL,
			displayName: 'T',
			passwordHash: await hashPassword(PASSWORD),
			role: 'user',
			emailVerifiedAt: new Date(),
			approvedAt: new Date()
		})
		.returning({ id: users.id });
	userId = user.id;
	const begin = await beginEnrollment(db, userId, EMAIL);
	if (!begin.ok) throw new Error('enrolment refused');
	const confirm = await confirmEnrollment(db, userId, totpCode(begin.secret));
	if (!confirm.ok) throw new Error('confirmation failed');
	secret = begin.secret;
	recoveryCodes = confirm.recoveryCodes;
});

afterAll(async () => {
	await pool.end();
});

describe('password step limits', () => {
	it('refuses the 16th attempt against one email', async () => {
		for (let i = 0; i < 15; i++) {
			const res = await run(
				loginPage.actions.default,
				event({ email: EMAIL, password: 'wrong' }, cookieJar(), `198.51.100.${i}`)
			);
			expect(res.status).toBe(400);
		}
		// The right password from a fresh address is still refused.
		const res = await run(
			loginPage.actions.default,
			event({ email: EMAIL, password: PASSWORD }, cookieJar(), '192.0.2.200')
		);
		expect(res.status).toBe(429);
	});

	it('refuses the 51st attempt from one address across many emails', async () => {
		for (let i = 0; i < 50; i++) {
			const res = await run(
				loginPage.actions.default,
				event({ email: `spray${i}@example.com`, password: 'guess' })
			);
			expect(res.status).toBe(400);
		}
		const res = await run(loginPage.actions.default, event({ email: EMAIL, password: PASSWORD }));
		expect(res.status).toBe(429);
	});
});

describe('an email too long to be real', () => {
	it.each([
		['sign-in', () => loginPage.actions.default],
		['sign-in link', () => linkPage.actions.send],
		['password reset', () => resetPage.actions.default],
		['sign-up', () => signupPage.actions.default]
	])('is not logged whole by the %s form', async (_, action) => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const email = `${'x'.repeat(100_000)}@example.com`;
		// Enough tries to pass each form's limit, which logs the address.
		for (let i = 0; i < 20; i++) {
			await run(action(), {
				...event({ email, password: 'wrong' }, cookieJar(), `198.51.100.${i}`),
				url: new URL('http://localhost/')
			});
		}
		const lines = log.mock.calls.map(([line]) => String(line));
		log.mockRestore();
		expect(lines.some((line) => line.includes('rate_limited'))).toBe(true);
		expect(Math.max(...lines.map((line) => line.length))).toBeLessThan(1000);
	});
});

describe('two-factor step', () => {
	it('signs in with a valid code and spends the challenge', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const jar = await passwordStep();
		const res = await submitCode(jar, totpCode(secret, Date.now() + 30_000));
		expect(res.location).toBe('/');
		expect(jar.get('session')).toBeTruthy();
		expect(jar.get(TOTP_CHALLENGE_COOKIE)).toBeUndefined();
		expect(log.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(
			expect.objectContaining({ event: 'login.ok', via: 'totp', userId })
		);
		log.mockRestore();
	});

	it('refuses the 11th code attempt for one account, even from fresh addresses', async () => {
		let jar = await passwordStep();
		for (let i = 0; i < 10; i++) {
			// A challenge takes five misses, then the password is asked again.
			if (i === 5) jar = await passwordStep();
			const res = await run(
				totpPage.actions.default,
				event({ code: '000000', mode: 'code' }, jar, `198.51.100.${i}`)
			);
			expect(res.status).toBe(400);
		}
		// The right code is refused once the account's budget is spent.
		jar = await passwordStep();
		const res = await run(
			totpPage.actions.default,
			event({ code: totpCode(secret, Date.now() + 30_000), mode: 'code' }, jar, '192.0.2.200')
		);
		expect(res.status).toBe(429);
		expect(jar.get('session')).toBeUndefined();
	});

	it('kills the challenge after five misses, then locks the account and emails the owner', async () => {
		process.env.SMTP_HOST = 'smtp.test';
		queueEmail.mockClear();
		try {
			let jar = await passwordStep();
			for (let i = 0; i < 5; i++) expect((await submitCode(jar, '000000')).status).toBe(400);
			expect(jar.get(TOTP_CHALLENGE_COOKIE)).toBeUndefined();
			expect((await submitCode(jar, '000000')).location).toBe('/login');
			// The fifth miss warns the owner.
			expect(queueEmail.mock.calls.map(([m]) => m.subject)).toEqual([
				'Wrong two-factor codes on your account'
			]);
			expect(queueEmail.mock.calls[0][0].to).toBe(EMAIL);

			jar = await passwordStep();
			for (let i = 0; i < 4; i++) expect((await submitCode(jar, '000000')).status).toBe(400);
			// The miss that sets the lock says so.
			expect(await submitCode(jar, '000000')).toEqual({
				status: 400,
				message: TOTP_LOCKED_NOW_MESSAGE
			});
			expect(queueEmail.mock.calls.map(([m]) => m.subject)).toEqual([
				'Wrong two-factor codes on your account',
				'Too many wrong two-factor codes on your account'
			]);

			// The lock is on the row, so a restart (fresh limiters) does not lift it.
			resetRateLimits();
			// Wrong recovery codes during the lock spend only the challenge: no
			// longer lock and no second email.
			const { rows: before } = await pool.query('select locked_until from user_totp');
			jar = await passwordStep();
			for (let i = 0; i < 5; i++) {
				expect((await submitCode(jar, 'AAAAA-AAAAA', 'recovery')).status).toBe(400);
			}
			expect(jar.get(TOTP_CHALLENGE_COOKIE)).toBeUndefined();
			expect((await pool.query('select locked_until from user_totp')).rows).toEqual(before);
			expect(queueEmail).toHaveBeenCalledTimes(2);

			jar = await passwordStep();
			const res = await submitCode(jar, totpCode(secret, Date.now() + 30_000));
			expect(res.status).toBe(429);
			expect(jar.get('session')).toBeUndefined();
		} finally {
			delete process.env.SMTP_HOST;
		}
	});

	it('lets a recovery code through a lock after the account budget is spent', async () => {
		await pool.query(
			`update user_totp set failed_codes = 10, locked_until = now() + interval '1 hour'`
		);
		const jar = await passwordStep();
		// Codes refused for the lock spend no budget...
		for (let i = 0; i < 12; i++) {
			expect(await submitCode(jar, '000000')).toEqual({
				status: 429,
				message: TOTP_LOCKED_MESSAGE
			});
		}
		// ...and recovery codes do not use it, even once it is spent.
		for (let i = 0; i < TOTP_CODE_LIMIT; i++) {
			rateLimit(`totp:${userId}`, TOTP_CODE_LIMIT, TOTP_CODE_WINDOW_MS);
		}
		const res = await submitCode(jar, recoveryCodes[0], 'recovery');
		expect(res.location).toBe('/');
		expect(jar.get('session')).toBeTruthy();
	});

	it('refuses a code once the address has spent its budget on other accounts', async () => {
		for (let i = 0; i < TOTP_IP_LIMIT; i++) {
			rateLimit('totp:ip:203.0.113.1', TOTP_IP_LIMIT, TOTP_CODE_WINDOW_MS);
		}
		const jar = await passwordStep();
		expect((await submitCode(jar, totpCode(secret, Date.now() + 30_000))).status).toBe(429);
	});

	it('does not spend a recovery code on a stale challenge', async () => {
		const stale = await passwordStep();
		// A second password step supersedes the first challenge.
		await passwordStep();
		const before = await recoveryCodesRemaining(db, userId);

		const res = await submitCode(stale, recoveryCodes[0], 'recovery');
		expect(res.location).toBe('/login');
		expect(stale.get('session')).toBeUndefined();
		expect(await recoveryCodesRemaining(db, userId)).toBe(before);
	});

	it('spends a recovery code on a live challenge', async () => {
		const jar = await passwordStep();
		const before = await recoveryCodesRemaining(db, userId);
		const res = await submitCode(jar, recoveryCodes[0], 'recovery');
		expect(res.location).toBe('/');
		expect(await recoveryCodesRemaining(db, userId)).toBe(before - 1);
	});
});

describe('a password reset', () => {
	it('tells the owner their password was changed', async () => {
		const token = await sentToken(db, (await requestPasswordReset(db, EMAIL))!);
		vi.stubEnv('SMTP_HOST', 'smtp.test');
		queueEmail.mockClear();
		try {
			await newPasswordPage.actions.default(
				event({ token, password: 'a whole new password' }) as never
			);
			expect(queueEmail).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ to: EMAIL, subject: 'A new password was set for your account' })
			);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
