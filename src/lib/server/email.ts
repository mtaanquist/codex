// Transactional email. Sending happens in the worker. The SMTP relay is
// configured from the admin panel (stored in app_settings) or seeded from the
// environment; see settings.ts. With neither set, messages are logged instead
// of sent, which is what a self-host instance without mail or a dev box wants.
// Each message is built once as EmailContent, a plain-data outline that rides
// the job queue; the text part comes from it, and the HTML part is drawn from
// it at send time in the recipient's accent colour.
import { eq } from 'drizzle-orm';
import { DEFAULT_ACCENT, normaliseAccent } from '../appearance.ts';
import { accentFill } from '../contrast.ts';
import { escapeHtml } from '../page-setup.ts';
import type { Database } from './auth.ts';
import { users } from './db/schema.ts';
import { errorFields, logEvent } from './log.ts';
import { effectiveSmtp, type SmtpConfig } from './settings.ts';

type EmailBlock =
	| { p: string; muted?: boolean }
	| { button: string; href: string }
	| { note: string }
	| { items: { title: string; quote?: string; href?: string }[] };

export type EmailContent = {
	eyebrow: string;
	heading: string;
	// Security and deletion mails draw the eyebrow and note in red.
	tone?: 'danger';
	blocks: EmailBlock[];
	footer?: { text: string; link?: { label: string; href: string } };
};

export type EmailMessage = { to: string; subject: string; text: string; content?: EmailContent };

function compose(to: string, subject: string, content: EmailContent): EmailMessage {
	return { to, subject, text: emailText(content), content };
}

// The plain-text part: what every message said before it had an HTML part.
function emailText(content: EmailContent): string {
	const parts = [
		content.heading,
		...content.blocks.map((block) => {
			if ('p' in block) return block.p;
			if ('note' in block) return block.note;
			if ('button' in block) return `${block.button}:\n${block.href}`;
			return block.items
				.map((item) =>
					[`- ${item.title}`, item.quote && `  "${item.quote}"`, item.href && `  ${item.href}`]
						.filter(Boolean)
						.join('\n')
				)
				.join('\n');
		})
	];
	if (content.footer) {
		const { text, link } = content.footer;
		parts.push(link ? `${text} ${link.label}: ${link.href}` : text);
	}
	return parts.join('\n\n');
}

// Light-theme tokens from tokens.css. Mail clients cannot read CSS variables
// or color-mix(), so the accent shades are worked out here (contrast.ts mirrors
// the app's --accent-fill mix).
const C = {
	bg: '#f7f7f5',
	card: '#ffffff',
	border: '#e6e6e8',
	text: '#1c1c22',
	muted: '#55555e',
	faint: '#6e6e76',
	danger: '#c8384f',
	dangerInk: '#ae2f44',
	dangerSoft: '#fbecee'
};
const UI = "'Hanken Grotesk',-apple-system,'Segoe UI',Helvetica,Arial,sans-serif";
const SERIF = "Spectral,Georgia,'Times New Roman',serif";
const MONO = "'JetBrains Mono',ui-monospace,Menlo,Consolas,monospace";

// The feather mark as a PNG, sent inline: Gmail and Outlook block SVG, and an
// inline image needs no public URL.
const LOGO_CID = 'codex-logo';
const LOGO_PNG =
	'iVBORw0KGgoAAAANSUhEUgAAAC0AAAAtCAYAAAA6GuKaAAAEuklEQVR4AdSZR6gUWRSG2xmHmWGGGbOCCcEMIup75vBMGBa6dqfoRtGF4EYwgm5cCIppo6AuRBDUlRgwgzmhmFARVFAUAyhGfH5/27c8r7q6ckv7OL831D3nfn369r1V5W+FX/Dvp0M3NjZ2QvWoDnVMk7OqQwPWCi1Ah1AjkI/QeXQBPVYfOoDmov/pi7SqQQPQHC2E4B5ajyaiSjaZC5vQPXwE/zv1ilYVaCZuzYyn0VrUEsW1NgwU/HFi/Ec90HKHZrIezHQFDUFBdpnOzWgruoqCbCSd54nVmbLMcoVmkl7McBL5JxPc+Gbf/wZRzENz0ADG/o20PO5SWlOsg8T813aqnhs0wXsS8ATqgJx9orIU1QN4lLLM6P+ADnKhH1qFviBnfajsIXYzSs9ygSZoXyKeQu2Rs1dUhgK0ClkQusuNMZ+QPuA439VJtGchzzJDl4CV4XZe1ELhJfXRQGhtU41v+OjDr/F5LGeeP1xfJmgCKcPaJfSrdzHfUBnD5Dco09oSHG8hZ12oTEFFSw1tgO2WJuCxGYEL+H+GbgOyNtU1UkED3J8AynAQcOIlQawgO+PrrHftxNAlYG1rqYDx74kuIu3D3RxIQKlt8r3p7+rqiaCZqA5HAdvTyi2JyAzj3xt/fUODKJU5nX5Uy40lovuUc+ZKa/y1pxdiQ+Mg4GMEscBvaWsNxwXWB26LT1zT2rZj/1IjFrQBtqeTgHXKxQHWLuMHfgHAAhRmg83FL2Rfe390pgEehqMyHASsW0wuVzb8tSSOM8Jm+DntUUDoDpBqueHXiV57q/qEdtFCM42jjtbDjPQDT2TCuMD+DAtYB89t4oaZdih7/axrhEIzSHvjP5TO3lERsBeAdqDxgZXhtMCKuVj/GO129Sjo4q/VDabUnVnVgfnAG5lrBHL2gG92r2tEQbtxrnzqKpVKJsyUYfynEXsesqZj3WsnhfYcgypMGA0c5Fjqw1/reGep6Yp9ZHmXa6jMDZoJ8wDWb8CeA3eAnIGaWC7QOQDr0cwP/AzSyWT5A2UTywydA7BO2iNQ2QzrtzMC4If0l1kmaICnE1Enoj04dPRqsi1c11N1mC7hr93IngMCHgnwfa4FWmpogLSG9xC1eD9A6UxPGLoZGkNHlAYyxr7jiARmfPQxrkF+lYC1Bpv7r2Vo6zkyNMMuduJMG2C7JFy8tOVXHGeHLQmue5YUWs9qyrAF1r1EHyaMNGZtQB+RNfn3xXmH7QyrJ4VeRzA/cJybnwLfkNa33m/8SQxnemrX3Z72Y9cXWSaFbmEiKkNxgSfgFwSsp/ZEwMRJ90PE8TVahDqQwYYI6UWLbm/9GW5gSaR6zRCVafs+A0bPlPHttPRwEKVtjLOmp49xAF+3nUnqFaHJnvbhmUmCxRirb0jPlNdijK04JBC6BKxdwj4AVAwS84Ke2pXhTMCaqwzaANtdQk8sujFfiVNaDWdJ6MgnRDZrAl0BWLtEHRPORysy6GY21B/eHnQIcKxt7UfI6teK0ACr3M90dkkowzUHDKO3T+vdcnd1lKQXKTUJLD5lWK9WdUu4TB1I98I1Cwyfl2mBr6ZD2e7Fj82+0Ka7tqyYaYcE7H2k/9xxXTVZfgMAAP//rXrOWAAAAAZJREFUAwDTpP1qUIefEwAAAABJRU5ErkJggg==';

// A light mix of the accent towards white, for the note background.
function tint(hex: string, share: number): string {
	const mix = (i: number) =>
		Math.round(parseInt(hex.slice(i, i + 2), 16) * share + 255 * (1 - share))
			.toString(16)
			.padStart(2, '0');
	return `#${mix(1)}${mix(3)}${mix(5)}`;
}

// Every value the content carries (story titles, names, comment teasers,
// links) is escaped here, once.
export function emailHtml(content: EmailContent, accentInput: string = DEFAULT_ACCENT): string {
	// Normalised here too: the accent lands raw in the <style> block.
	const accent = normaliseAccent(accentInput);
	const e = escapeHtml;
	const fill = accentFill(accent);
	const danger = content.tone === 'danger';
	const [noteBg, noteBar] = danger ? [C.dangerSoft, C.danger] : [tint(accent, 0.12), accent];
	const p = (text: string, style = '') =>
		`<p style="margin:0 0 16px;font:400 15px/1.6 ${UI};color:${C.text};${style}">${e(text)}</p>`;
	const quote = (text: string) =>
		`<p class="q" style="margin:6px 0 0;padding-left:12px;border-left:2px solid ${C.border};font:italic 400 15px/1.5 ${SERIF};color:${C.muted}">${e(text)}</p>`;

	const blocks = content.blocks.map((block) => {
		if ('p' in block)
			return block.muted ? p(block.p, `color:${C.muted};font-size:13.5px`) : p(block.p);
		if ('note' in block)
			return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px"><tr><td style="width:3px;background:${noteBar}"></td><td class="note" style="background:${noteBg};padding:12px 16px;border-radius:0 9px 9px 0;font:400 13.5px/1.55 ${UI};color:${C.text}">${e(block.note)}</td></tr></table>`;
		if ('button' in block)
			return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 24px"><tr><td style="border-radius:9px;background:${fill}"><a href="${e(block.href)}" style="display:inline-block;padding:12px 22px;font:600 15px/1 ${UI};color:#ffffff;text-decoration:none;border-radius:9px">${e(block.button)}</a></td></tr></table>
<p style="margin:0 0 20px;font:400 12.5px/1.5 ${UI};color:${C.faint}">Button not working? Paste this into your browser:<br><a href="${e(block.href)}" style="font:400 12px/1.5 ${MONO};color:${fill};word-break:break-all">${e(block.href)}</a></p>`;
		const rows = block.items
			.map(
				(item) =>
					`<tr><td class="rule" style="padding:16px 0;border-top:1px solid ${C.border}"><p style="margin:0;font:600 14.5px/1.4 ${UI};color:${C.text}">${e(item.title)}</p>${item.quote ? quote(item.quote) : ''}${item.href ? `<p style="margin:10px 0 0;font:600 12.5px/1 ${UI}"><a href="${e(item.href)}" style="color:${fill};text-decoration:none">Open &rarr;</a></p>` : ''}</td></tr>`
			)
			.join('');
		return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:4px 0 20px">${rows}<tr><td class="rule" style="border-top:1px solid ${C.border};font-size:0;line-height:0">&nbsp;</td></tr></table>`;
	});

	const footer = content.footer
		? `${e(content.footer.text)}${content.footer.link ? ` <a href="${e(content.footer.link.href)}" style="color:${C.faint}">${e(content.footer.link.label)}</a>.` : ''}`
		: 'You got this email because of your Codex account.';

	// Clients that honour prefers-color-scheme (Apple Mail and others) get the
	// dark theme; the rest show the light one.
	return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${e(content.heading)}</title>
<style>
@media (max-width:620px){.card{padding:24px 20px 8px!important}.wrap{padding:20px 12px!important}}
@media (prefers-color-scheme:dark){
.bg{background:#0d0d10!important}.card{background:#17171d!important;border-color:#26262d!important}
.card p,.card h1,.brand{color:#e8e8ec!important}.card .q,.foot p,.foot a{color:#9b9ba5!important}
.card .q,.card .rule{border-color:#2e2e36!important}.card .note{background:#1f1f27!important;color:#e8e8ec!important}
.card .eb,.card p a{color:${danger ? '#e2687c' : accent}!important}
}
</style></head>
<body class="bg" style="margin:0;padding:0;background:${C.bg}">
<div style="display:none;max-height:0;overflow:hidden">${e(content.heading)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="bg" style="background:${C.bg}"><tr><td align="center" class="wrap" style="padding:40px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">
<tr><td style="padding:0 4px 20px"><table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td width="26" height="26" align="center" valign="middle" style="width:26px;height:26px;border-radius:7px;background:${fill};line-height:0"><img src="cid:${LOGO_CID}" width="15" height="15" alt="" style="display:block;border:0"></td>
<td class="brand" style="padding-left:10px;font:700 15px/1 ${UI};letter-spacing:-.01em;color:${C.text}">Codex</td></tr></table></td></tr>
<tr><td class="card" style="background:${C.card};border:1px solid ${C.border};border-radius:14px;padding:36px 36px 20px">
<p class="eb" style="margin:0 0 8px;font:600 11.5px/1 ${UI};letter-spacing:.08em;text-transform:uppercase;color:${danger ? C.dangerInk : fill}">${e(content.eyebrow)}</p>
<h1 style="margin:0 0 16px;font:500 27px/1.25 ${SERIF};color:${C.text}">${e(content.heading)}</h1>
${blocks.join('\n')}
</td></tr>
<tr><td class="foot" style="padding:20px 4px 0"><p style="margin:0;font:400 12px/1.6 ${UI};color:${C.faint}">${footer}</p></td></tr>
</table></td></tr></table></body></html>`;
}

// The recipient's accent, when the address belongs to an account; the default
// otherwise (a guest reviewer, or a new address not yet confirmed). A failed
// lookup also falls back: digests are claimed before they send, so a throw
// here would lose the mail over a colour.
async function accentFor(db: Database, to: string): Promise<string> {
	try {
		const [row] = await db
			.select({ preferences: users.preferences })
			.from(users)
			.where(eq(users.email, to));
		return normaliseAccent((row?.preferences as { accent?: unknown } | undefined)?.accent);
	} catch (err) {
		logEvent('warn', 'email.accent_lookup_failed', errorFields(err));
		return DEFAULT_ACCENT;
	}
}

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
	await sendEmailWith(config, message, message.content && (await accentFor(db, message.to)));
}

// Sends with the given relay settings rather than the stored ones (the admin
// panel's test email, which tries what the form holds).
export async function sendEmailWith(
	config: SmtpConfig,
	message: EmailMessage,
	accent?: string
): Promise<void> {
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
		text: message.text,
		...(message.content && {
			html: emailHtml(message.content, accent),
			attachments: [{ filename: 'codex.png', content: LOGO_PNG, encoding: 'base64', cid: LOGO_CID }]
		})
	});
}

export function verificationEmail(to: string, link: string): EmailMessage {
	return compose(to, 'Confirm your email address', {
		eyebrow: 'Welcome',
		heading: 'Welcome to Codex',
		blocks: [
			{ p: 'Your account is almost ready. Confirm your email address to finish setting it up.' },
			{ button: 'Confirm email address', href: link },
			{
				p: 'The link is good for 24 hours. If you did not create an account, you can ignore this message.',
				muted: true
			}
		]
	});
}

export function emailChangeEmail(to: string, link: string): EmailMessage {
	return compose(to, 'Confirm your new email address', {
		eyebrow: 'Email address',
		heading: 'Confirm your new email address',
		blocks: [
			{ p: 'You asked to change the email address on your Codex account to this one.' },
			{ button: 'Confirm the change', href: link },
			{
				p: 'The link is good for 24 hours. Until you confirm, your account keeps its current address. If you did not ask for this, you can ignore this message.',
				muted: true
			}
		]
	});
}

export function accountDeletionEmail(to: string, cancelLink: string, days: number): EmailMessage {
	return compose(to, 'Your account is scheduled for deletion', {
		eyebrow: 'Account',
		heading: `Your account will be deleted in ${days} days`,
		tone: 'danger',
		blocks: [
			{ p: `Your Codex account is scheduled to be permanently deleted in ${days} days.` },
			{
				note: 'Once the deletion runs, everything you have written is removed for good and cannot be recovered.'
			},
			{
				p: 'If you did not ask for this, or you have changed your mind, cancel it and keep your account.'
			},
			{ button: 'Keep my account', href: cancelLink }
		]
	});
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
	return compose(to, `${providerName} was connected to your account`, {
		eyebrow: 'Security',
		heading: `${providerName} was connected to your account`,
		blocks: options.confirmed
			? [
					{
						p: `Someone signed in to Codex with a ${providerName} account that uses this email address and entered your Codex password, and your authenticator code if you use two-factor authentication, so that ${providerName} account was connected to your Codex account. You can now sign in with ${providerName}.`
					},
					{ note: `If this was you, there is nothing to do. ${ifNotYou}` }
				]
			: [
					{
						p: `Someone signed in to Codex with a ${providerName} account that uses this email address, so that ${providerName} account was connected to your Codex account. You can now sign in with ${providerName}.`
					},
					{
						p: 'To keep your account safe, Codex also signed it out on your other devices, disconnected the apps connected to it, and ended its personal access tokens and sign-in links.'
					},
					{
						note: `If this was you, sign in again on your other devices and connect your apps again. ${ifNotYou}`
					}
				]
	});
}

// Sent when the step that connects a provider at its first sign-in took too
// many wrong answers and stopped.
export function providerLinkFailedEmail(to: string, providerName: string): EmailMessage {
	return compose(to, `Someone could not connect ${providerName} to your account`, {
		eyebrow: 'Security alert',
		heading: `Someone could not connect ${providerName}`,
		tone: 'danger',
		blocks: [
			{
				p: `Someone signed in to Codex with a ${providerName} account that uses this email address and tried to connect it to your Codex account, but entered the wrong password or authenticator code too many times. Nothing was connected.`
			},
			{
				note: `If this was you, sign in with ${providerName} again to have another try, or sign in another way and connect ${providerName} from Account > Security. If it was not, change your password in Account > Security, and tell whoever runs this site, since someone may have your ${providerName} account.`
			}
		]
	});
}

// Sent when someone signed in changed how the account is protected or reached.
// A reset ends every session, app, token and email change someone else began.
export function securityChangeEmail(to: string, change: string, detail?: string): EmailMessage {
	return compose(to, change, {
		eyebrow: 'Security',
		heading: change,
		blocks: [
			...(detail ? [{ p: detail }] : []),
			{
				note: 'If this was you, there is nothing to do. If it was not, choose "Forgot your password?" on the sign-in page now to set a new password, which also signs everyone else out. Then check the passkeys, sign-in providers and two-factor authentication in Account > Security, and tell whoever runs this site.'
			}
		]
	});
}

export function totpLockedEmail(to: string): EmailMessage {
	return compose(to, 'Too many wrong two-factor codes on your account', {
		eyebrow: 'Security alert',
		heading: 'Code entry on your account is paused',
		tone: 'danger',
		blocks: [
			{
				p: 'Someone signing in to your account, or already signed in to it, entered the wrong two-factor code too many times. Code entry on your account is paused for 24 hours.'
			},
			{
				note: 'If this was not you, someone may have your password: reset it from the sign-in page, which also signs everyone out. The pause stays either way.'
			},
			{
				p: 'Until the pause ends, connecting a sign-in provider to your account will not work either, since it asks for a code too. To get in now, sign in with your password on the sign-in page and choose a recovery code at the code step.',
				muted: true
			}
		]
	});
}

export function totpWarningEmail(to: string): EmailMessage {
	return compose(to, 'Wrong two-factor codes on your account', {
		eyebrow: 'Security alert',
		heading: 'Wrong two-factor codes on your account',
		tone: 'danger',
		blocks: [
			{
				p: 'Someone signing in to your account, or already signed in to it, entered wrong two-factor codes several times.'
			},
			{
				note: 'If this was you, there is nothing to do. If it was not, someone may have your password: reset it from the sign-in page, which also signs everyone out.'
			}
		]
	});
}

export function signInLinkEmail(to: string, link: string, minutes: number): EmailMessage {
	return compose(to, 'Your sign-in link', {
		eyebrow: 'Sign in',
		heading: 'Here is your sign-in link',
		blocks: [
			{ p: 'We received a request to sign in to Codex with a link.' },
			{ button: 'Sign in to Codex', href: link },
			{
				note: `The link is good for ${minutes} minutes and works once. If you did not ask for this, you can ignore this message. Nobody can sign in without the link.`
			}
		]
	});
}

export function passwordResetEmail(to: string, link: string): EmailMessage {
	return compose(to, 'Reset your password', {
		eyebrow: 'Password',
		heading: 'Reset your password',
		blocks: [
			{
				p: 'We received a request to reset your Codex password. Choosing a new one also confirms your email address.'
			},
			{ button: 'Choose a new password', href: link },
			{
				p: 'The link is good for 1 hour. If you did not ask for this, you can ignore this message and your password stays the same.',
				muted: true
			}
		]
	});
}

export function testEmail(to: string): EmailMessage {
	return compose(to, 'Codex test email', {
		eyebrow: 'Email settings',
		heading: 'Email is working',
		blocks: [{ p: 'This is a test email from your Codex site. Email is working.' }]
	});
}

export function userDigestEmail(
	to: string,
	displayName: string,
	items: { title: string; quote?: string; href?: string }[],
	settingsHref: string
): EmailMessage {
	const one = items.length === 1;
	return compose(to, one ? items[0].title : `${items.length} updates on your Codex work`, {
		eyebrow: 'While you were away',
		heading: one ? 'An update on your work' : `${items.length} updates on your work`,
		blocks: [
			{
				p: one
					? `Hi ${displayName}, this happened while you were away:`
					: `Hi ${displayName}, ${items.length} things happened while you were away:`
			},
			{ items }
		],
		footer: {
			text: 'You got this email because of your Codex account.',
			link: { label: 'Choose which updates reach you by email', href: settingsHref }
		}
	});
}

export function reviewerDigestEmail(
	to: string,
	displayName: string,
	storyTitle: string,
	replies: { title: string; quote?: string }[],
	optOutHref: string
): EmailMessage {
	return compose(
		to,
		replies.length === 1
			? `${replies[0].title} replied on "${storyTitle}"`
			: `${replies.length} replies on "${storyTitle}"`,
		{
			eyebrow: 'Your review',
			heading:
				replies.length === 1
					? `A reply on "${storyTitle}"`
					: `${replies.length} replies on "${storyTitle}"`,
			blocks: [
				{ p: `Hi ${displayName}, the author replied to your comments on "${storyTitle}":` },
				{ items: replies },
				{ p: 'Open your review link to read and answer them.' }
			],
			footer: {
				text: 'You got this email because you were invited to review a story on Codex.',
				link: { label: 'No more emails about this review', href: optOutHref }
			}
		}
	);
}
