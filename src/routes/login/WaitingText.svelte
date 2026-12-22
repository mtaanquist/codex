<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { askConfirm } from '#lib/confirm.svelte';
	import { heldLocks } from '#lib/local-copies';
	import { isSharedComputer } from '#lib/shared-computer';
	import { wipe } from '#lib/sign-out';
	import {
		gatherWaiting,
		waitingMarkdown,
		waitingWords,
		type AccountWaiting
	} from '#lib/waiting-text';

	// Writing an earlier sign-in left on this browser that never reached the
	// server (#2703): its account may be gone, so it can be downloaded or discarded.
	let found = $state<AccountWaiting[]>([]);
	let done = $state<string | null>(null);
	let section = $state<HTMLElement>();
	const what = $derived(waitingWords(found));
	// The text is someone's who said others use this browser: sign-in sends it, no one downloads it.
	let shared = $state(true);

	onMount(() => {
		shared = isSharedComputer();
		if (typeof indexedDB === 'undefined') return;
		gatherWaiting(page.data.user?.id).then(
			(all) => (found = all),
			() => {}
		);
	});

	function download() {
		const blob = new Blob([waitingMarkdown(found)], { type: 'text/markdown' });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = `codex-unsent-writing-${new Date().toISOString().slice(0, 10)}.md`;
		a.click();
		URL.revokeObjectURL(url);
	}

	async function discard() {
		const ok = await askConfirm({
			title: 'Discard the unsent writing?',
			body: `${what} will be removed from this browser for good. Nobody can send or download them after this.`,
			confirmLabel: 'Discard writing',
			danger: true
		});
		if (!ok) return;
		// Codex open in another tab may be typing into this very data: it stays.
		if ([...(await heldLocks())].some((name) => name.startsWith('codex-'))) {
			done = 'Codex is open in another tab of this browser. Close it, then try again.';
			return section?.focus();
		}
		for (const { account } of found)
			if (!(await wipe(account, new AbortController(), false))) return;
		found = [];
		done = 'The unsent writing was removed from this browser.';
		section?.focus();
	}
</script>

{#if what || done}
	<section
		class="waiting-text"
		aria-labelledby="waiting-text-title"
		tabindex="-1"
		bind:this={section}
	>
		<h2 id="waiting-text-title">Unsent writing in this browser</h2>
		{#if what}
			<p class="auth-lede">
				This browser still holds writing that was never sent to the server: {what}. Sign in to the
				same account to send it{shared
					? '. This is a shared computer, so it cannot be downloaded here.'
					: ', or download a copy.'}
			</p>
			<div class="waiting-text-actions">
				{#if !shared}
					<button class="btn btn-secondary" type="button" onclick={download}>Download</button>
				{/if}
				<button class="btn btn-ghost" type="button" onclick={discard}>Discard</button>
			</div>
		{/if}
		<p class="auth-note" role="status">{done ?? ''}</p>
	</section>
{/if}

<style>
	.waiting-text {
		margin-bottom: var(--space-6);
		padding-bottom: var(--space-5);
		border-bottom: 1px solid var(--border);
	}
	h2 {
		font-size: var(--text-base);
		font-weight: 600;
		margin: 0 0 var(--space-2);
	}
	.waiting-text-actions {
		display: flex;
		gap: var(--space-3);
	}
	.auth-note:empty {
		display: none;
	}
</style>
