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
	// hides them; the choice is shared by every settings page.
	let {
		href,
		label,
		active = false,
		contents,
		inView = null,
		icon
	}: {
		href: ResolvedPathname;
		label: string;
		active?: boolean;
		// Anchors into the open page; only used while the item is active.
		contents?: readonly { id: string; label: string }[];
		// The anchor in view, from trackSectionInView.
		inView?: string | null;
		// The item's 16px icon.
		icon: Snippet;
	} = $props();

	const listId = $derived(`nav-contents-${href.replace(/[^a-z0-9]+/gi, '-')}`);
	const nested = $derived(active && contents && contents.length > 0 ? contents : null);

	onMount(syncSettingsContents);
</script>

<div class="nav-item-row" class:has-contents={nested}>
	<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- href is typed as already resolved -->
	<a class="nav-item" class:active {href} aria-current={active ? 'page' : undefined}>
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
