<script lang="ts">
	import type { ComponentProps, Snippet } from 'svelte';
	import type { ResolvedPathname } from '$app/types';
	import { withQuery } from '#lib/href';
	import { activePanel, type Panel, type PanelId } from '#lib/panels';
	import { RIGHT_PANE_LABEL } from '#lib/chrome';
	import PaneResizer from './PaneResizer.svelte';
	import PanelStrip from './PanelStrip.svelte';
	import RevisionHistory from './RevisionHistory.svelte';

	type History = ComponentProps<typeof RevisionHistory>;

	// The Plan page's right pane, for a story and for a universe. Reference and
	// History are about the open entry; the Assistant and Notes are about the
	// story or universe, which each page renders itself.
	let {
		panels,
		about,
		selected,
		planPath,
		itemHref,
		revisionTarget,
		revisionRows,
		refusedRows,
		previewId,
		editor,
		relationships,
		mentionTotal,
		assistant,
		notes,
		appearsIn
	}: {
		panels: Panel[];
		// What the board is about: "story" or "universe".
		about: string;
		selected: boolean;
		planPath: ResolvedPathname;
		// The open entry's page, which a History preview link adds to.
		itemHref: ResolvedPathname;
		revisionTarget: { type: string; id: string } | null;
		revisionRows: History['revisions'];
		refusedRows: History['refused'];
		previewId: string | undefined;
		editor: History['editor'];
		relationships: { id: string; label: string; otherId: string; otherName: string }[];
		mentionTotal: number;
		assistant: Snippet;
		notes: Snippet;
		// The Reference panel's mentions of the open entry, or its empty state.
		appearsIn: Snippet;
	} = $props();

	let chosenPanel = $state<PanelId | null>('reference');
	const rightTab = $derived(activePanel(panels, chosenPanel));
</script>

{#if rightTab}
	<aside class="pane right" aria-label={RIGHT_PANE_LABEL}>
		<PaneResizer side="right" />
		<PanelStrip
			{panels}
			active={rightTab}
			onSelect={(id) => (chosenPanel = id)}
			label={selected ? 'Panels about this entry' : `Panels about this ${about}`}
			sub={selected ? undefined : `this ${about}`}
		>
			{#snippet panel(id)}
				{#if id === 'assistant'}
					{@render assistant()}
				{:else if id === 'history'}
					{#if revisionTarget}
						<RevisionHistory
							entityType={revisionTarget.type}
							entityId={revisionTarget.id}
							revisions={revisionRows}
							refused={refusedRows}
							{previewId}
							{editor}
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
						{@render notes()}
					</div>
				{:else}
					<div class="right-scroll">
						{#if selected && relationships.length > 0}
							<div class="r-card">
								<h5>Relationships</h5>
								{#each relationships as relationship (relationship.id)}
									<a class="r-line" href={withQuery(planPath, { entity: relationship.otherId })}>
										<span class="r-line-left">
											<span class="rel-label">{relationship.label}</span>
											<span class="r-line-name">{relationship.otherName}</span>
										</span>
									</a>
								{/each}
							</div>
						{/if}
						{@render appearsIn()}
						{#if selected}
							<div class="r-card mentions-card">
								<span>All mentions</span>
								<span class="r-count">{mentionTotal}</span>
							</div>
						{/if}
					</div>
				{/if}
			{/snippet}
		</PanelStrip>
	</aside>
{/if}

<style>
	.rel-label {
		color: var(--text-muted);
		font-size: 12px;
		margin-right: 6px;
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
