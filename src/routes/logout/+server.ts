import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { revokeSession, SESSION_COOKIE } from '#lib/server/auth';
import { providerLogoutUrl } from '#lib/server/oidc';
import { publicOrigin } from '#lib/server/origin';
import {
	landingPath,
	PROVIDER_LOGOUT_COOKIE,
	PROVIDER_LOGOUT_COOKIE_OPTIONS
} from '#lib/server/provider-logout';
import { LANDING_PARAM } from '#lib/local-copies';

// Signing out from anywhere (the avatar menu). Revokes the current session and
// clears the cookie, then sends the visitor to the sign-in page, or, for a
// session that signed in through the provider with OIDC_PROVIDER_LOGOUT on,
// to the page that signs out at the provider too.
export const POST: RequestHandler = async ({ request, locals, cookies, url, setHeaders }) => {
	// Pages and answers the browser cached may hold the account's text.
	setHeaders({ 'clear-site-data': '"cache"' });
	const token = (await request.formData().catch(() => null))?.get(LANDING_PARAM) ?? null;
	const issuer = locals.session ? await revokeSession(db, locals.session.id) : null;
	cookies.delete(SESSION_COOKIE, { path: '/' });
	if (await providerLogoutUrl(issuer, publicOrigin(url))) {
		cookies.set(PROVIDER_LOGOUT_COOKIE, issuer!, PROVIDER_LOGOUT_COOKIE_OPTIONS);
		redirect(303, landingPath('/logout/provider', token));
	}
	redirect(303, landingPath('/login', token));
};
