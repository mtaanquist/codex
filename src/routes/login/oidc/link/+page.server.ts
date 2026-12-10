import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad, RequestEvent } from './$types';
import { db } from '#lib/server/db';
import { logEvent } from '#lib/server/log';
import { rateLimit } from '#lib/server/rate-limit';
import {
	continueSignIn,
	LOGIN_ACCOUNT_LIMIT,
	LOGIN_IP_LIMIT,
	LOGIN_WINDOW_MS
} from '#lib/server/sign-in';
import { TOTP_CODE_LIMIT, TOTP_CODE_WINDOW_MS } from '#lib/server/two-factor';
import { formText } from '#lib/server/validation';
import {
	checkLinkFactor,
	confirmPendingLink,
	OIDC_PENDING_LINK_COOKIE,
	OIDC_PENDING_LINK_PATH,
	oidcSettings,
	openPendingLink,
	signInWithIdentity,
	type OidcErrorCode
} from '#lib/server/oidc';

// The confirm step of a first provider sign-in for an account kept out of
// automatic linking (see askToConfirmLink in the callback). Viewing it never
// links; only the form's POST does, with the right answer and the sealed
// pending link the callback left.

function backToLogin(cookies: RequestEvent['cookies'], code: OidcErrorCode): never {
	cookies.delete(OIDC_PENDING_LINK_COOKIE, { path: OIDC_PENDING_LINK_PATH });
	redirect(303, `/login?oidc_error=${code}`);
}

export const load: PageServerLoad = async ({ cookies }) => {
	const pending = openPendingLink(cookies.get(OIDC_PENDING_LINK_COOKIE));
	if (!pending) backToLogin(cookies, 'expired');
	return {
		factor: pending.factor,
		email: pending.email,
		providerName: oidcSettings()?.name ?? 'your sign-in provider'
	};
};

export const actions: Actions = {
	default: async (event) => {
		const { request, cookies, getClientAddress } = event;
		const ip = getClientAddress();
		const pending = openPendingLink(cookies.get(OIDC_PENDING_LINK_COOKIE));
		if (!pending) {
			logEvent('info', 'oidc.link_confirm_failed', { reason: 'expired', ip });
			backToLogin(cookies, 'expired');
		}
		const { userId, factor } = pending;
		const answer = formText(await request.formData(), factor === 'totp' ? 'code' : 'password');
		const trimmed = factor === 'totp' ? answer.trim() : answer;
		if (!trimmed) {
			return fail(400, {
				message: factor === 'totp' ? 'Enter a code.' : 'Enter your password.'
			});
		}

		// The same budgets as the sign-in form and the two-factor step, shared
		// with them, so this step adds no extra guesses.
		const allowed =
			rateLimit(`login:ip:${ip}`, LOGIN_IP_LIMIT, LOGIN_WINDOW_MS).allowed &&
			(factor === 'totp'
				? rateLimit(`totp:${userId}`, TOTP_CODE_LIMIT, TOTP_CODE_WINDOW_MS).allowed
				: rateLimit(`login:${pending.email}`, LOGIN_ACCOUNT_LIMIT, LOGIN_WINDOW_MS).allowed);
		if (!allowed) {
			logEvent('warn', 'oidc.link_confirm_rate_limited', { userId, factor, ip });
			return fail(429, { message: 'Too many attempts. Wait a few minutes and try again.' });
		}

		if (!(await checkLinkFactor(db, pending, trimmed))) {
			logEvent('info', 'oidc.link_confirm_failed', { reason: 'wrong_answer', userId, factor, ip });
			return fail(400, {
				message:
					factor === 'totp'
						? 'That code is not right. Check your app and try again.'
						: 'That password is not right. Try again.'
			});
		}

		const result = await confirmPendingLink(db, pending);
		if (!result.ok) {
			logEvent('info', 'oidc.link_confirm_failed', { reason: result.reason, userId, ip });
			const gate = result.reason;
			backToLogin(
				cookies,
				gate === 'unverified' || gate === 'unapproved' || gate === 'suspended' ? gate : 'unknown'
			);
		}
		cookies.delete(OIDC_PENDING_LINK_COOKIE, { path: OIDC_PENDING_LINK_PATH });
		// Logged as a connect from Account > Security is; the owner answered
		// for the account, so nothing else ends and no email goes out.
		logEvent('info', 'oidc.linked', {
			via: 'confirm',
			factor,
			userId,
			identityId: result.identityId,
			issuer: pending.issuer,
			ip
		});

		const signIn = await signInWithIdentity(db, pending.issuer, pending.subject);
		if (signIn.status !== 'ok') {
			logEvent('info', 'login.failed', { via: 'oidc', reason: signIn.status, ip });
			backToLogin(
				cookies,
				signIn.status === 'unknown' || signIn.status === 'invalid' ? 'failed' : signIn.status
			);
		}
		const next = await continueSignIn(db, signIn.user.id, event, 'oidc', {
			identity: { issuer: pending.issuer, subject: pending.subject }
		});
		if (!next) {
			logEvent('info', 'login.failed', { via: 'oidc', reason: 'identity_removed', ip });
			backToLogin(cookies, 'failed');
		}
		redirect(303, next);
	}
};
