import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, isNull } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { sessions, userIdentities, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';
import {
	BACKCHANNEL_LOGOUT_EVENT,
	makeSigningKey,
	startFakeProvider,
	type FakeProvider,
	type SigningKey
} from './fake-oidc-provider';

// OpenID Connect Back-Channel Logout: the provider posts a logout token and
// Codex signs that account out. Against the fake provider and the test
// database, through the route itself.

process.env.APP_SECRET = process.env.APP_SECRET || 'oidc-backchannel-test-secret';

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const oidc = await import('#lib/server/oidc');
const backchannel = await import('#lib/server/oidc-backchannel');
const { createSession } = await import('../../src/lib/server/auth');
const route = await import('../../src/routes/login/oidc/backchannel-logout/+server');

let provider: FakeProvider;
let firstKey: SigningKey;
const ENV_KEYS = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_NAME'] as const;

function configure(p: FakeProvider | null) {
	for (const key of ENV_KEYS) delete process.env[key];
	delete process.env.OIDC_VERIFY_ID_TOKEN_SIGNATURE;
	if (p) {
		process.env.OIDC_ISSUER = p.issuer;
		process.env.OIDC_CLIENT_ID = p.clientId;
		if (p.clientSecret) process.env.OIDC_CLIENT_SECRET = p.clientSecret;
		process.env.OIDC_NAME = 'Test ID';
	}
	oidc.resetOidcDiscovery();
}

async function post(body: string | null, contentType = 'application/x-www-form-urlencoded') {
	const request = new Request('https://codex.test/login/oidc/backchannel-logout', {
		method: 'POST',
		headers: contentType ? { 'content-type': contentType } : {},
		body
	});
	return await (route.POST as unknown as (e: unknown) => Promise<Response>)({ request });
}

function logout(token: string) {
	return post(new URLSearchParams({ logout_token: token }).toString());
}

// A form sent as a stream with no Content-Length, as a chunked request is.
// onPull counts the chunks the route asks for.
async function postStream(chunks: Uint8Array[], onPull: () => void = () => {}) {
	let next = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			onPull();
			if (next < chunks.length) controller.enqueue(chunks[next++]);
			else controller.close();
		}
	});
	const request = new Request('https://codex.test/login/oidc/backchannel-logout', {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body,
		duplex: 'half'
	} as RequestInit);
	expect(request.headers.get('content-length')).toBeNull();
	return await (route.POST as unknown as (e: unknown) => Promise<Response>)({ request });
}

async function makeUser(email: string) {
	const [user] = await db
		.insert(users)
		.values({
			email,
			displayName: email,
			passwordHash: null,
			role: 'user',
			emailVerifiedAt: new Date(),
			approvedAt: new Date()
		})
		.returning({ id: users.id });
	return user.id;
}

async function connect(userId: string, subject: string) {
	await db
		.insert(userIdentities)
		.values({ userId, issuer: provider.issuer, subject, email: 'linked@example.com' });
}

async function liveSessions(userId: string) {
	return (
		await db
			.select({ id: sessions.id })
			.from(sessions)
			.where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)))
	).length;
}

let logs: string[] = [];
function logoutLogs() {
	return logs
		.map((line) => JSON.parse(line) as Record<string, unknown>)
		.filter((entry) => entry.event === 'oidc.backchannel_logout');
}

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
	configure(provider);
	backchannel.resetSeenLogoutTokens();
	provider.signWithClientSecret = false;
	provider.forgeIdTokens = null;
	provider.signingAlgs = null;
	provider.jwksStatus = 0;
	provider.keys = [firstKey];
	provider.signingKey = firstKey;
	provider.extraJwks = [];
	provider.jwksHold = null;
	provider.hmacAlg = 'HS256';
	provider.hmacSecret = null;
	logs = [];
	vi.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(String(line)));
	vi.spyOn(console, 'error').mockImplementation((line: string) => void logs.push(String(line)));
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

async function expectRefused(response: Response) {
	expect(response.status).toBe(400);
	expect(response.headers.get('cache-control')).toBe('no-store');
	const body = (await response.json()) as { error: string };
	expect(typeof body.error).toBe('string');
}

describe('a valid logout token', () => {
	it("ends every session of that account and no one else's", async () => {
		const alice = await makeUser('alice@example.com');
		const bob = await makeUser('bob@example.com');
		await connect(alice, 'alice-sub');
		await connect(bob, 'bob-sub');
		await createSession(db, alice);
		await createSession(db, alice);
		await createSession(db, bob);

		const response = await logout(provider.logoutToken({ sub: 'alice-sub' }));
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(await liveSessions(alice)).toBe(0);
		expect(await liveSessions(bob)).toBe(1);
		expect(logoutLogs()).toEqual([
			expect.objectContaining({ outcome: 'ended', userId: alice, sessions: 2 })
		]);
	});

	it('leaves alone a session made after the token was issued', async () => {
		const alice = await makeUser('alice@example.com');
		await connect(alice, 'alice-sub');
		const now = Math.floor(Date.now() / 1000);
		const before = await createSession(db, alice);
		await db
			.update(sessions)
			.set({ createdAt: new Date((now - 200) * 1000) })
			.where(eq(sessions.id, before.id));
		// Made after the token's iat: the token comes late, after the person
		// signed in again.
		const after = await createSession(db, alice);
		const response = await logout(provider.logoutToken({ sub: 'alice-sub', iat: now - 120 }));
		expect(response.status).toBe(200);
		const rows = await db
			.select({ id: sessions.id, revokedAt: sessions.revokedAt })
			.from(sessions)
			.where(eq(sessions.userId, alice));
		const revoked = new Map(rows.map((row) => [row.id, row.revokedAt !== null]));
		expect(revoked.get(before.id)).toBe(true);
		expect(revoked.get(after.id)).toBe(false);
		expect(logoutLogs()).toEqual([
			expect.objectContaining({ outcome: 'ended', sessions: 1, iat: now - 120 })
		]);
	});

	it('leaves alone a sign-in made seconds after its iat (#2176)', async () => {
		// A provider that ends the old session when the person signs in again
		// can send the logout after the new Codex session exists.
		const alice = await makeUser('alice@example.com');
		await connect(alice, 'alice-sub');
		await createSession(db, alice);
		const iat = Math.floor(Date.now() / 1000) - 20;
		expect((await logout(provider.logoutToken({ sub: 'alice-sub', iat }))).status).toBe(200);
		expect(await liveSessions(alice)).toBe(1);
	});

	it('ends a session made earlier in the same second as its iat', async () => {
		const alice = await makeUser('alice@example.com');
		await connect(alice, 'alice-sub');
		const session = await createSession(db, alice);
		const iat = Math.floor(Date.now() / 1000);
		await db
			.update(sessions)
			.set({ createdAt: new Date(iat * 1000 + 900) })
			.where(eq(sessions.id, session.id));
		expect((await logout(provider.logoutToken({ sub: 'alice-sub', iat }))).status).toBe(200);
		expect(await liveSessions(alice)).toBe(0);
	});

	it('fails without remembering the token when ending the sessions fails (#2179)', async () => {
		const alice = await makeUser('alice@example.com');
		await connect(alice, 'alice-sub');
		await createSession(db, alice);
		const token = provider.logoutToken({ sub: 'alice-sub' });
		const select = vi.spyOn(db, 'select').mockImplementationOnce(() => {
			throw new Error('database down');
		});
		// Thrown, so SvelteKit answers 500 and the provider may send it again.
		await expect(logout(token)).rejects.toThrow('database down');
		select.mockRestore();
		expect(await liveSessions(alice)).toBe(1);
		// Not remembered as done: the same token sent again is acted on.
		expect((await logout(token)).status).toBe(200);
		expect(await liveSessions(alice)).toBe(0);
		expect(logoutLogs().map((entry) => entry.outcome)).toEqual(['ended']);
	});

	it('takes a form sent without a Content-Length', async () => {
		const alice = await makeUser('alice@example.com');
		await connect(alice, 'alice-sub');
		await createSession(db, alice);
		const body = new URLSearchParams({ logout_token: provider.logoutToken({ sub: 'alice-sub' }) });
		const response = await postStream([new TextEncoder().encode(body.toString())]);
		expect(response.status).toBe(200);
		expect(await liveSessions(alice)).toBe(0);
	});

	it('is taken with a sid as well as a sub, with no typ, or with a generic typ', async () => {
		const alice = await makeUser('alice@example.com');
		await connect(alice, 'alice-sub');
		for (const [claims, typ] of [
			[{ sub: 'alice-sub', sid: 'provider-session' }, 'logout+jwt'],
			[{ sub: 'alice-sub' }, null],
			[{ sub: 'alice-sub' }, 'JWT'],
			[{ sub: 'alice-sub' }, 'application/logout+jwt']
		] as const) {
			await createSession(db, alice);
			const response = await logout(provider.logoutToken(claims, { typ }));
			expect(response.status).toBe(200);
			expect(await liveSessions(alice)).toBe(0);
		}
	});

	it('is checked with the client secret for a provider that signs with it', async () => {
		provider.signWithClientSecret = true;
		configure(provider);
		const alice = await makeUser('alice@example.com');
		await connect(alice, 'alice-sub');
		await createSession(db, alice);
		expect((await logout(provider.logoutToken({ sub: 'alice-sub' }))).status).toBe(200);
		expect(await liveSessions(alice)).toBe(0);
	});

	it('answers 200 for an unknown subject without ending anything', async () => {
		const alice = await makeUser('alice@example.com');
		await connect(alice, 'alice-sub');
		await createSession(db, alice);
		const response = await logout(provider.logoutToken({ sub: 'nobody' }));
		expect(response.status).toBe(200);
		expect(await response.text()).toBe('');
		expect(await liveSessions(alice)).toBe(1);
		expect(logoutLogs()).toEqual([expect.objectContaining({ outcome: 'unknown_subject' })]);
	});

	it('keeps the signature check when the ID token check is turned off', async () => {
		process.env.OIDC_VERIFY_ID_TOKEN_SIGNATURE = 'false';
		const alice = await makeUser('alice@example.com');
		await connect(alice, 'alice-sub');
		await createSession(db, alice);
		provider.forgeIdTokens = 'other-key';
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub' })));
		expect(await liveSessions(alice)).toBe(1);
	});

	it('never logs the token', async () => {
		const alice = await makeUser('alice@example.com');
		await connect(alice, 'alice-sub');
		const token = provider.logoutToken({ sub: 'alice-sub' });
		await logout(token);
		await logout(provider.logoutToken({ sub: 'alice-sub', nonce: 'x' }));
		expect(logs.join('\n')).not.toContain(token.split('.')[2]);
		for (const issued of provider.issued) expect(logs.join('\n')).not.toContain(issued);
	});
});

describe('refusals', () => {
	let alice: string;
	beforeEach(async () => {
		alice = await makeUser('alice@example.com');
		await connect(alice, 'alice-sub');
		await createSession(db, alice);
	});

	afterEach(async () => {
		expect(await liveSessions(alice)).toBe(1);
	});

	it('warns about a kind of refusal at most once a minute, and logs the rest as info (#2179)', async () => {
		// Far from the clock the other tests use, so no earlier warning counts.
		vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 24 * 60 * 60 * 1000 });
		const levels = () =>
			logoutLogs().map((entry) => `${entry.level}:${entry.reason ?? entry.outcome}`);
		await expectRefused(await post('x', 'text/plain'));
		await expectRefused(await post('x', 'text/plain'));
		await expectRefused(await post(''));
		expect(levels()).toEqual(['warn:content_type', 'info:content_type', 'warn:no_token']);
		vi.setSystemTime(Date.now() + 61 * 1000);
		await expectRefused(await post('x', 'text/plain'));
		expect(levels().at(-1)).toBe('warn:content_type');
	});

	it('refuses a token signed with a key not in the list, and an unsigned one', async () => {
		provider.forgeIdTokens = 'other-key';
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub' })));
		provider.forgeIdTokens = 'unsigned';
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub' })));
		expect(logoutLogs().map((entry) => entry.outcome)).toEqual(['invalid_token', 'invalid_token']);
	});

	it('refuses a wrong issuer or audience', async () => {
		await expectRefused(
			await logout(provider.logoutToken({ sub: 'alice-sub', iss: 'https://other.example' }))
		);
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub', aud: 'other' })));
	});

	it('refuses an audience list unless azp names this client', async () => {
		const aud = ['other', provider.clientId];
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub', aud })));
		await expectRefused(
			await logout(provider.logoutToken({ sub: 'alice-sub', aud, azp: 'other' }))
		);
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub', azp: 'other' })));
		const response = await logout(
			provider.logoutToken({ sub: 'alice-sub', aud, azp: provider.clientId })
		);
		expect(response.status).toBe(200);
		// Put the session back for the afterEach check.
		await createSession(db, alice);
	});

	it('refuses an ID token', async () => {
		const now = Math.floor(Date.now() / 1000);
		const idToken = provider.logoutToken(
			{ sub: 'alice-sub', events: undefined, jti: undefined, nonce: 'n', exp: now + 300 },
			{ typ: 'JWT' }
		);
		await expectRefused(await logout(idToken));
	});

	it('refuses a client-secret token signed with another secret, or an unlisted algorithm', async () => {
		provider.signWithClientSecret = true;
		configure(provider);
		provider.hmacSecret = 'a key only the provider has';
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub' })));
		provider.hmacSecret = null;
		provider.signingAlgs = ['HS256'];
		provider.hmacAlg = 'HS384';
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub' })));
		expect(logoutLogs().map((entry) => entry.code)).toEqual(['bad_signature', 'alg_not_allowed']);
	});

	it('refuses a request body over 64 KiB before reading it', async () => {
		const request = new Request('https://codex.test/login/oidc/backchannel-logout', {
			method: 'POST',
			headers: {
				'content-type': 'application/x-www-form-urlencoded',
				'content-length': String(64 * 1024 + 1)
			},
			body: 'logout_token=x'
		});
		await expectRefused(
			await (route.POST as unknown as (e: unknown) => Promise<Response>)({ request })
		);
		expect(logoutLogs()).toEqual([expect.objectContaining({ reason: 'too_large' })]);
	});

	it('stops reading a body without a Content-Length once it passes 64 KiB', async () => {
		const chunk = new Uint8Array(16 * 1024).fill(0x61);
		let pulled = 0;
		const response = await postStream(
			Array.from({ length: 64 }, () => chunk),
			() => pulled++
		);
		await expectRefused(response);
		expect(logoutLogs()).toEqual([expect.objectContaining({ reason: 'too_large' })]);
		// 64 KiB is four chunks; the fifth goes past it, and nothing after.
		expect(pulled).toBeLessThanOrEqual(6);
	});

	it('refuses a token without the logout event, or with a malformed one', async () => {
		await expectRefused(
			await logout(provider.logoutToken({ sub: 'alice-sub', events: undefined }))
		);
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub', events: {} })));
		await expectRefused(
			await logout(
				provider.logoutToken({ sub: 'alice-sub', events: { [BACKCHANNEL_LOGOUT_EVENT]: 'yes' } })
			)
		);
	});

	it('refuses a token with a nonce, as an ID token would have', async () => {
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub', nonce: 'n' })));
	});

	it('refuses an explicitly typed token of another kind', async () => {
		await expectRefused(
			await logout(provider.logoutToken({ sub: 'alice-sub' }, { typ: 'at+jwt' }))
		);
	});

	it('refuses a token that is too old, from the future, expired, or without iat or jti', async () => {
		const now = Math.floor(Date.now() / 1000);
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub', iat: now - 600 })));
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub', iat: now + 600 })));
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub', exp: now - 600 })));
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub', iat: undefined })));
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub', jti: undefined })));
	});

	it('acts on a token once, and answers 200 again without acting when it comes back', async () => {
		const bob = await makeUser('bob@example.com');
		await connect(bob, 'bob-sub');
		const token = provider.logoutToken({ sub: 'bob-sub' });
		expect((await logout(token)).status).toBe(200);
		await createSession(db, bob);
		const again = await logout(token);
		expect(again.status).toBe(200);
		expect(again.headers.get('cache-control')).toBe('no-store');
		expect(await liveSessions(bob)).toBe(1);
		expect(logoutLogs().map((entry) => entry.outcome)).toEqual(['ended', 'replayed']);
	});

	it('refuses a token with only a sid, since Codex cannot match it', async () => {
		await expectRefused(
			await logout(provider.logoutToken({ sub: undefined, sid: 'provider-session' }))
		);
		expect(logoutLogs()).toEqual([expect.objectContaining({ outcome: 'no_subject' })]);
	});

	it('refuses a token with neither sub nor sid', async () => {
		await expectRefused(await logout(provider.logoutToken({})));
	});

	it('refuses a request that is not a form, or has no token', async () => {
		await expectRefused(await post(JSON.stringify({ logout_token: 'x' }), 'application/json'));
		await expectRefused(await post('other=1'));
		await expectRefused(await logout('not-a-jwt'));
	});

	it('refuses when the key list cannot be read', async () => {
		provider.jwksStatus = 500;
		configure(provider);
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub' })));
	});
});

// Anyone can post here, so a key list that is down must not turn each post
// into a request to the provider (#2163).
describe('the key list', () => {
	const jwksHits = () => provider.hits.get('/jwks') ?? 0;
	const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

	it('is not fetched again for 30 seconds after it failed', async () => {
		vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
		provider.jwksStatus = 503;
		const before = jwksHits();
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub' })));
		expect(jwksHits()).toBe(before + 1);
		later(20 * 1000);
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub' })));
		expect(jwksHits()).toBe(before + 1);
		later(11 * 1000);
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub' })));
		expect(jwksHits()).toBe(before + 2);
		expect(logoutLogs().map((entry) => entry.code)).toEqual([
			'jwks_unavailable',
			'jwks_unavailable',
			'jwks_unavailable'
		]);
	});

	it('serves the last good keys for an hour while it cannot be read', async () => {
		vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
		const alice = await makeUser('alice@example.com');
		await connect(alice, 'alice-sub');
		expect((await logout(provider.logoutToken({ sub: 'alice-sub' }))).status).toBe(200);
		provider.jwksStatus = 503;
		// Past jose's ten minutes, so it tries the list again and fails.
		later(11 * 60 * 1000);
		const before = jwksHits();
		expect((await logout(provider.logoutToken({ sub: 'alice-sub' }))).status).toBe(200);
		expect(jwksHits()).toBe(before + 1);
		later(5 * 1000);
		expect((await logout(provider.logoutToken({ sub: 'alice-sub' }))).status).toBe(200);
		expect(jwksHits()).toBe(before + 1);
		later(60 * 60 * 1000);
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub' })));
	});
});

describe('the key list, rotated', () => {
	const jwksHits = () => provider.hits.get('/jwks') ?? 0;
	const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
		const alice = await makeUser('alice@example.com');
		await connect(alice, 'alice-sub');
	});

	it('keeps only the keys of the last fetch that worked for the grace period', async () => {
		expect((await logout(provider.logoutToken({ sub: 'alice-sub' }))).status).toBe(200);
		// The provider swaps key A for key B, and the list is read again.
		const keyB = makeSigningKey();
		provider.keys = [keyB];
		provider.signingKey = keyB;
		later(31 * 1000);
		expect((await logout(provider.logoutToken({ sub: 'alice-sub' }))).status).toBe(200);
		// Then the list goes down, and a token signed with the old key A comes.
		provider.jwksStatus = 503;
		later(11 * 60 * 1000);
		provider.signingKey = firstKey;
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub' })));
		provider.signingKey = keyB;
		expect((await logout(provider.logoutToken({ sub: 'alice-sub' }))).status).toBe(200);
	});

	it('counts the grace period from the last fetch, not the last use of the keys', async () => {
		expect((await logout(provider.logoutToken({ sub: 'alice-sub' }))).status).toBe(200);
		// A use from jose's cache, with no fetch.
		later(9 * 60 * 1000);
		expect((await logout(provider.logoutToken({ sub: 'alice-sub' }))).status).toBe(200);
		provider.jwksStatus = 503;
		later(2 * 60 * 1000);
		expect((await logout(provider.logoutToken({ sub: 'alice-sub' }))).status).toBe(200);
		// An hour after the fetch, but less than an hour after the last use.
		later(50 * 60 * 1000);
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub' })));
	});

	it('does not count a key it cannot use as the list failing', async () => {
		provider.signingAlgs = ['RS256', 'ES256'];
		configure(provider);
		provider.extraJwks = [
			{ kty: 'EC', crv: 'P-256', x: 'AAAA', y: 'AAAA', kid: 'broken', alg: 'ES256', use: 'sig' }
		];
		expect((await logout(provider.logoutToken({ sub: 'alice-sub' }))).status).toBe(200);
		later(40 * 1000);
		const before = jwksHits();
		// Names the key that cannot be imported; jose's keys are still fresh.
		provider.signingKey = makeSigningKey('ES256', 'broken');
		await expectRefused(await logout(provider.logoutToken({ sub: 'alice-sub' })));
		expect(jwksHits()).toBe(before);
		expect(logoutLogs().at(-1)).toMatchObject({ code: 'unusable_key' });
		// A new key at the provider is still fetched at once.
		const keyC = makeSigningKey();
		provider.keys = [firstKey, keyC];
		provider.signingKey = keyC;
		expect((await logout(provider.logoutToken({ sub: 'alice-sub' }))).status).toBe(200);
		expect(jwksHits()).toBe(before + 1);
	});
});

// One request's key that cannot be used, while another request is fetching
// the list, is not a failure to read the list (#2174).
describe('the key list, fetched while other tokens are checked', () => {
	const jwksHits = () => provider.hits.get('/jwks') ?? 0;

	it('does not count a key error during another request fetch as the list failing', async () => {
		vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
		const alice = await makeUser('alice@example.com');
		await connect(alice, 'alice-sub');
		provider.signingAlgs = ['RS256', 'ES256'];
		configure(provider);
		provider.extraJwks = [
			{ kty: 'EC', crv: 'P-256', x: 'AAAA', y: 'AAAA', kid: 'broken', alg: 'ES256', use: 'sig' }
		];
		expect((await logout(provider.logoutToken({ sub: 'alice-sub' }))).status).toBe(200);
		vi.setSystemTime(Date.now() + 40 * 1000);

		// The provider rotates to key C, and its key list answers slowly.
		const keyC = makeSigningKey();
		provider.keys = [firstKey, keyC];
		let release!: () => void;
		provider.jwksHold = new Promise<void>((resolve) => (release = resolve));
		const before = jwksHits();
		// A token for the broken key, and at the same time one for key C,
		// which starts a fetch of the list.
		provider.signingKey = makeSigningKey('ES256', 'broken');
		const broken = logout(provider.logoutToken({ sub: 'alice-sub' }));
		provider.signingKey = keyC;
		const rotated = logout(provider.logoutToken({ sub: 'alice-sub' }));
		// Up to ten seconds of real time: this file runs alongside others.
		for (let i = 0; jwksHits() === before && i < 2000; i++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(jwksHits()).toBe(before + 1);
		// The broken key is refused for that key alone.
		await expectRefused(await broken);
		// A second token for key C waits on the same fetch, rather than being
		// turned away as if the list were down.
		const alsoRotated = logout(provider.logoutToken({ sub: 'alice-sub' }));
		release();
		expect((await rotated).status).toBe(200);
		expect((await alsoRotated).status).toBe(200);
		expect(jwksHits()).toBe(before + 1);
		expect(logoutLogs().map((entry) => entry.code ?? entry.outcome)).toEqual([
			'ended',
			'unusable_key',
			'ended',
			'ended'
		]);
	}, 30_000);
});

describe('without a provider configured', () => {
	it('answers 404 and ends nothing', async () => {
		const alice = await makeUser('alice@example.com');
		await connect(alice, 'alice-sub');
		await createSession(db, alice);
		const token = provider.logoutToken({ sub: 'alice-sub' });
		configure(null);
		const response = await logout(token);
		expect(response.status).toBe(404);
		expect(await liveSessions(alice)).toBe(1);
	});
});
