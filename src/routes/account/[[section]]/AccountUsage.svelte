<script lang="ts">
	import { page } from '$app/state';
	import type { ResolvedPathname } from '$app/types';
	import { resolve } from '$app/paths';
	import { withQuery } from '#lib/href';
	import { formatDateTime, formatNumber, pluralSuffix, spentPhrase } from '#lib/format';
	import HelpLink from '#lib/components/HelpLink.svelte';
	import { onMount } from 'svelte';
	import { storageUsed } from '#lib/offline-copy';
	import { isSharedComputer } from '#lib/shared-computer';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	type Source = NonNullable<PageData['usage']>[number];

	// rowLabel names what each request was for; without one, the Assistant
	// role it was sent for.
	const SOURCE_TEXT: Record<
		Source['id'],
		{ title: string; subtitle: string; empty: string; rowLabel?: string }
	> = {
		assistant: {
			title: 'Assistant',
			subtitle:
				'Every request the Assistant sends to your endpoint, with the token counts it reported.',
			empty: 'Requests show here once the Assistant sends one.'
		},
		embeddings: {
			title: 'Embeddings',
			subtitle:
				'Every request sent to your embeddings model to build a search index or to search by meaning.',
			empty: 'Requests show here once a universe is indexed for search or searched by meaning.',
			rowLabel: 'Embeddings'
		},
		voice: {
			title: 'Voice',
			subtitle:
				'Every request sent to your voice service to read your writing aloud, when you listen or narrate. Saved audio played again is not sent, so it is not listed.',
			empty: 'Requests show here once a service voice reads something aloud for you.',
			rowLabel: 'Read aloud'
		}
	};

	function searchPhrase(count: number): string {
		return `${count} web search${count === 1 ? '' : 'es'}`;
	}

	// The offline copy of the stories (offline-copy.ts), as the browser counts it.
	let device = $state<{ used: number | null; shared: boolean } | null>(null);
	onMount(() => {
		void storageUsed().then((used) => (device = { used, shared: isSharedComputer() }));
	});

	// Each source pages on its own; the other sources keep their page.
	function pageHref(id: Source['id'], n: number): ResolvedPathname {
		const query: Record<string, string | null> = {};
		for (const source of data.usage ?? []) {
			query[source.id] = source.page > 0 ? String(source.page) : null;
		}
		query[id] = n > 0 ? String(n) : null;
		return withQuery(resolve('/account/[[section]]', { section: 'usage' }), query, `usage-${id}`);
	}
</script>

<div class="admin-head">
	<p class="admin-eyebrow">Account</p>
	<h1 class="admin-title">Usage</h1>
	<p class="admin-lede">
		Every request Codex sends to your Assistant and embeddings models and to your voice service,
		with the tokens or characters each one counted. Costs are estimates, shown where a price is set.
		<HelpLink topic="assistant-setup" label="usage and cost" />
	</p>
</div>

{#each data.usage ?? [] as source (source.id)}
	<div class="admin-block" id="usage-{source.id}">
		<div class="settings-group">
			<header class="settings-group-header">
				<h2 class="settings-group-title">{SOURCE_TEXT[source.id].title}</h2>
				<p class="settings-group-subtitle">{SOURCE_TEXT[source.id].subtitle}</p>
			</header>
			{#if source.rows.length === 0 && source.page === 0}
				<div class="empty-state tight">
					<p class="empty-state-text">{SOURCE_TEXT[source.id].empty}</p>
				</div>
			{:else}
				{#if source.totals.requests > 0}
					<p class="field-hint">
						Last 30 days: {source.totals.requests} request{pluralSuffix(source.totals.requests)}, {#if source.unit === 'characters'}{formatNumber(
								source.totals.characters
							)} character{pluralSuffix(source.totals.characters)}{:else}{formatNumber(
								source.totals.promptTokens
							)} tokens sent{/if}{#if source.unit === 'tokens'},
							{formatNumber(source.totals.completionTokens)} received{/if}{#if source.totals.webSearchRequests > 0},
							{searchPhrase(source.totals.webSearchRequests)}{/if}{#if source.costPhrase !== null}, {source.costPhrase}{/if}.
						{#if source.totals.estimatedRequests > 0}
							Includes {source.totals.estimatedRequests} estimated request{pluralSuffix(
								source.totals.estimatedRequests
							)}.
						{/if}
					</p>
				{/if}
				{#if source.rows.length === 0}
					<div class="empty-state tight">
						<p class="empty-state-text">
							Nothing on this page. <a href={pageHref(source.id, 0)}>Go to the first page.</a>
						</p>
					</div>
				{/if}
				<div>
					{#each source.rows as entry (entry.id)}
						<div class="list-row">
							<div class="list-main">
								<div class="list-title">{entry.model}</div>
								<div class="list-sub">
									{formatDateTime(entry.createdAt, page.data.timeZone)} - {SOURCE_TEXT[source.id]
										.rowLabel ?? entry.role}
									{#if entry.connection}
										- {entry.connection}
									{/if}
									{#if entry.characters !== null}
										- {formatNumber(entry.characters)} character{pluralSuffix(
											entry.characters
										)}{#if entry.estimated}, estimated{/if}
									{:else if entry.promptTokens !== null || entry.completionTokens !== null}
										{#if source.unit === 'tokens-sent'}
											- {formatNumber(entry.promptTokens ?? 0)} tokens{#if entry.estimated},
												estimated{/if}
										{:else}
											- {formatNumber(entry.promptTokens ?? 0)} in / {formatNumber(
												entry.completionTokens ?? 0
											)} out{#if entry.estimated}, estimated{/if}
										{/if}
									{:else}
										- token counts not reported
									{/if}
									{#if entry.webSearchRequests}
										- {searchPhrase(entry.webSearchRequests)}
									{/if}
									{#if entry.costUsd !== null}
										- {spentPhrase(entry.costUsd, false, 4)}
									{/if}
								</div>
							</div>
						</div>
					{/each}
				</div>
				{#if source.page > 0 || source.hasMore}
					<div class="settings-actions">
						{#if source.page > 0}
							<a class="btn btn-ghost" href={pageHref(source.id, source.page - 1)}>
								Newer<span class="visually-hidden"> {SOURCE_TEXT[source.id].title} requests</span>
							</a>
						{/if}
						{#if source.hasMore}
							<a class="btn btn-ghost" href={pageHref(source.id, source.page + 1)}>
								Older<span class="visually-hidden"> {SOURCE_TEXT[source.id].title} requests</span>
							</a>
						{/if}
					</div>
				{/if}
			{/if}
		</div>
	</div>
{/each}

<div class="admin-block" id="usage-device">
	<div class="settings-group">
		<header class="settings-group-header">
			<h2 class="settings-group-title">On this device</h2>
			<p class="settings-group-subtitle">
				Codex keeps a copy of your stories in this browser, so you can open and write them without a
				connection. Images are not kept. Signing out removes the copy.
			</p>
		</header>
		{#if device?.shared}
			<p class="field-hint">
				You signed in on a shared computer, so no copy of your stories is kept here.
			</p>
		{/if}
		{#if device?.used != null}
			<p class="field-hint">
				Codex uses {formatNumber(Math.ceil(device.used / 1_000_000))} MB on this device.
			</p>
		{/if}
	</div>
</div>
