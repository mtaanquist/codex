import type { Cookies } from '@sveltejs/kit';
import type { Database } from './auth.ts';
import { accountHasPassword, verifyAccountPassword } from './account.ts';
import { decryptSecret, encryptSecret } from './crypto.ts';
import { isLocalLibrary } from './local-library.ts';
import { rateLimit, type RateLimitResult } from './rate-limit.ts';

// Actions that re-verify who is at the keyboard share one throttle, so a
// borrowed session cannot brute-force the password by spreading guesses
// across the separate actions (change password, change email, disable
// two-factor, turn two-factor on, regenerate recovery codes, add a passkey,
// remove a passkey, connect or disconnect a sign-in provider, sign out other
// sessions, delete the account, turn on outside apps, make a personal access
// token, make a key for the desktop app). 10 attempts per 15 minutes, the way sign-in is.
export const REAUTH_LIMIT = 10;
const REAUTH_WINDOW_MS = 15 * 60 * 1000;

function reauthLimit(userId: string): RateLimitResult {
	return rateLimit(`account:reauth:${userId}`, REAUTH_LIMIT, REAUTH_WINDOW_MS);
}

// ---------- The provider re-confirmation grant ----------

// In place of the password, those actions accept a fresh sign-in with the
// outside provider: the callback checks it and leaves this sealed cookie,
// good for a few minutes, for this account in this session only.
export const REAUTH_GRANT_COOKIE = 'reauth_grant';
export const REAUTH_GRANT_TTL_MS = 5 * 60 * 1000;
const GRANT_KIND = 'reauth-grant';

export const REAUTH_GRANT_COOKIE_OPTIONS = {
	path: '/',
	httpOnly: true,
	// Lax, not strict: the callback that sets it is reached by a cross-site
	// navigation from the provider, and a strict cookie would not come back on
	// the redirect to the account page. The actions that read it are form posts,
	// which the Origin check in hooks.server.ts already limits to Codex's pages.
	sameSite: 'lax',
	maxAge: REAUTH_GRANT_TTL_MS / 1000
} as const;

type Grant = { userId: string; sessionId: string; expiresAt: number };

export function sealReauthGrant(
	userId: string,
	sessionId: string,
	now = Date.now()
): { value: string; expiresAt: number } {
	const expiresAt = now + REAUTH_GRANT_TTL_MS;
	const grant: Grant = { userId, sessionId, expiresAt };
	return { value: encryptSecret(JSON.stringify({ k: GRANT_KIND, ...grant })), expiresAt };
}

// When the grant in the cookie runs out, or null when there is no live grant
// for this account and session (missing, tampered with, someone else's, from
// another session, or past its minutes).
export function reauthGrantExpiry(
	sealed: string | undefined,
	userId: string,
	sessionId: string,
	now = Date.now()
): number | null {
	// There is no password on the writer's own machine to ask for.
	if (isLocalLibrary()) return Infinity;
	if (!sealed) return null;
	let value: unknown;
	try {
		value = JSON.parse(decryptSecret(sealed));
	} catch {
		return null;
	}
	if (typeof value !== 'object' || value === null) return null;
	const v = value as Record<string, unknown>;
	if (v.k !== GRANT_KIND || v.userId !== userId || v.sessionId !== sessionId) return null;
	if (typeof v.expiresAt !== 'number' || !(now < v.expiresAt)) return null;
	return v.expiresAt;
}

// ---------- What came of a provider confirmation ----------

// The callback goes back to the account page and leaves why a confirmation
// failed in this short-lived cookie, which the page reads once, so the notice
// does not come back on a reload and a link cannot put one on the page.
export type ReauthErrorCode =
	'failed' | 'cancelled' | 'unavailable' | 'stale' | 'no_auth_time' | 'expired' | 'rate_limited';

const REAUTH_ERROR_CODES: ReadonlySet<string> = new Set([
	'failed',
	'cancelled',
	'unavailable',
	'stale',
	'no_auth_time',
	'expired',
	'rate_limited'
]);

export const REAUTH_RESULT_COOKIE = 'reauth_result';
export const REAUTH_RESULT_COOKIE_OPTIONS = {
	path: '/account',
	httpOnly: true,
	sameSite: 'lax',
	maxAge: 60
} as const;

// Reads and clears the result cookie: the code, or null when there is none.
export function takeReauthError(cookies: {
	get(name: string): string | undefined;
	delete(name: string, opts: { path: string }): void;
}): ReauthErrorCode | null {
	const value = cookies.get(REAUTH_RESULT_COOKIE);
	if (value === undefined) return null;
	cookies.delete(REAUTH_RESULT_COOKIE, { path: REAUTH_RESULT_COOKIE_OPTIONS.path });
	return REAUTH_ERROR_CODES.has(value) ? (value as ReauthErrorCode) : null;
}

export type ReauthAttempt = {
	userId: string;
	sessionId: string;
	cookies: Pick<Cookies, 'get'>;
	password: string;
	// The form was shown without a password field because a provider
	// confirmation was good at the time (ReauthField sends reauthGrant).
	usedGrant?: boolean;
};

export type ReauthOutcome =
	// via: what confirmed it, a live provider grant or the password.
	| { status: 'ok'; via: 'grant' | 'password' }
	// Too many password attempts; try again after this many seconds.
	| { status: 'limited'; retryAfterSeconds: number }
	// The account has no password and no live grant: confirm with the provider.
	| { status: 'needs_provider' }
	// The form was sent on a provider confirmation that has since run out.
	| { status: 'grant_expired'; hasPassword: boolean }
	| { status: 'wrong_password' };

// Whether the person re-confirmed who they are: a live provider grant for
// this account and session (when no password was typed in its place), or the
// right password. Only a password attempt counts against the shared throttle;
// using a grant does not, and neither does an empty password, which can never
// be right.
export async function checkReauth(db: Database, attempt: ReauthAttempt): Promise<ReauthOutcome> {
	const grant = reauthGrantExpiry(
		attempt.cookies.get(REAUTH_GRANT_COOKIE),
		attempt.userId,
		attempt.sessionId
	);
	const hasPassword = await accountHasPassword(db, attempt.userId);
	// A password typed into a form that showed the field is checked, live grant
	// or not, so a mistyped one is never let through on the grant.
	const typed = hasPassword && !attempt.usedGrant && attempt.password !== '';
	if (grant !== null && !typed) return { status: 'ok', via: 'grant' };
	if (attempt.usedGrant && !attempt.password) return { status: 'grant_expired', hasPassword };
	if (!hasPassword) return { status: 'needs_provider' };
	if (!attempt.password) return { status: 'wrong_password' };
	const limit = reauthLimit(attempt.userId);
	if (!limit.allowed) return { status: 'limited', retryAfterSeconds: limit.retryAfterSeconds };
	return (await verifyAccountPassword(db, attempt.userId, attempt.password))
		? { status: 'ok', via: 'password' }
		: { status: 'wrong_password' };
}

// What a refused re-confirmation says.
export function reauthRefusal(
	outcome: Exclude<ReauthOutcome, { status: 'ok' }>,
	providerName: string | null,
	wrongPassword = 'That password is not right.'
): string {
	const provider = providerName ?? 'your sign-in provider';
	switch (outcome.status) {
		case 'limited': {
			const minutes = Math.ceil(outcome.retryAfterSeconds / 60);
			return `Too many attempts. Try again in about ${minutes} minute${minutes === 1 ? '' : 's'}.`;
		}
		case 'needs_provider':
			return `Confirm it is you with ${provider} first, then try again.`;
		case 'grant_expired':
			return outcome.hasPassword
				? `Your confirmation ran out. Type your password or confirm with ${provider} again.`
				: `Your confirmation ran out. Confirm it is you with ${provider} again, then try again.`;
		case 'wrong_password':
			return wrongPassword;
	}
}
