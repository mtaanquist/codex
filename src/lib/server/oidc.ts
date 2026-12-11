import { and, desc, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import {
	createLocalJWKSet,
	createRemoteJWKSet,
	customFetch as joseCustomFetch,
	decodeProtectedHeader,
	errors as joseErrors,
	jwtVerify,
	type JWTPayload,
	type JWTVerifyGetKey,
	type JWTVerifyOptions
} from 'jose';
import * as client from 'openid-client';
import { endOtherAccess } from './account.ts';
import { gateAccount, type CredentialResult, type Database } from './auth.ts';
import { decryptSecret, encryptSecret } from './crypto.ts';
import { isUniqueViolation } from './db-errors.ts';
import { authTokens, userIdentities, users } from './db/schema.ts';
import { identityRemoval, isConfiguredIssuer, lockSignInMethods } from './sign-in-methods.ts';
import { logEvent } from './log.ts';
import { rateLimit } from './rate-limit.ts';
import { DUMMY_HASH, verifyPassword } from './password.ts';
import { ACCOUNT_GATE_MESSAGES } from './sign-in.ts';
import { EMAIL_RE } from './signup.ts';
import { hashToken, issueToken, revokeTokens } from './tokens.ts';
import {
	checkSignInCode,
	isTotpEnabled,
	isTotpLocked,
	TOTP_CODE_LIMIT,
	TOTP_CODE_WINDOW_MS
} from './two-factor.ts';
import { MAX_DISPLAY_NAME } from './validation.ts';
import type { SignupMode } from '../signup-mode.ts';

// Signing in through an outside OpenID Connect provider (Pocket ID, Authentik,
// Keycloak and the like). One provider, configured from the environment. The
// flow is the authorization code grant with PKCE, a state and a nonce, carried
// between the redirect out and the callback in a sealed cookie bound to what
// the flow is for. Accounts are found by the provider's (issuer, subject);
// only with OIDC_LINK_BY_EMAIL on does a verified email connect a new identity
// to an existing account (see linkByVerifiedEmail).

export type OidcSettings = {
	issuer: URL;
	clientId: string;
	// Unset means a public client, which relies on PKCE alone.
	clientSecret: string | null;
	// The button label: "Sign in with <name>".
	name: string;
	// OIDC_LINK_BY_EMAIL: connect a new identity to the account with the same
	// verified email (see linkByVerifiedEmail).
	linkByEmail: boolean;
	// OIDC_PROVIDER_LOGOUT: signing out of Codex also signs out at the
	// provider, for sessions that signed in through it (see providerLogoutUrl).
	providerLogout: boolean;
};

// The provider settings, or null when OIDC is not set up. A half-set or
// malformed configuration logs once and reads as not set up, so the login page
// keeps working. The round trip's cookie is sealed with APP_SECRET (see
// crypto.ts), so without it OIDC is off too.
export function oidcSettings(env: NodeJS.ProcessEnv = process.env): OidcSettings | null {
	const issuerText = env.OIDC_ISSUER?.trim();
	const clientId = env.OIDC_CLIENT_ID?.trim();
	if (!issuerText && !clientId) return null;
	let issuer: URL | null = null;
	try {
		if (issuerText) issuer = new URL(issuerText);
	} catch {
		issuer = null;
	}
	if (!issuer || !clientId || !issuerAllowed(issuer)) {
		warnOnce('oidc.config_invalid', {
			reason: !issuer ? 'issuer' : !clientId ? 'client_id' : 'issuer_not_https'
		});
		return null;
	}
	if (!env.APP_SECRET) {
		warnOnce('oidc.config_invalid', { reason: 'app_secret' });
		return null;
	}
	return {
		issuer,
		clientId,
		clientSecret: env.OIDC_CLIENT_SECRET?.trim() || null,
		name: env.OIDC_NAME?.trim() || issuer.host,
		linkByEmail: switchFromEnv(env, 'OIDC_LINK_BY_EMAIL', false),
		providerLogout: switchFromEnv(env, 'OIDC_PROVIDER_LOGOUT', false)
	};
}

// How the OIDC on/off variables are read: true, yes, on or 1 is on, and
// false, no, off or 0 is off, in any case. Null for anything else (unset, or
// a typo), which each caller turns into its safe default: OIDC_LINK_BY_EMAIL
// and OIDC_PROVIDER_LOGOUT stay off and OIDC_VERIFY_ID_TOKEN_SIGNATURE stays
// on.
export function envSwitch(value: string | undefined): boolean | null {
	const word = value?.trim().toLowerCase();
	if (word === 'true' || word === 'yes' || word === 'on' || word === '1') return true;
	if (word === 'false' || word === 'no' || word === 'off' || word === '0') return false;
	return null;
}

// One OIDC switch from the environment, or fallback when it is unset or not
// an on or off word. A set value that is not one is logged once, so a typo
// that leaves the default in place does not go unnoticed.
function switchFromEnv(
	env: NodeJS.ProcessEnv,
	name: 'OIDC_LINK_BY_EMAIL' | 'OIDC_PROVIDER_LOGOUT' | 'OIDC_VERIFY_ID_TOKEN_SIGNATURE',
	fallback: boolean
): boolean {
	const value = env[name];
	const on = envSwitch(value);
	if (on !== null) return on;
	if (value?.trim()) {
		warnOnce('oidc.config_switch_unrecognised', {
			variable: name,
			value,
			using: fallback ? 'on' : 'off',
			hint: `Set ${name} to true, yes, on or 1 to turn it on, or false, no, off or 0 to turn it off.`
		});
	}
	return fallback;
}

// HTTPS only, except a provider on this machine, for trying it out locally.
function issuerAllowed(issuer: URL): boolean {
	if (issuer.protocol === 'https:') return true;
	return issuer.protocol === 'http:' && isLoopback(issuer.hostname);
}

// Whether the authorization address the provider's discovery gave is one a
// page may send the browser to: the same rule as the issuer, so never a
// javascript: or other non-web link.
export function authorizationUrlAllowed(url: URL): boolean {
	return issuerAllowed(url);
}

function isLoopback(hostname: string): boolean {
	return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

const warned = new Set<string>();
function warnOnce(event: string, fields: Record<string, unknown>) {
	const key = `${event}:${JSON.stringify(fields)}`;
	if (warned.has(key)) return;
	warned.add(key);
	logEvent('warn', event, fields);
}

// ---------- Discovery, cached in process ----------

const DISCOVERY_TIMEOUT_SECONDS = 5;
// The userinfo request is only a fallback for a missing email, and a sign-in
// goes on without its answer, so it waits less than the other requests.
export const USERINFO_TIMEOUT_MS = 2000;
// After a failed discovery, the button stays hidden this long before the next
// try, so a provider that is down is not asked again on every page view.
const DISCOVERY_RETRY_MS = 60 * 1000;
// The login page waits at most this long for a first discovery.
const LOGIN_PAGE_WAIT_MS = 2000;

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

// Error fields that are safe to log. A library error's cause can hold the
// callback's parameters (the authorization code among them) or a response
// body, so only the name, code and message are kept.
export function oidcErrorFields(err: unknown): Record<string, string> {
	if (err instanceof ProviderJwtError) {
		return {
			name: err.name,
			code: err.reason,
			message: err.message,
			...(err.hint ? { hint: err.hint } : {})
		};
	}
	if (err instanceof client.AuthorizationResponseError) {
		return { name: err.name, error: err.error };
	}
	// The token endpoint's refusal; its description tells an operator what to
	// fix (a wrong secret, an unregistered callback address).
	if (err instanceof client.ResponseBodyError) {
		return {
			name: err.name,
			error: err.error,
			...(err.error_description ? { description: err.error_description } : {})
		};
	}
	if (err instanceof Error) {
		const code = (err as { code?: unknown }).code;
		return {
			name: err.name,
			message: err.message,
			...(typeof code === 'string' ? { code } : {})
		};
	}
	return { name: 'unknown' };
}

// The callback address registered with the provider.
export function oidcRedirectUri(origin: string): string {
	return new URL('/login/oidc/callback', origin).href;
}

// Where the provider sends the browser after signing out there; registered
// with the provider as a post-logout redirect address.
export function oidcPostLogoutRedirectUri(origin: string): string {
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

// ---------- Tokens the provider signs ----------

// Why a token from the provider was refused, as logged.
export type ProviderJwtReason =
	'bad_signature' | 'jwks_unavailable' | 'unusable_key' | 'alg_not_allowed' | 'invalid_claims';

export class ProviderJwtError extends Error {
	override name = 'ProviderJwtError';
	// The token's alg header, cut short, when it was read.
	readonly alg?: string;
	// What an operator can do about it, set by the caller that knows what the
	// token was for (see checkIdTokenSignature).
	hint?: string;
	// A listed key failed while verifying: the provider may have fixed it under
	// the same key id, so the list is worth reading again once.
	readonly keyMayBeStale: boolean;
	constructor(
		readonly reason: ProviderJwtReason,
		message: string,
		options?: ErrorOptions & { alg?: string; keyMayBeStale?: boolean }
	) {
		super(message, options);
		this.alg = options?.alg;
		this.keyMayBeStale = options?.keyMayBeStale ?? false;
	}
}

const HMAC_ALGS: ReadonlySet<string> = new Set(['HS256', 'HS384', 'HS512']);
const PUBLIC_KEY_ALGS: ReadonlySet<string> = new Set([
	...['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512'],
	...['ES256', 'ES384', 'ES512', 'EdDSA', 'Ed25519']
]);
// The same allowance for clock drift that openid-client gives the ID token.
export const JWT_CLOCK_TOLERANCE_SECONDS = 30;

// The algorithms the provider says it signs ID tokens with; RS256 when it
// lists none, as OpenID Connect says.
function providerSigningAlgs(config: client.Configuration): readonly string[] {
	const listed: unknown = config.serverMetadata().id_token_signing_alg_values_supported;
	const algs = Array.isArray(listed)
		? listed.filter((alg): alg is string => typeof alg === 'string')
		: [];
	return algs.length ? algs : ['RS256'];
}

// The key list may be plain http only for a provider that is itself on plain
// http on this machine.
function jwksUrlAllowed(url: URL, issuer: string): boolean {
	if (url.protocol === 'https:') return true;
	if (url.protocol !== 'http:' || !isLoopback(url.hostname)) return false;
	const from = URL.canParse(issuer) ? new URL(issuer) : null;
	return from?.protocol === 'http:' && isLoopback(from.hostname);
}

type KeySet = {
	remote: ReturnType<typeof createRemoteJWKSet>;
	// The remote set, with a failure to read the list turned into
	// jwks_unavailable, and no fetch at all for a while after one failed (see
	// getKey in keySet).
	getKey: JWTVerifyGetKey;
	// When asking for the list last failed.
	failedAt?: number;
	// The keys from the last fetch that worked, and when it was.
	lastGood?: { at: number; keys: ReturnType<typeof createLocalJWKSet> };
};

// One cached key list per discovered configuration. jose keeps the keys for
// ten minutes and fetches them again sooner when a token names a key id it
// does not have (at most every thirty seconds).
const keySets = new WeakMap<client.Configuration, KeySet>();

// After the key list fails to load, it is not asked for again for this long:
// jose keeps no record of a failure, and the logout endpoint takes requests
// from anyone, so without this each request would wait on the provider.
export const JWKS_FAILURE_COOLDOWN_MS = 30 * 1000;
// While the list cannot be read, the keys from the last fetch that worked are
// still used for this long after that fetch, so a short outage at the
// provider does not refuse every sign-in. jose stops using them after ten
// minutes.
export const JWKS_GRACE_MS = 60 * 60 * 1000;

function unavailable(err: unknown): ProviderJwtError {
	const detail = err instanceof Error ? err.message : String(err);
	return new ProviderJwtError(
		'jwks_unavailable',
		`The provider's key list could not be read: ${detail}`,
		{ cause: err }
	);
}

// Any way reading the key list can fail: no answer, a status other than 200,
// or a body that is not a key list. jose hands one read's error to every call
// waiting on that read, so a call tells a failed read from a key it cannot
// use by the error alone, whatever other calls are doing meanwhile.
class KeyListError extends Error {
	override name = 'KeyListError';
}

// The fetch jose reads the list with. It checks what jose would check of the
// answer, so that every failure comes out as a KeyListError.
async function fetchKeyList(url: string, options: RequestInit): Promise<Response> {
	let body: string;
	try {
		const response = await fetch(url, options);
		if (response.status !== 200) {
			throw new Error(`Expected 200 OK from the key list, got ${response.status}`);
		}
		body = await response.text();
		createLocalJWKSet(JSON.parse(body));
	} catch (err) {
		throw new KeyListError(err instanceof Error ? err.message : String(err), { cause: err });
	}
	return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
}

function isKeyListError(err: unknown): boolean {
	return err instanceof KeyListError || err instanceof joseErrors.JWKSTimeout;
}

// A failure to use a key from a list that was read. No key or several keys
// that fit are about the token and go on as they are; anything else (a
// private key, a key type jose does not take, a malformed key) is
// unusable_key.
function keyError(err: unknown): unknown {
	if (
		err instanceof joseErrors.JWKSNoMatchingKey ||
		err instanceof joseErrors.JWKSMultipleMatchingKeys
	) {
		return err;
	}
	const detail = err instanceof Error ? err.message : String(err);
	return new ProviderJwtError(
		'unusable_key',
		`A key in the provider's key list cannot be used: ${detail}`,
		{ cause: err }
	);
}

function failedRecently(set: KeySet, now = Date.now()): boolean {
	return set.failedAt !== undefined && now - set.failedAt < JWKS_FAILURE_COOLDOWN_MS;
}

// Records a fetch of the list that worked.
function fetchedNow(set: KeySet): void {
	const listed = set.remote.jwks();
	if (listed) set.lastGood = { at: Date.now(), keys: createLocalJWKSet(listed) };
	set.failedAt = undefined;
}

// The keys from the last fetch that worked, while inside the grace period;
// else the error.
async function lastGoodKey(
	set: KeySet,
	header: Parameters<JWTVerifyGetKey>[0],
	token: Parameters<JWTVerifyGetKey>[1],
	err: unknown
) {
	const good = set.lastGood;
	if (!good || Date.now() - good.at >= JWKS_GRACE_MS) throw unavailable(err);
	try {
		return await good.keys(header, token);
	} catch (keyErr) {
		throw keyError(keyErr);
	}
}

// The key list the discovery document names, or null when it names none or
// one Codex will not fetch.
function keyListUrl(config: client.Configuration): URL | null {
	const metadata = config.serverMetadata();
	const uri = metadata.jwks_uri;
	const url = uri && URL.canParse(uri) ? new URL(uri) : null;
	return url && jwksUrlAllowed(url, metadata.issuer) ? url : null;
}

function keySet(config: client.Configuration): KeySet {
	const cached = keySets.get(config);
	if (cached) return cached;
	const url = keyListUrl(config);
	if (!url) {
		throw new ProviderJwtError('jwks_unavailable', 'The provider names no usable key list.');
	}
	const set = {} as KeySet;
	set.remote = createRemoteJWKSet(url, {
		timeoutDuration: DISCOVERY_TIMEOUT_SECONDS * 1000,
		[joseCustomFetch]: fetchKeyList
	});
	const remote = set.remote;
	set.getKey = async (header, token) => {
		// Unless jose fetched moments ago (and so will not fetch now), a recent
		// failure means the last good keys or nothing.
		if (failedRecently(set) && !remote.coolingDown) {
			return await lastGoodKey(set, header, token, new Error('it failed moments ago'));
		}
		// jose is cooling down only just after a fetch that worked, so a change
		// from not cooling down to cooling down means a fetch worked meanwhile.
		const coolingBefore = remote.coolingDown;
		const fetched = () => !coolingBefore && remote.coolingDown;
		try {
			const key = await remote(header, token);
			if (fetched()) fetchedNow(set);
			return key;
		} catch (err) {
			if (fetched()) fetchedNow(set);
			if (!isKeyListError(err)) throw keyError(err);
			set.failedAt = Date.now();
			return await lastGoodKey(set, header, token, err);
		}
	};
	keySets.set(config, set);
	return set;
}

// jose checks claims only after the signature holds, so a claims error means
// the key was the right one.
function isClaimsError(err: unknown): boolean {
	return err instanceof joseErrors.JWTClaimValidationFailed || err instanceof joseErrors.JWTExpired;
}

function isKeyCheckError(err: unknown, alg: string): boolean {
	return err instanceof TypeError && PUBLIC_KEY_ALGS.has(alg);
}

// jose checks a listed key against the algorithm (an RSA key under 2048 bits,
// an EC key on the wrong curve) only while verifying, and throws a TypeError:
// the key cannot be used, not a bad signature.
function asProviderJwtError(err: unknown, alg: string): ProviderJwtError {
	if (err instanceof ProviderJwtError) return err;
	const message = err instanceof Error ? err.message : String(err);
	if (isKeyCheckError(err, alg)) {
		return new ProviderJwtError('unusable_key', message, { cause: err, alg, keyMayBeStale: true });
	}
	const reason = isClaimsError(err) ? 'invalid_claims' : 'bad_signature';
	return new ProviderJwtError(reason, message, { cause: err, alg });
}

// Tries each key in turn and returns the payload for the first whose
// signature holds. A key that fails for any other reason (a wrong signature,
// an RSA key too short to use) is skipped; when every key failed its key
// check, the error is unusable_key.
async function verifyWithAny(
	token: string,
	keys: AsyncIterable<CryptoKey> | Iterable<CryptoKey>,
	options: JWTVerifyOptions,
	alg: string
): Promise<JWTPayload> {
	let keyCheckError: unknown = null;
	let onlyKeyCheckErrors = true;
	for await (const key of keys) {
		try {
			return (await jwtVerify(token, key, options)).payload;
		} catch (err) {
			if (isClaimsError(err)) throw asProviderJwtError(err, alg);
			if (isKeyCheckError(err, alg)) keyCheckError = err;
			else onlyKeyCheckErrors = false;
		}
	}
	// No key could be used at all: not a signature that fails to match.
	if (keyCheckError && onlyKeyCheckErrors) throw asProviderJwtError(keyCheckError, alg);
	throw new ProviderJwtError('bad_signature', 'No key in the list matches the signature.', {
		alg
	});
}

// The keys in the cached list that carry no key id, for a token that names
// one the list does not have.
async function keysWithoutKid(set: KeySet, alg: string): Promise<CryptoKey[]> {
	const listed = set.remote.jwks();
	if (!listed) return [];
	const bare = createLocalJWKSet({ keys: listed.keys.filter((jwk) => jwk.kid === undefined) });
	try {
		return [(await bare({ alg })) as CryptoKey];
	} catch (err) {
		if (!(err instanceof joseErrors.JWKSMultipleMatchingKeys)) return [];
		const keys: CryptoKey[] = [];
		for await (const key of err) keys.push(key as CryptoKey);
		return keys;
	}
}

async function verifyWithKeySet(
	token: string,
	set: KeySet,
	options: JWTVerifyOptions,
	alg: string,
	kid: unknown
): Promise<JWTPayload> {
	try {
		return (await jwtVerify(token, set.getKey, options)).payload;
	} catch (err) {
		// A token with no key id and several keys that fit: try each.
		if (err instanceof joseErrors.JWKSMultipleMatchingKeys) {
			return await verifyWithAny(token, err as AsyncIterable<CryptoKey>, options, alg);
		}
		// A token that names a key id the list does not have may still be
		// signed by a key listed without one.
		if (err instanceof joseErrors.JWKSNoMatchingKey && typeof kid === 'string') {
			const keys = await keysWithoutKid(set, alg);
			if (keys.length) return await verifyWithAny(token, keys, options, alg);
		}
		throw asProviderJwtError(err, alg);
	}
}

// Checks the signature of a JWT the provider issued (an ID token, or a logout
// token) and returns its payload. Public-key algorithms are checked against
// the provider's published key list, HS256/384/512 against the client secret.
// Only algorithms the provider lists in id_token_signing_alg_values_supported
// are taken (RS256 when it lists none), and never `none`. `claims` passes
// further checks to jose (issuer, audience, typ and the like); exp and nbf are
// always checked when present. Throws a ProviderJwtError naming the reason.
export async function verifyProviderJwt(
	config: client.Configuration,
	token: string,
	options: { algorithms?: readonly string[]; claims?: JWTVerifyOptions } = {}
): Promise<JWTPayload> {
	let header: ReturnType<typeof decodeProtectedHeader>;
	try {
		header = decodeProtectedHeader(token);
	} catch (err) {
		throw new ProviderJwtError('bad_signature', 'The token is not a signed JWT.', { cause: err });
	}
	const alg = typeof header.alg === 'string' ? header.alg.slice(0, 32) : '';
	const allowed = options.algorithms ?? providerSigningAlgs(config);
	if (
		alg !== header.alg ||
		!allowed.includes(alg) ||
		!(HMAC_ALGS.has(alg) || PUBLIC_KEY_ALGS.has(alg))
	) {
		throw new ProviderJwtError(
			'alg_not_allowed',
			`The token is signed with ${JSON.stringify(alg)}, which the provider does not list.`,
			{ alg }
		);
	}
	const verifyOptions: JWTVerifyOptions = {
		clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS,
		...options.claims,
		algorithms: [alg]
	};
	if (HMAC_ALGS.has(alg)) {
		const secret = config.clientMetadata().client_secret;
		if (typeof secret !== 'string' || !secret) {
			throw new ProviderJwtError(
				'alg_not_allowed',
				`The token is signed with ${alg} and a client secret, but none is set.`,
				{ alg }
			);
		}
		try {
			return (await jwtVerify(token, new TextEncoder().encode(secret), verifyOptions)).payload;
		} catch (err) {
			throw asProviderJwtError(err, alg);
		}
	}
	const set = keySet(config);
	try {
		return await verifyWithKeySet(token, set, verifyOptions, alg, header.kid);
	} catch (err) {
		// The provider may have replaced a key under a reused key id, or its one
		// key with no key id: read the list again once, no more often than jose
		// would for an unknown key id.
		if (!(err instanceof ProviderJwtError)) throw err;
		if (err.reason !== 'bad_signature' && !err.keyMayBeStale) throw err;
		if (set.remote.coolingDown || failedRecently(set)) throw err;
		try {
			await set.remote.reload();
			fetchedNow(set);
		} catch (reloadErr) {
			set.failedAt = Date.now();
			throw unavailable(reloadErr);
		}
		return await verifyWithKeySet(token, set, verifyOptions, alg, header.kid);
	}
}

// ---------- The ID token signature switch ----------

// OIDC_VERIFY_ID_TOKEN_SIGNATURE=false turns the ID token signature check off,
// for a provider whose tokens cannot be checked (one that signs with a key of
// its own but no published key list, or with a secret Codex does not have).
// The token still comes straight from the token endpoint over TLS (OpenID
// Connect Core 3.1.3.7), and every other check stays.
export function idTokenSignatureCheckOn(env: NodeJS.ProcessEnv = process.env): boolean {
	return switchFromEnv(env, 'OIDC_VERIFY_ID_TOKEN_SIGNATURE', true);
}

const SWITCH_HINT = 'or set OIDC_VERIFY_ID_TOKEN_SIGNATURE=false';
const USABLE_KEYS =
	'Codex takes public RSA keys of 2048 bits or more, EC keys on P-256, P-384 or P-521, and Ed25519 keys.';

// hasSecret: whether OIDC_CLIENT_SECRET is set. An HS token refused only
// because the provider does not list its algorithm needs no secret set.
export function idTokenHint(err: ProviderJwtError, hasSecret: boolean): string | undefined {
	const secret = err.alg !== undefined && HMAC_ALGS.has(err.alg);
	switch (err.reason) {
		case 'alg_not_allowed':
			return secret && !hasSecret
				? `Set OIDC_CLIENT_SECRET, give the provider a signing key of its own (RS256), ${SWITCH_HINT}.`
				: `Check the algorithms the provider lists, ${SWITCH_HINT}.`;
		case 'bad_signature':
			return secret
				? `The provider signs with a key other than OIDC_CLIENT_SECRET. Check the secret, give the provider a signing key of its own (RS256), ${SWITCH_HINT}.`
				: `Check the provider's key list (jwks_uri), ${SWITCH_HINT}.`;
		case 'jwks_unavailable':
			return `Make the provider's key list (jwks_uri) an https:// address the app can reach, ${SWITCH_HINT}.`;
		case 'unusable_key':
			return `${USABLE_KEYS} Check the keys in the provider's key list (jwks_uri), ${SWITCH_HINT}.`;
		case 'invalid_claims':
			return undefined;
	}
}

// The ID token's signature, with what an operator can do about a refusal.
async function checkIdTokenSignature(config: client.Configuration, idToken: string) {
	try {
		await verifyProviderJwt(config, idToken);
	} catch (err) {
		if (err instanceof ProviderJwtError) {
			err.hint = idTokenHint(err, Boolean(config.clientMetadata().client_secret));
		}
		throw err;
	}
}

// Said once, at discovery: a provider that lists only client-secret
// algorithms cannot have its ID tokens checked without the secret, and one
// that lists its own keys' algorithms cannot without a usable key list.
function warnUncheckableIdTokens(settings: OidcSettings, config: client.Configuration): void {
	if (!idTokenSignatureCheckOn()) return;
	const algs = providerSigningAlgs(config);
	if (!settings.clientSecret && algs.every((alg) => HMAC_ALGS.has(alg))) {
		warnOnce('oidc.id_token_uncheckable', {
			issuer: settings.issuer.href,
			reason: 'no_client_secret',
			hint: `The provider signs ID tokens with the client secret only. Set OIDC_CLIENT_SECRET, give the provider a signing key of its own (RS256), ${SWITCH_HINT}.`
		});
	}
	if (algs.some((alg) => PUBLIC_KEY_ALGS.has(alg)) && !keyListUrl(config)) {
		warnOnce('oidc.id_token_uncheckable', {
			issuer: settings.issuer.href,
			reason: 'no_key_list',
			hint: `The provider lists signing keys of its own but no key list (jwks_uri) the app can use: it must be https://, or plain http:// only when it and OIDC_ISSUER are both on this machine. Fix the provider's jwks_uri, ${SWITCH_HINT}.`
		});
	}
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

// ---------- Identities ----------

export type IdentitySignIn = CredentialResult | { status: 'unknown' };

// The account connected to this provider identity, through the same gates as
// a password sign-in. 'unknown' when no account is connected to it.
export async function signInWithIdentity(
	db: Database,
	issuer: string,
	subject: string
): Promise<IdentitySignIn> {
	const [row] = await db
		.select({ identityId: userIdentities.id, user: users })
		.from(userIdentities)
		.innerJoin(users, eq(userIdentities.userId, users.id))
		.where(and(eq(userIdentities.issuer, issuer), eq(userIdentities.subject, subject)));
	if (!row) return { status: 'unknown' };
	const result = gateAccount(row.user);
	if (result.status === 'ok') {
		await db
			.update(userIdentities)
			.set({ lastUsedAt: sql`now()` })
			.where(eq(userIdentities.id, row.identityId));
	}
	return result;
}

// The display name for a new account: the provider's name, else its user
// name, else the part of the email before the @.
export function provisionedDisplayName(claims: OidcClaims): string {
	const candidates = [claims.name, claims.preferredUsername, claims.email?.split('@')[0]];
	for (const candidate of candidates) {
		const name = candidate?.trim().slice(0, MAX_DISPLAY_NAME).trim();
		if (name) return name;
	}
	return 'New writer';
}

export type ProvisionResult =
	// A new account and its identity. approved: it skipped the approval queue.
	| { status: 'created'; userId: string; email: string; displayName: string; approved: boolean }
	// The signup mode takes no accounts without an invite code, or none at all.
	| { status: 'invite_only' }
	| { status: 'closed' }
	// The provider sent no usable email address.
	| { status: 'no_email' }
	// The provider has not checked that the address is the person's.
	| { status: 'email_unverified' }
	// Another account already uses that email. Nothing was made or linked.
	| { status: 'email_taken' }
	// A callback running at the same moment connected this identity first.
	| { status: 'exists' };

// A new account for a provider identity no account is connected to, following
// the signup mode the way the sign-up form does: open creates it approved,
// approval creates it waiting for an admin, invite and closed refuse (there is
// no way to give an invite code on this path). There is no password. Only an
// email the provider says it checked (email_verified) makes an account:
// otherwise someone could claim another person's address at the provider and
// hold an account the owner later takes up, still signed in to it through
// their own provider account. An email that already has an account is never
// linked to it.
export async function provisionIdentity(
	db: Database,
	claims: OidcClaims,
	mode: SignupMode
): Promise<ProvisionResult> {
	if (mode === 'none') return { status: 'closed' };
	if (mode === 'invite') return { status: 'invite_only' };
	const email = providerEmail(claims.email);
	if (email === null) return { status: 'no_email' };
	if (!claims.emailVerified) return { status: 'email_unverified' };
	const displayName = provisionedDisplayName(claims);
	const approved = mode === 'open';
	try {
		// One transaction, so an account never exists without the identity that
		// signs in to it.
		const userId = await db.transaction(async (tx) => {
			const [user] = await tx
				.insert(users)
				.values({
					email,
					displayName,
					passwordHash: null,
					role: 'user',
					emailVerifiedAt: sql`now()`,
					approvedAt: approved ? sql`now()` : null
				})
				.returning({ id: users.id });
			await tx.insert(userIdentities).values({
				userId: user.id,
				issuer: claims.issuer,
				subject: claims.subject,
				email,
				lastUsedAt: sql`now()`
			});
			return user.id;
		});
		return { status: 'created', userId, email, displayName, approved };
	} catch (err) {
		if (!isUniqueViolation(err)) throw err;
		// Two callbacks for the same new identity: the second waits on the
		// first's row and fails once it commits. Tell that apart from an email
		// some other account holds.
		const [existing] = await db
			.select({ id: userIdentities.id })
			.from(userIdentities)
			.where(
				and(eq(userIdentities.issuer, claims.issuer), eq(userIdentities.subject, claims.subject))
			);
		return existing ? { status: 'exists' } : { status: 'email_taken' };
	}
}

// Whether this provider identity is connected to this account.
export async function identityBelongsTo(
	db: Database,
	userId: string,
	issuer: string,
	subject: string
): Promise<boolean> {
	const [row] = await db
		.select({ id: userIdentities.id })
		.from(userIdentities)
		.where(
			and(
				eq(userIdentities.userId, userId),
				eq(userIdentities.issuer, issuer),
				eq(userIdentities.subject, subject)
			)
		);
	if (!row) return false;
	await db
		.update(userIdentities)
		.set({ lastUsedAt: sql`now()` })
		.where(eq(userIdentities.id, row.id));
	return true;
}

// The provider identities of an account at the configured provider, for the
// account page. Null when OIDC is not set up.
export async function accountProvider(
	db: Database,
	userId: string,
	settings: OidcSettings | null = oidcSettings()
): Promise<{ name: string; connected: boolean } | null> {
	if (!settings) return null;
	const rows = await db
		.select({ issuer: userIdentities.issuer })
		.from(userIdentities)
		.where(eq(userIdentities.userId, userId));
	return {
		name: settings.name,
		connected: rows.some((row) => isConfiguredIssuer(row.issuer, settings))
	};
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

// ---------- Connecting an identity to an account ----------

export type LinkResult =
	| { ok: true; identityId: string }
	// The identity already belongs to another account.
	| { ok: false; reason: 'taken' }
	// This account already has an identity from this provider.
	| { ok: false; reason: 'already_linked' };

// Whether the account already has an identity from this issuer.
export async function hasIdentityFor(db: Database, userId: string, issuer: string) {
	const [row] = await db
		.select({ id: userIdentities.id })
		.from(userIdentities)
		.where(and(eq(userIdentities.userId, userId), eq(userIdentities.issuer, issuer)));
	return Boolean(row);
}

// Why this identity cannot be connected to this account, or null when it
// can: it belongs to an account already, or the account has one from this
// issuer.
async function identityClash(
	db: Database,
	userId: string,
	claims: Pick<OidcClaims, 'issuer' | 'subject'>
): Promise<'taken' | 'already_linked' | null> {
	const [owner] = await db
		.select({ userId: userIdentities.userId })
		.from(userIdentities)
		.where(
			and(eq(userIdentities.issuer, claims.issuer), eq(userIdentities.subject, claims.subject))
		);
	if (owner) return owner.userId === userId ? 'already_linked' : 'taken';
	if (await hasIdentityFor(db, userId, claims.issuer)) return 'already_linked';
	return null;
}

// Stores the identity for the account. The two unique indexes settle a race;
// the checks before the insert only pick the reason. Never says which account
// holds a taken identity.
export async function linkIdentity(
	db: Database,
	userId: string,
	claims: Pick<OidcClaims, 'issuer' | 'subject' | 'email'>
): Promise<LinkResult> {
	const clash = await identityClash(db, userId, claims);
	if (clash) return { ok: false, reason: clash };
	try {
		const [row] = await db
			.insert(userIdentities)
			.values({
				userId,
				issuer: claims.issuer,
				subject: claims.subject,
				email: providerEmail(claims.email)
			})
			.returning({ id: userIdentities.id });
		return { ok: true, identityId: row.id };
	} catch (err) {
		if (isUniqueViolation(err, 'user_identities_issuer_subject_idx')) {
			return { ok: false, reason: 'taken' };
		}
		if (isUniqueViolation(err, 'user_identities_user_issuer_idx')) {
			return { ok: false, reason: 'already_linked' };
		}
		throw err;
	}
}

// ---------- Connecting by a verified email (OIDC_LINK_BY_EMAIL) ----------

// Why an account never takes a provider identity by a matching email and its
// owner connects the provider by hand from Account > Security instead. A
// provider sign-in skips Codex two-factor, so an account that turned it on
// keeps it; an admin account is the one most worth taking over through a
// provider that gets an address wrong. The one place this rule lives.
export async function emailLinkExclusion(
	db: Database,
	user: Pick<typeof users.$inferSelect, 'id' | 'role'>
): Promise<'admin' | 'two_factor' | null> {
	if (user.role === 'admin') return 'admin';
	if (await isTotpEnabled(db, user.id)) return 'two_factor';
	return null;
}

export type EmailLinkResult =
	| { status: 'linked'; userId: string; email: string; identityId: string }
	// Nothing was linked. Only a reason with an account behind it names it.
	| { status: 'skipped'; reason: 'no_email' | 'email_unverified' | 'non_ascii' | 'no_account' }
	| {
			status: 'skipped';
			userId: string;
			reason:
				| 'admin'
				| 'two_factor'
				| 'already_linked'
				| 'taken'
				| Exclude<CredentialResult['status'], 'ok'>;
	  };

// With OIDC_LINK_BY_EMAIL on, a provider identity no account is connected to
// is connected to the account whose email matches the one the provider says it
// checked (email_verified exactly true), when that account could sign in now,
// is not excluded (emailLinkExclusion) and has no identity from this provider
// yet. Never matched on a user name: preferred_username can change and is not
// unique (OpenID Connect Core 5.7). A claim with anything but ASCII in it is
// never matched, since lowercasing can turn such a character into an ASCII
// letter (the Kelvin sign becomes k). The account is checked and linked with
// its row locked. In the same transaction every other session, app grant and
// sign-in link ends, and any pending email change is dropped. (Connecting by
// hand from Account > Security ends none of these: the owner is signed in and
// confirmed who they are first.) That does not take back an account someone
// else registered under the address and an admin approved or confirmed
// without proof: its password and passkeys keep working. Only approving
// addresses known to be the person's prevents that (see SELF-HOSTING.md).
export async function linkByVerifiedEmail(
	db: Database,
	claims: Pick<OidcClaims, 'issuer' | 'subject' | 'email' | 'emailVerified'>
): Promise<EmailLinkResult> {
	const email = providerEmail(claims.email);
	if (email === null) return { status: 'skipped', reason: 'no_email' };
	if (claims.emailVerified !== true) return { status: 'skipped', reason: 'email_unverified' };
	if (!/^[\x20-\x7e]*$/.test(String(claims.email).trim())) {
		return { status: 'skipped', reason: 'non_ascii' };
	}
	try {
		return await db.transaction(async (tx): Promise<EmailLinkResult> => {
			const [user] = await tx.select().from(users).where(eq(users.email, email)).for('update');
			if (!user) return { status: 'skipped', reason: 'no_account' };
			const gate = gateAccount(user);
			if (gate.status !== 'ok') return { status: 'skipped', userId: user.id, reason: gate.status };
			// Before the exclusion, so an admin or two-factor account is never asked
			// to confirm a link that cannot be made.
			const clash = await identityClash(tx, user.id, claims);
			if (clash) return { status: 'skipped', userId: user.id, reason: clash };
			const excluded = await emailLinkExclusion(tx, user);
			if (excluded) return { status: 'skipped', userId: user.id, reason: excluded };
			const result = await linkIdentity(tx, user.id, claims);
			// Thrown so the transaction rolls back: a refused insert may have
			// aborted it.
			if (!result.ok) throw new EmailLinkRefused(user.id, result.reason);
			await endOtherAccess(tx, user.id, null);
			await revokeTokens(tx, user.id, 'email_change');
			await tx.update(users).set({ pendingEmail: null }).where(eq(users.id, user.id));
			return { status: 'linked', userId: user.id, email, identityId: result.identityId };
		});
	} catch (err) {
		if (err instanceof EmailLinkRefused) {
			return { status: 'skipped', userId: err.userId, reason: err.reason };
		}
		throw err;
	}
}

class EmailLinkRefused extends Error {
	constructor(
		readonly userId: string,
		readonly reason: 'taken' | 'already_linked'
	) {
		super(reason);
	}
}

// ---------- Confirming a link at the first sign-in ----------

// With OIDC_LINK_BY_EMAIL on, an account emailLinkExclusion keeps out of
// automatic linking can still be connected at its first provider sign-in:
// the callback leaves a pending link and asks for the account's Codex
// password, and its authenticator code too when two-factor is on. Only a POST
// with the right answers links, and signs in. The pending link is a sealed
// cookie naming a single-use oidc_link token in the database, which holds the
// count of wrong answers, so a replayed cookie cannot reset it.

export const OIDC_PENDING_LINK_COOKIE = 'oidc_pending_link';
export const OIDC_PENDING_LINK_PATH = '/login/oidc/link';
export const OIDC_PENDING_LINK_TTL_MS = 10 * 60 * 1000;
// Wrong answers one pending link takes before it is spent.
export const OIDC_LINK_ATTEMPT_LIMIT = 5;
const PENDING_LINK_KIND = 'oidc-pending-link';

export const OIDC_PENDING_LINK_COOKIE_OPTIONS = {
	path: OIDC_PENDING_LINK_PATH,
	httpOnly: true,
	sameSite: 'lax',
	maxAge: OIDC_PENDING_LINK_TTL_MS / 1000
} as const;

// What the confirm step asks for: the password, and with two-factor on the
// code as well.
export type LinkFactor = 'password' | 'password_totp';

export type PendingLink = {
	// The raw oidc_link token; only its hash is stored.
	token: string;
	userId: string;
	issuer: string;
	subject: string;
	// The account's email, as the provider's verified claim matched it.
	email: string;
	expiresAt: number;
};

// What an excluded account confirms a link with, or null for an account with
// no password (passkeys only, or made through a provider), which connects by
// hand from Account > Security.
export async function linkConfirmFactor(db: Database, userId: string): Promise<LinkFactor | null> {
	const [user] = await db
		.select({ passwordHash: users.passwordHash })
		.from(users)
		.where(eq(users.id, userId));
	if (!user?.passwordHash) return null;
	return (await isTotpEnabled(db, userId)) ? 'password_totp' : 'password';
}

// A new pending link for the account, replacing any earlier one, as the
// sealed cookie value.
export async function startPendingLink(
	db: Database,
	link: Omit<PendingLink, 'token' | 'expiresAt'>,
	now = Date.now()
): Promise<string> {
	await revokeTokens(db, link.userId, 'oidc_link');
	const token = await issueToken(db, link.userId, 'oidc_link', OIDC_PENDING_LINK_TTL_MS / 60_000);
	return encryptSecret(
		JSON.stringify({
			k: PENDING_LINK_KIND,
			...link,
			token,
			expiresAt: now + OIDC_PENDING_LINK_TTL_MS
		})
	);
}

// The pending link in a cookie, or null when it is missing, tampered with,
// malformed, or past its ten minutes. Whether its token is still live is
// pendingLinkLive's question.
export function openPendingLink(sealed: string | undefined, now = Date.now()): PendingLink | null {
	if (!sealed) return null;
	let value: unknown;
	try {
		value = JSON.parse(decryptSecret(sealed));
	} catch {
		return null;
	}
	if (typeof value !== 'object' || value === null) return null;
	const v = value as Record<string, unknown>;
	if (v.k !== PENDING_LINK_KIND) return null;
	for (const key of ['token', 'userId', 'issuer', 'subject', 'email'] as const) {
		if (typeof v[key] !== 'string' || !v[key]) return null;
	}
	if (typeof v.expiresAt !== 'number' || !(now <= v.expiresAt)) return null;
	return {
		token: v.token as string,
		userId: v.userId as string,
		issuer: v.issuer as string,
		subject: v.subject as string,
		email: v.email as string,
		expiresAt: v.expiresAt
	};
}

function pendingTokenIs(pending: Pick<PendingLink, 'token' | 'userId'>) {
	return and(
		eq(authTokens.tokenHash, hashToken(pending.token)),
		eq(authTokens.kind, 'oidc_link'),
		eq(authTokens.userId, pending.userId),
		isNull(authTokens.consumedAt),
		gt(authTokens.expiresAt, sql`now()`)
	);
}

// Whether the pending link's token is unused, unexpired and not spent by
// wrong answers or a newer pending link.
export async function pendingLinkLive(
	db: Database,
	pending: Pick<PendingLink, 'token' | 'userId'>
): Promise<boolean> {
	const [row] = await db
		.select({ id: authTokens.id })
		.from(authTokens)
		.where(pendingTokenIs(pending));
	return Boolean(row);
}

// Whether the answers on the confirm step are right. The code is only tried
// once the password is right, so a wrong password spends no code. A right
// password with the account's code budget (totp:<user id>, shared with the
// code prompt) used up is 'code_limited', and with code entry locked is
// 'code_locked_out'; neither tries the code. A wrong code counts toward the
// lock like one at the code prompt; 'code_locked' is the one that set it and
// 'code_warned' the one that reached the owner warning.
export async function checkLinkAnswer(
	db: Database,
	userId: string,
	factor: LinkFactor,
	answer: { password: string; code: string }
): Promise<'right' | 'wrong' | 'code_limited' | 'code_locked' | 'code_warned' | 'code_locked_out'> {
	const [user] = await db
		.select({ passwordHash: users.passwordHash })
		.from(users)
		.where(eq(users.id, userId));
	if (!user?.passwordHash) {
		await verifyPassword(DUMMY_HASH, answer.password);
		return 'wrong';
	}
	if (!(await verifyPassword(user.passwordHash, answer.password))) return 'wrong';
	if (factor === 'password') return 'right';
	// Asked first, so a code refused for the lock does not spend the budget.
	if (await isTotpLocked(db, userId)) return 'code_locked_out';
	if (!rateLimit(`totp:${userId}`, TOTP_CODE_LIMIT, TOTP_CODE_WINDOW_MS).allowed) {
		return 'code_limited';
	}
	const result = await checkSignInCode(db, userId, answer.code);
	if (result.status === 'wrong') {
		return result.lockedNow ? 'code_locked' : result.warnNow ? 'code_warned' : 'wrong';
	}
	return result.status === 'right' ? 'right' : 'code_locked_out';
}

// Counts an answer against the pending link before it is checked, in one
// conditional update, so parallel posts cannot get more than
// OIDC_LINK_ATTEMPT_LIMIT answers checked between them. Returns the answer's
// number (1 to the limit), or null when the link is no longer live or every
// answer it allows is taken. A right answer spends the link in
// confirmPendingLink; the answer that reaches the limit spends it if wrong
// (spendPendingLink).
export async function claimLinkAttempt(
	db: Database,
	pending: Pick<PendingLink, 'token' | 'userId'>
): Promise<number | null> {
	const [row] = await db
		.update(authTokens)
		.set({ failedAttempts: sql`${authTokens.failedAttempts} + 1` })
		.where(and(pendingTokenIs(pending), lt(authTokens.failedAttempts, OIDC_LINK_ATTEMPT_LIMIT)))
		.returning({ attempts: authTokens.failedAttempts });
	return row?.attempts ?? null;
}

// Gives back an answer claimed but never checked.
export async function refundLinkAttempt(
	db: Database,
	pending: Pick<PendingLink, 'token' | 'userId'>
): Promise<void> {
	await db
		.update(authTokens)
		.set({ failedAttempts: sql`greatest(${authTokens.failedAttempts} - 1, 0)` })
		.where(pendingTokenIs(pending));
}

// Spends the pending link for good. False when it was already used or spent.
export async function spendPendingLink(
	db: Database,
	pending: Pick<PendingLink, 'token' | 'userId'>
): Promise<boolean> {
	const [row] = await db
		.update(authTokens)
		.set({ consumedAt: sql`now()` })
		.where(pendingTokenIs(pending))
		.returning({ id: authTokens.id });
	return Boolean(row);
}

export type ConfirmLinkResult =
	| LinkResult
	// The pending link was used, spent or replaced in the meantime.
	| { ok: false; reason: 'expired' }
	// The account's email, or what it confirms with, changed since the
	// provider sign-in or the answer was checked.
	| { ok: false; reason: 'changed' }
	| { ok: false; reason: Exclude<CredentialResult['status'], 'ok'> };

// Links the pending identity once the answers for `factor` checked out, with
// the account's row locked: only while the account still has the email the
// provider matched, could sign in now, and still confirms with `factor`. The
// token is spent in the same transaction, so a link is made once.
export async function confirmPendingLink(
	db: Database,
	pending: PendingLink,
	factor: LinkFactor
): Promise<ConfirmLinkResult> {
	try {
		return await db.transaction(async (tx): Promise<ConfirmLinkResult> => {
			const [user] = await tx
				.select()
				.from(users)
				.where(eq(users.id, pending.userId))
				.for('update');
			if (!user || user.email !== pending.email) return { ok: false, reason: 'changed' };
			const gate = gateAccount(user);
			if (gate.status !== 'ok') return { ok: false, reason: gate.status };
			if ((await linkConfirmFactor(tx, user.id)) !== factor) {
				return { ok: false, reason: 'changed' };
			}
			const [spent] = await tx
				.update(authTokens)
				.set({ consumedAt: sql`now()` })
				.where(pendingTokenIs(pending))
				.returning({ id: authTokens.id });
			if (!spent) return { ok: false, reason: 'expired' };
			const result = await linkIdentity(tx, user.id, pending);
			if (!result.ok) throw new EmailLinkRefused(user.id, result.reason);
			return result;
		});
	} catch (err) {
		if (err instanceof EmailLinkRefused) return { ok: false, reason: err.reason };
		throw err;
	}
}

// The longest email address there can be (RFC 5321).
const MAX_EMAIL_LENGTH = 254;

// A provider's email claim as it may be shown or stored: an address of at
// most 254 characters, trimmed and lowercased as sign-up does, or null. The
// claim is whatever the provider sent, so anything else is left out rather
// than put on a page.
export function providerEmail(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const email = value.trim().toLowerCase();
	return email.length <= MAX_EMAIL_LENGTH && EMAIL_RE.test(email) ? email : null;
}

// The account's identities, newest first, with each email passed through
// providerEmail (rows stored before that check may hold anything).
export async function listIdentities(db: Database, userId: string) {
	const rows = await db
		.select({
			id: userIdentities.id,
			issuer: userIdentities.issuer,
			email: userIdentities.email,
			createdAt: userIdentities.createdAt,
			lastUsedAt: userIdentities.lastUsedAt
		})
		.from(userIdentities)
		.where(eq(userIdentities.userId, userId))
		.orderBy(desc(userIdentities.createdAt));
	return rows.map((row) => ({ ...row, email: providerEmail(row.email) }));
}

export { isConfiguredIssuer };

// The name to show for an identity: the configured provider's name, or the
// issuer's host for one left over from a provider no longer configured.
export function identityProviderName(issuer: string, settings: OidcSettings | null): string {
	if (isConfiguredIssuer(issuer, settings)) return settings!.name;
	try {
		return new URL(issuer).host;
	} catch {
		return issuer;
	}
}

export type UnlinkResult =
	| { ok: true; issuer: string }
	| { ok: false; reason: 'not_found' | 'last_method' | 'needs_password' };

// Removes an identity from the account, but only while another way to sign in
// remains (a password, a passkey, or an identity at the configured provider),
// and never the last one at the configured provider of an account with no
// password (see identityRemoval). Checked with the account row locked (see
// lockSignInMethods), like every other removal of a way to sign in. Whoever
// signed in with the identity is signed out: every session but keepSessionId,
// and outside access too (see endOtherAccess).
export async function unlinkIdentity(
	db: Database,
	userId: string,
	identityId: string,
	keepSessionId: string | null,
	settings: OidcSettings | null = oidcSettings()
): Promise<UnlinkResult> {
	return await db.transaction(async (tx) => {
		const methods = await lockSignInMethods(tx, userId, settings);
		if (!methods || !methods.identities.some((row) => row.id === identityId)) {
			return { ok: false, reason: 'not_found' } as const;
		}
		const removal = identityRemoval(methods, identityId);
		if (removal !== 'ok') return { ok: false, reason: removal } as const;
		const [removed] = await tx
			.delete(userIdentities)
			.where(and(eq(userIdentities.id, identityId), eq(userIdentities.userId, userId)))
			.returning({ issuer: userIdentities.issuer });
		await endOtherAccess(tx, userId, keepSessionId);
		return { ok: true, issuer: removed.issuer } as const;
	});
}

// What the Security page says after a connect attempt comes back from the
// provider. The callback leaves the code in a short-lived cookie that the
// page reads once, so a link cannot put a result on the page; the cookie only
// ever holds one of these codes.
export type OidcLinkCode =
	| 'linked'
	| 'stale'
	| 'no_auth_time'
	| 'taken'
	| 'already_linked'
	| 'expired'
	| 'cancelled'
	| 'failed'
	| 'unavailable'
	| 'rate_limited';

export const OIDC_LINK_RESULT_COOKIE = 'oidc_link_result';
export const OIDC_LINK_RESULT_COOKIE_OPTIONS = {
	path: '/account',
	httpOnly: true,
	sameSite: 'lax',
	maxAge: 60
} as const;

const LINK_CODES: ReadonlySet<string> = new Set([
	'linked',
	'stale',
	'no_auth_time',
	'taken',
	'already_linked',
	'expired',
	'cancelled',
	'failed',
	'unavailable',
	'rate_limited'
]);

// Reads and clears the result cookie: the code, or null when there is none.
export function takeOidcLinkResult(cookies: {
	get(name: string): string | undefined;
	delete(name: string, opts: { path: string }): void;
}): OidcLinkCode | null {
	const value = cookies.get(OIDC_LINK_RESULT_COOKIE);
	if (value === undefined) return null;
	cookies.delete(OIDC_LINK_RESULT_COOKIE, { path: OIDC_LINK_RESULT_COOKIE_OPTIONS.path });
	return LINK_CODES.has(value) ? (value as OidcLinkCode) : null;
}

// email: the connected identity's, named after 'linked' so the person can see
// which provider account it was.
export function oidcLinkMessage(
	code: string | null,
	providerName: string,
	email: string | null = null
): { ok: boolean; text: string } | null {
	switch (code) {
		case 'linked':
			return {
				ok: true,
				text: email
					? `${providerName} is connected as ${email}. You can now sign in with it.`
					: `${providerName} is connected. You can now sign in with it.`
			};
		case 'stale':
			return {
				ok: false,
				text: `${providerName} did not ask you to sign in again, so it was not connected. Sign out of ${providerName}, then try again.`
			};
		case 'no_auth_time':
			return {
				ok: false,
				text: `${providerName} did not say when you signed in, so it was not connected. Ask whoever runs this site to check the ${providerName} settings.`
			};
		case 'taken':
			return {
				ok: false,
				text: `That ${providerName} account is already connected to another account here. To connect it to this account, sign in to the other account and disconnect it there first.`
			};
		case 'already_linked':
			return {
				ok: false,
				text: `This account is already connected to ${providerName}. Disconnect it first to connect a different ${providerName} account.`
			};
		case 'expired':
			return {
				ok: false,
				text: 'Connecting took too long or was started in another tab. Start again.'
			};
		case 'cancelled':
			return { ok: false, text: `Connecting ${providerName} was cancelled.` };
		case 'failed':
			return { ok: false, text: `Connecting ${providerName} did not work. Try again.` };
		case 'unavailable':
			return {
				ok: false,
				text: `${providerName} is not available right now. Try again later.`
			};
		case 'rate_limited':
			return {
				ok: false,
				text: 'Too many sign-in attempts. Wait a few minutes and try again.'
			};
		default:
			return null;
	}
}

// ---------- What the login page says ----------

// After a new account is made through the provider and waits for approval,
// the login page says so.
export type OidcNoticeCode = 'approval';

export function oidcNoticeMessage(code: string | null): string | null {
	switch (code) {
		case 'approval':
			return 'Your account has been created. An administrator reviews it before you can sign in.';
		default:
			return null;
	}
}

// The callback sends the browser back to the login page with one of these
// codes and the page shows the matching text. Only these codes are shown, so
// the address cannot put text of its own on the page.
export type OidcErrorCode =
	| 'unavailable'
	| 'expired'
	| 'cancelled'
	| 'failed'
	| 'unknown'
	| 'rate_limited'
	| 'invite_only'
	| 'no_email'
	| 'email_unverified'
	| 'link_locked'
	| 'link_changed'
	| keyof typeof ACCOUNT_GATE_MESSAGES;

export function oidcErrorMessage(code: string | null, providerName: string): string | null {
	switch (code) {
		case 'unavailable':
			return `Signing in with ${providerName} is not available right now. Try again later, or sign in another way.`;
		case 'expired':
			return 'That sign-in took too long or was started in another tab. Start again.';
		case 'cancelled':
			return `Signing in with ${providerName} was cancelled.`;
		case 'failed':
			return `Signing in with ${providerName} did not work. Try again.`;
		case 'unknown':
			// The same text whether or not an account here uses that email, so the
			// page says no more than the password form does about who has one.
			return `No account here is connected to that ${providerName} account. If you already have an account, sign in another way, then connect ${providerName} from Account > Security.`;
		case 'rate_limited':
			return 'Too many sign-in attempts. Wait a few minutes and try again.';
		case 'invite_only':
			return `No account here is connected to that ${providerName} account, and new accounts need an invite code. Sign up with your invite code first, then connect ${providerName} from Account > Security. If you already have an account, sign in another way and connect it there.`;
		case 'email_unverified':
			return `${providerName} has not confirmed your email address, so no account could be made. Confirm your email address at ${providerName} and try again, or create an account with a password and connect ${providerName} from Account > Security afterwards.`;
		case 'link_changed':
			return `Your account's email address or sign-in settings changed while you were connecting ${providerName}, so it was not connected. Sign in another way, then connect ${providerName} from Account > Security.`;
		case 'link_locked':
			return `Too many wrong answers, so ${providerName} was not connected. Sign in another way, then connect ${providerName} from Account > Security.`;
		case 'no_email':
			return `${providerName} did not share an email address, so no account could be made. Allow it to share your email address and try again.`;
		case 'unverified':
		case 'unapproved':
		case 'suspended':
			return ACCOUNT_GATE_MESSAGES[code];
		default:
			return null;
	}
}
