<script lang="ts">
	import { onMount } from 'svelte';
	import { resolve } from '$app/paths';
	import { renderMarkdown } from '#lib/markdown';
	import { appleShortcutLabels, modLabel } from '#lib/keys';
	import DocsShell from '#lib/components/DocsShell.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	// The articles write shortcuts with the PC labels; an Apple reader sees
	// Cmd and Option instead. The server cannot know the platform, so SSR
	// serves the written form and the swap lands on mount.
	let apple = $state(false);
	onMount(() => (apple = modLabel() === 'Cmd'));
	const body = $derived(apple ? appleShortcutLabels(data.article.body) : data.article.body);

	// The next article in the registry order, so reading straight through works.
	const next = $derived.by(() => {
		const at = data.topics.findIndex((topic) => topic.slug === data.article.slug);
		return at >= 0 ? data.topics[at + 1] : undefined;
	});
</script>

<svelte:head>
	<title>{data.article.title} - Help - Codex</title>
</svelte:head>

<DocsShell topics={data.topics} active={data.article}>
	<div class="kicker">Help</div>
	<!-- Trusted, committed markdown; renderMarkdown also escapes raw HTML. -->
	<!-- eslint-disable-next-line svelte/no-at-html-tags -->
	<article class="prose">{@html renderMarkdown(body)}</article>

	{#if next}
		<nav class="more">
			<a class="btn btn-secondary" href={resolve('/docs/[topic]', { topic: next.slug })}>
				Next: {next.title}
			</a>
		</nav>
	{/if}
</DocsShell>

<style>
	.kicker {
		font-size: var(--text-micro);
		letter-spacing: 0.09em;
		text-transform: uppercase;
		color: var(--text-faint);
		margin-bottom: 6px;
	}
	.prose {
		font-family: var(--font-serif);
		line-height: 1.7;
	}
	.prose :global(h1) {
		font-size: 1.7rem;
		margin: 0.5rem 0 1rem;
	}
	.prose :global(h2) {
		font-size: 1.2rem;
		margin: 1.75rem 0 0.5rem;
	}
	.prose :global(h3) {
		font-size: 1.05rem;
		margin: 1.25rem 0 0.4rem;
	}
	.prose :global(a) {
		color: var(--accent-ink);
	}
	.prose :global(p),
	.prose :global(li) {
		color: var(--text);
	}
	.prose :global(ul),
	.prose :global(ol) {
		padding-left: 1.4rem;
	}
	.prose :global(li) {
		margin: 0.3rem 0;
	}
	.prose :global(strong) {
		font-weight: 600;
	}
	.prose :global(code) {
		font-family: var(--font-mono);
		font-size: 0.9em;
		background: var(--bg-inset);
		padding: 0.1em 0.35em;
		border-radius: var(--radius-sm);
	}
	.prose :global(table) {
		border-collapse: collapse;
		margin: 1rem 0;
	}
	.prose :global(th),
	.prose :global(td) {
		padding: 0.4rem 0.75rem 0.4rem 0;
		border-bottom: 1px solid var(--border);
		text-align: left;
		vertical-align: top;
	}
	.more {
		margin-top: var(--space-10);
		padding-top: var(--space-5);
		border-top: 1px solid var(--border);
	}
</style>
