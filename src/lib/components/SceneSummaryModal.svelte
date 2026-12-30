<script lang="ts">
	import { onMount } from 'svelte';
	import { modal } from '#lib/modal';
	import { apiErrorMessage } from '#lib/format';
	import { trackedJobs } from '#lib/activity.svelte';
	import { startSummariesJob } from '#lib/assistant-actions';
	import Icon from './Icon.svelte';
	import FormStatus from './FormStatus.svelte';

	// What the Assistant knows a scene by: its stored summary, and a button to
	// have it written again, also when the scene has not changed (#3099).
	let {
		storyId,
		scene,
		onClose
	}: {
		storyId: string;
		scene: { id: string; label: string };
		onClose: () => void;
	} = $props();

	let stored = $state<{
		summary: string;
		writersOwn: boolean;
		outOfDate: boolean;
		empty: boolean;
	} | null>(null);
	let loadError = $state('');
	let starting = $state(false);
	let unchanged = $state(false);
	// Also one started before the dialog was closed and opened again.
	const busy = $derived(
		starting || trackedJobs.list.some((job) => job.kind === 'summaries' && job.sceneId === scene.id)
	);

	async function load() {
		loadError = '';
		try {
			const query = new URLSearchParams({ storyId, sceneId: scene.id });
			const response = await fetch(`/api/assistant/summaries-job?${query}`);
			if (response.ok) stored = await response.json();
			else loadError = await apiErrorMessage(response, 'Could not load the summary.');
		} catch {
			loadError = 'Could not load the summary. Check your connection and try again.';
		}
	}
	onMount(() => void load());

	const ready = $derived(!!stored && !stored.writersOwn && !stored.empty);

	// The job runs on in the background when the dialog is closed.
	async function refresh() {
		if (busy || !ready) return;
		starting = true;
		await startSummariesJob(storyId, scene);
		starting = false;
	}
	let wasBusy = false;
	$effect(() => {
		if (wasBusy && !busy) void showResult();
		wasBusy = busy;
	});
	async function showResult() {
		const before = stored?.summary;
		await load();
		unchanged = stored?.summary === before;
	}
</script>

<div
	class="modal-backdrop"
	role="presentation"
	data-over-menus
	onclick={(event) => {
		if (event.target === event.currentTarget) onClose();
	}}
>
	<div
		class="modal-panel"
		role="dialog"
		aria-modal="true"
		aria-labelledby="scene-summary-title"
		use:modal={{ close: onClose }}
	>
		<div class="modal-head">
			<div class="modal-head-main">
				<h2 class="modal-title" id="scene-summary-title">Summary of {scene.label}</h2>
				<p class="modal-sub">
					The Assistant reads scene summaries to know what happens in your story.
				</p>
			</div>
			<button class="icon-btn sm" type="button" aria-label="Close" onclick={onClose}>
				<Icon name="close" size={14} />
			</button>
		</div>
		<div class="modal-body" aria-live="polite">
			{#if stored}
				<p class="summary-text">{stored.summary || 'This scene has no summary yet.'}</p>
				{#if stored.writersOwn}
					<p class="summary-note">You wrote this summary, so the Assistant leaves it as it is.</p>
				{:else if stored.empty}
					<p class="summary-note">The scene has no text to summarise.</p>
				{:else if stored.outOfDate}
					<p class="summary-note">Out of date: the scene has changed since this was written.</p>
				{/if}
			{:else if !loadError}
				<p class="summary-note">Loading the summary...</p>
			{/if}
			<FormStatus
				error={loadError ||
					(unchanged && !busy ? 'No new summary was saved. Your notifications say why.' : null)}
				live
			/>
		</div>
		<div class="modal-foot">
			<div class="modal-foot-note">
				{busy ? 'You can close this. Follow it in Background jobs.' : ''}
			</div>
			<button class="btn btn-sm btn-secondary" type="button" onclick={onClose}>Close</button>
			<button
				class="btn btn-sm btn-primary"
				type="button"
				aria-disabled={busy || !ready}
				onclick={refresh}
			>
				{busy ? 'Writing...' : stored && !stored.summary ? 'Write summary' : 'Refresh summary'}
			</button>
		</div>
	</div>
</div>

<style>
	.summary-text {
		margin: 0 0 var(--space-2);
		white-space: pre-line;
	}
	.summary-note {
		margin: 0 0 var(--space-2);
		font-size: var(--text-sm);
	}
</style>
