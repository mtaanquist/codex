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
// against cannot happen there and they would wait for ever. Skipped one by one:
// the rest of their files still run.
const HOLDS_A_LOCK =
	/waitForLock|whileRowLocked|pg_stat_activity|pg_blocking_pids|pg_locks|cancelLongReads|query\('begin|setTimeout\(resolve, 20\)\);\n\t\tawait recordRevision|reviewSeenCutoff\(db\);\n\t\t}|liveness\.next\.push/;
// Tests of a server's own tools and settings.
const SERVER_ONLY = [
	'backups',
	'baseline',
	'db-pool',
	'library-file',
	'migrate',
	's3-backup-store'
].map((name) => `tests/integration/${name}.test.ts`);
// Starts from an empty database, and every connection here is to the same one,
// so it runs alone.
const FROM_EMPTY = 'tests/integration/upgrade-path.test.ts';
const LANES = 4;
// Shorter than a test's time, so one that hangs does not take the next along.
const HOLD_MS = 5_000;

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
	const database = await openDatabase(join(folder, 'library'), 'suite', HOLD_MS);
	const code = await run(
		[
			'node_modules/vitest/vitest.mjs',
			'run',
			'--maxWorkers=1',
			// The database is vacuumed after ten minutes, all lanes at once, which
			// takes a slow runner's disk most of half a minute.
			'--testTimeout=60000',
			'--hookTimeout=60000',
			'-t',
			process.env.SUITE_ONLY ?? '',
			...mine
		],
		{ TEST_DATABASE_URL: database.url }
	);
	await database.close();
	rmSync(folder, { recursive: true });
	process.exit(code ?? 1);
}

const files = globSync('tests/integration/**/*.test.ts')
	.map((file) => file.replaceAll('\\', '/'))
	.filter((file) => ![...SERVER_ONLY, FROM_EMPTY].includes(file));

/**
 * The titles, as patterns, of a file's tests that hold a lock, themselves or
 * through a function of the file.
 * @param {string} file
 */
function lockTests(file) {
	const source = readFileSync(file, 'utf8');
	let holds = HOLDS_A_LOCK;
	const functions = [...source.matchAll(/^(\t*)(?:async )?function\*? (\w+)[^]*?^\1}/gm)];
	for (const [body, , name] of [...functions, ...functions]) {
		if (holds.test(body)) holds = new RegExp(`${holds.source}|\\b${name}\\(`);
	}
	return source
		.split(/^\t*(?=it[.(])/m)
		.slice(1)
		.filter((test) => holds.test(test))
		.map((test) => {
			const title = /^\t*it(?:\.\w+)?(?:\([^]*?\))??\(\s*(['"`])((?:\\.|(?!\1)[^])*)\1,/.exec(
				test
			)?.[2];
			if (!title) throw new Error(`No title to skip in ${file}: ${test.slice(0, 80)}`);
			return title
				.replace(/\\(.)/g, '$1')
				.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
				.replace(/%\w|\\\$\w+|\\\$\\\{.*?\\\}/g, '.*');
		});
}
const skipped = files.flatMap(lockTests);
const only = `^(?!.*(?:${skipped.join('|')})$)`;

const lanes = [
	[FROM_EMPTY],
	...Array.from({ length: LANES }, (_, lane) => files.filter((_, index) => index % LANES === lane))
];
const codes = await Promise.all(
	lanes.map((lane) => run([import.meta.filename, ...lane], { SUITE_ONLY: only }))
);
console.log(
	`${files.length + 1} test files ran on the desktop database, without ${skipped.length} tests that hold a lock.`
);
process.exit(codes.every((code) => code === 0) ? 0 : 1);
