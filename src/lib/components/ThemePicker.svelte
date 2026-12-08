<script lang="ts">
	import { browser } from '$app/env';
	import { page } from '$app/state';
	import Icon from './Icon.svelte';
	import { dismiss } from '#lib/dismiss';
	import { menu } from '#lib/menu';
	import { THEME_CHOICES, deviceChoice, setTheme } from '#lib/theme';
	import type { ConcreteTheme, Theme } from '#lib/appearance';

	// The theme picker for bars with no account menu (guest, reader, public):
	// an icon button with a small menu of Light, Warm, Dark or System, the
	// current choice checked. A signed-in viewer's choice is saved to their
	// account; a signed-out one keeps it on this device. Signed in, the
	// writing screens set the theme under Account > Appearance instead.

	type Saved = {
		theme: Theme;
		accent: string;
		systemLightTheme: ConcreteTheme;
		systemDarkTheme: ConcreteTheme;
	};
	const saved = $derived((page.data.appearance ?? null) as Saved | null);

	let deviceTheme = $state<Theme>(browser ? deviceChoice() : 'system');
	// The choice just made, shown until the account save comes back.
	let picked = $state<Theme | null>(null);
	const current = $derived(picked ?? (saved ? saved.theme : deviceTheme));

	// The palette on screen, for the bar button's icon. It changes under us too
	// (the system flips while following it, the layout re-applies the account).
	let shown = $state('dark');
	$effect(() => {
		const root = document.documentElement;
		const read = () => (shown = root.dataset.theme ?? 'dark');
		read();
		const watcher = new MutationObserver(read);
		watcher.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
		return () => watcher.disconnect();
	});

	let latestPick = 0;
	async function choose(choice: Theme) {
		const mine = ++latestPick;
		picked = choice;
		if (!saved) deviceTheme = choice;
		try {
			await setTheme(choice, saved);
		} catch {
			/* offline: the page data stays as it was, and so does the choice shown */
		} finally {
			if (mine === latestPick) picked = null;
		}
	}

	let open = $state(false);
	let trigger = $state<HTMLButtonElement>();
	const close = () => (open = false);
	const currentLabel = $derived(THEME_CHOICES.find((c) => c.id === current)?.label ?? 'System');
</script>

<div class="theme-pick" use:dismiss={{ enabled: open, close, refocus: () => trigger?.focus() }}>
	<button
		bind:this={trigger}
		class="icon-btn"
		type="button"
		title="Theme: {currentLabel}"
		aria-label="Theme: {currentLabel}"
		aria-haspopup="menu"
		aria-expanded={open}
		onclick={() => (open = !open)}
	>
		<Icon name={shown === 'light' ? 'sun' : shown === 'warm' ? 'sunset' : 'moon'} />
	</button>
	{#if open}
		<div
			class="popover theme-pop"
			role="menu"
			aria-label="Theme"
			use:menu={{ close, refocus: () => trigger?.focus() }}
		>
			{#each THEME_CHOICES as choice (choice.id)}
				<button
					class="menu-item"
					type="button"
					role="menuitemradio"
					aria-checked={current === choice.id}
					onclick={() => {
						void choose(choice.id);
						close();
						trigger?.focus();
					}}
				>
					<span class="theme-check">
						{#if current === choice.id}<Icon name="check" size={14} />{/if}
					</span>
					{choice.label}
				</button>
			{/each}
		</div>
	{/if}
</div>

<style>
	/* Skin from the shared .popover / .menu-item (menus.css); only the
	   positioning and the check column stay here. */
	.theme-pick {
		position: relative;
		display: inline-flex;
	}
	.theme-pop {
		position: absolute;
		top: calc(100% + 6px);
		right: 0;
		z-index: 40;
		min-width: 150px;
	}
	.theme-check {
		display: inline-flex;
		width: 16px;
	}
</style>
