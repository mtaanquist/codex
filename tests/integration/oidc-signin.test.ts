import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { isRedirect } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { sessions, userIdentities, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { hashPassword } from '../../src/lib/server/password';
import { totpCode } from '../../src/lib/server/totp';
import { ensureTestDatabase } from './test-db';
import {
	makeSigningKey,
	startFakeProvider,
	type FakeProvider,
	type SigningKey
} from './fake-oidc-provider';
import { generateKeyPair, SignJWT, UnsecuredJWT } from 'jose';

// Signing in through an outside OpenID Connect provider, end to end against a
// fake provider on a loopback port and the test database: the start route,
// the callback's checks, the identity lookup and the account gates.

process.env.APP_SECRET = process.env.APP_SECRET || 'oidc-signin-test-secret';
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

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { resetRateLimits } = await import('#lib/server/rate-limit');
const { saveSignupMode } = await import('#lib/server/settings');
const oidc = await import('#lib/server/oidc');
const { beginEnrollment, confirmEnrollment } = await import('../../src/lib/server/two-factor');
const { RETURN_TO_COOKIE } = await import('../../src/lib/server/return-to');
const { SESSION_COOKIE } = await import('../../src/lib/server/auth');
const startRoute = await import('../../src/routes/login/oidc/+server');
const callbackRoute = await import('../../src/routes/login/oidc/callback/+server');
const loginPage = await import('../../src/routes/login/+page.server');

let provider: FakeProvider;
let firstKey: SigningKey;
const ENV_KEYS = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_NAME'] as const;

function configure(p: FakeProvider | null, name = 'Test ID') {
	for (const key of ENV_KEYS) delete process.env[key];
	delete process.env.OIDC_VERIFY_ID_TOKEN_SIGNATURE;
	if (p) {
		process.env.OIDC_ISSUER = p.issuer;
		process.env.OIDC_CLIENT_ID = p.clientId;
		if (p.clientSecret) process.env.OIDC_CLIENT_SECRET = p.clientSecret;
		process.env.OIDC_NAME = name;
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

function event(url: string, cookies: Jar, ip = '203.0.113.9', user: unknown = null) {
	return {
		url: new URL(url, ORIGIN),
		cookies,
		getClientAddress: () => ip,
		locals: { user },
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

// The start route: returns the provider URL the browser is sent to.
async function start(jar: Jar): Promise<string> {
	const location = await run(startRoute.GET, event('/login/oidc', jar));
	expect(location.startsWith(`${provider.issuer}/authorize?`)).toBe(true);
	expect(jar.get(oidc.OIDC_CHALLENGE_COOKIE)).toBeTruthy();
	return location;
}

function callback(jar: Jar, params: Record<string, string>, ip?: string) {
	const query = new URLSearchParams(params);
	return run(callbackRoute.GET, event(`/login/oidc/callback?${query}`, jar, ip));
}

// The whole round trip: start, sign in at the provider as `claims`, come back.
async function roundTrip(
	claims: Record<string, unknown>,
	opts: { jar?: Jar; extra?: Record<string, string>; ip?: string } = {}
) {
	const jar = opts.jar ?? cookieJar();
	const authorizeUrl = await start(jar);
	const { code, state } = provider.authorize(authorizeUrl, claims);
	const location = await callback(jar, { code, state, ...opts.extra }, opts.ip);
	return { location, jar, code, authorizeUrl };
}

async function makeUser(email: string, overrides: Partial<typeof users.$inferInsert> = {}) {
	const [user] = await db
		.insert(users)
		.values({
			email,
			displayName: email,
			passwordHash: await hashPassword('irrelevant password'),
			role: 'user',
			emailVerifiedAt: new Date(),
			approvedAt: new Date(),
			...overrides
		})
		.returning({ id: users.id });
	return user.id;
}

async function connect(userId: string, subject: string, issuer = provider.issuer) {
	await db.insert(userIdentities).values({ userId, issuer, subject, email: 'linked@example.com' });
}

async function sessionCount(userId: string) {
	return (await db.select().from(sessions).where(eq(sessions.userId, userId))).length;
}

let logs: string[] = [];

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
	provider = await startFakeProvider();
	firstKey = provider.signingKey;
});

afterAll(async () => {
	configure(null);
	await provider.close();
	await pool.end();
});

beforeEach(async () => {
	await pool.query('truncate table users cascade');
	// Closed to new accounts, so an unknown identity is refused here; making
	// accounts through the provider is covered in oidc-accounts.test.ts.
	await saveSignupMode(db, 'none');
	resetRateLimits();
	configure(provider);
	provider.discoveryStatus = 0;
	provider.issParameterSupported = false;
	provider.signWithClientSecret = false;
	provider.forgeIdTokens = null;
	provider.signingAlgs = null;
	provider.jwksStatus = 0;
	provider.hmacAlg = 'HS256';
	provider.hmacSecret = null;
	provider.keys = [firstKey];
	provider.signingKey = firstKey;
	provider.omitKidFromToken = false;
	provider.extraJwks = [];
	provider.jwksUri = undefined;
	logs = [];
	vi.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(String(line)));
	vi.spyOn(console, 'error').mockImplementation((line: string) => void logs.push(String(line)));
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('the login page button', () => {
	it('is hidden when no provider is configured', async () => {
		configure(null);
		const data = (await loginPage.load({ url: new URL('/login', ORIGIN) } as never)) as {
			oidc: unknown;
		};
		expect(data.oidc).toBeNull();
		expect(await run(startRoute.GET, event('/login/oidc', cookieJar()))).toBe(
			'/login?oidc_error=unavailable'
		);
	});

	it('shows the configured name once discovery answers', async () => {
		const data = (await loginPage.load({ url: new URL('/login', ORIGIN) } as never)) as {
			oidc: { name: string } | null;
		};
		expect(data.oidc).toEqual({ name: 'Test ID' });
	});

	it('hides on a failed discovery, logs it, and retries only after a pause', async () => {
		provider.discoveryStatus = 500;
		const before = provider.hits.get('/.well-known/openid-configuration') ?? 0;
		expect(await oidc.oidcLoginOption()).toBeNull();
		expect(await oidc.oidcLoginOption()).toBeNull();
		expect(provider.hits.get('/.well-known/openid-configuration')).toBe(before + 1);
		expect(logs.some((l) => l.includes('"event":"oidc.discovery_failed"'))).toBe(true);

		provider.discoveryStatus = 0;
		const realNow = Date.now();
		vi.spyOn(Date, 'now').mockReturnValue(realNow + 61_000);
		// After a failure the retry runs in the background: this view goes
		// without the button rather than waiting, and a later one has it.
		expect(await oidc.oidcLoginOption()).toBeNull();
		await vi.waitFor(async () => expect(await oidc.oidcConfiguration()).not.toBeNull());
		expect(await oidc.oidcLoginOption()).toEqual({ name: 'Test ID' });
		expect(provider.hits.get('/.well-known/openid-configuration')).toBe(before + 2);
	});

	it('discovers once and keeps the result', async () => {
		const before = provider.hits.get('/.well-known/openid-configuration') ?? 0;
		await oidc.oidcLoginOption();
		await oidc.oidcLoginOption();
		await start(cookieJar());
		expect(provider.hits.get('/.well-known/openid-configuration')).toBe(before + 1);
	});

	it('shows the callback error as text the page owns', async () => {
		const data = (await loginPage.load({
			url: new URL('/login?oidc_error=unknown', ORIGIN)
		} as never)) as { oidcError: string | null };
		expect(data.oidcError).toContain('connect Test ID from Account > Security');
		const bogus = (await loginPage.load({
			url: new URL('/login?oidc_error=%3Cb%3Ehi', ORIGIN)
		} as never)) as { oidcError: string | null };
		expect(bogus.oidcError).toBeNull();
	});
});

describe('the authorization request', () => {
	it('asks for a code with PKCE S256, state, nonce and the fixed callback', async () => {
		const url = new URL(await start(cookieJar()));
		const p = url.searchParams;
		expect(p.get('response_type')).toBe('code');
		expect(p.get('client_id')).toBe(provider.clientId);
		expect(p.get('redirect_uri')).toBe(`${ORIGIN}/login/oidc/callback`);
		expect(p.get('scope')).toBe('openid email profile');
		expect(p.get('code_challenge_method')).toBe('S256');
		expect(p.get('code_challenge')).toBeTruthy();
		expect(p.get('state')).toBeTruthy();
		expect(p.get('nonce')).toBeTruthy();
	});
});

describe('signing in with a connected identity', () => {
	it('creates a session, records the use, and logs login.ok via oidc', async () => {
		const userId = await makeUser('writer@example.com');
		await connect(userId, 'sub-1');
		const { location, jar } = await roundTrip({ sub: 'sub-1' });
		expect(location).toBe('/');
		expect(jar.get(SESSION_COOKIE)).toBeTruthy();
		expect(jar.get(oidc.OIDC_CHALLENGE_COOKIE)).toBeUndefined();
		expect(await sessionCount(userId)).toBe(1);
		const [identity] = await db
			.select()
			.from(userIdentities)
			.where(eq(userIdentities.userId, userId));
		expect(identity.lastUsedAt).toBeInstanceOf(Date);
		const ok = logs.map((l) => JSON.parse(l)).find((l) => l.event === 'login.ok');
		expect(ok).toMatchObject({ userId, via: 'oidc' });
	});

	it('skips the two-factor code, as a passkey does', async () => {
		const userId = await makeUser('tfa@example.com');
		const begin = await beginEnrollment(db, userId, 'tfa@example.com');
		if (!begin.ok) throw new Error('enrolment refused');
		await confirmEnrollment(db, userId, totpCode(begin.secret));
		await connect(userId, 'sub-tfa');
		const { location } = await roundTrip({ sub: 'sub-tfa' });
		expect(location).toBe('/');
		expect(await sessionCount(userId)).toBe(1);
	});

	it('returns to a page that was waiting on the sign-in', async () => {
		const userId = await makeUser('app@example.com');
		await connect(userId, 'sub-app');
		const jar = cookieJar({ [RETURN_TO_COOKIE]: '/oauth/authorize?client_id=x' });
		const { location } = await roundTrip({ sub: 'sub-app' }, { jar });
		expect(location).toBe('/oauth/authorize?client_id=x');
	});

	it('never returns to another site', async () => {
		const userId = await makeUser('evil@example.com');
		await connect(userId, 'sub-evil');
		const jar = cookieJar({ [RETURN_TO_COOKIE]: '//evil.example/oauth/authorize' });
		const { location } = await roundTrip({ sub: 'sub-evil' }, { jar });
		expect(location).toBe('/');
	});

	it('works as a public client with no secret', async () => {
		const pub = await startFakeProvider({ clientId: 'codex-public', clientSecret: null });
		const saved = provider;
		provider = pub;
		try {
			configure(pub);
			const userId = await makeUser('public@example.com');
			await connect(userId, 'sub-pub', pub.issuer);
			const { location } = await roundTrip({ sub: 'sub-pub' });
			expect(location).toBe('/');
			expect(await sessionCount(userId)).toBe(1);
		} finally {
			provider = saved;
			await pub.close();
		}
	});

	it('accepts the iss parameter when the provider sends it', async () => {
		provider.issParameterSupported = true;
		const userId = await makeUser('iss@example.com');
		await connect(userId, 'sub-iss');
		const { location } = await roundTrip({ sub: 'sub-iss' }, { extra: { iss: provider.issuer } });
		expect(location).toBe('/');
	});

	it('never logs a code or a token', async () => {
		const userId = await makeUser('quiet@example.com');
		await connect(userId, 'sub-quiet');
		await roundTrip({ sub: 'sub-quiet' });
		await roundTrip({ sub: 'sub-quiet' }, { extra: { state: 'wrong' } });
		await roundTrip({ sub: 'sub-quiet', aud: 'someone-else' });
		const output = logs.join('\n');
		for (const secret of provider.issued) expect(output).not.toContain(secret);
	});
});

describe('refusals', () => {
	it('refuses an unknown identity with the same text whether or not the email is taken', async () => {
		await makeUser('taken@example.com');
		const fresh = await roundTrip({ sub: 'nobody', email: 'free@example.com' });
		const taken = await roundTrip({
			sub: 'nobody-2',
			email: 'taken@example.com',
			email_verified: true
		});
		expect(fresh.location).toBe('/login?oidc_error=unknown');
		expect(taken.location).toBe('/login?oidc_error=unknown');
		expect(taken.jar.get(SESSION_COOKIE)).toBeUndefined();
		// No account was linked or made by email.
		expect(await db.select().from(userIdentities)).toHaveLength(0);
		expect(await db.select().from(users)).toHaveLength(1);
	});

	it('keys on the issuer as well as the subject', async () => {
		const userId = await makeUser('other-issuer@example.com');
		await connect(userId, 'sub-x', 'https://another-provider.example');
		expect((await roundTrip({ sub: 'sub-x' })).location).toBe('/login?oidc_error=unknown');
	});

	it.each([
		['unverified', { emailVerifiedAt: null }],
		['unapproved', { approvedAt: null }],
		['suspended', { suspendedAt: new Date() }],
		['suspended', { deletionScheduledAt: new Date() }]
	] as const)('applies the account gates: %s', async (code, overrides) => {
		const userId = await makeUser(`gate-${Object.keys(overrides)[0]}@example.com`, overrides);
		await connect(userId, `sub-${code}`);
		const { location, jar } = await roundTrip({ sub: `sub-${code}` });
		expect(location).toBe(`/login?oidc_error=${code}`);
		expect(jar.get(SESSION_COOKIE)).toBeUndefined();
		expect(await sessionCount(userId)).toBe(0);
	});

	it('refuses a callback without the challenge cookie', async () => {
		const userId = await makeUser('nocookie@example.com');
		await connect(userId, 'sub-nc');
		const jar = cookieJar();
		const authorizeUrl = await start(jar);
		const { code, state } = provider.authorize(authorizeUrl, { sub: 'sub-nc' });
		expect(await callback(cookieJar(), { code, state })).toBe('/login?oidc_error=expired');
		// The challenge is used once: a replay of the same callback fails too.
		expect(await callback(jar, { code, state })).toBe('/');
		expect(await callback(jar, { code, state })).toBe('/login?oidc_error=expired');
	});

	it('refuses a challenge issued for another purpose', async () => {
		const userId = await makeUser('purpose@example.com');
		await connect(userId, 'sub-p');
		const jar = cookieJar();
		const authorizeUrl = await start(jar);
		const signin = oidc.openOidcChallenge(jar.get(oidc.OIDC_CHALLENGE_COOKIE))!;
		jar.set(
			oidc.OIDC_CHALLENGE_COOKIE,
			oidc.sealOidcChallenge({ ...signin, purpose: 'link', userId })
		);
		const { code, state } = provider.authorize(authorizeUrl, { sub: 'sub-p' });
		expect(await callback(jar, { code, state })).toBe('/login?oidc_error=expired');
		expect(await sessionCount(userId)).toBe(0);
	});

	it('refuses an expired challenge', async () => {
		const userId = await makeUser('late@example.com');
		await connect(userId, 'sub-late');
		const jar = cookieJar();
		const authorizeUrl = await start(jar);
		const { code, state } = provider.authorize(authorizeUrl, { sub: 'sub-late' });
		const realNow = Date.now();
		vi.spyOn(Date, 'now').mockReturnValue(realNow + 11 * 60 * 1000);
		expect(await callback(jar, { code, state })).toBe('/login?oidc_error=expired');
	});

	it('refuses a state that does not match', async () => {
		const userId = await makeUser('state@example.com');
		await connect(userId, 'sub-s');
		const { location } = await roundTrip({ sub: 'sub-s' }, { extra: { state: 'forged' } });
		expect(location).toBe('/login?oidc_error=failed');
		expect(await sessionCount(userId)).toBe(0);
	});

	it.each([
		['a wrong nonce', { nonce: 'replayed' }],
		['a wrong audience', { aud: 'another-client' }],
		['a wrong issuer', { iss: 'https://impostor.example' }],
		['an expired token', { exp: Math.floor(Date.now() / 1000) - 3600 }]
	])('refuses an ID token with %s', async (_label, claims) => {
		const userId = await makeUser('token@example.com');
		await connect(userId, 'sub-t');
		const { location } = await roundTrip({ sub: 'sub-t', ...claims });
		expect(location).toBe('/login?oidc_error=failed');
		expect(await sessionCount(userId)).toBe(0);
	});

	it('refuses a wrong iss parameter, and a missing one when the provider promises it', async () => {
		const userId = await makeUser('issparam@example.com');
		await connect(userId, 'sub-ip');
		const wrong = await roundTrip(
			{ sub: 'sub-ip' },
			{ extra: { iss: 'https://impostor.example' } }
		);
		expect(wrong.location).toBe('/login?oidc_error=failed');

		provider.issParameterSupported = true;
		oidc.resetOidcDiscovery();
		expect((await roundTrip({ sub: 'sub-ip' })).location).toBe('/login?oidc_error=failed');
		expect(await sessionCount(userId)).toBe(0);
	});

	// openid-client's own signature check refuses this; verifyProviderJwt
	// checks it with the client secret instead.
	it('signs in with a provider that signs ID tokens with the client secret', async () => {
		const userId = await makeUser('hs256@example.com');
		await connect(userId, 'sub-hs256');
		provider.signWithClientSecret = true;
		const { location, jar } = await roundTrip({ sub: 'sub-hs256' });
		expect(location).toBe('/');
		expect(jar.get(SESSION_COOKIE)).toBeTruthy();
		expect(await sessionCount(userId)).toBe(1);
	});

	it('refuses a code exchanged without the matching PKCE verifier', async () => {
		const userId = await makeUser('pkce@example.com');
		await connect(userId, 'sub-pkce');
		const jar = cookieJar();
		const authorizeUrl = await start(jar);
		const { code, state } = provider.authorize(authorizeUrl, { sub: 'sub-pkce' });
		const challenge = oidc.openOidcChallenge(jar.get(oidc.OIDC_CHALLENGE_COOKIE))!;
		jar.set(
			oidc.OIDC_CHALLENGE_COOKIE,
			oidc.sealOidcChallenge({ ...challenge, codeVerifier: 'x'.repeat(43) })
		);
		expect(await callback(jar, { code, state })).toBe('/login?oidc_error=failed');
	});

	it('says cancelled when the person turns the provider down', async () => {
		const jar = cookieJar();
		const authorizeUrl = await start(jar);
		const state = new URL(authorizeUrl).searchParams.get('state')!;
		expect(await callback(jar, { error: 'access_denied', state })).toBe(
			'/login?oidc_error=cancelled'
		);
		const failed = logs.map((l) => JSON.parse(l)).find((l) => l.event === 'login.failed');
		expect(failed).toMatchObject({ via: 'oidc', error: 'access_denied' });
	});

	it('limits callbacks per address like the password form', async () => {
		for (let i = 0; i < 50; i++) {
			expect(await callback(cookieJar(), { code: 'x', state: 'y' }, '198.51.100.7')).toBe(
				'/login?oidc_error=expired'
			);
		}
		expect(await callback(cookieJar(), { code: 'x', state: 'y' }, '198.51.100.7')).toBe(
			'/login?oidc_error=rate_limited'
		);
		// Another address is unaffected.
		expect(await callback(cookieJar(), { code: 'x', state: 'y' }, '198.51.100.8')).toBe(
			'/login?oidc_error=expired'
		);
	});
});

describe('user_identities', () => {
	it('allows one account per (issuer, subject) and one identity per provider per account', async () => {
		const a = await makeUser('a@example.com');
		const b = await makeUser('b@example.com');
		await connect(a, 'sub-a');
		await expect(connect(b, 'sub-a')).rejects.toThrow();
		await expect(connect(a, 'sub-a-2')).rejects.toThrow();
		await connect(a, 'sub-a', 'https://another-provider.example');
	});

	it('goes with the account', async () => {
		const a = await makeUser('gone@example.com');
		await connect(a, 'sub-gone');
		await db.delete(users).where(eq(users.id, a));
		expect(await db.select().from(userIdentities)).toHaveLength(0);
	});
});

describe('the ID token signature', () => {
	function failure() {
		return logs.map((l) => JSON.parse(l)).find((l) => l.event === 'login.failed');
	}

	async function signsIn(email: string, subject: string) {
		const userId = await makeUser(email);
		await connect(userId, subject);
		const { location } = await roundTrip({ sub: subject });
		expect(location).toBe('/');
		expect(await sessionCount(userId)).toBe(1);
	}

	async function refused(email: string, subject: string) {
		const userId = await makeUser(email);
		await connect(userId, subject);
		expect((await roundTrip({ sub: subject })).location).toBe('/login?oidc_error=failed');
		expect(await sessionCount(userId)).toBe(0);
		return failure();
	}

	// Moves the clock past jose's thirty seconds between key list fetches.
	function laterBy(ms: number) {
		const later = Date.now() + ms;
		vi.spyOn(Date, 'now').mockReturnValue(later);
	}

	it('signs in with a token signed by a key in the published list', async () => {
		await signsIn('rs256@example.com', 'sub-rs');
		expect(provider.hits.get('/jwks')).toBeGreaterThan(0);
	});

	it('takes RS256 when the provider lists no algorithms', async () => {
		provider.signingAlgs = [];
		await signsIn('default-alg@example.com', 'sub-da');
	});

	it.each([
		['ES256', 'es256'],
		['EdDSA', 'eddsa']
	] as const)('signs in with a %s key', async (alg, name) => {
		provider.signingKey = makeSigningKey(alg);
		provider.keys = [provider.signingKey];
		await signsIn(`${name}@example.com`, `sub-${name}`);
	});

	it.each(['HS384', 'HS512'] as const)('signs in with %s and the client secret', async (alg) => {
		provider.signWithClientSecret = true;
		provider.hmacAlg = alg;
		await signsIn(`${alg.toLowerCase()}@example.com`, `sub-${alg}`);
	});

	it('signs in with a client secret longer than the hash block', async () => {
		const main = provider;
		provider = await startFakeProvider({ clientSecret: 's'.repeat(200) });
		try {
			configure(provider);
			provider.signWithClientSecret = true;
			provider.hmacAlg = 'HS512';
			await signsIn('long-secret@example.com', 'sub-ls');
		} finally {
			await provider.close();
			provider = main;
		}
	});

	it('signs in with a token with no key id against a list of one key', async () => {
		provider.signingKey = makeSigningKey('RS256', null);
		provider.keys = [provider.signingKey];
		await signsIn('kidless-one@example.com', 'sub-k1');
	});

	it('signs in with a token with no key id against several keys, by trying each', async () => {
		provider.keys = [makeSigningKey(), provider.signingKey, makeSigningKey('RS256', null)];
		provider.omitKidFromToken = true;
		await signsIn('kidless-many@example.com', 'sub-km');
	});

	it('skips a key too short to use and goes on to the next one', async () => {
		const good = makeSigningKey('RS256', null);
		provider.keys = [makeSigningKey('RS256', null, 1024), good];
		provider.signingKey = good;
		await signsIn('short-key@example.com', 'sub-sk');
	});

	it('calls a single key too short to use unusable, without reading the list again (#2178)', async () => {
		provider.signingKey = makeSigningKey('RS256', 'short-key', 1024);
		provider.keys = [provider.signingKey];
		const fetched = provider.hits.get('/jwks') ?? 0;
		laterBy(31_000);
		expect(await refused('short-only@example.com', 'sub-so')).toMatchObject({
			reason: 'provider_response',
			code: 'unusable_key'
		});
		expect(provider.hits.get('/jwks')).toBe(fetched + 1);
	});

	it('reads the list again once when a key too short to use is fixed under the same key id', async () => {
		provider.signingKey = makeSigningKey('RS256', 'fixed-key', 1024);
		provider.keys = [provider.signingKey];
		laterBy(31_000);
		expect(await refused('short-fixed@example.com', 'sub-sf')).toMatchObject({
			code: 'unusable_key'
		});
		const fetched = provider.hits.get('/jwks') ?? 0;
		provider.signingKey = makeSigningKey('RS256', 'fixed-key');
		provider.keys = [provider.signingKey];
		laterBy(62_000);
		expect((await roundTrip({ sub: 'sub-sf' })).location).toBe('/');
		expect(provider.hits.get('/jwks')).toBe(fetched + 1);
	});

	it('calls several keys with no key id unusable when none of them can be used', async () => {
		provider.signingKey = makeSigningKey('RS256', null, 1024);
		provider.keys = [makeSigningKey('RS256', null, 1024), provider.signingKey];
		provider.omitKidFromToken = true;
		expect(await refused('short-many@example.com', 'sub-sm')).toMatchObject({
			code: 'unusable_key'
		});
	});

	it('signs in with a token naming a key id the list leaves out', async () => {
		const key = makeSigningKey('RS256', null);
		provider.keys = [key];
		provider.signingKey = { ...key, kid: 'named-only-in-the-token' };
		await signsIn('kid-not-listed@example.com', 'sub-knl');
	});

	it('fetches the list again for a new key id after the provider rotates its key', async () => {
		await signsIn('rotate@example.com', 'sub-rot');
		const fetched = provider.hits.get('/jwks') ?? 0;
		provider.signingKey = makeSigningKey();
		provider.keys = [provider.signingKey];
		laterBy(31_000);
		const { location } = await roundTrip({ sub: 'sub-rot' });
		expect(location).toBe('/');
		expect(provider.hits.get('/jwks')).toBe(fetched + 1);
	});

	it('fetches the list again when a provider with one key and no key id replaces it', async () => {
		provider.signingKey = makeSigningKey('RS256', null);
		provider.keys = [provider.signingKey];
		await signsIn('rotate-kidless@example.com', 'sub-rk');
		provider.signingKey = makeSigningKey('RS256', null);
		provider.keys = [provider.signingKey];
		laterBy(31_000);
		expect((await roundTrip({ sub: 'sub-rk' })).location).toBe('/');
	});

	it('refuses a token signed with a key that is not in the list', async () => {
		provider.forgeIdTokens = 'other-key';
		expect(await refused('forged@example.com', 'sub-f')).toMatchObject({
			reason: 'provider_response',
			code: 'bad_signature'
		});
	});

	it('reads the list again at most once for a bad signature, then not for 30 seconds', async () => {
		await signsIn('reload-limit@example.com', 'sub-rl');
		const fetched = provider.hits.get('/jwks') ?? 0;
		laterBy(31_000);
		provider.forgeIdTokens = 'other-key';
		const userId = await makeUser('reload-limit-2@example.com');
		await connect(userId, 'sub-rl2');
		expect((await roundTrip({ sub: 'sub-rl2' })).location).toBe('/login?oidc_error=failed');
		expect(provider.hits.get('/jwks')).toBe(fetched + 1);
		expect((await roundTrip({ sub: 'sub-rl2' })).location).toBe('/login?oidc_error=failed');
		expect(provider.hits.get('/jwks')).toBe(fetched + 1);
	});

	it.each([
		['for encryption', { use: 'enc' }],
		['for another algorithm', { alg: 'RS384' }]
	])(
		'does not try a key listed without a key id but %s',
		async (_label, listed: Record<string, string>) => {
			const key = makeSigningKey('RS256', null);
			provider.keys = [makeSigningKey()];
			provider.extraJwks = [{ ...key.publicKey.export({ format: 'jwk' }), use: 'sig', ...listed }];
			provider.signingKey = { ...key, kid: 'named-only-in-the-token' };
			try {
				expect(
					await refused(`kidless-${listed.use ?? listed.alg}@example.com`, 'sub-ke')
				).toMatchObject({ code: 'bad_signature' });
			} finally {
				provider.extraJwks = [];
			}
		}
	);

	it('refuses an unsigned token', async () => {
		provider.forgeIdTokens = 'unsigned';
		await refused('unsigned@example.com', 'sub-u');
	});

	// openid-client refuses these first, so the log does not carry our code.
	it('refuses a token signed with an algorithm the provider does not list', async () => {
		provider.signingAlgs = ['ES256'];
		await refused('alg@example.com', 'sub-a');
	});

	it('refuses a client-secret token when the provider lists no algorithms', async () => {
		provider.signWithClientSecret = true;
		provider.signingAlgs = [];
		await refused('hs-default@example.com', 'sub-hd');
	});

	it('refuses a client-secret token signed with a secret of the provider own', async () => {
		provider.signWithClientSecret = true;
		provider.hmacSecret = 'a key only the provider has';
		const logged = await refused('own-secret@example.com', 'sub-os');
		expect(logged).toMatchObject({ code: 'bad_signature' });
		expect(logged.hint).toContain('OIDC_VERIFY_ID_TOKEN_SIGNATURE=false');
	});

	describe('a key list the app cannot use', () => {
		const main = () => provider;
		let saved: FakeProvider;
		let other: FakeProvider;

		beforeEach(async () => {
			saved = main();
			other = await startFakeProvider();
			provider = other;
			configure(provider);
		});
		afterEach(async () => {
			provider = saved;
			await other.close();
		});

		function warnings() {
			return logs.map((l) => JSON.parse(l)).filter((l) => l.event === 'oidc.id_token_uncheckable');
		}

		it.each([
			['missing', null],
			['on plain http away from this machine', 'http://keys.example.com/jwks']
		])('warns at discovery when it is %s, and refuses the sign-in', async (_label, uri) => {
			provider.jwksUri = uri;
			const logged = await refused(`jwks-${uri === null}@example.com`, 'sub-nk');
			expect(logged).toMatchObject({ code: 'jwks_unavailable' });
			expect(logged.hint).toContain('https://');
			expect(warnings()).toEqual([expect.objectContaining({ reason: 'no_key_list' })]);
		});

		it('says nothing when the provider signs with the client secret, which is set', async () => {
			provider.jwksUri = null;
			provider.signWithClientSecret = true;
			await signsIn('jwks-hs@example.com', 'sub-nkhs');
			expect(warnings()).toEqual([]);
		});
	});

	it('does not warn at discovery about a secret-only provider when the secret is set', async () => {
		provider.signWithClientSecret = true;
		await signsIn('hs-secret-set@example.com', 'sub-hss');
		expect(logs.some((l) => l.includes('oidc.id_token_uncheckable'))).toBe(false);
	});

	it('refuses the sign-in when the key list cannot be read', async () => {
		provider.jwksStatus = 503;
		const logged = await refused('nojwks@example.com', 'sub-nj');
		expect(logged).toMatchObject({ reason: 'provider_response', code: 'jwks_unavailable' });
		expect(logged.hint).toContain('jwks_uri');
	});

	describe('for a public client and a provider that signs with a secret', () => {
		const main = () => provider;
		let publicProvider: FakeProvider;
		let saved: FakeProvider;

		beforeAll(async () => {
			publicProvider = await startFakeProvider({ clientSecret: null });
		});
		afterAll(async () => {
			await publicProvider.close();
		});
		beforeEach(() => {
			saved = main();
			provider = publicProvider;
			provider.signWithClientSecret = true;
			provider.hmacSecret = 'the provider secret';
			configure(provider);
		});
		afterEach(() => {
			provider = saved;
			delete process.env.OIDC_VERIFY_ID_TOKEN_SIGNATURE;
		});

		// The discovery warning is logged once per process, so it is checked in
		// this, the first discovery of such a provider.
		it('warns at discovery, refuses the sign-in and names the fixes', async () => {
			const logged = await refused('public-hs@example.com', 'sub-phs');
			const warning = logs
				.map((l) => JSON.parse(l))
				.find((l) => l.event === 'oidc.id_token_uncheckable');
			expect(warning).toMatchObject({ reason: 'no_client_secret' });
			expect(logged).toMatchObject({ code: 'alg_not_allowed' });
			expect(logged.hint).toContain('OIDC_CLIENT_SECRET');
			expect(logged.hint).toContain('OIDC_VERIFY_ID_TOKEN_SIGNATURE=false');
		});

		it('signs in with the check turned off', async () => {
			process.env.OIDC_VERIFY_ID_TOKEN_SIGNATURE = 'false';
			await signsIn('public-hs-off@example.com', 'sub-phso');
		});
	});

	it('does not warn at discovery about a public client when the provider lists RS256 too', async () => {
		const main = provider;
		provider = await startFakeProvider({ clientSecret: null });
		try {
			configure(provider);
			provider.signingAlgs = ['HS256', 'RS256'];
			await signsIn('public-rs@example.com', 'sub-prs');
			expect(logs.some((l) => l.includes('oidc.id_token_uncheckable'))).toBe(false);
		} finally {
			await provider.close();
			provider = main;
		}
	});

	it('with the check turned off, takes a forged signature but keeps the other checks', async () => {
		process.env.OIDC_VERIFY_ID_TOKEN_SIGNATURE = 'false';
		try {
			provider.forgeIdTokens = 'other-key';
			await signsIn('switch-off@example.com', 'sub-so');
			const userId = await makeUser('switch-off-nonce@example.com');
			await connect(userId, 'sub-so-n');
			expect((await roundTrip({ sub: 'sub-so-n', nonce: 'replayed' })).location).toBe(
				'/login?oidc_error=failed'
			);
		} finally {
			delete process.env.OIDC_VERIFY_ID_TOKEN_SIGNATURE;
		}
	});
});

describe('verifyProviderJwt', () => {
	const now = () => Math.floor(Date.now() / 1000);
	const claims = () => ({
		iss: provider.issuer,
		aud: provider.clientId,
		sub: 's',
		exp: now() + 60
	});

	async function config() {
		const found = await oidc.oidcConfiguration();
		if (!found) throw new Error('no configuration');
		return found;
	}

	async function reason(promise: Promise<unknown>) {
		try {
			await promise;
		} catch (err) {
			expect(err).toBeInstanceOf(oidc.ProviderJwtError);
			return (err as InstanceType<typeof oidc.ProviderJwtError>).reason;
		}
		throw new Error('expected a refusal');
	}

	function hs(alg: string, secret: string) {
		return new SignJWT(claims()).setProtectedHeader({ alg }).sign(new TextEncoder().encode(secret));
	}

	it('returns the payload of a token signed with the client secret', async () => {
		provider.signWithClientSecret = true;
		const payload = await oidc.verifyProviderJwt(await config(), await hs('HS256', 'test-secret'));
		expect(payload.sub).toBe('s');
	});

	it('refuses a client-secret token signed with another secret', async () => {
		provider.signWithClientSecret = true;
		expect(await reason(oidc.verifyProviderJwt(await config(), await hs('HS256', 'guess')))).toBe(
			'bad_signature'
		);
	});

	it('refuses alg none, even when the provider lists it', async () => {
		provider.signingAlgs = ['RS256', 'none'];
		const token = new UnsecuredJWT(claims()).encode();
		expect(await reason(oidc.verifyProviderJwt(await config(), token))).toBe('alg_not_allowed');
	});

	it('refuses an algorithm the provider does not list', async () => {
		const token = await hs('HS384', 'test-secret');
		expect(await reason(oidc.verifyProviderJwt(await config(), token))).toBe('alg_not_allowed');
	});

	it('refuses a client-secret token for a client with no secret', async () => {
		configure({ ...provider, clientSecret: null });
		provider.signWithClientSecret = true;
		const token = await hs('HS256', 'test-secret');
		expect(await reason(oidc.verifyProviderJwt(await config(), token))).toBe('alg_not_allowed');
	});

	it('refuses a token that is not a JWT', async () => {
		expect(await reason(oidc.verifyProviderJwt(await config(), 'not-a-token'))).toBe(
			'bad_signature'
		);
	});

	it('says when the key list cannot be reached', async () => {
		const { privateKey } = await generateKeyPair('RS256');
		const token = await new SignJWT(claims())
			.setProtectedHeader({ alg: 'RS256', kid: 'k' })
			.sign(privateKey);
		const found = await config();
		await provider.close();
		try {
			expect(await reason(oidc.verifyProviderJwt(found, token))).toBe('jwks_unavailable');
		} finally {
			provider = await startFakeProvider();
		}
	});

	it('passes claim checks through, and reports a failed one', async () => {
		provider.signWithClientSecret = true;
		const token = await hs('HS256', 'test-secret');
		expect(
			await reason(
				oidc.verifyProviderJwt(await config(), token, { claims: { audience: 'someone-else' } })
			)
		).toBe('invalid_claims');
	});
});
