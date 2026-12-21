import { redirect } from '@sveltejs/kit';
import { SIGNED_OUT_COOKIE, SIGNED_OUT_COOKIE_OPTIONS } from '#lib/local-copies';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { revokeSession, SESSION_COOKIE } from '#lib/server/auth';
import { providerLogoutUrl } from '#lib/server/oidc';
import { publicOrigin } from '#lib/server/origin';
import {
	PROVIDER_LOGOUT_COOKIE,
	PROVIDER_LOGOUT_COOKIE_OPTIONS
} from '#lib/server/provider-logout';

// Signing out from anywhere (the avatar menu). Revokes the current session and
// clears the cookie, then sends the visitor to the sign-in page, or, for a
// session that signed in through the provider with OIDC_PROVIDER_LOGOUT on,
// to the page that signs out at the provider too.
export const POST: RequestHandler = async ({ locals, cookies, url, setHeaders }) => {
	// Pages and answers the browser cached may hold the account's text.
	setHeaders({ 'clear-site-data': '"cache"' });
	// The page it lands on wipes this account's device data (signOutLanded).
	cookies.set(SIGNED_OUT_COOKIE, '1', SIGNED_OUT_COOKIE_OPTIONS);
	const issuer = locals.session ? await revokeSession(db, locals.session.id) : null;
	cookies.delete(SESSION_COOKIE, { path: '/' });
	if (await providerLogoutUrl(issuer, publicOrigin(url))) {
		cookies.set(PROVIDER_LOGOUT_COOKIE, issuer!, PROVIDER_LOGOUT_COOKIE_OPTIONS);
		redirect(303, '/logout/provider');
	}
	redirect(303, '/login');
};
