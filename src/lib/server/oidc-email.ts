import { eq } from 'drizzle-orm';
import { db } from './db';
import { users } from './db/schema';
import { securityChangeEmail, totpLockedEmail, totpWarningEmail, type EmailMessage } from './email';
import { queueEmail } from './jobs';
import { errorFields, logEvent } from './log';
import { effectiveSmtp } from './settings';

// Emails an account's owner about its security, when mail is set up: a message
// made for them, or one to make for the address the account has now. A failure is
// logged as account.notice_failed and never stops what the email is about.
export async function emailAccountOwner(
	userId: string,
	message: EmailMessage | ((to: string) => EmailMessage)
): Promise<void> {
	try {
		if (!(await effectiveSmtp(db))) return;
		if (typeof message !== 'function') return void (await queueEmail(message));
		const [owner] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
		if (owner) await queueEmail(message(owner.email));
	} catch (err) {
		logEvent('error', 'account.notice_failed', { userId, ...errorFields(err) });
	}
}

// Tells the owner that how their account is protected or reached was changed.
// Goes to the account's address now: for a requested email change, the old one.
export async function emailSecurityChange(
	userId: string,
	change: string,
	detail?: string
): Promise<void> {
	await emailAccountOwner(userId, (to) => securityChangeEmail(to, change, detail));
}

// Tells the owner about wrong two-factor codes on their account, when a miss
// locked code entry or reached the warning (see checkSignInCode).
export async function emailWrongCodes(userId: string, lockedNow: boolean): Promise<void> {
	await emailAccountOwner(userId, lockedNow ? totpLockedEmail : totpWarningEmail);
}
