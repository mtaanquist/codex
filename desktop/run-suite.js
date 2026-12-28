// Runs the app's integration tests on the desktop database, so a query that
// only a real Postgres server takes shows up. From the repository root:
//   node desktop/run-suite.js
// Every commit is flushed, so on a slow disk point TMPDIR at memory (/dev/shm).
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from './database.js';

// Tests that hold a transaction open on one connection while another waits for
// it. The desktop database runs one transaction at a time, so what they guard
// against cannot happen there and they would wait for ever.
const HOLDS_A_LOCK =
	/waitForLock|whileRowLocked|pg_stat_activity|pg_blocking_pids|pg_locks|query\('begin/;
// The same in a form the pattern does not find (revisions), and tests of a
// server's own tools and settings.
const SERVER_ONLY = ['backups', 'baseline', 'db-pool', 'revisions'].map(
	(name) => `tests/integration/${name}.test.ts`
);
// Starts from an empty database, and every connection here is to the same one,
// so it runs alone.
const FROM_EMPTY = 'tests/integration/upgrade-path.test.ts';
const LANES = 4;

/** @param {string[]} args @param {NodeJS.ProcessEnv} [env] */
const run = async (args, env) => {
	const child = spawn(process.execPath, args, {
		stdio: 'inherit',
		env: { ...process.env, ...env }
	});
	return (await once(child, 'exit'))[0];
};

// Started again with a lane's files: a process each, since a database keeps
// its thread busy.
const mine = process.argv.slice(2);
if (mine.length > 0) {
	const folder = mkdtempSync(join(tmpdir(), 'codex-desktop-suite-'));
	const database = await openDatabase(join(folder, 'library'), 'suite');
	const code = await run(
		['node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=1', '--testTimeout=20000', ...mine],
		{ TEST_DATABASE_URL: database.url }
	);
	await database.close();
	rmSync(folder, { recursive: true });
	process.exit(code ?? 1);
}

const files = globSync('tests/integration/**/*.test.ts')
	.map((file) => file.replaceAll('\\', '/'))
	.filter(
		(file) =>
			![...SERVER_ONLY, FROM_EMPTY].includes(file) && !HOLDS_A_LOCK.test(readFileSync(file, 'utf8'))
	);
const lanes = [
	[FROM_EMPTY],
	...Array.from({ length: LANES }, (_, lane) => files.filter((_, index) => index % LANES === lane))
];
const codes = await Promise.all(lanes.map((lane) => run([import.meta.filename, ...lane])));
console.log(`${files.length + 1} test files ran on the desktop database.`);
process.exit(codes.every((code) => code === 0) ? 0 : 1);
