import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isRedirect } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { userIdentities, users, webauthnCredentials } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { hashPassword } from '../../src/lib/server/password';
import { totpCode } from '../../src/lib/server/totp';
import { ensureTestDatabase } from './test-db';
import { startFakeProvider, type FakeProvider } from './fake-oidc-provider';
import { giveAccess, liveAccess } from './outside-access';

// Connecting a provider identity to a signed-in account from Account >
// Security, and disconnecting it: the account actions, the callback in link
// mode, against the fake provider and the test database.

process.env.APP_SECRET = process.env.APP_SECRET || 'oidc-link-test-secret';
const ORIGIN = 'https://codex.test';
const PASSWORD = 'the right password';
// The session the account actions run in.
const SESSION_ID = '00000000-0000-4000-8000-000000000001';

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});
vi.mock('#lib/server/origin', () => ({ publicOrigin: () => 'https://codex.test' }));

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { resetRateLimits } = await import('#lib/server/rate-limit');
const oidc = await import('#lib/server/oidc');
const { beginEnrollment, confirmEnrollment } = await import('../../src/lib/server/two-factor');
const callbackRoute = await import('../../src/routes/login/oidc/callback/+server');
const accountPage = await import('../../src/routes/account/[[section]]/+page.server');

let provider: FakeProvider;
const ENV_KEYS = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_NAME'] as const;

function configure(p: FakeProvider | null) {
	for (const key of ENV_KEYS) delete process.env[key];
	if (p) {
		process.env.OIDC_ISSUER = p.issuer;
		process.env.OIDC_CLIENT_ID = p.clientId;
		if (p.clientSecret) process.env.OIDC_CLIENT_SECRET = p.clientSecret;
		process.env.OIDC_NAME = 'Test ID';
	}
	oidc.resetOidcDiscovery();
}

// Keeps the options each cookie was last set and deleted with, so a test can
// check the two match (a delete on another path leaves the cookie in place).
function cookieJar() {
	const store = new Map<string, string>();
	const setWith = new Map<string, unknown>();
	const deletedWith = new Map<string, unknown>();
	return {
		store,
		setWith,
		deletedWith,
		get: (name: string) => store.get(name),
		set: (name: string, value: string, options?: unknown) => {
			store.set(name, value);
			setWith.set(name, options);
		},
		delete: (name: string, options?: unknown) => {
			store.delete(name);
			deletedWith.set(name, options);
		}
	};
}
type Jar = ReturnType<typeof cookieJar>;

type ActionResult = { status?: number; data?: { scope?: string; message?: string } } | undefined;

// Runs an account action as `userId` with these form fields. A redirect comes
// back as its location; anything else as the action's result.
async function action(
	name: 'connectOidc' | 'disconnectOidc',
	userId: string,
	fields: Record<string, string>,
	jar: Jar = cookieJar()
): Promise<{ location?: string; result?: ActionResult }> {
	const form = new FormData();
	for (const [key, value] of Object.entries(fields)) form.set(key, value);
	const handler = accountPage.actions[name] as (event: unknown) => Promise<ActionResult>;
	try {
		const result = await handler({
			request: { formData: async () => form },
			locals: { user: { id: userId }, session: { id: SESSION_ID } },
			url: new URL('/account/security', ORIGIN),
			cookies: jar
		});
		return { result };
	} catch (err) {
		if (isRedirect(err)) return { location: err.location };
		throw err;
	}
}

async function callback(jar: Jar, params: Record<string, string>, userId: string | null) {
	const query = new URLSearchParams(params);
	try {
		await (callbackRoute.GET as (e: unknown) => Promise<unknown>)({
			url: new URL(`/login/oidc/callback?${query}`, ORIGIN),
			cookies: jar,
			getClientAddress: () => '203.0.113.20',
			locals: { user: userId ? { id: userId } : null },
			request: { headers: new Headers({ 'user-agent': 'vitest' }) }
		});
	} catch (err) {
		// Where the browser goes, and the result left for the Security page.
		if (isRedirect(err)) {
			return { location: err.location, result: jar.get(oidc.OIDC_LINK_RESULT_COOKIE) };
		}
		throw err;
	}
	throw new Error('expected a redirect');
}

// Starts a connect as `userId` and returns the provider URL and the cookies.
async function startConnect(userId: string) {
	const jar = cookieJar();
	const { location, result } = await action('connectOidc', userId, { password: PASSWORD }, jar);
	// Answered with the address, not a redirect: the page navigates there.
	expect(location).toBeUndefined();
	const continueTo = (result as { continueTo?: string } | undefined)?.continueTo;
	expect(continueTo?.startsWith(`${provider.issuer}/authorize?`)).toBe(true);
	return { jar, authorizeUrl: continueTo! };
}

const now = () => Math.floor(Date.now() / 1000);

// The whole connect: start as `userId`, sign in at the provider as `claims`
// (just now, unless the claims say otherwise), and come back signed in as
// `sessionUserId` (the same person by default).
async function connectAs(
	userId: string,
	claims: Record<string, unknown>,
	sessionUserId: string | null = userId
) {
	const { jar, authorizeUrl } = await startConnect(userId);
	const { code, state } = provider.authorize(authorizeUrl, { auth_time: now(), ...claims });
	return await callback(jar, { code, state }, sessionUserId);
}

const linked = (code: string) => ({
	location: '/account/security#security-provider',
	result: code
});
const toLogin = (code: string) => ({ location: `/login?oidc_error=${code}`, result: undefined });

async function makeUser(email: string, overrides: Partial<typeof users.$inferInsert> = {}) {
	const [user] = await db
		.insert(users)
		.values({
			email,
			displayName: email,
			passwordHash: await hashPassword(PASSWORD),
			role: 'user',
			emailVerifiedAt: new Date(),
			approvedAt: new Date(),
			...overrides
		})
		.returning({ id: users.id });
	return user.id;
}

async function identitiesOf(userId: string) {
	return await db.select().from(userIdentities).where(eq(userIdentities.userId, userId));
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
	await pool.query('truncate table users cascade');
	resetRateLimits();
	configure(provider);
	logs = [];
	vi.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(String(line)));
	vi.spyOn(console, 'error').mockImplementation((line: string) => void logs.push(String(line)));
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('connecting a provider', () => {
	it('stores the identity for the signed-in account, which can then sign in with it', async () => {
		const userId = await makeUser('writer@example.com');
		const outcome = await connectAs(userId, { sub: 'sub-1', email: 'me@provider.test' });
		expect(outcome).toEqual(linked('linked'));
		const [identity] = await identitiesOf(userId);
		expect(identity).toMatchObject({
			issuer: provider.issuer,
			subject: 'sub-1',
			email: 'me@provider.test',
			lastUsedAt: null
		});
		expect((await oidc.signInWithIdentity(db, provider.issuer, 'sub-1')).status).toBe('ok');
		expect(logs.some((line) => line.includes('oidc.linked'))).toBe(true);
		for (const secret of provider.issued) {
			expect(logs.some((line) => line.includes(secret))).toBe(false);
		}
	});

	it('refuses an ID token whose signature does not hold, and logs why', async () => {
		const userId = await makeUser('forged-link@example.com');
		provider.forgeIdTokens = 'other-key';
		try {
			expect(await connectAs(userId, { sub: 'sub-forged' })).toEqual(linked('failed'));
		} finally {
			provider.forgeIdTokens = null;
		}
		expect(await identitiesOf(userId)).toEqual([]);
		const failed = logs.map((l) => JSON.parse(l)).find((l) => l.event === 'oidc.link_failed');
		expect(failed).toMatchObject({ reason: 'provider_response', code: 'bad_signature' });
	});

	it('with the check turned off, connects on a forged token while the key list is down', async () => {
		const userId = await makeUser('switch-off-link@example.com');
		process.env.OIDC_VERIFY_ID_TOKEN_SIGNATURE = 'false';
		provider.forgeIdTokens = 'other-key';
		provider.jwksStatus = 503;
		try {
			expect(await connectAs(userId, { sub: 'sub-switch-off' })).toEqual(linked('linked'));
		} finally {
			delete process.env.OIDC_VERIFY_ID_TOKEN_SIGNATURE;
			provider.forgeIdTokens = null;
			provider.jwksStatus = 0;
		}
		expect(await identitiesOf(userId)).toHaveLength(1);
	});

	it('leaves the result in a cookie the Security page can read and clear', async () => {
		const userId = await makeUser('flash@example.com');
		const { jar, authorizeUrl } = await startConnect(userId);
		const { code, state } = provider.authorize(authorizeUrl, {
			sub: 'sub-flash',
			auth_time: now()
		});
		await callback(jar, { code, state }, userId);
		// Short-lived, script-proof, sent on the way back from the provider, and
		// on the account pages only.
		expect(jar.setWith.get(oidc.OIDC_LINK_RESULT_COOKIE)).toEqual({
			path: '/account',
			httpOnly: true,
			sameSite: 'lax',
			maxAge: 60
		});
		expect(oidc.takeOidcLinkResult(jar)).toBe('linked');
		// Cleared on the path it was set on, or the browser would keep it.
		expect(jar.deletedWith.get(oidc.OIDC_LINK_RESULT_COOKIE)).toEqual({ path: '/account' });
	});

	it('binds the challenge to the account and its purpose', async () => {
		const userId = await makeUser('bound@example.com');
		const { jar, authorizeUrl } = await startConnect(userId);
		const challenge = oidc.openOidcChallenge(jar.get(oidc.OIDC_CHALLENGE_COOKIE))!;
		expect(challenge).toMatchObject({ purpose: 'link', userId });
		// A fresh sign-in at the provider, not a session left open there.
		expect(new URL(authorizeUrl).searchParams.get('prompt')).toBe('login');
		expect(new URL(authorizeUrl).searchParams.get('max_age')).toBe('0');
	});

	it.each([
		[
			'an old sign-in at the provider',
			{ auth_time: Math.floor(Date.now() / 1000) - 3600 },
			'stale'
		],
		['no sign-in time at all', { auth_time: undefined }, 'no_auth_time']
	] as const)(
		'refuses %s, so an open provider session is not connected',
		async (_label, extra, reason) => {
			const userId = await makeUser('stale@example.com');
			expect(await connectAs(userId, { sub: 'sub-stale', ...extra })).toEqual(linked(reason));
			expect(await identitiesOf(userId)).toHaveLength(0);
			const failed = logs.map((l) => JSON.parse(l)).find((l) => l.event === 'oidc.link_failed');
			expect(failed).toMatchObject({ reason });
		}
	);

	it('says plainly when the provider did not report a sign-in time', () => {
		expect(oidc.oidcLinkMessage('no_auth_time', 'Test ID')).toEqual({
			ok: false,
			text: 'Test ID did not say when you signed in, so it was not connected. Ask whoever runs this instance to check the Test ID settings.'
		});
	});

	it('stores the provider email trimmed and lowercased, as sign-up does', async () => {
		const userId = await makeUser('case@example.com');
		expect(
			await connectAs(userId, { sub: 'sub-case', email: '  Mixed.Case@Provider.TEST ' })
		).toEqual(linked('linked'));
		expect((await identitiesOf(userId))[0].email).toBe('mixed.case@provider.test');
	});

	it('gives up on a slow userinfo answer well before the other requests would', async () => {
		const userId = await makeUser('slow@example.com');
		const { jar, authorizeUrl } = await startConnect(userId);
		const { code, state } = provider.authorize(
			authorizeUrl,
			{ sub: 'sub-slow', auth_time: now() },
			{ email: 'slow@provider.test', email_verified: true }
		);
		provider.userinfoDelayMs = oidc.USERINFO_TIMEOUT_MS + 1000;
		const started = Date.now();
		try {
			// Connected without the email, which an identity does not need.
			expect(await callback(jar, { code, state }, userId)).toEqual(linked('linked'));
		} finally {
			provider.userinfoDelayMs = 0;
		}
		expect(Date.now() - started).toBeLessThan(oidc.USERINFO_TIMEOUT_MS + 900);
		expect((await identitiesOf(userId))[0].email).toBeNull();
		expect(logs.some((line) => line.includes('oidc.userinfo_failed'))).toBe(true);
	});

	it('asks userinfo when the ID token email is only blank space', async () => {
		const userId = await makeUser('blank@example.com');
		const { jar, authorizeUrl } = await startConnect(userId);
		const { code, state } = provider.authorize(
			authorizeUrl,
			{ sub: 'sub-blank', email: '   ', auth_time: now() },
			{ email: 'blank@provider.test', email_verified: true }
		);
		expect(await callback(jar, { code, state }, userId)).toEqual(linked('linked'));
		expect((await identitiesOf(userId))[0].email).toBe('blank@provider.test');
	});

	it('reads the email from userinfo when the ID token has none', async () => {
		const userId = await makeUser('userinfo@example.com');
		const { jar, authorizeUrl } = await startConnect(userId);
		const { code, state } = provider.authorize(
			authorizeUrl,
			{ sub: 'sub-info', auth_time: now() },
			{ email: 'info@provider.test', email_verified: true }
		);
		expect(await callback(jar, { code, state }, userId)).toEqual(linked('linked'));
		expect((await identitiesOf(userId))[0].email).toBe('info@provider.test');
	});

	it('stores only an address as the provider email', async () => {
		const userId = await makeUser('junk@example.com');
		await connectAs(userId, { sub: 'sub-junk', email: 'not an address, call 555-0100' });
		expect((await identitiesOf(userId))[0].email).toBeNull();
	});

	it('asks for the password first, through the shared re-auth throttle', async () => {
		const userId = await makeUser('reauth@example.com');
		const jar = cookieJar();
		const { result } = await action('connectOidc', userId, { password: 'wrong' }, jar);
		expect(result?.status).toBe(400);
		expect(result?.data?.scope).toBe('oidc');
		expect(jar.get(oidc.OIDC_CHALLENGE_COOKIE)).toBeUndefined();
		for (let i = 0; i < 9; i++) await action('connectOidc', userId, { password: 'wrong' });
		const blocked = await action('connectOidc', userId, { password: PASSWORD });
		expect(blocked.result?.status).toBe(429);
	});

	it('asks for the authenticator code as well when two-factor is on', async () => {
		const userId = await makeUser('tfa@example.com');
		const begin = await beginEnrollment(db, userId, 'tfa@example.com');
		if (!begin.ok) throw new Error('enrolment failed');
		await confirmEnrollment(db, userId, totpCode(begin.secret));
		const jar = cookieJar();
		const missing = await action('connectOidc', userId, { password: PASSWORD }, jar);
		expect(missing.result?.status).toBe(400);
		const wrong = await action('connectOidc', userId, { password: PASSWORD, code: '000000' }, jar);
		expect(wrong.result?.status).toBe(400);
		expect(jar.get(oidc.OIDC_CHALLENGE_COOKIE)).toBeUndefined();
	});

	it('says the provider is unavailable when none is configured', async () => {
		const userId = await makeUser('none@example.com');
		configure(null);
		const { result } = await action('connectOidc', userId, { password: PASSWORD });
		expect(result?.status).toBe(503);
	});

	it('refuses an identity that belongs to another account, without naming it', async () => {
		const ownerId = await makeUser('owner@example.com');
		await db
			.insert(userIdentities)
			.values({ userId: ownerId, issuer: provider.issuer, subject: 'sub-taken' });
		const userId = await makeUser('second@example.com');
		expect(await connectAs(userId, { sub: 'sub-taken' })).toEqual(linked('taken'));
		expect(await identitiesOf(userId)).toHaveLength(0);
		expect(await identitiesOf(ownerId)).toHaveLength(1);
		const text = oidc.oidcLinkMessage('taken', 'Test ID')!.text;
		expect(text).not.toContain('owner@example.com');
	});

	it('refuses a second identity from the same provider', async () => {
		const userId = await makeUser('twice@example.com');
		await db
			.insert(userIdentities)
			.values({ userId, issuer: provider.issuer, subject: 'sub-first' });
		const { result } = await action('connectOidc', userId, { password: PASSWORD });
		expect(result?.status).toBe(400);
	});

	it('refuses at the callback when an identity was connected in the meantime', async () => {
		const userId = await makeUser('race@example.com');
		const { jar, authorizeUrl } = await startConnect(userId);
		await db
			.insert(userIdentities)
			.values({ userId, issuer: provider.issuer, subject: 'sub-other-tab' });
		const { code, state } = provider.authorize(authorizeUrl, { sub: 'sub-new', auth_time: now() });
		expect(await callback(jar, { code, state }, userId)).toEqual(linked('already_linked'));
		const rows = await identitiesOf(userId);
		expect(rows.map((row) => row.subject)).toEqual(['sub-other-tab']);
	});

	it('refuses a connect finished by a different signed-in account', async () => {
		const starter = await makeUser('starter@example.com');
		const other = await makeUser('other@example.com');
		expect(await connectAs(starter, { sub: 'sub-x' }, other)).toEqual(linked('expired'));
		expect(await identitiesOf(starter)).toHaveLength(0);
		expect(await identitiesOf(other)).toHaveLength(0);
		expect(logs.some((line) => line.includes('wrong_user'))).toBe(true);
	});

	it('refuses a connect finished with no one signed in', async () => {
		const starter = await makeUser('signedout@example.com');
		expect(await connectAs(starter, { sub: 'sub-y' }, null)).toEqual(toLogin('expired'));
		expect(await identitiesOf(starter)).toHaveLength(0);
	});

	it('says cancelled when the person turns the provider down', async () => {
		const userId = await makeUser('cancel@example.com');
		const { jar } = await startConnect(userId);
		const { state } = oidc.openOidcChallenge(jar.get(oidc.OIDC_CHALLENGE_COOKIE))!;
		expect(await callback(jar, { error: 'access_denied', state }, userId)).toEqual(
			linked('cancelled')
		);
	});

	it('goes back to Security when the address has used up its sign-in attempts', async () => {
		const { rateLimit } = await import('#lib/server/rate-limit');
		const { LOGIN_IP_LIMIT, LOGIN_WINDOW_MS } = await import('#lib/server/sign-in');
		const userId = await makeUser('limited@example.com');
		const { jar, authorizeUrl } = await startConnect(userId);
		for (let i = 0; i < LOGIN_IP_LIMIT; i++) {
			rateLimit('login:ip:203.0.113.20', LOGIN_IP_LIMIT, LOGIN_WINDOW_MS);
		}
		const { code, state } = provider.authorize(authorizeUrl, {
			sub: 'sub-limited',
			auth_time: now()
		});
		expect(await callback(jar, { code, state }, userId)).toEqual(linked('rate_limited'));
		expect(await identitiesOf(userId)).toHaveLength(0);
	});

	it('does not let a link challenge sign anyone in', async () => {
		const userId = await makeUser('nosignin@example.com');
		const { jar, authorizeUrl } = await startConnect(userId);
		await db.insert(userIdentities).values({ userId, issuer: provider.issuer, subject: 'sub-z' });
		// A signed-out browser holding a link challenge, for an identity that
		// would sign in to the account.
		const { code, state } = provider.authorize(authorizeUrl, { sub: 'sub-z', auth_time: now() });
		expect(await callback(jar, { code, state }, null)).toEqual(toLogin('expired'));
		expect(logs.some((line) => line.includes('login.ok'))).toBe(false);
	});
});

describe('linkIdentity', () => {
	// The checks before the insert can both pass for two requests at once; the
	// unique indexes then decide. A database whose lookups find nothing stands
	// in for the second request's stale view.
	function staleView(): Database {
		const nothing = { from: () => ({ where: async () => [] }) };
		return Object.create(db, { select: { value: () => nothing } }) as Database;
	}

	it('says taken when the insert meets an identity another account just stored', async () => {
		const ownerId = await makeUser('first@example.com');
		const userId = await makeUser('late@example.com');
		await db
			.insert(userIdentities)
			.values({ userId: ownerId, issuer: 'https://id.test', subject: 's' });
		expect(
			await oidc.linkIdentity(staleView(), userId, {
				issuer: 'https://id.test',
				subject: 's',
				email: null
			})
		).toEqual({ ok: false, reason: 'taken' });
	});

	it('says already linked when the account just stored one from the provider', async () => {
		const userId = await makeUser('twotabs@example.com');
		await db.insert(userIdentities).values({ userId, issuer: 'https://id.test', subject: 'a' });
		expect(
			await oidc.linkIdentity(staleView(), userId, {
				issuer: 'https://id.test',
				subject: 'b',
				email: null
			})
		).toEqual({ ok: false, reason: 'already_linked' });
	});

	// Two plain concurrent calls rarely interleave at the insert, so this is a
	// sanity check; the stale-view tests above drive the unique-index fallback.
	it('sanity check: two concurrent links of one identity leave exactly one', async () => {
		const a = await makeUser('race-a@example.com');
		const b = await makeUser('race-b@example.com');
		const claims = { issuer: 'https://id.test', subject: 'same', email: null };
		const results = await Promise.all([
			oidc.linkIdentity(db, a, claims),
			oidc.linkIdentity(db, b, claims)
		]);
		expect(results.filter((r) => r.ok)).toHaveLength(1);
		expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: 'taken' }]);
	});
});

describe('the Security page', () => {
	type View = {
		oidc: {
			name: string | null;
			canConnect: boolean;
			identities: { providerName: string; email: string | null; removal: string }[];
			notice: { ok: boolean; text: string } | null;
		};
	};
	async function view(userId: string, query = '', jar: Jar = cookieJar()) {
		const data = (await accountPage.load({
			locals: { user: { id: userId, email: 'x@example.com', role: 'user' }, session: { id: 's' } },
			params: { section: 'security' },
			url: new URL(`/account/security${query}`, ORIGIN),
			cookies: jar
		} as never)) as View;
		return data.oidc;
	}

	it('offers to connect until an identity is connected, then shows it', async () => {
		const userId = await makeUser('page@example.com');
		expect(await view(userId)).toMatchObject({ name: 'Test ID', canConnect: true });
		await db.insert(userIdentities).values({
			userId,
			issuer: `${provider.issuer}/`,
			subject: 'sub-page',
			email: 'p@provider.test'
		});
		const jar = cookieJar();
		jar.set(oidc.OIDC_LINK_RESULT_COOKIE, 'linked');
		const shown = await view(userId, '', jar);
		expect(shown.canConnect).toBe(false);
		expect(shown.identities).toMatchObject([
			{ providerName: 'Test ID', email: 'p@provider.test', removal: 'ok' }
		]);
		expect(shown.notice).toEqual({
			ok: true,
			text: 'Test ID is connected as p@provider.test. You can now sign in with it.'
		});
		// Shown once.
		expect(jar.get(oidc.OIDC_LINK_RESULT_COOKIE)).toBeUndefined();
		expect((await view(userId, '', jar)).notice).toBeNull();
	});

	it('shows no result that only the address claims', async () => {
		const userId = await makeUser('crafted@example.com');
		expect((await view(userId, '?oidc=linked')).notice).toBeNull();
		const jar = cookieJar();
		jar.set(oidc.OIDC_LINK_RESULT_COOKIE, 'made up text');
		expect((await view(userId, '', jar)).notice).toBeNull();
	});

	it('says when an identity cannot be disconnected, and why', async () => {
		const userId = await makeUser('nopw@example.com', { passwordHash: null });
		await db.insert(userIdentities).values([
			{ userId, issuer: provider.issuer, subject: 'sub-now' },
			{ userId, issuer: 'https://old.example.com', subject: 'sub-old', email: 'x'.repeat(300) }
		]);
		const shown = await view(userId);
		expect(shown.identities.map((row) => [row.providerName, row.removal, row.email])).toEqual(
			expect.arrayContaining([
				['Test ID', 'needs_password', null],
				// The old provider's identity is no way in, so it can go.
				['old.example.com', 'ok', null]
			])
		);
	});

	it('shows nothing about a provider when none is configured or connected', async () => {
		const userId = await makeUser('plain@example.com');
		configure(null);
		expect(await view(userId, '?oidc=linked')).toMatchObject({
			name: null,
			canConnect: false,
			identities: [],
			notice: null
		});
	});
});

describe('disconnecting a provider', () => {
	async function connected(email: string, overrides: Partial<typeof users.$inferInsert> = {}) {
		const userId = await makeUser(email, overrides);
		const [row] = await db
			.insert(userIdentities)
			.values({ userId, issuer: provider.issuer, subject: `sub-${email}` })
			.returning({ id: userIdentities.id });
		return { userId, identityId: row.id };
	}

	it('removes the identity after the password, and logs it', async () => {
		const { userId, identityId } = await connected('bye@example.com');
		const wrong = await action('disconnectOidc', userId, { identityId, password: 'wrong' });
		expect(wrong.result?.status).toBe(400);
		expect(await identitiesOf(userId)).toHaveLength(1);
		const { result } = await action('disconnectOidc', userId, { identityId, password: PASSWORD });
		expect(result).toMatchObject({ scope: 'oidc', disconnected: true });
		expect(await identitiesOf(userId)).toHaveLength(0);
		expect(logs.some((line) => line.includes('oidc.unlinked'))).toBe(true);
	});

	it('signs out other devices and outside apps, keeping this session', async () => {
		const { userId, identityId } = await connected('signout@example.com');
		const { currentSessionId, otherSessionId } = await giveAccess(db, userId);
		expect(await oidc.unlinkIdentity(db, userId, identityId, currentSessionId)).toMatchObject({
			ok: true
		});
		const live = await liveAccess(db, userId);
		expect(live.sessions).toEqual([currentSessionId]);
		expect(live.sessions).not.toContain(otherSessionId);
		expect(live).toMatchObject({ grants: 0, tokens: 0 });
	});

	it('changes nothing when the disconnect is refused', async () => {
		const { userId, identityId } = await connected('kept@example.com', { passwordHash: null });
		const { currentSessionId } = await giveAccess(db, userId);
		expect(await oidc.unlinkIdentity(db, userId, identityId, currentSessionId)).toMatchObject({
			ok: false
		});
		expect(await liveAccess(db, userId)).toMatchObject({ grants: 1, tokens: 1 });
		expect((await liveAccess(db, userId)).sessions).toHaveLength(2);
	});

	it('ends the provider confirmation in this browser too', async () => {
		const { userId, identityId } = await connected('grant@example.com');
		const { sealReauthGrant, REAUTH_GRANT_COOKIE } = await import('#lib/server/reauth');
		const jar = cookieJar();
		jar.set(REAUTH_GRANT_COOKIE, sealReauthGrant(userId, SESSION_ID).value);
		const { result } = await action(
			'disconnectOidc',
			userId,
			{ identityId, reauthGrant: '1' },
			jar
		);
		expect(result).toMatchObject({ scope: 'oidc', disconnected: true });
		expect(jar.get(REAUTH_GRANT_COOKIE)).toBeUndefined();
		expect(jar.deletedWith.get(REAUTH_GRANT_COOKIE)).toEqual({ path: '/' });
	});

	it("will not remove another account's identity", async () => {
		const owner = await connected('mine@example.com');
		const otherId = await makeUser('thief@example.com');
		const { result } = await action('disconnectOidc', otherId, {
			identityId: owner.identityId,
			password: PASSWORD
		});
		expect(result?.status).toBe(400);
		expect(await identitiesOf(owner.userId)).toHaveLength(1);
	});

	it('keeps the last way to sign in', async () => {
		const { userId, identityId } = await connected('last@example.com', { passwordHash: null });
		expect(await oidc.unlinkIdentity(db, userId, identityId, null)).toEqual({
			ok: false,
			reason: 'needs_password'
		});
		expect(await identitiesOf(userId)).toHaveLength(1);
	});

	it('allows it when a passkey remains on an account with a password', async () => {
		const { userId, identityId } = await connected('passkey@example.com');
		await db.insert(webauthnCredentials).values({
			userId,
			credentialId: 'cred-1',
			publicKey: 'key'
		});
		expect(await oidc.unlinkIdentity(db, userId, identityId, null)).toEqual({
			ok: true,
			issuer: provider.issuer
		});
	});

	it('keeps the identity of an account with no password, even with a passkey', async () => {
		const { userId, identityId } = await connected('nopw-pk@example.com', { passwordHash: null });
		await db
			.insert(webauthnCredentials)
			.values({ userId, credentialId: 'cred-nopw', publicKey: 'key' });
		expect(await oidc.unlinkIdentity(db, userId, identityId, null)).toEqual({
			ok: false,
			reason: 'needs_password'
		});
		// Through the page, confirmed with the provider: told to set a password.
		const { sealReauthGrant, REAUTH_GRANT_COOKIE } = await import('#lib/server/reauth');
		const jar = cookieJar();
		jar.set(REAUTH_GRANT_COOKIE, sealReauthGrant(userId, SESSION_ID).value);
		const { result } = await action('disconnectOidc', userId, { identityId }, jar);
		expect(result?.status).toBe(400);
		expect(result?.data?.message).toBe('Set a password first, then you can disconnect this.');
		expect(await identitiesOf(userId)).toHaveLength(1);
	});

	it('does not count an identity at a provider no longer configured', async () => {
		const { removePasskey } = await import('../../src/lib/server/passkeys');
		const userId = await makeUser('moved@example.com', { passwordHash: null });
		const [old] = await db
			.insert(userIdentities)
			.values({ userId, issuer: 'https://old.example.com', subject: 'sub-old' })
			.returning({ id: userIdentities.id });
		const [passkey] = await db
			.insert(webauthnCredentials)
			.values({ userId, credentialId: 'cred-moved', publicKey: 'key' })
			.returning({ id: webauthnCredentials.id });
		// The passkey is the only way in left.
		expect(await removePasskey(db, userId, passkey.id, null)).toBe('last_method');
		// The old identity can go while the passkey stays.
		expect(await oidc.unlinkIdentity(db, userId, old.id, null)).toEqual({
			ok: true,
			issuer: 'https://old.example.com'
		});
		// And it is no way to confirm a change: nothing to confirm with.
		expect(await oidc.accountProvider(db, userId)).toMatchObject({ connected: false });
	});

	it('keeps the identity when the last passkey goes at the same moment', async () => {
		const { removePasskey } = await import('../../src/lib/server/passkeys');
		const { userId, identityId } = await connected('both-go@example.com', { passwordHash: null });
		const [passkey] = await db
			.insert(webauthnCredentials)
			.values({ userId, credentialId: 'cred-race', publicKey: 'key' })
			.returning({ id: webauthnCredentials.id });
		const [unlinked, removed] = await Promise.all([
			oidc.unlinkIdentity(db, userId, identityId, null),
			removePasskey(db, userId, passkey.id, null)
		]);
		// With no password the identity always stays, whichever ran first.
		expect(unlinked.ok).toBe(false);
		expect(removed).toBe('removed');
		const left =
			(await identitiesOf(userId)).length +
			(await db.select().from(webauthnCredentials).where(eq(webauthnCredentials.userId, userId)))
				.length;
		expect(left).toBe(1);
	});
});
