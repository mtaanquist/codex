// Serves one PGlite database to several `pg` connections on a loopback port.
// PGlite has a single session. The package's own server (pglite-socket) passes
// messages on one at a time, so the parts of two connections' queries mix and
// a query can run with another's parameters. Here a connection keeps the
// database from its first message until Postgres reports it is done, outside
// any transaction.
import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';

const STARTUP_VERSION = 196608;
const SSL_REQUEST = 80877103;
const GSS_REQUEST = 80877104;
const LOGIN_MS = 5_000;
const MAX_LOGIN_BYTES = 10_000;

const PASSWORD_MESSAGE = 'p'.charCodeAt(0);
const TERMINATE = 'X'.charCodeAt(0);
const IDLE = 'I'.charCodeAt(0);
// Asks a client for its password in clear; it never leaves the machine.
const ASK_PASSWORD = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 3]);
const SYNC = Buffer.from([0x53, 0, 0, 0, 4]);
const ROLLBACK = Buffer.from('Q\0\0\0\x0dROLLBACK\0', 'latin1');

/**
 * Takes whole messages off the front of a connection's bytes. The first ones
 * have no type byte, only a length.
 * @param {import('node:net').Socket} socket
 */
async function* messages(socket) {
	let started = false;
	/** @type {Buffer[]} */
	let chunks = [];
	let size = 0;
	let needed = 8;
	for await (const chunk of socket) {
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
		if (!started && size > MAX_LOGIN_BYTES) return;
	}
}

/**
 * @param {import('@electric-sql/pglite').PGlite} db
 * @param {string} password
 */
export async function serve(db, password) {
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
	 * Runs one message; resolves with the last byte Postgres answered, which
	 * after a query or a sync is the transaction's state.
	 * @param {Uint8Array} message
	 * @param {(data: Uint8Array) => void} [answer]
	 */
	async function run(message, answer) {
		let state = 0;
		await db.execProtocolRawStream(message, {
			onRawData(data) {
				if (data.length > 0) state = data[data.length - 1];
				answer?.(data);
			}
		});
		return state;
	}

	/** @param {import('node:net').Socket} socket */
	async function connection(socket) {
		// A program that never sends the password does not keep its place.
		const timer = setTimeout(() => socket.destroy(), LOGIN_MS);
		/** @type {Buffer | null} */
		let startup = null;
		let signedIn = false;
		/** @type {(() => void) | null} */
		let release = null;
		const answer = (/** @type {Uint8Array} */ data) => {
			// Copied: PGlite reuses the memory.
			if (socket.writable) socket.write(Buffer.from(data));
		};
		try {
			for await (const message of messages(socket)) {
				if (!startup) {
					const code = message.readInt32BE(4);
					if (code === STARTUP_VERSION) {
						startup = message;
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
						return;
					}
					clearTimeout(timer);
					signedIn = true;
					release = await take();
					await run(startup, answer);
					release();
					release = null;
					continue;
				}
				if (message[0] === TERMINATE) return;
				release ??= await take();
				const state = await run(message, answer);
				// Only a query (Q) or a sync (S) ends with the state.
				if ((message[0] === 0x51 || message[0] === 0x53) && state === IDLE) {
					release();
					release = null;
				}
			}
		} catch (error) {
			// The client went away; anything else is the database failing.
			if (!socket.destroyed && !socket.errored) throw error;
		} finally {
			clearTimeout(timer);
			socket.destroy();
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
		// Not caught: a database that fails leaves nothing to serve, and
		// starting it again recovers what was confirmed.
		void connection(socket);
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
	return {
		port,
		async close() {
			server.close();
			for (const socket of sockets) socket.destroy();
			(await take())();
		}
	};
}
