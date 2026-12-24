import { fail, redirect } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import type { Actions, PageServerLoad, RequestEvent } from './$types';
import { db } from '#lib/server/db';
import { users } from '#lib/server/db/schema';
import {
	providerConnectedEmail,
	providerLinkFailedEmail,
	totpLockedEmail,
	totpWarningEmail
} from '#lib/server/email';
import { logEvent } from '#lib/server/log';
import { emailAccountOwner } from '#lib/server/oidc-email';
import { addressKey, rateLimit } from '#lib/server/rate-limit';
import {
	continueSignIn,
	LOGIN_ACCOUNT_LIMIT,
	LOGIN_IP_LIMIT,
	LOGIN_WINDOW_MS
} from '#lib/server/sign-in';
import { formText } from '#lib/server/validation';
import {
	checkLinkAnswer,
	claimLinkAttempt,
	confirmPendingLink,
	isConfiguredIssuer,
	linkConfirmFactor,
	OIDC_LINK_ATTEMPT_LIMIT,
	OIDC_PENDING_LINK_COOKIE,
	OIDC_PENDING_LINK_PATH,
	oidcSettings,
	openPendingLink,
	pendingLinkLive,
	refundLinkAttempt,
	signInWithIdentity,
	spendPendingLink,
	type OidcErrorCode,
	type PendingLink
} from '#lib/server/oidc';

// The confirm step of a first provider sign-in for an account kept out of
// automatic linking (see askToConfirmLink in the callback). Viewing it never
// links; only the form's POST does, with the right answers and a live
// pending link.

function backToLogin(cookies: RequestEvent['cookies'], code: OidcErrorCode): never {
	cookies.delete(OIDC_PENDING_LINK_COOKIE, { path: OIDC_PENDING_LINK_PATH });
	redirect(303, `/login?oidc_error=${code}`);
}

// At most one lockout email per account in this time.
const LOCKED_EMAIL_WINDOW_MS = 60 * 60 * 1000;

const providerName = () => oidcSettings()?.name ?? 'your sign-in provider';

// The pending link in the cookie while its token is live and linking by
// email is still on for the provider it came from, and what the account
// confirms with now; otherwise back to the sign-in page.
async function current(
	cookies: RequestEvent['cookies']
): Promise<{ pending: PendingLink; factor: 'password' | 'password_totp' }> {
	const pending = openPendingLink(cookies.get(OIDC_PENDING_LINK_COOKIE));
	if (!pending || !(await pendingLinkLive(db, pending))) backToLogin(cookies, 'expired');
	const settings = oidcSettings();
	if (!settings?.linkByEmail || !isConfiguredIssuer(pending.issuer, settings)) {
		backToLogin(cookies, 'unavailable');
	}
	const factor = await linkConfirmFactor(db, pending.userId);
	// The password was removed since the provider sign-in.
	if (!factor) backToLogin(cookies, 'unknown');
	return { pending, factor };
}

export const load: PageServerLoad = async ({ cookies }) => {
	const { pending, factor } = await current(cookies);
	return { factor, email: pending.email, providerName: providerName() };
};

export const actions: Actions = {
	default: async (event) => {
		const { request, cookies, getClientAddress } = event;
		const ip = getClientAddress();
		const { pending, factor } = await current(cookies);
		const { userId } = pending;
		const data = await request.formData();
		const password = formText(data, 'password');
		const code = formText(data, 'code').trim();
		if (!password || (factor === 'password_totp' && !code)) {
			return fail(400, {
				message:
					factor === 'password_totp' ? 'Enter your password and the code.' : 'Enter your password.'
			});
		}

		// The sign-in form's budgets, shared with it, on top of the pending
		// link's own cap on wrong answers.
		const allowed =
			rateLimit(`login:ip:${addressKey(ip)}`, LOGIN_IP_LIMIT, LOGIN_WINDOW_MS).allowed &&
			rateLimit(`login:${pending.email}`, LOGIN_ACCOUNT_LIMIT, LOGIN_WINDOW_MS).allowed;
		if (!allowed) {
			logEvent('warn', 'oidc.link_confirm_rate_limited', { userId, ip });
			return fail(429, { message: 'Too many attempts. Wait a few minutes and try again.' });
		}

		// Counted before the answer is checked, so parallel posts share the cap.
		const attempts = await claimLinkAttempt(db, pending);
		if (attempts === null) {
			// Used by a right answer, spent, or expired since current() looked.
			if (!(await pendingLinkLive(db, pending))) backToLogin(cookies, 'expired');
			// Live but at the cap: other answers are still being checked, and one
			// may yet be given back.
			logEvent('info', 'oidc.link_confirm_failed', { reason: 'answers_in_flight', userId, ip });
			return fail(429, { message: 'Too many attempts at once. Wait a moment and try again.' });
		}

		let answer: Awaited<ReturnType<typeof checkLinkAnswer>>;
		try {
			answer = await checkLinkAnswer(db, userId, factor, { password, code });
		} catch (err) {
			await refundLinkAttempt(db, pending);
			throw err;
		}
		// The code was not tried, so the attempt is given back. The caller is told
		// what a wrong answer is told, so it does not learn the password was right;
		// the owner hears of a lock by email.
		if (answer === 'code_limited' || answer === 'code_locked_out') {
			await refundLinkAttempt(db, pending);
			logEvent('warn', answer === 'code_limited' ? 'totp.rate_limited' : 'totp.locked_out', {
				userId,
				ip,
				via: 'oidc_link'
			});
			return fail(400, { message: 'That password or code is not right. Try again.' });
		}
		if (answer === 'code_locked' || answer === 'code_warned') {
			const locked = answer === 'code_locked';
			logEvent('warn', locked ? 'totp.locked' : 'totp.warned', { userId, ip, via: 'oidc_link' });
			// The account's address now, which may have changed since the link began.
			const [owner] = await db
				.select({ email: users.email })
				.from(users)
				.where(eq(users.id, userId));
			const email = locked ? totpLockedEmail : totpWarningEmail;
			if (owner) await emailAccountOwner(userId, email(owner.email));
		}
		if (answer === 'wrong' || answer === 'code_locked' || answer === 'code_warned') {
			logEvent('info', 'oidc.link_confirm_failed', {
				reason: 'wrong_answer',
				userId,
				factor,
				attempts,
				ip
			});
			if (attempts >= OIDC_LINK_ATTEMPT_LIMIT) {
				// Already used by a right answer posted alongside this one.
				if (!(await spendPendingLink(db, pending))) backToLogin(cookies, 'expired');
				logEvent('warn', 'oidc.link_confirm_locked', { userId, ip });
				// Each provider sign-in starts a fresh link, so someone repeating it
				// would otherwise send the owner one email per lockout. Per provider
				// account, so a second one trying still gets its own email.
				const key = `oidc-link-locked:${userId}:${pending.subject}`;
				if (rateLimit(key, 1, LOCKED_EMAIL_WINDOW_MS).allowed) {
					await emailAccountOwner(userId, providerLinkFailedEmail(pending.email, providerName()));
				}
				backToLogin(cookies, 'link_locked');
			}
			return fail(400, {
				message:
					factor === 'password_totp'
						? 'That password or code is not right. Try again.'
						: 'That password is not right. Try again.'
			});
		}

		const result = await confirmPendingLink(db, pending, factor);
		if (!result.ok) {
			logEvent('info', 'oidc.link_confirm_failed', { reason: result.reason, userId, ip });
			const reason = result.reason;
			backToLogin(
				cookies,
				reason === 'unverified' || reason === 'unapproved' || reason === 'suspended'
					? reason
					: reason === 'expired'
						? 'expired'
						: reason === 'changed'
							? 'link_changed'
							: 'unknown'
			);
		}
		cookies.delete(OIDC_PENDING_LINK_COOKIE, { path: OIDC_PENDING_LINK_PATH });
		logEvent('info', 'oidc.linked', {
			via: 'confirm',
			factor,
			userId,
			identityId: result.identityId,
			issuer: pending.issuer,
			ip
		});
		await emailAccountOwner(
			userId,
			providerConnectedEmail(pending.email, providerName(), { confirmed: true })
		);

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
