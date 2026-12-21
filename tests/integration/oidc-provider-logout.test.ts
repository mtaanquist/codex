import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { sessions, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { hashPassword } from '../../src/lib/server/password';
import { ensureTestDatabase } from './test-db';
import { startFakeProvider, type FakeProvider } from './fake-oidc-provider';
import { configureOidc, redirectFrom, cookieJar, type Jar } from './oidc-helpers';

// OpenID Connect RP-Initiated Logout (#2167): with OIDC_PROVIDER_LOGOUT on, a
// Codex sign-out of a session that signed in through the provider goes on to
// the provider's end_session_endpoint. Every other sign-out ends at Codex.

process.env.APP_SECRET = process.env.APP_SECRET || 'oidc-provider-logout-test-secret';
const ORIGIN = 'https://codex.test';

vi.mock('#lib/server/db', () => import('./mock-db'));
vi.mock('#lib/server/origin', () => ({ publicOrigin: () => 'https://codex.test' }));

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { resetRateLimits } = await import('#lib/server/rate-limit');
const { saveSignupMode } = await import('#lib/server/settings');
const oidc = await import('#lib/server/oidc');
const { createSession, SESSION_COOKIE } = await import('#lib/server/auth');
const { PROVIDER_LOGOUT_COOKIE } = await import('#lib/server/provider-logout');
const startRoute = await import('../../src/routes/login/oidc/+server');
const callbackRoute = await import('../../src/routes/login/oidc/callback/+server');
const logoutRoute = await import('../../src/routes/logout/+server');
const logoutPage = await import('../../src/routes/logout/provider/+page.server');

let provider: FakeProvider;

function configure(p: FakeProvider | null, providerLogout: string | null = 'true') {
	configureOidc(oidc, p, providerLogout === null ? {} : { OIDC_PROVIDER_LOGOUT: providerLogout });
}

function event(
	url: string,
	cookies: Jar,
	session: { id: string } | null = null,
	form?: Record<string, string>
) {
	return {
		url: new URL(url, ORIGIN),
		cookies,
		getClientAddress: () => '203.0.113.50',
		locals: { user: null, session },
		request: new Request(new URL(url, ORIGIN), {
			method: form ? 'POST' : 'GET',
			headers: { 'user-agent': 'vitest' },
			body: form ? new URLSearchParams(form) : undefined
		}),
		setHeaders: () => {}
	};
}

// A provider sign-in for a new account; returns its session.
async function providerSession() {
	const jar = cookieJar();
	const authorizeUrl = await redirectFrom(startRoute.GET, event('/login/oidc', jar));
	const { code, state } = provider.authorize(authorizeUrl, {
		sub: 'sub-1',
		email: 'writer@example.com',
		email_verified: true
	});
	const location = await redirectFrom(
		callbackRoute.GET,
		event(`/login/oidc/callback?${new URLSearchParams({ code, state })}`, jar)
	);
	expect(location).toBe('/');
	const [row] = await db.select().from(sessions);
	return row;
}

async function passwordSession() {
	const [user] = await db
		.insert(users)
		.values({
			email: 'pen@example.com',
			displayName: 'Pen',
			passwordHash: await hashPassword('a password here'),
			role: 'user',
			emailVerifiedAt: new Date(),
			approvedAt: new Date()
		})
		.returning({ id: users.id });
	return await createSession(db, user.id, {});
}

const TOKEN = '0b5e6f4c-8d0a-4b8e-9c1f-2a3b4c5d6e7f';

async function signOut(session: { id: string }) {
	const jar = cookieJar();
	jar.set(SESSION_COOKIE, 'whatever');
	const location = await redirectFrom(
		logoutRoute.POST,
		event('/logout', jar, session, { 'signed-out': TOKEN })
	);
	const [row] = await db.select().from(sessions).where(eq(sessions.id, session.id));
	expect(row.revokedAt).not.toBeNull();
	expect(jar.get(SESSION_COOKIE)).toBeUndefined();
	// The page it lands on, in the signing-out tab, wipes the device data.
	expect(new URL(location, ORIGIN).searchParams.get('signed-out')).toBe(TOKEN);
	return { location: location.split('?')[0], jar };
}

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
	provider.endSessionEndpoint = undefined;
	configure(provider);
	await saveSignupMode(db, 'open');
	vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('a sign-out with OIDC_PROVIDER_LOGOUT on', () => {
	it('records the provider on a session that signed in through it', async () => {
		const session = await providerSession();
		expect(session.providerIssuer).toBe(provider.issuer);
		const other = await passwordSession();
		expect(other.providerIssuer).toBeNull();
	});

	it("sends a provider session to the provider's sign-out page", async () => {
		const session = await providerSession();
		const { location, jar } = await signOut(session);
		expect(location).toBe('/logout/provider');
		expect(jar.get(PROVIDER_LOGOUT_COOKIE)).toBe(provider.issuer);

		const page = (await logoutPage.load(event('/logout/provider', jar) as never)) as {
			continueTo: string;
			providerName: string;
		};
		const target = new URL(page.continueTo);
		expect(`${target.origin}${target.pathname}`).toBe(`${provider.issuer}/end-session`);
		expect(target.searchParams.get('client_id')).toBe(provider.clientId);
		expect(target.searchParams.get('post_logout_redirect_uri')).toBe(`${ORIGIN}/login`);
		// Codex keeps no ID token to send.
		expect(target.searchParams.has('id_token_hint')).toBe(false);
		expect(page.providerName).toBe('Test ID');
		// The page uses the cookie once.
		expect(jar.get(PROVIDER_LOGOUT_COOKIE)).toBeUndefined();
	});

	it('ends a password session at Codex only', async () => {
		const session = await passwordSession();
		const { location, jar } = await signOut(session);
		expect(location).toBe('/login');
		expect(jar.get(PROVIDER_LOGOUT_COOKIE)).toBeUndefined();
	});

	it('ends at Codex when the provider has no end_session_endpoint', async () => {
		const session = await providerSession();
		provider.endSessionEndpoint = null;
		oidc.resetOidcDiscovery();
		expect((await signOut(session)).location).toBe('/login');
	});

	it('ends at Codex when the session signed in through another provider', async () => {
		const session = await providerSession();
		await db
			.update(sessions)
			.set({ providerIssuer: 'https://old-id.example.com' })
			.where(eq(sessions.id, session.id));
		expect((await signOut(session)).location).toBe('/login');
	});

	it('ends at Codex when the provider is not set up any more', async () => {
		const session = await providerSession();
		configure(null);
		expect((await signOut(session)).location).toBe('/login');
	});
});

describe('a sign-out with OIDC_PROVIDER_LOGOUT off', () => {
	it.each([[null], ['false'], ['maybe']])(
		'ends at Codex (OIDC_PROVIDER_LOGOUT=%s)',
		async (value) => {
			const session = await providerSession();
			configure(provider, value);
			const { location, jar } = await signOut(session);
			expect(location).toBe('/login');
			expect(jar.get(PROVIDER_LOGOUT_COOKIE)).toBeUndefined();
		}
	);
});

describe('the page on the way to the provider', () => {
	it('goes to the sign-in page without the sign-out cookie', async () => {
		await expect(
			redirectFrom(logoutPage.load, event('/logout/provider', cookieJar()))
		).resolves.toBe('/login');
	});

	it('takes the signing-out tab’s token on to the sign-in page, and nothing else', async () => {
		await expect(
			redirectFrom(logoutPage.load, event(`/logout/provider?signed-out=${TOKEN}`, cookieJar()))
		).resolves.toBe(`/login?signed-out=${TOKEN}`);
		await expect(
			redirectFrom(logoutPage.load, event('/logout/provider?signed-out=%3Cx%3E', cookieJar()))
		).resolves.toBe('/login');
	});

	it('goes to the sign-in page for a cookie naming another issuer', async () => {
		const jar = cookieJar();
		jar.set(PROVIDER_LOGOUT_COOKIE, 'https://evil.example.com');
		await expect(redirectFrom(logoutPage.load, event('/logout/provider', jar))).resolves.toBe(
			'/login'
		);
	});

	it('goes to the sign-in page once the switch is off', async () => {
		configure(provider, 'false');
		const jar = cookieJar();
		jar.set(PROVIDER_LOGOUT_COOKIE, provider.issuer);
		await expect(redirectFrom(logoutPage.load, event('/logout/provider', jar))).resolves.toBe(
			'/login'
		);
	});
});
