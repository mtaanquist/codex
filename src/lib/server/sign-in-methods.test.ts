import { describe, expect, it } from 'vitest';
import {
	anotherMethodRemains,
	identityRemoval,
	isConfiguredIssuer,
	type SignInMethods
} from './sign-in-methods';
import type { OidcSettings } from './oidc';

function methods(overrides: Partial<SignInMethods> = {}): SignInMethods {
	return { hasPassword: false, passkeyIds: [], identities: [], ...overrides };
}

const current = { id: 'id-current', usable: true };
const leftover = { id: 'id-leftover', usable: false };

describe('isConfiguredIssuer', () => {
	const settings = { issuer: new URL('https://id.example.com') } as OidcSettings;

	it('matches the configured issuer, give or take a trailing slash', () => {
		expect(isConfiguredIssuer('https://id.example.com', settings)).toBe(true);
		expect(isConfiguredIssuer('https://id.example.com/', settings)).toBe(true);
		expect(isConfiguredIssuer('https://old.example.com', settings)).toBe(false);
		expect(isConfiguredIssuer('https://id.example.com', null)).toBe(false);
	});
});

describe('anotherMethodRemains', () => {
	it('does not count an identity at a provider no longer configured', () => {
		expect(
			anotherMethodRemains(methods({ passkeyIds: ['p1'], identities: [leftover] }), {
				passkeyId: 'p1'
			})
		).toBe(false);
		expect(
			anotherMethodRemains(methods({ passkeyIds: ['p1'], identities: [current] }), {
				passkeyId: 'p1'
			})
		).toBe(true);
	});

	it('counts a password, or another passkey', () => {
		expect(
			anotherMethodRemains(methods({ hasPassword: true, passkeyIds: ['p1'] }), { passkeyId: 'p1' })
		).toBe(true);
		expect(anotherMethodRemains(methods({ passkeyIds: ['p1', 'p2'] }), { passkeyId: 'p1' })).toBe(
			true
		);
	});
});

describe('identityRemoval', () => {
	it('keeps the last usable identity of an account with no password, even with a passkey', () => {
		expect(
			identityRemoval(methods({ passkeyIds: ['p1'], identities: [current] }), current.id)
		).toBe('needs_password');
		expect(
			identityRemoval(methods({ passkeyIds: ['p1'], identities: [current, leftover] }), current.id)
		).toBe('needs_password');
	});

	it('lets an account with a password disconnect', () => {
		expect(identityRemoval(methods({ hasPassword: true, identities: [current] }), current.id)).toBe(
			'ok'
		);
	});

	it('lets a left-over identity go while a way in remains', () => {
		expect(identityRemoval(methods({ identities: [current, leftover] }), leftover.id)).toBe('ok');
		expect(
			identityRemoval(methods({ passkeyIds: ['p1'], identities: [leftover] }), leftover.id)
		).toBe('ok');
		expect(identityRemoval(methods({ identities: [leftover] }), leftover.id)).toBe('last_method');
	});
});
