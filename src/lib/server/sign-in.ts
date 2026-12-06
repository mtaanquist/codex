import type { Cookies } from '@sveltejs/kit';
import { createSession, SESSION_COOKIE, type Database } from './auth.ts';
import { logEvent } from './log.ts';
import { takeReturnTo } from './return-to.ts';
import { isTotpEnabled, issueTotpChallenge, TOTP_CHALLENGE_COOKIE } from './two-factor.ts';

const CHALLENGE_MAX_AGE_SECONDS = 10 * 60;

// A per-address cap on sign-in attempts, shared by the password form and the
// provider callback so one host cannot spray a common password across many
// accounts, where each account's own counter stays low. Wide enough for a
// shared network behind one proxy; needs ADDRESS_HEADER set (see the README)
// for the address to be the real client rather than the proxy.
export const LOGIN_IP_LIMIT = 50;
export const LOGIN_WINDOW_MS = 5 * 60 * 1000;

// What a refused sign-in says, the same whichever first factor was used.
export const ACCOUNT_GATE_MESSAGES = {
	unverified: 'Confirm your email address before signing in.',
	unapproved: 'Your account is awaiting approval.',
	suspended: 'This account has been suspended.'
} as const;

// The rest of a sign-in once the first factor (the password, an emailed link,
// or an outside provider) has checked out. With two-factor on, a password or
// link is only half: a signed challenge goes in a short-lived cookie and a code
// is asked for before any session exists. A provider sign-in skips the code,
// the way a passkey does: the provider owns that step. Returns where to send
// the browser next: the two-factor step, a page that was waiting on the
// sign-in (see return-to.ts), or home.
export async function continueSignIn(
	db: Database,
	userId: string,
	event: { request: Request; cookies: Cookies; getClientAddress: () => string },
	via: 'password' | 'link' | 'oidc'
): Promise<string> {
	const { request, cookies, getClientAddress } = event;
	if (via !== 'oidc' && (await isTotpEnabled(db, userId))) {
		cookies.set(TOTP_CHALLENGE_COOKIE, await issueTotpChallenge(db, userId), {
			path: '/',
			httpOnly: true,
			sameSite: 'lax',
			maxAge: CHALLENGE_MAX_AGE_SECONDS
		});
		return '/login/totp';
	}
	const session = await createSession(db, userId, {
		userAgent: request.headers.get('user-agent'),
		ip: getClientAddress()
	});
	logEvent('info', 'login.ok', { userId, via });
	cookies.set(SESSION_COOKIE, session.token, {
		path: '/',
		httpOnly: true,
		sameSite: 'lax',
		expires: session.expiresAt
	});
	return takeReturnTo(cookies) ?? '/';
}
