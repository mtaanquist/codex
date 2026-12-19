<script lang="ts">
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { dismiss } from '#lib/dismiss';
	import { dismissNotice, ENTRY_WORDS, inWords, NOTE_WORDS } from '#lib/outbox';
	import { refreshSyncStatus, syncStatus } from '#lib/sync-status.svelte';

	// The app bar's word on what this device still holds for the server (see
	// sync-status.svelte.ts), beside the save pill. Says nothing when nothing
	// waits. Notices open a list with the words they kept.
	// fallback: the editor's "Saved just now", shown when nothing else is.
	let { fallback = '' }: { fallback?: string } = $props();

	let open = $state(false);
	let trigger = $state<HTMLButtonElement>();
	let heading = $state<HTMLElement>();

	const count = $derived(syncStatus.scenes + syncStatus.other);
	const things = $derived(
		syncStatus.other === 0
			? `${syncStatus.scenes} scene${syncStatus.scenes === 1 ? '' : 's'}`
			: `${count} change${count === 1 ? '' : 's'}`
	);
	// notices: the label opens the list.
	const shown = $derived.by((): { label: string; notices?: true } | null => {
		if (syncStatus.signedOut && count > 0) return { label: `Signed out, ${things} waiting` };
		if (syncStatus.wrongAccount && count > 0) {
			return { label: `${things} waiting for another account` };
		}
		if (!syncStatus.online && count > 0) return { label: `Offline, ${things} waiting` };
		const n = syncStatus.notices.length;
		if (n > 0) return { label: `Changed elsewhere (${n})`, notices: true };
		const kept = inWords([
			[syncStatus.notes, ...NOTE_WORDS],
			[syncStatus.entries, ...ENTRY_WORDS]
		]);
		if (kept) {
			const it = syncStatus.notes + syncStatus.entries === 1 ? 'it' : 'them';
			return { label: `${kept} kept on this device, sent when you open ${it}` };
		}
		if (syncStatus.justSaved) return { label: 'All changes saved' };
		return fallback ? { label: fallback } : null;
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

<!-- Always present, so a change in what it says is announced. -->
<span class="visually-hidden" aria-live="polite" aria-atomic="true">{shown?.label ?? ''}</span>
{#if syncStatus.signedOut && count > 0}
	<span class="saved">
		<span class="dot"></span>
		{shown?.label}.
		<a href={resolve('/login')} data-sveltekit-reload>Sign in to send them</a>
	</span>
{:else if shown?.notices}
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
			{shown.label}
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
{:else if shown}
	<span class="saved"><span class="dot"></span> {shown.label}</span>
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
