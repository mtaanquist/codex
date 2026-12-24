<script lang="ts">
	import type { ResolvedPathname } from '$app/types';
	import { withQuery } from '#lib/href';
	import { confirmSubmit } from '#lib/confirm.svelte';
	import { tick, type Snippet } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { goto, refreshAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { enhance } from '#lib/enhance';
	import Icon from './Icon.svelte';
	import FormStatus from './FormStatus.svelte';
	import { put } from '#lib/api';
	import { neighbourSpot, type SceneSpot } from '#lib/scene-moves';
	import { dismiss } from '#lib/dismiss';
	import { filterChapter, filterOrphanScenes } from '#lib/outline-filter';
	import { chapterLabel, chapterNumbers, type ChapterRole } from '#lib/chapter-role';
	import { compactCount, pluralSuffix } from '#lib/format';
	import type { RowMenuTarget } from './StoryRowMenu.svelte';
	import { MAX_TITLE } from '#lib/record-fields';

	// The chapter and scene tree shared by the Write and Review sidebars: the book
	// header, the tree with drag-to-reorder and right-click menus, and the trash.
	// Write renders it with link rows that navigate; Review passes onSelectScene
	// so rows select in place, a custom sceneMeta badge, and canManage=false for
	// guests. The page owns the row menu and the search query; selection rides the
	// URL on Write and the caller's state on Review.
	type OutlineScene = {
		id: string;
		chapterId: string | null;
		title: string | null;
		status?: string | null;
		wordCount?: number;
	};

	let {
		story,
		universeName,
		bookOf = null,
		storySiblings = [],
		chapters,
		scenes,
		trashedScenes = [],
		selectedSceneId,
		viewStory = false,
		storyPath,
		query,
		mergeSelection = new SvelteSet<string>(),
		renamingChapterId = $bindable(null),
		onOpenRowMenu = () => {},
		menuFor = null,
		canManage = true,
		onSelectScene = null,
		sceneMeta = null
	}: {
		story: { id: string; title: string };
		universeName: string;
		// "Book N of <Series>" when the story is in a series.
		bookOf?: string | null;
		storySiblings?: {
			id: string;
			slug: string;
			title: string;
			chapters: number;
			words: number;
		}[];
		chapters: { id: string; title: string | null; role?: ChapterRole | null }[];
		scenes: OutlineScene[];
		trashedScenes?: { id: string; title: string | null; wordCount: number }[];
		// Sidebar actions reload the page; carrying the open scene keeps it open.
		selectedSceneId: string | null;
		// In the continuous story view the rows jump by anchor, not navigation.
		viewStory?: boolean;
		storyPath?: ResolvedPathname;
		query: string;
		// Scenes picked for merging, shared with the row menu.
		mergeSelection?: SvelteSet<string>;
		// Which chapter shows its inline rename field; the row menu sets it.
		renamingChapterId?: string | null;
		onOpenRowMenu?: (event: MouseEvent, target: RowMenuTarget) => void;
		// The scene or chapter whose row menu is open.
		menuFor?: string | null;
		// Review reuses this sidebar read-or-manage. canManage=false (the guest
		// reviewer) hides the menu, drag, create, and trash. onSelectScene makes a
		// row select in place instead of navigating. sceneMeta replaces the word
		// count with a review-activity badge. None of these change the Write side.
		canManage?: boolean;
		onSelectScene?: ((sceneId: string) => void) | null;
		sceneMeta?: Snippet<[OutlineScene]> | null;
	} = $props();

	// "Chapter N" counts regular chapters only. The fallback is the name an
	// untitled chapter shows, which search also matches.
	const numbers = $derived(chapterNumbers(chapters, scenes));
	const chapterFallbacks = $derived(
		chapters.map((chapter, index) =>
			chapterLabel({ title: null, role: chapter.role }, numbers[index])
		)
	);

	const orphanScenes = $derived(scenes.filter((scene) => scene.chapterId === null));

	// Chapters start expanded; collapsing is per-visit state.
	let collapsed = new SvelteSet<string>();

	// The deleted-scenes list starts closed; its count shows in the header.
	let trashOpen = $state(false);
	// The management forms refresh in place rather than reloading the page, so
	// this component is not remounted to reset its open state. Collapse the trash
	// when it empties; otherwise restoring the last scene then deleting another
	// would reopen the list already expanded.
	$effect(() => {
		if (trashedScenes.length === 0) trashOpen = false;
	});

	// The book switcher's menu, toggled from the sidebar header.
	let storyMenuOpen = $state(false);
	let storySwitch = $state<HTMLButtonElement>();

	function chapterScenes(chapterId: string) {
		return scenes.filter((scene) => scene.chapterId === chapterId);
	}

	const visibleOrphans = $derived(filterOrphanScenes(query, orphanScenes));

	// Drag-to-reorder. The drop target is a chapter (or the orphan list, null)
	// plus an insertion index; on drop the full order is sent to the server,
	// which renumbers global_position and position_in_chapter.
	let draggingSceneId = $state<string | null>(null);
	let dropTarget = $state<SceneSpot | null>(null);

	function overScene(event: DragEvent, chapterId: string | null, index: number) {
		if (!draggingSceneId) return;
		event.preventDefault();
		const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
		const after = event.clientY > rect.top + rect.height / 2;
		dropTarget = { chapterId, index: index + (after ? 1 : 0) };
	}

	function overChapterHeader(event: DragEvent, chapterId: string) {
		if (!draggingSceneId) return;
		event.preventDefault();
		dropTarget = { chapterId, index: chapterScenes(chapterId).length };
	}

	let outlineError = $state<string | null>(null);

	function buildOrder(sceneId: string, target: SceneSpot) {
		const chapterLists = chapters.map((chapter) => ({
			id: chapter.id,
			sceneIds: chapterScenes(chapter.id).map((scene) => scene.id)
		}));
		const orphanSceneIds = orphanScenes.map((scene) => scene.id);
		let index = target.index;
		for (const chapter of chapterLists) {
			const at = chapter.sceneIds.indexOf(sceneId);
			if (at !== -1) {
				chapter.sceneIds.splice(at, 1);
				if (chapter.id === target.chapterId && at < index) index -= 1;
			}
		}
		const orphanAt = orphanSceneIds.indexOf(sceneId);
		if (orphanAt !== -1) {
			orphanSceneIds.splice(orphanAt, 1);
			if (target.chapterId === null && orphanAt < index) index -= 1;
		}
		if (target.chapterId === null) {
			orphanSceneIds.splice(index, 0, sceneId);
		} else {
			chapterLists
				.find((chapter) => chapter.id === target.chapterId)
				?.sceneIds.splice(index, 0, sceneId);
		}
		return { chapters: chapterLists, orphanSceneIds };
	}

	async function commitDrop(event: DragEvent) {
		event.preventDefault();
		if (!draggingSceneId || !dropTarget) return;
		const sceneId = draggingSceneId;
		const target = { ...dropTarget };
		draggingSceneId = null;
		dropTarget = null;
		await moveScene(sceneId, target);
	}

	async function moveScene(sceneId: string, target: SceneSpot) {
		const order = buildOrder(sceneId, target);
		const result = await put(
			`/api/stories/${story.id}/scene-order`,
			order,
			'Could not move the scene. Try again.'
		);
		outlineError = result.ok ? null : result.message;
		await refreshAll();
	}

	let outlineEl = $state<HTMLElement>();

	// The outline as it reads.
	const sceneGroups = () => [
		...chapters.map((chapter) => ({
			chapterId: chapter.id,
			sceneIds: chapterScenes(chapter.id).map((scene) => scene.id)
		})),
		// Unfiled scenes only show, and only take a scene, while there are some.
		...(orphanScenes.length > 0
			? [{ chapterId: null, sceneIds: orphanScenes.map((scene) => scene.id) }]
			: [])
	];
	let moving = false;

	async function moveByOne(sceneId: string, direction: 'up' | 'down') {
		const spot = neighbourSpot(sceneGroups(), sceneId, direction);
		// A second move sends the whole order, so it waits for the first to show.
		if (!spot || moving) return;
		moving = true;
		const fromButton = document.activeElement?.classList.contains('row-more');
		try {
			await moveScene(sceneId, spot);
		} finally {
			moving = false;
		}
		if (spot.chapterId) collapsed.delete(spot.chapterId);
		await tick();
		// The row was moved or made anew, which drops the focus. A writer who went
		// on to type elsewhere, a chapter's name included, keeps theirs.
		const active = document.activeElement;
		if (active && active !== document.body) return;
		outlineEl
			?.querySelector<HTMLElement>(
				`[data-scene-row="${sceneId}"]${fromButton ? ' + .row-more' : ''}`
			)
			?.focus();
	}

	// The row menu with Move up and Move down, the way to reorder without a mouse.
	function openSceneMenu(event: MouseEvent, sceneId: string) {
		const mover = (direction: 'up' | 'down') =>
			// While a search hides rows, a move could land out of sight.
			query === '' && neighbourSpot(sceneGroups(), sceneId, direction)
				? () => moveByOne(sceneId, direction)
				: null;
		onOpenRowMenu(event, {
			kind: 'scene',
			id: sceneId,
			moveUp: mover('up'),
			moveDown: mover('down')
		});
	}

	function openChapterMenu(event: MouseEvent, index: number) {
		const { id, role } = chapters[index];
		onOpenRowMenu(event, { kind: 'chapter', id, index, role: role ?? null });
	}

	function endDrag() {
		draggingSceneId = null;
		dropTarget = null;
	}
</script>

{#snippet openSceneField()}
	{#if selectedSceneId}
		<input type="hidden" name="openSceneId" value={selectedSceneId} />
	{/if}
{/snippet}

{#snippet sceneMetaBadge(scene: OutlineScene)}
	{#if sceneMeta}
		{@render sceneMeta(scene)}
	{:else if (scene.wordCount ?? 0) > 0}
		<span class="scene-words">{compactCount(scene.wordCount ?? 0)}</span>
	{/if}
{/snippet}

<!-- Safari on iOS sends no contextmenu event for a long press, so the row menu
     needs a button of its own. -->
{#snippet rowMenuButton(name: string, id: string, open: (event: MouseEvent) => void)}
	<button
		class="icon-btn sm row-more"
		type="button"
		title="Menu"
		aria-label="Menu for {name}"
		aria-haspopup="menu"
		aria-expanded={menuFor === id}
		onclick={open}
		oncontextmenu={open}
	>
		<Icon name="more" size={14} />
	</button>
{/snippet}

{#snippet sceneRow(
	scene: OutlineScene,
	chapterId: string | null,
	index: number,
	draggable: boolean
)}
	<!-- The drop is taken here, so that it also lands on the menu button. -->
	<div
		class="row-wrap"
		role="presentation"
		ondragover={canManage ? (e) => overScene(e, chapterId, index) : undefined}
		ondrop={canManage ? commitDrop : undefined}
	>
		{#if onSelectScene}
			<button
				class="scene-row"
				data-scene-row={scene.id}
				class:active={scene.id === selectedSceneId}
				class:merge-selected={mergeSelection.has(scene.id)}
				type="button"
				draggable={canManage && draggable}
				oncontextmenu={canManage ? (e) => openSceneMenu(e, scene.id) : undefined}
				onclick={() => onSelectScene?.(scene.id)}
				ondragstart={canManage
					? (e) => {
							draggingSceneId = scene.id;
							e.dataTransfer?.setData('text/plain', scene.id);
						}
					: undefined}
				ondragend={canManage ? endDrag : undefined}
			>
				<span class="scene-status st-{scene.status ?? 'draft'}" title={scene.status ?? 'draft'}
				></span>
				<span class="scene-name">{scene.title ?? 'Untitled scene'}</span>
				{@render sceneMetaBadge(scene)}
			</button>
		{:else}
			<a
				class="scene-row"
				data-scene-row={scene.id}
				class:active={scene.id === selectedSceneId}
				class:merge-selected={mergeSelection.has(scene.id)}
				href={viewStory || !storyPath
					? `#scene-${scene.id}`
					: withQuery(storyPath, { scene: scene.id })}
				{draggable}
				oncontextmenu={(e) => openSceneMenu(e, scene.id)}
				ondragstart={(e) => {
					draggingSceneId = scene.id;
					e.dataTransfer?.setData('text/plain', scene.id);
				}}
				ondragend={endDrag}
			>
				<span class="scene-status st-{scene.status ?? 'draft'}" title={scene.status ?? 'draft'}
				></span>
				<span class="scene-name">{scene.title ?? 'Untitled scene'}</span>
				{@render sceneMetaBadge(scene)}
			</a>
		{/if}
		{#if canManage}
			{@render rowMenuButton(scene.title ?? 'Untitled scene', scene.id, (e) =>
				openSceneMenu(e, scene.id)
			)}
		{/if}
	</div>
{/snippet}

<div
	class="outline"
	class:selectable={onSelectScene}
	class:manageable={canManage}
	bind:this={outlineEl}
>
	{#if onSelectScene}
		<!-- Review shows a static book label; the switcher would jump to another
		     story's editor, which makes no sense mid-review. -->
		<div class="outline-head">
			<span class="story-switch as-label">
				<span class="story-book"><Icon name="book" size={15} /></span>
				<span class="story-id">
					<span class="story-title">{story.title}</span>
					{#if universeName}<span class="story-universe">{universeName}</span>{/if}
				</span>
			</span>
		</div>
	{:else}
		<div
			class="outline-head"
			use:dismiss={{
				enabled: storyMenuOpen,
				close: () => (storyMenuOpen = false),
				refocus: () => storySwitch?.focus()
			}}
		>
			<!-- The book switcher: with more than one story in the
				     universe, the header opens a menu to jump between them. -->
			<button
				bind:this={storySwitch}
				class="story-switch"
				type="button"
				aria-expanded={storySiblings.length > 1 ? storyMenuOpen : undefined}
				disabled={storySiblings.length < 2}
				onclick={() => (storyMenuOpen = !storyMenuOpen)}
			>
				<span class="story-book"><Icon name="book" size={15} /></span>
				<span class="story-id">
					<span class="story-title">{story.title}</span>
					<span class="story-universe">{universeName}</span>
					{#if bookOf}<span class="story-universe">{bookOf}</span>{/if}
				</span>
				{#if storySiblings.length > 1}
					<span class="story-caret" class:open={storyMenuOpen}>
						<Icon name="chevron" size={13} />
					</span>
				{/if}
			</button>
			{#if storyMenuOpen}
				<div class="story-menu">
					{#each storySiblings as sibling (sibling.id)}
						<button
							type="button"
							class:active={sibling.id === story.id}
							onclick={async () => {
								storyMenuOpen = false;
								if (sibling.id !== story.id) {
									await goto(resolve('/stories/[id]', { id: sibling.slug }));
								}
							}}
						>
							<span class="sm-title">{sibling.title}</span>
							<span class="sm-sub">
								{#if sibling.chapters > 0}
									{sibling.chapters} chapter{pluralSuffix(sibling.chapters)} ·
								{/if}
								{compactCount(sibling.words) || '0'} words
							</span>
						</button>
					{/each}
				</div>
			{/if}
		</div>
	{/if}
	{#if outlineError}
		<div class="outline-error"><FormStatus block error={outlineError} /></div>
	{/if}
	<div class="chapters">
		{#each chapters as chapter, index (chapter.id)}
			{@const fallback = chapterFallbacks[index]}
			{@const filtered = filterChapter(query, chapter.title, fallback, chapterScenes(chapter.id))}
			{@const list = filtered.scenes}
			{@const open = query !== '' || !collapsed.has(chapter.id)}
			{#if filtered.visible}
				<div class="chapter">
					{#if renamingChapterId === chapter.id}
						<form
							class="chapter-rename"
							method="POST"
							action="?/renameChapter"
							use:enhance={() =>
								async ({ result, update }) => {
									await update();
									// A refused name stays in the field to be shortened.
									outlineError =
										result.type === 'failure'
											? String(result.data?.message ?? 'Not renamed.')
											: null;
									if (result.type !== 'error' && result.type !== 'failure')
										renamingChapterId = null;
								}}
						>
							<input type="hidden" name="chapterId" value={chapter.id} />
							{@render openSceneField()}
							<!-- svelte-ignore a11y_autofocus (the field only appears on the rename click) -->
							<input
								class="chapter-rename-input"
								name="title"
								value={chapter.title ?? ''}
								maxlength={MAX_TITLE}
								placeholder={fallback}
								aria-label="Chapter name"
								autofocus
								onkeydown={(e) => {
									if (e.key === 'Escape') renamingChapterId = null;
								}}
							/>
							<button class="btn btn-sm btn-secondary" type="submit" title="Save chapter name">
								Save
							</button>
						</form>
					{:else}
						<div
							class="row-wrap"
							role="presentation"
							ondragover={(e) => overChapterHeader(e, chapter.id)}
							ondrop={commitDrop}
						>
							<button
								class="chapter-row"
								class:scene-target={dropTarget?.chapterId === chapter.id &&
									dropTarget.index === list.length &&
									!open}
								type="button"
								aria-expanded={open}
								onclick={() =>
									collapsed.has(chapter.id)
										? collapsed.delete(chapter.id)
										: collapsed.add(chapter.id)}
								oncontextmenu={canManage ? (e) => openChapterMenu(e, index) : undefined}
							>
								<span class="tw" class:open><Icon name="chevron" size={12} /></span>
								<span class="chapter-name">{chapterLabel(chapter, numbers[index])}</span>
								<span class="chapter-meta">{list.length}</span>
							</button>
							{#if canManage}
								{@render rowMenuButton(chapterLabel(chapter, numbers[index]), chapter.id, (e) =>
									openChapterMenu(e, index)
								)}
							{/if}
						</div>
					{/if}
					{#if open}
						<div class="scenes">
							{#each list as scene, si (scene.id)}
								{#if dropTarget?.chapterId === chapter.id && dropTarget.index === si}
									<div class="drop-line scene"></div>
								{/if}
								{@render sceneRow(scene, chapter.id, si, query === '')}
							{/each}
							{#if dropTarget?.chapterId === chapter.id && dropTarget.index === list.length && open}
								<div class="drop-line scene"></div>
							{/if}
							{#if canManage && query === ''}
								<form method="POST" action="?/createScene" use:enhance>
									<input type="hidden" name="chapterId" value={chapter.id} />
									<button class="outline-add scene" type="submit">
										<Icon name="plus" size={12} /> New scene
									</button>
								</form>
							{/if}
						</div>
					{/if}
				</div>
			{/if}
		{/each}
		{#if visibleOrphans.length > 0}
			<div class="chapter">
				<span class="chapter-row as-label unfiled-head">
					<span class="chapter-name">Unfiled scenes</span>
					<span class="chapter-meta">{visibleOrphans.length}</span>
				</span>
				<div class="scenes">
					{#each visibleOrphans as scene, si (scene.id)}
						{#if dropTarget?.chapterId === null && dropTarget.index === si}
							<div class="drop-line scene"></div>
						{/if}
						{@render sceneRow(scene, null, si, query === '')}
					{/each}
					{#if dropTarget?.chapterId === null && dropTarget.index === visibleOrphans.length}
						<div class="drop-line scene"></div>
					{/if}
				</div>
			</div>
		{/if}
		{#if query !== '' && visibleOrphans.length === 0 && !chapters.some((chapter, index) => filterChapter(query, chapter.title, chapterFallbacks[index], chapterScenes(chapter.id)).visible)}
			<div class="empty-state tight">
				<p class="empty-state-text">No chapters or scenes match.</p>
			</div>
		{/if}
		{#if canManage && query === ''}
			<form method="POST" action="?/createChapter" use:enhance>
				<button class="outline-add" type="submit">
					<Icon name="plus" size={13} /> New chapter
				</button>
			</form>
		{/if}
		{#if canManage && query === '' && trashedScenes.length > 0}
			<div class="chapter trash">
				<button
					class="chapter-row"
					type="button"
					aria-expanded={trashOpen}
					onclick={() => (trashOpen = !trashOpen)}
				>
					<span class="tw" class:open={trashOpen}><Icon name="chevron" size={12} /></span>
					<span class="chapter-name">Deleted scenes</span>
					<span class="chapter-meta">{trashedScenes.length}</span>
				</button>
				{#if trashOpen}
					<div class="scenes">
						{#each trashedScenes as scene (scene.id)}
							<div class="trash-row">
								<span class="scene-name">{scene.title ?? 'Untitled scene'}</span>
								{#if scene.wordCount > 0}
									<span class="scene-words">{compactCount(scene.wordCount)}</span>
								{/if}
								<form method="POST" action="?/restoreScene" use:enhance>
									<input type="hidden" name="sceneId" value={scene.id} />
									<button
										class="icon-btn sm"
										type="submit"
										title="Restore scene"
										aria-label="Restore scene"
									>
										<Icon name="restore" size={12} />
									</button>
								</form>
								<form
									method="POST"
									action={selectedSceneId
										? `?scene=${selectedSceneId}&/destroyScene`
										: '?/destroyScene'}
									onsubmit={confirmSubmit({
										title: 'Delete this scene forever?',
										body: 'It cannot be restored after this.',
										confirmLabel: 'Delete scene',
										danger: true
									})}
								>
									<input type="hidden" name="sceneId" value={scene.id} />
									{@render openSceneField()}
									<button
										class="icon-btn sm danger"
										type="submit"
										title="Delete forever"
										aria-label="Delete forever"
									>
										<Icon name="trash" size={12} />
									</button>
								</form>
							</div>
						{/each}
					</div>
				{/if}
			</div>
		{/if}
	</div>
</div>

<style>
	.row-wrap {
		position: relative;
	}
	.row-more {
		position: absolute;
		right: 4px;
		top: 50%;
		transform: translateY(-50%);
		opacity: 0;
	}
	/* The count moves aside for the button. */
	.row-wrap:is(:hover, :focus-within, :has(> .row-more[aria-expanded='true'])) {
		> .row-more {
			opacity: 1;
		}
		> :not(:last-child) {
			padding-right: 38px;
		}
	}
	/* Nothing hovers on a touch screen. */
	@media (any-pointer: coarse) {
		.row-more {
			opacity: 1;
		}
		.row-wrap > :not(:last-child) {
			padding-right: 38px;
		}
	}
	.scene-row.merge-selected {
		box-shadow: inset 0 0 0 1.5px var(--accent-line);
		border-radius: 6px;
	}
	.chapter-row.as-label:hover {
		background: none;
	}
	/* A read-only review sidebar (the guest) selects but cannot drag, so the
	   default grab cursor would mislead; the author keeps grab, since the author
	   can reorder. */
	.outline.selectable:not(.manageable) .scene-row {
		cursor: pointer;
	}
	.outline-error {
		padding: 0 17px 8px;
	}
</style>
