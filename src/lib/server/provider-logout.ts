import type { Cookies } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { SIGNED_OUT_COOKIE } from '#lib/local-copies';
import { isUuid } from '#lib/slug';
import type { Database } from './auth.ts';
import { sessions } from './db/schema.ts';

// Carries a finished sign-out from POST /logout to /logout/provider, which
// sends the browser on to the provider's sign-out page. The value is the
// provider's issuer, which is not secret; the page checks it against the
// configured provider again (see providerLogoutUrl).
export const PROVIDER_LOGOUT_COOKIE = 'oidc_logout';

// The account of a session a page names (AGREED_FIELD); null for an id with
// no session row (not one, or purged with age).
async function sessionOwner(db: Database, agreed: string): Promise<string | null> {
	if (!isUuid(agreed)) return null;
	const [row] = await db
		.select({ userId: sessions.userId })
		.from(sessions)
		.where(eq(sessions.id, agreed));
	return row?.userId ?? null;
}

/** A sign-out or deletion form sent from a page that still shows another
 * account than the browser's session: it names a session of another account,
 * whose writer agreed to end that one, not this one, so the request is
 * refused. An id with no session left goes through (see markSignedOut). */
export async function agreedForAnother(
	db: Database,
	userId: string | undefined,
	sessionId: string | undefined,
	agreed: FormDataEntryValue | null | undefined
): Promise<boolean> {
	if (!userId || !sessionId || typeof agreed !== 'string' || agreed === '' || agreed === sessionId)
		return false;
	const owner = await sessionOwner(db, agreed);
	return owner !== null && owner !== userId;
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
	// Only for the session the page recorded the writer's agreement for: this
	// one, or an older one of the same account that a page still names (its
	// layout data does not reload on client navigation).
	if (!userId || !sessionId || typeof agreed !== 'string') return;
	if (agreed !== sessionId && (await sessionOwner(db, agreed)) !== userId) return;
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
