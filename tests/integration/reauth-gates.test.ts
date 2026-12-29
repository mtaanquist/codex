import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { sessions, users, webauthnCredentials } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { hashPassword } from '../../src/lib/server/password';
import { totpCode } from '../../src/lib/server/totp';
import { ensureTestDatabase } from './test-db';

// Every account action that asks who is there, called as the real action
// against the test database: the password, a fresh confirmation with the
// outside provider (the grant cookie), a grant that is stale or not this
// session's or account's, and neither.

process.env.APP_SECRET = process.env.APP_SECRET || 'reauth-gates-test-secret';
const ORIGIN = 'https://codex.test';
const OLD_ISSUER = 'https://old-provider.example.com';
const PASSWORD = 'the right password';
// A loopback port nothing listens on, so discovery fails at once.
const ISSUER = 'http://127.0.0.1:9';

vi.mock('#lib/server/db', () => import('./mock-db'));
vi.mock('#lib/server/origin', () => ({ publicOrigin: () => 'https://codex.test' }));
vi.mock('#lib/server/jobs', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/jobs')>()),
	queueEmail: vi.fn(async () => {})
}));

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { queueEmail } = await import('#lib/server/jobs');
const { resetRateLimits } = await import('#lib/server/rate-limit');
const { createSession, verifyCredentials } = await import('#lib/server/auth');
const {
	REAUTH_GRANT_COOKIE,
	REAUTH_GRANT_TTL_MS,
	REAUTH_LIMIT,
	REAUTH_RESULT_COOKIE,
	sealReauthGrant
} = await import('#lib/server/reauth');
const { beginEnrollment, confirmEnrollment, totpStatus } =
	await import('../../src/lib/server/two-factor');
const { mcpAccountEnabled, setMcpAccountEnabled } = await import('#lib/server/mcp/settings');
const { userIdentities } = await import('../../src/lib/server/db/schema');
const { actions } = await import('../../src/routes/account/[[section]]/+page.server');
const registerOptions = await import('../../src/routes/api/passkeys/register-options/+server');

type Account = { userId: string; email: string; sessionId: string };
type Fields = Record<string, string | string[]>;
type Outcome = { ok: boolean; status?: number; message?: string };

function form(fields: Fields): FormData {
	const data = new FormData();
	for (const [key, value] of Object.entries(fields)) {
		for (const v of Array.isArray(value) ? value : [value]) data.append(key, v);
	}
	return data;
}

function jar(initial: Record<string, string> = {}) {
	const store = new Map(Object.entries(initial));
	return {
		get: (name: string) => store.get(name),
		set: (name: string, value: string) => void store.set(name, value),
		delete: (name: string) => void store.delete(name)
	};
}

// Runs an account page action as SvelteKit would, reading a failure, a
// redirect, or a plain result as one outcome.
async function runAction(
	name: keyof typeof actions,
	account: Account,
	fields: Fields,
	cookies: ReturnType<typeof jar>
): Promise<Outcome> {
	const action = actions[name] as unknown as (event: unknown) => Promise<unknown>;
	try {
		const result = (await action({
			request: { formData: async () => form(fields) },
			locals: {
				user: { id: account.userId, email: account.email, displayName: 'W', role: 'user' },
				session: { id: account.sessionId }
			},
			cookies,
			url: new URL(`/account/security?/${name}`, ORIGIN),
			setHeaders: () => {}
		})) as { status?: number; data?: { message?: string } } | undefined;
		if (result && typeof result.status === 'number' && result.data) {
			return { ok: false, status: result.status, message: result.data.message };
		}
		return { ok: true };
	} catch (err) {
		if (isRedirect(err)) return { ok: err.location === '/login' };
		throw err;
	}
}

async function runRegisterOptions(
	account: Account,
	password: string,
	cookies: ReturnType<typeof jar>,
	code?: string
): Promise<Outcome> {
	try {
		const response = (await registerOptions.POST({
			request: new Request(`${ORIGIN}/api/passkeys/register-options`, {
				method: 'POST',
				body: JSON.stringify({ password, code })
			}),
			locals: {
				user: { id: account.userId, email: account.email, displayName: 'W', role: 'user' },
				session: { id: account.sessionId }
			},
			cookies,
			url: new URL('/api/passkeys/register-options', ORIGIN)
		} as never)) as Response;
		return { ok: response.status === 200, status: response.status };
	} catch (err) {
		if (isHttpError(err)) return { ok: false, status: err.status, message: err.body.message };
		throw err;
	}
}

// Each gated action: what it needs in place first, the fields it posts (the
// password goes in `passwordField`), and how to tell it really happened.
type Gate = {
	name: string;
	passwordField?: string;
	setup?: (account: Account) => Promise<Fields>;
	fields?: Fields;
	happened: (account: Account) => Promise<boolean>;
	// Sent on a provider confirmation, it also needs the "I understand" tick.
	acknowledge?: boolean;
	run?: (account: Account, password: string, cookies: ReturnType<typeof jar>) => Promise<Outcome>;
};

const oldCodes = new Map<string, string[]>();
async function recoveryHashes(account: Account): Promise<string[]> {
	const { rows } = await pool.query(
		'select code_hash from totp_recovery_codes where user_id = $1',
		[account.userId]
	);
	return rows.map((r: { code_hash: string }) => r.code_hash);
}

const GATES: Gate[] = [
	{
		name: 'changeEmail',
		fields: { newEmail: 'moved@example.com' },
		happened: async (a) => (await row(a)).pendingEmail === 'moved@example.com'
	},
	{
		name: 'changePassword',
		passwordField: 'currentPassword',
		fields: { newPassword: 'a whole new password' },
		happened: async (a) =>
			(await verifyCredentials(db, a.email, 'a whole new password')).status === 'ok'
	},
	{
		name: 'confirmTotp',
		setup: async (a) => {
			const begin = await beginEnrollment(db, a.userId, a.email);
			if (!begin.ok) throw new Error(begin.reason);
			return { code: totpCode(begin.secret) };
		},
		happened: async (a) => (await totpStatus(db, a.userId)).status === 'on'
	},
	{
		name: 'disableTotp',
		acknowledge: true,
		setup: async (a) => {
			const { code } = await enrol(a);
			return { code };
		},
		happened: async (a) => (await totpStatus(db, a.userId)).status === 'off'
	},
	{
		name: 'regenerateRecovery',
		setup: async (a) => {
			const { code } = await enrol(a);
			oldCodes.set(a.userId, await recoveryHashes(a));
			return { code };
		},
		// Fresh codes replace the old ones.
		happened: async (a) => {
			const now = await recoveryHashes(a);
			return now.length > 0 && !now.some((hash) => oldCodes.get(a.userId)?.includes(hash));
		}
	},
	{
		name: 'removePasskey',
		setup: async (a) => {
			const [credential] = await db
				.insert(webauthnCredentials)
				.values({ userId: a.userId, credentialId: `cred-${a.userId}`, publicKey: 'pk' })
				.returning({ id: webauthnCredentials.id });
			return { passkeyId: credential.id };
		},
		happened: async (a) =>
			(await db.select().from(webauthnCredentials).where(eq(webauthnCredentials.userId, a.userId)))
				.length === 0
	},
	{
		name: 'revokeOthers',
		setup: async (a) => {
			await createSession(db, a.userId);
			return {};
		},
		happened: async (a) => {
			const { rows } = await pool.query(
				'select count(*)::int as n from sessions where user_id = $1 and revoked_at is null',
				[a.userId]
			);
			return rows[0].n === 1;
		}
	},
	{
		name: 'deleteAccount',
		acknowledge: true,
		happened: async (a) => (await row(a)).deletionScheduledAt !== null
	},
	{
		name: 'setExternalAccess',
		setup: async (a) => {
			await setMcpAccountEnabled(db, a.userId, false);
			return { enabled: 'on' };
		},
		happened: async (a) => await mcpAccountEnabled(db, a.userId)
	},
	{
		name: 'createToken',
		setup: async (a) => {
			await setMcpAccountEnabled(db, a.userId, true);
			return { name: 'my script', expiresInDays: '30' };
		},
		happened: async (a) => {
			const { rows } = await pool.query(
				"select count(*)::int as n from api_tokens where user_id = $1 and kind = 'personal'",
				[a.userId]
			);
			return rows[0].n === 1;
		}
	},
	{
		name: 'linkApp',
		happened: async (a) => {
			const { rows } = await pool.query(
				"select count(*)::int as n from auth_tokens where user_id = $1 and kind = 'sign_in'",
				[a.userId]
			);
			return rows[0].n === 1;
		}
	},
	{
		name: 'connectOidc',
		happened: async () => true,
		// Past the gate, connecting needs the provider, which is not running
		// here: "not available" (503) means the gate let it through.
		run: async (a, password, cookies) => {
			const outcome = await runAction('connectOidc', a, { password }, cookies);
			return outcome.status === 503 ? { ok: true } : outcome;
		}
	},
	{
		name: 'disconnectOidc',
		setup: async (a) => {
			// A passkey keeps a way in once the identity goes. The one removed is
			// left over from an earlier provider: an account with no password
			// keeps its identity at the configured one.
			await db
				.insert(webauthnCredentials)
				.values({ userId: a.userId, credentialId: `keep-${a.userId}`, publicKey: 'pk' });
			const [identity] = await db
				.insert(userIdentities)
				.values({ userId: a.userId, issuer: OLD_ISSUER, subject: `old-${a.userId}` })
				.returning({ id: userIdentities.id });
			return { identityId: identity.id };
		},
		happened: async (a) =>
			(
				await db
					.select()
					.from(userIdentities)
					.where(and(eq(userIdentities.userId, a.userId), eq(userIdentities.issuer, OLD_ISSUER)))
			).length === 0
	},
	{
		name: 'passkey register-options',
		happened: async () => true,
		run: runRegisterOptions
	}
];

async function row(account: Account) {
	const [user] = await db.select().from(users).where(eq(users.id, account.userId));
	return user;
}

// Returns a code that is still good: the one that confirmed the setup is spent.
async function enrol(account: Account) {
	const begin = await beginEnrollment(db, account.userId, account.email);
	if (!begin.ok) throw new Error(begin.reason);
	const confirmed = await confirmEnrollment(db, account.userId, totpCode(begin.secret));
	if (!confirmed.ok) throw new Error(confirmed.reason);
	return { code: totpCode(begin.secret, Date.now() + 30_000), recovery: confirmed.recoveryCodes };
}

let counter = 0;
async function account(withPassword: boolean, connected = true): Promise<Account> {
	const email = `gate-${++counter}@example.com`;
	const [user] = await db
		.insert(users)
		.values({
			email,
			displayName: 'W',
			passwordHash: withPassword ? await hashPassword(PASSWORD) : null,
			role: 'user',
			emailVerifiedAt: new Date(),
			approvedAt: new Date()
		})
		.returning({ id: users.id });
	if (connected) {
		await db
			.insert(userIdentities)
			.values({ userId: user.id, issuer: ISSUER, subject: email, email });
	}
	const session = await createSession(db, user.id);
	return { userId: user.id, email, sessionId: session.id };
}

async function attempt(
	gate: Gate,
	who: Account,
	password: string,
	cookies: ReturnType<typeof jar>
) {
	const fields: Fields = {
		...(gate.fields ?? {}),
		...(gate.acknowledge ? { understood: 'on' } : {}),
		...((await gate.setup?.(who)) ?? {})
	};
	const outcome = gate.run
		? await gate.run(who, password, cookies)
		: await runAction(
				gate.name as keyof typeof actions,
				who,
				{ ...fields, [gate.passwordField ?? 'password']: password },
				cookies
			);
	return { outcome, happened: await gate.happened(who) };
}

const grantFor = (userId: string, sessionId: string, now = Date.now()) =>
	jar({ [REAUTH_GRANT_COOKIE]: sealReauthGrant(userId, sessionId, now).value });

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
	process.env.OIDC_ISSUER = ISSUER;
	process.env.OIDC_CLIENT_ID = 'codex';
	process.env.OIDC_NAME = 'Test ID';
});

afterAll(async () => {
	delete process.env.OIDC_ISSUER;
	delete process.env.OIDC_CLIENT_ID;
	delete process.env.OIDC_NAME;
	await pool.end();
});

beforeEach(async () => {
	await pool.query('truncate table users cascade');
	resetRateLimits();
	vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe.each(GATES)('$name', (gate) => {
	it('goes ahead with the right password', async () => {
		const who = await account(true);
		const { outcome, happened } = await attempt(gate, who, PASSWORD, jar());
		expect(outcome).toMatchObject({ ok: true });
		expect(happened).toBe(true);
	});

	it('refuses a wrong password', async () => {
		const who = await account(true);
		const { outcome } = await attempt(gate, who, 'not it', jar());
		expect(outcome).toMatchObject({ ok: false, status: 400 });
	});

	it('goes ahead with a fresh provider confirmation and no password', async () => {
		const who = await account(false);
		const { outcome, happened } = await attempt(gate, who, '', grantFor(who.userId, who.sessionId));
		expect(outcome).toMatchObject({ ok: true });
		expect(happened).toBe(true);
	});

	it('takes a provider confirmation on an account that also has a password', async () => {
		const who = await account(true);
		const { outcome } = await attempt(gate, who, '', grantFor(who.userId, who.sessionId));
		expect(outcome).toMatchObject({ ok: true });
	});

	it.each([
		[
			'past its minutes',
			(a: Account) => grantFor(a.userId, a.sessionId, Date.now() - REAUTH_GRANT_TTL_MS - 1)
		],
		['from another session', (a: Account) => grantFor(a.userId, 'another-session')],
		[
			'for another account',
			(a: Account) => grantFor('00000000-0000-0000-0000-000000000000', a.sessionId)
		],
		['tampered with', () => jar({ [REAUTH_GRANT_COOKIE]: 'aaaa:bbbb:cccc' })]
	])('refuses a grant %s', async (_label, cookies) => {
		const who = await account(false);
		const { outcome } = await attempt(gate, who, '', cookies(who));
		expect(outcome).toMatchObject({ ok: false, status: 400 });
	});

	it('refuses an account with no password and no confirmation, whatever is typed', async () => {
		const who = await account(false);
		const { outcome } = await attempt(gate, who, 'anything', jar());
		expect(outcome).toMatchObject({ ok: false, status: 400 });
		if (!gate.run) expect(outcome.message).toContain('Confirm it is you with Test ID');
	});
});

describe('the shared throttle', () => {
	it('counts password attempts', async () => {
		const who = await account(true);
		for (let i = 0; i < REAUTH_LIMIT; i++) {
			const outcome = await runAction('revokeOthers', who, { password: 'wrong' }, jar());
			expect(outcome, `attempt ${i + 1}`).toMatchObject({ ok: false, status: 400 });
		}
		// Even the right password waits once the slots are spent.
		expect(await runAction('revokeOthers', who, { password: PASSWORD }, jar())).toMatchObject({
			ok: false,
			status: 429
		});
	});

	it('does not count uses of a provider confirmation', async () => {
		const who = await account(false);
		const cookies = grantFor(who.userId, who.sessionId);
		for (let i = 0; i < REAUTH_LIMIT + 2; i++) {
			expect((await runAction('revokeOthers', who, {}, cookies)).ok, `attempt ${i + 1}`).toBe(true);
		}
	});

	it('does not count refusals of an account with no password and no confirmation', async () => {
		const who = await account(false);
		for (let i = 0; i < REAUTH_LIMIT + 2; i++) {
			const outcome = await runAction('revokeOthers', who, { password: 'anything' }, jar());
			expect(outcome, `attempt ${i + 1}`).toMatchObject({ ok: false, status: 400 });
		}
		// No slot was spent: once it has a password, the right one goes through.
		await db
			.update(users)
			.set({ passwordHash: await hashPassword(PASSWORD) })
			.where(eq(users.id, who.userId));
		expect((await runAction('revokeOthers', who, { password: PASSWORD }, jar())).ok).toBe(true);
	});
});

describe('a form sent on a provider confirmation', () => {
	const expired = (a: Account) =>
		grantFor(a.userId, a.sessionId, Date.now() - REAUTH_GRANT_TTL_MS - 1);

	it.each(['deleteAccount', 'disableTotp'] as const)(
		'%s needs the "I understand" tick, but only in place of the password',
		async (name) => {
			const who = await account(true);
			const { code } = await enrol(who);
			const refused = await runAction(name, who, {}, grantFor(who.userId, who.sessionId));
			expect(refused).toMatchObject({
				ok: false,
				status: 400,
				message: 'Tick "I understand" to go on.'
			});
			expect((await row(who)).deletionScheduledAt).toBeNull();
			expect((await totpStatus(db, who.userId)).status).toBe('on');
			// Sent in grant mode with a password left over, the tick is still needed.
			expect(
				await runAction(
					name,
					who,
					{ reauthGrant: '1', password: PASSWORD },
					grantFor(who.userId, who.sessionId)
				)
			).toMatchObject({ ok: false, message: 'Tick "I understand" to go on.' });
			// With a password typed, it is checked even while the server still
			// holds a grant the browser thought had run out: a wrong one is
			// refused rather than let through on the grant, the right one needs
			// no tick.
			expect(
				await runAction(name, who, { password: 'not it' }, grantFor(who.userId, who.sessionId))
			).toMatchObject({ ok: false, status: 400 });
			expect((await row(who)).deletionScheduledAt).toBeNull();
			expect((await totpStatus(db, who.userId)).status).toBe('on');
			expect(
				(
					await runAction(
						name,
						who,
						{ password: PASSWORD, code },
						grantFor(who.userId, who.sessionId)
					)
				).ok
			).toBe(true);
		}
	);

	it.each(['deleteAccount', 'disableTotp'] as const)(
		'%s goes ahead on the password (and code), with no grant and no tick',
		async (name) => {
			const who = await account(true);
			const { code } = await enrol(who);
			expect((await runAction(name, who, { password: PASSWORD, code }, jar())).ok).toBe(true);
		}
	);

	it('deleteAccount sends the tab to the sign-in page, clearing the cache', async () => {
		const who = await account(true);
		await enrol(who);
		const headers: Record<string, string> = {};
		const cookies = jar();
		const landed = await Promise.resolve(
			actions.deleteAccount({
				request: {
					formData: async () => form({ password: PASSWORD, 'agreed-session': who.sessionId })
				},
				locals: {
					user: { id: who.userId, email: who.email, displayName: 'W', role: 'user' },
					session: { id: who.sessionId }
				},
				cookies,
				url: new URL('/account/security?/deleteAccount', ORIGIN),
				setHeaders: (set: Record<string, string>) => Object.assign(headers, set)
			} as never)
		).catch((err: unknown) => (isRedirect(err) ? err.location : err));
		expect(landed).toBe('/login');
		expect(headers['clear-site-data']).toBe('"cache"');
		// The browser's pages learn which session ended, to remove its device data.
		expect(cookies.get('codex-signed-out')).toBe(who.sessionId);
		// And so does a browser this answer never reached (#2715).
		const [row] = await db.select().from(sessions).where(eq(sessions.id, who.sessionId));
		expect(row.agreedEnd).toBe(who.sessionId);
	});

	it('deleteAccount refuses a form from a page that shows another account', async () => {
		const who = await account(true);
		const other = await account(true);
		const cookies = jar();
		const refused = await actions.deleteAccount({
			request: {
				formData: async () => form({ password: PASSWORD, 'agreed-session': other.sessionId })
			},
			locals: {
				user: { id: who.userId, email: who.email, displayName: 'W', role: 'user' },
				session: { id: who.sessionId }
			},
			cookies,
			url: new URL('/account/security?/deleteAccount', ORIGIN),
			setHeaders: () => {}
		} as never);
		expect(refused).toMatchObject({ status: 409, data: { scope: 'delete' } });
		expect((await row(who)).deletionScheduledAt).toBeNull();
		expect(cookies.get('codex-signed-out')).toBeUndefined();
	});

	it('deleteAccount refuses a page naming a session gone since', async () => {
		const who = await account(true);
		const cookies = jar();
		const refused = await actions.deleteAccount({
			request: {
				formData: async () => form({ password: PASSWORD, 'agreed-session': crypto.randomUUID() })
			},
			locals: {
				user: { id: who.userId, email: who.email, displayName: 'W', role: 'user' },
				session: { id: who.sessionId }
			},
			cookies,
			url: new URL('/account/security?/deleteAccount', ORIGIN),
			setHeaders: () => {}
		} as never);
		expect(refused).toMatchObject({ status: 409, data: { scope: 'delete' } });
		expect((await row(who)).deletionScheduledAt).toBeNull();
	});

	it('checks a typed password even with a live grant, on any gated form', async () => {
		const who = await account(true);
		const grant = grantFor(who.userId, who.sessionId);
		expect(await runAction('revokeOthers', who, { password: 'not it' }, grant)).toMatchObject({
			ok: false,
			message: 'That password is not right.'
		});
		expect((await runAction('revokeOthers', who, { password: PASSWORD }, grant)).ok).toBe(true);
		// In grant mode the grant stands, and a password left in the form is not read.
		expect(
			(await runAction('revokeOthers', who, { reauthGrant: '1', password: 'not it' }, grant)).ok
		).toBe(true);
	});

	it('says the confirmation ran out, without spending a password attempt', async () => {
		const who = await account(true);
		for (let i = 0; i < REAUTH_LIMIT + 2; i++) {
			const outcome = await runAction('revokeOthers', who, { reauthGrant: '1' }, expired(who));
			expect(outcome, `attempt ${i + 1}`).toMatchObject({
				ok: false,
				status: 400,
				message: 'Your confirmation ran out. Type your password or confirm with Test ID again.'
			});
		}
		expect((await runAction('revokeOthers', who, { password: PASSWORD }, jar())).ok).toBe(true);
	});

	it('says so to an account with no password too', async () => {
		const who = await account(false);
		expect(await runAction('revokeOthers', who, { reauthGrant: '1' }, jar())).toMatchObject({
			ok: false,
			message: 'Your confirmation ran out. Confirm it is you with Test ID again, then try again.'
		});
	});

	it('does not spend a password attempt on an empty password', async () => {
		const who = await account(true);
		for (let i = 0; i < REAUTH_LIMIT + 2; i++) {
			const outcome = await runAction('revokeOthers', who, { password: '' }, jar());
			expect(outcome, `attempt ${i + 1}`).toMatchObject({
				ok: false,
				message: 'That password is not right.'
			});
		}
		expect((await runAction('revokeOthers', who, { password: PASSWORD }, jar())).ok).toBe(true);
	});
});

describe('the email to the owner', () => {
	const mailed = vi.mocked(queueEmail);

	beforeEach(() => {
		mailed.mockClear();
		vi.stubEnv('SMTP_HOST', 'smtp.test');
	});
	afterEach(() => void vi.unstubAllEnvs());

	it.each([
		['changePassword', 'A new password was set for your account'],
		['changeEmail', 'Someone asked to change the email address of your account'],
		['disableTotp', 'Two-factor authentication was turned off for your account']
	])('%s tells the address the account has', async (name, subject) => {
		const who = await account(true);
		const gate = GATES.find((g) => g.name === name)!;
		expect((await attempt(gate, who, 'not it', jar())).outcome.ok).toBe(false);
		expect(mailed).not.toHaveBeenCalled();
		await pool.query('delete from user_totp');
		expect((await attempt(gate, who, PASSWORD, jar())).outcome.ok).toBe(true);
		expect(mailed.mock.calls[0][0]).toMatchObject({ to: who.email, subject });
	});

	it('says nothing when two-factor was not on', async () => {
		const who = await account(true);
		expect((await runAction('disableTotp', who, { password: PASSWORD }, jar())).ok).toBe(true);
		expect(mailed).not.toHaveBeenCalled();
	});

	it('does not stop the change when the email cannot be queued', async () => {
		const who = await account(true);
		mailed.mockRejectedValueOnce(new Error('queue down'));
		const gate = GATES.find((g) => g.name === 'changePassword')!;
		expect((await attempt(gate, who, PASSWORD, jar())).outcome.ok).toBe(true);
	});
});

describe.each(['disableTotp', 'regenerateRecovery'] as const)('%s with two-factor on', (name) => {
	it('needs a code besides the password', async () => {
		const who = await account(true);
		await enrol(who);
		const before = await recoveryHashes(who);
		for (const code of ['', '000000', 'aaaaa-bbbbb']) {
			const outcome = await runAction(name, who, { password: PASSWORD, code }, jar());
			expect(outcome, code).toMatchObject({ ok: false, status: 400 });
		}
		expect((await totpStatus(db, who.userId)).status).toBe('on');
		expect(await recoveryHashes(who)).toEqual(before);
	});

	it('takes a recovery code, also while code entry is paused', async () => {
		const who = await account(true);
		const { code, recovery } = await enrol(who);
		// Spaced past the in-memory limit, so only the account's own pause counts.
		for (let i = 0; i < 10; i++) {
			resetRateLimits();
			await runAction(name, who, { password: PASSWORD, code: '000000' }, jar());
		}
		resetRateLimits();
		expect(await runAction(name, who, { password: PASSWORD, code }, jar())).toMatchObject({
			ok: false,
			status: 429
		});
		expect((await runAction(name, who, { password: PASSWORD, code: recovery[0] }, jar())).ok).toBe(
			true
		);
	});
});

describe('adding a passkey with two-factor on', () => {
	it('needs the authenticator code besides the password', async () => {
		const who = await account(true);
		const { code } = await enrol(who);
		expect(await runRegisterOptions(who, PASSWORD, jar())).toMatchObject({ status: 400 });
		expect(await runRegisterOptions(who, PASSWORD, jar(), '000000')).toMatchObject({ status: 400 });
		expect(await runRegisterOptions(who, PASSWORD, jar(), code)).toMatchObject({ ok: true });
	});
});

describe('setting a first password', () => {
	it('lets an account with no password set one after confirming with the provider', async () => {
		const who = await account(false);
		const other = await createSession(db, who.userId);
		const outcome = await runAction(
			'changePassword',
			who,
			{ newPassword: 'my first password' },
			grantFor(who.userId, who.sessionId)
		);
		expect(outcome.ok).toBe(true);
		expect(await verifyCredentials(db, who.email, 'my first password')).toMatchObject({
			status: 'ok'
		});
		// Other devices are signed out, as with any password change.
		const { rows } = await pool.query('select revoked_at from sessions where id = $1', [other.id]);
		expect(rows[0].revoked_at).not.toBeNull();
	});

	it('refuses a too-short password before anything else', async () => {
		const who = await account(false);
		const outcome = await runAction(
			'changePassword',
			who,
			{ newPassword: 'short' },
			grantFor(who.userId, who.sessionId)
		);
		expect(outcome).toMatchObject({ ok: false, status: 400 });
		expect((await row(who)).passwordHash).toBeNull();
	});
});

describe('the Security page', () => {
	it('tells the forms how to ask', async () => {
		const { load } = await import('../../src/routes/account/[[section]]/+page.server');
		const who = await account(false);
		const view = async (cookies: ReturnType<typeof jar>) =>
			(
				(await load({
					locals: {
						user: { id: who.userId, email: who.email, displayName: 'W', role: 'user' },
						session: { id: who.sessionId }
					},
					params: { section: 'security' },
					url: new URL('/account/security', ORIGIN),
					cookies
				} as never)) as { reauth: unknown }
			).reauth;
		expect(await view(jar())).toEqual({
			hasPassword: false,
			provider: 'Test ID',
			grantExpiresAt: null,
			error: null
		});
		// Why the last confirmation failed, once.
		const failed = jar({ [REAUTH_RESULT_COOKIE]: 'stale' });
		expect(await view(failed)).toMatchObject({ error: 'stale' });
		expect(await view(failed)).toMatchObject({ error: null });
		expect(await view(grantFor(who.userId, who.sessionId))).toMatchObject({
			grantExpiresAt: expect.any(Number)
		});
	});
});
