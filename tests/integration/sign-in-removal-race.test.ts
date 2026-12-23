import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import {
	sessions,
	userIdentities,
	userTotp,
	users,
	webauthnCredentials
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { hashPassword } from '../../src/lib/server/password';
import { ensureTestDatabase } from './test-db';
import { startFakeProvider, type FakeProvider } from './fake-oidc-provider';

// Removing a passkey or disconnecting a provider signs out every other
// session. A sign-in with that passkey or identity that had already found it
// when the removal took the account lock must not finish with a session once
// the removal commits. Each test holds the users row lock (as removePasskey
// and unlinkIdentity do), lets the sign-in find its method and run into the
// lock, then deletes the method and commits.

process.env.APP_SECRET = process.env.APP_SECRET || 'sign-in-race-test-secret';
const ORIGIN = 'https://codex.test';

vi.mock('#lib/server/db', () => import('./mock-db'));
vi.mock('#lib/server/origin', () => ({ publicOrigin: () => 'https://codex.test' }));

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { resetRateLimits } = await import('#lib/server/rate-limit');
const oidc = await import('#lib/server/oidc');
const { PASSKEY_CHALLENGE_COOKIE, startPasskeySignIn } = await import('#lib/server/passkeys');
const loginPage = await import('../../src/routes/login/+page.server');
const startRoute = await import('../../src/routes/login/oidc/+server');
const callbackRoute = await import('../../src/routes/login/oidc/callback/+server');
const passkeyRoute = await import('../../src/routes/api/passkeys/signin/+server');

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

async function redirectOf(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (err) {
		if (isRedirect(err)) return err.location;
		throw err;
	}
	throw new Error('expected a redirect');
}

async function makeUser() {
	const [user] = await db
		.insert(users)
		.values({
			email: 'race@example.com',
			displayName: 'Race',
			passwordHash: await hashPassword('irrelevant password'),
			role: 'user',
			emailVerifiedAt: new Date(),
			approvedAt: new Date()
		})
		.returning({ id: users.id });
	return user.id;
}

async function sessionCount(userId: string) {
	return (await db.select().from(sessions).where(eq(sessions.userId, userId))).length;
}

// Runs signIn while another connection holds the account lock, waits until
// signIn is stuck behind that lock, then runs `remove` and commits. Nothing
// else is locked, so signIn can only be waiting on the users row.
async function removeDuring<T>(
	userId: string,
	remove: string,
	params: unknown[],
	signIn: () => Promise<T>
): Promise<{ value?: T; error?: unknown }> {
	const client = await pool.connect();
	try {
		await client.query('begin');
		await client.query('select id from users where id = $1 for update', [userId]);
		let settled = false;
		const pending = signIn().then(
			(value) => ({ value }),
			(error: unknown) => ({ error })
		);
		void pending.finally(() => (settled = true));
		const deadline = Date.now() + 4000;
		for (;;) {
			// From another connection: inside a transaction pg_stat_activity
			// keeps showing its first snapshot.
			const { rows } = await pool.query(
				`select count(*)::int as n from pg_stat_activity
				 where datname = current_database() and wait_event_type = 'Lock'`
			);
			if (rows[0].n > 0) break;
			if (settled || Date.now() > deadline)
				throw new Error('the sign-in never waited on the removal');
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		await client.query(remove, params);
		await client.query('commit');
		return await pending;
	} catch (err) {
		await client.query('rollback').catch(() => {});
		throw err;
	} finally {
		client.release();
	}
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
	configure(provider);
	vi.spyOn(console, 'log').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('a provider sign-in racing a disconnect', () => {
	function routeEvent(url: string, jar: Jar) {
		return {
			url: new URL(url, ORIGIN),
			cookies: jar,
			getClientAddress: () => '203.0.113.9',
			locals: { user: null },
			request: { headers: new Headers({ 'user-agent': 'vitest' }) }
		};
	}

	// Starts the sign-in and plays the provider's part; returns the callback,
	// ready to run.
	async function preparedCallback(subject: string) {
		const jar = cookieJar();
		const authorizeUrl = await redirectOf(
			(startRoute.GET as (e: unknown) => Promise<unknown>)(routeEvent('/login/oidc', jar))
		);
		const { code, state } = provider.authorize(authorizeUrl, { sub: subject });
		const query = new URLSearchParams({ code, state });
		return () =>
			redirectOf(
				(callbackRoute.GET as (e: unknown) => Promise<unknown>)(
					routeEvent(`/login/oidc/callback?${query}`, jar)
				)
			);
	}

	it('signs in when nothing is removed', async () => {
		const userId = await makeUser();
		await db.insert(userIdentities).values({ userId, issuer: provider.issuer, subject: 'sub-1' });
		expect(await (await preparedCallback('sub-1'))()).toBe('/');
		expect(await sessionCount(userId)).toBe(1);
	});

	it('creates no session once the disconnect commits', async () => {
		const userId = await makeUser();
		await db.insert(userIdentities).values({ userId, issuer: provider.issuer, subject: 'sub-1' });
		const run = await preparedCallback('sub-1');
		const result = await removeDuring(
			userId,
			'delete from user_identities where user_id = $1',
			[userId],
			run
		);
		expect(result.error).toBeUndefined();
		expect(result.value).toBe('/login?oidc_error=failed');
		expect(await sessionCount(userId)).toBe(0);
	});
});

describe('a password sign-in racing a password change', () => {
	const signIn = (password: string, jar = cookieJar()) => {
		const form = new FormData();
		form.set('email', 'race@example.com');
		form.set('password', password);
		return (loginPage.actions.default as (e: unknown) => Promise<unknown>)({
			request: new Request(`${ORIGIN}/login`, { method: 'POST', body: form }),
			cookies: jar,
			getClientAddress: () => '203.0.113.9'
		});
	};

	it('signs in when nothing changes', async () => {
		const userId = await makeUser();
		expect(await redirectOf(signIn('irrelevant password'))).toBe('/');
		expect(await sessionCount(userId)).toBe(1);
	});

	it.each([false, true])('lets no one in once it commits (two-factor: %s)', async (twoFactor) => {
		const userId = await makeUser();
		if (twoFactor)
			await db.insert(userTotp).values({ userId, secret: 'x', confirmedAt: new Date() });
		const jar = cookieJar();
		const result = await removeDuring(
			userId,
			"update users set password_hash = 'new' where id = $1",
			[userId],
			() => signIn('irrelevant password', jar)
		);
		expect(result.value).toMatchObject({ status: 400 });
		expect(await sessionCount(userId)).toBe(0);
		expect(jar.store.size).toBe(0);
	});
});

describe('a passkey sign-in racing its removal', () => {
	const b64u = (bytes: Buffer) => bytes.toString('base64url');

	// A P-256 passkey: the stored row, and a signer for sign-in assertions.
	async function addPasskey(userId: string) {
		const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
		const jwk = publicKey.export({ format: 'jwk' });
		const cose = Buffer.concat([
			Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
			Buffer.from(jwk.x!, 'base64url'),
			Buffer.from([0x22, 0x58, 0x20]),
			Buffer.from(jwk.y!, 'base64url')
		]);
		const credentialId = b64u(Buffer.from(crypto.randomUUID()));
		await db.insert(webauthnCredentials).values({ userId, credentialId, publicKey: b64u(cose) });

		return async () => {
			const { options, challengeToken } = await startPasskeySignIn(ORIGIN);
			const clientDataJSON = Buffer.from(
				JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin: ORIGIN })
			);
			const rpIdHash = createHash('sha256').update(new URL(ORIGIN).hostname).digest();
			// Flags: user present and user verified; sign count 1.
			const authenticatorData = Buffer.concat([rpIdHash, Buffer.from([0x05, 0, 0, 0, 1])]);
			const signature = sign(
				'sha256',
				Buffer.concat([authenticatorData, createHash('sha256').update(clientDataJSON).digest()]),
				privateKey
			);
			const response = {
				id: credentialId,
				rawId: credentialId,
				type: 'public-key',
				clientExtensionResults: {},
				response: {
					clientDataJSON: b64u(clientDataJSON),
					authenticatorData: b64u(authenticatorData),
					signature: b64u(signature)
				}
			};
			const jar = cookieJar({ [PASSKEY_CHALLENGE_COOKIE]: challengeToken });
			const event = {
				cookies: jar,
				getClientAddress: () => '203.0.113.9',
				url: new URL('/api/passkeys/signin', ORIGIN),
				request: new Request(`${ORIGIN}/api/passkeys/signin`, {
					method: 'POST',
					headers: { 'content-type': 'application/json', 'user-agent': 'vitest' },
					body: JSON.stringify({ response })
				})
			};
			return () => (passkeyRoute.POST as (e: unknown) => Promise<Response>)(event);
		};
	}

	it('signs in when nothing is removed', async () => {
		const userId = await makeUser();
		const prepare = await addPasskey(userId);
		const res = await (await prepare())();
		expect(res.status).toBe(200);
		expect(await sessionCount(userId)).toBe(1);
	});

	it('creates no session once the removal commits', async () => {
		const userId = await makeUser();
		const prepare = await addPasskey(userId);
		const run = await prepare();
		const result = await removeDuring(
			userId,
			'delete from webauthn_credentials where user_id = $1',
			[userId],
			run
		);
		expect(result.value).toBeUndefined();
		expect(isHttpError(result.error) && result.error.status).toBe(400);
		expect(await sessionCount(userId)).toBe(0);
	});
});
