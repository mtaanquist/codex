import type { Cookies } from '@sveltejs/kit';
import { eq, sql } from 'drizzle-orm';
import { SIGNED_OUT_COOKIE } from '#lib/local-copies';
import { isUuid } from '#lib/slug';
import type { Database } from './auth.ts';
import { sessions, users } from './db/schema.ts';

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

// Whether a session a page names can no longer be used: revoked, run out,
// its account suspended or being deleted, or gone (purged, or never one).
async function sessionEnded(db: Database, agreed: string): Promise<boolean> {
	if (!isUuid(agreed)) return false;
	const [row] = await db
		.select({
			live: sql<boolean>`${sessions.revokedAt} is null and ${sessions.expiresAt} > now()
				and ${users.suspendedAt} is null and ${users.deletionScheduledAt} is null`
		})
		.from(sessions)
		.innerJoin(users, eq(users.id, sessions.userId))
		.where(eq(sessions.id, agreed));
	return !row?.live;
}

/** A sign-out or deletion form sent from a page of another sign-in than the
 * browser's session: it names a session that is neither this one nor an older
 * one of this account (another account's, or one gone, so whose it was is not
 * known). Its writer agreed to end that one, so nothing is ended: ending this
 * session could sign out someone else. A form naming none (no script) goes on. */
export async function agreedElsewhere(
	db: Database,
	userId: string | undefined,
	sessionId: string | undefined,
	agreed: FormDataEntryValue | null | undefined
): Promise<boolean> {
	if (!userId || !sessionId || typeof agreed !== 'string' || agreed === '' || agreed === sessionId)
		return false;
	return (await sessionOwner(db, agreed)) !== userId;
}

// Said for such a form; the page it lands on is fresh, so it names who is signed in.
export const AGREED_ELSEWHERE =
	'This page was from an earlier sign-in, and this browser may be signed in to another account now, so nothing was changed. Go to your library to see which account is signed in.';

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
	// layout data does not reload on client navigation). With no session here
	// (it ran out, or was revoked elsewhere), one that has ended: the device
	// data still goes, as its writer agreed, and the cookie says only that.
	if (typeof agreed !== 'string' || agreed === '') return;
	const named =
		userId && sessionId
			? agreed === sessionId || (await sessionOwner(db, agreed)) === userId
			: !sessionId && (await sessionEnded(db, agreed));
	if (!named) return;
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
