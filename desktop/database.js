// The desktop app's database: Postgres compiled to WebAssembly (PGlite), served
// on a loopback port so the app and the worker use it through `pg` as they use
// a real server.
import { closeSync, fsyncSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { NodeFS } from '@electric-sql/pglite/nodefs';
import { vector } from '@electric-sql/pglite-pgvector';
import { serve } from './connections.js';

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
				module.NODEFS.stream_ops.fsync = (/** @type {{ nfd: number }} */ stream) => {
					fsyncSync(stream.nfd);
					return 0;
				};
			}
		];
		return result;
	}
}

const startParams = [
	...PGlite.defaultStartParams.filter((param) => param !== '-F'),
	'-c',
	// The default, fdatasync, never reaches the filesystem in PGlite.
	'wal_sync_method=fsync'
];

/**
 * Opens (or creates) the library's database and serves it.
 * @param {string} dataDir
 * @param {string} password
 * @returns {Promise<{ url: string, close: () => Promise<void> }>}
 */
export async function openDatabase(dataDir, password) {
	const created = mkdirSync(dataDir, { recursive: true, mode: 0o700 });
	// The new folder's own entry has to reach the disk too. Windows cannot open
	// a folder, and does not need this.
	if (created && process.platform !== 'win32') {
		const parent = openSync(dirname(created), 'r');
		fsyncSync(parent);
		closeSync(parent);
	}
	const db = await PGlite.create({
		fs: new FlushingFS(dataDir),
		startParams,
		extensions: { citext, pg_trgm, vector }
	});
	const server = await serve(db, password);
	return {
		url: `postgres://postgres:${encodeURIComponent(password)}@127.0.0.1:${server.port}/postgres`,
		async close() {
			await server.close();
			await db.close();
		}
	};
}
