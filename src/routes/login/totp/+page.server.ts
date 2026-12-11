import { fail, redirect } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import type { Actions, PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import { createSession, SESSION_COOKIE } from '#lib/server/auth';
import {
	checkSignInCode,
	consumeTotpChallenge,
	readTotpChallenge,
	TOTP_CHALLENGE_COOKIE,
	TOTP_CODE_LIMIT,
	TOTP_CODE_WINDOW_MS,
	TOTP_IP_LIMIT
} from '#lib/server/two-factor';
import { users } from '#lib/server/db/schema';
import { totpLockedEmail } from '#lib/server/email';
import { emailAccountOwner } from '#lib/server/oidc-email';
import { rateLimit } from '#lib/server/rate-limit';
import { logEvent } from '#lib/server/log';
import { formText } from '#lib/server/validation';
import { takeReturnTo } from '#lib/server/return-to';

// The second sign-in step. Reachable only with a valid challenge cookie, which
// the login form sets after the password checks out.
export const load: PageServerLoad = async ({ cookies }) => {
	if (!readTotpChallenge(cookies.get(TOTP_CHALLENGE_COOKIE))) {
		redirect(303, '/login');
	}
	return {};
};

export const actions: Actions = {
	default: async ({ request, cookies, getClientAddress }) => {
		const userId = readTotpChallenge(cookies.get(TOTP_CHALLENGE_COOKIE));
		if (!userId) {
			cookies.delete(TOTP_CHALLENGE_COOKIE, { path: '/' });
			redirect(303, '/login');
		}

		const data = await request.formData();
		const useRecovery = data.get('mode') === 'recovery';
		const code = formText(data, 'code').trim();
		if (!code) {
			return fail(400, { recovery: useRecovery, message: 'Enter a code.' });
		}

		const ip = getClientAddress();
		if (
			!rateLimit(`totp:ip:${ip}`, TOTP_IP_LIMIT, TOTP_CODE_WINDOW_MS).allowed ||
			!rateLimit(`totp:${userId}`, TOTP_CODE_LIMIT, TOTP_CODE_WINDOW_MS).allowed
		) {
			logEvent('warn', 'totp.rate_limited', { userId, ip });
			return fail(429, {
				recovery: useRecovery,
				message: 'Too many attempts. Wait a few minutes and try again.'
			});
		}

		// Checks the challenge cookie before spending anything, so a stale or
		// replayed cookie cannot burn a single-use recovery code. The cookie is
		// actually consumed below, once the code is accepted.
		const result = await checkSignInCode(db, userId, code, {
			recovery: useRecovery,
			challenge: cookies.get(TOTP_CHALLENGE_COOKIE)
		});
		if (result.status === 'expired') {
			cookies.delete(TOTP_CHALLENGE_COOKIE, { path: '/' });
			redirect(303, '/login');
		}
		if (result.status === 'locked') {
			logEvent('warn', 'totp.locked_out', { userId, ip });
			return fail(429, {
				recovery: useRecovery,
				message:
					'Too many wrong codes. Code entry is paused for this account; try again later, use a recovery code, or reset your password.'
			});
		}
		if (result.status === 'wrong') {
			logEvent('info', 'totp.failed', { userId, ip, recovery: useRecovery });
			if (result.lockedNow) {
				logEvent('warn', 'totp.locked', { userId, ip });
				const [owner] = await db
					.select({ email: users.email })
					.from(users)
					.where(eq(users.id, userId));
				if (owner) await emailAccountOwner(userId, totpLockedEmail(owner.email));
			}
			if (result.challengeSpent) cookies.delete(TOTP_CHALLENGE_COOKIE, { path: '/' });
			return fail(400, {
				recovery: useRecovery,
				message: result.challengeSpent
					? 'Too many wrong codes. Sign in again with your password.'
					: useRecovery
						? 'That recovery code is not valid or has been used.'
						: 'That code is not right. Check your app and try again.'
			});
		}

		// Spend the challenge now the code is accepted: a stale or replayed cookie
		// whose nonce no longer matches is refused even with a valid code.
		if (!(await consumeTotpChallenge(db, cookies.get(TOTP_CHALLENGE_COOKIE)))) {
			cookies.delete(TOTP_CHALLENGE_COOKIE, { path: '/' });
			redirect(303, '/login');
		}

		const session = await createSession(db, userId, {
			userAgent: request.headers.get('user-agent'),
			ip: getClientAddress()
		});
		cookies.delete(TOTP_CHALLENGE_COOKIE, { path: '/' });
		cookies.set(SESSION_COOKIE, session.token, {
			path: '/',
			httpOnly: true,
			sameSite: 'lax',
			expires: session.expiresAt
		});
		redirect(303, takeReturnTo(cookies) ?? '/');
	}
};
