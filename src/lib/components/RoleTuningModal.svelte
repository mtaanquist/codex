<script lang="ts">
	import { modal } from '#lib/modal';
	import { askConfirm } from '#lib/confirm.svelte';
	import { extraParamsProblem } from '#lib/reserved-params';
	import { editedNames } from '#lib/edited-fields';
	import { SvelteSet } from 'svelte/reactivity';
	import { formatNumber } from '#lib/format';
	import {
		EFFORT_LEVELS,
		MAX_REPLY_TOKENS,
		MAX_TEMPERATURE,
		TEMPERATURE_STEP,
		claudeEffort,
		defaultMaxTokens,
		roleMayThink,
		type AssistantRole,
		type EffortLevel,
		type RoleTuning
	} from '#lib/assistant-tuning';

	// Everything one Assistant role can be tuned to, with room for each control
	// to carry its own explanation. The controls are named as the fields the
	// Models form posts for the role.
	//
	// Done hands the fields edited here to the page (onDone), which holds them
	// as unsaved changes of the Models form until its Save is pressed; the
	// sliders and their default boxes name the number box they set
	// (data-edits). Escape, a click outside and Cancel ask before they discard
	// changes made here.

	let {
		role,
		suggestion,
		saved,
		anthropic,
		model,
		contextWindow,
		notice,
		onDone,
		onClose
	}: {
		role: { id: AssistantRole; name: string; hint: string; tip: string };
		// The model the provider's guide suggests for this role.
		suggestion: string;
		saved: RoleTuning;
		// Claude reads effort and ignores temperature and extra settings; every
		// other endpoint is the other way round. Show only what will be read.
		anthropic: boolean;
		// The model the role runs on; Codex only sends a default effort to the
		// Claude models that take one.
		model: string;
		// The chosen model's context window, when the endpoint reported one or
		// the writer typed one: it bounds the reply-length slider.
		contextWindow: number | undefined;
		// What to tell the writer as the window opens (the provider changed
		// while it was open, so it opened again).
		notice: string | null;
		// The fields edited here, by name, with what they hold.
		onDone: (edits: Record<string, string>) => void;
		onClose: () => void;
	} = $props();

	// The effort Codex sends when none is set here, or nothing for a model
	// that takes no default.
	const defaultEffort = $derived(claudeEffort(role.id, model, undefined));

	// A fresh modal per open, so the saved values are a starting point rather
	// than something to keep in step.
	// svelte-ignore state_referenced_locally
	let temperature = $state<number | null>(saved.temperature ?? null);
	// svelte-ignore state_referenced_locally
	let maxTokens = $state<number | null>(saved.maxTokens ?? null);
	// Held so the default reply length below follows them: thinking needs room.
	// svelte-ignore state_referenced_locally
	let thinking = $state(saved.thinking);
	// svelte-ignore state_referenced_locally
	let effort = $state(saved.effort);
	// svelte-ignore state_referenced_locally
	const extraParams =
		saved.extraParams && Object.keys(saved.extraParams).length > 0
			? JSON.stringify(saved.extraParams, null, 2)
			: '';

	// Where a slider starts when you take the value off its default. Temperature
	// begins at the midpoint, which is also what most endpoints use.
	const TEMPERATURE_START = 1;
	const mayThink = $derived(roleMayThink(anthropic, { thinking, effort }));
	const codexMaxTokens = $derived(defaultMaxTokens(role.id, mayThink, contextWindow));
	// Arrow keys and drags land on round numbers; the box beside them still
	// takes any figure you type.
	const MAX_TOKENS_STEP = 128;
	// A model can never write more than its context window holds, so that is the
	// top of the slider when it is known.
	const maxTokensCeiling = $derived(
		Math.max(Math.min(contextWindow ?? MAX_REPLY_TOKENS, MAX_REPLY_TOKENS), MAX_TOKENS_STEP)
	);

	// Focus lands on the panel (the modal action), so the dialog is announced
	// and Escape works before anything inside has been touched.
	let panelEl = $state<HTMLDivElement>();

	// The fields edited here.
	const edited = new SvelteSet<string>();
	const changed = $derived(edited.size > 0);
	let extraEl = $state<HTMLTextAreaElement>();
	function onEdit(event: Event) {
		for (const name of editedNames(event.target as HTMLInputElement)) edited.add(name);
	}

	// A number outside its bounds, or extra settings the server refuses (not a
	// JSON object, or a field Codex sets itself), would be refused by the save,
	// so Done stops and the browser points at the field instead. The server
	// still owns the rules.
	function done() {
		if (extraEl) extraEl.setCustomValidity(extraParamsProblem(extraEl.value));
		const invalid = panelEl?.querySelector<HTMLInputElement | HTMLTextAreaElement>(':invalid');
		if (invalid) {
			invalid.reportValidity();
			return;
		}
		// Opening a role to read what it is set to changes nothing.
		if (changed) {
			const edits: Record<string, string> = {};
			for (const name of edited) {
				const field = panelEl?.querySelector<HTMLInputElement>(`[name="${CSS.escape(name)}"]`);
				if (field) edits[name] = field.value;
			}
			onDone(edits);
		}
		onClose();
	}

	// Changes made here that Done has not handed to the page.
	export function unsaved(): boolean {
		return changed;
	}

	// Closes the window, asking first when it holds changes Done has not
	// handed on.
	let asking = false;
	async function cancel() {
		if (asking) return;
		asking = true;
		try {
			const discard =
				!changed ||
				(await askConfirm({
					title: 'Discard changes?',
					body: `Your changes to ${role.name} will be lost.`,
					confirmLabel: 'Discard changes'
				}));
			if (discard) onClose();
		} finally {
			asking = false;
		}
	}
</script>

<div
	class="modal-backdrop"
	role="presentation"
	onclick={(event) => {
		if (event.target === event.currentTarget) void cancel();
	}}
>
	<div
		class="modal-panel modal-lg"
		bind:this={panelEl}
		tabindex="-1"
		role="dialog"
		aria-modal="true"
		aria-label="Tune {role.name}"
		use:modal={{ close: () => void cancel() }}
		onchange={onEdit}
		oninput={onEdit}
	>
		<div class="modal-head">
			<div class="modal-head-main">
				<h2 class="modal-title">{role.name}</h2>
				<p class="modal-sub">
					{role.hint} Suggested: {suggestion}.{#if role.tip}
						{role.tip}{/if}
				</p>
			</div>
		</div>

		<div class="modal-body">
			<div class="field">
				<label for="tune-thinking">Thinking</label>
				<select
					id="tune-thinking"
					class="select"
					name="{role.id}-thinking"
					value={thinking === true ? 'on' : thinking === false ? 'off' : ''}
					onchange={(event) => {
						const value = event.currentTarget.value;
						thinking = value === 'on' ? true : value === 'off' ? false : undefined;
					}}
				>
					<option value="">Endpoint default</option>
					<option value="on">On</option>
					<option value="off">Off</option>
				</select>
				<p class="field-hint">
					Thinking lets the model reason before it answers: better feedback, slower and more tokens.
					Turn it off for a role that needs to be quick.
				</p>
			</div>

			{#if anthropic}
				<div class="field">
					<label for="tune-effort">Effort</label>
					<select
						id="tune-effort"
						class="select"
						name="{role.id}-effort"
						value={effort ?? ''}
						onchange={(event) =>
							(effort = (event.currentTarget.value || undefined) as EffortLevel | undefined)}
					>
						<option value="">
							{defaultEffort ? `Codex default (${defaultEffort})` : 'Endpoint default'}
						</option>
						{#each EFFORT_LEVELS as level (level)}
							<option value={level}>{level}</option>
						{/each}
					</select>
					<p class="field-hint">
						How hard the model works on each request: low is quick and cheap, high is thorough.
						Lighter or older models may not accept every level: if a request fails, set this back to
						the default. "xhigh" needs a recent Opus model.
					</p>
				</div>
			{:else}
				<div class="field">
					<label for="tune-temperature">Temperature</label>
					<label class="check-row">
						<input
							type="checkbox"
							data-edits="{role.id}-temperature"
							checked={temperature === null}
							onchange={(event) =>
								(temperature = event.currentTarget.checked ? null : TEMPERATURE_START)}
						/>
						Use the endpoint default
					</label>
					<div class="slider-row" class:muted={temperature === null}>
						<input
							class="slider"
							type="range"
							data-edits="{role.id}-temperature"
							min="0"
							max={MAX_TEMPERATURE}
							step={TEMPERATURE_STEP}
							value={temperature ?? TEMPERATURE_START}
							disabled={temperature === null}
							aria-label="Temperature slider"
							oninput={(event) =>
								(temperature = Math.round(Number(event.currentTarget.value) * 100) / 100)}
						/>
						<input
							id="tune-temperature"
							class="input slider-value"
							type="number"
							min="0"
							max={MAX_TEMPERATURE}
							step="any"
							name="{role.id}-temperature"
							bind:value={temperature}
							placeholder="Default"
						/>
					</div>
					<p class="field-hint">
						How freely the model varies its wording, from 0 to 2. Lower is more precise and
						repeatable, higher is more surprising. The reviewer works best low, around 0.2. Drag the
						slider or type an exact figure.
					</p>
				</div>
			{/if}

			<div class="field">
				<label for="tune-max-tokens">Longest reply</label>
				<label class="check-row">
					<input
						type="checkbox"
						data-edits="{role.id}-maxTokens"
						checked={maxTokens === null}
						onchange={(event) => (maxTokens = event.currentTarget.checked ? null : codexMaxTokens)}
					/>
					Use the Codex default ({formatNumber(codexMaxTokens)} tokens)
				</label>
				<div class="slider-row" class:muted={maxTokens === null}>
					<input
						class="slider"
						type="range"
						data-edits="{role.id}-maxTokens"
						min={MAX_TOKENS_STEP}
						max={maxTokensCeiling}
						step={MAX_TOKENS_STEP}
						value={maxTokens ?? codexMaxTokens}
						disabled={maxTokens === null}
						aria-label="Longest reply slider"
						oninput={(event) => (maxTokens = Number(event.currentTarget.value))}
					/>
					<input
						id="tune-max-tokens"
						class="input slider-value"
						type="number"
						min="1"
						max={MAX_REPLY_TOKENS}
						step="1"
						name="{role.id}-maxTokens"
						bind:value={maxTokens}
						placeholder="Default"
					/>
				</div>
				<p class="field-hint">
					The most this role may write in one go, counted in tokens. Raise it if replies get cut off
					mid-sentence, lower it to keep them brief.
					{#if contextWindow}
						The slider stops at this model's context window, {formatNumber(contextWindow)} tokens.
					{/if}
					{#if role.id === 'utility' && maxTokens === null && mayThink}
						Thinking counts toward this length, so short tasks such as summaries and character arcs
						also get the full default and can use more tokens. Set your own figure to keep them
						smaller.
					{/if}
				</p>
			</div>

			{#if !anthropic}
				<div class="field">
					<label for="tune-extra">Extra settings</label>
					<textarea
						bind:this={extraEl}
						id="tune-extra"
						class="textarea json-field"
						name="{role.id}-extraParams"
						rows="3"
						spellcheck="false"
						autocomplete="off"
						placeholder={'{"top_p": 0.9}'}
						value={extraParams}></textarea>
					<p class="field-hint">
						JSON sent with this role's requests only, laid over the settings on your endpoint. Use
						it when one role needs something different, such as a switch that turns reasoning off
						for the reviewer. Check your server's documentation for what it accepts, and leave it
						empty if you are not sure.
					</p>
				</div>
			{/if}
		</div>

		<div class="modal-foot">
			<div class="modal-foot-note">
				{#if notice}
					<p class="field-hint fs-error" role="alert">{notice}</p>
				{:else}
					Press Done, then Save under Models per role.
				{/if}
			</div>
			<button class="btn btn-sm btn-ghost" type="button" onclick={cancel}>Cancel</button>
			<button class="btn btn-sm btn-primary" type="button" onclick={done}> Done </button>
		</div>
	</div>
</div>

<style>
	.slider-row {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		margin-top: 8px;
	}
	.slider-row :global(.slider) {
		flex: 1;
		min-width: 0;
	}
	.slider-row.muted {
		opacity: 0.5;
	}
	.slider-value {
		flex: none;
		width: 108px;
		text-align: right;
		font-variant-numeric: tabular-nums;
	}
	/* JSON, not prose: the .textarea content face would render it in the
	   editor's reading font. */
	.json-field {
		font-family: var(--font-mono);
		font-size: var(--text-sm);
	}
</style>
