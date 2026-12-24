import { fail, redirect } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import type { Actions, PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import { createSession, SESSION_COOKIE } from '#lib/server/auth';
import {
	checkSignInCode,
	consumeTotpChallenge,
	isTotpLocked,
	readTotpChallenge,
	TOTP_CHALLENGE_COOKIE,
	TOTP_CODE_LIMIT,
	TOTP_CODE_WINDOW_MS,
	TOTP_IP_LIMIT,
	TOTP_LOCKED_MESSAGE,
	TOTP_LOCKED_NOW_MESSAGE
} from '#lib/server/two-factor';
import { users } from '#lib/server/db/schema';
import { totpLockedEmail, totpWarningEmail } from '#lib/server/email';
import { emailAccountOwner } from '#lib/server/oidc-email';
import { addressKey, rateLimit } from '#lib/server/rate-limit';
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
		const locked = () => {
			logEvent('warn', 'totp.locked_out', { userId, ip });
			return fail(429, { recovery: useRecovery, message: TOTP_LOCKED_MESSAGE });
		};
		const tooMany = () => {
			logEvent('warn', 'totp.rate_limited', { userId, ip });
			return fail(429, {
				recovery: useRecovery,
				message: 'Too many attempts. Wait a few minutes and try again.'
			});
		};
		if (!rateLimit(`totp:ip:${addressKey(ip)}`, TOTP_IP_LIMIT, TOTP_CODE_WINDOW_MS).allowed)
			return tooMany();
		// Recovery codes cannot be guessed and are the owner's way through a lock,
		// so only six-digit codes spend the account's budget, and only when the
		// lock lets them be tried; otherwise someone with the password could keep
		// it empty and shut the owner's recovery code out.
		if (!useRecovery) {
			if (await isTotpLocked(db, userId)) return locked();
			if (!rateLimit(`totp:${userId}`, TOTP_CODE_LIMIT, TOTP_CODE_WINDOW_MS).allowed) {
				return tooMany();
			}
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
		if (result.status === 'locked') return locked();
		if (result.status === 'wrong') {
			logEvent('info', 'totp.failed', { userId, ip, recovery: useRecovery });
			if (result.lockedNow || result.warnNow) {
				logEvent('warn', result.lockedNow ? 'totp.locked' : 'totp.warned', { userId, ip });
				const [owner] = await db
					.select({ email: users.email })
					.from(users)
					.where(eq(users.id, userId));
				const email = result.lockedNow ? totpLockedEmail : totpWarningEmail;
				if (owner) await emailAccountOwner(userId, email(owner.email));
			}
			if (result.challengeSpent) cookies.delete(TOTP_CHALLENGE_COOKIE, { path: '/' });
			return fail(400, {
				recovery: useRecovery,
				message: result.lockedNow
					? TOTP_LOCKED_NOW_MESSAGE
					: result.challengeSpent
						? 'Too many wrong codes. Sign in again with your password.'
						: useRecovery
							? 'That recovery code is not valid or has been used.'
							: 'That code is not right. Check your app and try again.'
			});
		}

		// Spend the challenge now the code is accepted: a stale or replayed cookie
		// whose nonce no longer matches is refused even with a valid code.
		// The account lock comes first, as a password change takes it: the change then
		// either ended the challenge or signs this session out.
		const session = await db.transaction(async (tx) => {
			await tx.select().from(users).where(eq(users.id, userId)).for('no key update');
			if (!(await consumeTotpChallenge(tx, cookies.get(TOTP_CHALLENGE_COOKIE)))) return null;
			return await createSession(tx, userId, {
				userAgent: request.headers.get('user-agent'),
				ip: getClientAddress()
			});
		});
		cookies.delete(TOTP_CHALLENGE_COOKIE, { path: '/' });
		if (!session) redirect(303, '/login');
		cookies.set(SESSION_COOKIE, session.token, {
			path: '/',
			httpOnly: true,
			sameSite: 'lax',
			expires: session.expiresAt
		});
		redirect(303, takeReturnTo(cookies) ?? '/');
	}
};
