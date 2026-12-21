import { isBaseHashList } from './save-bases';
import { parseSaveOrder, type SaveOrder } from './save-order';
import { textHash } from './text-hash';

// Unsaved editor text kept on this device (IndexedDB), so a reload, crash or
// discarded tab while the server cannot be reached does not lose it. One copy
// per account, editor target and editor page (its save source), written on
// each edit and deleted once the server confirms the save. When the editor
// opens again it puts the newest copy back and saves it as an edit of its
// own, built on the fingerprints the copy was based on, so a change made
// elsewhere meanwhile meets the conflict check.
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
	// The page that wrote it (order.source), so two tabs keep a copy each.
	source: string;
	// The editor's own fields (text, title...), as it puts them back.
	data: T;
	// A note's or entry's fields as its editor last saved them, so a restore
	// tells the fields the writer changed from the rest (record-saver).
	base?: T;
	savedAt: number;
};

// The few operations the keeper needs, so tests can swap in a memory store
// and later lanes can add their own object stores next to this one.
export type LocalStore = {
	// Every page's copy for this account and target.
	getAll: (account: string, target: string) => Promise<unknown[]>;
	put: (copy: LocalCopy) => Promise<void>;
	delete: (account: string, target: string, source: string) => Promise<void>;
};

const DB_NAME = 'codex-local';
const DB_VERSION = 2;
export const UNSAVED_STORE = 'unsaved';
// The offline copy of the account's stories and its queued changes (offline-copy.ts).
export const ROWS_STORE = 'rows';
export const META_STORE = 'meta';
export const OPS_STORE = 'ops';

let opening: Promise<IDBDatabase> | null = null;

// The device database, opened once per page. Every store is keyed by account
// first, so one range finds (and sign-out wipes) everything of one account.
export function openLocalDb(): Promise<IDBDatabase> {
	opening ??= new Promise<IDBDatabase>((resolve, reject) => {
		if (typeof indexedDB === 'undefined') return reject(new Error('no IndexedDB'));
		const request = indexedDB.open(DB_NAME, DB_VERSION);
		request.onupgradeneeded = () => {
			const db = request.result;
			const has = (name: string) => db.objectStoreNames.contains(name);
			if (!has(UNSAVED_STORE))
				db.createObjectStore(UNSAVED_STORE, { keyPath: ['account', 'target', 'source'] });
			if (!has(ROWS_STORE))
				db.createObjectStore(ROWS_STORE, { keyPath: ['account', 'kind', 'id'] }).createIndex(
					'story',
					['account', 'storyId']
				);
			if (!has(META_STORE)) db.createObjectStore(META_STORE, { keyPath: ['account', 'key'] });
			if (!has(OPS_STORE)) db.createObjectStore(OPS_STORE, { keyPath: ['account', 'seq'] });
		};
		// An older tab holds the database open: keeping fails, the pill says so.
		request.onblocked = () => reject(new Error('local database blocked'));
		request.onsuccess = () => {
			const db = request.result;
			// A newer version opened in another tab: let it upgrade, reopen next time.
			db.onversionchange = () => {
				db.close();
				opening = null;
			};
			db.onclose = () => (opening = null);
			resolve(db);
		};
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
	getAll: (account, target) =>
		inStore<unknown[]>('readonly', (store, done) => {
			// Arrays sort after strings, so this spans every source.
			const request = store.getAll(IDBKeyRange.bound([account, target], [account, target, []]));
			request.onsuccess = () => done(request.result);
		}),
	put: (copy) => inStore<void>('readwrite', (store) => void store.put(copy)),
	delete: (account, target, source) =>
		inStore<void>('readwrite', (store) => void store.delete([account, target, source]))
};

// A stored value read back as a copy for this account and target, or null
// when it is not shaped as one (written by another version).
export function parseLocalCopy<T>(
	value: unknown,
	account: string,
	target: string
): LocalCopy<T> | null {
	if (!value || typeof value !== 'object') return null;
	const copy = value as LocalCopy<T>;
	const order = parseSaveOrder(copy.order);
	if (copy.account !== account || copy.target !== target) return null;
	if (!order || order === 'invalid' || copy.source !== order.source) return null;
	if (!isBaseHashList(copy.baseHashes)) return null;
	if (copy.titleHashes !== undefined && !isBaseHashList(copy.titleHashes)) return null;
	if (!copy.data || typeof copy.data !== 'object') return null;
	if (copy.base !== undefined && (!copy.base || typeof copy.base !== 'object')) return null;
	if (typeof copy.savedAt !== 'number') return null;
	return copy;
}

export type LocalKeeper<T> = {
	// An edit happened: write the copy after a short pause.
	write: () => void;
	// Write the copy now (a save is going out, or the page is going away).
	// Returns a token for clear.
	writeNow: () => number;
	// The server confirmed the save, or the editor took the server's text:
	// delete this page's copy. With a token from writeNow, only when nothing
	// newer was written since, so a save of older text does not delete it.
	clear: (token?: number) => void;
	// The newest copy another page left for this account and target, if any.
	// later: called once if an editor of this tab still held a copy when the
	// wait ran out and has let go since, to read again.
	read: (later?: () => void) => Promise<LocalCopy<T> | null>;
	// That copy is now in this page's hands (put back, or already on the
	// server): delete it, once this page's own copy is written if it writes one.
	drop: (copy: LocalCopy<T>) => void;
	// Whether the latest write of the editor's text has landed in the store.
	kept: () => Promise<boolean>;
	// The editor is gone: its copy is no longer held by a live editor.
	release: () => void;
};

// Each editor holds a Web Lock named for it while its copy is on the device,
// so another tab does not take (and resend) the copy of an editor still open.
// Only then: a page holding a Web Lock is kept out of the back-forward cache.
// Where the browser has no Web Locks, every other copy counts as left behind.
export const lockName = (source: string) => `codex-local:${source}`;

export async function heldLocks(): Promise<Set<string>> {
	const locks = globalThis.navigator?.locks;
	if (!locks) return new Set();
	// Pending too: an editor whose lock is still on its way is just as open.
	const { held = [], pending = [] } = await locks.query().catch(() => ({ held: [], pending: [] }));
	return new Set([...held, ...pending].map((lock) => lock.name ?? ''));
}

// The targets of this tab's editors, once for each, until let go: the copies
// left for them (a page handed over from the offline page) are theirs to put
// back, so the outbox does not send them too (replayNow).
export const openTargets: string[] = [];

// This tab's editors' locks, until let go: an editor reopened in the same tab
// waits for the one it replaces (its save may still be out) before reading.
const closing = new Map<string, Promise<unknown>>();
const WAIT_FOR_RELEASE_MS = 3000;

const WRITE_AFTER_MS = 300;
// Typing without a pause still writes this often, so a crash loses little.
const WRITE_AT_LEAST_EVERY_MS = 2000;

// Set when the writer signs out and agreed to drop what is only on this
// device: editors flushing as the page goes must not write it back. Other tabs
// are told only once the sign-out has landed (signOutLanded), so one that
// failed leaves them signed in and keeping.
let keeping = true;
// Accounts another tab's sign-out landed for, with the session that ended:
// this tab (same cookies) keeps nothing for them until a page signed in to
// that account in another session loads in some tab (not one of the ended
// session, rendered before the sign-out and hydrating late).
const stopped = new Map<string, unknown>();
const tabs =
	typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined'
		? new BroadcastChannel('codex-local-keeping')
		: null;
tabs?.addEventListener('message', ({ data }) => {
	// A tab of the previous build names no account.
	if (data === 'stop') keeping = false;
	else if (typeof data?.stop === 'string') stopped.set(data.stop, data.session);
	else if (typeof data?.keep === 'string' && stopped.get(data.keep) !== data.session)
		stopped.delete(data.keep);
});
// This tab's sign-out (or account deletion): the account and a one-time token
// the form sends, which the server puts in the address of the page it lands on
// (LANDING_PARAM). Only that page, in this tab, wipes the device again: a
// session that ends any other way, or another tab's sign-out, wipes nothing.
const SIGNING_OUT = 'codex-signing-out';
export const LANDING_PARAM = 'signed-out';
// This tab stops as the page goes, before the editors' page-hide flush (a
// capture listener on window runs first): until then the writer may still stay
// at the leave prompt, and the editors keep on. A copy written meanwhile is
// wiped again by the page the sign-out lands on (signOutLanded).
const stopOnHide = () => {
	keeping = false;
	staysKeeping = false;
};
// Whether staying keeps copies again: only while the landing page is due to
// wipe them should the sign-out land.
let staysKeeping = true;
const STAYS = ['keydown', 'pointerdown'];
let armedAt = 0;
function disarm() {
	window.removeEventListener('pagehide', stopOnHide, { capture: true });
	for (const type of STAYS) window.removeEventListener(type, stayed, { capture: true });
	window.removeEventListener('pageshow', back);
}
// Typing or clicking again: the writer stayed. Not a held key repeating, nor
// what follows the confirming click or Enter at once.
function stayed(event: Event) {
	if ((event as KeyboardEvent).repeat || performance.now() - armedAt < 1000) return;
	keeping = staysKeeping;
	disarm();
}
// Back from the back-forward cache: the page went, so the sign-out may have
// landed; it loads again to ask the server, keeping nothing meanwhile (no
// later page is due to wipe it).
function back(event: Event) {
	if (!(event as PageTransitionEvent).persisted) return;
	staysKeeping = false;
	window.location.reload();
}
/** account and token: stop keeping copies for this sign-out, whose form sends
 * the token, of the session session; false: it was cancelled. */
export function stopKeeping(account: string | false, token?: string, session?: string): void {
	keeping = true;
	staysKeeping = true;
	disarm();
	if (account) {
		armedAt = performance.now();
		window.addEventListener('pagehide', stopOnHide, { capture: true });
		for (const type of STAYS) window.addEventListener(type, stayed, { capture: true });
		window.addEventListener('pageshow', back);
	}
	try {
		if (account) sessionStorage.setItem(SIGNING_OUT, JSON.stringify({ account, token, session }));
		else sessionStorage.removeItem(SIGNING_OUT);
	} catch {
		// No storage: no page will wipe what is kept, so staying keeps nothing.
		staysKeeping = false;
	}
}

/** Each page load, with the account signed in (signedIn) and its session if any: the page
 * this tab's sign-out landed on (signed out, its token in the address, token)
 * means every other tab (same cookies, so signed out too) stops keeping for
 * that account; a signed-in page has them keep for its account again. Returns
 * the account signed out of, whose data the caller wipes again: another tab
 * may have kept a copy after the first wipe. Any other load drops this tab's
 * sign-out. */
export function signOutLanded(
	signedIn: string | false,
	token: string | null,
	session?: string
): string | null {
	if (signedIn) tabs?.postMessage({ keep: signedIn, session });
	let mine: { account?: unknown; token?: unknown; session?: unknown } | null;
	try {
		mine = JSON.parse(sessionStorage.getItem(SIGNING_OUT) ?? 'null');
		sessionStorage.removeItem(SIGNING_OUT);
	} catch {
		return null;
	}
	if (signedIn || !token || mine?.token !== token || typeof mine.account !== 'string') return null;
	tabs?.postMessage({ stop: mine.account, session: mine.session });
	return mine.account;
}

/**
 * Keeps one editor's unsaved text on the device. snapshot returns the fields
 * and save position as they are now, or null when there is nothing to keep
 * yet (the editor is not mounted). Without an account (signed out) it keeps
 * nothing, so no copy can be read back by someone else.
 */
export function localCopyKeeper<T>(opts: {
	account: string | null | undefined;
	target: string;
	snapshot: () => (SavePosition & { data: T; base?: T }) | null;
	store?: LocalStore;
}): LocalKeeper<T> {
	const { account, target } = opts;
	const store = opts.store ?? idbStore;
	// In the browser only: a server render never lets go.
	let open = typeof window !== 'undefined';
	if (open) openTargets.push(target);
	let timer: ReturnType<typeof setTimeout> | undefined;
	// When the first edit not yet written came in.
	let dirtySince: number | null = null;
	// Counts writes and clears; the latest decides what kept answers.
	let generation = 0;
	let latest: Promise<boolean> = Promise.resolve(false);
	// This page's last put, if it made one.
	let lastPut: Promise<boolean> | null = null;
	// The source of this page's last put: a held version's snapshot is gone by
	// the time it is cleared, but its copy is not.
	let putSource: string | undefined;
	const source = () => (account ? (opts.snapshot()?.order.source ?? putSource) : undefined);
	// Releases this editor's lock; set once it holds one.
	let unlock: (() => void) | null = null;
	function hold(name: string) {
		const locks = globalThis.navigator?.locks;
		if (!locks || unlock) return;
		const held = new Promise<void>((resolve) => (unlock = resolve));
		const gone = locks
			.request(name, () => held)
			.catch(() => {})
			// A later hold of the same name may have replaced this one.
			.finally(() => closing.get(name) === gone && closing.delete(name));
		closing.set(name, gone);
	}

	function writeNow() {
		clearTimeout(timer);
		dirtySince = null;
		const mine = ++generation;
		const now = account && keeping && !stopped.has(account) ? opts.snapshot() : null;
		if (!account || !now) {
			// Nothing written: an earlier put does not hold this text.
			latest = Promise.resolve(false);
			return mine;
		}
		hold(lockName(now.order.source));
		// Before its first save an editor's number is 0, which no save carries:
		// the copy would not read back.
		const order = { ...now.order, seq: Math.max(now.order.seq, 1) };
		const copy = { ...now, order, account, target, source: order.source, savedAt: Date.now() };
		putSource = order.source;
		latest = lastPut = store.put(copy).then(
			() => true,
			() => false
		);
		return mine;
	}

	return {
		write() {
			clearTimeout(timer);
			dirtySince ??= Date.now();
			const due = dirtySince + WRITE_AT_LEAST_EVERY_MS - Date.now();
			timer = setTimeout(writeNow, Math.max(0, Math.min(WRITE_AFTER_MS, due)));
		},
		writeNow,
		clear(token) {
			if (token !== undefined && token !== generation) return;
			clearTimeout(timer);
			dirtySince = null;
			generation++;
			latest = Promise.resolve(false);
			const mine = source();
			const cleared = generation;
			if (account && mine)
				void store
					.delete(account, target, mine)
					// No copy left, unless one was written since: let go of the lock.
					// A failed delete leaves the copy, so the lock stays.
					.then(
						() => {
							if (cleared !== generation) return;
							unlock?.();
							unlock = null;
						},
						() => {}
					);
		},
		async read(later) {
			if (!account) return null;
			const mine = source();
			const all = () => store.getAll(account, target).catch(() => []);
			let values = await all();
			const waits = values.flatMap((value) => {
				const other = (value as { source?: unknown }).source;
				const gone = typeof other === 'string' && other !== mine && closing.get(lockName(other));
				return gone ? [gone] : [];
			});
			if (waits.length > 0) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				const released = Promise.all(waits).then(() => true);
				const inTime = await Promise.race([
					released,
					new Promise<false>(
						(resolve) => (timer = setTimeout(() => resolve(false), WAIT_FOR_RELEASE_MS))
					)
				]);
				clearTimeout(timer);
				// Still saving: its copy is read again once it lets go.
				if (!inTime && later) void released.then(later);
				// Its save may have landed meanwhile, and its copy gone with it.
				values = await all();
			}
			const live = await heldLocks();
			// shortcut: only the newest copy left behind is restored per open; older
			// ones wait for later opens. Restore them all, oldest first, if writers
			// often edit one scene in several tabs offline.
			return values
				.map((value) => parseLocalCopy<T>(value, account, target))
				.filter(
					(copy): copy is LocalCopy<T> =>
						!!copy && copy.source !== mine && !live.has(lockName(copy.source))
				)
				.reduce<LocalCopy<T> | null>(
					(newest, copy) => (newest && newest.savedAt >= copy.savedAt ? newest : copy),
					null
				);
		},
		drop(copy) {
			// Only once this page's own copy holds the text, if it wrote one.
			void (lastPut ?? Promise.resolve(true))
				.then(async (ok) => {
					if (!ok || !account) return;
					// Only that copy: its page may have written newer text since.
					const now = (await store.getAll(account, target)).find(
						(value) => (value as LocalCopy).source === copy.source
					);
					if ((now as LocalCopy | undefined)?.savedAt === copy.savedAt)
						await store.delete(account, target, copy.source);
				})
				.catch(() => {});
		},
		kept: () => latest,
		release() {
			unlock?.();
			unlock = null;
			if (open) openTargets.splice(openTargets.indexOf(target), 1);
			open = false;
		}
	};
}

/** A scene copy's text and title where they differ from its base (the last
 * text a save was answered for, first of its fingerprints), else the editor's
 * own (now): a copy left behind once its save landed (its page closed first)
 * must not put older text back. stored: the server took the copy's text and
 * title (storedScene's landed, titleLanded), so they are not put back either. */
export function editedFields(
	copy: LocalCopy<{ bodyMd: string; title: string }>,
	now: { bodyMd: string; title: string },
	stored: { landed?: boolean; titleLanded?: boolean } = {}
): { bodyMd: string; title: string } {
	const { bodyMd, title } = copy.data;
	return {
		bodyMd: stored.landed || unedited(copy.baseHashes, bodyMd, now.bodyMd) ? now.bodyMd : bodyMd,
		title:
			stored.titleLanded || unedited(copy.titleHashes, title.trim(), now.title.trim())
				? now.title
				: title
	};
}

/** The scene as the server holds it, and whether it holds the copy's text
 * (landed) and title (titleLanded) through the copy's own saves (a save its
 * page never heard back from, the page closed first; see savedLanded). Null
 * when it cannot be read: the copy then goes out as it is, and the conflict
 * check keeps its text if the scene moved on. */
export async function storedScene(
	sceneId: string,
	copy: LocalCopy<{ bodyMd: string; title?: string }>,
	fetcher: typeof fetch = fetch
): Promise<{ bodyMd: string; title: string | null; landed: boolean; titleLanded: boolean } | null> {
	const query = new URLSearchParams({
		source: copy.order.source,
		seq: String(copy.order.seq),
		sent: textHash(copy.data.bodyMd)
	});
	if (typeof copy.data.title === 'string') query.set('sentTitle', textHash(copy.data.title.trim()));
	try {
		const response = await fetcher(`/api/scenes/${sceneId}?${query}`, { cache: 'no-store' });
		if (!response.ok) return null;
		const scene = await response.json();
		return typeof scene?.bodyMd === 'string' && typeof scene.landed === 'boolean'
			? { ...scene, titleLanded: scene.titleLanded === true }
			: null;
	} catch {
		return null;
	}
}

/** Whether a copy left one text (mine) as it was built on: it holds its base
 * (hashes[0]), and the server's text (now) is not one of the copy's unsettled
 * saves (the writer may have typed back over it). */
export function unedited(hashes: string[] | undefined, mine: string, now: string): boolean {
	return hashes?.[0] === textHash(mine) && !hashes.slice(1).includes(textHash(now));
}
