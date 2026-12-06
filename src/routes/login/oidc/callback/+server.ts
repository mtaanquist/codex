import { redirect, type Cookies } from '@sveltejs/kit';
import type { RequestEvent, RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { logEvent } from '#lib/server/log';
import { publicOrigin } from '#lib/server/origin';
import { rateLimit } from '#lib/server/rate-limit';
import { continueSignIn, LOGIN_IP_LIMIT, LOGIN_WINDOW_MS } from '#lib/server/sign-in';
import {
	challengeIsFor,
	finishOidcFlow,
	OIDC_CHALLENGE_COOKIE,
	OIDC_CHALLENGE_COOKIE_PATH,
	OIDC_LINK_RESULT_COOKIE,
	OIDC_LINK_RESULT_COOKIE_OPTIONS,
	oidcConfiguration,
	oidcErrorFields,
	oidcRedirectUri,
	openOidcChallenge,
	linkIdentity,
	signInWithIdentity,
	type OidcChallenge,
	type OidcClaims,
	type OidcErrorCode,
	type OidcLinkCode
} from '#lib/server/oidc';
import { AuthorizationResponseError } from 'openid-client';

function backToLogin(code: OidcErrorCode): never {
	redirect(303, `/login?oidc_error=${code}`);
}

function backToSecurity(cookies: Cookies, code: OidcLinkCode): never {
	cookies.set(OIDC_LINK_RESULT_COOKIE, code, OIDC_LINK_RESULT_COOKIE_OPTIONS);
	redirect(303, '/account/security#security-provider');
}

// A connect started from Account > Security: the challenge names the account
// it was started for, and only that account, signed in here, may finish it.
async function finishLink(event: RequestEvent, challenge: OidcChallenge): Promise<never> {
	const { url, getClientAddress, locals, cookies } = event;
	const ip = getClientAddress();
	const userId = locals.user?.id ?? null;
	if (!userId || !challengeIsFor(challenge, 'link', userId)) {
		logEvent('warn', 'oidc.link_failed', { reason: 'wrong_user', userId, ip });
		if (!userId) backToLogin('expired');
		backToSecurity(cookies, 'expired');
	}
	const config = await oidcConfiguration();
	if (!config) backToSecurity(cookies, 'unavailable');
	let claims: OidcClaims;
	try {
		claims = await finishOidcFlow(config, challenge, oidcRedirectUri(publicOrigin(url)), url);
	} catch (err) {
		logEvent('info', 'oidc.link_failed', {
			reason: 'provider_response',
			userId,
			ip,
			...oidcErrorFields(err)
		});
		backToSecurity(
			cookies,
			err instanceof AuthorizationResponseError && err.error === 'access_denied'
				? 'cancelled'
				: 'failed'
		);
	}
	const result = await linkIdentity(db, userId, claims);
	if (!result.ok) {
		logEvent('info', 'oidc.link_failed', {
			reason: result.reason,
			userId,
			issuer: claims.issuer,
			ip
		});
		backToSecurity(cookies, result.reason);
	}
	logEvent('info', 'oidc.linked', {
		userId,
		identityId: result.identityId,
		issuer: claims.issuer,
		ip
	});
	backToSecurity(cookies, 'linked');
}

// Step two: the provider sends the browser back here. The sealed cookie from
// step one is used once, whatever happens next. Codes and tokens are never
// logged.
export const GET: RequestHandler = async (event) => {
	const { url, cookies, getClientAddress, locals } = event;
	const ip = getClientAddress();
	const sealed = cookies.get(OIDC_CHALLENGE_COOKIE);
	cookies.delete(OIDC_CHALLENGE_COOKIE, { path: OIDC_CHALLENGE_COOKIE_PATH });

	// The same per-address budget as the password form.
	if (!rateLimit(`login:ip:${ip}`, LOGIN_IP_LIMIT, LOGIN_WINDOW_MS).allowed) {
		logEvent('warn', 'login.rate_limited', { via: 'oidc', ip });
		backToLogin('rate_limited');
	}

	const challenge = openOidcChallenge(sealed);
	if (!challenge) {
		logEvent('info', 'login.failed', { via: 'oidc', reason: 'no_challenge', ip });
		backToLogin('expired');
	}
	// Connecting a provider from the account page comes back through here too.
	// Re-confirming with the provider will have its own purpose; until it
	// exists, only a sign-in or a link is accepted.
	if (challenge.purpose === 'link') return await finishLink(event, challenge);
	if (!challengeIsFor(challenge, 'signin', null)) {
		logEvent('info', 'login.failed', { via: 'oidc', reason: 'wrong_purpose', ip });
		backToLogin('expired');
	}
	if (locals.user) redirect(303, '/');

	const config = await oidcConfiguration();
	if (!config) backToLogin('unavailable');

	let claims: OidcClaims;
	try {
		claims = await finishOidcFlow(config, challenge, oidcRedirectUri(publicOrigin(url)), url);
	} catch (err) {
		logEvent('info', 'login.failed', {
			via: 'oidc',
			reason: 'provider_response',
			ip,
			...oidcErrorFields(err)
		});
		backToLogin(
			err instanceof AuthorizationResponseError && err.error === 'access_denied'
				? 'cancelled'
				: 'failed'
		);
	}

	const result = await signInWithIdentity(db, claims.issuer, claims.subject);
	if (result.status === 'unknown') {
		logEvent('info', 'login.failed', { via: 'oidc', reason: 'unknown_identity', ip });
		backToLogin('unknown');
	}
	if (result.status !== 'ok') {
		logEvent('info', 'login.failed', { via: 'oidc', reason: result.status, ip });
		backToLogin(result.status === 'invalid' ? 'failed' : result.status);
	}
	redirect(303, await continueSignIn(db, result.user.id, event, 'oidc'));
};
