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
	// The outbox's last send of this copy, recorded before it went, so a
	// landed send whose answer was lost is known (#2698). Its own source: the
	// copy's would make its page's later saves look superseded.
	sent?: SaveOrder;
	// The server answered the outbox's send of it but did not take it
	// (changed elsewhere, refused, gone): only its editor puts it back.
	parked?: boolean;
};

// The few operations the keeper needs, so tests can swap in a memory store
// and later lanes can add their own object stores next to this one.
export type LocalStore = {
	// Every page's copy for this account and target.
	getAll: (account: string, target: string) => Promise<unknown[]>;
	put: (copy: LocalCopy) => Promise<void>;
	// savedAt: only while that copy is the one stored, checked and deleted in
	// one transaction, so a newer one written meanwhile stays.
	delete: (account: string, target: string, source: string, savedAt?: number) => Promise<void>;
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
	delete: (account, target, source, savedAt) =>
		inStore<void>('readwrite', (store) => {
			const key = [account, target, source];
			if (savedAt === undefined) return void store.delete(key);
			store.get(key).onsuccess = (event) => {
				const now = (event.target as IDBRequest<LocalCopy | undefined>).result;
				if (now?.savedAt === savedAt) store.delete(key);
			};
		})
};

// A stored value read back as a copy for this account and target, or null
// when it is not shaped as one (written by another version).
const isOrder = (value: unknown) => {
	const order = parseSaveOrder(value);
	return !!order && order !== 'invalid';
};

export function parseLocalCopy<T>(
	value: unknown,
	account: string,
	target: string
): LocalCopy<T> | null {
	if (!value || typeof value !== 'object') return null;
	const copy = value as LocalCopy<T>;
	if (copy.account !== account || copy.target !== target) return null;
	if (!isOrder(copy.order) || copy.source !== copy.order.source) return null;
	if (!isBaseHashList(copy.baseHashes)) return null;
	if (copy.titleHashes !== undefined && !isBaseHashList(copy.titleHashes)) return null;
	if (!copy.data || typeof copy.data !== 'object') return null;
	if (copy.base !== undefined && (!copy.base || typeof copy.base !== 'object')) return null;
	if (typeof copy.savedAt !== 'number') return null;
	if (copy.sent !== undefined && !isOrder(copy.sent)) return null;
	if (copy.parked !== undefined && typeof copy.parked !== 'boolean') return null;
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
// A held version's keeper has a lock of its own: it shares its editor's source.
// A tab still on an older version holds it under the plain name meanwhile: its held copy is restored here too (shown twice, nothing lost).
export const lockName = (source: string, target: string) =>
	`codex-local:${source}${target.endsWith(':held') ? ':held' : ''}`;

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

// Accounts whose writer agreed to remove their data from this device, signing
// out or deleting the account, each with the session that was to end. Recorded
// before the request goes. Once the server carried it out (it names the session
// in SIGNED_OUT_COOKIE), no tab keeps copies or queues changes for the account,
// and every page load removes its data (checkDeviceData in sign-out.ts) until
// the account is signed in again in another session. A request that never went
// (the writer stayed at the leave prompt) or failed releases nothing.
// shortcut: another tab of the account keeps writing copies until the server's
// answer lands, and those go with the wipe without being counted in the
// sign-out's question (#2716); stop all tabs at the agreement if writers lose text that way.
const RELEASED = 'codex-released';
// Set by the server's answer to a sign-out or account deletion: the session it
// ended. Readable by the page, and not secret (the page data names it too).
export const SIGNED_OUT_COOKIE = 'codex-signed-out';
// The sign-out and deletion forms' field naming the session the page recorded
// an agreement for: the server sets SIGNED_OUT_COOKIE only when it matches.
export const AGREED_FIELD = 'agreed-session';
// Said when the page names another account than the browser's session.
export const AGREED_FOR_ANOTHER =
	'Another account is signed in in this browser, so nothing was changed. Reload this page to see which account it is.';
// Said when the server refuses such a form (a sign-out lands on /logout/refused).
export const AGREED_ELSEWHERE =
	'This page was from an earlier sign-in, and this browser may be signed in to another account now, so nothing was changed. Go to your library to see which account is signed in.';
// wiped: when this device first wiped the account's data for its ended release.
export type Release = { account: string; session?: string; ended?: boolean; wiped?: number };
// A wiped release outlives its wipe this long, so a tab of the account still
// open stops keeping copies meanwhile. Past MAX_RELEASES, the oldest wiped go.
const RELEASE_KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_RELEASES = 20;

function endedSession(): string | null {
	const cookie = globalThis.document?.cookie ?? '';
	const found = cookie.split('; ').find((part) => part.startsWith(`${SIGNED_OUT_COOKIE}=`));
	return found ? decodeURIComponent(found.slice(SIGNED_OUT_COOKIE.length + 1)) : null;
}

export function releases(): Release[] {
	try {
		const list: unknown = JSON.parse(localStorage.getItem(RELEASED) ?? '[]');
		const ended = endedSession();
		return Array.isArray(list)
			? list
					.filter((entry): entry is Release => typeof entry?.account === 'string')
					.map((entry) => (ended && entry.session === ended ? { ...entry, ended: true } : entry))
			: [];
	} catch {
		return [];
	}
}

/** Whether the server ended the session the account's writer agreed to leave. */
export const released = (account: string) =>
	releases().some((entry) => entry.account === account && entry.ended);

/** Stores the list releases() read, so what the cookie said outlives it. */
export function storeReleases(list: Release[]): boolean {
	try {
		localStorage.setItem(RELEASED, JSON.stringify(list));
		return true;
	} catch {
		return false;
	}
}

/** The account's data is its own again: it signed in in another session. */
export const keepFor = (account: string) =>
	void storeReleases(releases().filter((entry) => entry.account !== account));

// Back from the back-forward cache after the page went: the sign-out may have
// landed, so the page loads again for the check every load makes.
function back(event: Event) {
	if ((event as PageTransitionEvent).persisted) window.location.reload();
}

/** The writer agreed to remove the account's device data and the sign-out (or
 * deletion) form is going out for session; agreed false: they cancelled.
 * Returns whether this device could record it. */
export function agreeToRelease(account: string, session?: string, agreed = true): boolean {
	window.removeEventListener('pageshow', back);
	const others = releases().filter((entry) => entry.account !== account || entry.ended);
	if (!agreed) return storeReleases(others);
	window.addEventListener('pageshow', back);
	return storeReleases([
		...others.filter((entry) => entry.account !== account),
		{ account, session }
	]);
}

/** The account's data was wiped for its ended release (checkDeviceData):
 * records when, the first time, and forgets releases wiped over a day ago,
 * and past MAX_RELEASES the oldest wiped. A release not yet ended or wiped stays. */
export function releaseWiped(account: string, now = Date.now()) {
	const list = releases()
		.map((entry) =>
			entry.account === account && entry.ended && entry.wiped === undefined
				? { ...entry, wiped: now }
				: entry
		)
		.filter((entry) => entry.wiped === undefined || now - entry.wiped <= RELEASE_KEEP_MS);
	const wiped = list.filter((entry) => entry.wiped !== undefined);
	wiped.sort((a, b) => a.wiped! - b.wiped!);
	const extra = new Set(wiped.slice(0, Math.max(0, list.length - MAX_RELEASES)));
	storeReleases(list.filter((entry) => !extra.has(entry)));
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

	// While this editor reads, and puts back, a copy another page left: a lock
	// named for the target, which every tab's replay treats as an open editor
	// (replayNow), so another tab does not send that copy too (#2727).
	let unlockTarget: (() => void) | null = null;
	function holdTarget() {
		const locks = globalThis.navigator?.locks;
		if (typeof locks?.request !== 'function' || unlockTarget) return;
		const held = new Promise<void>((resolve) => (unlockTarget = resolve));
		void locks.request(target, () => held).catch(() => {});
	}
	function letGoTarget() {
		unlockTarget?.();
		unlockTarget = null;
	}

	function writeNow() {
		clearTimeout(timer);
		dirtySince = null;
		const mine = ++generation;
		const now = account && !released(account) ? opts.snapshot() : null;
		if (!account || !now) {
			// Nothing written: an earlier put does not hold this text.
			latest = Promise.resolve(false);
			return mine;
		}
		hold(lockName(now.order.source, target));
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
			holdTarget();
			const mine = source();
			const all = () => store.getAll(account, target).catch(() => []);
			let values = await all();
			const waits = values.flatMap((value) => {
				const other = (value as { source?: unknown }).source;
				const gone =
					typeof other === 'string' && other !== mine && closing.get(lockName(other, target));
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
			const found = values
				.map((value) => parseLocalCopy<T>(value, account, target))
				.filter(
					(copy): copy is LocalCopy<T> =>
						!!copy && copy.source !== mine && !live.has(lockName(copy.source, target))
				)
				.reduce<LocalCopy<T> | null>(
					(newest, copy) => (newest && newest.savedAt >= copy.savedAt ? newest : copy),
					null
				);
			// Nothing to put back: others' replays may send what is left.
			if (!found) letGoTarget();
			return found;
		},
		drop(copy) {
			// Only once this page's own copy holds the text, if it wrote one.
			void (lastPut ?? Promise.resolve(true))
				.then(async (ok) => {
					if (!ok || !account) return;
					// Only that copy: its page may have written newer text since.
					await store.delete(account, target, copy.source, copy.savedAt);
					letGoTarget();
				})
				.catch(() => {});
		},
		kept: () => latest,
		release() {
			unlock?.();
			unlock = null;
			letGoTarget();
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

// The saves a copy's text may have landed through: its editor's last, and
// any of the outbox's sends of it. Every send under the outbox's source held
// this same copy (a copy written again loses sent), so asking for the first
// counts a later one that landed too (savedLanded), and an earlier one that
// landed before a later one was refused.
const savesOf = (copy: LocalCopy) =>
	copy.sent ? [copy.order, { source: copy.sent.source, seq: 1 }] : [copy.order];

const LANDED_WAIT_MS = 5_000;

/** The scene as the server holds it, and whether it holds the copy's text
 * (landed) and title (titleLanded) through the copy's own saves or the
 * outbox's sends of it (a save whose answer never came, the page closed
 * first; see savedLanded). Null when it cannot be read: the copy then goes
 * out as it is, and the conflict check keeps its text if the scene moved on. */
export async function storedScene(
	sceneId: string,
	copy: LocalCopy<{ bodyMd: string; title?: string }>,
	fetcher: typeof fetch = fetch
): Promise<{ bodyMd: string; title: string | null; landed: boolean; titleLanded: boolean } | null> {
	let found: { bodyMd: string; title: string | null } | null = null;
	let landed = false;
	let titleLanded = false;
	// One limit for both requests: the copy is not shown until this answers.
	const signal = AbortSignal.timeout(LANDED_WAIT_MS);
	for (const order of savesOf(copy)) {
		const query = new URLSearchParams({
			source: order.source,
			seq: String(order.seq),
			sent: textHash(copy.data.bodyMd)
		});
		if (typeof copy.data.title === 'string')
			query.set('sentTitle', textHash(copy.data.title.trim()));
		try {
			const response = await fetcher(`/api/scenes/${sceneId}?${query}`, {
				cache: 'no-store',
				signal
			});
			const scene = response.ok ? await response.json() : null;
			if (typeof scene?.bodyMd !== 'string' || typeof scene.landed !== 'boolean') break;
			found = scene;
			landed ||= scene.landed;
			titleLanded ||= scene.titleLanded === true;
		} catch {
			break;
		}
	}
	return found && { ...found, landed, titleLanded };
}

/** Whether the server holds a note's or entry's copy (its fields' text)
 * through the copy's own saves or the outbox's sends of it (see storedScene):
 * then its answer, with the item's fields as they are now (fields; story: the
 * story an entry editor is opened in, for its notes there). Null when not, or
 * when it cannot tell: the copy then goes as built. */
export async function recordLanded(
	url: string,
	copy: LocalCopy,
	text: string,
	fetcher: typeof fetch = fetch,
	story?: string
): Promise<{ fields?: unknown } | null> {
	// At once, so an editor waits for one answer at most.
	const asked = savesOf(copy).map(async (order) => {
		const query = new URLSearchParams({
			source: order.source,
			seq: String(order.seq),
			sent: textHash(text)
		});
		if (story) query.set('story', story);
		try {
			// The put-back copy's save waits on this.
			const signal = AbortSignal.timeout(LANDED_WAIT_MS);
			const response = await fetcher(`${url}?${query}`, { cache: 'no-store', signal });
			const answer = response.ok ? await response.json() : null;
			return answer?.landed === true ? (answer as { fields?: unknown }) : null;
		} catch {
			// Not known: as not landed.
			return null;
		}
	});
	return (await Promise.all(asked)).find((answer) => answer) ?? null;
}

/** Whether a copy left one text (mine) as it was built on: it holds its base
 * (hashes[0]), and the server's text (now) is not one of the copy's unsettled
 * saves (the writer may have typed back over it). */
export function unedited(hashes: string[] | undefined, mine: string, now: string): boolean {
	return hashes?.[0] === textHash(mine) && !hashes.slice(1).includes(textHash(now));
}
