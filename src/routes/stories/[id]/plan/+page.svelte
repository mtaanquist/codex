<script lang="ts">
	import PaneResizer from '#lib/components/PaneResizer.svelte';
	import { withQuery } from '#lib/href';
	import { refreshAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import EntityEditor from '#lib/components/EntityEditor.svelte';
	import SceneBoard from '#lib/components/SceneBoard.svelte';
	import PlanSidebar from '#lib/components/PlanSidebar.svelte';
	import PanelStrip from '#lib/components/PanelStrip.svelte';
	import { activePanel, visiblePanels, type PanelId } from '#lib/panels';
	import { patch } from '#lib/api';
	import RevisionHistory from '#lib/components/RevisionHistory.svelte';
	import RevisionPreview from '#lib/components/RevisionPreview.svelte';
	import AssistantPanel from '#lib/components/AssistantPanel.svelte';
	import NoteListCard from '#lib/components/NoteListCard.svelte';
	import type { SaveStatus } from '#lib/components/SceneEditor.svelte';
	import AppBar from '#lib/components/AppBar.svelte';
	import { storyPath, RIGHT_PANE_LABEL } from '#lib/chrome';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	let saveStatus = $state<SaveStatus>('idle');
	const selectedId = $derived(data.selected?.id);
	$effect(() => {
		void selectedId;
		saveStatus = 'idle';
	});

	const planPath = $derived(resolve('/stories/[id]/plan', { id: data.story.slug }));

	// Grounded starter prompts for the Assistant tab, drawn from the story's cast.
	const assistantSuggestions = $derived.by(() => {
		const characters = data.characters.map((c) => c.name);
		const title = data.story.title || 'this story';
		const prompts: string[] = [];
		if (characters[0]) prompts.push(`What's at stake for ${characters[0]} in ${title}?`);
		prompts.push('What should I plan for next in this story?');
		if (characters[1]) prompts.push(`Is ${characters[1]}'s arc consistent so far?`);
		else prompts.push('Catch me up on the story so far.');
		return prompts;
	});

	// The right pane's panels. Reference and History are about the open entry;
	// the Assistant and Notes are about the story, so they stay on the board.
	// Notes lists the story's notes and the universe's own, in separate cards.
	const panels = $derived(
		visiblePanels({
			reference: Boolean(data.selected),
			assistant: data.assistant.tabEnabled,
			history: Boolean(data.selected),
			notes: data.storyNotes.length + data.universeNotes.length
		})
	);
	const storyNotesPath = $derived(resolve('/stories/[id]/notes', { id: data.story.slug }));
	const universeNotesPath = $derived(resolve('/universes/[id]/notes', { id: data.universe.slug }));
	let chosenPanel = $state<PanelId | null>('reference');
	const rightTab = $derived(activePanel(panels, chosenPanel));
	const itemHref = $derived(
		data.selected ? withQuery(planPath, { entity: data.selected.id }) : planPath
	);
	const currentBody = $derived(data.selected?.bodyMd ?? '');
</script>

<svelte:head>
	<title>{data.story.title} - Plan - Codex</title>
</svelte:head>

<div class="app">
	<AppBar
		crumbs={storyPath(data.universe, { ...data.story, reading: data.reading })}
		{saveStatus}
		helpTopic="planning"
		helpLabel="the planning view"
	/>
	<div class="body" class:no-right={panels.length === 0}>
		<PlanSidebar
			categoriesHref={resolve('/universes/[id]/[[section]]', {
				id: data.universe.slug,
				section: 'categories'
			})}
			characters={data.characters}
			places={data.places}
			categories={data.categories}
			lore={data.lore}
			{selectedId}
			{planPath}
			writeHref={resolve('/stories/[id]', { id: data.story.slug })}
			reviewHref={resolve('/stories/[id]/review', { id: data.story.slug })}
			storyId={data.story.id}
			boardHref={planPath}
			boardActive={!data.selected}
			suggestions={{
				href: resolve('/universes/[id]/[[section]]', {
					id: data.universe.slug,
					section: 'suggestions'
				}),
				count: data.waiting
			}}
			{form}
			availableCharacters={data.availableCharacters}
			availablePlaces={data.availablePlaces}
		/>
		<main id="main" class="pane center">
			<h1 class="visually-hidden">{data.story.title} - Plan</h1>
			{#if data.revisionPreview && data.revisionTarget}
				<div class="detail">
					<RevisionPreview
						revision={data.revisionPreview}
						{currentBody}
						entityType={data.revisionTarget.type}
						entityId={data.revisionTarget.id}
						exitHref={itemHref}
					/>
				</div>
			{:else if data.selected}
				{#key data.selected.id}
					<EntityEditor
						kind={data.selectedKind}
						entity={data.selected}
						categories={data.categories}
						assetsConfigured={data.assetsConfigured}
						gallery={data.gallery}
						relationTypes={data.relationTypes}
						relationships={data.relationships}
						targets={{
							character: data.universeCharacters,
							place: data.universePlaces,
							lore_entry: data.lore
						}}
						storyId={data.story.id}
						storyNotesMd={data.storyNotesMd}
						membership={data.membership}
						entityHref={(id) => withQuery(planPath, { entity: id })}
						universeRef={data.universe.slug}
						assistantEnabled={data.assistantEnabled}
						assistantSuggestions={data.assistantSuggestions}
						arc={data.arc}
						onStatus={(status) => (saveStatus = status)}
					/>
				{/key}
			{:else if data.scenes.length > 0}
				<!-- With nothing selected, the centre is the scene board. -->
				<SceneBoard
					scenes={data.scenes}
					chapters={data.chapters}
					todoCounts={data.todoCounts}
					sceneHref={(sceneId) =>
						withQuery(resolve('/stories/[id]', { id: data.story.slug }), { scene: sceneId })}
					onMove={async (sceneId, status) => {
						const result = await patch(
							`/api/scenes/${sceneId}`,
							{ status },
							'Could not move the scene. Try again.'
						);
						await refreshAll();
						return result.ok ? null : result.message;
					}}
				/>
			{:else if data.characters.length === 0 && data.places.length === 0}
				<div class="empty-state">
					<p class="empty-state-text">
						Nothing here yet. Add a character or a place in the sidebar.
					</p>
				</div>
			{:else}
				<div class="empty-state">
					<p class="empty-state-text">Select a character or place in the sidebar.</p>
				</div>
			{/if}
		</main>
		{#if rightTab}
			<aside class="pane right" aria-label={RIGHT_PANE_LABEL}>
				<PaneResizer side="right" />
				<PanelStrip
					{panels}
					active={rightTab}
					onSelect={(id) => (chosenPanel = id)}
					label={data.selected ? 'Panels about this entry' : 'Panels about this story'}
					sub={data.selected ? undefined : 'this story'}
				>
					{#snippet panel(id)}
						{#if id === 'assistant'}
							<!-- Remount on a new scope: the panel seeds its chats once. -->
							{#key data.story.id}
								<AssistantPanel
									scope={{ storyId: data.story.id, storyTitle: data.story.title }}
									name={data.assistant.name}
									muted={data.assistant.muted}
									suggestions={assistantSuggestions}
									chat={data.assistantChat}
									reviewHref={resolve('/stories/[id]/review', { id: data.story.slug })}
								/>
							{/key}
						{:else if id === 'history'}
							{#if data.revisionTarget}
								<RevisionHistory
									entityType={data.revisionTarget.type}
									entityId={data.revisionTarget.id}
									revisions={data.revisionRows}
									refused={data.refusedRows}
									previewId={data.revisionPreview?.id}
									previewHref={(revisionId) => withQuery(itemHref, { revision: revisionId })}
								/>
							{:else}
								<div class="right-scroll">
									<div class="empty-state tight">
										<p class="empty-state-text">No versions of this entry yet.</p>
									</div>
								</div>
							{/if}
						{:else if id === 'notes'}
							<div class="right-scroll">
								<NoteListCard
									heading="In this story"
									notes={data.storyNotes}
									notesPath={storyNotesPath}
									emptyText="No notes in this story yet. Select New note to add one."
								/>
								<NoteListCard
									heading="In this universe"
									notes={data.universeNotes}
									notesPath={universeNotesPath}
									emptyText="No notes for the whole universe yet. Select New note to add one."
								/>
							</div>
						{:else}
							<div class="right-scroll">
								{#if data.selected && data.relationships.length > 0}
									<div class="r-card">
										<h5>Relationships</h5>
										{#each data.relationships as relationship (relationship.id)}
											<a
												class="r-line"
												href={withQuery(planPath, { entity: relationship.otherId })}
											>
												<span class="r-line-left">
													<span class="rel-label">{relationship.label}</span>
													<span class="r-line-name">{relationship.otherName}</span>
												</span>
											</a>
										{/each}
									</div>
								{/if}
								{#if data.selected && data.appearsIn.length > 0}
									{@const scenesSeen = [
										...new Map(data.appearsIn.map((m) => [m.sceneId, m])).values()
									]}
									<div class="r-card">
										<h5>Appears in</h5>
										{#each scenesSeen as sceneRef (sceneRef.sceneId)}
											{@const mentions = data.appearsIn.filter(
												(m) => m.sceneId === sceneRef.sceneId
											)}
											<a
												class="r-line"
												href={withQuery(resolve('/stories/[id]', { id: data.story.slug }), {
													scene: sceneRef.sceneId
												})}
											>
												<span class="r-line-left">
													<span class="r-line-name">{sceneRef.sceneTitle ?? 'Untitled scene'}</span>
												</span>
												<span class="r-count">{mentions.length}</span>
											</a>
											{#each mentions as mention, mi (mi)}
												<div class="snippet">{mention.snippet}</div>
											{/each}
										{/each}
									</div>
								{:else if data.selected}
									<div class="empty-state tight">
										<p class="empty-state-text">
											No mentions in this story yet. Mentions appear shortly after the prose is
											saved.
										</p>
									</div>
								{/if}
								{#if data.selected}
									<div class="r-card mentions-card">
										<span>All mentions</span>
										<span class="r-count">{data.mentionTotal}</span>
									</div>
								{/if}
							</div>
						{/if}
					{/snippet}
				</PanelStrip>
			</aside>
		{/if}
	</div>
</div>

<style>
	.r-line {
		text-decoration: none;
	}
	.rel-label {
		color: var(--text-muted);
		font-size: 12px;
		margin-right: 6px;
	}
	.snippet {
		color: var(--text-muted);
		font-size: 12px;
		line-height: 1.5;
		padding: 2px 0 6px;
		border-bottom: 1px dashed var(--border);
	}
	.mentions-card {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}
	.mentions-card span:first-child {
		font-size: 13.5px;
		font-weight: 600;
	}
</style>
