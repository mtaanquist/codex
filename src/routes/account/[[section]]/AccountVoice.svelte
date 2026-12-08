<script lang="ts">
	import type { SubmitFunction } from '$app/forms';
	import { resolve } from '$app/paths';
	import { tick, untrack } from 'svelte';
	import { enhance } from '#lib/enhance';
	import { ownAction } from '#lib/autosave-form';
	import { askConfirm } from '#lib/confirm.svelte';
	import { formatNumber, listPhrase, pluralSuffix, spentPhrase } from '#lib/format';
	import {
		changeConnection,
		heldBy,
		keyBox,
		onConnectionChange,
		onRealChange,
		savedForm,
		statusOf,
		type Connection,
		type LeaveState
	} from '#lib/saved-form.svelte';
	import FormStatus from '#lib/components/FormStatus.svelte';
	import HelpLink from '#lib/components/HelpLink.svelte';
	import { sameSpeechServer } from '#lib/speech-server';
	import { VOICE_CLEAR_PHRASE, type VoiceClear } from '#lib/voice-connection';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// The Voice form follows the account Assistant forms: it saves with its
	// Save button, posts only the fields edited, and a change of service is its
	// own step that asks first when it clears something (see #lib/saved-form).
	// So is a change of base URL, for a server the writer points it at.

	let changing = $state<{ provider: string; endpoint: string } | null>(null);
	const shownProvider = $derived(changing?.provider ?? data.voice.provider ?? '');
	const preset = $derived(data.speechProviders.find((p) => p.id === shownProvider));
	let voiceForm = $state<HTMLFormElement>();
	let keyField = $state<HTMLInputElement>();
	let endpointBox = $state<HTMLInputElement>();
	const shown = () => ({ provider: data.voice.provider ?? '', endpoint: data.voice.endpoint });
	const voiceKey = keyBox({
		name: 'voiceApiKey',
		shownFields: ['voiceShownProvider', 'voiceShownEndpoint'],
		shown
	});
	const voiceSave = savedForm({
		form: () => voiceForm,
		always: ['voiceShownProvider', 'voiceShownEndpoint'],
		key: { box: voiceKey, field: () => keyField },
		bound: {
			names: (name) => name !== 'voiceSpendCap',
			note: 'The voice service was changed somewhere else, such as in another tab. Your unsaved changes were dropped. Make them again for the service shown now.'
		},
		busy: () => changing !== null
	});

	// The voices the last Test connection found, for the service it ran on.
	let found = $state<{
		provider: string;
		voices: { id: string; name: string; category: string }[];
	}>();
	$effect(() => {
		if (form?.scope !== 'voice-test') return;
		const voices =
			'voices' in form && form.voices ? form.voices : 'found' in form ? form.found : undefined;
		if (voices) untrack(() => (found = { provider: data.voice.provider ?? '', voices }));
	});
	const voices = $derived(found && found.provider === shownProvider ? found.voices : []);
	// The saved voice stays listed before a test has found the others.
	const savedVoiceListed = $derived(
		!!data.voice.voice && !voices.some((voice) => voice.id === data.voice.voice?.id)
	);

	onConnectionChange(
		() => `${data.voice.provider} ${data.voice.endpoint}`,
		() => {
			if (voiceKey.moved(keyField)) {
				voiceKey.empty(keyField, true);
				voiceSave.forget('voiceApiKey');
				voiceSave.rebuild();
			}
			voiceSave.dropBound();
			// The voices found belong to the connection they were listed for.
			found = undefined;
		}
	);
	// A reload that writes over an unsaved edit puts the edit back.
	$effect(() => {
		void data;
		untrack(() => void tick().then(() => voiceSave.restore()));
	});

	// What a change of service or server clears, from the page data. The
	// server refuses the change if it would clear anything else.
	function switchClears(): VoiceClear[] {
		const current = data.speechProviders.find((p) => p.id === data.voice.provider);
		const clears: [VoiceClear, boolean][] = [
			['key', data.voice.hasKey],
			['voice', !!data.voice.voice],
			[
				'model',
				!!current &&
					(data.voice.model !== current.defaultModel || data.voice.format !== current.defaultFormat)
			],
			['price', data.voice.pricePer1kCharsUsd !== undefined]
		];
		return clears.filter(([, clears]) => clears).map(([kind]) => kind);
	}

	let pressedWhileChanging = false;
	function notePress() {
		if (changing) pressedWhileChanging = true;
	}

	async function changeVoiceConnection(
		provider: string,
		endpoint: string,
		before: Connection,
		cleared: VoiceClear[]
	) {
		changing = { provider, endpoint };
		pressedWhileChanging = false;
		voiceSave.say(null);
		let outcome: Awaited<ReturnType<typeof changeConnection>>;
		try {
			outcome = await changeConnection({
				action: 'switchVoiceConnection',
				scope: 'voice',
				fields: { voiceProvider: provider, voiceEndpoint: endpoint },
				shown: before,
				shownFields: ['voiceShownProvider', 'voiceShownEndpoint'],
				mayClear: cleared
			});
		} finally {
			changing = null;
		}
		// The box shows the stored URL, or what was typed when it was refused,
		// so it can be corrected.
		await tick();
		if (endpointBox) endpointBox.value = outcome === 'failed' ? endpoint : data.voice.endpoint;
		// Leaving the box by pressing Save or Test connection starts the change,
		// and the press itself is not acted on while the change posts.
		if (outcome === 'changed' && pressedWhileChanging) {
			voiceSave.say({
				success: 'The new base URL is saved. Press Test connection or Save again to go on.'
			});
		}
	}

	function askClears(cleared: VoiceClear[], title: string, confirmLabel: string) {
		// The cap stays when the price goes, and refuses without one.
		const capNote =
			cleared.includes('price') && data.voice.spendCapUsd !== undefined
				? ' Your monthly spend cap stays, so nothing new is read in a service voice until you enter the new price.'
				: '';
		return (
			cleared.length === 0 ||
			askConfirm({
				title,
				body: `This clears ${listPhrase(cleared.map((kind) => VOICE_CLEAR_PHRASE[kind]))}.${capNote}`,
				confirmLabel
			})
		);
	}

	async function switchService(event: Event & { currentTarget: HTMLSelectElement }) {
		const select = event.currentTarget;
		const provider = select.value;
		const stored = data.voice.provider ?? '';
		if (provider === stored || changing) return;
		if (heldBy([{ saved: voiceSave, title: 'Voice' }], voiceSave)) {
			select.value = stored;
			return;
		}
		const before = shown();
		const cleared = switchClears();
		const go = await askClears(
			cleared,
			provider ? 'Switch voice service?' : 'Disconnect the voice service?',
			provider ? 'Switch service' : 'Disconnect'
		);
		if (!go) {
			select.value = stored;
			return;
		}
		await changeVoiceConnection(provider, '', before, cleared);
	}

	// A new base URL applies when the box loses focus. Another server (a new
	// address, port or path) clears what was saved for the old one, so it asks first.
	function changeEndpoint(event: Event & { currentTarget: HTMLInputElement }) {
		const box = event.currentTarget;
		onRealChange(box, async () => {
			const endpoint = box.value.trim();
			const stored = data.voice.endpoint;
			if (endpoint === stored || changing) return;
			if (heldBy([{ saved: voiceSave, title: 'Voice' }], voiceSave, endpoint)) {
				box.value = stored;
				return;
			}
			const before = shown();
			const moved = !!stored && !!endpoint && !sameSpeechServer(stored, endpoint);
			const cleared = moved ? switchClears() : [];
			if (!(await askClears(cleared, 'Change base URL?', 'Change base URL'))) {
				box.value = stored;
				return;
			}
			await changeVoiceConnection(data.voice.provider ?? '', endpoint, before, cleared);
		});
	}

	// The voice's name goes with its id, so the page can show it without
	// asking the service. The hidden voiceName field keeps that edit on the
	// form (an edit with no control of its name is dropped as gone), and the
	// post takes the name from the option picked.
	const submit: SubmitFunction = (input) => {
		const select = input.formElement.elements.namedItem('voice');
		if (select instanceof HTMLSelectElement) {
			input.formData.set('voiceName', select.selectedOptions[0]?.dataset.name ?? '');
		}
		return voiceSave.submit(input);
	};

	function voiceLabel(voice: { name: string; category: string }): string {
		return voice.category ? `${voice.name} (${voice.category})` : voice.name;
	}

	// What leaving would lose (see leaveGuard, which the page runs over every
	// section).
	export function leaveState(): LeaveState {
		return { unsaved: voiceSave.dirty, saving: voiceSave.saving };
	}
</script>

<div class="admin-head">
	<p class="admin-eyebrow">Account</p>
	<h1 class="admin-title">Voice</h1>
	<p class="admin-lede">
		Codex can read your writing aloud. Your device's own voice works with no setup. To use voices
		from a voice service instead, connect it with your own API key. The text you listen to is then
		sent to that service, and it charges you for it.
		<HelpLink topic="account" label="voice settings" />
	</p>
</div>

<div class="admin-block" id="voice-service">
	<div class="settings-group">
		<form
			method="POST"
			action={ownAction('saveVoice')}
			bind:this={voiceForm}
			use:enhance={submit}
			oninput={voiceSave.onedit}
			onchange={voiceSave.onedit}
		>
			<button type="submit" class="visually-hidden" tabindex="-1" aria-hidden="true">Save</button>
			<input type="hidden" name="voiceShownProvider" value={data.voice.provider ?? ''} />
			<input type="hidden" name="voiceShownEndpoint" value={data.voice.endpoint} />
			<div class="field">
				<label for="voice_provider">Voice service</label>
				<select
					id="voice_provider"
					class="select"
					value={shownProvider}
					disabled={changing !== null || voiceSave.saving}
					onchange={switchService}
				>
					<option value="">None, use the device voice only</option>
					{#each data.speechProviders as option (option.id)}
						<option value={option.id}>{option.label}</option>
					{/each}
				</select>
				{#if preset?.docsUrl}
					<p class="field-hint">
						<a href={preset.docsUrl} target="_blank" rel="external noopener noreferrer">
							Get an API key
						</a>
						from {preset.label}.
					</p>
				{:else if preset}
					<p class="field-hint">
						A server that takes the same requests as OpenAI's speech service: OpenAI itself, or a
						voice server you run yourself.
					</p>
				{:else}
					<p class="field-hint">
						Your writing is read by a voice on this device. Choose which one in the player.
					</p>
				{/if}
			</div>
			{#if preset && !preset.endpoint}
				<div class="field">
					<label for="voice_endpoint">Base URL</label>
					<input
						bind:this={endpointBox}
						id="voice_endpoint"
						type="url"
						class="input"
						spellcheck="false"
						autocomplete="off"
						value={changing?.endpoint ?? data.voice.endpoint}
						disabled={changing !== null || voiceSave.saving}
						placeholder="http://localhost:8880/v1"
						onchange={changeEndpoint}
						onkeydown={(event) => {
							if (event.key === 'Enter') {
								event.preventDefault();
								event.currentTarget.blur();
							}
						}}
					/>
					<p class="field-hint">
						The address of the server, for example
						<code style="font-family: var(--font-mono); font-size: 12px;">
							http://localhost:8880/v1
						</code>
						for a server on this machine, or
						<code style="font-family: var(--font-mono); font-size: 12px;">
							https://api.openai.com/v1
						</code>
						for OpenAI. The new address is used once you leave the box.
					</p>
				</div>
			{/if}
			{#if preset}
				<div
					class="settings-wait"
					inert={changing !== null || voiceSave.saving}
					aria-busy={changing !== null || voiceSave.saving}
				>
					{#key voiceSave.rebuilt}
						<div class="field">
							<label for="voice_api_key">API key</label>
							<input
								bind:this={keyField}
								id="voice_api_key"
								name="voiceApiKey"
								type="password"
								class="input"
								autocomplete="off"
								placeholder={data.voice.hasKey ? 'Saved. Leave blank to keep it.' : preset.keyHint}
								onbeforeinput={voiceKey.onbeforeinput}
								oninput={voiceKey.oninput}
							/>
							<p class="field-hint">
								{#if voiceKey.cleared}
									The key you typed is not used, because the voice service changed. Enter the key
									for the service shown above.
								{:else if !data.secretsAvailable}
									Keys cannot be saved until the server administrator sets APP_SECRET.
								{:else if !preset.keyRequired && !data.voice.hasKey}
									Many servers you run yourself need no key. Enter one if yours asks for it.
								{:else}
									Leave blank to keep your saved key.
								{/if}
							</p>
						</div>
						{#if preset.voiceTyped}
							<div class="field">
								<label for="voice_default">Default voice</label>
								<input
									id="voice_default"
									name="voice"
									type="text"
									class="input"
									list="voice_found"
									spellcheck="false"
									autocomplete="off"
									value={data.voice.voice?.id ?? ''}
									placeholder="Device voice"
								/>
								<datalist id="voice_found">
									{#each voices as voice (voice.id)}
										<option value={voice.id}>{voiceLabel(voice)}</option>
									{/each}
								</datalist>
								<p class="field-hint">
									The voice's name as your server writes it, such as a voice you made with the
									server's own tools. Leave it empty to use your device's voice.
									{#if voices.length === 0}
										Select Test connection to list the server's voices, if it offers a list.
									{/if}
								</p>
							</div>
						{:else}
							<div class="field">
								<label for="voice_default">Default voice</label>
								<select
									id="voice_default"
									name="voice"
									class="select"
									data-edits={JSON.stringify(['voice', 'voiceName'])}
									value={data.voice.voice?.id ?? 'device'}
								>
									<option value="device" data-name="">Device voice</option>
									{#if savedVoiceListed && data.voice.voice}
										<option value={data.voice.voice.id} data-name={data.voice.voice.name}>
											{data.voice.voice.name}
										</option>
									{/if}
									{#each voices as voice (voice.id)}
										<option value={voice.id} data-name={voice.name}>{voiceLabel(voice)}</option>
									{/each}
								</select>
								<input type="hidden" name="voiceName" value={data.voice.voice?.name ?? ''} />
								<p class="field-hint">
									{#if voices.length === 0}
										Select Test connection to list the voices on your {preset.label} account, including
										your own.
									{:else}
										Device voice reads with this device's own voice and costs nothing.
									{/if}
								</p>
							</div>
						{/if}
						<div class="field">
							<label for="voice_model">Model</label>
							<input
								id="voice_model"
								name="voiceModel"
								type="text"
								class="input"
								list="voice_models"
								spellcheck="false"
								autocomplete="off"
								value={data.voice.model}
								placeholder={preset.defaultModel}
							/>
							<datalist id="voice_models">
								{#each preset.models as model (model)}
									<option value={model}></option>
								{/each}
							</datalist>
							<p class="field-hint">
								{#if preset.voiceTyped}
									The model's name as your server writes it. Leave it empty for {preset.defaultModel},
									which most servers accept.
								{:else}
									The model's name as {preset.label} writes it. Leave it empty for {preset.defaultModel}.
								{/if}
							</p>
						</div>
						{#if preset.formatFixed}
							<div class="field">
								<label for="voice_format">Audio format</label>
								<select
									id="voice_format"
									name="voiceFormat"
									class="select"
									value={data.voice.format}
								>
									{#each preset.formats as format (format)}
										<option value={format}>{format}</option>
									{/each}
								</select>
								<p class="field-hint">
									mp3 works everywhere. Not every server takes every format: Test connection says if
									yours does not.
								</p>
							</div>
						{:else}
							<div class="field">
								<label for="voice_format">Audio format</label>
								<input
									id="voice_format"
									name="voiceFormat"
									type="text"
									class="input"
									list="voice_formats"
									spellcheck="false"
									autocomplete="off"
									value={data.voice.format}
									placeholder={preset.defaultFormat}
								/>
								<datalist id="voice_formats">
									{#each preset.formats as format (format)}
										<option value={format}></option>
									{/each}
								</datalist>
								<p class="field-hint">
									Leave it empty for {preset.defaultFormat}. Higher quality formats may need a paid
									plan.
								</p>
							</div>
						{/if}
						<div class="field">
							<label for="voice_price">Price per 1,000 characters (USD)</label>
							<input
								id="voice_price"
								name="voicePrice"
								type="number"
								class="input"
								min="0"
								step="any"
								value={data.voice.pricePer1kCharsUsd ?? ''}
								placeholder="No price"
							/>
							<p class="field-hint">
								Look it up on your plan's pricing page. Spaces and punctuation count as characters.
								Enter 0 for a server that costs nothing.
							</p>
						</div>
						<div class="field">
							<label for="voice_spend_cap">Monthly spend cap (USD)</label>
							<input
								id="voice_spend_cap"
								name="voiceSpendCap"
								type="number"
								class="input"
								min="0"
								step="0.01"
								value={data.voice.spendCapUsd ?? ''}
								placeholder="No cap"
							/>
							<p class="field-hint">
								The most listening may cost in one calendar month. Reading stops before it would go
								over. Leave it empty for no cap. With a price set, enter 0 to stop paid reading.
								While a cap is set and the price is empty, nothing new is read in a service voice.
								The cap counts only what was read while a price was set. This is separate from the
								Assistant's spend cap.
							</p>
							{#if data.voice.spendCapUsd !== undefined && data.voice.pricePer1kCharsUsd === undefined}
								<p class="field-hint voice-cap-warn">
									You have a spend cap but no price, so nothing new is read in a service voice and
									narrating is not offered. Enter the price above (0 for a server that costs
									nothing), or empty the cap.
								</p>
							{/if}
							{#if data.voiceSpend.characters > 0}
								<p class="field-hint">
									This month so far: {formatNumber(data.voiceSpend.characters)} characters{#if data.voiceSpend.costUsd > 0},
										{spentPhrase(data.voiceSpend.costUsd)}{/if}.
								</p>
							{/if}
						</div>
					{/key}
				</div>
				<div class="settings-actions">
					<FormStatus
						{...statusOf(
							voiceSave,
							(form?.scope === 'voice' || form?.scope === 'voice-test') &&
								!('saved' in form && form.saved) &&
								!('voices' in form && form.voices) &&
								form.message,
							form?.scope === 'voice' &&
								'saved' in form &&
								form.saved &&
								(form.message ?? 'Saved.'),
							form?.scope === 'voice-test' &&
								'voices' in form &&
								form.voices &&
								('summary' in form && form.summary
									? `Connected. ${form.summary}`
									: `Connected. Found ${form.voices.length} voice${pluralSuffix(form.voices.length)}.`)
						)}
					/>
					<button
						type="submit"
						class="btn btn-ghost"
						formaction={ownAction('testVoice')}
						onclick={notePress}
						aria-disabled={voiceSave.held}
					>
						Test connection
					</button>
					{#if voiceSave.dirty && !voiceSave.held}
						<button type="button" class="btn btn-ghost" onclick={voiceSave.discard}>
							Discard changes
						</button>
					{/if}
					<button
						type="submit"
						class="btn btn-primary"
						aria-disabled={voiceSave.held}
						onclick={notePress}
					>
						{voiceSave.saving ? 'Saving...' : 'Save'}
					</button>
				</div>
			{:else}
				<FormStatus
					error={form?.scope === 'voice' && !('saved' in form && form.saved)
						? (form.message ?? null)
						: null}
					success={form?.scope === 'voice' && 'saved' in form && form.saved
						? (form.message ?? 'Saved.')
						: null}
				/>
			{/if}
		</form>
	</div>
</div>

<div class="admin-block">
	<p class="field-hint">
		To see what your voice service has read and what it cost, open <a
			href={resolve('/account/[[section]]', { section: 'usage' })}
		>
			Usage
		</a>.
	</p>
</div>

<style>
	.voice-cap-warn {
		color: var(--danger-ink);
	}
</style>
