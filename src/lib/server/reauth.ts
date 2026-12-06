import type { Cookies } from '@sveltejs/kit';
import type { Database } from './auth.ts';
import { verifyAccountPassword } from './account.ts';
import { decryptSecret, encryptSecret } from './crypto.ts';
import { rateLimit, type RateLimitResult } from './rate-limit.ts';

// Actions that re-verify who is at the keyboard share one throttle, so a
// borrowed session cannot brute-force the password by spreading guesses
// across the separate actions (change password, change email, disable
// two-factor, turn two-factor on, regenerate recovery codes, add a passkey,
// remove a passkey, connect or disconnect a sign-in provider, sign out other
// sessions, delete the account, turn on outside apps, make a personal access
// token). 10 attempts per 15 minutes, the way sign-in is.
export const REAUTH_LIMIT = 10;
export const REAUTH_WINDOW_MS = 15 * 60 * 1000;

export function reauthLimit(userId: string): RateLimitResult {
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
	// Only sent with requests from Codex's own pages.
	sameSite: 'strict',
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

export type ReauthAttempt = {
	userId: string;
	sessionId: string;
	cookies: Pick<Cookies, 'get'>;
	password: string;
};

// Whether the person re-confirmed who they are: a live provider grant for
// this account and session, or the right password. Counts against the shared
// throttle; the caller checks that first (see reauthLimit).
export async function reauthConfirmed(db: Database, attempt: ReauthAttempt): Promise<boolean> {
	const grant = reauthGrantExpiry(
		attempt.cookies.get(REAUTH_GRANT_COOKIE),
		attempt.userId,
		attempt.sessionId
	);
	if (grant !== null) return true;
	return await verifyAccountPassword(db, attempt.userId, attempt.password);
}
