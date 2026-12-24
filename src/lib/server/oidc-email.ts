import { eq } from 'drizzle-orm';
import { db } from './db';
import { users } from './db/schema';
import { securityChangeEmail, type EmailMessage } from './email';
import { queueEmail } from './jobs';
import { errorFields, logEvent } from './log';
import { effectiveSmtp } from './settings';

// Emails an account's owner about its security, when mail is set up. A failure
// is logged as account.notice_failed and never stops what the email is about.
export async function emailAccountOwner(userId: string, message: EmailMessage): Promise<void> {
	try {
		if (await effectiveSmtp(db)) await queueEmail(message);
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
	const [owner] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
	if (owner) await emailAccountOwner(userId, securityChangeEmail(owner.email, change, detail));
}
