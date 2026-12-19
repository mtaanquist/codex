import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { createDatabase, TEST_DATABASE_URL } from './test-db';

// drizzle/0160_baseline.sql stands in for migrations 0000 to 0160. A fresh
// database given only the baseline must end up as one that ran all of those:
// SCHEMA_AT_0160 is the digest of describeSchema on a database migrated by
// 4.4.0's own migrations folder (git show v4.4.0:drizzle).
const SCHEMA_AT_0160 = 'bee77c6b9109bd5b5192a50958cb3f23894f1cd85609fc7c053961f92802b594';

// Tables, columns, constraints, indexes, triggers, functions, extensions and
// the rows the migrations seeded, in a stable order and without anything a
// fresh database numbers differently (oids, ids, times, dropped columns).
async function describeSchema(pool: pg.Pool): Promise<string> {
	const notFromExtension = (oid: string) =>
		`not exists (select 1 from pg_depend d where d.objid = ${oid} and d.deptype = 'e')`;
	const queries = [
		`select extname from pg_extension order by 1`,
		`select relname, relkind from pg_class c where relnamespace = 'public'::regnamespace
			and ${notFromExtension('c.oid')} order by 1`,
		`select c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
			a.attidentity, a.attgenerated, pg_get_expr(d.adbin, d.adrelid)
			from pg_attribute a join pg_class c on c.oid = a.attrelid
			left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
			where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'v', 'm', 'p')
				and a.attnum > 0 and not a.attisdropped and ${notFromExtension('c.oid')}
			order by c.relname, a.attnum`,
		`select conrelid::regclass::text, conname, pg_get_constraintdef(oid) from pg_constraint
			where connamespace = 'public'::regnamespace order by 1, 2`,
		`select indexdef from pg_indexes where schemaname = 'public' order by indexname`,
		`select pg_get_triggerdef(oid) from pg_trigger where not tgisinternal
			order by tgrelid::regclass::text, tgname`,
		`select pg_get_functiondef(p.oid) from pg_proc p
			where pronamespace = 'public'::regnamespace and ${notFromExtension('p.oid')} order by 1`,
		`select kind, name, slug, merged_into_id, removed_at from tags order by 1, 3`,
		`select key, name, description, is_default, sort_order from plans order by 1`,
		`select universe_id, key, forward_label, reverse_label, bidirectional, from_type, to_type,
			category, sort_order from relation_types order by key`
	];
	const parts: string[] = [];
	for (const text of queries) parts.push(JSON.stringify((await pool.query(text)).rows));
	return parts.join('\n');
}

const url = new URL(TEST_DATABASE_URL);
url.pathname = `${url.pathname}_baseline`;
let pool: pg.Pool;
let folder: string;

const names = [url.pathname.slice(1), `${url.pathname.slice(1)}_ext`];

// Runs on the server's postgres database, outside the test's own.
async function onServer(work: (client: pg.Client) => Promise<unknown>) {
	const admin = new URL(url);
	admin.pathname = '/postgres';
	const client = new pg.Client({ connectionString: admin.toString() });
	await client.connect();
	try {
		await work(client);
	} finally {
		await client.end();
	}
}

const drop = (name: string) =>
	onServer((client) => client.query(`drop database if exists "${name}" with (force)`));

// A new, empty database of the given name; returns its URL.
async function freshDatabase(name: string): Promise<string> {
	await drop(name);
	await onServer((client) => createDatabase(client, name));
	const fresh = new URL(url);
	fresh.pathname = `/${name}`;
	return fresh.toString();
}

beforeAll(async () => {
	await freshDatabase(names[0]);
	pool = new pg.Pool({ connectionString: url.toString() });
	folder = mkdtempSync(join(tmpdir(), 'codex-baseline-'));
	cpSync('drizzle', folder, { recursive: true });
	const journalPath = join(folder, 'meta', '_journal.json');
	const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
	journal.entries = journal.entries.slice(0, 1);
	writeFileSync(journalPath, JSON.stringify(journal));
	await migrate(drizzle(pool), { migrationsFolder: folder });
}, 60_000);

afterAll(async () => {
	await pool?.end();
	if (folder) rmSync(folder, { recursive: true, force: true });
	for (const name of names) await drop(name);
});

describe('the migrations baseline', () => {
	it('creates what migrations 0000 to 0160 did', async () => {
		const digest = createHash('sha256')
			.update(await describeSchema(pool))
			.digest('hex');
		expect(digest).toBe(SCHEMA_AT_0160);
	});

	// Managed services often keep extensions in a schema of their own, found
	// through search_path, as the old migrations' unqualified names were.
	it('applies when the extensions live in another schema', async () => {
		const elsewhere = await freshDatabase(names[1]);
		const setup = new pg.Client({ connectionString: elsewhere });
		await setup.connect();
		try {
			await setup.query(`create schema extensions;
				create extension citext with schema extensions;
				create extension pg_trgm with schema extensions;
				create extension vector with schema extensions;
				alter database "${names[1]}" set search_path = public, extensions`);
		} finally {
			await setup.end();
		}
		const other = new pg.Pool({ connectionString: elsewhere });
		try {
			await migrate(drizzle(other), { migrationsFolder: 'drizzle' });
			const { rows } = await other.query(
				`select t.typname, t.typnamespace::regnamespace::text as schema
				 from pg_attribute a join pg_type t on t.oid = a.atttypid
				 where a.attrelid = 'public.scene_chunks'::regclass and a.attname = 'embedding'`
			);
			expect(rows).toEqual([{ typname: 'vector', schema: 'extensions' }]);
		} finally {
			await other.end();
		}
	});
});
