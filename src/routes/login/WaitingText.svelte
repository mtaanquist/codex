<script lang="ts">
	import { onMount } from 'svelte';
	import { invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import { askConfirm } from '#lib/confirm.svelte';
	import { heldLocks } from '#lib/local-copies';
	import { syncLock } from '#lib/offline-copy';
	import { isSharedComputer } from '#lib/shared-computer';
	import { checkDeviceData, wipe } from '#lib/sign-out';
	import {
		gatherWaiting,
		waitingMarkdown,
		waitingWords,
		type AccountWaiting
	} from '#lib/waiting-text';

	// Writing an earlier sign-in left on this browser that never reached the
	// server (#2703): its account may be gone, so it can be downloaded or discarded.
	// shared: the page's "This is a shared computer" box, as it is ticked now.
	let { shared }: { shared: boolean } = $props();
	let found = $state<AccountWaiting[]>([]);
	let done = $state('');
	let status = $state<HTMLElement>();
	const what = $derived(waitingWords(found));

	// Read fresh each time: who is signed in, and what waits, may have changed
	// in another tab since this page loaded.
	const gather = () => gatherWaiting(page.data.user?.id);

	onMount(() => {
		if (typeof indexedDB !== 'undefined')
			gather().then(
				(all) => (found = all),
				() => {}
			);
		// Back from the back-forward cache: someone may have signed in since.
		const back = (event: PageTransitionEvent) => event.persisted && window.location.reload();
		window.addEventListener('pageshow', back);
		return () => window.removeEventListener('pageshow', back);
	});

	const say = (words: string) => {
		done = words;
		status?.focus();
	};

	async function download() {
		// Read at the click: the box may have been ticked since.
		if (shared || isSharedComputer()) return;
		const blob = new Blob([waitingMarkdown(await gather())], { type: 'text/markdown' });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = `codex-unsent-writing-${new Date().toISOString().slice(0, 10)}.md`;
		a.click();
		URL.revokeObjectURL(url);
	}

	async function discard() {
		let words = what;
		let fresh: AccountWaiting[];
		// Asked again whenever what waits changed while the question was open.
		for (;;) {
			const ok = await askConfirm({
				title: 'Discard the unsent writing?',
				body: `${words} will be removed from this browser for good. Nobody can send or download them after this.`,
				confirmLabel: 'Discard writing',
				danger: true
			});
			if (!ok) return;
			// Who is signed in now, as the server says; then this page load's own wipe of
			// signed-out accounts ends, so its lock does not count as another tab's.
			await invalidateAll();
			await checkDeviceData(page.data.user?.id ?? false, page.data.user?.sessionId);
			found = fresh = await gather();
			if (!what) return say('Nothing is waiting in this browser any more.');
			if (what === words) break;
			words = what;
		}
		// An open editor (its own lock, or the one it holds reading a copy back) or a
		// sync of these accounts may be writing into this very data: it stays.
		// shortcut: plain http has no Web Locks, so another tab open there is not seen;
		// the server-side session check above still keeps signed-in accounts out.
		const targets = new Set(fresh.flatMap((one) => one.copies.map((copy) => copy.target)));
		const syncs = new Set(fresh.map((one) => syncLock(one.account)));
		const busy = [...(await heldLocks())].some(
			(name) => name.startsWith('codex-local:') || syncs.has(name) || targets.has(name)
		);
		if (busy) return say('Codex is open in another tab of this browser. Close it, then try again.');
		let failed = false;
		for (const { account } of fresh)
			if (!(await wipe(account, new AbortController(), false))) failed = true;
		found = await gather().catch(() => []);
		say(
			failed
				? 'Some of the unsent writing could not be removed from this browser.'
				: 'The unsent writing was removed from this browser.'
		);
	}
</script>

{#if what}
	<section class="waiting-text" aria-labelledby="waiting-text-title">
		<h2 id="waiting-text-title">Unsent writing in this browser</h2>
		<p class="auth-lede">
			This browser still holds writing that was never sent to the server: {what}. Sign in to the
			same account to send it{shared
				? '. This is a shared computer, so Codex does not offer a download here.'
				: ', or download a copy.'}
		</p>
		<div class="waiting-text-actions">
			{#if !shared}
				<button class="btn btn-secondary" type="button" onclick={download}>Download</button>
			{/if}
			<button class="btn btn-ghost" type="button" onclick={discard}>Discard</button>
		</div>
	</section>
{/if}
<!-- Always there, so screen readers hear it change; focused once it says something. -->
<p class="auth-note waiting-status" role="status" tabindex="-1" bind:this={status}>{done}</p>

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
	.waiting-status {
		margin: 0 0 var(--space-5);
	}
	.waiting-status:empty {
		margin: 0;
	}
</style>
