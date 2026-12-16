<script lang="ts">
	import type { SubmitFunction } from '$app/forms';
	import { enhance } from '#lib/enhance';
	import { autosaveSubmit, autosubmitForm, ownAction } from '#lib/autosave-form';
	import { deviceSpeechAvailable, watchDeviceVoices } from '#lib/speech-device';
	import { SPEECH_CLIENT_HEADER } from '#lib/speech-server';
	import FormStatus from './FormStatus.svelte';

	// The voice picker on a universe's or a story's settings page: use the voice
	// from the level above, a device voice (optionally by name), or a voice on
	// the account's voice service. Saves on change through the page's
	// saveVoice action.
	type Saved =
		| { kind: 'device'; name?: string }
		| { kind: 'provider'; provider: string; id: string; name: string };
	let {
		level,
		settings,
		active,
		error = null,
		saved = false
	}: {
		level: 'universe' | 'story';
		settings: {
			saved: Saved | null;
			inherited: string;
			service: { label: string; connected: boolean } | null;
			savedStale: boolean;
			profileId: string;
			endpoint: string;
			connection: string | null;
			otherPicks: boolean;
			sharedDevice: 'shown' | 'behind' | null;
		};
		// Whether the section is the one on screen; the voice list is fetched then.
		active: boolean;
		error?: string | null;
		saved?: boolean;
	} = $props();

	const DEVICE = 'device';
	const TYPED = 'typed';
	// Shown while the saved voice belongs to another server than the
	// connection in use (or to a service while none is), so picking "use the
	// voice from above" is a change that clears it.
	const STALE = 'stale';
	const SERVICE_PREFIX = 'service:';

	// The pick a page shows for what is saved.
	function shown(from: typeof settings) {
		const saved = from.saved;
		const onService = saved?.kind === 'provider' && !from.savedStale;
		return {
			start: saved,
			onService,
			choice:
				saved?.kind === 'device'
					? DEVICE
					: saved?.kind === 'provider'
						? onService
							? `${SERVICE_PREFIX}${saved.id}`
							: STALE
						: '',
			deviceName: saved?.kind === 'device' ? (saved.name ?? '') : ''
		};
	}

	// The form owns the pick once shown; the page reloads its data after a save.
	// svelte-ignore state_referenced_locally
	const first = shown(settings);
	let start = $state(first.start);
	let startsOnService = $state(first.onService);
	let choice = $state(first.choice);
	let deviceName = $state(first.deviceName);
	let typedId = $state('');
	// The connection and its server: a new base URL on the same connection
	// can make the saved voice one of another server.
	function connectionKey(from: typeof settings): string {
		return `${from.profileId} ${from.endpoint}`;
	}
	// The connection in use or its server changed (a 409 reloads the data after a switch
	// elsewhere): the pick shown is then the one saved for the new connection,
	// so a voice of the old service is never saved under the new one.
	// svelte-ignore state_referenced_locally
	let shownFor = connectionKey(settings);
	$effect.pre(() => {
		if (connectionKey(settings) === shownFor) return;
		shownFor = connectionKey(settings);
		({ start, onService: startsOnService, choice, deviceName } = shown(settings));
		typedId = '';
	});

	type Listed = { id: string; name: string; category: string };
	let listed = $state<Listed[]>([]);
	let listError = $state<string | null>(null);
	// The connection the list was asked for (null: none set up to ask), so it
	// is asked again after a switch, a new base URL, or once it is set up.
	let askedFor: string | null | undefined;
	$effect(() => {
		if (!active) return;
		const key = settings.service?.connected ? connectionKey(settings) : null;
		if (askedFor === key) return;
		askedFor = key;
		listed = [];
		listError = null;
		if (key === null) return;
		const controller = new AbortController();
		fetch('/api/speech/voices', {
			signal: controller.signal,
			headers: { [SPEECH_CLIENT_HEADER]: '1' }
		})
			.then(async (response) => {
				if (!response.ok) throw new Error('failed');
				const body = (await response.json()) as { voices: Listed[]; message?: string };
				// A late reply for the connection before.
				if (askedFor !== key) return;
				listed = body.voices;
				listError = body.message ?? null;
			})
			.catch(() => {
				if (!controller.signal.aborted && askedFor === key) {
					listError = 'The voice list could not be loaded.';
				}
			});
	});

	// The saved service voice stays listed before (or without) the list.
	const voices = $derived.by(() => {
		const all = [...listed];
		const saved = start;
		if (startsOnService && saved?.kind === 'provider' && !all.some((v) => v.id === saved.id)) {
			all.unshift({ id: saved.id, name: saved.name, category: '' });
		}
		return all;
	});

	// The device's own voices, as suggestions for the name box.
	let deviceVoices = $state<string[]>([]);
	$effect(() => {
		if (!active || !deviceSpeechAvailable()) return;
		return watchDeviceVoices((list) => {
			deviceVoices = [...new Set(list.map((voice) => voice.name))].sort((a, b) =>
				a.localeCompare(b)
			);
		});
	});

	// The voice's name goes with its id, so the player can show it without
	// asking the service. Picking Device voice saves before its name box is
	// shown, so a name kept from before goes with it. A queued save replaces
	// these fields with the ones it was made with (see autosaveSubmit).
	const submit: SubmitFunction = (input) => {
		const select = input.formElement.elements.namedItem('voice');
		if (select instanceof HTMLSelectElement) {
			input.formData.set('voiceName', select.selectedOptions[0]?.dataset.name ?? '');
			if (select.value === DEVICE && !input.formData.has('deviceVoiceName')) {
				input.formData.set('deviceVoiceName', deviceName);
			}
		}
		return autosaveSubmit(input);
	};

	const above = $derived(level === 'story' ? 'the universe or your account' : 'your account');

	function voiceLabel(voice: Listed): string {
		return voice.category ? `${voice.name} (${voice.category})` : voice.name;
	}
</script>

<div class="admin-block-head">
	<h2 class="admin-block-title">Voice</h2>
	<p class="admin-block-sub">
		{#if level === 'universe'}
			Choose the voice that reads the scenes in this universe aloud. A story can choose its own in
			its settings.
		{:else}
			Choose the voice that reads this story's scenes aloud.
		{/if}
		Which voice connection reads, and the spend cap, are set in your Voice settings. A voice chosen here
		is kept for the connection it was chosen with.
	</p>
</div>
<div class="settings-group">
	<form
		method="POST"
		action={ownAction('saveVoice')}
		use:enhance={submit}
		onchange={autosubmitForm}
	>
		<input type="hidden" name="voiceShownProfile" value={settings.profileId} />
		<input type="hidden" name="voiceShownEndpoint" value={settings.endpoint} />
		<div class="field">
			<label for="scope-voice">Voice</label>
			<select id="scope-voice" name="voice" class="select" bind:value={choice}>
				{#if choice === STALE}
					<option value={STALE}>
						{settings.connection ? 'Voice from another server' : 'Voice from a voice service'}
					</option>
				{/if}
				<option value="">Use the voice from {above} ({settings.inherited})</option>
				<option value={DEVICE}>Device voice</option>
				{#if settings.service}
					<optgroup label={settings.service.label}>
						{#each voices as voice (voice.id)}
							<option value="{SERVICE_PREFIX}{voice.id}" data-name={voice.name}>
								{voiceLabel(voice)}
							</option>
						{/each}
						<option value={TYPED}>Type a voice ID</option>
					</optgroup>
				{/if}
			</select>
			{#if settings.savedStale}
				<p class="field-hint">
					{#if settings.connection}
						The voice chosen here belongs to another server than your voice connection uses now, so
						the voice from {above} reads instead. Choose another voice.
					{:else}
						The voice chosen here is from a voice service, and your account reads with the device
						voice, so the voice from {above} reads instead. Pick a voice connection in your Voice settings,
						or choose another voice.
					{/if}
				</p>
			{:else if settings.otherPicks}
				<p class="field-hint">
					{#if settings.connection}
						No voice is chosen here for {settings.connection} yet, so the voice from {above} reads.
					{:else}
						No voice is chosen here while your account reads with the device voice, so the voice
						from {above} reads.
					{/if}
					{#if settings.connection}
						The voices chosen here for your other connections, or while your account read with the
						device voice, are kept.
					{:else}
						The voices chosen here for your connections are kept.
					{/if}
				</p>
			{:else if settings.service && !settings.service.connected}
				<p class="field-hint">
					Finish setting up {settings.connection ?? settings.service.label} under Connections (its API
					key, or its base URL) to list its voices.
				</p>
			{:else if listError && settings.service}
				<p class="field-hint">
					{listError} You can still type a voice ID.
				</p>
			{:else if !settings.service}
				<p class="field-hint">
					To choose a voice from a voice service, pick a voice connection in your Voice settings
					first.
				</p>
			{/if}
			{#if settings.sharedDevice === 'shown'}
				<p class="field-hint">
					This Device voice was chosen while your account read with the device voice, so it reads
					for every connection with no voice of its own here. Using the voice from {above} removes it
					for all of them.
				</p>
			{:else if settings.sharedDevice === 'behind'}
				<p class="field-hint">
					A Device voice was also chosen here while your account read with the device voice. Using
					the voice from {above} brings that Device voice back for this connection; use it again to remove
					the Device voice for every connection with no voice of its own here.
				</p>
			{/if}
		</div>
		{#if choice === DEVICE}
			<div class="field">
				<label for="scope-device-voice">Device voice name (optional)</label>
				<input
					id="scope-device-voice"
					name="deviceVoiceName"
					class="input"
					type="text"
					list="scope-device-voices"
					autocomplete="off"
					spellcheck="false"
					maxlength="200"
					bind:value={deviceName}
				/>
				<datalist id="scope-device-voices">
					{#each deviceVoices as name (name)}
						<option value={name}></option>
					{/each}
				</datalist>
				<p class="field-hint">
					Leave it empty to use the voice picked in the player on each device. A device that does
					not have the voice named here uses the voice picked in its player instead.
				</p>
			</div>
		{:else if choice === TYPED}
			<div class="field">
				<label for="scope-voice-id">Voice ID</label>
				<input
					id="scope-voice-id"
					name="typedVoiceId"
					class="input"
					type="text"
					autocomplete="off"
					spellcheck="false"
					maxlength="200"
					required
					bind:value={typedId}
				/>
				<p class="field-hint">The voice's ID as {settings.service?.label} writes it.</p>
			</div>
		{/if}
		<div class="settings-actions">
			<FormStatus {error} success={saved ? 'Saved.' : null} />
		</div>
	</form>
</div>
