<script lang="ts">
	import { ROLE_META } from '#lib/assistant-roles';
	import { page } from '$app/state';
	import type { ResolvedPathname } from '$app/types';
	import { withQuery } from '#lib/href';
	import { resolve } from '$app/paths';
	import { enhance, focusIsBeingRestored } from '#lib/enhance';
	import { applyAction, deserialize, type ActionResult, type SubmitFunction } from '$app/forms';
	import { tick, untrack } from 'svelte';
	import {
		autosaveSubmit,
		autosubmitForm,
		editedFields,
		forgetEdits,
		pressHeld,
		submitAndWait,
		NOT_SAVED,
		ownAction,
		reloadKeepingTyped,
		SAVE_TIME_LIMIT_MS,
		saveHeld,
		savingKey
	} from '#lib/autosave-form';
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
	import { resolveRoleModel, type AssistantRole } from '#lib/assistant-tuning';
	import FormStatus from '#lib/components/FormStatus.svelte';
	import HelpLink from '#lib/components/HelpLink.svelte';
	import RoleTuningModal from '#lib/components/RoleTuningModal.svelte';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// The Assistant's test saves first, so a test that failed still stored
	// the key; a refused save is the endpoint form's own failure.
	const saveAssistantEndpoint = savingKey(
		'apiKey',
		(result) =>
			result.type === 'success' ||
			(result.type === 'failure' && result.data?.scope === 'assistant-test')
	);
	// The embeddings test answers a failed test as a success: the save landed.
	const saveEmbeddings = savingKey('embeddingsApiKey', (result) => result.type === 'success');
	type Connection = { provider: string; endpoint: string };
	const sameConnection = (a: Connection, b: Connection) =>
		a.provider === b.provider && a.endpoint === b.endpoint;

	// The key box of a form whose fields belong to a connection. A key is for
	// the connection the page showed when the box was first typed into, and
	// every save that carries it posts that connection as the shown one. The
	// box keeps its text across a reload of the page data, which can bring in
	// a change made in another tab meanwhile, so posting what the page shows
	// by then could store the key for, and send it to, a server it was not
	// typed for (#2004). The server refuses such a save with a 409. Once the
	// page shows another stored connection, by any route, the box empties
	// (#1990) if the key was typed for another connection than that one
	// (#2015, see rebuildForConnection).
	function keyBox(opts: {
		name: string;
		shownFields: [provider: string, endpoint: string];
		shown: () => Connection;
		// A typed key was emptied or will not be used: show the hint.
		cleared: () => void;
		typed: () => void;
	}) {
		let typedFor: Connection | null = null;
		// A save of the form was refused with a 409 and none has landed since,
		// so what it held is still not saved (#2008).
		let refused = false;
		const field = (form: HTMLFormElement) => {
			const box = form.elements.namedItem(opts.name);
			return box instanceof HTMLInputElement ? box : undefined;
		};
		const empty = (box: HTMLInputElement | undefined) => {
			if (box) box.value = '';
			typedFor = null;
		};
		// Empties a key typed for another connection than the one shown now,
		// and shows the hint.
		const emptyIfMoved = (box: HTMLInputElement | undefined) => {
			if (!box?.value || (typedFor && sameConnection(typedFor, opts.shown()))) return;
			empty(box);
			opts.cleared();
		};
		return {
			// Typing over the whole box (a paste over a selected key) starts a
			// new key, for the connection shown now.
			onbeforeinput(event: Event & { currentTarget: HTMLInputElement }) {
				const box = event.currentTarget;
				if (box.selectionStart === 0 && box.selectionEnd === box.value.length) typedFor = null;
			},
			oninput(event: Event & { currentTarget: HTMLInputElement }) {
				typedFor = event.currentTarget.value ? (typedFor ?? opts.shown()) : null;
				opts.typed();
			},
			empty,
			emptyIfMoved,
			// Whether a refused save is still unsaved; told once.
			takeRefused() {
				const was = refused;
				refused = false;
				return was;
			},
			submit(submit: SubmitFunction): SubmitFunction {
				return async (input) => {
					// A queued save replaces these with the fields it was made with.
					if (typedFor && input.formData.get(opts.name)) {
						input.formData.set(opts.shownFields[0], typedFor.provider);
						input.formData.set(opts.shownFields[1], typedFor.endpoint);
					}
					const after = await submit(input);
					if (typeof after !== 'function') return after;
					return async (answer) => {
						await after(answer);
						const { result } = answer;
						if (result.type === 'failure' && result.status === 409) refused = true;
						else if (result.type === 'success') refused = false;
						const box = field(input.formElement);
						if (box && !box.value) typedFor = null;
					};
				};
			}
		};
	}
	type KeyBox = ReturnType<typeof keyBox>;

	// A form's connection (its provider and base URL) changes on its own, never
	// with an autosave: the change posts only the new provider and base URL,
	// with the ones the page showed when the writer made the change (`shown`,
	// read before any question is asked, so a reload while the question is
	// open cannot have it apply to a connection it was not asked about), and
	// the server refuses it if those are no longer stored. The rest of the
	// form waits meanwhile, so nothing is typed against the old connection,
	// and the page data reloads after. A key still in the box was typed for
	// the connection the page showed, so it is emptied once the change lands
	// (or, after a refusal, by rebuildForConnection). keyLost says a key typed
	// just before (whose save may have landed already) is not used on the new
	// connection, so the hint says so. A change with no answer in time counts
	// as not known: the page reloads to show what is stored. The reload has
	// the same time limit, so the form never stays held.
	// Returns 'changed', 'stale' (refused, the page now shows the stored
	// connection) or 'failed' (not known to have changed).
	async function changeConnection(opts: {
		action: string;
		scope: string;
		fields: Record<string, string>;
		shown: Connection;
		shownFields: [provider: string, endpoint: string];
		keyBox: HTMLInputElement | undefined;
		key: KeyBox;
		keyLost: boolean;
		keyCleared: () => void;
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
		if (outcome === 'changed' && (opts.keyBox?.value || opts.keyLost)) {
			opts.key.empty(opts.keyBox);
			opts.keyCleared();
		}
		// A save of the form refused just before was not made, so the change's
		// "Saved." must not read as covering it (#2008).
		if (result.type === 'success' && opts.key.takeRefused()) {
			const said = (result.data?.message as string | undefined) ?? 'Saved.';
			result = { ...result, data: { ...result.data, message: `${said} ${REFUSED_BEFORE}` } };
		}
		await applyAction(result);
		await Promise.race([
			reloadKeepingTyped(invalidateAll),
			new Promise((resolve) => setTimeout(resolve, SAVE_TIME_LIMIT_MS))
		]);
		return outcome;
	}

	// A press (Test connection) made while the form's connection is changing is
	// dropped: it would test the connection the page showed before. The rest of
	// the form is inert then, so this only catches a click that got through.
	function unlessChanging(submit: SubmitFunction, changing: () => boolean): SubmitFunction {
		return (input) => {
			if (changing() && input.submitter?.hasAttribute('formaction')) {
				input.cancel();
				return;
			}
			return submit(input);
		};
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

	const REFUSED_BEFORE =
		'A change you made on this form just before was not saved, because the provider or base URL had changed somewhere else. Check the settings below and make it again.';

	// Whether a field of the form matching `name` holds something: what is
	// saved, and a change still on its way, which the page data does not show
	// yet (#2003).
	function filled(form: HTMLFormElement | undefined, name: (field: string) => boolean): boolean {
		if (!form) return false;
		return [...new FormData(form).entries()].some(
			([field, value]) => name(field) && String(value).trim() !== ''
		);
	}
	function hasParams(params: Record<string, unknown> | undefined): boolean {
		return !!params && Object.keys(params).length > 0;
	}

	// The stored connection changed, however the page learnt of it: the reload
	// after another form's save, after a save refused with a 409, after a
	// change of connection made here (landed, refused or unanswered), or
	// after indexing ended. The fields bound to that connection (`bound`:
	// model picks, typed prices, extra settings; the embeddings model and
	// price) may hold edits made for the old one, and a save would post them
	// with the new connection as the shown one, so their edits go, and the
	// forms are built again from the reloaded data, so they show what is
	// stored. Other unsaved edits (a spend cap, a key typed for the connection
	// now stored) are not tied to a server: they stay, with what their fields
	// hold, and go with the next save. A key typed for another connection is
	// emptied (see keyBox). An open Tune window stays: it shows the stored
	// settings again with a notice, unless its own save is on its way, which
	// then reopens it itself (saveTuning), and the table is built again once
	// the window closes.
	const rebuilt = $state({ endpoint: 0, models: 0, embeddings: 0 });
	type Body = { form: () => HTMLFormElement | undefined; body: keyof typeof rebuilt };
	function rebuildOnConnectionChange(opts: {
		connection: () => string;
		bodies: Body[];
		bound: (name: string) => boolean;
		keyName: string;
		key: KeyBox;
	}) {
		let last = opts.connection();
		$effect(() => {
			const now = opts.connection();
			if (now === last) return;
			last = now;
			untrack(() => rebuildForConnection(opts));
		});
	}
	function rebuildForConnection(opts: {
		bodies: Body[];
		bound: (name: string) => boolean;
		keyName: string;
		key: KeyBox;
	}) {
		const forms = opts.bodies.map((part) => part.form());
		const box = forms[0]?.elements.namedItem(opts.keyName);
		const keyBox = box instanceof HTMLInputElement ? box : undefined;
		opts.key.emptyIfMoved(keyBox);
		for (const form of forms) {
			if (!form) continue;
			forgetEdits(form, (name) => opts.bound(name) || (name === opts.keyName && !keyBox?.value));
		}
		const tuneOpen = opts.bodies.some((part) => part.body === 'models') && tuningRole !== null;
		if (tuneOpen) {
			modelsRebuildDue = true;
			if (tuningSaving) tuningMovedWhileSaving = true;
			else {
				tuningNotice ??= TUNING_MOVED;
				tuningOpened += 1;
			}
		}
		void rebuild(opts.bodies.filter((part) => !(tuneOpen && part.body === 'models')));
	}
	// Builds form bodies again from the page data (a `{#key}` block per form),
	// since a reload writes a control only when its stored value changed.
	// Fields whose edits are still marked keep what they hold, and their
	// marks. Focus goes back to the control it was on, found by its id, its
	// name or the role of its Tune button; otherwise it is left alone.
	async function rebuild(parts: Body[]) {
		type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
		const isControl = (el: unknown): el is Control =>
			el instanceof HTMLInputElement ||
			el instanceof HTMLSelectElement ||
			el instanceof HTMLTextAreaElement;
		const forms = parts.map((part) => part.form()).filter((form) => form !== undefined);
		const kept = forms.flatMap((form) =>
			editedFields(form).flatMap((edit) => {
				const field = form.elements.namedItem(edit.name);
				if (!isControl(field)) return [];
				const value = edit.value ?? field.value;
				const checked = edit.checked ?? ('checked' in field && field.checked);
				return [{ form, name: edit.name, value, checked }];
			})
		);
		const active = document.activeElement;
		const focusForm =
			active instanceof HTMLElement && !active.closest('[data-saved-apart]')
				? forms.find((form) => form.contains(active))
				: undefined;
		const focus =
			focusForm && active instanceof HTMLElement
				? { id: active.id, name: active.getAttribute('name'), tune: active.dataset.tune }
				: null;
		if (parts.length === 0) return;
		for (const part of parts) rebuilt[part.body] += 1;
		await tick();
		for (const { form, name, value, checked } of kept) {
			const field = form.elements.namedItem(name);
			if (!isControl(field)) continue;
			if (field instanceof HTMLInputElement && field.type === 'checkbox') field.checked = checked;
			else field.value = value;
			// Marks the field again, as the writer's edit.
			field.dispatchEvent(new Event('input', { bubbles: true }));
		}
		if (focusForm && focus && !(active as HTMLElement).isConnected) {
			const again =
				(focus.id && document.getElementById(focus.id)) ||
				(focus.name && focusForm.elements.namedItem(focus.name)) ||
				(focus.tune && focusForm.querySelector(`[data-tune="${focus.tune}"]`));
			if (again instanceof HTMLElement) again.focus();
		}
	}

	// Counts a form's saves and presses on their way, so a change of
	// connection can wait for them, and for the reload each answer brings,
	// before it counts what it clears. Test connection is waited for too, or
	// its answer would land after the change and replace what the change
	// said (#2015). Discover models saves nothing and is not waited for.
	// `testing` says a Test connection press is on its way or queued, so a change
	// waiting for it can say so.
	function counted(submit: SubmitFunction) {
		let form: HTMLFormElement | undefined;
		let sending = 0;
		let presses = $state(0);
		return {
			submit: (async (input) => {
				form = input.formElement;
				const after = await submit(input);
				if (typeof after !== 'function' || input.submitter?.dataset.noAutosave !== undefined) {
					return after;
				}
				const press = input.submitter?.hasAttribute('formaction') === true;
				sending += 1;
				if (press) presses += 1;
				return async (answer) => {
					try {
						await after(answer);
					} finally {
						sending -= 1;
						if (press) presses -= 1;
					}
				};
			}) satisfies SubmitFunction,
			get testing() {
				return presses > 0 || (form !== undefined && pressHeld(form));
			},
			async settled() {
				while (sending > 0 || (form && saveHeld(form))) {
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
			}
		};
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
	// What the row shows next to its Tune button: only the settings this
	// provider reads, so it matches what the modal offers. Values stored for the
	// other provider stay untouched and unlisted.
	function tuningSummary(role: AssistantRole): string {
		const tuning = savedTuning[role];
		if (!tuning) return 'Defaults';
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
		return parts.length > 0 ? parts.join(', ') : 'Defaults';
	}

	// The role whose tuning modal is open. Done saves what the modal held back
	// (see RoleTuningModal).
	let tuningRole = $state<(typeof ROLE_META)[number] | null>(null);
	let tuningModal = $state<ReturnType<typeof RoleTuningModal>>();
	let modelsForm = $state<HTMLFormElement>();
	function openTuning(role: (typeof ROLE_META)[number]) {
		tuningNotice = null;
		tuningRole = role;
	}
	// A refusal with status 409 (the page was out of date), or another stored
	// connection while the window is open, opens it again on the stored
	// settings with a notice: the writer makes the change again. With another
	// save of the form queued behind, the reload comes with that save's answer,
	// and rebuildForConnection opens it again then.
	let tuningNotice = $state<string | null>(null);
	let tuningOpened = $state(0);
	let tuningSaving = false;
	// The stored connection changed while the window's save was on its way.
	let tuningMovedWhileSaving = false;
	// The table waits for the window to close before it is built again.
	let modelsRebuildDue = false;
	// The save posts only the tuning fields edited in the modal, and the modal
	// stays open until it lands.
	async function saveTuning(): Promise<string | null> {
		if (!modelsForm) return TUNING_NOT_SAVED;
		tuningSaving = true;
		tuningMovedWhileSaving = false;
		let result: ActionResult | null;
		try {
			result = await submitAndWait(modelsForm);
		} finally {
			tuningSaving = false;
		}
		const moved = tuningMovedWhileSaving;
		tuningMovedWhileSaving = false;
		if (result?.type === 'success') return null;
		const message = result?.type === 'failure' ? result.data?.message : undefined;
		const said = typeof message === 'string' && message ? message : TUNING_NOT_SAVED;
		const stale = result?.type === 'failure' && result.status === 409;
		// Its edits went with the old connection, so Done again would post
		// nothing: the window opens again on the stored settings. The page data
		// is already new after a move; after a 409 with another save queued
		// behind, the reload comes later and opens it then.
		if (moved || stale) {
			tuningNotice = stale ? said : TUNING_MOVED;
			if (moved || !saveHeld(modelsForm)) tuningOpened += 1;
		}
		return said;
	}
	const TUNING_NOT_SAVED = 'Not saved. Check your connection and press Done again.';
	const TUNING_MOVED =
		'The provider or base URL was changed somewhere else, such as in another tab. Check these settings and make your change again.';
	function closeTuning() {
		// The window's edits leave the form with it, saved or not.
		const role = tuningRole;
		if (role && modelsForm) forgetEdits(modelsForm, (name) => name.startsWith(`${role.id}-`));
		tuningRole = null;
		if (modelsRebuildDue) {
			modelsRebuildDue = false;
			void rebuild([{ form: () => modelsForm, body: 'models' }]);
		}
		// Back to the role's Tune button, which a rebuild may have replaced.
		void tick().then(() => {
			if (role) modelsForm?.querySelector<HTMLElement>(`[data-tune="${role.id}"]`)?.focus();
		});
	}
	// Leaving the page with unsaved changes in the window asks first, as
	// Cancel does, so they are neither lost unasked nor saved by the retry of
	// a failed save on the way out. The page calls it before its autosave
	// flush; true when the window holds the navigation.
	export function holdsLeaving(navigation: BeforeNavigate): boolean {
		if (!tuningRole || !tuningModal?.unsaved()) return false;
		navigation.cancel();
		const to = navigation.to?.url;
		// Closing the tab: the browser asks.
		if (navigation.type === 'leave' || !to) return true;
		const delta = navigation.type === 'popstate' ? navigation.delta : undefined;
		// After the navigation's other handlers, which answer any open question.
		setTimeout(async () => {
			if (!(await tuningModal?.cancel())) return;
			if (delta) history.go(delta);
			else if (navigation.willUnload || to.origin !== location.origin) location.href = to.href;
			// eslint-disable-next-line svelte/no-navigation-without-resolve -- where the writer was going
			else await goto(to);
		});
		return true;
	}
	// A discovery result must outlive the action data that carried it: with
	// role picks saving on change, the next save would otherwise wipe the list
	// after the first pick.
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
	function dropStaleDiscovery(submit: SubmitFunction): SubmitFunction {
		return async (input) => {
			const after = await submit(input);
			if (typeof after !== 'function' || input.submitter?.dataset.scope !== 'assistant-discover') {
				return after;
			}
			return async (answer) => {
				const { result } = answer;
				if (result.type === 'success' && result.data?.connection !== connectionShown) return;
				await after(answer);
			};
		};
	}
	$effect(() => {
		if (discoveredFor !== null && discoveredFor !== connectionShown) {
			discoveredModels = [];
			discoveredFor = null;
		}
	});
	// A save's notice that came before the discovery answer is added to it (see
	// showAnswer in autosave-form).
	function discoverNotice(answer: object): string | undefined {
		return (answer as { message?: string }).message;
	}
	let modelFilter = $state('');
	const modelOptions = $derived.by(() => {
		const filter = modelFilter.trim().toLowerCase();
		const ids = discoveredModels
			.map((m) => m.id)
			.filter((id) => !filter || id.toLowerCase().includes(filter));
		// A provider with verified ids offers them before any discovery.
		const suggested = Object.values(data.modelGuide.providers[selectedProvider])
			.map((tier) => tier.id)
			.filter((id): id is string => !!id && (!filter || id.toLowerCase().includes(filter)));
		return [
			...new Set([
				...ids,
				...suggested,
				...Object.values(savedModels).filter((m): m is string => !!m)
			])
		];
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
	// A stored per-token price back as the dollars per million tokens that were
	// typed, without the rounding noise of the division.
	// The form saves on every change, and half a price cannot be stored, so a
	// pair with one box filled waits for the other before it saves. A change
	// elsewhere on the form still saves, and the reply names the unfinished pair.
	// An edit of either box marks both (data-edits), so a pair is always
	// posted whole. A model id may hold a space, so the names go as a list.
	function priceEdits(model: string): string {
		return JSON.stringify([`price-in-${model}`, `price-out-${model}`]);
	}
	function holdHalfPrice(event: Event & { currentTarget: HTMLElement }) {
		const filled = [...event.currentTarget.querySelectorAll('input')].filter(
			(box) => box.value.trim() !== ''
		);
		if (filled.length === 1) event.stopPropagation();
	}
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
	let apiKeyField = $state<HTMLInputElement>();
	let endpointBox = $state<HTMLInputElement>();
	let endpointForm = $state<HTMLFormElement>();
	// A change of connection, or a refusal, emptied a key the writer had typed (#1980).
	let apiKeyCleared = $state(false);
	const assistantKey = keyBox({
		name: 'apiKey',
		shownFields: ['shownProvider', 'shownEndpoint'],
		shown: () => ({ provider: data.assistant.provider, endpoint: data.assistant.endpoint }),
		cleared: () => (apiKeyCleared = true),
		typed: () => (apiKeyCleared = false)
	});
	const endpointSaves = counted(saveAssistantEndpoint);
	const saveEndpointForm = unlessChanging(
		assistantKey.submit(endpointSaves.submit),
		() => assistantChanging !== null
	);
	const modelsSaves = counted(dropStaleDiscovery(autosaveSubmit));
	const roleIds = new Set<string>(ROLE_META.map((role) => role.id));
	rebuildOnConnectionChange({
		connection: () => `${data.assistant.provider} ${data.assistant.endpoint}`,
		bodies: [
			{ form: () => endpointForm, body: 'endpoint' },
			{ form: () => modelsForm, body: 'models' }
		],
		bound: (name) =>
			roleIds.has(name) ||
			name.startsWith('price-') ||
			name === 'extraParams' ||
			name.endsWith('-extraParams'),
		keyName: 'apiKey',
		key: assistantKey
	});
	// A change of connection waits for the saves of the forms it clears on
	// their way, so what it asks about is what they stored.
	let assistantSettling = $state(false);
	async function assistantSettled() {
		assistantSettling = true;
		try {
			await Promise.all([endpointSaves.settled(), modelsSaves.settled()]);
		} finally {
			assistantSettling = false;
		}
	}
	// The custom base URL a switch to a preset left, put back by a switch to
	// Custom endpoint on this page.
	let lastCustomEndpoint = '';
	async function changeAssistantConnection(
		provider: string,
		endpoint: string,
		shown: Connection,
		keyLost: boolean,
		mayClear: ConnectionClear[]
	) {
		assistantChanging = { provider: provider as PageData['assistant']['provider'], endpoint };
		let outcome: Awaited<ReturnType<typeof changeConnection>>;
		try {
			outcome = await changeConnection({
				action: 'switchAssistantConnection',
				scope: 'assistant-endpoint',
				fields: { provider, endpoint },
				shown,
				shownFields: ['shownProvider', 'shownEndpoint'],
				keyBox: apiKeyField,
				key: assistantKey,
				keyLost,
				keyCleared: () => (apiKeyCleared = true),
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
	const typedPrices = () =>
		Object.keys(manualPricing).length > 0 ||
		filled(modelsForm, (name) => name.startsWith('price-'));
	// What a switch of provider clears on the server: what the page data shows,
	// once the forms' saves have landed, and what the forms still hold (a key
	// in its box). The switch posts this list, and the server refuses it if
	// it would clear anything else (saved in another tab meanwhile).
	function providerSwitchClears(keyTyped: boolean): ConnectionClear[] {
		const roles = new Set<string>(ROLE_META.map((role) => role.id));
		const clears: [ConnectionClear, boolean][] = [
			['key', data.assistant.hasKey || keyTyped],
			[
				'picks',
				Object.values(savedModels).some(Boolean) || filled(modelsForm, (name) => roles.has(name))
			],
			['scopeModels', data.scopeModels.length > 0],
			[
				'extraParams',
				hasParams(data.assistant.extraParams) ||
					ROLE_META.some((role) => hasParams(savedTuning[role.id]?.extraParams)) ||
					filled(modelsForm, (name) => name.endsWith('-extraParams')) ||
					filled(endpointForm, (name) => name === 'extraParams')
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
		if (provider === data.assistant.provider || assistantChanging || assistantSettling) return;
		await assistantSettled();
		const shown = { provider: data.assistant.provider, endpoint: data.assistant.endpoint };
		if (provider === shown.provider) return;
		// A key still in the box has not been saved, and would be saved first.
		const keyTyped = !!apiKeyField?.value;
		const cleared = providerSwitchClears(keyTyped);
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
		await changeAssistantConnection(provider, endpoint, shown, keyTyped, cleared);
	}
	// A new custom base URL applies when the box loses focus. Another server
	// clears the saved key and the typed prices, so it asks first.
	function changeEndpoint(event: Event & { currentTarget: HTMLInputElement }) {
		const box = event.currentTarget;
		onRealChange(box, async () => {
			const endpoint = box.value.trim();
			if (endpoint === data.assistant.endpoint || assistantChanging || assistantSettling) return;
			await assistantSettled();
			const shown = { provider: data.assistant.provider, endpoint: data.assistant.endpoint };
			const stored = shown.endpoint;
			if (endpoint === stored) return;
			const from = urlParts(stored);
			const to = urlParts(endpoint);
			// The key goes on any change of address (a port or http and https
			// included), the typed prices only on another host.
			const keyGoes = !!stored && !!from && !!to && from.origin !== to.origin;
			const keyTyped = keyGoes && !!apiKeyField?.value;
			const clears: [ConnectionClear, boolean][] = [
				['key', keyGoes && (data.assistant.hasKey || keyTyped)],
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
			await changeAssistantConnection('custom', endpoint, shown, keyTyped, cleared);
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
	let embeddingKeyCleared = $state(false);
	const embeddingsKey = keyBox({
		name: 'embeddingsApiKey',
		shownFields: ['embeddingsShownProvider', 'embeddingsShownEndpoint'],
		shown: () => ({ provider: data.embeddings.provider, endpoint: data.embeddings.endpoint }),
		cleared: () => (embeddingKeyCleared = true),
		typed: () => (embeddingKeyCleared = false)
	});
	const embeddingsSaves = counted(saveEmbeddings);
	rebuildOnConnectionChange({
		connection: () => `${data.embeddings.provider} ${data.embeddings.endpoint}`,
		bodies: [{ form: () => embeddingsForm, body: 'embeddings' }],
		bound: (name) => name === 'embeddingsModel' || name === 'embeddingsPrice',
		keyName: 'embeddingsApiKey',
		key: embeddingsKey
	});
	// A price typed for one embeddings model means nothing for another. A new
	// model saved elsewhere (another tab) drops an unsaved price edit, and the
	// form shows the stored price; one changed on this page drops it at once
	// (data-drops-edits on the model box).
	let modelChangedHere: string | null = null;
	let storedModel = untrack(() => data.embeddings.model);
	$effect(() => {
		const now = data.embeddings.model;
		if (now === storedModel) return;
		storedModel = now;
		if (now === modelChangedHere) return;
		untrack(() => {
			const form = embeddingsForm;
			if (!form || !editedFields(form).some((edit) => edit.name === 'embeddingsPrice')) return;
			forgetEdits(form, (name) => name === 'embeddingsPrice');
			void rebuild([{ form: () => embeddingsForm, body: 'embeddings' }]);
		});
	});
	const saveEmbeddingsForm = unlessChanging(
		embeddingsKey.submit(embeddingsSaves.submit),
		() => embeddingsChanging !== null
	);
	let embeddingsSettling = $state(false);
	async function embeddingsSettled() {
		embeddingsSettling = true;
		try {
			await embeddingsSaves.settled();
		} finally {
			embeddingsSettling = false;
		}
	}
	let lastCustomEmbeddingsEndpoint = '';
	async function changeEmbeddingsConnection(
		provider: string,
		endpoint: string,
		shown: Connection,
		keyLost: boolean,
		mayClear: ('model' | 'price')[]
	) {
		embeddingsChanging = { provider: provider as PageData['embeddings']['provider'], endpoint };
		let outcome: Awaited<ReturnType<typeof changeConnection>>;
		try {
			outcome = await changeConnection({
				action: 'switchEmbeddingsConnection',
				scope: 'embeddings',
				fields: { embeddingsProvider: provider, embeddingsEndpoint: endpoint },
				shown,
				shownFields: ['embeddingsShownProvider', 'embeddingsShownEndpoint'],
				keyBox: embeddingKeyField,
				key: embeddingsKey,
				keyLost,
				keyCleared: () => (embeddingKeyCleared = true),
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
	// clears, and a key just typed, which stays with the server it was typed
	// for (its save lands first) and is not used on the new one.
	function embeddingsChangeBody(kinds: ('price' | 'model')[], keyTyped: boolean): string {
		const cleared = kinds.map((kind) =>
			kind === 'price' ? 'the price you typed' : 'the model name'
		);
		return [
			cleared.length > 0 ? `This clears ${listPhrase(cleared)}.` : '',
			keyTyped ? 'The API key you typed is for the settings shown now, not for the new ones.' : ''
		]
			.filter(Boolean)
			.join(' ');
	}
	const embeddingsPriceSet = () =>
		data.embeddings.pricePerToken !== undefined ||
		filled(embeddingsForm, (name) => name === 'embeddingsPrice');
	// A switch clears a typed price and the model name on the server, so it
	// asks first when there is either to lose. The saved key stays with the
	// provider it was saved for, and the search index with the server it was
	// made on, so neither is lost.
	async function switchEmbeddingProvider(event: Event & { currentTarget: HTMLSelectElement }) {
		const select = event.currentTarget;
		const provider = select.value;
		if (provider === data.embeddings.provider || embeddingsChanging || embeddingsSettling) return;
		await embeddingsSettled();
		const shown = { provider: data.embeddings.provider, endpoint: data.embeddings.endpoint };
		if (provider === shown.provider) return;
		const keyTyped = !!embeddingKeyField?.value;
		const kinds: ('price' | 'model')[] = [];
		if (embeddingsPriceSet()) kinds.push('price');
		if (data.embeddings.model || filled(embeddingsForm, (name) => name === 'embeddingsModel')) {
			kinds.push('model');
		}
		const go =
			(kinds.length === 0 && !keyTyped) ||
			(await askConfirm({
				title: 'Switch embeddings provider?',
				body: embeddingsChangeBody(kinds, keyTyped),
				confirmLabel: 'Switch provider'
			}));
		if (!go) {
			select.value = data.embeddings.provider;
			return;
		}
		const endpoint = provider === 'custom' ? lastCustomEmbeddingsEndpoint : '';
		await changeEmbeddingsConnection(provider, endpoint, shown, keyTyped, kinds);
	}
	// As changeEndpoint. Another server clears the typed price. With the box
	// emptied, the server set before it was emptied is the one compared, as
	// on the server (see realServer in embeddings/config.ts).
	function changeEmbeddingsEndpoint(event: Event & { currentTarget: HTMLInputElement }) {
		const box = event.currentTarget;
		onRealChange(box, async () => {
			const endpoint = box.value.trim();
			if (endpoint === data.embeddings.endpoint || embeddingsChanging || embeddingsSettling) return;
			await embeddingsSettled();
			const shown = { provider: data.embeddings.provider, endpoint: data.embeddings.endpoint };
			if (endpoint === shown.endpoint) return;
			const to = urlParts(endpoint);
			const previous = data.embeddings.previousServer;
			const moves = !!endpoint && !!to && !!previous && `custom ${to.origin}` !== previous;
			const cleared: 'price'[] =
				moves && embeddingsPriceSet() && !data.embeddings.priceForNextServer ? ['price'] : [];
			// A key typed while the box was empty is for the first base URL entered.
			const keyTyped = moves && !!shown.endpoint && !!embeddingKeyField?.value;
			const go =
				(cleared.length === 0 && !keyTyped) ||
				(await askConfirm({
					title: 'Change embeddings base URL?',
					body: embeddingsChangeBody(cleared, keyTyped),
					confirmLabel: 'Change base URL'
				}));
			if (!go) {
				box.value = data.embeddings.endpoint;
				return;
			}
			await changeEmbeddingsConnection('custom', endpoint, shown, keyTyped, cleared);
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
		if (index.state === 'off') return 'Not indexed.';
		if (index.state === 'model-changed') {
			return 'Indexed with another embeddings model or server. Index it again to search it.';
		}
		if (index.state === 'partial') return `Not finished: ${of}. Select Continue to index the rest.`;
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
				data-edited-only
				use:enhance={autosaveSubmit}
				onchange={autosubmitForm}
			>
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
				<div class="settings-actions">
					<FormStatus
						error={form?.scope === 'assistant-identity' && form.message ? form.message : null}
						success={form?.scope === 'assistant-identity' && form.saved ? 'Saved.' : null}
					/>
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
				data-edited-only
				bind:this={endpointForm}
				use:enhance={saveEndpointForm}
				onchange={autosubmitForm}
			>
				<!-- Built again when the stored connection changes (rebuildForConnection). -->
				{#key rebuilt.endpoint}
					<!-- A save shown for another provider or base URL than the stored one is refused. -->
					<input type="hidden" name="shownProvider" value={data.assistant.provider} />
					<input type="hidden" name="shownEndpoint" value={data.assistant.endpoint} />
					<!-- The provider and base URL change on their own (changeConnection), not with a save. -->
					<div class="field">
						<label for="assistant_provider">Provider</label>
						<select
							id="assistant_provider"
							class="select"
							data-no-autosave
							value={selectedProvider}
							disabled={assistantChanging !== null || assistantSettling}
							onchange={switchProvider}
						>
							{#each data.providers as preset (preset.id)}
								<option value={preset.id}>{preset.label}</option>
							{/each}
							<option value="custom">Custom endpoint</option>
						</select>
						{#if assistantSettling && endpointSaves.testing}
							<p class="field-hint" role="status">Waiting for Test connection to finish...</p>
						{/if}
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
							<input
								id="endpoint"
								type="url"
								class="input"
								data-no-autosave
								value={activePreset.baseUrl}
								readonly
							/>
							<p class="field-hint">Set by the provider you picked.</p>
						{:else}
							<input
								bind:this={endpointBox}
								id="endpoint"
								type="url"
								class="input"
								data-no-autosave
								value={assistantChanging?.endpoint ?? data.assistant.endpoint}
								disabled={assistantChanging !== null || assistantSettling}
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
						inert={assistantChanging !== null}
						aria-busy={assistantChanging !== null}
					>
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
								{#if apiKeyCleared}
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
						<div class="settings-actions">
							{#if form?.scope === 'assistant-test' && 'reply' in form && form.reply}
								<FormStatus success={`Reply: ${form.reply}`} />
							{:else}
								<FormStatus
									error={(form?.scope === 'assistant-test' ||
										form?.scope === 'assistant-endpoint') &&
									form.message &&
									!('saved' in form && form.saved)
										? form.message
										: null}
									success={form?.scope === 'assistant-endpoint' && form.saved
										? (form.message ?? 'Saved.')
										: null}
								/>
							{/if}
							<button type="submit" class="btn btn-ghost" formaction={ownAction('testAssistant')}>
								Test connection
							</button>
						</div>
					</div>
				{/key}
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
				data-edited-only
				bind:this={modelsForm}
				use:enhance={modelsSaves.submit}
				onchange={autosubmitForm}
			>
				<!-- Built again when the stored connection changes (rebuildForConnection). -->
				{#key rebuilt.models}
					<!-- Held while the provider or base URL changes, as on the Endpoint form. -->
					<div
						class="settings-wait"
						inert={assistantChanging !== null}
						aria-busy={assistantChanging !== null}
					>
						<!-- Picks and prices made for another provider or host are refused (#1956, #1978). -->
						<input type="hidden" name="shownProvider" value={data.assistant.provider} />
						<input type="hidden" name="shownEndpoint" value={data.assistant.endpoint} />
						{#if discoveredModels.length > 20}
							<div class="field">
								<label for="model_filter">Filter models</label>
								<input
									id="model_filter"
									type="search"
									class="input"
									data-no-autosave
									bind:value={modelFilter}
									placeholder="Type part of a model name"
								/>
								<p class="field-hint">
									Narrows the lists below. Models you already picked always stay listed.
								</p>
							</div>
						{/if}
						<div class="role-table">
							{#each ROLE_META as role (role.id)}
								<div class="role-row">
									<div class="role-row-label">
										<div class="role-row-name">{role.name}</div>
										<div class="role-row-hint">{role.hint}</div>
										<div class="role-row-hint">Suggested: {suggestionLine(role.id)}.</div>
									</div>
									<div class="role-row-controls">
										<select class="select" name={role.id}>
											<option value="" selected={!savedModels[role.id]}>
												{unpickedLabel(role.id)}
											</option>
											{#each modelOptions as model (model)}
												<option value={model} selected={savedModels[role.id] === model}>
													{modelLabel(model)}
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
						{#if tuningRole}
							<!-- Rendered inside the form so its fields save with the table. Only
					     the fields edited in it are posted. -->
							{#key `${tuningRole.id} ${tuningOpened}`}
								<RoleTuningModal
									bind:this={tuningModal}
									role={tuningRole}
									suggestion={suggestionLine(tuningRole.id)}
									saved={savedTuning[tuningRole.id] ?? {}}
									anthropic={anthropicShown}
									model={runningModel(tuningRole.id)}
									contextWindow={savedModels[tuningRole.id]
										? contextWindow(savedModels[tuningRole.id]!)
										: undefined}
									notice={tuningNotice}
									onSave={saveTuning}
									onClose={closeTuning}
								/>
							{/key}
						{/if}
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
											<div class="price-pair" onchange={holdHalfPrice}>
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
						<div class="settings-actions">
							{#if form?.scope === 'assistant-discover' && 'models' in form}
								<FormStatus
									success={`Found ${discoveredModels.length} model${pluralSuffix(discoveredModels.length)}.${discoverNotice(form) ? ` ${discoverNotice(form)}` : ''}`}
								/>
							{:else}
								<FormStatus
									error={(form?.scope === 'assistant-discover' ||
										form?.scope === 'assistant-models') &&
									form.message
										? form.message
										: null}
									success={form?.scope === 'assistant-models' && form.saved ? 'Saved.' : null}
								/>
							{/if}
							<!-- Saves nothing, so it goes at once, beside the form's saves. -->
							<button
								type="submit"
								class="btn btn-ghost"
								formaction={ownAction('discoverAssistantModels')}
								data-no-autosave
								data-scope="assistant-discover"
							>
								Discover models
							</button>
						</div>
					</div>
				{/key}
			</form>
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
				data-edited-only
				bind:this={embeddingsForm}
				use:enhance={saveEmbeddingsForm}
				onchange={autosubmitForm}
			>
				<!-- Built again when the stored connection changes (rebuildForConnection). -->
				{#key rebuilt.embeddings}
					<!-- As on the Endpoint form. -->
					<input type="hidden" name="embeddingsShownProvider" value={data.embeddings.provider} />
					<input type="hidden" name="embeddingsShownEndpoint" value={data.embeddings.endpoint} />
					<div
						class="settings-wait"
						inert={embeddingsChanging !== null}
						aria-busy={embeddingsChanging !== null}
					>
						<div class="field">
							<label class="check-row">
								<input type="checkbox" name="embeddingsEnabled" checked={data.embeddings.enabled} />
								Use embeddings
							</label>
							{#if embeddingsWaiting}
								<p class="field-hint">{embeddingsWaiting}</p>
							{/if}
						</div>
					</div>
					<div class="field">
						<label for="embeddings_provider">Embeddings provider</label>
						<select
							id="embeddings_provider"
							class="select"
							data-no-autosave
							value={embeddingProvider}
							disabled={embeddingsChanging !== null || embeddingsSettling}
							onchange={switchEmbeddingProvider}
						>
							{#each data.embeddingProviders as preset (preset.id)}
								<option value={preset.id}>{preset.label}</option>
							{/each}
							<option value="custom">Custom endpoint</option>
						</select>
						{#if embeddingsSettling && embeddingsSaves.testing}
							<p class="field-hint" role="status">Waiting for Test embeddings to finish...</p>
						{/if}
						{#if embeddingPreset}
							<p class="field-hint">
								<a
									href={embeddingPreset.docsUrl}
									target="_blank"
									rel="external noopener noreferrer"
								>
									Get an API key
								</a>
								from {embeddingPreset.label}.
							</p>
						{:else}
							<p class="field-hint">
								Any server with an OpenAI-compatible embeddings endpoint, such as Ollama or LM
								Studio on your own machine.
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
								data-no-autosave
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
								data-no-autosave
								value={embeddingsChanging?.endpoint ?? data.embeddings.endpoint}
								disabled={embeddingsChanging !== null || embeddingsSettling}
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
						inert={embeddingsChanging !== null}
						aria-busy={embeddingsChanging !== null}
					>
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
								{#if embeddingKeyCleared}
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
								data-drops-edits="embeddingsPrice"
								onchange={(event) => (modelChangedHere = event.currentTarget.value.trim())}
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
								data-stored={perMillionValue(data.embeddings.pricePerToken)}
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
						<div class="settings-actions">
							{#if form?.scope === 'embeddings-test' && 'dimensions' in form && form.dimensions}
								<FormStatus
									success={`Connected. Each passage becomes ${formatNumber(form.dimensions)} numbers.${form.message ? ` ${form.message}` : ''}`}
								/>
							{:else}
								<FormStatus
									error={(form?.scope === 'embeddings' || form?.scope === 'embeddings-test') &&
									form.message &&
									!('saved' in form)
										? form.message
										: null}
									success={form?.scope === 'embeddings' && 'saved' in form && form.saved
										? (form.message ?? 'Saved.')
										: null}
								/>
							{/if}
							<button type="submit" class="btn btn-ghost" formaction={ownAction('testEmbeddings')}>
								Test embeddings
							</button>
						</div>
					</div>
				{/key}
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
												{index.state === 'off'
													? 'Index'
													: index.state === 'partial'
														? 'Continue'
														: 'Index again'}
											</button>
										{/if}
										{#if index.state !== 'off'}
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
