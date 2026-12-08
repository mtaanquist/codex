import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';

// Admin > Storage, Backups and Instance: Test connection and Send test email
// try what the form holds, saved or not (#2301). The probe and the mail
// transport are replaced so nothing leaves the machine.

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});

const probeS3 = vi.fn();
vi.mock('#lib/server/s3-client', async (original) => ({
	...(await original<typeof import('../../src/lib/server/s3-client')>()),
	probeS3: (...args: unknown[]) => probeS3(...args)
}));

const sendEmailWith = vi.fn();
vi.mock('#lib/server/email', async (original) => ({
	...(await original<typeof import('../../src/lib/server/email')>()),
	sendEmailWith: (...args: unknown[]) => sendEmailWith(...args)
}));

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { saveAssetStorage, clearAssetConfigCache } = await import('#lib/server/assets');
const { saveSmtp } = await import('#lib/server/settings');
const { actions } = await import('../../src/routes/admin/[[section]]/+page.server');

const ENV = [
	'ASSET_S3_BUCKET',
	'ASSET_S3_ACCESS_KEY_ID',
	'ASSET_S3_SECRET_ACCESS_KEY',
	'BACKUP_S3_BUCKET',
	'BACKUP_S3_ACCESS_KEY_ID',
	'BACKUP_S3_SECRET_ACCESS_KEY',
	'SMTP_HOST'
];

const S3_FORM = {
	endpoint: 'https://s3.eu-central-003.backblazeb2.com',
	region: 'eu-central-003',
	bucket: 'typed-bucket',
	prefix: '',
	accessKeyId: 'typed-key',
	secretAccessKey: 'typed-secret'
};

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
	process.env.APP_SECRET = 'a-test-app-secret';
});

beforeEach(async () => {
	await pool.query('truncate table app_settings');
	for (const key of ENV) delete process.env[key];
	clearAssetConfigCache();
	probeS3.mockReset().mockResolvedValue({ ok: true });
	sendEmailWith.mockReset().mockResolvedValue(undefined);
});

afterAll(async () => {
	delete process.env.APP_SECRET;
	await pool.end();
});

function run(action: keyof typeof actions, fields: Record<string, string>) {
	const form = new FormData();
	for (const [key, value] of Object.entries(fields)) form.set(key, value);
	const call = actions[action] as (event: unknown) => Promise<unknown>;
	return call({
		request: { formData: async () => form },
		locals: { user: { id: '00000000-0000-0000-0000-000000000001', role: 'admin', email: 'a@x.y' } }
	});
}

describe('testAssets and testBackups', () => {
	it('try the typed settings when nothing is saved, and save nothing', async () => {
		expect(await run('testAssets', S3_FORM)).toEqual({ scope: 'storage', tested: true });
		expect(probeS3).toHaveBeenLastCalledWith(
			expect.objectContaining({
				bucket: 'typed-bucket',
				accessKeyId: 'typed-key',
				secretAccessKey: 'typed-secret',
				prefix: 'codex-assets'
			})
		);
		expect(await run('testBackups', S3_FORM)).toEqual({ scope: 'backups', tested: true });
		expect(probeS3).toHaveBeenLastCalledWith(expect.objectContaining({ prefix: 'codex-backups' }));
		const { rows } = await pool.query('select key from app_settings');
		expect(rows).toEqual([]);
	});

	it('try typed changes over the saved settings, keeping the saved secret for the same key', async () => {
		await saveAssetStorage(db, { ...S3_FORM, bucket: 'saved-bucket', secretAccessKey: 'saved' });
		await run('testAssets', { ...S3_FORM, secretAccessKey: '' });
		expect(probeS3).toHaveBeenLastCalledWith(
			expect.objectContaining({ bucket: 'typed-bucket', secretAccessKey: 'saved' })
		);
	});

	it('ask for the secret when the key id changed, without probing', async () => {
		await saveAssetStorage(db, { ...S3_FORM, secretAccessKey: 'saved' });
		const result = await run('testAssets', {
			...S3_FORM,
			accessKeyId: 'another-key',
			secretAccessKey: ''
		});
		expect(result).toMatchObject({
			status: 400,
			data: { scope: 'storage', message: 'Enter the secret access key.' }
		});
		expect(probeS3).not.toHaveBeenCalled();
	});

	it('ask for the secret when the stored one cannot be decrypted', async () => {
		await saveAssetStorage(db, { ...S3_FORM, secretAccessKey: 'saved' });
		process.env.APP_SECRET = 'a-rotated-app-secret';
		clearAssetConfigCache();
		try {
			const result = await run('testAssets', { ...S3_FORM, secretAccessKey: '' });
			expect(result).toMatchObject({
				status: 400,
				data: { message: 'Enter the secret access key.' }
			});
			// A typed secret is tried without reading the stored one.
			expect(await run('testAssets', S3_FORM)).toEqual({ scope: 'storage', tested: true });
		} finally {
			process.env.APP_SECRET = 'a-test-app-secret';
		}
	});

	it('report a failed probe', async () => {
		probeS3.mockResolvedValue({ ok: false, reason: 'Access Denied' });
		expect(await run('testBackups', S3_FORM)).toMatchObject({
			status: 400,
			data: { scope: 'backups', message: 'Could not reach the bucket: Access Denied' }
		});
	});
});

describe('testEmail', () => {
	const SMTP_FORM = {
		host: 'smtp.example.com',
		port: '587',
		user: 'mailer',
		from: '',
		password: 'typed-pass',
		testTo: 'me@example.com'
	};

	it('sends with the typed relay settings when nothing is saved', async () => {
		expect(await run('testEmail', SMTP_FORM)).toMatchObject({ scope: 'smtp', tested: true });
		expect(sendEmailWith).toHaveBeenCalledWith(
			expect.objectContaining({ host: 'smtp.example.com', user: 'mailer', password: 'typed-pass' }),
			expect.objectContaining({ to: 'me@example.com' })
		);
	});

	it('never sends the saved password to a host typed in since', async () => {
		await saveSmtp(db, {
			host: 'smtp.example.com',
			port: 587,
			secure: false,
			user: 'mailer',
			from: '',
			password: 'saved-pass'
		});
		await run('testEmail', { ...SMTP_FORM, password: '' });
		expect(sendEmailWith).toHaveBeenLastCalledWith(
			expect.objectContaining({ password: 'saved-pass' }),
			expect.anything()
		);
		sendEmailWith.mockClear();
		const result = await run('testEmail', {
			...SMTP_FORM,
			host: 'elsewhere.example',
			password: ''
		});
		expect(result).toMatchObject({ status: 400, data: { message: 'Enter the password.' } });
		expect(sendEmailWith).not.toHaveBeenCalled();
	});
});

describe('saving keeps a stored secret only for the same destination', () => {
	it('asks for the S3 secret again when the key id or endpoint changed', async () => {
		await saveAssetStorage(db, { ...S3_FORM, secretAccessKey: 'saved' });
		expect(await saveAssetStorage(db, { ...S3_FORM, bucket: 'b2', secretAccessKey: '' })).toEqual({
			ok: true
		});
		for (const changed of [
			{ accessKeyId: 'other-key' },
			{ endpoint: 'https://elsewhere.example' }
		]) {
			expect(await saveAssetStorage(db, { ...S3_FORM, ...changed, secretAccessKey: '' })).toEqual({
				ok: false,
				reason: 'Enter the secret access key again: the endpoint or access key id changed.'
			});
		}
	});

	it('asks for the SMTP password again when the host or user changed', async () => {
		const saved = { host: 'smtp.example.com', port: 587, secure: false, user: 'mailer', from: '' };
		await saveSmtp(db, { ...saved, password: 'saved-pass' });
		expect(await saveSmtp(db, { ...saved, port: 2525, secure: true, password: '' })).toEqual({
			ok: true
		});
		for (const changed of [{ host: 'evil.example' }, { user: 'other' }]) {
			expect(await saveSmtp(db, { ...saved, ...changed, password: '' })).toEqual({
				ok: false,
				reason: 'Enter the password again: the host or username changed.'
			});
		}
	});
});
