<script lang="ts">
	import { freshNotes } from '#lib/notes-card.svelte';
	import { resolve } from '$app/paths';
	import NotesWorkspace from '#lib/components/NotesWorkspace.svelte';
	import { storyPath } from '#lib/chrome';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();
	const storyNotes = freshNotes(
		() => data.storyNotes,
		'story',
		() => data.story.id
	);
	const universeNotes = freshNotes(
		() => data.universeNotes,
		'universe',
		() => data.universe.id
	);
</script>

<svelte:head>
	<title>{data.story.title} - Notes - Codex</title>
</svelte:head>

<NotesWorkspace
	title={data.story.title}
	crumbs={storyPath(data.universe, { ...data.story, reading: data.reading })}
	notes={storyNotes.notes}
	universeNotes={universeNotes.notes}
	universeNotesPath={resolve('/universes/[id]/notes', { id: data.universe.slug })}
	notesPath={resolve('/stories/[id]/notes', { id: data.story.slug })}
	planHref={resolve('/stories/[id]/plan', { id: data.story.slug })}
	writeHref={resolve('/stories/[id]', { id: data.story.slug })}
	reviewHref={resolve('/stories/[id]/review', { id: data.story.slug })}
	storyId={data.story.id}
	selected={data.selected}
	revisionRows={data.revisionRows}
	refusedRows={data.refusedRows}
	revisionPreview={data.revisionPreview}
	{form}
/>
