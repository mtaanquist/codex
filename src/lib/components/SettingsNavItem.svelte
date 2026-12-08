<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { ResolvedPathname } from '$app/types';
	import { onMount } from 'svelte';
	import Icon from './Icon.svelte';
	import {
		setSettingsContentsOpen,
		settingsContents,
		syncSettingsContents
	} from '#lib/settings-contents.svelte';

	// One route in a settings sidebar (.admin-nav). The active item can carry
	// the page's "On this page" anchors, nested under it with a toggle that
	// hides them; the choice is shared by every settings page. An item with
	// subroutes is a parent: its pages are listed under it, and it links to
	// the first of them.
	let {
		href,
		label,
		active = false,
		contents,
		inView = null,
		subroutes,
		icon
	}: {
		href: ResolvedPathname;
		label: string;
		active?: boolean;
		// Anchors into the open page; only used while the item is active.
		contents?: readonly { id: string; label: string }[];
		// The anchor in view, from trackSectionInView.
		inView?: string | null;
		// Pages grouped under this item, always listed under it.
		subroutes?: readonly { href: ResolvedPathname; label: string; active: boolean }[];
		// The item's 16px icon.
		icon: Snippet;
	} = $props();

	const childActive = $derived(subroutes?.some((route) => route.active) ?? false);

	const listId = $derived(`nav-contents-${href.replace(/[^a-z0-9]+/gi, '-')}`);
	const nested = $derived(active && contents && contents.length > 0 ? contents : null);

	onMount(syncSettingsContents);
</script>

<div class="nav-item-row" class:has-contents={nested}>
	<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- href is typed as already resolved -->
	<a
		class="nav-item"
		class:active={active && !childActive}
		class:parent-active={childActive}
		{href}
		aria-current={active && !childActive ? 'page' : undefined}
	>
		{@render icon()}
		<span class="lbl">{label}</span>
	</a>
	{#if nested}
		<button
			type="button"
			class="nav-contents-toggle"
			aria-expanded={settingsContents.open}
			aria-controls={listId}
			aria-label={settingsContents.open ? `Hide ${label} sections` : `Show ${label} sections`}
			title={settingsContents.open ? 'Hide sections' : 'Show sections'}
			onclick={() => setSettingsContentsOpen(!settingsContents.open)}
		>
			<Icon name="chevron" size={14} />
		</button>
	{/if}
</div>
{#if nested}
	<nav
		id={listId}
		class="contents-nav nested"
		aria-label="On this page"
		hidden={!settingsContents.open}
	>
		{#each nested as item (item.id)}
			<a href="#{item.id}" aria-current={inView === item.id ? 'true' : undefined}>
				{item.label}
			</a>
		{/each}
	</nav>
{/if}
{#if subroutes}
	<div class="nav-subroutes" role="group" aria-label={label}>
		{#each subroutes as route (route.href)}
			<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- href is typed as already resolved -->
			<a
				class="nav-item nav-subitem"
				class:active={route.active}
				href={route.href}
				aria-current={route.active ? 'page' : undefined}
			>
				<span class="lbl">{route.label}</span>
			</a>
		{/each}
	</div>
{/if}
