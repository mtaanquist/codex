import { eq } from 'drizzle-orm';
import { db } from './db';
import { users } from './db/schema';
import { totpLockedEmail, totpWarningEmail, type EmailMessage } from './email';
import { queueEmail } from './jobs';
import { errorFields, logEvent } from './log';
import { effectiveSmtp } from './settings';

// Emails an account's owner about its sign-in provider, when mail is set up.
// A failure is logged as oidc.link_email_failed and never stops the sign-in.
export async function emailAccountOwner(userId: string, message: EmailMessage): Promise<void> {
	try {
		if (await effectiveSmtp(db)) await queueEmail(message);
	} catch (err) {
		logEvent('error', 'oidc.link_email_failed', { userId, ...errorFields(err) });
	}
}

// Tells the owner about wrong two-factor codes on their account, when a miss
// locked code entry or reached the warning (see checkSignInCode).
export async function emailWrongCodes(userId: string, lockedNow: boolean): Promise<void> {
	// The account's address now, which may have changed since a sign-in began.
	const [owner] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
	const email = lockedNow ? totpLockedEmail : totpWarningEmail;
	if (owner) await emailAccountOwner(userId, email(owner.email));
}
