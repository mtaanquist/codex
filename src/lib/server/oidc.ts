import { and, desc, eq, sql } from 'drizzle-orm';
import * as client from 'openid-client';
import { gateAccount, type CredentialResult, type Database } from './auth.ts';
import { decryptSecret, encryptSecret } from './crypto.ts';
import { isUniqueViolation } from './db-errors.ts';
import { userIdentities, users, webauthnCredentials } from './db/schema.ts';
import { logEvent } from './log.ts';
import { ACCOUNT_GATE_MESSAGES } from './sign-in.ts';

// Signing in through an outside OpenID Connect provider (Pocket ID, Authentik,
// Keycloak and the like). One provider, configured from the environment. The
// flow is the authorization code grant with PKCE, a state and a nonce, carried
// between the redirect out and the callback in a sealed cookie bound to what
// the flow is for. Accounts are found by the provider's (issuer, subject),
// never by email.

export type OidcSettings = {
	issuer: URL;
	clientId: string;
	// Unset means a public client, which relies on PKCE alone.
	clientSecret: string | null;
	// The button label: "Sign in with <name>".
	name: string;
};

// The provider settings, or null when OIDC is not set up. A half-set or
// malformed configuration logs once and reads as not set up, so the login page
// keeps working.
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
	return {
		issuer,
		clientId,
		clientSecret: env.OIDC_CLIENT_SECRET?.trim() || null,
		name: env.OIDC_NAME?.trim() || issuer.host
	};
}

// HTTPS only, except a provider on this machine, for trying it out locally.
function issuerAllowed(issuer: URL): boolean {
	if (issuer.protocol === 'https:') return true;
	return issuer.protocol === 'http:' && isLoopback(issuer.hostname);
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

async function discover(settings: OidcSettings): Promise<client.Configuration> {
	const execute = settings.issuer.protocol === 'http:' ? [client.allowInsecureRequests] : [];
	return await client.discovery(
		settings.issuer,
		settings.clientId,
		undefined,
		settings.clientSecret ? client.ClientSecretBasic(settings.clientSecret) : client.None(),
		{ timeout: DISCOVERY_TIMEOUT_SECONDS, execute }
	);
}

// The provider's configuration, discovered once and kept. Null when OIDC is
// not set up or discovery failed recently; a failure is logged and retried
// after a pause rather than remembered for good.
export async function oidcConfiguration(
	settings: OidcSettings | null = oidcSettings()
): Promise<client.Configuration | null> {
	if (!settings) return null;
	const key = `${settings.issuer.href}\n${settings.clientId}\n${settings.clientSecret ?? ''}`;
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
// background and the button shows on a later view.
export async function oidcLoginOption(
	waitMs = LOGIN_PAGE_WAIT_MS
): Promise<{ name: string } | null> {
	const settings = oidcSettings();
	if (!settings) return null;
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

// ---------- The challenge cookie ----------

export const OIDC_CHALLENGE_COOKIE = 'oidc_challenge';
// Only the callback needs to see it.
export const OIDC_CHALLENGE_COOKIE_PATH = '/login/oidc';
const CHALLENGE_TTL_MS = 10 * 60 * 1000;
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
};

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
	return {
		purpose: v.purpose as OidcPurpose,
		userId: v.userId as string | null,
		state: v.state,
		nonce: v.nonce,
		codeVerifier: v.codeVerifier,
		expiresAt: v.expiresAt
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
		expiresAt: now + CHALLENGE_TTL_MS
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
};

// Checks the provider's answer and trades the code for tokens: state, the RFC
// 9207 iss parameter when sent, the PKCE verifier, and the ID token's
// signature, issuer, audience, expiry and nonce. Throws when any of it fails.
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
	if (!claims) throw new Error('The provider returned no ID token.');
	const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
	return {
		issuer: claims.iss,
		subject: claims.sub,
		email: text(claims.email),
		emailVerified: claims.email_verified === true,
		name: text(claims.name),
		preferredUsername: text(claims.preferred_username)
	};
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

// Stores the identity for the account. The two unique indexes settle a race;
// the checks before the insert only pick the reason. Never says which account
// holds a taken identity.
export async function linkIdentity(
	db: Database,
	userId: string,
	claims: Pick<OidcClaims, 'issuer' | 'subject' | 'email'>
): Promise<LinkResult> {
	const [owner] = await db
		.select({ userId: userIdentities.userId })
		.from(userIdentities)
		.where(
			and(eq(userIdentities.issuer, claims.issuer), eq(userIdentities.subject, claims.subject))
		);
	if (owner) return { ok: false, reason: owner.userId === userId ? 'already_linked' : 'taken' };
	if (await hasIdentityFor(db, userId, claims.issuer))
		return { ok: false, reason: 'already_linked' };
	try {
		const [row] = await db
			.insert(userIdentities)
			.values({ userId, issuer: claims.issuer, subject: claims.subject, email: claims.email })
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

export async function listIdentities(db: Database, userId: string) {
	return await db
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
}

// Whether a stored issuer is the configured provider's. The ID token's iss is
// stored; the setting may differ from it by a trailing slash.
export function isConfiguredIssuer(issuer: string, settings: OidcSettings | null): boolean {
	const trim = (value: string) => value.replace(/\/+$/, '');
	return settings !== null && trim(settings.issuer.href) === trim(issuer);
}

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
	{ ok: true; issuer: string } | { ok: false; reason: 'not_found' | 'last_method' };

// Removes an identity from the account, but only while another way to sign in
// remains: a password or a passkey. The account row is locked so two removals
// at once cannot both pass the check; anything else that removes a way to sign
// in (a passkey, the password) must lock the same users row before its own
// check.
export async function unlinkIdentity(
	db: Database,
	userId: string,
	identityId: string
): Promise<UnlinkResult> {
	return await db.transaction(async (tx) => {
		const [user] = await tx
			.select({ passwordHash: users.passwordHash })
			.from(users)
			.where(eq(users.id, userId))
			.for('update');
		if (!user) return { ok: false, reason: 'not_found' } as const;
		const [identity] = await tx
			.select({ issuer: userIdentities.issuer })
			.from(userIdentities)
			.where(and(eq(userIdentities.id, identityId), eq(userIdentities.userId, userId)));
		if (!identity) return { ok: false, reason: 'not_found' } as const;
		// Written as "password OR passkey" so it holds once accounts may have no
		// password.
		let otherMethod = Boolean(user.passwordHash);
		if (!otherMethod) {
			const [passkey] = await tx
				.select({ id: webauthnCredentials.id })
				.from(webauthnCredentials)
				.where(eq(webauthnCredentials.userId, userId))
				.limit(1);
			otherMethod = Boolean(passkey);
		}
		if (!otherMethod) return { ok: false, reason: 'last_method' } as const;
		await tx
			.delete(userIdentities)
			.where(and(eq(userIdentities.id, identityId), eq(userIdentities.userId, userId)));
		return { ok: true, issuer: identity.issuer } as const;
	});
}

// What the Security page says after a connect attempt comes back from the
// provider. The callback leaves the code in a short-lived cookie that the
// page reads once, so a link cannot put a result on the page; the cookie only
// ever holds one of these codes.
export type OidcLinkCode =
	'linked' | 'taken' | 'already_linked' | 'expired' | 'cancelled' | 'failed' | 'unavailable';

export const OIDC_LINK_RESULT_COOKIE = 'oidc_link_result';
export const OIDC_LINK_RESULT_COOKIE_OPTIONS = {
	path: '/account',
	httpOnly: true,
	sameSite: 'lax',
	maxAge: 60
} as const;

const LINK_CODES: ReadonlySet<string> = new Set([
	'linked',
	'taken',
	'already_linked',
	'expired',
	'cancelled',
	'failed',
	'unavailable'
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

export function oidcLinkMessage(
	code: string | null,
	providerName: string
): { ok: boolean; text: string } | null {
	switch (code) {
		case 'linked':
			return { ok: true, text: `${providerName} is connected. You can now sign in with it.` };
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
		default:
			return null;
	}
}

// ---------- What the login page says ----------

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
		case 'unverified':
		case 'unapproved':
		case 'suspended':
			return ACCOUNT_GATE_MESSAGES[code];
		default:
			return null;
	}
}
