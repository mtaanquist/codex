import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileModule } from 'svelte/compiler';
import { RecordConflict } from './record-conflict.svelte';
import type { Autosave } from './autosave';
import type { RecordSaver } from './record-saver';
import type { NoteFields } from './record-fields';
import type { LocalCopy, LocalKeeper } from './local-copies';

// The editor as the flow sees it: what it shows, the saver's base, and the
// autosave calls the flow makes.
function editor(shown: NoteFields, base: NoteFields, Flow = RecordConflict) {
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
		drop: vi.fn(),
		kept: vi.fn(async () => true)
	} as unknown as LocalKeeper<NoteFields>;
	// The editor's own device copy.
	const local = { kept: vi.fn(async () => false) } as unknown as LocalKeeper<NoteFields>;
	const flow = new Flow<NoteFields>(() => ({
		saver,
		autosave,
		shown: () => state.shown,
		show: (fields) => (state.shown = fields),
		held,
		local
	}));
	const leave = (copy: LocalCopy<NoteFields>) => (left = copy);
	return { state, saver, autosave, flow, held, local, written, leave };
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
		await flow.putBack();
		// Words typed since loading went out first.
		expect(autosave.settle).toHaveBeenCalledTimes(2);
		// The typed body comes back; the title, not changed here, keeps the
		// other window's rename.
		expect(state.shown).toEqual({ title: 'Renamed log', bodyMd: 'Typed here.' });
		expect(flow.kept).toBeNull();
		expect(saver.keepMine).toHaveBeenCalledWith();
		expect(autosave.flush).toHaveBeenCalled();
		await vi.waitFor(() => expect(held.clear).toHaveBeenCalled());
	});

	// #2727 item 9.
	it('keeps the held copy while the put-back edits are neither saved nor on the device', async () => {
		const { autosave, flow, held, local } = editor(
			{ title: null, bodyMd: 'Typed here.' },
			{ title: null, bodyMd: 'Saved before.' }
		);
		flow.conflict = { title: null, bodyMd: 'Written elsewhere.' };
		await flow.loadNewer();
		flow.conflict = null;
		vi.mocked(autosave.hasUnsaved).mockReturnValue(true);
		await flow.putBack();
		await vi.waitFor(() => expect(local.kept).toHaveBeenCalled());
		await Promise.resolve();
		expect(held.clear).not.toHaveBeenCalled();
		// A later save landed: the server holds them now.
		flow.saved();
		expect(held.clear).toHaveBeenCalledTimes(1);
		flow.saved();
		expect(held.clear).toHaveBeenCalledTimes(1);
	});

	it('leaves a version held again before the put-back save is known alone', async () => {
		const { autosave, flow, held, local } = editor(
			{ title: null, bodyMd: 'Typed here.' },
			{ title: null, bodyMd: 'Saved before.' }
		);
		flow.conflict = { title: null, bodyMd: 'Written elsewhere.' };
		await flow.loadNewer();
		flow.conflict = null;
		let answer: (kept: boolean) => void = () => {};
		vi.mocked(autosave.hasUnsaved).mockReturnValue(true);
		vi.mocked(local.kept).mockImplementationOnce(() => new Promise((done) => (answer = done)));
		await flow.putBack();
		await vi.waitFor(() => expect(local.kept).toHaveBeenCalled());
		// Refused again, and the newer version loaded before the answer came.
		flow.conflict = { title: null, bodyMd: 'Newer still.' };
		await flow.loadNewer();
		expect(flow.kept).not.toBeNull();
		answer(true);
		await new Promise((done) => setTimeout(done));
		expect(held.clear).not.toHaveBeenCalled();
	});

	it('loads nothing when the held version could not be kept on the device', async () => {
		const { state, autosave, flow, held } = editor(
			{ title: null, bodyMd: 'Typed here.' },
			{ title: null, bodyMd: 'Saved before.' }
		);
		flow.conflict = { title: null, bodyMd: 'Written elsewhere.' };
		vi.mocked(held.kept).mockResolvedValueOnce(false);
		await flow.loadNewer();
		expect(state.shown.bodyMd).toBe('Typed here.');
		expect(flow.kept).toBeNull();
		expect(flow.notSent).toBe('retry');
		expect(autosave.discard).not.toHaveBeenCalled();
	});

	it('loads nothing when the writer typed while the held copy was written', async () => {
		const { state, autosave, flow, held } = editor(
			{ title: null, bodyMd: 'Typed here.' },
			{ title: null, bodyMd: 'Saved before.' }
		);
		flow.conflict = { title: null, bodyMd: 'Written elsewhere.' };
		vi.mocked(held.kept).mockImplementationOnce(async () => {
			state.shown = { title: null, bodyMd: 'Typed here. More.' };
			return true;
		});
		await flow.loadNewer();
		expect(state.shown.bodyMd).toBe('Typed here. More.');
		expect(flow.kept).toBeNull();
		expect(held.clear).toHaveBeenCalled();
		expect(autosave.discard).not.toHaveBeenCalled();
		// #2729 item 3: the click is not silent.
		expect(flow.notSent).toBe('retry');
	});

	it('asks for nothing again when the conflict settled while the held copy was written', async () => {
		const { flow, held } = editor(
			{ title: null, bodyMd: 'Typed here.' },
			{ title: null, bodyMd: 'Saved before.' }
		);
		flow.conflict = { title: null, bodyMd: 'Written elsewhere.' };
		vi.mocked(held.kept).mockImplementationOnce(async () => {
			flow.conflict = null;
			return true;
		});
		await flow.loadNewer();
		expect(flow.kept).toBeNull();
		expect(flow.notSent).toBe(false);
	});

	// #2729 item 2.
	it('lets the held copy go when the put-back save lands while the device copy is checked', async () => {
		const { autosave, flow, held, local } = editor(
			{ title: null, bodyMd: 'Typed here.' },
			{ title: null, bodyMd: 'Saved before.' }
		);
		flow.conflict = { title: null, bodyMd: 'Written elsewhere.' };
		await flow.loadNewer();
		flow.conflict = null;
		vi.mocked(autosave.hasUnsaved).mockReturnValue(true);
		vi.mocked(local.kept).mockImplementationOnce(async () => {
			flow.saved();
			return false;
		});
		await flow.putBack();
		await vi.waitFor(() => expect(held.clear).toHaveBeenCalledTimes(1));
		await new Promise((done) => setTimeout(done));
		expect(held.clear).toHaveBeenCalledTimes(1);
	});

	it('puts nothing back while words typed since Load newer version cannot be sent', async () => {
		const { state, saver, autosave, flow } = editor(
			{ title: null, bodyMd: 'Typed here.' },
			{ title: null, bodyMd: 'Saved before.' }
		);
		flow.conflict = { title: null, bodyMd: 'Written elsewhere.' };
		await flow.loadNewer();
		flow.conflict = null;
		state.shown = { title: null, bodyMd: 'Written elsewhere. Typed after.' };
		vi.mocked(autosave.settle).mockResolvedValueOnce(false);
		vi.mocked(autosave.notSentReason).mockReturnValueOnce('offline');
		await flow.putBack();
		expect(state.shown.bodyMd).toBe('Written elsewhere. Typed after.');
		expect(flow.kept?.mine.bodyMd).toBe('Typed here.');
		expect(flow.notSent).toBe('offline');
		expect(saver.keepMine).not.toHaveBeenCalled();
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

	it('leaves a held copy read after the editor went for the next open', async () => {
		const { state, flow, held, leave } = editor(
			{ title: null, bodyMd: 'Written elsewhere.' },
			{ title: null, bodyMd: 'Written elsewhere.' }
		);
		leave({
			data: { title: null, bodyMd: 'Typed here.' },
			base: { title: null, bodyMd: 'Saved before.' }
		} as LocalCopy<NoteFields>);
		(state as { shown: NoteFields | null }).shown = null;
		await flow.restoreHeld();
		expect(flow.kept).toBeNull();
		expect(held.writeNow).not.toHaveBeenCalled();
		expect(held.drop).not.toHaveBeenCalled();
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

	// Tests run the server build, where $state is a plain value; in the browser
	// a deep $state hands out proxies, which IndexedDB cannot clone.
	it('hands the saver and the device copy plain objects in the browser build', async () => {
		const source = fileURLToPath(new URL('./record-conflict.svelte.ts', import.meta.url));
		const { js } = compileModule(stripTypeScriptTypes(readFileSync(source, 'utf8')), {
			filename: source,
			generate: 'client'
		});
		const built = join(mkdtempSync(join(tmpdir(), 'record-conflict-')), 'client.js');
		writeFileSync(
			built,
			js.code
				.replace(
					"'./record-fields'",
					`'${fileURLToPath(new URL('./record-fields.ts', import.meta.url))}'`
				)
				.replace("'svelte/internal/client'", `'${import.meta.resolve('svelte/internal/client')}'`)
		);
		const client = (await import(/* @vite-ignore */ pathToFileURL(built).href)) as {
			RecordConflict: typeof RecordConflict;
		};
		const { saver, flow, written } = editor(
			{ title: null, bodyMd: 'Typed here.' },
			{ title: null, bodyMd: 'Saved before.' },
			client.RecordConflict
		);
		flow.conflict = { title: null, bodyMd: 'Written elsewhere.' };
		await flow.loadNewer();
		flow.conflict = { title: null, bodyMd: 'Written again.' };
		flow.keepMine();
		const handed = [
			...vi.mocked(saver.adopt).mock.calls,
			...vi.mocked(saver.keepMine).mock.calls,
			written,
			flow.heldCopy()
		];
		expect(handed).toHaveLength(4);
		expect(() => structuredClone(handed)).not.toThrow();
	});
});
