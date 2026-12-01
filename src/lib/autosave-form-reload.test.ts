import { describe, it, expect, vi, beforeEach } from 'vitest';

// reloadKeepingTyped puts back typed text a reload of the page data wrote
// over (#1896), and only text a save has landed is left to the reload
// (#1907). The module tracks typing from a document-level input listener, so
// the browser globals it needs are stubbed before it loads.

vi.mock('$app/env', () => ({ browser: true }));
vi.mock('$app/navigation', () => ({
	goto: vi.fn(async () => {}),
	refreshAll: vi.fn(async () => {})
}));
vi.mock('$app/forms', () => ({ applyAction: async () => {} }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/') } }));
vi.mock('#lib/enhance', () => ({ focusIsBeingRestored: () => false }));

const listeners = vi.hoisted(() => [] as ((event: { target: unknown }) => void)[]);
const doc = vi.hoisted(() => {
	const doc = {
		activeElement: null as unknown,
		addEventListener: (type: string, listener: (event: { target: unknown }) => void) => {
			if (type === 'input') listeners.push(listener);
		}
	};
	(globalThis as Record<string, unknown>).document = doc;
	class Field {
		value = '';
		selectionStart: number | null = 0;
		selectionEnd: number | null = 0;
		isConnected = true;
		form: unknown = null;
		setSelectionRange(start: number, end: number) {
			this.selectionStart = start;
			this.selectionEnd = end;
		}
	}
	(globalThis as Record<string, unknown>).HTMLInputElement = class extends Field {
		type = 'text';
	};
	(globalThis as Record<string, unknown>).HTMLTextAreaElement = class extends Field {};
	(globalThis as Record<string, unknown>).window = { location: { href: 'http://localhost/' } };
	return doc;
});

const { autosaveSubmit, reloadKeepingTyped } = await import('./autosave-form');

type FakeField = HTMLTextAreaElement & { isConnected: boolean };

function fakeForm() {
	return {
		isConnected: true,
		querySelectorAll: () => [],
		querySelector: () => null,
		addEventListener: vi.fn(),
		removeEventListener: vi.fn()
	} as unknown as HTMLFormElement;
}

function field(form: HTMLFormElement | null, stored: string): FakeField {
	const el = new (globalThis.HTMLTextAreaElement as unknown as new () => FakeField)();
	el.value = stored;
	(el as unknown as { form: unknown }).form = form;
	return el;
}

// The writer types: the value changes and an input event fires.
function type(el: FakeField, text: string) {
	el.value = text;
	el.selectionStart = el.selectionEnd = text.length;
	for (const listener of listeners) listener({ target: el });
}

// A reload that writes the stored values back, as Svelte's first reload does.
function reloadWriting(values: Map<FakeField, string>) {
	return async () => {
		for (const [el, stored] of values) el.value = stored;
	};
}

type Callback = (opts: unknown) => Promise<void>;
// Starts a save as enhance does; null when autosaveSubmit held it.
function send(form: HTMLFormElement): Callback | null {
	let cancelled = false;
	const callback = (autosaveSubmit as unknown as (input: unknown) => Callback)({
		formElement: form,
		formData: new FormData(),
		cancel: () => (cancelled = true)
	});
	return cancelled ? null : callback;
}
const noUpdate = vi.fn(async () => {});

beforeEach(() => {
	doc.activeElement = null;
});

describe('reloadKeepingTyped', () => {
	it('puts back unsaved text a reload wrote over, with the caret', async () => {
		const el = field(fakeForm(), 'old');
		type(el, 'new text');
		el.selectionStart = el.selectionEnd = 0;
		doc.activeElement = el;
		await reloadKeepingTyped(reloadWriting(new Map([[el, 'old']])));
		expect(el.value).toBe('new text');
		expect(el.selectionStart).toBe('new text'.length);
	});

	it('leaves a box the page cleared before the reload clear', async () => {
		const el = field(null, '');
		type(el, 'a filter');
		el.value = '';
		await reloadKeepingTyped(reloadWriting(new Map([[el, '']])));
		expect(el.value).toBe('');
	});

	it('forgets a field that is gone from the page', async () => {
		const el = field(fakeForm(), 'old');
		type(el, 'new');
		el.isConnected = false;
		await reloadKeepingTyped(reloadWriting(new Map([[el, 'old']])));
		expect(el.value).toBe('old');
		el.isConnected = true;
		await reloadKeepingTyped(reloadWriting(new Map([[el, 'old']])));
		expect(el.value).toBe('old');
	});

	it('leaves text a landed save sent to the reload', async () => {
		const form = fakeForm();
		const el = field(form, 'old');
		type(el, 'sent text');
		const landed = send(form)!;
		await landed({ result: { type: 'success' }, update: noUpdate });
		await reloadKeepingTyped(reloadWriting(new Map([[el, 'sent text, as stored']])));
		expect(el.value).toBe('sent text, as stored');
	});

	it('puts back text typed after the save that landed', async () => {
		const form = fakeForm();
		const el = field(form, 'old');
		type(el, 'sent');
		const landed = send(form)!;
		type(el, 'sent, then more');
		await landed({ result: { type: 'success' }, update: reloadWriting(new Map([[el, 'sent']])) });
		expect(el.value).toBe('sent, then more');
		await reloadKeepingTyped(reloadWriting(new Map([[el, 'sent']])));
		expect(el.value).toBe('sent, then more');
	});

	it('keeps text a validation failure did not store', async () => {
		const form = fakeForm();
		const el = field(form, 'old');
		type(el, 'too long');
		const refused = send(form)!;
		await refused({ result: { type: 'failure' }, update: reloadWriting(new Map([[el, 'old']])) });
		expect(el.value).toBe('too long');
		await reloadKeepingTyped(reloadWriting(new Map([[el, 'old']])));
		expect(el.value).toBe('too long');
	});

	// #1907: a failed save does not reload, so the next reload (another form's
	// save) would write the old value back, and a retry would then save it.
	it('puts back text whose save failed when another form reloads', async () => {
		const failing = fakeForm();
		const other = fakeForm();
		const a = field(failing, 'old A');
		const b = field(other, 'old B');
		type(a, 'new A');
		const failed = send(failing)!;
		await failed({ result: { type: 'error' }, update: noUpdate });
		type(b, 'new B');
		const saved = send(other)!;
		await saved({
			result: { type: 'success' },
			update: reloadWriting(
				new Map([
					[a, 'old A'],
					[b, 'new B']
				])
			)
		});
		expect(a.value).toBe('new A');
		expect(b.value).toBe('new B');
	});

	// #1928: a save asked for while another is in flight waits, and goes once
	// that save lands. The first save's result is applied without reloading
	// the page data.
	it('puts back text whose save is held behind one in flight when it lands', async () => {
		const form = fakeForm();
		const el = field(form, 'old');
		let next: Callback | null = null;
		form.requestSubmit = vi.fn(() => {
			next = send(form);
		});
		type(el, 'first');
		const first = send(form)!;
		type(el, 'first, second');
		expect(send(form)).toBeNull();
		const reload = reloadWriting(new Map([[el, 'first']]));
		const firstUpdate = vi.fn(async (opts?: { refreshAll?: boolean }) => {
			if (opts?.refreshAll !== false) await reload();
		});
		await first({ result: { type: 'success' }, update: firstUpdate });
		expect(firstUpdate).toHaveBeenCalledWith({ reset: false, refreshAll: false });
		expect(el.value).toBe('first, second');
		expect(next).not.toBeNull();
		await next!({ result: { type: 'error' }, update: noUpdate });
		await reloadKeepingTyped(reloadWriting(new Map([[el, 'first']])));
		expect(el.value).toBe('first, second');
	});

	it('leaves the newest text to the reload once the held save lands', async () => {
		const form = fakeForm();
		const el = field(form, 'old');
		let next: Callback | null = null;
		form.requestSubmit = vi.fn(() => {
			next = send(form);
		});
		type(el, 'first');
		const first = send(form)!;
		type(el, 'second');
		send(form);
		await first({ result: { type: 'success' }, update: noUpdate });
		await next!({
			result: { type: 'success' },
			update: reloadWriting(new Map([[el, 'second, as stored']]))
		});
		expect(el.value).toBe('second, as stored');
	});

	it('leaves the fields of a form passed as landed to the reload', async () => {
		const form = fakeForm();
		const el = field(form, '');
		type(el, 'token name');
		await reloadKeepingTyped(reloadWriting(new Map([[el, '']])), form);
		expect(el.value).toBe('');
	});
});
