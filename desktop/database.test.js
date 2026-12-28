import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';

// Counts the flushes that reach the disk. Set before database.js loads it.
let flushes = 0;
const fsyncSync = fs.fsyncSync;
fs.fsyncSync = (fd) => {
	flushes++;
	fsyncSync(fd);
};
syncBuiltinESMExports();
const { openDatabase } = await import('./database.js');

const folder = mkdtempSync(join(tmpdir(), 'codex-desktop-db-'));
const library = join(folder, 'library');
/** @type {Awaited<ReturnType<typeof openDatabase>>} */
let database;

before(async () => {
	database = await openDatabase(library, 'right / password');
});
after(async () => {
	await database.close();
	rmSync(folder, { recursive: true });
});

async function connect(url = database.url) {
	const client = new pg.Client({ connectionString: url });
	client.on('error', () => {});
	await client.connect();
	return client;
}

test('every commit is flushed to the disk before it is confirmed', async () => {
	const client = await connect();
	await client.query('create table kept (body text)');
	for (let i = 0; i < 5; i++) {
		const start = flushes;
		await client.query('insert into kept values ($1)', ['words']);
		assert.ok(flushes > start, 'a commit was confirmed without a flush');
	}
	await client.end();
});

test('refuses a wrong or missing password', async () => {
	for (const password of ['wrong', 'right / passwore', '']) {
		const url = new URL(database.url);
		url.password = password;
		await assert.rejects(connect(url.href));
	}
	const client = await connect();
	assert.equal((await client.query('select 1 as one')).rows[0].one, 1);
	await client.end();
});

test('connections at once never mix, in and out of transactions', async () => {
	const long = 'x'.repeat(300_000);
	const setup = await connect();
	await setup.query('create table counts (k int primary key, n int)');
	await Promise.all(
		Array.from({ length: 8 }, async (_, k) => {
			const client = await connect();
			await client.query('insert into counts values ($1, 0)', [k]);
			for (let i = 0; i < 30; i++) {
				// One and two parameters, short and in many pieces: a mixed-up query
				// fails or answers someone else's.
				const text = `${k}-${i}-${i % 5 ? '' : long}`;
				const two = await client.query('select $1::text as text, $2::int as k', [text, k]);
				assert.deepEqual(two.rows, [{ text, k }]);
				await client.query('begin');
				const { rows } = await client.query('select n from counts where k = $1', [k]);
				await client.query('update counts set n = $2 where k = $1', [k, rows[0].n + 1]);
				await client.query(i % 3 ? 'commit' : 'rollback');
				await assert.rejects(client.query('select 1 / $1::int', [0]), /division by zero/);
			}
			await client.end();
		})
	);
	const { rows } = await setup.query('select n from counts');
	assert.deepEqual(
		rows,
		Array.from({ length: 8 }, () => ({ n: 20 }))
	);
	await setup.end();
});

test('a client that goes away inside a transaction does not hold up the rest', async () => {
	const gone = await connect();
	await gone.query('begin');
	await gone.query('create table never (id int)');
	// @ts-expect-error not in pg's types
	gone.connection.stream.destroy();
	const client = await connect();
	const { rows } = await client.query(`select to_regclass('never') as never`);
	assert.equal(rows[0].never, null);
	await client.end();
});

test('confirmed rows survive the process being killed', async () => {
	const dir = join(folder, 'killed');
	const script = `
		const { openDatabase } = await import(${JSON.stringify(new URL('./database.js', import.meta.url).href)});
		console.log((await openDatabase(${JSON.stringify(dir)}, 'pw')).url);`;
	const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
		stdio: ['ignore', 'pipe', 'inherit']
	});
	const [url] = /** @type {[Buffer]} */ (
		await new Promise((resolve) => child.stdout.once('data', (data) => resolve([data])))
	);
	const client = await connect(url.toString().trim());
	await client.query('create table kept (id int)');
	for (let i = 0; i < 50; i++) await client.query('insert into kept values ($1)', [i]);
	child.kill('SIGKILL');
	await new Promise((resolve) => child.once('close', resolve));

	const again = await openDatabase(dir, 'pw');
	const reader = await connect(again.url);
	assert.equal((await reader.query('select count(*)::int as n from kept')).rows[0].n, 50);
	await reader.end();
	await again.close();
});
