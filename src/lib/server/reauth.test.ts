import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
	REAUTH_GRANT_COOKIE_OPTIONS,
	REAUTH_GRANT_TTL_MS,
	reauthGrantExpiry,
	sealReauthGrant
} from './reauth';
import { encryptSecret } from './crypto';

beforeAll(() => {
	process.env.APP_SECRET ||= 'reauth-unit-test-secret';
});

const NOW = 1_800_000_000_000;

describe('the provider re-confirmation grant', () => {
	it('is good for this account and session for five minutes', () => {
		const { value, expiresAt } = sealReauthGrant('u1', 's1', NOW);
		expect(expiresAt).toBe(NOW + REAUTH_GRANT_TTL_MS);
		expect(REAUTH_GRANT_TTL_MS).toBe(5 * 60 * 1000);
		expect(reauthGrantExpiry(value, 'u1', 's1', NOW)).toBe(expiresAt);
		expect(reauthGrantExpiry(value, 'u1', 's1', expiresAt - 1)).toBe(expiresAt);
		expect(reauthGrantExpiry(value, 'u1', 's1', expiresAt)).toBeNull();
	});

	it('is not asked for in a library on this computer, which has no password', () => {
		vi.stubEnv('LOCAL_LIBRARY', '1');
		expect(reauthGrantExpiry(undefined, 'u1', 's1', NOW)).toBeGreaterThan(NOW);
		vi.unstubAllEnvs();
	});

	it('is refused for another account or session', () => {
		const { value } = sealReauthGrant('u1', 's1', NOW);
		expect(reauthGrantExpiry(value, 'u2', 's1', NOW)).toBeNull();
		expect(reauthGrantExpiry(value, 'u1', 's2', NOW)).toBeNull();
	});

	it('is refused when missing, tampered with, or sealed for something else', () => {
		expect(reauthGrantExpiry(undefined, 'u1', 's1', NOW)).toBeNull();
		expect(reauthGrantExpiry('nonsense', 'u1', 's1', NOW)).toBeNull();
		const { value } = sealReauthGrant('u1', 's1', NOW);
		const [iv, tag, body] = value.split(':');
		const flipped = Buffer.from(body, 'base64');
		flipped[0] ^= 1;
		expect(
			reauthGrantExpiry([iv, tag, flipped.toString('base64')].join(':'), 'u1', 's1', NOW)
		).toBeNull();
		const lookalike = encryptSecret(
			JSON.stringify({ userId: 'u1', sessionId: 's1', expiresAt: NOW + 1000 })
		);
		expect(reauthGrantExpiry(lookalike, 'u1', 's1', NOW)).toBeNull();
	});

	// The callback that sets it is reached from the provider's site, and the
	// grant is first read on the redirect that follows. A Strict cookie is not
	// sent on that navigation, so the grant would never be seen.
	it('is sent on the navigation back from the provider', () => {
		expect(REAUTH_GRANT_COOKIE_OPTIONS).toEqual({
			path: '/',
			httpOnly: true,
			sameSite: 'lax',
			maxAge: 300
		});
	});
});
