import { beforeAll, describe, expect, it } from 'vitest';
import {
	challengeIsFor,
	oidcErrorMessage,
	oidcRedirectUri,
	oidcSettings,
	openOidcChallenge,
	sealOidcChallenge,
	type OidcChallenge
} from './oidc';
import { encryptSecret } from './crypto';

beforeAll(() => {
	process.env.APP_SECRET ||= 'oidc-unit-test-secret';
});

const NOW = 1_800_000_000_000;

function challenge(overrides: Partial<OidcChallenge> = {}): OidcChallenge {
	return {
		purpose: 'signin',
		userId: null,
		state: 'st',
		nonce: 'no',
		codeVerifier: 'cv',
		expiresAt: NOW + 10 * 60 * 1000,
		...overrides
	};
}

describe('OIDC challenge cookie', () => {
	it('opens what it sealed', () => {
		const c = challenge();
		expect(openOidcChallenge(sealOidcChallenge(c), NOW)).toEqual(c);
	});

	it('keeps the PKCE verifier out of view', () => {
		const sealed = sealOidcChallenge(challenge({ codeVerifier: 'very-secret-verifier' }));
		expect(sealed).not.toContain('very-secret-verifier');
		expect(Buffer.from(sealed.split(':')[2], 'base64').toString()).not.toContain('very-secret');
	});

	it('refuses a cookie past its expiry', () => {
		const c = challenge();
		expect(openOidcChallenge(sealOidcChallenge(c), c.expiresAt)).not.toBeNull();
		expect(openOidcChallenge(sealOidcChallenge(c), c.expiresAt + 1)).toBeNull();
	});

	it('refuses a missing, tampered or foreign value', () => {
		expect(openOidcChallenge(undefined, NOW)).toBeNull();
		expect(openOidcChallenge('', NOW)).toBeNull();
		const sealed = sealOidcChallenge(challenge());
		const [iv, tag, body] = sealed.split(':');
		const flipped = Buffer.from(body, 'base64');
		flipped[0] ^= 1;
		expect(openOidcChallenge([iv, tag, flipped.toString('base64')].join(':'), NOW)).toBeNull();
		// Sealed with the same key but not a challenge.
		expect(openOidcChallenge(encryptSecret(JSON.stringify(challenge())), NOW)).toBeNull();
		expect(openOidcChallenge(encryptSecret('smtp-password'), NOW)).toBeNull();
	});

	it('refuses an unknown purpose or a malformed field', () => {
		const seal = (value: object) =>
			encryptSecret(JSON.stringify({ k: 'oidc-challenge', ...challenge(), ...value }));
		expect(openOidcChallenge(seal({}), NOW)).not.toBeNull();
		expect(openOidcChallenge(seal({ purpose: 'admin' }), NOW)).toBeNull();
		expect(openOidcChallenge(seal({ state: '' }), NOW)).toBeNull();
		expect(openOidcChallenge(seal({ userId: 42 }), NOW)).toBeNull();
		expect(openOidcChallenge(seal({ expiresAt: 'later' }), NOW)).toBeNull();
	});

	it('binds a challenge to its purpose and account', () => {
		const signin = challenge();
		expect(challengeIsFor(signin, 'signin', null)).toBe(true);
		expect(challengeIsFor(signin, 'link', null)).toBe(false);
		expect(challengeIsFor(signin, 'signin', 'u1')).toBe(false);

		const link = challenge({ purpose: 'link', userId: 'u1' });
		expect(challengeIsFor(link, 'link', 'u1')).toBe(true);
		expect(challengeIsFor(link, 'link', 'u2')).toBe(false);
		expect(challengeIsFor(link, 'reauth', 'u1')).toBe(false);
		expect(challengeIsFor(link, 'signin', null)).toBe(false);
	});
});

describe('oidcSettings', () => {
	it('is off with nothing set', () => {
		expect(oidcSettings({})).toBeNull();
	});

	it('reads a confidential client', () => {
		const s = oidcSettings({
			OIDC_ISSUER: 'https://id.example.com',
			OIDC_CLIENT_ID: 'codex',
			OIDC_CLIENT_SECRET: 's3cret',
			OIDC_NAME: 'Pocket ID'
		});
		expect(s).toMatchObject({ clientId: 'codex', clientSecret: 's3cret', name: 'Pocket ID' });
		expect(s?.issuer.href).toBe('https://id.example.com/');
	});

	it('treats a missing secret as a public client and names the button by host', () => {
		const s = oidcSettings({ OIDC_ISSUER: 'https://id.example.com/', OIDC_CLIENT_ID: 'codex' });
		expect(s?.clientSecret).toBeNull();
		expect(s?.name).toBe('id.example.com');
	});

	it('is off when half set or malformed', () => {
		expect(oidcSettings({ OIDC_ISSUER: 'https://id.example.com' })).toBeNull();
		expect(oidcSettings({ OIDC_CLIENT_ID: 'codex' })).toBeNull();
		expect(oidcSettings({ OIDC_ISSUER: 'not a url', OIDC_CLIENT_ID: 'codex' })).toBeNull();
	});

	it('wants HTTPS except on this machine', () => {
		expect(oidcSettings({ OIDC_ISSUER: 'http://id.example.com', OIDC_CLIENT_ID: 'c' })).toBeNull();
		expect(
			oidcSettings({ OIDC_ISSUER: 'http://127.0.0.1:9000', OIDC_CLIENT_ID: 'c' })
		).not.toBeNull();
		expect(
			oidcSettings({ OIDC_ISSUER: 'http://localhost:9000', OIDC_CLIENT_ID: 'c' })
		).not.toBeNull();
	});
});

describe('oidcRedirectUri', () => {
	it('is the fixed callback on the public origin', () => {
		expect(oidcRedirectUri('https://codex.example.com')).toBe(
			'https://codex.example.com/login/oidc/callback'
		);
	});
});

describe('oidcErrorMessage', () => {
	it('shows only known codes', () => {
		expect(oidcErrorMessage(null, 'P')).toBeNull();
		expect(oidcErrorMessage('<script>', 'P')).toBeNull();
		expect(oidcErrorMessage('cancelled', 'Pocket ID')).toContain('Pocket ID');
	});

	it('matches the password form for refused accounts', () => {
		expect(oidcErrorMessage('suspended', 'P')).toBe('This account has been suspended.');
		expect(oidcErrorMessage('unapproved', 'P')).toBe('Your account is awaiting approval.');
		expect(oidcErrorMessage('unverified', 'P')).toBe(
			'Confirm your email address before signing in.'
		);
	});
});
