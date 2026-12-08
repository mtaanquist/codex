<script lang="ts">
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { markdownToPlainText } from '#lib/markdown';
	import { formatLongDate } from '#lib/format';
	import { slugAddress } from '#lib/slug';

	// The covers on a public shelf: the author's shelf, a universe page and
	// Browse. Each links to the story's reading page by its slug (see
	// slugAddress). Browse mixes authors, so its books carry their own handle,
	// and a byline under each names the author, universe and series. A series
	// page passes each book's number in the series.
	type Book = {
		storyId: string;
		slug: string;
		title: string;
		descriptionMd: string | null;
		isAdult: boolean;
		genres: string[];
		publishedAt: Date;
		coverAssetId: string | null;
		coverColor: string;
		handle?: string;
		byline?: string;
		universe?: { name: string; slug: string } | null;
		series?: { id: string; title: string; number: number } | null;
		number?: number;
	};

	let { handle = '', books }: { handle?: string; books: Book[] } = $props();
</script>

<ul class="shelf-grid">
	{#each books as book (book.storyId)}
		<li>
			<a
				class="shelf-item"
				href={resolve('/@[handle]/[story=ref]', {
					handle: book.handle ?? handle,
					story: slugAddress({ id: book.storyId, slug: book.slug })
				})}
			>
				<!-- A cover is the story's own title, set on the story's
				     colour, until an author uploads artwork. Hidden from
				     readers because the title repeats right below. -->
				{#if book.coverAssetId}
					<span class="shelf-cover">
						<img src="/assets/{book.coverAssetId}" alt="" />
					</span>
				{:else}
					<span
						class="shelf-cover shelf-cover-tinted"
						style="--cover-tint: {book.coverColor}"
						aria-hidden="true"
					>
						{book.title}
					</span>
				{/if}
				{#if book.number}
					<span class="shelf-item-meta">Book {book.number}</span>
				{/if}
				<span class="shelf-item-title">{book.title}</span>
				<span class="shelf-item-meta">
					{formatLongDate(book.publishedAt, page.data.timeZone)}{#if book.isAdult}
						- adult content{/if}
				</span>
				{#if book.genres.length > 0}
					<span class="shelf-item-meta">
						{book.genres.join(', ')}
					</span>
				{/if}
				{#if book.descriptionMd}
					<!-- Plain text: the whole card is one link, so the description
					     cannot carry links or images of its own. -->
					<span class="shelf-item-brief">{markdownToPlainText(book.descriptionMd)}</span>
				{/if}
			</a>
			{#if book.handle && book.byline}
				<span class="shelf-item-by">
					by <a href={resolve('/@[handle]', { handle: book.handle })}>
						{book.byline}
					</a>{#if book.universe}, in
						<a
							href={resolve('/@[handle]/universes/[universe=ref]', {
								handle: book.handle,
								universe: book.universe.slug
							})}
						>
							{book.universe.name}
						</a>{/if}
				</span>
				{#if book.series}
					<span class="shelf-item-by">
						Book {book.series.number} of
						<a
							href={resolve('/@[handle]/series/[series=uuid]', {
								handle: book.handle,
								series: book.series.id
							})}
						>
							{book.series.title}
						</a>
					</span>
				{/if}
			{/if}
		</li>
	{/each}
</ul>
