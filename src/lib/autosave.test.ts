import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
	OutdatedAppError,
	ConflictSaveError,
	createAutosave,
	flushOpenEditors,
	keepaliveFits,
	RetryConflictError,
	SaveAgainError,
	saveFailure,
	UnretryableSaveError,
	worstSaveStatus,
	type SaveStatus
} from './autosave';

// A controllable save: each call returns a promise the test settles by hand,
// so ordering and failure paths can be driven exactly.
function manualSave() {
	const calls: { keepalive: boolean; resolve: () => void; reject: (err?: unknown) => void }[] = [];
	const save = (opts: { keepalive: boolean }) =>
		new Promise<void>((resolve, reject) => {
			calls.push({ keepalive: opts.keepalive, resolve, reject });
		});
	return { calls, save };
}

// Lets the chained .then callbacks run between manual settlements.
const tick = () => Promise.resolve().then(() => Promise.resolve());

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

describe('createAutosave', () => {
	it('debounces: one save for a burst of edits, after the pause', async () => {
		const { calls, save } = manualSave();
		const autosave = createAutosave({ debounceMs: 500, save });
		autosave.schedule();
		vi.advanceTimersByTime(300);
		autosave.schedule();
		vi.advanceTimersByTime(499);
		expect(calls).toHaveLength(0);
		vi.advanceTimersByTime(1);
		await tick();
		expect(calls).toHaveLength(1);
	});

	it('tries a save the editor’s fields moved under again at once, showing no failure', async () => {
		const { calls, save } = manualSave();
		const statuses: SaveStatus[] = [];
		const autosave = createAutosave({ debounceMs: 100, save, onStatus: (s) => statuses.push(s) });
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		calls[0].reject(new SaveAgainError('moved'));
		await tick();
		await tick();
		expect(calls).toHaveLength(2);
		calls[1].resolve();
		await tick();
		expect(statuses).not.toContain('error');
		expect(statuses.at(-1)).toBe('saved');
	});

	it('settle covers the quiet retry of a save whose fields moved', async () => {
		const { calls, save } = manualSave();
		const autosave = createAutosave({ debounceMs: 100, save });
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		const settled = autosave.settle();
		calls[0].reject(new SaveAgainError('moved'));
		await tick();
		await tick();
		expect(calls).toHaveLength(2);
		calls[1].resolve();
		expect(await settled).toBe(true);
	});

	it('sends nothing more when the held save was discarded with nothing typed since', async () => {
		const { calls, save } = manualSave();
		const statuses: SaveStatus[] = [];
		const autosave = createAutosave({ debounceMs: 100, save, onStatus: (s) => statuses.push(s) });
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		autosave.discard();
		calls[0].reject(new SaveAgainError('moved'));
		await tick();
		await tick();
		vi.advanceTimersByTime(5000);
		await tick();
		expect(calls).toHaveLength(1);
		expect(statuses.at(-1)).toBe('saved');
	});

	it('chains saves so an earlier one settles before the next starts', async () => {
		const { calls, save } = manualSave();
		const autosave = createAutosave({ debounceMs: 100, save });
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		expect(calls).toHaveLength(1);
		// A second edit while the first save is still in flight.
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		// The second save waits for the first to settle.
		expect(calls).toHaveLength(1);
		calls[0].resolve();
		await tick();
		expect(calls).toHaveLength(2);
	});

	it('flush commits a pending edit at once and resolves when it lands', async () => {
		const { calls, save } = manualSave();
		const autosave = createAutosave({ debounceMs: 60_000, save });
		autosave.schedule();
		let flushed = false;
		const flushing = autosave.flush().then(() => {
			flushed = true;
		});
		await tick();
		expect(calls).toHaveLength(1);
		expect(flushed).toBe(false);
		calls[0].resolve();
		await flushing;
		expect(flushed).toBe(true);
		expect(autosave.isDirty()).toBe(false);
	});

	it('hasUnsaved covers a save still on its way', async () => {
		const { calls, save } = manualSave();
		const autosave = createAutosave({ debounceMs: 100, save });
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		expect(autosave.isDirty()).toBe(false);
		expect(autosave.hasUnsaved()).toBe(true);
		calls[0].resolve();
		await tick();
		expect(autosave.hasUnsaved()).toBe(false);
	});

	it('a failed save restores dirty and reports error', async () => {
		const { calls, save } = manualSave();
		const seen: SaveStatus[] = [];
		const autosave = createAutosave({ debounceMs: 100, save, onStatus: (s) => seen.push(s) });
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		calls[0].reject();
		await tick();
		expect(autosave.isDirty()).toBe(true);
		expect(seen).toEqual(['saving', 'error']);
	});

	it('reports saving through a save that was re-dirtied mid-flight', async () => {
		const { calls, save } = manualSave();
		const seen: SaveStatus[] = [];
		const settled = vi.fn();
		const autosave = createAutosave({
			debounceMs: 100,
			save,
			onStatus: (s) => seen.push(s),
			onSettled: settled
		});
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		// Another keystroke while the request is in flight.
		autosave.schedule();
		calls[0].resolve();
		await tick();
		// Still "saving": the newer edit's save is queued behind this one.
		expect(seen).toEqual(['saving', 'saving']);
		expect(settled).not.toHaveBeenCalled();
		vi.advanceTimersByTime(100);
		await tick();
		calls[1].resolve();
		await tick();
		expect(seen).toEqual(['saving', 'saving', 'saving', 'saved']);
		expect(settled).toHaveBeenCalledTimes(1);
	});

	it('flushOnPageHide fires a keepalive save and restores dirty on failure', async () => {
		const { calls, save } = manualSave();
		const autosave = createAutosave({ debounceMs: 100, save });
		autosave.flushOnPageHide();
		expect(calls).toHaveLength(0); // nothing pending, nothing sent
		autosave.schedule();
		autosave.flushOnPageHide();
		expect(calls).toHaveLength(1);
		expect(calls[0].keepalive).toBe(true);
		expect(autosave.isDirty()).toBe(false);
		calls[0].reject();
		await tick();
		expect(autosave.isDirty()).toBe(true);
	});

	it('counts a page-hide save as unsaved until it is answered', async () => {
		const { calls, save } = manualSave();
		const autosave = createAutosave({ debounceMs: 100, save });
		autosave.schedule();
		autosave.flushOnPageHide();
		// The page may come back from the back-forward cache while it is out.
		expect(autosave.hasUnsaved()).toBe(true);
		calls[0].resolve();
		await tick();
		await tick();
		expect(autosave.hasUnsaved()).toBe(false);
	});

	it('stops counting a page-hide save that never answers, and sends it again', async () => {
		const { calls, save } = manualSave();
		const seen: SaveStatus[] = [];
		const answered = vi.fn();
		const autosave = createAutosave({
			debounceMs: 100,
			save,
			onStatus: (s) => seen.push(s),
			onPageHideAnswered: answered
		});
		autosave.schedule();
		autosave.flushOnPageHide();
		vi.advanceTimersByTime(120_000);
		expect(autosave.isDirty()).toBe(true);
		// Quietly: it may have landed.
		expect(seen).not.toContain('error');
		vi.advanceTimersByTime(2000);
		await tick();
		expect(calls).toHaveLength(2);
		expect(calls[1].keepalive).toBe(false);
		// Its late answer is ignored.
		calls[0].resolve();
		await tick();
		expect(answered).not.toHaveBeenCalled();
	});

	it('settles page-hide saves once answered or timed out', async () => {
		const { calls, save } = manualSave();
		const autosave = createAutosave({ debounceMs: 100, save });
		const settled = vi.fn();
		autosave.schedule();
		autosave.flushOnPageHide();
		autosave.schedule();
		autosave.flushOnPageHide();
		void autosave.pageHideSettled(200_000).then(settled);
		calls[0].resolve();
		await tick();
		expect(settled).not.toHaveBeenCalled();
		vi.advanceTimersByTime(120_000);
		await tick();
		await tick();
		expect(settled).toHaveBeenCalledTimes(1);
	});

	it('waits for a page-hide save no longer than asked', async () => {
		const { save } = manualSave();
		const autosave = createAutosave({ debounceMs: 100, save });
		const settled = vi.fn();
		autosave.schedule();
		autosave.flushOnPageHide();
		void autosave.pageHideSettled(5000).then(settled);
		vi.advanceTimersByTime(4999);
		await tick();
		expect(settled).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		await tick();
		await tick();
		expect(settled).toHaveBeenCalledTimes(1);
		// Still out, so it still counts as unsaved.
		expect(autosave.hasUnsaved()).toBe(true);
		// A second wait on the same save (flushEditors' second pass) does not
		// start the clock again.
		const again = vi.fn();
		void autosave.pageHideSettled(5000).then(again);
		await tick();
		await tick();
		expect(again).toHaveBeenCalledTimes(1);
	});

	it('reports a page-hide save that was answered', async () => {
		const { calls, save } = manualSave();
		const answered = vi.fn();
		const autosave = createAutosave({ debounceMs: 100, save, onPageHideAnswered: answered });
		autosave.schedule();
		autosave.flushOnPageHide();
		calls[0].resolve();
		await tick();
		expect(answered).toHaveBeenCalledTimes(1);
	});

	it('retries a failed save on a growing backoff until it lands', async () => {
		const { calls, save } = manualSave();
		const seen: SaveStatus[] = [];
		const autosave = createAutosave({ debounceMs: 100, save, onStatus: (s) => seen.push(s) });
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		calls[0].reject();
		await tick();
		// No keystroke: the retry comes from the timer alone.
		vi.advanceTimersByTime(1999);
		await tick();
		expect(calls).toHaveLength(1);
		vi.advanceTimersByTime(1);
		await tick();
		expect(calls).toHaveLength(2);
		calls[1].reject();
		await tick();
		// The second wait is longer.
		vi.advanceTimersByTime(2000);
		await tick();
		expect(calls).toHaveLength(2);
		vi.advanceTimersByTime(2000);
		await tick();
		expect(calls).toHaveLength(3);
		calls[2].resolve();
		await tick();
		expect(autosave.isDirty()).toBe(false);
		expect(seen.at(-1)).toBe('saved');
		// Nothing more is scheduled once it landed.
		vi.advanceTimersByTime(120_000);
		await tick();
		expect(calls).toHaveLength(3);
	});

	it('does not retry an unretryable refusal, and still reports error', async () => {
		const { calls, save } = manualSave();
		const seen: SaveStatus[] = [];
		const autosave = createAutosave({ debounceMs: 100, save, onStatus: (s) => seen.push(s) });
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		calls[0].reject(saveFailure(400));
		await tick();
		vi.advanceTimersByTime(120_000);
		await tick();
		expect(calls).toHaveLength(1);
		expect(autosave.isDirty()).toBe(true);
		expect(seen).toEqual(['saving', 'error']);
	});

	it('a retry timer that fires after a queued save landed sends nothing', async () => {
		const { calls, save } = manualSave();
		const autosave = createAutosave({ debounceMs: 100, save });
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		// Another edit is flushed and queued behind the in-flight save.
		autosave.schedule();
		const flushing = autosave.flush();
		calls[0].reject();
		await tick();
		expect(calls).toHaveLength(2);
		calls[1].resolve();
		await flushing;
		vi.advanceTimersByTime(120_000);
		await tick();
		expect(calls).toHaveLength(2);
	});

	it('a failed close-tab save reports error and retries', async () => {
		const { calls, save } = manualSave();
		const seen: SaveStatus[] = [];
		const autosave = createAutosave({ debounceMs: 100, save, onStatus: (s) => seen.push(s) });
		autosave.schedule();
		autosave.flushOnPageHide();
		calls[0].reject();
		await tick();
		expect(seen).toEqual(['error']);
		vi.advanceTimersByTime(2000);
		await tick();
		expect(calls).toHaveLength(2);
		expect(calls[1].keepalive).toBe(false);
		calls[1].resolve();
		await tick();
		expect(seen.at(-1)).toBe('saved');
	});

	it('a close-tab save that lands reports saved', async () => {
		const { calls, save } = manualSave();
		const seen: SaveStatus[] = [];
		const autosave = createAutosave({ debounceMs: 100, save, onStatus: (s) => seen.push(s) });
		autosave.schedule();
		autosave.flushOnPageHide();
		calls[0].resolve();
		await tick();
		expect(seen).toEqual(['saved']);
	});

	it('does not retry after teardown', async () => {
		const { calls, save } = manualSave();
		const autosave = createAutosave({ debounceMs: 100, save });
		autosave.schedule();
		void autosave.teardown();
		await tick();
		calls[0].reject();
		await tick();
		vi.advanceTimersByTime(120_000);
		await tick();
		expect(calls).toHaveLength(1);
	});

	it('warns before unload while an edit is unsaved, failed, or in flight', async () => {
		const { calls, save } = manualSave();
		const autosave = createAutosave({ debounceMs: 100, save });
		const unload = () => {
			const event = new Event('beforeunload', { cancelable: true });
			autosave.warnBeforeUnload(event);
			return event.defaultPrevented;
		};
		expect(unload()).toBe(false);
		autosave.schedule();
		expect(unload()).toBe(true); // pending
		vi.advanceTimersByTime(100);
		await tick();
		expect(unload()).toBe(true); // in flight
		calls[0].reject();
		await tick();
		expect(unload()).toBe(true); // failed
		vi.advanceTimersByTime(2000);
		await tick();
		calls[1].resolve();
		await tick();
		expect(unload()).toBe(false);
	});

	it('flushOnPageHide resends a save that is still in flight', async () => {
		const { calls, save } = manualSave();
		const autosave = createAutosave({ debounceMs: 100, save });
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		// The regular request dies with the page, so the keepalive one carries it.
		autosave.flushOnPageHide();
		expect(calls).toHaveLength(2);
		expect(calls[1].keepalive).toBe(true);
	});

	it('teardown flushes the pending edit and drains the chain', async () => {
		const { calls, save } = manualSave();
		const autosave = createAutosave({ debounceMs: 60_000, save });
		autosave.schedule();
		let done = false;
		const draining = autosave.teardown().then(() => {
			done = true;
		});
		await tick();
		expect(calls).toHaveLength(1);
		expect(calls[0].keepalive).toBe(false);
		calls[0].resolve();
		await draining;
		expect(done).toBe(true);
	});
});

describe('held saves (a conflict showing)', () => {
	it('waits while held, still counting the edit as unsaved', async () => {
		const { calls, save } = manualSave();
		let held = true;
		const autosave = createAutosave({ debounceMs: 100, save, held: () => held });
		for (let i = 0; i < 3; i++) {
			autosave.schedule();
			vi.advanceTimersByTime(100);
			await tick();
		}
		expect(calls).toHaveLength(0);
		expect(autosave.isDirty()).toBe(true);
		// A plain flush waits too; once the hold ends, one save carries it all.
		await autosave.flush();
		expect(calls).toHaveLength(0);
		held = false;
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		expect(calls).toHaveLength(1);
	});

	it('settle, teardown and the page-hide save send while held', async () => {
		const { calls, save } = manualSave();
		const autosave = createAutosave({ debounceMs: 100, save, held: () => true });
		autosave.schedule();
		const settling = autosave.settle();
		await tick();
		expect(calls).toHaveLength(1);
		calls[0].resolve();
		expect(await settling).toBe(true);

		autosave.schedule();
		autosave.flushOnPageHide();
		expect(calls).toHaveLength(2);
		expect(calls[1].keepalive).toBe(true);
		calls[1].resolve();
		await tick();

		autosave.schedule();
		const draining = autosave.teardown();
		await tick();
		expect(calls).toHaveLength(3);
		calls[2].resolve();
		await draining;
	});

	it('settle says whether the edit reached the server', async () => {
		const { calls, save } = manualSave();
		const autosave = createAutosave({ debounceMs: 100, save, held: () => true });
		// Refused as a conflict: the server keeps it.
		autosave.schedule();
		let settling = autosave.settle();
		await tick();
		calls[0].reject(new ConflictSaveError('changed elsewhere'));
		expect(await settling).toBe(true);
		// Lost on the network: neither saved nor kept.
		settling = autosave.settle();
		await tick();
		calls[1].reject(new Error('offline'));
		expect(await settling).toBe(false);
		expect(autosave.isDirty()).toBe(true);
		// Another refusal of the same text: kept again.
		settling = autosave.settle();
		await tick();
		calls[2].reject(new ConflictSaveError('changed elsewhere'));
		expect(await settling).toBe(true);
	});

	it('says why settle could not deliver', async () => {
		const { calls, save } = manualSave();
		const autosave = createAutosave({ debounceMs: 100, save, held: () => true });
		autosave.schedule();
		let settling = autosave.settle();
		await tick();
		calls[0].reject(new Error('offline'));
		expect(await settling).toBe(false);
		expect(autosave.notSentReason()).toBe('offline');
		settling = autosave.settle();
		await tick();
		calls[1].reject(new RetryConflictError('no stored version'));
		expect(await settling).toBe(false);
		expect(autosave.notSentReason()).toBe('retry');
		// Too long to store: sending it again would fail the same way.
		settling = autosave.settle();
		await tick();
		calls[2].reject(saveFailure(413));
		expect(await settling).toBe(false);
		expect(autosave.notSentReason()).toBe('refused');
		// From a page of an older save protocol: a reload, not the connection.
		settling = autosave.settle();
		await tick();
		calls[3].reject(new OutdatedAppError('the app was updated'));
		expect(await settling).toBe(false);
		expect(autosave.notSentReason()).toBe('reload');
	});

	it('settle also sends an edit made while its save was out', async () => {
		const { calls, save } = manualSave();
		const autosave = createAutosave({ debounceMs: 100, save, held: () => true });
		autosave.schedule();
		const settling = autosave.settle();
		await tick();
		expect(calls).toHaveLength(1);
		// The writer types while the first save is on its way.
		autosave.schedule();
		calls[0].reject(new ConflictSaveError('changed elsewhere'));
		await tick();
		await tick();
		expect(calls).toHaveLength(2);
		calls[1].reject(new ConflictSaveError('changed elsewhere'));
		expect(await settling).toBe(true);
		expect(calls).toHaveLength(2);
	});
});

describe('keepaliveFits', () => {
	it('accepts a body under the keepalive cap and refuses one over it', () => {
		expect(keepaliveFits('a'.repeat(1000))).toBe(true);
		expect(keepaliveFits('a'.repeat(70_000))).toBe(false);
	});

	it('measures bytes, not characters', () => {
		// 30k three-byte characters is 90 KB on the wire.
		expect(keepaliveFits('\u2603'.repeat(30_000))).toBe(false);
	});

	// Every save queue on the page sends its page-hide save in the same task,
	// and the browser caps their bodies together.
	it('shares one budget within a task, and frees it after', () => {
		vi.runAllTimers();
		expect(keepaliveFits('a'.repeat(40_000))).toBe(true);
		expect(keepaliveFits('a'.repeat(40_000))).toBe(false);
		expect(keepaliveFits('a'.repeat(1000))).toBe(true);
		vi.runAllTimers();
		expect(keepaliveFits('a'.repeat(40_000))).toBe(true);
	});
});

describe('saveFailure', () => {
	it('marks a 4xx refusal unretryable, except 401, 408 and 429', () => {
		for (const status of [400, 403, 404, 413, 422])
			expect(saveFailure(status)).toBeInstanceOf(UnretryableSaveError);
		for (const status of [401, 408, 429, 500, 502, 503])
			expect(saveFailure(status)).not.toBeInstanceOf(UnretryableSaveError);
	});
});

describe('worstSaveStatus', () => {
	it('lets a failure in one queue show over a success in another', () => {
		expect(worstSaveStatus('error', 'saved')).toBe('error');
		expect(worstSaveStatus('saved', 'error')).toBe('error');
	});

	it('ranks saving over saved and saved over idle', () => {
		expect(worstSaveStatus('saved', 'saving')).toBe('saving');
		expect(worstSaveStatus('idle', 'saved')).toBe('saved');
		expect(worstSaveStatus('idle', 'idle')).toBe('idle');
	});
});

describe('the copy kept on the device', () => {
	function keeper(kept = true) {
		let written = 0;
		return {
			write: vi.fn(),
			writeNow: vi.fn(() => ++written),
			clear: vi.fn(),
			kept: () => Promise.resolve(kept),
			release: vi.fn()
		};
	}

	it('is cleared when the server keeps the refused text as a conflict copy', async () => {
		const { calls, save } = manualSave();
		const local = keeper();
		const autosave = createAutosave({ debounceMs: 100, save, local });
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		calls[0].reject(new ConflictSaveError('changed elsewhere', true));
		await tick();
		expect(local.clear).toHaveBeenCalledWith(1);
	});

	it('is not written back on page-hide or teardown while the server keeps the held text', async () => {
		const { calls, save } = manualSave();
		const local = keeper();
		const autosave = createAutosave({ debounceMs: 100, save, local, held: () => true });
		autosave.schedule();
		const settling = autosave.settle();
		await tick();
		calls[0].reject(new ConflictSaveError('changed elsewhere', true));
		expect(await settling).toBe(true);
		autosave.flushOnPageHide();
		await autosave.teardown();
		expect(calls).toHaveLength(1);
		expect(local.writeNow).toHaveBeenCalledTimes(1);
		// A new edit is not on the server: it goes, and stays on the device.
		const again = createAutosave({ debounceMs: 100, save, local, held: () => true });
		again.schedule();
		const settled = again.settle();
		await tick();
		calls[1].reject(new ConflictSaveError('changed elsewhere', true));
		await settled;
		again.schedule();
		again.flushOnPageHide();
		expect(calls).toHaveLength(3);
		expect(calls[2].keepalive).toBe(true);
	});

	it('is kept after a conflict whose refused text the server may prune', async () => {
		const { calls, save } = manualSave();
		const local = keeper();
		const autosave = createAutosave({ debounceMs: 100, save, local });
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		calls[0].reject(new ConflictSaveError('changed elsewhere'));
		await tick();
		expect(local.clear).not.toHaveBeenCalled();
	});

	it('is kept after a conflict when the writer typed while the save was out', async () => {
		const { calls, save } = manualSave();
		const local = keeper();
		const autosave = createAutosave({ debounceMs: 100, save, local });
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		autosave.schedule();
		calls[0].reject(new ConflictSaveError('changed elsewhere', true));
		await tick();
		expect(local.clear).not.toHaveBeenCalled();
	});

	it('sends a pending edit at sign-out, and keeps a held one on the device', async () => {
		vi.stubGlobal('window', new EventTarget());
		try {
			const { calls, save } = manualSave();
			const local = keeper();
			const autosave = createAutosave({ debounceMs: 100, save, local });
			let held = true;
			const waits = createAutosave({ debounceMs: 100, save, local, held: () => held });
			autosave.schedule();
			waits.schedule();
			const flushed = flushOpenEditors();
			await tick();
			// The pending edit went out at once; the held one only onto the device.
			expect(calls).toHaveLength(1);
			expect(local.writeNow).toHaveBeenCalledTimes(2);
			calls[0].resolve();
			await flushed;
			expect(local.clear).toHaveBeenCalledWith(2);
			held = false;
			const gone = Promise.all([autosave.teardown(), waits.teardown()]);
			await tick();
			calls[1].resolve();
			await gone;
			// Torn down: no longer flushed.
			await flushOpenEditors();
			expect(calls).toHaveLength(2);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('lets go of its lock once torn down', async () => {
		const local = keeper();
		const autosave = createAutosave({ debounceMs: 100, save: async () => {}, local });
		await autosave.teardown();
		expect(local.release).toHaveBeenCalled();
	});

	it('is written on edits and as a save goes out, and cleared once it lands', async () => {
		const { calls, save } = manualSave();
		const local = keeper();
		const autosave = createAutosave({ debounceMs: 100, save, local });
		autosave.schedule();
		expect(local.write).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(100);
		await tick();
		expect(local.writeNow).toHaveBeenCalledTimes(1);
		calls[0].resolve();
		await tick();
		expect(local.clear).toHaveBeenCalledWith(1);
	});

	it('clears for the save it wrote with, not newer text kept on page-hide', async () => {
		const { calls, save } = manualSave();
		const local = keeper();
		const autosave = createAutosave({ debounceMs: 100, save, local });
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		autosave.schedule();
		autosave.flushOnPageHide();
		calls[0].resolve();
		await tick();
		// The keeper ignores token 1: token 2 (the page-hide copy) is newer.
		expect(local.clear).toHaveBeenCalledWith(1);
		calls[1].resolve();
		await tick();
		expect(local.clear).toHaveBeenLastCalledWith(2);
	});

	it('shows offline when the save never reached the server and the text is kept', async () => {
		const { calls, save } = manualSave();
		const statuses: SaveStatus[] = [];
		const autosave = createAutosave({
			debounceMs: 100,
			save,
			local: keeper(),
			onStatus: (status) => statuses.push(status)
		});
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		calls[0].reject(new TypeError('Failed to fetch'));
		await tick();
		await tick();
		// Decided before showing: no "error" first.
		expect(statuses).toEqual(['saving', 'offline']);
	});

	it('asks for a reload on a save from an older save protocol, keeping the copy', async () => {
		const { calls, save } = manualSave();
		const statuses: SaveStatus[] = [];
		const local = keeper();
		const autosave = createAutosave({
			debounceMs: 100,
			save,
			local,
			onStatus: (status) => statuses.push(status)
		});
		autosave.schedule();
		vi.advanceTimersByTime(100);
		await tick();
		calls[0].reject(new OutdatedAppError('the app was updated'));
		await tick();
		expect(statuses).toEqual(['saving', 'reload']);
		expect(local.clear).not.toHaveBeenCalled();
		expect(autosave.isDirty()).toBe(true);
	});

	it('shows an error for a refusal, or when the copy could not be written', async () => {
		for (const [err, kept] of [
			[saveFailure(500), true],
			[new TypeError('Failed to fetch'), false]
		] as const) {
			const { calls, save } = manualSave();
			const statuses: SaveStatus[] = [];
			const autosave = createAutosave({
				debounceMs: 100,
				save,
				local: keeper(kept),
				onStatus: (status) => statuses.push(status)
			});
			autosave.schedule();
			vi.advanceTimersByTime(100);
			await tick();
			calls[0].reject(err);
			await tick();
			await tick();
			expect(statuses.at(-1)).toBe('error');
		}
	});

	it('is cleared when the editor takes the server text', () => {
		const local = keeper();
		const autosave = createAutosave({ debounceMs: 100, save: async () => {}, local });
		autosave.schedule();
		autosave.discard();
		expect(local.clear).toHaveBeenCalled();
	});
});
