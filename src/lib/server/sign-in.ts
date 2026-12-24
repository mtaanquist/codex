import type { Cookies } from '@sveltejs/kit';
import { createSession, SESSION_COOKIE, type Database } from './auth.ts';
import { logEvent } from './log.ts';
import { takeReturnTo } from './return-to.ts';
import { lockedMethodRemains, type SignInMethodUsed } from './sign-in-methods.ts';
import { isTotpEnabled, issueTotpChallenge, TOTP_CHALLENGE_COOKIE } from './two-factor.ts';

const CHALLENGE_MAX_AGE_SECONDS = 10 * 60;

// A per-address cap on sign-in attempts, shared by the password form and the
// provider callback so one host cannot spray a common password across many
// accounts, where each account's own counter stays low. Wide enough for a
// shared network behind one proxy; needs ADDRESS_HEADER set (see the README)
// for the address to be the real client rather than the proxy.
export const LOGIN_IP_LIMIT = 50;
export const LOGIN_WINDOW_MS = 5 * 60 * 1000;
// Password attempts per account (keyed login:<email>), so brute force against
// one login is slowed without locking the whole instance out; ample for a
// human retyping.
export const LOGIN_ACCOUNT_LIMIT = 15;

// What a refused sign-in says, the same whichever first factor was used.
export const ACCOUNT_GATE_MESSAGES = {
	unverified:
		'Confirm your email address before signing in. If the link we sent no longer works, choose "Forgot your password?" to get a new one.',
	unapproved: 'Your account is awaiting approval.',
	suspended: 'This account has been suspended.'
} as const;

type SessionMeta = { userAgent?: string | null; ip?: string | null };
type SignInEvent = { request: Request; cookies: Cookies; getClientAddress: () => string };

// A session for a sign-in with a provider identity, a passkey or a password, made
// only if that is still a way into the account once the account lock is held (see
// lockedMethodRemains). Null when it was removed or changed in the meantime.
export async function createSessionIfMethodRemains(
	db: Database,
	userId: string,
	method: SignInMethodUsed,
	meta: SessionMeta
) {
	return await db.transaction(async (tx) => {
		if (!(await lockedMethodRemains(tx, userId, method))) return null;
		// Recorded so signing out can end the provider session too.
		const providerIssuer = 'identity' in method ? method.identity.issuer : null;
		return await createSession(tx, userId, { ...meta, providerIssuer });
	});
}

// The rest of a sign-in once the first factor (the password, an emailed link,
// or an outside provider) has checked out. With two-factor on, a password or
// link is only half: a signed challenge goes in a short-lived cookie and a code
// is asked for before any session exists. A provider sign-in skips the code,
// the way a passkey does: the provider owns that step. A provider or password
// sign-in names the identity or password it used, and gets null when that was
// disconnected or changed in the meantime. Otherwise returns where to send the browser
// next: the two-factor step, a page that was waiting on the sign-in (see
// return-to.ts), or home.
export async function continueSignIn(
	db: Database,
	userId: string,
	event: SignInEvent,
	via: 'link'
): Promise<string>;
export async function continueSignIn(
	db: Database,
	userId: string,
	event: SignInEvent,
	via: 'password' | 'oidc',
	method: SignInMethodUsed
): Promise<string | null>;
export async function continueSignIn(
	db: Database,
	userId: string,
	event: SignInEvent,
	via: 'password' | 'link' | 'oidc',
	method?: SignInMethodUsed
): Promise<string | null> {
	const { request, cookies, getClientAddress } = event;
	if (via !== 'oidc' && (await isTotpEnabled(db, userId))) {
		const challenge = await db.transaction(async (tx) =>
			!method || (await lockedMethodRemains(tx, userId, method))
				? await issueTotpChallenge(tx, userId)
				: null
		);
		if (!challenge) return null;
		cookies.set(TOTP_CHALLENGE_COOKIE, challenge, {
			path: '/',
			httpOnly: true,
			sameSite: 'lax',
			maxAge: CHALLENGE_MAX_AGE_SECONDS
		});
		return '/login/totp';
	}
	const meta = { userAgent: request.headers.get('user-agent'), ip: getClientAddress() };
	const session = method
		? await createSessionIfMethodRemains(db, userId, method, meta)
		: await createSession(db, userId, meta);
	if (!session) return null;
	return startSession(cookies, userId, session, via);
}

// Hands the browser its new session, logs the sign-in, and returns where to go
// next: a page that was waiting on it, or home.
export function startSession(
	cookies: Cookies,
	userId: string,
	session: { token: string; expiresAt: Date },
	via: 'password' | 'link' | 'oidc' | 'totp' | 'recovery_code' | 'passkey'
): string {
	logEvent('info', 'login.ok', { userId, via });
	cookies.set(SESSION_COOKIE, session.token, {
		path: '/',
		httpOnly: true,
		sameSite: 'lax',
		expires: session.expiresAt
	});
	return takeReturnTo(cookies) ?? '/';
}
