// The debounced, chained autosave queue shared by every editor that persists
// prose (scenes, review edits, entity descriptions, notes). One copy, because
// this is the path the user's words travel: saves are chained so a slow
// earlier request can never land after, and overwrite, a newer one, and a
// failed save restores the dirty flag and retries on a backoff timer, so the
// text is not silently dropped.

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

const statusRank: Record<SaveStatus, number> = { idle: 0, saved: 1, saving: 2, error: 3 };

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
	// After settle answered false: whether the last save failed on the way
	// ('offline'), was refused in a way worth sending again ('retry'), was
	// refused as it stands, such as over a length limit ('refused'), or needs
	// the page reloaded first ('reload').
	notSentReason: () => NotSentReason;
	// Teardown flush for onMount cleanup; resolves when the chain drains.
	teardown: () => Promise<void>;
	// The editor now shows what the server holds (the newer version loaded
	// after a conflict), so the edit waiting to be saved is dropped.
	discard: () => void;
};

// A save the timer must not repeat, because sending the same text again would
// only fail the same way (a conflict the writer must settle, a refused 4xx).
// The editor still shows the failure, and the next edit tries again.
export class UnretryableSaveError extends Error {}

// A save refused because what it edits changed somewhere else (409). The
// server keeps the refused text (refused-edits), so it is not lost.
export class ConflictSaveError extends UnretryableSaveError {}

// A 409 the editor cannot act on: no stored version came back, or the editor
// moved to a new base while the save was out. Retried, and the next save
// builds on the editor's current base.
export class RetryConflictError extends Error {}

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

const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 60_000;

export function createAutosave(options: AutosaveOptions): Autosave {
	const onStatus = options.onStatus ?? (() => {});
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
	let chain: Promise<void> = Promise.resolve();

	function retryLater(err: unknown) {
		if (stopped || err instanceof UnretryableSaveError) return;
		const delay = Math.min(RETRY_BASE_MS * 2 ** failures, RETRY_MAX_MS);
		failures++;
		clearTimeout(timer);
		timer = setTimeout(enqueue, delay);
	}

	async function run(): Promise<void> {
		// An earlier run in the chain already saved the latest text (a retry
		// timer that fired after a queued flush landed).
		if (!dirty) return;
		if (!stopped && !forcing && options.held?.()) return;
		dirty = false;
		inFlight = true;
		onStatus('saving');
		try {
			await options.save({ keepalive: false });
			failures = 0;
			lastError = null;
			// A keystroke during the await re-dirtied the doc; another save is
			// already scheduled, so keep showing "saving".
			onStatus(dirty ? 'saving' : 'saved');
			if (!dirty) options.onSettled?.();
		} catch (err) {
			dirty = true;
			lastError = err;
			onStatus('error');
			retryLater(err);
		} finally {
			inFlight = false;
		}
	}

	function enqueue() {
		chain = chain.then(run);
	}

	return {
		schedule() {
			edits++;
			dirty = true;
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
			options.save({ keepalive: true }).then(
				() => {
					if (!answer()) return;
					failures = 0;
					if (!dirty) onStatus('saved');
					options.onPageHideAnswered?.();
				},
				(err) => {
					if (!answer()) return;
					dirty = true;
					onStatus('error');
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
		notSentReason() {
			if (lastError instanceof RetryConflictError) return 'retry';
			if (lastError instanceof OutdatedAppError) return 'reload';
			if (lastError instanceof UnretryableSaveError && !(lastError instanceof ConflictSaveError))
				return 'refused';
			return 'offline';
		},
		discard() {
			clearTimeout(timer);
			dirty = false;
			failures = 0;
			if (!inFlight) onStatus('saved');
		},
		teardown() {
			stopped = true;
			clearTimeout(timer);
			if (dirty) enqueue();
			return chain;
		}
	};
}
