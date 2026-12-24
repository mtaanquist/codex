import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Readable } from 'node:stream';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	backupKey,
	latestBackupKey,
	failInterruptedBackups,
	listRecentBackupRuns,
	restoreBackupConfig,
	restoreDumpFile,
	runBackup,
	saveBackupStorage,
	type BackupConfig,
	type BackupStore
} from '../../src/lib/server/backups';
import { readChanges } from '../../src/lib/server/sync-changes';
import type { Database } from '../../src/lib/server/auth';
import {
	createDatabase,
	ensureBuiltInRelationTypes,
	ensureTestDatabase,
	TEST_DATABASE_URL
} from './test-db';
import { seedScene, seedStory, seedUser } from './seed';

let pool: pg.Pool;
let db: Database;

const config: BackupConfig = {
	endpoint: undefined,
	region: 'auto',
	bucket: 'test',
	prefix: 'codex-backups',
	accessKeyId: 'id',
	secretAccessKey: 'secret',
	keepRecentHours: 48,
	keepDays: 30,
	cron: '0 * * * *'
};

// An in-memory bucket; the S3 client itself is thin SDK calls.
function memoryStore() {
	const objects = new Map<string, Buffer>();
	const store: BackupStore = {
		async put(key, body) {
			const chunks: Buffer[] = [];
			for await (const chunk of body) chunks.push(Buffer.from(chunk));
			objects.set(key, Buffer.concat(chunks));
		},
		async list() {
			return [...objects.keys()];
		},
		async remove(key) {
			objects.delete(key);
		},
		async get(key) {
			const data = objects.get(key);
			if (!data) throw new Error(`missing: ${key}`);
			return Readable.from(data);
		}
	};
	return { store, objects };
}

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
	// The round trip dumps and restores the whole database; what earlier files
	// in this worker left behind only makes that slower.
	await pool.query('truncate table users cascade');
	await ensureBuiltInRelationTypes(pool);
});

beforeEach(async () => {
	await pool.query('truncate table backup_runs');
});

afterAll(async () => {
	await pool.end();
});

describe('runBackup', () => {
	it('dumps, uploads, records the run, and prunes by tier', async () => {
		const { store, objects } = memoryStore();
		const now = new Date('2026-06-04T12:00:00Z');
		// Beyond the recent window: two dumps on one old day (the newest of
		// them survives as that day's daily) and one ancient dump (pruned).
		await store.put(
			backupKey('codex-backups', new Date('2026-05-20T08:00:00Z')),
			Readable.from('a')
		);
		await store.put(
			backupKey('codex-backups', new Date('2026-05-20T20:00:00Z')),
			Readable.from('b')
		);
		await store.put(
			backupKey('codex-backups', new Date('2026-01-01T03:00:00Z')),
			Readable.from('c')
		);

		const result = await runBackup(db, 'manual', {
			config,
			store,
			databaseUrl: TEST_DATABASE_URL,
			dumpCommand: ['printf', 'fake-dump-bytes'],
			// The fake dump is not a real archive, so hash its bytes directly
			// rather than running the production pg_restore renderer over them.
			hashCommand: (scratch) => ['cat', scratch],
			now
		});
		expect(result).toMatchObject({ ok: true, skipped: false });

		const [run] = await listRecentBackupRuns(db, 1);
		expect(run).toMatchObject({
			trigger: 'manual',
			status: 'ok',
			sizeBytes: 'fake-dump-bytes'.length
		});
		expect(run.contentHash).toMatch(/^[0-9a-f]{64}$/);
		expect(objects.get(run.objectKey!)?.toString()).toBe('fake-dump-bytes');

		expect([...objects.keys()].sort()).toEqual(
			[backupKey('codex-backups', new Date('2026-05-20T20:00:00Z')), run.objectKey].sort()
		);
	});

	it('skips the upload when nothing changed, and resumes when it does', async () => {
		const { store, objects } = memoryStore();
		await runBackup(db, 'manual', {
			config,
			store,
			databaseUrl: TEST_DATABASE_URL,
			dumpCommand: ['printf', 'fake-dump-bytes'],
			hashCommand: (scratch) => ['cat', scratch],
			now: new Date('2026-06-04T12:00:00Z')
		});
		const sizeBefore = objects.size;
		expect(sizeBefore).toBe(1);
		const again = await runBackup(db, 'scheduled', {
			config,
			store,
			databaseUrl: TEST_DATABASE_URL,
			dumpCommand: ['printf', 'fake-dump-bytes'],
			hashCommand: (scratch) => ['cat', scratch],
			now: new Date('2026-06-04T13:00:00Z')
		});
		expect(again).toMatchObject({ ok: true, skipped: true, key: null });
		expect(objects.size).toBe(sizeBefore);
		const [skippedRun] = await listRecentBackupRuns(db, 1);
		expect(skippedRun).toMatchObject({ status: 'skipped', objectKey: null });

		const changed = await runBackup(db, 'scheduled', {
			config,
			store,
			databaseUrl: TEST_DATABASE_URL,
			dumpCommand: ['printf', 'different-bytes'],
			hashCommand: (scratch) => ['cat', scratch],
			now: new Date('2026-06-04T14:00:00Z')
		});
		expect(changed).toMatchObject({ ok: true, skipped: false });
		expect(objects.size).toBe(sizeBefore + 1);
	});

	const fake = {
		config,
		databaseUrl: TEST_DATABASE_URL,
		dumpCommand: ['printf', 'fake-dump-bytes'],
		hashCommand: (scratch: string) => ['cat', scratch]
	};

	it('uploads an unchanged dump to a bucket that does not hold it', async () => {
		await runBackup(db, 'manual', { ...fake, store: memoryStore().store });
		const { store, objects } = memoryStore();
		expect(await runBackup(db, 'scheduled', { ...fake, store })).toMatchObject({ skipped: false });
		expect(objects.size).toBe(1);
	});

	it('stays a good backup when removing old ones fails', async () => {
		const { store } = memoryStore();
		vi.spyOn(console, 'error').mockImplementationOnce(() => {});
		const list = () => Promise.reject(new Error('list refused'));
		const result = await runBackup(db, 'manual', { ...fake, store: { ...store, list } });
		expect(result).toMatchObject({ ok: true, skipped: false });
		expect((await listRecentBackupRuns(db, 1))[0].status).toBe('ok');
		// Nor does it stop the next, unchanged one, which cannot check the bucket.
		vi.spyOn(console, 'error').mockImplementationOnce(() => {});
		expect(await runBackup(db, 'scheduled', { ...fake, store: { ...store, list } })).toMatchObject({
			ok: true,
			skipped: false
		});
	});

	it('is a good backup when it finishes after being taken for interrupted', async () => {
		const { store } = memoryStore();
		const put: typeof store.put = async (key, body) => {
			await failInterruptedBackups(db);
			await store.put(key, body);
		};
		await runBackup(db, 'manual', { ...fake, store: { ...store, put } });
		expect((await listRecentBackupRuns(db, 1))[0]).toMatchObject({ status: 'ok', error: null });
	});

	it('marks a run cut off with its worker as failed', async () => {
		await db.insert(schema.backupRuns).values({ trigger: 'scheduled', status: 'running' });
		await failInterruptedBackups(db);
		expect((await listRecentBackupRuns(db, 1))[0]).toMatchObject({
			status: 'failed',
			error: 'The backup was interrupted.'
		});
	});

	it('records a failure and uploads nothing', async () => {
		const { store, objects } = memoryStore();
		const result = await runBackup(db, 'scheduled', {
			config,
			store,
			databaseUrl: TEST_DATABASE_URL,
			dumpCommand: ['sh', '-c', 'printf partial; exit 3']
		});
		expect(result).toMatchObject({ ok: false });

		const [run] = await listRecentBackupRuns(db, 1);
		expect(run).toMatchObject({ trigger: 'scheduled', status: 'failed' });
		expect(run.error).toContain('exited with 3');
		expect(objects.size).toBe(0);
	});

	it.each([
		['postgres://codex:p%40ss@db:5432/codex', 'p@ss'],
		// A socket address has no host, which URL cannot read; it is passed on as it is.
		['postgres://codex:pw@/codex?host=/run', '']
	])('hands the dump the password of %s in the environment', async (databaseUrl, password) => {
		const { store, objects } = memoryStore();
		await runBackup(db, 'manual', {
			config,
			store,
			databaseUrl,
			dumpCommand: ['sh', '-c', 'printf "%s" "$PGPASSWORD"'],
			hashCommand: (scratch) => ['cat', scratch]
		});
		expect([...objects.values()].map(String)).toEqual([password]);
	});

	it('refuses politely when unconfigured', async () => {
		const result = await runBackup(db, 'manual', { config: null });
		expect(result).toMatchObject({ ok: false, reason: 'Backups are not set up.' });
	});
});

describe('pg_dump round trip', () => {
	it('dumps the real test database and pg_restore reads it back', async (context) => {
		// Needs a pg_dump whose major version can talk to the server; skip
		// quietly where the environment lacks it (CI installs it).
		const { execFile } = await import('node:child_process');
		const { promisify } = await import('node:util');
		const run = promisify(execFile);
		try {
			await run('pg_dump', ['--version']);
			await run('pg_restore', ['--version']);
			await run('psql', ['--version']);
		} catch (error) {
			// CI installs the client tools; a skip there would hide a broken backup.
			if (process.env.CI) throw error;
			context.skip();
			return;
		}

		const { store, objects } = memoryStore();
		const result = await runBackup(db, 'manual', {
			config,
			store,
			databaseUrl: TEST_DATABASE_URL
		});
		if (!result.ok) {
			// A version mismatch (client older than server) is an environment
			// problem, not a code one; skip rather than fail, except in CI.
			expect(result.reason).toMatch(/server version mismatch|aborting/);
			if (process.env.CI) throw new Error(result.reason);
			context.skip();
			return;
		}
		const dumpKey = result.key!;
		// A custom-format dump starts with the PGDMP magic bytes.
		expect(objects.get(dumpKey)?.subarray(0, 5).toString()).toBe('PGDMP');
		// pg_restore can list its table of contents, proving the archive is
		// readable end to end.
		const dumpFile = `${process.env.TMPDIR ?? '/tmp'}/codex-backup-test.dump`;
		const { writeFile, rm } = await import('node:fs/promises');
		await writeFile(dumpFile, objects.get(dumpKey)!);
		const { stdout } = await run('pg_restore', ['--list', dumpFile]);
		expect(stdout).toContain('TABLE DATA');

		// Restored onto an empty database, the result must be able to take the
		// next backup: backup_runs keeps its definition even though its rows
		// are left out of the dump.
		const restoreUrl = new URL(TEST_DATABASE_URL);
		restoreUrl.pathname = `${restoreUrl.pathname}_restore`;
		const adminUrl = new URL(TEST_DATABASE_URL);
		adminUrl.pathname = '/postgres';
		const admin = new pg.Client({ connectionString: adminUrl.toString() });
		await admin.connect();
		const restoreName = restoreUrl.pathname.slice(1);
		try {
			await admin.query(`drop database if exists "${restoreName}"`);
			await createDatabase(admin, restoreName);
			await restoreDumpFile(restoreUrl.toString(), dumpFile);
			const restoredPool = new pg.Pool({ connectionString: restoreUrl.toString() });
			// end() resolves before its clients finish closing, and the forced drop
			// below terminates them (57P01); without a listener the pool rethrows
			// that as an uncaught error and fails the run.
			restoredPool.on('error', () => {});
			try {
				const restored = drizzle(restoredPool, { schema });
				const runs = await listRecentBackupRuns(restored, 5);
				expect(runs).toHaveLength(0);
				const again = await runBackup(restored, 'manual', {
					config,
					store: memoryStore().store,
					databaseUrl: restoreUrl.toString()
				});
				expect(again).toMatchObject({ ok: true });
				expect(await listRecentBackupRuns(restored, 5)).toHaveLength(1);

				// Restoring over a database with a newer schema leaves nothing of
				// it behind, so the next migrate does not trip over a table the
				// restored ledger does not know about.
				await restoredPool.query('create table added_later (id int)');
				// A device's cursor from before a restore into the same cluster
				// starts a first fill after it: the restore writes a new sync epoch.
				const owner = crypto.randomUUID();
				const { cursor } = await readChanges(restored, owner, null);
				expect((await readChanges(restored, owner, cursor)).reset).toBe(false);
				await restoreDumpFile(restoreUrl.toString(), dumpFile);
				expect((await readChanges(restored, owner, cursor)).reset).toBe(true);
				const [{ later }] = (
					await restoredPool.query("select to_regclass('public.added_later') as later")
				).rows;
				expect(later).toBeNull();
				await migrate(restored, { migrationsFolder: 'drizzle' });

				// A dump from another cluster, whose transaction ids ran further:
				// sync starts over, so its later stamps and deletions are not kept.
				const writer = await seedUser(restored);
				const story = await seedStory(restored, writer.id);
				const far = '9000000000';
				await restoredPool.query('update stories set sync_xid = $1::xid8 where id = $2', [
					far,
					story.id
				]);
				// A review row's stamp trigger fires on any update, so the clear
				// stamps it with the restore's own id, which the first fill passes.
				const scene = await seedScene(restored, story.id);
				await restoredPool.query(
					'insert into review_threads (story_id, scene_id, sync_xid) values ($1, $2, $3::xid8)',
					[story.id, scene.id, far]
				);
				await restoredPool.query(
					`insert into sync_deletions (owner_id, kind, row_id, sync_xid)
					values ($1, 'scene', gen_random_uuid(), $2::xid8)`,
					[writer.id, far]
				);
				const elsewhere = `${dumpFile}.elsewhere`;
				await run('pg_dump', ['--format=custom', '--file', elsewhere, restoreUrl.toString()]);
				await restoreDumpFile(restoreUrl.toString(), elsewhere);
				await rm(elsewhere, { force: true });
				const stamps = await restoredPool.query(
					'select sync_xid from stories where id = $1 union all select sync_xid from sync_deletions',
					[story.id]
				);
				expect(stamps.rows).toEqual([{ sync_xid: null }]);
				const [review] = (
					await restoredPool.query(
						'select sync_xid <= pg_current_xact_id() as passed from review_threads'
					)
				).rows;
				expect(review.passed).toBe(true);
				// Sent with the first fill, then not again with every sync.
				const first = await readChanges(restored, writer.id, null);
				expect(first.stories.map((row) => row.id)).toEqual([story.id]);
				expect(first.reviews.map((row) => row.sceneId)).toEqual([scene.id]);
				const next = await readChanges(restored, writer.id, first.cursor);
				expect(next.stories).toEqual([]);
				expect(next.reviews).toEqual([]);

				// A broken dump leaves the database exactly as it was.
				const dump = objects.get(dumpKey)!;
				const broken = `${dumpFile}.broken`;
				await writeFile(broken, dump.subarray(0, Math.floor(dump.length * 0.9)));
				await restoredPool.query('create table kept (id int)');
				await expect(restoreDumpFile(restoreUrl.toString(), broken)).rejects.toThrow();
				await rm(broken, { force: true });
				const [{ kept }] = (await restoredPool.query("select to_regclass('public.kept') as kept"))
					.rows;
				expect(kept).not.toBeNull();

				// A dump from before app_settings (migration 0019) still restores.
				await restoredPool.query('drop table app_settings cascade');
				const old = `${dumpFile}.old`;
				await run('pg_dump', ['--format=custom', '--file', old, restoreUrl.toString()]);
				await restoreDumpFile(restoreUrl.toString(), old);
				await rm(old, { force: true });

				// psql stopping early (here, a database that does not exist) fails
				// the restore instead of leaving pg_restore stuck on a full pipe. The
				// dump is made well past the pipe buffer so the stall would show.
				await restoredPool.query('insert into kept select g from generate_series(1, 200000) g');
				const big = `${dumpFile}.big`;
				await run('pg_dump', [
					'--format=custom',
					'--compress=0',
					'--file',
					big,
					restoreUrl.toString()
				]);
				const missingUrl = new URL(restoreUrl);
				missingUrl.pathname = `${restoreUrl.pathname}_missing`;
				await expect(restoreDumpFile(missingUrl.toString(), big)).rejects.toThrow(/psql exited/);
				await rm(big, { force: true });
			} finally {
				await restoredPool.end();
			}
		} finally {
			await admin.query(`drop database if exists "${restoreName}" with (force)`);
			await admin.end();
			await rm(dumpFile, { force: true });
		}

		// The real regression: a second backup of the unchanged database hashes
		// the same and skips the upload. The custom archive's header timestamp
		// (and the per-run backup_runs row) used to defeat this, so the skip
		// never fired in production. The database is quiescent during this test.
		const second = await runBackup(db, 'manual', {
			config,
			store,
			databaseUrl: TEST_DATABASE_URL
		});
		expect(second).toMatchObject({ ok: true, skipped: true, key: null });
		expect(objects.size).toBe(1);
	}, 60_000);

	it('restores as a role that is not a superuser, keeping pgvector', async (context) => {
		const { execFile } = await import('node:child_process');
		const { promisify } = await import('node:util');
		try {
			await promisify(execFile)('pg_restore', ['--version']);
		} catch (error) {
			if (process.env.CI) throw error;
			context.skip();
			return;
		}
		const { store, objects } = memoryStore();
		const result = await runBackup(db, 'manual', {
			config,
			store,
			databaseUrl: TEST_DATABASE_URL
		});
		if (!result.ok) {
			if (process.env.CI) throw new Error(result.reason);
			context.skip();
			return;
		}
		const { writeFile, rm } = await import('node:fs/promises');
		const dumpFile = `${process.env.TMPDIR ?? '/tmp'}/codex-backup-nonsuper.dump`;
		await writeFile(dumpFile, objects.get(result.key!)!);

		// pgvector is not a trusted extension: a superuser creates it once, and
		// the restoring role, which owns the database, must not need to again.
		const base = new URL(TEST_DATABASE_URL);
		const name = `${base.pathname.slice(1)}_nonsuper`;
		const role = `${name}_role`;
		const adminUrl = new URL(TEST_DATABASE_URL);
		adminUrl.pathname = '/postgres';
		const admin = new pg.Client({ connectionString: adminUrl.toString() });
		await admin.connect();
		try {
			await admin.query(`drop database if exists "${name}" with (force)`);
			await admin.query(`drop role if exists "${role}"`);
			await admin.query(`create role "${role}" login password 'restore'`);
			await createDatabase(admin, name, role);
			const superUrl = new URL(TEST_DATABASE_URL);
			superUrl.pathname = `/${name}`;
			const superClient = new pg.Client({ connectionString: superUrl.toString() });
			await superClient.connect();
			await superClient.query('create extension vector');
			await superClient.query(`alter schema public owner to "${role}"`);
			await superClient.end();

			const roleUrl = new URL(superUrl);
			roleUrl.username = role;
			roleUrl.password = 'restore';
			// Twice: onto the empty database, then over the restored one.
			await restoreDumpFile(roleUrl.toString(), dumpFile);
			const added = new pg.Client({ connectionString: roleUrl.toString() });
			await added.connect();
			// A sequence owned by its column goes with the table, not on its own.
			await added.query('create table added_later (id int generated always as identity)');
			await added.end();
			await restoreDumpFile(roleUrl.toString(), dumpFile);

			const check = new pg.Client({ connectionString: roleUrl.toString() });
			await check.connect();
			try {
				const { rows } = await check.query(
					`select (select count(*)::int from pg_extension where extname = 'vector') as vector,
						to_regclass('public.users') is not null as users,
						to_regclass('public.added_later') is null as cleared`
				);
				expect(rows[0]).toEqual({ vector: 1, users: true, cleared: true });
			} finally {
				await check.end();
			}
		} finally {
			await admin.query(`drop database if exists "${name}" with (force)`);
			await admin.query(`drop role if exists "${role}"`);
			await admin.end();
			await rm(dumpFile, { force: true });
		}
	}, 60_000);
});

describe('latestBackupKey', () => {
	it('picks the newest real backup and ignores non-backup objects', () => {
		const older = backupKey('codex-backups', new Date('2026-06-01T01:00:00Z'));
		const newer = backupKey('codex-backups', new Date('2026-06-02T01:00:00Z'));
		// A leftover probe object sorts lexically after the codex- keys, so a
		// plain sort().at(-1) would wrongly pick it as latest.
		const probe = 'codex-backups/connection-probe';
		expect(latestBackupKey([older, probe, newer])).toBe(newer);
		expect(latestBackupKey([probe])).toBeNull();
		expect(latestBackupKey([])).toBeNull();
	});
});

describe('restoreBackupConfig', () => {
	const env = {
		BACKUP_S3_BUCKET: 'old-server',
		BACKUP_S3_PREFIX: 'nightly',
		BACKUP_S3_ACCESS_KEY_ID: 'env-id',
		BACKUP_S3_SECRET_ACCESS_KEY: 'env-secret'
	};

	beforeEach(async () => {
		process.env.APP_SECRET ||= 'restore-config-test-secret';
		const saved = await saveBackupStorage(db, {
			endpoint: '',
			region: 'auto',
			bucket: 'this-server',
			prefix: 'codex-backups',
			accessKeyId: 'panel-id',
			secretAccessKey: 'panel-secret',
			keepRecentHours: 48,
			keepDays: 30
		});
		expect(saved.ok).toBe(true);
	});

	afterEach(async () => {
		await pool.query(`delete from app_settings where key = 'backup-storage'`);
	});

	it('reads the panel settings by default', async () => {
		const { config } = await restoreBackupConfig(db, false, env);
		expect(config).toMatchObject({ bucket: 'this-server', secretAccessKey: 'panel-secret' });
	});

	it('reads only the environment with fromEnv, even with panel settings saved', async () => {
		const { config, messages } = await restoreBackupConfig(db, true, env);
		expect(config).toMatchObject({
			bucket: 'old-server',
			prefix: 'nightly',
			accessKeyId: 'env-id',
			secretAccessKey: 'env-secret'
		});
		expect(messages.join(' ')).toContain('--from-env');
	});

	it('reads the environment when the panel has no settings', async () => {
		await pool.query(`delete from app_settings where key = 'backup-storage'`);
		const { config, messages } = await restoreBackupConfig(db, false, env);
		expect(config).toMatchObject({ bucket: 'old-server', secretAccessKey: 'env-secret' });
		expect(messages.join(' ')).toContain('from the database (or its environment fallback)');
	});

	it('falls back to the environment when the database cannot be reached', async () => {
		const down = new pg.Pool({
			connectionString: 'postgres://codex:codex@127.0.0.1:1/nowhere',
			connectionTimeoutMillis: 1000
		});
		try {
			const { config, messages } = await restoreBackupConfig(drizzle(down, { schema }), false, env);
			expect(config).toMatchObject({ bucket: 'old-server' });
			expect(messages[0]).toMatch(/^Could not read configuration from the database/);
			expect(messages.at(-1)).toContain('BACKUP_S3_* environment variables');
		} finally {
			await down.end();
		}
	});

	it('falls back to the environment on a database with no tables yet', async () => {
		// The test database seen through an empty search path has no tables, as
		// a database the app has not started on yet.
		const empty = new pg.Pool({
			connectionString: TEST_DATABASE_URL,
			options: '-c search_path=no_such_schema'
		});
		try {
			const { config, messages } = await restoreBackupConfig(
				drizzle(empty, { schema }),
				false,
				env
			);
			expect(config).toMatchObject({ bucket: 'old-server' });
			expect(messages[0]).toMatch(/^Could not read configuration from the database/);
		} finally {
			await empty.end();
		}
	});
});
