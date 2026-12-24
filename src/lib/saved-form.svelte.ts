import { browser } from '$app/env';
import { page } from '$app/state';
import type { ActionResult, SubmitFunction } from '$app/forms';
import { goto, invalidateAll, type BeforeNavigate } from '$app/navigation';
import { askConfirm } from '#lib/confirm.svelte';
import { onDestroy, tick, untrack } from 'svelte';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import {
	PRESS_TIME_LIMIT_MS,
	reloadKeepingTyped,
	reloadWithin,
	SAVE_TIME_LIMIT_MS
} from '#lib/autosave-form';
import { editedNames, keepEdited } from '#lib/edited-fields';
import { limitTime } from '#lib/submit-time-limit';

// The settings forms that save with a Save button and post only the fields
// the writer edited (the account Assistant and Voice sections). See
// "Forms" in docs/design/design-system.md for the behaviour they share.

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
const isControl = (el: unknown): el is Control =>
	el instanceof HTMLInputElement ||
	el instanceof HTMLSelectElement ||
	el instanceof HTMLTextAreaElement;

// A save with no answer may have landed all the same.
const SAVE_LOST = 'May not have been saved. Check your connection and press Save again.';
const FIELDS_GONE =
	'Some unsaved changes were dropped because their settings are no longer on this form. Make them again if you still need them.';

// A form saved with its Save button (#2031-#2033: saving on every change kept landing
// changes under the wrong provider). It posts only the fields edited since the last
// load or save, plus `always` (the connection it was shown with), one save at a time with
// nothing queued.
// - Saved: the edits are done with and the page data reloads.
// - 409 (the stored connection changed): the form is rebuilt from what is stored
//   (with keepWhenStale, the edits put back over it).
// - Refused otherwise: the edits stay, with the server's message.
// - No answer: the edits stay; it may have landed, so Discard reloads first.
// `left` holds what the writer left in each edited control, put back on a rebuild.
type Note = { error?: string; success?: string };
export function savedForm(opts: {
	form: () => HTMLFormElement | undefined;
	always?: string[];
	// The fields whose value belongs to the stored connection, and what the
	// form says when another one came in and their edits went.
	bound?: { names: (name: string) => boolean; note: string };
	// While true the form takes no save (its connection is changing).
	busy?: () => boolean;
	// The edits are done with: anything the page holds for them goes too.
	onCleared?: () => void;
	// Names of edits a landed save left unsaved (a price left half typed).
	unfinished?: (data: Record<string, unknown> | undefined) => string[];
	// A 409 keeps the edits on show over what is stored, for the writer to
	// check and save again (the Connections forms: another tab's save).
	keepWhenStale?: boolean;
	// After a 409's reload, before the form is built again: the names kept.
	onStale?: (kept: string[]) => void;
}) {
	const edited = new SvelteSet<string>();
	// Read by the model lists (an unsaved pick stays listed), and when the
	// form is built again or reloaded.
	const left = new SvelteMap<string, { value: string; checked: boolean }>();
	let saving = $state(false);
	let discardAfterSave = false;
	let note = $state<Note | null>(null);
	let rebuilt = $state(0);
	// The last save had no answer.
	let lost = false;
	// The edits are done with.
	function clear() {
		edited.clear();
		left.clear();
		opts.onCleared?.();
	}
	function restore() {
		const el = opts.form();
		if (!el) return;
		prune(el);
		// A select whose option went cannot show the pick: it goes too.
		const taken: string[] = [];
		for (const [name, kept] of left) {
			const field = el.elements.namedItem(name);
			if (field instanceof HTMLInputElement && field.type === 'checkbox') {
				if (field.checked !== kept.checked) field.checked = kept.checked;
			} else if (isControl(field) && field.value !== kept.value) {
				field.value = kept.value;
				if (field instanceof HTMLSelectElement && field.value !== kept.value) taken.push(name);
			}
		}
		gone(taken);
	}
	// An edit whose control left the form (a model no longer on any role, a
	// field the provider shown now does not have) is gone with it, and the
	// form says so. Tune's changes count: they are hidden fields.
	function prune(el: HTMLFormElement) {
		gone([...edited].filter((name) => !el.elements.namedItem(name)));
	}
	function gone(names: string[]) {
		if (names.length === 0) return;
		for (const name of names) {
			edited.delete(name);
			left.delete(name);
		}
		// A note that already says why (another stored connection) stays.
		if (!note?.error) note = { error: FIELDS_GONE };
	}
	function drop(names: string[], said: string): string[] {
		const dropped = names.filter((name) => edited.has(name));
		if (dropped.length === 0) return dropped;
		for (const name of dropped) {
			edited.delete(name);
			left.delete(name);
		}
		note = { error: said };
		void rebuild();
		return dropped;
	}
	// Builds the form's fields again from the page data (a `{#key}` block),
	// since a reload writes a control only when its stored value changed.
	// Focus goes back to the control it was on, found by its id or name.
	async function rebuild() {
		const el = opts.form();
		const active = document.activeElement;
		const focus =
			el && active instanceof HTMLElement && el.contains(active)
				? { id: active.id, name: active.getAttribute('name') }
				: null;
		rebuilt += 1;
		await tick();
		restore();
		if (focus && !(active as HTMLElement).isConnected) {
			const again =
				(focus.id && document.getElementById(focus.id)) ||
				(focus.name && el?.elements.namedItem(focus.name));
			if (again instanceof HTMLElement) again.focus();
		}
	}
	async function answer(
		el: HTMLFormElement,
		result: ActionResult,
		update: (opts?: { reset?: boolean }) => Promise<void>
	) {
		lost = result.type === 'error';
		if (lost) {
			note = { error: SAVE_LOST };
			return;
		}
		if (result.type === 'redirect') return update();
		if (result.type === 'failure' && result.status === 409) {
			if (!opts.keepWhenStale) clear();
			// Other forms' unsaved text stays over what the reload brings.
			await reloadKeepingTyped(async () => {
				await invalidateAll();
				await update({ reset: false });
			});
			opts.onStale?.([...edited]);
			await rebuild();
			return;
		}
		const landed =
			result.type === 'success' || (result.type === 'failure' && result.data?.landed === true);
		// A refusal stored nothing, so the edits stay for the next Save.
		if (!landed) return update({ reset: false });
		const unfinished = (result.type === 'success' && opts.unfinished?.(result.data)) || [];
		const kept = unfinished.flatMap((name) => {
			const value = left.get(name);
			return edited.has(name) ? [[name, value] as const] : [];
		});
		clear();
		for (const [name, value] of kept) {
			edited.add(name);
			if (value) left.set(name, value);
		}
		await reloadKeepingTyped(async () => {
			if (result.type !== 'success') await invalidateAll();
			await update({ reset: false });
		}, el);
	}
	const form = {
		get dirty() {
			return edited.size > 0;
		},
		// Holds edits that a change of connection would drop (see bound).
		get boundDirty() {
			return !!opts.bound && [...edited].some(opts.bound.names);
		},
		get saving() {
			return saving;
		},
		// Saving, or its connection is changing: Save and the form's press wait.
		get held() {
			return saving || !!opts.busy?.();
		},
		edits: (name: string) => edited.has(name),
		// The value the writer left in an edited control.
		pending: (name: string) => left.get(name)?.value,
		get note() {
			return note;
		},
		get rebuilt() {
			return rebuilt;
		},
		say(said: Note | null) {
			note = said;
		},
		restore,
		rebuild: () => void rebuild(),
		// Marks fields as edited (the Tune window's, which it hands over).
		mark(names: string[]) {
			for (const name of names) edited.add(name);
		},
		forget(name: string) {
			edited.delete(name);
			left.delete(name);
		},
		onedit(event: Event) {
			const control = event.target;
			if (!isControl(control)) return;
			// Typed after a discard was asked for: the writer kept going.
			discardAfterSave = false;
			const names = editedNames(control);
			for (const name of names) edited.add(name);
			// A new pick can take other controls (its price boxes) away.
			void tick().then(() => {
				const el = opts.form();
				if (el) prune(el);
			});
			if (control.name && names.includes(control.name)) {
				const checked = control instanceof HTMLInputElement && control.checked;
				left.set(control.name, { value: control.value, checked });
			}
		},
		async discard() {
			// Asked while saving (leaving the section): once the save is done.
			if (saving) {
				discardAfterSave = true;
				return;
			}
			clear();
			note = null;
			if (lost) {
				lost = false;
				saving = true;
				try {
					await reloadWithin(() => reloadKeepingTyped(invalidateAll));
				} finally {
					saving = false;
					// Asked again meanwhile: lost is false now, so no second reload.
					if (discardAfterSave) {
						discardAfterSave = false;
						clear();
					}
				}
			}
			void rebuild();
		},
		// Edits made for stored settings that changed since: they go, and the
		// form says so.
		drop,
		// Another stored connection came in: the edits of fields bound to it go.
		dropBound(): string[] {
			if (!opts.bound) return [];
			return drop([...edited].filter(opts.bound.names), opts.bound.note);
		},
		submit: (({ formElement, formData, submitter, cancel, controller }) => {
			if (saving || opts.busy?.()) {
				cancel();
				return;
			}
			note = null;
			prune(formElement);
			const unchecked = [...edited].filter((name) => {
				const field = formElement.elements.namedItem(name);
				return field instanceof HTMLInputElement && field.type === 'checkbox' && !field.checked;
			});
			keepEdited(formData, edited, opts.always ?? [], unchecked);
			// A press (Test connection) can wait on a slow model.
			const press = submitter?.hasAttribute('formaction') === true;
			limitTime(controller, press ? PRESS_TIME_LIMIT_MS : SAVE_TIME_LIMIT_MS);
			saving = true;
			return async ({ result, update }) => {
				try {
					await answer(formElement, result, update);
				} finally {
					saving = false;
					if (discardAfterSave) {
						discardAfterSave = false;
						void form.discard();
					}
				}
			};
		}) satisfies SubmitFunction
	};
	return form;
}
export type SavedForm = ReturnType<typeof savedForm>;

// What a form's status line shows: the form's own note (a save with no
// answer, a change it turned down, edits that went) over the action's
// answer. "Saved." is not shown beside changes made since; a press's
// answer (Test connection, Discover models) is.
export type Said = string | null | false | 0 | undefined;

export function statusOf(saved: SavedForm, error: Said, success: Said, answer: Said = null) {
	if (saved.note) return { error: saved.note.error ?? null, success: saved.note.success ?? null };
	return { error: error || null, success: answer || (saved.dirty ? null : success) || null };
}

// The forms on the page whose unsaved edits a change of each use's
// connection would drop, so a pick on any picker of the page (the hidden
// sections stay mounted) waits for them, as main's heldBy did (#2607).
type Holder = {
	type: string;
	title: string;
	holds: (toNone: boolean) => 'saving' | 'unsaved' | null;
};
let holders: Holder[] = [];

// Registers, for the component's life, a form a change of `type`'s connection
// would take edits from, while `shown` (a form that goes away with the
// connection is not there to save or discard). `anyForNone`: a pick of no
// connection takes the whole form, so any unsaved edit holds it. Returns
// whether the form waits: its own save, or a pick of another connection on
// its way.
export function holdsConnection(
	type: string,
	title: string,
	saved: SavedForm,
	shown: () => boolean = () => true,
	anyForNone = false
): () => boolean {
	const holder: Holder = {
		type,
		title,
		holds: (toNone) =>
			!shown()
				? null
				: saved.saving
					? 'saving'
					: saved.boundDirty || (toNone && anyForNone && saved.dirty)
						? 'unsaved'
						: null
	};
	if (browser) {
		holders.push(holder);
		onDestroy(() => (holders = holders.filter((h) => h !== holder)));
	}
	return () => saved.saving || connectionSwitching(type);
}

// The uses whose change of connection is on its way.
// Counted, so one of two overlapping changes landing does not end the wait.
const switching = new SvelteMap<string, number>();
export const connectionSwitching = (type: string) => (switching.get(type) ?? 0) > 0;
export function markSwitching(type: string, on: boolean) {
	switching.set(type, (switching.get(type) ?? 0) + (on ? 1 : -1));
}

// The one gate for every change of a use's connection made on the page (a
// pick, a connection added in use, a base URL move or delete of the one in
// use): it waits while a form holds edits the change would drop (#2607).
// `at` names the control that tried, so the note shows there; it goes once
// the form is saved or discarded, and a later edit does not bring it back.
export function connectionGate() {
	let attempt = $state<{ type: string; toNone: boolean; at: string } | null>(null);
	const held = $derived(attempt ? connectionHeld(attempt.type, attempt.toNone) : null);
	$effect(() => {
		if (attempt && !held) attempt = null;
	});
	return {
		heldAt: (at = '') => (attempt?.at === at ? held : null),
		// Whether the change may go; one that may not says why at `at`.
		open(type: string, toNone = false, at = ''): boolean {
			attempt = { type, toNone, at };
			return !held;
		},
		// Wraps the change's submit: the use's forms wait until it lands.
		landing(type: () => string, submit: SubmitFunction): SubmitFunction {
			return async (input) => {
				const after = await submit(input);
				if (!after) return after;
				const switched = type();
				markSwitching(switched, true);
				return async (result) => {
					try {
						await after(result);
					} finally {
						markSwitching(switched, false);
					}
				};
			};
		}
	};
}

// Why a pick of another connection for `type` (toNone: of none) waits, or null.
function connectionHeld(type: string, toNone = false): string | null {
	for (const holder of holders.filter((h) => h.type === type)) {
		const holds = holder.holds(toNone);
		if (holds === 'saving')
			return `Wait for the save under ${holder.title} to finish, then try again.`;
		if (holds === 'unsaved') {
			return `Save or discard your changes under ${holder.title} first, then try again.`;
		}
	}
	return null;
}

// "The stored connection changed" is one event on the page, however the
// page learnt of it: another form's save, a 409 and its reload, a change
// made here, the reload after indexing.
export function onConnectionChange(connection: () => string, run: () => void) {
	let last = untrack(connection);
	$effect(() => {
		const now = connection();
		if (now === last) return;
		last = now;
		untrack(run);
	});
}

// Forms outside savedForm whose typed text leaving the section would lose
// (Add a connection: a base URL and key), for the page's leave guard; each
// gives how to empty it.
type Typed = { reset: () => void };
const typedForms = new SvelteSet<Typed>();
export function markTyped(form: Typed, typed: boolean) {
	if (typed) typedForms.add(form);
	else typedForms.delete(form);
}
export function typedElsewhere(): boolean {
	return typedForms.size > 0;
}
// "Leave without saving" was answered: what was typed goes.
export function discardTyped() {
	for (const form of [...typedForms]) form.reset();
}

// What a section holds that leaving would lose.
export type LeaveState = { unsaved: boolean; saving: boolean };

// The page's one guard for leaving with unsaved changes over all its Save-button forms:
// one question, then the retried navigation goes through. Called first in
// beforeNavigate; true when it holds the navigation. A link that only changes the query
// or hash does not ask unless the page says so. prepare runs first and may pick the
// wording, or answer null when nothing is left to lose.
export type LeaveQuestion = { title: string; body: string; confirmLabel: string };

export function leaveGuard(
	state: () => LeaveState,
	options: {
		askOnSamePath?: boolean | (() => boolean);
		question?: LeaveQuestion;
		prepare?: () => Promise<LeaveQuestion | null>;
		// The writer chose to leave: the edits left behind go, so none linger
		// in a section still mounted (and hold a connection change, #2607).
		onLeave?: () => void;
	} = {}
) {
	let confirmed = false;
	// Of several held navigations only the newest goes on.
	let newest = 0;
	return function holdsLeaving(navigation: BeforeNavigate): boolean {
		if (confirmed) {
			confirmed = false;
			return false;
		}
		const { unsaved, saving } = state();
		if (!unsaved) return false;
		// (On Back, location already shows where the browser is going.)
		const next = navigation.to?.url;
		if (
			next &&
			navigation.type !== 'leave' &&
			!navigation.willUnload &&
			next.origin === page.url.origin &&
			next.pathname === page.url.pathname &&
			(!(typeof options.askOnSamePath === 'function'
				? options.askOnSamePath()
				: options.askOnSamePath) ||
				next.search === page.url.search)
		) {
			return false;
		}
		navigation.cancel();
		const to = navigation.to?.url;
		// Closing the tab: the browser asks.
		if (navigation.type === 'leave' || !to) return true;
		const delta = navigation.type === 'popstate' ? navigation.delta : undefined;
		// Kit undoes a held Back or Forward press with a history step of its own,
		// which has to land before the press is replayed.
		const undone =
			delta &&
			new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }));
		const mine = ++newest;
		// After the navigation's other handlers, which answer any open question.
		setTimeout(async () => {
			const prepared = await options.prepare?.();
			if (mine !== newest) return;
			const go =
				prepared === null ||
				(await askConfirm(
					prepared ??
						options.question ?? {
							title: 'Leave without saving?',
							body: saving
								? 'Some changes on this page are still saving. If you leave now, they may not be saved.'
								: 'Some changes on this page are not saved. They are lost if you leave.',
							confirmLabel: 'Leave without saving'
						}
				));
			if (!go) return;
			// shortcut: a navigation another handler then holds keeps the writer here with the edits gone; run it after the navigation lands if that bites.
			options.onLeave?.();
			await undone;
			confirmed = true;
			// A form's redirect reloads the page's data, as it would have. The offline
			// page has none, and asking the server for it reloads the page itself.
			const refreshAll = navigation.type !== 'link' && navigation.to?.route.id !== '/offline-app';
			if (delta) history.go(delta);
			else if (navigation.willUnload || to.origin !== location.origin) location.href = to.href;
			// eslint-disable-next-line svelte/no-navigation-without-resolve -- where the writer was going
			else await goto(to, { refreshAll });
		});
		return true;
	};
}
