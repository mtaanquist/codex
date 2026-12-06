<script lang="ts">
	import { onMount } from 'svelte';
	import Icon from './Icon.svelte';
	import FormStatus from './FormStatus.svelte';
	import { speakableParagraphs } from '#lib/speech-text';
	import {
		createSpeechPlayer,
		initialQueue,
		type QueueState,
		type SpeechBackend
	} from '#lib/speech-queue';
	import {
		elementAudioOutput,
		loadPlayerVoice,
		serverSpeechBackend,
		VOICE_REMOVED_NO_DEVICE_MESSAGE,
		type AudioOutput,
		type ServiceVoice
	} from '#lib/speech-server';
	import {
		deviceSpeechAvailable,
		deviceSpeechBackend,
		groupVoices,
		rememberVoice,
		rememberedVoice,
		voiceLabel,
		watchDeviceVoices
	} from '#lib/speech-device';

	// Reads the open scene aloud, paragraph by paragraph, with the device's own
	// voices or the writer's service voice (Voice settings). Opened from the
	// editor toolbar; the parent renders it only while open, so switching scenes
	// unmounts it and stops the voice. It only reads the text: nothing here
	// changes the document.
	let {
		sceneId,
		getText,
		saveFirst,
		language = '',
		onClose
	}: {
		sceneId: string;
		// The scene's text as it stands in the editor now, saved or not.
		getText: () => string;
		// Lands the editor's pending autosave. The service voice reads the saved
		// scene, so Play waits for it.
		saveFirst?: () => Promise<void>;
		// The writing language, for the browser's default voice.
		language?: string;
		onClose: () => void;
	} = $props();

	let voices = $state.raw<SpeechSynthesisVoice[]>([]);
	let voiceURI = $state(rememberedVoice() ?? '');
	let queue = $state<QueueState>(initialQueue());
	let empty = $state(false);

	const grouped = $derived(groupVoices(voices, language));
	const chosen = $derived(voices.find((voice) => voice.voiceURI === voiceURI) ?? null);
	// The browser hands its voice list over in steps (Chrome adds its online
	// voices a moment after the local ones), so a remembered voice only counts
	// as missing once the list has been still for a while.
	const VOICES_SETTLE_MS = 1500;
	let voicesSettled = $state(false);
	// A voice picked here before that this device no longer has.
	const missing = $derived(voiceURI !== '' && voicesSettled && !chosen);

	// The device voice the scene's story or universe asks for, by name, and why
	// the voice chosen there is not used, both from the server. A name this
	// device does not have leaves the device's own voice reading.
	let hint = $state<string | null>(null);
	let notice = $state<string | null>(null);
	// Set once a voice is picked here, so the hint no longer overrides it.
	let picked = false;
	const hintVoice = $derived.by(() => {
		const wanted = hint?.toLowerCase();
		if (!wanted) return null;
		return (
			voices.find((voice) => voice.name.toLowerCase() === wanted) ??
			voices.find((voice) => voice.voiceURI.toLowerCase() === wanted) ??
			null
		);
	});
	const hintMissing = $derived(hint !== null && voicesSettled && !hintVoice);
	$effect(() => {
		if (hintVoice && !picked) voiceURI = hintVoice.voiceURI;
	});

	// The writer's service voice, when their default voice is one. Loaded on
	// open; the service is then the starting choice, and a device voice can
	// still be picked here.
	const SERVICE = 'service';
	let service = $state.raw<ServiceVoice | null>(null);
	let serviceLoading = $state(true);
	let useService = $state(false);
	let serviceError = $state<string | null>(null);
	// A note from the service voice that does not stop playback.
	let serviceNotice = $state<string | null>(null);

	// The parent shows Listen without the browser's speech API only when a
	// service voice is set up; the device voices are then left out.
	const deviceOk = deviceSpeechAvailable();
	// Nothing to read with: each paragraph fails at once.
	const silent: SpeechBackend = {
		speak: (_text, done) => queueMicrotask(done.failed),
		pause: () => {},
		resume: () => {},
		cancel: () => {}
	};
	const device = deviceOk
		? deviceSpeechBackend({ voice: () => chosen, lang: () => language })
		: silent;
	let server: SpeechBackend | null = null;
	let output: AudioOutput | null = null;
	// Fixed at each start from idle, so one reading uses one voice throughout.
	let active: SpeechBackend = device;
	const backend: SpeechBackend = {
		get resumable() {
			return active.resumable ?? true;
		},
		prepare(paragraphs) {
			active = useService && server ? server : device;
			active.prepare?.(paragraphs);
		},
		speak: (text, done, index) => active.speak(text, done, index),
		pause: () => active.pause(),
		resume: () => active.resume(),
		cancel: () => active.cancel()
	};

	const player = createSpeechPlayer({
		backend,
		load: () => {
			const paragraphs = speakableParagraphs(getText());
			empty = paragraphs.length === 0;
			return paragraphs;
		},
		onChange: (state) => (queue = state)
	});

	onMount(() => {
		const audio = new Audio();
		const controller = new AbortController();
		loadPlayerVoice(sceneId, controller.signal)
			.then(({ service: found, deviceVoiceName, notice: why }) => {
				hint = deviceVoiceName || null;
				notice = why || null;
				if (!found) return;
				service = found;
				useService = true;
				output = elementAudioOutput(audio);
				server = serverSpeechBackend({
					sceneId,
					voice: found,
					output,
					onError: (message) => (serviceError = message),
					voiceRemovedMessage: deviceOk ? undefined : VOICE_REMOVED_NO_DEVICE_MESSAGE,
					onNotice: (message) => (serviceNotice = message),
					refreshVoice: async () => {
						const fresh = await loadPlayerVoice(sceneId, controller.signal);
						if (fresh.service) service = fresh.service;
						else if (deviceOk) {
							// The scene now reads with a device voice: move over to it,
							// with the voice the story or universe asks for.
							useService = false;
							hint = fresh.deviceVoiceName || null;
							notice = fresh.notice || null;
						}
						return fresh.service;
					}
				});
			})
			.catch(() => {
				// Without it the device voices still read.
			})
			.finally(() => (serviceLoading = false));
		let settle: ReturnType<typeof setTimeout> | undefined;
		const stopWatching = deviceOk
			? watchDeviceVoices((list) => {
					voices = list;
					voicesSettled = false;
					clearTimeout(settle);
					settle = setTimeout(() => (voicesSettled = true), VOICES_SETTLE_MS);
				})
			: () => {};
		return () => {
			closed = true;
			controller.abort();
			clearTimeout(settle);
			stopWatching();
			player.stop();
		};
	});

	function pickVoice(event: Event) {
		const value = (event.currentTarget as HTMLSelectElement).value;
		const wantService = value === SERVICE;
		// The device voice applies from the next paragraph; a change between the
		// service and the device stops, since the two cannot hand over midway.
		// When not reading, the next Play starts where the last one stopped.
		if (wantService !== useService && queue.status !== 'idle') player.stop();
		useService = wantService;
		if (wantService) return;
		picked = true;
		voiceURI = value;
		rememberVoice(voiceURI || null);
	}

	// How long Play waits for the pending save. A save still on its way after
	// that is left to land, and a paragraph it changes stops with the usual note.
	const SAVE_WAIT_MS = 5000;
	let saving = $state(false);
	let closed = false;
	// Bumped by Stop, Next and Previous, so a Play still waiting for the save
	// does not start once one of them was pressed meanwhile.
	let presses = 0;

	async function play() {
		if (serviceLoading || saving) return;
		serviceError = null;
		serviceNotice = null;
		// In the press itself: a browser only lets audio start from one.
		if (useService) output?.unlock?.();
		// Only a start from idle reads the saved scene afresh; a resume does not
		// wait. A switch to a device voice meanwhile still plays, with it.
		if (useService && saveFirst && queue.status === 'idle') {
			const press = presses;
			saving = true;
			try {
				await Promise.race([
					saveFirst(),
					new Promise((resolve) => setTimeout(resolve, SAVE_WAIT_MS))
				]);
			} finally {
				saving = false;
			}
			if (closed || press !== presses) return;
		}
		player.play();
	}

	function stop() {
		presses += 1;
		player.stop();
	}

	function next() {
		presses += 1;
		player.next();
	}

	function previous() {
		presses += 1;
		player.previous();
	}

	const selected = $derived(useService ? SERVICE : chosen ? voiceURI : '');
	const failure = $derived(
		queue.failed
			? (serviceError ?? 'This voice could not read the paragraph. Try another voice.')
			: null
	);

	function close() {
		stop();
		onClose();
	}

	const playing = $derived(queue.status === 'playing');
	const started = $derived(queue.status !== 'idle');
	const canNext = $derived(queue.index + 1 < queue.count);
</script>

<div class="scene-player" role="region" aria-label="Listen to this scene">
	<div class="player-row">
		<span class="player-title"><Icon name="volume" size={13} /> Listen</span>
		<div class="player-controls">
			<button
				class="icon-btn sm"
				type="button"
				title="Previous paragraph"
				aria-label="Previous paragraph"
				aria-disabled={queue.count === 0}
				onclick={() => queue.count > 0 && previous()}
			>
				<Icon name="skip-back" size={15} />
			</button>
			<button
				class="icon-btn sm"
				type="button"
				title={playing ? 'Pause' : 'Play'}
				aria-label={playing ? 'Pause' : 'Play'}
				aria-disabled={!playing && (serviceLoading || saving)}
				onclick={playing ? player.pause : play}
			>
				<Icon name={playing ? 'pause' : 'play'} size={15} />
			</button>
			<button
				class="icon-btn sm"
				type="button"
				title="Next paragraph"
				aria-label="Next paragraph"
				aria-disabled={!canNext}
				onclick={() => canNext && next()}
			>
				<Icon name="skip-forward" size={15} />
			</button>
			<button
				class="icon-btn sm"
				type="button"
				title="Stop"
				aria-label="Stop"
				aria-disabled={!started && !saving}
				onclick={() => (started || saving) && stop()}
			>
				<Icon name="stop" size={15} />
			</button>
		</div>
		<span class="player-position">
			{#if queue.count > 0}Paragraph {queue.index + 1} of {queue.count}{/if}
		</span>
		<label class="player-voice">
			<span class="visually-hidden">Voice</span>
			<select class="select sm" value={selected} onchange={pickVoice}>
				{#if service}
					<optgroup label={service.service}>
						<option value={SERVICE}>{service.voiceName}</option>
					</optgroup>
				{/if}
				{#if deviceOk}
					<option value="">{service ? 'Device default voice' : 'Default voice'}</option>
				{/if}
				{#if grouped.local.length > 0}
					<optgroup label="On this device">
						{#each grouped.local as voice (voice.voiceURI)}
							<option value={voice.voiceURI}>{voiceLabel(voice)}</option>
						{/each}
					</optgroup>
				{/if}
				{#if grouped.online.length > 0}
					<optgroup label="Online (sends your text to the voice's provider)">
						{#each grouped.online as voice (voice.voiceURI)}
							<option value={voice.voiceURI}>{voiceLabel(voice)}, online</option>
						{/each}
					</optgroup>
				{/if}
			</select>
		</label>
		<button
			class="icon-btn sm"
			type="button"
			title="Close"
			aria-label="Close the player"
			onclick={close}
		>
			<Icon name="close" size={14} />
		</button>
	</div>
	{#if useService && service}
		<p class="field-hint player-note">
			Reads the saved scene with {service.service}. Each paragraph is sent to the service and counts
			toward your monthly voice spending.
		</p>
	{:else if chosen && !chosen.localService}
		<p class="field-hint player-note">
			This is an online voice: your text is sent to the voice's provider to be read aloud. Pick a
			voice under "On this device" to keep it on this computer.
		</p>
	{/if}
	{#if notice}
		<p class="field-hint player-note">{notice}</p>
	{/if}
	{#if hintMissing && !useService}
		<p class="field-hint player-note">
			The voice chosen for this scene, "{hint}", is not on this device, so the voice picked in the
			list here reads instead.
		</p>
	{:else if missing && !useService}
		<p class="field-hint player-note">
			The voice you picked is not on this device, so the default voice reads instead.
		</p>
	{/if}
	{#if serviceNotice && useService}
		<p class="field-hint player-note">{serviceNotice}</p>
	{/if}
	{#if empty && !started}
		<p class="field-hint player-note">This scene has no text to read yet.</p>
	{/if}
	<FormStatus error={failure} live />
</div>

<style>
	.scene-player {
		border-bottom: 1px solid var(--border);
		background: var(--bg-card);
		padding: 6px 16px;
	}
	.player-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px 10px;
	}
	.player-title {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-size: var(--text-sm);
		font-weight: 600;
		color: var(--text-muted);
	}
	.player-controls {
		display: inline-flex;
		align-items: center;
		gap: 2px;
	}
	.player-position {
		font-size: var(--text-sm);
		color: var(--text-muted);
		font-variant-numeric: tabular-nums;
		margin-right: auto;
	}
	.player-voice .select {
		width: auto;
		max-width: 260px;
	}
	.player-note {
		margin: 4px 0 0;
	}
</style>
