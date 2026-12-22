<script lang="ts">
	import { onMount } from 'svelte';
	import Icon from './Icon.svelte';
	import type { NotSent } from '#lib/autosave';

	// Shown in an editor when its save was refused because what it edits
	// changed somewhere else since this editor loaded it. paused: the page is
	// saving and swapping the scene, so neither choice can apply yet.
	// onPutBack: the writer loaded the newer version and their own edits are
	// still held, so the banner offers to put them back instead. notSent: the
	// edits typed since the refusal (or since loading the newer version) could
	// not be sent, so the newer version was not loaded (or nothing put back).
	// partial: the scene was merged or split since this editor loaded it, so
	// its edits hold only part of it and Keep mine is not offered.
	let {
		noun = 'scene',
		onLoadNewer,
		onKeepMine,
		onPutBack,
		onDismiss,
		paused = false,
		notSent = false,
		partial = false
	}: {
		noun?: string;
		onLoadNewer?: () => void;
		onKeepMine?: () => void;
		onPutBack?: () => void;
		onDismiss?: () => void;
		paused?: boolean;
		notSent?: NotSent;
		partial?: boolean;
	} = $props();
	const again = $derived(onPutBack ? 'Put my edits back' : 'Load newer version');

	// Each choice takes this banner away, and the button with it. Focus that was
	// in the banner goes to the banner that replaces it, or to the text.
	let root = $state<HTMLElement>();
	let hadFocus = false;
	function focusOut(event: FocusEvent) {
		if (event.relatedTarget instanceof Node && root?.contains(event.relatedTarget)) return;
		// Focus leaving because the banner is being taken away keeps the mark, and
		// so does focus dropped to the page because pausing disabled the button.
		const left = event.target;
		queueMicrotask(() => {
			const active = document.activeElement;
			const dropped = !active || active === document.body;
			if (dropped && left instanceof HTMLButtonElement && left.disabled) return;
			if (root?.isConnected && !root.contains(active)) hadFocus = false;
		});
	}
	onMount(() => {
		const container = root?.parentElement;
		return () => {
			if (!hadFocus || !container) return;
			setTimeout(() => {
				const active = document.activeElement;
				if (active && active !== document.body) return;
				const next =
					container.querySelector<HTMLElement>('.revision-banner .btn-primary:not(:disabled)') ??
					container.querySelector<HTMLElement>('.revision-banner button:not(:disabled)') ??
					container.querySelector<HTMLElement>('.cm-content');
				next?.focus();
			});
		};
	});
</script>

<div
	class="revision-banner"
	role="alert"
	bind:this={root}
	onfocusin={() => (hadFocus = true)}
	onfocusout={focusOut}
>
	<div class="revision-banner-icon"><Icon name="clock" size={16} /></div>
	<div class="revision-banner-main">
		{#if onPutBack}
			<div class="revision-banner-title">Showing the newer version of this {noun}</div>
			<div class="revision-banner-sub">
				Your edits from this window are kept here until you close this message, and in History. Put
				them back to replace the newer version; it stays in History too.
			</div>
		{:else if partial}
			<div class="revision-banner-title">This {noun} was changed in another window</div>
			<div class="revision-banner-sub">
				It was merged with another {noun}, split in two, or changed many times since this window
				loaded it, so your latest edits here may hold only part of it and cannot replace it. They
				are kept as a second version you can copy from, listed under "Scenes with two versions" in
				the story and in this {noun}'s History. If you had edits kept to put back, they wait there
				too. Load the newer version to go on writing.
			</div>
		{:else}
			<div class="revision-banner-title">This {noun} was changed in another window</div>
			<div class="revision-banner-sub">
				Your latest edits here are not saved yet. Load the newer version, or keep yours. Keeping
				yours puts the newer version in History.
			</div>
		{/if}
		{#if notSent === 'offline'}
			<div class="revision-banner-sub">
				Your latest edits could not be sent. Check your connection, then select "{again}" again.
			</div>
		{:else if notSent === 'refused'}
			<div class="revision-banner-sub">
				Your latest edits could not be saved as they are, for example because a text is too long.
				Change them first, then select {onPutBack
					? '"Put my edits back"'
					: partial
						? '"Load newer version"'
						: '"Load newer version" or "Keep mine"'}
				again.
			</div>
		{:else if notSent === 'reload'}
			<div class="revision-banner-sub">
				Your latest edits were not saved yet, because Codex has been updated. Reload the page to
				keep saving; your edits are kept until then.
			</div>
		{:else if notSent === 'retry'}
			<div class="revision-banner-sub">
				Your latest edits were not saved yet. Select "{again}" again in a moment.
			</div>
		{/if}
	</div>
	{#if onPutBack}
		<div class="revision-banner-actions">
			<button class="btn btn-sm btn-secondary" type="button" disabled={paused} onclick={onDismiss}>
				Close
			</button>
			<button class="btn btn-sm btn-primary" type="button" disabled={paused} onclick={onPutBack}>
				Put my edits back
			</button>
		</div>
	{:else}
		<div class="revision-banner-actions">
			<button
				class="btn btn-sm btn-secondary"
				type="button"
				disabled={paused}
				onclick={onLoadNewer}
			>
				Load newer version
			</button>
			{#if !partial}
				<button class="btn btn-sm btn-primary" type="button" disabled={paused} onclick={onKeepMine}>
					Keep mine
				</button>
			{/if}
		</div>
	{/if}
</div>
