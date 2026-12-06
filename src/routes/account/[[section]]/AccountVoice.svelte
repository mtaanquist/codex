<script lang="ts">
	import { page } from '$app/state';
	import { goto, type BeforeNavigate } from '$app/navigation';
	import type { SubmitFunction } from '$app/forms';
	import { tick, untrack } from 'svelte';
	import { enhance } from '#lib/enhance';
	import { ownAction } from '#lib/autosave-form';
	import { askConfirm } from '#lib/confirm.svelte';
	import { listPhrase, pluralSuffix } from '#lib/format';
	import {
		changeConnection,
		heldBy,
		keyBox,
		onConnectionChange,
		savedForm,
		statusOf
	} from '#lib/saved-form.svelte';
	import FormStatus from '#lib/components/FormStatus.svelte';
	import HelpLink from '#lib/components/HelpLink.svelte';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// The Voice form follows the account Assistant forms: it saves with its
	// Save button, posts only the fields edited, and a change of service is its
	// own step that asks first when it clears something (see #lib/saved-form).

	let changing = $state<{ provider: string } | null>(null);
	const shownProvider = $derived(changing?.provider ?? data.voice.provider ?? '');
	const preset = $derived(data.speechProviders.find((p) => p.id === shownProvider));
	let voiceForm = $state<HTMLFormElement>();
	let keyField = $state<HTMLInputElement>();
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
		if (form?.scope === 'voice-test' && 'voices' in form && form.voices) {
			const voices = form.voices;
			untrack(() => (found = { provider: data.voice.provider ?? '', voices }));
		}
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
		}
	);
	// A reload that writes over an unsaved edit puts the edit back.
	$effect(() => {
		void data;
		untrack(() => void tick().then(() => voiceSave.restore()));
	});

	const CLEAR_PHRASE = {
		key: 'the saved API key',
		voice: 'the default voice',
		model: 'the model and format',
		price: 'the price you typed'
	} as const;
	type Clear = keyof typeof CLEAR_PHRASE;

	// What a change of service clears, from the page data. The server refuses
	// the change if it would clear anything else.
	function switchClears(): Clear[] {
		const current = data.speechProviders.find((p) => p.id === data.voice.provider);
		const clears: [Clear, boolean][] = [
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
		const go =
			cleared.length === 0 ||
			(await askConfirm({
				title: provider ? 'Switch voice service?' : 'Disconnect the voice service?',
				body: `This clears ${listPhrase(cleared.map((kind) => CLEAR_PHRASE[kind]))}.`,
				confirmLabel: provider ? 'Switch service' : 'Disconnect'
			}));
		if (!go) {
			select.value = stored;
			return;
		}
		changing = { provider };
		voiceSave.say(null);
		try {
			await changeConnection({
				action: 'switchVoiceProvider',
				scope: 'voice',
				fields: { voiceProvider: provider },
				shown: before,
				shownFields: ['voiceShownProvider', 'voiceShownEndpoint'],
				mayClear: cleared
			});
		} finally {
			changing = null;
		}
	}

	// The voice's name goes with its id, so the page can show it without
	// asking the service.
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

	// Leaving the page or the section with changes not saved asks first. The
	// page calls it from beforeNavigate; true when it holds the navigation.
	let leaveConfirmed = false;
	export function holdsLeaving(navigation: BeforeNavigate): boolean {
		if (leaveConfirmed) {
			leaveConfirmed = false;
			return false;
		}
		if (!voiceSave.dirty) return false;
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
		const saving = voiceSave.saving;
		navigation.cancel();
		const to = navigation.to?.url;
		if (navigation.type === 'leave' || !to) return true;
		const delta = navigation.type === 'popstate' ? navigation.delta : undefined;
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
</script>

<div class="admin-block" id="voice-service">
	<div class="settings-group">
		<header class="settings-group-header">
			<h2 class="settings-group-title">
				Voice <HelpLink topic="account" label="voice settings" />
			</h2>
			<p class="settings-group-subtitle">
				Codex can read your writing aloud. Your device's own voice works with no setup. To use
				voices from a voice service instead, connect it with your own API key. The text you listen
				to is then sent to that service, and it charges you for it.
			</p>
		</header>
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
				{#if preset}
					<p class="field-hint">
						<a href={preset.docsUrl} target="_blank" rel="external noopener noreferrer">
							Get an API key
						</a>
						from {preset.label}.
					</p>
				{:else}
					<p class="field-hint">
						Your writing is read by a voice on this device. Choose which one in the player.
					</p>
				{/if}
			</div>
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
								{:else}
									Leave blank to keep your saved key.
								{/if}
							</p>
						</div>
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
							<p class="field-hint">
								{#if voices.length === 0}
									Select Test connection to list the voices on your {preset.label} account, including
									your own.
								{:else}
									Device voice reads with this device's own voice and costs nothing.
								{/if}
							</p>
						</div>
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
								The model's name as {preset.label} writes it. Leave it empty for {preset.defaultModel}.
							</p>
						</div>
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
								The spend cap needs a price to work.
							</p>
						</div>
						<div class="field">
							<label for="voice_spend_cap">Spend cap per listen (USD)</label>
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
								Reading stops before it would spend more than this. Leave it empty for no cap. This
								is separate from the Assistant's spend cap.
							</p>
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
								`Connected. Found ${form.voices.length} voice${pluralSuffix(form.voices.length)}.`
						)}
					/>
					<button
						type="submit"
						class="btn btn-ghost"
						formaction={ownAction('testVoice')}
						aria-disabled={voiceSave.held}
					>
						Test connection
					</button>
					{#if voiceSave.dirty && !voiceSave.held}
						<button type="button" class="btn btn-ghost" onclick={voiceSave.discard}>
							Discard changes
						</button>
					{/if}
					<button type="submit" class="btn btn-primary" aria-disabled={voiceSave.held}>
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
