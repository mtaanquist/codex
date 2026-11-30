import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { BeforeNavigate } from '$app/navigation';

const env = vi.hoisted(() => ({ browser: false }));
const goto = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('$app/env', () => ({
	get browser() {
		return env.browser;
	}
}));
vi.mock('$app/navigation', () => ({ goto }));
const state = vi.hoisted(() => ({ page: { url: new URL('http://localhost/') } }));
vi.mock('$app/state', () => state);
vi.mock('#lib/enhance', () => ({ focusIsBeingRestored: () => false }));

const { autosaveSubmit, autosubmitForm, failedSaves, flushBeforeNavigate, ownAction } =
	await import('./autosave-form');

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
		formElement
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
	let sent: Callback[];

	// A form whose requestSubmit runs autosaveSubmit as enhance does, and
	// sends the save unless it was cancelled.
	function form(): HTMLFormElement & { requestSubmit: ReturnType<typeof vi.fn> } {
		const el = { ...fakeForm(), isConnected: true } as unknown as HTMLFormElement & {
			requestSubmit: ReturnType<typeof vi.fn>;
		};
		el.requestSubmit = vi.fn((submitter: unknown = null) => {
			let cancelled = false;
			const callback = (autosaveSubmit as unknown as (input: unknown) => Callback)({
				formElement: el,
				cancel: () => (cancelled = true),
				submitter
			});
			if (!cancelled) sent.push(callback);
		});
		made.push(el);
		return el;
	}
	let made: HTMLFormElement[];

	beforeEach(() => {
		sent = [];
		made = [];
	});
	afterEach(() => {
		failedSaves.clear();
		// Gone from the page, so a form left unsaved holds no later test.
		for (const el of made) (el as { isConnected: boolean }).isConnected = false;
	});

	it('holds a second save until the first settles, then sends one save for all held', async () => {
		const el = form();
		el.requestSubmit();
		el.requestSubmit();
		el.requestSubmit();
		expect(sent).toHaveLength(1);
		const update = vi.fn(async () => {});
		await sent[0]({ result: { type: 'success' }, update });
		expect(sent).toHaveLength(2);
		expect(el.requestSubmit).toHaveBeenCalledTimes(4);
		// The first save's reload would put its values back over newer ones
		// before the held save reads the form.
		expect(update).not.toHaveBeenCalled();
		const last = vi.fn(async () => {});
		await sent[1]({ result: { type: 'success' }, update: last });
		expect(last).toHaveBeenCalled();
		expect(sent).toHaveLength(2);
	});

	it('sends the next save at once when nothing is in flight', async () => {
		const el = form();
		el.requestSubmit();
		await sent[0]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
		el.requestSubmit();
		expect(sent).toHaveLength(2);
		await sent[1]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
	});

	// The server has stored the first by then.
	it('sends a save made while the last one reloads the page at once', async () => {
		const el = form();
		el.requestSubmit();
		let reloaded!: () => void;
		const update = vi.fn(() => new Promise<void>((resolve) => (reloaded = resolve)));
		const landing = sent[0]({ result: { type: 'success' }, update });
		el.requestSubmit();
		expect(sent).toHaveLength(2);
		reloaded();
		await landing;
		await sent[1]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
	});

	it('leaves an error to the held save, which sends every field again', async () => {
		const el = form();
		el.requestSubmit();
		el.requestSubmit();
		await sent[0]({ result: { type: 'error' }, update: vi.fn() });
		expect(failedSaves.has(el)).toBe(false);
		expect(sent).toHaveLength(2);
		await sent[1]({ result: { type: 'error' }, update: vi.fn() });
		expect(failedSaves.has(el)).toBe(true);
		failedSaves.clear();
	});

	// A Test button's action saves the form too, so the held save is the press.
	it('sends a held button press with its button, even with a blur held after it', async () => {
		class Button {}
		vi.stubGlobal('HTMLButtonElement', Button);
		vi.stubGlobal('HTMLInputElement', class {});
		try {
			const el = form();
			const test = Object.assign(new Button(), {
				form: el,
				type: 'submit',
				isConnected: true
			}) as unknown as HTMLElement;
			el.requestSubmit();
			el.requestSubmit(test);
			el.requestSubmit();
			await sent[0]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
			expect(el.requestSubmit).toHaveBeenLastCalledWith(test);
			await sent[1]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
			// Pressed once: the next held save is a plain one.
			el.requestSubmit();
			el.requestSubmit();
			await sent[2]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
			expect(el.requestSubmit).toHaveBeenLastCalledWith(null);
			await sent[3]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('sends the held save after a save that errored on its own', async () => {
		const el = form();
		el.requestSubmit();
		await sent[0]({ result: { type: 'error' }, update: vi.fn() });
		el.requestSubmit();
		expect(sent).toHaveLength(2);
		expect(failedSaves.has(el)).toBe(false);
		await sent[1]({ result: { type: 'success' }, update: vi.fn(async () => {}) });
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
