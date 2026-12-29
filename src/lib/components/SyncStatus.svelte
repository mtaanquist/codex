<script lang="ts">
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { dismiss } from '#lib/dismiss';
	import { dismissNotice, ENTRY_WORDS, inWords, NOTE_WORDS } from '#lib/outbox';
	import { refreshSyncStatus, syncStatus } from '#lib/sync-status.svelte';

	// The app bar's word on what this device still holds for the server (see
	// sync-status.svelte.ts), beside the save pill. Says nothing when nothing
	// waits. Notices open a list with the words they kept, whatever else shows.
	// fallback: the editor's "Saved just now", shown when nothing else is.
	// label: everything it says, for the app bar's one live region.
	// pill: the editor's save pill shows (saving, offline, an error): it speaks
	// for the text, so only notices and a sign-in link show here.
	let {
		fallback = '',
		label = $bindable(''),
		pill = false
	}: { fallback?: string; label?: string; pill?: boolean } = $props();

	let open = $state(false);
	let trigger = $state<HTMLButtonElement>();
	let heading = $state<HTMLElement>();

	const count = $derived(
		syncStatus.scenes + syncStatus.other + syncStatus.notes + syncStatus.entries
	);
	const things = $derived(
		syncStatus.other === 0
			? inWords([
					[syncStatus.scenes, 'scene', 'scenes'],
					[syncStatus.notes, ...NOTE_WORDS],
					[syncStatus.entries, ...ENTRY_WORDS]
				])
			: `${count} change${count === 1 ? '' : 's'}`
	);
	const waitingLabel = $derived.by((): string | null => {
		if (count === 0) return null;
		if (pill && !syncStatus.signedOut) return null;
		if (syncStatus.signedOut) return `Signed out, ${things} waiting`;
		if (syncStatus.wrongAccount) return `${things} waiting for another account`;
		if (!syncStatus.online) return `Offline, ${things} waiting`;
		// Online, an open editor's text is its own save pill's to show.
		if (syncStatus.unsent === 0) return null;
		const scenesOnly = syncStatus.other + syncStatus.notes + syncStatus.entries === 0;
		return `${syncStatus.unsent} ${scenesOnly ? 'scene' : 'change'}${syncStatus.unsent === 1 ? '' : 's'} waiting to send`;
	});
	const noticesLabel = $derived(
		syncStatus.notices.length > 0 ? `Changed elsewhere (${syncStatus.notices.length})` : null
	);
	// Said only when nothing waits and no notice shows.
	const quiet = $derived.by((): string | null => {
		if (pill) return null;
		const kept = inWords([
			[syncStatus.notes, ...NOTE_WORDS],
			[syncStatus.entries, ...ENTRY_WORDS]
		]);
		if (kept) {
			// Not "until you open it" while one of them is open here.
			if (syncStatus.openHere) return `${kept} kept on this device`;
			const it = syncStatus.notes + syncStatus.entries === 1 ? 'it' : 'them';
			return `${kept} kept on this device until you open ${it}`;
		}
		if (syncStatus.justSaved) return 'All changes saved';
		return fallback || null;
	});
	$effect(() => {
		label =
			waitingLabel || noticesLabel
				? [waitingLabel, noticesLabel].filter(Boolean).join('. ')
				: (quiet ?? '');
	});

	async function drop(id: string) {
		const account = page.data.user?.id;
		if (!account) return;
		await dismissNotice(account, id).catch(() => {});
		await refreshSyncStatus(account);
		// The button just pressed is gone: on to the list, or back to the trigger.
		if (syncStatus.notices.length > 0) heading?.focus();
		else {
			open = false;
			trigger?.focus();
		}
	}
</script>

{#if waitingLabel && syncStatus.signedOut}
	<span class="saved">
		<span class="dot"></span>
		{waitingLabel}.
		<!-- The desktop app signs its window in again when a page answers 401. -->
		<a href={page.data.local ? resolve('/') : resolve('/login')} data-sveltekit-reload>
			{page.data.local ? 'Reload' : 'Sign in'} to send them
		</a>
	</span>
{:else if waitingLabel}
	<span class="saved"><span class="dot"></span> {waitingLabel}</span>
{/if}
{#if noticesLabel}
	<div
		class="sync"
		use:dismiss={{ enabled: open, close: () => (open = false), refocus: () => trigger?.focus() }}
	>
		<button
			bind:this={trigger}
			class="saved sync-btn"
			type="button"
			aria-haspopup="dialog"
			aria-expanded={open}
			onclick={() => (open = !open)}
		>
			<span class="dot"></span>
			{noticesLabel}
		</button>
		{#if open}
			<div class="topbar-pop sync-panel" role="dialog" aria-label="Changed elsewhere">
				<div class="topbar-pop-head topbar-pop-title" tabindex="-1" bind:this={heading}>
					Changed elsewhere
				</div>
				<ul class="topbar-pop-list">
					{#each syncStatus.notices as notice (notice.id)}
						<li class="sync-item">
							<p class="sync-message">{notice.message}</p>
							{#if notice.text}
								<textarea
									class="input sync-text"
									readonly
									rows="4"
									aria-label="Your words, kept on this device">{notice.text}</textarea
								>
							{/if}
							<button
								class="btn btn-sm btn-secondary"
								type="button"
								onclick={() => drop(notice.id)}
							>
								{notice.text ? 'I copied it, remove' : 'Got it'}
							</button>
						</li>
					{/each}
				</ul>
			</div>
		{/if}
	</div>
{:else if !waitingLabel && quiet}
	<span class="saved"><span class="dot"></span> {quiet}</span>
{/if}

<style>
	.sync {
		position: relative;
	}
	.sync-btn {
		border: 0;
		background: none;
		cursor: pointer;
		font: inherit;
	}
	.sync-panel {
		width: 360px;
		max-width: calc(100vw - 24px);
	}
	.sync-item {
		display: grid;
		gap: 6px;
		padding: 8px 12px;
		justify-items: start;
	}
	.sync-message {
		margin: 0;
		font-size: 13px;
		line-height: 1.4;
		color: var(--text);
	}
	.sync-text {
		width: 100%;
		font-size: 12px;
	}
</style>
