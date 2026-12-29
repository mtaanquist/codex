<script lang="ts">
	import type { ResolvedPathname } from '$app/types';
	import { resolve } from '$app/paths';
	import { withQuery } from '#lib/href';
	import { page } from '$app/state';
	import { formatDateTime, formatLongDate, formatNumber } from '#lib/format';
	import {
		ACTIVITY_DAYS,
		ACTIVITY_EVENT_DAYS,
		ACTIVITY_ITEM_LABELS,
		ACTIVITY_KIND_LABELS,
		eventSentence
	} from '#lib/activity-log';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	type Row = NonNullable<PageData['activity']>['rows'][number];
	type EventRow = NonNullable<PageData['activityEvents']>['rows'][number];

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

	function itemHref(
		row: Pick<Row, 'id' | 'storySlug' | 'universeSlug'> & { kind: Row['kind'] }
	): ResolvedPathname | null {
		if (row.kind === 'scene' && row.storySlug)
			return withQuery(resolve('/stories/[id]', { id: row.storySlug }), { scene: row.id });
		if (row.kind === 'note') {
			if (row.storySlug)
				return withQuery(resolve('/stories/[id]/notes', { id: row.storySlug }), { note: row.id });
			if (row.universeSlug)
				return withQuery(resolve('/universes/[id]/notes', { id: row.universeSlug }), {
					note: row.id
				});
			return withQuery(resolve('/notes'), { note: row.id });
		}
		if (row.universeSlug)
			return withQuery(resolve('/universes/[id]/plan', { id: row.universeSlug }), {
				entity: row.id
			});
		return null;
	}

	// An event's item, while it is still there to open.
	function eventHref(row: EventRow): ResolvedPathname | null {
		if (!row.live) return null;
		if (row.itemKind === 'story' || row.itemKind === 'chapter') {
			return row.storySlug ? resolve('/stories/[id]', { id: row.storySlug }) : null;
		}
		if (row.itemKind === 'universe' || row.itemKind === 'series') {
			return row.universeSlug ? resolve('/universes/[id]/plan', { id: row.universeSlug }) : null;
		}
		return itemHref({
			kind: row.itemKind,
			id: row.itemId,
			storySlug: row.storySlug,
			universeSlug: row.universeSlug
		});
	}

	// Each list pages on its own; the other keeps its page.
	function listHref(list: 'page' | 'events', n: number): ResolvedPathname {
		const query: Record<string, string | null> = {
			page: data.activity && data.activity.page > 0 ? String(data.activity.page) : null,
			events:
				data.activityEvents && data.activityEvents.page > 0
					? String(data.activityEvents.page)
					: null
		};
		query[list] = n > 0 ? String(n) : null;
		return withQuery(
			resolve('/account/[[section]]', { section: 'activity' }),
			query,
			list === 'events' ? 'activity-events' : 'activity-writing'
		);
	}

	function pageHref(n: number): ResolvedPathname {
		return listHref('page', n);
	}

	function eventsHref(n: number): ResolvedPathname {
		return listHref('events', n);
	}
</script>

<div class="admin-head">
	<p class="admin-eyebrow">Account</p>
	<h1 class="admin-title">Activity</h1>
	<p class="admin-lede">
		What happened to your work recently: what you wrote, changes others made that you accepted, and
		items that were deleted, renamed, or moved.
	</p>
</div>

<div class="admin-block" id="activity-events">
	<div class="settings-group">
		<header class="settings-group-header">
			<h2 class="settings-group-title">Changes and moves</h2>
			<p class="settings-group-subtitle">
				The last {ACTIVITY_EVENT_DAYS} days: changes the Assistant, a connected app, or a reviewer made
				that you accepted, and everything deleted, restored, merged, renamed, or moved. Only you can see
				this list.
			</p>
		</header>
		{#if !data.activityEvents || data.activityEvents.rows.length === 0}
			<div class="empty-state tight">
				{#if data.activityEvents && data.activityEvents.page > 0}
					<p class="empty-state-text">
						Nothing on this page. <a href={eventsHref(0)}>Go to the first page.</a>
					</p>
				{:else}
					<p class="empty-state-text">Nothing in the last {ACTIVITY_EVENT_DAYS} days.</p>
				{/if}
			</div>
		{:else}
			<div class="admin-card tight">
				{#each data.activityEvents.rows as row (row.id)}
					{@const href = eventHref(row)}
					<div class="list-row">
						<div class="list-main">
							<div class="list-title">
								<span class="pill">{ACTIVITY_ITEM_LABELS[row.itemKind]}</span>
								<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- eventHref resolves every link -->
								{#if href}<a {href}>{row.title || 'Untitled'}</a>{:else}{row.title ||
										'Untitled'}{/if}
							</div>
							<div class="list-sub">
								{eventSentence(row)}{row.context ? ` In ${row.context}.` : ''}
							</div>
						</div>
						<div class="activity-change">
							{formatDateTime(row.createdAt, page.data.timeZone)}
						</div>
					</div>
				{/each}
			</div>
			{#if data.activityEvents.page > 0 || data.activityEvents.hasMore}
				<nav class="settings-actions" aria-label="Changes and moves pages">
					{#if data.activityEvents.page > 0}
						<a class="btn btn-ghost" href={eventsHref(data.activityEvents.page - 1)}>Newer</a>
					{/if}
					{#if data.activityEvents.hasMore}
						<a class="btn btn-ghost" href={eventsHref(data.activityEvents.page + 1)}>Older</a>
					{/if}
				</nav>
			{/if}
		{/if}
	</div>
</div>

<div class="admin-block" id="activity-writing">
	<div class="settings-group">
		<header class="settings-group-header">
			<h2 class="settings-group-title">Your writing</h2>
			<p class="settings-group-subtitle">
				The last {ACTIVITY_DAYS} days: each scene, note, and worldbuilding entry you saved, by day, with
				how many words it gained or lost that day. Open one to see its full history.
			</p>
		</header>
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
				<h3 class="activity-day">{dayLabel(group.day)}</h3>
				<div class="admin-card tight">
					{#each group.rows as row (`${row.kind}:${row.id}`)}
						{@const href = itemHref(row)}
						<div class="list-row">
							<div class="list-main">
								<div class="list-title">
									<span class="pill">{ACTIVITY_KIND_LABELS[row.kind]}</span>
									<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- itemHref resolves every link -->
									{#if href}<a {href}>{row.name || 'Untitled'}</a>{:else}{row.name ||
											'Untitled'}{/if}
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
				<nav class="settings-actions" aria-label="Your writing pages">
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
</div>

<style>
	.activity-day {
		font-size: 13px;
		font-weight: 650;
		color: var(--text-muted);
		margin: var(--space-5) 0 var(--space-2);
	}
	/* The header comes first, so the first day is the first h3, not the first child. */
	.activity-day:first-of-type {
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
