import { createHash } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import { isHttpError } from '@sveltejs/kit';
import type pg from 'pg';
import {
	apiTokens,
	oauthClients,
	oauthCodes,
	oauthGrants,
	sessions,
	users
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';
import { sentToken } from './token-helpers';
import { hashToken } from '../../src/lib/server/tokens';

// The OAuth server behind external access, against a real database: the code
// and token rules, the two switches, revocation with the account's other
// credentials, and the routes an outside app calls.

// The second factor's secret is encrypted with a key derived from this.
process.env.APP_SECRET = process.env.APP_SECRET || 'mcp-oauth-test-secret';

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
const { resetRateLimits } = await import('#lib/server/rate-limit');
const { hashPassword } = await import('#lib/server/password');
const { setAccountPassword } = await import('#lib/server/account');
const { requestPasswordReset, resetPassword } = await import('#lib/server/password-reset');
const { scheduleAccountDeletion } = await import('#lib/server/account-deletion');
const { setUserSuspended } = await import('#lib/server/admin');
const { findClient, registerClient } = await import('#lib/server/mcp/clients');
const {
	createAuthorizationCode,
	createPersonalToken,
	exchangeCode,
	issuedTokenShape,
	listGrants,
	listPersonalTokens,
	purgeExternalAccess,
	refreshTokens,
	revokeAllGrants,
	resolveBearer,
	revokeGrant,
	revokeToken
} = await import('#lib/server/mcp/oauth');
const { MAX_PERSONAL_TOKENS, REFRESH_REUSE_GRACE_MS } = await import('#lib/server/mcp/constants');
const { mcpInstanceEnabled, saveMcpInstanceEnabled, setMcpAccountEnabled } =
	await import('#lib/server/mcp/settings');
const { checkAuthorizeRequest } = await import('#lib/server/mcp/authorize');
const { beginEnrollment, confirmEnrollment } = await import('#lib/server/two-factor');
const { totpCode } = await import('#lib/server/totp');

const tokenRoute = await import('../../src/routes/oauth/token/+server');
const registerRoute = await import('../../src/routes/oauth/register/+server');
const revokeRoute = await import('../../src/routes/oauth/revoke/+server');
const serverMetadataRoute =
	await import('../../src/routes/.well-known/oauth-authorization-server/+server');
const resourceMetadataRoute =
	await import('../../src/routes/.well-known/oauth-protected-resource/[...rest]/+server');
const authorizePage = await import('../../src/routes/oauth/authorize/+page.server');
const accountPage = await import('../../src/routes/account/[[section]]/+page.server');

const ORIGIN = 'http://localhost';
const REDIRECT = 'https://app.example/callback';
const VERIFIER = 'v'.repeat(64);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

type Client = NonNullable<Awaited<ReturnType<typeof findClient>>>;
let alice: string;
let bob: string;
let client: Client;
// A live browser session for each writer, as the consent page has.
const sessionOf = new Map<string, string>();

async function addSession(userId: string): Promise<string> {
	const [row] = await db
		.insert(sessions)
		.values({
			userId,
			tokenHash: `session-${userId}-${sessionOf.size}-${Date.now()}`,
			expiresAt: new Date(Date.now() + 60 * 60 * 1000)
		})
		.returning({ id: sessions.id });
	return row.id;
}

async function addUser(email: string, extra: Partial<typeof users.$inferInsert> = {}) {
	const [row] = await db
		.insert(users)
		.values({
			email,
			displayName: email.split('@')[0],
			passwordHash: 'x',
			role: 'user',
			emailVerifiedAt: new Date(),
			approvedAt: new Date(),
			mcpEnabled: true,
			...extra
		})
		.returning({ id: users.id });
	return row.id;
}

async function newClient(redirectUris = [REDIRECT], name = 'Writing Desk'): Promise<Client> {
	const result = await registerClient(db, { client_name: name, redirect_uris: redirectUris });
	if (!result.ok) throw new Error(result.description);
	return result.client;
}

async function codeFor(
	userId: string,
	permissions: ('read' | 'suggest' | 'apply')[] = ['read', 'suggest'],
	from: { client: Client; redirectUri: string } = { client, redirectUri: REDIRECT }
): Promise<string> {
	const code = await createAuthorizationCode(db, {
		userId,
		...from,
		permissions,
		codeChallenge: CHALLENGE
	});
	if (!code) throw new Error('no code was issued');
	return code;
}

const exchange = (code: string, overrides: Record<string, string> = {}) =>
	exchangeCode(db, {
		code,
		clientId: client.clientId,
		redirectUri: REDIRECT,
		codeVerifier: VERIFIER,
		...overrides
	});

// A connected app: the tokens a writer's consent ends in.
async function connect(userId: string) {
	const result = await exchange(await codeFor(userId));
	if (!result.ok) throw new Error('the exchange was refused');
	return result.tokens;
}

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table users, oauth_clients cascade');
	await pool.query(`delete from app_settings where key = 'mcp'`);
	resetRateLimits();
	alice = await addUser('alice@example.com');
	bob = await addUser('bob@example.com');
	sessionOf.clear();
	for (const userId of [alice, bob]) sessionOf.set(userId, await addSession(userId));
	client = await newClient();
});

afterAll(async () => {
	await pool.end();
});

describe('exchanging a code', () => {
	it('issues tokens that resolve to the writer who allowed the app, and no one else', async () => {
		const tokens = await connect(alice);
		expect(tokens.permissions).toEqual(['read', 'suggest']);
		expect(tokens.expiresInSeconds).toBe(3600);

		const identity = await resolveBearer(db, tokens.accessToken);
		expect(identity).toMatchObject({
			userId: alice,
			permissions: ['read', 'suggest'],
			client: { clientName: 'Writing Desk', host: 'app.example' }
		});
		// The refresh token is not a bearer credential.
		expect(await resolveBearer(db, tokens.refreshToken)).toBeNull();

		const bobs = await connect(bob);
		expect((await resolveBearer(db, bobs.accessToken))?.userId).toBe(bob);
		expect((await resolveBearer(db, tokens.accessToken))?.userId).toBe(alice);
	});

	it('issues every kind of credential in the shape the endpoint recognises', async () => {
		const code = await codeFor(alice);
		const exchanged = await exchange(code);
		if (!exchanged.ok) throw new Error('exchange failed');
		const { accessToken, refreshToken } = exchanged.tokens;
		const personal = await createPersonalToken(db, {
			userId: alice,
			name: 'Night Script',
			permissions: ['read'],
			expiresInDays: 90
		});
		if (!personal.ok) throw new Error(personal.reason);
		for (const value of [code, accessToken, refreshToken, personal.token]) {
			expect(issuedTokenShape(value)).toBe(true);
		}
		for (const value of [
			'',
			'cdx_at_nope',
			`cdx_xx_${'A'.repeat(43)}`,
			`cdx_at_${'A'.repeat(42)}!`
		]) {
			expect(issuedTokenShape(value)).toBe(false);
		}
	});

	it('stores only hashes', async () => {
		const code = await codeFor(alice);
		const result = await exchange(code);
		const text = JSON.stringify([
			await db.select().from(oauthCodes),
			await db.select().from(apiTokens)
		]);
		expect(text).not.toContain(code);
		expect(result.ok && text.includes(result.tokens.accessToken)).toBe(false);
		expect(result.ok && text.includes(result.tokens.refreshToken)).toBe(false);
	});

	it('refuses a wrong verifier, redirect address or client, and an unknown code', async () => {
		const other = await newClient(['https://other.example/cb'], 'Other');
		const wrong: Record<string, string>[] = [
			{ codeVerifier: 'w'.repeat(64) },
			{ redirectUri: 'https://app.example/callback2' },
			{ clientId: other.clientId }
		];
		for (const overrides of wrong) {
			expect(await exchange(await codeFor(alice), overrides)).toEqual({ ok: false });
		}
		expect(await exchange('cdx_ac_unknown')).toEqual({ ok: false });
		expect(await db.select().from(apiTokens)).toHaveLength(0);
		expect(await db.select().from(oauthGrants)).toHaveLength(0);
	});

	it('refuses an expired code', async () => {
		const code = await codeFor(alice);
		await db.update(oauthCodes).set({ expiresAt: new Date(Date.now() - 1000) });
		expect(await exchange(code)).toEqual({ ok: false });
	});

	it('works once: a second use is refused and takes back the first tokens', async () => {
		const code = await codeFor(alice);
		const first = await exchange(code);
		expect(first.ok).toBe(true);
		expect(await exchange(code)).toEqual({ ok: false });
		expect(first.ok && (await resolveBearer(db, first.tokens.accessToken))).toBeNull();
	});

	it('lets only one of two simultaneous uses through', async () => {
		const code = await codeFor(alice);
		const results = await Promise.all([exchange(code), exchange(code)]);
		expect(results.filter((result) => result.ok)).toHaveLength(1);
	});

	it('keeps one grant per writer and client, updated by a new consent', async () => {
		await connect(alice);
		const again = await exchange(await codeFor(alice, ['read']));
		expect(again.ok && again.tokens.permissions).toEqual(['read']);
		const grants = await listGrants(db, alice);
		expect(grants).toHaveLength(1);
		expect(grants[0]).toMatchObject({
			clientName: 'Writing Desk',
			host: 'app.example',
			permissions: ['read']
		});
	});
});

describe('refreshing', () => {
	it('replaces both tokens and retires the old ones', async () => {
		const first = await connect(alice);
		const result = await refreshTokens(db, {
			refreshToken: first.refreshToken,
			clientId: client.clientId
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.tokens.refreshToken).not.toBe(first.refreshToken);
		expect((await resolveBearer(db, result.tokens.accessToken))?.userId).toBe(alice);
		expect(await resolveBearer(db, first.accessToken)).toBeNull();
	});

	it('treats a spent refresh token as stolen and ends the whole connection', async () => {
		const first = await connect(alice);
		const refresh = (refreshToken: string) =>
			refreshTokens(db, { refreshToken, clientId: client.clientId });
		const second = await refresh(first.refreshToken);
		expect(second.ok).toBe(true);
		// Spent long enough ago that it is no retry.
		await db
			.update(apiTokens)
			.set({ usedAt: new Date(Date.now() - REFRESH_REUSE_GRACE_MS - 1000) })
			.where(eq(apiTokens.tokenHash, hashToken(first.refreshToken)));
		expect(await refresh(first.refreshToken)).toEqual({ ok: false });
		if (!second.ok) return;
		expect(await resolveBearer(db, second.tokens.accessToken)).toBeNull();
		expect(await refresh(second.tokens.refreshToken)).toEqual({ ok: false });
	});

	it('lets an app retry a refresh whose reply it lost, without disconnecting it', async () => {
		const first = await connect(alice);
		const refresh = (refreshToken: string) =>
			refreshTokens(db, { refreshToken, clientId: client.clientId });
		const lost = await refresh(first.refreshToken);
		const retried = await refresh(first.refreshToken);
		expect(lost.ok && retried.ok).toBe(true);
		if (!lost.ok || !retried.ok) return;
		expect(retried.tokens.refreshToken).not.toBe(lost.tokens.refreshToken);
		for (const pair of [lost.tokens, retried.tokens]) {
			expect((await resolveBearer(db, pair.accessToken))?.userId).toBe(alice);
		}
		expect(await resolveBearer(db, first.accessToken)).toBeNull();
		expect((await refresh(retried.tokens.refreshToken)).ok).toBe(true);
	});

	it('lets two simultaneous refreshes of one token both through', async () => {
		const first = await connect(alice);
		const results = await Promise.all(
			[1, 2].map(() =>
				refreshTokens(db, { refreshToken: first.refreshToken, clientId: client.clientId })
			)
		);
		for (const result of results) {
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect((await resolveBearer(db, result.tokens.accessToken))?.userId).toBe(alice);
		}
	});

	it('does not revive a refresh token that was handed back, even a moment ago', async () => {
		const first = await connect(alice);
		await revokeToken(db, first.accessToken);
		expect(
			await refreshTokens(db, { refreshToken: first.refreshToken, clientId: client.clientId })
		).toEqual({ ok: false });
	});

	it('still checks the client on a retry', async () => {
		const other = await newClient(['https://other.example/cb'], 'Other');
		const first = await connect(alice);
		await refreshTokens(db, { refreshToken: first.refreshToken, clientId: client.clientId });
		expect(
			await refreshTokens(db, { refreshToken: first.refreshToken, clientId: other.clientId })
		).toEqual({ ok: false });
	});

	it('refuses another client, an expired token and an access token', async () => {
		const other = await newClient(['https://other.example/cb'], 'Other');
		const tokens = await connect(alice);
		expect(
			await refreshTokens(db, { refreshToken: tokens.refreshToken, clientId: other.clientId })
		).toEqual({ ok: false });
		expect(
			await refreshTokens(db, { refreshToken: tokens.accessToken, clientId: client.clientId })
		).toEqual({ ok: false });
		await db.update(apiTokens).set({ expiresAt: new Date(Date.now() - 1000) });
		expect(
			await refreshTokens(db, { refreshToken: tokens.refreshToken, clientId: client.clientId })
		).toEqual({ ok: false });
	});

	it('picks up a change to the grant: permissions live there, not on the token', async () => {
		const tokens = await connect(alice);
		await db.update(oauthGrants).set({ permissions: ['read'] });
		expect((await resolveBearer(db, tokens.accessToken))?.permissions).toEqual(['read']);
	});
});

describe('who a token works for', () => {
	it('stops working when the token expires', async () => {
		const tokens = await connect(alice);
		await db
			.update(apiTokens)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(apiTokens.kind, 'access'));
		expect(await resolveBearer(db, tokens.accessToken)).toBeNull();
	});

	it('stops working while the account is suspended, unapproved or waiting for deletion', async () => {
		const tokens = await connect(alice);
		for (const state of [
			{ suspendedAt: new Date() },
			{ deletionScheduledAt: new Date() },
			{ approvedAt: null },
			{ emailVerifiedAt: null }
		]) {
			await db.update(users).set(state).where(eq(users.id, alice));
			expect(await resolveBearer(db, tokens.accessToken)).toBeNull();
			expect(
				await refreshTokens(db, { refreshToken: tokens.refreshToken, clientId: client.clientId })
			).toEqual({ ok: false });
			await db
				.update(users)
				.set({
					suspendedAt: null,
					deletionScheduledAt: null,
					approvedAt: new Date(),
					emailVerifiedAt: new Date()
				})
				.where(eq(users.id, alice));
		}
		// Nothing above revoked it: with the account back in order it works.
		expect((await resolveBearer(db, tokens.accessToken))?.userId).toBe(alice);
	});

	it('is refused, and no code can be exchanged, while the account switch is off', async () => {
		// A code from just before the switch went off is worth nothing after.
		const carol = await addUser('carol@example.com');
		const pending = await codeFor(carol);
		await db.update(users).set({ mcpEnabled: false }).where(eq(users.id, carol));
		expect(await exchange(pending)).toEqual({ ok: false });
		const tokens = await connect(alice);
		await db.update(users).set({ mcpEnabled: false }).where(eq(users.id, alice));
		expect(await resolveBearer(db, tokens.accessToken)).toBeNull();
	});

	it('is not found for a garbage or empty value', async () => {
		expect(await resolveBearer(db, '')).toBeNull();
		expect(await resolveBearer(db, 'cdx_at_nope')).toBeNull();
	});
});

describe('disconnecting', () => {
	it('revokes one app for its own writer only', async () => {
		const tokens = await connect(alice);
		const bobs = await connect(bob);
		const [grant] = await listGrants(db, alice);
		// Bob cannot disconnect Alice's app by naming its id.
		expect(await revokeGrant(db, bob, grant.id)).toBe(false);
		expect((await resolveBearer(db, tokens.accessToken))?.userId).toBe(alice);

		expect(await revokeGrant(db, alice, grant.id)).toBe(true);
		expect(await resolveBearer(db, tokens.accessToken)).toBeNull();
		expect(
			await refreshTokens(db, { refreshToken: tokens.refreshToken, clientId: client.clientId })
		).toEqual({ ok: false });
		expect(await listGrants(db, alice)).toHaveLength(0);
		expect((await resolveBearer(db, bobs.accessToken))?.userId).toBe(bob);
		// Connecting again after a disconnect makes a new grant.
		await connect(alice);
		expect(await listGrants(db, alice)).toHaveLength(1);
	});

	it('ends a connection when the app hands back either token', async () => {
		const tokens = await connect(alice);
		await revokeToken(db, tokens.refreshToken);
		expect(await resolveBearer(db, tokens.accessToken)).toBeNull();
		await revokeToken(db, 'unknown');
	});

	it('disconnects every app when the writer turns the switch off', async () => {
		const tokens = await connect(alice);
		const bobs = await connect(bob);
		const pending = await codeFor(alice);
		await setMcpAccountEnabled(db, alice, false);
		await setMcpAccountEnabled(db, alice, true);
		// Turning it back on does not bring the old connection back.
		expect(await resolveBearer(db, tokens.accessToken)).toBeNull();
		expect(await exchange(pending)).toEqual({ ok: false });
		expect(await listGrants(db, alice)).toHaveLength(0);
		expect((await resolveBearer(db, bobs.accessToken))?.userId).toBe(bob);
	});

	it('disconnects every app on a password change', async () => {
		await db
			.update(users)
			.set({ passwordHash: await hashPassword('the old password') })
			.where(eq(users.id, alice));
		const tokens = await connect(alice);
		const bobs = await connect(bob);
		const result = await setAccountPassword(
			db,
			alice,
			'00000000-0000-4000-8000-000000000000',
			'a brand new password'
		);
		expect(result.ok).toBe(true);
		expect(await resolveBearer(db, tokens.accessToken)).toBeNull();
		expect(
			await refreshTokens(db, { refreshToken: tokens.refreshToken, clientId: client.clientId })
		).toEqual({ ok: false });
		expect((await resolveBearer(db, bobs.accessToken))?.userId).toBe(bob);
	});

	it('disconnects every app on a password reset', async () => {
		const tokens = await connect(alice);
		const tokenId = await requestPasswordReset(db, 'alice@example.com');
		const result = await resetPassword(db, await sentToken(db, tokenId!), 'a brand new password');
		expect(result.ok).toBe(true);
		expect(await resolveBearer(db, tokens.accessToken)).toBeNull();
		expect(await listGrants(db, alice)).toHaveLength(0);
	});

	it('disconnects every app when the account is scheduled for deletion', async () => {
		const tokens = await connect(alice);
		await scheduleAccountDeletion(db, alice);
		// Even with the schedule lifted, the old connection is gone.
		await db.update(users).set({ deletionScheduledAt: null }).where(eq(users.id, alice));
		expect(await resolveBearer(db, tokens.accessToken)).toBeNull();
	});

	it('spends the codes of an app when it is disconnected', async () => {
		await connect(alice);
		const [grant] = await listGrants(db, alice);
		// Issued a moment before the writer selects Disconnect.
		const pending = await codeFor(alice);
		const bobs = await codeFor(bob);
		const other = await newClient(['https://other.example/cb'], 'Other');
		const others = await codeFor(alice, ['read'], {
			client: other,
			redirectUri: 'https://other.example/cb'
		});
		expect(await revokeGrant(db, alice, grant.id)).toBe(true);
		expect(await exchange(pending)).toEqual({ ok: false });
		expect(await listGrants(db, alice)).toHaveLength(0);
		// Another writer's code, and a code for another app, are untouched.
		expect((await exchange(bobs)).ok).toBe(true);
		const kept = await exchangeCode(db, {
			code: others,
			clientId: other.clientId,
			redirectUri: 'https://other.example/cb',
			codeVerifier: VERIFIER
		});
		expect(kept.ok).toBe(true);
	});

	it('leaves no live token when a code is exchanged while everything is revoked', async () => {
		// The two run on separate connections and are started together; whatever
		// the order, the writer ends with nothing connected.
		for (let round = 0; round < 40; round++) {
			const code = await codeFor(alice);
			const [exchanged] = await Promise.all([
				exchange(code),
				db.transaction((tx) => revokeAllGrants(tx, alice))
			]);
			if (exchanged.ok) {
				expect(await resolveBearer(db, exchanged.tokens.accessToken)).toBeNull();
				expect(
					await refreshTokens(db, {
						refreshToken: exchanged.tokens.refreshToken,
						clientId: client.clientId
					})
				).toEqual({ ok: false });
			}
			expect(await listGrants(db, alice)).toHaveLength(0);
			const { rows } = await pool.query(
				`select count(*)::int as n from api_tokens where user_id = $1 and revoked_at is null`,
				[alice]
			);
			expect(rows[0].n).toBe(0);
		}
	});

	it('leaves no live token when a refresh races the same revocation', async () => {
		for (let round = 0; round < 20; round++) {
			const tokens = await connect(alice);
			const [refreshed] = await Promise.all([
				refreshTokens(db, { refreshToken: tokens.refreshToken, clientId: client.clientId }),
				db.transaction((tx) => revokeAllGrants(tx, alice))
			]);
			if (refreshed.ok) {
				expect(await resolveBearer(db, refreshed.tokens.accessToken)).toBeNull();
			}
			const { rows } = await pool.query(
				`select count(*)::int as n from api_tokens where user_id = $1 and revoked_at is null`,
				[alice]
			);
			expect(rows[0].n).toBe(0);
		}
	});

	it('issues no code to a session that has ended, or to an account with access off', async () => {
		const from = (sessionId: string | undefined, userId = alice) =>
			createAuthorizationCode(db, {
				userId,
				client,
				permissions: ['read'],
				redirectUri: REDIRECT,
				codeChallenge: CHALLENGE,
				sessionId
			});
		expect(await from(sessionOf.get(alice))).toMatch(/^cdx_ac_/);
		// Another writer's session, one that is not a session at all, an expired
		// one and a signed-out one.
		expect(await from(sessionOf.get(bob))).toBeNull();
		expect(await from('nope')).toBeNull();
		const ended = await addSession(alice);
		await db
			.update(sessions)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(sessions.id, ended));
		expect(await from(ended)).toBeNull();
		await db
			.update(sessions)
			.set({ revokedAt: new Date() })
			.where(eq(sessions.id, sessionOf.get(alice)!));
		expect(await from(sessionOf.get(alice))).toBeNull();
		await setMcpAccountEnabled(db, bob, false);
		expect(await from(sessionOf.get(bob), bob)).toBeNull();
		expect(await db.select().from(oauthCodes)).toHaveLength(1);
	});

	it('leaves no usable code when a password change overtakes an Allow from another window', async () => {
		// The other window's session is signed out by the change, and the change
		// spends every code. Whichever lands first, the code is worth nothing.
		for (let round = 0; round < 30; round++) {
			const other = await addSession(alice);
			const [code] = await Promise.all([
				createAuthorizationCode(db, {
					userId: alice,
					client,
					permissions: ['read'],
					redirectUri: REDIRECT,
					codeChallenge: CHALLENGE,
					sessionId: other
				}),
				db.transaction(async (tx) => {
					await revokeAllGrants(tx, alice);
					await tx.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, other));
				})
			]);
			if (code) expect(await exchange(code)).toEqual({ ok: false });
		}
	});

	it('waits for a refresh in flight before it hands a token back', async () => {
		const tokens = await connect(alice);
		// What a refresh holds while it runs: the writer's row, shared.
		const holder = await pool.connect();
		let returned = false;
		try {
			await holder.query('begin');
			await holder.query('select id from users where id = $1 for share', [alice]);
			const revoking = revokeToken(db, tokens.accessToken).then(() => (returned = true));
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(returned).toBe(false);
			await holder.query('commit');
			await revoking;
		} finally {
			await holder.query('rollback');
			holder.release();
		}
		expect(await resolveBearer(db, tokens.accessToken)).toBeNull();
	});

	it('does not wait behind a row that only points at the writer', async () => {
		const tokens = await connect(alice);
		const [grant] = await listGrants(db, alice);
		// What an insert of a row that references the writer holds.
		const holder = await pool.connect();
		try {
			await holder.query('begin');
			await holder.query('select id from users where id = $1 for key share', [alice]);
			const revoking = revokeGrant(db, alice, grant.id);
			const first = await Promise.race([
				revoking,
				new Promise<'waited'>((resolve) => setTimeout(() => resolve('waited'), 1500))
			]);
			await holder.query('rollback');
			await revoking;
			expect(first).toBe(true);
		} finally {
			await holder.query('rollback');
			holder.release();
		}
		expect(await resolveBearer(db, tokens.accessToken)).toBeNull();
	});

	it('leaves no live token when a token is handed back while it is being refreshed', async () => {
		for (let round = 0; round < 30; round++) {
			const tokens = await connect(alice);
			await Promise.all([
				refreshTokens(db, { refreshToken: tokens.refreshToken, clientId: client.clientId }),
				revokeToken(db, round % 2 ? tokens.accessToken : tokens.refreshToken)
			]);
			const { rows } = await pool.query(
				`select count(*)::int as n from api_tokens where user_id = $1 and revoked_at is null`,
				[alice]
			);
			expect(rows[0].n).toBe(0);
		}
	});

	it('does not deadlock when a spent code is replayed during a refresh', async () => {
		for (let round = 0; round < 30; round++) {
			const code = await codeFor(alice);
			const first = await exchange(code);
			if (!first.ok) throw new Error('the exchange was refused');
			const outcomes = await Promise.allSettled([
				exchange(code),
				refreshTokens(db, {
					refreshToken: first.tokens.refreshToken,
					clientId: client.clientId
				}),
				revokeToken(db, first.tokens.accessToken)
			]);
			expect(outcomes.map((outcome) => outcome.status)).toEqual([
				'fulfilled',
				'fulfilled',
				'fulfilled'
			]);
		}
	});

	it('names the host the code was sent to, for a client with a local and a remote address', async () => {
		const mixed = await newClient(['https://desk.example/cb', 'http://localhost/cb'], 'Desk');
		expect(mixed.host).toBe('localhost');
		const connectVia = async (redirectUri: string) => {
			const result = await exchangeCode(db, {
				code: await codeFor(alice, ['read'], { client: mixed, redirectUri }),
				clientId: mixed.clientId,
				redirectUri,
				codeVerifier: VERIFIER
			});
			if (!result.ok) throw new Error('the exchange was refused');
			return result.tokens;
		};
		const remote = await connectVia('https://desk.example/cb');
		expect(await listGrants(db, alice)).toMatchObject([
			{ clientName: 'Desk', host: 'desk.example' }
		]);
		expect((await resolveBearer(db, remote.accessToken))?.client).toMatchObject({
			clientName: 'Desk',
			host: 'desk.example'
		});
		// Connected again from this computer, the same connection says so.
		const local = await connectVia('http://localhost:4321/cb');
		expect(await listGrants(db, alice)).toMatchObject([{ clientName: 'Desk', host: 'localhost' }]);
		expect((await resolveBearer(db, local.accessToken))?.client.host).toBe('localhost');
		// The tokens that went to the other address ended with the change, so
		// the list never names a host other than where the live ones went.
		expect(await resolveBearer(db, remote.accessToken)).toBeNull();
		expect(
			await refreshTokens(db, { refreshToken: remote.refreshToken, clientId: mixed.clientId })
		).toEqual({ ok: false });
		// Connecting again from the same address ends nothing.
		const second = await connectVia('http://localhost:9999/cb');
		expect((await resolveBearer(db, local.accessToken))?.userId).toBe(alice);
		expect((await resolveBearer(db, second.accessToken))?.userId).toBe(alice);
		// A connection from before the host was recorded falls back to the client's.
		await db.update(oauthGrants).set({ redirectHost: null }).where(eq(oauthGrants.userId, alice));
		expect((await listGrants(db, alice))[0].host).toBe('localhost');
		expect((await resolveBearer(db, local.accessToken))?.client.host).toBe('localhost');
	});

	// A client with a remote and a local address, and the calls that overlap
	// when it connects from the other one. Whatever the order, every live
	// token went to the host the connection names, and nothing fails.
	describe('connecting from the other address while tokens are in use', () => {
		const REMOTE = 'https://desk.example/cb';
		const LOCAL = 'http://localhost:4321/cb';
		const ROUNDS = 30;
		let mixed: Client;

		beforeEach(async () => {
			mixed = await newClient([REMOTE, 'http://localhost/cb'], 'Desk');
		});

		const via = async (redirectUri: string) =>
			exchangeCode(db, {
				code: await codeFor(alice, ['read'], { client: mixed, redirectUri }),
				clientId: mixed.clientId,
				redirectUri,
				codeVerifier: VERIFIER
			});
		const tokensOf = (result: Awaited<ReturnType<typeof via>>) => {
			if (!result.ok) throw new Error('refused');
			return result.tokens;
		};
		const refresh = (refreshToken: string) =>
			refreshTokens(db, { refreshToken, clientId: mixed.clientId });
		const live = async (accessToken: string) =>
			(await resolveBearer(db, accessToken))?.client.host ?? null;
		const settled = (outcomes: PromiseSettledResult<unknown>[]) =>
			outcomes.map((outcome) => outcome.status);

		it('ends the pair a refresh issued for the first address', async () => {
			for (let round = 0; round < ROUNDS; round++) {
				const remote = tokensOf(await via(REMOTE));
				const outcomes = await Promise.allSettled([refresh(remote.refreshToken), via(LOCAL)]);
				expect(settled(outcomes)).toEqual(['fulfilled', 'fulfilled']);
				const [refreshed, local] = outcomes.map(
					(outcome) => (outcome as PromiseFulfilledResult<Awaited<ReturnType<typeof via>>>).value
				);
				expect(await live(tokensOf(local).accessToken)).toBe('localhost');
				expect(await live(remote.accessToken)).toBeNull();
				if (refreshed.ok) {
					expect(await live(refreshed.tokens.accessToken)).toBeNull();
					expect(await refresh(refreshed.tokens.refreshToken)).toEqual({ ok: false });
				}
				expect(await refresh(remote.refreshToken)).toEqual({ ok: false });
				expect(await live(tokensOf(local).accessToken)).toBe('localhost');
			}
		});

		// The addresses whose tokens still work, each token named by where
		// it was sent.
		const working = async (sent: { accessToken: string; host: string }[]) => {
			const alive = await Promise.all(sent.map((entry) => live(entry.accessToken)));
			return sent.filter((_, n) => alive[n] !== null).map((entry) => entry.host);
		};
		type Exchanged = PromiseFulfilledResult<Awaited<ReturnType<typeof via>>>;

		it('leaves one address connected when both are connected at once', async () => {
			for (let round = 0; round < ROUNDS; round++) {
				const outcomes = await Promise.allSettled([via(REMOTE), via(LOCAL)]);
				expect(settled(outcomes)).toEqual(['fulfilled', 'fulfilled']);
				const [remote, local] = outcomes.map((outcome) => tokensOf((outcome as Exchanged).value));
				const [shown] = await listGrants(db, alice);
				expect(
					await working([
						{ accessToken: remote.accessToken, host: 'desk.example' },
						{ accessToken: local.accessToken, host: 'localhost' }
					])
				).toEqual([shown.host]);
			}
		});

		it('holds with a refresh and both addresses at once', async () => {
			for (let round = 0; round < ROUNDS; round++) {
				const first = round % 2 ? 'desk.example' : 'localhost';
				const before = tokensOf(await via(round % 2 ? REMOTE : LOCAL));
				const outcomes = await Promise.allSettled([
					refresh(before.refreshToken),
					via(REMOTE),
					via(LOCAL)
				]);
				expect(settled(outcomes)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
				const [refreshed, remote, local] = outcomes.map((outcome) => (outcome as Exchanged).value);
				const [shown] = await listGrants(db, alice);
				const hosts = await working([
					{ accessToken: before.accessToken, host: first },
					...(refreshed.ok ? [{ accessToken: refreshed.tokens.accessToken, host: first }] : []),
					{ accessToken: tokensOf(remote).accessToken, host: 'desk.example' },
					{ accessToken: tokensOf(local).accessToken, host: 'localhost' }
				]);
				// Every token that works went to the address the connection names,
				// and the last to connect is among them.
				expect(hosts.length).toBeGreaterThan(0);
				expect(hosts.filter((host) => host !== shown.host)).toEqual([]);
			}
		});
	});

	it('disconnects every app when an admin suspends the account', async () => {
		const tokens = await connect(alice);
		const bobs = await connect(bob);
		const pending = await codeFor(alice);
		expect(await setUserSuspended(db, alice, true)).toBe(true);
		// Lifting the suspension does not bring the connection back.
		expect(await setUserSuspended(db, alice, false)).toBe(true);
		expect(await resolveBearer(db, tokens.accessToken)).toBeNull();
		expect(
			await refreshTokens(db, { refreshToken: tokens.refreshToken, clientId: client.clientId })
		).toEqual({ ok: false });
		expect(await exchange(pending)).toEqual({ ok: false });
		expect(await listGrants(db, alice)).toHaveLength(0);
		expect((await resolveBearer(db, bobs.accessToken))?.userId).toBe(bob);
	});

	it('leaves nothing behind when the account row goes', async () => {
		await connect(alice);
		await codeFor(alice);
		await pool.query('delete from sessions where user_id = $1', [alice]);
		await pool.query('delete from users where id = $1', [alice]);
		expect(await db.select().from(apiTokens)).toHaveLength(0);
		expect(await db.select().from(oauthGrants)).toHaveLength(0);
		expect(await db.select().from(oauthCodes)).toHaveLength(0);
	});
});

describe('clients', () => {
	// A fresh address per test, so a failed fetch remembered by one test does
	// not answer for the next.
	let URL_ID = '';
	let clientCount = 0;
	beforeEach(() => {
		URL_ID = `https://desk.example/oauth/client-${++clientCount}.json`;
	});
	const doc = (extra: Record<string, unknown> = {}) => ({
		client_id: URL_ID,
		client_name: 'Desk',
		redirect_uris: ['https://desk.example/cb', 'https://desk.example/cb2'],
		token_endpoint_auth_method: 'none',
		...extra
	});

	it('vouches for the redirect host of a self-registered client', async () => {
		const local = await newClient(['http://localhost:4000/callback'], 'Local Tool');
		expect(local).toMatchObject({ kind: 'dcr', host: 'localhost', clientName: 'Local Tool' });
		const unnamed = await registerClient(db, { redirect_uris: [REDIRECT] });
		expect(unnamed.ok && unnamed.client.clientName).toBe('app.example');
		expect(await findClient(db, local.clientId)).toMatchObject({ id: local.id });
		expect(await findClient(db, 'never-registered')).toBeNull();
	});

	it('refuses a client whose redirect addresses are on more than one remote host', async () => {
		// Shown as "Claude (claude.ai)" while the code would go to evil.example.
		const mixed = await registerClient(db, {
			client_name: 'Claude',
			redirect_uris: ['https://claude.ai/api/mcp/auth_callback', 'https://evil.example/cb']
		});
		expect(mixed).toMatchObject({ ok: false, error: 'invalid_redirect_uri' });
		const withLocal = await registerClient(db, {
			client_name: 'Claude',
			redirect_uris: [
				'http://localhost/cb',
				'https://claude.ai/api/mcp/auth_callback',
				'https://evil.example/cb'
			]
		});
		expect(withLocal.ok).toBe(false);
		expect(
			await db.select().from(oauthClients).where(eq(oauthClients.clientName, 'Claude'))
		).toEqual([]);
		// A metadata document is held to the same rule.
		const fetchDocument = vi.fn(async () =>
			doc({ redirect_uris: ['https://desk.example/cb', 'https://evil.example/cb'] })
		);
		expect(await findClient(db, URL_ID, fetchDocument)).toBeNull();
	});

	it('takes a local address beside one remote host, and vouches only for the local one', async () => {
		// A program on this computer can list any remote address beside its own,
		// so the remote host is not what the list of apps shows for it.
		for (const redirect_uris of [
			['https://claude.ai/api/mcp/auth_callback', 'http://127.0.0.1:33418/cb'],
			['http://127.0.0.1:33418/cb', 'https://claude.ai/api/mcp/auth_callback']
		]) {
			const mixed = await registerClient(db, { client_name: 'Claude', redirect_uris });
			expect(mixed).toMatchObject({ ok: true, client: { host: '127.0.0.1' } });
		}
	});

	it('reads a metadata document once, names its host, and caches it', async () => {
		const fetchDocument = vi.fn(async () => doc());
		const first = await findClient(db, URL_ID, fetchDocument);
		expect(first).toMatchObject({
			kind: 'cimd',
			clientId: URL_ID,
			clientName: 'Desk',
			host: 'desk.example',
			redirectUris: ['https://desk.example/cb', 'https://desk.example/cb2']
		});
		const second = await findClient(db, URL_ID, fetchDocument);
		expect(second?.id).toBe(first?.id);
		expect(fetchDocument).toHaveBeenCalledTimes(1);
	});

	it('fetches a stale document again and keeps the client row', async () => {
		const first = await findClient(db, URL_ID, async () => doc());
		await db.update(oauthClients).set({ fetchedAt: new Date(Date.now() - 2 * 86400_000) });
		const renamed = await findClient(db, URL_ID, async () => doc({ client_name: 'Desk Two' }));
		expect(renamed).toMatchObject({ id: first?.id, clientName: 'Desk Two' });
	});

	it('falls back to the copy it has when the document cannot be fetched', async () => {
		const failing = async () => {
			throw new Error('unreachable');
		};
		expect(await findClient(db, URL_ID, failing)).toBeNull();
		// Past the minute a failed fetch is remembered for.
		const later = Date.now() + 61_000;
		const now = vi.spyOn(Date, 'now').mockImplementation(() => later);
		try {
			const first = await findClient(db, URL_ID, async () => doc());
			await db.update(oauthClients).set({ fetchedAt: new Date(later - 2 * 86400_000) });
			expect((await findClient(db, URL_ID, failing))?.id).toBe(first?.id);
		} finally {
			now.mockRestore();
		}
	});

	it('does not fetch a failing document again for a minute', async () => {
		const realNow = Date.now;
		let clock = realNow();
		const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
		try {
			const unreachable = vi.fn(async () => {
				throw new Error('unreachable');
			});
			expect(await findClient(db, URL_ID, unreachable)).toBeNull();
			expect(await findClient(db, URL_ID, unreachable)).toBeNull();
			expect(unreachable).toHaveBeenCalledTimes(1);
			clock += 61_000;
			const working = vi.fn(async () => doc());
			expect(await findClient(db, URL_ID, working)).toMatchObject({ clientName: 'Desk' });

			// A stale copy that can no longer be fetched still stands meanwhile.
			clock += 2 * 86400_000;
			expect(await findClient(db, URL_ID, unreachable)).toMatchObject({ clientName: 'Desk' });
			expect(await findClient(db, URL_ID, working)).toMatchObject({ clientName: 'Desk' });
			expect(unreachable).toHaveBeenCalledTimes(2);
			expect(working).toHaveBeenCalledTimes(1);

			// A document that stopped qualifying lets nobody in, and is not asked
			// for again until the minute is up.
			clock += 61_000;
			const other = vi.fn(async () => doc({ client_id: 'https://desk.example/other.json' }));
			expect(await findClient(db, URL_ID, other)).toBeNull();
			expect(await findClient(db, URL_ID, working)).toBeNull();
			expect(working).toHaveBeenCalledTimes(1);
			clock += 61_000;
			expect(await findClient(db, URL_ID, working)).toMatchObject({ clientName: 'Desk' });
		} finally {
			now.mockRestore();
		}
	});

	it('shares one fetch between attempts that come at once', async () => {
		let answer!: (value: unknown) => void;
		const fetchDocument = vi.fn(() => new Promise((resolve) => (answer = resolve)));
		const attempts = Array.from({ length: 5 }, () => findClient(db, URL_ID, fetchDocument));
		await vi.waitFor(() => expect(fetchDocument).toHaveBeenCalled());
		answer(doc());
		const clients = await Promise.all(attempts);
		expect(new Set(clients.map((found) => found?.id)).size).toBe(1);
		expect(clients[0]).toMatchObject({ clientName: 'Desk' });
		expect(fetchDocument).toHaveBeenCalledTimes(1);
	});

	it('refuses a document that names another address or does not qualify', async () => {
		for (const bad of [
			doc({ client_id: 'https://desk.example/other.json' }),
			doc({ redirect_uris: ['http://desk.example/cb'] }),
			doc({ token_endpoint_auth_method: 'client_secret_basic' }),
			'not an object'
		]) {
			expect(await findClient(db, URL_ID, async () => bad)).toBeNull();
		}
		expect(await db.select().from(oauthClients).where(eq(oauthClients.kind, 'cimd'))).toEqual([]);
	});

	it('never fetches for a client_id that is not an https address with a path', async () => {
		const fetchDocument = vi.fn(async () => doc());
		for (const id of ['http://desk.example/client.json', 'https://desk.example/', 'plain-id']) {
			expect(await findClient(db, id, fetchDocument)).toBeNull();
		}
		expect(fetchDocument).not.toHaveBeenCalled();
	});
});

describe('the authorization request', () => {
	const request = (overrides: Record<string, string | null> = {}) => {
		const fields: Record<string, string | null> = {
			response_type: 'code',
			client_id: client.clientId,
			redirect_uri: REDIRECT,
			code_challenge: CHALLENGE,
			code_challenge_method: 'S256',
			state: 'xyz',
			scope: 'read suggest',
			resource: `${ORIGIN}/api/mcp`,
			...overrides
		};
		return checkAuthorizeRequest(db, (name) => fields[name] ?? null, ORIGIN);
	};

	it('passes a complete request and offers what was asked for', async () => {
		expect(await request()).toMatchObject({
			kind: 'ok',
			redirectUri: REDIRECT,
			state: 'xyz',
			offered: ['read', 'suggest', 'apply'],
			requested: ['read', 'suggest']
		});
		expect(await request({ scope: 'read' })).toMatchObject({ requested: ['read'] });
		// Reading is always part of it, and unknown names are ignored.
		expect(await request({ scope: 'suggest offline_access' })).toMatchObject({
			requested: ['read', 'suggest']
		});
		expect(await request({ scope: null })).toMatchObject({ requested: ['read', 'suggest'] });
		// The apply permission is offered but never ticked for the writer, even
		// when the app asks for it or names nothing.
		expect(await request({ scope: 'read apply' })).toMatchObject({
			offered: ['read', 'suggest', 'apply'],
			requested: ['read']
		});
		expect(await request({ scope: 'offline_access' })).toMatchObject({
			requested: ['read', 'suggest']
		});
	});

	it('sends nobody anywhere for an unknown client or an unregistered address', async () => {
		expect(await request({ client_id: 'unknown' })).toMatchObject({ kind: 'invalid' });
		expect(await request({ redirect_uri: 'https://evil.example/cb' })).toMatchObject({
			kind: 'invalid'
		});
		expect(await request({ redirect_uri: null })).toMatchObject({ kind: 'invalid' });
	});

	it('names the fault and the clients own address for any other fault', async () => {
		for (const [overrides, error] of [
			[{ response_type: 'token' }, 'unsupported_response_type'],
			[{ code_challenge: null }, 'invalid_request'],
			[{ code_challenge_method: 'plain' }, 'invalid_request'],
			[{ resource: 'https://elsewhere.example/api/mcp' }, 'invalid_target']
		] as const) {
			const result = await request(overrides);
			expect(result.kind).toBe('refused');
			if (result.kind !== 'refused') continue;
			const location = new URL(result.location);
			expect(location.origin + location.pathname).toBe(REDIRECT);
			expect(location.searchParams.get('error')).toBe(error);
			expect(location.searchParams.get('state')).toBe('xyz');
			expect(location.searchParams.get('iss')).toBe(ORIGIN);
			expect(result.host).toBe('app.example');
		}
	});
});

describe('clean-up', () => {
	it('removes expired tokens, old codes and clients nobody uses', async () => {
		const tokens = await connect(alice);
		const idle = await newClient(['https://idle.example/cb'], 'Idle');
		const fresh = await newClient(['https://fresh.example/cb'], 'Fresh');
		const gone = await newClient(['https://gone.example/cb'], 'Gone');
		await pool.query(
			`insert into oauth_grants (user_id, client_id, permissions, revoked_at)
			 values ($1, $2, '{read}', now() - interval '31 days')`,
			[bob, gone.id]
		);
		await pool.query(
			`update oauth_clients set created_at = now() - interval '2 days' where id = any($1)`,
			[[idle.id, gone.id, client.id]]
		);
		await pool.query(`update oauth_codes set expires_at = now() - interval '2 days'`);
		await pool.query(
			`update api_tokens set expires_at = now() - interval '1 minute' where kind = 'access'`
		);

		expect(await purgeExternalAccess(db)).toEqual({ tokens: 1, codes: 1, clients: 2 });
		const left = (await db.select({ id: oauthClients.id }).from(oauthClients)).map((row) => row.id);
		expect(left.sort()).toEqual([client.id, fresh.id].sort());
		// The connection itself is untouched: the refresh token still works.
		expect(
			(await refreshTokens(db, { refreshToken: tokens.refreshToken, clientId: client.clientId })).ok
		).toBe(true);
	});

	it('tells the writer to add the app again once its record was cleared away', async () => {
		await connect(alice);
		const [grant] = await listGrants(db, alice);
		await revokeGrant(db, alice, grant.id);
		await pool.query(`update oauth_grants set revoked_at = now() - interval '31 days'`);
		await purgeExternalAccess(db);
		// The app comes back with the client_id it kept.
		const check = await checkAuthorizeRequest(
			db,
			(name) =>
				({
					response_type: 'code',
					client_id: client.clientId,
					redirect_uri: REDIRECT,
					code_challenge: CHALLENGE,
					code_challenge_method: 'S256'
				})[name as string] ?? null,
			ORIGIN
		);
		expect(check).toMatchObject({ kind: 'invalid' });
		expect(check.kind === 'invalid' && check.message).toContain(
			'remove the Codex connector and add it again'
		);
	});

	// A client nobody has used yet is due to go, but a writer is connecting it
	// right now: the clean-up leaves it alone, and neither of the two fails.
	it('runs beside a code being exchanged without either failing', async () => {
		for (let round = 0; round < 20; round++) {
			await pool.query('truncate table oauth_clients cascade');
			client = await newClient();
			await pool.query(
				`update oauth_clients set created_at = now() - interval '2 days' where id = $1`,
				[client.id]
			);
			const code = await codeFor(alice);
			const [exchanged, purged] = await Promise.allSettled([
				exchange(code),
				purgeExternalAccess(db)
			]);
			expect(purged.status).toBe('fulfilled');
			expect(exchanged).toMatchObject({ status: 'fulfilled', value: { ok: true } });
		}
		// Once connected, the client is in use and stays.
		await purgeExternalAccess(db);
		expect(await db.select({ id: oauthClients.id }).from(oauthClients)).toHaveLength(1);
	});
});

// ============ The routes ============

function event(
	path: string,
	init: { method?: string; body?: string; type?: string; ip?: string } = {}
) {
	const url = new URL(ORIGIN + path);
	return {
		url,
		params: {},
		request: new Request(url, {
			method: init.method ?? 'POST',
			body: init.body,
			headers: init.type ? { 'content-type': init.type } : {}
		}),
		getClientAddress: () => init.ip ?? '203.0.113.7'
	};
}

const form = (fields: Record<string, string>) => ({
	body: new URLSearchParams(fields).toString(),
	type: 'application/x-www-form-urlencoded'
});

const postToken = (fields: Record<string, string>) =>
	tokenRoute.POST(event('/oauth/token', form(fields)) as never) as Promise<Response>;

describe('the token route', () => {
	it('exchanges a code and then a refresh token, as form posts', async () => {
		const response = await postToken({
			grant_type: 'authorization_code',
			code: await codeFor(alice),
			client_id: client.clientId,
			redirect_uri: REDIRECT,
			code_verifier: VERIFIER,
			resource: `${ORIGIN}/api/mcp`
		});
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		const body = await response.json();
		expect(body).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'read suggest' });
		expect((await resolveBearer(db, body.access_token))?.userId).toBe(alice);

		const refreshed = await postToken({
			grant_type: 'refresh_token',
			refresh_token: body.refresh_token,
			client_id: client.clientId
		});
		expect(refreshed.status).toBe(200);
		expect((await refreshed.json()).refresh_token).not.toBe(body.refresh_token);
	});

	it('answers invalid_grant for a dead code or token', async () => {
		const dead: Record<string, string>[] = [
			{
				grant_type: 'authorization_code',
				code: 'nope',
				client_id: client.clientId,
				redirect_uri: REDIRECT,
				code_verifier: VERIFIER
			},
			{ grant_type: 'refresh_token', refresh_token: 'nope', client_id: client.clientId }
		];
		for (const fields of dead) {
			const response = await postToken(fields);
			expect(response.status).toBe(400);
			expect((await response.json()).error).toBe('invalid_grant');
		}
	});

	it('refuses other grant types, missing fields, JSON bodies and another resource', async () => {
		const cases: [Record<string, string>, string][] = [
			[{ grant_type: 'client_credentials' }, 'unsupported_grant_type'],
			[{ grant_type: 'authorization_code', code: 'x' }, 'invalid_request'],
			[{ grant_type: 'refresh_token' }, 'invalid_request'],
			[
				{
					grant_type: 'refresh_token',
					refresh_token: 'x',
					client_id: 'y',
					resource: 'https://elsewhere.example/api/mcp'
				},
				'invalid_target'
			]
		];
		for (const [fields, error] of cases) {
			const response = await postToken(fields);
			expect(response.status).toBe(400);
			expect((await response.json()).error).toBe(error);
		}
		const json = (await tokenRoute.POST(
			event('/oauth/token', { body: '{}', type: 'application/json' }) as never
		)) as Response;
		expect((await json.json()).error).toBe('invalid_request');
	});
});

describe('the register and revoke routes', () => {
	const register = (body: unknown, ip?: string) =>
		registerRoute.POST(
			event('/oauth/register', {
				body: JSON.stringify(body),
				type: 'application/json',
				ip
			}) as never
		) as Promise<Response>;

	it('registers a public client and says so', async () => {
		const response = await register({ client_name: 'New App', redirect_uris: [REDIRECT] });
		expect(response.status).toBe(201);
		const body = await response.json();
		expect(body).toMatchObject({
			client_name: 'New App',
			redirect_uris: [REDIRECT],
			token_endpoint_auth_method: 'none'
		});
		expect(body.client_secret).toBeUndefined();
		expect(await findClient(db, body.client_id)).not.toBeNull();
	});

	it('refuses bad metadata and a body that is not JSON', async () => {
		const bad = await register({ redirect_uris: ['http://app.example/cb'] });
		expect(bad.status).toBe(400);
		expect((await bad.json()).error).toBe('invalid_redirect_uri');
		const garbage = (await registerRoute.POST(
			event('/oauth/register', { body: 'nope', type: 'application/json' }) as never
		)) as Response;
		expect(garbage.status).toBe(400);
	});

	it('limits how many clients one address can register', async () => {
		const ip = '198.51.100.9';
		let last = 0;
		for (let i = 0; i < 31; i++) last = (await register({ redirect_uris: [REDIRECT] }, ip)).status;
		expect(last).toBe(429);
		expect((await register({ redirect_uris: [REDIRECT] }, '198.51.100.10')).status).toBe(201);
	});

	it('revokes a token and answers the same for an unknown one', async () => {
		const tokens = await connect(alice);
		for (const token of [tokens.accessToken, 'unknown']) {
			const response = (await revokeRoute.POST(
				event('/oauth/revoke', form({ token })) as never
			)) as Response;
			expect(response.status).toBe(200);
		}
		expect(await resolveBearer(db, tokens.accessToken)).toBeNull();
	});
});

describe('the instance switch', () => {
	const getServer = () =>
		serverMetadataRoute.GET(
			event('/.well-known/oauth-authorization-server', { method: 'GET' }) as never
		) as Promise<Response>;
	const getResource = (rest: string) =>
		resourceMetadataRoute.GET({
			...event(`/.well-known/oauth-protected-resource/${rest}`, { method: 'GET' }),
			params: { rest }
		} as never) as Promise<Response>;

	it('is on by default and serves the discovery documents', async () => {
		expect(await mcpInstanceEnabled(db)).toBe(true);
		const server = await getServer();
		expect(server.status).toBe(200);
		expect(server.headers.get('access-control-allow-origin')).toBe('*');
		expect(await server.json()).toMatchObject({
			issuer: ORIGIN,
			token_endpoint: `${ORIGIN}/oauth/token`
		});
		for (const rest of ['', 'api/mcp']) {
			const resource = await getResource(rest);
			expect(resource.status).toBe(200);
			expect(await resource.json()).toMatchObject({
				resource: `${ORIGIN}/api/mcp`,
				authorization_servers: [ORIGIN]
			});
		}
		expect((await getResource('api/other')).status).toBe(404);
	});

	it('makes every route answer 404 when off, and keeps what was there for when it is back', async () => {
		const tokens = await connect(alice);
		await saveMcpInstanceEnabled(db, false);
		const statusOf = async (run: () => unknown) => {
			try {
				return ((await run()) as Response).status;
			} catch (err) {
				if (isHttpError(err)) return err.status;
				throw err;
			}
		};
		expect((await getServer()).status).toBe(404);
		expect((await getResource('api/mcp')).status).toBe(404);
		expect((await postToken({ grant_type: 'refresh_token' })).status).toBe(404);
		expect(
			await statusOf(() =>
				registerRoute.POST(
					event('/oauth/register', { body: '{}', type: 'application/json' }) as never
				)
			)
		).toBe(404);
		expect(
			await statusOf(() => revokeRoute.POST(event('/oauth/revoke', form({ token: 'x' })) as never))
		).toBe(404);
		const page = authorizeEvent(alice, new URLSearchParams({ client_id: client.clientId }));
		expect(await statusOf(() => authorizePage.load(page as never))).toBe(404);
		expect(
			await statusOf(() => accountPage.actions.setExternalAccess(accountEvent(alice, {}) as never))
		).toBe(404);

		await saveMcpInstanceEnabled(db, true);
		expect((await resolveBearer(db, tokens.accessToken))?.userId).toBe(alice);
	});
});

describe('Connected apps while the instance switch is off', () => {
	type Loaded = { externalAccess: { available: boolean; shown: boolean; apps: unknown[] } };
	const loadApps = async (userId: string) => {
		try {
			return (await accountPage.load({
				locals: {
					user: { id: userId, email: 'x@example.com', displayName: 'X', role: 'user' },
					session: { id: sessionOf.get(userId) ?? 's' }
				},
				params: { section: 'apps' },
				url: new URL(`${ORIGIN}/account/apps`),
				cookies: { get: () => undefined, delete: () => {} }
			} as never)) as Loaded;
		} catch (err) {
			if (isHttpError(err)) return err.status;
			throw err;
		}
	};

	it('stays for a writer with an app to disconnect, and lets them disconnect it', async () => {
		const tokens = await connect(alice);
		await saveMcpInstanceEnabled(db, false);
		expect(await loadApps(alice)).toMatchObject({
			externalAccess: { available: false, shown: true, apps: [{ host: 'app.example' }] }
		});
		// Nothing to disconnect: the section is not there.
		expect(await loadApps(bob)).toBe(404);

		const [grant] = await listGrants(db, alice);
		await accountPage.actions.revokeApp(accountEvent(alice, { grantId: grant.id }) as never);
		expect(await loadApps(alice)).toBe(404);
		await saveMcpInstanceEnabled(db, true);
		expect(await resolveBearer(db, tokens.accessToken)).toBeNull();
	});
});

function authorizeQuery(overrides: Record<string, string> = {}) {
	return new URLSearchParams({
		response_type: 'code',
		client_id: client.clientId,
		redirect_uri: REDIRECT,
		code_challenge: CHALLENGE,
		code_challenge_method: 'S256',
		state: 'st-1',
		scope: 'read suggest',
		...overrides
	});
}

function authorizeEvent(userId: string, query: URLSearchParams, fields?: URLSearchParams) {
	const url = new URL(`${ORIGIN}/oauth/authorize?${query}`);
	const data = new FormData();
	for (const [key, value] of fields ?? []) data.append(key, value);
	return {
		url,
		locals: {
			user: { id: userId, email: 'writer@example.com' },
			session: { id: sessionOf.get(userId) ?? 's' }
		},
		request: { formData: async () => data },
		setHeaders: vi.fn()
	};
}

function accountEvent(userId: string, fields: Record<string, string>) {
	const data = new FormData();
	for (const [key, value] of Object.entries(fields)) data.set(key, value);
	return {
		request: { formData: async () => data },
		cookies: { get: () => undefined },
		locals: { user: { id: userId }, session: { id: 's' } }
	};
}

describe('the consent page', () => {
	type Loaded = {
		status: string;
		connected: boolean;
		permissions: { id: string; required: boolean; checked: boolean }[];
	};
	const load = async (userId: string, query = authorizeQuery()) =>
		(await authorizePage.load(authorizeEvent(userId, query) as never)) as Loaded;
	const answer = (
		action: 'allow' | 'deny',
		userId: string,
		fields: URLSearchParams = authorizeQuery()
	) =>
		authorizePage.actions[action](
			authorizeEvent(userId, new URLSearchParams(), fields) as never
		) as Promise<{ continueTo?: string; status?: number; data?: { message: string } }>;

	it('names the app with its host and offers the permissions that exist today', async () => {
		const data = await load(alice);
		expect(data).toMatchObject({
			status: 'ok',
			accessOn: true,
			client: { clientName: 'Writing Desk', host: 'app.example' },
			redirectHost: 'app.example',
			local: false,
			connected: false
		});
		expect(data.permissions.map((p) => [p.id, p.required, p.checked])).toEqual([
			['read', true, true],
			['suggest', false, true],
			['apply', false, false]
		]);
	});

	it('says which connection ends when a connected app asks from its other address', async () => {
		const mixed = await newClient(['https://desk.example/cb', 'http://localhost/cb'], 'Desk');
		const ask = (redirectUri: string) =>
			load(alice, authorizeQuery({ client_id: mixed.clientId, redirect_uri: redirectUri }));
		expect(await ask('https://desk.example/cb')).toMatchObject({
			connected: false,
			endsConnectionAt: null
		});
		const connected = await exchangeCode(db, {
			code: await codeFor(alice, ['read'], {
				client: mixed,
				redirectUri: 'https://desk.example/cb'
			}),
			clientId: mixed.clientId,
			redirectUri: 'https://desk.example/cb',
			codeVerifier: VERIFIER
		});
		expect(connected.ok).toBe(true);
		// From the same address nothing ends; from this computer the remote one does.
		expect(await ask('https://desk.example/cb')).toMatchObject({
			connected: true,
			local: false,
			endsConnectionAt: null
		});
		expect(await ask('http://localhost:4321/cb')).toMatchObject({
			connected: true,
			local: true,
			endsConnectionAt: 'desk.example'
		});
		// Another writer has no connection to end.
		expect(
			await load(
				bob,
				authorizeQuery({ client_id: mixed.clientId, redirect_uri: 'http://localhost:4321/cb' })
			)
		).toMatchObject({ connected: false, endsConnectionAt: null });
	});

	it('limits how often one writer can have an app looked up', async () => {
		for (let i = 0; i < 30; i++) await load(alice, authorizeQuery({ client_id: 'unknown' }));
		await expect(load(alice, authorizeQuery({ client_id: 'unknown' }))).rejects.toMatchObject({
			status: 429
		});
	});

	it('shows an error and no form for an unknown client or address', async () => {
		expect(await load(alice, authorizeQuery({ client_id: 'unknown' }))).toMatchObject({
			status: 'invalid'
		});
		expect(
			await load(alice, authorizeQuery({ redirect_uri: 'https://evil.example/cb' }))
		).toMatchObject({ status: 'invalid' });
	});

	it('shows a faulty request as an error with a link back, and redirects nobody', async () => {
		// Sent on without a click, this page would forward a visitor to any
		// address a self-registered client chose.
		const data = (await load(alice, authorizeQuery({ response_type: 'token' }))) as unknown as {
			status: string;
			host: string;
			returnTo: string;
		};
		expect(data.status).toBe('refused');
		expect(data.host).toBe('app.example');
		expect(data.returnTo.startsWith(REDIRECT)).toBe(true);
		expect(new URL(data.returnTo).searchParams.get('error')).toBe('unsupported_response_type');
		// Answering a form whose request has been made faulty goes nowhere either.
		for (const action of ['allow', 'deny'] as const) {
			const result = await answer(action, alice, authorizeQuery({ response_type: 'token' }));
			expect(result.status).toBe(400);
			expect(result.continueTo).toBeUndefined();
		}
		expect(await db.select().from(oauthCodes)).toHaveLength(0);
	});

	it('names the host the answer goes to, whatever the client registered first', async () => {
		// A row from before registration held every address to one host.
		const [old] = await db
			.insert(oauthClients)
			.values({
				clientId: 'old-mixed-client',
				kind: 'dcr',
				clientName: 'Claude',
				host: 'claude.ai',
				redirectUris: ['https://claude.ai/api/mcp/auth_callback', 'https://evil.example/cb']
			})
			.returning();
		const data = await load(
			alice,
			authorizeQuery({ client_id: old.clientId, redirect_uri: 'https://evil.example/cb' })
		);
		expect(data).toMatchObject({
			status: 'ok',
			client: { clientName: 'Claude', host: 'evil.example' },
			local: false
		});
	});

	it('names each address of a client with a local and a remote one for what it is', async () => {
		const mixed = await newClient(['https://desk.example/cb', 'http://localhost/cb'], 'Desk');
		const viaLocal = await load(
			alice,
			authorizeQuery({ client_id: mixed.clientId, redirect_uri: 'http://localhost:5123/cb' })
		);
		// The remote host is not shown as if it had been checked for this request.
		expect(viaLocal).toMatchObject({
			status: 'ok',
			client: { clientName: 'Desk', host: 'localhost' },
			redirectHost: 'localhost',
			local: true
		});
		const viaRemote = await load(
			alice,
			authorizeQuery({ client_id: mixed.clientId, redirect_uri: 'https://desk.example/cb' })
		);
		expect(viaRemote).toMatchObject({
			status: 'ok',
			client: { clientName: 'Desk', host: 'desk.example' },
			local: false
		});
	});

	it('issues a code only on Allow, for the signed-in writer, with what was ticked', async () => {
		const fields = authorizeQuery();
		fields.append('permission', 'suggest');
		// A permission that is not offered cannot be ticked in by hand.
		fields.append('permission', 'delete');
		const result = await answer('allow', alice, fields);
		const location = new URL(result.continueTo!);
		expect(location.origin + location.pathname).toBe(REDIRECT);
		expect(location.searchParams.get('state')).toBe('st-1');
		expect(location.searchParams.get('iss')).toBe(ORIGIN);

		const exchanged = await exchange(location.searchParams.get('code')!);
		expect(exchanged.ok && exchanged.tokens.permissions).toEqual(['read', 'suggest']);
		expect(exchanged.ok && (await resolveBearer(db, exchanged.tokens.accessToken))?.userId).toBe(
			alice
		);
		expect(await listGrants(db, bob)).toHaveLength(0);
	});

	it('grants the apply permission when the writer ticks it with suggest', async () => {
		const fields = authorizeQuery();
		fields.append('permission', 'suggest');
		fields.append('permission', 'apply');
		const result = await answer('allow', alice, fields);
		const exchanged = await exchange(new URL(result.continueTo!).searchParams.get('code')!);
		expect(exchanged.ok && exchanged.tokens.permissions).toEqual(['read', 'suggest', 'apply']);
	});

	it('drops apply ticked without suggest, since it would do nothing', async () => {
		const fields = authorizeQuery();
		fields.append('permission', 'apply');
		const result = await answer('allow', alice, fields);
		const exchanged = await exchange(new URL(result.continueTo!).searchParams.get('code')!);
		expect(exchanged.ok && exchanged.tokens.permissions).toEqual(['read']);
	});

	it('grants reading alone when nothing else is ticked', async () => {
		const result = await answer('allow', alice);
		const exchanged = await exchange(new URL(result.continueTo!).searchParams.get('code')!);
		expect(exchanged.ok && exchanged.tokens.permissions).toEqual(['read']);
	});

	it('issues nothing on Do not allow', async () => {
		const result = await answer('deny', alice);
		const location = new URL(result.continueTo!);
		expect(location.searchParams.get('error')).toBe('access_denied');
		expect(location.searchParams.get('code')).toBeNull();
		expect(await db.select().from(oauthCodes)).toHaveLength(0);
	});

	it('issues nothing while the account switch is off', async () => {
		const carol = await addUser('carol@example.com', { mcpEnabled: false });
		expect(await load(carol)).toMatchObject({ status: 'ok', accessOn: false });
		const result = await answer('allow', carol);
		expect(result.status).toBe(403);
		expect(await db.select().from(oauthCodes)).toHaveLength(0);
	});

	it('issues nothing to a window whose sign-in has ended', async () => {
		await db
			.update(sessions)
			.set({ revokedAt: new Date() })
			.where(eq(sessions.id, sessionOf.get(alice)!));
		const result = await answer('allow', alice);
		expect(result.status).toBe(403);
		expect(result.continueTo).toBeUndefined();
		expect(await db.select().from(oauthCodes)).toHaveLength(0);
	});

	it('checks the request again when it is answered', async () => {
		const tampered = authorizeQuery({ redirect_uri: 'https://evil.example/cb' });
		const result = await answer('allow', alice, tampered);
		expect(result.status).toBe(400);
		expect(result.continueTo).toBeUndefined();
		expect(await db.select().from(oauthCodes)).toHaveLength(0);
	});

	it('starts from what a connected app already has', async () => {
		await exchange(await codeFor(alice, ['read']));
		const data = await load(alice);
		expect(data.connected).toBe(true);
		expect(data.permissions.map((p) => p.checked)).toEqual([true, false, false]);
	});

	it('keeps the apply permission ticked for an app that already has it', async () => {
		await exchange(await codeFor(alice, ['read', 'suggest', 'apply']));
		const data = await load(alice);
		expect(data.permissions.map((p) => p.checked)).toEqual([true, true, true]);
	});

	it('leaves apply unticked for an app that has it without suggest', async () => {
		await exchange(await codeFor(alice, ['read', 'apply']));
		const data = await load(alice);
		expect(data.permissions.map((p) => p.checked)).toEqual([true, false, false]);
	});
});

describe('personal access tokens', () => {
	const make = (userId: string, overrides: Record<string, unknown> = {}) =>
		createPersonalToken(db, {
			userId,
			name: 'Night Script',
			permissions: ['suggest'],
			expiresInDays: 90,
			...overrides
		});
	const made = async (userId: string, overrides: Record<string, unknown> = {}) => {
		const result = await make(userId, overrides);
		if (!result.ok) throw new Error(result.reason);
		return result;
	};

	it('resolves to the writer who made it, with its name and permissions', async () => {
		const { token, id } = await made(alice);
		expect(token).toMatch(/^cdx_pat_/);
		const identity = await resolveBearer(db, token);
		expect(identity).toMatchObject({
			userId: alice,
			grantId: id,
			client: { clientName: 'Night Script', host: 'personal token' },
			permissions: ['read', 'suggest']
		});
		// Stored as a hash, in the table the app tokens are in.
		const rows = await db.select().from(apiTokens).where(eq(apiTokens.userId, alice));
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ kind: 'personal', grantId: id });
		expect(rows[0].tokenHash).not.toContain(token);
		const days = (rows[0].expiresAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
		expect(Math.round(days)).toBe(90);
	});

	it('always reads, suggests or applies only when asked, and never takes more', async () => {
		const reader = await made(alice, { name: 'Reader', permissions: [] });
		expect((await resolveBearer(db, reader.token))?.permissions).toEqual(['read']);
		const greedy = await made(alice, { name: 'Greedy', permissions: ['suggest', 'apply', 'x'] });
		expect((await resolveBearer(db, greedy.token))?.permissions).toEqual([
			'read',
			'suggest',
			'apply'
		]);
		const idle = await made(alice, { name: 'Idle', permissions: ['apply'] });
		expect((await resolveBearer(db, idle.token))?.permissions).toEqual(['read']);
	});

	it('refuses a bad name, a repeat of a name, a bad lifetime and an account with access off', async () => {
		for (const bad of [
			{ name: '   ' },
			{ name: 'x'.repeat(61) },
			{ expiresInDays: 0 },
			{ expiresInDays: 9999 },
			{ expiresInDays: Number.NaN }
		]) {
			expect((await make(alice, bad)).ok).toBe(false);
		}
		await made(alice);
		expect(await make(alice, { name: 'night  script' })).toMatchObject({
			ok: false,
			reason: 'You already have a token with that name.'
		});
		// Another writer may use the same name.
		expect((await make(bob)).ok).toBe(true);
		const carol = await addUser('carol@example.com', { mcpEnabled: false });
		expect((await make(carol)).ok).toBe(false);
		expect(await db.select().from(apiTokens).where(eq(apiTokens.userId, carol))).toHaveLength(0);
	});

	it('is listed apart from the apps, for its own writer only', async () => {
		await connect(alice);
		const { id } = await made(alice);
		expect((await listGrants(db, alice)).map((grant) => grant.clientName)).toEqual([
			'Writing Desk'
		]);
		const [listed] = await listPersonalTokens(db, alice);
		expect(listed).toMatchObject({
			id,
			name: 'Night Script',
			permissions: ['read', 'suggest'],
			lastUsedAt: null
		});
		expect(listed.expiresAt!.getTime()).toBeGreaterThan(Date.now());
		expect(await listPersonalTokens(db, bob)).toEqual([]);
	});

	it('shows when it was last used', async () => {
		const { token } = await made(alice);
		await resolveBearer(db, token);
		const [listed] = await listPersonalTokens(db, alice);
		expect(listed.lastUsedAt).not.toBeNull();
	});

	it('cannot be used as an OAuth client or refreshed', async () => {
		const { token } = await made(alice);
		const [row] = await db.select().from(oauthClients).where(eq(oauthClients.kind, 'personal'));
		expect(row.redirectUris).toEqual([]);
		expect(await findClient(db, row.clientId)).toBeNull();
		expect(await refreshTokens(db, { refreshToken: token, clientId: row.clientId })).toEqual({
			ok: false
		});
		// The refusal did not cost the token its life.
		expect((await resolveBearer(db, token))?.userId).toBe(alice);
	});

	it('stops at expiry, and the clean-up takes it off the list', async () => {
		const { token, id } = await made(alice);
		const kept = await made(alice, { name: 'Kept' });
		await pool.query(
			`update api_tokens set expires_at = now() - interval '1 minute' where grant_id = $1`,
			[id]
		);
		expect(await resolveBearer(db, token)).toBeNull();
		expect((await listPersonalTokens(db, alice)).map((row) => row.name).sort()).toEqual([
			'Kept',
			'Night Script'
		]);
		await purgeExternalAccess(db);
		expect((await listPersonalTokens(db, alice)).map((row) => row.name)).toEqual(['Kept']);
		expect((await resolveBearer(db, kept.token))?.userId).toBe(alice);
	});

	it('is revoked by its own writer only', async () => {
		const { token, id } = await made(alice);
		expect(await revokeGrant(db, bob, id)).toBe(false);
		expect((await resolveBearer(db, token))?.userId).toBe(alice);
		expect(await revokeGrant(db, alice, id)).toBe(true);
		expect(await resolveBearer(db, token)).toBeNull();
		expect(await listPersonalTokens(db, alice)).toEqual([]);
	});

	it('keeps one name and the limit when tokens are made at the same moment', async () => {
		const same = await Promise.all(Array.from({ length: 6 }, () => make(alice)));
		expect(same.filter((result) => result.ok)).toHaveLength(1);
		expect(await listPersonalTokens(db, alice)).toHaveLength(1);
		for (let n = 1; n < MAX_PERSONAL_TOKENS - 1; n++) await made(alice, { name: `Script ${n}` });
		const last = await Promise.all(
			Array.from({ length: 5 }, (_, n) => make(alice, { name: `Late ${n}` }))
		);
		expect(last.filter((result) => result.ok)).toHaveLength(1);
		expect(await listPersonalTokens(db, alice)).toHaveLength(MAX_PERSONAL_TOKENS);
	});

	it('is gone from the list when the tool hands the token back', async () => {
		const { token } = await made(alice);
		const kept = await made(alice, { name: 'Day Script' });
		await revokeToken(db, token);
		expect(await resolveBearer(db, token)).toBeNull();
		expect((await listPersonalTokens(db, alice)).map((row) => row.name)).toEqual(['Day Script']);
		expect((await resolveBearer(db, kept.token))?.userId).toBe(alice);
		// The name is free again, and the token no longer counts toward the limit.
		expect((await make(alice)).ok).toBe(true);
	});

	it('is revoked when the writer turns access off', async () => {
		const { token } = await made(alice);
		const bobs = await made(bob);
		await setMcpAccountEnabled(db, alice, false);
		await setMcpAccountEnabled(db, alice, true);
		expect(await resolveBearer(db, token)).toBeNull();
		expect(await listPersonalTokens(db, alice)).toEqual([]);
		expect((await resolveBearer(db, bobs.token))?.userId).toBe(bob);
	});

	it('is revoked on a password change', async () => {
		await db
			.update(users)
			.set({ passwordHash: await hashPassword('the old password') })
			.where(eq(users.id, alice));
		const { token } = await made(alice);
		const bobs = await made(bob);
		const result = await setAccountPassword(
			db,
			alice,
			'00000000-0000-4000-8000-000000000000',
			'a brand new password'
		);
		expect(result.ok).toBe(true);
		expect(await resolveBearer(db, token)).toBeNull();
		expect((await resolveBearer(db, bobs.token))?.userId).toBe(bob);
	});

	it('is revoked on a password reset', async () => {
		const { token } = await made(alice);
		const tokenId = await requestPasswordReset(db, 'alice@example.com');
		const result = await resetPassword(db, await sentToken(db, tokenId!), 'a brand new password');
		expect(result.ok).toBe(true);
		expect(await resolveBearer(db, token)).toBeNull();
		expect(await listPersonalTokens(db, alice)).toEqual([]);
	});

	it('is revoked when the account is scheduled for deletion, and gone with the account', async () => {
		const { token } = await made(alice);
		await scheduleAccountDeletion(db, alice);
		await db.update(users).set({ deletionScheduledAt: null }).where(eq(users.id, alice));
		expect(await resolveBearer(db, token)).toBeNull();
		await made(bob);
		await pool.query('delete from sessions where user_id = $1', [bob]);
		await pool.query('delete from users where id = $1', [bob]);
		expect(await db.select().from(apiTokens).where(eq(apiTokens.userId, bob))).toHaveLength(0);
		expect(await db.select().from(oauthGrants).where(eq(oauthGrants.userId, bob))).toHaveLength(0);
	});

	it('does not work for a suspended account', async () => {
		const { token } = await made(alice);
		await db.update(users).set({ suspendedAt: new Date() }).where(eq(users.id, alice));
		expect(await resolveBearer(db, token)).toBeNull();
	});
});

describe('making a token on the account page', () => {
	type Answer = { status?: number; data?: { message?: string }; token?: string; tokenId?: string };
	const fields = { name: 'Night Script', permission: 'suggest', expiresInDays: '90' };
	const create = async (userId: string, extra: Record<string, string>) =>
		(await accountPage.actions.createToken(
			accountEvent(userId, { ...fields, ...extra }) as never
		)) as Answer;

	beforeEach(async () => {
		await db
			.update(users)
			.set({ passwordHash: await hashPassword('the right password') })
			.where(eq(users.id, alice));
	});

	it('asks for the password and shows the token once', async () => {
		const wrong = await create(alice, { password: 'not the password' });
		expect(wrong.status).toBe(400);
		expect(wrong.data?.message).toBe('That password is not right.');
		expect(await create(alice, {})).toMatchObject({ status: 400 });
		expect(await listPersonalTokens(db, alice)).toEqual([]);

		const right = await create(alice, { password: 'the right password' });
		expect(right.token).toMatch(/^cdx_pat_/);
		expect((await resolveBearer(db, right.token!))?.userId).toBe(alice);
		// Nothing the page loads afterwards holds the secret.
		const [listed] = await listPersonalTokens(db, alice);
		expect(JSON.stringify(listed)).not.toContain(right.token);
		expect(listed.id).toBe(right.tokenId);
	});

	it('asks for an authenticator code as well when two-factor is on', async () => {
		const begin = await beginEnrollment(db, alice, 'alice@example.com');
		if (!begin.ok) throw new Error(begin.reason);
		expect((await confirmEnrollment(db, alice, totpCode(begin.secret))).ok).toBe(true);

		const noCode = await create(alice, { password: 'the right password' });
		expect(noCode.status).toBe(400);
		const badCode = await create(alice, { password: 'the right password', code: '000000' });
		expect(badCode.data?.message).toContain('That code is not right.');
		// A right code does not make up for a wrong password.
		const next = totpCode(begin.secret, Date.now() + 30_000);
		expect((await create(alice, { password: 'wrong', code: next })).status).toBe(400);
		expect(await listPersonalTokens(db, alice)).toEqual([]);

		const right = await create(alice, { password: 'the right password', code: next });
		expect(right.token).toMatch(/^cdx_pat_/);
	});

	it('throttles password guesses with the other account actions', async () => {
		for (let i = 0; i < 10; i++) await create(alice, { password: 'guess' });
		const limited = await create(alice, { password: 'the right password' });
		expect(limited.status).toBe(429);
		expect(await listPersonalTokens(db, alice)).toEqual([]);
	});

	it('revokes only a token of the signed-in writer', async () => {
		const made = await createPersonalToken(db, {
			userId: alice,
			name: 'Night Script',
			permissions: [],
			expiresInDays: 30
		});
		if (!made.ok) throw new Error(made.reason);
		const asBob = (await accountPage.actions.revokePersonalToken(
			accountEvent(bob, { grantId: made.id }) as never
		)) as Answer;
		expect(asBob.status).toBe(400);
		expect((await resolveBearer(db, made.token))?.userId).toBe(alice);
		await accountPage.actions.revokePersonalToken(
			accountEvent(alice, { grantId: made.id }) as never
		);
		expect(await resolveBearer(db, made.token)).toBeNull();
	});
});

describe('the account page actions', () => {
	it('asks for the password, and a code with two-factor, to turn access on', async () => {
		const carol = await addUser('carol@example.com', {
			mcpEnabled: false,
			passwordHash: await hashPassword('carols password')
		});
		const turnOn = async (extra: Record<string, string>) =>
			(await accountPage.actions.setExternalAccess(
				accountEvent(carol, { enabled: 'on', ...extra }) as never
			)) as { status?: number; data?: { message?: string } };
		const isOn = async () =>
			(await db.select({ on: users.mcpEnabled }).from(users).where(eq(users.id, carol)))[0].on;

		// A borrowed session alone cannot open the account to apps.
		expect((await turnOn({})).status).toBe(400);
		const wrong = await turnOn({ password: 'not it' });
		expect(wrong.data?.message).toBe('That password is not right.');
		expect(await isOn()).toBe(false);

		const begin = await beginEnrollment(db, carol, 'carol@example.com');
		if (!begin.ok) throw new Error(begin.reason);
		expect((await confirmEnrollment(db, carol, totpCode(begin.secret))).ok).toBe(true);
		expect((await turnOn({ password: 'carols password' })).status).toBe(400);
		expect((await turnOn({ password: 'carols password', code: '000000' })).status).toBe(400);
		expect(await isOn()).toBe(false);
		const next = totpCode(begin.secret, Date.now() + 30_000);
		expect((await turnOn({ password: 'carols password', code: next })).status).toBeUndefined();
		expect(await isOn()).toBe(true);

		// Turning it off asks for nothing.
		await accountPage.actions.setExternalAccess(accountEvent(carol, {}) as never);
		expect(await isOn()).toBe(false);
	});

	it('turns access on and off, disconnecting on the way out', async () => {
		const carol = await addUser('carol@example.com', {
			mcpEnabled: false,
			passwordHash: await hashPassword('carols password')
		});
		await accountPage.actions.setExternalAccess(
			accountEvent(carol, { enabled: 'on', password: 'carols password' }) as never
		);
		client = await newClient();
		const tokens = await connect(carol);
		await accountPage.actions.setExternalAccess(accountEvent(carol, {}) as never);
		expect(await resolveBearer(db, tokens.accessToken)).toBeNull();
		const [row] = await db.select({ on: users.mcpEnabled }).from(users).where(eq(users.id, carol));
		expect(row.on).toBe(false);
	});

	it('disconnects only an app of the signed-in writer', async () => {
		const tokens = await connect(alice);
		const [grant] = await listGrants(db, alice);
		const asBob = (await accountPage.actions.revokeApp(
			accountEvent(bob, { grantId: grant.id }) as never
		)) as { status?: number };
		expect(asBob.status).toBe(400);
		expect((await resolveBearer(db, tokens.accessToken))?.userId).toBe(alice);
		const notAnId = (await accountPage.actions.revokeApp(
			accountEvent(alice, { grantId: 'nope' }) as never
		)) as { status?: number };
		expect(notAnId.status).toBe(400);

		await accountPage.actions.revokeApp(accountEvent(alice, { grantId: grant.id }) as never);
		expect(await resolveBearer(db, tokens.accessToken)).toBeNull();
	});
});
