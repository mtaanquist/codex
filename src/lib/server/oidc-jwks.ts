// Checking what the provider signs: its key list (JWKS), JWTs signed with it,
// and the ID token's signature.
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
import {
	DISCOVERY_TIMEOUT_SECONDS,
	isLoopback,
	switchFromEnv,
	warnOnce,
	type OidcSettings
} from './oidc-settings.ts';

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
const JWKS_FAILURE_COOLDOWN_MS = 30 * 1000;
// While the list cannot be read, the keys from the last fetch that worked are
// still used for this long after that fetch, so a short outage at the
// provider does not refuse every sign-in. jose stops using them after ten
// minutes.
const JWKS_GRACE_MS = 60 * 60 * 1000;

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
export async function checkIdTokenSignature(config: client.Configuration, idToken: string) {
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
export function warnUncheckableIdTokens(
	settings: OidcSettings,
	config: client.Configuration
): void {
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
