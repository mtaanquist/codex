import { describe, expect, it } from 'vitest';
import { accentFill } from '../contrast.ts';
import {
	emailHtml,
	passwordResetEmail,
	reviewerDigestEmail,
	totpLockedEmail,
	userDigestEmail
} from './email.ts';

describe('email content', () => {
	it('keeps the link in the plain-text part', () => {
		const message = passwordResetEmail(
			'a@example.com',
			'https://codex.test/reset-password?token=t1'
		);
		expect(message.text).toContain('https://codex.test/reset-password?token=t1');
		expect(message.text).toContain('The link is good for 1 hour.');
	});

	it('draws the button and links in the recipient accent', () => {
		const { content } = passwordResetEmail('a@example.com', 'https://codex.test/r?token=t1');
		const html = emailHtml(content!, '#2a9d61');
		expect(html).toContain(`background:${accentFill('#2a9d61')}`);
		expect(html).toContain('href="https://codex.test/r?token=t1"');
		expect(html).not.toContain(accentFill('#5b8cff'));
	});

	it('draws security notes in red whatever the accent', () => {
		const html = emailHtml(totpLockedEmail('a@example.com').content!, '#2a9d61');
		expect(html).toContain('#c8384f');
	});

	it('escapes titles, names and teasers', () => {
		const message = reviewerDigestEmail(
			'r@example.com',
			'<b>Ann</b>',
			'Tom & "Jerry"',
			[{ title: 'Mads', quote: '<script>x</script>' }],
			'https://codex.test/out?token=1&x=2'
		);
		const html = emailHtml(message.content!);
		expect(html).not.toContain('<script>');
		expect(html).not.toContain('<b>Ann</b>');
		expect(html).toContain('Tom &amp; &quot;Jerry&quot;');
		expect(html).toContain('href="https://codex.test/out?token=1&amp;x=2"');
		// The text part stays raw: it is not HTML.
		expect(message.text).toContain('"<script>x</script>"');
	});

	it('lists every digest item in both parts', () => {
		const message = userDigestEmail(
			'u@example.com',
			'Mads',
			[
				{
					title: 'Ingrid commented on "Halden"',
					quote: 'Tighten this.',
					href: 'https://codex.test/x'
				},
				{ title: 'Export ready' }
			],
			'https://codex.test/account/notifications'
		);
		expect(message.subject).toBe('2 updates on your Codex work');
		for (const part of [message.text, emailHtml(message.content!)]) {
			expect(part).toContain('Tighten this.');
			expect(part).toContain('Export ready');
			expect(part).toContain('https://codex.test/x');
			expect(part).toContain('https://codex.test/account/notifications');
		}
	});
});

describe('email accent', () => {
	it('falls back to the default for an accent that is not a hex colour', () => {
		const { content } = passwordResetEmail('a@example.com', 'https://codex.test/r');
		const html = emailHtml(content!, 'red}body{x:y');
		expect(html).not.toContain('body{x:y');
		expect(html).toContain(accentFill('#5b8cff'));
	});

	it('leads the text part with the heading', () => {
		expect(passwordResetEmail('a@example.com', 'https://codex.test/r').text).toMatch(
			/^Reset your password\n\n/
		);
	});
});
