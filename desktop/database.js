// The desktop app's database: Postgres compiled to WebAssembly (PGlite), served
// on a loopback port so the app and the worker use it through `pg` as they use
// a real server.
import {
	closeSync,
	existsSync,
	fstatSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	renameSync,
	rmSync
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { NodeFS } from '@electric-sql/pglite/nodefs';
import { vector } from '@electric-sql/pglite-pgvector';
import { fatal, serve } from './connections.js';

// PGlite starts Postgres with fsync off, and its Node filesystem has no fsync
// to call, so a power cut could lose or damage text the app had confirmed.
// This gives the filesystem one; startParams below turns fsync back on.
class FlushingFS extends NodeFS {
	/** @type {NodeFS['init']} */
	async init(pg, options) {
		const result = await super.init(pg, options);
		const { emscriptenOpts } = result;
		emscriptenOpts.preRun = [
			...[emscriptenOpts.preRun ?? []].flat(),
			(/** @type {any} */ module) => {
				const { NODEFS } = module;
				NODEFS.stream_ops.fsync = (/** @type {{ nfd: number, node: object }} */ stream) => {
					// Windows has no flush for a folder, and does not need one.
					if (process.platform === 'win32' && fstatSync(stream.nfd).isDirectory()) return 0;
					try {
						fsyncSync(stream.nfd);
					} catch (error) {
						try {
							// Windows flushes a file only through a handle that may write, and
							// Postgres opens some to read, as when it recovers from a crash.
							if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EPERM') throw error;
							flush(NODEFS.realPath(stream.node), 'r+');
						} catch {
							// PGlite would swallow it and never answer again.
							fatal(error);
						}
					}
					return 0;
				};
			}
		];
		return result;
	}
}

const SQLITE_BUSY = 5;
const TIDY_MS = 10 * 60_000;
// Referenced here, or a lock is let go when its object is collected.
/** @type {Set<DatabaseSync>} */
const locks = new Set();

const startParams = [
	...PGlite.defaultStartParams.filter((param) => param !== '-F'),
	'-c',
	// The default, fdatasync, never reaches the filesystem in PGlite.
	'wal_sync_method=fsync',
	'-c',
	'max_wal_size=64MB'
];

/** @param {string} folder */
const start = (folder) =>
	PGlite.create({
		fs: new FlushingFS(folder),
		startParams,
		// Names in the order they have on a server. For a new database only.
		initDbStartParams: ['--locale-provider=icu', '--icu-locale=und'],
		extensions: { citext, pg_trgm, vector }
	});

/** @param {string} path */
function flush(path, flags = 'r') {
	const file = openSync(path, flags);
	fsyncSync(file);
	closeSync(file);
}

/** @param {string} folder */
function flushFolder(folder) {
	if (process.platform !== 'win32') flush(folder);
}

/**
 * PGlite puts a new database together without flushing it, so it is made apart
 * and only takes its place once all of it is on the disk.
 * @param {string} dataDir
 */
async function create(dataDir) {
	const made = `${dataDir}.new`;
	rmSync(made, { recursive: true, force: true });
	mkdirSync(made, { mode: 0o700 });
	await (await start(made)).close();
	for (const entry of readdirSync(made, { recursive: true, withFileTypes: true })) {
		const path = join(entry.parentPath, entry.name);
		if (entry.isDirectory()) flushFolder(path);
		// Windows flushes only a file open for writing.
		else flush(path, 'r+');
	}
	flushFolder(made);
	renameSync(made, dataDir);
	flushFolder(dirname(dataDir));
}

/**
 * Two processes on one database lose each other's rows. The system lets go of
 * this lock when the process ends, however it ends.
 * @param {string} dataDir
 */
function lock(dataDir) {
	const held = new DatabaseSync(`${dataDir}.lock`);
	try {
		held.exec('begin exclusive');
	} catch (cause) {
		if (/** @type {{ errcode?: number }} */ (cause).errcode !== SQLITE_BUSY) throw cause;
		throw new Error('This library is already open.', { cause });
	}
	return held;
}

/**
 * Opens (or creates) the library's database and serves it. It needs a process
 * of its own: when the database fails for good, the process ends.
 * @param {string} dataDir
 * @param {string} password
 * @param {number} [holdMs]
 * @returns {Promise<{ url: string, close: () => Promise<void> }>}
 */
export async function openDatabase(dataDir, password, holdMs) {
	const parent = dirname(dataDir);
	const madeParent = mkdirSync(parent, { recursive: true, mode: 0o700 });
	if (madeParent) {
		for (let made = parent; made !== dirname(madeParent); made = dirname(made)) {
			flushFolder(dirname(made));
		}
	}
	const held = lock(dataDir);
	locks.add(held);
	if (!existsSync(dataDir)) await create(dataDir);
	const db = await start(dataDir);
	const server = await serve(db, password, holdMs);
	void server.tidy();
	const tidying = setInterval(() => void server.tidy(), TIDY_MS);
	return {
		url: `postgres://postgres:${encodeURIComponent(password)}@127.0.0.1:${server.port}/postgres`,
		async close() {
			clearInterval(tidying);
			await server.close();
			await db.close();
			locks.delete(held);
			held.close();
		}
	};
}
