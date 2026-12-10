import { db } from './db';
import type { EmailMessage } from './email';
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
