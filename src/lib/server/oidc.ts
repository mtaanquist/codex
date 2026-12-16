import * as client from 'openid-client';
import { decryptSecret, encryptSecret } from './crypto.ts';
import { isConfiguredIssuer } from './sign-in-methods.ts';
import { logEvent } from './log.ts';
import {
	checkIdTokenSignature,
	idTokenSignatureCheckOn,
	oidcErrorFields,
	warnUncheckableIdTokens
} from './oidc-jwks.ts';
import {
	type OidcSettings,
	oidcSettings,
	authorizationUrlAllowed,
	DISCOVERY_TIMEOUT_SECONDS,
	USERINFO_TIMEOUT_MS,
	DISCOVERY_RETRY_MS,
	LOGIN_PAGE_WAIT_MS
} from './oidc-settings.ts';
export {
	type OidcSettings,
	oidcSettings,
	envSwitch,
	authorizationUrlAllowed,
	USERINFO_TIMEOUT_MS
} from './oidc-settings.ts';

export {
	type ProviderJwtReason,
	ProviderJwtError,
	JWT_CLOCK_TOLERANCE_SECONDS,
	verifyProviderJwt,
	idTokenSignatureCheckOn,
	idTokenHint,
	oidcErrorFields
} from './oidc-jwks.ts';

export {
	type IdentitySignIn,
	signInWithIdentity,
	provisionedDisplayName,
	type ProvisionResult,
	provisionIdentity,
	identityBelongsTo,
	accountProvider,
	type LinkResult,
	hasIdentityFor,
	linkIdentity,
	type EmailLinkResult,
	linkByVerifiedEmail,
	OIDC_PENDING_LINK_COOKIE,
	OIDC_PENDING_LINK_PATH,
	OIDC_PENDING_LINK_TTL_MS,
	OIDC_LINK_ATTEMPT_LIMIT,
	OIDC_PENDING_LINK_COOKIE_OPTIONS,
	type LinkFactor,
	type PendingLink,
	linkConfirmFactor,
	startPendingLink,
	openPendingLink,
	pendingLinkLive,
	checkLinkAnswer,
	claimLinkAttempt,
	refundLinkAttempt,
	spendPendingLink,
	type ConfirmLinkResult,
	confirmPendingLink,
	providerEmail,
	listIdentities,
	identityProviderName,
	type UnlinkResult,
	unlinkIdentity
} from './oidc-identities.ts';

export {
	type OidcLinkCode,
	OIDC_LINK_RESULT_COOKIE,
	OIDC_LINK_RESULT_COOKIE_OPTIONS,
	takeOidcLinkResult,
	oidcLinkMessage,
	type OidcNoticeCode,
	oidcNoticeMessage,
	type OidcErrorCode,
	oidcErrorMessage
} from './oidc-messages.ts';

// Signing in through an outside OpenID Connect provider (Pocket ID, Authentik,
// Keycloak and the like). One provider, configured from the environment. The
// flow is the authorization code grant with PKCE, a state and a nonce, carried
// between the redirect out and the callback in a sealed cookie bound to what
// the flow is for. Accounts are found by the provider's (issuer, subject);
// only with OIDC_LINK_BY_EMAIL on does a verified email connect a new identity
// to an existing account (see linkByVerifiedEmail).

// ---------- Discovery, cached in process ----------

type DiscoveryState = {
	key: string;
	config?: client.Configuration;
	pending?: Promise<client.Configuration | null>;
	failedAt?: number;
};
let discovery: DiscoveryState | null = null;

export function resetOidcDiscovery(): void {
	discovery = null;
}

function discoveryKey(settings: OidcSettings): string {
	return `${settings.issuer.href}\n${settings.clientId}\n${settings.clientSecret ?? ''}`;
}

async function discover(settings: OidcSettings): Promise<client.Configuration> {
	// openid-client checks the ID token's signature only with
	// enableNonRepudiationChecks, which refuses tokens signed with the client
	// secret (HS256), so finishOidcFlow checks it with verifyProviderJwt
	// instead (unless OIDC_VERIFY_ID_TOKEN_SIGNATURE turns it off). The secret
	// goes in the client metadata as well so that check can read it from the
	// configuration; the token endpoint still gets it by HTTP Basic, as set
	// below.
	const execute = settings.issuer.protocol === 'http:' ? [client.allowInsecureRequests] : [];
	const config = await client.discovery(
		settings.issuer,
		settings.clientId,
		settings.clientSecret ?? undefined,
		settings.clientSecret ? client.ClientSecretBasic(settings.clientSecret) : client.None(),
		{ timeout: DISCOVERY_TIMEOUT_SECONDS, execute }
	);
	// openid-client takes a fetch per configuration, not per call, so this one
	// shortens the userinfo request alone and leaves every other request on
	// the five seconds above.
	config[client.customFetch] = userinfoTimeoutFetch(config.serverMetadata().userinfo_endpoint);
	warnUncheckableIdTokens(settings, config);
	return config;
}

// A fetch that gives up on a request to the userinfo endpoint after
// USERINFO_TIMEOUT_MS, on top of whatever signal the request already has.
export function userinfoTimeoutFetch(
	userinfoEndpoint: string | undefined,
	// The same fetch openid-client would use; its body types are narrower than
	// the DOM's but always ones fetch takes.
	base: client.CustomFetch = (url, options) => fetch(url, options as RequestInit),
	timeoutMs = USERINFO_TIMEOUT_MS
): client.CustomFetch {
	const target = userinfoEndpoint ? new URL(userinfoEndpoint).href : null;
	return (url, options) => {
		if (target === null || new URL(url).href !== target) return base(url, options);
		const timeout = AbortSignal.timeout(timeoutMs);
		const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
		return base(url, { ...options, signal });
	};
}

// The provider's configuration, discovered once and kept. Null when OIDC is
// not set up or discovery failed recently; a failure is logged and retried
// after a pause rather than remembered for good.
export async function oidcConfiguration(
	settings: OidcSettings | null = oidcSettings()
): Promise<client.Configuration | null> {
	if (!settings) return null;
	const key = discoveryKey(settings);
	if (discovery?.key !== key) discovery = { key };
	const state = discovery;
	if (state.config) return state.config;
	if (state.failedAt !== undefined && Date.now() - state.failedAt < DISCOVERY_RETRY_MS) return null;
	state.pending ??= discover(settings)
		.then((config) => {
			state.config = config;
			state.failedAt = undefined;
			return config;
		})
		.catch((err: unknown) => {
			state.failedAt = Date.now();
			logEvent('warn', 'oidc.discovery_failed', {
				issuer: settings.issuer.href,
				...oidcErrorFields(err)
			});
			return null;
		})
		.finally(() => {
			state.pending = undefined;
		});
	return await state.pending;
}

// What the login page needs to offer the provider button, or null to hide it.
// A slow first discovery does not hold the page up: it carries on in the
// background and the button shows on a later view. Once a discovery has
// failed, the retry always runs in the background, so a provider that is down
// never slows the page.
export async function oidcLoginOption(
	waitMs = LOGIN_PAGE_WAIT_MS
): Promise<{ name: string } | null> {
	const settings = oidcSettings();
	if (!settings) return null;
	if (discovery?.key === discoveryKey(settings) && !discovery.config && discovery.failedAt) {
		void oidcConfiguration(settings);
		return null;
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	const config = await Promise.race([
		oidcConfiguration(settings),
		new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), waitMs);
		})
	]);
	clearTimeout(timer);
	return config ? { name: settings.name } : null;
}

// The callback address registered with the provider.
export function oidcRedirectUri(origin: string): string {
	return new URL('/login/oidc/callback', origin).href;
}

// Where the provider sends the browser after signing out there; registered
// with the provider as a post-logout redirect address.
function oidcPostLogoutRedirectUri(origin: string): string {
	return new URL('/login', origin).href;
}

// ---------- Signing out at the provider ----------

// OpenID Connect RP-Initiated Logout 1.0: the provider's end_session_endpoint
// with client_id and post_logout_redirect_uri, for a Codex sign-out that
// should end the provider session too. Null, so the sign-out ends at Codex,
// when OIDC_PROVIDER_LOGOUT is off, the session did not sign in through the
// configured provider (sessionIssuer), discovery is not available, or the
// provider has no end_session_endpoint. No id_token_hint: Codex does not keep
// ID tokens, so some providers ask the person to confirm the sign-out.
export async function providerLogoutUrl(
	sessionIssuer: string | null,
	origin: string,
	settings: OidcSettings | null = oidcSettings()
): Promise<URL | null> {
	if (!settings?.providerLogout || !sessionIssuer) return null;
	if (!isConfiguredIssuer(sessionIssuer, settings)) return null;
	const config = await oidcConfiguration(settings);
	if (!config || config.serverMetadata().issuer !== sessionIssuer) return null;
	if (!config.serverMetadata().end_session_endpoint) return null;
	let url: URL;
	try {
		url = client.buildEndSessionUrl(config, {
			post_logout_redirect_uri: oidcPostLogoutRedirectUri(origin)
		});
	} catch (err) {
		logEvent('warn', 'oidc.logout_url_failed', oidcErrorFields(err));
		return null;
	}
	return authorizationUrlAllowed(url) ? url : null;
}

// ---------- The challenge cookie ----------

export const OIDC_CHALLENGE_COOKIE = 'oidc_challenge';
// Only the callback needs to see it.
export const OIDC_CHALLENGE_COOKIE_PATH = '/login/oidc';
// How long a challenge lives; a re-confirmation's sign-in must happen inside it.
export const OIDC_CHALLENGE_TTL_MS = 10 * 60 * 1000;
const CHALLENGE_TTL_MS = OIDC_CHALLENGE_TTL_MS;
const CHALLENGE_KIND = 'oidc-challenge';

// What a provider round trip is for. 'signin' belongs to no one yet; the
// others act on the signed-in account, so they carry its id and the callback
// refuses them for any other account.
export type OidcPurpose = 'signin' | 'link' | 'reauth';

export type OidcChallenge = {
	purpose: OidcPurpose;
	userId: string | null;
	state: string;
	nonce: string;
	codeVerifier: string;
	expiresAt: number;
	// Where a re-confirmation goes back to: an account page (see
	// accountReturnPath).
	returnTo?: string;
};

// The account page a re-confirmation returns to, or null for anything else.
export function accountReturnPath(value: unknown): string | null {
	return typeof value === 'string' && /^\/account(\/[a-z]+)?$/.test(value) ? value : null;
}

const PURPOSES: ReadonlySet<string> = new Set(['signin', 'link', 'reauth']);

// Sealed rather than only signed: AES-GCM keyed by APP_SECRET gives the same
// tamper check and also keeps the PKCE verifier out of view.
export function sealOidcChallenge(challenge: OidcChallenge): string {
	return encryptSecret(JSON.stringify({ k: CHALLENGE_KIND, ...challenge }));
}

// The challenge in a cookie, or null when it is missing, tampered with,
// malformed, or past its ten minutes.
export function openOidcChallenge(
	sealed: string | undefined,
	now = Date.now()
): OidcChallenge | null {
	if (!sealed) return null;
	let value: unknown;
	try {
		value = JSON.parse(decryptSecret(sealed));
	} catch {
		return null;
	}
	if (typeof value !== 'object' || value === null) return null;
	const v = value as Record<string, unknown>;
	if (v.k !== CHALLENGE_KIND) return null;
	if (typeof v.purpose !== 'string' || !PURPOSES.has(v.purpose)) return null;
	if (v.userId !== null && typeof v.userId !== 'string') return null;
	if (typeof v.state !== 'string' || !v.state) return null;
	if (typeof v.nonce !== 'string' || !v.nonce) return null;
	if (typeof v.codeVerifier !== 'string' || !v.codeVerifier) return null;
	if (typeof v.expiresAt !== 'number' || !(now <= v.expiresAt)) return null;
	const returnTo = accountReturnPath(v.returnTo);
	return {
		purpose: v.purpose as OidcPurpose,
		userId: v.userId as string | null,
		state: v.state,
		nonce: v.nonce,
		codeVerifier: v.codeVerifier,
		expiresAt: v.expiresAt,
		...(returnTo ? { returnTo } : {})
	};
}

// Whether a challenge was issued for this purpose and this account (null for
// a sign-in, which has none yet).
export function challengeIsFor(
	challenge: OidcChallenge,
	purpose: OidcPurpose,
	userId: string | null
): boolean {
	return challenge.purpose === purpose && challenge.userId === userId;
}

// ---------- The round trip ----------

export const OIDC_COOKIE_OPTIONS = {
	path: OIDC_CHALLENGE_COOKIE_PATH,
	httpOnly: true,
	// Lax, not strict: the provider's redirect back is a cross-site navigation.
	sameSite: 'lax',
	maxAge: CHALLENGE_TTL_MS / 1000
} as const;

// Where to send the browser, and the sealed cookie that the callback will
// need. Extra authorization parameters (prompt, max_age) are for a flow that
// asks the provider for a fresh sign-in.
export async function startOidcFlow(
	config: client.Configuration,
	options: {
		purpose: OidcPurpose;
		userId: string | null;
		redirectUri: string;
		extraParameters?: Record<string, string>;
		returnTo?: string;
	},
	now = Date.now()
): Promise<{ url: URL; cookie: string }> {
	if ((options.purpose === 'signin') !== (options.userId === null)) {
		throw new Error('A sign-in has no account yet; any other purpose needs one.');
	}
	const codeVerifier = client.randomPKCECodeVerifier();
	const challenge: OidcChallenge = {
		purpose: options.purpose,
		userId: options.userId,
		state: client.randomState(),
		nonce: client.randomNonce(),
		codeVerifier,
		expiresAt: now + CHALLENGE_TTL_MS,
		...(options.returnTo ? { returnTo: options.returnTo } : {})
	};
	const url = client.buildAuthorizationUrl(config, {
		...options.extraParameters,
		redirect_uri: options.redirectUri,
		scope: 'openid email profile',
		code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
		code_challenge_method: 'S256',
		state: challenge.state,
		nonce: challenge.nonce
	});
	return { url, cookie: sealOidcChallenge(challenge) };
}

export type OidcClaims = {
	issuer: string;
	subject: string;
	email: string | null;
	emailVerified: boolean;
	name: string | null;
	preferredUsername: string | null;
	// When the person last signed in at the provider (seconds since the epoch),
	// if it said.
	authTime: number | null;
};

// Checks the provider's answer and trades the code for tokens: state, the RFC
// 9207 iss parameter when sent, the PKCE verifier, and the ID token's issuer,
// audience, expiry, nonce and signature. Throws when any of it fails.
// The tokens themselves are dropped; only the identity claims come back.
export async function finishOidcFlow(
	config: client.Configuration,
	challenge: OidcChallenge,
	redirectUri: string,
	callbackUrl: URL
): Promise<OidcClaims> {
	// The registered redirect URI with the parameters the provider sent, so the
	// token request names the same address even behind a proxy.
	const currentUrl = new URL(redirectUri);
	currentUrl.search = callbackUrl.search;
	const tokens = await client.authorizationCodeGrant(config, currentUrl, {
		pkceCodeVerifier: challenge.codeVerifier,
		expectedState: challenge.state,
		expectedNonce: challenge.nonce,
		idTokenExpected: true
	});
	const claims = tokens.claims();
	if (!claims || !tokens.id_token) throw new Error('The provider returned no ID token.');
	if (idTokenSignatureCheckOn()) await checkIdTokenSignature(config, tokens.id_token);
	const text = (value: unknown) =>
		typeof value === 'string' && value.trim() ? value.trim() : null;
	let email = text(claims.email);
	let emailVerified = claims.email_verified === true;
	// Some providers put the email only in userinfo. Asked only when the ID
	// token has none, and only answers about the same subject count.
	if (!email && config.serverMetadata().userinfo_endpoint) {
		const info = await userInfo(config, tokens.access_token, claims.sub);
		if (info) {
			email = text(info.email);
			emailVerified = email !== null && info.email_verified === true;
		}
	}
	return {
		issuer: claims.iss,
		subject: claims.sub,
		email,
		emailVerified,
		name: text(claims.name),
		preferredUsername: text(claims.preferred_username),
		authTime: typeof claims.auth_time === 'number' ? claims.auth_time : null
	};
}

// The userinfo answer for this subject, or null when the request fails or
// names someone else. A failure is logged and treated as no email rather than
// failing the sign-in, which an existing account does not need an email for.
async function userInfo(
	config: client.Configuration,
	accessToken: string,
	subject: string
): Promise<client.UserInfoResponse | null> {
	try {
		// fetchUserInfo refuses a different sub; checked here as well so that
		// rule never rests on one place.
		const info = await client.fetchUserInfo(config, accessToken, subject);
		return info.sub === subject ? info : null;
	} catch (err) {
		logEvent('warn', 'oidc.userinfo_failed', oidcErrorFields(err));
		return null;
	}
}

// Clock difference allowed between Codex and the provider.
const AUTH_TIME_SKEW_SECONDS = 60;

// Whether the provider says the person signed in during this round trip, not
// earlier: a re-confirmation asks for a fresh sign-in (prompt=login,
// max_age=0), and a provider that skips it must not count.
export function signedInDuringFlow(challenge: OidcChallenge, authTime: number | null): boolean {
	if (authTime === null) return false;
	const startedAt = (challenge.expiresAt - OIDC_CHALLENGE_TTL_MS) / 1000;
	return authTime >= startedAt - AUTH_TIME_SKEW_SECONDS;
}

export { isConfiguredIssuer };
