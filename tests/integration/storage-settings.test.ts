import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Readable } from 'node:stream';
import { Readable as ReadableStream } from 'node:stream';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { assets } from '../../src/lib/server/db/schema';
import {
	assetMigrationSource,
	assetStorageView,
	clearAssetConfigCache,
	clearAssetMigrationSource,
	effectiveAssetConfig,
	migrateAssetObjects,
	ObjectNotFoundError,
	saveAssetStorage,
	type CheckableStore
} from '../../src/lib/server/assets';
import {
	backupStorageView,
	effectiveBackupConfig,
	saveBackupStorage
} from '../../src/lib/server/backups';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { seedUser } from './seed';

let pool: pg.Pool;
let db: Database;

const S3_ENV = [
	'ASSET_S3_ENDPOINT',
	'ASSET_S3_REGION',
	'ASSET_S3_BUCKET',
	'ASSET_S3_PREFIX',
	'ASSET_S3_ACCESS_KEY_ID',
	'ASSET_S3_SECRET_ACCESS_KEY',
	'BACKUP_S3_ENDPOINT',
	'BACKUP_S3_REGION',
	'BACKUP_S3_BUCKET',
	'BACKUP_S3_PREFIX',
	'BACKUP_S3_ACCESS_KEY_ID',
	'BACKUP_S3_SECRET_ACCESS_KEY',
	'BACKUP_KEEP_RECENT_HOURS',
	'BACKUP_KEEP_DAYS',
	'BACKUP_CRON'
];

const SAVE_INPUT = {
	endpoint: 'https://s3.example.test',
	region: 'eu-1',
	bucket: 'bucket-a',
	prefix: 'codex-assets',
	accessKeyId: 'key-id',
	secretAccessKey: 'very-secret'
};

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
	process.env.APP_SECRET = 'a-test-app-secret';
});

beforeEach(async () => {
	await pool.query('truncate table app_settings, assets, users cascade');
	for (const key of S3_ENV) delete process.env[key];
	clearAssetConfigCache();
});

afterAll(async () => {
	await pool.end();
	delete process.env.APP_SECRET;
});

async function makeOwner(): Promise<string> {
	const row = await seedUser(db, { email: 'o@example.com', displayName: 'O' });
	return row.id;
}

async function insertAsset(ownerId: string, storageKey: string) {
	await db.insert(assets).values({
		ownerId,
		universeId: null,
		kind: 'inline',
		filename: 'pic.png',
		contentType: 'image/png',
		byteSize: 3,
		storageKey
	});
}

// An in-memory stand-in for the bucket, enough for the copy job.
function memoryStore(objects = new Map<string, Buffer>()): CheckableStore & {
	objects: Map<string, Buffer>;
} {
	return {
		objects,
		async put(key, body) {
			objects.set(key, body);
		},
		async upload(key, body) {
			const parts: Buffer[] = [];
			for await (const chunk of body) parts.push(Buffer.from(chunk));
			objects.set(key, Buffer.concat(parts));
		},
		async get(key): Promise<Readable> {
			const body = objects.get(key);
			if (!body) throw new ObjectNotFoundError(key);
			return ReadableStream.from(body);
		},
		async has(key) {
			return objects.has(key);
		},
		async remove(key) {
			objects.delete(key);
		}
	};
}

describe('effectiveAssetConfig', () => {
	it('is null when neither the database nor the environment configures it', async () => {
		expect(await effectiveAssetConfig(db)).toBeNull();
		expect((await assetStorageView(db)).source).toBe('none');
	});

	it('falls back to the environment when nothing is saved', async () => {
		process.env.ASSET_S3_BUCKET = 'env-bucket';
		process.env.ASSET_S3_ACCESS_KEY_ID = 'env-key';
		process.env.ASSET_S3_SECRET_ACCESS_KEY = 'env-secret';
		const config = await effectiveAssetConfig(db);
		expect(config).toMatchObject({ bucket: 'env-bucket', secretAccessKey: 'env-secret' });
		expect((await assetStorageView(db)).source).toBe('environment');
	});

	it('prefers saved settings and decrypts the secret', async () => {
		process.env.ASSET_S3_BUCKET = 'env-bucket';
		process.env.ASSET_S3_ACCESS_KEY_ID = 'env-key';
		process.env.ASSET_S3_SECRET_ACCESS_KEY = 'env-secret';
		expect((await saveAssetStorage(db, SAVE_INPUT)).ok).toBe(true);
		const config = await effectiveAssetConfig(db);
		expect(config).toMatchObject({ bucket: 'bucket-a', secretAccessKey: 'very-secret' });
		const view = await assetStorageView(db);
		expect(view.source).toBe('database');
		// The view never carries the secret itself.
		expect(JSON.stringify(view)).not.toContain('very-secret');
	});

	it('keeps the stored secret when a blank one is submitted', async () => {
		await saveAssetStorage(db, SAVE_INPUT);
		await saveAssetStorage(db, { ...SAVE_INPUT, bucket: 'bucket-b', secretAccessKey: '' });
		expect(await effectiveAssetConfig(db)).toMatchObject({
			bucket: 'bucket-b',
			secretAccessKey: 'very-secret'
		});
	});

	it('rejects a missing bucket, key id, or first-time secret', async () => {
		expect((await saveAssetStorage(db, { ...SAVE_INPUT, bucket: ' ' })).ok).toBe(false);
		expect((await saveAssetStorage(db, { ...SAVE_INPUT, accessKeyId: '' })).ok).toBe(false);
		expect((await saveAssetStorage(db, { ...SAVE_INPUT, secretAccessKey: '' })).ok).toBe(false);
	});

	it('uses the desktop folder whatever bucket is saved', async () => {
		await saveAssetStorage(db, SAVE_INPUT);
		process.env.ASSET_DIR = '/library/files';
		clearAssetConfigCache();
		try {
			expect(await effectiveAssetConfig(db)).toMatchObject({ directory: '/library/files' });
		} finally {
			delete process.env.ASSET_DIR;
		}
	});
});

describe('effectiveAssetConfig cache', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	// Counts queries the pool runs, to tell a cached answer from a fresh read.
	function countQueries() {
		const spy = vi.spyOn(pool, 'query');
		return () => spy.mock.calls.length;
	}

	it('answers a second call within the window without reading the database', async () => {
		await saveAssetStorage(db, SAVE_INPUT);
		await effectiveAssetConfig(db);
		const queries = countQueries();
		expect(await effectiveAssetConfig(db)).toMatchObject({ bucket: 'bucket-a' });
		expect(queries()).toBe(0);
		vi.restoreAllMocks();
	});

	it('sees a save at once', async () => {
		await saveAssetStorage(db, SAVE_INPUT);
		expect(await effectiveAssetConfig(db)).toMatchObject({ bucket: 'bucket-a' });
		await saveAssetStorage(db, { ...SAVE_INPUT, bucket: 'bucket-b' });
		expect(await effectiveAssetConfig(db)).toMatchObject({ bucket: 'bucket-b' });
	});

	it('re-reads an entry older than a minute', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		await saveAssetStorage(db, SAVE_INPUT);
		expect(await effectiveAssetConfig(db)).toMatchObject({ bucket: 'bucket-a' });
		// A change made elsewhere (another process) that this one did not see.
		await pool.query('truncate table app_settings');
		expect(await effectiveAssetConfig(db)).toMatchObject({ bucket: 'bucket-a' });
		vi.setSystemTime(Date.now() + 61_000);
		expect(await effectiveAssetConfig(db)).toBeNull();
	});
});

describe('saveAssetStorage migration stash', () => {
	it('stashes the previous connection when a populated storage moves', async () => {
		const owner = await makeOwner();
		await insertAsset(owner, 'codex-assets/one');
		await saveAssetStorage(db, SAVE_INPUT);
		expect(await assetMigrationSource(db)).toBeNull();

		await saveAssetStorage(db, { ...SAVE_INPUT, bucket: 'bucket-b' });
		const source = await assetMigrationSource(db);
		expect(source).toMatchObject({ bucket: 'bucket-a', secretAccessKey: 'very-secret' });

		await clearAssetMigrationSource(db);
		expect(await assetMigrationSource(db)).toBeNull();
	});

	it('refuses a second move while the first copy waits, but not moving back', async () => {
		const owner = await makeOwner();
		await insertAsset(owner, 'codex-assets/one');
		await saveAssetStorage(db, SAVE_INPUT);
		await saveAssetStorage(db, { ...SAVE_INPUT, bucket: 'bucket-b' });

		expect((await saveAssetStorage(db, { ...SAVE_INPUT, bucket: 'bucket-c' })).ok).toBe(false);
		expect(await effectiveAssetConfig(db)).toMatchObject({ bucket: 'bucket-b' });
		expect(await assetMigrationSource(db)).toMatchObject({ bucket: 'bucket-a' });

		const rotated = { ...SAVE_INPUT, bucket: 'bucket-b', accessKeyId: 'new-key' };
		expect((await saveAssetStorage(db, rotated)).ok).toBe(true);
		expect((await saveAssetStorage(db, SAVE_INPUT)).ok).toBe(true);
		expect(await assetMigrationSource(db)).toMatchObject({ bucket: 'bucket-b' });
	});

	it('does not stash when nothing is stored or the bucket stays the same', async () => {
		// Empty instance: nothing to migrate.
		await saveAssetStorage(db, SAVE_INPUT);
		await saveAssetStorage(db, { ...SAVE_INPUT, bucket: 'bucket-b' });
		expect(await assetMigrationSource(db)).toBeNull();

		// Same bucket, only a credential rotation: nothing to migrate either.
		const owner = await makeOwner();
		await insertAsset(owner, 'codex-assets/one');
		await saveAssetStorage(db, { ...SAVE_INPUT, bucket: 'bucket-b', accessKeyId: 'new-key' });
		expect(await assetMigrationSource(db)).toBeNull();
	});
});

describe('migrateAssetObjects', () => {
	it('copies every known object and counts unreadable ones without stopping', async () => {
		const owner = await makeOwner();
		await insertAsset(owner, 'codex-assets/one');
		await insertAsset(owner, 'codex-assets/two');
		await insertAsset(owner, 'codex-assets/lost');

		const source = memoryStore(
			new Map([
				['codex-assets/one', Buffer.from('aaa')],
				['codex-assets/two', Buffer.from('bbb')]
			])
		);
		const target = memoryStore();

		const result = await migrateAssetObjects(db, source, target);
		expect(result).toEqual({ copied: 2, failed: 1 });
		expect(target.objects.get('codex-assets/one')?.toString()).toBe('aaa');
		expect(target.objects.get('codex-assets/two')?.toString()).toBe('bbb');
	});

	it('counts no failure for a file that never left the storage moved back to', async () => {
		const owner = await makeOwner();
		await insertAsset(owner, 'codex-assets/stayed');
		await insertAsset(owner, 'codex-assets/new');
		const first = memoryStore(new Map([['codex-assets/stayed', Buffer.from('aaa')]]));
		const second = memoryStore(new Map([['codex-assets/new', Buffer.from('bbb')]]));
		expect(await migrateAssetObjects(db, second, first)).toEqual({ copied: 1, failed: 0 });
		expect([...first.objects.keys()].sort()).toEqual(['codex-assets/new', 'codex-assets/stayed']);
	});
});

describe('effectiveBackupConfig', () => {
	it('falls back to the environment and prefers saved settings', async () => {
		expect(await effectiveBackupConfig(db)).toBeNull();

		process.env.BACKUP_S3_BUCKET = 'env-backups';
		process.env.BACKUP_S3_ACCESS_KEY_ID = 'env-key';
		process.env.BACKUP_S3_SECRET_ACCESS_KEY = 'env-secret';
		expect(await effectiveBackupConfig(db)).toMatchObject({ bucket: 'env-backups' });
		expect((await backupStorageView(db)).source).toBe('environment');

		const saved = await saveBackupStorage(db, {
			...SAVE_INPUT,
			prefix: 'codex-backups',
			keepRecentHours: 12,
			keepDays: 7
		});
		expect(saved.ok).toBe(true);
		const config = await effectiveBackupConfig(db);
		expect(config).toMatchObject({
			bucket: 'bucket-a',
			secretAccessKey: 'very-secret',
			keepRecentHours: 12,
			keepDays: 7
		});
		// The cadence stays an operator concern.
		expect(config?.cron).toBe('0 * * * *');
		expect((await backupStorageView(db)).source).toBe('database');
	});

	it('rejects retention shorter than an hour or a day', async () => {
		const base = { ...SAVE_INPUT, prefix: 'codex-backups' };
		expect((await saveBackupStorage(db, { ...base, keepRecentHours: 0, keepDays: 7 })).ok).toBe(
			false
		);
		expect((await saveBackupStorage(db, { ...base, keepRecentHours: 12, keepDays: 0 })).ok).toBe(
			false
		);
	});
});
