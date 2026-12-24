import { db } from './db';
import { logEvent } from './log';
import { emailWrongCodes } from './oidc-email';
import { rateLimit } from './rate-limit';
import {
	checkSignInCode,
	isTotpEnabled,
	isTotpLocked,
	TOTP_CODE_LIMIT,
	TOTP_CODE_WINDOW_MS,
	TOTP_LOCKED_MESSAGE
} from './two-factor';

// Asks a signed-in person for their authenticator code, for account changes a
// password alone must not make, under the same limits as at sign-in. With
// `recovery` a recovery code does too. Returns why it was refused, or null to go
// on: the code is right, or two-factor is off.
export async function accountCodeRefusal(
	userId: string,
	typed: string,
	{ recovery = false }: { recovery?: boolean } = {}
): Promise<{ status: 400 | 429; message: string } | null> {
	if (!(await isTotpEnabled(db, userId))) return null;

	const code = typed.replace(/\s+/g, '');
	if (!code) {
		return {
			status: 400,
			message: recovery
				? 'Enter the current code from your authenticator app, or a recovery code.'
				: 'Enter the current code from your authenticator app.'
		};
	}
	const codesLocked = () => ({
		status: 429 as const,
		message: recovery
			? TOTP_LOCKED_MESSAGE
			: 'Too many wrong codes. Code entry is paused for this account for up to 24 hours.'
	});
	const useRecovery = recovery && !/^\d{6}$/.test(code);
	// Recovery codes cannot be guessed, so as at sign-in they pass both limits.
	if (!useRecovery) {
		if (await isTotpLocked(db, userId)) return codesLocked();
		if (!rateLimit(`totp:${userId}`, TOTP_CODE_LIMIT, TOTP_CODE_WINDOW_MS).allowed) {
			return { status: 429, message: 'Too many attempts. Wait a few minutes and try again.' };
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
	return {
		status: 400,
		message: recovery
			? 'That code is not right. Enter the six digits from your authenticator app, or a recovery code you have not used. Each code works once, so if you have just used this one, wait for the next.'
			: 'That code is not right. Enter the current code from your authenticator app. Each code works once, so if you have just used this one, wait for the next.'
	};
}
