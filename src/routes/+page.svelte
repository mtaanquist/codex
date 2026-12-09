<script lang="ts">
	import { confirmSubmit } from '#lib/confirm.svelte';
	import { resolve } from '$app/paths';
	import Icon from '#lib/components/Icon.svelte';
	import ImportStoryModal from '#lib/components/ImportStoryModal.svelte';
	import Landing from '#lib/components/Landing.svelte';
	import NewMenu from '#lib/components/NewMenu.svelte';
	import FandomSuggest from '#lib/components/FandomSuggest.svelte';
	import StoryDraftsMenu from '#lib/components/StoryDraftsMenu.svelte';
	import AppBar from '#lib/components/AppBar.svelte';
	import { libraryCrumb } from '#lib/chrome';
	import { formatNumber } from '#lib/format';
	import { enhance } from '#lib/enhance';
	import { LIBRARY_VIEWS, recentStories, relativeTime, type LibraryView } from '#lib/dashboard';
	import { now } from '#lib/now.svelte';
	import { groupBySeries } from '#lib/series';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// "edited 5 minutes ago", kept current while the library stays open.
	function edited(at: string): string {
		return relativeTime(new Date(at), new Date(now()));
	}

	// Every collection makes new things from its own header, with the same menu
	// shape: make, then import. Picking a make row swaps in that collection's
	// inline title form. The standalone section uses the 'standalone' sentinel,
	// since that universe may not exist yet.
	let creatingUniverse = $state(false);
	// The new universe's name, and the known setting picked for it, if any.
	let newUniverseName = $state('');
	let newUniverseFandom = $state<{ id: string; name: string } | null>(null);
	let newStoryFor = $state<string | null>(null);

	// A failed submit reloads the page; reopen the form it came from.
	$effect(() => {
		if (form?.scope === 'universe' && form.message) creatingUniverse = true;
		if (form?.scope === 'standalone' && form.message) newStoryFor = 'standalone';
		if (form?.scope === 'story' && form.message) newStoryFor = form.universeId ?? null;
	});

	type Story = (typeof data.stories)[number];

	const recent = $derived(recentStories(data.stories));
	// The switch sets this as it submits so the page changes at once; the
	// reloaded data then agrees with it.
	let pickedView = $state<LibraryView | null>(null);
	const view = $derived(pickedView ?? data.libraryView ?? 'covers');

	const totalWords = $derived(data.stories.reduce((sum, story) => sum + story.words, 0));

	function count(n: number, noun: string, plural = `${noun}s`) {
		return `${formatNumber(n)} ${n === 1 ? noun : plural}`;
	}

	function universeStories(universeId: string) {
		return data.stories.filter((story) => story.universeId === universeId);
	}

	// A universe's stories by series in reading order, then the rest.
	function universeGroups(universeId: string) {
		return groupBySeries(
			data.series.filter((s) => s.universeId === universeId),
			universeStories(universeId)
		);
	}

	// Stories that do not belong to a world file under one "Standalone
	// stories" universe, created on first use. Until then the section is
	// rendered from nothing so the create card always has a home, and once
	// it exists it stays pinned after the real universes.
	const hasStandalone = $derived(data.universes.some((u) => u.standalone));
	const standaloneUniverse = $derived(data.universes.find((u) => u.standalone));
	const orderedUniverses = $derived(
		[...data.universes].sort((a, b) => Number(a.standalone) - Number(b.standalone))
	);

	// Importing lands a story in a universe, so the modal carries one: the
	// standalone home when there is one, otherwise the first universe. With no
	// universes at all there is nowhere to import into yet, and the row is left
	// out rather than opening a dialog that cannot finish.
	let importFor = $state<{ slug: string; name: string; standalone?: boolean } | null>(null);
	function startImport(universe: { slug: string; name: string; standalone?: boolean }) {
		importFor = { slug: universe.slug, name: universe.name, standalone: universe.standalone };
	}
	const libraryImportTarget = $derived(standaloneUniverse ?? data.universes[0]);

	// "New standalone story" from anywhere: the standalone home's own form when
	// it exists, otherwise the form that creates the home on first use.
	function startStandaloneStory() {
		newStoryFor = standaloneUniverse?.id ?? 'standalone';
	}

	const IMPORT_NOTE =
		"Import reads a Codex export, a Word document (.docx), an OpenDocument file (.odt) and an EPUB; the document's headings become your chapters. A universe holds stories that share a world, cast and notes.";
	const UNIVERSE_STORY_NOTE = 'A story in a universe shares its cast, places and notes.';
	const STANDALONE_NOTE = 'A standalone story keeps its own cast and notes.';
</script>

<svelte:head>
	<title>{data.user ? 'Library - Codex' : 'Codex - A writing tool'}</title>
</svelte:head>

{#if !data.user}
	<Landing mode={data.signupMode ?? 'approval'} type={data.instanceType ?? 'personal'} />
{:else}
	{@render library()}
{/if}

{#snippet storyCard(story: Story, book: number | null = null, nested = false)}
	<!-- The drafts menu sits beside the card's link, not inside it. -->
	<div class="story-card-wrap" class:has-drafts={story.drafts.length > 0 && view === 'compact'}>
		<a class="story-card" href={resolve('/stories/[id]', { id: story.slug })}>
			<!-- The published shelf's cover pattern: the uploaded artwork, or the
		     story's own title set on a cover tinted in its colour. Hidden from
		     readers; the heading below names the story. -->
			{#if view === 'compact'}
				<!-- No covers: the card starts at its title. -->
			{:else if story.coverAssetId}
				<span class="shelf-cover story-card-cover" aria-hidden="true">
					<img src="/assets/{story.coverAssetId}" alt="" />
				</span>
			{:else}
				<span
					class="shelf-cover shelf-cover-tinted story-card-cover"
					class:story-card-empty={story.words === 0}
					style="--cover-tint: {story.coverColor}"
					aria-hidden="true"
				>
					{story.title}
				</span>
			{/if}
			<div class="story-card-header">
				<!-- A blank cover already shows the title, so the heading is only
			     for assistive technology there. -->
				<!-- Under a series heading the title is one level down. -->
				<svelte:element
					this={nested ? 'h4' : 'h3'}
					class="story-card-title"
					class:story-card-empty={story.words === 0}
					class:visually-hidden={view === 'covers' && !story.coverAssetId}
				>
					{story.title}
				</svelte:element>
				<span class="story-card-status">
					<span class="scene-dot" style="background: var(--status-{story.status.token});"></span>
					{story.status.label}
				</span>
			</div>
			{#if story.brief}<p class="story-card-brief">{story.brief}</p>{/if}
			<div class="story-card-meta">
				{#if book !== null}
					<span>Book {book}</span>
					<span class="story-card-meta-sep">·</span>
				{/if}
				<!-- As in the public reader, a story with no numbered chapters yet
				     shows no count. -->
				{#if story.chapters > 0}
					<span>{count(story.chapters, 'chapter')}</span>
					<span class="story-card-meta-sep">·</span>
				{/if}
				<span>{count(story.words, 'word')}</span>
				<span class="story-card-meta-sep">·</span>
				<span>edited {edited(story.editedAt)}</span>
			</div>
		</a>
		{#if story.drafts.length > 0}
			<StoryDraftsMenu
				storySlug={story.slug}
				storyTitle={story.title}
				drafts={story.drafts}
				compact={view === 'compact'}
			/>
		{/if}
	</div>
{/snippet}

{#snippet storyTable(stories: (Story & { number?: number })[], label: string)}
	{@const numbered = stories.some((story) => story.number !== undefined)}
	<div class="admin-card tight library-table-card">
		<table class="admin-table library-table" aria-label={label}>
			<thead>
				<tr>
					{#if numbered}<th class="num">Book</th>{/if}
					<th>Title</th>
					<th>Status</th>
					<th class="num">Words</th>
					<th class="num">Chapters</th>
					<th>Last edited</th>
				</tr>
			</thead>
			<tbody>
				{#each stories as story (story.id)}
					<tr>
						{#if numbered}<td class="num">{story.number}</td>{/if}
						<td>
							<a
								class="library-table-title"
								class:story-card-empty={story.words === 0}
								href={resolve('/stories/[id]', { id: story.slug })}
							>
								{story.title}
							</a>
							<!-- A link, not the cover menu: the table scrolls sideways, which
							     would clip a menu. -->
							{#if story.drafts.length > 0}
								<a
									class="library-table-drafts"
									href={resolve('/stories/[id]/settings/[[section]]', {
										id: story.slug,
										section: 'drafts'
									})}
								>
									{count(story.drafts.length, 'saved draft')}
								</a>
							{/if}
						</td>
						<td>
							<span class="story-card-status">
								<span class="scene-dot" style="background: var(--status-{story.status.token});"
								></span>
								{story.status.label}
							</span>
						</td>
						<td class="num">{formatNumber(story.words)}</td>
						<td class="num">{formatNumber(story.chapters)}</td>
						<td class="cell-muted">{edited(story.editedAt)}</td>
					</tr>
				{/each}
			</tbody>
		</table>
	</div>
{/snippet}

{#snippet viewSwitch()}
	<form
		method="POST"
		action="?/setLibraryView"
		use:enhance={({ submitter }) => {
			const previous = pickedView;
			pickedView = (submitter?.getAttribute('value') as LibraryView | null) ?? null;
			return async ({ result, update }) => {
				if (result.type !== 'success') pickedView = previous;
				await update();
			};
		}}
	>
		<div class="seg" role="group" aria-label="Library view">
			{#each LIBRARY_VIEWS as option (option.value)}
				<button
					class="seg-btn"
					class:active={view === option.value}
					type="submit"
					name="libraryView"
					value={option.value}
					aria-pressed={view === option.value}
				>
					{option.label}
				</button>
			{/each}
		</div>
	</form>
{/snippet}

{#snippet library()}
	<div class="page-shell">
		<AppBar crumbs={[libraryCrumb(true)]} helpTopic="getting-started" helpLabel="the library" />

		<main id="main" class="page-body">
			<div class="page-container">
				<div class="page-header">
					<div>
						<h1 class="page-title">Your library</h1>
						<p class="page-subtitle">
							{count(data.universes.length, 'universe')} · {count(
								data.stories.length,
								'story',
								'stories'
							)} · {formatNumber(totalWords)} words in total
						</p>
					</div>
					<div class="page-actions">
						{#if data.stories.length > 0}{@render viewSwitch()}{/if}
						{#if creatingUniverse}
							<form class="new-inline" method="POST" action="?/createUniverse">
								<FandomSuggest
									bind:value={newUniverseName}
									name="name"
									inputId="new-universe-name"
									ariaLabel="New universe"
									placeholder="Universe name"
									required
									autofocus
									onPick={(fandom) => {
										newUniverseFandom = fandom;
										newUniverseName = fandom.name;
									}}
									onEscape={() => (creatingUniverse = false)}
								/>
								{#if newUniverseFandom}
									<input type="hidden" name="fandomId" value={newUniverseFandom.id} />
								{/if}
								<button class="btn btn-primary" type="submit">Create universe</button>
								<button
									class="btn btn-ghost"
									type="button"
									onclick={() => (creatingUniverse = false)}
								>
									Cancel
								</button>
								{#if newUniverseFandom}
									<p class="field-hint new-inline-note">
										Set in {newUniverseFandom.name}, from the site's list of known settings.
										<button
											class="btn btn-ghost btn-sm"
											type="button"
											onclick={() => (newUniverseFandom = null)}
										>
											Not that one
										</button>
									</p>
								{/if}
							</form>
						{:else}
							<NewMenu
								label="New"
								variant="primary"
								size="md"
								items={[
									{ label: 'New universe', onSelect: () => (creatingUniverse = true) },
									{ label: 'New standalone story', onSelect: startStandaloneStory }
								]}
								importItem={libraryImportTarget
									? {
											label: 'Import a story from a file...',
											onSelect: () => startImport(libraryImportTarget)
										}
									: undefined}
								note={IMPORT_NOTE}
							/>
						{/if}
					</div>
				</div>
				{#if form?.scope === 'universe' && form.message}
					<p class="form-error" role="alert">{form.message}</p>
				{/if}

				{#if data.universes.length === 0}
					<section class="universe-section">
						<p class="universe-description">
							No universes yet. A universe holds the worldbuilding your stories share; create one to
							start writing.
						</p>
					</section>
				{/if}

				{#if recent.length > 0}
					<section class="universe-section">
						<h2 class="universe-mark recent-mark">Recent</h2>
						{#if view === 'table'}
							{@render storyTable(recent, 'Recent')}
						{:else}
							<div class="recent-row">
								{#each recent as story (story.id)}
									{@render storyCard(story)}
								{/each}
							</div>
						{/if}
					</section>
				{/if}

				{#each orderedUniverses as universe (universe.id)}
					{@const grouped = universeGroups(universe.id)}
					<section class="universe-section">
						<header class="universe-header">
							<span class="universe-mark universe-mark-icon" title="Universe">
								<Icon name="universe" size={18} />
							</span>
							<div class="universe-identity">
								<div class="universe-name-row">
									<a
										class="universe-name-link"
										href={resolve('/universes/[id]/plan', { id: universe.slug })}
									>
										<h2 class="universe-name">{universe.name}</h2>
									</a>
									{#if universe.waiting > 0}
										<a
											class="chip"
											href={resolve('/universes/[id]/[[section]]', {
												id: universe.slug,
												section: 'suggestions'
											})}
											aria-label="{count(
												universe.waiting,
												'suggestion'
											)} waiting in {universe.name}"
										>
											{count(universe.waiting, 'suggestion')}
										</a>
									{/if}
								</div>
								{#if universe.descriptionMd}
									<p class="universe-description">{universe.descriptionMd}</p>
								{/if}
							</div>
							<div class="universe-actions row-actions">
								{#if !universe.standalone}
									<a
										class="btn btn-sm btn-ghost"
										href={resolve('/universes/[id]/insights', { id: universe.slug })}
										aria-label="Insights for {universe.name}"
									>
										Insights
									</a>
								{/if}
								<a
									class="btn btn-sm btn-ghost"
									href={resolve('/universes/[id]/[[section]]', { id: universe.slug })}
									aria-label="Settings for {universe.name}"
								>
									Settings
								</a>
								<NewMenu
									label="New story"
									items={[
										universe.standalone
											? { label: 'New standalone story', onSelect: startStandaloneStory }
											: {
													label: `New story in ${universe.name}`,
													onSelect: () => (newStoryFor = universe.id)
												}
									]}
									importItem={{
										label: universe.standalone
											? 'Import a story from a file...'
											: 'Import a story into this universe...',
										onSelect: () => startImport(universe)
									}}
									note={universe.standalone ? STANDALONE_NOTE : UNIVERSE_STORY_NOTE}
								/>
							</div>
						</header>
						{#each grouped.groups as group (group.series.id)}
							<h3 class="series-mark">{group.series.title}</h3>
							{#if view === 'table'}
								{@render storyTable(group.stories, group.series.title)}
							{:else}
								<div class="story-grid series-grid">
									{#each group.stories as story (story.id)}
										{@render storyCard(story, story.number, true)}
									{/each}
								</div>
							{/if}
						{/each}
						{#if grouped.groups.length > 0 && grouped.loose.length > 0}
							<h3 class="series-mark">Not in a series</h3>
						{/if}
						{#if view === 'table' && grouped.loose.length > 0}
							{@render storyTable(grouped.loose, universe.name)}
						{/if}
						<div class="story-grid">
							{#if view !== 'table'}
								{#each grouped.loose as story (story.id)}
									{@render storyCard(story, null, grouped.groups.length > 0)}
								{/each}
							{/if}
							{#if newStoryFor === universe.id}
								<form class="card-add card-add-form" method="POST" action="?/createStory">
									<input type="hidden" name="universeId" value={universe.id} />
									{#if form?.scope === 'story' && form.universeId === universe.id && form.message}
										<p class="form-error" role="alert">{form.message}</p>
									{/if}
									<!-- svelte-ignore a11y_autofocus (the field only appears on the card click) -->
									<input
										class="input"
										type="text"
										name="title"
										aria-label="New story"
										placeholder="Story title"
										required
										autofocus
										onkeydown={(e) => {
											if (e.key === 'Escape') newStoryFor = null;
										}}
									/>
									<div class="card-add-actions">
										<button class="btn btn-primary btn-sm" type="submit">Create story</button>
										<button
											class="btn btn-ghost btn-sm"
											type="button"
											onclick={() => (newStoryFor = null)}
										>
											Cancel
										</button>
									</div>
								</form>
							{:else if universeStories(universe.id).length === 0}
								<!-- The one variant: an empty collection repeats its header's
								     menu in the space the stories would fill. -->
								<div class="collection-empty">
									<p class="collection-empty-text">
										{universe.standalone
											? 'No standalone stories yet. A story that does not share a world lives here.'
											: 'No stories in this universe yet. The world you have built here - its cast, places and notes - is waiting for one.'}
									</p>
									<NewMenu
										label={universe.standalone
											? 'New standalone story'
											: `New story in ${universe.name}`}
										variant="primary"
										size="md"
										align="start"
										items={[
											universe.standalone
												? { label: 'New standalone story', onSelect: startStandaloneStory }
												: {
														label: `New story in ${universe.name}`,
														onSelect: () => (newStoryFor = universe.id)
													}
										]}
										importItem={{
											label: universe.standalone
												? 'Import a story from a file...'
												: 'Import a story into this universe...',
											onSelect: () => startImport(universe)
										}}
										note={universe.standalone ? STANDALONE_NOTE : UNIVERSE_STORY_NOTE}
									/>
								</div>
							{/if}
						</div>
					</section>
				{/each}

				{#if !hasStandalone}
					<!-- The standalone home does not exist yet; show the section
					     anyway so a story without a world always has somewhere to
					     start. Creating one makes the universe on first use. -->
					<section class="universe-section">
						<header class="universe-header">
							<span class="universe-mark universe-mark-icon" title="Universe">
								<Icon name="universe" size={18} />
							</span>
							<div class="universe-identity">
								<h2 class="universe-name">Standalone stories</h2>
								<p class="universe-description">
									Stories that stand on their own, outside any shared world.
								</p>
							</div>
							<div class="universe-actions row-actions">
								<NewMenu
									label="New story"
									items={[{ label: 'New standalone story', onSelect: startStandaloneStory }]}
									note={STANDALONE_NOTE}
								/>
							</div>
						</header>
						<div class="story-grid">
							{#if newStoryFor === 'standalone'}
								<form class="card-add card-add-form" method="POST" action="?/createStandaloneStory">
									{#if form?.scope === 'standalone' && form.message}
										<p class="form-error" role="alert">{form.message}</p>
									{/if}
									<!-- svelte-ignore a11y_autofocus (the field only appears on the card click) -->
									<input
										class="input"
										type="text"
										name="title"
										aria-label="New standalone story"
										placeholder="Story title"
										required
										autofocus
										onkeydown={(e) => {
											if (e.key === 'Escape') newStoryFor = null;
										}}
									/>
									<div class="card-add-actions">
										<button class="btn btn-primary btn-sm" type="submit">Create story</button>
										<button
											class="btn btn-ghost btn-sm"
											type="button"
											onclick={() => (newStoryFor = null)}
										>
											Cancel
										</button>
									</div>
								</form>
							{:else}
								<div class="collection-empty">
									<p class="collection-empty-text">
										No standalone stories yet. A story that does not share a world lives here.
									</p>
									<NewMenu
										label="New standalone story"
										variant="primary"
										size="md"
										align="start"
										items={[{ label: 'New standalone story', onSelect: startStandaloneStory }]}
										note={STANDALONE_NOTE}
									/>
								</div>
							{/if}
						</div>
					</section>
				{/if}

				{#if data.trashedUniverses.length > 0}
					<section class="universe-section">
						<h2 class="universe-mark recent-mark">Deleted universes</h2>
						{#if form?.scope === 'trash' && form.message}
							<p class="form-error" role="alert">{form.message}</p>
						{/if}
						<div class="trash-list">
							{#each data.trashedUniverses as item (item.id)}
								<div class="trash-uni">
									<span class="trash-uni-name">{item.name}</span>
									<span class="trash-uni-when">
										{item.daysLeft > 0
											? `kept for ${item.daysLeft} more ${item.daysLeft === 1 ? 'day' : 'days'}`
											: 'about to be deleted for good'}
									</span>
									<form method="POST" action="?/restoreUniverse">
										<input type="hidden" name="universeId" value={item.id} />
										<button class="btn btn-ghost btn-sm" type="submit">Restore</button>
									</form>
									<form
										method="POST"
										action="?/destroyUniverse"
										onsubmit={confirmSubmit({
											title: `Delete "${item.name}" forever?`,
											body: 'Everything in it goes and cannot be restored after this.',
											confirmLabel: 'Delete forever',
											danger: true
										})}
									>
										<input type="hidden" name="universeId" value={item.id} />
										<button class="btn btn-ghost btn-sm trash-forever" type="submit">
											Delete forever
										</button>
									</form>
								</div>
							{/each}
						</div>
					</section>
				{/if}

				{#if data.trashedStories.length > 0}
					<section class="universe-section">
						<h2 class="universe-mark recent-mark">Deleted stories</h2>
						{#if form?.scope === 'story-trash' && form.message}
							<p class="form-error" role="alert">{form.message}</p>
						{/if}
						<div class="trash-list">
							{#each data.trashedStories as item (item.id)}
								<div class="trash-uni">
									<span class="trash-uni-name">{item.title}</span>
									<span class="trash-uni-when">
										in {item.universeName},
										{item.daysLeft > 0
											? `kept for ${item.daysLeft} more ${item.daysLeft === 1 ? 'day' : 'days'}`
											: 'about to be deleted for good'}
									</span>
									<form method="POST" action="?/restoreStory">
										<input type="hidden" name="storyId" value={item.id} />
										<button class="btn btn-ghost btn-sm" type="submit">Restore</button>
									</form>
									<form
										method="POST"
										action="?/destroyStory"
										onsubmit={confirmSubmit({
											title: `Delete "${item.title}" forever?`,
											body: 'Its chapters, scenes, and history go and cannot be restored after this.',
											confirmLabel: 'Delete forever',
											danger: true
										})}
									>
										<input type="hidden" name="storyId" value={item.id} />
										<button class="btn btn-ghost btn-sm trash-forever" type="submit">
											Delete forever
										</button>
									</form>
								</div>
							{/each}
						</div>
					</section>
				{/if}

				<p class="lib-foot">
					New here? Read the <a href={resolve('/docs')}>help</a>.
				</p>
			</div>
		</main>
	</div>

	<ImportStoryModal universe={importFor} onClose={() => (importFor = null)} />
{/snippet}

<style>
	.recent-mark {
		min-width: 0;
		display: block;
		margin-bottom: var(--space-4, 16px);
	}
	.series-mark {
		font-family: var(--font-serif);
		font-size: var(--text-lg);
		font-weight: 600;
		color: var(--text-muted);
		margin: var(--space-5) 0 var(--space-3);
	}
	.series-grid {
		margin-bottom: var(--space-4);
	}
	.library-table-card {
		margin-bottom: var(--space-4, 16px);
		overflow-x: auto;
	}
	@media (max-width: 640px) {
		.page-header,
		.page-actions {
			flex-wrap: wrap;
		}
	}
	.library-table .num {
		text-align: right;
		font-variant-numeric: tabular-nums;
	}
	.library-table-title {
		font-family: var(--font-serif);
		font-size: 16px;
		font-weight: 600;
		color: var(--text);
		text-decoration: none;
	}
	.library-table-title:hover {
		text-decoration: underline;
	}
	.library-table-drafts {
		display: block;
		font-size: var(--text-meta);
		color: var(--text-faint);
	}
	.new-inline {
		display: flex;
		gap: 8px;
		align-items: center;
	}
	.new-inline {
		flex-wrap: wrap;
		max-width: 36rem;
	}
	.new-inline :global(.input) {
		width: 220px;
	}
	.new-inline-note {
		flex-basis: 100%;
		margin: 0;
	}
	.card-add-form {
		display: flex;
		flex-direction: column;
		gap: 10px;
		justify-content: center;
		padding: 18px;
		cursor: default;
	}
	.card-add-actions {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.trash-list {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.trash-uni {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 8px 12px;
		border: 1px dashed var(--border);
		border-radius: var(--radius, 9px);
	}
	.trash-uni-name {
		font-weight: 600;
		font-size: 13.5px;
		color: var(--text-muted);
	}
	.trash-uni-when {
		flex: 1;
		color: var(--text-faint);
		font-size: 12.5px;
	}
	.trash-forever:hover {
		color: var(--danger-ink);
	}
	.lib-foot {
		color: var(--text-faint);
		font-size: 12.5px;
		margin: 28px 0 0;
	}
	.lib-foot a {
		color: inherit;
	}
</style>
