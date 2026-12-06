import { redirect, type Cookies } from '@sveltejs/kit';
import type { RequestEvent, RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { queueEmail } from '#lib/server/jobs';
import { logEvent } from '#lib/server/log';
import { notifyAdmins } from '#lib/server/notify';
import { publicOrigin } from '#lib/server/origin';
import { rateLimit } from '#lib/server/rate-limit';
import {
	REAUTH_GRANT_COOKIE,
	REAUTH_GRANT_COOKIE_OPTIONS,
	sealReauthGrant
} from '#lib/server/reauth';
import { signupMode } from '#lib/server/settings';
import { continueSignIn, LOGIN_IP_LIMIT, LOGIN_WINDOW_MS } from '#lib/server/sign-in';
import { signupAllowed, signupNotification, VERIFY_TTL_MINUTES } from '#lib/server/signup';
import { reserveToken } from '#lib/server/tokens';
import {
	challengeIsFor,
	finishOidcFlow,
	identityBelongsTo,
	OIDC_CHALLENGE_COOKIE,
	OIDC_CHALLENGE_COOKIE_PATH,
	OIDC_LINK_RESULT_COOKIE,
	OIDC_LINK_RESULT_COOKIE_OPTIONS,
	oidcConfiguration,
	oidcErrorFields,
	oidcRedirectUri,
	openOidcChallenge,
	linkIdentity,
	provisionIdentity,
	signedInDuringFlow,
	signInWithIdentity,
	type OidcChallenge,
	type OidcClaims,
	type OidcErrorCode,
	type OidcLinkCode,
	type OidcNoticeCode
} from '#lib/server/oidc';
import { AuthorizationResponseError } from 'openid-client';

function backToLogin(code: OidcErrorCode): never {
	redirect(303, `/login?oidc_error=${code}`);
}

function noticeOnLogin(code: OidcNoticeCode): never {
	redirect(303, `/login?oidc_notice=${code}`);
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
	const { cookies, getClientAddress, locals } = event;
	const ip = getClientAddress();
	const sealed = cookies.get(OIDC_CHALLENGE_COOKIE);
	cookies.delete(OIDC_CHALLENGE_COOKIE, { path: OIDC_CHALLENGE_COOKIE_PATH });

	const challenge = openOidcChallenge(sealed);

	// The same per-address budget as the password form. A connect or a
	// re-confirmation goes back to the account page it came from.
	if (!rateLimit(`login:ip:${ip}`, LOGIN_IP_LIMIT, LOGIN_WINDOW_MS).allowed) {
		logEvent('warn', 'login.rate_limited', { via: 'oidc', ip, purpose: challenge?.purpose });
		if (challenge?.purpose === 'link' && locals.user) backToSecurity(cookies, 'rate_limited');
		if (challenge?.purpose === 'reauth' && locals.user) {
			redirect(303, `${challenge.returnTo ?? '/account/security'}?reauth_error=rate_limited`);
		}
		backToLogin('rate_limited');
	}

	if (!challenge) {
		logEvent('info', 'login.failed', { via: 'oidc', reason: 'no_challenge', ip });
		backToLogin('expired');
	}
	if (challenge.purpose === 'reauth') return await reauth(event, challenge);
	// Connecting a provider from the account page comes back through here too.
	if (challenge.purpose === 'link') return await finishLink(event, challenge);
	if (!challengeIsFor(challenge, 'signin', null)) {
		logEvent('info', 'login.failed', { via: 'oidc', reason: 'wrong_purpose', ip });
		backToLogin('expired');
	}
	if (locals.user) redirect(303, '/');

	const claims = await finish(event, challenge, backToLogin);

	let result = await signInWithIdentity(db, claims.issuer, claims.subject);
	if (result.status === 'unknown') {
		await provision(event, claims);
		result = await signInWithIdentity(db, claims.issuer, claims.subject);
	}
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

// Trades the code for the provider's claims, or answers with `fail` (which
// redirects) when the provider's response does not check out.
async function finish(
	event: RequestEvent,
	challenge: OidcChallenge,
	fail: (code: 'failed' | 'cancelled' | 'unavailable') => never
): Promise<OidcClaims> {
	const { url } = event;
	const ip = event.getClientAddress();
	const config = await oidcConfiguration();
	if (!config) fail('unavailable');
	try {
		return await finishOidcFlow(config, challenge, oidcRedirectUri(publicOrigin(url)), url);
	} catch (err) {
		logEvent('info', 'login.failed', {
			via: 'oidc',
			reason: 'provider_response',
			ip,
			...oidcErrorFields(err)
		});
		fail(
			err instanceof AuthorizationResponseError && err.error === 'access_denied'
				? 'cancelled'
				: 'failed'
		);
	}
}

// An identity no account is connected to: a new account, if the signup mode
// takes one. Returns when there is now an account to sign in to (a
// confirmed, approved new one, or one a concurrent callback made first);
// every other outcome redirects.
async function provision(event: RequestEvent, claims: OidcClaims): Promise<void> {
	const ip = event.getClientAddress();
	const mode = await signupMode(db);
	const email = claims.email?.trim().toLowerCase() ?? '';
	// The sign-up form's limits, before anything is made or mailed. Closed
	// and invite-only modes refuse without counting.
	if (mode !== 'none' && mode !== 'invite' && !signupAllowed(ip, email)) {
		logEvent('warn', 'signup.rate_limited', { via: 'oidc', email });
		backToLogin('rate_limited');
	}
	const result = await provisionIdentity(db, claims, mode);
	if (result.status === 'exists') return;
	if (result.status === 'closed') {
		logEvent('info', 'login.failed', { via: 'oidc', reason: 'unknown_identity', ip });
		backToLogin('unknown');
	}
	if (result.status === 'invite_only' || result.status === 'no_email') {
		logEvent('info', 'login.failed', { via: 'oidc', reason: result.status, ip });
		backToLogin(result.status);
	}
	// An unconfirmed address gets the same notice whether or not it is new,
	// as the sign-up form does.
	const checkEmail = mode === 'approval' ? 'check_email_approval' : 'check_email';
	if (result.status === 'email_taken') {
		logEvent('info', 'signup.email_taken', { via: 'oidc', ip });
		// A provider that checked the address speaks for its owner, who could
		// learn the same from a password reset; anyone else learns nothing.
		if (claims.emailVerified) backToLogin('unknown');
		noticeOnLogin(checkEmail);
	}
	logEvent('info', 'signup.ok', { via: 'oidc', userId: result.userId });
	await notifyAdmins(db, 'account_pending', signupNotification({ ...result, invited: false }));
	if (!claims.emailVerified) {
		const tokenId = await reserveToken(db, result.userId, 'email_verify', VERIFY_TTL_MINUTES);
		await queueEmail({ tokenId, to: result.email, origin: publicOrigin(event.url) });
		noticeOnLogin(checkEmail);
	}
	if (!result.approved) noticeOnLogin('approval');
	// Confirmed and approved: sign in to it straight away.
}

// Re-confirming who is at the keyboard for a sensitive account action. The
// challenge names the account that asked; only that account, signed in now,
// with an identity connected to it and a sign-in at the provider during this
// round trip, gets the short grant the account actions accept in place of a
// password.
async function reauth(event: RequestEvent, challenge: OidcChallenge): Promise<never> {
	const { cookies, locals } = event;
	const ip = event.getClientAddress();
	const back = challenge.returnTo ?? '/account/security';
	const refuse = (code: 'failed' | 'cancelled' | 'unavailable' | 'stale' | 'expired'): never => {
		redirect(303, `${back}?reauth_error=${code}`);
	};
	const user = locals.user;
	if (!user || !locals.session) redirect(303, '/login');
	if (!challengeIsFor(challenge, 'reauth', user.id)) {
		logEvent('info', 'reauth.failed', { via: 'oidc', reason: 'wrong_account', ip });
		refuse('expired');
	}
	const claims = await finish(event, challenge, refuse);
	if (!(await identityBelongsTo(db, user.id, claims.issuer, claims.subject))) {
		logEvent('info', 'reauth.failed', { via: 'oidc', reason: 'other_identity', ip });
		refuse('failed');
	}
	if (!signedInDuringFlow(challenge, claims.authTime)) {
		logEvent('info', 'reauth.failed', { via: 'oidc', reason: 'stale', ip });
		refuse('stale');
	}
	const grant = sealReauthGrant(user.id, locals.session.id);
	cookies.set(REAUTH_GRANT_COOKIE, grant.value, REAUTH_GRANT_COOKIE_OPTIONS);
	logEvent('info', 'reauth.ok', { via: 'oidc', userId: user.id });
	redirect(303, `${back}?reauth=ok`);
}
