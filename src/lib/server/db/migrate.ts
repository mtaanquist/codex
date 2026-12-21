import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

// Imported by scripts/migrate.ts under plain Node, so relative imports only.

type JournalEntry = { tag: string; when: number };

// Drizzle applies only migrations whose `when` is newer than the last applied
// one, so an entry that does not sort after its predecessor (a branch generated
// before another one merged) would be skipped without a word in production.
export function outOfOrderMigrations(entries: JournalEntry[]): string[] {
	const bad: string[] = [];
	for (let i = 1; i < entries.length; i++) {
		if (entries[i].when <= entries[i - 1].when) bad.push(entries[i].tag);
	}
	return bad;
}

export function readJournal(migrationsFolder: string): JournalEntry[] {
	const raw = readFileSync(join(migrationsFolder, 'meta', '_journal.json'), 'utf8');
	return (JSON.parse(raw) as { entries: JournalEntry[] }).entries;
}

// The application_name a long read sets for its transaction (the unused image
// sweep's, see unused-assets.ts). Such a read holds a lock on every table it
// reads for hours; a migration's ALTER TABLE would queue behind it and every
// later query on that table behind the ALTER. The migrator cancels these
// reads before applying anything; they are read-only and retried next night.
export const CANCEL_ON_MIGRATE_APP_NAME = 'codex-unused-asset-sweep';

// The advisory lock each of those reads holds shared for its transaction
// (see longRead in unused-assets.ts). The migrator takes it exclusively before
// applying anything, so no read starts while the migrations run.
export const SWEEP_LOCK_SQL = `hashtext('codex:unused-asset-sweep')`;

// The journal time of the last migration applied, or null for a fresh database.
async function lastApplied(client: pg.Client): Promise<number | null> {
	const { rows } = await client.query<{ exists: boolean }>(
		`select to_regclass('drizzle.__drizzle_migrations') is not null as exists`
	);
	if (!rows[0].exists) return null;
	const last = await client.query<{ when: string | null }>(
		`select max(created_at)::text as when from drizzle.__drizzle_migrations`
	);
	return last.rows[0].when === null ? null : Number(last.rows[0].when);
}

export const NO_LEDGER_MESSAGE =
	'This database has a users table but no Codex migration history, so it is not a Codex ' +
	'database this release can set up. Point DATABASE_URL at an empty database, or restore a ' +
	'Codex backup into it. See docs/SELF-HOSTING.md.';

export const UNKNOWN_MIGRATION_MESSAGE =
	'This database has a migration this release does not know (from a later release, or a ' +
	'4.4.x patch release made after this one). Applying this release over it could skip ' +
	'changes the database needs, so it stops. Run a Codex release that includes every ' +
	'migration this database has. See "Updating" in docs/SELF-HOSTING.md.';

export const SKIPPED_MIGRATION_MESSAGE =
	'This database lacks a migration of this release that is older than the newest one it ' +
	'has (a 4.4.x patch release applied before this release). The migration tool would skip ' +
	'it, so it stops and changes nothing. Restore the backup taken before the update, or ask ' +
	'for help in the project issues. See "Updating" in docs/SELF-HOSTING.md.';

export const TOO_OLD_MESSAGE =
	'This database was last updated by a Codex release older than 4.4.0, and this release ' +
	'cannot update it directly. Run Codex 4.4.0 once so its migrations apply, then start ' +
	'this release again. See "Updating" in docs/SELF-HOSTING.md.';

// The sweep's reads this role may signal. The name is checked in the same
// statement as the cancel, so a pooled connection that has since moved on to
// other work is not cancelled.
const LONG_READS = `from pg_stat_activity
	where application_name = $1 and datname = current_database() and pid <> pg_backend_pid()
		and (pg_has_role(usesysid, 'USAGE') or pg_has_role('pg_signal_backend', 'USAGE'))`;

/** Cancels the long reads that would hold up a migration; returns how many. */
export async function cancelLongReads(client: pg.ClientBase): Promise<number> {
	return (await cancelReads(client)).length;
}

// The pids of the reads cancelled.
async function cancelReads(client: pg.ClientBase): Promise<number[]> {
	const cancelledPids = (rows: { pid: number; cancelled: boolean }[]) =>
		rows.filter((row) => row.cancelled).map((row) => row.pid);
	try {
		const { rows } = await client.query<{ pid: number; cancelled: boolean }>(
			`select pid, pg_cancel_backend(pid) as cancelled ${LONG_READS}`,
			[CANCEL_ON_MIGRATE_APP_NAME]
		);
		return cancelledPids(rows);
	} catch {
		// pg_cancel_backend raises an error, rather than returning false, for a
		// backend this role still may not signal (a superuser's), which fails the
		// whole statement. Cancel one at a time instead, logging and passing over
		// a refusal: the migration then waits for that read to end instead of not
		// starting at all.
	}
	const { rows } = await client.query<{ pid: number }>(`select pid ${LONG_READS}`, [
		CANCEL_ON_MIGRATE_APP_NAME
	]);
	const cancelled: number[] = [];
	for (const { pid } of rows) {
		try {
			const result = await client.query<{ pid: number; cancelled: boolean }>(
				`select pid, pg_cancel_backend(pid) as cancelled ${LONG_READS} and pid = $2`,
				[CANCEL_ON_MIGRATE_APP_NAME, pid]
			);
			cancelled.push(...cancelledPids(result.rows));
		} catch (error) {
			console.warn(
				`Could not cancel long-running read ${pid}: ${error instanceof Error ? error.message : String(error)}`
			);
		}
	}
	return cancelled;
}

/**
 * Cancels the long reads and takes the sweep lock for this session, so none
 * starts again until the session ends; returns how many reads were cancelled.
 * A cancel that lands between a read's statements is lost, and that read then
 * still holds the lock, so it cancels again until the lock comes free. A read
 * cancelled twice (its rollback had not reached the server yet) counts once.
 * After about five seconds (a read this role may not cancel) it waits for the
 * lock.
 */
export async function holdOffLongReads(client: pg.ClientBase): Promise<number> {
	// Once whatever the lock says, so a named read that holds no lock goes too.
	const cancelled = new Set(await cancelReads(client));
	for (let attempt = 0; attempt < 100; attempt++) {
		const { rows } = await client.query<{ locked: boolean }>(
			`select pg_try_advisory_lock(${SWEEP_LOCK_SQL}) as locked`
		);
		if (rows[0].locked) return cancelled.size;
		for (const pid of await cancelReads(client)) cancelled.add(pid);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	await client.query(`select pg_advisory_lock(${SWEEP_LOCK_SQL})`);
	return cancelled.size;
}

export const PGVECTOR_MISSING_MESSAGE =
	'The database has no pgvector extension, which Codex needs from version 4.0.0. ' +
	'Switch the database image to pgvector/pgvector:1.0.0-pg18-trixie (or install pgvector ' +
	'on your own PostgreSQL 18 server) and start Codex again. See "Updating" in docs/SELF-HOSTING.md.';

/** Whether pgvector is installed in this database or can be installed. */
export async function hasPgvector(client: pg.ClientBase): Promise<boolean> {
	const { rows } = await client.query<{ ok: boolean }>(
		`select exists (select 1 from pg_available_extensions where name = 'vector') as ok`
	);
	return rows[0].ok;
}

// pgvector is not a trusted extension, so a role that is not a superuser
// passes the availability check yet fails to create it.
export function explainPgvectorError(error: unknown): unknown {
	const cause = (error as { cause?: unknown })?.cause ?? error;
	const { code, message } = (cause ?? {}) as { code?: string; message?: string };
	if (code === '42501' && message?.includes('"vector"')) {
		return new Error(
			'The database user may not create the pgvector extension. Connect to the Codex database as a ' +
				'superuser, run CREATE EXTENSION vector; and start Codex again. See "Updating" in docs/SELF-HOSTING.md.',
			{ cause: error }
		);
	}
	// Any other refusal to create it, such as a managed service's allow-list.
	if (message && /extension "vector"|vector\.control/.test(message)) {
		return new Error(
			`The database could not create the pgvector extension (${message}). Install or allow ` +
				'pgvector on the database server, or ask your provider to, and start Codex again. See ' +
				'"Updating" in docs/SELF-HOSTING.md.',
			{ cause: error }
		);
	}
	return error;
}

// Applies pending migrations while holding a session advisory lock, so the app
// and worker (or several replicas) starting together apply each migration once:
// drizzle reads the last applied row outside its transaction and takes no lock.
export async function runMigrations(
	connectionString: string,
	migrationsFolder = 'drizzle',
	// A seam for the test of a server without pgvector.
	checks: { hasPgvector: (client: pg.ClientBase) => Promise<boolean> } = { hasPgvector }
) {
	const entries = readJournal(migrationsFolder);
	const bad = outOfOrderMigrations(entries);
	if (bad.length > 0) {
		throw new Error(
			`Migrations out of order in the journal (their "when" is not after the previous entry): ${bad.join(', ')}. Regenerate them so they sort last.`
		);
	}
	const client = new pg.Client({ connectionString });
	// A migration's warnings reach the log rather than only the database server's.
	client.on('notice', (notice) => {
		// SQLSTATE class 01 is a warning; the severity text is translated.
		if (notice.code?.startsWith('01')) console.warn(`Migration warning: ${notice.message}`);
	});
	await client.connect();
	try {
		await client.query(`select pg_advisory_lock(hashtext('codex:migrations'))`);
		const applied = await lastApplied(client);
		// The first entry is the baseline of every migration up to 4.4.0, under
		// the time of the last of them: drizzle would skip it on a database that
		// stopped earlier, and apply the later ones to a schema they do not fit.
		if (applied !== null && entries.length > 0 && applied < entries[0].when) {
			throw new Error(TOO_OLD_MESSAGE);
		}
		// drizzle applies only entries newer than the last applied one, so a
		// migration past the baseline that the journal lacks (a later 4.4.x
		// patch), or one it carries after entries this database never had (that
		// patch, merged after 5.0's own), would make it skip them.
		if (applied !== null && entries.length > 0) {
			const known = new Set(entries.map((entry) => entry.when));
			const { rows } = await client.query<{ when: string }>(
				`select created_at::text as when from drizzle.__drizzle_migrations where created_at > $1`,
				[entries[0].when]
			);
			const ledger = new Set(rows.map((row) => Number(row.when)));
			if ([...ledger].some((when) => !known.has(when))) {
				throw new Error(UNKNOWN_MIGRATION_MESSAGE);
			}
			if (entries.slice(1).some((entry) => entry.when < applied && !ledger.has(entry.when))) {
				throw new Error(SKIPPED_MIGRATION_MESSAGE);
			}
		}
		// Without a ledger the baseline would clash with the tables already there.
		if (applied === null) {
			const { rows } = await client.query<{ found: boolean }>(
				`select to_regclass('public.users') is not null as found`
			);
			if (rows[0].found) throw new Error(NO_LEDGER_MESSAGE);
		}
		if (entries.length > 0 && entries[entries.length - 1].when > (applied ?? -Infinity)) {
			// Checked first so a server without it stops with directions instead
			// of postgres's bare "extension is not available".
			if (!(await checks.hasPgvector(client))) throw new Error(PGVECTOR_MISSING_MESSAGE);
			// Some migrations rebuild indexes, which on a large database takes long
			// enough to look like a hang.
			console.log('Applying migrations. On a large database this can take several minutes.');
			const cancelled = await holdOffLongReads(client);
			if (cancelled > 0) {
				console.log(`Cancelled ${cancelled} long-running read(s) so the migrations can run.`);
			}
		}
		await migrate(drizzle(client), { migrationsFolder }).catch((error: unknown) => {
			throw explainPgvectorError(error);
		});
	} finally {
		// Ending the session releases the lock, also when migrate threw.
		await client.end();
	}
}
