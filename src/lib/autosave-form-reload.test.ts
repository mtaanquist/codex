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

const { autosaveSubmit, clearEdits, reloadKeepingTyped } = await import('./autosave-form');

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

// #2013, #2014: a form marked data-edited-only posts only the fields edited
// since a save carrying them landed, and its hidden fields.
describe('a form that posts only edited fields', () => {
	type Control = HTMLInputElement & { checked: boolean };
	type EditedForm = HTMLFormElement & { controls: Control[] };

	function editedForm(): EditedForm {
		const controls: Control[] = [];
		return {
			...fakeForm(),
			dataset: { editedOnly: '' },
			controls,
			elements: {
				namedItem: (name: string) => controls.find((c) => c.name === name) ?? null,
				[Symbol.iterator]: () => controls[Symbol.iterator]()
			}
		} as unknown as EditedForm;
	}

	function control(form: EditedForm, name: string, value: string, type = 'text'): Control {
		const el = new (globalThis.HTMLInputElement as unknown as new () => Control)();
		Object.assign(el, { name, value, type, form, dataset: {}, checked: false });
		form.controls.push(el);
		return el;
	}

	function edit(el: Control, value: string | boolean) {
		if (typeof value === 'boolean') el.checked = value;
		else el.value = value;
		for (const listener of listeners) listener({ target: el });
	}

	// Starts a save with the form's fields as the browser reads them, and
	// returns what it posts; callback is null when the save was held.
	function post(form: EditedForm) {
		const formData = new FormData();
		for (const c of form.controls) {
			if (c.type !== 'checkbox') formData.append(c.name, c.value);
			else if (c.checked) formData.append(c.name, 'on');
		}
		let cancelled = false;
		const callback = (autosaveSubmit as unknown as (input: unknown) => Callback)({
			formElement: form,
			formData,
			cancel: () => (cancelled = true)
		});
		formData.delete('autosave-order');
		return { callback: cancelled ? null : callback, posted: Object.fromEntries(formData) };
	}

	it('posts the edited fields and the hidden ones', () => {
		const form = editedForm();
		control(form, 'shownProvider', 'custom', 'hidden');
		const cap = control(form, 'spendCapUsd', '10');
		control(form, 'spendWarnUsd', '2');
		edit(cap, '50');
		expect(post(form).posted).toEqual({ shownProvider: 'custom', spendCapUsd: '50' });
	});

	it('sends an edit again after a lost answer, and not once a save of it landed', async () => {
		const form = editedForm();
		const cap = control(form, 'spendCapUsd', '10');
		const warn = control(form, 'spendWarnUsd', '2');
		let resent: ReturnType<typeof post> | null = null;
		form.requestSubmit = vi.fn(() => {
			resent = post(form);
		});
		edit(cap, '50');
		const first = post(form).callback!;
		// Put back while the first is on its way: queued with what it was made with.
		edit(cap, '10');
		expect(post(form).callback).toBeNull();
		edit(cap, '10, typed on');
		await first({ result: { type: 'error' }, update: noUpdate });
		expect(resent!.posted).toEqual({ spendCapUsd: '10' });
		await resent!.callback!({ result: { type: 'success' }, update: noUpdate });
		// Typed after the queued save was made, so still unsaved.
		const third = post(form);
		expect(third.posted).toEqual({ spendCapUsd: '10, typed on' });
		await third.callback!({ result: { type: 'success' }, update: noUpdate });
		edit(warn, '3');
		const next = post(form);
		expect(next.posted).toEqual({ spendWarnUsd: '3' });
		await next.callback!({ result: { type: 'success' }, update: noUpdate });
		expect(post(form).posted).toEqual({});
	});

	it('keeps the edits a refused save carried', async () => {
		const form = editedForm();
		const cap = control(form, 'spendCapUsd', '10');
		edit(cap, 'abc');
		await post(form).callback!({ result: { type: 'failure' }, update: noUpdate });
		expect(post(form).posted).toEqual({ spendCapUsd: 'abc' });
	});

	it('posts an edited checkbox left unchecked as empty', () => {
		const form = editedForm();
		const box = control(form, 'webSearch', 'on', 'checkbox');
		box.checked = true;
		edit(box, false);
		expect(post(form).posted).toEqual({ webSearch: '' });
	});

	it('marks the field a control names in data-edits, and drops a field gone from the form', () => {
		const form = editedForm();
		const temperature = control(form, 'chat-temperature', '');
		const slider = control(form, '', '1', 'range');
		slider.dataset.edits = 'chat-temperature';
		edit(slider, '1.2');
		temperature.value = '1.2';
		const gone = control(form, 'chat-maxTokens', '');
		edit(gone, '900');
		form.controls.splice(form.controls.indexOf(gone), 1);
		expect(post(form).posted).toEqual({ 'chat-temperature': '1.2' });
	});

	it('posts both boxes of a price pair when either is edited, across separate saves', async () => {
		const form = editedForm();
		const priceIn = control(form, 'price-in-m', '3');
		const priceOut = control(form, 'price-out-m', '15');
		const pick = control(form, 'chat', 'm');
		priceIn.dataset.edits = priceOut.dataset.edits = '["price-in-m","price-out-m"]';
		edit(priceIn, '');
		edit(pick, 'n');
		const first = post(form);
		expect(first.posted).toEqual({ 'price-in-m': '', 'price-out-m': '15', chat: 'n' });
		// Half a price is a saved answer too; the next box finishes the pair.
		await first.callback!({ result: { type: 'success' }, update: noUpdate });
		edit(priceOut, '');
		expect(post(form).posted).toEqual({ 'price-in-m': '', 'price-out-m': '' });
	});

	// #2019: a Tune window posts its fields on closing and takes them away.
	it('sends the value an edit last posted once its field has left the form', async () => {
		const form = editedForm();
		const temperature = control(form, 'chat-temperature', '');
		const pick = control(form, 'chat', 'm');
		edit(temperature, '0.4');
		const closing = post(form);
		form.controls.splice(form.controls.indexOf(temperature), 1);
		await closing.callback!({ result: { type: 'error' }, update: noUpdate });
		edit(pick, 'n');
		const next = post(form);
		expect(next.posted).toEqual({ 'chat-temperature': '0.4', chat: 'n' });
		await next.callback!({ result: { type: 'success' }, update: noUpdate });
		expect(post(form).posted).toEqual({});
	});

	it('keeps a Tune edit queued behind a save when a later save replaces it', async () => {
		const form = editedForm();
		const cap = control(form, 'cap', '1');
		const temperature = control(form, 'chat-temperature', '');
		const pick = control(form, 'chat', 'm');
		let resent: ReturnType<typeof post> | null = null;
		form.requestSubmit = vi.fn(() => {
			resent = post(form);
		});
		edit(cap, '2');
		const first = post(form).callback!;
		edit(temperature, '0.4');
		expect(post(form).callback).toBeNull();
		form.controls.splice(form.controls.indexOf(temperature), 1);
		edit(pick, 'n');
		expect(post(form).callback).toBeNull();
		await first({ result: { type: 'success' }, update: noUpdate });
		expect(resent!.posted).toEqual({ cap: '2', 'chat-temperature': '0.4', chat: 'n' });
	});

	// #2022: a model id may hold a space.
	it('marks every name a data-edits list holds, spaces and all', () => {
		const form = editedForm();
		const priceIn = control(form, 'price-in-my model', '');
		control(form, 'price-out-my model', '15');
		priceIn.dataset.edits = JSON.stringify(['price-in-my model', 'price-out-my model']);
		edit(priceIn, '3');
		expect(post(form).posted).toEqual({ 'price-in-my model': '3', 'price-out-my model': '15' });
	});

	// A Tune window closed, its save sent, and the window gone from the form.
	function closedTune(form: EditedForm, name: string, value: string) {
		const field = control(form, name, '');
		edit(field, value);
		const closing = post(form);
		form.controls.splice(form.controls.indexOf(field), 1);
		return closing;
	}

	// #2020
	it('drops a Tune edit the server refused once its window has closed', async () => {
		const form = editedForm();
		const pick = control(form, 'chat', 'm');
		const closing = closedTune(form, 'chat-extraParams', '{"max_tokens": 500}');
		await closing.callback!({ result: { type: 'failure', status: 400 }, update: noUpdate });
		edit(pick, 'n');
		expect(post(form).posted).toEqual({ chat: 'n' });
	});

	it('drops a held value once a save resending it is refused', async () => {
		const form = editedForm();
		const pick = control(form, 'chat', 'm');
		const closing = closedTune(form, 'chat-extraParams', '[1]');
		await closing.callback!({ result: { type: 'error' }, update: noUpdate });
		edit(pick, 'n');
		const resend = post(form);
		expect(resend.posted).toEqual({ 'chat-extraParams': '[1]', chat: 'n' });
		await resend.callback!({ result: { type: 'failure', status: 400 }, update: noUpdate });
		edit(pick, 'o');
		// The pick is still on the form, so it is sent again.
		expect(post(form).posted).toEqual({ chat: 'o' });
	});

	it('does not hold a value for a refused save when the field leaves later', async () => {
		const form = editedForm();
		const pick = control(form, 'chat', 'm');
		const price = control(form, 'price-in-m', '');
		edit(price, 'abc');
		await post(form).callback!({ result: { type: 'failure', status: 400 }, update: noUpdate });
		form.controls.splice(form.controls.indexOf(price), 1);
		edit(pick, 'n');
		expect(post(form).posted).toEqual({ chat: 'n' });
	});

	it('holds a value only once its save got no answer', async () => {
		const form = editedForm();
		const pick = control(form, 'chat', 'm');
		let resent: ReturnType<typeof post> | null = null;
		form.requestSubmit = vi.fn(() => {
			resent = post(form);
		});
		const closing = closedTune(form, 'chat-temperature', '0.4');
		// Made while the Tune save is on its way: it does not carry the value.
		edit(pick, 'n');
		expect(post(form).callback).toBeNull();
		await closing.callback!({ result: { type: 'error' }, update: noUpdate });
		// The lost save's value goes with the save queued behind it.
		expect(resent!.posted).toEqual({ chat: 'n', 'chat-temperature': '0.4' });
		await resent!.callback!({ result: { type: 'success' }, update: noUpdate });
		expect(post(form).posted).toEqual({});
	});

	it('does not send a refused Tune value again with the save queued behind it', async () => {
		const form = editedForm();
		const pick = control(form, 'chat', 'm');
		let resent: ReturnType<typeof post> | null = null;
		form.requestSubmit = vi.fn(() => {
			resent = post(form);
		});
		const closing = closedTune(form, 'chat-extraParams', '5');
		edit(pick, 'n');
		expect(post(form).callback).toBeNull();
		await closing.callback!({ result: { type: 'failure', status: 400 }, update: noUpdate });
		expect(resent!.posted).toEqual({ chat: 'n' });
	});

	// #2021, path A: another tab changed the connection meanwhile.
	it('drops a held value on a 409, and one sent for another connection', async () => {
		const form = editedForm();
		const shown = control(form, 'shownProvider', 'custom', 'hidden');
		const pick = control(form, 'chat', 'm');
		const stale = closedTune(form, 'chat-extraParams', '{"top_p": 1}');
		await stale.callback!({ result: { type: 'failure', status: 409 }, update: noUpdate });
		edit(pick, 'n');
		const next = post(form);
		expect(next.posted).toEqual({ shownProvider: 'custom', chat: 'n' });
		await next.callback!({ result: { type: 'success' }, update: noUpdate });

		const lost = closedTune(form, 'reviewer-extraParams', '{"top_p": 1}');
		await lost.callback!({ result: { type: 'error' }, update: noUpdate });
		// A reload shows another connection.
		shown.value = 'openrouter';
		edit(pick, 'o');
		expect(post(form).posted).toEqual({ shownProvider: 'openrouter', chat: 'o' });
	});

	// #2021, path B: a Tune save failed, then the writer changed provider.
	it('drops a held value once a change of connection lands', async () => {
		const form = editedForm();
		const pick = control(form, 'chat', 'm');
		const lost = closedTune(form, 'chat-extraParams', '{"top_p": 1}');
		await lost.callback!({ result: { type: 'error' }, update: noUpdate });
		clearEdits(form, () => false);
		edit(pick, 'n');
		expect(post(form).posted).toEqual({ chat: 'n' });
	});

	// #2022: a price sent for one embeddings model is not kept for the next.
	it('drops the edit a control names in data-drops-edits', async () => {
		const form = editedForm();
		const model = control(form, 'embeddingsModel', 'a');
		const price = control(form, 'embeddingsPrice', '');
		model.dataset.dropsEdits = 'embeddingsPrice';
		edit(price, '0.02');
		await post(form).callback!({ result: { type: 'error' }, update: noUpdate });
		edit(model, 'b');
		expect(post(form).posted).toEqual({ embeddingsModel: 'b' });
	});

	it('does not carry a dropped edit from a queued save into the one replacing it', async () => {
		const form = editedForm();
		const cap = control(form, 'cap', '1');
		const model = control(form, 'embeddingsModel', 'a');
		const price = control(form, 'embeddingsPrice', '');
		model.dataset.dropsEdits = 'embeddingsPrice';
		let resent: ReturnType<typeof post> | null = null;
		form.requestSubmit = vi.fn(() => {
			resent = post(form);
		});
		edit(cap, '2');
		const first = post(form).callback!;
		edit(price, '0.02');
		expect(post(form).callback).toBeNull();
		edit(model, 'b');
		expect(post(form).callback).toBeNull();
		await first({ result: { type: 'success' }, update: noUpdate });
		// The cap was still on its way when the queued saves were made.
		expect(resent!.posted).toEqual({ cap: '2', embeddingsModel: 'b' });
	});

	it('empties the fields a change of connection cleared, with their edits', () => {
		const form = editedForm();
		const price = control(form, 'price-in-m', '');
		const cap = control(form, 'cap', '1');
		edit(price, '3');
		edit(cap, '2');
		clearEdits(form, (name) => name.startsWith('price-'));
		expect(price.value).toBe('');
		expect(post(form).posted).toEqual({ cap: '2' });
	});
});
