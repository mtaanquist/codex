// Transactional email. Sending happens in the worker. The SMTP relay is
// configured from the admin panel (stored in app_settings) or seeded from the
// environment; see settings.ts. With neither set, messages are logged instead
// of sent, which is what a self-host instance without mail or a dev box wants.
import type { Database } from './auth.ts';
import { effectiveSmtp, type SmtpConfig } from './settings.ts';

export type EmailMessage = { to: string; subject: string; text: string };

// nodemailer is loaded lazily so the app bundle does not pull it in just to
// build a message; only the worker, which actually sends, reaches this.
export async function sendEmail(db: Database, message: EmailMessage): Promise<void> {
	const config = await effectiveSmtp(db);
	if (!config) {
		console.log(
			`[email] not configured; would send:\n  To: ${message.to}\n  Subject: ${message.subject}\n\n${message.text}\n`
		);
		return;
	}
	await sendEmailWith(config, message);
}

// Sends with the given relay settings rather than the stored ones (the admin
// panel's test email, which tries what the form holds).
export async function sendEmailWith(config: SmtpConfig, message: EmailMessage): Promise<void> {
	const { createTransport } = await import('nodemailer');
	const transport = createTransport({
		host: config.host,
		port: config.port,
		secure: config.secure,
		auth: config.user ? { user: config.user, pass: config.password } : undefined
	});
	await transport.sendMail({
		from: config.from,
		to: message.to,
		subject: message.subject,
		text: message.text
	});
}

export function verificationEmail(to: string, link: string): EmailMessage {
	return {
		to,
		subject: 'Confirm your email address',
		text: [
			'Welcome to Codex.',
			'',
			'Open this link to confirm your email address:',
			link,
			'',
			'The link is good for 24 hours. If you did not create an account, you can ignore this message.'
		].join('\n')
	};
}

export function emailChangeEmail(to: string, link: string): EmailMessage {
	return {
		to,
		subject: 'Confirm your new email address',
		text: [
			'You asked to change the email address on your Codex account to this one.',
			'',
			'Open this link to confirm the change:',
			link,
			'',
			'The link is good for 24 hours. Until you confirm, your account keeps its current address. If you did not ask for this, you can ignore this message.'
		].join('\n')
	};
}

export function accountDeletionEmail(to: string, cancelLink: string, days: number): EmailMessage {
	return {
		to,
		subject: 'Your account is scheduled for deletion',
		text: [
			`Your Codex account is scheduled to be permanently deleted in ${days} days.`,
			'',
			'If you did not ask for this, or you have changed your mind, open this link to cancel and keep your account:',
			cancelLink,
			'',
			'Once the deletion runs, everything you have written is removed for good and cannot be recovered.'
		].join('\n')
	};
}

// Sent when a provider sign-in was connected to the account because the
// provider confirmed the same email address (OIDC_LINK_BY_EMAIL): straight
// away, which also ended the account's other access, or after the person
// confirmed with the account's password (confirmed: true), which ended none.
export function providerConnectedEmail(
	to: string,
	providerName: string,
	options: { confirmed?: boolean } = {}
): EmailMessage {
	const ifNotYou = `If it was not, sign in another way ("Forgot your password?" on the sign-in page sends a link that works even if you have no password), set or change your password in Account > Security, then disconnect ${providerName} there, and tell whoever runs this site.`;
	return {
		to,
		subject: `${providerName} was connected to your account`,
		text: options.confirmed
			? [
					`Someone signed in to Codex with a ${providerName} account that uses this email address and entered your Codex password, and your authenticator code if you use two-factor authentication, so that ${providerName} account was connected to your Codex account. You can now sign in with ${providerName}.`,
					'',
					`If this was you, there is nothing to do. ${ifNotYou}`
				].join('\n')
			: [
					`Someone signed in to Codex with a ${providerName} account that uses this email address, so that ${providerName} account was connected to your Codex account. You can now sign in with ${providerName}.`,
					'',
					'To keep your account safe, Codex also signed it out on your other devices, disconnected the apps connected to it, and ended its personal access tokens and sign-in links.',
					'',
					`If this was you, sign in again on your other devices and connect your apps again. ${ifNotYou}`
				].join('\n')
	};
}

// Sent when the step that connects a provider at its first sign-in took too
// many wrong answers and stopped.
export function providerLinkFailedEmail(to: string, providerName: string): EmailMessage {
	return {
		to,
		subject: `Someone could not connect ${providerName} to your account`,
		text: [
			`Someone signed in to Codex with a ${providerName} account that uses this email address and tried to connect it to your Codex account, but entered the wrong password or authenticator code too many times. Nothing was connected.`,
			'',
			`If this was you, sign in with ${providerName} again to have another try, or sign in another way and connect ${providerName} from Account > Security. If it was not, change your password in Account > Security, and tell whoever runs this site, since someone may have your ${providerName} account.`
		].join('\n')
	};
}

export function totpLockedEmail(to: string): EmailMessage {
	return {
		to,
		subject: 'Too many wrong two-factor codes on your account',
		text: [
			'Someone entered your Codex password, then the wrong two-factor code too many times. Code entry on your account is paused for a while, and each further run of wrong codes pauses it for longer.',
			'',
			'If this was not you, someone has your password: reset it now from the sign-in page, which also lifts the pause. You can still sign in with a recovery code.',
			'',
			'Until the pause ends, connecting a sign-in provider to your account will not work either, since it asks for a code too. To get in now, sign in with your password on the sign-in page and choose a recovery code at the code step, or reset your password.'
		].join('\n')
	};
}

export function totpWarningEmail(to: string): EmailMessage {
	return {
		to,
		subject: 'Wrong two-factor codes on your account',
		text: [
			'Someone entered your Codex password correctly, then wrong two-factor codes several times.',
			'',
			'If this was you, there is nothing to do. If it was not, someone has your password: change it in Account > Security, or reset it from the sign-in page.'
		].join('\n')
	};
}

export function signInLinkEmail(to: string, link: string, minutes: number): EmailMessage {
	return {
		to,
		subject: 'Your sign-in link',
		text: [
			'We received a request to sign in to Codex with a link.',
			'',
			'Open this link to sign in:',
			link,
			'',
			`The link is good for ${minutes} minutes and works once. If you did not ask for this, you can ignore this message. Nobody can sign in without the link.`
		].join('\n')
	};
}

export function passwordResetEmail(to: string, link: string): EmailMessage {
	return {
		to,
		subject: 'Reset your password',
		text: [
			'We received a request to reset your Codex password.',
			'',
			'Open this link to choose a new one:',
			link,
			'',
			'The link is good for 1 hour. If you did not ask for this, you can ignore this message and your password stays the same.'
		].join('\n')
	};
}
