import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { isRedirect } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { authTokens, sessions, userIdentities, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { hashPassword } from '../../src/lib/server/password';
import { totpCode } from '../../src/lib/server/totp';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { giveAccess, liveAccess } from './outside-access';
import { startFakeProvider, type FakeProvider } from './fake-oidc-provider';

// OIDC_LINK_BY_EMAIL: a provider sign-in no account is connected to is
// connected to the account with the same verified email, except for the
// accounts emailLinkExclusion keeps out, against a fake provider and the test
// database.

process.env.APP_SECRET = process.env.APP_SECRET || 'oidc-link-by-email-test-secret';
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
const { SESSION_COOKIE, verifyCredentials } = await import('#lib/server/auth');
const { reserveToken } = await import('../../src/lib/server/tokens');
const startRoute = await import('../../src/routes/login/oidc/+server');
const callbackRoute = await import('../../src/routes/login/oidc/callback/+server');
const logoutRoute = await import('../../src/routes/login/oidc/backchannel-logout/+server');

let provider: FakeProvider;
const ENV_KEYS = [
	'OIDC_ISSUER',
	'OIDC_CLIENT_ID',
	'OIDC_CLIENT_SECRET',
	'OIDC_NAME',
	'OIDC_LINK_BY_EMAIL',
	'SMTP_HOST'
] as const;

function configure(p: FakeProvider | null, linkByEmail: string | null = 'true') {
	for (const key of ENV_KEYS) delete process.env[key];
	if (p) {
		process.env.OIDC_ISSUER = p.issuer;
		process.env.OIDC_CLIENT_ID = p.clientId;
		if (p.clientSecret) process.env.OIDC_CLIENT_SECRET = p.clientSecret;
		process.env.OIDC_NAME = 'Test ID';
		if (linkByEmail !== null) process.env.OIDC_LINK_BY_EMAIL = linkByEmail;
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

function event(url: string, cookies: Jar) {
	return {
		url: new URL(url, ORIGIN),
		cookies,
		getClientAddress: () => '203.0.113.30',
		locals: { user: null, session: null },
		request: { headers: new Headers({ 'user-agent': 'vitest' }) }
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

async function signIn(claims: Record<string, unknown>, userinfo?: Record<string, unknown>) {
	const jar = cookieJar();
	const authorizeUrl = await run(startRoute.GET, event('/login/oidc', jar));
	const { code, state } = provider.authorize(authorizeUrl, claims, userinfo);
	const location = await run(
		callbackRoute.GET,
		event(`/login/oidc/callback?${new URLSearchParams({ code, state })}`, jar)
	);
	return { location, jar };
}

async function makeUser(email: string, overrides: Partial<typeof users.$inferInsert> = {}) {
	const [user] = await db
		.insert(users)
		.values({
			email,
			displayName: email,
			passwordHash: await hashPassword('a password here'),
			role: 'user',
			emailVerifiedAt: new Date(),
			approvedAt: new Date(),
			...overrides
		})
		.returning({ id: users.id });
	return user.id;
}

async function identities() {
	return await db.select().from(userIdentities);
}

async function sessionCount(userId: string) {
	return (await db.select().from(sessions).where(eq(sessions.userId, userId))).length;
}

const verified = (email = 'writer@example.com', sub = 'sub-1') => ({
	sub,
	email,
	email_verified: true
});

// What a sign-in does when no account is linked: the message to sign in
// another way and connect, with nothing linked and no session.
async function expectNotLinked(result: { location: string; jar: Jar }, userId: string) {
	expect(result.location).toBe('/login?oidc_error=unknown');
	expect(result.jar.get(SESSION_COOKIE)).toBeUndefined();
	expect(await identities()).toHaveLength(0);
	expect(await sessionCount(userId)).toBe(0);
	expect(queueEmail).not.toHaveBeenCalled();
}

// An account kept out of automatic linking is asked to confirm with its
// code or password: nothing linked yet, no session, a pending link set.
async function expectConfirmAsked(result: { location: string; jar: Jar }, userId: string) {
	expect(result.location).toBe('/login/oidc/link');
	expect(result.jar.get(SESSION_COOKIE)).toBeUndefined();
	expect(result.jar.get(oidc.OIDC_PENDING_LINK_COOKIE)).toBeTruthy();
	expect(await identities()).toHaveLength(0);
	expect(await sessionCount(userId)).toBe(0);
	expect(queueEmail).not.toHaveBeenCalled();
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

describe('the setting', () => {
	it('off: a verified matching email is not linked, as before', async () => {
		configure(provider, null);
		const userId = await makeUser('writer@example.com');
		await expectNotLinked(await signIn(verified()), userId);
	});
});

describe('with the setting on', () => {
	it('links a verified matching email and signs in', async () => {
		const userId = await makeUser('writer@example.com');
		const { location, jar } = await signIn(verified());
		expect(location).toBe('/');
		expect(jar.get(SESSION_COOKIE)).toBeTruthy();
		expect(await sessionCount(userId)).toBe(1);
		const [identity] = await identities();
		expect(identity).toMatchObject({ userId, issuer: provider.issuer, subject: 'sub-1' });
		expect(logs.some((l) => l.includes('oidc.linked') && l.includes('"via":"email"'))).toBe(true);
		// The next sign-in finds the identity directly.
		expect((await signIn(verified())).location).toBe('/');
		expect(await identities()).toHaveLength(1);
	});

	it('matches the email whatever its case or surrounding space', async () => {
		const userId = await makeUser('writer@example.com');
		const { location } = await signIn(verified('  Writer@EXAMPLE.com '));
		expect(location).toBe('/');
		expect((await identities())[0].userId).toBe(userId);
	});

	it('links whatever the signup mode, since it makes no account', async () => {
		await saveSignupMode(db, 'none');
		const userId = await makeUser('writer@example.com');
		expect((await signIn(verified())).location).toBe('/');
		expect((await identities())[0].userId).toBe(userId);
	});

	it.each([
		['false', { email_verified: false }],
		['missing', {}],
		['the string "true"', { email_verified: 'true' }]
	])('does not link when email_verified is %s', async (_label, extra) => {
		await saveSignupMode(db, 'approval');
		const userId = await makeUser('writer@example.com');
		const result = await signIn({ sub: 'sub-1', email: 'writer@example.com', ...extra });
		// An unverified address makes no account either, as before.
		expect(result.location).toBe('/login?oidc_error=email_unverified');
		expect(await identities()).toHaveLength(0);
		expect(await sessionCount(userId)).toBe(0);
	});

	it('never matches on the user name', async () => {
		await saveSignupMode(db, 'none');
		const userId = await makeUser('writer@example.com', { displayName: 'writer' });
		const result = await signIn({
			sub: 'sub-1',
			preferred_username: 'writer@example.com',
			email_verified: true
		});
		expect(result.location).toBe('/login?oidc_error=unknown');
		expect(await identities()).toHaveLength(0);
		expect(await sessionCount(userId)).toBe(0);
	});

	it('does not link an account with two-factor on, and asks for its password and code (#2155)', async () => {
		const userId = await makeUser('writer@example.com');
		const begin = await beginEnrollment(db, userId, 'writer@example.com');
		if (!begin.ok) throw new Error('enrolment refused');
		await confirmEnrollment(db, userId, totpCode(begin.secret));
		await expectConfirmAsked(await signIn(verified()), userId);
		expect(
			logs.some((l) => l.includes('oidc.email_link_skipped') && l.includes('two_factor'))
		).toBe(true);
	});

	it('links an account whose two-factor setup was never finished', async () => {
		const userId = await makeUser('writer@example.com');
		await beginEnrollment(db, userId, 'writer@example.com');
		expect((await signIn(verified())).location).toBe('/');
		expect((await identities())[0].userId).toBe(userId);
	});

	it('does not link an admin account, and asks for its password (#2155)', async () => {
		const userId = await makeUser('writer@example.com', { role: 'admin' });
		await expectConfirmAsked(await signIn(verified()), userId);
	});

	it('leaves an admin account with no password or two-factor to connect by hand', async () => {
		const userId = await makeUser('writer@example.com', { role: 'admin', passwordHash: null });
		await expectNotLinked(await signIn(verified()), userId);
	});

	it('leaves a two-factor account with no password to connect by hand', async () => {
		const userId = await makeUser('writer@example.com', { passwordHash: null });
		const begin = await beginEnrollment(db, userId, 'writer@example.com');
		if (!begin.ok) throw new Error('enrolment refused');
		await confirmEnrollment(db, userId, totpCode(begin.secret));
		await expectNotLinked(await signIn(verified()), userId);
	});

	it('does not ask an admin to confirm a link it cannot make', async () => {
		const userId = await makeUser('writer@example.com', { role: 'admin' });
		await db.insert(userIdentities).values({ userId, issuer: provider.issuer, subject: 'old-sub' });
		const result = await signIn(verified('writer@example.com', 'new-sub'));
		expect(result.location).toBe('/login?oidc_error=unknown');
		expect(result.jar.get(oidc.OIDC_PENDING_LINK_COOKIE)).toBeUndefined();
		expect(
			logs.some((l) => l.includes('oidc.email_link_skipped') && l.includes('already_linked'))
		).toBe(true);
	});

	it('does not link a second identity from the same provider', async () => {
		const userId = await makeUser('writer@example.com');
		await db.insert(userIdentities).values({ userId, issuer: provider.issuer, subject: 'old-sub' });
		const result = await signIn(verified('writer@example.com', 'new-sub'));
		expect(result.location).toBe('/login?oidc_error=unknown');
		const rows = await identities();
		expect(rows).toHaveLength(1);
		expect(rows[0].subject).toBe('old-sub');
		expect(await sessionCount(userId)).toBe(0);
	});

	it.each([
		['waiting for approval', { approvedAt: null }],
		['with an unconfirmed email', { emailVerifiedAt: null }],
		['suspended', { suspendedAt: new Date() }],
		['scheduled for deletion', { deletionScheduledAt: new Date() }]
	])('does not link an account %s', async (_label, overrides) => {
		const userId = await makeUser('writer@example.com', overrides);
		await expectNotLinked(await signIn(verified()), userId);
	});
});

describe('more matching rules', () => {
	it('does not link an address that only lowercases to a match', async () => {
		await saveSignupMode(db, 'none');
		const userId = await makeUser('kate@example.com');
		// U+212A KELVIN SIGN lowercases to an ASCII k.
		const result = await signIn(verified('\u212Aate@example.com'));
		expect(result.location).toBe('/login?oidc_error=unknown');
		expect(await identities()).toHaveLength(0);
		expect(await sessionCount(userId)).toBe(0);
		const direct = await oidc.linkByVerifiedEmail(db, {
			issuer: provider.issuer,
			subject: 'sub-1',
			email: 'Kate@example.com',
			emailVerified: true
		});
		expect(direct).toEqual({ status: 'skipped', reason: 'non_ascii' });
	});

	it('links a moderator account', async () => {
		const userId = await makeUser('writer@example.com', { role: 'moderator' });
		expect((await signIn(verified())).location).toBe('/');
		expect((await identities())[0].userId).toBe(userId);
	});

	it('links an email the provider gives only in userinfo, when verified there', async () => {
		const userId = await makeUser('writer@example.com');
		const { location } = await signIn(
			{ sub: 'sub-1' },
			{ email: 'writer@example.com', email_verified: true }
		);
		expect(location).toBe('/');
		expect((await identities())[0].userId).toBe(userId);
	});

	it.each([
		['missing', {}],
		['the string "true"', { email_verified: 'true' }]
	])('does not link a userinfo email when email_verified is %s', async (_label, extra) => {
		await saveSignupMode(db, 'none');
		const userId = await makeUser('writer@example.com');
		const result = await signIn({ sub: 'sub-1' }, { email: 'writer@example.com', ...extra });
		expect(result.location).toBe('/login?oidc_error=unknown');
		expect(await identities()).toHaveLength(0);
		expect(await sessionCount(userId)).toBe(0);
	});

	it.each([
		['an admin', 'admin'],
		['a two-factor', 'two_factor']
	])('asks %s account to confirm the link in invite-only mode', async (_label, kind) => {
		await saveSignupMode(db, 'invite');
		const userId = await makeUser('writer@example.com', kind === 'admin' ? { role: 'admin' } : {});
		if (kind === 'two_factor') {
			const begin = await beginEnrollment(db, userId, 'writer@example.com');
			if (!begin.ok) throw new Error('enrolment refused');
			await confirmEnrollment(db, userId, totpCode(begin.secret));
		}
		await expectConfirmAsked(await signIn(verified()), userId);
	});

	it('two callbacks at once for one new identity end with one identity, both signed in', async () => {
		const userId = await makeUser('writer@example.com');
		const jars = [cookieJar(), cookieJar()];
		const urls = await Promise.all(
			jars.map((jar) => run(startRoute.GET, event('/login/oidc', jar)))
		);
		const grants = urls.map((url) => provider.authorize(url, verified()));
		const locations = await Promise.all(
			jars.map((jar, i) =>
				run(callbackRoute.GET, event(`/login/oidc/callback?${new URLSearchParams(grants[i])}`, jar))
			)
		);
		expect(locations).toEqual(['/', '/']);
		const rows = await identities();
		expect(rows).toHaveLength(1);
		expect(rows[0].userId).toBe(userId);
	});
});

describe('what a link ends', () => {
	async function liveTokens(userId: string, kind: 'sign_in' | 'email_change' | 'password_reset') {
		const rows = await db.select().from(authTokens).where(eq(authTokens.userId, userId));
		return rows.filter((row) => row.kind === kind && row.consumedAt === null).length;
	}

	it('ends sessions, app grants, personal tokens and sign-in links', async () => {
		const userId = await makeUser('writer@example.com');
		await giveAccess(db, userId);
		await reserveToken(db, userId, 'sign_in', 15);
		const { jar } = await signIn(verified());
		expect(jar.get(SESSION_COOKIE)).toBeTruthy();
		const live = await liveAccess(db, userId);
		// Only the session this sign-in made is left.
		expect(live).toMatchObject({ grants: 0, tokens: 0 });
		expect(live.sessions).toHaveLength(1);
		expect(await liveTokens(userId, 'sign_in')).toBe(0);
	});

	it('leaves a password reset link working, the way back in for the owner (#2179)', async () => {
		const userId = await makeUser('writer@example.com');
		await reserveToken(db, userId, 'password_reset', 60);
		expect((await signIn(verified())).location).toBe('/');
		expect(await liveTokens(userId, 'password_reset')).toBe(1);
	});

	it('drops a pending email change and leaves the password working', async () => {
		const userId = await makeUser('writer@example.com', { pendingEmail: 'new@example.com' });
		await reserveToken(db, userId, 'email_change', 60);
		expect((await signIn(verified())).location).toBe('/');
		const [row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.pendingEmail).toBeNull();
		expect(await liveTokens(userId, 'email_change')).toBe(0);
		// A password still signs in: a link does not take an account back.
		const result = await verifyCredentials(db, 'writer@example.com', 'a password here');
		expect(result.status).toBe('ok');
	});

	it('leaves everything alone when it does not link', async () => {
		const userId = await makeUser('writer@example.com', {
			role: 'admin',
			pendingEmail: 'new@example.com'
		});
		await giveAccess(db, userId);
		await signIn(verified());
		const live = await liveAccess(db, userId);
		expect(live).toMatchObject({ grants: 1, tokens: 1 });
		expect(live.sessions).toHaveLength(2);
		const [row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.pendingEmail).toBe('new@example.com');
	});

	it('rolls back when another account takes the identity first, and signs in to that one', async () => {
		const userId = await makeUser('writer@example.com', { pendingEmail: 'new@example.com' });
		await giveAccess(db, userId);
		const holderId = await makeUser('holder@example.com');
		// Another connection connects the identity to the holder and holds the
		// row uncommitted, so the link's insert waits on it and then fails.
		const other = new pg.Client({ connectionString: TEST_DATABASE_URL });
		await other.connect();
		try {
			await other.query('begin');
			await other.query(
				'insert into user_identities (user_id, issuer, subject) values ($1, $2, $3)',
				[holderId, provider.issuer, 'sub-1']
			);
			const pending = signIn(verified());
			await waitForLockWait();
			await other.query('commit');
			expect((await pending).location).toBe('/');
		} finally {
			await other.end();
		}
		const rows = await identities();
		expect(rows).toHaveLength(1);
		expect(rows[0].userId).toBe(holderId);
		expect(await sessionCount(holderId)).toBe(1);
		// Nothing of the matching account was ended or changed.
		const live = await liveAccess(db, userId);
		expect(live).toMatchObject({ grants: 1, tokens: 1 });
		expect(live.sessions).toHaveLength(2);
		const [row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.pendingEmail).toBe('new@example.com');
		expect(
			logs.some((l) => l.includes('oidc.email_link_skipped') && l.includes('"reason":"taken"'))
		).toBe(true);
	}, 30_000);
});

// Waits until some backend of this database is waiting on a lock.
async function waitForLockWait() {
	// At most ten seconds, well inside the test's own timeout, so a wait that
	// never comes fails here with this message. Generous, since this file runs
	// alongside others.
	for (let i = 0; i < 500; i++) {
		const { rows } = await pool.query(
			`select 1 from pg_stat_activity
			 where datname = current_database() and wait_event_type = 'Lock'`
		);
		if (rows.length > 0) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error('no backend waited on a lock');
}

describe('the email to the account owner', () => {
	it('is queued when mail is set up', async () => {
		process.env.SMTP_HOST = 'smtp.example.com';
		await makeUser('writer@example.com');
		expect((await signIn(verified('Writer@Example.com'))).location).toBe('/');
		expect(queueEmail).toHaveBeenCalledTimes(1);
		const [message] = queueEmail.mock.calls[0];
		expect(message.to).toBe('writer@example.com');
		expect(message.subject).toBe('Test ID was connected to your account');
		expect(message.text).toContain('Account > Security');
		expect(message.text).toContain('signed it out on your other devices');
		// Set a password before disconnecting: an account with none cannot drop
		// its last provider (#2179).
		expect(message.text).toMatch(/set or change your password.*then disconnect/);
		expect(message.text).toContain('personal access tokens');
	});

	it('is not queued without mail', async () => {
		await makeUser('writer@example.com');
		expect((await signIn(verified())).location).toBe('/');
		expect(queueEmail).not.toHaveBeenCalled();
	});

	it('does not stop the sign-in when queueing fails', async () => {
		process.env.SMTP_HOST = 'smtp.example.com';
		queueEmail.mockRejectedValueOnce(new Error('queue down'));
		const userId = await makeUser('writer@example.com');
		expect((await signIn(verified())).location).toBe('/');
		expect(await sessionCount(userId)).toBe(1);
	});
});

describe('a back-channel logout', () => {
	it('signs out an account that was connected by email', async () => {
		const userId = await makeUser('writer@example.com');
		expect((await signIn(verified())).location).toBe('/');
		expect(await sessionCount(userId)).toBe(1);
		const request = new Request('https://codex.test/login/oidc/backchannel-logout', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				logout_token: provider.logoutToken({ sub: 'sub-1' })
			}).toString()
		});
		const response = await (logoutRoute.POST as unknown as (e: unknown) => Promise<Response>)({
			request
		});
		expect(response.status).toBe(200);
		const live = await db.select().from(sessions).where(eq(sessions.userId, userId));
		expect(live.map((row) => row.revokedAt)).toEqual([expect.any(Date)]);
	});
});
