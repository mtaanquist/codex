import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import type { SQL } from 'drizzle-orm';
import * as schema from '../../src/lib/server/db/schema';
import {
	browseEnabled,
	clearBrowseCache,
	effectiveSmtp,
	instanceType,
	saveBrowseEnabled,
	saveInstanceType,
	saveSignupMode,
	saveSmtp,
	signupMode,
	smtpView,
	writeSetting
} from '../../src/lib/server/settings';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

let pool: pg.Pool;
let db: Database;
const SMTP_ENV = [
	'SMTP_HOST',
	'SMTP_PORT',
	'SMTP_SECURE',
	'SMTP_USER',
	'SMTP_PASSWORD',
	'SMTP_FROM'
];

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
	process.env.APP_SECRET = 'a-test-app-secret';
});

beforeEach(async () => {
	await pool.query('truncate table app_settings');
	clearBrowseCache();
	for (const key of SMTP_ENV) delete process.env[key];
});

afterAll(async () => {
	// Mail settings saved under this file's secret would break the next file's emails.
	await pool.query('truncate table app_settings');
	await pool.end();
	delete process.env.APP_SECRET;
});

describe('effectiveSmtp', () => {
	it('is null when neither the database nor the environment configures it', async () => {
		expect(await effectiveSmtp(db)).toBeNull();
	});

	it('falls back to the environment when the database has nothing', async () => {
		process.env.SMTP_HOST = 'mail.env.test';
		process.env.SMTP_PORT = '2525';
		process.env.SMTP_USER = 'envuser';
		process.env.SMTP_PASSWORD = 'envpass';
		const config = await effectiveSmtp(db);
		expect(config).toMatchObject({ host: 'mail.env.test', port: 2525, password: 'envpass' });
		expect((await smtpView(db)).source).toBe('environment');
	});

	it('uses the defaults when compose passes port and from as empty strings', async () => {
		process.env.SMTP_HOST = 'mail.env.test';
		process.env.SMTP_PORT = '';
		process.env.SMTP_FROM = '';
		const config = await effectiveSmtp(db);
		expect(config).toMatchObject({ port: 587, from: 'Codex <no-reply@localhost>' });
	});

	it('prefers stored settings over the environment and decrypts the password', async () => {
		process.env.SMTP_HOST = 'mail.env.test';
		await saveSmtp(db, {
			host: 'mail.db.test',
			port: 465,
			secure: true,
			user: 'dbuser',
			from: 'Codex <no-reply@db.test>',
			password: 'db-secret'
		});
		const config = await effectiveSmtp(db);
		expect(config).toMatchObject({ host: 'mail.db.test', secure: true, password: 'db-secret' });
	});
});

describe('saveSmtp', () => {
	it('does not store or surface the password in clear', async () => {
		await saveSmtp(db, {
			host: 'mail.db.test',
			port: 587,
			secure: false,
			user: 'u',
			from: '',
			password: 'top-secret'
		});
		const [row] = await pool
			.query('select value from app_settings where key = $1', ['smtp'])
			.then((r) => r.rows);
		expect(JSON.stringify(row.value)).not.toContain('top-secret');

		const view = await smtpView(db);
		expect(view.hasPassword).toBe(true);
		expect(view).not.toHaveProperty('password');
	});

	it('keeps the existing password when a blank one is submitted', async () => {
		await saveSmtp(db, {
			host: 'mail.db.test',
			port: 587,
			secure: false,
			user: 'u',
			from: '',
			password: 'keep-me'
		});
		// Edit another field, leaving the password blank.
		await saveSmtp(db, {
			host: 'mail.db.test',
			port: 2525,
			secure: false,
			user: 'u',
			from: '',
			password: ''
		});
		const config = await effectiveSmtp(db);
		expect(config).toMatchObject({ port: 2525, password: 'keep-me' });
	});

	it('rejects a missing host', async () => {
		expect(
			(await saveSmtp(db, { host: '', port: 587, secure: false, user: '', from: '', password: '' }))
				.ok
		).toBe(false);
	});
});

describe('signupMode', () => {
	it('defaults to approval until one is saved, then round-trips', async () => {
		expect(await signupMode(db)).toBe('approval');
		await saveSignupMode(db, 'invite');
		expect(await signupMode(db)).toBe('invite');
		await saveSignupMode(db, 'none');
		expect(await signupMode(db)).toBe('none');
	});

	it('falls back to approval when the stored value is not a known mode', async () => {
		await pool.query(
			`insert into app_settings (key, value) values ('signup', '{"mode":"everyone"}')`
		);
		expect(await signupMode(db)).toBe('approval');
	});
});

describe('instanceType', () => {
	it('defaults to personal until one is saved, then round-trips', async () => {
		expect(await instanceType(db)).toBe('personal');
		await saveInstanceType(db, 'service');
		expect(await instanceType(db)).toBe('service');
		await saveInstanceType(db, 'personal');
		expect(await instanceType(db)).toBe('personal');
	});
});

describe('browseEnabled', () => {
	it('is off until saved on, and a save shows at once', async () => {
		expect(await browseEnabled(db)).toBe(false);
		await saveBrowseEnabled(db, true);
		expect(await browseEnabled(db)).toBe(true);
		await saveBrowseEnabled(db, false);
		expect(await browseEnabled(db)).toBe(false);
	});

	it('a fresh read skips a copy another process left stale', async () => {
		expect(await browseEnabled(db)).toBe(false);
		// Another web process saves: this process's cached copy is not cleared.
		await writeSetting(db, 'browse', { enabled: true });
		expect(await browseEnabled(db)).toBe(false);
		expect(await browseEnabled(db, { fresh: true })).toBe(true);
		// The fresh read refreshes the cache for the cached readers too.
		expect(await browseEnabled(db)).toBe(true);
	});

	it('a read that started before a save does not cache the old value', async () => {
		// A database whose answer to the read arrives only after the save.
		let read!: () => void;
		const queried = new Promise<void>((resolve) => (read = resolve));
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const slow = {
			select: (...args: Parameters<Database['select']>) => ({
				from: (table: typeof schema.appSettings) => ({
					where: async (where: SQL | undefined) => {
						const rows = await db
							.select(...args)
							.from(table)
							.where(where);
						read();
						await gate;
						return rows;
					}
				})
			})
		} as unknown as Database;
		const pending = browseEnabled(slow);
		await queried;
		await saveBrowseEnabled(db, true);
		release();
		expect(await pending).toBe(false);
		expect(await browseEnabled(db)).toBe(true);
	});

	it('answers from its cache until the cache is cleared or expires', async () => {
		expect(await browseEnabled(db)).toBe(false);
		// A write that bypasses the save, as another process would make.
		await writeSetting(db, 'browse', { enabled: true });
		expect(await browseEnabled(db)).toBe(false);
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			vi.setSystemTime(Date.now() + 61_000);
			expect(await browseEnabled(db)).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});
});
