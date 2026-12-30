<script lang="ts">
	// What a suggestion would do to an entry: the words it replaces, if any,
	// beside the new ones, and where they were seen.
	let { change }: { change: { value: string; replaces: string | null; seenIn: string | null } } =
		$props();
</script>

{#if change.replaces !== null}
	<div class="keep-lines">Now: <del>{change.replaces}</del></div>
	<div class="keep-lines">Suggested: <ins>{change.value}</ins></div>
{:else}
	<div class="keep-lines">{change.value}</div>
{/if}
{#if change.seenIn}
	<div class="seen">Seen in: {change.seenIn}</div>
{/if}

<style>
	.keep-lines {
		white-space: pre-line;
		overflow-wrap: anywhere;
	}
	ins {
		text-decoration: none;
	}
	.seen {
		font-size: 12.5px;
		color: var(--text-faint);
	}
</style>
