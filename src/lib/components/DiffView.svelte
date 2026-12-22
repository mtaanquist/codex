<script module lang="ts">
	import { diffLines, diffWordsWithSpace, type Change } from 'diff';

	// Side by side, by word, so a changed word does not mark its whole
	// paragraph; by line when two long texts differ too much to compare in time.
	// The two columns of one compare share the last answer: diffed once, and alike.
	let last: { from: string; to: string; parts: Change[] } | null = null;
	function sideParts(from: string, to: string): Change[] {
		if (last?.from !== from || last.to !== to)
			last = {
				from,
				to,
				parts: diffWordsWithSpace(from, to, { timeout: 200 }) ?? diffLines(from, to)
			};
		return last.parts;
	}
</script>

<script lang="ts">
	// Two versions of a text, line by line: what `to` added over `from` and
	// what it took out. Used wherever an older text is compared with a newer.
	// Most screen readers do not announce ins and del, so each part also says
	// what it is in hidden text. side: one column of a side-by-side compare,
	// `from` with what only it has marked, or `to` with what only it has.
	let {
		from,
		to,
		side,
		class: className = ''
	}: { from: string; to: string; side?: 'from' | 'to'; class?: string } = $props();

	const parts = $derived(
		(side ? sideParts(from, to) : diffLines(from, to)).filter((part) =>
			side === 'from' ? !part.added : side === 'to' ? !part.removed : true
		)
	);
</script>

<div class="diff-view {className}">
	{#each parts as part, index (index)}{#if side && (part.added || part.removed)}<mark
				class="diff-only"
			>
				<span class="visually-hidden">Only in this version: </span>{part.value}<span
					class="visually-hidden"
				>
					(end of that part)
				</span>
			</mark>{:else if part.added}<ins class="diff-add">
				<span class="visually-hidden">Added: </span>{part.value}<span class="visually-hidden">
					(end of added text)
				</span>
			</ins>{:else if part.removed}<del class="diff-del">
				<span class="visually-hidden">Removed: </span>{part.value}<span class="visually-hidden">
					(end of removed text)
				</span>
			</del>{:else}<span>{part.value}</span>{/if}{/each}
</div>

<style>
	.diff-view {
		white-space: pre-wrap;
		line-height: 1.7;
	}
	.diff-add {
		background: color-mix(in oklab, var(--status-final) 22%, transparent);
		text-decoration: none;
		border-radius: 3px;
	}
	/* The hidden labels are for screen readers; keep them out of copied text. */
	.diff-view :global(.visually-hidden) {
		user-select: none;
	}
	.diff-del {
		background: color-mix(in oklab, var(--danger) 18%, transparent);
		text-decoration: line-through;
		border-radius: 3px;
	}
	/* In a side-by-side column the text is neither added nor removed, only not
	   in the other: a neutral tint, and a line that shows without colour. */
	.diff-only {
		color: inherit;
		background: color-mix(in oklab, var(--accent) 14%, transparent);
		text-decoration: underline;
		text-decoration-thickness: 2px;
		text-underline-offset: 3px;
		border-radius: 3px;
	}
</style>
