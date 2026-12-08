<script lang="ts">
	import { ROLE_META } from '#lib/assistant-roles';
	import { page } from '$app/state';
	import type { ResolvedPathname } from '$app/types';
	import { withQuery } from '#lib/href';
	import { resolve } from '$app/paths';
	import { enhance, focusIsBeingRestored } from '#lib/enhance';
	import { applyAction, deserialize, type ActionResult, type SubmitFunction } from '$app/forms';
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
	import { limitTime } from '#lib/submit-time-limit';
	import { CONNECTION_CLEAR_PHRASE, type ConnectionClear } from '#lib/assistant-connection';
	import {
		usageRowCostUsd,
		usageTotalPhrase,
		type TokenPrice,
		type UsageCostRow
	} from '#lib/assistant-cost';
	import { askConfirm } from '#lib/confirm.svelte';
	import {
		apiErrorMessage,
		formatDateTime,
		formatNumber,
		listPhrase,
		pluralSuffix,
		spentPhrase
	} from '#lib/format';
	import { goto, invalidateAll, type BeforeNavigate } from '$app/navigation';
	import { trackedJobs } from '#lib/activity.svelte';
	import { startEmbeddingsIndex } from '#lib/assistant-actions';
	import {
		patchRoleTuning,
		resolveRoleModel,
		type AssistantRole,
		type RoleTuning
	} from '#lib/assistant-tuning';
	import FormStatus from '#lib/components/FormStatus.svelte';
	import HelpLink from '#lib/components/HelpLink.svelte';
	import RoleTuningModal from '#lib/components/RoleTuningModal.svelte';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	type Connection = { provider: string; endpoint: string };
	const sameConnection = (a: Connection, b: Connection) =>
		a.provider === b.provider && a.endpoint === b.endpoint;

	// The key box of a form whose fields belong to a connection. A key is for
	// the connection the page showed when the box was first typed into, and a
	// save that carries it posts that connection as the shown one (#2004), so
	// the server refuses it with a 409 if another is stored by then. Once the
	// page shows another stored connection, by any route, a key typed for
	// another one is emptied and the hint says so (#1990).
	function keyBox(opts: {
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
	type KeyBox = ReturnType<typeof keyBox>;

	type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
	const isControl = (el: unknown): el is Control =>
		el instanceof HTMLInputElement ||
		el instanceof HTMLSelectElement ||
		el instanceof HTMLTextAreaElement;

	// A reload of the page data, given up on after the save time limit so a
	// form never stays held.
	async function reloadWithin(reload: () => Promise<unknown>) {
		await Promise.race([
			reload(),
			new Promise((resolve) => setTimeout(resolve, SAVE_TIME_LIMIT_MS))
		]);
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
	function savedForm(opts: {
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
	type SavedForm = ReturnType<typeof savedForm>;

	// What a form's status line shows: the form's own note (a save with no
	// answer, a change it turned down, edits that went) over the action's
	// answer. "Saved." is not shown beside changes made since; a press's
	// answer (Test connection, Discover models) is.
	type Said = string | null | false | 0 | undefined;

	function statusOf(saved: SavedForm, error: Said, success: Said, answer: Said = null) {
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
	async function changeConnection(opts: {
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

	// A change of connection clears what belonged to the old one, so it waits
	// until the forms it clears hold no unsaved changes and no save is on its
	// way; the form it was made on says so.
	// `typed` is a base URL turned down: the box goes back to the stored one,
	// so the note names it for the writer to enter again.
	function heldBy(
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
	function onConnectionChange(connection: () => string, run: () => void) {
		let last = untrack(connection);
		$effect(() => {
			const now = connection();
			if (now === last) return;
			last = now;
			untrack(run);
		});
	}

	// A custom base URL box's change event also fires when kit's focus reset
	// blurs it for a moment while another save lands; that is not the writer
	// leaving the box, so the change waits for the real blur.
	const heldBoxes = new WeakSet<HTMLInputElement>();
	function onRealChange(box: HTMLInputElement, run: () => void) {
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

	function hasParams(params: Record<string, unknown> | undefined): boolean {
		return !!params && Object.keys(params).length > 0;
	}

	// The origin and host of a URL; both empty for no URL, null for text that
	// is not one (the server refuses it, so nothing is cleared).
	function urlParts(url: string): { origin: string; host: string } | null {
		if (!url) return { origin: '', host: '' };
		try {
			const parsed = new URL(url);
			return { origin: parsed.origin, host: parsed.hostname };
		} catch {
			return null;
		}
	}

	// The Assistant's kill switch reads inverted: engaged (checked) means off.
	const assistantOff = $derived(!data.assistant.enabled);

	// The model dropdowns offer whatever the last discovery returned, unioned with
	// any model already chosen, so a saved pick always shows even before a refresh.
	// A filter box narrows large catalogues (OpenRouter lists hundreds); saved
	// picks always stay in the list so a save never silently drops one.
	type DiscoveredModel = {
		id: string;
		pricing?: { prompt: number; completion: number };
		contextLength?: number;
	};
	const savedModels = $derived(data.assistant.models);

	// Per-role tuning. Every control for it lives in the modal, which the row's
	// Tune button opens; the row carries a summary so the table still says what
	// each role is set to without opening anything.
	const savedTuning = $derived(data.assistant.tuning);
	// Tune changes Done handed over, by field name: unsaved changes of the
	// Models form, posted with its Save from hidden fields.
	let tuneEdits = $state<Record<string, string>>({});
	function tuningOf(role: AssistantRole): RoleTuning {
		return patchRoleTuning(savedTuning[role], role, (name) => tuneEdits[name]);
	}
	// What the row shows next to its Tune button: only the settings this
	// provider reads, so it matches what the modal offers. Values stored for the
	// other provider stay untouched and unlisted.
	function tuningSummary(role: AssistantRole): string {
		const tuning = tuningOf(role);
		const parts: string[] = [];
		if (tuning.thinking === true) parts.push('Thinking on');
		if (tuning.thinking === false) parts.push('Thinking off');
		if (anthropicShown) {
			if (tuning.effort) parts.push(`Effort ${tuning.effort}`);
		} else if (tuning.temperature !== undefined) {
			parts.push(`Temperature ${tuning.temperature}`);
		}
		if (tuning.maxTokens) parts.push(`${formatNumber(tuning.maxTokens)} tokens`);
		if (extraParamsShown && tuning.extraParams) parts.push('Extra settings');
		const summary = parts.length > 0 ? parts.join(', ') : 'Defaults';
		const unsaved = Object.keys(tuneEdits).some((name) => name.startsWith(`${role}-`));
		return unsaved ? `${summary} (not saved)` : summary;
	}

	// The role whose tuning modal is open. Done hands the fields edited there
	// to the Models form as unsaved changes; Save posts them.
	let tuningRole = $state<(typeof ROLE_META)[number] | null>(null);
	let tuningModal = $state<ReturnType<typeof RoleTuningModal>>();
	let modelsForm = $state<HTMLFormElement>();
	// Another stored connection while the window holds changes opens it again
	// on the stored settings with a notice: the writer makes the change again.
	let tuningNotice = $state<string | null>(null);
	let tuningOpened = $state(0);
	const TUNING_MOVED =
		'The provider or base URL was changed somewhere else, such as in another tab. Check these settings and make your change again.';
	function openTuning(role: (typeof ROLE_META)[number]) {
		tuningNotice = null;
		tuningRole = role;
	}
	function applyTuning(edits: Record<string, string>) {
		tuneEdits = { ...tuneEdits, ...edits };
		modelsSave.mark(Object.keys(edits));
	}
	function closeTuning() {
		const role = tuningRole;
		tuningRole = null;
		// Back to the role's Tune button, which a rebuild may have replaced.
		void tick().then(() => {
			if (role) modelsForm?.querySelector<HTMLElement>(`[data-tune="${role.id}"]`)?.focus();
		});
	}

	// A discovery result must outlive the action data that carried it: the
	// next save would otherwise wipe the list after the first pick.
	// It belongs to the connection it ran on, which its answer names, and goes
	// once the page shows another, however that came in (a reload, a reply
	// that was lost). An answer for a connection the page no longer shows is
	// dropped before it is shown (#2015).
	let discoveredModels = $state<DiscoveredModel[]>([]);
	let discoveredFor: string | null = null;
	const connectionShown = $derived(`${data.assistant.provider} ${data.assistant.endpoint}`);
	$effect(() => {
		if (form?.scope === 'assistant-discover' && 'models' in form) {
			discoveredModels = form.models as DiscoveredModel[];
			discoveredFor = form.connection as string;
		}
	});
	$effect(() => {
		if (discoveredFor !== null && discoveredFor !== connectionShown) {
			discoveredModels = [];
			discoveredFor = null;
		}
	});
	// Discover models saves nothing, so it goes whatever the form holds and
	// leaves its edits alone. It is not a save: no answer is said as its own
	// failure.
	function withDiscover(submit: SubmitFunction): SubmitFunction {
		return (input) => {
			if (input.submitter?.dataset.scope !== 'assistant-discover') return submit(input);
			limitTime(input.controller, PRESS_TIME_LIMIT_MS);
			return async ({ result, update }) => {
				if (result.type === 'error') {
					await applyAction({
						type: 'failure',
						status: 500,
						location: page.url.href,
						data: {
							scope: 'assistant-discover',
							message: 'Something went wrong. Check your connection and try again.'
						}
					});
					return;
				}
				if (result.type === 'success' && result.data?.connection !== connectionShown) return;
				await update({ reset: false });
			};
		};
	}
	let modelFilter = $state('');
	const modelOptions = $derived.by(() => {
		const filter = modelFilter.trim().toLowerCase();
		// A pick not saved yet stays listed, though the stored pick it was
		// listed for changed meanwhile.
		const saved = [
			...Object.values(savedModels),
			...ROLE_META.map((role) => modelsSave.pending(role.id))
		].filter((m): m is string => !!m);
		// A provider with verified ids offers them before any discovery.
		const suggested = Object.values(data.modelGuide.providers[selectedProvider])
			.map((tier) => tier.id)
			.filter((id): id is string => !!id);
		// The filter hides options rather than removing them, so a pick not
		// saved yet stays picked while the writer filters on.
		return [...new Set([...discoveredModels.map((m) => m.id), ...suggested, ...saved])].map(
			(id) => ({
				id,
				hidden: !!filter && !saved.includes(id) && !id.toLowerCase().includes(filter)
			})
		);
	});
	// Per-token prices: what the endpoint reported at the last discovery (or the
	// one just run), with anything typed here laid over it.
	const discoveredPricing = $derived({
		...(data.assistant.modelPricing ?? {}),
		...Object.fromEntries(discoveredModels.filter((m) => m.pricing).map((m) => [m.id, m.pricing!]))
	} as Record<string, TokenPrice>);
	const manualPricing = $derived(
		(data.assistant.modelPricingManual ?? {}) as Record<string, TokenPrice>
	);
	const modelPricing = $derived({ ...discoveredPricing, ...manualPricing });
	// An edit of either price box marks both (data-edits), so a pair is always
	// posted whole. A model id may hold a space, so the names go as a list.
	function priceEdits(model: string): string {
		return JSON.stringify([`price-in-${model}`, `price-out-${model}`]);
	}
	// A stored per-token price back as the dollars per million tokens that were
	// typed, without the rounding noise of the division.
	function perMillionValue(perToken: number | undefined): string {
		return perToken === undefined ? '' : String(Number((perToken * 1_000_000).toPrecision(12)));
	}
	function perMillion(perToken: number): string {
		const value = perToken * 1_000_000;
		return `$${value >= 100 ? value.toFixed(0) : value.toFixed(2)}`;
	}
	// Context windows: what the endpoint reported at the last discovery (or the
	// one just run), with anything typed here laid over it.
	const discoveredContext = $derived({
		...(data.assistant.modelContext ?? {}),
		...Object.fromEntries(
			discoveredModels.filter((m) => m.contextLength).map((m) => [m.id, m.contextLength!])
		)
	} as Record<string, number>);
	const manualContext = $derived(
		(data.assistant.modelContextManual ?? {}) as Record<string, number>
	);
	function contextWindow(id: string): number | undefined {
		return manualContext[id] ?? discoveredContext[id];
	}
	// The models with a context field and price boxes: every model a role runs
	// on right now, picked or not, and every model chosen on a universe or a
	// story. With Claude a role nobody picked a model for runs on its suggested
	// one, and that one needs a price like any other.
	const chosenModels = $derived([
		...new Set([
			...ROLE_META.map((role) => runningModel(role.id)).filter(Boolean),
			...data.scopeModels
		])
	]);
	function modelLabel(id: string): string {
		const price = modelPricing[id];
		const tokens = contextWindow(id);
		const parts = [
			price
				? `${perMillion(price.prompt)} in / ${perMillion(price.completion)} out per 1M tokens`
				: '',
			tokens ? `${formatNumber(tokens)} token context` : ''
		].filter(Boolean);
		return parts.length > 0 ? `${id} (${parts.join(', ')})` : id;
	}
	// A row's cost at the same cache rates the spend cap uses, at the price
	// stored on the row and the rates of the provider it went to. A row from
	// before those were stored falls back to the current price list and the
	// saved provider.
	const savedProvider = $derived(data.assistant.provider);
	function usageCost(row: UsageCostRow) {
		return usageRowCostUsd(modelPricing, row, savedProvider);
	}
	const usageTotal = $derived(
		usageTotalPhrase(modelPricing, data.assistantUsage.byModel, savedProvider)
	);

	// The usage log pages through ?usage=N on the assistant section.
	function usagePageHref(n: number): ResolvedPathname {
		const base = resolve('/account/[[section]]', { section: 'assistant' });
		return n > 0 ? withQuery(base, { usage: n }) : base;
	}

	// The provider picker: a preset prefills and locks the endpoint URL (the
	// server stores the preset's URL regardless); custom keeps the free field.
	// While a change is posting, the form shows the provider it changes to.
	let assistantChanging = $state<{
		provider: PageData['assistant']['provider'];
		endpoint: string;
	} | null>(null);
	const selectedProvider = $derived(assistantChanging?.provider ?? data.assistant.provider);
	const activePreset = $derived(data.providers.find((p) => p.id === selectedProvider));
	// Which provider the form is showing, so every provider-specific control
	// appears and disappears together while a change is posting.
	const anthropicShown = $derived(selectedProvider === 'anthropic');
	// Extra request settings only reach an OpenAI-compatible endpoint; the Claude
	// provider has its own controls and ignores them, so the boxes stay hidden.
	const extraParamsShown = $derived(!anthropicShown);
	let identityForm = $state<HTMLFormElement>();
	let apiKeyField = $state<HTMLInputElement>();
	let endpointBox = $state<HTMLInputElement>();
	let endpointForm = $state<HTMLFormElement>();
	const assistantKey = keyBox({
		name: 'apiKey',
		shownFields: ['shownProvider', 'shownEndpoint'],
		shown: () => ({ provider: data.assistant.provider, endpoint: data.assistant.endpoint })
	});
	const ASSISTANT_MOVED =
		'The provider or base URL was changed somewhere else, such as in another tab. Your unsaved changes to models, prices and extra settings were dropped. Make them again for the settings shown now.';
	const identitySave = savedForm({ form: () => identityForm });
	const endpointSave = savedForm({
		form: () => endpointForm,
		always: ['shownProvider', 'shownEndpoint'],
		key: { box: assistantKey, field: () => apiKeyField },
		bound: { names: (name) => name === 'extraParams', note: ASSISTANT_MOVED },
		busy: () => assistantChanging !== null
	});
	const roleIds = new Set<string>(ROLE_META.map((role) => role.id));
	const modelsSave = savedForm({
		form: () => modelsForm,
		always: ['shownProvider', 'shownEndpoint'],
		bound: {
			names: (name) =>
				roleIds.has(name) || name.startsWith('price-') || name.endsWith('-extraParams'),
			note: ASSISTANT_MOVED
		},
		busy: () => assistantChanging !== null,
		onCleared: () => (tuneEdits = {}),
		// The models whose price a save left unfinished keep their price edits.
		unfinished: (data) =>
			(Array.isArray(data?.unfinished) ? (data.unfinished as string[]) : []).flatMap((model) => [
				`price-in-${model}`,
				`price-out-${model}`
			])
	});
	const assistantForms = [
		{ saved: endpointSave, title: 'Endpoint' },
		{ saved: modelsSave, title: 'Models per role' }
	];
	onConnectionChange(
		() => `${data.assistant.provider} ${data.assistant.endpoint}`,
		() => {
			// The box is built again rather than emptied in place, so a reload
			// keeping typed text (reloadKeepingTyped) cannot put the key back.
			if (assistantKey.moved(apiKeyField)) {
				assistantKey.empty(apiKeyField, true);
				endpointSave.forget('apiKey');
				endpointSave.rebuild();
			}
			endpointSave.dropBound();
			const dropped = modelsSave.dropBound();
			if (dropped.length > 0) {
				tuneEdits = Object.fromEntries(
					Object.entries(tuneEdits).filter(([name]) => !dropped.includes(name))
				);
			}
			if (tuningRole && tuningModal?.unsaved()) {
				tuningNotice = TUNING_MOVED;
				tuningOpened += 1;
			}
		}
	);
	// The custom base URL a switch to a preset left, put back by a switch to
	// Custom endpoint on this page.
	let lastCustomEndpoint = '';
	async function changeAssistantConnection(
		provider: string,
		endpoint: string,
		shown: Connection,
		mayClear: ConnectionClear[]
	) {
		assistantChanging = { provider: provider as PageData['assistant']['provider'], endpoint };
		endpointSave.say(null);
		let outcome: Awaited<ReturnType<typeof changeConnection>>;
		try {
			outcome = await changeConnection({
				action: 'switchAssistantConnection',
				scope: 'assistant-endpoint',
				fields: { provider, endpoint },
				shown,
				shownFields: ['shownProvider', 'shownEndpoint'],
				mayClear
			});
		} finally {
			assistantChanging = null;
		}
		// What the last discovery found belongs to the connection it ran on.
		if (outcome !== 'failed') discoveredModels = [];
		if (outcome === 'changed' && shown.provider === 'custom' && provider !== 'custom') {
			lastCustomEndpoint = shown.endpoint;
		}
		// The box shows the stored URL, or what was typed when it was refused
		// as it stands (not a URL), so it can be corrected.
		await tick();
		if (endpointBox && !endpointBox.readOnly) {
			endpointBox.value = outcome === 'failed' ? endpoint : data.assistant.endpoint;
		}
	}
	const typedPrices = () => Object.keys(manualPricing).length > 0;
	// What a switch of provider clears on the server, from the page data: the
	// forms hold no unsaved changes by then. The switch posts this list, and
	// the server refuses it if it would clear anything else (saved in another
	// tab meanwhile).
	function providerSwitchClears(): ConnectionClear[] {
		const clears: [ConnectionClear, boolean][] = [
			['key', data.assistant.hasKey],
			['picks', Object.values(savedModels).some(Boolean)],
			['scopeModels', data.scopeModels.length > 0],
			[
				'extraParams',
				hasParams(data.assistant.extraParams) ||
					ROLE_META.some((role) => hasParams(savedTuning[role.id]?.extraParams))
			],
			['prices', typedPrices()]
		];
		return clears.filter(([, clears]) => clears).map(([kind]) => kind);
	}
	function clearsPhrase(kinds: ConnectionClear[]): string {
		return `This clears ${listPhrase(kinds.map((kind) => CONNECTION_CLEAR_PHRASE[kind]))}.`;
	}
	// A switch clears the saved key, the model choices and the extra settings
	// on the server, so it asks first when there is something to lose.
	async function switchProvider(event: Event & { currentTarget: HTMLSelectElement }) {
		const select = event.currentTarget;
		const provider = select.value;
		if (provider === data.assistant.provider || assistantChanging) return;
		if (heldBy(assistantForms, endpointSave)) {
			select.value = data.assistant.provider;
			return;
		}
		const shown = { provider: data.assistant.provider, endpoint: data.assistant.endpoint };
		const cleared = providerSwitchClears();
		const go =
			cleared.length === 0 ||
			(await askConfirm({
				title: 'Switch provider?',
				body: clearsPhrase(cleared),
				confirmLabel: 'Switch provider'
			}));
		if (!go) {
			select.value = data.assistant.provider;
			return;
		}
		const endpoint = provider === 'custom' ? lastCustomEndpoint : '';
		await changeAssistantConnection(provider, endpoint, shown, cleared);
	}
	// A new custom base URL applies when the box loses focus. Another server
	// clears the saved key and the typed prices, so it asks first.
	function changeEndpoint(event: Event & { currentTarget: HTMLInputElement }) {
		const box = event.currentTarget;
		onRealChange(box, async () => {
			const endpoint = box.value.trim();
			if (endpoint === data.assistant.endpoint || assistantChanging) return;
			if (heldBy(assistantForms, endpointSave, endpoint)) {
				box.value = data.assistant.endpoint;
				return;
			}
			const shown = { provider: data.assistant.provider, endpoint: data.assistant.endpoint };
			const stored = shown.endpoint;
			const from = urlParts(stored);
			const to = urlParts(endpoint);
			// The key goes on any change of address (a port or http and https
			// included), the typed prices only on another host.
			const keyGoes = !!stored && !!from && !!to && from.origin !== to.origin;
			const clears: [ConnectionClear, boolean][] = [
				['key', keyGoes && data.assistant.hasKey],
				['prices', !!stored && !!from && !!to && from.host !== to.host && typedPrices()]
			];
			const cleared = clears.filter(([, clears]) => clears).map(([kind]) => kind);
			const go =
				cleared.length === 0 ||
				(await askConfirm({
					title: 'Change base URL?',
					body: clearsPhrase(cleared),
					confirmLabel: 'Change base URL'
				}));
			if (!go) {
				box.value = data.assistant.endpoint;
				return;
			}
			await changeAssistantConnection('custom', endpoint, shown, cleared);
		});
	}
	// The guide follows the live select, like the provider-specific controls.
	function suggestion(role: AssistantRole) {
		return data.modelGuide.providers[selectedProvider][data.modelGuide.tiers[role]];
	}
	function suggestionLine(role: AssistantRole): string {
		const { id, text } = suggestion(role);
		return id ? `${text} (${id})` : text;
	}
	// What a role runs on with nothing picked. This follows the saved provider,
	// not the live select, since that is what the server runs until a switch
	// lands.
	function suggestedModel(role: AssistantRole): string {
		const saved = data.modelGuide.providers[data.assistant.provider];
		return saved[data.modelGuide.tiers[role]].id ?? '';
	}
	// The model a role runs on, picked or not.
	function runningModel(role: AssistantRole): string {
		return resolveRoleModel(savedModels, role, suggestedModel(role));
	}
	function unpickedLabel(role: AssistantRole): string {
		const suggested = suggestedModel(role);
		const runs = runningModel(role);
		if (!runs) return 'Pick a model';
		if (runs === suggested) return `Suggested: ${runs}`;
		if (runs === savedModels.chat) return 'Same as Rubber duck';
		return `Same as ${runs}`;
	}
	function paramsText(params: Record<string, unknown> | undefined): string {
		return params && Object.keys(params).length > 0 ? JSON.stringify(params) : '';
	}

	// The embeddings form: its own provider, URL and key, the way the Endpoint
	// form works.
	let embeddingsChanging = $state<{
		provider: PageData['embeddings']['provider'];
		endpoint: string;
	} | null>(null);
	const embeddingProvider = $derived(embeddingsChanging?.provider ?? data.embeddings.provider);
	const embeddingPreset = $derived(data.embeddingProviders.find((p) => p.id === embeddingProvider));
	let embeddingKeyField = $state<HTMLInputElement>();
	let embeddingsEndpointBox = $state<HTMLInputElement>();
	let embeddingsForm = $state<HTMLFormElement>();
	const embeddingsKey = keyBox({
		name: 'embeddingsApiKey',
		shownFields: ['embeddingsShownProvider', 'embeddingsShownEndpoint'],
		shown: () => ({ provider: data.embeddings.provider, endpoint: data.embeddings.endpoint })
	});
	const embeddingsSave = savedForm({
		form: () => embeddingsForm,
		always: ['embeddingsShownProvider', 'embeddingsShownEndpoint'],
		key: { box: embeddingsKey, field: () => embeddingKeyField },
		bound: {
			names: (name) => name === 'embeddingsModel' || name === 'embeddingsPrice',
			note: 'The embeddings provider or base URL was changed somewhere else, such as in another tab. Your unsaved changes to the model and price were dropped. Enter them again for the settings shown now.'
		},
		busy: () => embeddingsChanging !== null
	});
	const embeddingsForms = [{ saved: embeddingsSave, title: 'Embeddings' }];
	onConnectionChange(
		() => `${data.embeddings.provider} ${data.embeddings.endpoint}`,
		() => {
			if (embeddingsKey.moved(embeddingKeyField)) {
				embeddingsKey.empty(embeddingKeyField, true);
				embeddingsSave.forget('embeddingsApiKey');
				embeddingsSave.rebuild();
			}
			embeddingsSave.dropBound();
		}
	);
	// A price is for one model: a new model saved elsewhere drops a price typed
	// for the old one, unless the model was changed here too.
	onConnectionChange(
		() => data.embeddings.model,
		() => {
			if (embeddingsSave.edits('embeddingsModel')) return;
			embeddingsSave.drop(
				['embeddingsPrice'],
				'The embeddings model was changed somewhere else, such as in another tab. The price you typed was dropped. Enter the price for the model shown now.'
			);
		}
	);
	// A reload of the page data writes a control whose stored value changed
	// (saved in another tab), over an edit not saved yet: the edit is put back.
	$effect(() => {
		void data;
		untrack(() => {
			void tick().then(() => {
				for (const saved of [identitySave, endpointSave, modelsSave, embeddingsSave]) {
					saved.restore();
				}
			});
		});
	});
	let lastCustomEmbeddingsEndpoint = '';
	async function changeEmbeddingsConnection(
		provider: string,
		endpoint: string,
		shown: Connection,
		mayClear: ('model' | 'price')[]
	) {
		embeddingsChanging = { provider: provider as PageData['embeddings']['provider'], endpoint };
		embeddingsSave.say(null);
		let outcome: Awaited<ReturnType<typeof changeConnection>>;
		try {
			outcome = await changeConnection({
				action: 'switchEmbeddingsConnection',
				scope: 'embeddings',
				fields: { embeddingsProvider: provider, embeddingsEndpoint: endpoint },
				shown,
				shownFields: ['embeddingsShownProvider', 'embeddingsShownEndpoint'],
				mayClear
			});
		} finally {
			embeddingsChanging = null;
		}
		if (outcome === 'changed' && shown.provider === 'custom' && provider !== 'custom') {
			lastCustomEmbeddingsEndpoint = shown.endpoint;
		}
		await tick();
		if (embeddingsEndpointBox && !embeddingsEndpointBox.readOnly) {
			embeddingsEndpointBox.value = outcome === 'failed' ? endpoint : data.embeddings.endpoint;
		}
	}
	// The question for a change of embeddings provider or server: what it
	// clears.
	function embeddingsChangeBody(kinds: ('price' | 'model')[]): string {
		const cleared = kinds.map((kind) =>
			kind === 'price' ? 'the price you typed' : 'the model name'
		);
		return `This clears ${listPhrase(cleared)}.`;
	}
	const embeddingsPriceSet = () => data.embeddings.pricePerToken !== undefined;
	// A switch clears a typed price and the model name on the server, so it
	// asks first when there is either to lose. The saved key stays with the
	// provider it was saved for, and the search index with the server it was
	// made on, so neither is lost.
	async function switchEmbeddingProvider(event: Event & { currentTarget: HTMLSelectElement }) {
		const select = event.currentTarget;
		const provider = select.value;
		if (provider === data.embeddings.provider || embeddingsChanging) return;
		if (heldBy(embeddingsForms, embeddingsSave)) {
			select.value = data.embeddings.provider;
			return;
		}
		const shown = { provider: data.embeddings.provider, endpoint: data.embeddings.endpoint };
		const kinds: ('price' | 'model')[] = [];
		if (embeddingsPriceSet()) kinds.push('price');
		if (data.embeddings.model) kinds.push('model');
		const go =
			kinds.length === 0 ||
			(await askConfirm({
				title: 'Switch embeddings provider?',
				body: embeddingsChangeBody(kinds),
				confirmLabel: 'Switch provider'
			}));
		if (!go) {
			select.value = data.embeddings.provider;
			return;
		}
		const endpoint = provider === 'custom' ? lastCustomEmbeddingsEndpoint : '';
		await changeEmbeddingsConnection(provider, endpoint, shown, kinds);
	}
	// As changeEndpoint. Another server clears the typed price. With the box
	// emptied, the server set before it was emptied is the one compared, as
	// on the server (see realServer in embeddings/config.ts).
	function changeEmbeddingsEndpoint(event: Event & { currentTarget: HTMLInputElement }) {
		const box = event.currentTarget;
		onRealChange(box, async () => {
			const endpoint = box.value.trim();
			if (endpoint === data.embeddings.endpoint || embeddingsChanging) return;
			if (heldBy(embeddingsForms, embeddingsSave, endpoint)) {
				box.value = data.embeddings.endpoint;
				return;
			}
			const shown = { provider: data.embeddings.provider, endpoint: data.embeddings.endpoint };
			const to = urlParts(endpoint);
			const previous = data.embeddings.previousServer;
			const moves = !!endpoint && !!to && !!previous && `custom ${to.origin}` !== previous;
			const cleared: 'price'[] =
				moves && embeddingsPriceSet() && !data.embeddings.priceForNextServer ? ['price'] : [];
			const go =
				cleared.length === 0 ||
				(await askConfirm({
					title: 'Change embeddings base URL?',
					body: embeddingsChangeBody(cleared),
					confirmLabel: 'Change base URL'
				}));
			if (!go) {
				box.value = data.embeddings.endpoint;
				return;
			}
			await changeEmbeddingsConnection('custom', endpoint, shown, cleared);
		});
	}
	// Why embeddings are not running yet, once the writer has switched them on.
	const embeddingsWaiting = $derived.by(() => {
		const e = data.embeddings;
		if (!e.enabled || e.ready) return null;
		if (!data.assistant.enabled) return 'Embeddings stay off while the Assistant is off.';
		if (!e.endpoint) return 'Enter a base URL to start using embeddings.';
		if (!e.model) return 'Enter a model name to start using embeddings.';
		return 'Enter your API key to start using embeddings.';
	});

	// Leaving the page, or moving to another section, with changes not saved
	// asks first (a Tune window's changes included). The page calls it from
	// beforeNavigate before anything else; true when it holds the navigation.
	let leaveConfirmed = false;
	export function holdsLeaving(navigation: BeforeNavigate): boolean {
		if (leaveConfirmed) {
			leaveConfirmed = false;
			return false;
		}
		const unsaved =
			[identitySave, endpointSave, modelsSave, embeddingsSave].some((saved) => saved.dirty) ||
			(tuningRole !== null && !!tuningModal?.unsaved());
		if (!unsaved) return false;
		// The usage list's pages stay on this page, and the edits with them.
		// (On Back, location already shows where the browser is going.)
		const next = navigation.to?.url;
		if (
			next &&
			navigation.type !== 'leave' &&
			!navigation.willUnload &&
			next.origin === page.url.origin &&
			next.pathname === page.url.pathname
		) {
			return false;
		}
		const saving = [identitySave, endpointSave, modelsSave, embeddingsSave].some(
			(saved) => saved.saving
		);
		navigation.cancel();
		const to = navigation.to?.url;
		// Closing the tab: the browser asks.
		if (navigation.type === 'leave' || !to) return true;
		const delta = navigation.type === 'popstate' ? navigation.delta : undefined;
		// After the navigation's other handlers, which answer any open question.
		setTimeout(async () => {
			const go = await askConfirm({
				title: 'Leave without saving?',
				body: saving
					? 'Some changes on this page are still saving. If you leave now, they may not be saved.'
					: 'Some changes on this page are not saved. They are lost if you leave.',
				confirmLabel: 'Leave without saving'
			});
			if (!go) return;
			leaveConfirmed = true;
			if (delta) history.go(delta);
			else if (navigation.willUnload || to.origin !== location.origin) location.href = to.href;
			// eslint-disable-next-line svelte/no-navigation-without-resolve -- where the writer was going
			else await goto(to);
		});
		return true;
	}

	// The search index of each universe. Indexing runs in the background and
	// shows in Background jobs; the list reloads when it ends.
	type IndexStatus = (typeof data.embeddingIndexes)[number];
	type IndexEstimate = {
		model: string;
		server: string;
		price: number | null;
		scenes: number;
		estTokens: number;
		estCostUsd?: number;
		confirm: boolean;
	};
	let indexAsk = $state<{ index: IndexStatus; estimate: IndexEstimate } | null>(null);
	// An estimate made with other settings than the saved ones is out of date:
	// the question goes once the embeddings form saves another model, server or
	// price.
	$effect(() => {
		const ask = indexAsk;
		if (!ask) return;
		const e = data.embeddings;
		if (
			ask.estimate.model !== e.model ||
			ask.estimate.server !== e.server ||
			ask.estimate.price !== (e.pricePerToken ?? null)
		) {
			indexAsk = null;
		}
	});
	let indexBusy = $state<string | null>(null);
	let indexNote = $state<{ universeId: string; text: string } | null>(null);
	const indexing = (universeId: string) =>
		trackedJobs.list.some((job) => job.kind === 'embeddings' && job.universeId === universeId);
	// Reload the list when indexing a listed universe ends, however it was
	// picked up (started here, or found running after a reload or in another
	// tab), so the row shows where it stopped rather than the load's state.
	let indexingBefore = new Set<string>();
	$effect(() => {
		const now = new Set(
			trackedJobs.list.flatMap((job) =>
				job.kind === 'embeddings' && job.universeId ? [job.universeId] : []
			)
		);
		const ended = [...indexingBefore].some(
			(id) => !now.has(id) && data.embeddingIndexes.some((index) => index.universeId === id)
		);
		indexingBefore = now;
		if (ended) void reloadKeepingTyped(invalidateAll);
	});

	function indexStatusText(index: IndexStatus): string {
		const of = `${formatNumber(index.indexed)} of ${formatNumber(index.scenes)} scene${pluralSuffix(index.scenes)} indexed`;
		if (indexing(index.universeId)) return `Indexing: ${of}.`;
		// A deleted index is worth saying only while others index on their own.
		if (index.held) return 'Not indexed. Waiting for you: select Index to build it.';
		if (index.state === 'off' || (index.state === 'deleted' && !data.embeddings.autoIndex)) {
			return 'Not indexed.';
		}
		// The buttons named below show only while embeddings are ready.
		const ready = data.embeddings.ready;
		if (index.state === 'deleted') {
			return ready
				? 'Not indexed. It will not be indexed on its own. Select Index to build it.'
				: 'Not indexed. It will not be indexed on its own.';
		}
		if (index.state === 'model-changed') {
			return ready
				? 'Indexed with another embeddings model or server. Index it again to search it.'
				: 'Indexed with another embeddings model or server.';
		}
		if (index.state === 'partial') {
			if (index.indexed === 0) {
				return ready ? 'Nothing indexed yet. Select Continue to start.' : 'Nothing indexed yet.';
			}
			return ready
				? `Not finished: ${of}. Select Continue to index the rest.`
				: `Not finished: ${of}.`;
		}
		return index.indexed === index.scenes
			? `Up to date: ${of}. Changes are indexed as you write.`
			: `Catching up: ${of}. Changes are indexed as you write.`;
	}

	function estimatePhrase(estimate: IndexEstimate): string {
		const size = `${formatNumber(estimate.scenes)} scene${pluralSuffix(estimate.scenes)}, about ${formatNumber(estimate.estTokens)} tokens`;
		if (estimate.estCostUsd === undefined) return size;
		return estimate.estCostUsd < 0.01
			? `${size} (less than $0.01)`
			: `${size} (about $${estimate.estCostUsd.toFixed(2)})`;
	}

	async function postIndex(method: 'POST' | 'DELETE', body: Record<string, unknown>) {
		return await fetch('/api/assistant/embeddings-index', {
			method,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		});
	}

	// Count first, then index at once when it is small, or ask. always asks
	// whatever the size, after the settings changed under an earlier estimate.
	async function askIndex(index: IndexStatus, always = false) {
		indexAsk = null;
		if (!always) indexNote = null;
		indexBusy = index.universeId;
		let estimate: IndexEstimate | null = null;
		try {
			const response = await postIndex('POST', { universeId: index.universeId, estimate: true });
			if (response.ok) estimate = (await response.json()) as IndexEstimate;
			else {
				indexNote = {
					universeId: index.universeId,
					text: await apiErrorMessage(response, 'Could not count what to index.')
				};
			}
		} catch {
			indexNote = { universeId: index.universeId, text: 'Check your connection and try again.' };
		}
		indexBusy = null;
		if (!estimate) return;
		if (estimate.confirm || always) {
			indexAsk = { index, estimate };
			return;
		}
		await runIndex(index, estimate);
	}

	async function runIndex(index: IndexStatus, estimate: IndexEstimate) {
		indexAsk = null;
		indexNote = null;
		indexBusy = index.universeId;
		let changed: string | null = null;
		try {
			await startEmbeddingsIndex({
				universeId: index.universeId,
				name: `"${index.name}"`,
				estimated: { model: estimate.model, server: estimate.server, price: estimate.price },
				onJobId: (_jobId, failure) => {
					if (failure?.reason === 'rejected' && failure.status === 412) changed = failure.message;
				}
			});
		} finally {
			indexBusy = null;
		}
		if (changed !== null) {
			// Reload first, so the settings shown match the new estimate.
			await reloadKeepingTyped(invalidateAll);
			indexNote = { universeId: index.universeId, text: changed };
			await askIndex(index, true);
			return;
		}
		// Also for a job that never started: the universe was turned on before
		// it was queued.
		await reloadKeepingTyped(invalidateAll);
	}

	async function removeIndex(index: IndexStatus) {
		const go = await askConfirm({
			title: `Delete the index of "${index.name}"?`,
			body: 'Indexing stops, and what has been indexed is deleted. You can index it again later.',
			confirmLabel: 'Delete index'
		});
		if (!go) return;
		indexBusy = index.universeId;
		try {
			const response = await postIndex('DELETE', { universeId: index.universeId });
			if (!response.ok) {
				indexNote = {
					universeId: index.universeId,
					text: await apiErrorMessage(response, 'Could not delete the index.')
				};
			}
		} catch {
			indexNote = { universeId: index.universeId, text: 'Check your connection and try again.' };
		}
		indexBusy = null;
		await reloadKeepingTyped(invalidateAll);
	}
</script>

<div class="admin-head">
	<p class="admin-eyebrow">Account</p>
	<h1 class="admin-title">Assistant</h1>
	<p class="admin-lede">
		Codex can lend a hand while you write, but only if you want it to. You decide whether it runs at
		all, what it is called, how it sounds, and where your words go.
	</p>
</div>

<div class="admin-block">
	<form method="POST" action="?/toggleAssistant">
		<div class="killswitch" class:engaged={assistantOff}>
			<span class="ks-ic">
				<svg
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="1.8"
					stroke-linecap="round"
					stroke-linejoin="round"
				>
					<path d="M12 2v10" /><path d="M18.4 6.6a9 9 0 1 1-12.8 0" />
				</svg>
			</span>
			<div class="ks-body">
				<div class="ks-titlerow">
					<span class="ks-title">Assistant kill switch</span>
					<span class="ks-status">{assistantOff ? 'Assistant off' : 'Assistant on'}</span>
				</div>
				<div class="ks-sub">
					While this is on, Codex never contacts a model: no suggestions, no analysis, nothing
					leaves your machine. Turn it off whenever you would like a hand; turn it back on and
					everything stops at once.
				</div>
				{#if form?.scope === 'assistant-kill' && form.message}
					<div class="ks-sub" role="alert" style="color:var(--danger-ink);">
						{form.message}
					</div>
				{/if}
			</div>
			<label class="toggle toggle-xl">
				<input
					type="checkbox"
					name="killSwitch"
					value="on"
					aria-label="Assistant kill switch"
					checked={assistantOff}
					onchange={(e) => e.currentTarget.form?.requestSubmit()}
				/>
				<span class="toggle-track"></span>
			</label>
		</div>
	</form>
</div>

<div class="admin-block" id="assistant-how">
	<div class="admin-block-head">
		<h2 class="admin-block-title">How Codex uses your assistant</h2>
	</div>
	<div class="admin-card tight">
		<div class="attn-list">
			<div class="list-row">
				<span class="list-ic">
					<svg
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="1.8"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<path d="m9 11 3 3L22 4" /><path
							d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"
						/>
					</svg>
				</span>
				<div class="list-main">
					<div class="list-title">Only when you ask</div>
					<div class="list-sub">
						Help appears when you open the side panel, run a command, or accept an inline
						suggestion. Nothing is generated in the background.
					</div>
				</div>
			</div>
			<div class="list-row">
				<span class="list-ic">
					<svg
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="1.8"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" />
					</svg>
				</span>
				<div class="list-main">
					<div class="list-title">Your words stay yours</div>
					<div class="list-sub">
						Text is sent only to the endpoint you set below, and is never used to train any model.
					</div>
				</div>
			</div>
			<div class="list-row">
				<span class="list-ic">
					<svg
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="1.8"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<path d="M12 2v10" /><path d="M18.4 6.6a9 9 0 1 1-12.8 0" />
					</svg>
				</span>
				<div class="list-main">
					<div class="list-title">Off in one tap</div>
					<div class="list-sub">
						The kill switch above disables everything instantly, across every story you have open.
					</div>
				</div>
			</div>
		</div>
	</div>
</div>

<!-- Each form below saves with its Save button; see savedForm. -->
{#snippet saveButtons(saved: SavedForm)}
	{#if saved.dirty && !saved.held}
		<button type="button" class="btn btn-ghost" onclick={saved.discard}>Discard changes</button>
	{/if}
	<button type="submit" class="btn btn-primary" aria-disabled={saved.held}>
		{saved.saving ? 'Saving...' : 'Save'}
	</button>
{/snippet}
<!-- First in its form, so Enter in a text box saves rather than pressing the
     form's Test or Discover button. -->
{#snippet enterSaves()}
	<button type="submit" class="visually-hidden" tabindex="-1" aria-hidden="true">Save</button>
{/snippet}

<div data-ai-gated class:off={assistantOff}>
	<div class="admin-block" id="assistant-identity">
		<div class="settings-group">
			<header class="settings-group-header">
				<h2 class="settings-group-title">Identity</h2>
				<p class="settings-group-subtitle">
					Give your assistant a name and a voice. It introduces itself this way in the side panel,
					and writes back in the tone you pick.
				</p>
			</header>
			<form
				method="POST"
				action={ownAction('saveAssistantIdentity')}
				bind:this={identityForm}
				use:enhance={identitySave.submit}
				oninput={identitySave.onedit}
				onchange={identitySave.onedit}
			>
				<div class="settings-wait" inert={identitySave.saving} aria-busy={identitySave.saving}>
					{#key identitySave.rebuilt}
						<div class="field">
							<label for="assistant_name">Name</label>
							<input
								id="assistant_name"
								name="assistantName"
								type="text"
								class="input"
								maxlength="60"
								value={data.assistant.assistantName}
								placeholder="What should your assistant be called?"
							/>
							<p class="field-hint">Shown in the side-panel header and on any notes it leaves.</p>
						</div>
						<div class="field">
							<label for="assistant_style">Style</label>
							<select id="assistant_style" name="persona" class="select">
								{#each data.personas as preset (preset.id)}
									<option value={preset.id} selected={data.assistant.persona === preset.id}>
										{preset.label} - {preset.description}
									</option>
								{/each}
							</select>
							<p class="field-hint">
								Sets the assistant's default tone. Individual stories can override it.
							</p>
						</div>
					{/key}
				</div>
				<div class="settings-actions">
					<FormStatus
						{...statusOf(
							identitySave,
							form?.scope === 'assistant-identity' && form.message,
							form?.scope === 'assistant-identity' && form.saved && 'Saved.'
						)}
					/>
					{@render saveButtons(identitySave)}
				</div>
			</form>
		</div>
	</div>

	<div class="admin-block" id="assistant-endpoint">
		<div class="settings-group">
			<header class="settings-group-header">
				<h2 class="settings-group-title">Endpoint</h2>
				<p class="settings-group-subtitle">
					Pick a provider, or point at any OpenAI-compatible endpoint.
				</p>
			</header>
			<form
				method="POST"
				action={ownAction('saveAssistantEndpoint')}
				bind:this={endpointForm}
				use:enhance={endpointSave.submit}
				oninput={endpointSave.onedit}
				onchange={endpointSave.onedit}
			>
				{@render enterSaves()}
				<!-- A save shown for another provider or base URL than the stored one is refused. -->
				<input type="hidden" name="shownProvider" value={data.assistant.provider} />
				<input type="hidden" name="shownEndpoint" value={data.assistant.endpoint} />
				<!-- The provider and base URL change on their own (changeConnection), not with a save. -->
				<div class="field">
					<label for="assistant_provider">Provider</label>
					<select
						id="assistant_provider"
						class="select"
						value={selectedProvider}
						disabled={assistantChanging !== null || endpointSave.saving}
						onchange={switchProvider}
					>
						{#each data.providers as preset (preset.id)}
							<option value={preset.id}>{preset.label}</option>
						{/each}
						<option value="custom">Custom endpoint</option>
					</select>
					{#if activePreset}
						<p class="field-hint">
							<a href={activePreset.docsUrl} target="_blank" rel="external noopener noreferrer">
								Get an API key
							</a>
							from {activePreset.label}.
						</p>
					{/if}
				</div>
				<div class="field">
					<label for="endpoint">Base URL</label>
					{#if activePreset}
						<input id="endpoint" type="url" class="input" value={activePreset.baseUrl} readonly />
						<p class="field-hint">Set by the provider you picked.</p>
					{:else}
						<input
							bind:this={endpointBox}
							id="endpoint"
							type="url"
							class="input"
							value={assistantChanging?.endpoint ?? data.assistant.endpoint}
							disabled={assistantChanging !== null || endpointSave.saving}
							placeholder="http://ollama.local:11434/v1"
							onchange={changeEndpoint}
							onkeydown={(event) => {
								if (event.key === 'Enter') {
									event.preventDefault();
									event.currentTarget.blur();
								}
							}}
						/>
						<p class="field-hint">
							Example: <code style="font-family: var(--font-mono); font-size: 12px;">
								http://ollama.local:11434/v1
							</code> for Ollama, or any other OpenAI-compatible endpoint. The new address is used once
							you leave the box.
						</p>
					{/if}
				</div>
				<div
					class="settings-wait"
					inert={assistantChanging !== null || endpointSave.saving}
					aria-busy={assistantChanging !== null || endpointSave.saving}
				>
					<!-- Built again when the stored connection changes or a save is refused with a 409. -->
					{#key endpointSave.rebuilt}
						<div class="field">
							<label for="api_key">API key</label>
							<input
								bind:this={apiKeyField}
								id="api_key"
								name="apiKey"
								type="password"
								class="input"
								autocomplete="off"
								placeholder={data.assistant.hasKey
									? 'Saved. Leave blank to keep it.'
									: (activePreset?.keyHint ?? '')}
								onbeforeinput={assistantKey.onbeforeinput}
								oninput={assistantKey.oninput}
							/>
							<p class="field-hint">
								{#if assistantKey.cleared}
									The key you typed is not used here, because the provider or base URL changed.
									Enter the key for the provider and base URL shown above if they need one.
								{:else}
									Leave blank to keep your saved key. Not every endpoint needs one.
								{/if}
							</p>
						</div>
						{#if anthropicShown}
							<div class="field">
								<label class="check-row">
									<input type="checkbox" name="webSearch" checked={data.assistant.webSearch} />
									Let the assistant search the web
								</label>
								<p class="field-hint">
									Claude can look things up while it works, on Anthropic's servers rather than
									yours. It only does so in a universe you have marked as an established setting,
									where it may need to check your draft against a published world's canon. Searches
									are part of what Anthropic bills you for.
								</p>
							</div>
							<div class="field">
								<label for="cache_ttl">Keep repeated text ready for</label>
								<select id="cache_ttl" name="cacheTtl" class="select">
									<option value="5m" selected={data.assistant.cacheTtl !== '1h'}>5 minutes</option>
									<option value="1h" selected={data.assistant.cacheTtl === '1h'}>1 hour</option>
								</select>
								<p class="field-hint">
									Claude charges much less for text it was sent a short while ago, such as your
									story notes going out again with each message. Choose 1 hour if you often pause
									for more than 5 minutes between messages. With 1 hour, new text costs about twice
									the normal price the first time it is sent.
								</p>
							</div>
						{/if}
						{#if extraParamsShown}
							<div class="field">
								<label for="extra_params">Extra request settings</label>
								<input
									id="extra_params"
									name="extraParams"
									type="text"
									class="input"
									spellcheck="false"
									autocomplete="off"
									value={paramsText(data.assistant.extraParams)}
									placeholder={'{"top_p": 0.9}'}
								/>
								<p class="field-hint">
									Anything else your endpoint expects, written as JSON and sent with every request.
									Use this for settings Codex has no box for, such as a switch your server needs to
									turn reasoning off, or sampler settings of your own. Check your server's
									documentation for what it accepts. Leave it empty if you are not sure.
								</p>
							</div>
						{/if}
						<div class="field">
							<label for="tool_profile">Tools offered</label>
							<select id="tool_profile" name="toolProfile" class="select">
								<option value="full" selected={data.assistant.toolProfile !== 'minimal'}>
									All tools
								</option>
								<option value="minimal" selected={data.assistant.toolProfile === 'minimal'}>
									Fewer tools
								</option>
							</select>
							<p class="field-hint">
								The assistant can look things up in your work and hand suggestions back. Pick Fewer
								tools if your model is small or runs on your own machine: it then only reads a
								scene, suggests an edit, and leaves a comment, which smaller models handle far more
								reliably.
							</p>
						</div>
						<div class="field">
							<label for="tool_call_limit">Lookups per reply</label>
							<input
								id="tool_call_limit"
								name="toolCallLimit"
								type="number"
								class="input"
								min="1"
								max={data.toolCallLimitMax}
								step="1"
								value={data.assistant.toolCallBudget}
							/>
							<p class="field-hint">
								How many times the Assistant may look something up (read a scene, check a character,
								search your work) before it has to answer. This also applies to reviews. A question
								about a whole chapter needs one lookup per scene. Raise it if replies say they ran
								out of lookups; lower it if your endpoint charges per request. With Fewer tools, the
								Assistant gets half this number.
							</p>
						</div>
						<div class="field">
							<label for="review_area_limit">Lookups per review area</label>
							<input
								id="review_area_limit"
								name="reviewAreaLimit"
								type="number"
								class="input"
								min={data.reviewAreaLimitMin}
								max={data.reviewAreaLimitMax}
								step="1"
								value={data.assistant.reviewAreaBudget}
							/>
							<p class="field-hint">
								How many lookups a review gets for each thing you tick to check (Spelling and
								grammar, Prose and style, Entities and lore), from {data.reviewAreaLimitMin} to {data.reviewAreaLimitMax}.
								The default is {data.reviewAreaLimitDefault}. Raise it if reviews list scenes as
								stopped early; lower it if your endpoint charges per request. A review uses Lookups
								per reply instead if that is higher. With Fewer tools, a review gets half.
							</p>
						</div>
						<div class="field">
							<label for="spend_cap">Spend cap per background run (USD)</label>
							<input
								id="spend_cap"
								name="spendCapUsd"
								type="number"
								class="input"
								min="0"
								step="0.01"
								value={data.assistant.spendCapUsd ?? ''}
								placeholder="No cap"
							/>
							<p class="field-hint">
								A background run stops once it has spent about this much. Leave it empty for no cap.
								<a href={resolve('/docs/[topic]', { topic: 'account' })}>How the cap works</a>
							</p>
						</div>
						<div class="field">
							<label for="spend_warn">Warn above (USD)</label>
							<input
								id="spend_warn"
								name="spendWarnUsd"
								type="number"
								class="input"
								min="0"
								step="0.01"
								value={data.assistant.spendWarnUsd ?? ''}
								placeholder="2.00"
							/>
							<p class="field-hint">
								Before a chapter or whole-story review starts, you are shown what it will send.
								Above this figure the window asks you to confirm again.
							</p>
						</div>
					{/key}
				</div>
				<div class="settings-actions">
					<FormStatus
						{...statusOf(
							endpointSave,
							(form?.scope === 'assistant-test' || form?.scope === 'assistant-endpoint') &&
								!('saved' in form && form.saved) &&
								form.message,
							form?.scope === 'assistant-endpoint' && form.saved && (form.message ?? 'Saved.'),
							form?.scope === 'assistant-test' &&
								'reply' in form &&
								form.reply &&
								`Reply: ${form.reply}`
						)}
					/>
					<button
						type="submit"
						class="btn btn-ghost"
						formaction={ownAction('testAssistant')}
						aria-disabled={endpointSave.held}
					>
						Test connection
					</button>
					{@render saveButtons(endpointSave)}
				</div>
			</form>
		</div>
	</div>

	<div class="admin-block" id="assistant-models">
		<div class="settings-group">
			<header class="settings-group-header">
				<h2 class="settings-group-title">Models per role</h2>
				<p class="settings-group-subtitle">
					Different tasks benefit from different models. A universe or a story can choose its own in
					its settings.
				</p>
			</header>
			<form
				method="POST"
				action={ownAction('saveAssistantModels')}
				bind:this={modelsForm}
				use:enhance={withDiscover(modelsSave.submit)}
				oninput={modelsSave.onedit}
				onchange={modelsSave.onedit}
			>
				{@render enterSaves()}
				<!-- Picks and prices made for another provider or host are refused (#1956, #1978). -->
				<input type="hidden" name="shownProvider" value={data.assistant.provider} />
				<input type="hidden" name="shownEndpoint" value={data.assistant.endpoint} />
				<!-- Tune changes not saved yet (applyTuning). -->
				{#each Object.entries(tuneEdits) as [name, value] (name)}
					<input type="hidden" {name} {value} />
				{/each}
				<!-- Held while the provider or base URL changes, as on the Endpoint form. -->
				<div
					class="settings-wait"
					inert={assistantChanging !== null || modelsSave.saving}
					aria-busy={assistantChanging !== null || modelsSave.saving}
				>
					{#if discoveredModels.length > 20}
						<div class="field">
							<label for="model_filter">Filter models</label>
							<input
								id="model_filter"
								type="search"
								class="input"
								bind:value={modelFilter}
								placeholder="Type part of a model name"
								onkeydown={(event) => {
									if (event.key === 'Enter') event.preventDefault();
								}}
							/>
							<p class="field-hint">
								Narrows the lists below. Models you already picked always stay listed.
							</p>
						</div>
					{/if}
					<!-- Built again when the stored connection changes or a save is refused with a 409. -->
					{#key modelsSave.rebuilt}
						<div class="role-table">
							{#each ROLE_META as role (role.id)}
								<div class="role-row">
									<div class="role-row-label">
										<div class="role-row-name">{role.name}</div>
										<div class="role-row-hint">{role.hint}</div>
										<div class="role-row-hint">Suggested: {suggestionLine(role.id)}.</div>
									</div>
									<div class="role-row-controls">
										<select class="select" name={role.id} aria-label="{role.name} model">
											<option value="" selected={!savedModels[role.id]}>
												{unpickedLabel(role.id)}
											</option>
											{#each modelOptions as model (model.id)}
												<option
													value={model.id}
													hidden={model.hidden}
													selected={savedModels[role.id] === model.id}
												>
													{modelLabel(model.id)}
												</option>
											{/each}
										</select>
										<div class="role-row-tune">
											<span class="role-row-summary" title={tuningSummary(role.id)}>
												{tuningSummary(role.id)}
											</span>
											<button
												type="button"
												class="btn btn-ghost btn-sm"
												aria-label="Tune {role.name}"
												data-tune={role.id}
												onclick={() => openTuning(role)}
											>
												Tune
											</button>
										</div>
									</div>
								</div>
							{/each}
						</div>
						<p class="field-hint">
							Pick a model for each role; the suggestion under each name is a good place to start
							for the provider you picked. Tune opens that role's thinking, temperature, and reply
							length.
						</p>
						{#if chosenModels.length > 0}
							<div class="role-table">
								{#each chosenModels as model (model)}
									<div class="role-row">
										<div class="role-row-label">
											<div class="role-row-name">{model}</div>
											<div class="role-row-hint">
												{#if discoveredContext[model]}
													Your endpoint reports {formatNumber(discoveredContext[model])} tokens.
												{:else}
													Your endpoint does not report a context window.
												{/if}
											</div>
										</div>
										<div class="role-row-controls">
											<input
												class="input"
												type="number"
												min="1"
												step="1"
												name="context-{model}"
												aria-label="{model} context window in tokens"
												value={manualContext[model] ?? ''}
												placeholder={discoveredContext[model]
													? String(discoveredContext[model])
													: 'Context window in tokens'}
											/>
											<div class="price-pair">
												<input
													class="input"
													type="number"
													min="0"
													step="any"
													name="price-in-{model}"
													data-edits={priceEdits(model)}
													aria-label="{model} price per million tokens sent, in dollars"
													value={perMillionValue(manualPricing[model]?.prompt)}
													placeholder={discoveredPricing[model]
														? perMillionValue(discoveredPricing[model].prompt)
														: 'Price in'}
												/>
												<input
													class="input"
													type="number"
													min="0"
													step="any"
													name="price-out-{model}"
													data-edits={priceEdits(model)}
													aria-label="{model} price per million tokens received, in dollars"
													value={perMillionValue(manualPricing[model]?.completion)}
													placeholder={discoveredPricing[model]
														? perMillionValue(discoveredPricing[model].completion)
														: 'Price out'}
												/>
											</div>
										</div>
									</div>
								{/each}
							</div>
							<p class="field-hint">
								The context window is how much text a model can take in one request, counted in
								tokens. Type a number to set it yourself; what you type is kept when you discover
								models again. Leave a box empty to use what your endpoint reports. If you run the
								model yourself, enter the size you started the server with, which is often smaller
								than the model can handle.
							</p>
							<p class="field-hint">
								Prices are in dollars per million tokens: what you send (in) and what the model
								writes back (out). If your endpoint does not report prices, look them up on your
								provider's pricing page and type both in. Cost estimates and the spend cap need
								them. What you type is kept when you discover models again; leave both boxes empty
								to use what your endpoint reports. If you switch provider or move a custom endpoint
								to another server, the prices you typed are cleared, so enter them again.
							</p>
						{/if}
					{/key}
				</div>
				<div class="settings-actions">
					<FormStatus
						{...statusOf(
							modelsSave,
							(form?.scope === 'assistant-discover' || form?.scope === 'assistant-models') &&
								!(form.scope === 'assistant-discover' && 'models' in form) &&
								form.message,
							form?.scope === 'assistant-models' && form.saved && 'Saved.',
							form?.scope === 'assistant-discover' &&
								'models' in form &&
								`Found ${discoveredModels.length} model${pluralSuffix(discoveredModels.length)}.`
						)}
					/>
					<!-- Saves nothing, so it goes whatever the form holds (withDiscover). -->
					<button
						type="submit"
						class="btn btn-ghost"
						formaction={ownAction('discoverAssistantModels')}
						data-scope="assistant-discover"
					>
						Discover models
					</button>
					{@render saveButtons(modelsSave)}
				</div>
			</form>
			{#if tuningRole}
				<!-- Done hands the window's changes to the form above (applyTuning). -->
				{#key `${tuningRole.id} ${tuningOpened}`}
					<RoleTuningModal
						bind:this={tuningModal}
						role={tuningRole}
						suggestion={suggestionLine(tuningRole.id)}
						saved={tuningOf(tuningRole.id)}
						anthropic={anthropicShown}
						model={runningModel(tuningRole.id)}
						contextWindow={savedModels[tuningRole.id]
							? contextWindow(savedModels[tuningRole.id]!)
							: undefined}
						notice={tuningNotice}
						onDone={applyTuning}
						onClose={closeTuning}
					/>
				{/key}
			{/if}
		</div>
	</div>

	<div class="admin-block" id="assistant-embeddings">
		<div class="settings-group">
			<header class="settings-group-header">
				<h2 class="settings-group-title">
					Embeddings <HelpLink topic="account" label="embeddings" />
				</h2>
				<p class="settings-group-subtitle">
					A second model that turns passages of your writing into numbers, so Codex can find text by
					what it means and not only by the words in it. It needs its own provider, and is off until
					you turn it on.
				</p>
			</header>
			<form
				method="POST"
				action={ownAction('saveEmbeddings')}
				bind:this={embeddingsForm}
				use:enhance={embeddingsSave.submit}
				oninput={embeddingsSave.onedit}
				onchange={embeddingsSave.onedit}
			>
				{@render enterSaves()}
				<!-- As on the Endpoint form. -->
				<input type="hidden" name="embeddingsShownProvider" value={data.embeddings.provider} />
				<input type="hidden" name="embeddingsShownEndpoint" value={data.embeddings.endpoint} />
				<div
					class="settings-wait"
					inert={embeddingsChanging !== null || embeddingsSave.saving}
					aria-busy={embeddingsChanging !== null || embeddingsSave.saving}
				>
					{#key embeddingsSave.rebuilt}
						<div class="field">
							<label class="check-row">
								<input type="checkbox" name="embeddingsEnabled" checked={data.embeddings.enabled} />
								Use embeddings
							</label>
							{#if embeddingsWaiting}
								<p class="field-hint">{embeddingsWaiting}</p>
							{/if}
						</div>
						<div class="field">
							<label class="check-row">
								<input
									type="checkbox"
									name="embeddingsAutoIndex"
									checked={data.embeddings.autoIndex}
								/>
								Index universes automatically
							</label>
							<p class="field-hint">
								Codex indexes each universe on its own once it has scene text, so you can search it
								by meaning, unless indexing would send a lot: then it asks you first. When this is
								off, select Index under Search index for each universe you want.
							</p>
						</div>
					{/key}
				</div>
				<div class="field">
					<label for="embeddings_provider">Embeddings provider</label>
					<select
						id="embeddings_provider"
						class="select"
						value={embeddingProvider}
						disabled={embeddingsChanging !== null || embeddingsSave.saving}
						onchange={switchEmbeddingProvider}
					>
						{#each data.embeddingProviders as preset (preset.id)}
							<option value={preset.id}>{preset.label}</option>
						{/each}
						<option value="custom">Custom endpoint</option>
					</select>
					{#if embeddingPreset}
						<p class="field-hint">
							<a href={embeddingPreset.docsUrl} target="_blank" rel="external noopener noreferrer">
								Get an API key
							</a>
							from {embeddingPreset.label}.
						</p>
					{:else}
						<p class="field-hint">
							Any server with an OpenAI-compatible embeddings endpoint, such as Ollama or LM Studio
							on your own machine.
						</p>
					{/if}
				</div>
				<div class="field">
					<label for="embeddings_endpoint">Embeddings base URL</label>
					{#if embeddingPreset}
						<input
							id="embeddings_endpoint"
							type="url"
							class="input"
							value={embeddingPreset.baseUrl}
							readonly
						/>
						<p class="field-hint">Set by the provider you picked.</p>
					{:else}
						<input
							bind:this={embeddingsEndpointBox}
							id="embeddings_endpoint"
							type="url"
							class="input"
							value={embeddingsChanging?.endpoint ?? data.embeddings.endpoint}
							disabled={embeddingsChanging !== null || embeddingsSave.saving}
							placeholder="http://localhost:11434/v1"
							onchange={changeEmbeddingsEndpoint}
							onkeydown={(event) => {
								if (event.key === 'Enter') {
									event.preventDefault();
									event.currentTarget.blur();
								}
							}}
						/>
						<p class="field-hint">
							Example: <code style="font-family: var(--font-mono); font-size: 12px;">
								http://localhost:11434/v1
							</code>
							for Ollama, or
							<code style="font-family: var(--font-mono); font-size: 12px;">
								http://localhost:1234/v1
							</code> for LM Studio. The new address is used once you leave the box.
						</p>
					{/if}
				</div>
				<div
					class="settings-wait"
					inert={embeddingsChanging !== null || embeddingsSave.saving}
					aria-busy={embeddingsChanging !== null || embeddingsSave.saving}
				>
					{#key embeddingsSave.rebuilt}
						<div class="field">
							<label for="embeddings_api_key">Embeddings API key</label>
							<input
								bind:this={embeddingKeyField}
								id="embeddings_api_key"
								name="embeddingsApiKey"
								type="password"
								class="input"
								autocomplete="off"
								placeholder={data.embeddings.hasKey
									? 'Saved. Leave blank to keep it.'
									: (embeddingPreset?.keyHint ?? '')}
								onbeforeinput={embeddingsKey.onbeforeinput}
								oninput={embeddingsKey.oninput}
							/>
							<p class="field-hint">
								{#if embeddingsKey.cleared}
									The key you typed is not used here, because the provider or base URL changed.
									Enter the key for the provider and base URL shown above if they need one.
								{:else}
									Leave blank to keep your saved key. A server on your own machine usually needs
									none.
								{/if}
							</p>
						</div>
						<div class="field">
							<label for="embeddings_model">Embeddings model</label>
							<input
								id="embeddings_model"
								name="embeddingsModel"
								type="text"
								class="input"
								spellcheck="false"
								autocomplete="off"
								value={data.embeddings.model}
								placeholder={embeddingPreset?.suggestedModel ?? 'nomic-embed-text'}
							/>
							<p class="field-hint">
								The embeddings model's name exactly as your provider lists it.
								{#if data.embeddings.dimensions}
									The last test found {formatNumber(data.embeddings.dimensions)} numbers per passage.
								{/if}
							</p>
						</div>
						<div class="field">
							<label for="embeddings_price">Embeddings price per million tokens (USD)</label>
							<input
								id="embeddings_price"
								name="embeddingsPrice"
								type="number"
								class="input"
								min="0"
								step="any"
								value={perMillionValue(data.embeddings.pricePerToken)}
								placeholder="No price"
							/>
							<p class="field-hint">
								Look it up on your provider's pricing page. Enter 0 for a model on your own machine.
								The spend cap above needs a price to count these requests.
							</p>
						</div>
					{/key}
				</div>
				<div class="settings-actions">
					<FormStatus
						{...statusOf(
							embeddingsSave,
							(form?.scope === 'embeddings' || form?.scope === 'embeddings-test') &&
								!('saved' in form) &&
								!('dimensions' in form && form.dimensions) &&
								form.message,
							form?.scope === 'embeddings' &&
								'saved' in form &&
								form.saved &&
								(form.message ?? 'Saved.'),
							form?.scope === 'embeddings-test' &&
								'dimensions' in form &&
								form.dimensions &&
								`Connected. Each passage becomes ${formatNumber(form.dimensions)} numbers.${form.message ? ` ${form.message}` : ''}`
						)}
					/>
					<button
						type="submit"
						class="btn btn-ghost"
						formaction={ownAction('testEmbeddings')}
						aria-disabled={embeddingsSave.held}
					>
						Test embeddings
					</button>
					{@render saveButtons(embeddingsSave)}
				</div>
			</form>
		</div>
	</div>

	{#if data.embeddings.ready || data.embeddingIndexes.length > 0}
		<div class="admin-block" id="assistant-embeddings-index">
			<div class="settings-group">
				<header class="settings-group-header">
					<h2 class="settings-group-title">
						Search index <HelpLink topic="account" label="the search index" />
					</h2>
					<p class="settings-group-subtitle">
						Index a universe so Codex can find passages in your stories there by what they mean.
						Each scene is sent to your embeddings model once, and again when you change it.
						{#if data.embeddings.ready && data.embeddings.autoIndex}
							With Index universes automatically on, a universe is indexed on its own once it has
							scene text, unless you deleted its index, it would send more than about 50,000 tokens,
							or the universes waiting to be indexed would together send more than that.
						{/if}
					</p>
					{#if !data.embeddings.ready}
						<p class="field-hint">
							Embeddings are off, so nothing is indexed. You can still delete what was indexed.
						</p>
					{/if}
				</header>
				{#if data.embeddingIndexes.length === 0}
					<p class="field-hint">You have no stories to index yet.</p>
				{:else}
					<div class="admin-card tight">
						<div class="attn-list">
							{#each data.embeddingIndexes as index (index.universeId)}
								{@const running = indexing(index.universeId)}
								<div class="list-row">
									<div class="list-main">
										<div class="list-title">{index.name}</div>
										<div class="list-sub">{indexStatusText(index)}</div>
										{#if indexAsk?.index.universeId === index.universeId}
											<p class="field-hint">
												Indexing sends {estimatePhrase(indexAsk.estimate)} to your embeddings model.
											</p>
											<div class="settings-actions">
												<button
													type="button"
													class="btn btn-primary btn-sm"
													onclick={() => indexAsk && runIndex(indexAsk.index, indexAsk.estimate)}
												>
													Index
												</button>
												<button
													type="button"
													class="btn btn-secondary btn-sm"
													onclick={() => (indexAsk = null)}
												>
													Cancel
												</button>
											</div>
										{/if}
										{#if indexNote?.universeId === index.universeId}
											<FormStatus error={indexNote.text} />
										{/if}
									</div>
									{#if indexAsk?.index.universeId !== index.universeId}
										{#if !running && index.state !== 'current' && data.embeddings.ready}
											<button
												type="button"
												class="btn btn-ghost btn-sm"
												disabled={indexBusy === index.universeId}
												onclick={() => askIndex(index)}
											>
												{index.state === 'off' || index.state === 'deleted'
													? 'Index'
													: index.state === 'partial'
														? 'Continue'
														: 'Index again'}
											</button>
										{/if}
										{#if index.state !== 'off' && index.state !== 'deleted'}
											<button
												type="button"
												class="btn btn-ghost btn-sm danger"
												disabled={indexBusy === index.universeId}
												onclick={() => removeIndex(index)}
											>
												Delete index
											</button>
										{/if}
									{/if}
								</div>
							{/each}
						</div>
					</div>
				{/if}
			</div>
		</div>
	{/if}

	<div class="admin-block" id="assistant-usage">
		<div class="settings-group">
			<header class="settings-group-header">
				<h2 class="settings-group-title">
					Usage <HelpLink topic="account" label="usage and cost" />
				</h2>
				<p class="settings-group-subtitle">
					Every request the assistant sends to your endpoint, with the token counts it reported.
					Costs are estimates, shown for models that have a price.
				</p>
			</header>
			{#if data.assistantUsage.recent.length === 0 && data.assistantUsage.page === 0}
				<p class="field-hint">No requests yet.</p>
			{:else}
				{#if data.assistantUsage.totals.requests > 0}
					<p class="field-hint">
						Last 30 days: {data.assistantUsage.totals.requests} request{pluralSuffix(
							data.assistantUsage.totals.requests
						)}, {formatNumber(data.assistantUsage.totals.promptTokens)} tokens sent,
						{formatNumber(data.assistantUsage.totals.completionTokens)} received{#if data.assistantUsage.totals.webSearchRequests > 0},
							{data.assistantUsage.totals.webSearchRequests} web search{data.assistantUsage.totals
								.webSearchRequests === 1
								? ''
								: 'es'}{/if}{#if usageTotal !== null},
							{usageTotal}{/if}.
						{#if data.assistantUsage.totals.estimatedRequests > 0}
							Includes {data.assistantUsage.totals.estimatedRequests} estimated request{pluralSuffix(
								data.assistantUsage.totals.estimatedRequests
							)}.
						{/if}
					</p>
				{/if}
				<div>
					{#each data.assistantUsage.recent as entry (entry.id)}
						{@const cost = usageCost(entry)}
						<div class="list-row">
							<div class="list-main">
								<div class="list-title">{entry.model}</div>
								<div class="list-sub">
									{formatDateTime(entry.createdAt, page.data.timeZone)} - {entry.role}
									{#if entry.promptTokens !== null || entry.completionTokens !== null}
										- {formatNumber(entry.promptTokens ?? 0)} in / {formatNumber(
											entry.completionTokens ?? 0
										)} out{#if entry.estimated}, estimated{/if}
									{:else}
										- token counts not reported
									{/if}
									{#if entry.webSearchRequests}
										- {entry.webSearchRequests} web search{entry.webSearchRequests === 1
											? ''
											: 'es'}
									{/if}
									{#if cost !== null}
										- {spentPhrase(cost, false, 4)}
									{/if}
								</div>
							</div>
						</div>
					{/each}
				</div>
				{#if data.assistantUsage.page > 0 || data.assistantUsage.hasMore}
					<div class="settings-actions">
						{#if data.assistantUsage.page > 0}
							<a class="btn btn-ghost" href={usagePageHref(data.assistantUsage.page - 1)}>Newer</a>
						{/if}
						{#if data.assistantUsage.hasMore}
							<a class="btn btn-ghost" href={usagePageHref(data.assistantUsage.page + 1)}>Older</a>
						{/if}
					</div>
				{/if}
			{/if}
		</div>
	</div>
</div>
