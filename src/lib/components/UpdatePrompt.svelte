<script lang="ts">
	import { updated } from '$app/state';

	// A new version was deployed while this page was open. SvelteKit notices on
	// data and form answers, when the tab comes back into view, and on its hourly
	// poll; coming back online is checked here too, since a page opened with no
	// connection runs whatever code it last had. The page keeps working, but its
	// code is out of date, so the writer is asked to reload. Unsaved edits get
	// the browser's usual leave warning.
	$effect(() => {
		const check = () => void updated.check();
		addEventListener('online', check);
		return () => removeEventListener('online', check);
	});
</script>

<!-- The live region is always there, so screen readers announce text added to it. -->
<div aria-live="polite">
	{#if updated.current}
		<div class="update-prompt">
			<span>A new version of Codex is ready.</span>
			<button type="button" class="btn btn-primary" onclick={() => location.reload()}>
				Reload
			</button>
		</div>
	{/if}
</div>

<style>
	.update-prompt {
		position: fixed;
		bottom: var(--space-4);
		left: 50%;
		z-index: 90;
		display: flex;
		align-items: center;
		gap: var(--space-3);
		padding: var(--space-2) var(--space-2) var(--space-2) var(--space-4);
		transform: translateX(-50%);
		background: var(--bg-elevated);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-lg);
		box-shadow: var(--shadow);
		font-size: var(--text-base);
	}
</style>
