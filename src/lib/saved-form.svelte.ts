import { page } from '$app/state';
import { applyAction, deserialize, type ActionResult, type SubmitFunction } from '$app/forms';
import { goto, invalidateAll, type BeforeNavigate } from '$app/navigation';
import { askConfirm } from '#lib/confirm.svelte';
import { tick, untrack } from 'svelte';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import {
	NOT_SAVED,
	ownAction,
	PRESS_TIME_LIMIT_MS,
	reloadKeepingTyped,
	SAVE_TIME_LIMIT_MS
} from '#lib/autosave-form';
import { editedNames, keepEdited } from '#lib/edited-fields';
import { focusIsBeingRestored } from '#lib/enhance';
import { limitTime } from '#lib/submit-time-limit';

// The settings forms that save with a Save button and post only the fields
// the writer edited (the account Assistant and Voice sections). See
// "Forms" in docs/design/design-system.md for the behaviour they share.

export type Connection = { provider: string; endpoint: string };
const sameConnection = (a: Connection, b: Connection) =>
	a.provider === b.provider && a.endpoint === b.endpoint;

// The key box of a form whose fields belong to a connection. A key is for
// the connection the page showed when the box was first typed into, and a
// save that carries it posts that connection as the shown one (#2004), so
// the server refuses it with a 409 if another is stored by then. Once the
// page shows another stored connection, by any route, a key typed for
// another one is emptied and the hint says so (#1990).
export function keyBox(opts: {
	name: string;
	shownFields: [provider: string, endpoint: string];
	shown: () => Connection;
}) {
	let typedFor: Connection | null = null;
	// A key the writer typed was emptied: show the hint.
	let cleared = $state(false);
	return {
		get cleared() {
			return cleared;
		},
		// Typing over the whole box (a paste over a selected key) starts a
		// new key, for the connection shown now.
		onbeforeinput(event: Event & { currentTarget: HTMLInputElement }) {
			const box = event.currentTarget;
			if (box.selectionStart === 0 && box.selectionEnd === box.value.length) typedFor = null;
		},
		oninput(event: Event & { currentTarget: HTMLInputElement }) {
			typedFor = event.currentTarget.value ? (typedFor ?? opts.shown()) : null;
			cleared = false;
		},
		// A save carrying the key posts the connection it was typed for.
		stamp(data: FormData) {
			if (!typedFor || !data.get(opts.name)) return;
			data.set(opts.shownFields[0], typedFor.provider);
			data.set(opts.shownFields[1], typedFor.endpoint);
		},
		// Whether the box holds a key typed for another connection than the
		// one shown now.
		moved(box: HTMLInputElement | undefined): boolean {
			return !!box?.value && !(typedFor && sameConnection(typedFor, opts.shown()));
		},
		// Empties the box; `hint` says the key typed there is not used.
		empty(box: HTMLInputElement | undefined, hint: boolean) {
			if (box) box.value = '';
			typedFor = null;
			if (hint) cleared = true;
		}
	};
}
export type KeyBox = ReturnType<typeof keyBox>;

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
const isControl = (el: unknown): el is Control =>
	el instanceof HTMLInputElement ||
	el instanceof HTMLSelectElement ||
	el instanceof HTMLTextAreaElement;

// A reload of the page data, given up on after the save time limit so a
// form never stays held.
async function reloadWithin(reload: () => Promise<unknown>) {
	await Promise.race([reload(), new Promise((resolve) => setTimeout(resolve, SAVE_TIME_LIMIT_MS))]);
}

// A save with no answer may have landed all the same.
const SAVE_LOST = 'May not have been saved. Check your connection and press Save again.';
const FIELDS_GONE =
	'Some unsaved changes were dropped because their settings are no longer on this form. Make them again if you still need them.';

// A form saved with its Save button (#2031, #2032, #2033: these forms saved
// on every change once, and each round of timing fixes found another way
// for a change to land under the wrong provider). It posts only the fields
// the writer edited since it last loaded or saved, plus the hidden fields
// in `always`, the connection it was shown with (see #lib/edited-fields).
// One save at a time: the form waits while it is on its way, and nothing is
// queued.
// - Saved (or a press whose save landed before its own step failed): the
//   edits are done with, and the page data reloads.
// - Refused with a 409 (the stored connection changed): the form is built
//   again from what is stored, a key in its box is emptied with the hint,
//   and the server's message says to make the change again.
// - Refused otherwise: the edits stay, with the server's message.
// - No answer: the edits stay, and the form says to press Save again. It
//   may have landed, so Discard reloads the page data before it rebuilds.
// `left` holds what the writer left in each edited control, put back when
// the form is built again or a reload of the page data writes over it.
type Note = { error?: string; success?: string };
export function savedForm(opts: {
	form: () => HTMLFormElement | undefined;
	always?: string[];
	key?: { box: KeyBox; field: () => HTMLInputElement | undefined };
	// The fields whose value belongs to the stored connection, and what the
	// form says when another one came in and their edits went.
	bound?: { names: (name: string) => boolean; note: string };
	// While true the form takes no save (its connection is changing).
	busy?: () => boolean;
	// The edits are done with: anything the page holds for them goes too.
	onCleared?: () => void;
	// Names of edits a landed save left unsaved (a price left half typed).
	unfinished?: (data: Record<string, unknown> | undefined) => string[];
}) {
	const edited = new SvelteSet<string>();
	// Read by the model lists (an unsaved pick stays listed), and when the
	// form is built again or reloaded.
	const left = new SvelteMap<string, { value: string; checked: boolean }>();
	let saving = $state(false);
	let note = $state<Note | null>(null);
	let rebuilt = $state(0);
	// The last save had no answer.
	let lost = false;
	// The edits are done with. A key in the box goes with them: it was
	// stored, or the form is built again without it.
	function clear() {
		edited.clear();
		left.clear();
		opts.key?.box.empty(opts.key.field(), false);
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
			const typed = !!opts.key?.field()?.value;
			clear();
			// The key was typed for the connection the page showed before.
			if (typed) opts.key!.box.empty(undefined, true);
			await invalidateAll();
			await update({ reset: false });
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
	return {
		get dirty() {
			return edited.size > 0;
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
			if (saving) return;
			clear();
			note = null;
			if (lost) {
				lost = false;
				saving = true;
				try {
					await reloadWithin(() => reloadKeepingTyped(invalidateAll));
				} finally {
					saving = false;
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
			opts.key?.box.stamp(formData);
			// A press (Test connection) can wait on a slow model.
			const press = submitter?.hasAttribute('formaction') === true;
			limitTime(controller, press ? PRESS_TIME_LIMIT_MS : SAVE_TIME_LIMIT_MS);
			saving = true;
			return async ({ result, update }) => {
				try {
					await answer(formElement, result, update);
				} finally {
					saving = false;
				}
			};
		}) satisfies SubmitFunction
	};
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

// A form's connection (its provider and base URL) changes on its own, never
// with a save: the change posts only the new provider and base URL, with
// the ones the page showed when the writer made the change (`shown`, read
// before any question is asked, so a reload while the question is open
// cannot have it apply to a connection it was not asked about), and the
// server refuses it if those are no longer stored. The rest of the form
// waits meanwhile, and the page data reloads after. A change with no
// answer in time counts as not known: the page reloads to show what is
// stored. The reload has the same time limit, so the form never stays held.
// Returns 'changed', 'stale' (refused, the page now shows the stored
// connection) or 'failed' (not known to have changed).
export async function changeConnection(opts: {
	action: string;
	scope: string;
	fields: Record<string, string>;
	shown: Connection;
	shownFields: [provider: string, endpoint: string];
	// What the question counted (or that there was nothing to ask about):
	// the server refuses a change that would clear anything else.
	mayClear: string[];
}): Promise<'changed' | 'stale' | 'failed'> {
	const body = new FormData();
	for (const [name, value] of Object.entries(opts.fields)) body.set(name, value);
	body.set(opts.shownFields[0], opts.shown.provider);
	body.set(opts.shownFields[1], opts.shown.endpoint);
	body.set('mayClear', opts.mayClear.join(','));
	const notSaved: ActionResult = {
		type: 'failure',
		status: 500,
		location: page.url.href,
		data: { scope: opts.scope, message: NOT_SAVED }
	};
	let result: ActionResult;
	try {
		const response = await fetch(ownAction(opts.action), {
			method: 'POST',
			headers: { accept: 'application/json', 'x-sveltekit-action': 'true' },
			body,
			signal: AbortSignal.timeout(SAVE_TIME_LIMIT_MS)
		});
		result = deserialize(await response.text());
	} catch {
		result = notSaved;
	}
	if (result.type === 'error' || result.type === 'redirect') result = notSaved;
	const outcome =
		result.type === 'success'
			? 'changed'
			: result.type === 'failure' && result.status === 409
				? 'stale'
				: 'failed';
	await applyAction(result);
	await reloadWithin(() => reloadKeepingTyped(invalidateAll));
	return outcome;
}

// A base URL box's change event also fires when kit's focus reset blurs it
// for a moment while another save lands; that is not the writer leaving the
// box, so the change waits for the real blur.
const heldBoxes = new WeakSet<HTMLInputElement>();
export function onRealChange(box: HTMLInputElement, run: () => void) {
	// A real change event covers a blur the box was waiting for.
	heldBoxes.delete(box);
	queueMicrotask(() => {
		if (!focusIsBeingRestored(box)) {
			run();
			return;
		}
		if (heldBoxes.has(box)) return;
		heldBoxes.add(box);
		box.addEventListener('blur', () => heldBoxes.delete(box) && run(), { once: true });
	});
}

// The origin and host of a URL; both empty for no URL, null for text that
// is not one (the server refuses it, so nothing is cleared).
export function urlParts(url: string): { origin: string; host: string } | null {
	if (!url) return { origin: '', host: '' };
	try {
		// Read once and dropped, so nothing reactive is needed.
		// eslint-disable-next-line svelte/prefer-svelte-reactivity
		const { origin, hostname } = new URL(url);
		return { origin, host: hostname };
	} catch {
		return null;
	}
}

// A change of connection clears what belonged to the old one, so it waits
// until the forms it clears hold no unsaved changes and no save is on its
// way; the form it was made on says so.
// `typed` is a base URL turned down: the box goes back to the stored one,
// so the note names it for the writer to enter again.
export function heldBy(
	forms: { saved: SavedForm; title: string }[],
	on: SavedForm,
	typed?: string
): boolean {
	const held = forms.find(({ saved }) => saved.dirty || saved.saving);
	if (!held) return false;
	const first = held.saved.saving
		? 'Wait for the save to finish'
		: held.saved === on
			? 'Save or discard your changes first'
			: `Save or discard your changes under ${held.title} first`;
	const then = typed
		? `, then enter ${typed} again.`
		: held.saved.saving
			? ', then try again.'
			: '.';
	on.say({ error: first + then });
	return true;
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

// What a section holds that leaving would lose.
export type LeaveState = { unsaved: boolean; saving: boolean };

// The page's one guard for leaving with changes not saved, over every section
// with Save-button forms (they all stay mounted, so more than one may hold
// changes): one question, and one go-ahead that lets the retried navigation
// through. The page calls it from beforeNavigate before anything else; true
// when it holds the navigation. A link that stays on the same path (only the
// query or hash changes) keeps the edits and does not ask, unless the page
// says otherwise (an editor whose item changes with the query). question
// replaces the default wording; prepare runs first and picks the wording from
// its outcome (sending what can still be sent), or answers null when that
// left nothing to lose, and the navigation goes ahead without asking.
export type LeaveQuestion = { title: string; body: string; confirmLabel: string };

export function leaveGuard(
	state: () => LeaveState,
	options: {
		askOnSamePath?: boolean | (() => boolean);
		question?: LeaveQuestion;
		prepare?: () => Promise<LeaveQuestion | null>;
	} = {}
) {
	let confirmed = false;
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
		// After the navigation's other handlers, which answer any open question.
		setTimeout(async () => {
			const prepared = await options.prepare?.();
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
			confirmed = true;
			if (delta) history.go(delta);
			else if (navigation.willUnload || to.origin !== location.origin) location.href = to.href;
			// eslint-disable-next-line svelte/no-navigation-without-resolve -- where the writer was going
			else await goto(to);
		});
		return true;
	};
}
