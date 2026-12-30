<script lang="ts">
	import type { SubmitFunction } from '$app/forms';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { tick, untrack } from 'svelte';
	import { enhance } from '#lib/enhance';
	import { withQuery } from '#lib/href';
	import { ownAction } from '#lib/autosave-form';
	import { formatNumber, pluralSuffix, spentPhrase } from '#lib/format';
	import {
		connectionSwitching,
		holdsConnection,
		onConnectionChange,
		savedForm,
		statusOf,
		type LeaveState
	} from '#lib/saved-form.svelte';
	import ConnectionPicker from '#lib/components/ConnectionPicker.svelte';
	import FormStatus from '#lib/components/FormStatus.svelte';
	import HelpLink from '#lib/components/HelpLink.svelte';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// The Voice section: which Narration connection reads (or the device
	// voice), then the voice, model and format kept for that connection, and
	// the monthly spend cap. The service, base URL, key and prices live on the
	// connection (Account > Connections). The form saves with its Save button
	// and posts only the fields edited (see #lib/saved-form).

	const preset = $derived(data.speechProviders.find((p) => p.id === data.voice.provider));
	let voiceForm = $state<HTMLFormElement>();
	const voiceSave = savedForm({
		form: () => voiceForm,
		busy: () => connectionSwitching('narration'),
		always: ['voiceShownProfile', 'voiceShownEndpoint'],
		bound: {
			names: (name) => name !== 'voiceSpendCap',
			note: 'The voice connection was changed somewhere else, such as in another tab. Your unsaved changes were dropped. Make them again for the connection shown now.'
		}
	});

	// The voices the last Test connection found, for the connection it ran on.
	let found = $state<{
		profileId: string | null;
		voices: { id: string; name: string; category: string }[];
	}>();
	$effect(() => {
		if (form?.scope !== 'voice-test') return;
		const voices =
			'voices' in form && form.voices ? form.voices : 'found' in form ? form.found : undefined;
		if (voices) untrack(() => (found = { profileId: data.voice.profileId, voices }));
	});
	const voices = $derived(found && found.profileId === data.voice.profileId ? found.voices : []);
	// The saved voice stays listed before a test has found the others.
	const savedVoiceListed = $derived(
		!!data.voice.voice && !voices.some((voice) => voice.id === data.voice.voice?.id)
	);

	// Only while the form is shown: on the device voice there is nothing to
	// save or discard. A pick of the device voice takes the whole form, cap
	// included (see holdsConnection).
	const voiceWaits = holdsConnection(
		'narration',
		'Voice',
		voiceSave,
		() => !!data.voice.profileId,
		true
	);
	onConnectionChange(
		() => `${data.voice.profileId ?? ''}|${data.voice.endpoint}`,
		() => {
			// On the device voice the form is gone, and with it every edit.
			if (data.voice.profileId) voiceSave.dropBound();
			else void voiceSave.discard();
			// The voices found belong to the connection they were listed for.
			found = undefined;
		}
	);
	// A reload that writes over an unsaved edit puts the edit back.
	$effect(() => {
		void data;
		untrack(() => void tick().then(() => voiceSave.restore()));
	});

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

	const connectionHref = $derived(
		withQuery(resolve('/account/[[section]]', { section: 'connections' }), {
			connection: data.voice.profileId ?? ''
		})
	);

	function voiceLabel(voice: { name: string; category: string }): string {
		return voice.category ? `${voice.name} (${voice.category})` : voice.name;
	}

	// "Leave without saving": the edits go (see leaveGuard's onLeave).
	export function discard() {
		void voiceSave.discard();
	}

	// What leaving would lose (see leaveGuard, which the page runs over every
	// section).
	export function leaveState(): LeaveState {
		// The form is not shown on the device voice (switched in another tab):
		// nothing there is left to lose.
		return { unsaved: voiceSave.dirty && !!data.voice.profileId, saving: voiceSave.saving };
	}
</script>

<div class="admin-head">
	<p class="admin-eyebrow">Account</p>
	<h1 class="admin-title">Voice</h1>
	<p class="admin-lede">
		Codex can read your writing aloud. Your device's own voice works with no setup. To use voices
		from a voice service instead, pick a Narration connection, which holds the service and your own
		API key. The text you listen to is then sent to that service, and it charges you for it.
		<HelpLink topic="listening" label="voice settings" />
	</p>
</div>

<div class="admin-block" id="voice-service">
	<div class="settings-group">
		<!-- Only while open: the account page keeps hidden sections in the DOM. -->
		{#if page.params.section === 'voice'}
			<ConnectionPicker
				type="narration"
				label="Connection"
				connections={data.connections}
				providers={data.connectionProviders.narration}
				secretsAvailable={data.secretsAvailable}
				noneLabel="The device voice"
			/>
		{/if}
		{#if !data.voice.profileId}
			<p class="field-hint">
				Your writing is read by a voice on this device. Choose which one in the player.
			</p>
		{/if}
		{#if preset && data.voice.profileId}
			<form
				method="POST"
				action={ownAction('saveVoice')}
				bind:this={voiceForm}
				use:enhance={submit}
				oninput={voiceSave.onedit}
				onchange={voiceSave.onedit}
			>
				<button type="submit" class="visually-hidden" tabindex="-1" aria-hidden="true">Save</button>
				<input type="hidden" name="voiceShownProfile" value={data.voice.profileId} />
				<input type="hidden" name="voiceShownEndpoint" value={data.voice.endpoint} />
				<div class="settings-wait" inert={voiceWaits()} aria-busy={voiceWaits()}>
					{#key voiceSave.rebuilt}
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
						<p class="field-hint">
							<!-- The price is the saved model's, so it waits while another is typed. -->
							{#if voiceSave.edits('voiceModel')}
								The price shows once the model is saved.
							{:else if data.voice.pricePer1kCharsUsd !== undefined}
								Priced at {spentPhrase(data.voice.pricePer1kCharsUsd, false, 4)} per 1,000 characters
								for {data.voice.model}.
							{:else}
								No price is set for {data.voice.model}.
							{/if}
							Prices are kept on the connection:
							<a href={connectionHref}>{data.voice.profileName}</a>.
						</p>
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
									narrating is not offered. Enter the model's price on the connection (0 for a
									server that costs nothing), or empty the cap.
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
			</form>
		{/if}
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
