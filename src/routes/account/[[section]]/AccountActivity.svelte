<script lang="ts">
	import type { ResolvedPathname } from '$app/types';
	import { resolve } from '$app/paths';
	import { withQuery } from '#lib/href';
	import { formatLongDate, formatNumber } from '#lib/format';
	import { ACTIVITY_DAYS, ACTIVITY_KIND_LABELS } from '#lib/activity-log';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	type Row = NonNullable<PageData['activity']>['rows'][number];

	// Rows arrive newest day first; one heading per day.
	const groups = $derived.by(() => {
		const out: { day: string; rows: Row[] }[] = [];
		for (const row of data.activity?.rows ?? []) {
			const last = out.at(-1);
			if (last && last.day === row.day) last.rows.push(row);
			else out.push({ day: row.day, rows: [row] });
		}
		return out;
	});

	// The day is already the writer's local date; noon UTC keeps it on that date.
	function dayLabel(day: string): string {
		return formatLongDate(`${day}T12:00:00Z`, 'UTC');
	}

	function wordsLabel(n: number): string {
		return `${formatNumber(n)} ${n === 1 ? 'word' : 'words'}`;
	}

	function changeLabel(row: Row): string {
		const { change } = row;
		if (change === null) return `First saved, ${wordsLabel(row.words)}`;
		return `${change > 0 ? '+' : '-'}${wordsLabel(Math.abs(change))}`;
	}

	// The sign alone is easy to miss when read aloud.
	function changeSpoken(change: number): string {
		return `${wordsLabel(Math.abs(change))} ${change > 0 ? 'added' : 'removed'}`;
	}

	function itemHref(row: Row): ResolvedPathname | null {
		if (row.kind === 'scene' && row.storySlug)
			return withQuery(resolve('/stories/[id]', { id: row.storySlug }), { scene: row.id });
		if (row.kind === 'note') {
			if (row.storySlug)
				return withQuery(resolve('/stories/[id]/notes', { id: row.storySlug }), { note: row.id });
			if (row.universeSlug)
				return withQuery(resolve('/universes/[id]/notes', { id: row.universeSlug }), {
					note: row.id
				});
			return null;
		}
		if (row.universeSlug)
			return withQuery(resolve('/universes/[id]/plan', { id: row.universeSlug }), {
				entity: row.id
			});
		return null;
	}

	function pageHref(n: number): ResolvedPathname {
		const base = resolve('/account/[[section]]', { section: 'activity' });
		return n > 0 ? withQuery(base, { page: n }) : base;
	}
</script>

<div class="admin-head">
	<p class="admin-eyebrow">Account</p>
	<h1 class="admin-title">Activity</h1>
	<p class="admin-lede">
		What you changed in the last {ACTIVITY_DAYS} days: each scene, note, and worldbuilding entry you saved,
		by day, with how many words it gained or lost that day. Open one to see its full history.
	</p>
</div>

<div class="admin-block">
	{#if !data.activity || data.activity.rows.length === 0}
		<div class="empty-state tight">
			{#if data.activity && data.activity.page > 0}
				<p class="empty-state-text">
					Nothing on this page. <a href={pageHref(0)}>Go to the first page.</a>
				</p>
			{:else}
				<p class="empty-state-text">Nothing changed in the last {ACTIVITY_DAYS} days.</p>
			{/if}
		</div>
	{:else}
		{#each groups as group (group.day)}
			<h2 class="activity-day">{dayLabel(group.day)}</h2>
			<div class="admin-card tight">
				{#each group.rows as row (`${row.kind}:${row.id}`)}
					{@const href = itemHref(row)}
					<div class="list-row">
						<div class="list-main">
							<div class="list-title">
								<span class="pill">{ACTIVITY_KIND_LABELS[row.kind]}</span>
								<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- itemHref resolves every link -->
								{#if href}<a {href}>{row.name || 'Untitled'}</a>{:else}{row.name || 'Untitled'}{/if}
							</div>
							<div class="list-sub">{row.context ?? ''}</div>
						</div>
						<div class="activity-change" class:up={row.change !== null && row.change > 0}>
							{#if row.change === null}
								{changeLabel(row)}
							{:else}
								<span aria-hidden="true">{changeLabel(row)}</span>
								<span class="visually-hidden">{changeSpoken(row.change)}</span>
							{/if}
						</div>
					</div>
				{/each}
			</div>
		{/each}
		{#if data.activity.page > 0 || data.activity.hasMore}
			<nav class="settings-actions" aria-label="Activity pages">
				{#if data.activity.page > 0}
					<a class="btn btn-ghost" href={pageHref(data.activity.page - 1)}>Newer</a>
				{/if}
				{#if data.activity.hasMore}
					<a class="btn btn-ghost" href={pageHref(data.activity.page + 1)}>Older</a>
				{/if}
			</nav>
		{/if}
	{/if}
</div>

<style>
	.activity-day {
		font-size: 13px;
		font-weight: 650;
		color: var(--text-muted);
		margin: var(--space-5) 0 var(--space-2);
	}
	.activity-day:first-child {
		margin-top: 0;
	}
	.list-title .pill {
		margin-right: 6px;
	}
	.activity-change {
		flex: none;
		font-size: 13px;
		font-variant-numeric: tabular-nums;
		color: var(--text-muted);
		white-space: nowrap;
	}
	.activity-change.up {
		color: var(--text);
	}
</style>
