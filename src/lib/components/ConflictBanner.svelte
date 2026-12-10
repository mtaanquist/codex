<script lang="ts">
	import Icon from './Icon.svelte';

	// Shown in an editor when its save was refused because what it edits
	// changed somewhere else since this editor loaded it. paused: the page is
	// saving and swapping the scene, so neither choice can apply yet.
	// onPutBack: the writer loaded the newer version and their own edits are
	// still held, so the banner offers to put them back instead.
	let {
		noun = 'scene',
		onLoadNewer,
		onKeepMine,
		onPutBack,
		onDismiss,
		paused = false
	}: {
		noun?: string;
		onLoadNewer?: () => void;
		onKeepMine?: () => void;
		onPutBack?: () => void;
		onDismiss?: () => void;
		paused?: boolean;
	} = $props();
</script>

<div class="revision-banner" role="alert">
	<div class="revision-banner-icon"><Icon name="clock" size={16} /></div>
	{#if onPutBack}
		<div class="revision-banner-main">
			<div class="revision-banner-title">Showing the newer version of this {noun}</div>
			<div class="revision-banner-sub">
				Your edits from this window are kept here until you close this message, and in History. Put
				them back to replace the newer version; it stays in History too.
			</div>
		</div>
		<div class="revision-banner-actions">
			<button class="btn btn-sm btn-secondary" type="button" disabled={paused} onclick={onDismiss}>
				Close
			</button>
			<button class="btn btn-sm btn-primary" type="button" disabled={paused} onclick={onPutBack}>
				Put my edits back
			</button>
		</div>
	{:else}
		<div class="revision-banner-main">
			<div class="revision-banner-title">This {noun} was changed in another window</div>
			<div class="revision-banner-sub">
				Your latest edits here are not saved yet. Load the newer version, or keep yours. Keeping
				yours puts the newer version in History.
			</div>
		</div>
		<div class="revision-banner-actions">
			<button
				class="btn btn-sm btn-secondary"
				type="button"
				disabled={paused}
				onclick={onLoadNewer}
			>
				Load newer version
			</button>
			<button class="btn btn-sm btn-primary" type="button" disabled={paused} onclick={onKeepMine}>
				Keep mine
			</button>
		</div>
	{/if}
</div>
