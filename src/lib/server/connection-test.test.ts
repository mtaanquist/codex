import { describe, expect, it } from 'vitest';
import { s3TestConnection, smtpTestConfig } from './connection-test';

const S3 = {
	endpoint: 'https://s3.eu-central-003.backblazeb2.com',
	region: 'eu-central-003',
	bucket: 'my-assets',
	prefix: '',
	accessKeyId: 'key-1',
	secretAccessKey: ''
};
const STORED_S3 = { endpoint: S3.endpoint, accessKeyId: 'key-1', secretAccessKey: 'stored-secret' };

describe('s3TestConnection', () => {
	it('tries the typed values with nothing saved', () => {
		const tried = s3TestConnection({ ...S3, secretAccessKey: 'typed' }, null, 'codex-assets');
		expect(tried).toEqual({
			ok: true,
			connection: {
				endpoint: S3.endpoint,
				region: 'eu-central-003',
				bucket: 'my-assets',
				prefix: 'codex-assets',
				accessKeyId: 'key-1',
				secretAccessKey: 'typed'
			}
		});
	});

	it('uses the stored secret for a blank box while the key id and endpoint match', () => {
		const tried = s3TestConnection(S3, STORED_S3, 'codex-assets');
		expect(tried.ok && tried.connection.secretAccessKey).toBe('stored-secret');
	});

	it('never uses the stored secret with another key id or endpoint', () => {
		expect(s3TestConnection({ ...S3, accessKeyId: 'key-2' }, STORED_S3, 'p')).toEqual({
			ok: false,
			reason: 'Enter the secret access key.'
		});
		expect(
			s3TestConnection({ ...S3, endpoint: 'https://elsewhere.example' }, STORED_S3, 'p')
		).toEqual({ ok: false, reason: 'Enter the secret access key.' });
	});

	it('asks for the bucket and key id first', () => {
		expect(s3TestConnection({ ...S3, bucket: ' ' }, STORED_S3, 'p')).toEqual({
			ok: false,
			reason: 'Enter the bucket name.'
		});
		expect(s3TestConnection({ ...S3, accessKeyId: '' }, STORED_S3, 'p')).toEqual({
			ok: false,
			reason: 'Enter the access key id.'
		});
	});

	it('defaults the region and trims a trailing slash off the prefix', () => {
		const tried = s3TestConnection(
			{ ...S3, endpoint: '', region: '', prefix: 'mine//', secretAccessKey: 's' },
			null,
			'p'
		);
		expect(tried.ok && tried.connection).toMatchObject({
			endpoint: undefined,
			region: 'auto',
			prefix: 'mine'
		});
	});
});

const SMTP = {
	host: 'smtp.example.com',
	port: 587,
	secure: false,
	user: 'mailer',
	from: '',
	password: ''
};
const STORED_SMTP = { ...SMTP, from: 'Codex <a@example.com>', password: 'stored-pass' };

describe('smtpTestConfig', () => {
	it('tries the typed values, with the default sender when none is typed', () => {
		const tried = smtpTestConfig({ ...SMTP, password: 'typed' }, null);
		expect(tried).toEqual({
			ok: true,
			config: { ...SMTP, password: 'typed', from: 'Codex <no-reply@localhost>' }
		});
	});

	it('uses the stored password for a blank box only on the same host, port and user', () => {
		const same = smtpTestConfig(SMTP, STORED_SMTP);
		expect(same.ok && same.config.password).toBe('stored-pass');
		for (const changed of [{ host: 'evil.example' }, { port: 2525 }, { user: 'other' }]) {
			expect(smtpTestConfig({ ...SMTP, ...changed }, STORED_SMTP)).toEqual({
				ok: false,
				reason: 'Enter the password.'
			});
		}
	});

	it('needs no password for a relay without a username', () => {
		const tried = smtpTestConfig({ ...SMTP, user: '' }, STORED_SMTP);
		expect(tried.ok && tried.config.password).toBe('');
	});

	it('refuses a missing host or a bad port', () => {
		expect(smtpTestConfig({ ...SMTP, host: '' }, null)).toEqual({
			ok: false,
			reason: 'Enter the SMTP host.'
		});
		expect(smtpTestConfig({ ...SMTP, port: Number.NaN }, null)).toEqual({
			ok: false,
			reason: 'Enter a valid port.'
		});
	});
});
