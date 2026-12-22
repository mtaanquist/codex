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
const { PROVIDER_LOGOUT_COOKIE, signedOutOnRequest } = await import('#lib/server/provider-logout');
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
	session: { id: string; userId?: string } | null = null,
	form?: Record<string, string>
) {
	return {
		url: new URL(url, ORIGIN),
		cookies,
		getClientAddress: () => '203.0.113.50',
		locals: { user: session?.userId ? { id: session.userId } : null, session },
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

// agreed: the session the page recorded the writer's agreement for.
async function signOut(
	session: { id: string; userId: string },
	agreed: string | null = session.id,
	// An older session of the same account, which a page may still name.
	agreedOlder = false
) {
	const jar = cookieJar();
	jar.set(SESSION_COOKIE, 'whatever');
	const form: Record<string, string> = agreed === null ? {} : { 'agreed-session': agreed };
	const location = await redirectFrom(logoutRoute.POST, event('/logout', jar, session, form));
	const [row] = await db.select().from(sessions).where(eq(sessions.id, session.id));
	expect(row.revokedAt).not.toBeNull();
	expect(jar.get(SESSION_COOKIE)).toBeUndefined();
	// The browser's pages learn which session ended, to remove its device data,
	// only when the page recorded the writer's agreement for that very session.
	if (agreed === session.id || agreedOlder) {
		expect(jar.get('codex-signed-out')).toBe(agreed);
		expect(jar.setWith.get('codex-signed-out')).toMatchObject({ path: '/', httpOnly: false });
		// Kept on the ended session too, for a browser this answer never reaches.
		expect(row.agreedEnd).toBe(agreed);
	} else {
		expect(jar.get('codex-signed-out')).toBeUndefined();
		expect(row.agreedEnd).toBeNull();
	}
	return { location, jar };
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

	it('names the ended session to the page only when its sign-out check ran for it', async () => {
		// Before hydration or without JS the form names no session.
		const session = await passwordSession();
		await signOut(session, null);
		await signOut(session, '');
	});

	it('names an older session of the account that the page still holds', async () => {
		const older = await passwordSession();
		const session = await createSession(db, older.userId, {});
		await signOut(session, older.id, true);
	});

	// #2727, #2715: the answer was lost, so the browser still sends the old cookie.
	it('names the agreed session to a later request still carrying the ended one', async () => {
		const session = await passwordSession();
		expect(await signedOutOnRequest(db, session.token)).toBeNull();
		await signOut(session);
		expect(await signedOutOnRequest(db, session.token)).toBe(session.id);
		const other = await createSession(db, session.userId, {});
		await signOut(other, null);
		expect(await signedOutOnRequest(db, other.token)).toBeNull();
	});

	it('ends nothing for a page naming a session not of this account, or one gone', async () => {
		// The page is of an earlier sign-in: ending this session could sign out
		// someone else, so nothing is ended.
		const session = await passwordSession();
		const [stranger] = await db
			.insert(users)
			.values({ email: 'other@example.com', displayName: 'O', passwordHash: 'x', role: 'user' })
			.returning({ id: users.id });
		const theirs = (await createSession(db, stranger.id, {})).id;
		for (const agreed of [theirs, crypto.randomUUID(), 'not a session']) {
			const jar = cookieJar();
			jar.set(SESSION_COOKIE, 'whatever');
			const location = await redirectFrom(
				logoutRoute.POST,
				event('/logout', jar, session, { 'agreed-session': agreed })
			);
			// A page that says why (#2724), not the static error page.
			expect(location, agreed).toBe('/logout/refused');
			expect(jar.get(SESSION_COOKIE)).toBe('whatever');
			expect(jar.get('codex-signed-out')).toBeUndefined();
		}
		const rows = await db.select().from(sessions);
		expect(rows.every((row) => row.revokedAt === null)).toBe(true);
	});

	it('names a session that already ended when the browser has none, so its data goes', async () => {
		const ended = await passwordSession();
		const live = await createSession(db, ended.userId, {});
		await db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, ended.id));
		const signOutWithout = async (agreed: string) => {
			const jar = cookieJar();
			const location = await redirectFrom(
				logoutRoute.POST,
				event('/logout', jar, null, { 'agreed-session': agreed })
			);
			expect(location).toBe('/login');
			return jar.get('codex-signed-out');
		};
		expect(await signOutWithout(ended.id)).toBe(ended.id);
		// Purged with age: ended too.
		const gone = crypto.randomUUID();
		expect(await signOutWithout(gone)).toBe(gone);
		// Still live elsewhere: not said to have ended, and not ended from here.
		expect(await signOutWithout(live.id)).toBeUndefined();
		const [row] = await db.select().from(sessions).where(eq(sessions.id, live.id));
		expect(row.revokedAt).toBeNull();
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
