// Serves one PGlite database to several `pg` connections on a loopback port.
// PGlite has a single session. The package's own server (pglite-socket) passes
// messages on one at a time, so the parts of two connections' queries mix and
// a query can run with another's parameters. Here a connection keeps the
// database from its first message until Postgres reports it is done, outside
// any transaction.
//
// What a connection sets outside a transaction (SET, a temporary table, a
// session advisory lock) is still shared with the others: the app keeps to SET
// LOCAL and transaction locks, and the migrations run before anything else
// does. Time limits (statement_timeout and the like) do nothing in PGlite, and
// COPY FROM STDIN does not work.
import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';

const STARTUP_VERSION = 196608;
const SSL_REQUEST = 80877103;
const GSS_REQUEST = 80877104;
const LOGIN_MS = 5_000;
// How long a connection may sit in a transaction without a word while the rest
// waits for it.
const HOLD_MS = 60_000;
const MAX_LOGIN_BYTES = 10_000;

const PASSWORD_MESSAGE = 'p'.charCodeAt(0);
const QUERY = 'Q'.charCodeAt(0);
const TERMINATE = 'X'.charCodeAt(0);
const IDLE = 'I'.charCodeAt(0);
// Asks a client for its password in clear; it never leaves the machine.
const ASK_PASSWORD = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 3]);
const SYNC = Buffer.from([0x53, 0, 0, 0, 4]);
const ROLLBACK = Buffer.from('Q\0\0\0\x0dROLLBACK\0', 'latin1');
const VACUUM = Buffer.from('Q\0\0\0\x15VACUUM (ANALYZE)\0', 'latin1');
const CHECKPOINT = Buffer.from('Q\0\0\0\x0fCHECKPOINT\0', 'latin1');
// Always the same user and database; there is one.
const STARTUP = Buffer.from('\0\0\0\x29\0\x03\0\0user\0postgres\0database\0postgres\0\0', 'latin1');
// How every answer to a query or a sync ends, but for the transaction's state.
const READY = Buffer.from([0x5a, 0, 0, 0, 5]);
const REFUSED = Buffer.from('E\0\0\0\x2bSFATAL\0C28P01\0Mwrong library password\0\0', 'latin1');

/**
 * PGlite swallows a failed flush or a Postgres that gave up, and hangs at the
 * next message. Ending the process is what Postgres does too: nothing that was
 * confirmed is lost, and starting again recovers it.
 * @param {unknown} error
 * @returns {never}
 */
export function fatal(error) {
	console.error('The database failed.', error);
	process.exit(1);
}

/**
 * Takes whole messages off the front of a connection's bytes. The first ones
 * have no type byte, only a length.
 * @param {import('node:net').Socket} socket
 * @param {() => boolean} isSignedIn
 */
async function* messages(socket, isSignedIn) {
	let started = false;
	/** @type {Buffer[]} */
	let chunks = [];
	let size = 0;
	let needed = 8;
	// Not destroyed at the end, so a last answer still goes out.
	for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
		chunks.push(chunk);
		size += chunk.length;
		// Joined only once a whole message is there, so a long one is not copied
		// again for every chunk.
		while (size >= needed) {
			let bytes = Buffer.concat(chunks);
			const start = started ? 1 : 0;
			const length = start + bytes.readInt32BE(start);
			if (length < start + 4) return;
			if (size >= length) {
				const message = bytes.subarray(0, length);
				if (!started) started = message.readInt32BE(4) === STARTUP_VERSION;
				bytes = bytes.subarray(length);
				size -= length;
				needed = started ? 5 : 8;
				yield message;
			} else {
				needed = length;
			}
			chunks = [bytes];
		}
		if (!isSignedIn() && size > MAX_LOGIN_BYTES) return;
	}
}

/**
 * @param {import('@electric-sql/pglite').PGlite} db
 * @param {string} password
 */
export async function serve(db, password, holdMs = HOLD_MS) {
	const secret = Buffer.from(password);
	/** @type {Set<import('node:net').Socket>} */
	const sockets = new Set();

	// The queue for the database: each holder waits for the one before.
	let last = Promise.resolve();
	/** @returns {Promise<() => void>} */
	async function take() {
		const before = last;
		/** @type {() => void} */
		let release = () => {};
		last = new Promise((resolve) => (release = resolve));
		await before;
		return release;
	}

	/**
	 * Runs one message; resolves with the transaction's state when the answer
	 * ends with it, which it does after a query (Q) and a sync (S).
	 * @param {Uint8Array} message
	 * @param {(data: Uint8Array) => void} [answer]
	 */
	async function run(message, answer) {
		let end = Buffer.alloc(0);
		try {
			await db.execProtocolRawStream(message, {
				onRawData(data) {
					end = Buffer.concat([end, data.subarray(-6)]).subarray(-6);
					answer?.(data);
				}
			});
		} catch (error) {
			fatal(error);
		}
		if (end.length === 6 && end.subarray(0, 5).equals(READY)) return end[5];
		if (message[0] === QUERY || message[0] === SYNC[0]) fatal('It did not finish a query.');
		return null;
	}

	// Kept, so that signing in does not wait for the database.
	/** @type {Buffer[]} */
	const welcome = [];
	await run(STARTUP, (data) => welcome.push(Buffer.from(data)));

	/** @param {import('node:net').Socket} socket */
	async function connection(socket) {
		// A program that never sends the password does not keep its place.
		const timer = setTimeout(() => socket.destroy(), LOGIN_MS);
		/** @type {NodeJS.Timeout | undefined} */
		let holding;
		let started = false;
		let signedIn = false;
		/** @type {(() => void) | null} */
		let release = null;
		const answer = (/** @type {Uint8Array} */ data) => {
			// Copied: PGlite reuses the memory.
			if (socket.writable) socket.write(Buffer.from(data));
		};
		try {
			for await (const message of messages(socket, () => signedIn)) {
				if (!started) {
					const code = message.readInt32BE(4);
					if (code === STARTUP_VERSION) {
						started = true;
						socket.write(ASK_PASSWORD);
					} else if (code === SSL_REQUEST || code === GSS_REQUEST) {
						socket.write('N');
					} else {
						return;
					}
					continue;
				}
				if (!signedIn) {
					const given = message.subarray(5, -1);
					if (
						message[0] !== PASSWORD_MESSAGE ||
						given.length !== secret.length ||
						!timingSafeEqual(given, secret)
					) {
						socket.end(REFUSED);
						return;
					}
					clearTimeout(timer);
					signedIn = true;
					socket.write(Buffer.concat(welcome));
					continue;
				}
				if (message[0] === TERMINATE) return;
				clearTimeout(holding);
				release ??= await take();
				if ((await run(message, answer)) === IDLE) {
					release();
					release = null;
				} else {
					holding = setTimeout(() => socket.destroy(), holdMs);
				}
			}
		} catch {
			// The client went away: a failing database does not get here.
		} finally {
			clearTimeout(timer);
			clearTimeout(holding);
			socket.destroySoon();
			if (release) {
				// It left part way: end its query and undo its transaction.
				if ((await run(SYNC)) !== IDLE) await run(ROLLBACK);
				release();
			}
		}
	}

	const server = createServer((socket) => {
		socket.setNoDelay(true);
		socket.on('error', () => {});
		sockets.add(socket);
		socket.on('close', () => sockets.delete(socket));
		void connection(socket);
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
	return {
		port,
		/**
		 * PGlite has none of the processes that do this for a server. Without it
		 * every save leaves the old text behind, in the table and in the log.
		 */
		async tidy() {
			for (const statement of [VACUUM, CHECKPOINT]) {
				const release = await take();
				await run(statement);
				release();
			}
		},
		async close() {
			server.close();
			for (const socket of sockets) socket.destroy();
			(await take())();
		}
	};
}
