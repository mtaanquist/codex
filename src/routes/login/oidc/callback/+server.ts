import { redirect, type Cookies } from '@sveltejs/kit';
import type { RequestEvent, RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { errorFields, logEvent } from '#lib/server/log';
import { notifyAdmins } from '#lib/server/notify';
import { publicOrigin } from '#lib/server/origin';
import { rateLimit } from '#lib/server/rate-limit';
import {
	REAUTH_GRANT_COOKIE,
	REAUTH_GRANT_COOKIE_OPTIONS,
	REAUTH_RESULT_COOKIE,
	REAUTH_RESULT_COOKIE_OPTIONS,
	sealReauthGrant,
	type ReauthErrorCode
} from '#lib/server/reauth';
import { providerConnectedEmail } from '#lib/server/email';
import { queueEmail } from '#lib/server/jobs';
import { effectiveSmtp, signupMode } from '#lib/server/settings';
import { continueSignIn, LOGIN_IP_LIMIT, LOGIN_WINDOW_MS } from '#lib/server/sign-in';
import { signupAllowed, signupNotification } from '#lib/server/signup';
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
	linkByVerifiedEmail,
	linkConfirmFactor,
	linkIdentity,
	OIDC_PENDING_LINK_COOKIE,
	OIDC_PENDING_LINK_COOKIE_OPTIONS,
	OIDC_PENDING_LINK_PATH,
	providerEmail,
	sealPendingLink,
	oidcSettings,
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

// A re-confirmation goes back to the account page it was started from, with
// why it failed in a cookie the page reads once.
function backFromReauth(cookies: Cookies, back: string, code: ReauthErrorCode): never {
	cookies.set(REAUTH_RESULT_COOKIE, code, REAUTH_RESULT_COOKIE_OPTIONS);
	redirect(303, back);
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
	// The connect asked for a fresh sign-in (prompt=login, max_age=0). A
	// provider that skipped it may have handed over a session someone else left
	// open in this browser, so it does not count.
	const fresh = freshness(challenge, claims);
	if (fresh !== 'ok') {
		logEvent('info', 'oidc.link_failed', { reason: fresh, userId, issuer: claims.issuer, ip });
		backToSecurity(cookies, fresh);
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
			backFromReauth(cookies, challenge.returnTo ?? '/account/security', 'rate_limited');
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
	if (result.status === 'unknown' && (await linkByEmail(event, claims))) {
		result = await signInWithIdentity(db, claims.issuer, claims.subject);
	}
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
	const next = await continueSignIn(db, result.user.id, event, 'oidc', {
		identity: { issuer: claims.issuer, subject: claims.subject }
	});
	if (!next) {
		logEvent('info', 'login.failed', { via: 'oidc', reason: 'identity_removed', ip });
		backToLogin('failed');
	}
	redirect(303, next);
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

// With OIDC_LINK_BY_EMAIL on, an identity no account is connected to may be
// connected to the account with the same verified email. Linking is not a
// sign-up, so the signup mode does not apply. Returns whether to look the
// identity up again: when it was linked here, and when the link was refused
// as taken or already_linked, which a callback for the same identity at the
// same moment can cause. already_linked also covers an account that holds
// another identity from this provider; looking again then finds nothing, and
// the sign-in goes on as if the setting were off, as it does for every other
// refusal.
async function linkByEmail(event: RequestEvent, claims: OidcClaims): Promise<boolean> {
	const settings = oidcSettings();
	if (!settings?.linkByEmail) return false;
	const ip = event.getClientAddress();
	const result = await linkByVerifiedEmail(db, claims);
	if (result.status !== 'linked') {
		if ('userId' in result) {
			logEvent('info', 'oidc.email_link_skipped', {
				reason: result.reason,
				userId: result.userId,
				issuer: claims.issuer,
				ip
			});
			if (result.reason === 'admin' || result.reason === 'two_factor') {
				await askToConfirmLink(event, claims, result.userId);
			}
		}
		return result.reason === 'taken' || result.reason === 'already_linked';
	}
	logEvent('info', 'oidc.linked', {
		via: 'email',
		userId: result.userId,
		identityId: result.identityId,
		issuer: claims.issuer,
		ip
	});
	// Tell the account's owner, when mail is set up. A failure here is logged
	// as oidc.link_email_failed and never stops the sign-in.
	try {
		if (await effectiveSmtp(db)) {
			await queueEmail(providerConnectedEmail(result.email, settings.name));
		}
	} catch (err) {
		logEvent('error', 'oidc.link_email_failed', {
			userId: result.userId,
			...errorFields(err)
		});
	}
	return true;
}

// An account kept out of automatic linking (an admin, or two-factor on) is
// asked for its Codex two-factor code, or its password, before the identity
// is connected (see /login/oidc/link). Returns, so the sign-in goes on as if
// the setting were off, only for an account with neither to ask for.
async function askToConfirmLink(
	event: RequestEvent,
	claims: OidcClaims,
	userId: string
): Promise<void> {
	const factor = await linkConfirmFactor(db, userId);
	if (!factor) return;
	// linkByVerifiedEmail matched it, so the claim is a usable address.
	const email = providerEmail(claims.email)!;
	event.cookies.set(
		OIDC_PENDING_LINK_COOKIE,
		sealPendingLink({ userId, issuer: claims.issuer, subject: claims.subject, email, factor }),
		OIDC_PENDING_LINK_COOKIE_OPTIONS
	);
	logEvent('info', 'oidc.link_confirm_asked', {
		userId,
		factor,
		issuer: claims.issuer,
		ip: event.getClientAddress()
	});
	redirect(303, OIDC_PENDING_LINK_PATH);
}

// An identity no account is connected to: a new account, if the signup mode
// takes one. Returns when there is now an account to sign in to (a
// confirmed, approved new one, or one a concurrent callback made first);
// every other outcome redirects.
async function provision(event: RequestEvent, claims: OidcClaims): Promise<void> {
	const ip = event.getClientAddress();
	const mode = await signupMode(db);
	const email = claims.email?.trim().toLowerCase() ?? '';
	// The sign-up form's limits, before anything is made. Closed and
	// invite-only modes refuse without counting.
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
	if (
		result.status === 'invite_only' ||
		result.status === 'no_email' ||
		result.status === 'email_unverified'
	) {
		logEvent('info', 'login.failed', { via: 'oidc', reason: result.status, ip });
		backToLogin(result.status);
	}
	if (result.status === 'email_taken') {
		logEvent('info', 'signup.email_taken', { via: 'oidc', ip });
		// The provider checked the address, so it speaks for the inbox's owner,
		// who could learn the same from a password reset.
		backToLogin('unknown');
	}
	logEvent('info', 'signup.ok', { via: 'oidc', userId: result.userId });
	await notifyAdmins(db, 'account_pending', signupNotification({ ...result, invited: false }));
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
	const refuse = (code: ReauthErrorCode): never => backFromReauth(cookies, back, code);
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
	const fresh = freshness(challenge, claims);
	if (fresh !== 'ok') {
		logEvent('info', 'reauth.failed', { via: 'oidc', reason: fresh, ip });
		refuse(fresh);
	}
	const grant = sealReauthGrant(user.id, locals.session.id);
	cookies.set(REAUTH_GRANT_COOKIE, grant.value, REAUTH_GRANT_COOKIE_OPTIONS);
	logEvent('info', 'reauth.ok', { via: 'oidc', userId: user.id });
	redirect(303, back);
}

// Whether the provider says the person signed in during this round trip (see
// signedInDuringFlow). A provider that leaves auth_time out, which OpenID
// Connect requires when max_age is asked for, gets its own reason, since only
// whoever runs the instance or the provider can fix it.
function freshness(challenge: OidcChallenge, claims: OidcClaims): 'ok' | 'stale' | 'no_auth_time' {
	if (claims.authTime === null) return 'no_auth_time';
	return signedInDuringFlow(challenge, claims.authTime) ? 'ok' : 'stale';
}
