<script lang="ts" module>
	// The menu of a sidebar row, from its button or a right-click: chapter tools or
	// the scene actions.
	import type { ChapterRole } from '#lib/chapter-role';
	export type RowMenuTarget =
		| { kind: 'chapter'; id: string; index: number; role: ChapterRole | null }
		// The two moves are null where the scene has nowhere to go.
		| {
				kind: 'scene';
				id: string;
				moveUp: (() => void) | null;
				moveDown: (() => void) | null;
		  };
	export type RowMenuState = {
		x: number;
		y: number;
		target: RowMenuTarget;
		// The row's menu button, when that opened it.
		trigger: HTMLElement | null;
	};

	// Where a row's context menu opens. A keyboard-invoked context menu
	// (Shift+F10) reports (0,0); it is anchored to the row instead of dropped in
	// the corner. The button's menu goes below it (or above, see `top`).
	// Null when the button of the open menu is pressed again, which closes it.
	export function rowMenuAt(
		event: MouseEvent,
		target: RowMenuTarget,
		open: RowMenuState | null
	): RowMenuState | null {
		event.preventDefault();
		const from = event.currentTarget as HTMLElement;
		const trigger = event.type === 'click' ? from : null;
		if (trigger && trigger === open?.trigger) return null;
		if (trigger || (event.clientX === 0 && event.clientY === 0)) {
			const rect = from.getBoundingClientRect();
			return { x: rect.left, y: rect.bottom, target, trigger };
		}
		return { x: event.clientX, y: event.clientY, target, trigger };
	}
</script>

<script lang="ts">
	import { confirmSubmit } from '#lib/confirm.svelte';
	import type { SvelteSet } from 'svelte/reactivity';
	import { enhance } from '#lib/enhance';
	import Icon from './Icon.svelte';
	import { dismiss } from '#lib/dismiss';
	import { menu as menuKeys } from '#lib/menu';
	import { CHAPTER_ROLES, CHAPTER_ROLE_LABELS, REGULAR_CHAPTER_LABEL } from '#lib/chapter-role';

	let {
		menu,
		chapterCount,
		assistantEnabled,
		selectedSceneId,
		mergeSelection,
		onClose,
		onRenameChapter,
		onOpenReview,
		onSuggestSplit,
		onSceneSummary,
		onDraftScene,
		onDraftChapter,
		onDuplicateScene,
		onMergeSelected,
		onFindReplace,
		onNarrateChapter
	}: {
		menu: RowMenuState;
		chapterCount: number;
		assistantEnabled: boolean;
		// Sidebar actions reload the page; carrying the open scene keeps it open.
		selectedSceneId: string | null;
		// Shared with the outline, which highlights the picked rows.
		mergeSelection: SvelteSet<string>;
		onClose: (refocus?: boolean) => void;
		onRenameChapter: (chapterId: string) => void;
		// Opens the review modal for the picked scene or chapter.
		onOpenReview: (request: { sceneId?: string; chapterId?: string }) => void;
		// Write only: Review's Assistant tab cannot confirm a split proposal.
		onSuggestSplit?: (sceneId: string) => void;
		// Write only: shows the scene's summary, to have it written again.
		onSceneSummary?: (sceneId: string) => void;
		// Write only: opens the scene draft form in the Assistant panel.
		onDraftScene?: (sceneId: string) => void;
		// Write only: opens the chapter draft form in the Assistant panel.
		onDraftChapter?: (chapterId: string) => void;
		onDuplicateScene: (sceneId: string) => void;
		onMergeSelected: () => void;
		// Write only: opens find and replace across the chapter.
		onFindReplace?: (chapterId: string) => void;
		// Write only: asks before narrating the chapter ahead of time.
		onNarrateChapter?: (chapterId: string) => void;
	} = $props();

	const target = $derived(menu.target);

	// Kept inside the window: opened low, the last items (Delete) fell off it.
	let width = $state(0);
	let height = $state(0);
	// Never over its own button: a second tap must close the menu, not pick
	// the item that landed under the finger.
	const top = $derived(
		menu.trigger && menu.y + height + 8 > window.innerHeight
			? menu.trigger.getBoundingClientRect().top - height
			: menu.y
	);

	// A flyout moves back by as much as it would fall off the window.
	function fitSubmenu(node: HTMLElement) {
		const rect = node.getBoundingClientRect();
		const below = rect.bottom + 8 - window.innerHeight;
		if (below > 0) node.style.marginTop = `${-below}px`;
		const beside = rect.right + 8 - window.innerWidth;
		if (beside > 0) node.style.marginLeft = `${-beside}px`;
	}

	// Management forms refresh in place rather than reloading the page; the menu
	// closes once the action lands. The two confirm-guarded forms (delete chapter,
	// delete forever) keep the plain submit, where a reload is fine.
	const closeAfter = () => async (result: { update: () => Promise<void> }) => {
		await result.update();
		onClose();
	};

	// The flyout open inside the menu, if any.
	let subOpen = $state<'assistant' | 'role' | null>(null);
	// Hover is the mouse's alone: a tap would open the flyout here, and close it
	// again with its click.
	function hoverSub(event: PointerEvent, sub: 'assistant' | 'role') {
		if (event.pointerType === 'mouse') subOpen = sub;
	}
	function leaveSub(event: PointerEvent & { currentTarget: HTMLElement }) {
		// Keyboard focus inside the flyout keeps it open.
		if (event.pointerType === 'mouse' && !event.currentTarget.contains(document.activeElement))
			subOpen = null;
	}
	const roleChoices = [
		{ value: '', label: REGULAR_CHAPTER_LABEL },
		...CHAPTER_ROLES.map((role) => ({ value: role, label: CHAPTER_ROLE_LABELS[role] }))
	];

	function toggleMergeSelection(sceneId: string) {
		if (mergeSelection.has(sceneId)) mergeSelection.delete(sceneId);
		else mergeSelection.add(sceneId);
		onClose();
	}
</script>

{#snippet openSceneField()}
	{#if selectedSceneId}
		<input type="hidden" name="openSceneId" value={selectedSceneId} />
	{/if}
{/snippet}

<div
	class="row-menu popover"
	role="menu"
	use:dismiss={{ trigger: menu.trigger, close: () => onClose(), refocus: () => onClose(true) }}
	use:menuKeys={{ close: () => onClose(), refocus: () => onClose(true) }}
	bind:offsetWidth={width}
	bind:offsetHeight={height}
	style:left="max(8px, min({menu.x}px, 100vw - {width + 8}px))"
	style:top="max(8px, min({top}px, 100dvh - {height + 8}px))"
>
	{#if target.kind === 'chapter'}
		<button
			class="menu-item"
			type="button"
			role="menuitem"
			onclick={() => onRenameChapter(target.id)}
		>
			<Icon name="pencil" size={13} /> Rename chapter
		</button>
		{#if onFindReplace}
			<button
				class="menu-item"
				type="button"
				role="menuitem"
				onclick={() => onFindReplace(target.id)}
			>
				<Icon name="search" size={13} /> Find and replace in chapter...
			</button>
		{/if}
		{#if onNarrateChapter}
			<button
				class="menu-item"
				type="button"
				role="menuitem"
				onclick={() => onNarrateChapter(target.id)}
			>
				<Icon name="volume" size={13} /> Narrate chapter...
			</button>
		{/if}
		{#if assistantEnabled}
			<div
				class="row-sub"
				role="presentation"
				onpointerenter={(event) => hoverSub(event, 'assistant')}
				onpointerleave={leaveSub}
			>
				<button
					class="menu-item row-sub-trigger"
					type="button"
					role="menuitem"
					aria-haspopup="menu"
					aria-expanded={subOpen === 'assistant'}
					onclick={() => (subOpen = subOpen === 'assistant' ? null : 'assistant')}
				>
					<span class="row-sub-label"><Icon name="sparkles" size={13} /> Assistant</span>
					<Icon name="chevron" size={12} />
				</button>
				{#if subOpen === 'assistant'}
					<div use:fitSubmenu class="row-submenu popover" role="menu">
						<button
							class="menu-item"
							type="button"
							role="menuitem"
							onclick={() => onOpenReview({ chapterId: target.id })}
						>
							Review with the Assistant...
						</button>
						{#if onDraftChapter}
							<button
								class="menu-item"
								type="button"
								role="menuitem"
								onclick={() => onDraftChapter(target.id)}
							>
								Draft this chapter...
							</button>
						{/if}
					</div>
				{/if}
			</div>
		{/if}
		<div
			class="row-sub"
			role="presentation"
			onpointerenter={(event) => hoverSub(event, 'role')}
			onpointerleave={leaveSub}
		>
			<button
				class="menu-item row-sub-trigger"
				type="button"
				role="menuitem"
				aria-haspopup="menu"
				aria-expanded={subOpen === 'role'}
				onclick={() => (subOpen = subOpen === 'role' ? null : 'role')}
			>
				<span class="row-sub-label"><Icon name="chapter" size={13} /> Chapter type</span>
				<Icon name="chevron" size={12} />
			</button>
			{#if subOpen === 'role'}
				<div use:fitSubmenu class="row-submenu popover" role="menu" aria-label="Chapter type">
					{#each roleChoices as choice (choice.value)}
						{@const current = (target.role ?? '') === choice.value}
						<form method="POST" action="?/setChapterRole" use:enhance={closeAfter}>
							<input type="hidden" name="chapterId" value={target.id} />
							<input type="hidden" name="role" value={choice.value} />
							{@render openSceneField()}
							<button
								class="menu-item role-choice"
								type="submit"
								role="menuitemradio"
								aria-checked={current}
							>
								<span>{choice.label}</span>
								{#if current}<Icon name="check" size={13} />{/if}
							</button>
						</form>
					{/each}
				</div>
			{/if}
		</div>
		<form method="POST" action="?/moveChapter" use:enhance={closeAfter}>
			<input type="hidden" name="chapterId" value={target.id} />
			<input type="hidden" name="direction" value="up" />
			{@render openSceneField()}
			<button class="menu-item turn-up" type="submit" role="menuitem" disabled={target.index === 0}>
				<Icon name="chevron" size={13} /> Move up
			</button>
		</form>
		<form method="POST" action="?/moveChapter" use:enhance={closeAfter}>
			<input type="hidden" name="chapterId" value={target.id} />
			<input type="hidden" name="direction" value="down" />
			{@render openSceneField()}
			<button
				class="menu-item turn-down"
				type="submit"
				role="menuitem"
				disabled={target.index === chapterCount - 1}
			>
				<Icon name="chevron" size={13} /> Move down
			</button>
		</form>
		<form
			method="POST"
			action="?/deleteChapter"
			onsubmit={confirmSubmit({
				title: 'Delete this chapter?',
				body: 'Its scenes move to Unfiled scenes.',
				confirmLabel: 'Delete chapter',
				danger: true
			})}
		>
			<input type="hidden" name="chapterId" value={target.id} />
			{@render openSceneField()}
			<button class="menu-item danger" type="submit" role="menuitem">
				<Icon name="trash" size={13} /> Delete chapter
			</button>
		</form>
	{:else}
		{@const pickedForMerge = mergeSelection.has(target.id)}
		<button
			class="menu-item"
			type="button"
			role="menuitem"
			onclick={() => toggleMergeSelection(target.id)}
		>
			<Icon name="plus" size={13} />
			{pickedForMerge ? 'Unselect for merging' : 'Select for merging'}
		</button>
		<button
			class="menu-item"
			type="button"
			role="menuitem"
			onclick={() => onDuplicateScene(target.id)}
		>
			<Icon name="copy" size={13} /> Duplicate scene
		</button>
		{#each [{ label: 'Move up', move: target.moveUp, turn: 'turn-up' }, { label: 'Move down', move: target.moveDown, turn: 'turn-down' }] as item (item.label)}
			<button
				class="menu-item {item.turn}"
				type="button"
				role="menuitem"
				disabled={!item.move}
				onclick={() => {
					// Closing takes the target, and the item with it.
					const move = item.move;
					onClose(true);
					move?.();
				}}
			>
				<Icon name="chevron" size={13} />
				{item.label}
			</button>
		{/each}
		{#if assistantEnabled}
			<div
				class="row-sub"
				role="presentation"
				onpointerenter={(event) => hoverSub(event, 'assistant')}
				onpointerleave={leaveSub}
			>
				<button
					class="menu-item row-sub-trigger"
					type="button"
					role="menuitem"
					aria-haspopup="menu"
					aria-expanded={subOpen === 'assistant'}
					onclick={() => (subOpen = subOpen === 'assistant' ? null : 'assistant')}
				>
					<span class="row-sub-label"><Icon name="sparkles" size={13} /> Assistant</span>
					<Icon name="chevron" size={12} />
				</button>
				{#if subOpen === 'assistant'}
					<div use:fitSubmenu class="row-submenu popover" role="menu">
						<button
							class="menu-item"
							type="button"
							role="menuitem"
							onclick={() => onOpenReview({ sceneId: target.id })}
						>
							Review with the Assistant...
						</button>
						{#if onSuggestSplit}
							<button
								class="menu-item"
								type="button"
								role="menuitem"
								onclick={() => onSuggestSplit(target.id)}
							>
								Suggest where to split
							</button>
						{/if}
						{#if onSceneSummary}
							<button
								class="menu-item"
								type="button"
								role="menuitem"
								onclick={() => onSceneSummary(target.id)}
							>
								Scene summary...
							</button>
						{/if}
						{#if onDraftScene}
							<button
								class="menu-item"
								type="button"
								role="menuitem"
								onclick={() => onDraftScene(target.id)}
							>
								Draft this scene...
							</button>
						{/if}
					</div>
				{/if}
			</div>
		{/if}
		{#if pickedForMerge && mergeSelection.size >= 2}
			<button class="menu-item" type="button" role="menuitem" onclick={onMergeSelected}>
				<Icon name="chapter" size={13} /> Merge {mergeSelection.size} scenes
			</button>
		{/if}
		{#if mergeSelection.size > 0}
			<button
				class="menu-item"
				type="button"
				role="menuitem"
				onclick={() => {
					mergeSelection.clear();
					onClose();
				}}
			>
				Clear merge selection
			</button>
		{/if}
		<form method="POST" action="?/deleteScene" use:enhance={closeAfter}>
			<input type="hidden" name="sceneId" value={target.id} />
			{@render openSceneField()}
			<button class="menu-item danger" type="submit" role="menuitem">
				<Icon name="trash" size={13} /> Delete scene
			</button>
		</form>
	{/if}
</div>

<style>
	/* Skin from the shared .popover / .menu-item (menus.css); only the
	   positioning and the flyout structure stay here. */
	.row-menu {
		position: fixed;
		z-index: 60;
		min-width: 170px;
	}
	/* The Assistant flyout, the editor selection menu's submenu pattern. */
	.row-sub {
		position: relative;
	}
	.row-sub-trigger {
		justify-content: space-between;
	}
	.row-sub-label {
		display: inline-flex;
		align-items: center;
		gap: 8px;
	}
	.row-submenu {
		position: absolute;
		left: calc(100% - 2px);
		top: -7px;
		min-width: 180px;
		z-index: 61;
	}
	.role-choice {
		justify-content: space-between;
	}
	.turn-up :global(svg) {
		transform: rotate(-90deg);
	}
	.turn-down :global(svg) {
		transform: rotate(90deg);
	}
</style>
