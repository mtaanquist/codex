<script lang="ts">
	import type { ResolvedPathname } from '$app/types';
	import { withQuery } from '#lib/href';
	import NoteLine from './NoteLine.svelte';
	import type { NoteListItem } from '#lib/wire-types';
	import { openNote, openNoteOnClick } from '#lib/notes-card.svelte';

	// One scope's notes in the Notes panel (a story's, or a universe's own),
	// with that scope's New note and All notes, so a note's scope is the card
	// it sits in.
	let {
		heading,
		notes,
		notesPath,
		forUniverse = false,
		emptyText
	}: {
		heading: string;
		notes: NoteListItem[];
		// The scope's Notes page; its createNote action makes the new note.
		notesPath: ResolvedPathname;
		// A new note from here belongs to the universe, not the open story.
		forUniverse?: boolean;
		emptyText: string;
	} = $props();

	const headingId = $props.id();
	// The panel can hold two cards, so each button names its scope ("In this
	// story" becomes "New note in this story").
	const scope = $derived(heading.charAt(0).toLowerCase() + heading.slice(1));
</script>

<section class="r-card" aria-labelledby={headingId}>
	<h5 id={headingId}>{heading}</h5>
	{#each notes as note (note.id)}
		<a
			class="r-line"
			href={withQuery(notesPath, { note: note.id })}
			onclick={(event) => openNoteOnClick(event, note.id)}
		>
			<NoteLine {note} />
		</a>
	{:else}
		<div class="empty-state tight">
			<p class="empty-state-text">{emptyText}</p>
		</div>
	{/each}
	<div class="note-list-actions">
		<form
			method="POST"
			action="{notesPath}?/createNote"
			onsubmit={(event) => {
				event.preventDefault();
				openNote('new', { forUniverse });
			}}
		>
			<button class="btn btn-sm btn-secondary" type="submit" aria-label="New note {scope}">
				New note
			</button>
		</form>
		<a class="btn btn-sm btn-ghost" href={notesPath} aria-label="All notes {scope}">All notes</a>
	</div>
</section>

<style>
	.r-line {
		text-decoration: none;
	}
	.note-list-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-2);
		margin-top: var(--space-3);
	}
	.note-list-actions form {
		display: contents;
	}
</style>
