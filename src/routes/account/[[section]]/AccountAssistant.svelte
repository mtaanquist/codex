<script lang="ts">
	import { ROLE_META } from '#lib/assistant-roles';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { enhance } from '#lib/enhance';
	import { tick, untrack } from 'svelte';
	import { ownAction, reloadKeepingTyped } from '#lib/autosave-form';
	import {
		changeConnection,
		heldBy,
		keyBox,
		onConnectionChange,
		onRealChange,
		urlParts,
		savedForm,
		statusOf,
		type Connection,
		type LeaveState,
		type SavedForm
	} from '#lib/saved-form.svelte';
	import type { TokenPrice } from '#lib/assistant-cost';
	import { askConfirm } from '#lib/confirm.svelte';
	import { formatNumber, listPhrase } from '#lib/format';
	import { invalidateAll } from '$app/navigation';
	import { indexActionLabel, indexStatusText } from '#lib/search-index';
	import { indexRunning, reloadWhenIndexingEnds, SearchIndexFlow } from '#lib/search-index.svelte';
	import {
		patchRoleTuning,
		resolveRoleModel,
		type AssistantRole,
		type RoleTuning
	} from '#lib/assistant-tuning';
	import ConnectionPicker from '#lib/components/ConnectionPicker.svelte';
	import FormStatus from '#lib/components/FormStatus.svelte';
	import HelpLink from '#lib/components/HelpLink.svelte';
	import RoleTuningModal from '#lib/components/RoleTuningModal.svelte';
	import SearchIndexAsk from '#lib/components/SearchIndexAsk.svelte';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// The Assistant's kill switch reads inverted: engaged (checked) means off.
	const assistantOff = $derived(!data.assistant.enabled);

	// The model dropdowns offer the models the connection knows of (what Account
	// > Connections discovered or was told), the provider's suggestions and any
	// model already chosen, so a saved pick always shows. A filter box narrows
	// large catalogues (OpenRouter lists hundreds); saved picks always stay in
	// the list so a save never silently drops one.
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
	// Another connection while the window holds changes opens it again on the
	// settings saved for that one with a notice: the writer makes the change again.
	let tuningNotice = $state<string | null>(null);
	let tuningOpened = $state(0);
	const TUNING_MOVED =
		'The Assistant now uses another connection. These are the settings saved for it: make your change again if it still applies.';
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

	// What the connection in use lists, as ScopeModels fetches it: a local
	// server reports its models by id only, with nothing for Connections to keep.
	let listed = $state<string[]>([]);
	$effect(() => {
		listed = [];
		if (!data.assistant.profileId || page.params.section !== 'assistant') return;
		const controller = new AbortController();
		fetch('/api/assistant/models', { signal: controller.signal })
			.then((response) => (response.ok ? response.json() : { models: [] }))
			.then((body: { models: string[] }) => (listed = body.models))
			.catch(() => {});
		return () => controller.abort();
	});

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
		return [...new Set([...knownModels, ...listed, ...suggested, ...saved])].map((id) => ({
			id,
			hidden: !!filter && !saved.includes(id) && !id.toLowerCase().includes(filter)
		}));
	});
	// What the connection knows of its models: prices and context windows
	// reported or typed on Account > Connections, the typed ones winning.
	const modelPricing = $derived({
		...data.assistant.modelPricing,
		...data.assistant.modelPricingManual
	} as Record<string, TokenPrice>);
	const modelContext = $derived({
		...data.assistant.modelContext,
		...data.assistant.modelContextManual
	} as Record<string, number>);
	const knownModels = $derived(
		[
			...new Set([
				...Object.keys(modelPricing),
				...Object.keys(modelContext),
				...Object.keys(data.assistant.modelVision ?? {})
			])
		].sort()
	);
	// A stored per-token price back as the dollars per million tokens that were
	// typed, without the rounding noise of the division.
	function perMillionValue(perToken: number | undefined): string {
		return perToken === undefined ? '' : String(Number((perToken * 1_000_000).toPrecision(12)));
	}
	function perMillion(perToken: number): string {
		const value = perToken * 1_000_000;
		return `$${value >= 100 ? value.toFixed(0) : value.toFixed(2)}`;
	}
	function modelLabel(id: string): string {
		const price = modelPricing[id];
		const tokens = modelContext[id];
		const parts = [
			price
				? `${perMillion(price.prompt)} in / ${perMillion(price.completion)} out per 1M tokens`
				: '',
			tokens ? `${formatNumber(tokens)} token context` : ''
		].filter(Boolean);
		return parts.length > 0 ? `${id} (${parts.join(', ')})` : id;
	}

	const selectedProvider = $derived(data.assistant.provider);
	const anthropicShown = $derived(selectedProvider === 'anthropic');
	// Extra request settings only reach an OpenAI-compatible endpoint; the Claude
	// provider has its own controls and ignores them, so the boxes stay hidden.
	const extraParamsShown = $derived(!!data.assistant.profileId && !anthropicShown);
	let identityForm = $state<HTMLFormElement>();
	let endpointForm = $state<HTMLFormElement>();
	const ASSISTANT_MOVED =
		'The Assistant now uses another connection, picked somewhere else such as in another tab. Your unsaved changes to models and settings were dropped. Make them again for the connection shown now.';
	const identitySave = savedForm({ form: () => identityForm });
	// Both forms name the connection they were shown for: a save made for
	// another one is refused (409) and the form is built again from what is
	// stored for the one in use.
	const endpointSave = savedForm({
		form: () => endpointForm,
		always: ['shownProfile'],
		bound: {
			names: (name) => ['extraParams', 'webSearch', 'cacheTtl', 'toolProfile'].includes(name),
			note: ASSISTANT_MOVED
		}
	});
	const roleIds = new Set<string>(ROLE_META.map((role) => role.id));
	const modelsSave = savedForm({
		form: () => modelsForm,
		always: ['shownProfile'],
		// A role's pick and every Tune field of it (named <role>-<field>).
		bound: { names: (name) => roleIds.has(name.split('-')[0]), note: ASSISTANT_MOVED },
		onCleared: () => (tuneEdits = {})
	});
	// Another connection in use: what was typed for the one before goes.
	onConnectionChange(
		() => data.assistant.profileId ?? '',
		() => {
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
	// The guide follows the live select, like the provider-specific controls.
	function suggestion(role: AssistantRole) {
		return data.modelGuide.providers[selectedProvider][data.modelGuide.tiers[role]];
	}
	function suggestionLine(role: AssistantRole): string {
		const { id, text } = suggestion(role);
		return id ? `${text} (${id})` : text;
	}
	// What a role runs on with nothing picked.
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

	// What leaving would lose, a Tune window's changes included (see
	// leaveGuard, which the page runs over every section).
	export function leaveState(): LeaveState {
		const forms = [identitySave, endpointSave, modelsSave, embeddingsSave];
		return {
			unsaved:
				forms.some((saved) => saved.dirty) || (tuningRole !== null && !!tuningModal?.unsaved()),
			saving: forms.some((saved) => saved.saving)
		};
	}

	// The search index of each universe. Indexing runs in the background and
	// shows in Background jobs; the list reloads when it ends.
	const indexFlow = new SearchIndexFlow(() => reloadKeepingTyped(invalidateAll));
	reloadWhenIndexingEnds(
		() => data.embeddingIndexes.map((row) => row.universeId),
		() => reloadKeepingTyped(invalidateAll)
	);
	// An estimate made with other settings than the saved ones is out of date:
	// the question goes once the embeddings form saves another model, server or
	// price.
	$effect(() => {
		const ask = indexFlow.ask;
		if (!ask) return;
		const e = data.embeddings;
		if (
			ask.estimate.model !== e.model ||
			ask.estimate.server !== e.server ||
			ask.estimate.price !== (e.pricePerToken ?? null)
		) {
			indexFlow.ask = null;
		}
	});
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
				<h2 class="settings-group-title">Connection</h2>
				<p class="settings-group-subtitle">
					The model service the Assistant sends to. Add and edit connections under
					<a href={resolve('/account/[[section]]', { section: 'connections' })}>Connections</a>.
				</p>
			</header>
			<!-- Only while this section is open: its add form would otherwise sit, hidden, under the other sections' labels. -->
			{#if page.params.section === 'assistant'}
				<ConnectionPicker
					type="assistant"
					label="Connection"
					connections={data.connections}
					providers={data.connectionProviders.assistant}
					secretsAvailable={data.secretsAvailable}
				/>
				{#if form?.scope === 'connection-use' && form.type === 'assistant' && form.saved}
					<p class="field-hint" role="status">
						The models and settings shown below are the ones saved for this connection.
					</p>
				{/if}
			{/if}
			<form
				method="POST"
				action={ownAction('saveAssistantEndpoint')}
				bind:this={endpointForm}
				use:enhance={endpointSave.submit}
				oninput={endpointSave.onedit}
				onchange={endpointSave.onedit}
			>
				{@render enterSaves()}
				<!-- A save shown for another connection than the one in use is refused. -->
				<input type="hidden" name="shownProfile" value={data.assistant.profileId ?? ''} />
				<div class="settings-wait" inert={endpointSave.saving} aria-busy={endpointSave.saving}>
					<!-- Built again when another connection is in use or a save is refused with a 409. -->
					{#key endpointSave.rebuilt}
						{#if anthropicShown}
							<div class="field">
								<label class="check-row">
									<input type="checkbox" name="webSearch" checked={data.assistant.webSearch} />
									Let the assistant search the web
								</label>
								<p class="field-hint">
									Claude can look things up while it works, on Anthropic's servers rather than
									yours. It does so in a universe you have marked as an established setting, to
									check your draft against a published world's canon, and in any universe during a
									review with Fact queries ticked. Searches are part of what Anthropic bills you
									for.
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
						{#if data.assistant.profileId}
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
									The assistant can look things up in your work and hand suggestions back. Pick
									Fewer tools if your model is small or runs on your own machine: it then only reads
									a scene, suggests an edit, and leaves a comment, which smaller models handle far
									more reliably.
								</p>
							</div>
						{/if}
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

	<!-- Picks are kept per connection, so there are none to make without one. -->
	{#if data.assistant.profileId}
		<div class="admin-block" id="assistant-models">
			<div class="settings-group">
				<header class="settings-group-header">
					<h2 class="settings-group-title">Models per role</h2>
					<p class="settings-group-subtitle">
						Different tasks benefit from different models. A universe or a story can choose its own
						in its settings.
					</p>
				</header>
				<form
					method="POST"
					action={ownAction('saveAssistantModels')}
					bind:this={modelsForm}
					use:enhance={modelsSave.submit}
					oninput={modelsSave.onedit}
					onchange={modelsSave.onedit}
				>
					{@render enterSaves()}
					<!-- Picks made for another connection than the one in use are refused. -->
					<input type="hidden" name="shownProfile" value={data.assistant.profileId ?? ''} />
					<!-- Tune changes not saved yet (applyTuning). -->
					{#each Object.entries(tuneEdits) as [name, value] (name)}
						<input type="hidden" {name} {value} />
					{/each}
					<div class="settings-wait" inert={modelsSave.saving} aria-busy={modelsSave.saving}>
						{#if knownModels.length > 20}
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
						<!-- Built again when another connection is in use or a save is refused with a 409. -->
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
						{/key}
					</div>
					<div class="settings-actions">
						<FormStatus
							{...statusOf(
								modelsSave,
								form?.scope === 'assistant-models' && form.message,
								form?.scope === 'assistant-models' && form.saved && 'Saved.'
							)}
						/>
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
								? modelContext[savedModels[tuningRole.id]!]
								: undefined}
							notice={tuningNotice}
							onDone={applyTuning}
							onClose={closeTuning}
						/>
					{/key}
				{/if}
			</div>
		</div>
	{/if}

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
							{#each data.embeddingIndexes as row (row.universeId)}
								{@const running = indexRunning(row.universeId)}
								{@const action = indexActionLabel(row)}
								<div class="list-row">
									<div class="list-main">
										<div class="list-title">{row.name}</div>
										<div class="list-sub">
											{indexStatusText(row, {
												running,
												ready: data.embeddings.ready,
												autoIndex: data.embeddings.autoIndex
											})}
										</div>
										<SearchIndexAsk flow={indexFlow} universeId={row.universeId} />
									</div>
									{#if indexFlow.ask?.index.universeId !== row.universeId}
										{#if !running && action && data.embeddings.ready}
											<button
												type="button"
												class="btn btn-ghost btn-sm"
												disabled={indexFlow.busy === row.universeId}
												onclick={() => indexFlow.askIndex(row)}
											>
												{action}
											</button>
										{/if}
										{#if row.state !== 'off' && row.state !== 'deleted'}
											<button
												type="button"
												class="btn btn-ghost btn-sm danger"
												disabled={indexFlow.busy === row.universeId}
												onclick={() => indexFlow.removeIndex(row)}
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

	<div class="admin-block">
		<p class="field-hint">
			To see the requests the Assistant has sent and what they cost, open <a
				href={resolve('/account/[[section]]', { section: 'usage' })}
			>
				Usage
			</a>.
		</p>
	</div>
</div>
