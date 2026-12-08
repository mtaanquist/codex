<script lang="ts">
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { renderPublicMarkdownWithoutImages } from '#lib/markdown';
	import AppBar from '#lib/components/AppBar.svelte';
	import ReaderFooter from '#lib/components/ReaderFooter.svelte';
	import ShelfGrid from '#lib/components/ShelfGrid.svelte';
	import { pageCrumb } from '#lib/chrome';
	import { formatNumber } from '#lib/format';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const shelfHref = $derived(resolve('/@[handle]', { handle: data.handle }));
	const canonical = $derived(
		page.url.origin +
			resolve('/@[handle]/series/[series=uuid]', { handle: data.handle, series: data.id })
	);
	// Same rule as the shelf: any adult book on the page de-indexes it.
	const hasAdult = $derived(data.books.some((book) => book.isAdult));
</script>

<svelte:head>
	<title>{data.title} - by {data.author}</title>
	<link rel="canonical" href={canonical} />
	{#if hasAdult}
		<meta name="robots" content="noindex" />
	{/if}
</svelte:head>

<div class="reader-shell">
	<AppBar
		shell="reader"
		crumbs={[{ kind: 'link', label: data.author, href: shelfHref }, pageCrumb(data.title)]}
		pathLabel="What you are reading"
		helpTopic="publishing"
		helpLabel="reading pages"
	/>

	<main id="main" class="reader-main">
		<div class="reader-col wide">
			<p class="reader-kicker">
				A series by <a href={shelfHref}>{data.author}</a>{#if data.universe}, in
					<a
						href={resolve('/@[handle]/universes/[universe=ref]', {
							handle: data.handle,
							universe: data.universe.slug
						})}
					>
						{data.universe.name}
					</a>{/if}
			</p>
			<h1 class="reader-title">{data.title}</h1>
			<p class="reader-byline">
				{formatNumber(data.books.length)}
				{data.books.length === 1 ? 'book' : 'books'} published
			</p>
			{#if data.descriptionMd}
				<!-- Author markdown with raw HTML escaped. Readers cannot load the series' own
				     images, so those show as their alt text. -->
				<div class="reader-brief">
					<!-- eslint-disable-next-line svelte/no-at-html-tags -->
					{@html renderPublicMarkdownWithoutImages(data.descriptionMd)}
				</div>
			{/if}

			<h2 class="shelf-label">In reading order</h2>
			<ShelfGrid handle={data.handle} books={data.books} />
		</div>
	</main>

	<ReaderFooter author={data.author} {shelfHref} />
</div>
