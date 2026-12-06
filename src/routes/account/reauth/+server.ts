import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { publicOrigin } from '#lib/server/origin';
import {
	accountProvider,
	accountReturnPath,
	OIDC_CHALLENGE_COOKIE,
	OIDC_COOKIE_OPTIONS,
	oidcConfiguration,
	oidcRedirectUri,
	startOidcFlow
} from '#lib/server/oidc';

// Re-confirming who is at the keyboard with the outside provider, in place of
// the password, before a sensitive account action. Sends the browser there
// with a request for a fresh sign-in; the callback checks it and comes back to
// the account page the person started from.
export const GET: RequestHandler = async ({ url, cookies, locals }) => {
	const user = locals.user!;
	const back = accountReturnPath(url.searchParams.get('return')) ?? '/account/security';
	const provider = await accountProvider(db, user.id);
	const config = provider?.connected ? await oidcConfiguration() : null;
	if (!config) redirect(303, `${back}?reauth_error=unavailable`);
	const { url: target, cookie } = await startOidcFlow(config, {
		purpose: 'reauth',
		userId: user.id,
		redirectUri: oidcRedirectUri(publicOrigin(url)),
		// Ask for the person to sign in again, not a provider session that
		// happens to be open in this browser.
		extraParameters: { prompt: 'login', max_age: '0' },
		returnTo: back
	});
	cookies.set(OIDC_CHALLENGE_COOKIE, cookie, OIDC_COOKIE_OPTIONS);
	redirect(303, target.href, { external: true });
};
