<script lang="ts">
	import { onMount } from 'svelte';
	import Icon from './Icon.svelte';
	import { altLabel, modLabel } from '#lib/keys';
	import { closeNotes, notesCard, notesPlace, openNotes } from '#lib/notes-card.svelte';

	// The top bar's way into the notes card, with the number of notes made on
	// the open scene, Plan entry or chat. Grey: nothing here is unread.

	let count = $state(0);
	const spotId = $derived(notesPlace().spot?.id);
	let counted: string | undefined;
	$effect(() => {
		void notesCard.changes;
		const id = spotId;
		if (id !== counted) count = 0;
		counted = id;
		if (!id) return;
		// The last count stays when the answer does not come, for the same spot.
		let current = true;
		fetch(`/api/notes?count&spot=${id}`)
			.then((response) => (response.ok ? response.json() : null))
			.catch(() => null)
			.then((data: { count: number } | null) => {
				if (current && data) count = data.count;
			});
		return () => (current = false);
	});

	let keys = $state('Ctrl+Alt+N');
	onMount(() => (keys = `${modLabel()}+${altLabel()}+N`));
	const open = $derived(notesCard.view !== 'closed');
</script>

<!-- The press keeps focus where it was, so closing the card returns there. -->
<button
	class="icon-btn notes-btn"
	class:on={open}
	type="button"
	title="Notes ({keys})"
	aria-label={count > 0 ? `Notes, ${count} made here` : 'Notes'}
	aria-expanded={open}
	onmousedown={(event) => event.preventDefault()}
	onclick={() => (open ? void closeNotes() : openNotes())}
>
	<Icon name="note" size={16} />
	{#if count > 0}
		<span class="topbar-pop-count notes-count">{count > 99 ? '99+' : count}</span>
	{/if}
</button>

<style>
	.notes-btn {
		position: relative;
	}
	.notes-btn.on {
		background: var(--accent-soft);
		color: var(--accent-ink);
	}
	.notes-count {
		background: var(--bg-inset);
		box-shadow: 0 0 0 1px var(--border-strong);
		color: var(--text);
	}
</style>
