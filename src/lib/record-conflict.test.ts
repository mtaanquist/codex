import { describe, it, expect, vi } from 'vitest';
import { RecordConflict } from './record-conflict.svelte';
import type { Autosave } from './autosave';
import type { RecordSaver } from './record-saver';
import type { NoteFields } from './record-fields';

// The editor as the flow sees it: what it shows, the saver's base, and the
// autosave calls the flow makes.
function editor(shown: NoteFields, base: NoteFields) {
	const state = { shown, base };
	const saver = {
		adopt: vi.fn((stored: NoteFields) => (state.base = stored)),
		keepMine: vi.fn(),
		base: () => state.base
	} as unknown as RecordSaver<NoteFields>;
	const autosave = {
		settle: vi.fn(async () => true),
		notSentReason: vi.fn(),
		discard: vi.fn(),
		hasUnsaved: vi.fn(() => false),
		schedule: vi.fn(),
		flush: vi.fn(async () => {})
	} as unknown as Autosave;
	const flow = new RecordConflict<NoteFields>(() => ({
		saver,
		autosave,
		shown: () => state.shown,
		show: (fields) => (state.shown = fields)
	}));
	return { state, saver, autosave, flow };
}

describe('RecordConflict', () => {
	it('puts back the text typed here after Load newer version', async () => {
		const { state, saver, autosave, flow } = editor(
			{ title: 'Ship log', bodyMd: 'Typed here.' },
			{ title: 'Ship log', bodyMd: 'Saved before.' }
		);
		flow.conflict = { title: 'Renamed log', bodyMd: 'Written elsewhere.' };

		await flow.loadNewer();
		expect(state.shown).toEqual({ title: 'Renamed log', bodyMd: 'Written elsewhere.' });
		expect(flow.kept?.mine).toEqual({ title: 'Ship log', bodyMd: 'Typed here.' });
		// The device copy keeps the writer's version meanwhile.
		expect(autosave.discard).toHaveBeenCalledWith(true);

		flow.conflict = null;
		flow.putBack();
		// The typed body comes back; the title, not changed here, keeps the
		// other window's rename.
		expect(state.shown).toEqual({ title: 'Renamed log', bodyMd: 'Typed here.' });
		expect(flow.kept).toBeNull();
		expect(saver.keepMine).toHaveBeenCalledWith();
		expect(autosave.flush).toHaveBeenCalled();
	});

	it('lets the device copy go once the writer closes the held version', async () => {
		const { autosave, flow } = editor(
			{ title: null, bodyMd: 'Typed here.' },
			{ title: null, bodyMd: 'Saved before.' }
		);
		flow.conflict = { title: null, bodyMd: 'Written elsewhere.' };
		await flow.loadNewer();
		flow.conflict = null;
		flow.dismiss();
		expect(flow.kept).toBeNull();
		expect(autosave.discard).toHaveBeenLastCalledWith();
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
