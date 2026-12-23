<script lang="ts">
	import type { DetailsForm } from '#lib/details-form.svelte';

	// Shown in a details form while a text field was changed both here and in
	// another window: the other text, and the choice between the two.
	let { details, labels }: { details: DetailsForm; labels: Record<string, string> } = $props();
	const uid = $props.id();
</script>

{#if details.conflicts.length > 0}
	<div class="details-conflict" role="group" aria-label="Changed in another window">
		{#each details.conflicts as conflict (conflict.name)}
			<div class="field">
				<label for="{uid}-{conflict.name}">{labels[conflict.name]}, from the other window</label>
				<textarea id="{uid}-{conflict.name}" class="input" rows="4" readonly
					>{conflict.stored}</textarea
				>
			</div>
		{/each}
		<div class="settings-actions">
			<button
				class="btn btn-ghost"
				type="button"
				onclick={(event) => details.useOther(event.currentTarget.form!)}
			>
				Use the other version
			</button>
			<button
				class="btn btn-primary"
				type="button"
				onclick={(event) => details.keepMine(event.currentTarget.form!)}
			>
				Keep what I wrote here
			</button>
		</div>
	</div>
{/if}
