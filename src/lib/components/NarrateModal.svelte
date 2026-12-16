<script lang="ts">
	import { onMount } from 'svelte';
	import { resolve } from '$app/paths';
	import { modal } from '#lib/modal';
	import { apiErrorMessage, formatNumber, pluralSuffix } from '#lib/format';
	import { startNarration } from '#lib/assistant-actions';
	import Icon from './Icon.svelte';
	import FormStatus from './FormStatus.svelte';

	// Asks before narrating a chapter or a whole story ahead of time: what it
	// would send to the voice service and cost (only what is not saved yet),
	// with the month's spend and what the service says is left. Narrate queues
	// the background job; its progress shows in Background jobs.
	let {
		storyId,
		chapterId,
		label,
		onClose
	}: {
		storyId: string;
		chapterId?: string;
		// What is narrated, for the title: "Chapter 2".
		label: string;
		onClose: () => void;
	} = $props();

	type Estimate =
		| {
				available: true;
				service: string;
				voiceName: string;
				scenes: number;
				chunks: number;
				saved: number;
				characters: number;
				costUsd: number | null;
				spentUsd: number;
				capUsd: number | null;
				credits: { remaining: number; resetsAt: string | null } | null;
				expect: { voiceKey: string; price: number | null };
		  }
		| { available: false; message: string };

	let estimate = $state<Estimate | null>(null);
	let loadError = $state('');
	let note = $state('');
	let busy = $state(false);

	const voiceSettings = resolve('/account/[[section]]', { section: 'voice' });

	async function load() {
		loadError = '';
		const query = new URLSearchParams(chapterId ? { storyId, chapterId } : { storyId });
		try {
			const response = await fetch(`/api/speech/narrate?${query}`);
			if (!response.ok) {
				loadError = await apiErrorMessage(response, 'Could not work out the cost.');
				return;
			}
			estimate = (await response.json()) as Estimate;
		} catch {
			loadError = 'Could not work out the cost. Check your connection and try again.';
		}
	}

	onMount(() => void load());

	function usd(n: number): string {
		return n > 0 && n < 0.01 ? 'less than $0.01' : `$${n.toFixed(2)}`;
	}

	function count(n: number, word: string): string {
		return `${formatNumber(n)} ${word}${pluralSuffix(n)}`;
	}

	// Narrate can start: an estimate with something to send. The button is
	// aria-disabled rather than disabled otherwise, so it keeps focus while the
	// estimate loads again after a 412.
	const ready = $derived(!!estimate?.available && estimate.characters > 0);

	// Over the cap: the run would stop partway.
	const pastCap = $derived(
		estimate?.available && estimate.capUsd !== null && estimate.costUsd !== null
			? estimate.spentUsd + estimate.costUsd > estimate.capUsd
			: false
	);

	// Closes once the job is queued (or refused with its own card); the job
	// then runs on its own. Settings changed since this estimate: the new one
	// shows instead.
	function narrate() {
		if (busy || !ready || !estimate?.available) return;
		busy = true;
		note = '';
		void startNarration({
			storyId,
			chapterId,
			label,
			expect: estimate.expect,
			onJobId: (jobId, failure) => {
				busy = false;
				if (!jobId && failure?.status === 412) {
					note = failure.message;
					// The old estimate goes, so Narrate waits for the new one.
					estimate = null;
					void load();
					return;
				}
				onClose();
			}
		});
	}

	// While Narrate is starting the prompt stays open, so a refusal has
	// somewhere to show.
	function close() {
		if (!busy) onClose();
	}
</script>

<div
	class="modal-backdrop"
	role="presentation"
	data-over-menus
	onclick={(event) => {
		if (event.target === event.currentTarget) close();
	}}
>
	<div
		class="modal-panel"
		role="dialog"
		aria-modal="true"
		aria-labelledby="narrate-title"
		use:modal={{ close }}
	>
		<div class="modal-head">
			<div class="modal-head-main">
				<h2 class="modal-title" id="narrate-title">Narrate {label}</h2>
				<p class="modal-sub">
					Every paragraph is read in your service voice now and saved, so it plays at once when you
					press Play.
				</p>
			</div>
			<button
				class="icon-btn sm"
				type="button"
				aria-label="Close"
				aria-disabled={busy}
				onclick={close}
			>
				<Icon name="close" size={14} />
			</button>
		</div>
		<div class="modal-body" aria-live="polite">
			{#if loadError}
				<FormStatus error={loadError} live />
			{:else if !estimate}
				<p class="narrate-line">Working out the cost...</p>
			{:else if !estimate.available}
				<p class="narrate-line">{estimate.message}</p>
				<p class="narrate-line"><a href={voiceSettings}>Open Voice settings</a></p>
			{:else if estimate.chunks === 0}
				<p class="narrate-line">There is no text to narrate here yet.</p>
			{:else if estimate.characters === 0}
				<p class="narrate-line">
					Every paragraph here is narrated already in {estimate.voiceName}. There is nothing to
					send.
				</p>
			{:else}
				<p class="narrate-line">
					{count(estimate.scenes, 'scene')} read by {estimate.voiceName} on {estimate.service}:
					about {count(estimate.characters, 'character')} to send{#if estimate.saved > 0}, leaving
						out {count(estimate.saved, 'part')} already saved{/if}.
				</p>
				<p class="narrate-line">
					{#if estimate.costUsd === null}
						There is no price for this model on your voice connection, so the cost cannot be worked
						out.
					{:else}
						Estimated cost: about {usd(estimate.costUsd)}.
					{/if}
					{#if estimate.capUsd !== null}
						This month you have used about {usd(estimate.spentUsd)} of your {usd(estimate.capUsd)}
						cap.
					{/if}
				</p>
				{#if pastCap}
					<p class="narrate-line narrate-warn">
						This is more than is left under your cap, so narrating will stop when it reaches the
						cap. What was read by then is kept.
					</p>
				{/if}
				{#if estimate.credits}
					<!-- Credits per character differ by model, so this is only a hint. -->
					<p class="narrate-line">
						{estimate.service} says your account has {count(estimate.credits.remaining, 'credit')} left
						this period. Check on {estimate.service} that this covers about {count(
							estimate.characters,
							'character'
						)} for your model.
					</p>
				{/if}
			{/if}
			<FormStatus error={note || null} live />
		</div>
		<div class="modal-foot">
			<div class="modal-foot-note">Follow it in Background jobs.</div>
			<button class="btn btn-sm btn-secondary" type="button" aria-disabled={busy} onclick={close}>
				Cancel
			</button>
			<button
				class="btn btn-sm btn-primary"
				type="button"
				aria-disabled={busy || !ready}
				onclick={narrate}
			>
				{busy ? 'Starting...' : 'Narrate'}
			</button>
		</div>
	</div>
</div>

<style>
	.narrate-line {
		margin: 0 0 var(--space-2);
		font-size: var(--text-sm);
	}
	.narrate-warn {
		color: var(--danger-ink);
	}
</style>
