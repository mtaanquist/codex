// A library on this computer: the database, the server and the worker, each in
// its own process, as on a hosted server but bound to this machine.
import { fork } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const CHILD = pathToFileURL(join(import.meta.dirname, 'child.js')).href;
// How long the server and the worker get to finish what they are doing. A job
// that is cut off runs again at the next start.
const STOP_MS = 10_000;
const START_MS = 60_000;
// Making a new library took half a minute on the slowest computers tried.
const NEW_MS = 180_000;

/** @typedef {import('node:child_process').ChildProcess} ChildProcess */

/**
 * Written whole or not at all: losing the secret would lose the stored keys.
 * @param {string} path
 * @param {unknown} value
 */
export function saveJson(path, value) {
	writeFileSync(`${path}.new`, JSON.stringify(value), { mode: 0o600, flush: true });
	renameSync(`${path}.new`, path);
}

/** Below the ports systems hand out by themselves, which another program could get. */
const anyPort = () => randomInt(20_000, 30_000);

/**
 * The port if it is free, else any free one.
 * @param {number} port
 * @returns {Promise<number>}
 */
async function freePort(port) {
	const server = createServer();
	server.listen(port, '127.0.0.1');
	try {
		await once(server, 'listening');
	} catch {
		return freePort(anyPort());
	}
	const { port: found } = /** @type {import('node:net').AddressInfo} */ (server.address());
	server.close();
	await once(server, 'close');
	return found;
}

/**
 * The library's own settings: the secret its stored keys are sealed with, and
 * its port. The port stays the same, since the browser keeps the session and
 * the words not sent yet per address.
 * @param {string} folder
 */
async function librarySettings(folder) {
	// Twice, in case one is damaged: a new one would hide the words not sent yet.
	const paths = ['library.json', 'library.copy.json'].map((name) => join(folder, name));
	for (const path of paths.filter(existsSync)) {
		try {
			return JSON.parse(readFileSync(path, 'utf8'));
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
		}
	}
	if (paths.some(existsSync)) throw new Error(`${paths[0]} is damaged.`);
	const settings = { secret: randomBytes(32).toString('hex'), port: await freePort(anyPort()) };
	for (const path of paths) saveJson(path, settings);
	return settings;
}

/** @param {ChildProcess} child */
async function stop(child) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exited = once(child, 'exit');
	const timer = setTimeout(() => child.kill('SIGKILL'), STOP_MS);
	if (child.connected) child.disconnect();
	await exited;
	clearTimeout(timer);
}

/**
 * @typedef {{
 *   folder: string,
 *   server: string,
 *   version?: string,
 *   log: number | 'inherit'
 * }} Library `folder` holds the library, `server` the built app
 */

/**
 * Starts the library's database, and what the other processes need to run on it.
 * `signal` ends every process, `onStart` hears which one starts.
 * @param {Library & { onCrash?: (what: string) => void, signal?: AbortSignal, onStart?: (what: string) => void }} options
 */
async function startDatabase({ folder, server, version, log, onCrash, signal, onStart }) {
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	const settings = await librarySettings(folder);
	const images = join(folder, 'images');
	const port = await freePort(settings.port);
	/** @type {NodeJS.ProcessEnv} */
	const env = {
		...process.env,
		// Electron's own binary runs these as plain Node.
		ELECTRON_RUN_AS_NODE: '1',
		NODE_ENV: 'production',
		APP_VERSION: version,
		APP_SECRET: settings.secret,
		ASSET_DIR: images,
		LOCAL_LIBRARY: '1',
		HOST: '127.0.0.1',
		PORT: String(port),
		ORIGIN: `http://127.0.0.1:${port}`,
		SHUTDOWN_TIMEOUT: '5',
		// The largest import is 25 MB. Also what a very long scene is saved in.
		BODY_SIZE_LIMIT: '30M'
	};

	let closing = false;
	/** @type {ChildProcess[]} */
	const running = [];
	/** @param {string} what @param {ChildProcess} child */
	const keep = (what, child) => {
		running.push(child);
		child.once('exit', () => {
			if (!closing) onCrash?.(what);
		});
		return child;
	};
	/** @param {string} path @param {string[]} args @param {import('node:child_process').ForkOptions} options */
	const run = (path, args, options) => {
		onStart?.(basename(path));
		const child = fork(path, args, { ...options, signal, killSignal: 'SIGKILL' });
		child.on('error', (error) => {
			// Whoever waits for it hears it too, unless this throws first.
			if (!signal?.aborted && child.listenerCount('error') === 1) throw error;
		});
		return child;
	};
	/** @param {string} file @param {{ args?: string[], execArgv?: string[], output?: 'pipe', extraEnv?: NodeJS.ProcessEnv }} [options] */
	const start = (file, { args = [], execArgv = [], output, extraEnv } = {}) =>
		run(join(server, file), args, {
			cwd: server,
			env: { ...env, ...extraEnv },
			execArgv: ['--import', CHILD, ...execArgv],
			stdio: ['ignore', output ?? log, log, 'ipc']
		});

	const database = run(
		join(import.meta.dirname, 'database-process.js'),
		[join(folder, 'database')],
		{
			env: { ...env, DATABASE_PASSWORD: randomBytes(24).toString('hex') },
			execArgv: ['--import', CHILD],
			stdio: ['ignore', log, log, 'ipc']
		}
	);
	let started;
	try {
		started = await Promise.race([once(database, 'message'), once(database, 'exit')]);
	} catch (error) {
		// Ended by the signal. It holds the library until it is gone, and trying
		// again would find it open.
		if (database.pid) await stop(database);
		throw error;
	}
	if (database.exitCode !== null || database.signalCode !== null) {
		throw new Error('The database did not start.');
	}
	env.DATABASE_URL = started[0];
	keep('database', database);
	// Uploads the last run did not finish. Not before the database has the
	// folder to itself.
	rmSync(join(images, 'partial'), { recursive: true, force: true });
	// The same for what a script cut off by quitting left: rows as plain text.
	const temp = join(folder, 'temp');
	rmSync(temp, { recursive: true, force: true });
	mkdirSync(temp);

	return {
		origin: env.ORIGIN ?? '',
		start,
		keep,
		/**
		 * Runs a script to its end and returns what it printed. One that fails
		 * prints why.
		 * @param {string} file @param {string[]} args
		 */
		async script(file, args = []) {
			const child = start(file, {
				args,
				output: 'pipe',
				extraEnv: { TMPDIR: temp, TEMP: temp, TMP: temp }
			});
			let output = '';
			child.stdout?.on('data', (data) => (output += data));
			const [code] = await once(child, 'close');
			const last = output.trim().split('\n').at(-1) ?? '';
			if (code !== 0) throw new Error(last || `${file} ended with ${code}.`);
			return last;
		},
		async close() {
			closing = true;
			await Promise.all(running.slice(1).map(stop));
			await stop(database);
		}
	};
}

/**
 * Opens the library in a folder, making it the first time.
 * @param {Library & { writer: string, onCrash: (what: string) => void }} options
 */
export async function openLibrary(options, newMs = NEW_MS) {
	// One that is there has work in it, and a migration of that may take long.
	if (existsSync(join(options.folder, 'database'))) return startLibrary(options);
	// Seen once, on Windows, cause unknown: a new library that was never done.
	// Nothing is in it yet, so it is ended, and trying again goes on from there.
	const stuck = new AbortController();
	let last = '';
	const timer = setTimeout(
		() => stuck.abort(new Error(`It took too long to set up (${last}). Try again.`)),
		newMs
	);
	try {
		return await startLibrary({
			...options,
			signal: stuck.signal,
			onStart: (what) => (last = what)
		});
	} catch (error) {
		throw stuck.signal.aborted ? stuck.signal.reason : error;
	} finally {
		clearTimeout(timer);
	}
}

/** @param {Parameters<typeof startDatabase>[0] & { writer: string, onCrash: (what: string) => void }} options */
async function startLibrary({ writer, onCrash, ...library }) {
	// Before this, one that stops is a failed start, which says so itself.
	let opened = false;
	const { origin, start, keep, script, close } = await startDatabase({
		...library,
		onCrash: (what) => opened && onCrash(what)
	});
	try {
		// Kept with the database it speaks of. Every version has its own journal,
		// so an older app still gets to refuse a newer library.
		const journal = readFileSync(join(library.server, 'drizzle/meta/_journal.json'), 'utf8');
		const migrated = join(library.folder, 'database', 'codex-migrated.json');
		if (!existsSync(migrated) || readFileSync(migrated, 'utf8') !== journal) {
			// Not after: an older app would trust it if this is cut off.
			rmSync(migrated, { recursive: true, force: true, maxRetries: 5 });
			await script('scripts/migrate.ts');
			try {
				writeFileSync(migrated, journal);
			} catch {
				// It only saves time: the next start runs the script again.
			}
		}
		const app = keep('server', start('server.js'));
		keep(
			'worker',
			start('src/worker/index.ts', { execArgv: ['--import', './src/worker/register.js'] })
		);
		await Promise.race([
			answers(`${origin}/healthz`),
			once(app, 'exit').then(() => {
				throw new Error('The server did not start.');
			})
		]);
		opened = true;
	} catch (error) {
		await close();
		throw error;
	}
	return {
		origin,
		/** A session token for the writer. */
		signIn: () => script('scripts/open-local-session.ts', [writer]),
		/**
		 * Writes everything into one file, and returns how many images are missing.
		 * @param {string} path
		 */
		save: async (path) => Number(await script('scripts/save-library-file.ts', [path])),
		close
	};
}

/**
 * Makes a library in a new folder out of a library file.
 * @param {Library & { file: string }} options
 */
export async function fillLibrary({ file, ...library }) {
	const { script, close } = await startDatabase(library);
	try {
		await script('scripts/open-library-file.ts', [file]);
		// Here, so rows that a later migration cannot take fail before the library
		// now in use makes way.
		await script('scripts/migrate.ts');
	} finally {
		await close();
	}
}

/** @param {string} url */
async function answers(url) {
	const deadline = Date.now() + START_MS;
	while (true) {
		try {
			const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
			if ((await fetch(url, { signal })).ok) return;
		} catch {
			// Not listening yet.
		}
		if (Date.now() > deadline) throw new Error('The server did not start.');
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}
