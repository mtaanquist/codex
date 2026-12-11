import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isRedirect } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { sessions, userIdentities, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { hashPassword } from '../../src/lib/server/password';
import { totpCode } from '../../src/lib/server/totp';
import { ensureTestDatabase } from './test-db';
import { startFakeProvider, type FakeProvider } from './fake-oidc-provider';

// The confirm step of a first provider sign-in with OIDC_LINK_BY_EMAIL on
// (#2155): an account kept out of automatic linking (two-factor on, or an
// admin) is asked for its Codex password, and its code when two-factor is on,
// and only right answers posted with a live pending link connect the identity
// and sign in.

process.env.APP_SECRET = process.env.APP_SECRET || 'oidc-link-confirm-test-secret';
const ORIGIN = 'https://codex.test';

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});
vi.mock('#lib/server/origin', () => ({ publicOrigin: () => 'https://codex.test' }));
const queueEmail = vi.fn<(message: { to: string; subject: string; text: string }) => Promise<void>>(
	async () => {}
);
vi.mock('#lib/server/jobs', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/jobs')>()),
	queueEmail,
	queueNotificationDigest: vi.fn(async () => {})
}));

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { resetRateLimits } = await import('#lib/server/rate-limit');
const { saveSignupMode } = await import('#lib/server/settings');
const oidc = await import('#lib/server/oidc');
const {
	beginEnrollment,
	confirmEnrollment,
	verifyUserTotp,
	TOTP_CODE_LIMIT,
	TOTP_CODE_WINDOW_MS,
	TOTP_LOCK_THRESHOLD,
	TOTP_WARN_AT
} = await import('../../src/lib/server/two-factor');
const { rateLimit } = await import('#lib/server/rate-limit');
const { LOGIN_ACCOUNT_LIMIT, LOGIN_WINDOW_MS } = await import('#lib/server/sign-in');
const { SESSION_COOKIE } = await import('#lib/server/auth');
const startRoute = await import('../../src/routes/login/oidc/+server');
const callbackRoute = await import('../../src/routes/login/oidc/callback/+server');
const linkPage = await import('../../src/routes/login/oidc/link/+page.server');

let provider: FakeProvider;
const ENV_KEYS = [
	'OIDC_ISSUER',
	'OIDC_CLIENT_ID',
	'OIDC_CLIENT_SECRET',
	'OIDC_NAME',
	'OIDC_LINK_BY_EMAIL',
	'SMTP_HOST'
] as const;

function configure(p: FakeProvider | null) {
	for (const key of ENV_KEYS) delete process.env[key];
	if (p) {
		process.env.OIDC_ISSUER = p.issuer;
		process.env.OIDC_CLIENT_ID = p.clientId;
		if (p.clientSecret) process.env.OIDC_CLIENT_SECRET = p.clientSecret;
		process.env.OIDC_NAME = 'Test ID';
		process.env.OIDC_LINK_BY_EMAIL = 'true';
	}
	oidc.resetOidcDiscovery();
}

function cookieJar() {
	const store = new Map<string, string>();
	return {
		store,
		get: (name: string) => store.get(name),
		set: (name: string, value: string) => void store.set(name, value),
		delete: (name: string) => void store.delete(name)
	};
}
type Jar = ReturnType<typeof cookieJar>;

function event(url: string, cookies: Jar, form?: Record<string, string>) {
	return {
		url: new URL(url, ORIGIN),
		cookies,
		getClientAddress: () => '203.0.113.40',
		locals: { user: null, session: null },
		request: form
			? new Request(new URL(url, ORIGIN), {
					method: 'POST',
					headers: { 'user-agent': 'vitest' },
					body: new URLSearchParams(form)
				})
			: { headers: new Headers({ 'user-agent': 'vitest' }) }
	};
}

async function run(handler: unknown, ev: unknown): Promise<string> {
	try {
		await (handler as (e: unknown) => Promise<unknown>)(ev);
	} catch (err) {
		if (isRedirect(err)) return err.location;
		throw err;
	}
	throw new Error('expected a redirect');
}

// The action's answer: where it redirected, or the failure it returned.
async function submit(
	jar: Jar,
	form: Record<string, string>
): Promise<{ location: string } | { status: number; message: string }> {
	try {
		const result = (await linkPage.actions.default(
			event('/login/oidc/link', jar, form) as never
		)) as { status: number; data: { message: string } };
		return { status: result.status, message: result.data.message };
	} catch (err) {
		if (isRedirect(err)) return { location: err.location };
		throw err;
	}
}

async function signIn(sub = 'sub-1') {
	const jar = cookieJar();
	const authorizeUrl = await run(startRoute.GET, event('/login/oidc', jar));
	const { code, state } = provider.authorize(authorizeUrl, {
		sub,
		email: 'writer@example.com',
		email_verified: true
	});
	const location = await run(
		callbackRoute.GET,
		event(`/login/oidc/callback?${new URLSearchParams({ code, state })}`, jar)
	);
	return { location, jar };
}

async function makeUser(overrides: Partial<typeof users.$inferInsert> = {}) {
	const [user] = await db
		.insert(users)
		.values({
			email: 'writer@example.com',
			displayName: 'Writer',
			passwordHash: await hashPassword('a password here'),
			role: 'user',
			emailVerifiedAt: new Date(),
			approvedAt: new Date(),
			...overrides
		})
		.returning({ id: users.id });
	return user.id;
}

// Two-factor on, confirmed with the previous step's code so the current one
// is still unused.
async function withTwoFactor(userId: string) {
	const begin = await beginEnrollment(db, userId, 'writer@example.com');
	if (!begin.ok) throw new Error('enrolment refused');
	await confirmEnrollment(db, userId, totpCode(begin.secret, Date.now() - 30_000));
	return begin.secret;
}

const PASSWORD = 'a password here';

// A six-digit code that is not the current one.
function wrongCode(secret: string) {
	return totpCode(secret) === '000000' ? '111111' : '000000';
}

async function sessionCount(userId: string) {
	return (await liveSessions(userId)).length;
}

function emailsTo(subject: RegExp) {
	return queueEmail.mock.calls.map(([m]) => m).filter((m) => subject.test(m.subject));
}

async function identities() {
	return await db.select().from(userIdentities);
}

async function liveSessions(userId: string) {
	return await db.select().from(sessions).where(eq(sessions.userId, userId));
}

let logs: string[] = [];

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
	provider = await startFakeProvider();
});

afterAll(async () => {
	configure(null);
	await provider.close();
	await pool.end();
});

beforeEach(async () => {
	await pool.query('truncate table users, auth_tokens cascade');
	await pool.query(`delete from app_settings where key = 'smtp'`);
	resetRateLimits();
	configure(provider);
	await saveSignupMode(db, 'open');
	queueEmail.mockClear();
	logs = [];
	vi.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(String(line)));
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('a two-factor account', () => {
	it('links and signs in with the password and the code, and emails the owner', async () => {
		process.env.SMTP_HOST = 'smtp.example.com';
		const userId = await makeUser();
		const secret = await withTwoFactor(userId);
		const { location, jar } = await signIn();
		expect(location).toBe('/login/oidc/link');

		// Viewing the step links nothing.
		const page = await linkPage.load(event('/login/oidc/link', jar) as never);
		expect(page).toMatchObject({ factor: 'password_totp', email: 'writer@example.com' });
		expect(await identities()).toHaveLength(0);

		const result = await submit(jar, { password: PASSWORD, code: totpCode(secret) });
		expect(result).toEqual({ location: '/' });
		const rows = await identities();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ userId, issuer: provider.issuer, subject: 'sub-1' });
		expect(jar.get(SESSION_COOKIE)).toBeTruthy();
		expect(jar.get(oidc.OIDC_PENDING_LINK_COOKIE)).toBeUndefined();
		const live = await liveSessions(userId);
		expect(live).toHaveLength(1);
		// Signed in through the provider, so a sign-out can end it there too.
		expect(live[0].providerIssuer).toBe(provider.issuer);
		expect(logs.some((l) => l.includes('oidc.linked') && l.includes('confirm'))).toBe(true);
		const [message] = emailsTo(/was connected to your account/);
		expect(message.to).toBe('writer@example.com');
		expect(message.text).toContain('entered your Codex password');
		expect(message.text).not.toContain('signed it out on your other devices');

		// The next provider sign-in goes straight in.
		expect((await signIn()).location).toBe('/');
	});

	it('does not link with the code alone', async () => {
		const userId = await makeUser();
		const secret = await withTwoFactor(userId);
		const { jar } = await signIn();
		expect(await submit(jar, { code: totpCode(secret) })).toMatchObject({ status: 400 });
		expect(await submit(jar, { password: 'not it', code: totpCode(secret) })).toMatchObject({
			status: 400
		});
		expect(await identities()).toHaveLength(0);
		expect(await sessionCount(userId)).toBe(0);
	});

	it('does not link with the password alone, or a wrong code', async () => {
		const userId = await makeUser();
		const secret = await withTwoFactor(userId);
		const { jar } = await signIn();
		expect(await submit(jar, { password: PASSWORD })).toMatchObject({ status: 400 });
		expect(await submit(jar, { password: PASSWORD, code: wrongCode(secret) })).toMatchObject({
			status: 400
		});
		expect(await identities()).toHaveLength(0);
		// A wrong password spent no code, so the right answers still work.
		expect(await submit(jar, { password: PASSWORD, code: totpCode(secret) })).toEqual({
			location: '/'
		});
	});

	it('refuses a code already used', async () => {
		const userId = await makeUser();
		const secret = await withTwoFactor(userId);
		const { jar } = await signIn();
		const code = totpCode(secret);
		expect(await verifyUserTotp(db, userId, code)).toBe(true);
		expect(await submit(jar, { password: PASSWORD, code })).toMatchObject({ status: 400 });
		expect(await identities()).toHaveLength(0);
	});
});

describe('an admin account without two-factor', () => {
	it('links and signs in with the right password', async () => {
		const userId = await makeUser({ role: 'admin' });
		const { location, jar } = await signIn();
		expect(location).toBe('/login/oidc/link');
		const page = await linkPage.load(event('/login/oidc/link', jar) as never);
		expect(page).toMatchObject({ factor: 'password' });
		expect(await submit(jar, { password: 'not it' })).toMatchObject({ status: 400 });
		expect(await submit(jar, { password: PASSWORD })).toEqual({ location: '/' });
		expect((await identities())[0].userId).toBe(userId);
		expect(await sessionCount(userId)).toBe(1);
	});

	it('asks for the code too once two-factor is turned on after the provider sign-in', async () => {
		const userId = await makeUser({ role: 'admin' });
		const { jar } = await signIn();
		const secret = await withTwoFactor(userId);
		expect(await submit(jar, { password: PASSWORD })).toMatchObject({ status: 400 });
		expect(await identities()).toHaveLength(0);
		expect(await submit(jar, { password: PASSWORD, code: totpCode(secret) })).toEqual({
			location: '/'
		});
	});

	it('shares the sign-in form budget for the account', async () => {
		await makeUser({ role: 'admin' });
		const { jar } = await signIn();
		for (let i = 0; i < LOGIN_ACCOUNT_LIMIT; i++) {
			rateLimit('login:writer@example.com', LOGIN_ACCOUNT_LIMIT, LOGIN_WINDOW_MS);
		}
		expect(await submit(jar, { password: PASSWORD })).toMatchObject({ status: 429 });
		expect(await identities()).toHaveLength(0);
	});
});

describe('wrong answers', () => {
	it('void the pending link at the cap and email the owner', async () => {
		process.env.SMTP_HOST = 'smtp.example.com';
		const userId = await makeUser({ role: 'admin' });
		const { jar } = await signIn();
		const saved = jar.get(oidc.OIDC_PENDING_LINK_COOKIE)!;
		for (let i = 1; i < oidc.OIDC_LINK_ATTEMPT_LIMIT; i++) {
			expect(await submit(jar, { password: 'not it' })).toMatchObject({ status: 400 });
		}
		expect(emailsTo(/could not connect/)).toHaveLength(0);
		expect(await submit(jar, { password: 'not it' })).toEqual({
			location: '/login?oidc_error=link_locked'
		});
		const [message] = emailsTo(/could not connect/);
		expect(message.to).toBe('writer@example.com');
		// The same cookie again does not start over, even with the password.
		jar.set(oidc.OIDC_PENDING_LINK_COOKIE, saved);
		expect(await submit(jar, { password: PASSWORD })).toEqual({
			location: '/login?oidc_error=expired'
		});
		expect(await identities()).toHaveLength(0);
		expect(await sessionCount(userId)).toBe(0);
	});

	// Each provider sign-in starts a fresh link with its own five answers.
	it('email the owner once an hour for each provider account, however many links are locked', async () => {
		process.env.SMTP_HOST = 'smtp.example.com';
		await makeUser({ role: 'admin' });
		for (const sub of ['sub-1', 'sub-1', 'sub-2']) {
			const { jar } = await signIn(sub);
			for (let i = 1; i < oidc.OIDC_LINK_ATTEMPT_LIMIT; i++) {
				expect(await submit(jar, { password: 'not it' })).toMatchObject({ status: 400 });
			}
			expect(await submit(jar, { password: 'not it' })).toEqual({
				location: '/login?oidc_error=link_locked'
			});
		}
		expect(emailsTo(/could not connect/)).toHaveLength(2);
		expect(logs.filter((line) => line.includes('oidc.link_confirm_locked'))).toHaveLength(3);
	});

	it('are capped under parallel posts, with one email', async () => {
		process.env.SMTP_HOST = 'smtp.example.com';
		const userId = await makeUser({ role: 'admin' });
		const { jar } = await signIn();
		const saved = jar.get(oidc.OIDC_PENDING_LINK_COOKIE)!;
		const tries = oidc.OIDC_LINK_ATTEMPT_LIMIT * 3;
		const results = await Promise.all(
			Array.from({ length: tries }, () => {
				const own = cookieJar();
				own.set(oidc.OIDC_PENDING_LINK_COOKIE, saved);
				return submit(own, { password: 'not it' });
			})
		);
		// Four wrong answers, one lock at the fifth, and every other post told
		// to wait (answers still being checked) or that the link has ended.
		expect(results.filter((r) => 'status' in r && r.status === 400)).toHaveLength(
			oidc.OIDC_LINK_ATTEMPT_LIMIT - 1
		);
		expect(
			results.filter((r) => 'location' in r && r.location.endsWith('link_locked'))
		).toHaveLength(1);
		for (const r of results) {
			expect(
				('status' in r && (r.status === 400 || r.status === 429)) ||
					('location' in r && /oidc_error=(link_locked|expired)$/.test(r.location))
			).toBe(true);
		}
		expect(emailsTo(/could not connect/)).toHaveLength(1);
		// Only as many answers were checked as the cap allows.
		expect(logs.filter((l) => l.includes('wrong_answer'))).toHaveLength(
			oidc.OIDC_LINK_ATTEMPT_LIMIT
		);
		// Spent: the right password no longer links.
		jar.set(oidc.OIDC_PENDING_LINK_COOKIE, saved);
		expect(await submit(jar, { password: PASSWORD })).toEqual({
			location: '/login?oidc_error=expired'
		});
		expect(await identities()).toHaveLength(0);
		expect(await sessionCount(userId)).toBe(0);
	});
});

describe('a right answer posted twice', () => {
	it('links once, and the other post is never told the answers ran out', async () => {
		const userId = await makeUser({ role: 'admin' });
		const { jar } = await signIn();
		const saved = jar.get(oidc.OIDC_PENDING_LINK_COOKIE)!;
		// One answer left, so the second post finds the cap reached.
		for (let i = 1; i < oidc.OIDC_LINK_ATTEMPT_LIMIT; i++) {
			expect(await submit(jar, { password: 'not it' })).toMatchObject({ status: 400 });
		}
		const results = await Promise.all(
			[0, 1].map(() => {
				const own = cookieJar();
				own.set(oidc.OIDC_PENDING_LINK_COOKIE, saved);
				return submit(own, { password: PASSWORD });
			})
		);
		expect(results).toContainEqual({ location: '/' });
		expect(results).not.toContainEqual({ location: '/login?oidc_error=link_locked' });
		expect(await identities()).toHaveLength(1);
		expect(await sessionCount(userId)).toBe(1);
		// Once it has linked, the same cookie says the link has ended.
		const late = cookieJar();
		late.set(oidc.OIDC_PENDING_LINK_COOKIE, saved);
		expect(await submit(late, { password: PASSWORD })).toEqual({
			location: '/login?oidc_error=expired'
		});
	});

	it('is told to wait, not locked, while another answer at the cap is still being checked', async () => {
		await makeUser({ role: 'admin' });
		const { jar } = await signIn();
		const saved = jar.get(oidc.OIDC_PENDING_LINK_COOKIE)!;
		// A live row at the cap, as while the last answer is in flight.
		await pool.query(`update auth_tokens set failed_attempts = $1 where kind = 'oidc_link'`, [
			oidc.OIDC_LINK_ATTEMPT_LIMIT
		]);
		expect(await submit(jar, { password: PASSWORD })).toMatchObject({ status: 429 });
		// Given back, as a refused or failed check does: the right answer links.
		await pool.query(`update auth_tokens set failed_attempts = failed_attempts - 1`);
		jar.set(oidc.OIDC_PENDING_LINK_COOKIE, saved);
		expect(await submit(jar, { password: PASSWORD })).toEqual({ location: '/' });
	});
});

describe('the code budget', () => {
	it('is shared with the code prompt, and a refused code costs the pending link nothing', async () => {
		const userId = await makeUser();
		const secret = await withTwoFactor(userId);
		const { jar } = await signIn();
		for (let i = 0; i < TOTP_CODE_LIMIT; i++) {
			rateLimit(`totp:${userId}`, TOTP_CODE_LIMIT, TOTP_CODE_WINDOW_MS);
		}
		for (let i = 0; i < oidc.OIDC_LINK_ATTEMPT_LIMIT + 1; i++) {
			// Told what a wrong answer is told, so the password is not confirmed.
			expect(await submit(jar, { password: PASSWORD, code: totpCode(secret) })).toEqual({
				status: 400,
				message: 'That password or code is not right. Try again.'
			});
		}
		expect(await identities()).toHaveLength(0);
		resetRateLimits();
		expect(await submit(jar, { password: PASSWORD, code: totpCode(secret) })).toEqual({
			location: '/'
		});
	});

	it('is spent by codes tried on the confirm step', async () => {
		const userId = await makeUser();
		const secret = await withTwoFactor(userId);
		const { jar } = await signIn();
		for (let i = 0; i < oidc.OIDC_LINK_ATTEMPT_LIMIT - 1; i++) {
			await submit(jar, { password: PASSWORD, code: wrongCode(secret) });
		}
		const budget = rateLimit(`totp:${userId}`, TOTP_CODE_LIMIT, TOTP_CODE_WINDOW_MS);
		expect(budget.remaining).toBe(TOTP_CODE_LIMIT - oidc.OIDC_LINK_ATTEMPT_LIMIT);
	});
});

describe('the code lock', () => {
	it('warns the owner at the fifth wrong code', async () => {
		process.env.SMTP_HOST = 'smtp.example.com';
		const userId = await makeUser();
		const secret = await withTwoFactor(userId);
		await pool.query(
			'update user_totp set failed_codes = $1, failed_window_started_at = now() where user_id = $2',
			[TOTP_WARN_AT - 1, userId]
		);
		const { jar } = await signIn();
		// Sent to the account's address now, not the one the link began with.
		await pool.query(`update users set email = 'moved@example.com' where id = $1`, [userId]);
		expect(await submit(jar, { password: PASSWORD, code: wrongCode(secret) })).toMatchObject({
			status: 400
		});
		expect(emailsTo(/^Wrong two-factor codes/).map((m) => m.to)).toEqual(['moved@example.com']);
	});

	it('is set by wrong codes on the confirm step, emails the owner, then refuses the right code', async () => {
		process.env.SMTP_HOST = 'smtp.example.com';
		const userId = await makeUser();
		const secret = await withTwoFactor(userId);
		await pool.query(
			'update user_totp set failed_codes = $1, failed_window_started_at = now() where user_id = $2',
			[TOTP_LOCK_THRESHOLD - 1, userId]
		);
		const { jar } = await signIn();
		expect(await submit(jar, { password: PASSWORD, code: wrongCode(secret) })).toMatchObject({
			status: 400
		});
		const [message] = emailsTo(/Too many wrong two-factor codes/);
		expect(message.to).toBe('writer@example.com');

		// Told what a wrong password is told: the lock does not confirm the password.
		const refused = await submit(jar, { password: PASSWORD, code: totpCode(secret) });
		expect(refused).toEqual(await submit(jar, { password: 'not it', code: totpCode(secret) }));
		expect(emailsTo(/Too many wrong two-factor codes/)).toHaveLength(1);
		expect(await identities()).toHaveLength(0);
		// The locked answer was given back; the wrong code and wrong password count.
		const { rows } = await pool.query(
			`select failed_attempts from auth_tokens where kind = 'oidc_link'`
		);
		expect(rows[0].failed_attempts).toBe(2);
	});
});

describe('the pending link', () => {
	it('is used once: replaying it after a link does nothing', async () => {
		const userId = await makeUser({ role: 'admin' });
		const { jar } = await signIn();
		const saved = jar.get(oidc.OIDC_PENDING_LINK_COOKIE)!;
		expect(await submit(jar, { password: PASSWORD })).toEqual({ location: '/' });
		const replay = cookieJar();
		replay.set(oidc.OIDC_PENDING_LINK_COOKIE, saved);
		expect(await submit(replay, { password: PASSWORD })).toEqual({
			location: '/login?oidc_error=expired'
		});
		expect(await identities()).toHaveLength(1);
		expect(await sessionCount(userId)).toBe(1);
	});

	it('expires', async () => {
		const userId = await makeUser({ role: 'admin' });
		const { jar } = await signIn();
		await pool.query(`update auth_tokens set expires_at = now() - interval '1 second'`);
		expect(await submit(jar, { password: PASSWORD })).toEqual({
			location: '/login?oidc_error=expired'
		});
		expect(await identities()).toHaveLength(0);
		expect(await sessionCount(userId)).toBe(0);
	});

	it('is needed: without it the step goes back to the sign-in page', async () => {
		await makeUser({ role: 'admin' });
		const jar = cookieJar();
		await expect(run(linkPage.load, event('/login/oidc/link', jar))).resolves.toBe(
			'/login?oidc_error=expired'
		);
		expect(await submit(jar, { password: PASSWORD })).toEqual({
			location: '/login?oidc_error=expired'
		});
		expect(await identities()).toHaveLength(0);
	});

	it('cannot be forged or altered', async () => {
		await makeUser({ role: 'admin' });
		const { jar } = await signIn();
		const sealed = jar.get(oidc.OIDC_PENDING_LINK_COOKIE)!;
		jar.set(oidc.OIDC_PENDING_LINK_COOKIE, sealed.slice(0, -4) + 'AAAA');
		expect(await submit(jar, { password: PASSWORD })).toEqual({
			location: '/login?oidc_error=expired'
		});
		expect(await identities()).toHaveLength(0);
	});

	it.each([
		['linking by email is turned off', () => void (process.env.OIDC_LINK_BY_EMAIL = 'false')],
		[
			'the provider is changed',
			() => {
				process.env.OIDC_ISSUER = 'https://other-provider.example';
				oidc.resetOidcDiscovery();
			}
		]
	])('links nothing once %s', async (_label, change) => {
		const userId = await makeUser({ role: 'admin' });
		const { jar } = await signIn();
		const saved = jar.get(oidc.OIDC_PENDING_LINK_COOKIE)!;
		change();
		await expect(run(linkPage.load, event('/login/oidc/link', jar))).resolves.toBe(
			'/login?oidc_error=unavailable'
		);
		jar.set(oidc.OIDC_PENDING_LINK_COOKIE, saved);
		expect(await submit(jar, { password: PASSWORD })).toEqual({
			location: '/login?oidc_error=unavailable'
		});
		expect(await identities()).toHaveLength(0);
		expect(await sessionCount(userId)).toBe(0);
	});

	it('is replaced by a newer provider sign-in', async () => {
		await makeUser({ role: 'admin' });
		const first = await signIn();
		await signIn();
		expect(await submit(first.jar, { password: PASSWORD })).toEqual({
			location: '/login?oidc_error=expired'
		});
		expect(await identities()).toHaveLength(0);
	});

	it('links nothing once the account has changed its email', async () => {
		const userId = await makeUser({ role: 'admin' });
		const { jar } = await signIn();
		await db.update(users).set({ email: 'moved@example.com' }).where(eq(users.id, userId));
		expect(await submit(jar, { password: PASSWORD })).toEqual({
			location: '/login?oidc_error=link_changed'
		});
		expect(oidc.oidcErrorMessage('link_changed', 'Test ID')).toContain('email address');
		expect(await identities()).toHaveLength(0);
	});

	it.each([
		['suspended', { suspendedAt: new Date() }, 'suspended'],
		['unapproved', { approvedAt: null }, 'unapproved']
	])('links nothing once the account is %s', async (_label, change, code) => {
		const userId = await makeUser({ role: 'admin' });
		const { jar } = await signIn();
		await db.update(users).set(change).where(eq(users.id, userId));
		expect(await submit(jar, { password: PASSWORD })).toEqual({
			location: `/login?oidc_error=${code}`
		});
		expect(await identities()).toHaveLength(0);
		expect(await sessionCount(userId)).toBe(0);
	});
});
