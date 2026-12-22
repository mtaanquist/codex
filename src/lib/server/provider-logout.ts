import type { Cookies } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import { SIGNED_OUT_COOKIE } from '#lib/local-copies';
import { isUuid } from '#lib/slug';
import type { Database } from './auth.ts';
import { sessions } from './db/schema.ts';

// Carries a finished sign-out from POST /logout to /logout/provider, which
// sends the browser on to the provider's sign-out page. The value is the
// provider's issuer, which is not secret; the page checks it against the
// configured provider again (see providerLogoutUrl).
export const PROVIDER_LOGOUT_COOKIE = 'oidc_logout';

// Whether a session a page names (AGREED_FIELD) is one of this account's:
// this one, or an older one that a page still names (its layout data does not
// reload on client navigation).
async function ownSession(db: Database, userId: string, sessionId: string, agreed: string) {
	if (agreed === sessionId) return true;
	if (!isUuid(agreed)) return false;
	const [older] = await db
		.select({ id: sessions.id })
		.from(sessions)
		.where(and(eq(sessions.id, agreed), eq(sessions.userId, userId)));
	return !!older;
}

/** A sign-out or deletion form sent from a page that still shows another
 * account than the browser's session: its writer agreed to end that account's
 * session, not this one, so the request is refused. */
export async function agreedForAnother(
	db: Database,
	userId: string | undefined,
	sessionId: string | undefined,
	agreed: FormDataEntryValue | null | undefined
): Promise<boolean> {
	if (!userId || !sessionId || typeof agreed !== 'string' || agreed === '') return false;
	return !(await ownSession(db, userId, sessionId, agreed));
}

/** Tells this browser's pages the session a sign-out or account deletion ended
 * (SIGNED_OUT_COOKIE in local-copies.ts): the device data its writer agreed to
 * remove goes from then on. Readable by the page; a session id is not secret. */
export async function markSignedOut(
	db: Database,
	cookies: Cookies,
	userId: string | undefined,
	sessionId: string | undefined,
	agreed: FormDataEntryValue | null | undefined
) {
	// Only for the session the page recorded the writer's agreement for.
	if (!userId || !sessionId || typeof agreed !== 'string') return;
	if (!(await ownSession(db, userId, sessionId, agreed))) return;
	cookies.set(SIGNED_OUT_COOKIE, agreed, {
		path: '/',
		httpOnly: false,
		sameSite: 'lax',
		// The longest browsers keep a cookie: a device that only opens the static
		// offline page for a long while still learns the session ended.
		maxAge: 60 * 60 * 24 * 400
	});
}
export const PROVIDER_LOGOUT_COOKIE_OPTIONS = {
	path: '/logout',
	httpOnly: true,
	sameSite: 'lax',
	maxAge: 60
} as const;
