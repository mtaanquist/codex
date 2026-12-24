import { describe, expect, it, vi } from 'vitest';
import type { Autosave } from './autosave';
import { SceneConflictFlow } from './scene-conflict.svelte';
import type { SceneSaver } from './scene-saver';

// The editor as the flow sees it: what it shows, and what it had saved.
function editor(
	shown: { title: string; bodyMd: string },
	saved: { title: string; bodyMd: string }
) {
	const state = { shown, saved, paused: false, copies: ['c1'] };
	const saver = {
		adopt: vi.fn((bodyMd: string, title: string | null) => {
			state.saved = { bodyMd, title: title ?? '' };
			flow.report(null);
		}),
		keepMine: vi.fn((bodyMd?: string, title?: string | null) => {
			if (bodyMd !== undefined) state.saved = { bodyMd, title: title ?? '' };
			flow.report(null);
		}),
		holdCopies: vi.fn(),
		releaseHeld: vi.fn(),
		copies: () => state.copies
	} as unknown as SceneSaver;
	const autosave = {
		settle: vi.fn(async () => true),
		notSentReason: vi.fn(() => 'offline'),
		discard: vi.fn(),
		flush: vi.fn(async () => {})
	} as unknown as Autosave;
	const schedule = vi.fn();
	const flow = new SceneConflictFlow(() => ({
		saver,
		autosave,
		shown: () => ({
			...state.shown,
			bodyEdited: state.shown.bodyMd !== state.saved.bodyMd,
			titleEdited: state.shown.title !== state.saved.title
		}),
		show: (parts) => (state.shown = { ...state.shown, ...parts }),
		paused: () => state.paused,
		schedule
	}));
	return { state, saver, autosave, schedule, flow };
}

const saved = { title: 'Old', bodyMd: 'Old text.' };
const newer = { title: 'Renamed', bodyMd: 'Written elsewhere.' };

describe('SceneConflictFlow', () => {
	it('loads the newer version and puts back only what was changed here', async () => {
		const { state, saver, autosave, schedule, flow } = editor(
			{ title: 'Old', bodyMd: 'Typed here.' },
			saved
		);
		flow.report(newer);
		await flow.loadNewer();
		expect(state.shown).toEqual(newer);
		expect(flow.holding()).toBe('kept');
		expect(saver.holdCopies).toHaveBeenCalled();
		expect(autosave.discard).toHaveBeenCalled();

		await flow.putBack();
		expect(state.shown).toEqual({ title: 'Renamed', bodyMd: 'Typed here.' });
		expect(saver.keepMine).toHaveBeenCalledWith();
		expect(schedule).toHaveBeenCalled();
		expect(autosave.flush).toHaveBeenCalled();
		expect(flow.holding()).toBeNull();
	});

	it('keeps the held version through a second conflict, with parts changed since', async () => {
		const { state, flow } = editor({ title: 'Old', bodyMd: 'Typed here.' }, saved);
		flow.report(newer);
		await flow.loadNewer();
		state.shown = { title: 'My title', bodyMd: 'Typed later.' };
		state.copies = ['c2'];
		flow.report({ title: 'Third', bodyMd: 'Third text.' });
		await flow.loadNewer();
		expect(flow.kept).toMatchObject({ bodyMd: 'Typed here.', title: 'My title' });
		// Declining the second copy lets only its title go.
		flow.dropKept('c2');
		expect(flow.kept).toMatchObject({ bodyEdited: true, titleEdited: false });
		flow.dropKept('c1');
		expect(flow.kept).toBeNull();
	});

	it('Keep mine keeps the parts changed here and takes the rest', () => {
		const { state, saver, autosave, flow } = editor({ title: 'Mine', bodyMd: 'Old text.' }, saved);
		flow.report(newer);
		flow.keepMine();
		expect(state.shown).toEqual({ title: 'Mine', bodyMd: 'Written elsewhere.' });
		expect(saver.keepMine).toHaveBeenCalledWith('Written elsewhere.', 'Renamed');
		expect(autosave.flush).toHaveBeenCalled();
	});

	it('loads nothing while the edits cannot be sent, or were taken after all', async () => {
		const mine = { title: 'Old', bodyMd: 'Typed here.' };
		const { state, saver, autosave, flow } = editor(mine, saved);
		flow.report(newer);
		vi.mocked(autosave.settle).mockResolvedValueOnce(false);
		await flow.loadNewer();
		expect(flow.notSent).toBe('offline');
		expect(flow.conflict).toEqual(newer);
		// The next try lands them: no conflict is left.
		vi.mocked(autosave.settle).mockImplementationOnce(async () => {
			flow.report(null);
			return true;
		});
		await flow.loadNewer();
		expect(flow.notSent).toBe(false);
		expect(state.shown).toEqual(mine);
		expect(saver.adopt).not.toHaveBeenCalled();
	});

	it('does nothing while the page swaps the scene, also when that began meanwhile', async () => {
		const mine = { title: 'Old', bodyMd: 'Typed here.' };
		const { state, saver, autosave, flow } = editor(mine, saved);
		flow.report(newer);
		vi.mocked(autosave.settle).mockImplementationOnce(async () => (state.paused = true));
		await flow.loadNewer();
		flow.keepMine();
		expect(state.shown).toEqual(mine);
		expect(flow.conflict).toEqual(newer);
		expect(saver.keepMine).not.toHaveBeenCalled();
	});

	// #2706.
	it('never holds or keeps part of a scene that was merged or split', async () => {
		const { state, flow } = editor({ title: 'Old', bodyMd: 'Typed here.' }, saved);
		flow.report(newer);
		await flow.loadNewer();
		flow.report({ ...newer, bodyMd: 'Merged text.', partial: true });
		expect(flow.kept).toBeNull();
		flow.keepMine();
		expect(flow.conflict?.partial).toBe(true);
		await flow.loadNewer();
		expect(state.shown.bodyMd).toBe('Merged text.');
		expect(flow.holding()).toBeNull();
	});
});
