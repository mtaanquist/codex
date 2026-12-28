// A library on this computer: the database, the server and the worker, each in
// its own process, as on a hosted server but bound to this machine.
import { fork } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const CHILD = pathToFileURL(join(import.meta.dirname, 'child.js')).href;
// How long the server and the worker get to finish what they are doing. A job
// that is cut off runs again at the next start.
const STOP_MS = 10_000;
const START_MS = 60_000;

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
	const path = join(folder, 'library.json');
	if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'));
	const settings = { secret: randomBytes(32).toString('hex'), port: await freePort(anyPort()) };
	saveJson(path, settings);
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
 * Opens the library in a folder, making it the first time.
 * @param {{
 *   folder: string,
 *   server: string,
 *   version?: string,
 *   writer: string,
 *   log: number | 'inherit',
 *   onCrash: (what: string) => void
 * }} options `server` is the folder with the built app
 */
export async function openLibrary({ folder, server, version, writer, log, onCrash }) {
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	const settings = await librarySettings(folder);
	const images = join(folder, 'images');
	// Uploads the last run did not finish.
	rmSync(join(images, 'partial'), { recursive: true, force: true });

	const port = await freePort(settings.port);
	const origin = `http://127.0.0.1:${port}`;
	const password = randomBytes(24).toString('hex');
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
		ORIGIN: origin,
		SHUTDOWN_TIMEOUT: '5',
		// The largest import is 25 MB. Also what a very long scene is saved in.
		BODY_SIZE_LIMIT: '30M'
	};

	// Before this, one that stops is a failed start, which says so itself.
	let opened = false;
	let closing = false;
	/** @type {ChildProcess[]} */
	const running = [];
	/**
	 * @param {string} file
	 * @param {{ args?: string[], execArgv?: string[], env?: NodeJS.ProcessEnv, output?: 'pipe' }} [options]
	 */
	const start = (file, { args = [], execArgv = [], env: extra, output } = {}) =>
		fork(join(server, file), args, {
			cwd: server,
			env: { ...env, ...extra },
			execArgv: ['--import', CHILD, ...execArgv],
			stdio: ['ignore', output ?? log, log, 'ipc']
		});
	/** @param {string} what @param {ChildProcess} child */
	const keep = (what, child) => {
		running.push(child);
		child.once('exit', () => {
			if (opened && !closing) onCrash(what);
		});
		return child;
	};
	/** @param {string} file @param {string[]} args */
	const script = async (file, args = []) => {
		const child = start(file, { args, output: 'pipe' });
		let output = '';
		child.stdout?.on('data', (data) => (output += data));
		const [code] = await once(child, 'close');
		if (code !== 0) throw new Error(`${file} ended with ${code}.`);
		return output.trim();
	};
	const close = async () => {
		closing = true;
		const [database, ...others] = running;
		await Promise.all(others.map(stop));
		if (database) await stop(database);
	};

	try {
		const database = keep(
			'database',
			fork(join(import.meta.dirname, 'database-process.js'), [join(folder, 'database')], {
				env: { ...env, DATABASE_PASSWORD: password },
				execArgv: ['--import', CHILD],
				stdio: ['ignore', log, log, 'ipc']
			})
		);
		const [url] = await Promise.race([
			once(database, 'message'),
			once(database, 'exit').then(() => {
				throw new Error('The database did not start.');
			})
		]);
		env.DATABASE_URL = url;
		await script('scripts/migrate.ts');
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
		close
	};
}

/** @param {string} url */
async function answers(url) {
	const deadline = Date.now() + START_MS;
	while (true) {
		try {
			if ((await fetch(url)).ok) return;
		} catch {
			// Not listening yet.
		}
		if (Date.now() > deadline) throw new Error('The server did not start.');
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}
