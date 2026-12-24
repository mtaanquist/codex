<script lang="ts">
	import { page } from '$app/state';
	import { openHref } from '#lib/open-href';
	import Icon from './Icon.svelte';
	import type { NotificationItem } from '#lib/notifications';
	import { dismiss } from '#lib/dismiss';
	import { relativeShort } from '#lib/format';
	import { now } from '#lib/now.svelte';

	// The topbar bell: unread badge, a dropdown of recent notifications,
	// click marks read and follows the link when there is one.

	let unread = $state(0);
	let items = $state<NotificationItem[]>([]);
	let open = $state(false);
	let button = $state<HTMLButtonElement>();
	let loaded = $state(false);
	let failed = $state(false);

	async function load() {
		failed = false;
		try {
			const response = await fetch('/api/notifications');
			if (!response.ok) throw new Error(`notifications: ${response.status}`);
			const data = (await response.json()) as { unread: number; items: NotificationItem[] };
			unread = data.unread;
			items = data.items;
			loaded = true;
		} catch {
			failed = true;
		}
	}

	$effect(() => {
		void load();
	});

	function toggle() {
		open = !open;
		if (open) void load();
	}

	async function markRead(body: { ids?: string[]; all?: boolean }) {
		try {
			await fetch('/api/notifications/read', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			});
		} catch {
			/* read state catches up on the next load */
		}
	}

	async function openItem(item: NotificationItem) {
		if (!item.read) {
			item.read = true;
			unread = Math.max(0, unread - 1);
			void markRead({ ids: [item.id] });
		}
		if (item.href) {
			open = false;
			await openHref(item.href);
		}
	}

	function markAll() {
		items = items.map((item) => ({ ...item, read: true }));
		unread = 0;
		void markRead({ all: true });
	}
</script>

<div
	class="bell"
	use:dismiss={{ enabled: open, close: () => (open = false), refocus: () => button?.focus() }}
>
	<button
		bind:this={button}
		class="icon-btn bell-btn"
		type="button"
		title="Notifications"
		aria-label={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}
		aria-expanded={open}
		onclick={toggle}
	>
		<Icon name="bell" size={16} />
		{#if unread > 0}
			<span class="topbar-pop-count">{unread > 9 ? '9+' : unread}</span>
		{/if}
	</button>

	{#if open}
		<div class="topbar-pop bell-menu">
			<div class="topbar-pop-head bell-head">
				<span class="topbar-pop-title">Notifications</span>
				{#if unread > 0}
					<button class="bell-mark-all" type="button" onclick={markAll}>Mark all read</button>
				{/if}
			</div>
			{#if items.length === 0}
				<div class="empty-state tight">
					<p class="empty-state-text">
						{failed
							? 'Your notifications could not be loaded. Open this again to retry.'
							: loaded
								? 'Nothing yet.'
								: 'Loading...'}
					</p>
				</div>
			{:else}
				<ul class="topbar-pop-list">
					{#each items as item (item.id)}
						<li>
							<button class="bell-item" class:unread={!item.read} onclick={() => openItem(item)}>
								<span class="bell-dot" aria-hidden="true"></span>
								<span class="bell-text">
									<span class="bell-item-title">{item.title}</span>
									{#if item.detail}
										<span class="bell-item-detail">{item.detail}</span>
									{/if}
								</span>
								<span class="bell-age">
									{relativeShort(item.createdAt, page.data.timeZone, now())}
								</span>
							</button>
						</li>
					{/each}
				</ul>
			{/if}
		</div>
	{/if}
</div>

<style>
	.bell {
		position: relative;
	}
	.bell-btn {
		position: relative;
	}
	.bell-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}
	.bell-mark-all {
		border: 0;
		background: none;
		color: var(--accent-ink);
		font-size: 12px;
		cursor: pointer;
		padding: 0;
	}
	.bell-item {
		display: flex;
		align-items: flex-start;
		gap: 8px;
		width: 100%;
		padding: 8px;
		border: 0;
		border-radius: var(--radius-md);
		background: none;
		text-align: left;
		cursor: pointer;
		color: var(--text);
	}
	.bell-item:hover {
		background: var(--bg-hover);
	}
	.bell-dot {
		flex: 0 0 auto;
		width: 7px;
		height: 7px;
		margin-top: 5px;
		border-radius: 50%;
		background: transparent;
	}
	.bell-item.unread .bell-dot {
		background: var(--accent);
	}
	.bell-text {
		display: grid;
		gap: 2px;
		min-width: 0;
	}
	.bell-item-title {
		font-size: 13px;
		line-height: 1.35;
	}
	.bell-item.unread .bell-item-title {
		font-weight: 650;
	}
	.bell-item-detail {
		font-size: 12px;
		color: var(--text-muted);
		line-height: 1.35;
		overflow: hidden;
		text-overflow: ellipsis;
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
	}
	.bell-age {
		margin-left: auto;
		flex: 0 0 auto;
		font-size: 11px;
		color: var(--text-faint);
		padding-top: 2px;
	}
</style>
