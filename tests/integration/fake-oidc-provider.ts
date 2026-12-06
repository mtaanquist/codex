import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

// A small OpenID Connect provider for tests: discovery, a JWKS and a token
// endpoint on a loopback port. There is no login screen; a test plays the
// provider's part with authorize(), which hands out a code for the request the
// app sent the browser to, as if the person had signed in there.

export type IdTokenClaims = Record<string, unknown>;

type PendingCode = {
	redirectUri: string;
	codeChallenge: string;
	claims: IdTokenClaims;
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
	// Every id_token and code issued, so a test can check none were logged.
	issued: string[];
	authorize(authorizationUrl: string, claims: IdTokenClaims): { code: string; state: string };
	close(): Promise<void>;
};

function b64url(value: Buffer | string): string {
	return Buffer.from(value).toString('base64url');
}

function signJwt(privateKey: KeyObject, kid: string, claims: IdTokenClaims): string {
	const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
	const payload = b64url(JSON.stringify(claims));
	const signature = sign('sha256', Buffer.from(`${header}.${payload}`), privateKey);
	return `${header}.${payload}.${b64url(signature)}`;
}

async function readBody(req: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString('utf8');
}

export async function startFakeProvider(
	options: { clientId?: string; clientSecret?: string | null } = {}
): Promise<FakeProvider> {
	const clientId = options.clientId ?? 'codex-test';
	const clientSecret = options.clientSecret === undefined ? 'test-secret' : options.clientSecret;
	const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
	const kid = 'test-key';
	const codes = new Map<string, PendingCode>();
	const hits = new Map<string, number>();

	const provider: FakeProvider = {
		issuer: '',
		clientId,
		clientSecret,
		hits,
		discoveryStatus: 0,
		issParameterSupported: false,
		issued: [],
		authorize(authorizationUrl, claims) {
			const url = new URL(authorizationUrl);
			const params = url.searchParams;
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
				}
			});
			return { code, state: params.get('state') ?? '' };
		},
		close: () => new Promise((resolve) => server.close(() => resolve()))
	};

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
				jwks_uri: `${provider.issuer}/jwks`,
				response_types_supported: ['code'],
				subject_types_supported: ['public'],
				id_token_signing_alg_values_supported: ['RS256'],
				code_challenge_methods_supported: ['S256'],
				authorization_response_iss_parameter_supported: provider.issParameterSupported
			});
		}
		if (path === '/jwks') {
			return json(200, {
				keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }]
			});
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
			const idToken = signJwt(privateKey, kid, pending.claims);
			const accessToken = b64url(randomBytes(16));
			provider.issued.push(idToken, accessToken);
			return json(200, {
				access_token: accessToken,
				token_type: 'Bearer',
				expires_in: 300,
				id_token: idToken
			});
		}
		json(404, { error: 'not_found' });
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	provider.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return provider;
}
