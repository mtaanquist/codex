import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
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
const { serve } = await import('./connections.js');

const folder = mkdtempSync(join(tmpdir(), 'codex-desktop-db-'));
const library = join(folder, 'library');
/** @type {Awaited<ReturnType<typeof openDatabase>>} */
let database;

let creationFlushes = 0;
before(async () => {
	database = await openDatabase(library, 'right / password');
	creationFlushes = flushes;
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

test('a new library is on the disk whole before it is used', () => {
	const files = readdirSync(library, { recursive: true, withFileTypes: true });
	assert.ok(creationFlushes >= files.filter((entry) => entry.isFile()).length);
});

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
		await assert.rejects(connect(url.href), { code: '28P01' });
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
	gone.connection.stream.destroy();
	const client = await connect();
	const { rows } = await client.query(`select to_regclass('never') as never`);
	assert.equal(rows[0].never, null);
	await client.end();
});

test('a connection that goes quiet inside a transaction loses its place', async () => {
	const db = await PGlite.create();
	const server = await serve(db, 'pw', 200);
	const url = `postgres://postgres:pw@127.0.0.1:${server.port}/postgres`;
	const quiet = await connect(url);
	await quiet.query('begin');
	// Signing in does not wait for the transaction; a query does.
	const client = await connect(url);
	assert.equal((await client.query('select 1 as one')).rows[0].one, 1);
	await client.end();
	await server.close();
	await db.close();
});

test('the space of replaced text is used again', async () => {
	const db = await PGlite.create();
	const server = await serve(db, 'pw');
	const client = await connect(`postgres://postgres:pw@127.0.0.1:${server.port}/postgres`);
	await client.query('create table scene (body text)');
	await client.query(`insert into scene values ('')`);
	const saveOften = async () => {
		for (let i = 0; i < 20; i++) {
			const body = randomBytes(50_000).toString('hex');
			await client.query('update scene set body = $1', [body]);
		}
		await server.tidy();
		const { rows } = await client.query(`select pg_total_relation_size('scene')::int as size`);
		return rows[0].size;
	};
	const size = await saveOften();
	assert.ok((await saveOften()) < size * 1.5);
	await client.end();
	await server.close();
	await db.close();
});

/** Opens a library in a process of its own, after running `first` in it. */
function openElsewhere(/** @type {string} */ dir, first = '') {
	const script = `
		${first}
		const { openDatabase } = await import(${JSON.stringify(new URL('./database.js', import.meta.url).href)});
		console.log((await openDatabase(${JSON.stringify(dir)}, 'pw')).url);`;
	return spawn(process.execPath, ['--input-type=module', '-e', script], {
		stdio: ['ignore', 'pipe', 'pipe']
	});
}
/** @param {import('node:child_process').ChildProcess} child @returns {Promise<string>} */
const urlOf = (child) =>
	new Promise((resolve) => child.stdout?.once('data', (data) => resolve(data.toString().trim())));

test('a library that is open does not open a second time', async () => {
	const child = openElsewhere(library);
	let errors = '';
	child.stderr?.on('data', (data) => (errors += data));
	const [code] = await once(child, 'close');
	assert.equal(code, 1);
	assert.match(errors, /already open/);
});

test(
	'the process ends when a flush fails, instead of hanging',
	{ skip: process.platform === 'win32' && 'no signals' },
	async () => {
		const child = openElsewhere(
			join(folder, 'failing'),
			`import fs from 'node:fs';
		import { syncBuiltinESMExports } from 'node:module';
		const { fsyncSync } = fs;
		fs.fsyncSync = (fd) => {
			if (globalThis.failing) throw new Error('EIO');
			fsyncSync(fd);
		};
		syncBuiltinESMExports();
		process.on('SIGUSR2', () => (globalThis.failing = true));`
		);
		const client = await connect(await urlOf(child));
		await client.query('create table kept (id int)');
		const closed = once(child, 'close');
		child.kill('SIGUSR2');
		await new Promise((resolve) => setTimeout(resolve, 100));
		await assert.rejects(client.query('insert into kept values (1)'));
		assert.equal((await closed)[0], 1);
	}
);

test('confirmed rows survive the process being killed', async () => {
	const dir = join(folder, 'killed');
	const child = openElsewhere(dir);
	const client = await connect(await urlOf(child));
	await client.query('create table kept (id int)');
	for (let i = 0; i < 50; i++) await client.query('insert into kept values ($1)', [i]);
	child.kill('SIGKILL');
	await once(child, 'close');

	const again = await openDatabase(dir, 'pw');
	const reader = await connect(again.url);
	assert.equal((await reader.query('select count(*)::int as n from kept')).rows[0].n, 50);
	await reader.end();
	await again.close();
});
