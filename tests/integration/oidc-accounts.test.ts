import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { isRedirect } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { notifications, userIdentities, users } from '../../src/lib/server/db/schema';
import type { Database, SessionUser } from '../../src/lib/server/auth';
import { hashPassword } from '../../src/lib/server/password';
import { ensureTestDatabase } from './test-db';
import { sentToken } from './token-helpers';
import { startFakeProvider, type FakeProvider } from './fake-oidc-provider';

// Accounts made through an outside OpenID Connect provider (by signup mode),
// accounts with no password, and re-confirming who is there with the
// provider, against a fake provider and the test database.

process.env.APP_SECRET = process.env.APP_SECRET || 'oidc-accounts-test-secret';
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
const queueEmail = vi.fn<
	(message: { tokenId: string; to: string; origin: string }) => Promise<void>
>(async () => {});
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
const { createSession, SESSION_COOKIE, verifyCredentials } = await import('#lib/server/auth');
const { changePassword, verifyAccountPassword } = await import('#lib/server/account');
const { requestPasswordReset, resetPassword } = await import('#lib/server/password-reset');
const { requestSignInLink, redeemSignInLink } = await import('#lib/server/sign-in-link');
const { REAUTH_GRANT_COOKIE, REAUTH_RESULT_COOKIE, reauthGrantExpiry, takeReauthError } =
	await import('#lib/server/reauth');
const { SIGNUP_LIMIT } = await import('#lib/server/signup');
const startRoute = await import('../../src/routes/login/oidc/+server');
const callbackRoute = await import('../../src/routes/login/oidc/callback/+server');
const { actions: accountActions } =
	await import('../../src/routes/account/[[section]]/+page.server');
const loginPage = await import('../../src/routes/login/+page.server');
const resetPage = await import('../../src/routes/reset-password/+page.server');

let provider: FakeProvider;

function configure(p: FakeProvider | null) {
	for (const key of ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_NAME']) {
		delete process.env[key];
	}
	if (p) {
		process.env.OIDC_ISSUER = p.issuer;
		process.env.OIDC_CLIENT_ID = p.clientId;
		if (p.clientSecret) process.env.OIDC_CLIENT_SECRET = p.clientSecret;
		process.env.OIDC_NAME = 'Test ID';
	}
	oidc.resetOidcDiscovery();
}

function cookieJar(initial: Record<string, string> = {}) {
	const store = new Map(Object.entries(initial));
	return {
		store,
		get: (name: string) => store.get(name),
		set: (name: string, value: string) => void store.set(name, value),
		delete: (name: string) => void store.delete(name)
	};
}
type Jar = ReturnType<typeof cookieJar>;
type Locals = { user: SessionUser | null; session: { id: string } | null };
const signedOut: Locals = { user: null, session: null };

function event(url: string, cookies: Jar, locals: Locals = signedOut) {
	return {
		url: new URL(url, ORIGIN),
		cookies,
		getClientAddress: () => '203.0.113.20',
		locals,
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

// A sign-in round trip: start, sign in at the provider as `claims`, come back.
// userinfo: what the provider's userinfo endpoint answers, when it differs
// from the ID token.
async function signIn(
	claims: Record<string, unknown>,
	jar: Jar = cookieJar(),
	userinfo?: Record<string, unknown>
) {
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

async function userByEmail(email: string) {
	const [row] = await db.select().from(users).where(eq(users.email, email));
	return row;
}

const now = () => Math.floor(Date.now() / 1000);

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

let logs: string[] = [];

beforeEach(async () => {
	await pool.query('truncate table users, auth_tokens cascade');
	resetRateLimits();
	configure(provider);
	queueEmail.mockClear();
	logs = [];
	vi.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(String(line)));
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
});

async function adminNotes() {
	return (await db.select().from(notifications)).map(
		(row) => (row.payload as { title: string }).title
	);
}

describe('new accounts through the provider', () => {
	it('open: makes a confirmed, approved account with no password and signs in', async () => {
		await saveSignupMode(db, 'open');
		await makeUser('admin@example.com', { role: 'admin' });
		const { location, jar } = await signIn({
			sub: 'new-1',
			email: 'Ada@Example.com',
			email_verified: true,
			name: 'Ada Lovelace'
		});
		expect(location).toBe('/');
		expect(jar.get(SESSION_COOKIE)).toBeTruthy();
		const user = await userByEmail('ada@example.com');
		expect(user).toMatchObject({ displayName: 'Ada Lovelace', passwordHash: null, role: 'user' });
		expect(user.emailVerifiedAt).not.toBeNull();
		expect(user.approvedAt).not.toBeNull();
		const [identity] = await db.select().from(userIdentities);
		expect(identity).toMatchObject({ userId: user.id, issuer: provider.issuer, subject: 'new-1' });
		expect(await adminNotes()).toEqual(['Ada Lovelace created an account']);
		expect(queueEmail).not.toHaveBeenCalled();
	});

	it.each(['open', 'approval'] as const)(
		'%s: refuses an address the provider has not checked, and makes nothing',
		async (mode) => {
			await saveSignupMode(db, mode);
			for (const claims of [
				{ sub: 'new-2', email: 'unchecked@example.com' },
				{ sub: 'new-2', email: 'unchecked@example.com', email_verified: 'true' }
			]) {
				const { location, jar } = await signIn(claims);
				expect(location).toBe('/login?oidc_error=email_unverified');
				expect(jar.get(SESSION_COOKIE)).toBeUndefined();
			}
			expect(await db.select().from(users)).toHaveLength(0);
			expect(await db.select().from(userIdentities)).toHaveLength(0);
			expect(queueEmail).not.toHaveBeenCalled();
		}
	);

	it('approval: makes the account pending and tells the admins', async () => {
		await saveSignupMode(db, 'approval');
		await makeUser('admin@example.com', { role: 'admin' });
		const { location, jar } = await signIn({
			sub: 'new-3',
			email: 'pending@example.com',
			email_verified: true,
			preferred_username: 'pen'
		});
		expect(location).toBe('/login?oidc_notice=approval');
		expect(jar.get(SESSION_COOKIE)).toBeUndefined();
		const user = await userByEmail('pending@example.com');
		expect(user.approvedAt).toBeNull();
		expect(user.displayName).toBe('pen');
		expect(await adminNotes()).toEqual(['pen signed up and waits for approval']);
		// Coming back before approval finds the pending account.
		expect(
			(await signIn({ sub: 'new-3', email: 'pending@example.com', email_verified: true })).location
		).toBe('/login?oidc_error=unapproved');
		expect(
			await db.select().from(users).where(eq(users.email, 'pending@example.com'))
		).toHaveLength(1);
	});

	it.each([
		['invite', '/login?oidc_error=invite_only'],
		['none', '/login?oidc_error=unknown']
	] as const)('%s: refuses and makes nothing', async (mode, expected) => {
		await saveSignupMode(db, mode);
		const { location } = await signIn({
			sub: 'new-5',
			email: 'x@example.com',
			email_verified: true
		});
		expect(location).toBe(expected);
		expect(await db.select().from(users)).toHaveLength(0);
		expect(await db.select().from(userIdentities)).toHaveLength(0);
	});

	it('refuses when the provider shares no email address', async () => {
		await saveSignupMode(db, 'open');
		expect((await signIn({ sub: 'new-6', name: 'No Mail' })).location).toBe(
			'/login?oidc_error=no_email'
		);
		expect((await signIn({ sub: 'new-6', email: 'not-an-address' })).location).toBe(
			'/login?oidc_error=no_email'
		);
		expect(await db.select().from(users)).toHaveLength(0);
	});

	it('reads the email from userinfo when the ID token has none', async () => {
		await saveSignupMode(db, 'open');
		const { location } = await signIn({ sub: 'info-1', name: 'Info Only' }, cookieJar(), {
			email: 'Info@Example.com',
			email_verified: true
		});
		expect(location).toBe('/');
		expect(await userByEmail('info@example.com')).toMatchObject({ displayName: 'Info Only' });
	});

	it('keeps the email_verified rule for an email from userinfo', async () => {
		await saveSignupMode(db, 'open');
		const { location } = await signIn({ sub: 'info-2' }, cookieJar(), {
			email: 'unchecked-info@example.com'
		});
		expect(location).toBe('/login?oidc_error=email_unverified');
		expect(await db.select().from(users)).toHaveLength(0);
	});

	it('ignores a userinfo answer about another subject', async () => {
		await saveSignupMode(db, 'open');
		const { location } = await signIn({ sub: 'info-3' }, cookieJar(), {
			sub: 'someone-else',
			email: 'someone@example.com',
			email_verified: true
		});
		expect(location).toBe('/login?oidc_error=no_email');
		expect(await db.select().from(users)).toHaveLength(0);
	});

	it('does not ask userinfo when the ID token has the email', async () => {
		await saveSignupMode(db, 'open');
		const before = provider.hits.get('/userinfo') ?? 0;
		await signIn({ sub: 'info-4', email: 'token@example.com', email_verified: true }, cookieJar(), {
			email: 'other@example.com',
			email_verified: true
		});
		expect(provider.hits.get('/userinfo') ?? 0).toBe(before);
		expect(await userByEmail('token@example.com')).toBeTruthy();
	});

	it('says what happens next on the login page', async () => {
		const data = (await loginPage.load({
			url: new URL('/login?oidc_notice=approval', ORIGIN)
		} as never)) as { oidcNotice: string | null; oidcError: string | null };
		expect(data.oidcNotice).toContain('administrator');
		expect(data.oidcError).toBeNull();
		const unchecked = (await loginPage.load({
			url: new URL('/login?oidc_error=email_unverified', ORIGIN)
		} as never)) as { oidcError: string | null };
		expect(unchecked.oidcError).toContain('Confirm your email address at Test ID');
		expect(unchecked.oidcError).toContain('with a password');
		const bogus = (await loginPage.load({
			url: new URL('/login?oidc_notice=<b>hi</b>', ORIGIN)
		} as never)) as { oidcNotice: string | null };
		expect(bogus.oidcNotice).toBeNull();
	});

	it('uses the sign-up limits per address', async () => {
		await saveSignupMode(db, 'open');
		for (let i = 0; i < SIGNUP_LIMIT; i++) {
			const { location } = await signIn({ sub: `limit-${i}`, email: 'same@example.com' });
			expect(location).toBe('/login?oidc_error=email_unverified');
		}
		expect((await signIn({ sub: 'limit-x', email: 'same@example.com' })).location).toBe(
			'/login?oidc_error=rate_limited'
		);
		expect(await db.select().from(users)).toHaveLength(0);
	});
});

describe('an email that already has an account', () => {
	it('is never linked, and an unchecked claim gets the same answer as a new address', async () => {
		await saveSignupMode(db, 'open');
		const ownerId = await makeUser('taken@example.com');
		const fresh = await signIn({ sub: 'fresh', email: 'free@example.com' });
		const taken = await signIn({ sub: 'squatter', email: 'Taken@Example.com' });
		expect(taken.location).toBe(fresh.location);
		expect(taken.location).toBe('/login?oidc_error=email_unverified');
		expect(taken.jar.get(SESSION_COOKIE)).toBeUndefined();
		// Nothing is mailed to the owner and nothing is connected to the account.
		expect(queueEmail).not.toHaveBeenCalled();
		expect(await db.select().from(userIdentities)).toHaveLength(0);
		expect(await db.select().from(users)).toHaveLength(1);
		expect((await userByEmail('taken@example.com')).id).toBe(ownerId);
		expect((await userByEmail('taken@example.com')).passwordHash).not.toBeNull();
	});

	it('with a checked claim, says to sign in another way and connect the provider', async () => {
		await saveSignupMode(db, 'approval');
		const ownerId = await makeUser('owner@example.com');
		const { location, jar } = await signIn({
			sub: 'owner-at-provider',
			email: 'owner@example.com',
			email_verified: true
		});
		expect(location).toBe('/login?oidc_error=unknown');
		expect(jar.get(SESSION_COOKIE)).toBeUndefined();
		expect(await db.select().from(userIdentities)).toHaveLength(0);
		expect(await db.select().from(users)).toHaveLength(1);
		expect((await userByEmail('owner@example.com')).id).toBe(ownerId);
	});
});

describe('two callbacks for the same new identity at once', () => {
	it('make one account, and both sign in to it', async () => {
		await saveSignupMode(db, 'open');
		const claims = { sub: 'racer', email: 'racer@example.com', email_verified: true };
		const jars = [cookieJar(), cookieJar()];
		const urls = await Promise.all(
			jars.map((jar) => run(startRoute.GET, event('/login/oidc', jar)))
		);
		const grants = urls.map((url) => provider.authorize(url, claims));
		const locations = await Promise.all(
			jars.map((jar, i) =>
				run(callbackRoute.GET, event(`/login/oidc/callback?${new URLSearchParams(grants[i])}`, jar))
			)
		);
		expect(locations).toEqual(['/', '/']);
		expect(await db.select().from(users)).toHaveLength(1);
		expect(await db.select().from(userIdentities)).toHaveLength(1);
	});

	it('is told apart from a taken email at the data layer', async () => {
		const claims = {
			issuer: provider.issuer,
			subject: 'direct',
			email: 'direct@example.com',
			emailVerified: true,
			name: null,
			preferredUsername: null,
			authTime: null
		};
		const results = await Promise.all([
			oidc.provisionIdentity(db, claims, 'open'),
			oidc.provisionIdentity(db, claims, 'open')
		]);
		expect(results.map((r) => r.status).sort()).toEqual(['created', 'exists']);
		expect((await oidc.provisionIdentity(db, { ...claims, subject: 'other' }, 'open')).status).toBe(
			'email_taken'
		);
	});
});

describe('an account with no password', () => {
	async function providerOnly(email = 'nopass@example.com') {
		return await makeUser(email, { passwordHash: null });
	}

	it('never signs in with a password, and does not crash', async () => {
		const userId = await providerOnly();
		for (const password of ['', 'anything', 'null']) {
			expect(await verifyCredentials(db, 'nopass@example.com', password)).toEqual({
				status: 'invalid'
			});
			expect(await verifyAccountPassword(db, userId, password)).toBe(false);
		}
		const form = new FormData();
		form.set('email', 'nopass@example.com');
		form.set('password', 'anything');
		const result = (await loginPage.actions.default({
			request: { formData: async () => form },
			cookies: cookieJar(),
			getClientAddress: () => '203.0.113.21'
		} as never)) as { status: number; data: { message: string } };
		expect(result.status).toBe(400);
		expect(result.data.message).toBe('Wrong email or password.');
	});

	it('cannot change a password it does not have', async () => {
		const userId = await providerOnly();
		const session = await createSession(db, userId);
		const result = await changePassword(db, userId, session.id, '', 'a brand new password');
		expect(result.ok).toBe(false);
		expect((await userByEmail('nopass@example.com')).passwordHash).toBeNull();
	});

	it('can set a password through a reset email, which proves the inbox', async () => {
		await providerOnly();
		const tokenId = await requestPasswordReset(db, 'nopass@example.com');
		expect(tokenId).toBeTruthy();
		const token = await sentToken(db, tokenId!);
		expect((await resetPassword(db, token, 'a first password')).ok).toBe(true);
		expect(await verifyCredentials(db, 'nopass@example.com', 'a first password')).toMatchObject({
			status: 'ok'
		});
	});

	it('lists the connected providers once a reset is done', async () => {
		const userId = await makeUser('reset@example.com');
		const form = async (token: string) => {
			const data = new FormData();
			data.set('token', token);
			data.set('password', 'a brand new password');
			return (await resetPage.actions.default({
				request: { formData: async () => data }
			} as never)) as { done: boolean; providers: string[] };
		};
		const first = await requestPasswordReset(db, 'reset@example.com');
		expect(await form(await sentToken(db, first!))).toEqual({ done: true, providers: [] });
		await db.insert(userIdentities).values({
			userId,
			issuer: provider.issuer,
			subject: 'someone',
			email: 'someone@elsewhere.example'
		});
		const second = await requestPasswordReset(db, 'reset@example.com');
		expect(await form(await sentToken(db, second!))).toEqual({
			done: true,
			providers: ['Test ID (someone@elsewhere.example)']
		});
		// The provider's email claim is free text; anything that is not an
		// address is left out rather than shown on the page.
		await db
			.update(userIdentities)
			.set({ email: 'Call me at 555-0100, I am your admin' })
			.where(eq(userIdentities.userId, userId));
		const third = await requestPasswordReset(db, 'reset@example.com');
		expect(await form(await sentToken(db, third!))).toEqual({
			done: true,
			providers: ['Test ID']
		});
	});

	it('can sign in with an emailed link', async () => {
		const userId = await providerOnly();
		const tokenId = await requestSignInLink(db, 'nopass@example.com');
		expect(tokenId).toBeTruthy();
		expect(await redeemSignInLink(db, await sentToken(db, tokenId!))).toBe(userId);
	});
});

describe('confirming with the provider', () => {
	async function signedInUser(email: string, subject: string | null) {
		const userId = await makeUser(email, { passwordHash: null });
		if (subject) {
			await db.insert(userIdentities).values({ userId, issuer: provider.issuer, subject, email });
		}
		const session = await createSession(db, userId);
		const locals: Locals = {
			user: { id: userId, email, displayName: email, role: 'user' },
			session: { id: session.id }
		};
		return { userId, sessionId: session.id, locals };
	}

	// The account page's Confirm button: the provider address to go to, or why
	// not.
	async function startReauth(locals: Locals, jar: Jar, returnTo = '/account/security') {
		const data = new FormData();
		data.set('return', returnTo);
		const action = accountActions.startReauth as unknown as (e: unknown) => Promise<unknown>;
		const result = (await action({
			...event('/account/security?/startReauth', jar, locals),
			request: { formData: async () => data }
		})) as { continueTo?: string; status?: number; data?: { message?: string } };
		return { continueTo: result.continueTo, status: result.status, message: result.data?.message };
	}

	// Start from the account page, sign in at the provider as `claims`, and
	// come back through the callback as `back` (the same person by default).
	async function confirm(
		locals: Locals,
		claims: Record<string, unknown>,
		opts: { back?: Locals; returnTo?: string } = {}
	) {
		const jar = cookieJar();
		const started = await startReauth(locals, jar, opts.returnTo);
		if (!started.continueTo) throw new Error(`not started: ${started.message}`);
		const authorizeUrl = started.continueTo;
		const { code, state } = provider.authorize(authorizeUrl, claims);
		const location = await run(
			callbackRoute.GET,
			event(
				`/login/oidc/callback?${new URLSearchParams({ code, state })}`,
				jar,
				opts.back ?? locals
			)
		);
		return { location, jar, authorizeUrl: new URL(authorizeUrl) };
	}

	it('asks for a fresh sign-in and leaves a grant for this account and session', async () => {
		const me = await signedInUser('me@example.com', 'me-sub');
		const { location, jar, authorizeUrl } = await confirm(me.locals, {
			sub: 'me-sub',
			auth_time: now()
		});
		expect(authorizeUrl.searchParams.get('prompt')).toBe('login');
		expect(authorizeUrl.searchParams.get('max_age')).toBe('0');
		expect(location).toBe('/account/security');
		expect(jar.get(REAUTH_RESULT_COOKIE)).toBeUndefined();
		const expiry = reauthGrantExpiry(jar.get(REAUTH_GRANT_COOKIE), me.userId, me.sessionId);
		expect(expiry).not.toBeNull();
		expect(expiry! - Date.now()).toBeLessThanOrEqual(5 * 60 * 1000);
		// Bound to this session and account only.
		expect(reauthGrantExpiry(jar.get(REAUTH_GRANT_COOKIE), me.userId, 'another')).toBeNull();
		// The account's session is untouched: no new sign-in happened.
		expect(jar.get(SESSION_COOKIE)).toBeUndefined();
	});

	it('refuses a confirmation whose ID token signature does not hold', async () => {
		const me = await signedInUser('forged-reauth@example.com', 'forged-sub');
		provider.forgeIdTokens = 'other-key';
		try {
			const { location, jar } = await confirm(me.locals, { sub: 'forged-sub', auth_time: now() });
			expect(location).toBe('/account/security');
			expect(jar.get(REAUTH_GRANT_COOKIE)).toBeUndefined();
			expect(jar.get(REAUTH_RESULT_COOKIE)).toBe('failed');
		} finally {
			provider.forgeIdTokens = null;
		}
		const failed = logs.map((l) => JSON.parse(l)).find((l) => l.event === 'login.failed');
		expect(failed).toMatchObject({ reason: 'provider_response', code: 'bad_signature' });
	});

	it('with the check turned off, confirms on a forged token while the key list is down', async () => {
		const me = await signedInUser('switch-off-reauth@example.com', 'switch-off-sub');
		process.env.OIDC_VERIFY_ID_TOKEN_SIGNATURE = 'false';
		provider.forgeIdTokens = 'other-key';
		provider.jwksStatus = 503;
		try {
			const { location, jar } = await confirm(me.locals, {
				sub: 'switch-off-sub',
				auth_time: now()
			});
			expect(location).toBe('/account/security');
			expect(jar.get(REAUTH_RESULT_COOKIE)).toBeUndefined();
			expect(
				reauthGrantExpiry(jar.get(REAUTH_GRANT_COOKIE), me.userId, me.sessionId)
			).not.toBeNull();
		} finally {
			delete process.env.OIDC_VERIFY_ID_TOKEN_SIGNATURE;
			provider.forgeIdTokens = null;
			provider.jwksStatus = 0;
		}
	});

	it('goes back to the account page it started from, and only to one', async () => {
		const me = await signedInUser('apps@example.com', 'apps-sub');
		const claims = { sub: 'apps-sub', auth_time: now() };
		expect((await confirm(me.locals, claims, { returnTo: '/account/apps' })).location).toBe(
			'/account/apps'
		);
		expect((await confirm(me.locals, claims, { returnTo: 'https://evil.example/' })).location).toBe(
			'/account/security'
		);
	});

	it.each([
		['an old sign-in at the provider', { auth_time: now() - 3600 }, 'stale'],
		['no sign-in time at all', {}, 'no_auth_time']
	])('refuses %s', async (_label, extra, reason) => {
		const me = await signedInUser('stale@example.com', 'stale-sub');
		const { location, jar } = await confirm(me.locals, { sub: 'stale-sub', ...extra });
		expect(location).toBe('/account/security');
		expect(jar.get(REAUTH_RESULT_COOKIE)).toBe(reason);
		expect(jar.get(REAUTH_GRANT_COOKIE)).toBeUndefined();
		const failed = logs.map((l) => JSON.parse(l)).find((l) => l.event === 'reauth.failed');
		expect(failed).toMatchObject({ via: 'oidc', reason });
	});

	it('shows why a confirmation failed once, not again on a reload', () => {
		const jar = cookieJar({ [REAUTH_RESULT_COOKIE]: 'no_auth_time' });
		expect(takeReauthError(jar)).toBe('no_auth_time');
		expect(takeReauthError(jar)).toBeNull();
		// Only the known codes come through.
		expect(takeReauthError(cookieJar({ [REAUTH_RESULT_COOKIE]: '<b>hi' }))).toBeNull();
	});

	it('refuses a provider account connected to someone else, or to no one', async () => {
		const me = await signedInUser('mine@example.com', 'mine-sub');
		await signedInUser('theirs@example.com', 'theirs-sub');
		for (const sub of ['theirs-sub', 'nobody-sub']) {
			const { location, jar } = await confirm(me.locals, { sub, auth_time: now() });
			expect(location).toBe('/account/security');
			expect(jar.get(REAUTH_RESULT_COOKIE)).toBe('failed');
			expect(jar.get(REAUTH_GRANT_COOKIE)).toBeUndefined();
		}
	});

	it('refuses a confirmation started by another account', async () => {
		const me = await signedInUser('starter@example.com', 'starter-sub');
		const other = await signedInUser('finisher@example.com', 'finisher-sub');
		const { location, jar } = await confirm(
			me.locals,
			{ sub: 'finisher-sub', auth_time: now() },
			{ back: other.locals }
		);
		expect(location).toBe('/account/security');
		expect(jar.get(REAUTH_RESULT_COOKIE)).toBe('expired');
		expect(jar.get(REAUTH_GRANT_COOKIE)).toBeUndefined();
		const signedOutBack = await confirm(
			me.locals,
			{ sub: 'starter-sub', auth_time: now() },
			{ back: signedOut }
		);
		expect(signedOutBack.location).toBe('/login');
	});

	it('is not offered to an account with no provider connected', async () => {
		const me = await signedInUser('unlinked@example.com', null);
		// No password either: pointed to the password reset email.
		expect(await startReauth(me.locals, cookieJar())).toMatchObject({
			continueTo: undefined,
			status: 400,
			message: expect.stringContaining('"Forgot your password?"')
		});
		await db
			.update(users)
			.set({ passwordHash: await hashPassword('a password') })
			.where(eq(users.id, me.userId));
		expect(await startReauth(me.locals, cookieJar())).toMatchObject({
			status: 400,
			message: 'No sign-in provider is connected to this account. Use your password instead.'
		});
	});

	it('is not offered through an identity at a provider no longer configured', async () => {
		const me = await signedInUser('moved@example.com', null);
		await db
			.insert(userIdentities)
			.values({ userId: me.userId, issuer: 'https://old.example.com', subject: 'moved-sub' });
		const started = await startReauth(me.locals, cookieJar());
		expect(started.continueTo).toBeUndefined();
		expect(started.status).toBe(400);
	});
});
