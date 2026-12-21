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
	if (agreed !== sessionId) {
		if (!isUuid(agreed)) return;
		const [older] = await db
			.select({ id: sessions.id })
			.from(sessions)
			.where(and(eq(sessions.id, agreed), eq(sessions.userId, userId)));
		if (!older) return;
	}
	cookies.set(SIGNED_OUT_COOKIE, agreed, {
		path: '/',
		httpOnly: false,
		sameSite: 'lax',
		maxAge: 60 * 60 * 24 * 30
	});
}
export const PROVIDER_LOGOUT_COOKIE_OPTIONS = {
	path: '/logout',
	httpOnly: true,
	sameSite: 'lax',
	maxAge: 60
} as const;
