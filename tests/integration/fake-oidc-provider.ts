import {
	createHash,
	createHmac,
	generateKeyPairSync,
	randomBytes,
	sign,
	type KeyObject
} from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

// A small OpenID Connect provider for tests: discovery, a JWKS and a token
// endpoint on a loopback port. An integration test plays the provider's part
// with authorize(), which hands out a code for the request the app sent the
// browser to, as if the person had signed in there. A browser gets a bare
// sign-in form at /authorize instead (the end-to-end suite runs this as its own
// process, see e2e/oidc-provider.ts): it asks for a subject and an email and
// sends the browser back with a code for them.

export type IdTokenClaims = Record<string, unknown>;

export type SigningKey = {
	alg: 'RS256' | 'ES256' | 'EdDSA';
	// Published with the key and named in the token header; null for neither.
	kid: string | null;
	privateKey: KeyObject;
	publicKey: KeyObject;
};

// A fresh signing key. A fresh key id with each key, so a client that cached
// the keys of an earlier run fetches the new ones.
export function makeSigningKey(
	alg: SigningKey['alg'] = 'RS256',
	kid: string | null = `test-key-${b64url(randomBytes(6))}`,
	rsaBits = 2048
): SigningKey {
	const pair =
		alg === 'RS256'
			? generateKeyPairSync('rsa', { modulusLength: rsaBits })
			: alg === 'ES256'
				? generateKeyPairSync('ec', { namedCurve: 'P-256' })
				: generateKeyPairSync('ed25519');
	return { alg, kid, ...pair };
}

function publicJwk(key: SigningKey) {
	return {
		...key.publicKey.export({ format: 'jwk' }),
		...(key.kid === null ? {} : { kid: key.kid }),
		alg: key.alg,
		use: 'sig'
	};
}

type PendingCode = {
	redirectUri: string;
	codeChallenge: string;
	claims: IdTokenClaims;
	userinfo: IdTokenClaims | null;
};

export type FakeProvider = {
	issuer: string;
	clientId: string;
	clientSecret: string | null;
	// Requests seen, by path, for discovery caching checks.
	hits: Map<string, number>;
	// Answer discovery with this status instead of the document (0 for normal).
	discoveryStatus: number;
	// Whether the metadata says the provider sends the RFC 9207 iss parameter.
	issParameterSupported: boolean;
	// Sign ID tokens with an HMAC and the client secret, as some providers do
	// when they have no signing key of their own.
	signWithClientSecret: boolean;
	hmacAlg: 'HS256' | 'HS384' | 'HS512';
	// Sign HMAC tokens with this instead of the client secret, as a provider
	// with a secret of its own would (null for the client secret).
	hmacSecret: string | null;
	// The published key list, and the key that signs ID tokens (which need not
	// be in the list). The list starts with one RSA key, which also signs.
	keys: SigningKey[];
	signingKey: SigningKey;
	// Entries added to the published list as they are, such as a key that
	// cannot be used.
	extraJwks: Record<string, unknown>[];
	// Leave the key id out of the token header even when the key has one.
	omitKidFromToken: boolean;
	// Hand out ID tokens the app must refuse: signed with a key that is not in
	// the published list (under the listed key id), or not signed at all.
	forgeIdTokens: 'other-key' | 'unsigned' | null;
	// The algorithms discovery lists for ID tokens; null for the one in use.
	// An empty list leaves the field out.
	signingAlgs: string[] | null;
	// Answer the key list with this status instead of the keys (0 for normal).
	jwksStatus: number;
	// Hold each key list answer back until this settles (null for at once).
	jwksHold: Promise<void> | null;
	// The jwks_uri discovery names: undefined for this provider's own, null to
	// leave it out.
	jwksUri: string | null | undefined;
	// The end_session_endpoint discovery names: undefined for this provider's
	// own, null to leave it out.
	endSessionEndpoint: string | null | undefined;
	// Hold the userinfo answer back this long (0 for at once).
	userinfoDelayMs: number;
	// Every id_token and code issued, so a test can check none were logged.
	issued: string[];
	// userinfo: what the userinfo endpoint answers for the access token this
	// code is traded for (its sub defaults to the ID token's); unset answers
	// with the ID token's claims.
	authorize(
		authorizationUrl: string,
		claims: IdTokenClaims,
		userinfo?: IdTokenClaims
	): { code: string; state: string };
	// A back-channel logout token for this subject, signed the way ID tokens
	// are (or forged, as forgeIdTokens says). The claims replace or add to a
	// valid set (iss, aud, iat, jti, events, sub); a claim set to undefined is
	// left out. typ: the header's typ, null for none.
	logoutToken(claims?: IdTokenClaims, options?: { typ?: string | null }): string;
	close(): Promise<void>;
};

export const BACKCHANNEL_LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';

function b64url(value: Buffer | string): string {
	return Buffer.from(value).toString('base64url');
}

function signJwt(
	key: SigningKey,
	claims: IdTokenClaims,
	withKid: boolean,
	typ: string | null = 'JWT'
): string {
	const kid = withKid && key.kid !== null ? { kid: key.kid } : {};
	const header = b64url(JSON.stringify({ alg: key.alg, ...(typ ? { typ } : {}), ...kid }));
	const payload = b64url(JSON.stringify(claims));
	const data = Buffer.from(`${header}.${payload}`);
	const signature =
		key.alg === 'RS256'
			? sign('sha256', data, key.privateKey)
			: key.alg === 'ES256'
				? sign('sha256', data, { key: key.privateKey, dsaEncoding: 'ieee-p1363' })
				: sign(null, data, key.privateKey);
	return `${header}.${payload}.${b64url(signature)}`;
}

function unsignedJwt(claims: IdTokenClaims): string {
	return `${b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}.`;
}

function signHmac(
	alg: string,
	secret: string,
	claims: IdTokenClaims,
	typ: string | null = 'JWT'
): string {
	const header = b64url(JSON.stringify({ alg, ...(typ ? { typ } : {}) }));
	const payload = b64url(JSON.stringify(claims));
	const hash = `sha${alg.slice(2)}`;
	const signature = createHmac(hash, secret).update(`${header}.${payload}`).digest();
	return `${header}.${payload}.${b64url(signature)}`;
}

async function readBody(req: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString('utf8');
}

function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// The browser sign-in form. The authorization request's parameters ride along
// as hidden fields; the subject and email are who the person signs in as.
function signInPage(params: URLSearchParams): string {
	const hidden = [...params]
		.map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
		.join('');
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fake provider</title></head>
<body><main><h1>Fake provider</h1><form method="post" action="/authorize">${hidden}
<label>Subject <input name="login_subject" required></label>
<label>Email <input name="login_email" type="email"></label>
<button type="submit">Sign in at the provider</button></form></main></body></html>`;
}

export async function startFakeProvider(
	options: {
		clientId?: string;
		clientSecret?: string | null;
		// A fixed port, for a process a browser reaches; unset picks a free one.
		port?: number;
	} = {}
): Promise<FakeProvider> {
	const clientId = options.clientId ?? 'codex-test';
	const clientSecret = options.clientSecret === undefined ? 'test-secret' : options.clientSecret;
	const firstKey = makeSigningKey();
	const codes = new Map<string, PendingCode>();
	const accessTokens = new Map<string, IdTokenClaims>();
	const hits = new Map<string, number>();

	const provider: FakeProvider = {
		issuer: '',
		clientId,
		clientSecret,
		hits,
		discoveryStatus: 0,
		issParameterSupported: false,
		signWithClientSecret: false,
		hmacAlg: 'HS256',
		hmacSecret: null,
		keys: [firstKey],
		signingKey: firstKey,
		extraJwks: [],
		omitKidFromToken: false,
		forgeIdTokens: null,
		signingAlgs: null,
		jwksStatus: 0,
		jwksHold: null,
		jwksUri: undefined,
		endSessionEndpoint: undefined,
		userinfoDelayMs: 0,
		issued: [],
		authorize: (authorizationUrl, claims, userinfo) =>
			issueCode(new URL(authorizationUrl).searchParams, claims, userinfo),
		logoutToken: (claims = {}, options = {}) => {
			const typ = options.typ === undefined ? 'logout+jwt' : options.typ;
			const payload = JSON.parse(
				JSON.stringify({
					iss: provider.issuer,
					aud: clientId,
					iat: Math.floor(Date.now() / 1000),
					jti: b64url(randomBytes(12)),
					events: { [BACKCHANNEL_LOGOUT_EVENT]: {} },
					...claims
				})
			) as IdTokenClaims;
			const withKid = !provider.omitKidFromToken;
			const hmacSecret = provider.hmacSecret ?? clientSecret;
			const token =
				provider.forgeIdTokens === 'unsigned'
					? unsignedJwt(payload)
					: provider.forgeIdTokens === 'other-key'
						? signJwt({ ...makeSigningKey(), kid: provider.signingKey.kid }, payload, withKid, typ)
						: provider.signWithClientSecret && hmacSecret
							? signHmac(provider.hmacAlg, hmacSecret, payload, typ)
							: signJwt(provider.signingKey, payload, withKid, typ);
			provider.issued.push(token);
			return token;
		},
		close: () => new Promise((resolve) => server.close(() => resolve()))
	};

	function issueCode(params: URLSearchParams, claims: IdTokenClaims, userinfo?: IdTokenClaims) {
		if (params.get('client_id') !== clientId) throw new Error('wrong client_id');
		if (params.get('response_type') !== 'code') throw new Error('wrong response_type');
		if (params.get('code_challenge_method') !== 'S256') throw new Error('PKCE not S256');
		const code = b64url(randomBytes(16));
		provider.issued.push(code);
		codes.set(code, {
			redirectUri: params.get('redirect_uri') ?? '',
			codeChallenge: params.get('code_challenge') ?? '',
			claims: {
				iss: provider.issuer,
				aud: clientId,
				iat: Math.floor(Date.now() / 1000),
				exp: Math.floor(Date.now() / 1000) + 300,
				nonce: params.get('nonce') ?? undefined,
				...claims
			},
			userinfo: userinfo ? { sub: claims.sub, ...userinfo } : null
		});
		return { code, state: params.get('state') ?? '' };
	}

	const server: Server = createServer(async (req, res) => {
		const path = new URL(req.url ?? '/', 'http://x').pathname;
		hits.set(path, (hits.get(path) ?? 0) + 1);
		const json = (status: number, body: unknown) => {
			res.writeHead(status, { 'content-type': 'application/json' });
			res.end(JSON.stringify(body));
		};
		if (path === '/.well-known/openid-configuration') {
			if (provider.discoveryStatus) return json(provider.discoveryStatus, { error: 'down' });
			return json(200, {
				issuer: provider.issuer,
				authorization_endpoint: `${provider.issuer}/authorize`,
				token_endpoint: `${provider.issuer}/token`,
				userinfo_endpoint: `${provider.issuer}/userinfo`,
				...(provider.jwksUri === null
					? {}
					: { jwks_uri: provider.jwksUri ?? `${provider.issuer}/jwks` }),
				...(provider.endSessionEndpoint === null
					? {}
					: {
							end_session_endpoint: provider.endSessionEndpoint ?? `${provider.issuer}/end-session`
						}),
				response_types_supported: ['code'],
				subject_types_supported: ['public'],
				...(provider.signingAlgs?.length === 0
					? {}
					: {
							id_token_signing_alg_values_supported:
								provider.signingAlgs ??
								(provider.signWithClientSecret ? [provider.hmacAlg] : [provider.signingKey.alg])
						}),
				code_challenge_methods_supported: ['S256'],
				authorization_response_iss_parameter_supported: provider.issParameterSupported
			});
		}
		if (path === '/authorize' && req.method === 'GET') {
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			return res.end(signInPage(new URL(req.url ?? '/', 'http://x').searchParams));
		}
		if (path === '/authorize' && req.method === 'POST') {
			const form = new URLSearchParams(await readBody(req));
			const subject = form.get('login_subject') ?? '';
			const email = form.get('login_email') || undefined;
			form.delete('login_subject');
			form.delete('login_email');
			let issued: { code: string; state: string };
			let back: URL;
			try {
				back = new URL(form.get('redirect_uri') ?? '');
				issued = issueCode(form, {
					sub: subject,
					email,
					email_verified: email ? true : undefined,
					// Signed in just now, which a fresh sign-in check reads.
					auth_time: Math.floor(Date.now() / 1000)
				});
			} catch (err) {
				return json(400, { error: 'invalid_request', error_description: String(err) });
			}
			back.searchParams.set('code', issued.code);
			back.searchParams.set('state', issued.state);
			res.writeHead(302, { location: back.href });
			return res.end();
		}
		if (path === '/jwks') {
			if (provider.jwksHold) await provider.jwksHold;
			if (provider.jwksStatus) return json(provider.jwksStatus, { error: 'down' });
			return json(200, { keys: [...provider.keys.map(publicJwk), ...provider.extraJwks] });
		}
		if (path === '/token' && req.method === 'POST') {
			const form = new URLSearchParams(await readBody(req));
			const auth = req.headers.authorization;
			if (clientSecret) {
				// RFC 6749 2.3.1: each half form-encoded, then base64.
				const decoded = Buffer.from((auth ?? '').replace(/^Basic /, ''), 'base64').toString();
				const [id, secret] = decoded
					.split(':')
					.map((part) => decodeURIComponent(part.replace(/\+/g, ' ')));
				if (!auth?.startsWith('Basic ') || id !== clientId || secret !== clientSecret) {
					return json(401, { error: 'invalid_client' });
				}
			} else if (auth || form.get('client_id') !== clientId) {
				return json(401, { error: 'invalid_client' });
			}
			const pending = codes.get(form.get('code') ?? '');
			codes.delete(form.get('code') ?? '');
			if (!pending || form.get('grant_type') !== 'authorization_code') {
				return json(400, { error: 'invalid_grant' });
			}
			if (form.get('redirect_uri') !== pending.redirectUri) {
				return json(400, { error: 'invalid_grant', error_description: 'redirect_uri' });
			}
			const verifier = form.get('code_verifier') ?? '';
			const challenge = createHash('sha256').update(verifier).digest('base64url');
			if (challenge !== pending.codeChallenge) {
				return json(400, { error: 'invalid_grant', error_description: 'pkce' });
			}
			const withKid = !provider.omitKidFromToken;
			const hmacSecret = provider.hmacSecret ?? clientSecret;
			const idToken =
				provider.forgeIdTokens === 'unsigned'
					? unsignedJwt(pending.claims)
					: provider.forgeIdTokens === 'other-key'
						? signJwt(
								{ ...makeSigningKey(), kid: provider.signingKey.kid },
								pending.claims,
								withKid
							)
						: provider.signWithClientSecret && hmacSecret
							? signHmac(provider.hmacAlg, hmacSecret, pending.claims)
							: signJwt(provider.signingKey, pending.claims, withKid);
			const accessToken = b64url(randomBytes(16));
			accessTokens.set(accessToken, pending.userinfo ?? pending.claims);
			provider.issued.push(idToken, accessToken);
			return json(200, {
				access_token: accessToken,
				token_type: 'Bearer',
				expires_in: 300,
				id_token: idToken
			});
		}
		if (path === '/userinfo') {
			if (provider.userinfoDelayMs) {
				await new Promise((resolve) => setTimeout(resolve, provider.userinfoDelayMs));
			}
			const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
			const info = accessTokens.get(token);
			if (!info) return json(401, { error: 'invalid_token' });
			// The person's claims, without the ID token's own.
			const claims = { ...info };
			for (const key of ['iss', 'aud', 'iat', 'exp', 'nonce']) delete claims[key];
			return json(200, claims);
		}
		json(404, { error: 'not_found' });
	});
	await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
	provider.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return provider;
}
