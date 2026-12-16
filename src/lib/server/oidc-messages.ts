// What the Security and login pages say about a sign-in through the provider:
// the link-result cookie and the codes it may hold, and the notices.
import { ACCOUNT_GATE_MESSAGES } from './sign-in.ts';

// What the Security page says after a connect attempt comes back from the
// provider. The callback leaves the code in a short-lived cookie that the
// page reads once, so a link cannot put a result on the page; the cookie only
// ever holds one of these codes.
export type OidcLinkCode =
	| 'linked'
	| 'stale'
	| 'no_auth_time'
	| 'taken'
	| 'already_linked'
	| 'expired'
	| 'cancelled'
	| 'failed'
	| 'unavailable'
	| 'rate_limited';

export const OIDC_LINK_RESULT_COOKIE = 'oidc_link_result';
export const OIDC_LINK_RESULT_COOKIE_OPTIONS = {
	path: '/account',
	httpOnly: true,
	sameSite: 'lax',
	maxAge: 60
} as const;

const LINK_CODES: ReadonlySet<string> = new Set([
	'linked',
	'stale',
	'no_auth_time',
	'taken',
	'already_linked',
	'expired',
	'cancelled',
	'failed',
	'unavailable',
	'rate_limited'
]);

// Reads and clears the result cookie: the code, or null when there is none.
export function takeOidcLinkResult(cookies: {
	get(name: string): string | undefined;
	delete(name: string, opts: { path: string }): void;
}): OidcLinkCode | null {
	const value = cookies.get(OIDC_LINK_RESULT_COOKIE);
	if (value === undefined) return null;
	cookies.delete(OIDC_LINK_RESULT_COOKIE, { path: OIDC_LINK_RESULT_COOKIE_OPTIONS.path });
	return LINK_CODES.has(value) ? (value as OidcLinkCode) : null;
}

// email: the connected identity's, named after 'linked' so the person can see
// which provider account it was.
export function oidcLinkMessage(
	code: string | null,
	providerName: string,
	email: string | null = null
): { ok: boolean; text: string } | null {
	switch (code) {
		case 'linked':
			return {
				ok: true,
				text: email
					? `${providerName} is connected as ${email}. You can now sign in with it.`
					: `${providerName} is connected. You can now sign in with it.`
			};
		case 'stale':
			return {
				ok: false,
				text: `${providerName} did not ask you to sign in again, so it was not connected. Sign out of ${providerName}, then try again.`
			};
		case 'no_auth_time':
			return {
				ok: false,
				text: `${providerName} did not say when you signed in, so it was not connected. Ask whoever runs this site to check the ${providerName} settings.`
			};
		case 'taken':
			return {
				ok: false,
				text: `That ${providerName} account is already connected to another account here. To connect it to this account, sign in to the other account and disconnect it there first.`
			};
		case 'already_linked':
			return {
				ok: false,
				text: `This account is already connected to ${providerName}. Disconnect it first to connect a different ${providerName} account.`
			};
		case 'expired':
			return {
				ok: false,
				text: 'Connecting took too long or was started in another tab. Start again.'
			};
		case 'cancelled':
			return { ok: false, text: `Connecting ${providerName} was cancelled.` };
		case 'failed':
			return { ok: false, text: `Connecting ${providerName} did not work. Try again.` };
		case 'unavailable':
			return {
				ok: false,
				text: `${providerName} is not available right now. Try again later.`
			};
		case 'rate_limited':
			return {
				ok: false,
				text: 'Too many sign-in attempts. Wait a few minutes and try again.'
			};
		default:
			return null;
	}
}

// ---------- What the login page says ----------

// After a new account is made through the provider and waits for approval,
// the login page says so.
export type OidcNoticeCode = 'approval';

export function oidcNoticeMessage(code: string | null): string | null {
	switch (code) {
		case 'approval':
			return 'Your account has been created. An administrator reviews it before you can sign in.';
		default:
			return null;
	}
}

// The callback sends the browser back to the login page with one of these
// codes and the page shows the matching text. Only these codes are shown, so
// the address cannot put text of its own on the page.
export type OidcErrorCode =
	| 'unavailable'
	| 'expired'
	| 'cancelled'
	| 'failed'
	| 'unknown'
	| 'rate_limited'
	| 'invite_only'
	| 'no_email'
	| 'email_unverified'
	| 'link_locked'
	| 'link_changed'
	| keyof typeof ACCOUNT_GATE_MESSAGES;

export function oidcErrorMessage(code: string | null, providerName: string): string | null {
	switch (code) {
		case 'unavailable':
			return `Signing in with ${providerName} is not available right now. Try again later, or sign in another way.`;
		case 'expired':
			return 'That sign-in took too long or was started in another tab. Start again.';
		case 'cancelled':
			return `Signing in with ${providerName} was cancelled.`;
		case 'failed':
			return `Signing in with ${providerName} did not work. Try again.`;
		case 'unknown':
			// The same text whether or not an account here uses that email, so the
			// page says no more than the password form does about who has one.
			return `No account here is connected to that ${providerName} account. If you already have an account, sign in another way, then connect ${providerName} from Account > Security.`;
		case 'rate_limited':
			return 'Too many sign-in attempts. Wait a few minutes and try again.';
		case 'invite_only':
			return `No account here is connected to that ${providerName} account, and new accounts need an invite code. Sign up with your invite code first, then connect ${providerName} from Account > Security. If you already have an account, sign in another way and connect it there.`;
		case 'email_unverified':
			return `${providerName} has not confirmed your email address, so no account could be made. Confirm your email address at ${providerName} and try again, or create an account with a password and connect ${providerName} from Account > Security afterwards.`;
		case 'link_changed':
			return `Your account's email address or sign-in settings changed while you were connecting ${providerName}, so it was not connected. Sign in another way, then connect ${providerName} from Account > Security.`;
		case 'link_locked':
			return `Too many wrong answers, so ${providerName} was not connected. Sign in another way, then connect ${providerName} from Account > Security.`;
		case 'no_email':
			return `${providerName} did not share an email address, so no account could be made. Allow it to share your email address and try again.`;
		case 'unverified':
		case 'unapproved':
		case 'suspended':
			return ACCOUNT_GATE_MESSAGES[code];
		default:
			return null;
	}
}
