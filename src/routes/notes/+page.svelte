<script lang="ts">
	import { resolve } from '$app/paths';
	import NotesWorkspace from '#lib/components/NotesWorkspace.svelte';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();
</script>

<svelte:head>
	<title>All notes - Codex</title>
</svelte:head>

<NotesWorkspace
	title="All notes"
	crumbs={[
		{ kind: 'link', label: 'Library', href: resolve('/') },
		{ kind: 'text', label: 'All notes' }
	]}
	notes={data.notes}
	notesPath={resolve('/notes')}
	selected={data.selected}
	revisionRows={data.revisionRows}
	refusedRows={data.refusedRows}
	revisionPreview={data.revisionPreview}
	{form}
/>
