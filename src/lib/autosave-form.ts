import { applyAction, type ActionResult, type SubmitFunction } from '$app/forms';
import type { BeforeNavigate } from '$app/navigation';
import { browser } from '$app/env';
import { goto, refreshAll } from '$app/navigation';
import { page } from '$app/state';
import { tick } from 'svelte';
import { SvelteSet } from 'svelte/reactivity';
import { SAVE_ORDER_FIELD } from '#lib/autosave-order';
import { focusIsBeingRestored } from '#lib/enhance';
import { limitTime } from '#lib/submit-time-limit';

// Helpers for settings forms that save on change instead of with a button. A
// select or checkbox saves at once; a text field saves when it loses focus
// (the native change event fires on blur). Shared by the account and story
// settings pages.

// Use with `use:enhance`. reset:false leaves each field as the writer left it
// while the reload refreshes the saved values across the page.
// A save that moves the page's own address (a rename) answers with a redirect;
// following it without a reset leaves the writer in the field they moved on to,
// where kit's own redirect would take focus away mid-word. The old address no
// longer exists, so it is replaced in the history.
//
// A form with a rename field posts to the page's id-based address, so a field
// saved while a rename is still in flight does not post to the old slug. Its
// result must not reload the page data at the old address either: that page
// may already be gone, and the rename's redirect reloads the data anyway.
//
// A save that errors (a server fault, or no connection) leaves the page and
// its fields alone: kit would replace the page with its error page, losing
// what the writer typed. The form's FormStatus says it was not saved, and the
// writer's next blur in the form tries again. Leaving the page tries again
// too, and waits for it (see flushBeforeNavigate).
//
// A form sends one save at a time (#1928). Each save posts every field and the
// server keeps whichever it writes last, so two saves in flight at once could
// keep the older text. A submit made while a save is in flight is queued, in
// the order it was made, and the queue goes one save at a time as each
// answers. Each save also posts its form's id and its number, so the server
// keeps them in order even when one the browser gave up on still arrives
// (#1946).
//
// A queued save posts the form as it was when the writer made the change (a
// blur, a pick), not as it is when the save is finally sent: a field still
// being typed in is not saved half-typed, and a half-typed title does not
// rename the page (#1941). It is sent without the browser's field checks,
// which it passed when it was made: a field being typed in now must not stop
// it (#1950). Plain saves queued one after another go as one, with the newest.
//
// A button that posts to another action (formaction) is a press. A press
// saves the form along with what it does (Test connection), so it is queued
// like a save, but never merged into a plain save, and goes after the save
// made before it. A press whose button is gone by the time it is sent goes as
// a plain save. A press marked data-no-autosave saves nothing (Discover
// models): it is sent at once, beside the form's saves, and nothing waits for
// it (#1953). Its button names the scope its failure is shown under
// (data-scope).
//
// Every answer is applied, except as showAnswer says. Only the reload of the
// page data is skipped while more of the form's saves are queued: it would
// put this save's values back over the newer ones on show. A later success
// with nothing queued reloads it. A refusal or an error does not reload: it
// would put the stored values back over the changes that did not land (a box
// the writer unchecked), and with no connection kit may leave the page
// (#1974, #1975). Only a
// refusal with status 409, which says the page data is out of date, reloads
// first (#1966). A rename's redirect is still followed first: the next save's
// reload needs the new address.
//
// A save that has not answered within a time limit is given up on and
// reported as not saved, so it does not hold the form's later saves (#1937).
export const autosaveSubmit: SubmitFunction = ({
	formElement,
	formData,
	cancel,
	submitter,
	controller
}) => {
	let save: Save;
	if (resending?.form === formElement) {
		save = resending.save;
		resending = null;
		for (const key of [...formData.keys()]) formData.delete(key);
		for (const [key, value] of save.data) formData.append(key, value);
	} else {
		const press = submitter && isPressOf(submitter, formElement) ? submitter : null;
		if (formElement.dataset?.editedOnly !== undefined) keepEdited(formElement, formData);
		save = { data: formData, submitter: press, at: edits, seq: ++made, waiting: [] };
		if (awaiting && !press) {
			save.waiting.push(awaiting);
			awaiting = null;
		}
		if (press && 'noAutosave' in press.dataset) {
			if (controller) limitTime(controller, PRESS_TIME_LIMIT_MS);
			return answerPress(formElement, save);
		}
		if (sending.has(formElement)) {
			cancel();
			queue(formElement, save);
			return;
		}
	}
	const plain = save.submitter === null;
	// The server does not hold the form's later saves for a press (see
	// #lib/server/autosave-order).
	formData.set(SAVE_ORDER_FIELD, `${formId(formElement)}.${save.seq}${plain ? '' : '.press'}`);
	sending.add(formElement);
	if (controller) limitTime(controller, plain ? SAVE_TIME_LIMIT_MS : PRESS_TIME_LIMIT_MS);
	const startedAt = browser ? window.location.href : null;
	if (plain) {
		failedSaves.delete(formElement);
		formElement.removeEventListener('focusout', retryOnBlur);
	}
	const renaming = hasUnsavedRename(formElement, formData);
	if (renaming) renamesInFlight += 1;
	savesInFlight += 1;

	const answer = async ({ result, update }: { result: ActionResult; update: Update }) => {
		if (renaming) renamesInFlight -= 1;
		savesInFlight -= 1;
		const queued = queues.get(formElement) ?? [];
		const more = queued.length > 0;
		// A press is not counted as a save of what the writer typed: its action
		// can answer with a failure after the save landed (a failed test).
		// A press whose own step failed after its save landed says so (landed).
		if (result.type === 'success' || (result.type === 'failure' && result.data?.landed === true)) {
			markSaved(formElement, save);
		}
		const stale = result.type === 'failure' && result.status === 409;
		if (stale) forgetStale(formElement);
		if (result.type === 'error') markFailed(formElement);
		else if (plain) {
			// It answers for every field, whatever errored before it.
			failedSaves.delete(formElement);
			unsaved.delete(formElement);
			// A validation failure stored nothing, so what it sent is still unsaved.
			if (result.type !== 'failure') markLanded(formElement, save.at);
		}
		// The server is done with this save, so the next may go, except after a
		// rename until its redirect has been followed.
		if (result.type !== 'redirect') sendNext(formElement);
		const moving = () => renamesInFlight > 0 || redirecting > 0;
		if (result.type === 'error') {
			// A plain save sent after it posts every field again, which clears the
			// failure, and decides whether a held navigation goes on.
			if (!failedSaves.has(formElement)) return;
			const held = leavingTo !== null;
			leavingTo = null;
			if (held) await showNotSaved(formElement, startedAt);
			return;
		}
		if (result.type === 'redirect') {
			const leaving = leavingTo;
			leavingTo = null;
			redirecting += 1;
			try {
				// For a held Back or Forward press the browser is still on the entry it
				// was going to until kit's undo lands; replacing before then would
				// overwrite that entry instead of the old address.
				if (leaving?.delta) await historyRestored;
				const target = leaving && retarget(leaving.url, result.location);
				await reloadKeepingTyped(() =>
					gotoOwn(result.location, { reset: false, replace: true, refreshAll: true })
				);
				// A Back or Forward press goes on through the history, unless the
				// entry it was going to is under the old address too. With a save
				// queued, the navigation is held again until it lands.
				if (leaving && target)
					await goOn({
						url: target,
						delta: target.href === leaving.url.href ? leaving.delta : undefined
					});
			} finally {
				redirecting -= 1;
				sendNext(formElement);
			}
			return;
		}
		const apply = showAnswer(formElement, save, result);
		if (more) {
			// The queued save decides whether a held navigation goes on.
			if (apply) await update({ reset: false, refreshAll: false });
			return;
		}
		if (!apply) {
			if (!moving()) await reloadKeepingTyped(refreshAll);
		} else {
			if (stale && !moving()) await reloadKeepingTyped(refreshAll);
			await reloadKeepingTyped(() =>
				update({ reset: false, refreshAll: moving() ? false : undefined })
			);
		}
		if (stale) showStored(formElement);
		if (result.type !== 'success') leavingTo = null;
		else if (leavingTo && savesInFlight === 0 && unsavedForms().length === 0) continueLeaving();
	};
	return async (opts) => {
		try {
			await answer(opts);
		} finally {
			answered(save, opts.result);
		}
	};
};

type Update = (opts?: { reset?: boolean; refreshAll?: boolean }) => Promise<void>;

// The answer to a press that saves nothing. It holds no save and no
// navigation. While a save of the form is in flight or queued, that save's
// own reload brings the page data; one now would put the stored values back
// over the writer's changes on show.
//
// An error is shown as the press's own failure, under the scope its button
// names (data-scope): applying it would replace the page with kit's error
// page, and the form has nothing unsaved because of it (#1961).
function answerPress(form: HTMLFormElement, press: Save) {
	return async ({ result, update }: { result: ActionResult; update: Update }) => {
		if (result.type === 'error') {
			await applyAction({
				type: 'failure',
				status: result.status ?? 500,
				location: result.location ?? page.url.href,
				data: { scope: press.submitter?.dataset.scope, message: PRESS_FAILED }
			});
			return;
		}
		if (!showAnswer(form, press, result)) return;
		const held = sending.has(form) || renamesInFlight > 0 || redirecting > 0;
		await reloadKeepingTyped(() => update({ reset: false, refreshAll: held ? false : undefined }));
	};
}

// How long a save may take before it is given up on. A press can wait on a
// slow model (Test connection, Discover models), so it gets longer.
export const SAVE_TIME_LIMIT_MS = 30_000;
export const PRESS_TIME_LIMIT_MS = 300_000;

// A save as the writer made it: the form's fields then, the button pressed
// (null for a plain save), the edit count then (see markLanded), and its
// number in the order saves and presses were made.
type Save = {
	data: FormData;
	submitter: HTMLElement | null;
	at: number;
	seq: number;
	// submitAndWait calls waiting for this save's answer.
	waiting: ((result: ActionResult | null) => void)[];
};

// The answer to a save, for the submitAndWait calls waiting on it; null when
// it was never sent.
function answered(save: Save, result: ActionResult | null) {
	for (const resolve of save.waiting.splice(0)) resolve(result);
}

let awaiting: ((result: ActionResult | null) => void) | null = null;

// Saves the form as a plain save and resolves with that save's answer: the
// action's result, an error for no answer in time, or null when the save was
// never sent (the browser's field checks stopped it, or the form left the
// page while it was queued). A save that a later plain save replaces in the
// queue is answered by that one, which carries its fields. A window holding
// fields of the form (Tune) uses it to stay open until its fields are saved.
//
// The browser's field checks are skipped: the caller checks its own fields,
// and a box elsewhere on the form that the writer left invalid must not stop
// this save (the server still refuses what it cannot store).
export function submitAndWait(form: HTMLFormElement): Promise<ActionResult | null> {
	return new Promise((resolve) => {
		awaiting = resolve;
		const noValidate = form.noValidate;
		form.noValidate = true;
		try {
			form.requestSubmit();
		} finally {
			form.noValidate = noValidate;
			if (awaiting === resolve) {
				awaiting = null;
				resolve(null);
			}
		}
	});
}
// Saves and presses made so far, on any form.
let made = 0;
// Forms with a save in flight, and the saves queued behind it.
const sending = new WeakSet<HTMLFormElement>();
const queues = new WeakMap<HTMLFormElement, Save[]>();
// The queued save being sent, for autosaveSubmit to post in place of what the
// form holds now.
let resending: { form: HTMLFormElement; save: Save } | null = null;

// A form's id for the server's save order, new on each page load.
const formIds = new WeakMap<HTMLFormElement, string>();
function formId(form: HTMLFormElement): string {
	let id = formIds.get(form);
	if (!id) formIds.set(form, (id = Math.random().toString(36).slice(2, 12)));
	return id;
}

// What a form's status line shows, for the answers that come after it. Kit
// shows only the newest answer, and the writer must not lose one before they
// could read it.
// - A press's answer (Test connection's reply) or a save's notice (a price
//   cleared) is not replaced by a plain "Saved." from a save made before it
//   was shown (#1940): that save only reloads the page data.
// - A save's notice replaced by the answer to something made before the
//   notice was shown is added to that answer's message (#1949).
// A press's own failure ("Bad key") is never carried: a later press answers
// it (#1948).
type Shown = { at: number; keep: boolean; notice: string | null };
const shown = new WeakMap<HTMLFormElement, Shown>();

// Whether to apply the answer. Adds a carried notice to its message.
function showAnswer(form: HTMLFormElement, save: Save, result: ActionResult): boolean {
	const plain = save.submitter === null;
	const data = result.type === 'success' || result.type === 'failure' ? result.data : undefined;
	const message = typeof data?.message === 'string' && data.message ? data.message : null;
	const last = shown.get(form);
	const before = last !== undefined && save.seq <= last.at;
	if (before && last.keep && plain && result.type === 'success' && !message) return false;
	const carried = data && before ? last.notice : null;
	if (carried) data!.message = message ? `${message} ${carried}` : carried;
	const notice = plain && result.type === 'success' ? (data?.message as string | undefined) : null;
	shown.set(form, {
		at: made,
		keep: !plain || !!notice,
		notice: notice || carried
	});
	return true;
}

function queue(form: HTMLFormElement, save: Save) {
	let queued = queues.get(form);
	if (!queued) queues.set(form, (queued = []));
	const last = queued.at(-1);
	if (save.submitter === null && last?.submitter === null) {
		mergeEdited(form, last, save);
		save.waiting.push(...last.waiting);
		queued[queued.length - 1] = save;
		return;
	}
	queued.push(save);
	// Leaving the page waits for it like a save in flight.
	savesInFlight += 1;
}

// A button of the form that posts to another action (formaction). A button
// that posts to the form's own action is a plain save.
function isPressOf(el: HTMLElement, form: HTMLFormElement): boolean {
	return (
		(el instanceof HTMLButtonElement || el instanceof HTMLInputElement) &&
		el.form === form &&
		el.type === 'submit' &&
		el.hasAttribute('formaction')
	);
}

// Whether a save of the form is queued behind the one in flight. A submit
// function that wraps autosaveSubmit reads it in its result handler before
// calling autosaveSubmit's: that save then skips its reload, so the wrapper
// must not reload either. A wrapper reads what the save posts from formData
// after calling autosaveSubmit: a queued save posts the fields as they were
// when it was made, not what the form holds when it is sent. It calls
// autosaveSubmit before any await of its own, as sendNext expects the save to
// start inside requestSubmit.
export function saveHeld(form: HTMLFormElement): boolean {
	return (queues.get(form)?.length ?? 0) > 0;
}

// Whether a press (Test connection) of the form is queued behind the save in
// flight.
export function pressHeld(form: HTMLFormElement): boolean {
	return queues.get(form)?.some((save) => save.submitter !== null) ?? false;
}

function sendNext(form: HTMLFormElement) {
	sending.delete(form);
	const queued = queues.get(form);
	const next = queued?.shift();
	if (!queued || !next) return;
	if (next.submitter && !(next.submitter.isConnected && isPressOf(next.submitter, form))) {
		next.submitter = null;
	}
	// enhance calls autosaveSubmit inside requestSubmit, so the save is counted
	// again before its queued count is dropped.
	resending = { form, save: next };
	const noValidate = form.noValidate;
	form.noValidate = true;
	try {
		form.requestSubmit(next.submitter);
	} finally {
		form.noValidate = noValidate;
		resending = null;
	}
	savesInFlight -= 1;
	if (!sending.has(form)) {
		savesInFlight -= queued.length;
		for (const dropped of [next, ...queued]) answered(dropped, null);
		queued.length = 0;
		// A form no longer on the page has nothing left to save. One still on it
		// says its change was not saved, and the next blur tries again.
		if (form.isConnected) {
			const held = leavingTo !== null;
			leavingTo = null;
			markFailed(form);
			if (held) void showNotSaved(form, null);
		}
	}
	if (leavingTo && savesInFlight === 0 && savesStarting === 0 && unsavedForms().length === 0)
		continueLeaving();
}

function markFailed(form: HTMLFormElement) {
	failedSaves.add(form);
	unsaved.add(form);
	form.addEventListener('focusout', retryOnBlur, { once: true });
}

// Text typed into a field and not yet saved survives a reload of the page
// data (#1896). Svelte leaves a hydrated field's value unknown to itself, so
// the first reload after the page loads writes the stored value back into the
// field whatever was typed there since: a save landing while the writer types
// in the next field, or any other reload, would wipe it. Each text field's
// last typed value is kept from its input events, which a value set by code
// does not fire, so a field the reload changed away from it was overwritten,
// and is put back with its caret. A field the page's own code changed before
// the reload (a box it clears after use) is left as it is, and text a save has
// landed is left to the reload, which may show it as the server stored it.
// Text whose save is still in flight or failed is put back like unsent text
// (#1907): a failed save does not reload, so the next reload from another
// form would write the old value back, and the retry would then save that.
type Typed = { value: string; start: number | null; end: number | null; edit: number };
const typed = new Map<HTMLInputElement | HTMLTextAreaElement, Typed>();
// Counts the writer's edits. A form remembers the count its newest landed
// save was sent at; edits up to it are stored.
let edits = 0;
const landedAt = new WeakMap<HTMLFormElement, number>();

function markLanded(form: HTMLFormElement, sentAt: number) {
	if (sentAt > (landedAt.get(form) ?? 0)) landedAt.set(form, sentAt);
}

if (browser) {
	for (const type of ['focusin', 'pointerdown']) {
		document.addEventListener(type, (event) => noteShown(event.target as Element | null), true);
	}
	document.addEventListener(
		'change',
		(event) => markEdited(event.target as Element | null, 'change'),
		true
	);
	document.addEventListener(
		'input',
		(event) => {
			const field = event.target as Element | null;
			markEdited(field, 'input');
			if (!isTypedField(field)) return;
			edits += 1;
			if (!typed.has(field)) forgetGone();
			typed.set(field, {
				value: field.value,
				start: field.selectionStart,
				end: field.selectionEnd,
				edit: edits
			});
		},
		true
	);
}

// A form marked data-edited-only posts only the fields the writer edited
// since a save carrying them landed, and its hidden fields, and its server
// writes only what is posted. A tab loaded earlier then never puts back a
// value it did not touch, and per field the last edit to land wins. An edit
// stays marked until a save that carried it lands: after a save that failed,
// was refused, or whose answer was lost, the next save sends it again while
// the field is still on the form. A mark never outlives the control that made
// it: once that control or its field has left the form, the edit goes, saved
// or not, even if a control of the same name comes back (a Tune window
// reopened). A window that holds fields (Tune) waits for its own save to land
// before it closes (submitAndWait).
//
// A refusal with status 409 says the page was out of date, and the writer
// makes the change again: every edit of the form goes, and its fields show
// the stored values the reload brings (forgetStale, showStored). A password
// box (an API key) keeps its text and edit: its page decides what happens to
// a key typed for a connection the page no longer shows.
//
// A control whose edit stands for other named fields (a slider beside its
// number box, one box of a price pair) names them in data-edits: one name,
// or a JSON array of names when a name may hold a space (a model id). A
// control whose change makes an earlier edit of another field meaningless (a
// new embeddings model, for a price sent for the old one) names that field in
// data-drops-edits, and its mark goes when the control's change event fires,
// which a text box fires only when its value really changed.
type Mark = { at: number; control: Element };
const edited = new WeakMap<HTMLFormElement, Map<string, Mark>>();

function namesIn(attribute: string | undefined): string[] {
	if (!attribute?.startsWith('[')) return attribute ? [attribute] : [];
	try {
		const names: unknown = JSON.parse(attribute);
		if (Array.isArray(names)) return names.filter((name) => typeof name === 'string' && name);
	} catch {
		// Not a list: no names.
	}
	return [];
}

function markEdited(target: Element | null, type: string) {
	// A form control: an input, a select or a textarea.
	const field = target as Partial<HTMLInputElement> | null;
	const form = field?.form;
	if (!form || form.dataset?.editedOnly === undefined) return;
	const names = field.dataset?.edits
		? namesIn(field.dataset.edits)
		: field.name
			? [field.name]
			: [];
	if (names.length === 0) return;
	let marks = edited.get(form);
	if (!marks) edited.set(form, (marks = new Map()));
	edits += 1;
	if (type === 'change') for (const name of namesIn(field.dataset?.dropsEdits)) marks.delete(name);
	for (const [name, mark] of [...marks]) if (!mark.control.isConnected) marks.delete(name);
	for (const name of names) marks.set(name, { at: edits, control: field as Element });
}

function keepEdited(form: HTMLFormElement, data: FormData) {
	const marks = edited.get(form) ?? new Map<string, Mark>();
	for (const name of new Set(data.keys())) {
		const field = form.elements.namedItem(name);
		const hidden = field instanceof HTMLInputElement && field.type === 'hidden';
		if (!hidden && !marks.has(name)) data.delete(name);
	}
	for (const [name, mark] of [...marks]) {
		const field = form.elements.namedItem(name);
		if (!field || !mark.control.isConnected) {
			marks.delete(name);
			data.delete(name);
		}
		// An unchecked box posts nothing.
		else if (!data.has(name) && field instanceof HTMLInputElement && field.type === 'checkbox')
			data.set(name, '');
	}
}

// A plain save that replaces a queued one also carries the edits only the
// replaced one had, unless an edit since made one meaningless
// (data-drops-edits).
function mergeEdited(form: HTMLFormElement, replaced: Save, save: Save) {
	if (form.dataset?.editedOnly === undefined) return;
	const marks = edited.get(form);
	for (const name of new Set(replaced.data.keys())) {
		if (save.data.has(name)) continue;
		if (form.elements.namedItem(name) && !marks?.has(name)) continue;
		for (const value of replaced.data.getAll(name)) save.data.append(name, value);
	}
}

// The marks of the edits a landed save carried; an edit made since stays.
function markSaved(form: HTMLFormElement, save: Save) {
	const marks = edited.get(form);
	if (!marks) return;
	for (const name of save.data.keys()) {
		if ((marks.get(name)?.at ?? Infinity) > save.at) continue;
		marks.delete(name);
		// What the field holds now is what is stored.
		const field = form.elements.namedItem(name);
		if (isControl(field)) rendered.set(field, snapshot(field));
	}
}

// What each control of a data-edited-only form showed before the writer
// edited it: the stored value as the page last rendered it, kept up to date
// as saves land and reloads write new stored values in. Recorded when the
// writer first reaches the control (focus or a press on it).
type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
type Rendered = { value: string; checked: boolean };
const rendered = new Map<Control, Rendered>();

function isControl(el: unknown): el is Control {
	return (
		el instanceof HTMLInputElement ||
		el instanceof HTMLTextAreaElement ||
		(typeof HTMLSelectElement !== 'undefined' && el instanceof HTMLSelectElement)
	);
}

function snapshot(field: Control): Rendered {
	return { value: field.value, checked: 'checked' in field && field.checked };
}

function noteShown(target: Element | null) {
	if (!isControl(target) || target.form?.dataset.editedOnly === undefined) return;
	if (!rendered.has(target)) rendered.set(target, snapshot(target));
}

// A 409 on a data-edited-only form: its edits go, but for a password box's,
// and typed text is left to the reload.
function forgetStale(form: HTMLFormElement) {
	if (form.dataset?.editedOnly === undefined) return;
	forgetEdits(form, (name) => {
		const field = form.elements.namedItem(name);
		return !(field instanceof HTMLInputElement && field.type === 'password');
	});
	markLanded(form, edits);
}

// After the reload a 409 brings: each control the writer changed shows the
// stored value again. A reload writes a control only when the stored value
// itself changed, so one that still holds the writer's text is put back.
function showStored(form: HTMLFormElement) {
	if (form.dataset?.editedOnly === undefined) return;
	for (const element of form.elements) {
		if (!isControl(element) || element.type === 'password' || element.type === 'hidden') continue;
		const stored = rendered.get(element);
		if (!stored) continue;
		if (element.value !== stored.value) element.value = stored.value;
		if ('checked' in element && element.checked !== stored.checked)
			element.checked = stored.checked;
		if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)
			typed.delete(element);
	}
}

// Forgets the edits of the fields `drop` names, leaving the fields as they
// are: the page puts back what the reload shows (a role pick after a 409).
export function forgetEdits(form: HTMLFormElement, drop: (name: string) => boolean) {
	const marks = edited.get(form);
	for (const name of [...(marks?.keys() ?? [])]) if (drop(name)) marks!.delete(name);
}

// Empties the fields `drop` names, with their edits and typed text, once
// the server has cleared what they hold (a change of connection), so nothing
// typed for the old one is posted under the new one.
export function clearEdits(form: HTMLFormElement, drop: (name: string) => boolean) {
	forgetEdits(form, drop);
	for (const element of form.elements) {
		const field = element as HTMLInputElement;
		if (!field.name || field.type === 'hidden' || !drop(field.name)) continue;
		field.value = '';
		typed.delete(field);
	}
}

function forgetGone() {
	for (const field of typed.keys()) if (!field.isConnected) typed.delete(field);
	for (const field of rendered.keys()) if (!field.isConnected) rendered.delete(field);
}

// Runs a reload of the page data (an enhance update, invalidateAll, a goto)
// and puts back unsaved typed text it overwrote. Use it for any reload on a
// page with autosaving forms. Pass the form a submit button just saved as
// `landed`, so its fields show what the reload gives them (a reset form stays
// empty).
export async function reloadKeepingTyped<T>(
	reload: () => Promise<T>,
	landed?: HTMLFormElement
): Promise<T> {
	if (!browser) return reload();
	if (landed) markLanded(landed, edits);
	forgetGone();
	const before = new Map([...typed.keys()].map((field) => [field, field.value]));
	const shownBefore = new Map([...rendered.keys()].map((field) => [field, snapshot(field)]));
	const result = await reload();
	// A control the reload wrote into shows the stored value now.
	for (const [field, was] of shownBefore) {
		const now = snapshot(field);
		if (now.value !== was.value || now.checked !== was.checked) rendered.set(field, now);
	}
	for (const [field, last] of typed) {
		if (!field.isConnected) {
			typed.delete(field);
			continue;
		}
		if (field.value === last.value || field.value === before.get(field)) continue;
		if (field.form && last.edit <= (landedAt.get(field.form) ?? 0)) continue;
		field.value = last.value;
		if (document.activeElement === field && last.start !== null) {
			field.setSelectionRange(last.start, last.end ?? last.start);
		}
	}
	return result;
}

// An autosaving form's action, on the page the form is on. A save that a Back
// or Forward press starts runs after the browser has already moved to the
// entry it was going to, so a relative `?/action` would post to that page,
// which may be another story's settings with the same action. A form whose
// page can be renamed posts to its id-based address instead.
export function ownAction(name: string): string {
	return `${page.url.pathname}?/${name}`;
}

// Forms whose last save errored; FormStatus shows the failure.
export const failedSaves = new SvelteSet<HTMLFormElement>();
// Forms whose change has not landed since a save errored, including while it
// is being tried again.
const unsaved = new Set<HTMLFormElement>();
export const NOT_SAVED = 'Your change was not saved. Check your connection and try again.';
const PRESS_FAILED = 'Something went wrong. Check your connection and try again.';

// The writer tried to leave and was held, so show them why: back on the
// section the form sits on, if they have since moved off it, with the message
// scrolled into view.
async function showNotSaved(form: HTMLFormElement, startedAt: string | null) {
	if (!form.isConnected) return;
	if (startedAt && startedAt !== window.location.href && form.checkVisibility?.() === false) {
		await gotoOwn(startedAt, { reset: false });
	}
	await tick();
	form.querySelector('.fs-error')?.scrollIntoView({ block: 'nearest' });
}

// A blur inside a part of the form that saves its fields on its own (the Tune
// window, marked data-saved-apart) does not retry the form's save: it would
// send that part's edits before the writer is done with them.
function retryOnBlur(event: FocusEvent) {
	const form = event.currentTarget as HTMLFormElement;
	if (event.target instanceof Element && event.target.closest('[data-saved-apart]')) {
		form.addEventListener('focusout', retryOnBlur, { once: true });
		return;
	}
	if (failedSaves.has(form) && event.target instanceof Element) {
		saveUnlessRefocused(form, event.target);
	}
}

// Use as a form's onchange handler: any control change submits the form. A
// control marked data-no-autosave only changes the view (a filter box), so its
// changes do not save.
//
// A typed field's change event also fires when another field's save lands and
// kit's focus reset blurs it for a moment (keepEditorFocus puts it back). That
// is not the writer leaving the field, so it does not save half a word; the
// field is marked and saves on its next real blur instead.
export function autosubmitForm(event: Event & { currentTarget: HTMLFormElement }) {
	const control = event.target as HTMLElement | null;
	if (control?.dataset && 'noAutosave' in control.dataset) return;
	const form = event.currentTarget;
	if (!isTypedField(control)) {
		form.requestSubmit();
		return;
	}
	// A real change event covers a save the field was holding.
	held.delete(control);
	saveUnlessRefocused(form, control);
}

// Fields whose save waits for their next real blur.
const held = new WeakSet<Element>();

const NOT_TYPED = new Set(['checkbox', 'radio', 'file', 'range', 'color', 'hidden']);
function isTypedField(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
	return (
		el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !NOT_TYPED.has(el.type))
	);
}

// The reset's focusout comes after the change event in the same task, so a
// microtask sees whether this blur is the writer's or the reset's.
function saveUnlessRefocused(form: HTMLFormElement, field: Element) {
	savesStarting += 1;
	queueMicrotask(() => {
		savesStarting -= 1;
		if (!focusIsBeingRestored(field)) {
			form.requestSubmit();
			return;
		}
		if (held.has(field)) return;
		held.add(field);
		const onBlur = () => {
			// A change event on this blur saves it already.
			if (!held.has(field)) return;
			held.delete(field);
			saveUnlessRefocused(form, field);
		};
		// After the change event, which fires before blur.
		field.addEventListener('blur', onBlur, { once: true });
	});
}

// A title or name field marked data-renames sets the page's own slug. Read
// from what the save posts, which for a queued save is not what the field
// holds now.
function hasUnsavedRename(form: HTMLFormElement, data: FormData): boolean {
	return [...form.querySelectorAll<HTMLInputElement>('input[data-renames]')].some((input) => {
		const value = data.get(input.name);
		return (
			typeof value === 'string' && value.trim() !== '' && value.trim() !== input.defaultValue.trim()
		);
	});
}

let renamesInFlight = 0;
let savesInFlight = 0;
// Saves a blur has asked for, which start in a microtask (saveUnlessRefocused).
let savesStarting = 0;
// Rename redirects still being followed.
let redirecting = 0;
// Where the writer was going when a save was still in flight, and for a Back
// or Forward press, how far through the history.
type Leaving = { url: URL; delta?: number };
let leavingTo: Leaving | null = null;
// Kit undoes a held Back or Forward press with a history step of its own,
// which has to land before the press is replayed.
let historyRestored: Promise<void> = Promise.resolve();
// Navigations this module makes on the same page (the rename's redirect, back
// to the section a failed form sits on), which flushBeforeNavigate lets through.
let ownNavigations = 0;

async function gotoOwn(url: string, opts: Parameters<typeof goto>[1]) {
	ownNavigations += 1;
	try {
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- the action's own redirect, or the page the save started on
		await goto(url, opts);
	} finally {
		ownNavigations -= 1;
	}
}

function continueLeaving() {
	const leaving = leavingTo;
	leavingTo = null;
	if (leaving) void goOn(leaving);
}

async function goOn({ url, delta }: Leaving) {
	if (delta) {
		await historyRestored;
		history.go(delta);
		return;
	}
	// eslint-disable-next-line svelte/no-navigation-without-resolve -- where the writer was going
	await goto(url);
}

function holdLeaving(navigation: BeforeNavigate, url: URL) {
	const delta = navigation.type === 'popstate' ? navigation.delta : undefined;
	leavingTo = { url, delta };
	if (delta) {
		historyRestored = new Promise((resolve) =>
			window.addEventListener('popstate', () => resolve(), { once: true })
		);
	}
}

// The target with the page's old slug swapped for the new one: the first path
// segment where the current address and the redirect differ. Only a target
// under the same path up to that segment is the same work: a story and a
// universe can share a slug.
function retarget(target: URL, location: string): URL {
	const from = window.location.pathname.split('/');
	const to = new URL(location, window.location.href).pathname.split('/');
	const at = from.findIndex((segment, i) => segment !== to[i]);
	const parts = target.pathname.split('/');
	if (
		target.origin !== window.location.origin ||
		at < 0 ||
		from.slice(0, at + 1).some((segment, i) => parts[i] !== segment)
	)
		return target;
	parts[at] = to[at];
	const next = new URL(target);
	next.pathname = parts.join('/');
	return next;
}

// Save a still-focused field before navigating away or closing the page, so
// leaving from inside a field does not lose the edit. Wire it to
// `beforeNavigate` and to the window's pagehide event.
export function flushFocusedField() {
	if (browser) (document.activeElement as HTMLElement | null)?.blur?.();
}

// A form that is gone can no longer be saved, so it does not hold the writer
// on the page.
function unsavedForms(): HTMLFormElement[] {
	for (const form of unsaved) if (!form.isConnected) unsaved.delete(form);
	return [...unsaved];
}

// flushFocusedField for an autosaving settings page, wired to `beforeNavigate`.
//
// Leaving while a save is in flight, or about to start (a link clicked
// straight from an edited field saves it on the way), would lose the change
// if that save failed, so the navigation waits for it and goes on only if it
// lands. If it fails the page stays with its message. A save that moves the
// page's own address (a rename) first replaces the old address in the
// history, then goes on to the target at the new address (see autosaveSubmit).
// A held Back or Forward press goes on as a history step, not a new entry.
//
// Leaving while a save has already failed waits too, while the save is tried
// again. Closing the tab or leaving the app cannot wait, so the browser asks
// first.
export function flushBeforeNavigate(navigation: BeforeNavigate) {
	// The rename's own redirect, or back to a failed form (see gotoOwn). A
	// field the writer has moved on to keeps focus, and saves when they leave
	// it, to the new address. Any other goto is held like a link, even on the
	// same route: the command palette can open another universe's page there.
	if (navigation.type === 'goto' && ownNavigations > 0) return;
	if (!browser) return;
	const failed = unsavedForms().length > 0;
	if (failed) {
		navigation.cancel();
		flushFocusedField();
		if (navigation.type === 'leave' || !navigation.to) return;
		holdLeaving(navigation, navigation.to.url);
		// A form whose retry is already saving (the blur that started this
		// navigation retries its form) is waited for; the rest are sent again.
		queueMicrotask(() =>
			queueMicrotask(() => {
				for (const form of unsavedForms()) if (failedSaves.has(form)) form.requestSubmit();
			})
		);
		return;
	}
	flushFocusedField();
	if (savesInFlight === 0 && savesStarting === 0) return;
	navigation.cancel();
	if (navigation.type === 'leave' || !navigation.to) return;
	holdLeaving(navigation, navigation.to.url);
	// The blur's save starts in a microtask (saveUnlessRefocused). If none
	// started (a field held for its next blur), go on now.
	queueMicrotask(() =>
		queueMicrotask(() => {
			if (savesInFlight === 0 && savesStarting === 0) continueLeaving();
		})
	);
}

// autosaveSubmit for a form with a key box. Once a key is stored the box
// empties, so it is never sent again with a later save; the placeholder then
// says a key is saved. Only the save that carried the key empties it, and only
// while the box still holds that key: an earlier save that lands late must not
// empty a key typed after it was sent. `stored` says whether a result stored
// the key.
export function savingKey(name: string, stored: (result: ActionResult) => boolean): SubmitFunction {
	return async (input) => {
		const after = await autosaveSubmit(input);
		// Queued behind the save in flight.
		if (typeof after !== 'function') return;
		// Read after autosaveSubmit, which puts a queued save's fields in place.
		const sent = input.formData.get(name);
		return async (opts) => {
			await after(opts);
			const field = input.formElement.elements.namedItem(name);
			if (
				typeof sent === 'string' &&
				sent !== '' &&
				field instanceof HTMLInputElement &&
				field.value === sent &&
				stored(opts.result)
			) {
				field.value = '';
			}
		};
	};
}
