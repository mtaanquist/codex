import { describe, it, expect, vi, afterEach } from 'vitest';
import {
	createAutosave,
	RetryConflictError,
	SAVE_TIMEOUT_MS,
	UnretryableSaveError
} from './autosave';
import { createRecordSaver, restoreLocalCopy } from './record-saver';
import { localCopyKeeper, type LocalStore } from './local-copies';
import { noteFields, noteFieldsText, type NoteFields } from './record-fields';
import { textHash } from './text-hash';

type Sent = {
	title: string;
	bodyMd: string;
	baseHashes: string[];
	overwrite?: boolean;
	order: { source: string; seq: number };
};

// landed: the item's fields as they are now when the check whether a device
// copy's save landed (a GET) answers that it did.
function mockFetch(responders: (() => Response)[], landed?: NoteFields) {
	const sent: Sent[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (_url: string, init: RequestInit) => {
			if (init.method === undefined)
				return Response.json(landed ? { landed: true, fields: landed } : { landed: false });
			sent.push(JSON.parse(String(init.body)));
			const next = responders.shift();
			if (!next) throw new Error('no response queued');
			return next();
		})
	);
	return sent;
}

const ok = () => new Response('{}', { status: 200 });
const changed = (stored: NoteFields) => () =>
	new Response(JSON.stringify({ conflict: true, ...stored }), { status: 409 });
const hashOf = (fields: NoteFields) => textHash(noteFieldsText(fields));

afterEach(() => {
	vi.unstubAllGlobals();
});

function noteSaver(onConflict: (stored: NoteFields | null) => void = () => {}) {
	return createRecordSaver<NoteFields>({
		url: '/api/notes/n',
		initial: noteFields('Plan', 'Old.'),
		text: noteFieldsText,
		onConflict
	});
}

const save = (title: string, bodyMd: string) => ({
	keepalive: false,
	fields: noteFields(title, bodyMd),
	body: { title, bodyMd }
});

describe('createRecordSaver', () => {
	it('sends the fingerprint of the fields it last saved', async () => {
		const sent = mockFetch([ok, ok]);
		const saver = noteSaver();
		await saver.save(save('Plan ', 'New.'));
		await saver.save(save('Plan', 'Newer.'));
		expect(sent[0]).toMatchObject({ title: 'Plan ', bodyMd: 'New.' });
		expect(sent[0].baseHashes).toEqual([hashOf(noteFields('Plan', 'Old.'))]);
		expect(sent[1].baseHashes).toEqual([hashOf(noteFields('Plan', 'New.'))]);
		expect(saver.saved()).toEqual(noteFields('Plan', 'Newer.'));
	});

	it('numbers its saves, so the server can drop an older one that arrives late', async () => {
		const sent = mockFetch([ok, ok]);
		const saver = noteSaver();
		await saver.save(save('Plan', 'New.'));
		await saver.save(save('Plan', 'Newer.'));
		expect(sent.map((s) => s.order.seq)).toEqual([1, 2]);
		expect(sent[0].order.source).toBe(sent[1].order.source);
		// Another editor of the same note is another copy.
		const other = mockFetch([ok]);
		await noteSaver().save(save('Plan', 'Elsewhere.'));
		expect(other[0].order.source).not.toBe(sent[0].order.source);
	});

	it('does not build on a save the server dropped as older than one it holds', async () => {
		const superseded = () => new Response('{"superseded":true}', { status: 200 });
		const sent = mockFetch([superseded, ok]);
		const saver = noteSaver();
		await saver.save(save('Plan', 'New.'));
		expect(saver.saved()).toEqual(noteFields('Plan', 'Old.'));
		await saver.save(save('Plan', 'Newer.'));
		expect(sent[1].baseHashes).toEqual([hashOf(noteFields('Plan', 'Old.'))]);
	});

	it('reports the stored fields on a conflict and does not retry', async () => {
		const stored = noteFields('Plan', 'From the desktop.');
		mockFetch([changed(stored)]);
		const onConflict = vi.fn();
		const saver = noteSaver(onConflict);
		await expect(saver.save(save('Plan', 'Typed here.'))).rejects.toBeInstanceOf(
			UnretryableSaveError
		);
		expect(onConflict).toHaveBeenCalledWith(stored);
	});

	it('retries a refusal that does not say what is stored', async () => {
		mockFetch([() => new Response('<html>proxy error</html>', { status: 409 })]);
		const onConflict = vi.fn();
		const saver = noteSaver(onConflict);
		const err = await saver.save(save('Plan', 'Typed here.')).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).toBeInstanceOf(RetryConflictError);
		expect(onConflict).not.toHaveBeenCalled();
	});

	it('keeps the typed text in the editor until the writer chooses', async () => {
		// The editor's own state is what the autosave reads; a refused save
		// leaves it dirty and untouched.
		mockFetch([changed(noteFields('Plan', 'From the desktop.'))]);
		const text = 'Typed here.';
		let conflict: NoteFields | null = null;
		const saver = noteSaver((stored) => (conflict = stored));
		const autosave = createAutosave({
			debounceMs: 0,
			save: ({ keepalive }) =>
				saver.save({ keepalive, fields: noteFields('Plan', text), body: { bodyMd: text } })
		});
		autosave.schedule();
		await autosave.flush();
		expect(conflict).not.toBeNull();
		expect(text).toBe('Typed here.');
		expect(autosave.isDirty()).toBe(true);
		// Keep mine: the next save builds on the stored version and overwrites it.
		const sent = mockFetch([ok]);
		saver.keepMine(conflict!);
		expect(conflict).toBeNull();
		await autosave.flush();
		expect(sent[0]).toMatchObject({ bodyMd: 'Typed here.', overwrite: true });
		expect(sent[0].baseHashes).toEqual([hashOf(noteFields('Plan', 'From the desktop.'))]);
		expect(autosave.isDirty()).toBe(false);
	});

	it('builds on the stored fields once the writer loads them', async () => {
		const stored = noteFields('Plan', 'From the desktop.');
		mockFetch([changed(stored)]);
		const saver = noteSaver();
		await expect(saver.save(save('Plan', 'Typed here.'))).rejects.toThrow();
		saver.adopt(stored);
		const sent = mockFetch([ok]);
		await saver.save(save('Plan', 'From the desktop, and more.'));
		expect(sent[0].baseHashes).toEqual([hashOf(stored)]);
		expect(sent[0].overwrite).toBeUndefined();
	});

	it('ignores a refusal for a save sent before the writer settled the conflict', async () => {
		const stored = noteFields('Plan', 'From the desktop.');
		const onConflict = vi.fn();
		const saver = noteSaver(onConflict);
		let answer!: (response: Response) => void;
		vi.stubGlobal(
			'fetch',
			vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)))
		);
		const pending = saver.save(save('Plan', 'Typed here.'));
		saver.adopt(stored);
		answer(changed(stored)());
		await expect(pending).rejects.toThrow();
		expect(onConflict).toHaveBeenCalledTimes(1);
		expect(onConflict).toHaveBeenCalledWith(null);
	});

	it("builds on a change the server made by this editor's hand, only from a version it saved", async () => {
		const saver = noteSaver();
		const accepted = noteFields('Plan', 'Old. Added.');
		// Made over a version this editor never saw: not taken.
		saver.rebase(noteFields('Plan', 'Elsewhere.'), noteFields('Plan', 'Elsewhere. Added.'));
		saver.rebase(noteFields('Plan', 'Old.'), accepted);
		const sent = mockFetch([ok]);
		await saver.save(save('Plan', 'Old. Added. Typed.'));
		expect(sent[0].baseHashes).toEqual([hashOf(accepted)]);
		expect(saver.saved()).toEqual(noteFields('Plan', 'Old. Added. Typed.'));
	});

	it('does not let a save answered after the change move the base back', async () => {
		const saver = noteSaver();
		let answer!: (response: Response) => void;
		vi.stubGlobal(
			'fetch',
			vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)))
		);
		const pending = saver.save(save('Plan', 'Old. Typed.'));
		const accepted = noteFields('Plan', 'Old. Typed. Added.');
		saver.rebase(noteFields('Plan', 'Old. Typed.'), accepted);
		answer(ok());
		await pending;
		const sent = mockFetch([ok]);
		await saver.save(save('Plan', 'More.'));
		expect(sent[0].baseHashes).toEqual([hashOf(accepted)]);
	});

	it('settles a refusal caused by an accept that reached the server first', async () => {
		// A save leaves with the typing while the accept, made on the text
		// saved before it, lands first: the server refuses the save.
		const accepted = noteFields('Plan', 'Old. Added.');
		mockFetch([changed(accepted)]);
		let conflict: NoteFields | null = null;
		const saver = noteSaver((stored) => (conflict = stored));
		await saver.save(save('Plan', 'Old. Typed.')).catch(() => {});
		expect(conflict).toEqual(accepted);
		saver.rebase(noteFields('Plan', 'Old.'), accepted);
		expect(conflict).toBeNull();
		const sent = mockFetch([ok]);
		await saver.save(save('Plan', 'Old. Typed. Added.'));
		expect(sent[0].baseHashes).toEqual([hashOf(accepted)]);
		expect(sent[0].overwrite).toBeUndefined();
	});

	it('sends the refused save again once an accept that got ahead of it is taken', async () => {
		// The entry editor's accept: rebase on the accepted version, then
		// schedule the waiting save again (EntityEditor acceptSuggestion).
		const accepted = noteFields('Plan', 'Old. Added.');
		mockFetch([changed(accepted)]);
		let conflict: NoteFields | null = null;
		const saver = noteSaver((stored) => (conflict = stored));
		let text = 'Old. Typed.';
		const autosave = createAutosave({
			debounceMs: 100,
			held: () => conflict !== null,
			save: ({ keepalive }) =>
				saver.save({ keepalive, fields: noteFields('Plan', text), body: { bodyMd: text } })
		});
		autosave.schedule();
		await autosave.flush();
		expect(conflict).toEqual(accepted);
		const sent = mockFetch([ok]);
		text = 'Old. Typed. Added.';
		saver.rebase(noteFields('Plan', 'Old.'), accepted);
		expect(conflict).toBeNull();
		if (autosave.isDirty()) autosave.schedule();
		await autosave.flush();
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ bodyMd: 'Old. Typed. Added.' });
		expect(sent[0].baseHashes).toEqual([hashOf(accepted)]);
		expect(autosave.isDirty()).toBe(false);
	});

	it('keeps a real conflict showing across an accept', async () => {
		// The refusal reports a version other than the accepted one: a change
		// made elsewhere, which the writer still has to settle.
		const elsewhere = noteFields('Renamed', 'Old. Added.');
		mockFetch([changed(elsewhere)]);
		let conflict: NoteFields | null = null;
		const saver = noteSaver((stored) => (conflict = stored));
		await saver.save(save('Plan', 'Old. Typed.')).catch(() => {});
		saver.rebase(noteFields('Plan', 'Old.'), noteFields('Plan', 'Old. Added.'));
		expect(conflict).toEqual(elsewhere);
	});

	it('settles the conflict when an edit sent while it showed is taken', async () => {
		// The writer undid the change that clashed; Load newer version sends
		// the edits first, and they land.
		mockFetch([changed(noteFields('Plan', 'Old.')), ok]);
		const seen: (NoteFields | null)[] = [];
		const saver = noteSaver((stored) => seen.push(stored));
		await expect(saver.save(save('Plan 2', 'Old. Mine.'))).rejects.toThrow();
		await saver.save(save('Plan', 'Old. Mine.'));
		expect(seen).toEqual([noteFields('Plan', 'Old.'), null]);
		expect(saver.saved()).toEqual(noteFields('Plan', 'Old. Mine.'));
	});

	it('tells edits made here against what was saved when the conflict came in', async () => {
		const sent = mockFetch([changed(noteFields('Plan', 'Elsewhere.'))]);
		const saver = noteSaver();
		await expect(saver.save(save('Plan', 'Old. Mine.'))).rejects.toThrow();
		expect(sent).toHaveLength(1);
		// The base moved by this editor's own hand (an accept) without settling
		// the conflict: edits are still told against the version from before.
		saver.rebase(noteFields('Plan', 'Old.'), noteFields('Plan', 'Old. Accepted.'));
		expect(saver.saved()).toEqual(noteFields('Plan', 'Old. Accepted.'));
		expect(saver.base()).toEqual(noteFields('Plan', 'Old.'));
		saver.keepMine(noteFields('Plan', 'Elsewhere.'));
		expect(saver.base()).toEqual(noteFields('Plan', 'Elsewhere.'));
	});

	it('gives up on a save with no answer, so a page waiting on it is not held', async () => {
		vi.useFakeTimers();
		try {
			const signals: (AbortSignal | undefined)[] = [];
			vi.stubGlobal(
				'fetch',
				vi.fn(
					(_url: string, init: RequestInit) =>
						new Promise((_resolve, reject) => {
							signals.push(init.signal ?? undefined);
							init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
						})
				)
			);
			const saver = noteSaver();
			const autosave = createAutosave({
				debounceMs: 10,
				save: ({ keepalive }) => saver.save({ ...save('Plan', 'Typed.'), keepalive })
			});
			autosave.schedule();
			let settled: boolean | null = null;
			void autosave.settle().then((delivered) => (settled = delivered));
			await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS + 1000);
			expect(settled).toBe(false);
			expect(autosave.notSentReason()).toBe('offline');
			// The close-tab save outlives the page, so it is never cut off.
			const sentBefore = signals.length;
			void saver.save({ ...save('Plan', 'Typed.'), keepalive: true }).catch(() => {});
			expect(signals).toHaveLength(sentBefore + 1);
			expect(signals.at(-1)).toBeUndefined();
			void autosave.teardown();
		} finally {
			vi.useRealTimers();
		}
	});

	it('tries again when an accept moved the base while the refused save was out', async () => {
		const onConflict = vi.fn();
		const saver = noteSaver(onConflict);
		let answer!: (response: Response) => void;
		vi.stubGlobal(
			'fetch',
			vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)))
		);
		const pending = saver.save(save('Plan', 'Old. Typed.')).catch((e: unknown) => e);
		const accepted = noteFields('Plan', 'Old. Added.');
		saver.rebase(noteFields('Plan', 'Old.'), accepted);
		onConflict.mockClear();
		answer(changed(accepted)());
		const err = await pending;
		expect(err).toBeInstanceOf(Error);
		expect(err).toBeInstanceOf(RetryConflictError);
		expect(onConflict).not.toHaveBeenCalled();
	});

	it('still sends the latest typed text when the editor is left with a conflict showing', async () => {
		// The server keeps each refused version in History, so the teardown
		// save must carry what the writer typed last.
		const stored = noteFields('Plan', 'From the desktop.');
		const sent = mockFetch([changed(stored), changed(stored)]);
		let text = 'Typed here.';
		const saver = noteSaver();
		const autosave = createAutosave({
			debounceMs: 1000,
			save: ({ keepalive }) =>
				saver.save({ keepalive, fields: noteFields('Plan', text), body: { bodyMd: text } })
		});
		autosave.schedule();
		await autosave.flush();
		text = 'Typed here, and more.';
		autosave.schedule();
		await autosave.teardown();
		expect(sent.map((body) => body.bodyMd)).toEqual(['Typed here.', 'Typed here, and more.']);
	});

	it('drops the waiting edit once the editor shows the stored version', async () => {
		const sent = mockFetch([]);
		const autosave = createAutosave({ debounceMs: 1000, save: async () => void fetch('/x') });
		autosave.schedule();
		autosave.discard();
		await autosave.flush();
		expect(autosave.isDirty()).toBe(false);
		expect(sent).toEqual([]);
	});
});

describe('restoreLocalCopy', () => {
	// A note editor over plain fields, with the copy a page left behind.
	function editorWith(
		copy: NoteFields,
		baseHashes: string[],
		// The fields the copy's editor had saved, and what this editor shows now.
		opts: { base?: NoteFields; shown?: NoteFields } = {}
	) {
		let shown = opts.shown ?? noteFields('Plan', 'Old.');
		const rows = new Map<string, unknown>();
		const store: LocalStore = {
			getAll: async () => [...rows.values()],
			put: async (row) => void rows.set(row.source, row),
			delete: async (_a, _t, source) => void rows.delete(source)
		};
		rows.set('leftBehind', {
			account: 'u',
			target: 'note:n',
			source: 'leftBehind',
			data: copy,
			base: opts.base,
			baseHashes,
			order: { source: 'leftBehind', seq: 7 },
			savedAt: 0
		});
		const saver = noteSaver();
		const local = localCopyKeeper<NoteFields>({
			account: 'u',
			target: 'note:n',
			store,
			snapshot: () => ({ data: shown, ...saver.position() })
		});
		const autosave = createAutosave({
			debounceMs: 10,
			local,
			save: () => saver.save({ keepalive: false, fields: shown, body: shown })
		});
		const restore = () =>
			restoreLocalCopy({
				local,
				saver,
				autosave,
				text: noteFieldsText,
				shown: () => shown,
				show: (fields) => (shown = fields)
			});
		return {
			rows,
			restore,
			shown: () => shown,
			show: (fields: NoteFields) => (shown = fields),
			autosave
		};
	}

	it('saves the copy on what it was built on, under its own save numbers', async () => {
		const sent = mockFetch([ok]);
		const copy = noteFields('Plan', 'Typed offline.');
		const editor = editorWith(copy, [hashOf(noteFields('Plan', 'Old.'))]);
		await editor.restore();
		expect(editor.shown()).toEqual(copy);
		await vi.waitFor(() => expect(sent).toHaveLength(1));
		expect(sent[0]).toMatchObject({
			bodyMd: 'Typed offline.',
			baseHashes: [hashOf(noteFields('Plan', 'Old.'))],
			order: { seq: 1 }
		});
		expect(sent[0].order.source).not.toBe('leftBehind');
		await vi.waitFor(() => expect(editor.rows.size).toBe(0));
	});

	it('keeps the copy when the server refuses it as changed elsewhere', async () => {
		const sent = mockFetch([changed(noteFields('Plan', 'Old.'))]);
		const editor = editorWith(noteFields('Plan', 'Typed offline.'), [
			hashOf(noteFields('Plan', 'Older.'))
		]);
		await editor.restore();
		await vi.waitFor(() => expect(sent).toHaveLength(1));
		expect(sent[0].baseHashes).toEqual([hashOf(noteFields('Plan', 'Older.'))]);
		// A note's refused edit may be pruned on the server, so the device keeps
		// the text too until the writer chooses.
		await vi.waitFor(() => expect(editor.shown()).toEqual(noteFields('Plan', 'Typed offline.')));
		expect(editor.rows.size).toBe(1);
	});

	it('puts the copy back at once, and sends it once typed on even if a save of it landed', async () => {
		let answer!: (landed: boolean) => void;
		const asked = new Promise<boolean>((resolve) => (answer = resolve));
		const sent: Sent[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (_url: string, init: RequestInit) => {
				if (init.method === undefined) return Response.json({ landed: await asked });
				sent.push(JSON.parse(String(init.body)));
				return ok();
			})
		);
		const copy = noteFields('Plan', 'Typed offline.');
		const editor = editorWith(copy, [hashOf(noteFields('Plan', 'Old.'))], {
			shown: noteFields('Plan', 'Newer elsewhere.')
		});
		const restoring = editor.restore();
		await vi.waitFor(() => expect(editor.shown()).toEqual(copy));
		// Its save waits for the answer.
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(sent).toEqual([]);
		editor.show(noteFields('Plan', 'Typed offline, and on.'));
		editor.autosave.schedule();
		answer(true);
		await restoring;
		expect(editor.shown()).toEqual(noteFields('Plan', 'Typed offline, and on.'));
		await vi.waitFor(() => expect(sent.at(-1)?.bodyMd).toBe('Typed offline, and on.'));
		// Built on the copy the server holds, not refused against the writer's own text.
		expect(sent[0].baseHashes).toEqual([hashOf(copy)]);
		// Done before the next test stubs fetch.
		await editor.autosave.settle();
	});

	it('takes back the fields the server holds now once a save of the copy landed, though the page read older ones', async () => {
		// The page loaded before that save committed; newer fields were saved since.
		const sent = mockFetch([], noteFields('Plan', 'Newer elsewhere.'));
		const editor = editorWith(
			noteFields('Plan', 'Typed offline.'),
			[hashOf(noteFields('Plan', 'Old.'))],
			{ shown: noteFields('Plan', 'Old.') }
		);
		await editor.restore();
		expect(editor.shown()).toEqual(noteFields('Plan', 'Newer elsewhere.'));
		await vi.waitFor(() => expect(editor.rows.size).toBe(0));
		await editor.autosave.settle();
		// At most the quiet retry of the fields now shown, on their own base.
		expect(sent.every((body) => body.bodyMd === 'Newer elsewhere.')).toBe(true);
		expect(
			sent.every((body) => body.baseHashes[0] === hashOf(noteFields('Plan', 'Newer elsewhere.')))
		).toBe(true);
	});

	it('takes nothing back once the fields changed after the put-back without an edit', async () => {
		let answer!: () => void;
		const asked = new Promise<void>((resolve) => (answer = resolve));
		vi.stubGlobal(
			'fetch',
			vi.fn(async (_url: string, init: RequestInit) => {
				if (init.method !== undefined) return ok();
				await asked;
				return Response.json({ landed: true, fields: noteFields('Plan', 'Newer elsewhere.') });
			})
		);
		const editor = editorWith(
			noteFields('Plan', 'Typed offline.'),
			[hashOf(noteFields('Plan', 'Old.'))],
			{
				shown: noteFields('Plan', 'Old.')
			}
		);
		const restoring = editor.restore();
		await vi.waitFor(() => expect(editor.shown()).toEqual(noteFields('Plan', 'Typed offline.')));
		// An accepted suggestion: shown, not typed.
		editor.show(noteFields('Plan', 'Typed offline, improved.'));
		answer();
		await restoring;
		expect(editor.shown()).toEqual(noteFields('Plan', 'Typed offline, improved.'));
		await editor.autosave.settle();
	});

	it('puts back only the fields the copy changed, keeping a rename made elsewhere', async () => {
		const sent = mockFetch([ok]);
		const base = noteFields('Plan', 'Old.');
		const editor = editorWith(noteFields('Plan', 'Typed offline.'), [hashOf(base)], {
			base,
			shown: noteFields('Renamed', 'Old.')
		});
		await editor.restore();
		expect(editor.shown()).toEqual(noteFields('Renamed', 'Typed offline.'));
		await vi.waitFor(() => expect(sent).toHaveLength(1));
		expect(sent[0]).toMatchObject({ title: 'Renamed', bodyMd: 'Typed offline.' });
	});

	it('drops a copy that changed nothing, though the server moved on', async () => {
		const sent = mockFetch([]);
		const base = noteFields('Plan', 'Old.');
		const editor = editorWith(base, [hashOf(base)], {
			base,
			shown: noteFields('Renamed', 'Newer.')
		});
		await editor.restore();
		await vi.waitFor(() => expect(editor.rows.size).toBe(0));
		expect(editor.shown()).toEqual(noteFields('Renamed', 'Newer.'));
		expect(sent).toHaveLength(0);
	});

	it('puts the copy back whole where the server holds a save it typed back over', async () => {
		const sent = mockFetch([ok]);
		const base = noteFields('Plan', 'Old.');
		const typedOver = noteFields('Plan', 'Typed over.');
		const editor = editorWith(base, [hashOf(base), hashOf(typedOver)], {
			base,
			shown: typedOver
		});
		await editor.restore();
		expect(editor.shown()).toEqual(base);
		await vi.waitFor(() => expect(sent).toHaveLength(1));
	});

	it('leaves the copy for the next open once the writer typed here, even if saved', async () => {
		const sent = mockFetch([ok]);
		const editor = editorWith(noteFields('Plan', 'Typed offline.'), [
			hashOf(noteFields('Plan', 'Old.'))
		]);
		editor.autosave.schedule();
		await editor.autosave.flush();
		expect(editor.autosave.hasUnsaved()).toBe(false);
		await editor.restore();
		expect(editor.shown()).toEqual(noteFields('Plan', 'Old.'));
		expect(editor.rows.has('leftBehind')).toBe(true);
		expect(sent).toHaveLength(1);
	});

	it('drops a copy the server already holds, sending nothing', async () => {
		const sent = mockFetch([]);
		const editor = editorWith(noteFields('Plan', 'Old.'), [hashOf(noteFields('Plan', 'Old.'))]);
		await editor.restore();
		await vi.waitFor(() => expect(editor.rows.size).toBe(0));
		expect(sent).toHaveLength(0);
	});
});
