import { resolve } from '$app/paths';
import {
	META_STORE,
	openLocalDb,
	OPS_STORE,
	released,
	ROWS_STORE,
	UNSAVED_STORE
} from './local-copies';
import { APP_SHELL_CACHE } from './offline-shell';

// The offline copy of every story the signed-in writer owns (#2053, #2054):
// what GET /api/sync/changes sends (see src/lib/server/sync-changes.ts), kept
// in the device database a page at a time with the cursor for the next sync.
// It holds what the server holds and nothing else: text typed on this device
// lives in the unsaved copies (local-copies.ts) and queued changes in the
// outbox, so a refresh never overwrites a writer's unsent words.

const SYNC_KINDS = [
	'universes',
	'stories',
	'chapters',
	'scenes',
	'reviews',
	'categories',
	'characters',
	'places',
	'lore',
	'characterNotes',
	'placeNotes',
	'loreNotes',
	'relationships',
	'notes'
] as const;
type SyncKind = (typeof SYNC_KINDS)[number];

export type ChangesPage = {
	cursor: string;
	more: boolean;
	reset: boolean;
	deleted: { kind: string; id: string }[];
} & Partial<Record<SyncKind, Record<string, unknown>[]>>;

// One stored row. storyId: the story it belongs to ('' for none), so a story
// deleted for good takes its chapters, scenes and notes with it.
export type CopyRow = {
	account: string;
	kind: SyncKind;
	id: string;
	storyId: string;
	value: Record<string, unknown>;
};

export type PageWrite = {
	// Drop the account's whole copy first (a first fill, or a reset).
	clear: boolean;
	put: CopyRow[];
	drop: { kind: SyncKind; id: string }[];
	dropStories: string[];
	cursor: string;
	// The last page of a fill that dropped the whole copy, and when that fill
	// began: a note or entry with changes saved here before then that the fill
	// did not bring is gone for good, and its changes become a notice (a fill
	// records no deletions). A later copy may be of one made since.
	sweep?: number;
	// Such a fill is still under way after this page, and when it began: kept,
	// so a fill cut short (offline, throttled, the tab closed) still sweeps
	// when it ends.
	filling?: number;
};

// What the sync needs of the device database, so tests can use a Map.
export type CopyStore = {
	cursor: (account: string) => Promise<string | null>;
	// When a fill that dropped the copy, still under way, began (PageWrite filling).
	filling: (account: string) => Promise<number | null>;
	// One page, all or nothing, with its cursor.
	apply: (account: string, write: PageWrite) => Promise<void>;
	list: (account: string, kind: SyncKind) => Promise<CopyRow[]>;
	story: (account: string, storyId: string) => Promise<CopyRow[]>;
};

// The kind a deletion names, as the copy stores it.
const DELETED: Record<string, SyncKind> = {
	universe: 'universes',
	story: 'stories',
	chapter: 'chapters',
	scene: 'scenes',
	category: 'categories',
	character: 'characters',
	place: 'places',
	lore: 'lore',
	character_note: 'characterNotes',
	place_note: 'placeNotes',
	lore_note: 'loreNotes',
	relationship: 'relationships',
	note: 'notes'
};

const rowId = (kind: SyncKind, value: Record<string, unknown>) =>
	String(kind === 'reviews' ? value.sceneId : value.id);
const rowStory = (kind: SyncKind, value: Record<string, unknown>) =>
	kind === 'stories' ? String(value.id) : typeof value.storyId === 'string' ? value.storyId : '';

/** One page of changes as the writes the device makes. */
export function pageWrite(account: string, page: ChangesPage, first: boolean): PageWrite {
	const put: CopyRow[] = [];
	for (const kind of SYNC_KINDS) {
		for (const value of page[kind] ?? []) {
			put.push({ account, kind, id: rowId(kind, value), storyId: rowStory(kind, value), value });
		}
	}
	const drop: PageWrite['drop'] = [];
	const dropStories: string[] = [];
	for (const { kind, id } of page.deleted ?? []) {
		const as = DELETED[kind];
		if (!as) continue;
		drop.push({ kind: as, id });
		// A scene's review notes go with it; a story's rows record no deletion
		// of their own once the story is gone.
		if (as === 'scenes') drop.push({ kind: 'reviews', id });
		if (as === 'stories') dropStories.push(id);
	}
	return { clear: first || page.reset, put, drop, dropStories, cursor: page.cursor };
}

// The session ended: the server sent the sign-in page instead of an answer.
export class SignedOutError extends Error {}

// Too many pages in a short time (429): the server says when to ask again.
export class RetryLaterError extends Error {
	constructor(readonly seconds: number) {
		super('sync throttled');
	}
}

export function signedOut(response: Response): boolean {
	return (
		response.status === 401 ||
		(response.redirected && new URL(response.url).pathname.startsWith('/login'))
	);
}

// Set while this tab signs out: a fill stops after the page it is on, and goes
// on from there next time, so the sign-out's last send gets the sync lock.
let yielding = 0;
export async function whileSyncYields<T>(work: () => Promise<T>): Promise<T> {
	yielding++;
	try {
		return await work();
	} finally {
		yielding--;
	}
}

/** Brings the copy up to date, a page at a time; each page lands with its
 * cursor, so a sync cut short goes on from there next time. */
export async function syncDown(
	account: string,
	store: CopyStore,
	fetcher: typeof fetch = fetch
): Promise<void> {
	let cursor = await store.cursor(account);
	let filling = await store.filling(account);
	for (;;) {
		// The account names whose copy this fills: a tab of another account's
		// session gets a 409 (thrown below) and writes nothing.
		const query = new URLSearchParams({ account });
		if (cursor !== null) query.set('cursor', cursor);
		const response = await fetcher(`/api/sync/changes?${query}`);
		if (signedOut(response)) throw new SignedOutError('signed out');
		if (response.status === 429)
			throw new RetryLaterError(Number(response.headers.get('Retry-After')) || 60);
		if (!response.ok) throw new Error(`sync failed: ${response.status}`);
		const page = (await response.json()) as ChangesPage;
		if (typeof page.cursor !== 'string') throw new Error('sync answer without a cursor');
		const write = pageWrite(account, page, cursor === null);
		if (write.clear) filling ??= Date.now();
		await store.apply(account, {
			...write,
			sweep: page.more ? undefined : (filling ?? undefined),
			filling: page.more ? (filling ?? undefined) : undefined
		});
		if (!page.more) filling = null;
		cursor = page.cursor;
		if (!page.more || yielding > 0) return;
	}
}

// Every key of one account: arrays sort after strings, so [account, []]
// is past them all.
const accountRange = (account: string) => IDBKeyRange.bound([account], [account, []]);

function request<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

function done(tx: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = tx.onabort = () => reject(tx.error);
	});
}

type CopyOfEntry = {
	target: string;
	source: string;
	savedAt: number;
	data: Record<string, unknown>;
};

// The unsaved copies of a row: an entry's editor keeps one per story it was
// opened in ("<kind>:<id>:<story>"), a note's one ("note:<id>"); each a held
// version after a conflict too (the same with ":held", record-conflict).
function unsavedOf(account: string, kind: SyncKind, id: string): IDBKeyRange | null {
	if (kind === 'notes')
		return IDBKeyRange.bound([account, `note:${id}`], [account, `note:${id}:held`, []]);
	if (kind !== 'characters' && kind !== 'places' && kind !== 'lore') return null;
	const prefix = `${kind}:${id}:`;
	return IDBKeyRange.bound([account, prefix], [account, `${prefix}\uffff`, []]);
}

/** The row a note's or entry's unsaved copy is of, from its target. */
export function copyRow(target: string): [SyncKind, string] | null {
	const note = /^note:([^:]+)(?::held)?$/.exec(target);
	if (note) return ['notes', note[1]];
	const entry = /^(characters|places|lore):([^:]+):/.exec(target);
	return entry ? [entry[1] as SyncKind, entry[2]] : null;
}

/** The story an entry's unsaved copy was opened in, from its target. */
export const entryCopyStory = (target: string) =>
	/^(?:characters|places|lore):[^:]+:([^:]+)(?::held)?$/.exec(target)?.[1] ?? null;

/** For "Changed elsewhere": an entry or note deleted for good while this
 * device held unsaved changes to it, with their words. */
export function goneEntryNotice(copy: {
	target: string;
	savedAt: number;
	data: Record<string, unknown>;
}): { id: string; at: number; message: string; text: string } {
	// A note's copy holds its title where an entry's holds its name.
	const { summaryMd, bodyMd, storyNotesMd, details } = copy.data;
	const name = copy.data.name ?? copy.data.title;
	// A detail with no value says nothing ("Age: ").
	const lines = Array.isArray(details)
		? details.flatMap((detail: { label?: unknown; value?: unknown } | null) =>
				typeof detail?.value === 'string' && detail.value.trim()
					? [[detail.label, detail.value].filter((part) => typeof part === 'string').join(': ')]
					: []
			)
		: [];
	const label =
		typeof name === 'string' && name.trim()
			? `“${name.trim()}”`
			: copy.target.startsWith('note:')
				? 'A note'
				: 'An entry';
	const text = [name, summaryMd, ...lines, bodyMd, storyNotesMd]
		.filter((part): part is string => typeof part === 'string' && part.trim() !== '')
		.join('\n\n');
	return {
		id: `gone:${copy.target}:${copy.savedAt}`,
		at: Date.now(),
		message: `${label} was deleted elsewhere, so your changes to it on this device could not be saved. They are kept here: copy them if you need them.`,
		text
	};
}

export const idbCopyStore: CopyStore = {
	async cursor(account) {
		const db = await openLocalDb();
		const row = await request(
			db.transaction(META_STORE).objectStore(META_STORE).get([account, 'cursor'])
		);
		return (row as { value?: string } | undefined)?.value ?? null;
	},
	async filling(account) {
		const db = await openLocalDb();
		const row = await request(
			db.transaction(META_STORE).objectStore(META_STORE).get([account, 'filling'])
		);
		return (row as { value?: number } | undefined)?.value ?? null;
	},
	async apply(account, write) {
		const db = await openLocalDb();
		const tx = db.transaction([ROWS_STORE, META_STORE, UNSAVED_STORE], 'readwrite');
		const rows = tx.objectStore(ROWS_STORE);
		const meta = tx.objectStore(META_STORE);
		const unsaved = tx.objectStore(UNSAVED_STORE);
		// Unsaved copies that can never be saved now: their words become a notice.
		const toNotices = (copies: CopyOfEntry[]) => {
			for (const copy of copies) {
				const notice = goneEntryNotice(copy);
				meta.put({ account, key: `notice:${notice.id}`, value: notice });
				unsaved.delete([account, copy.target, copy.source]);
			}
		};
		const noticeOf = (kind: SyncKind, id: string) => {
			const range = unsavedOf(account, kind, id);
			if (range)
				unsaved.getAll(range).onsuccess = (event) =>
					toNotices((event.target as IDBRequest<CopyOfEntry[]>).result);
		};
		// Not the rows of scenes whose text waits, as dropCopy: the outbox needs
		// them to bring the scene back (scene.keep). Such a row stays until a refill
		// or wipe after the text is through.
		const waits = unsaved.getAll(accountRange(account));
		waits.onsuccess = () => {
			const keep = waitingScenes(waits.result);
			const drop = (key: IDBValidKey[]) => {
				if (!keep.has(rowKey(key))) rows.delete(key);
			};
			const writeRows = () => {
				// Drops after puts: the server leaves out a deletion whose id is back in use.
				for (const row of write.put) rows.put(row);
				for (const { kind, id } of write.drop) {
					drop([account, kind, id]);
					noticeOf(kind, id);
				}
				for (const storyId of write.dropStories) {
					const index = rows.index('story');
					index.getAll(IDBKeyRange.only([account, storyId])).onsuccess = (event) => {
						for (const row of (event.target as IDBRequest<CopyRow[]>).result) {
							drop([account, row.kind, row.id]);
							noticeOf(row.kind, row.id);
						}
					};
				}
				// After the rows are written.
				const since = write.sweep;
				if (since !== undefined)
					for (const copy of waits.result as CopyOfEntry[]) {
						const row = copyRow(copy.target);
						if (!row || !(copy.savedAt < since)) continue;
						rows.getKey([account, ...row]).onsuccess = (found) => {
							if ((found.target as IDBRequest).result === undefined) toNotices([copy]);
						};
					}
			};
			if (!write.clear) return writeRows();
			// Cleared before the puts: requests in one transaction run in order.
			rows.getAllKeys(accountRange(account)).onsuccess = (event) => {
				for (const key of (event.target as IDBRequest<IDBValidKey[]>).result)
					drop(key as IDBValidKey[]);
				writeRows();
			};
		};
		// An entry's copy opened in a story gone for good ("<kind>:<id>:<story>")
		// is only ever opened, and sent, from that story.
		if (write.dropStories.length > 0)
			unsaved.getAll(accountRange(account)).onsuccess = (event) =>
				toNotices(
					(event.target as IDBRequest<CopyOfEntry[]>).result.filter((copy) =>
						write.dropStories.includes(entryCopyStory(copy.target) ?? '')
					)
				);
		if (write.filling !== undefined) meta.put({ account, key: 'filling', value: write.filling });
		else meta.delete([account, 'filling']);
		meta.put({ account, key: 'cursor', value: write.cursor });
		await done(tx);
	},
	async list(account, kind) {
		const db = await openLocalDb();
		return request(
			db
				.transaction(ROWS_STORE)
				.objectStore(ROWS_STORE)
				.getAll(IDBKeyRange.bound([account, kind], [account, kind, []]))
		);
	},
	async story(account, storyId) {
		const db = await openLocalDb();
		return request(
			db
				.transaction(ROWS_STORE)
				.objectStore(ROWS_STORE)
				.index('story')
				.getAll(IDBKeyRange.only([account, storyId]))
		);
	}
};

// What a landed scene save changed: the text, and the title when it sent one.
export type SavedScene = { bodyMd: string; title?: string | null };

/** A scene save landed: the offline copy holds that text now, so the next
 * offline edit builds on it rather than on what the last sync brought. Only a
 * scene the copy already holds (none on a shared computer). */
export async function keepSavedScene(
	account: string | null | undefined,
	sceneId: string,
	fields: SavedScene
): Promise<void> {
	if (!account || typeof indexedDB === 'undefined') return;
	const db = await openLocalDb();
	const tx = db.transaction(ROWS_STORE, 'readwrite');
	const rows = tx.objectStore(ROWS_STORE);
	const read = rows.get([account, 'scenes', sceneId]);
	read.onsuccess = () => {
		const row = read.result as CopyRow | undefined;
		if (row) rows.put({ ...row, value: { ...row.value, ...fields } });
	};
	await done(tx);
}

/** Drops the offline copy (not unsent text, changes or notices): a shared
 * computer keeps none, nor does a session that ended. With no account, every
 * account's copy, for a page that finds no one signed in; with others, every
 * account's but account's, for a page signed in to it. */
export async function dropCopy(account?: string, others = false): Promise<void> {
	const db = await openLocalDb();
	const tx = db.transaction([ROWS_STORE, META_STORE, UNSAVED_STORE], 'readwrite');
	const rows = tx.objectStore(ROWS_STORE);
	const meta = tx.objectStore(META_STORE);
	const range = account && !others ? accountRange(account) : undefined;
	const dropped = (key: IDBValidKey) => !others || (key as string[])[0] !== account;
	// Not the rows of scenes whose text waits on the device: the outbox needs
	// them to bring back a scene trashed or deleted elsewhere (scene.keep) and
	// to name it in notices. They go with the next refill or wipe.
	const unsent = tx.objectStore(UNSAVED_STORE).getAll(range);
	unsent.onsuccess = () => {
		const keep = waitingScenes(unsent.result);
		const walk = rows.openCursor(range);
		walk.onsuccess = () => {
			const at = walk.result;
			if (!at) return;
			if (dropped(at.key) && !keep.has(rowKey(at.key as IDBValidKey[]))) at.delete();
			at.continue();
		};
	};
	if (range) {
		meta.delete([account!, 'cursor']);
	} else {
		const walk = meta.openCursor();
		walk.onsuccess = () => {
			const at = walk.result;
			if (!at) return;
			if ((at.key as string[])[1] === 'cursor' && dropped(at.key)) at.delete();
			at.continue();
		};
	}
	await done(tx);
}

const rowKey = (key: IDBValidKey[]) => JSON.stringify(key);

/** The row keys ([account, 'scenes', id]) of scenes whose text waits in the
 * unsaved copies given. */
export function waitingScenes(copies: unknown[]): Set<string> {
	const keys = new Set<string>();
	for (const copy of copies) {
		const { account, target } = (copy ?? {}) as { account?: unknown; target?: unknown };
		const scene = typeof target === 'string' && /^(?:scene|review):(.+)$/.exec(target);
		if (typeof account === 'string' && scene) keys.add(rowKey([account, 'scenes', scene[1]]));
	}
	return keys;
}

/** Everything this account keeps on the device, unsent text included: for
 * signing out, once the writer agreed. In the sync lock, so no tab's sync
 * writes its page after the wipe. signal: give up waiting for the lock.
 * ifReleased: only while the release still stands once the lock is held (the
 * account may have signed in again meanwhile, and typed). */
export async function wipeAccount(
	account: string,
	signal?: AbortSignal,
	ifReleased = false
): Promise<void> {
	const wipe = async () => {
		if (ifReleased && !released(account)) return;
		await wipeStores(account);
	};
	const locks = globalThis.navigator?.locks;
	await (locks ? locks.request(syncLock(account), { signal }, wipe) : wipe());
}

// What waits of one account, as stored: its unsaved copies, queued ops' keys
// and notices' keys.
export type StoredWaiting = { copies: unknown[]; ops: unknown[]; notices: unknown[] };

/** Deletes everything the account keeps on the device, in one transaction.
 * unchanged: given what waits as read in that same transaction, whether to go
 * on; so nothing written before it is deleted unseen, and anything after stays.
 * Returns whether it deleted. Callers hold the account's sync lock. */
export async function wipeStores(
	account: string,
	unchanged?: (now: StoredWaiting) => boolean
): Promise<boolean> {
	const db = await openLocalDb();
	const stores = [ROWS_STORE, META_STORE, OPS_STORE, UNSAVED_STORE];
	const tx = db.transaction(stores, 'readwrite');
	let wiped = false;
	const wipe = () => {
		for (const name of stores) tx.objectStore(name).delete(accountRange(account));
		wiped = true;
	};
	if (!unchanged) wipe();
	else {
		const copies = tx.objectStore(UNSAVED_STORE).getAll(accountRange(account));
		const ops = tx.objectStore(OPS_STORE).getAll(accountRange(account));
		const notices = tx
			.objectStore(META_STORE)
			.getAll(IDBKeyRange.bound([account, 'notice:'], [account, 'notice;']));
		// Requests in one transaction answer in order: the others are in by now.
		notices.onsuccess = () => {
			if (unchanged({ copies: copies.result, ops: ops.result, notices: notices.result })) wipe();
		};
	}
	await done(tx);
	return wiped;
}

const SYNC_EVERY_MS = 5 * 60_000;

// The Web Lock one tab holds while it sends the outbox and syncs the copy.
export const syncLock = (account: string) => `codex-sync:${account}`;

/** Keeps the copy current while the page is open: now, when the connection
 * comes back, and every few minutes; before is called first each time. One tab syncs at a time (a Web Lock);
 * the others find the copy already current. Returns stop. */
export function keepCopyCurrent(
	account: string,
	opts: {
		// Runs first in the same lock: the outbox (outbox.ts) goes out before
		// the copy is refreshed.
		before?: () => Promise<void>;
		// Asked on every run: false on a shared computer, where only before runs.
		copy?: () => boolean;
		// After the copy is refreshed: it may have turned unsaved copies into notices.
		after?: () => void;
		onSignedOut?: () => void;
	} = {}
): () => void {
	let stopped = false;
	let retry: ReturnType<typeof setTimeout> | undefined;
	const run = async (retried = false) => {
		if (stopped || globalThis.navigator?.onLine === false) return;
		const work = async () => {
			try {
				await opts.before?.();
				if (opts.copy?.() === false) return;
				await syncDown(account, idbCopyStore);
				opts.after?.();
				void navigator.storage?.persist?.().catch(() => {});
			} catch (err) {
				if (err instanceof SignedOutError) opts.onSignedOut?.();
				// Throttled mid-fill: once more when the server allows, then the schedule.
				else if (err instanceof RetryLaterError && !retried && !stopped) {
					clearTimeout(retry);
					retry = setTimeout(() => void run(true), Math.min(err.seconds, 300) * 1000);
				}
				// Otherwise offline or a server error: the next run tries again.
			}
		};
		const locks = globalThis.navigator?.locks;
		if (!locks) return work();
		await locks.request(syncLock(account), { ifAvailable: true }, (lock) =>
			lock ? work() : undefined
		);
	};
	const runNow = () => void run();
	runNow();
	window.addEventListener('online', runNow);
	const timer = setInterval(runNow, SYNC_EVERY_MS);
	return () => {
		stopped = true;
		window.removeEventListener('online', runNow);
		clearInterval(timer);
		clearTimeout(retry);
	};
}

/** Bytes this site stores on the device, when the browser says. */
export async function storageUsed(): Promise<number | null> {
	const estimate = await globalThis.navigator?.storage?.estimate?.().catch(() => null);
	return estimate?.usage ?? null;
}

/** Keeps the app shell (the /offline-app page, see offline-shell.ts) for the
 * service worker to open when a page load finds no connection. Again on every
 * start, so the shell matches the build the worker caches. */
export async function keepAppShell(account: string): Promise<void> {
	// Not for an account signing out, even from a page loaded before.
	if (!globalThis.caches || released(account)) return;
	const shell = resolve('/offline-app');
	const response = await fetch(shell);
	// The app's own page only, not a captive portal's or proxy's 200.
	if (!response.ok || response.redirected || !response.headers.has('x-codex-app')) return;
	if (released(account)) return;
	await (await caches.open(APP_SHELL_CACHE)).put(shell, response);
}

/** The shell holds the writer's name: gone on sign-out and on a shared computer. */
export async function dropAppShell(): Promise<void> {
	await globalThis.caches?.delete(APP_SHELL_CACHE);
}
