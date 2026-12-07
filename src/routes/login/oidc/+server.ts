import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { publicOrigin } from '#lib/server/origin';
import {
	OIDC_CHALLENGE_COOKIE,
	OIDC_COOKIE_OPTIONS,
	oidcConfiguration,
	oidcRedirectUri,
	startOidcFlow
} from '#lib/server/oidc';

// Step one of signing in through the outside provider: remember the PKCE
// verifier, state and nonce in a sealed cookie and send the browser there. Any
// page waiting on the sign-in stays in its own cookie (see return-to.ts).
export const GET: RequestHandler = async ({ url, cookies }) => {
	const config = await oidcConfiguration();
	if (!config) redirect(303, '/login?oidc_error=unavailable');
	const { url: target, cookie } = await startOidcFlow(config, {
		purpose: 'signin',
		userId: null,
		redirectUri: oidcRedirectUri(publicOrigin(url))
	});
	cookies.set(OIDC_CHALLENGE_COOKIE, cookie, OIDC_COOKIE_OPTIONS);
	// The provider's own authorization endpoint, from its discovery document.
	redirect(303, target.href, { external: true });
};
