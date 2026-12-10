// Emails that carry a single-use link (verify, reset, sign-in, email change,
// deletion cancel). The request queues only the reserved token's id; the worker arms the
// token and writes the link at send time, so the raw token is never stored in
// the job queue.
import type { Database } from './auth.ts';
import { DELETION_GRACE_DAYS } from './account-deletion.ts';
import {
	accountDeletionEmail,
	emailChangeEmail,
	passwordResetEmail,
	signInLinkEmail,
	verificationEmail,
	type EmailMessage
} from './email.ts';
import { SIGN_IN_LINK_TTL_MINUTES } from './sign-in-link.ts';
import { armToken, type ArmResult, type TokenKind } from './tokens.ts';

export type TokenEmailJob = { tokenId: string; to: string; origin: string };

// What the email queue carries: a finished message, or a token email to build.
export type EmailJob = EmailMessage | TokenEmailJob;

// oidc_link tokens live in a cookie and are never emailed.
const BUILDERS: Record<
	Exclude<TokenKind, 'oidc_link'>,
	(to: string, token: string, origin: string) => EmailMessage
> = {
	email_verify: (to, token, origin) =>
		verificationEmail(to, `${origin}/verify-email?token=${token}`),
	password_reset: (to, token, origin) =>
		passwordResetEmail(to, `${origin}/reset-password?token=${token}`),
	sign_in: (to, token, origin) =>
		signInLinkEmail(to, `${origin}/login/link?token=${token}`, SIGN_IN_LINK_TTL_MINUTES),
	email_change: (to, token, origin) =>
		emailChangeEmail(to, `${origin}/confirm-email-change?token=${token}`),
	deletion_cancel: (to, token, origin) =>
		accountDeletionEmail(to, `${origin}/cancel-deletion?token=${token}`, DELETION_GRACE_DAYS)
};

export type ResolvedEmail =
	{ message: EmailMessage } | { skipped: Extract<ArmResult, { ok: false }>['reason'] };

// Turns a queued job into the message to send, or says why it is skipped: a
// token revoked before the send (a superseded email change or reset link)
// should not go out, and neither should one that expired while the send was
// retrying.
export async function resolveEmailJob(db: Database, job: EmailJob): Promise<ResolvedEmail> {
	if (!('tokenId' in job)) return { message: job };
	const armed = await armToken(db, job.tokenId);
	if (!armed.ok) return { skipped: armed.reason };
	if (armed.kind === 'oidc_link') return { skipped: 'revoked' };
	return { message: BUILDERS[armed.kind](job.to, armed.token, job.origin) };
}
