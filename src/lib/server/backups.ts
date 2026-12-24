import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { desc, eq, isNotNull, and, sql } from 'drizzle-orm';
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import type { Database } from './auth.ts';
import { backupRuns } from './db/schema.ts';
import { errorFields, logEvent } from './log.ts';
import { makeS3Client } from './s3-client.ts';
import {
	effectiveS3,
	readSetting,
	s3SettingsView,
	saveS3Settings,
	type S3SettingsView,
	type SaveS3Input,
	type SaveS3Result,
	type StoredS3
} from './settings.ts';

// Off-site database backups to any S3-compatible bucket (S3, Backblaze B2,
// RustFS, R2). Off until the bucket and keys are set, in the admin panel or
// through the BACKUP_S3_* environment variables; settings saved in the panel
// win, the environment is the seed. The worker runs the scheduled and
// ad-hoc jobs; backup_runs holds the evidence either way.

export type BackupConfig = {
	endpoint: string | undefined;
	region: string;
	bucket: string;
	prefix: string;
	accessKeyId: string;
	secretAccessKey: string;
	// Tiered retention: every dump inside the recent window survives, then
	// the newest per UTC day out to keepDays. Frequency and depth stay
	// independently tunable that way.
	keepRecentHours: number;
	keepDays: number;
	cron: string;
};

function positiveInt(value: string | undefined, fallback: number) {
	const parsed = Number.parseInt(value ?? '', 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function backupConfig(env: Record<string, string | undefined> = process.env) {
	const bucket = env.BACKUP_S3_BUCKET;
	const accessKeyId = env.BACKUP_S3_ACCESS_KEY_ID;
	const secretAccessKey = env.BACKUP_S3_SECRET_ACCESS_KEY;
	if (!bucket || !accessKeyId || !secretAccessKey) return null;
	return {
		endpoint: env.BACKUP_S3_ENDPOINT || undefined,
		region: env.BACKUP_S3_REGION || 'auto',
		bucket,
		prefix: (env.BACKUP_S3_PREFIX || 'codex-backups').replace(/\/+$/, ''),
		accessKeyId,
		secretAccessKey,
		keepRecentHours: positiveInt(env.BACKUP_KEEP_RECENT_HOURS, 48),
		keepDays: positiveInt(env.BACKUP_KEEP_DAYS, 30),
		// Hourly: a day of lost prose is the failure mode this exists to
		// prevent, and unchanged hours skip the upload anyway.
		cron: env.BACKUP_CRON || '0 * * * *'
	} satisfies BackupConfig;
}

const BACKUPS_KEY = 'backup-storage';
export const BACKUP_PREFIX_DEFAULT = 'codex-backups';

type StoredBackups = StoredS3 & { keepRecentHours: number; keepDays: number };

// The effective backup config: settings saved in the admin panel win, the
// environment is the fallback. The cadence stays an operator concern, so
// BACKUP_CRON applies either way.
export async function effectiveBackupConfig(
	db: Database,
	env: Record<string, string | undefined> = process.env
): Promise<BackupConfig | null> {
	const stored = await effectiveS3(db, BACKUPS_KEY);
	if (stored) {
		const extras = (await readSetting<StoredBackups>(db, BACKUPS_KEY))!;
		return {
			endpoint: stored.endpoint || undefined,
			region: stored.region || 'auto',
			bucket: stored.bucket,
			prefix: stored.prefix,
			accessKeyId: stored.accessKeyId,
			secretAccessKey: stored.secretAccessKey,
			keepRecentHours: positiveInt(String(extras.keepRecentHours ?? ''), 48),
			keepDays: positiveInt(String(extras.keepDays ?? ''), 30),
			cron: env.BACKUP_CRON || '0 * * * *'
		};
	}
	return backupConfig(env);
}

export const RESTORE_USAGE =
	'Usage: node scripts/restore-backup.ts [--from-env] <object key | latest>';

// Arguments of scripts/restore-backup.ts. --from-env reads the bucket from the
// BACKUP_S3_* environment only, ignoring settings saved in the admin panel, so
// a new server can restore from the old server's bucket.
export function parseRestoreArgs(
	args: string[]
): { target: string; fromEnv: boolean } | { error: string } {
	const fromEnv = args.includes('--from-env');
	const rest = args.filter((arg) => arg !== '--from-env');
	const unknown = rest.find((arg) => arg.startsWith('-'));
	if (unknown) return { error: `Unknown option ${unknown}. ${RESTORE_USAGE}` };
	if (rest.length !== 1 || !rest[0].trim()) return { error: RESTORE_USAGE };
	return { target: rest[0], fromEnv };
}

// The bucket a restore reads. By default the same config the backup job uses
// (panel settings win, effectiveBackupConfig), so a panel-only instance
// restores from the bucket it backs up to. If the database cannot be read -
// the disaster-recovery case - the environment alone. fromEnv skips the
// database, for restoring another server's bucket. The messages say which
// source was used, for the operator.
export async function restoreBackupConfig(
	db: Database,
	fromEnv: boolean,
	env: Record<string, string | undefined> = process.env
): Promise<{ config: BackupConfig | null; messages: string[] }> {
	if (fromEnv) {
		return {
			config: backupConfig(env),
			messages: ['Using the BACKUP_S3_* environment variables (--from-env).']
		};
	}
	const messages: string[] = [];
	try {
		const config = await effectiveBackupConfig(db, env);
		if (config) {
			messages.push(
				'Using the backup configuration from the database (or its environment fallback).'
			);
			return { config, messages };
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		messages.push(
			`Could not read configuration from the database (${message}); ` +
				'falling back to the BACKUP_S3_* environment variables.'
		);
	}
	const config = backupConfig(env);
	if (config) {
		messages.push('Using the backup configuration from the BACKUP_S3_* environment variables.');
	}
	return { config, messages };
}

export function describeBackupSource(config: BackupConfig) {
	const where = config.endpoint ? ` at ${config.endpoint}` : '';
	return `Reading backups from bucket ${config.bucket}${where}, prefix ${config.prefix}/.`;
}

export async function backupStorageView(
	db: Database
): Promise<S3SettingsView & { keepRecentHours: number; keepDays: number }> {
	const view = await s3SettingsView(db, BACKUPS_KEY, backupConfig());
	if (view.source === 'database') {
		const extras = (await readSetting<StoredBackups>(db, BACKUPS_KEY))!;
		return {
			...view,
			keepRecentHours: positiveInt(String(extras.keepRecentHours ?? ''), 48),
			keepDays: positiveInt(String(extras.keepDays ?? ''), 30)
		};
	}
	const env = backupConfig();
	return {
		...view,
		keepRecentHours: env?.keepRecentHours ?? 48,
		keepDays: env?.keepDays ?? 30
	};
}

export async function saveBackupStorage(
	db: Database,
	input: SaveS3Input & { keepRecentHours: number; keepDays: number }
): Promise<SaveS3Result> {
	if (!Number.isInteger(input.keepRecentHours) || input.keepRecentHours < 1) {
		return { ok: false, reason: 'Keep every dump for at least one hour.' };
	}
	if (!Number.isInteger(input.keepDays) || input.keepDays < 1) {
		return { ok: false, reason: 'Keep daily dumps for at least one day.' };
	}
	return saveS3Settings(db, BACKUPS_KEY, input, BACKUP_PREFIX_DEFAULT, {
		keepRecentHours: input.keepRecentHours,
		keepDays: input.keepDays
	});
}

// Timestamped keys sort lexically in age order, which both pruning and
// "restore latest" rely on.
export function backupKey(prefix: string, when: Date) {
	const stamp = when.toISOString().replace(/[:.]/g, '-');
	return `${prefix}/codex-${stamp}.dump`;
}

// The moment a key was written, recovered from its name; null for keys
// this code did not produce.
export function backupKeyTime(key: string): Date | null {
	const match = /codex-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.dump$/.exec(key);
	if (!match) return null;
	const [, day, hh, mm, ss, ms] = match;
	const date = new Date(`${day}T${hh}:${mm}:${ss}.${ms}Z`);
	return Number.isNaN(date.getTime()) ? null : date;
}

// The newest real backup under the prefix. Only keys this code wrote count:
// a leftover connection-probe object (s3-client.ts) sorts after the codex-*
// keys and would otherwise be picked as "latest", then fail pg_restore on
// bytes that are not an archive.
export function latestBackupKey(keys: string[]): string | null {
	let best: { key: string; time: number } | null = null;
	for (const key of keys) {
		const time = backupKeyTime(key)?.getTime();
		if (time === undefined) continue;
		if (!best || time > best.time) best = { key, time };
	}
	return best?.key ?? null;
}

// Tiered pruning: keep everything from the recent window, the newest per
// UTC day out to keepDays, and anything whose name cannot be parsed
// (never delete what is not understood).
export function selectPrunable(
	keys: string[],
	now: Date,
	keepRecentHours: number,
	keepDays: number
): string[] {
	const recentCutoff = now.getTime() - keepRecentHours * 3_600_000;
	const dailyCutoff = now.getTime() - keepDays * 86_400_000;
	const keep = new Set<string>();
	const byDay = new Map<string, { key: string; time: number }>();
	for (const key of keys) {
		const time = backupKeyTime(key)?.getTime();
		if (time === undefined) {
			keep.add(key);
			continue;
		}
		if (time >= recentCutoff) {
			keep.add(key);
			continue;
		}
		if (time < dailyCutoff) continue;
		const day = new Date(time).toISOString().slice(0, 10);
		const best = byDay.get(day);
		if (!best || time > best.time) byDay.set(day, { key, time });
	}
	for (const { key } of byDay.values()) keep.add(key);
	return keys.filter((key) => !keep.has(key));
}

// The bucket operations the backup job needs, small enough to fake in
// tests; s3Store is the real one.
export type BackupStore = {
	put(key: string, body: Readable): Promise<void>;
	list(): Promise<string[]>;
	remove(key: string): Promise<void>;
	get(key: string): Promise<Readable>;
};

export function s3Store(config: BackupConfig): BackupStore {
	const client = makeS3Client(config);
	return {
		async put(key, body) {
			const upload = new Upload({
				client,
				params: { Bucket: config.bucket, Key: key, Body: body }
			});
			await upload.done();
		},
		async list() {
			const keys: string[] = [];
			let token: string | undefined;
			do {
				const page = await client.send(
					new ListObjectsV2Command({
						Bucket: config.bucket,
						Prefix: `${config.prefix}/`,
						ContinuationToken: token
					})
				);
				for (const object of page.Contents ?? []) {
					if (object.Key) keys.push(object.Key);
				}
				token = page.IsTruncated ? page.NextContinuationToken : undefined;
			} while (token);
			return keys;
		},
		async remove(key) {
			await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
		},
		async get(key) {
			const object = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
			if (!object.Body) throw new Error(`empty object: ${key}`);
			return object.Body as Readable;
		}
	};
}

function exitCode(child: ReturnType<typeof spawn>): Promise<number> {
	return new Promise((resolve, reject) => {
		child.on('error', reject);
		child.on('close', (code) => resolve(code ?? 1));
	});
}

export type BackupRunOptions = {
	config?: BackupConfig | null;
	store?: BackupStore;
	databaseUrl?: string;
	// The dump command, injectable for tests; production uses pg_dump.
	dumpCommand?: string[];
	// How the unchanged-since-last-run hash is derived from the scratch dump.
	// Injectable for tests; production renders the archive as plain SQL with
	// pg_restore (see hashDump).
	hashCommand?: (scratchPath: string) => string[];
	now?: Date;
};

// The custom-format archive embeds its creation timestamp in the header, so
// hashing the dump bytes makes two dumps of identical data differ every time
// and the skip never fires. pg_restore renders the archive back to plain SQL,
// which carries no timestamp, so identical data hashes identically.
function defaultHashCommand(scratchPath: string): string[] {
	// `-f -` writes the plain SQL to stdout (pg_restore requires one of -f/-d).
	return ['pg_restore', '--no-owner', '-f', '-', scratchPath];
}

async function hashDump(
	scratchPath: string,
	build: (scratchPath: string) => string[] = defaultHashCommand
): Promise<string> {
	const [cmd, ...args] = build(scratchPath);
	const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
	const exited = exitCode(child);
	let stderr = '';
	child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
	const hash = createHash('sha256');
	// Hash line by line so the one non-deterministic part can be skipped:
	// pg_dump 18+ wraps the script in \restrict/\unrestrict guards carrying a
	// random nonce, which would otherwise make identical data hash differently.
	const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
	for await (const line of lines) {
		if (line.startsWith('\\restrict ') || line.startsWith('\\unrestrict ')) continue;
		hash.update(line);
		hash.update('\n');
	}
	const code = await exited;
	if (code !== 0) {
		throw new Error(`${cmd} (hash) exited with ${code}: ${stderr.slice(0, 500)}`);
	}
	return hash.digest('hex');
}

// The password goes in the environment: a command line is readable by every
// process on the host.
function connection(databaseUrl: string): { url: string; env: NodeJS.ProcessEnv } {
	if (!URL.canParse(databaseUrl)) return { url: databaseUrl, env: process.env };
	const url = new URL(databaseUrl);
	const password = decodeURIComponent(url.password);
	url.password = '';
	return { url: url.href, env: password ? { ...process.env, PGPASSWORD: password } : process.env };
}

// One full backup: dump to a scratch file, skip the upload when nothing
// changed since the last run, otherwise upload and prune. Failures are
// recorded too; a backup nobody can see failing is worse than none.
export async function runBackup(
	db: Database,
	trigger: 'scheduled' | 'manual',
	options: BackupRunOptions = {}
): Promise<{ ok: true; key: string | null; skipped: boolean } | { ok: false; reason: string }> {
	const config = options.config !== undefined ? options.config : await effectiveBackupConfig(db);
	if (!config) return { ok: false, reason: 'Backups are not set up.' };
	const store = options.store ?? s3Store(config);
	const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL;
	if (!databaseUrl) return { ok: false, reason: 'DATABASE_URL is not set on the server.' };

	const [run] = await db
		.insert(backupRuns)
		.values({ trigger, status: 'running' })
		.returning({ id: backupRuns.id });

	const now = options.now ?? new Date();
	const scratch = join(tmpdir(), `codex-backup-${run.id}.dump`);
	try {
		const { url, env } = connection(databaseUrl);
		const [cmd, ...args] = options.dumpCommand ?? [
			'pg_dump',
			'--format=custom',
			// Queue state is transient and pg-boss recreates its schema on
			// start; its partitioned tables also break pg_restore --clean.
			'--exclude-schema=pgboss',
			// This run writes a backup_runs row before dumping, so including its
			// rows would make every dump differ from the last and defeat the
			// unchanged-hour skip. The rows are operational evidence, not user
			// data; the table itself stays, or a restore onto an empty database
			// has nowhere to record the next backup.
			'--exclude-table-data=backup_runs',
			'--dbname',
			url
		];
		const dump = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
		// Listen for the exit before any awaiting, or a fast dump's close
		// event fires while the file write is in flight and is never seen.
		const exited = exitCode(dump);
		let stderr = '';
		dump.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));

		// To a scratch file first: nothing reaches the bucket until the dump
		// is known whole, and the hash decides whether it needs to at all.
		await pipeline(dump.stdout!, createWriteStream(scratch));
		const code = await exited;
		if (code !== 0) {
			throw new Error(`${cmd} exited with ${code}: ${stderr.slice(0, 500)}`);
		}
		const sizeBytes = (await stat(scratch)).size;
		// Hash a deterministic rendering of the dump, not its raw bytes, so the
		// unchanged-hour skip below actually fires (see hashDump).
		const contentHash = await hashDump(scratch, options.hashCommand);

		// Same bytes as the last upload, and that is still in the bucket (which may
		// have been changed or emptied since): record the cadence, upload nothing.
		const [previous] = await db
			.select({ contentHash: backupRuns.contentHash, objectKey: backupRuns.objectKey })
			.from(backupRuns)
			.where(and(eq(backupRuns.status, 'ok'), isNotNull(backupRuns.objectKey)))
			.orderBy(desc(backupRuns.startedAt))
			.limit(1);
		if (
			previous?.contentHash === contentHash &&
			// A key that may not list still backs up: uploaded when it cannot tell.
			(await store.list().catch((): string[] => [])).includes(previous.objectKey!)
		) {
			await db
				.update(backupRuns)
				.set({ status: 'skipped', error: null, sizeBytes, contentHash, finishedAt: sql`now()` })
				.where(eq(backupRuns.id, run.id));
			return { ok: true, key: null, skipped: true };
		}

		const key = backupKey(config.prefix, now);
		await store.put(key, createReadStream(scratch));
		await db
			.update(backupRuns)
			.set({
				status: 'ok',
				error: null,
				objectKey: key,
				sizeBytes,
				contentHash,
				finishedAt: sql`now()`
			})
			.where(eq(backupRuns.id, run.id));

		// Tiered pruning; the dump that just landed is inside the recent
		// window by definition. It is safe by now, so a failure here is only logged:
		// the next upload prunes again.
		try {
			const keys = await store.list();
			for (const old of selectPrunable(keys, now, config.keepRecentHours, config.keepDays)) {
				await store.remove(old);
			}
		} catch (error) {
			logEvent('error', 'backup.prune_failed', errorFields(error));
		}
		return { ok: true, key, skipped: false };
	} catch (error) {
		await db
			.update(backupRuns)
			.set({
				status: 'failed',
				error: error instanceof Error ? error.message : String(error),
				finishedAt: sql`now()`
			})
			.where(eq(backupRuns.id, run.id));
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	} finally {
		await rm(scratch, { force: true });
	}
}

// Run at worker start: a run still marked running then was cut off with the
// worker that ran it. One that is finishing after all sets its own status.
export async function failInterruptedBackups(db: Database): Promise<void> {
	await db
		.update(backupRuns)
		.set({ status: 'failed', error: 'The backup was interrupted.', finishedAt: sql`now()` })
		.where(eq(backupRuns.status, 'running'));
}

export async function listRecentBackupRuns(db: Database, limit = 10) {
	return await db.select().from(backupRuns).orderBy(desc(backupRuns.startedAt)).limit(limit);
}

// app_settings key of the random epoch each restore writes (see restoreWithList).
export const SYNC_EPOCH_KEY = 'sync_epoch';
// The dump's script empties search_path; triggers on the table need public.
// A dump older than app_settings (migration 0019) has no copies to outdate.
// Sync starts over: every device fills again under the new epoch, so the
// deletions recorded before are no use, and a stamp from another cluster's
// later transactions would send its row with every sync until this cluster's
// ids pass it; it is cleared (the row is sent with the first fill). The review
// tables' stamp triggers fire on any update, so theirs is set to this
// restore's own id instead, which the first fill passes just the same.
const NEW_SYNC_EPOCH = `SET LOCAL search_path TO public;
DO $$
DECLARE
	t regclass;
BEGIN
IF to_regclass('public.app_settings') IS NOT NULL THEN
INSERT INTO app_settings (key, value) VALUES ('${SYNC_EPOCH_KEY}', to_jsonb(gen_random_uuid()::text))
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
END IF;
IF to_regclass('public.sync_deletions') IS NOT NULL THEN
TRUNCATE sync_deletions;
END IF;
FOR t IN
	SELECT a.attrelid::regclass FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
	WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
		AND a.attname = 'sync_xid' AND NOT a.attisdropped
		AND c.relname <> 'sync_deletions'
LOOP
	EXECUTE format('UPDATE %s SET sync_xid = NULL WHERE sync_xid > pg_current_xact_id()', t);
END LOOP;
END $$;
`;

// Empties the public schema except for extensions; objects owned by another
// object (an identity column's sequence) go with it. pgvector can only be
// created by a superuser, so dropping the schema (which drops the extension
// with it) would leave a restore by any other role unable to bring it back.
const CLEAR_PUBLIC = `CREATE SCHEMA IF NOT EXISTS public;
DO $$
DECLARE
	o record;
BEGIN
	FOR o IN
		SELECT DISTINCT (pg_identify_object(d.classid, d.objid, 0)).*
		FROM pg_depend d
		WHERE d.refclassid = 'pg_namespace'::regclass
			AND d.refobjid = 'public'::regnamespace
			AND d.deptype = 'n'
			AND d.classid <> 'pg_extension'::regclass
			AND NOT EXISTS (
				SELECT 1 FROM pg_depend e
				WHERE e.classid = d.classid AND e.objid = d.objid AND e.deptype IN ('e', 'i')
			)
			-- Extended statistics have no DROP form under their type name and go
			-- with their table anyway.
			AND d.classid <> 'pg_statistic_ext'::regclass
	LOOP
		EXECUTE format('DROP %s IF EXISTS %s CASCADE', o.type, o.identity);
	END LOOP;
END $$;
`;

// The dump's table of contents, less the comments on extensions: only an
// extension's owner (a superuser, for pgvector) may set them, and the
// extensions themselves are kept by CLEAR_PUBLIC.
async function restoreList(dumpFile: string, listFile: string): Promise<void> {
	const child = spawn('pg_restore', ['--list', dumpFile], { stdio: ['ignore', 'pipe', 'pipe'] });
	const exited = exitCode(child);
	let stdout = '';
	let stderr = '';
	child.stdout!.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
	child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
	const code = await exited.catch(() => 1);
	if (code !== 0) throw new Error(`pg_restore --list exited with ${code}: ${stderr.trim()}`);
	const kept = stdout
		.split('\n')
		.filter((line) => !/^\d+; \d+ \d+ COMMENT - EXTENSION /.test(line));
	await writeFile(listFile, kept.join('\n'));
}

// Replaces the application data in databaseUrl with a dump, all or nothing.
// The drizzle schema and everything in public but its extensions are dropped
// and rebuilt from the dump in one transaction, so tables added by migrations
// newer than the dump do not survive to clash with the restored migration
// ledger, and a failure part way leaves the database as it was. The job-queue
// schema is not in the dump and is left alone.
export async function restoreDumpFile(databaseUrl: string, dumpFile: string): Promise<void> {
	const listFile = `${dumpFile}.list`;
	try {
		await restoreList(dumpFile, listFile);
		await restoreWithList(databaseUrl, dumpFile, listFile);
	} finally {
		await rm(listFile, { force: true });
	}
}

async function restoreWithList(
	databaseUrl: string,
	dumpFile: string,
	listFile: string
): Promise<void> {
	const { url, env } = connection(databaseUrl);
	const psql = spawn('psql', ['--no-psqlrc', '--quiet', '-v', 'ON_ERROR_STOP=1', url], {
		env,
		stdio: ['pipe', 'ignore', 'pipe']
	});
	const psqlExited = exitCode(psql);
	let psqlErr = '';
	psql.stderr?.on('data', (chunk: Buffer) => (psqlErr += chunk.toString()));
	psql.stdin!.on('error', () => {});
	psql.stdin!.write(`BEGIN;\nDROP SCHEMA IF EXISTS drizzle CASCADE;\n${CLEAR_PUBLIC}`);

	const script = spawn(
		'pg_restore',
		['--no-owner', '--use-list', listFile, '--file', '-', dumpFile],
		{
			stdio: ['ignore', 'pipe', 'pipe']
		}
	);
	const scriptExited = exitCode(script);
	let scriptErr = '';
	script.stderr?.on('data', (chunk: Buffer) => (scriptErr += chunk.toString()));
	script.stdout!.pipe(psql.stdin!, { end: false });
	// If psql stops early (a refused connection, an error in the script), the
	// pipe stalls and pg_restore would wait forever on a full buffer. It only
	// reads the dump, so a hard kill loses nothing.
	const stopScript = () => script.kill('SIGKILL');
	void psqlExited.then(stopScript, stopScript);

	// The COMMIT is only sent once the whole script was produced. Ending the
	// input without it closes the session, which rolls everything back.
	const scriptCode = await scriptExited.catch(() => 1);
	// A new sync epoch in the same transaction: cursors devices took before the
	// restore no longer match, so they fill again (sync-changes.ts boundTo);
	// sync state starts over with it (NEW_SYNC_EPOCH).
	if (scriptCode === 0) psql.stdin!.write(`${NEW_SYNC_EPOCH}COMMIT;\n`);
	psql.stdin!.end();
	const psqlCode = await psqlExited.catch(() => 1);
	// psql's error comes first: when it stopped early, pg_restore's failure is
	// only the kill above.
	if (psqlCode !== 0) throw new Error(`psql exited with ${psqlCode}: ${psqlErr.trim()}`);
	if (scriptCode !== 0) {
		throw new Error(`pg_restore exited with ${scriptCode}: ${scriptErr.trim()}`);
	}
}
