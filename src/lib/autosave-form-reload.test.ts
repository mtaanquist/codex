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
const changeListeners = vi.hoisted(() => [] as ((event: { target: unknown }) => void)[]);
const doc = vi.hoisted(() => {
	const doc = {
		activeElement: null as unknown,
		addEventListener: (type: string, listener: (event: { target: unknown }) => void) => {
			if (type === 'input') listeners.push(listener);
			if (type === 'change') changeListeners.push(listener);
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

const { autosaveSubmit, editedFields, forgetEdits, reloadKeepingTyped, submitAndWait } =
	await import('./autosave-form');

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

	// The field's change event, as a blur after a real change fires it.
	function changed(el: Control) {
		for (const listener of changeListeners) listener({ target: el });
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

	// #2020, #2021: nothing is held for a field once it has left the form, so
	// an edit the server refused, or typed for another connection, is never
	// sent again. A Tune window waits for its own save instead (submitAndWait).
	it('drops an edit whose field has left the form, even after a lost answer', async () => {
		const form = editedForm();
		const temperature = control(form, 'chat-temperature', '');
		const pick = control(form, 'chat', 'm');
		edit(temperature, '0.4');
		const closing = post(form);
		form.controls.splice(form.controls.indexOf(temperature), 1);
		await closing.callback!({ result: { type: 'error' }, update: noUpdate });
		edit(pick, 'n');
		expect(post(form).posted).toEqual({ chat: 'n' });
	});

	it('drops a refused edit whose field has left the form', async () => {
		const form = editedForm();
		const extra = control(form, 'chat-extraParams', '');
		const pick = control(form, 'chat', 'm');
		edit(extra, '{"max_tokens": 500}');
		const closing = post(form);
		form.controls.splice(form.controls.indexOf(extra), 1);
		await closing.callback!({ result: { type: 'failure', status: 400 }, update: noUpdate });
		edit(pick, 'n');
		expect(post(form).posted).toEqual({ chat: 'n' });
	});

	it('sends a refused edit again while its field is still on the form', async () => {
		const form = editedForm();
		const cap = control(form, 'cap', '1');
		const pick = control(form, 'chat', 'm');
		edit(cap, 'abc');
		await post(form).callback!({ result: { type: 'failure', status: 400 }, update: noUpdate });
		edit(pick, 'n');
		expect(post(form).posted).toEqual({ cap: 'abc', chat: 'n' });
	});

	// #2025 review M1: a Tune window cancelled and opened again has new
	// controls under the same names.
	it('drops an edit once the control that made it has left, even if its name comes back', () => {
		const form = editedForm();
		const first = control(form, 'chat-temperature', '');
		edit(first, '0.4');
		Object.assign(first, { isConnected: false });
		form.controls.splice(form.controls.indexOf(first), 1);
		control(form, 'chat-temperature', '1');
		const length = control(form, 'chat-maxTokens', '');
		edit(length, '900');
		expect(post(form).posted).toEqual({ 'chat-maxTokens': '900' });
	});

	// #2026: a 409 keeps the edits like any refusal; the page drops them once
	// the reload shows that the connection they were made for has changed.
	it('keeps the edits a save refused with a 409 carried', async () => {
		const form = editedForm();
		const price = control(form, 'price-in-m', '3');
		const pick = control(form, 'chat', 'm');
		edit(price, '5');
		await post(form).callback!({ result: { type: 'failure', status: 409 }, update: noUpdate });
		edit(pick, 'n');
		expect(post(form).posted).toEqual({ 'price-in-m': '5', chat: 'n' });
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

	// #2022: a price sent for one embeddings model is not kept for the next.
	it('drops the edit a control names in data-drops-edits when it changes', async () => {
		const form = editedForm();
		const model = control(form, 'embeddingsModel', 'a');
		const price = control(form, 'embeddingsPrice', '');
		model.dataset.dropsEdits = 'embeddingsPrice';
		edit(price, '0.02');
		await post(form).callback!({ result: { type: 'error' }, update: noUpdate });
		// Typing alone, or a blur that changed nothing, keeps it.
		edit(model, 'b');
		edit(model, 'a');
		const kept = post(form);
		expect(kept.posted).toEqual({ embeddingsModel: 'a', embeddingsPrice: '0.02' });
		await kept.callback!({ result: { type: 'error' }, update: noUpdate });
		edit(model, 'b');
		changed(model);
		expect(post(form).posted).toEqual({ embeddingsModel: 'b' });
		// #2027: the box no longer shows a price that is not being saved.
		expect(price.value).toBe('');
	});

	// #2030: the model may change back to the stored one, which keeps the price.
	it('shows the stored value of a field whose edit a data-drops-edits control dropped', async () => {
		const form = editedForm();
		const model = control(form, 'embeddingsModel', 'a');
		const price = control(form, 'embeddingsPrice', '0.01');
		model.dataset.dropsEdits = 'embeddingsPrice';
		price.dataset.stored = '0.01';
		edit(price, '0.02');
		await post(form).callback!({ result: { type: 'error' }, update: noUpdate });
		edit(model, 'a');
		changed(model);
		expect(price.value).toBe('0.01');
	});

	it('leaves a field whose edit has landed when a data-drops-edits control changes', async () => {
		const form = editedForm();
		const model = control(form, 'embeddingsModel', 'a');
		const price = control(form, 'embeddingsPrice', '');
		model.dataset.dropsEdits = 'embeddingsPrice';
		edit(price, '0.02');
		await post(form).callback!({ result: { type: 'success' }, update: noUpdate });
		edit(model, 'b');
		changed(model);
		expect(price.value).toBe('0.02');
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
		changed(model);
		expect(post(form).callback).toBeNull();
		await first({ result: { type: 'success' }, update: noUpdate });
		// The cap was still on its way when the queued saves were made.
		expect(resent!.posted).toEqual({ cap: '2', embeddingsModel: 'b' });
	});

	// #2022 L4: after a 409 the page shows the stored picks again.
	it('forgets the edits forgetEdits names and leaves the fields alone', () => {
		const form = editedForm();
		const pick = control(form, 'chat', 'm');
		const cap = control(form, 'cap', '1');
		edit(pick, 'n');
		edit(cap, '2');
		forgetEdits(form, (name) => name === 'chat');
		expect(pick.value).toBe('n');
		expect(post(form).posted).toEqual({ cap: '2' });
	});

	// #2026: a page that builds the form again keeps what an unsaved edit
	// left, even after a reload wrote the box back to the stored value.
	it('lists the edited fields with what the writer left in them', () => {
		const form = editedForm();
		const box = control(form, 'embeddingsEnabled', 'on', 'checkbox');
		box.checked = true;
		edit(box, false);
		box.checked = true;
		expect(editedFields(form)).toEqual([
			{ name: 'embeddingsEnabled', value: 'on', checked: false }
		]);
	});

	describe('submitAndWait', () => {
		it('resolves with the answer to its save', async () => {
			const form = editedForm();
			const temperature = control(form, 'chat-temperature', '');
			let sent: ReturnType<typeof post> | null = null;
			form.requestSubmit = vi.fn(() => {
				sent = post(form);
			});
			edit(temperature, '0.4');
			const waiting = submitAndWait(form);
			expect(sent!.posted).toEqual({ 'chat-temperature': '0.4' });
			await sent!.callback!({ result: { type: 'failure', status: 400 }, update: noUpdate });
			expect(await waiting).toEqual({ type: 'failure', status: 400 });
		});

		it('resolves a queued save with the answer of the save that replaced it', async () => {
			const form = editedForm();
			const cap = control(form, 'cap', '1');
			const temperature = control(form, 'chat-temperature', '');
			let sent: ReturnType<typeof post> | null = null;
			form.requestSubmit = vi.fn(() => {
				sent = post(form);
			});
			edit(cap, '2');
			const first = post(form).callback!;
			edit(temperature, '0.4');
			const waiting = submitAndWait(form);
			expect(sent!.callback).toBeNull();
			edit(cap, '3');
			expect(post(form).callback).toBeNull();
			await first({ result: { type: 'success' }, update: noUpdate });
			expect(sent!.posted).toEqual({ cap: '3', 'chat-temperature': '0.4' });
			await sent!.callback!({ result: { type: 'success' }, update: noUpdate });
			expect(await waiting).toEqual({ type: 'success' });
		});

		it('resolves null when nothing was sent', async () => {
			const form = editedForm();
			form.requestSubmit = vi.fn();
			expect(await submitAndWait(form)).toBeNull();
		});
	});
});
