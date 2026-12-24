import pg from 'pg';
import { checkoutId } from '../checkout-id';

// The name carries the checkout id so two worktrees running the suite at once
// do not truncate each other's tables between tests, and the Vitest worker id
// so test files running in parallel each get a database of their own.
function testDatabaseUrl(): string {
	const url = new URL(
		process.env.TEST_DATABASE_URL ??
			`postgres://codex:codex@localhost:5432/codex_test_${checkoutId()}`
	);
	const worker = process.env.VITEST_POOL_ID;
	if (worker) url.pathname = `${url.pathname}_w${worker}`;
	return url.toString();
}
export const TEST_DATABASE_URL = testDatabaseUrl();

// The built-in relation types are seeded by migration 0008, but any test
// file that truncates universes with cascade wipes relation_types too (the
// FK pulls it into the cascade). Tests that need the built-ins call this
// after their truncate to restore them; the conflict target makes it a
// no-op when they survived.
export async function ensureBuiltInRelationTypes(pool: pg.Pool) {
	await pool.query(`
		INSERT INTO relation_types ("universe_id", "key", "forward_label", "reverse_label", "bidirectional", "from_type", "to_type", "category", "sort_order") VALUES
		(NULL, 'parent_of', 'parent of', 'child of', false, 'character', 'character', 'family', 0),
		(NULL, 'sibling_of', 'sibling of', NULL, true, 'character', 'character', 'family', 1),
		(NULL, 'spouse_of', 'spouse of', NULL, true, 'character', 'character', 'family', 2),
		(NULL, 'friend_of', 'friend of', NULL, true, 'character', 'character', 'social', 3),
		(NULL, 'rival_of', 'rival of', NULL, true, 'character', 'character', 'social', 4),
		(NULL, 'enemy_of', 'enemy of', NULL, true, 'character', 'character', 'social', 5),
		(NULL, 'ally_of', 'ally of', NULL, true, 'character', 'character', 'social', 6),
		(NULL, 'mentor_of', 'mentor of', 'student of', false, 'character', 'character', 'social', 7),
		(NULL, 'serves', 'serves', 'served by', false, 'character', 'character', 'social', 8),
		(NULL, 'born_in', 'born in', 'birthplace of', false, 'character', 'place', 'geography', 9),
		(NULL, 'raised_in', 'raised in', 'childhood home of', false, 'character', 'place', 'geography', 10),
		(NULL, 'lives_in', 'lives in', 'home of', false, 'character', 'place', 'geography', 11),
		(NULL, 'rules', 'rules', 'ruled by', false, 'character', 'place', 'geography', 12),
		(NULL, 'exiled_from', 'exiled from', 'has exiled', false, 'character', 'place', 'geography', 13),
		(NULL, 'part_of', 'part of', 'contains', false, 'place', 'place', 'geography', 14)
		ON CONFLICT ("universe_id", "key") DO NOTHING
	`);
}

// Waits until this many sessions of the test database are held up by a lock, so
// a race test knows the other call has reached it. Ask from a connection that
// is outside any transaction: inside one, pg_stat_activity stays as first read.
// Gives up inside the default test limit, so the message shows.
export async function waitForLock(pool: pg.Pool, sessions = 1): Promise<void> {
	const deadline = Date.now() + 4000;
	for (;;) {
		const { rows } = await pool.query(
			`select count(*)::int as n from pg_stat_activity
			 where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0`
		);
		if (rows[0].n >= sessions) return;
		if (Date.now() > deadline) throw new Error('nothing waited for the lock');
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

// Create the throwaway test database if it is missing, so the suite runs
// against any Postgres the environment provides without extra setup. Every
// integration test file calls this in beforeAll. Workers create their own
// databases at the same time, and Postgres refuses to copy the template while
// another creation is copying it, so that refusal is retried (see
// createDatabase). The end-to-end
// global setup passes its own database in (see e2e/database.ts).
export async function ensureTestDatabase(connectionString: string = TEST_DATABASE_URL) {
	const url = new URL(connectionString);
	const dbName = url.pathname.slice(1);
	url.pathname = '/postgres';
	const admin = new pg.Client({ connectionString: url.toString() });
	await admin.connect();
	try {
		const exists = await admin.query('select 1 from pg_database where datname = $1', [dbName]);
		if (exists.rowCount === 0) await createDatabase(admin, dbName);
	} finally {
		await admin.end();
	}
}

// CREATE DATABASE, retried while another worker's creation is copying the
// template (55006). A database created meanwhile under the same name (42P04)
// counts as done.
export async function createDatabase(admin: pg.ClientBase, name: string, owner?: string) {
	const statement = `create database "${name}"${owner ? ` owner "${owner}"` : ''}`;
	for (let attempt = 0; ; attempt++) {
		try {
			await admin.query(statement);
			return;
		} catch (error) {
			const code = (error as { code?: string }).code;
			if (code === '42P04') return;
			if (code !== '55006' || attempt >= 30) throw error;
			await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 150));
		}
	}
}
