<script lang="ts">
	import { page } from '$app/state';
	import Icon from './Icon.svelte';
	import type { NoteListItem } from '#lib/wire-types';
	import { noteName, notePreview, originLabel } from '#lib/note-name';
	import { relativeShort } from '#lib/format';
	import { now } from '#lib/now.svelte';

	// One note in a list: its name, first words, and where it was made. The
	// caller wraps it in the link or option that opens it.
	let {
		note,
		origin = true,
		belongs = false
	}: {
		note: Omit<NoteListItem, 'updatedAt'> & { updatedAt: Date | string };
		// Off under a heading that names where the notes were made.
		origin?: boolean;
		// Also names the story or universe, in a list that mixes them.
		belongs?: boolean;
	} = $props();

	const owner = $derived(belongs ? (note.storyTitle ?? note.universeName) : null);

	const preview = $derived(notePreview(note));
	const icon = $derived(
		note.origin?.kind === 'scene'
			? 'scene'
			: note.origin?.kind === 'chat'
				? 'sparkles'
				: note.origin?.kind === 'character'
					? 'user'
					: 'book'
	);
</script>

<span class="note-line">
	<span class="nl-top">
		{#if note.pinned}<Icon name="pin" size={12} /><span class="visually-hidden">Pinned</span>{/if}
		<span class="nl-name">{noteName(note)}</span>
		<span class="nl-age">{relativeShort(note.updatedAt, page.data.timeZone, now())}</span>
	</span>
	{#if preview}<span class="nl-preview">{preview}</span>{/if}
	{#if note.origin && origin}
		<span class="nl-origin">
			<Icon name={icon} size={12} />
			<span class="visually-hidden">Made on</span>
			<span class="nl-origin-name">{originLabel(note.origin)}</span>
		</span>
	{/if}
	{#if owner}<span class="nl-preview">In {owner}</span>{/if}
</span>

<style>
	.note-line {
		display: grid;
		gap: 2px;
		flex: 1;
		min-width: 0;
		font-size: 13.5px;
		text-align: left;
	}
	.nl-top,
	.nl-origin {
		display: flex;
		align-items: center;
		gap: 5px;
		min-width: 0;
	}
	.nl-name {
		flex: 1;
		font-weight: 550;
		color: var(--text);
	}
	.nl-name,
	.nl-preview,
	.nl-origin-name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.nl-age {
		font-size: 11.5px;
		color: var(--text-muted);
	}
	.nl-preview {
		font-size: 12.5px;
		color: var(--text-muted);
	}
	.nl-origin {
		font-size: 12px;
		color: var(--text-muted);
	}
	.note-line :global(svg) {
		flex: none;
		color: var(--text-faint);
	}
</style>
