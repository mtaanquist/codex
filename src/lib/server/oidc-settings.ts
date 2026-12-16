// The provider's settings from the environment, the switches and timeouts the
// sign-in uses, and the helpers the other oidc-* modules share.
import { logEvent } from './log.ts';

export type OidcSettings = {
	issuer: URL;
	clientId: string;
	// Unset means a public client, which relies on PKCE alone.
	clientSecret: string | null;
	// The button label: "Sign in with <name>".
	name: string;
	// OIDC_LINK_BY_EMAIL: connect a new identity to the account with the same
	// verified email (see linkByVerifiedEmail).
	linkByEmail: boolean;
	// OIDC_PROVIDER_LOGOUT: signing out of Codex also signs out at the
	// provider, for sessions that signed in through it (see providerLogoutUrl).
	providerLogout: boolean;
};

// The provider settings, or null when OIDC is not set up. A half-set or
// malformed configuration logs once and reads as not set up, so the login page
// keeps working. The round trip's cookie is sealed with APP_SECRET (see
// crypto.ts), so without it OIDC is off too.
export function oidcSettings(env: NodeJS.ProcessEnv = process.env): OidcSettings | null {
	const issuerText = env.OIDC_ISSUER?.trim();
	const clientId = env.OIDC_CLIENT_ID?.trim();
	if (!issuerText && !clientId) return null;
	let issuer: URL | null = null;
	try {
		if (issuerText) issuer = new URL(issuerText);
	} catch {
		issuer = null;
	}
	if (!issuer || !clientId || !issuerAllowed(issuer)) {
		warnOnce('oidc.config_invalid', {
			reason: !issuer ? 'issuer' : !clientId ? 'client_id' : 'issuer_not_https'
		});
		return null;
	}
	if (!env.APP_SECRET) {
		warnOnce('oidc.config_invalid', { reason: 'app_secret' });
		return null;
	}
	return {
		issuer,
		clientId,
		clientSecret: env.OIDC_CLIENT_SECRET?.trim() || null,
		name: env.OIDC_NAME?.trim() || issuer.host,
		linkByEmail: switchFromEnv(env, 'OIDC_LINK_BY_EMAIL', false),
		providerLogout: switchFromEnv(env, 'OIDC_PROVIDER_LOGOUT', false)
	};
}

// How the OIDC on/off variables are read: true, yes, on or 1 is on, and
// false, no, off or 0 is off, in any case. Null for anything else (unset, or
// a typo), which each caller turns into its safe default: OIDC_LINK_BY_EMAIL
// and OIDC_PROVIDER_LOGOUT stay off and OIDC_VERIFY_ID_TOKEN_SIGNATURE stays
// on.
export function envSwitch(value: string | undefined): boolean | null {
	const word = value?.trim().toLowerCase();
	if (word === 'true' || word === 'yes' || word === 'on' || word === '1') return true;
	if (word === 'false' || word === 'no' || word === 'off' || word === '0') return false;
	return null;
}

// One OIDC switch from the environment, or fallback when it is unset or not
// an on or off word. A set value that is not one is logged once, so a typo
// that leaves the default in place does not go unnoticed.
export function switchFromEnv(
	env: NodeJS.ProcessEnv,
	name: 'OIDC_LINK_BY_EMAIL' | 'OIDC_PROVIDER_LOGOUT' | 'OIDC_VERIFY_ID_TOKEN_SIGNATURE',
	fallback: boolean
): boolean {
	const value = env[name];
	const on = envSwitch(value);
	if (on !== null) return on;
	if (value?.trim()) {
		warnOnce('oidc.config_switch_unrecognised', {
			variable: name,
			value,
			using: fallback ? 'on' : 'off',
			hint: `Set ${name} to true, yes, on or 1 to turn it on, or false, no, off or 0 to turn it off.`
		});
	}
	return fallback;
}

// HTTPS only, except a provider on this machine, for trying it out locally.
function issuerAllowed(issuer: URL): boolean {
	if (issuer.protocol === 'https:') return true;
	return issuer.protocol === 'http:' && isLoopback(issuer.hostname);
}

// Whether the authorization address the provider's discovery gave is one a
// page may send the browser to: the same rule as the issuer, so never a
// javascript: or other non-web link.
export function authorizationUrlAllowed(url: URL): boolean {
	return issuerAllowed(url);
}

export function isLoopback(hostname: string): boolean {
	return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

const warned = new Set<string>();
export function warnOnce(event: string, fields: Record<string, unknown>) {
	const key = `${event}:${JSON.stringify(fields)}`;
	if (warned.has(key)) return;
	warned.add(key);
	logEvent('warn', event, fields);
}

// Timeouts of the requests to the provider.
export const DISCOVERY_TIMEOUT_SECONDS = 5;
// The userinfo request is only a fallback for a missing email, and a sign-in
// goes on without its answer, so it waits less than the other requests.
export const USERINFO_TIMEOUT_MS = 2000;
// After a failed discovery, the button stays hidden this long before the next
// try, so a provider that is down is not asked again on every page view.
export const DISCOVERY_RETRY_MS = 60 * 1000;
// The login page waits at most this long for a first discovery.
export const LOGIN_PAGE_WAIT_MS = 2000;
