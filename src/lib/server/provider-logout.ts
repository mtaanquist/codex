// Carries a finished sign-out from POST /logout to /logout/provider, which
// sends the browser on to the provider's sign-out page. The value is the
// provider's issuer, which is not secret; the page checks it against the
// configured provider again (see providerLogoutUrl).
export const PROVIDER_LOGOUT_COOKIE = 'oidc_logout';
export const PROVIDER_LOGOUT_COOKIE_OPTIONS = {
	path: '/logout',
	httpOnly: true,
	sameSite: 'lax',
	maxAge: 60
} as const;
