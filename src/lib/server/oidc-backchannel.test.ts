import { beforeEach, describe, expect, it } from 'vitest';
import {
	LOGOUT_TOKEN_MAX_AGE_SECONDS,
	logoutTokenSeen,
	rememberLogoutToken,
	resetSeenLogoutTokens
} from './oidc-backchannel';

const ISSUER = 'https://id.example';

describe('logout token replay memory', () => {
	beforeEach(() => resetSeenLogoutTokens());

	it('knows a token only once it has been acted on', () => {
		const token = { issuer: ISSUER, jti: 'a' };
		expect(logoutTokenSeen(token, 0)).toBe(false);
		rememberLogoutToken(token, 0);
		expect(logoutTokenSeen(token, 1000)).toBe(true);
	});

	it('keys on the issuer as well as the jti', () => {
		rememberLogoutToken({ issuer: ISSUER, jti: 'a' }, 0);
		expect(logoutTokenSeen({ issuer: 'https://other.example', jti: 'a' }, 0)).toBe(false);
	});

	it('forgets a token once it is too old to pass the age check anyway', () => {
		const token = { issuer: ISSUER, jti: 'a' };
		rememberLogoutToken(token, 0);
		const pastAge = (LOGOUT_TOKEN_MAX_AGE_SECONDS + 61) * 1000;
		expect(logoutTokenSeen(token, LOGOUT_TOKEN_MAX_AGE_SECONDS * 1000)).toBe(true);
		expect(logoutTokenSeen(token, pastAge)).toBe(false);
	});

	it('stays bounded, dropping the oldest first', () => {
		for (let i = 0; i < 10_001; i++) rememberLogoutToken({ issuer: ISSUER, jti: `t${i}` }, 0);
		expect(logoutTokenSeen({ issuer: ISSUER, jti: 't0' }, 0)).toBe(false);
		expect(logoutTokenSeen({ issuer: ISSUER, jti: 't10000' }, 0)).toBe(true);
	});
});
