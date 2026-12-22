<script module lang="ts">
	import { diffLines, diffWordsWithSpace, type Change } from 'diff';

	// Too different to compare in time: each text whole, as only in its version.
	const whole = (from: string, to: string): Change[] => [
		{ value: from, removed: true, added: false, count: 1 },
		{ value: to, added: true, removed: false, count: 1 }
	];
	const byLine = (from: string, to: string) =>
		diffLines(from, to, { timeout: 200 }) ?? whole(from, to);

	// Side by side, by word, so a changed word does not mark its whole
	// paragraph; by line when two long texts differ too much to compare in time.
	// The two columns of one compare share the last answer: diffed once, and alike.
	let last: { from: string; to: string; parts: Change[] } | null = null;
	function sideParts(from: string, to: string): Change[] {
		if (last?.from !== from || last.to !== to)
			last = {
				from,
				to,
				parts: diffWordsWithSpace(from, to, { timeout: 200 }) ?? byLine(from, to)
			};
		return last.parts;
	}

	// One column's parts, with changed words split only by a space joined into
	// one marked part, so a screen reader announces a changed phrase once.
	function columnParts(parts: Change[], side: 'from' | 'to'): Change[] {
		const mine = parts.filter((part) => (side === 'from' ? !part.added : !part.removed));
		const marked = (part?: Change) => !!part && (part.added || part.removed);
		const joined: Change[] = [];
		for (let i = 0; i < mine.length; i++) {
			const part = mine[i];
			const prev = joined.at(-1);
			const bridge = !marked(part) && /^[ \t]+$/.test(part.value) && marked(mine[i + 1]);
			if (prev && marked(prev) && (marked(part) || bridge))
				joined[joined.length - 1] = { ...prev, value: prev.value + part.value };
			else joined.push(part);
		}
		return joined;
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

	const parts = $derived(side ? columnParts(sideParts(from, to), side) : byLine(from, to));
	const marked = $derived(parts.filter((part) => part.added || part.removed).length);
</script>

<div class="diff-view {className}">
	{#if side}<span class="visually-hidden">
			{marked === 0
				? 'Nothing here differs from the other version.'
				: `${marked} ${marked === 1 ? 'part differs' : 'parts differ'} from the other version, each marked "only here".`}
		</span>{/if}{#each parts as part, index (index)}{#if side && (part.added || part.removed)}<mark
				class="diff-only"
			>
				<span class="visually-hidden">Only here: </span>{part.value}<span class="visually-hidden">
					(end)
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
