<script lang="ts">
	import { withQuery } from '#lib/href';
	import type { ResolvedPathname } from '$app/types';
	import { goto, refreshAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { tick, untrack } from 'svelte';
	import { deserialize, type ActionResult } from '$app/forms';
	import { flashActivity } from '#lib/activity.svelte';
	import { closePalette, openPalette, palette } from '#lib/palette.svelte';
	import { modal } from '#lib/modal';
	import { appCommands, desktopApp } from '#lib/desktop-app';
	import { focusMode } from '#lib/focus-mode.svelte';
	import { assistantIntent } from '#lib/assistant.svelte';
	import { openReviewModal } from '#lib/review-modal.svelte';
	import { openNote, openNotes } from '#lib/notes-card.svelte';
	import { openFindReplace } from '#lib/find-replace.svelte';
	import { openNarrate } from '#lib/narrate-modal.svelte';
	import { startSummariesJob } from '#lib/assistant-actions';
	import type { MeaningResult, SearchResult } from '#lib/wire-types';

	// The command palette: Ctrl+K (or the topbar button) opens it; type to
	// search everything you own and to filter the commands that fit where
	// you are; arrows move, Enter runs, Escape closes. Inside a universe with
	// a search index it also searches by meaning, which embeds the query with
	// the writer's paid model, so that search runs on Enter only.

	type Item = {
		label: string;
		sublabel: string | null;
		kind: string;
		passage?: string;
		run: () => void | Promise<void>;
	};

	let query = $state('');
	let results = $state<SearchResult[]>([]);
	let selected = $state(0);
	let inputEl = $state<HTMLInputElement>();
	// The query the shown results are for, and whether the last search failed.
	let resultsQuery = $state('');
	let searchFailed = $state(false);
	let searchTimer: ReturnType<typeof setTimeout> | undefined;
	// Bumped on every search; a stale in-flight fetch checks it and bails.
	let searchSeq = 0;
	let listEl = $state<HTMLDivElement>();

	// By meaning: offered only when the open page's universe has an index.
	let mode = $state<'words' | 'meaning'>('words');
	let meaningUniverseId = $state<string | null>(null);
	let meaningResults = $state<MeaningResult[]>([]);
	let meaningState = $state<'idle' | 'searching' | 'done' | 'error'>('idle');
	let meaningError = $state('');
	// The query the shown meaning results are for; Enter on a changed query
	// searches again, Enter on the same one opens the highlighted scene.
	let meaningQuery = $state('');
	let meaningSeq = 0;
	// Stops the meaning request on its way, so the server stops waiting on the
	// embeddings model when the palette closes or moves on.
	let meaningAbort: AbortController | null = null;
	function stopMeaning() {
		meaningSeq++;
		meaningAbort?.abort();
		meaningAbort = null;
	}

	const TYPE_LABELS: Record<string, string> = {
		universe: 'Universe',
		story: 'Story',
		scene: 'Scene',
		character: 'Character',
		place: 'Place',
		lore: 'Lore',
		note: 'Note',
		passage: 'In the text'
	};

	// Once the palette has handed focus back, so what opens next can too.
	async function afterClose(open: () => void): Promise<void> {
		closePalette();
		await tick();
		open();
	}

	function navigate(href: ResolvedPathname): () => Promise<void> {
		return async () => {
			closePalette();
			await goto(href);
		};
	}

	// Posts one of the story page's form actions (new chapter, new scene)
	// and follows the redirect or refreshes, depending on what it returns.
	function storyAction(storyRef: string, action: string): () => Promise<void> {
		return async () => {
			closePalette();
			let result: ActionResult<Record<string, unknown>, { message?: string }>;
			try {
				const response = await fetch(`/stories/${storyRef}?/${action}`, {
					method: 'POST',
					headers: { 'x-sveltekit-action': 'true' },
					body: new FormData()
				});
				result = deserialize(await response.text());
			} catch {
				flashActivity(
					'failed',
					'That may not have gone through',
					'Look at the story before you try again.'
				);
				return;
			}
			if (result.type === 'failure' || result.type === 'error') {
				const message = result.type === 'error' ? result.error?.message : result.data?.message;
				flashActivity('failed', 'That did not go through', message ?? 'Try again in a moment.');
			} else if (result.type === 'redirect') {
				// eslint-disable-next-line svelte/no-navigation-without-resolve -- the action's own redirect
				await goto(result.location, { refreshAll: true });
			} else {
				await refreshAll();
			}
		};
	}

	// Navigation and action commands that make sense where the user is.
	const commands = $derived.by((): Item[] => {
		const path = page.url.pathname;
		const list: Item[] = [];
		const storyMatch = path.match(/^\/stories\/([^/]+)/);
		const universeMatch = path.match(/^\/universes\/([^/]+)/);
		list.push(
			{
				label: 'New note',
				sublabel: 'Jot something down without leaving this page',
				kind: 'Command',
				run: () => afterClose(() => openNote('new'))
			},
			{
				label: 'Notes',
				sublabel: 'Find or add a note on top of this page',
				kind: 'Command',
				run: () => afterClose(openNotes)
			},
			{
				label: 'All notes',
				sublabel: 'Every note, whatever it belongs to',
				kind: 'Go to',
				run: navigate(resolve('/notes'))
			}
		);
		// Focus mode only exists on the write page itself.
		if (/^\/stories\/[^/]+$/.test(path)) {
			list.push({
				label: focusMode.on ? 'Leave focus mode' : 'Focus mode',
				sublabel: 'Just the prose, nothing else',
				kind: 'Command',
				run: () => {
					focusMode.on = !focusMode.on;
					closePalette();
				}
			});
			list.push({
				label: 'Find and replace in the story',
				sublabel: 'Change a word or phrase in every scene',
				kind: 'Command',
				run: () => {
					closePalette();
					openFindReplace({ chapterId: null });
				}
			});
			// Narrating ahead of time, as from a chapter's row menu: the prompt shows
			// the cost first, or says why it cannot start. Not while a revision is
			// previewed, like the menu.
			if (!page.data.revisionPreview) {
				const chapterId = (page.data.selectedScene as { chapterId: string | null } | null)
					?.chapterId;
				if (chapterId) {
					list.push({
						label: 'Narrate this chapter',
						sublabel: 'Read the open chapter in your service voice and save it',
						kind: 'Command',
						run: () => {
							closePalette();
							openNarrate(chapterId);
						}
					});
				}
				list.push({
					label: 'Narrate the story',
					sublabel: 'Read every scene in your service voice and save it',
					kind: 'Command',
					run: () => {
						closePalette();
						openNarrate(null);
					}
				});
			}
			// The Assistant's quick actions, gated like its other surfaces; the
			// write page's data carries the gate and the open story.
			const assistant = page.data.assistant as
				{ surfacesEnabled: boolean; name: string } | undefined;
			const storyId = (page.data.story as { id: string; slug: string } | undefined)?.id;
			const storySlug = (page.data.story as { id: string; slug: string } | undefined)?.slug;
			const sceneId = (page.data.selectedScene as { id: string } | null | undefined)?.id;
			if (assistant?.surfacesEnabled && storyId && storySlug) {
				list.push(
					{
						label: 'Ask the Assistant',
						sublabel: 'Open the chat on the right',
						kind: 'Command',
						run: () => {
							assistantIntent.pending = { kind: 'focus' };
							closePalette();
						}
					},
					{
						label: 'Catch me up',
						sublabel: 'A recap of the story so far',
						kind: 'Command',
						run: () => {
							assistantIntent.pending = { kind: 'catchup' };
							closePalette();
						}
					},
					{
						label: 'Update summaries',
						sublabel: 'Draft and refresh scene and chapter summaries',
						kind: 'Command',
						run: async () => {
							closePalette();
							await startSummariesJob(storyId);
						}
					}
				);
				list.push({
					label: 'Review with the Assistant',
					sublabel: sceneId
						? 'Comments and suggested edits, by scene, chapter, or story'
						: 'Comments and suggested edits, by chapter or story',
					kind: 'Command',
					run: () => {
						closePalette();
						openReviewModal(sceneId ? { level: 'scene', sceneId } : { level: 'story' });
					}
				});
			}
		}
		if (storyMatch) {
			const storyRef = storyMatch[1];
			list.push(
				{
					label: 'New scene',
					sublabel: null,
					kind: 'Command',
					run: storyAction(storyRef, 'createScene')
				},
				{
					label: 'New chapter',
					sublabel: null,
					kind: 'Command',
					run: storyAction(storyRef, 'createChapter')
				},
				{
					label: 'Write',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/stories/[id]', { id: storyRef }))
				},
				{
					label: 'Read the whole story',
					sublabel: 'Every scene as one continuous document',
					kind: 'Go to',
					run: navigate(withQuery(resolve('/stories/[id]', { id: storyRef }), { view: 'story' }))
				},
				{
					label: 'Preview the story',
					sublabel: 'See how it will look when exported',
					kind: 'Go to',
					run: navigate(withQuery(resolve('/stories/[id]', { id: storyRef }), { view: 'preview' }))
				},
				{
					label: 'Plan this story',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/stories/[id]/plan', { id: storyRef }))
				},
				{
					label: 'Story notes',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/stories/[id]/notes', { id: storyRef }))
				},
				{
					label: 'Story settings',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/stories/[id]/settings/[[section]]', { id: storyRef }))
				},
				{
					label: 'Review feedback',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/stories/[id]/review', { id: storyRef }))
				}
			);
		}
		if (universeMatch) {
			const universeRef = universeMatch[1];
			list.push(
				{
					label: 'Plan this universe',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/universes/[id]/plan', { id: universeRef }))
				},
				{
					label: 'Universe notes',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/universes/[id]/notes', { id: universeRef }))
				},
				{
					label: 'Universe insights',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/universes/[id]/insights', { id: universeRef }))
				},
				{
					label: 'Universe settings',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/universes/[id]/[[section]]', { id: universeRef }))
				}
			);
		}
		list.push(
			{ label: 'Library', sublabel: null, kind: 'Go to', run: navigate(resolve('/')) },
			{
				label: page.data.local ? 'App settings' : 'Account settings',
				sublabel: null,
				kind: 'Go to',
				run: navigate(resolve('/account/[[section]]', {}))
			},
			{ label: 'Help', sublabel: null, kind: 'Go to', run: navigate(resolve('/docs')) }
		);
		const app = desktopApp();
		if (app) {
			if (!page.data.local) {
				list.push({
					label: 'App settings',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/account/[[section]]', { section: 'app' }))
				});
			}
			for (const { command, label } of appCommands(page.data.local)) {
				list.push({
					label,
					sublabel: null,
					kind: 'App',
					run: () => {
						closePalette();
						void app.run(command);
					}
				});
			}
		}
		// The admin sections, for the people who run the instance.
		if (page.data.user?.isAdmin) {
			list.push(
				{
					label: 'Admin: overview',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/admin/[[section]]', {}))
				},
				{
					label: 'Admin: users & access',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/admin/[[section]]', { section: 'users' }))
				},
				{
					label: 'Admin: published',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/admin/published'))
				},
				{
					label: 'Admin: reports',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/admin/reports'))
				},
				{
					label: 'Admin: usage & storage',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/admin/[[section]]', { section: 'usage' }))
				},
				{
					label: 'Admin: backups',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/admin/[[section]]', { section: 'backups' }))
				},
				{
					label: 'Admin: site settings',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/admin/[[section]]', { section: 'instance' }))
				}
			);
		} else if (page.data.user?.isModerator) {
			list.push(
				{
					label: 'Moderation: reports',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/admin/reports'))
				},
				{
					label: 'Moderation: published',
					sublabel: null,
					kind: 'Go to',
					run: navigate(resolve('/admin/published'))
				}
			);
		}
		return list;
	});

	const matchingCommands = $derived(
		commands.filter((command) => command.label.toLowerCase().includes(query.trim().toLowerCase()))
	);

	const meaningItems = $derived.by((): Item[] =>
		meaningResults.map((result) => ({
			label: result.sceneTitle ?? 'Untitled scene',
			sublabel: result.storyTitle,
			kind: 'Scene',
			passage: result.passage,
			// The search endpoint builds each href as an app path.
			run: navigate(result.href as ResolvedPathname)
		}))
	);

	const wordItems = $derived.by((): Item[] => [
		...matchingCommands,
		...results.map((result) => ({
			label: result.label,
			sublabel: result.sublabel,
			kind: TYPE_LABELS[result.type] ?? result.type,
			// A text match carries the search along, so the editor can select
			// the occurrence it lands on.
			// The search endpoint builds each href as an app path.
			run:
				result.type === 'note'
					? () => afterClose(() => openNote(result.id!))
					: navigate(
							result.type === 'passage'
								? withQuery(result.href as ResolvedPathname, { find: query.trim() })
								: (result.href as ResolvedPathname)
						)
		}))
	]);

	const items = $derived(mode === 'meaning' ? meaningItems : wordItems);
	// The results still shown, if any, are those of an earlier query.
	const searching = $derived(query.trim() !== resultsQuery);
	// Enter searches by meaning until the shown results are for the query.
	const meaningPending = $derived(
		mode === 'meaning' && (query.trim() !== meaningQuery || meaningState !== 'done')
	);

	// Which universe the open page belongs to, for the meaning search.
	let checkSeq = 0;
	async function checkMeaning() {
		const seq = ++checkSeq;
		meaningUniverseId = null;
		const path = page.url.pathname;
		const storyRef = path.match(/^\/stories\/([^/]+)/)?.[1];
		const universeRef = path.match(/^\/universes\/([^/]+)/)?.[1];
		if (!storyRef && !universeRef) return;
		const params: Record<string, string> = storyRef
			? { story: storyRef }
			: { universe: universeRef! };
		const response = await fetch(`/api/search/meaning?${new URLSearchParams(params)}`).catch(
			() => null
		);
		if (!response?.ok) return;
		const data = (await response.json().catch(() => null)) as { universeId: string | null } | null;
		if (seq !== checkSeq || !palette.open) return;
		meaningUniverseId = data?.universeId ?? null;
	}

	function setMode(next: 'words' | 'meaning') {
		mode = next;
		selected = 0;
		inputEl?.focus();
		if (next === 'words') {
			// Likewise a meaning search still on its way must not land in the
			// words list. Enter in meaning mode runs it again.
			stopMeaning();
			if (meaningState === 'searching') meaningState = 'idle';
			search();
		} else {
			// A words search still on its way must not land and move the
			// highlight in the meaning list.
			clearTimeout(searchTimer);
			searchSeq++;
		}
	}

	async function searchByMeaning() {
		const value = query.trim();
		if (!value || !meaningUniverseId) return;
		stopMeaning();
		const seq = meaningSeq;
		const abort = new AbortController();
		meaningAbort = abort;
		meaningQuery = value;
		meaningState = 'searching';
		meaningError = '';
		meaningResults = [];
		const response = await fetch('/api/search/meaning', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ universeId: meaningUniverseId, query: value }),
			signal: abort.signal
		}).catch(() => null);
		const data = response ? await response.json().catch(() => null) : null;
		if (seq !== meaningSeq) return;
		meaningAbort = null;
		if (!response?.ok || !data) {
			meaningState = 'error';
			meaningError = response
				? (data?.message ?? 'Could not search. Try again in a moment.')
				: 'Could not search. Check your connection and try again.';
			return;
		}
		meaningResults = data.results;
		meaningState = 'done';
		selected = 0;
	}

	function search() {
		clearTimeout(searchTimer);
		if (mode === 'meaning') return;
		// The matching commands change as you type, so the highlight starts over.
		selected = 0;
		const value = query.trim();
		if (value === '') {
			searchSeq++;
			results = [];
			resultsQuery = '';
			searchFailed = false;
			selected = 0;
			return;
		}
		searchTimer = setTimeout(async () => {
			// A sequence guard: a slow response for an earlier query must not land
			// after a faster one for a later query and replace newer results.
			const seq = ++searchSeq;
			const data = await fetch(`/api/search?q=${encodeURIComponent(value)}`)
				.then((response) => (response.ok ? response.json() : null))
				.catch(() => null);
			if (seq !== searchSeq) return;
			searchFailed = !data;
			resultsQuery = value;
			results = data?.results ?? [];
			selected = 0;
		}, 150);
	}

	function onGlobalKey(event: KeyboardEvent) {
		if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
			event.preventDefault();
			if (palette.open) closePalette();
			else openPalette();
		}
	}

	function onPaletteKey(event: KeyboardEvent) {
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			selected = Math.max(Math.min(selected + 1, items.length - 1), 0);
		} else if (event.key === 'ArrowUp') {
			event.preventDefault();
			selected = Math.max(selected - 1, 0);
		} else if (event.key === 'Enter') {
			event.preventDefault();
			if (meaningPending) {
				if (meaningState !== 'searching') void searchByMeaning();
			} else if (mode === 'meaning' || selected < matchingCommands.length || !searching) {
				void items[selected]?.run();
			}
		}
	}

	$effect(() => {
		if (palette.open) {
			query = '';
			results = [];
			resultsQuery = '';
			searchFailed = false;
			selected = 0;
			mode = 'words';
			stopMeaning();
			meaningResults = [];
			meaningState = 'idle';
			meaningError = '';
			meaningQuery = '';
			inputEl?.focus();
			// Untracked: it reads the page address, and re-running this reset on a
			// navigation would undo what a jump from the palette just did.
			void untrack(checkMeaning);
		} else stopMeaning();
	});

	// Keep the highlighted result visible: past a screenful the keyboard
	// selection would otherwise scroll out of the list while Enter still ran it.
	$effect(() => {
		void selected;
		listEl?.querySelector('.menu-item.active')?.scrollIntoView({ block: 'nearest' });
	});
</script>

<svelte:window onkeydown={onGlobalKey} />

{#if palette.open}
	<div
		class="modal-backdrop top"
		role="presentation"
		onclick={(event) => {
			if (event.target === event.currentTarget) closePalette();
		}}
	>
		<div
			class="modal-panel modal-lg"
			role="dialog"
			aria-modal="true"
			aria-label="Command palette"
			use:modal={{ close: closePalette, initialFocus: '.modal-search' }}
		>
			<div class="modal-head searching">
				<input
					bind:this={inputEl}
					bind:value={query}
					oninput={search}
					onkeydown={onPaletteKey}
					class="modal-search"
					type="text"
					placeholder={mode === 'meaning'
						? 'Describe a moment, then press Enter'
						: 'Search, or type a command...'}
					aria-label={mode === 'meaning' ? 'Search by meaning' : 'Search everything'}
					maxlength={mode === 'meaning' ? 500 : undefined}
					role="combobox"
					aria-expanded="true"
					aria-controls="palette-results"
					aria-activedescendant={items.length > 0 ? `palette-option-${selected}` : undefined}
				/>
				{#if meaningUniverseId}
					<div class="seg palette-mode" role="group" aria-label="Search by">
						<button
							class="seg-btn"
							class:active={mode === 'words'}
							type="button"
							aria-pressed={mode === 'words'}
							onclick={() => setMode('words')}
						>
							Words
						</button>
						<button
							class="seg-btn"
							class:active={mode === 'meaning'}
							type="button"
							aria-pressed={mode === 'meaning'}
							onclick={() => setMode('meaning')}
						>
							Meaning
						</button>
					</div>
				{/if}
			</div>
			<div
				class="modal-body rows"
				id="palette-results"
				role="listbox"
				aria-label="Results"
				bind:this={listEl}
			>
				{#each items as item, index (index)}
					<button
						class="menu-item"
						class:active={index === selected}
						id="palette-option-{index}"
						role="option"
						aria-selected={index === selected}
						tabindex="-1"
						type="button"
						onmouseenter={() => (selected = index)}
						onclick={() => void item.run()}
					>
						<span class="palette-kind">{item.kind}</span>
						<span class="palette-label">{item.label}</span>
						{#if item.sublabel}
							<span class="palette-sub">{item.sublabel}</span>
						{/if}
						{#if item.passage}
							<span class="palette-passage">{item.passage}</span>
						{/if}
					</button>
				{/each}
				{#if mode === 'meaning' && meaningState === 'error'}
					<div class="empty-state tight" role="alert">
						<p class="empty-state-text">{meaningError}</p>
					</div>
				{:else if mode === 'meaning' && meaningState === 'searching'}
					<div class="empty-state tight" role="status">
						<p class="empty-state-text">Searching...</p>
					</div>
				{:else if mode === 'meaning' && items.length === 0}
					<div class="empty-state tight">
						<p class="empty-state-text">
							{meaningState === 'done' && !meaningPending
								? 'No scenes found.'
								: 'Describe what happens in the scene you are looking for, such as "someone lies to protect a friend", and press Enter.'}
						</p>
					</div>
				{:else if mode === 'words' && searchFailed}
					<div class="empty-state tight" role="alert">
						<p class="empty-state-text">Could not search. Try again in a moment.</p>
					</div>
				{:else if items.length === 0}
					<div class="empty-state tight">
						<p class="empty-state-text">{searching ? 'Searching...' : 'Nothing matches.'}</p>
					</div>
				{/if}
			</div>
			<div class="modal-foot">
				<div class="modal-foot-note">
					<span><kbd>&uarr;</kbd><kbd>&darr;</kbd> to choose</span>
					<span><kbd>Enter</kbd> to {meaningPending ? 'search' : 'open'}</span>
					<span><kbd>Esc</kbd> to close</span>
				</div>
			</div>
		</div>
	</div>
{/if}

<style>
	/* Row content only: the overlay, the rows and the footer come from the
	   modal, menu-item and empty-state primitives. */
	.palette-kind {
		flex: 0 0 72px;
		font-size: var(--text-micro);
		letter-spacing: 0.07em;
		text-transform: uppercase;
		color: var(--text-faint);
	}
	.palette-label {
		font-weight: 550;
	}
	.palette-sub {
		color: var(--text-faint);
		font-size: var(--text-sm);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.palette-mode {
		flex: none;
	}
	/* The matching passage, on its own line under the scene and story. */
	.menu-item:has(.palette-passage) {
		flex-wrap: wrap;
	}
	.palette-passage {
		flex-basis: 100%;
		padding-left: 80px;
		color: var(--text-muted);
		font-size: var(--text-sm);
		line-height: 1.45;
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}
	.modal-foot-note {
		gap: 14px;
	}
	.modal-foot-note kbd {
		margin-right: 2px;
	}
</style>
