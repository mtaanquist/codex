<script lang="ts">
	import PaneResizer from '#lib/components/PaneResizer.svelte';
	import type { ResolvedPathname } from '$app/types';
	import { withQuery } from '#lib/href';
	import { RIGHT_PANE_LABEL } from '#lib/chrome';
	import { confirmSubmit } from '#lib/confirm.svelte';
	import type { ComponentProps } from 'svelte';
	import NotesSidebar from './NotesSidebar.svelte';
	import NoteEditor from './NoteEditor.svelte';
	import PanelStrip from './PanelStrip.svelte';
	import RevisionHistory from './RevisionHistory.svelte';
	import RevisionPreview from './RevisionPreview.svelte';
	import AppBar from './AppBar.svelte';
	import Icon from './Icon.svelte';
	import type { NoteSession } from '#lib/note-session.svelte';
	import { visiblePanels } from '#lib/panels';
	import type { Crumb } from '#lib/chrome';

	type SidebarProps = ComponentProps<typeof NotesSidebar>;

	// The Notes view, shared by the story, universe and all-notes scopes. The pages load
	// the notes and pass in the scope's crumbs and mode-strip links.
	let {
		title,
		crumbs,
		notes,
		universeNotes,
		universeNotesPath,
		notesPath,
		planHref,
		writeHref,
		reviewHref,
		modeNote,
		storyId,
		selected,
		revisionRows,
		refusedRows,
		revisionPreview,
		form
	}: {
		// The story or universe name, for the page heading.
		title: string;
		crumbs: Crumb[];
		notes: SidebarProps['notes'];
		universeNotes?: SidebarProps['universeNotes'];
		universeNotesPath?: ResolvedPathname;
		notesPath: ResolvedPathname;
		planHref?: ResolvedPathname;
		writeHref?: ResolvedPathname;
		reviewHref?: ResolvedPathname;
		modeNote?: string;
		// Story scope: the story whose running Assistant jobs show under the strip.
		storyId?: string;
		selected: (ComponentProps<typeof NoteEditor>['note'] & { pinned: boolean }) | null;
		revisionRows: ComponentProps<typeof RevisionHistory>['revisions'];
		refusedRows: ComponentProps<typeof RevisionHistory>['refused'];
		revisionPreview: ComponentProps<typeof RevisionPreview>['revision'] | null;
		form: SidebarProps['form'];
	} = $props();

	let editor = $state<NoteEditor>();
	const selectedId = $derived(selected?.id);
	// Read from the note itself: a revision takes the editor's place while the
	// note can still be saving.
	let opened = $state.raw<NoteSession>();
	const saveStatus = $derived(opened && opened.id === selectedId ? opened.status : 'idle');

	const itemHref = $derived(selected ? withQuery(notesPath, { note: selected.id }) : notesPath);
	const currentBody = $derived(selected?.bodyMd ?? '');

	// A note mentions nothing, has no comments and no notes of its own, so
	// History is the only panel with a subject here: the pane wears a title
	// rather than a one-segment strip, and closes when no note is open.
	const panels = $derived(visiblePanels({ history: Boolean(selected) }));
</script>

<div class="app">
	<AppBar {crumbs} {saveStatus} helpTopic="planning" helpLabel="notes" />
	<div class="body" class:no-right={panels.length === 0}>
		<NotesSidebar
			{notes}
			{universeNotes}
			{universeNotesPath}
			{selectedId}
			{notesPath}
			{planHref}
			{writeHref}
			{reviewHref}
			{modeNote}
			{storyId}
			{form}
		/>
		<main id="main" class="pane center">
			<h1 class="visually-hidden">{title} - Notes</h1>
			{#if revisionPreview && selected}
				<div class="detail">
					<RevisionPreview
						revision={revisionPreview}
						{currentBody}
						entityType="note"
						entityId={selected.id}
						exitHref={itemHref}
					/>
				</div>
			{:else if selected}
				{#key selected.id}
					<div class="note-toolbar">
						<form method="POST" action="?/setPinned">
							<input type="hidden" name="noteId" value={selected.id} />
							<input type="hidden" name="pinned" value={selected.pinned ? 'false' : 'true'} />
							<button class="note-tool" type="submit">
								<Icon name="pin" size={13} />
								{selected.pinned ? 'Unpin' : 'Pin'}
							</button>
						</form>
						<form
							method="POST"
							action="?/deleteNote"
							onsubmit={confirmSubmit({
								title: 'Delete this note?',
								body: 'This cannot be undone.',
								confirmLabel: 'Delete note',
								danger: true
							})}
						>
							<input type="hidden" name="noteId" value={selected.id} />
							<button class="note-tool danger" type="submit">
								<Icon name="trash" size={13} /> Delete
							</button>
						</form>
					</div>
					<NoteEditor
						bind:this={editor}
						note={selected}
						onOpened={(session) => (opened = session)}
					/>
				{/key}
			{:else}
				<div class="empty-state">
					<p class="empty-state-text">Select a note, or make a new one in the sidebar.</p>
				</div>
			{/if}
		</main>
		{#if selected}
			{@const openNote = selected}
			<aside class="pane right" aria-label={RIGHT_PANE_LABEL}>
				<PaneResizer side="right" />
				<PanelStrip {panels} active="history" onSelect={() => {}} sub="this note">
					{#snippet panel()}
						<RevisionHistory
							entityType="note"
							entityId={openNote.id}
							revisions={revisionRows}
							refused={refusedRows}
							previewId={revisionPreview?.id}
							{editor}
							previewHref={(revisionId) => withQuery(itemHref, { revision: revisionId })}
						/>
					{/snippet}
				</PanelStrip>
			</aside>
		{/if}
	</div>
</div>

<style>
	.note-toolbar {
		display: flex;
		gap: 8px;
		justify-content: flex-end;
		margin-bottom: 6px;
	}
	.note-tool {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		border: 1px solid var(--border);
		border-radius: var(--radius-sm, 6px);
		background: none;
		color: var(--text-muted);
		font-size: 12.5px;
		padding: 5px 10px;
		cursor: pointer;
	}
	.note-tool:hover {
		color: var(--text);
		border-color: var(--accent-line);
	}
	.note-tool.danger:hover {
		color: var(--danger-ink);
		border-color: var(--danger);
	}
</style>
