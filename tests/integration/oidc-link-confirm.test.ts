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
// admin) is asked for its Codex two-factor code, or its password, and only a
// right answer posted with the sealed pending link connects the identity and
// signs in.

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
const { beginEnrollment, confirmEnrollment } = await import('../../src/lib/server/two-factor');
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
	'OIDC_LINK_BY_EMAIL'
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
	it('links and signs in with the right code', async () => {
		const userId = await makeUser();
		const secret = await withTwoFactor(userId);
		const { location, jar } = await signIn();
		expect(location).toBe('/login/oidc/link');

		// Viewing the step links nothing.
		const page = await linkPage.load(event('/login/oidc/link', jar) as never);
		expect(page).toMatchObject({ factor: 'totp', email: 'writer@example.com' });
		expect(await identities()).toHaveLength(0);

		const result = await submit(jar, { code: totpCode(secret) });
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
		// As a connect from Account > Security: no email.
		expect(queueEmail).not.toHaveBeenCalled();

		// The next provider sign-in goes straight in.
		expect((await signIn()).location).toBe('/');
	});

	it('refuses a wrong code, links nothing, and lets the person try again', async () => {
		const userId = await makeUser();
		const secret = await withTwoFactor(userId);
		const { jar } = await signIn();
		const wrong = await submit(jar, { code: '000000' === totpCode(secret) ? '111111' : '000000' });
		expect(wrong).toMatchObject({ status: 400 });
		expect(await identities()).toHaveLength(0);
		expect(await liveSessions(userId)).toHaveLength(0);
		expect(jar.get(oidc.OIDC_PENDING_LINK_COOKIE)).toBeTruthy();
		expect(await submit(jar, { code: totpCode(secret) })).toEqual({ location: '/' });
	});

	it('does not take the password in place of the code', async () => {
		const userId = await makeUser();
		await withTwoFactor(userId);
		const { jar } = await signIn();
		expect(await submit(jar, { password: 'a password here' })).toMatchObject({ status: 400 });
		expect(await identities()).toHaveLength(0);
	});

	it('stops after too many attempts, as the two-factor step does', async () => {
		const userId = await makeUser();
		const secret = await withTwoFactor(userId);
		const { jar } = await signIn();
		const wrong = totpCode(secret) === '000000' ? '111111' : '000000';
		for (let i = 0; i < 10; i++) {
			expect(await submit(jar, { code: wrong })).toMatchObject({ status: 400 });
		}
		expect(await submit(jar, { code: totpCode(secret) })).toMatchObject({ status: 429 });
		expect(await identities()).toHaveLength(0);
	});
});

describe('an admin account without two-factor', () => {
	it('links and signs in with the right password', async () => {
		const userId = await makeUser({ role: 'admin' });
		const { location, jar } = await signIn();
		expect(location).toBe('/login/oidc/link');
		expect(await submit(jar, { password: 'not it' })).toMatchObject({ status: 400 });
		expect(await submit(jar, { password: 'a password here' })).toEqual({ location: '/' });
		expect((await identities())[0].userId).toBe(userId);
		expect(await liveSessions(userId)).toHaveLength(1);
	});

	it('shares the sign-in form budget for the account', async () => {
		await makeUser({ role: 'admin' });
		const { jar } = await signIn();
		for (let i = 0; i < 15; i++) {
			expect(await submit(jar, { password: 'not it' })).toMatchObject({ status: 400 });
		}
		expect(await submit(jar, { password: 'a password here' })).toMatchObject({ status: 429 });
		expect(await identities()).toHaveLength(0);
	});
});

describe('the pending link', () => {
	it('expires', async () => {
		const userId = await makeUser({ role: 'admin' });
		const jar = cookieJar();
		jar.set(
			oidc.OIDC_PENDING_LINK_COOKIE,
			oidc.sealPendingLink(
				{
					userId,
					issuer: provider.issuer,
					subject: 'sub-1',
					email: 'writer@example.com',
					factor: 'password'
				},
				Date.now() - oidc.OIDC_PENDING_LINK_TTL_MS - 1000
			)
		);
		expect(await submit(jar, { password: 'a password here' })).toEqual({
			location: '/login?oidc_error=expired'
		});
		expect(await identities()).toHaveLength(0);
		expect(await liveSessions(userId)).toHaveLength(0);
	});

	it('is needed: without it the step goes back to the sign-in page', async () => {
		await makeUser({ role: 'admin' });
		const jar = cookieJar();
		await expect(run(linkPage.load, event('/login/oidc/link', jar))).resolves.toBe(
			'/login?oidc_error=expired'
		);
		expect(await submit(jar, { password: 'a password here' })).toEqual({
			location: '/login?oidc_error=expired'
		});
		expect(await identities()).toHaveLength(0);
	});

	it('cannot be forged or altered', async () => {
		await makeUser({ role: 'admin' });
		const { jar } = await signIn();
		const sealed = jar.get(oidc.OIDC_PENDING_LINK_COOKIE)!;
		jar.set(oidc.OIDC_PENDING_LINK_COOKIE, sealed.slice(0, -4) + 'AAAA');
		expect(await submit(jar, { password: 'a password here' })).toEqual({
			location: '/login?oidc_error=expired'
		});
		expect(await identities()).toHaveLength(0);
	});

	it('links nothing once the account has changed its email', async () => {
		const userId = await makeUser({ role: 'admin' });
		const { jar } = await signIn();
		await db.update(users).set({ email: 'moved@example.com' }).where(eq(users.id, userId));
		expect(await submit(jar, { password: 'a password here' })).toEqual({
			location: '/login?oidc_error=unknown'
		});
		expect(await identities()).toHaveLength(0);
	});
});
