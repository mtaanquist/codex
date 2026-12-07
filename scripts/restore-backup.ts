import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../src/lib/server/db/schema.ts';
import {
	describeBackupSource,
	latestBackupKey,
	parseRestoreArgs,
	restoreBackupConfig,
	restoreDumpFile,
	s3Store
} from '../src/lib/server/backups.ts';

// Restores an off-site backup into DATABASE_URL.
// Usage: node scripts/restore-backup.ts [--from-env] <object key | latest>
//
// Stop the app and worker first; the restore drops and recreates the
// application tables. Existing data in the target database is replaced, in one
// transaction: if anything fails, the database is left as it was.
const args = parseRestoreArgs(process.argv.slice(2));
if ('error' in args) {
	console.error(args.error);
	process.exit(1);
}
const { target, fromEnv } = args;

const databaseUrl = process.env.DATABASE_URL ?? 'postgres://codex:codex@localhost:5432/codex';

const pool = new pg.Pool({ connectionString: databaseUrl });
const { config, messages } = await restoreBackupConfig(drizzle(pool, { schema }), fromEnv).finally(
	() => pool.end()
);
for (const message of messages) console.log(message);
if (!config) {
	console.error(
		fromEnv
			? 'Set BACKUP_S3_BUCKET, BACKUP_S3_ACCESS_KEY_ID and BACKUP_S3_SECRET_ACCESS_KEY to use --from-env.'
			: 'Backups are not configured; set them in the admin panel or the BACKUP_S3_* variables first.'
	);
	process.exit(1);
}
console.log(describeBackupSource(config));
const store = s3Store(config);

let key = target;
if (target === 'latest') {
	const latest = latestBackupKey(await store.list());
	if (!latest) {
		console.error(`No backups found under ${config.prefix}/ in ${config.bucket}.`);
		process.exit(1);
	}
	key = latest;
}

console.log(`Restoring ${key} into ${databaseUrl.replace(/:[^:@/]+@/, ':***@')} ...`);
// Download in full before touching the database, so a dropped connection
// cannot leave a half-restored database behind.
const scratchDir = await mkdtemp(join(tmpdir(), 'codex-restore-'));
const dumpFile = join(scratchDir, 'backup.dump');
try {
	await pipeline(await store.get(key), createWriteStream(dumpFile));
	await restoreDumpFile(databaseUrl, dumpFile);
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	console.error('The restore did not complete; the database was left unchanged.');
	process.exitCode = 1;
} finally {
	await rm(scratchDir, { recursive: true, force: true });
}
if (!process.exitCode) console.log('Restore complete. Start the app and worker again.');
