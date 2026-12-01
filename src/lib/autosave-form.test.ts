import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { BeforeNavigate } from '$app/navigation';

const env = vi.hoisted(() => ({ browser: false }));
const goto = vi.hoisted(() => vi.fn(async () => {}));
const refreshAll = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('$app/env', () => ({
	get browser() {
		return env.browser;
	}
}));
vi.mock('$app/navigation', () => ({ goto, refreshAll }));
const applyAction = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('$app/forms', () => ({ applyAction }));
const state = vi.hoisted(() => ({ page: { url: new URL('http://localhost/') } }));
vi.mock('$app/state', () => state);
vi.mock('#lib/enhance', () => ({ focusIsBeingRestored: () => false }));

const {
	autosaveSubmit,
	autosubmitForm,
	failedSaves,
	flushBeforeNavigate,
	ownAction,
	savingKey,
	PRESS_TIME_LIMIT_MS,
	SAVE_TIME_LIMIT_MS
} = await import('./autosave-form');
const { timeLimited } = await import('./submit-time-limit');

function fakeForm() {
	return {
		querySelectorAll: () => [],
		querySelector: () => null,
		addEventListener: vi.fn(),
		removeEventListener: vi.fn()
	} as unknown as HTMLFormElement;
}

async function save(formElement: HTMLFormElement, result: { type: string }) {
	const update = vi.fn(async () => {});
	const callback = await (autosaveSubmit as unknown as (input: unknown) => unknown)({
		formElement,
		formData: new FormData()
	});
	await (callback as (opts: unknown) => Promise<void>)({ result, update });
	return update;
}

// The browser has already moved to a Back press's target when the press's
// save posts, so the action names the form's own page, not the address bar's
// (#1721).
describe('ownAction', () => {
	it('posts to the page the form is on, without its query', () => {
		state.page.url = new URL('http://localhost/stories/a/settings/goals?x=1');
		expect(ownAction('saveGoals')).toBe('/stories/a/settings/goals?/saveGoals');
	});
});

describe('autosaveSubmit', () => {
	it('keeps the page when a save errors, and marks the form unsaved', async () => {
		const form = fakeForm();
		const update = await save(form, { type: 'error' });
		// update() would apply the error and replace the page with kit's error page.
		expect(update).not.toHaveBeenCalled();
		expect(failedSaves.has(form)).toBe(true);
		expect(form.addEventListener).toHaveBeenCalledWith('focusout', expect.any(Function), {
			once: true
		});
	});

	it('clears the unsaved mark when the form saves again', async () => {
		const form = fakeForm();
		await save(form, { type: 'error' });
		const update = await save(form, { type: 'success' });
		expect(update).toHaveBeenCalledWith({ reset: false, refreshAll: undefined });
		expect(failedSaves.has(form)).toBe(false);
	});

	it('still shows a validation failure through update', async () => {
		const form = fakeForm();
		const update = await save(form, { type: 'failure' });
		expect(update).toHaveBeenCalled();
		expect(failedSaves.has(form)).toBe(false);
	});
});

// Two saves of one form in flight at once could land out of order and keep
// the older text (#1928), so a form sends one save at a time.
describe('autosaveSubmit with a save in flight', () => {
	type Callback = (opts: unknown) => Promise<void>;
	type Sent = { callback: Callback; data: FormData; submitter: unknown; abort: () => void };
	let sent: Sent[];
	type FakeForm = HTMLFormElement & {
		requestSubmit: ReturnType<typeof vi.fn>;
		fields: Record<string, string>;
		// A field fails the browser's checks (a half-typed URL in a url field).
		invalid: boolean;
	};

	class Button {
		form: unknown = null;
		type = 'submit';
		isConnected = true;
		dataset: Record<string, string> = {};
		formaction: string | null = '?/testEmbeddings';
		hasAttribute(name: string) {
			return name === 'formaction' && this.formaction !== null;
		}
	}

	// A form whose requestSubmit runs the submit function as enhance does: it
	// checks the fields unless the form says not to, builds the form data from
	// what the fields hold now, and sends the save unless it was cancelled.
	function form(
		submit: (input: unknown) => unknown = autosaveSubmit as unknown as (input: unknown) => unknown,
		fields: Record<string, string> = {}
	): FakeForm {
		const el = {
			...fakeForm(),
			isConnected: true,
			noValidate: false,
			invalid: false,
			fields
		} as unknown as FakeForm;
		const limited = timeLimited(submit as never) as unknown as (input: unknown) => unknown;
		el.requestSubmit = vi.fn(async (submitter: unknown = null) => {
			// The browser shows its own message and fires no submit event.
			if (el.invalid && !el.noValidate) return;
			let cancelled = false;
			const data = new FormData();
			for (const [key, value] of Object.entries(el.fields)) data.set(key, value);
			const abort = vi.fn();
			const callback = limited({
				formElement: el,
				formData: data,
				cancel: () => (cancelled = true),
				submitter,
				controller: { abort }
			});
			// enhance reads the result before it looks at cancelled.
			const resolved = (await callback) as Callback;
			if (!cancelled) sent.push({ callback: resolved, data, submitter, abort });
		});
		made.push(el);
		return el;
	}
	function press(el: HTMLFormElement): HTMLElement {
		return Object.assign(new Button(), { form: el }) as unknown as HTMLElement;
	}
	let made: HTMLFormElement[];
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
	const update = () => vi.fn(async () => {});

	beforeEach(() => {
		sent = [];
		made = [];
		refreshAll.mockClear();
		vi.stubGlobal('HTMLButtonElement', Button);
		vi.stubGlobal('HTMLInputElement', class {});
	});
	afterEach(() => {
		failedSaves.clear();
		// Gone from the page, so a form left unsaved holds no later test.
		for (const el of made) (el as { isConnected: boolean }).isConnected = false;
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it('holds a second save until the first settles, then sends one save for all held', async () => {
		const el = form();
		el.requestSubmit();
		el.requestSubmit();
		el.requestSubmit();
		await settle();
		expect(sent).toHaveLength(1);
		const first = update();
		await sent[0].callback({ result: { type: 'success' }, update: first });
		await settle();
		expect(sent).toHaveLength(2);
		// The first save's result is applied, but its reload would put its
		// values back over newer ones on show.
		expect(first).toHaveBeenCalledWith({ reset: false, refreshAll: false });
		const last = update();
		await sent[1].callback({ result: { type: 'success' }, update: last });
		expect(last).toHaveBeenCalledWith({ reset: false, refreshAll: undefined });
		await settle();
		expect(sent).toHaveLength(2);
	});

	// A reload on a failing answer would put the stored values back over the
	// writer's changes that did not land (a box they unchecked), and with the
	// connection gone kit may navigate the page away (#1974, #1975). The
	// earlier saves' skipped reload waits for the next success, which kit
	// reloads on.
	it.each([
		['a refusal', { type: 'failure', status: 400, data: { message: 'Bad key' } }],
		['an error', { type: 'error', error: new Error('offline') }]
	])('does not reload when the last save is %s after one that skipped it', async (_, last) => {
		const el = form();
		el.requestSubmit();
		el.requestSubmit(press(el));
		await settle();
		await sent[0].callback({ result: { type: 'success' }, update: update() });
		await settle();
		await sent[1].callback({ result: last, update: update() });
		expect(refreshAll).not.toHaveBeenCalled();
		el.requestSubmit();
		await settle();
		const next = update();
		await sent[2].callback({ result: { type: 'success' }, update: next });
		expect(next).toHaveBeenCalledWith({ reset: false, refreshAll: undefined });
	});

	it('reloads the page data when a save is refused as out of date', async () => {
		const el = form();
		el.requestSubmit();
		await settle();
		const answer = update();
		await sent[0].callback({
			result: { type: 'failure', status: 409, data: { message: 'The provider changed.' } },
			update: answer
		});
		expect(refreshAll).toHaveBeenCalledTimes(1);
		expect(answer).toHaveBeenCalled();
	});

	it('does not reload for a refusal with nothing owed', async () => {
		const el = form();
		el.requestSubmit();
		await settle();
		await sent[0].callback({ result: { type: 'failure', status: 400 }, update: update() });
		expect(refreshAll).not.toHaveBeenCalled();
	});

	// #1941: the field being typed in when the earlier save lands is not
	// posted half-typed.
	it('posts a held save as the form was when the save was made', async () => {
		const el = form(undefined, { description: 'A courier', title: 'Old title' });
		el.requestSubmit();
		el.fields.genre = 'Fantasy';
		el.requestSubmit();
		// The writer has moved into the title and is typing.
		el.fields.title = 'The Lo';
		await settle();
		await sent[0].callback({ result: { type: 'success' }, update: update() });
		await settle();
		expect(sent[1].data.get('genre')).toBe('Fantasy');
		expect(sent[1].data.get('title')).toBe('Old title');
		await sent[1].callback({ result: { type: 'success' }, update: update() });
	});

	it('does not count a half-typed title in a held save as a rename', async () => {
		const title = { name: 'title', defaultValue: 'Old title' };
		const el = form(undefined, { title: 'Old title' });
		(el as { querySelectorAll: unknown }).querySelectorAll = () => [title];
		el.requestSubmit();
		el.requestSubmit();
		el.fields.title = 'The Lo';
		await settle();
		await sent[0].callback({ result: { type: 'success' }, update: update() });
		await settle();
		// Not a rename, so its reload is not held back for one.
		const second = update();
		await sent[1].callback({ result: { type: 'success' }, update: second });
		expect(second).toHaveBeenCalledWith({ reset: false, refreshAll: undefined });
	});

	// #1939: a press is never merged into a plain save made before it.
	it('sends a held save and a held press after it, each on its own, in order', async () => {
		const el = form(undefined, { price: '' });
		el.requestSubmit();
		el.fields.price = '4';
		el.requestSubmit();
		const discover = press(el);
		el.requestSubmit(discover);
		await settle();
		await sent[0].callback({ result: { type: 'success' }, update: update() });
		await settle();
		expect(sent).toHaveLength(2);
		expect(sent[1].submitter).toBeNull();
		expect(sent[1].data.get('price')).toBe('4');
		await sent[1].callback({ result: { type: 'success' }, update: update() });
		await settle();
		expect(sent).toHaveLength(3);
		expect(sent[2].submitter).toBe(discover);
		await sent[2].callback({ result: { type: 'success' }, update: update() });
	});

	// A Save button posts to the form's own action, like a blur.
	it('merges a held press of a button without its own action with held saves', async () => {
		const el = form();
		el.requestSubmit();
		el.requestSubmit();
		const save = Object.assign(press(el), { formaction: null });
		el.requestSubmit(save);
		el.requestSubmit();
		await settle();
		await sent[0].callback({ result: { type: 'success' }, update: update() });
		await settle();
		expect(sent).toHaveLength(2);
		await sent[1].callback({ result: { type: 'success' }, update: update() });
		await settle();
		expect(sent).toHaveLength(2);
	});

	it('sends a held press before a save made after it', async () => {
		const el = form(undefined, { model: 'a' });
		el.requestSubmit();
		const test = press(el);
		el.requestSubmit(test);
		el.fields.model = 'b';
		el.requestSubmit();
		await settle();
		await sent[0].callback({ result: { type: 'success' }, update: update() });
		await settle();
		expect(sent[1].submitter).toBe(test);
		expect(sent[1].data.get('model')).toBe('a');
		await sent[1].callback({ result: { type: 'success' }, update: update() });
		await settle();
		expect(sent[2].submitter).toBeNull();
		expect(sent[2].data.get('model')).toBe('b');
		await sent[2].callback({ result: { type: 'success' }, update: update() });
	});

	// #1940: Test or Discover answers after the writer edited a field.
	it("shows a press's answer when a save made while it was in flight follows", async () => {
		const el = form();
		el.requestSubmit(press(el));
		el.requestSubmit();
		await settle();
		const answer = update();
		await sent[0].callback({
			result: { type: 'failure', data: { message: 'Bad key' } },
			update: answer
		});
		expect(answer).toHaveBeenCalledWith({ reset: false, refreshAll: false });
		await settle();
		// The save's own "Saved." would replace the answer, so its success only
		// reloads the page data.
		const saved = update();
		await sent[1].callback({ result: { type: 'success' }, update: saved });
		expect(saved).not.toHaveBeenCalled();
		expect(refreshAll).toHaveBeenCalled();
	});

	it("still shows a save's own failure after a press", async () => {
		const el = form();
		el.requestSubmit(press(el));
		el.requestSubmit();
		await settle();
		await sent[0].callback({ result: { type: 'success' }, update: update() });
		await settle();
		const refused = update();
		await sent[1].callback({ result: { type: 'failure' }, update: refused });
		expect(refused).toHaveBeenCalled();
	});

	// #1948: each press shows its own answer, even after a save that followed
	// an earlier press.
	it('shows the answer of a second press made after a save', async () => {
		const el = form();
		el.requestSubmit(press(el));
		el.requestSubmit();
		el.requestSubmit(press(el));
		await settle();
		await sent[0].callback({
			result: { type: 'failure', data: { message: 'Bad key' } },
			update: update()
		});
		await settle();
		await sent[1].callback({ result: { type: 'success' }, update: update() });
		await settle();
		expect(sent).toHaveLength(3);
		const answer = update();
		await sent[2].callback({
			result: { type: 'success', data: { dimensions: 768 } },
			update: answer
		});
		expect(answer).toHaveBeenCalled();
	});

	// #1949: a save's notice (a price cleared) is shown even after a press.
	it("shows a save's notice when it follows a press", async () => {
		const el = form();
		el.requestSubmit(press(el));
		el.requestSubmit();
		await settle();
		await sent[0].callback({
			result: { type: 'success', data: { dimensions: 768 } },
			update: update()
		});
		await settle();
		const notice = update();
		await sent[1].callback({
			result: { type: 'success', data: { saved: true, message: 'The price was cleared.' } },
			update: notice
		});
		expect(notice).toHaveBeenCalled();
	});

	it("adds a save's notice to the answer of a press made before it showed", async () => {
		const el = form();
		el.requestSubmit();
		el.requestSubmit(press(el));
		await settle();
		await sent[0].callback({
			result: { type: 'success', data: { saved: true, message: 'The price was cleared.' } },
			update: update()
		});
		await settle();
		const data: Record<string, unknown> = { dimensions: 768 };
		const answer = update();
		await sent[1].callback({ result: { type: 'success', data }, update: answer });
		expect(answer).toHaveBeenCalled();
		expect(data.message).toBe('The price was cleared.');
	});

	it("keeps a save's notice on show when a plain save made before it showed follows", async () => {
		const el = form();
		el.requestSubmit();
		el.requestSubmit();
		await settle();
		await sent[0].callback({
			result: { type: 'success', data: { saved: true, message: 'The price was cleared.' } },
			update: update()
		});
		await settle();
		const saved = update();
		await sent[1].callback({ result: { type: 'success', data: { saved: true } }, update: saved });
		expect(saved).not.toHaveBeenCalled();
		expect(refreshAll).toHaveBeenCalled();
	});

	it('replaces a failed save with the success of the save made to fix it', async () => {
		const el = form();
		el.requestSubmit();
		el.requestSubmit();
		await settle();
		await sent[0].callback({
			result: { type: 'failure', data: { message: 'Enter a price.' } },
			update: update()
		});
		await settle();
		const saved = update();
		await sent[1].callback({ result: { type: 'success', data: { saved: true } }, update: saved });
		expect(saved).toHaveBeenCalled();
	});

	// #1950: the queued save passed the checks when it was made.
	it('sends a held save while another field fails the browser checks', async () => {
		const el = form(undefined, { model: 'a', url: '' });
		el.requestSubmit();
		el.fields.model = 'b';
		el.requestSubmit();
		el.fields.url = 'htt';
		el.invalid = true;
		await settle();
		await sent[0].callback({ result: { type: 'success' }, update: update() });
		await settle();
		expect(sent).toHaveLength(2);
		expect(sent[1].data.get('model')).toBe('b');
		expect(el.noValidate).toBe(false);
		await sent[1].callback({ result: { type: 'success' }, update: update() });
	});

	it('says a held save was not saved when it could not be sent', async () => {
		const el = form();
		el.requestSubmit();
		el.requestSubmit();
		await settle();
		// Something else stops the submit.
		el.requestSubmit.mockImplementationOnce(async () => {});
		await sent[0].callback({ result: { type: 'success' }, update: update() });
		expect(failedSaves.has(el)).toBe(true);
	});

	// #1953: a press whose button is gone still saves what it posts.
	it('sends a held press whose button is gone as a plain save', async () => {
		const el = form();
		el.requestSubmit();
		await settle();
		await sent[0].callback({ result: { type: 'error' }, update: update() });
		expect(failedSaves.has(el)).toBe(true);
		el.requestSubmit();
		const test = Object.assign(press(el), { isConnected: false });
		el.requestSubmit(test);
		await settle();
		await sent[1].callback({ result: { type: 'error' }, update: update() });
		await settle();
		expect(sent[2].submitter).toBeNull();
		await sent[2].callback({ result: { type: 'success' }, update: update() });
		// Counted as a save of what the writer typed.
		expect(failedSaves.has(el)).toBe(false);
	});

	// #1953: Discover models saves nothing, so nothing waits for it.
	describe('a press that saves nothing', () => {
		function discover(el: HTMLFormElement) {
			return Object.assign(press(el), {
				formaction: '?/discoverAssistantModels',
				dataset: { noAutosave: '' }
			});
		}

		it('goes at once beside a save, and a save made after it does not wait', async () => {
			const el = form();
			el.requestSubmit();
			el.requestSubmit(discover(el));
			await settle();
			expect(sent).toHaveLength(2);
			expect(sent[1].data.has('autosave-order')).toBe(false);
			// The save made while Discover is on its way is held only by the first.
			el.requestSubmit();
			await sent[0].callback({ result: { type: 'success' }, update: update() });
			await settle();
			expect(sent).toHaveLength(3);
			await sent[2].callback({ result: { type: 'success' }, update: update() });
			// Its answer still shows, with a reload now that no save is pending.
			const answer = update();
			await sent[1].callback({
				result: { type: 'success', data: { models: [] } },
				update: answer
			});
			expect(answer).toHaveBeenCalledWith({ reset: false, refreshAll: undefined });
		});

		it('leaves the reload to a save in flight when it answers first', async () => {
			const el = form();
			el.requestSubmit();
			el.requestSubmit(discover(el));
			await settle();
			const answer = update();
			await sent[1].callback({
				result: { type: 'success', data: { models: [] } },
				update: answer
			});
			expect(answer).toHaveBeenCalledWith({ reset: false, refreshAll: false });
			// The save made before the answer showed does not replace it.
			const saved = update();
			await sent[0].callback({ result: { type: 'success' }, update: saved });
			expect(saved).not.toHaveBeenCalled();
		});

		// #1961: a failed Discover is not a change left unsaved.
		it('shows an error as its own failure, and holds no navigation', async () => {
			env.browser = true;
			vi.stubGlobal('document', { activeElement: null });
			applyAction.mockClear();
			try {
				const el = form();
				el.requestSubmit(
					Object.assign(discover(el), {
						dataset: { noAutosave: '', scope: 'assistant-discover' }
					})
				);
				await settle();
				const answer = update();
				await sent[0].callback({ result: { type: 'error', status: 502 }, update: answer });
				expect(answer).not.toHaveBeenCalled();
				expect(failedSaves.has(el)).toBe(false);
				expect(applyAction).toHaveBeenCalledWith(
					expect.objectContaining({
						type: 'failure',
						status: 502,
						data: { scope: 'assistant-discover', message: expect.any(String) }
					})
				);
				const nav = {
					type: 'link',
					to: { url: new URL('http://localhost/elsewhere') },
					cancel: vi.fn()
				} as unknown as BeforeNavigate & { cancel: ReturnType<typeof vi.fn> };
				flushBeforeNavigate(nav);
				expect(nav.cancel).not.toHaveBeenCalled();
			} finally {
				env.browser = false;
			}
		});

		it('holds no navigation', async () => {
			env.browser = true;
			vi.stubGlobal('document', { activeElement: null });
			try {
				const el = form();
				el.requestSubmit(discover(el));
				await settle();
				const nav = {
					type: 'link',
					to: { url: new URL('http://localhost/elsewhere') },
					cancel: vi.fn()
				} as unknown as BeforeNavigate & { cancel: ReturnType<typeof vi.fn> };
				flushBeforeNavigate(nav);
				expect(nav.cancel).not.toHaveBeenCalled();
			} finally {
				env.browser = false;
			}
		});
	});

	// #1946: the server keeps a form's saves in this order.
	it('posts each save with its form and a number that grows', async () => {
		const el = form();
		el.requestSubmit();
		el.requestSubmit();
		await settle();
		await sent[0].callback({ result: { type: 'success' }, update: update() });
		await settle();
		const [formA, first] = String(sent[0].data.get('autosave-order')).split('.');
		const [formB, second] = String(sent[1].data.get('autosave-order')).split('.');
		expect(formB).toBe(formA);
		expect(Number(second)).toBeGreaterThan(Number(first));
		await sent[1].callback({ result: { type: 'success' }, update: update() });
	});

	// #1957: the server does not hold later saves behind a press.
	it('marks a press in its order field', async () => {
		const el = form();
		el.requestSubmit(press(el));
		await settle();
		expect(String(sent[0].data.get('autosave-order'))).toMatch(/^[\w-]+\.\d+\.press$/);
		await sent[0].callback({ result: { type: 'success' }, update: update() });
	});

	it('does not count a press as a save of what the writer typed', async () => {
		const el = form();
		el.requestSubmit();
		await settle();
		await sent[0].callback({ result: { type: 'error' }, update: update() });
		expect(failedSaves.has(el)).toBe(true);
		el.requestSubmit(press(el));
		await settle();
		await sent[1].callback({ result: { type: 'success' }, update: update() });
		expect(failedSaves.has(el)).toBe(true);
	});

	it('marks a save that errored unsaved when only a press follows it', async () => {
		const el = form();
		el.requestSubmit();
		el.requestSubmit(press(el));
		await settle();
		await sent[0].callback({ result: { type: 'error' }, update: update() });
		expect(failedSaves.has(el)).toBe(true);
		await settle();
		expect(sent).toHaveLength(2);
		await sent[1].callback({ result: { type: 'success' }, update: update() });
	});

	it('sends the next save at once when nothing is in flight', async () => {
		const el = form();
		el.requestSubmit();
		await settle();
		await sent[0].callback({ result: { type: 'success' }, update: update() });
		el.requestSubmit();
		await settle();
		expect(sent).toHaveLength(2);
		await sent[1].callback({ result: { type: 'success' }, update: update() });
	});

	// The server has stored the first by then.
	it('sends a save made while the last one reloads the page at once', async () => {
		const el = form();
		el.requestSubmit();
		await settle();
		let reloaded!: () => void;
		const slow = vi.fn(() => new Promise<void>((resolve) => (reloaded = resolve)));
		const landing = sent[0].callback({ result: { type: 'success' }, update: slow });
		el.requestSubmit();
		await settle();
		expect(sent).toHaveLength(2);
		reloaded();
		await landing;
		await sent[1].callback({ result: { type: 'success' }, update: update() });
	});

	it('leaves an error to the held save, which sends every field again', async () => {
		const el = form();
		el.requestSubmit();
		el.requestSubmit();
		await settle();
		await sent[0].callback({ result: { type: 'error' }, update: vi.fn() });
		expect(failedSaves.has(el)).toBe(false);
		await settle();
		expect(sent).toHaveLength(2);
		await sent[1].callback({ result: { type: 'error' }, update: vi.fn() });
		expect(failedSaves.has(el)).toBe(true);
	});

	it('sends the held save after a save that errored on its own', async () => {
		const el = form();
		el.requestSubmit();
		await settle();
		await sent[0].callback({ result: { type: 'error' }, update: vi.fn() });
		el.requestSubmit();
		await settle();
		expect(sent).toHaveLength(2);
		expect(failedSaves.has(el)).toBe(false);
		await sent[1].callback({ result: { type: 'success' }, update: update() });
	});

	// #1937: kit's fetch has no time limit, and a stalled request held every
	// later save of the form until the browser gave up on it.
	it('gives up on a save that does not answer, and sends the next', async () => {
		vi.useFakeTimers();
		const el = form();
		el.requestSubmit();
		await vi.advanceTimersByTimeAsync(0);
		vi.advanceTimersByTime(SAVE_TIME_LIMIT_MS - 1);
		expect(sent[0].abort).not.toHaveBeenCalled();
		el.requestSubmit();
		await vi.advanceTimersByTimeAsync(1);
		expect(sent[0].abort).toHaveBeenCalled();
		expect(sent).toHaveLength(2);
		// The held save posts every field again, so the stalled one is not
		// reported.
		expect(failedSaves.has(el)).toBe(false);
		// An answer that comes after all is ignored.
		const late = update();
		await sent[0].callback({ result: { type: 'success' }, update: late });
		expect(late).not.toHaveBeenCalled();
		await sent[1].callback({ result: { type: 'success' }, update: update() });
	});

	it('reports a save that does not answer as not saved', async () => {
		vi.useFakeTimers();
		const el = form();
		el.requestSubmit();
		await vi.advanceTimersByTimeAsync(SAVE_TIME_LIMIT_MS);
		expect(sent[0].abort).toHaveBeenCalled();
		expect(failedSaves.has(el)).toBe(true);
	});

	it('gives a press longer than a save', async () => {
		vi.useFakeTimers();
		const el = form();
		el.requestSubmit(press(el));
		await vi.advanceTimersByTimeAsync(SAVE_TIME_LIMIT_MS);
		expect(sent[0].abort).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(PRESS_TIME_LIMIT_MS - SAVE_TIME_LIMIT_MS);
		expect(sent[0].abort).toHaveBeenCalled();
	});

	// #1953: a wrapper's own result handler runs when the save times out, and
	// not again for a late answer.
	it("calls a wrapper's result handler when the save times out", async () => {
		vi.useFakeTimers();
		const handled: string[] = [];
		const wrapper = async (input: unknown) => {
			const after = await (autosaveSubmit as unknown as (input: unknown) => unknown)(input);
			if (typeof after !== 'function') return;
			return async (opts: { result: { type: string } }) => {
				await (after as Callback)(opts);
				handled.push(opts.result.type);
			};
		};
		const el = form(wrapper);
		el.requestSubmit();
		await vi.advanceTimersByTimeAsync(SAVE_TIME_LIMIT_MS);
		expect(handled).toEqual(['error']);
		await sent[0].callback({ result: { type: 'success' }, update: update() });
		expect(handled).toEqual(['error']);
	});

	// A wrapping submit function reads what the save posts after calling
	// autosaveSubmit, so a held save is read as it was made (#1944).
	describe('savingKey', () => {
		function keyForm() {
			const box = new (globalThis.HTMLInputElement as unknown as new () => { value: string })();
			const el = form(
				savingKey('apiKey', (result) => result.type === 'success') as unknown as (
					input: unknown
				) => unknown,
				{ apiKey: '' }
			);
			(el as unknown as { elements: unknown }).elements = { namedItem: () => box };
			return { el, box };
		}

		it('empties the box once the save that carried its key lands', async () => {
			const { el, box } = keyForm();
			el.requestSubmit();
			box.value = el.fields.apiKey = 'sk-new';
			el.requestSubmit();
			await settle();
			await sent[0].callback({ result: { type: 'success' }, update: update() });
			// The first save carried no key.
			expect(box.value).toBe('sk-new');
			await settle();
			await sent[1].callback({ result: { type: 'success' }, update: update() });
			expect(box.value).toBe('');
		});

		it('leaves a key typed after a held save was made', async () => {
			const { el, box } = keyForm();
			box.value = el.fields.apiKey = 'sk-old';
			el.requestSubmit();
			el.requestSubmit();
			// The writer types a new key while the saves are queued; it saves on
			// its own blur.
			box.value = el.fields.apiKey = 'sk-typed';
			await settle();
			await sent[0].callback({ result: { type: 'success' }, update: update() });
			await settle();
			expect(sent[1].data.get('apiKey')).toBe('sk-old');
			await sent[1].callback({ result: { type: 'success' }, update: update() });
			expect(box.value).toBe('sk-typed');
		});
	});
});

// Leaving a page while a save has failed would lose the change (#1692).
describe('flushBeforeNavigate holding a navigation', () => {
	type Callback = (opts: unknown) => Promise<void>;
	let retries: Callback[];
	let forms: HTMLFormElement[];

	// A form on the page whose requestSubmit runs the enhance callback, as kit does.
	function connectedForm() {
		const form = { ...fakeForm(), isConnected: true } as unknown as HTMLFormElement;
		form.requestSubmit = vi.fn(() => {
			let cancelled = false;
			const callback = (autosaveSubmit as unknown as (input: unknown) => Callback)({
				formElement: form,
				formData: new FormData(),
				cancel: () => (cancelled = true)
			});
			if (!cancelled) retries.push(callback);
		});
		forms.push(form);
		return form;
	}

	function navigation(type: string, toRoute = 'b') {
		const to = {
			url: new URL('http://localhost/stories/s/settings/editor'),
			route: { id: toRoute }
		};
		return {
			type,
			...(type === 'popstate' ? { delta: -1 } : {}),
			from: { route: { id: 'a' } },
			to: type === 'leave' ? null : to,
			cancel: vi.fn()
		} as unknown as BeforeNavigate & { cancel: ReturnType<typeof vi.fn> };
	}

	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

	// Kit undoes a cancelled Back press with a history step of its own.
	let popstateListeners: (() => void)[];
	function stubWindow(location: object) {
		popstateListeners = [];
		vi.stubGlobal('window', {
			location,
			addEventListener: (type: string, listener: () => void) => {
				if (type === 'popstate') popstateListeners.push(listener);
			}
		});
	}
	async function historyRestored() {
		for (const listener of popstateListeners.splice(0)) listener();
		await settle();
	}

	beforeEach(() => {
		env.browser = true;
		retries = [];
		forms = [];
		goto.mockReset();
		goto.mockImplementation(async () => {});
		vi.stubGlobal('document', { activeElement: null });
		stubWindow({ href: 'http://localhost/stories/s/settings' });
		vi.stubGlobal('history', { go: vi.fn() });
		vi.stubGlobal('HTMLInputElement', class {});
		vi.stubGlobal('HTMLTextAreaElement', class {});
	});
	afterEach(() => {
		env.browser = false;
		failedSaves.clear();
		// Gone from the page, so they hold no later test.
		for (const form of forms) (form as { isConnected: boolean }).isConnected = false;
		vi.unstubAllGlobals();
	});

	async function failedForm() {
		const form = connectedForm();
		await save(form, { type: 'error' });
		expect(failedSaves.has(form)).toBe(true);
		return form;
	}

	it('holds the navigation, saves again, and goes on when the save lands', async () => {
		const form = await failedForm();
		const nav = navigation('link');
		flushBeforeNavigate(nav);
		expect(nav.cancel).toHaveBeenCalled();
		await settle();
		expect(form.requestSubmit).toHaveBeenCalledTimes(1);
		expect(goto).not.toHaveBeenCalled();
		await retries[0]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
		expect(goto).toHaveBeenCalledWith(nav.to!.url);
	});

	it('stays on the page with the message when the save fails again', async () => {
		const form = await failedForm();
		flushBeforeNavigate(navigation('link'));
		await settle();
		await retries[0]({ result: { type: 'error' }, update: vi.fn() });
		expect(goto).not.toHaveBeenCalled();
		expect(failedSaves.has(form)).toBe(true);
	});

	it('waits for a retry already saving instead of sending another', async () => {
		const form = await failedForm();
		// The blur on the way to the link retries the form.
		form.requestSubmit();
		const nav = navigation('link');
		flushBeforeNavigate(nav);
		expect(nav.cancel).toHaveBeenCalled();
		await settle();
		expect(form.requestSubmit).toHaveBeenCalledTimes(1);
		await retries[0]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
		expect(goto).toHaveBeenCalledWith(nav.to!.url);
	});

	it('asks before the tab is closed', async () => {
		await failedForm();
		const nav = navigation('leave');
		flushBeforeNavigate(nav);
		expect(nav.cancel).toHaveBeenCalled();
	});

	it('lets the navigation go when nothing has failed', () => {
		const nav = navigation('link');
		flushBeforeNavigate(nav);
		expect(nav.cancel).not.toHaveBeenCalled();
		const leave = navigation('leave');
		flushBeforeNavigate(leave);
		expect(leave.cancel).not.toHaveBeenCalled();
	});

	it('does not hold the writer for a form that is no longer on the page', async () => {
		const form = await failedForm();
		(form as { isConnected: boolean }).isConnected = false;
		const nav = navigation('link');
		flushBeforeNavigate(nav);
		expect(nav.cancel).not.toHaveBeenCalled();
	});

	// A link clicked straight from an edited field: its blur starts the save on
	// the way, and nothing has failed yet (#1697).
	it('holds the navigation while a save is in flight, and goes on when it lands', async () => {
		const form = connectedForm();
		form.requestSubmit();
		const nav = navigation('link');
		flushBeforeNavigate(nav);
		expect(nav.cancel).toHaveBeenCalled();
		await settle();
		expect(goto).not.toHaveBeenCalled();
		await retries[0]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
		expect(goto).toHaveBeenCalledWith(nav.to!.url);
	});

	it('stays on the page when a save in flight fails', async () => {
		const form = connectedForm();
		form.requestSubmit();
		flushBeforeNavigate(navigation('link'));
		await settle();
		await retries[0]({ result: { type: 'error' }, update: vi.fn() });
		await settle();
		expect(goto).not.toHaveBeenCalled();
		expect(failedSaves.has(form)).toBe(true);
	});

	it('holds the navigation for the save the focused field starts as it is left', async () => {
		const form = connectedForm();
		const field = Object.assign(
			new (globalThis.HTMLTextAreaElement as unknown as new () => object)(),
			{
				dataset: {}
			}
		);
		vi.stubGlobal('document', {
			activeElement: {
				blur: () =>
					autosubmitForm({ target: field, currentTarget: form } as unknown as Event & {
						currentTarget: HTMLFormElement;
					})
			}
		});
		const nav = navigation('link');
		flushBeforeNavigate(nav);
		expect(nav.cancel).toHaveBeenCalled();
		await settle();
		expect(form.requestSubmit).toHaveBeenCalledTimes(1);
		expect(goto).not.toHaveBeenCalled();
		await retries[0]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
		expect(goto).toHaveBeenCalledWith(nav.to!.url);
	});

	it('asks before the tab is closed while a save is in flight', async () => {
		connectedForm().requestSubmit();
		const leave = navigation('leave');
		flushBeforeNavigate(leave);
		expect(leave.cancel).toHaveBeenCalled();
		await retries[0]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
	});

	// The command palette navigates with goto, and a universe's main page and
	// its settings share one route (#1709).
	it('holds a goto to another page on the same route while a save is in flight', async () => {
		const form = connectedForm();
		form.requestSubmit();
		const nav = navigation('goto', 'a');
		flushBeforeNavigate(nav);
		expect(nav.cancel).toHaveBeenCalled();
		await retries[0]({ result: { type: 'error' }, update: vi.fn() });
		await settle();
		expect(goto).not.toHaveBeenCalled();
	});

	it('holds a goto to another page on the same route after a save failed', async () => {
		await failedForm();
		const nav = navigation('goto', 'a');
		flushBeforeNavigate(nav);
		expect(nav.cancel).toHaveBeenCalled();
		await settle();
		await retries[0]({ result: { type: 'error' }, update: vi.fn() });
		expect(goto).not.toHaveBeenCalled();
	});

	it('lets the held goto go on once the save lands', async () => {
		const form = connectedForm();
		form.requestSubmit();
		const nav = navigation('goto', 'a');
		flushBeforeNavigate(nav);
		const again = navigation('goto', 'a');
		goto.mockImplementationOnce(async () => flushBeforeNavigate(again));
		await retries[0]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
		expect(goto).toHaveBeenCalledWith(nav.to!.url);
		expect(again.cancel).not.toHaveBeenCalled();
	});

	it('does not hold the rename redirect while another save is in flight', async () => {
		const renamed = connectedForm();
		const other = connectedForm();
		renamed.requestSubmit();
		other.requestSubmit();
		const redirect = navigation('goto', 'a');
		goto.mockImplementationOnce(async () => flushBeforeNavigate(redirect));
		await retries[0]({
			result: { type: 'redirect', location: '/universes/new-name' },
			update: vi.fn()
		});
		expect(goto).toHaveBeenCalledWith(
			'/universes/new-name',
			expect.objectContaining({ replace: true })
		);
		expect(redirect.cancel).not.toHaveBeenCalled();
		await retries[1]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
	});

	// A save held behind the one in flight (#1928) is waited for too.
	it('holds the navigation through a held save, and goes on when it lands', async () => {
		const form = connectedForm();
		form.requestSubmit();
		form.requestSubmit();
		const nav = navigation('link');
		flushBeforeNavigate(nav);
		expect(nav.cancel).toHaveBeenCalled();
		await retries[0]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
		await settle();
		expect(retries).toHaveLength(2);
		expect(goto).not.toHaveBeenCalled();
		await retries[1]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
		expect(goto).toHaveBeenCalledWith(nav.to!.url);
	});

	it('stays on the page when the held save fails', async () => {
		const form = connectedForm();
		form.requestSubmit();
		form.requestSubmit();
		flushBeforeNavigate(navigation('link'));
		await retries[0]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
		await retries[1]({ result: { type: 'error' }, update: vi.fn() });
		await settle();
		expect(goto).not.toHaveBeenCalled();
		expect(failedSaves.has(form)).toBe(true);
	});

	it('goes on when the form of a held save has left the page', async () => {
		const form = connectedForm();
		form.requestSubmit();
		form.requestSubmit();
		const nav = navigation('link');
		flushBeforeNavigate(nav);
		// A form no longer on the page does not submit.
		(form as { isConnected: boolean }).isConnected = false;
		form.requestSubmit = vi.fn();
		await retries[0]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
		expect(goto).toHaveBeenCalledWith(nav.to!.url);
	});

	// The held save posts to the id-based address, and its reload needs the
	// page at its new address.
	it('follows a rename redirect before sending the held save', async () => {
		const form = connectedForm();
		form.requestSubmit();
		form.requestSubmit();
		await retries[0]({
			result: { type: 'redirect', location: '/universes/new-name' },
			update: vi.fn()
		});
		expect(goto).toHaveBeenCalledWith(
			'/universes/new-name',
			expect.objectContaining({ replace: true })
		);
		expect(retries).toHaveLength(2);
		await retries[1]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
	});

	// A held Back press goes back once the save lands, instead of pushing the
	// page it was going to as a new entry (#1710).
	it('goes back through the history after holding a Back press', async () => {
		const form = connectedForm();
		form.requestSubmit();
		const nav = navigation('popstate');
		flushBeforeNavigate(nav);
		expect(nav.cancel).toHaveBeenCalled();
		await retries[0]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
		expect(history.go).not.toHaveBeenCalled();
		await historyRestored();
		expect(history.go).toHaveBeenCalledWith(-1);
		expect(goto).not.toHaveBeenCalled();
	});

	it('goes back through the history after a failed save is retried', async () => {
		const form = await failedForm();
		flushBeforeNavigate(navigation('popstate'));
		await settle();
		expect(form.requestSubmit).toHaveBeenCalledTimes(1);
		await retries[0]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
		expect(history.go).not.toHaveBeenCalled();
		await historyRestored();
		expect(history.go).toHaveBeenCalledWith(-1);
		expect(goto).not.toHaveBeenCalled();
	});

	it('moves to the renamed address before going back after a rename', async () => {
		stubWindow({
			href: 'http://localhost/universes/old/categories',
			pathname: '/universes/old/categories',
			origin: 'http://localhost'
		});
		const form = connectedForm();
		form.requestSubmit();
		const nav = {
			type: 'popstate',
			delta: -1,
			from: { route: { id: 'a' } },
			to: { url: new URL('http://localhost/universes'), route: { id: 'b' } },
			cancel: vi.fn()
		} as unknown as BeforeNavigate;
		flushBeforeNavigate(nav);
		const landed = retries[0]({
			result: { type: 'redirect', location: '/universes/new/categories' },
			update: vi.fn()
		});
		await settle();
		// Not before kit's undo has put the old address back (#1723).
		expect(goto).not.toHaveBeenCalled();
		await historyRestored();
		await landed;
		expect(goto).toHaveBeenCalledTimes(1);
		expect(goto).toHaveBeenCalledWith(
			'/universes/new/categories',
			expect.objectContaining({ replace: true })
		);
		expect(history.go).toHaveBeenCalledWith(-1);
	});

	it('goes to the renamed address of a held Back press into the same page', async () => {
		stubWindow({
			href: 'http://localhost/universes/old/categories',
			pathname: '/universes/old/categories',
			origin: 'http://localhost'
		});
		const form = connectedForm();
		form.requestSubmit();
		const nav = {
			type: 'popstate',
			delta: -1,
			from: { route: { id: 'a' } },
			to: { url: new URL('http://localhost/universes/old'), route: { id: 'a' } },
			cancel: vi.fn()
		} as unknown as BeforeNavigate;
		flushBeforeNavigate(nav);
		const landed = retries[0]({
			result: { type: 'redirect', location: '/universes/new/categories' },
			update: vi.fn()
		});
		await historyRestored();
		await landed;
		expect(goto).toHaveBeenLastCalledWith(new URL('http://localhost/universes/new'));
		expect(history.go).not.toHaveBeenCalled();
	});

	// Story and universe slugs are separate, so a universe that shares the
	// renamed story's slug keeps its address (#1722).
	it.each([
		['/stories/dune/settings', '/stories/dune-messiah/settings', '/universes/dune'],
		['/universes/dune', '/universes/dune-messiah', '/stories/dune/settings']
	])('leaves a link to another work with the same slug alone (%s)', async (from, to, link) => {
		stubWindow({ href: `http://localhost${from}`, pathname: from, origin: 'http://localhost' });
		const form = connectedForm();
		form.requestSubmit();
		const nav = {
			type: 'link',
			from: { route: { id: 'a' } },
			to: { url: new URL(`http://localhost${link}`), route: { id: 'b' } },
			cancel: vi.fn()
		} as unknown as BeforeNavigate;
		flushBeforeNavigate(nav);
		await retries[0]({ result: { type: 'redirect', location: to }, update: vi.fn() });
		expect(goto).toHaveBeenLastCalledWith(new URL(`http://localhost${link}`));
	});
});
