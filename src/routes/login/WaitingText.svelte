<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import { askConfirm } from '#lib/confirm.svelte';
	import { isSharedComputer } from '#lib/shared-computer';
	import { checkDeviceData } from '#lib/sign-out';
	import {
		discardWaiting,
		gatherWaiting,
		waitingMarkdown,
		waitingStamp,
		waitingWords,
		type AccountWaiting,
		type DiscardResult
	} from '#lib/waiting-text';

	// Writing an earlier sign-in left on this browser that never reached the
	// server (#2703): its account may be gone, so it can be downloaded or discarded.
	// shared: the page's "This is a shared computer" box, as it is ticked now.
	let { shared }: { shared: boolean } = $props();
	let found = $state<AccountWaiting[]>([]);
	let done = $state('');
	// This page was left (a sign-in elsewhere sent it on).
	let gone = false;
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
		return () => {
			gone = true;
			window.removeEventListener('pageshow', back);
		};
	});

	// Cleared first, so the same words said again are a new paragraph, focused and read again.
	const say = async (words: string) => {
		done = '';
		await tick();
		done = words;
		await tick();
		status?.focus();
	};

	async function download() {
		// Read at the click: the box may have been ticked since.
		if (shared || isSharedComputer()) return;
		try {
			const blob = new Blob([waitingMarkdown(await gather())], { type: 'text/markdown' });
			const url = URL.createObjectURL(blob);
			const a = document.createElement('a');
			a.href = url;
			a.download = `codex-unsent-writing-${new Date().toISOString().slice(0, 10)}.md`;
			a.click();
			// Not at once: some browsers start the download after click() returns.
			setTimeout(() => URL.revokeObjectURL(url), 60_000);
		} catch {
			say('Codex could not read the writing kept in this browser. Reload the page and try again.');
		}
	}

	const stamps = (all: AccountWaiting[]) => all.map(waitingStamp).sort().join('\n');

	// What to say when an account's writing was not discarded, worst first.
	const KEPT: [DiscardResult, string][] = [
		[
			'signed-in',
			'That account is signed in in this browser now, so its writing was kept, to be sent.'
		],
		[
			'editing',
			'Something is open for editing in another tab of this browser. Close that tab, then try again.'
		],
		[
			'syncing',
			'Another tab of this browser is sending or updating writing just now. Try again in a moment.'
		],
		[
			'changed',
			'The writing kept in this browser changed meanwhile. Check what waits and try again.'
		],
		[
			'unknown',
			'Codex could not reach its server to check who is signed in. Try again once you are online.'
		]
	];

	async function discard() {
		try {
			let asked = found;
			let fresh: AccountWaiting[];
			// Asked again whenever what waits changed while the question was open.
			for (;;) {
				const ok = await askConfirm({
					title: 'Discard the unsent writing?',
					body: `This removes ${waitingWords(asked)} from this browser for good. Nobody can send or download that writing after this.`,
					confirmLabel: 'Discard writing',
					danger: true
				});
				if (!ok) return;
				// Who is signed in now, as the server says; then this page load's own wipe
				// of signed-out accounts ends, so its lock does not count as another tab's.
				await invalidateAll();
				// Signed in meanwhile, the page went elsewhere: nothing more happens here.
				if (gone) return;
				await checkDeviceData(page.data.user?.id ?? false, page.data.user?.sessionId);
				found = fresh = await gather();
				if (fresh.length === 0) return say('Nothing is waiting in this browser any more.');
				if (stamps(fresh) === stamps(asked)) break;
				asked = fresh;
			}
			// Each checked again in its own lock, right before it goes (discardWaiting).
			const results: DiscardResult[] = [];
			for (const one of fresh)
				if (!gone) results.push(await discardWaiting(one.account, waitingStamp(one)));
			found = await gather();
			const kept = KEPT.find(([result]) => results.includes(result));
			say(
				!kept
					? 'The unsent writing was removed from this browser.'
					: `${results.includes('wiped') ? 'Some of it was removed. ' : 'Nothing was removed. '}${kept[1]}`
			);
		} catch {
			found = await gather().catch(() => found);
			say(
				'Codex could not finish removing the writing from this browser. Reload the page to see what is still kept.'
			);
		}
	}
</script>

{#if what}
	<section class="waiting-text" aria-labelledby="waiting-text-title">
		<h2 id="waiting-text-title">Unsent writing in this browser</h2>
		<p class="auth-lede">
			This browser still holds writing that was never sent to the server: {what}. Sign in to the
			same account to get it back: scenes, review edits and other changes are then sent on their
			own, notes, characters, places and lore when you open them, and words that could not be saved
			show under "Changed elsewhere".
			{shared
				? 'This is a shared computer, so Codex does not offer a download here.'
				: 'Or download a copy.'}
		</p>
		<div class="waiting-text-actions">
			{#if !shared}
				<button class="btn btn-secondary" type="button" onclick={download}>Download</button>
			{/if}
			<button class="btn btn-ghost" type="button" onclick={discard}>Discard</button>
		</div>
	</section>
{/if}
<!-- Focused once it says something, which reads it out (no live region: it would say it twice). -->
{#if done}
	<p class="auth-note waiting-status" tabindex="-1" bind:this={status}>{done}</p>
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
	.waiting-status {
		margin: 0 0 var(--space-5);
	}
</style>
