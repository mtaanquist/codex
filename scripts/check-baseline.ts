import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

// Proves drizzle/0160_baseline.sql still builds what 4.4.0's own migrations
// 0000 to 0160 built (#2708): one database is migrated from the v4.4.0 tag's
// drizzle folder, one from today's folder up to the baseline, and their
// pg_dump --schema-only and seeded rows must match. Needs the v4.4.0 tag
// (git fetch origin tag v4.4.0) and a pg_dump as new as the server.
// Usage: node scripts/check-baseline.ts [postgres://user:pass@host:port/any]
const server = process.argv[2] ?? 'postgres://codex:codex@localhost:5432/codex';
const TAG = 'v4.4.0';

try {
	execFileSync('git', ['rev-parse', '--verify', '--quiet', `${TAG}^{commit}`], { stdio: 'ignore' });
} catch {
	throw new Error(`Tag ${TAG} is missing: run git fetch origin tag ${TAG}`);
}

const work = mkdtempSync(join(tmpdir(), 'codex-baseline-check-'));
try {
	// 4.4.0's runMigrations was drizzle's migrate behind a lock and checks.
	const old = join(work, 'old');
	execFileSync('sh', ['-c', `mkdir "${old}" && git archive ${TAG} drizzle | tar -x -C "${old}"`]);
	const oldDump = await build('codex_baseline_old', join(old, 'drizzle'));

	const now = join(work, 'now');
	cpSync('drizzle', now, { recursive: true });
	const journalPath = join(now, 'meta', '_journal.json');
	const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
	const last = journal.entries.findIndex((entry: { tag: string }) => entry.tag === '0160_baseline');
	if (last < 0) throw new Error('drizzle/meta/_journal.json has no 0160_baseline entry');
	journal.entries = journal.entries.slice(0, last + 1);
	writeFileSync(journalPath, JSON.stringify(journal));
	const nowDump = await build('codex_baseline_now', now);

	writeFileSync(join(work, `${TAG}.sql`), oldDump);
	writeFileSync(join(work, 'baseline.sql'), nowDump);
	if (oldDump !== nowDump) {
		try {
			execFileSync('diff', ['-u', `${TAG}.sql`, 'baseline.sql'], { cwd: work, stdio: 'inherit' });
		} catch {
			// diff exits 1 on a difference, which is reported below.
		}
		console.error(`\nThe baseline does not build what ${TAG}'s migrations built (diff above).`);
		process.exitCode = 1;
	} else {
		console.log(`The baseline matches ${TAG}'s migrations 0000 to 0160.`);
	}
} finally {
	rmSync(work, { recursive: true, force: true });
	// Not thrown: an error from the check above is the one to see.
	await dropDatabases().catch((err) => {
		console.error('Could not drop the baseline databases:', err);
		process.exitCode = 1;
	});
}

async function dropDatabases(...names: string[]) {
	const admin = new pg.Client({ connectionString: server });
	await admin.connect();
	try {
		for (const name of names.length ? names : ['codex_baseline_old', 'codex_baseline_now'])
			await admin.query(`drop database if exists "${name}" with (force)`);
	} finally {
		await admin.end();
	}
}

// Migrates a fresh database from the folder; returns its schema and seeded rows.
async function build(name: string, folder: string): Promise<string> {
	await dropDatabases(name);
	const admin = new pg.Client({ connectionString: server });
	await admin.connect();
	try {
		await admin.query(`create database "${name}"`);
	} finally {
		await admin.end();
	}
	const url = new URL(server);
	url.pathname = `/${name}`;
	const pool = new pg.Pool({ connectionString: url.toString() });
	try {
		await migrate(drizzle(pool), { migrationsFolder: folder });
		const schema = execFileSync('pg_dump', ['--schema-only', '--no-owner', url.toString()], {
			encoding: 'utf8',
			maxBuffer: 64 * 1024 * 1024
		})
			.split('\n')
			// pg_dump 18+ guards the script with a random nonce.
			.filter((line) => !/^\\(un)?restrict /.test(line))
			.join('\n');
		// Every row in public, without the ids and times a fresh database makes anew.
		// shortcut: seeds with explicit ids or times, database-level settings and
		// sequence values are not compared; extend this if a baseline seed sets them.
		const { rows: tables } = await pool.query<{ name: string }>(
			`select tablename as name from pg_tables where schemaname = 'public' order by 1`
		);
		const data: string[] = [];
		for (const { name: table } of tables) {
			const { rows } = await pool.query<{ row: string }>(
				`select (to_jsonb(t) - 'id' - 'created_at' - 'updated_at')::text as row
				 from "${table}" t order by 1`
			);
			if (rows.length > 0) data.push(`-- ${table}`, ...rows.map((r) => r.row));
		}
		return `${schema}\n${data.join('\n')}\n`;
	} finally {
		await pool.end();
	}
}
