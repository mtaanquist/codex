<script lang="ts">
	import FormStatus from '#lib/components/FormStatus.svelte';
	import { estimatePhrase } from '#lib/search-index';
	import type { SearchIndexFlow } from '#lib/search-index.svelte';

	// The question before a large index (the estimate, with Index and Cancel)
	// and the last refusal, for one universe. Renders nothing otherwise.
	let { flow, universeId }: { flow: SearchIndexFlow; universeId: string } = $props();
</script>

{#if flow.ask?.index.universeId === universeId}
	<p class="field-hint">
		Indexing sends {estimatePhrase(flow.ask.estimate)} to your embeddings model.
	</p>
	<div class="settings-actions">
		<button
			type="button"
			class="btn btn-primary btn-sm"
			onclick={() => flow.ask && flow.runIndex(flow.ask.index, flow.ask.estimate)}
		>
			Index
		</button>
		<button type="button" class="btn btn-secondary btn-sm" onclick={() => (flow.ask = null)}>
			Cancel
		</button>
	</div>
{/if}
{#if flow.note?.universeId === universeId}
	<FormStatus error={flow.note.text} />
{/if}
