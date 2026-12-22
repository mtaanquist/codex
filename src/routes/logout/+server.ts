import { redirect } from '@sveltejs/kit';
import { AGREED_FIELD } from '#lib/local-copies';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { revokeSession, SESSION_COOKIE } from '#lib/server/auth';
import { providerLogoutUrl } from '#lib/server/oidc';
import { publicOrigin } from '#lib/server/origin';
import {
	agreedElsewhere,
	markSignedOut,
	PROVIDER_LOGOUT_COOKIE,
	PROVIDER_LOGOUT_COOKIE_OPTIONS
} from '#lib/server/provider-logout';

// Signing out from anywhere (the avatar menu). Revokes the current session and
// clears the cookie, then sends the visitor to the sign-in page, or, for a
// session that signed in through the provider with OIDC_PROVIDER_LOGOUT on,
// to the page that signs out at the provider too. Reached without a session
// too (hooks.server.ts): the device data of one that ended still goes.
export const POST: RequestHandler = async ({ request, locals, cookies, url, setHeaders }) => {
	const agreed = (await request.formData().catch(() => null))?.get(AGREED_FIELD);
	// A page that shows why: an error thrown here would get the static error page.
	if (await agreedElsewhere(db, locals.user?.id, locals.session?.id, agreed))
		redirect(303, '/logout/refused');
	// Pages and answers the browser cached may hold the account's text.
	setHeaders({ 'clear-site-data': '"cache"' });
	const issuer = locals.session ? await revokeSession(db, locals.session.id) : null;
	cookies.delete(SESSION_COOKIE, { path: '/' });
	await markSignedOut(db, cookies, locals.user?.id, locals.session?.id, agreed);
	if (await providerLogoutUrl(issuer, publicOrigin(url))) {
		cookies.set(PROVIDER_LOGOUT_COOKIE, issuer!, PROVIDER_LOGOUT_COOKIE_OPTIONS);
		redirect(303, '/logout/provider');
	}
	redirect(303, '/login');
};
