import { isBaseHashList } from './save-bases';
import { parseSaveOrder, type SaveOrder } from './save-order';

// Unsaved editor text kept on this device (IndexedDB), so a reload, crash or
// discarded tab while the server cannot be reached does not lose it. One copy
// per account and editor target, written on each edit and deleted once the
// server confirms the save. When the editor opens again it puts the copy back
// and saves it as usual, with the fingerprints and save number it was based
// on, so a change made elsewhere meanwhile meets the conflict check.
// Native IndexedDB, which also works on plain http (no secure origin needed).

// Where the editor's saves stood: what save-bases and save-order hold.
export type SavePosition = {
	baseHashes: string[];
	// The scene title's own fingerprints, for an editor that saves the title.
	titleHashes?: string[];
	order: SaveOrder;
};

export type LocalCopy<T = unknown> = SavePosition & {
	// The signed-in user's id: a copy is only ever read back for that account.
	account: string;
	// The editor and what it edits, such as "scene:<id>".
	target: string;
	// The editor's own fields (text, title...), as it puts them back.
	data: T;
	savedAt: number;
};

// The few operations the keeper needs, so tests can swap in a memory store
// and later lanes can add their own object stores next to this one.
export type LocalStore = {
	get: (account: string, target: string) => Promise<unknown>;
	put: (copy: LocalCopy) => Promise<void>;
	// Deletes the copy only when the save copy named source wrote it, so one
	// tab's confirmed save does not delete another tab's unsaved text.
	delete: (account: string, target: string, source: string) => Promise<void>;
};

const DB_NAME = 'codex-local';
const DB_VERSION = 1;
const UNSAVED_STORE = 'unsaved';

let opening: Promise<IDBDatabase> | null = null;

// The device database, opened once per page. Later lanes add object stores by
// raising DB_VERSION and creating them in upgradeneeded.
function openLocalDb(): Promise<IDBDatabase> {
	opening ??= new Promise<IDBDatabase>((resolve, reject) => {
		if (typeof indexedDB === 'undefined') return reject(new Error('no IndexedDB'));
		const request = indexedDB.open(DB_NAME, DB_VERSION);
		request.onupgradeneeded = () => {
			if (!request.result.objectStoreNames.contains(UNSAVED_STORE))
				request.result.createObjectStore(UNSAVED_STORE, { keyPath: ['account', 'target'] });
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	}).catch((err) => {
		// A later call tries again (a private window may refuse once).
		opening = null;
		throw err;
	});
	return opening;
}

// Runs fn in one transaction on the unsaved store; resolves with the value fn
// hands to done once the transaction has committed.
async function inStore<R>(
	mode: IDBTransactionMode,
	fn: (store: IDBObjectStore, done: (value: R) => void) => void
): Promise<R> {
	const db = await openLocalDb();
	return new Promise<R>((resolve, reject) => {
		const tx = db.transaction(UNSAVED_STORE, mode);
		let result: R;
		fn(tx.objectStore(UNSAVED_STORE), (value) => (result = value));
		tx.oncomplete = () => resolve(result);
		tx.onerror = tx.onabort = () => reject(tx.error);
	});
}

const idbStore: LocalStore = {
	get: (account, target) =>
		inStore<unknown>('readonly', (store, done) => {
			const request = store.get([account, target]);
			request.onsuccess = () => done(request.result);
		}),
	put: (copy) => inStore<void>('readwrite', (store) => void store.put(copy)),
	delete: (account, target, source) =>
		inStore<void>('readwrite', (store) => {
			const request = store.get([account, target]);
			request.onsuccess = () => {
				if (ownedBy(request.result, source)) store.delete([account, target]);
			};
		})
};

function ownedBy(value: unknown, source: string): boolean {
	const order = parseSaveOrder((value as { order?: unknown } | undefined)?.order);
	return !!order && order !== 'invalid' && order.source === source;
}

// A stored value read back as a copy for this account and target, or null
// when it is missing or not shaped as one (written by another version).
export function parseLocalCopy<T>(
	value: unknown,
	account: string,
	target: string
): LocalCopy<T> | null {
	if (!value || typeof value !== 'object') return null;
	const copy = value as LocalCopy<T>;
	const order = parseSaveOrder(copy.order);
	if (copy.account !== account || copy.target !== target) return null;
	if (!order || order === 'invalid' || !isBaseHashList(copy.baseHashes)) return null;
	if (copy.titleHashes !== undefined && !isBaseHashList(copy.titleHashes)) return null;
	if (!copy.data || typeof copy.data !== 'object') return null;
	return copy;
}

export type LocalKeeper<T> = {
	// An edit happened: write the copy after a short pause.
	write: () => void;
	// Write the copy now (a save is going out, or the page is going away).
	writeNow: () => void;
	// The server confirmed the save, or the editor took the server's text:
	// nothing of this editor's is left to keep.
	clear: () => void;
	// The copy this account left for this target, if any.
	read: () => Promise<LocalCopy<T> | null>;
	// Whether the editor's latest text is in the store now.
	kept: () => boolean;
};

const WRITE_AFTER_MS = 300;

/**
 * Keeps one editor's unsaved text on the device. snapshot returns the fields
 * and save position as they are now, or null when there is nothing to keep
 * yet (the editor is not mounted). Without an account (signed out) it keeps
 * nothing, so no copy can be read back by someone else.
 */
export function localCopyKeeper<T>(opts: {
	account: string | null | undefined;
	target: string;
	snapshot: () => (SavePosition & { data: T }) | null;
	store?: LocalStore;
}): LocalKeeper<T> {
	const { account, target } = opts;
	const store = opts.store ?? idbStore;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let stored = false;
	// Counts writes and clears, so a write that finishes after a later clear
	// does not count as kept.
	let generation = 0;

	function writeNow() {
		clearTimeout(timer);
		const now = account ? opts.snapshot() : null;
		if (!account || !now) return;
		const mine = ++generation;
		store.put({ ...now, account, target, savedAt: Date.now() }).then(
			() => {
				if (mine === generation) stored = true;
			},
			() => {
				if (mine === generation) stored = false;
			}
		);
	}

	return {
		write() {
			clearTimeout(timer);
			timer = setTimeout(writeNow, WRITE_AFTER_MS);
		},
		writeNow,
		clear() {
			clearTimeout(timer);
			generation++;
			stored = false;
			const source = account ? opts.snapshot()?.order.source : undefined;
			if (account && source) store.delete(account, target, source).catch(() => {});
		},
		async read() {
			if (!account) return null;
			const value = await store.get(account, target).catch(() => null);
			return parseLocalCopy<T>(value, account, target);
		},
		kept: () => stored
	};
}
