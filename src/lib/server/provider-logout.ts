import { LANDING_PARAM } from '#lib/local-copies';
import { isUuid } from '#lib/slug';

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

/** Where a sign-out or account deletion lands: path, with the token the
 * signing-out tab sent (LANDING_PARAM), so that page, in that tab, wipes the
 * account's device data again (signOutLanded). Anything not a token is left out. */
export function landingPath(path: string, token: FormDataEntryValue | null): string {
	return typeof token === 'string' && isUuid(token)
		? `${path}?${new URLSearchParams({ [LANDING_PARAM]: token })}`
		: path;
}
