// The Account page's Security actions, and the re-confirmation they ask for.
import { error, fail, redirect, type ActionFailure, type Cookies } from '@sveltejs/kit';
import { agreedElsewhere, markSignedOut } from '#lib/server/provider-logout';
import { AGREED_ELSEWHERE, AGREED_FIELD } from '#lib/local-copies';
import { publicOrigin } from '#lib/server/origin';
import type { Actions } from './$types';
import { db } from '#lib/server/db';
import { isUuid } from '#lib/slug';
import {
	accountHasPassword,
	revokeOtherSessions,
	revokeOwnSession,
	setAccountPassword,
	startEmailChange
} from '#lib/server/account';
import { scheduleAccountDeletion } from '#lib/server/account-deletion';
import { SESSION_COOKIE } from '#lib/server/auth';
import { queueEmail } from '#lib/server/jobs';
import { secretsAvailable } from '#lib/server/crypto';
import {
	beginEnrollment,
	checkSignInCode,
	cancelPendingEnrollment,
	confirmEnrollment,
	disableTotp,
	isTotpEnabled,
	isTotpLocked,
	regenerateRecoveryCodes,
	TOTP_CODE_LIMIT,
	TOTP_CODE_WINDOW_MS,
	TOTP_LOCKED_MESSAGE
} from '#lib/server/two-factor';
import { removePasskey } from '#lib/server/passkeys';
import {
	checkReauth,
	REAUTH_GRANT_COOKIE,
	REAUTH_GRANT_COOKIE_OPTIONS,
	reauthRefusal
} from '#lib/server/reauth';
import { MIN_PASSWORD } from '#lib/password';
import { NO_WAY_TO_CONFIRM } from '#lib/reauth';
import { emailSecurityChange, emailWrongCodes } from '#lib/server/oidc-email';
import { rateLimit } from '#lib/server/rate-limit';
import { logEvent } from '#lib/server/log';
import {
	accountProvider,
	accountReturnPath,
	authorizationUrlAllowed,
	hasIdentityFor,
	OIDC_CHALLENGE_COOKIE,
	OIDC_COOKIE_OPTIONS,
	oidcConfiguration,
	oidcLinkMessage,
	oidcRedirectUri,
	oidcSettings,
	startOidcFlow,
	unlinkIdentity
} from '#lib/server/oidc';
import { formText } from '#lib/server/validation';
import { createPersonalToken, revokeGrant } from '#lib/server/mcp/oauth';
import {
	mcpAccountEnabled,
	mcpInstanceEnabled,
	setMcpAccountEnabled
} from '#lib/server/mcp/settings';

const NEEDS_PASSWORD_TO_DISCONNECT = 'Set a password first, then you can disconnect this.';

type ReauthEvent = {
	locals: App.Locals;
	cookies: Pick<Cookies, 'get'>;
};

// The sensitive actions ask who is there, so a bare session is not enough:
// the password (read from `field`), or a fresh sign-in with the outside
// provider, which leaves a grant cookie for a few minutes (see reauth.ts).
// Password attempts share one throttle across the actions, so a borrowed
// session cannot brute-force the password through them; passkey registration
// is gated the same way in its own API endpoint. Returns the failure to answer
// with, or null to go on.
// With `acknowledge`, a form sent in place of the password on a provider
// confirmation (reauthGrant, or no password typed) must also carry the "I
// understand" tick (see ReauthField): the confirm dialog that stands between
// one click and the action needs JavaScript. A typed password is checked as
// usual instead and needs no tick, so a form that shows the password field
// (the browser's clock may run out the grant before the server does) works.
async function reconfirm(
	event: ReauthEvent,
	data: FormData,
	scope: string,
	{ field = 'password', acknowledge = false }: { field?: string; acknowledge?: boolean } = {}
): Promise<ActionFailure<{ scope: string; message: string }> | null> {
	const userId = event.locals.user!.id;
	const outcome = await checkReauth(db, {
		userId,
		sessionId: event.locals.session!.id,
		cookies: event.cookies,
		password: formText(data, field),
		usedGrant: formText(data, 'reauthGrant') === '1'
	});
	if (outcome.status === 'ok') {
		// A grant only counts when no password was typed in its place (see
		// checkReauth), so a grant here always stands in for the password.
		if (acknowledge && outcome.via === 'grant' && formText(data, 'understood') !== 'on') {
			return fail(400, { scope, message: 'Tick "I understand" to go on.' });
		}
		return null;
	}
	const provider =
		outcome.status === 'needs_provider' || outcome.status === 'grant_expired'
			? await accountProvider(db, userId)
			: null;
	return fail(outcome.status === 'limited' ? 429 : 400, {
		scope,
		message: reauthRefusal(
			outcome,
			provider?.name ?? null,
			field === 'currentPassword'
				? 'That is not your current password.'
				: 'That password is not right.'
		)
	});
}

// Opening the account to outside programs (turning access on, making a
// personal access token) hands out a credential that outlives the session, and
// two-factor must not come off for someone who only has the password. So these
// ask who is there: the password or a fresh provider sign-in, and the
// authenticator code when two-factor is on, under the same limits as at sign-in.
// With `recovery` a recovery code does too, for an owner who lost the app.
// Returns the failure to answer with, or null to go on.
async function confirmIdentity(
	event: ReauthEvent,
	data: FormData,
	scope: string,
	{ acknowledge, recovery = false }: { acknowledge?: boolean; recovery?: boolean } = {}
) {
	const userId = event.locals.user!.id;
	const refused = await reconfirm(event, data, scope, { acknowledge });
	if (refused) return refused;
	if (!(await isTotpEnabled(db, userId))) return null;

	const code = formText(data, 'code').replace(/\s+/g, '');
	if (!code) {
		return fail(400, {
			scope,
			message: recovery
				? 'Enter the current code from your authenticator app, or a recovery code.'
				: 'Enter the current code from your authenticator app.'
		});
	}
	const codesLocked = () =>
		fail(429, {
			scope,
			message: recovery
				? TOTP_LOCKED_MESSAGE
				: 'Too many wrong codes. Code entry is paused for this account for up to 24 hours.'
		});
	const useRecovery = recovery && !/^\d{6}$/.test(code);
	// Recovery codes cannot be guessed, so as at sign-in they pass both limits.
	if (!useRecovery) {
		if (await isTotpLocked(db, userId)) return codesLocked();
		if (!rateLimit(`totp:${userId}`, TOTP_CODE_LIMIT, TOTP_CODE_WINDOW_MS).allowed) {
			return fail(429, {
				scope,
				message: 'Too many attempts. Wait a few minutes and try again.'
			});
		}
	}
	const result = await checkSignInCode(db, userId, code, { recovery: useRecovery });
	if (result.status === 'right') return null;
	if (result.status === 'locked') return codesLocked();
	if (result.status === 'wrong') {
		logEvent('info', 'totp.failed', { userId, recovery: useRecovery, via: 'account' });
		if (result.lockedNow || result.warnNow) {
			logEvent('warn', result.lockedNow ? 'totp.locked' : 'totp.warned', {
				userId,
				via: 'account'
			});
			await emailWrongCodes(userId, result.lockedNow);
		}
		if (result.lockedNow) return codesLocked();
	}
	return fail(400, {
		scope,
		message: recovery
			? 'That code is not right. Enter the six digits from your authenticator app, or a recovery code you have not used.'
			: 'That code is not right. Enter the current code from your authenticator app. Each code works once, so if you have just used this one, wait for the next.'
	});
}

// The Security section: two-factor, passkeys, re-confirmation, sign-in
// providers, email and password, sessions, connected apps and tokens.
export const securityActions = {
	startTotp: async ({ locals }) => {
		if (!secretsAvailable()) {
			return fail(503, {
				scope: 'totp',
				message: 'Two-factor authentication is not configured on this site.'
			});
		}
		const result = await beginEnrollment(db, locals.user!.id, locals.user!.email);
		if (!result.ok) return fail(400, { scope: 'totp', message: result.reason });
		// The load now sees a pending enrolment and renders the setup step.
		return { scope: 'totp', setupStarted: true };
	},
	confirmTotp: async ({ request, locals, cookies }) => {
		// Gated at the step that turns it on: a borrowed session that enrols its
		// own authenticator would lock the owner out, and a password reset does
		// not clear two-factor.
		const data = await request.formData();
		const refused = await reconfirm({ locals, cookies }, data, 'totp');
		if (refused) return refused;
		const result = await confirmEnrollment(db, locals.user!.id, formText(data, 'code'));
		if (!result.ok) return fail(400, { scope: 'totp', message: result.reason });
		return { scope: 'totp', recoveryCodes: result.recoveryCodes };
	},
	cancelTotp: async ({ locals }) => {
		// Server-side scoped to an unconfirmed setup: a confirmed enrolment
		// only comes off through the password-gated disable action.
		await cancelPendingEnrollment(db, locals.user!.id);
		return { scope: 'totp', cancelled: true };
	},
	disableTotp: async ({ request, locals, cookies }) => {
		const data = await request.formData();
		const refused = await confirmIdentity({ locals, cookies }, data, 'totp', {
			acknowledge: true,
			recovery: true
		});
		if (refused) return refused;
		if (await disableTotp(db, locals.user!.id)) {
			await emailSecurityChange(
				locals.user!.id,
				'Two-factor authentication was turned off for your account'
			);
		}
		return { scope: 'totp', disabled: true };
	},
	regenerateRecovery: async ({ request, locals, cookies }) => {
		const data = await request.formData();
		// Fresh recovery codes would turn two-factor off, so they need the same.
		const refused = await confirmIdentity({ locals, cookies }, data, 'totp', { recovery: true });
		if (refused) return refused;
		const codes = await regenerateRecoveryCodes(db, locals.user!.id);
		if (!codes) return fail(400, { scope: 'totp', message: 'Two-factor authentication is off.' });
		return { scope: 'totp', recoveryCodes: codes };
	},
	removePasskey: async ({ request, locals, cookies }) => {
		const data = await request.formData();
		// Removing a sign-in credential is guarded by the password, the same as
		// turning two-factor off: a borrowed session must not weaken sign-in.
		const refused = await reconfirm({ locals, cookies }, data, 'passkeys');
		if (refused) return refused;
		const id = formText(data, 'passkeyId');
		const removed = isUuid(id)
			? await removePasskey(db, locals.user!.id, id, locals.session!.id)
			: 'not_found';
		if (removed === 'last_method') {
			return fail(400, {
				scope: 'passkeys',
				message:
					'This is your only way to sign in. Set a password or add another passkey before you remove it.'
			});
		}
		if (removed !== 'removed') {
			return fail(400, { scope: 'passkeys', message: 'That passkey could not be removed.' });
		}
		return { scope: 'passkeys', removed: true };
	},
	// Re-confirming with the outside provider in place of the password: starts
	// a round trip that asks for a fresh sign-in there, and comes back to the
	// account section it was started from.
	startReauth: async ({ request, locals, url, cookies }) => {
		const userId = locals.user!.id;
		const data = await request.formData();
		const back = accountReturnPath(formText(data, 'return')) ?? '/account/security';
		const provider = await accountProvider(db, userId);
		const name = provider?.name ?? 'The provider';
		if (!provider?.connected) {
			return fail(400, {
				scope: 'reauth',
				message: (await accountHasPassword(db, userId))
					? 'No sign-in provider is connected to this account. Use your password instead.'
					: NO_WAY_TO_CONFIRM
			});
		}
		const config = await oidcConfiguration();
		const unavailable = () =>
			fail(503, {
				scope: 'reauth',
				message: `${name} is not available right now. Try again later.`
			});
		if (!config) return unavailable();
		const { url: target, cookie } = await startOidcFlow(config, {
			purpose: 'reauth',
			userId,
			redirectUri: oidcRedirectUri(publicOrigin(url)),
			// Ask for the person to sign in again, not a provider session that
			// happens to be open in this browser.
			extraParameters: { prompt: 'login', max_age: '0' },
			returnTo: back
		});
		if (!authorizationUrlAllowed(target)) return unavailable();
		cookies.set(OIDC_CHALLENGE_COOKIE, cookie, OIDC_COOKIE_OPTIONS);
		// The page navigates there, as for connectOidc.
		return { scope: 'reauth', continueTo: target.href };
	},
	// Connecting a provider adds a way in that skips the authenticator code, so
	// it asks for the password (or a fresh confirmation with the provider), and
	// the code when two-factor is on, before sending the browser to the
	// provider.
	connectOidc: async ({ request, locals, url, cookies }) => {
		const userId = locals.user!.id;
		const data = await request.formData();
		const denied = await confirmIdentity({ locals, cookies }, data, 'oidc');
		if (denied) return denied;
		const settings = oidcSettings();
		const name = settings?.name ?? 'The provider';
		const config = await oidcConfiguration(settings);
		if (!config) {
			return fail(503, { scope: 'oidc', message: oidcLinkMessage('unavailable', name)!.text });
		}
		if (await hasIdentityFor(db, userId, config.serverMetadata().issuer)) {
			return fail(400, { scope: 'oidc', message: oidcLinkMessage('already_linked', name)!.text });
		}
		const { url: target, cookie } = await startOidcFlow(config, {
			purpose: 'link',
			userId,
			redirectUri: oidcRedirectUri(publicOrigin(url)),
			// A fresh sign-in at the provider, so a provider session someone else
			// left open on this browser is not connected without a word. The
			// callback checks the provider did ask (signedInDuringFlow).
			extraParameters: { prompt: 'login', max_age: '0' }
		});
		// The page sends the browser to this address, so it must be a web
		// address at the provider, not some other kind of link.
		if (!authorizationUrlAllowed(target)) {
			return fail(503, { scope: 'oidc', message: oidcLinkMessage('unavailable', name)!.text });
		}
		cookies.set(OIDC_CHALLENGE_COOKIE, cookie, OIDC_COOKIE_OPTIONS);
		// The page policy's form-action 'self' stops some browsers following a
		// redirect off-site after a form post, so the page navigates there.
		return { scope: 'oidc', continueTo: target.href };
	},
	disconnectOidc: async ({ request, locals, cookies }) => {
		const userId = locals.user!.id;
		const data = await request.formData();
		// Guarded like removing a passkey: a borrowed session must not change how
		// the account signs in.
		const refused = await reconfirm({ locals, cookies }, data, 'oidc');
		if (refused) return refused;
		const id = formText(data, 'identityId');
		const result = isUuid(id) ? await unlinkIdentity(db, userId, id, locals.session!.id) : null;
		if (!result?.ok) {
			return fail(400, {
				scope: 'oidc',
				message:
					result?.reason === 'needs_password'
						? NEEDS_PASSWORD_TO_DISCONNECT
						: result?.reason === 'last_method'
							? 'Set a password or add a passkey before you disconnect this, so you can still sign in.'
							: 'That could not be disconnected.'
			});
		}
		logEvent('info', 'oidc.unlinked', { userId, identityId: id, issuer: result.issuer });
		// A confirmation from the provider no longer counts once it is gone.
		cookies.delete(REAUTH_GRANT_COOKIE, { path: REAUTH_GRANT_COOKIE_OPTIONS.path });
		return { scope: 'oidc', disconnected: true };
	},
	changeEmail: async ({ request, locals, url, cookies }) => {
		const data = await request.formData();
		const refused = await reconfirm({ locals, cookies }, data, 'email');
		if (refused) return refused;
		const result = await startEmailChange(db, locals.user!.id, formText(data, 'newEmail'));
		if (!result.ok) return fail(400, { scope: 'email', message: result.reason });
		// The old address first: once the change goes through, a reset no longer reaches it.
		await emailSecurityChange(
			locals.user!.id,
			'Someone asked to change the email address of your account',
			'If the change is confirmed from the new address, this address no longer signs in to your account or resets its password.'
		);
		await queueEmail({ tokenId: result.tokenId, to: result.newEmail, origin: publicOrigin(url) });
		return { scope: 'email', sent: true };
	},
	// Changes the password, or sets a first one for an account made through
	// the outside provider (confirmed with a fresh sign-in there).
	changePassword: async ({ request, locals, cookies }) => {
		const data = await request.formData();
		const newPassword = formText(data, 'newPassword');
		if (newPassword.length < MIN_PASSWORD) {
			return fail(400, {
				scope: 'password',
				message: `Use a password of at least ${MIN_PASSWORD} characters.`
			});
		}
		const refused = await reconfirm({ locals, cookies }, data, 'password', {
			field: 'currentPassword'
		});
		if (refused) return refused;
		const result = await setAccountPassword(db, locals.user!.id, locals.session!.id, newPassword);
		if (!result.ok) return fail(400, { scope: 'password', message: result.reason });
		await emailSecurityChange(locals.user!.id, 'A new password was set for your account');
		return { scope: 'password', saved: true };
	},
	// Revoking one session stays ungated on purpose, so a lost device can be
	// signed out quickly. Signing out all others is password-gated below.
	revokeSession: async ({ request, locals }) => {
		const data = await request.formData();
		const sessionId = formText(data, 'sessionId');
		if (sessionId === locals.session!.id) {
			return fail(400, { scope: 'sessions', message: 'Use sign out to end your current session.' });
		}
		await revokeOwnSession(db, locals.user!.id, sessionId);
		return { scope: 'sessions', saved: true };
	},
	revokeOthers: async ({ request, locals, cookies }) => {
		const data = await request.formData();
		const refused = await reconfirm({ locals, cookies }, data, 'sessions');
		if (refused) return refused;
		await revokeOtherSessions(db, locals.user!.id, locals.session!.id);
		return { scope: 'sessions', saved: true };
	},
	deleteAccount: async ({ request, locals, url, cookies, setHeaders }) => {
		const data = await request.formData();
		if (await agreedElsewhere(db, locals.user!.id, locals.session?.id, data.get(AGREED_FIELD)))
			return fail(409, { scope: 'delete', message: AGREED_ELSEWHERE });
		const refused = await reconfirm({ locals, cookies }, data, 'delete', { acknowledge: true });
		if (refused) return refused;
		const tokenId = await scheduleAccountDeletion(db, locals.user!.id);
		await queueEmail({ tokenId, to: locals.user!.email, origin: publicOrigin(url) });
		// The account is now deactivated; end the current session.
		cookies.delete(SESSION_COOKIE, { path: '/' });
		await markSignedOut(db, cookies, locals.user!.id, locals.session?.id, data.get(AGREED_FIELD));
		// As signing out does: pages the browser cached may hold the account's text.
		setHeaders({ 'clear-site-data': '"cache"' });
		redirect(303, '/login');
	},
	// Connected apps: the account's own switch for outside apps, and
	// disconnecting one. Turning the switch off disconnects them all.
	setExternalAccess: async ({ request, locals, cookies }) => {
		if (!(await mcpInstanceEnabled(db))) error(404, 'Not found');
		const data = await request.formData();
		const enabled = formText(data, 'enabled') === 'on';
		const userId = locals.user!.id;
		// Turning it off asks for nothing. Turning it on is what lets an app
		// in, so a signed-in browser alone is not enough.
		if (enabled && !(await mcpAccountEnabled(db, userId))) {
			const refused = await confirmIdentity({ locals, cookies }, data, 'access');
			if (refused) return refused;
		}
		await setMcpAccountEnabled(db, userId, enabled);
		return { scope: 'apps', saved: true };
	},
	revokeApp: async ({ request, locals }) => {
		const grantId = formText(await request.formData(), 'grantId');
		if (!isUuid(grantId) || !(await revokeGrant(db, locals.user!.id, grantId))) {
			return fail(400, { scope: 'apps', message: 'That app is not connected any more.' });
		}
		return { scope: 'apps', saved: true };
	},
	// A personal access token, for a program of the writer's own. It acts as
	// the writer does through an app, so making one re-checks the password,
	// and the second factor when the account has one. The token is in this
	// one response and nowhere after it.
	createToken: async ({ request, locals, cookies }) => {
		if (!(await mcpInstanceEnabled(db))) error(404, 'Not found');
		const userId = locals.user!.id;
		const data = await request.formData();
		const refused = await confirmIdentity({ locals, cookies }, data, 'tokens');
		if (refused) return refused;
		const created = await createPersonalToken(db, {
			userId,
			name: formText(data, 'name'),
			permissions: data.getAll('permission').map(String),
			expiresInDays: Number(formText(data, 'expiresInDays'))
		});
		if (!created.ok) return fail(400, { scope: 'tokens', message: created.reason });
		return { scope: 'tokens', token: created.token, tokenId: created.id };
	},
	revokePersonalToken: async ({ request, locals }) => {
		const grantId = formText(await request.formData(), 'grantId');
		if (!isUuid(grantId) || !(await revokeGrant(db, locals.user!.id, grantId))) {
			return fail(400, { scope: 'tokens', message: 'That token is already revoked.' });
		}
		return { scope: 'tokens', saved: true };
	}
} satisfies Actions;
