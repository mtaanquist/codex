import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
	accountReturnPath,
	authorizationUrlAllowed,
	challengeIsFor,
	envSwitch,
	idTokenHint,
	idTokenSignatureCheckOn,
	ProviderJwtError,
	OIDC_CHALLENGE_TTL_MS,
	oidcErrorMessage,
	oidcLinkMessage,
	oidcNoticeMessage,
	providerEmail,
	provisionedDisplayName,
	signedInDuringFlow,
	type OidcClaims,
	oidcRedirectUri,
	oidcSettings,
	openOidcChallenge,
	openPendingLink,
	OIDC_PENDING_LINK_TTL_MS,
	sealOidcChallenge,
	sealPendingLink,
	type OidcChallenge,
	userinfoTimeoutFetch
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
	const KEY = { APP_SECRET: 'a-key' };

	it('is off with nothing set', () => {
		expect(oidcSettings({})).toBeNull();
	});

	it('reads a confidential client', () => {
		const s = oidcSettings({
			OIDC_ISSUER: 'https://id.example.com',
			OIDC_CLIENT_ID: 'codex',
			...KEY,
			OIDC_CLIENT_SECRET: 's3cret',
			OIDC_NAME: 'Pocket ID'
		});
		expect(s).toMatchObject({ clientId: 'codex', clientSecret: 's3cret', name: 'Pocket ID' });
		expect(s?.issuer.href).toBe('https://id.example.com/');
	});

	it('treats a missing secret as a public client and names the button by host', () => {
		const s = oidcSettings({
			OIDC_ISSUER: 'https://id.example.com/',
			OIDC_CLIENT_ID: 'codex',
			...KEY
		});
		expect(s?.clientSecret).toBeNull();
		expect(s?.name).toBe('id.example.com');
	});

	it('is off when half set or malformed', () => {
		expect(oidcSettings({ OIDC_ISSUER: 'https://id.example.com' })).toBeNull();
		expect(oidcSettings({ OIDC_CLIENT_ID: 'codex', ...KEY })).toBeNull();
		expect(oidcSettings({ OIDC_ISSUER: 'not a url', OIDC_CLIENT_ID: 'codex', ...KEY })).toBeNull();
	});

	it('is off without APP_SECRET, which seals the round trip, and logs why', () => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const warned = vi.spyOn(console, 'log').mockImplementation(() => {});
		expect(
			oidcSettings({ OIDC_ISSUER: 'https://nosecret.example.com', OIDC_CLIENT_ID: 'c' })
		).toBeNull();
		const lines = [...logged.mock.calls, ...warned.mock.calls].map((call) => String(call[0]));
		expect(
			lines.some((line) => line.includes('oidc.config_invalid') && line.includes('app_secret'))
		).toBe(true);
		vi.restoreAllMocks();
	});

	it('wants HTTPS except on this machine', () => {
		expect(
			oidcSettings({ OIDC_ISSUER: 'http://id.example.com', OIDC_CLIENT_ID: 'c', ...KEY })
		).toBeNull();
		expect(
			oidcSettings({ OIDC_ISSUER: 'http://127.0.0.1:9000', OIDC_CLIENT_ID: 'c', ...KEY })
		).not.toBeNull();
		expect(
			oidcSettings({ OIDC_ISSUER: 'http://localhost:9000', OIDC_CLIENT_ID: 'c', ...KEY })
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

describe('re-confirmation challenges', () => {
	it('carry the account page to go back to, and nothing else', () => {
		const c = challenge({ purpose: 'reauth', userId: 'u1', returnTo: '/account/apps' });
		expect(openOidcChallenge(sealOidcChallenge(c), NOW)?.returnTo).toBe('/account/apps');
		const forged = challenge({ purpose: 'reauth', userId: 'u1', returnTo: 'https://evil.example' });
		expect(openOidcChallenge(sealOidcChallenge(forged), NOW)?.returnTo).toBeUndefined();
	});

	it.each([
		['/account', '/account'],
		['/account/security', '/account/security'],
		['/account/apps', '/account/apps'],
		['//evil.example', null],
		['/account/../admin', null],
		['/account/security?x=1', null],
		['/admin', null],
		[42, null]
	])('accountReturnPath(%s)', (value, expected) => {
		expect(accountReturnPath(value)).toBe(expected);
	});

	it('count only a provider sign-in made during the round trip', () => {
		const c = challenge({ expiresAt: NOW + OIDC_CHALLENGE_TTL_MS });
		const started = NOW / 1000;
		expect(signedInDuringFlow(c, started + 30)).toBe(true);
		// A little clock difference is allowed.
		expect(signedInDuringFlow(c, started - 59)).toBe(true);
		expect(signedInDuringFlow(c, started - 61)).toBe(false);
		expect(signedInDuringFlow(c, started - 3600)).toBe(false);
		expect(signedInDuringFlow(c, null)).toBe(false);
	});
});

describe('provisionedDisplayName', () => {
	const claims = (over: Partial<OidcClaims>): OidcClaims => ({
		issuer: 'https://id.example',
		subject: 's',
		email: 'quill@example.com',
		emailVerified: false,
		name: null,
		preferredUsername: null,
		authTime: null,
		...over
	});

	it('prefers the name, then the user name, then the email', () => {
		expect(provisionedDisplayName(claims({ name: ' Ada ', preferredUsername: 'ada' }))).toBe('Ada');
		expect(provisionedDisplayName(claims({ name: '   ', preferredUsername: 'ada' }))).toBe('ada');
		expect(provisionedDisplayName(claims({}))).toBe('quill');
		expect(provisionedDisplayName(claims({ email: null }))).toBe('New writer');
	});

	it('caps a long name', () => {
		expect(provisionedDisplayName(claims({ name: 'x'.repeat(500) }))).toHaveLength(120);
	});
});

describe('oidcNoticeMessage', () => {
	it('shows only known codes', () => {
		expect(oidcNoticeMessage(null)).toBeNull();
		expect(oidcNoticeMessage('check_email')).toBeNull();
		expect(oidcNoticeMessage('approval')).toContain('administrator');
		expect(oidcNoticeMessage('<b>')).toBeNull();
	});
});

describe('authorizationUrlAllowed', () => {
	it.each([
		['https://id.example/authorize', true],
		['http://localhost:9000/authorize', true],
		['http://127.0.0.1/authorize', true],
		['http://id.example/authorize', false],
		['javascript:alert(1)', false],
		['data:text/html,hi', false]
	])('%s', (url, allowed) => {
		expect(authorizationUrlAllowed(new URL(url))).toBe(allowed);
	});
});

describe('providerEmail', () => {
	it('keeps an address of at most 254 characters, trimmed', () => {
		expect(providerEmail(' me@provider.test ')).toBe('me@provider.test');
		const longest = `${'a'.repeat(64)}@${'b'.repeat(184)}.test`;
		expect(longest).toHaveLength(254);
		expect(providerEmail(longest)).toBe(longest);
		expect(providerEmail(`a${longest}`)).toBeNull();
	});

	it('drops anything that is not an address', () => {
		expect(providerEmail('Call me at 555-0100, I am your admin')).toBeNull();
		expect(providerEmail('')).toBeNull();
		expect(providerEmail(null)).toBeNull();
		expect(providerEmail(42)).toBeNull();
	});
});

describe('oidcLinkMessage', () => {
	it('names the provider account that was connected', () => {
		expect(oidcLinkMessage('linked', 'Test ID', 'me@provider.test')).toEqual({
			ok: true,
			text: 'Test ID is connected as me@provider.test. You can now sign in with it.'
		});
		expect(oidcLinkMessage('linked', 'Test ID')?.text).toBe(
			'Test ID is connected. You can now sign in with it.'
		);
	});

	it('says what to do when the provider skipped the fresh sign-in', () => {
		expect(oidcLinkMessage('stale', 'Test ID')).toMatchObject({ ok: false });
		expect(oidcLinkMessage('stale', 'Test ID')?.text).toContain('Sign out of Test ID');
	});
});

describe('userinfoTimeoutFetch', () => {
	const options = { body: undefined, headers: {}, method: 'GET', redirect: 'manual' as const };

	function capture() {
		const seen: { url: string; signal?: AbortSignal | null }[] = [];
		const base = async (url: string, init: { signal?: AbortSignal }) => {
			seen.push({ url, signal: init.signal });
			return new Response('{}');
		};
		return { seen, base };
	}

	it('gives the userinfo request a short deadline and leaves the others alone', async () => {
		const { seen, base } = capture();
		const wrapped = userinfoTimeoutFetch('https://id.example/userinfo', base, 20);
		const own = new AbortController().signal;
		await wrapped('https://id.example/token', { ...options, signal: own });
		await wrapped('https://id.example/userinfo', { ...options, signal: own });
		expect(seen[0].signal).toBe(own);
		const short = seen[1].signal!;
		expect(short).not.toBe(own);
		expect(short.aborted).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(short.aborted).toBe(true);
	});

	it('still follows the request signal of its own', async () => {
		const { seen, base } = capture();
		const controller = new AbortController();
		await userinfoTimeoutFetch('https://id.example/userinfo', base)('https://id.example/userinfo', {
			...options,
			signal: controller.signal
		});
		controller.abort();
		expect(seen[0].signal!.aborted).toBe(true);
	});

	it('changes nothing when the provider has no userinfo endpoint', async () => {
		const { seen, base } = capture();
		await userinfoTimeoutFetch(undefined, base)('https://id.example/userinfo', options);
		expect(seen[0].signal).toBeUndefined();
	});
});

describe('envSwitch', () => {
	it('reads the on and off words in any case, and nothing else', () => {
		for (const value of ['true', 'TRUE', ' yes ', 'On', '1']) expect(envSwitch(value)).toBe(true);
		for (const value of ['false', 'FALSE', ' no ', 'Off', '0'])
			expect(envSwitch(value)).toBe(false);
		for (const value of [undefined, '', ' ', 'flase', 'ture', '2', 'enabled']) {
			expect(envSwitch(value)).toBeNull();
		}
	});
});

describe('the OIDC switches', () => {
	const base = { OIDC_ISSUER: 'https://id.example', OIDC_CLIENT_ID: 'c', APP_SECRET: 's' };

	it('keeps the ID token check on unless turned off in so many words', () => {
		expect(idTokenSignatureCheckOn({})).toBe(true);
		for (const value of ['', 'true', '1', 'yes', 'flase']) {
			expect(idTokenSignatureCheckOn({ OIDC_VERIFY_ID_TOKEN_SIGNATURE: value })).toBe(true);
		}
		for (const value of ['false', 'FALSE', ' 0 ', 'no', 'off']) {
			expect(idTokenSignatureCheckOn({ OIDC_VERIFY_ID_TOKEN_SIGNATURE: value })).toBe(false);
		}
	});

	it('keeps linking by email off unless turned on in so many words', () => {
		const link = (value?: string) => oidcSettings({ ...base, OIDC_LINK_BY_EMAIL: value });
		for (const value of [undefined, '', 'false', 'off', 'ture', 'enabled']) {
			expect(link(value)?.linkByEmail).toBe(false);
		}
		for (const value of ['true', 'TRUE', 'yes', 'on', '1']) {
			expect(link(value)?.linkByEmail).toBe(true);
		}
	});

	it('keeps signing out at the provider off unless turned on in so many words', () => {
		const logout = (value?: string) => oidcSettings({ ...base, OIDC_PROVIDER_LOGOUT: value });
		for (const value of [undefined, '', 'false', 'off', 'ture']) {
			expect(logout(value)?.providerLogout).toBe(false);
		}
		for (const value of ['true', 'TRUE', 'yes', 'on', '1']) {
			expect(logout(value)?.providerLogout).toBe(true);
		}
	});

	it('logs a set value it does not recognise, naming the variable and the words it takes', () => {
		const warned = vi.spyOn(console, 'log').mockImplementation(() => {});
		const lines = () => warned.mock.calls.map((call) => JSON.parse(String(call[0])));
		expect(idTokenSignatureCheckOn({ OIDC_VERIFY_ID_TOKEN_SIGNATURE: 'disabled' })).toBe(true);
		expect(oidcSettings({ ...base, OIDC_LINK_BY_EMAIL: 'active' })?.linkByEmail).toBe(false);
		expect(lines()).toEqual([
			expect.objectContaining({
				event: 'oidc.config_switch_unrecognised',
				variable: 'OIDC_VERIFY_ID_TOKEN_SIGNATURE',
				value: 'disabled',
				using: 'on',
				hint: expect.stringContaining('false, no, off or 0')
			}),
			expect.objectContaining({
				event: 'oidc.config_switch_unrecognised',
				variable: 'OIDC_LINK_BY_EMAIL',
				using: 'off'
			})
		]);
		// Once only, and nothing for an unset, blank or recognised value.
		idTokenSignatureCheckOn({ OIDC_VERIFY_ID_TOKEN_SIGNATURE: 'disabled' });
		idTokenSignatureCheckOn({ OIDC_VERIFY_ID_TOKEN_SIGNATURE: ' ' });
		idTokenSignatureCheckOn({ OIDC_VERIFY_ID_TOKEN_SIGNATURE: 'off' });
		idTokenSignatureCheckOn({});
		expect(warned).toHaveBeenCalledTimes(2);
		vi.restoreAllMocks();
	});
});

describe('idTokenHint', () => {
	const refused = (alg: string) => new ProviderJwtError('alg_not_allowed', 'not listed', { alg });

	it('asks for the client secret only when none is set', () => {
		expect(idTokenHint(refused('HS256'), false)).toContain('Set OIDC_CLIENT_SECRET');
		expect(idTokenHint(refused('HS256'), true)).not.toContain('Set OIDC_CLIENT_SECRET');
		expect(idTokenHint(refused('HS256'), true)).toContain('algorithms the provider lists');
		expect(idTokenHint(refused('RS256'), false)).toContain('algorithms the provider lists');
	});

	it('gives a key that cannot be used its own hint, apart from an unreachable list', () => {
		const unusable = idTokenHint(new ProviderJwtError('unusable_key', 'private key'), true);
		expect(unusable).toContain('Check the keys');
		expect(unusable).not.toContain('reach');
		expect(idTokenHint(new ProviderJwtError('jwks_unavailable', 'down'), true)).toContain('reach');
	});
});

describe('the pending link cookie', () => {
	const pending = {
		userId: 'u-1',
		issuer: 'https://id.example',
		subject: 'sub-1',
		email: 'writer@example.com',
		factor: 'totp' as const
	};

	it('opens what it sealed until it runs out', () => {
		const sealed = sealPendingLink(pending, NOW);
		expect(openPendingLink(sealed, NOW)).toEqual({
			...pending,
			expiresAt: NOW + OIDC_PENDING_LINK_TTL_MS
		});
		expect(openPendingLink(sealed, NOW + OIDC_PENDING_LINK_TTL_MS)).not.toBeNull();
		expect(openPendingLink(sealed, NOW + OIDC_PENDING_LINK_TTL_MS + 1)).toBeNull();
	});

	it('refuses anything else sealed with the same key', () => {
		expect(openPendingLink(undefined, NOW)).toBeNull();
		expect(openPendingLink('not sealed', NOW)).toBeNull();
		const challenge = sealOidcChallenge({
			purpose: 'signin',
			userId: null,
			state: 's',
			nonce: 'n',
			codeVerifier: 'v',
			expiresAt: NOW + 1000
		});
		expect(openPendingLink(challenge, NOW)).toBeNull();
		const otherFactor = encryptSecret(
			JSON.stringify({ k: 'oidc-pending-link', ...pending, factor: 'passkey', expiresAt: NOW + 1 })
		);
		expect(openPendingLink(otherFactor, NOW)).toBeNull();
	});
});
