import type { LocalKeeper } from './local-copies';

// The debounced, chained autosave queue shared by every editor that persists
// prose (scenes, review edits, entity descriptions, notes). One copy, because
// this is the path the user's words travel: saves are chained so a slow
// earlier request can never land after, and overwrite, a newer one, and a
// failed save restores the dirty flag and retries on a backoff timer, so the
// text is not silently dropped.

// offline: the save could not reach the server, and the text is kept on
// this device until it can (see local-copies). reload: the server refused the
// page's save protocol (save-protocol.ts); the text waits for a reload.
export type SaveStatus = 'idle' | 'saving' | 'saved' | 'offline' | 'reload' | 'error';

const statusRank: Record<SaveStatus, number> = {
	idle: 0,
	saved: 1,
	saving: 2,
	offline: 3,
	reload: 4,
	error: 5
};

// One indicator fed by several save queues: the worst state wins, so one
// queue saving cleanly cannot hide another's failure.
export function worstSaveStatus(...statuses: SaveStatus[]): SaveStatus {
	return statuses.reduce<SaveStatus>(
		(worst, status) => (statusRank[status] > statusRank[worst] ? status : worst),
		'idle'
	);
}

export type AutosaveOptions = {
	// How long a pause in typing waits before saving.
	debounceMs: number;
	// Performs one save against the server; resolve means saved, reject means
	// failed (retried later, unless the error is an UnretryableSaveError).
	// keepalive is true only for the page-hide flush, where the request must
	// outlive the page; check the body with keepaliveFits before using it.
	save: (opts: { keepalive: boolean }) => Promise<void>;
	// Save feedback for a status indicator (the app bar's save pill).
	onStatus?: (status: SaveStatus) => void;
	// Runs after a save that succeeded and was not re-dirtied mid-flight; for
	// follow-ups that want settled text (an entity rename offer).
	onSettled?: () => void;
	// While true, edits wait instead of saving (a conflict the writer must
	// settle first: each save would only be refused again). Edits still count
	// as unsaved. settle, teardown and the page-hide save send regardless.
	held?: () => boolean;
	// A page-hide save was answered, perhaps on a page back from the
	// back-forward cache that held off checking for newer text until then.
	onPageHideAnswered?: () => void;
	// Keeps the unsaved text on the device until the server confirms it (see
	// localCopyKeeper).
	local?: Pick<LocalKeeper<unknown>, 'write' | 'writeNow' | 'clear' | 'kept' | 'release'>;
};

export type Autosave = {
	// An edit happened; save after the debounce pause.
	schedule: () => void;
	// Commits a pending edit now and resolves when every queued save landed.
	flush: () => Promise<void>;
	// Resolves once every page-hide save was answered or timed out, or once
	// waitMs passed since the first wait on the saves now out, whichever comes
	// first; a second wait on the same saves does not start the clock again.
	pageHideSettled: (waitMs: number) => Promise<void>;
	// flush, held or not, and again for edits made while it was saving. True
	// when nothing is left unsaved, or the last save was refused as a conflict
	// (the server keeps refused edits); false when it failed some other way,
	// such as the network.
	settle: () => Promise<boolean>;
	// Commits a pending edit now without waiting (a title field blur).
	flushSoon: () => void;
	// The browser is unloading: fire a keepalive save, since component
	// teardown does not run on unload.
	flushOnPageHide: () => void;
	// A beforeunload handler: asks the browser to confirm leaving while an edit
	// is unsaved, a save failed, or a save is still on its way.
	warnBeforeUnload: (event: BeforeUnloadEvent | Event) => void;
	// Whether an edit is waiting or a save failed and needs retrying.
	isDirty: () => boolean;
	// isDirty, or a save is still on its way and may yet fail.
	hasUnsaved: () => boolean;
	// How many edits came in since the editor opened, saved or not.
	edits: () => number;
	// After settle answered false: whether the last save failed on the way
	// ('offline'), was refused in a way worth sending again ('retry'), was
	// refused as it stands, such as over a length limit ('refused'), or needs
	// the page reloaded first ('reload').
	notSentReason: () => NotSentReason;
	// Teardown flush for onMount cleanup; resolves when the chain drains. With
	// send false, an edit still unsaved is not sent again.
	teardown: (send?: boolean) => Promise<void>;
	// The editor now shows what the server holds (the newer version loaded
	// after a conflict), so the edit waiting to be saved and its device copy
	// are dropped.
	discard: () => void;
};

// A save the timer must not repeat, because sending the same text again would
// only fail the same way (a conflict the writer must settle, a refused 4xx).
// The editor still shows the failure, and the next edit tries again.
export class UnretryableSaveError extends Error {}

// A save refused because what it edits changed somewhere else (409). The
// server keeps the refused text (refused-edits), so it is not lost. kept: the
// server keeps it until the writer chooses (a scene's conflict copy); other
// refused edits can be pruned, so the device copy stays too.
export class ConflictSaveError extends UnretryableSaveError {
	constructor(
		message: string,
		readonly kept = false
	) {
		super(message);
	}
}

// A 409 the editor cannot act on: no stored version came back, or the editor
// moved to a new base while the save was out. Retried, and the next save
// builds on the editor's current base.
export class RetryConflictError extends Error {}
// Not sent: the editor's fields moved while the save waited. Tried again at
// once with the fields as they are now, quietly.
export class SaveAgainError extends Error {}

// A save refused because the page speaks an older save protocol (see
// save-protocol.ts). Retried, so the text is kept until the writer reloads.
export class OutdatedAppError extends Error {}

// Why settle could not deliver the edits, for the conflict notice.
export type NotSentReason = 'offline' | 'retry' | 'refused' | 'reload';
export type NotSent = false | NotSentReason;

// The error a save throws for a refused response. A 4xx means this request
// will keep failing (bad input, no access, too large), except 401 (the writer
// may sign in again in another tab), 408 and 429; 5xx is worth retrying.
export function saveFailure(status: number): Error {
	const message = `save failed: ${status}`;
	const retryable = status < 400 || status >= 500 || [401, 408, 429].includes(status);
	return retryable ? new Error(message) : new UnretryableSaveError(message);
}

// Browsers refuse a keepalive request once the bodies of every keepalive
// request in flight pass 64 KiB, so a page-hide save that does not fit has to
// go out as a regular request. Leaves headroom for the other fields.
const KEEPALIVE_MAX_BYTES = 60 * 1024;
let keepaliveClaimed = 0;
let keepaliveReset: ReturnType<typeof setTimeout> | undefined;

// Whether the body may go as a keepalive request, and if so counts it against
// the page's budget. Every save queue's page-hide save runs in the same task,
// so they share one budget, which frees up once that task is over.
export function keepaliveFits(body: string): boolean {
	const bytes = new TextEncoder().encode(body).length;
	if (keepaliveClaimed + bytes > KEEPALIVE_MAX_BYTES) return false;
	keepaliveClaimed += bytes;
	clearTimeout(keepaliveReset);
	keepaliveReset = setTimeout(() => (keepaliveClaimed = 0));
	return true;
}

// A save that gets no answer in this time counts as a network error, so the
// autosave retries it and a page waiting on it (a leave guard, Load newer
// version) is not held indefinitely. A long body gets longer, so a slow link
// can still send it (about 1 KB/s), up to two minutes so a stalled network
// does not hold the page long.
export const SAVE_TIMEOUT_MS = 30_000;
const SAVE_TIMEOUT_MAX_MS = 120_000;
export function saveTimeoutMs(body: string): number {
	return Math.min(SAVE_TIMEOUT_MS + body.length, SAVE_TIMEOUT_MAX_MS);
}

// How long a flush (split, merge, leaving) waits for a page-hide save still
// on its way before counting it as unsaved.
export const PAGE_HIDE_WAIT_MS = 5000;

// A failed fetch (TypeError), or one that timed out with the browser
// offline, never reached the server, unlike a refusal (saveFailure).
function unreached(err: unknown): boolean {
	return (
		err instanceof TypeError ||
		(err instanceof Error && err.name === 'AbortError' && globalThis.navigator?.onLine === false)
	);
}

const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 60_000;

// The pending edits of this page's editors that keep device copies, so a
// sign-out counts what is only on the device once their saves went out.
const openEditors = new Set<() => Promise<void>>();

/** Sends every open editor's pending edit now and waits for its save; a held
 * editor's goes onto the device instead. What failed stays on the device. */
export const flushOpenEditors = () => Promise.all([...openEditors].map((flush) => flush()));

export function createAutosave(options: AutosaveOptions): Autosave {
	const onStatus = options.onStatus ?? (() => {});
	// Counts statuses shown, so a late "offline" does not replace a newer one.
	let shownStatuses = 0;
	const setStatus = (status: SaveStatus) => {
		shownStatuses++;
		onStatus(status);
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	let dirty = false;
	let inFlight = false;
	// Page-hide saves still out; they count as unsaved until answered.
	let pageHideSaves = 0;
	let pageHideWait: Promise<void> = Promise.resolve();
	// When waits on the page-hide saves now out give up (see pageHideSettled).
	let pageHideDeadline: number | null = null;
	let failures = 0;
	let stopped = false;
	let forcing = false;
	let lastError: unknown = null;
	// Counts edits, so settle can tell one was typed while its save was out.
	let edits = 0;
	let discards = 0;
	// The edit count the server kept as a conflict copy (ConflictSaveError kept).
	let keptEdits: number | null = null;
	// Held, and the server keeps this exact text as a conflict copy: sending it
	// again (closing the tab) would only write the device copy back, which the
	// next open restores over a choice made elsewhere.
	const keptByServer = () => keptEdits === edits && options.held?.() === true;
	let chain: Promise<void> = Promise.resolve();

	const local = options.local;
	// Offline only once the latest copy is known to be on the device; decided
	// before showing, so the pill does not flash "error" first.
	function showFailed(err: unknown) {
		if (err instanceof OutdatedAppError) return setStatus('reload');
		if (!local || !unreached(err)) return setStatus('error');
		const shown = shownStatuses;
		void local.kept().then((kept) => {
			if (shown === shownStatuses) setStatus(kept ? 'offline' : 'error');
		});
	}
	// Back online: a save waiting out its back-off goes now.
	const retryNow = () => {
		if (stopped || !dirty) return;
		clearTimeout(timer);
		enqueue();
	};

	function retryLater(err: unknown) {
		if (stopped || err instanceof UnretryableSaveError) return;
		const delay = Math.min(RETRY_BASE_MS * 2 ** failures, RETRY_MAX_MS);
		failures++;
		clearTimeout(timer);
		timer = setTimeout(enqueue, delay);
		if (typeof window !== 'undefined') window.addEventListener('online', retryNow, { once: true });
	}

	async function run(): Promise<void> {
		// An earlier run in the chain already saved the latest text (a retry
		// timer that fired after a queued flush landed).
		if (!dirty) return;
		if (!stopped && !forcing && options.held?.()) return;
		if (!forcing && keptByServer()) return;
		dirty = false;
		inFlight = true;
		setStatus('saving');
		const sentEdits = edits;
		const sentDiscards = discards;
		let written: number | undefined;
		try {
			const saving = options.save({ keepalive: false });
			// After the save started, so the copy holds its fingerprint and number.
			// shortcut: a save held after a restore takes its fingerprint only once the
			// hold ends, so this copy lacks it; a crash then plus no landed answer on the
			// next open gives a needless conflict copy. Write again after the hold if seen.
			written = local?.writeNow();
			await saving;
			failures = 0;
			lastError = null;
			keptEdits = null;
			// A keystroke during the await re-dirtied the doc; another save is
			// already scheduled, so keep showing "saving".
			setStatus(dirty ? 'saving' : 'saved');
			if (!dirty) {
				// Not if newer text was kept since (a page-hide save went out).
				local?.clear(written);
				options.onSettled?.();
			}
		} catch (err) {
			if (err instanceof SaveAgainError) {
				// Discarded meanwhile with nothing typed since: there is nothing left to send.
				if (discards !== sentDiscards && edits === sentEdits) return setStatus('saved');
				dirty = true;
				// Again within this run, so a settle or flush already waiting covers it.
				await run();
				return;
			}
			dirty = true;
			lastError = err;
			// The server kept this text as a conflict copy, the durable record now;
			// replaying it on the next open would only bring a settled copy back.
			if (err instanceof ConflictSaveError && err.kept && edits === sentEdits) {
				local?.clear(written);
				keptEdits = edits;
			}
			showFailed(err);
			retryLater(err);
		} finally {
			inFlight = false;
		}
	}

	function enqueue() {
		chain = chain.then(run);
	}

	async function flushForSignOut() {
		// Held: its save waits, so its last edit goes onto the device now.
		if (dirty && options.held?.() && !keptByServer()) local?.writeNow();
		clearTimeout(timer);
		if (dirty) enqueue();
		await chain;
	}
	// In the browser only: a server render never tears down.
	if (local && typeof window !== 'undefined') openEditors.add(flushForSignOut);

	return {
		schedule() {
			edits++;
			dirty = true;
			local?.write();
			clearTimeout(timer);
			timer = setTimeout(enqueue, options.debounceMs);
		},
		pageHideSettled(waitMs) {
			if (pageHideSaves === 0) return Promise.resolve();
			pageHideDeadline ??= Date.now() + waitMs;
			const left = pageHideDeadline - Date.now();
			if (left <= 0) return Promise.resolve();
			let waited: ReturnType<typeof setTimeout> | undefined;
			const timeout = new Promise<void>((resolve) => {
				waited = setTimeout(resolve, left);
			});
			return Promise.race([pageHideWait, timeout]).finally(() => clearTimeout(waited));
		},
		async flush() {
			clearTimeout(timer);
			if (dirty) enqueue();
			await chain;
		},
		async settle() {
			clearTimeout(timer);
			forcing = true;
			try {
				// An edit typed while the save was out goes too, so what the
				// caller does next (load the newer version) does not drop it.
				for (;;) {
					const seen = edits;
					clearTimeout(timer);
					if (dirty) enqueue();
					await chain;
					const delivered = !dirty || lastError instanceof ConflictSaveError;
					if (!delivered || edits === seen) return delivered;
				}
			} finally {
				forcing = false;
			}
		},
		flushSoon() {
			if (!dirty) return;
			clearTimeout(timer);
			enqueue();
		},
		flushOnPageHide() {
			// An in-flight regular request dies with the page, so resend it too.
			if (!dirty && !inFlight) return;
			if (!inFlight && keptByServer()) return;
			clearTimeout(timer);
			dirty = false;
			pageHideSaves++;
			let answered = false;
			let settled!: () => void;
			const done = new Promise<void>((resolve) => (settled = resolve));
			pageHideWait = Promise.all([pageHideWait, done]).then(() => {});
			// True for the first of the answer and the timeout only.
			const answer = () => {
				if (answered) return false;
				answered = true;
				clearTimeout(giveUp);
				if (--pageHideSaves === 0) pageHideDeadline = null;
				settled();
				return true;
			};
			// A keepalive save cannot be aborted; one that never answers stops
			// counting as unsaved and is sent again, quietly: it may have landed.
			const giveUp = setTimeout(() => {
				if (!answer()) return;
				dirty = true;
				retryLater(new Error('page-hide save timed out'));
			}, SAVE_TIMEOUT_MAX_MS);
			// The page may come back from the back-forward cache, so settle the
			// status and keep retrying as a regular save would.
			const sent = options.save({ keepalive: true });
			// The text stays on the device in case this save never arrives.
			const written = local?.writeNow();
			sent.then(
				() => {
					if (!answer()) return;
					failures = 0;
					if (!dirty) {
						local?.clear(written);
						setStatus('saved');
					}
					options.onPageHideAnswered?.();
				},
				(err) => {
					if (!answer()) return;
					dirty = true;
					showFailed(err);
					retryLater(err);
					options.onPageHideAnswered?.();
				}
			);
		},
		warnBeforeUnload(event) {
			if (dirty || inFlight) event.preventDefault();
		},
		isDirty() {
			return dirty;
		},
		hasUnsaved() {
			return dirty || inFlight || pageHideSaves > 0;
		},
		edits() {
			return edits;
		},
		notSentReason() {
			if (lastError instanceof RetryConflictError) return 'retry';
			if (lastError instanceof OutdatedAppError) return 'reload';
			if (lastError instanceof UnretryableSaveError && !(lastError instanceof ConflictSaveError))
				return 'refused';
			return 'offline';
		},
		discard() {
			discards++;
			clearTimeout(timer);
			local?.clear();
			dirty = false;
			keptEdits = null;
			failures = 0;
			if (!inFlight) setStatus('saved');
		},
		teardown(send = true) {
			openEditors.delete(flushForSignOut);
			stopped = true;
			clearTimeout(timer);
			if (dirty && send) enqueue();
			// Another editor of this page may now take what is left on the device.
			chain = chain.then(() => local?.release());
			return chain;
		}
	};
}
