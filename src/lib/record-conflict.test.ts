import { describe, it, expect, vi } from 'vitest';
import { RecordConflict } from './record-conflict.svelte';
import type { Autosave } from './autosave';
import type { RecordSaver } from './record-saver';
import type { NoteFields } from './record-fields';
import type { LocalCopy, LocalKeeper } from './local-copies';

// The editor as the flow sees it: what it shows, the saver's base, and the
// autosave calls the flow makes.
function editor(shown: NoteFields, base: NoteFields) {
	const state = { shown, base };
	const saver = {
		adopt: vi.fn((stored: NoteFields) => (state.base = stored)),
		keepMine: vi.fn(),
		base: () => state.base,
		position: () => ({ baseHashes: [], order: { source: 'me', seq: 1 } })
	} as unknown as RecordSaver<NoteFields>;
	const autosave = {
		settle: vi.fn(async () => true),
		notSentReason: vi.fn(),
		discard: vi.fn(),
		hasUnsaved: vi.fn(() => false),
		schedule: vi.fn(),
		flush: vi.fn(async () => {})
	} as unknown as Autosave;
	// The held version's device copy: what its snapshot gave at each write.
	const written: unknown[] = [];
	let left: LocalCopy<NoteFields> | null = null;
	const held = {
		writeNow: vi.fn(() => written.push(flow.heldCopy())),
		clear: vi.fn(),
		read: vi.fn(async () => left),
		drop: vi.fn()
	} as unknown as LocalKeeper<NoteFields>;
	const flow = new RecordConflict<NoteFields>(() => ({
		saver,
		autosave,
		shown: () => state.shown,
		show: (fields) => (state.shown = fields),
		held
	}));
	const leave = (copy: LocalCopy<NoteFields>) => (left = copy);
	return { state, saver, autosave, flow, held, written, leave };
}

describe('RecordConflict', () => {
	it('puts back the text typed here after Load newer version', async () => {
		const { state, saver, autosave, flow, held, written } = editor(
			{ title: 'Ship log', bodyMd: 'Typed here.' },
			{ title: 'Ship log', bodyMd: 'Saved before.' }
		);
		flow.conflict = { title: 'Renamed log', bodyMd: 'Written elsewhere.' };

		await flow.loadNewer();
		expect(state.shown).toEqual({ title: 'Renamed log', bodyMd: 'Written elsewhere.' });
		expect(flow.kept?.mine).toEqual({ title: 'Ship log', bodyMd: 'Typed here.' });
		// Its own device copy keeps the writer's version meanwhile, apart from
		// the editor's, which edits typed now write.
		expect(written).toMatchObject([{ data: { bodyMd: 'Typed here.' } }]);
		expect(autosave.discard).toHaveBeenCalled();

		flow.conflict = null;
		flow.putBack();
		// The typed body comes back; the title, not changed here, keeps the
		// other window's rename.
		expect(state.shown).toEqual({ title: 'Renamed log', bodyMd: 'Typed here.' });
		expect(flow.kept).toBeNull();
		expect(saver.keepMine).toHaveBeenCalledWith();
		expect(autosave.flush).toHaveBeenCalled();
		await Promise.resolve();
		expect(held.clear).toHaveBeenCalled();
	});

	it('lets the device copy go once the writer closes the held version', async () => {
		const { flow, held } = editor(
			{ title: null, bodyMd: 'Typed here.' },
			{ title: null, bodyMd: 'Saved before.' }
		);
		flow.conflict = { title: null, bodyMd: 'Written elsewhere.' };
		await flow.loadNewer();
		flow.conflict = null;
		flow.dismiss();
		expect(flow.kept).toBeNull();
		expect(held.clear).toHaveBeenCalled();
	});

	it('holds again a held version a closed page left on the device', async () => {
		const { flow, held, written, leave } = editor(
			{ title: null, bodyMd: 'Written elsewhere.' },
			{ title: null, bodyMd: 'Written elsewhere.' }
		);
		const copy = {
			data: { title: null, bodyMd: 'Typed here.' },
			base: { title: null, bodyMd: 'Saved before.' }
		} as LocalCopy<NoteFields>;
		leave(copy);
		await flow.restoreHeld();
		expect(flow.kept).toEqual({ mine: copy.data, base: copy.base });
		// This page keeps it now.
		expect(written).toHaveLength(1);
		expect(held.drop).toHaveBeenCalledWith(copy);
	});

	it('loads nothing when the edits typed since could not be sent', async () => {
		const { state, autosave, flow } = editor(
			{ title: null, bodyMd: 'Typed here.' },
			{ title: null, bodyMd: 'Saved before.' }
		);
		vi.mocked(autosave.settle).mockResolvedValue(false);
		vi.mocked(autosave.notSentReason).mockReturnValue('offline');
		flow.conflict = { title: null, bodyMd: 'Written elsewhere.' };

		await flow.loadNewer();
		expect(state.shown.bodyMd).toBe('Typed here.');
		expect(flow.notSent).toBe('offline');
		expect(flow.kept).toBeNull();
	});
});
