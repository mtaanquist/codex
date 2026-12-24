<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import type { ResolvedPathname } from '$app/types';
	import AppBar from '#lib/components/AppBar.svelte';
	import SceneEditor, { type SaveStatus } from '#lib/components/SceneEditor.svelte';
	import { withQuery } from '#lib/href';
	import { idbCopyStore, type CopyRow } from '#lib/offline-copy';
	import {
		offlineStory,
		pageFrom,
		readingOrder,
		stepMove,
		type OfflineStory
	} from '#lib/offline-view';
	import { idbOutbox, newId, queueOp } from '#lib/outbox';
	import { refreshSyncStatus } from '#lib/sync-status.svelte';
	import type { SyncOp } from '#lib/server/sync-ops';
	import { MAX_TITLE } from '#lib/record-fields';
	import { MAX_COMMENT_LENGTH } from '#lib/review-shape';

	// The library and the story page with no connection (#2053), read from the
	// copy kept on this device (offline-copy.ts). The service worker opens this
	// page for a page load that finds no connection, at the address asked for,
	// and the app comes here instead of a page it cannot load. Write: scene
	// text and titles, and the scenes and chapters themselves; Review: replies,
	// resolving, suggestions; Plan: read only. Each change is queued in the
	// outbox (outbox.ts) and sent once the connection is back.

	const account = $derived(page.data.user?.id ?? null);

	// Where to go: ?story=&scene=&pane=, or from=, the address of a page load
	// that found no connection (the service worker sends it here).
	const at = $derived.by(() => {
		const query = page.url.searchParams;
		const from = query.get('from');
		if (from === null) {
			return { story: query.get('story'), scene: query.get('scene'), pane: query.get('pane') };
		}
		return pageFrom(from, page.url.origin, resolve('/'));
	});
	const pane = $derived(at.pane === 'review' || at.pane === 'plan' ? at.pane : 'write');

	const here = (query: Record<string, string | null>) =>
		withQuery(resolve('/offline-app'), query) as ResolvedPathname;

	let stories = $state<{ id: string; slug: string; title: string; universe: string }[] | null>(
		null
	);
	let story = $state<OfflineStory | null | undefined>(undefined);
	// Bumped after each queued change, to read the story again.
	let changed = $state(0);
	let saveStatus = $state<SaveStatus>('idle');
	let editor = $state<SceneEditor>();
	// What the last try to reach the server found, for the live region.
	let news = $state('');

	async function storyRows(key: string): Promise<CopyRow[]> {
		let rows = await idbCopyStore.story(account!, key);
		if (rows.length > 0) return rows;
		// Addressed by slug: find its id.
		const found = (await idbCopyStore.list(account!, 'stories')).find(
			(row) => row.value.slug === key
		);
		return found ? await idbCopyStore.story(account!, found.id) : [];
	}

	$effect(() => {
		void changed;
		void at.story;
		if (!account) return;
		void refreshSyncStatus(account);
		void load();
	});

	// Reads the story (or the library) from the device again.
	async function load() {
		const key = at.story;
		if (!account) return;
		if (!key) return loadLibrary();
		try {
			const rows = await storyRows(key);
			const storyId = rows.find((row) => row.kind === 'stories')?.id ?? key;
			const ops = (await idbOutbox.ops(account)).map((q) => q.op);
			story = offlineStory(storyId, rows, ops);
		} catch {
			story = null;
		}
	}

	async function loadLibrary() {
		try {
			const universes = await idbCopyStore.list(account!, 'universes');
			const live = new Map(
				universes.filter((u) => !u.value.deletedAt).map((u) => [u.id, String(u.value.name)])
			);
			stories = (await idbCopyStore.list(account!, 'stories'))
				.filter((row) => !row.value.deletedAt && live.has(String(row.value.universeId)))
				.map((row) => ({
					id: row.id,
					slug: String(row.value.slug),
					title: String(row.value.title ?? 'Untitled story'),
					universe: live.get(String(row.value.universeId))!
				}))
				.sort((a, b) => a.universe.localeCompare(b.universe) || a.title.localeCompare(b.title));
		} catch {
			stories = [];
		}
	}

	const scenes = $derived(story ? readingOrder(story) : []);
	const scene = $derived(
		story && at.scene && story.scenes.get(at.scene)?.trashed === false
			? story.scenes.get(at.scene)!
			: scenes[0]
	);
	const trashed = $derived(story ? [...story.scenes.values()].filter((s) => s.trashed) : []);

	// Replies on their way to the queue, so a second Enter does not queue one twice.
	const sending: Record<string, boolean> = {};

	// Throws when the change could not be kept; queued() says so instead.
	async function queue(op: Record<string, unknown>) {
		if (!account || !story) return;
		await queueOp(account, { id: newId(), storyId: story.id, ...op } as SyncOp);
		changed++;
		void refreshSyncStatus(account);
		// A reply posted after the connection came back: on to the story now.
		if (navigator.onLine) void back();
	}

	// A change with nothing of the writer's to keep but the click itself.
	async function queued(op: Record<string, unknown>): Promise<boolean> {
		try {
			await queue(op);
			return true;
		} catch {
			news =
				'That change could not be kept on this device (its storage may be full). Try again, or make it once you are online.';
			return false;
		}
	}

	async function newScene(chapterId: string | null) {
		const sceneId = newId();
		if (!(await queued({ type: 'scene.create', sceneId, chapterId }))) return;
		await goto(here({ story: story!.id, scene: sceneId }));
	}

	// As in the story outline: a new chapter is untitled, and is renamed in place.
	const newChapter = () => queued({ type: 'chapter.create', chapterId: newId() });

	// The chapter whose name field shows.
	let renaming = $state<string | null>(null);
	async function renameChapter(chapterId: string, title: string) {
		const seen = story!.chapters.find((chapter) => chapter.id === chapterId)?.title ?? '';
		if (title.trim())
			await queued({ type: 'chapter.rename', chapterId, title: title.trim(), seen });
		renaming = null;
		// Back to the button that opened the field.
		await tick();
		document.getElementById(`rename-${chapterId}`)?.focus();
	}

	function moveChapter(index: number, direction: -1 | 1) {
		const chapters = story!.chapters;
		const others = chapters.filter((_, i) => i !== index);
		const to = index + direction;
		if (to < 0 || to >= chapters.length) return;
		void queued({
			type: 'chapter.move',
			chapterId: chapters[index].id,
			afterId: to === 0 ? null : others[to - 1].id
		});
	}

	function moveScene(sceneId: string, direction: -1 | 1) {
		const to = stepMove(story!, sceneId, direction);
		if (to) void queued({ type: 'scene.move', sceneId, ...to });
	}

	// Whether Codex's server answers, not only the network: the worker also
	// sends a page here when the server is down.
	const reachable = () =>
		fetch(resolve('/healthz'), { cache: 'no-store' }).then(
			(response) => response.ok,
			() => false
		);

	// Once per page in this tab: one whose load fails comes straight back here.
	function firstTry(from: string): boolean {
		try {
			if (sessionStorage.getItem('codex:offline-tried') === from) return false;
			sessionStorage.setItem('codex:offline-tried', from);
			return true;
		} catch {
			return false;
		}
	}

	// Back online: hand over to the page this one stands for, with a full load.
	// Its editor restores the unsaved copy and the layout sends the outbox, as
	// on any page. Stays while a reply or a chapter name is half written, so it is not lost.
	let leaving = false;
	async function back({ say = false } = {}) {
		if (!account || leaving) return;
		if (!(await reachable())) {
			if (say) news = 'Codex still cannot reach its server. Your changes stay on this device.';
			return;
		}
		if (drafting()) {
			news =
				'Back online. Post or clear your reply, or save the chapter name, then open the story.';
			return;
		}
		leaving = true;
		const kept = editor ? await editor.keepOnDevice() : true;
		if (kept === 'busy') {
			leaving = false;
			news = 'Back online. Codex opens the page once you pause typing.';
			setTimeout(() => void back(), 2000);
			return;
		}
		if (!kept) {
			leaving = false;
			news =
				'Back online, but your text could not be kept on this device, so this page stays open. Copy your text before you leave.';
			return;
		}
		// A full page load follows: the new page takes focus from the top, as any load.
		news = 'Back online. Opening the page...';
		location.assign(
			at.from ??
				(at.story && story
					? withQuery(
							pane === 'review'
								? resolve('/stories/[id]/review', { id: story.id })
								: pane === 'plan'
									? resolve('/stories/[id]/plan', { id: story.id })
									: resolve('/stories/[id]', { id: story.id }),
							{ scene: scene?.id ?? null }
						)
					: resolve('/'))
		);
		// Still here (the load was stopped): the next try may go.
		setTimeout(() => (leaving = false), 5000);
	}

	onMount(() => {
		const online = () => void back();
		window.addEventListener('online', online);
		// No online event when the network stayed up and the server came back.
		const retry = () => navigator.onLine && void back();
		const timer = setInterval(retry, 30_000);
		// Nor when it came back while this page was still loading: with only the
		// notice of a page that needs a connection here, try again soon.
		const soon = setTimeout(() => {
			if (at.from && !leaving && navigator.onLine && firstTry(at.from)) void back();
		}, 2000);
		return () => {
			window.removeEventListener('online', online);
			clearTimeout(soon);
			clearInterval(timer);
		};
	});

	let reply = $state<Record<string, string>>({});
	// A half-written reply, or an open chapter name field.
	const drafting = () => renaming !== null || Object.values(reply).some((text) => text?.trim());
	const review = $derived(scene && story ? story.reviews.get(scene.id) : undefined);
	const crumbs = $derived([
		{ kind: 'link' as const, label: 'Library', href: here({}) },
		...(story ? [{ kind: 'text' as const, label: story.title }] : [])
	]);
</script>

<svelte:head>
	<title>{story?.title ?? 'Your library'} (offline) - Codex</title>
</svelte:head>

<div class="page-shell">
	<!-- The editor's pill only while it is open; else what waits on the device. -->
	<AppBar {crumbs} saveStatus={at.story && pane === 'write' ? saveStatus : 'idle'} pill="Offline" />
	<main id="main" class="page-body">
		<div class="page-container offline">
			<p class="offline-note" role="note">
				You are offline. Your stories are kept on this device, and your changes are sent when the
				connection is back. Offline you can write, add, move and trash scenes and chapters, and
				answer review notes; the plan is read only. The Assistant, Insights, publishing, images,
				search, settings and deleting for good need a connection.
				<button type="button" class="btn btn-sm btn-secondary" onclick={() => back({ say: true })}>
					Try again
				</button>
			</p>
			<!-- Present from the start, so what it says is announced. -->
			<p class="offline-meta" role="status">{news}</p>

			{#if !account}
				<p>Sign in to see your stories.</p>
			{:else if at.from}
				<div class="empty-state">
					<p class="empty-state-text">This page needs a connection.</p>
					<a class="btn btn-primary empty-state-action" href={here({})}>Open your library</a>
				</div>
			{:else if !at.story}
				<h1 class="page-title">Your library</h1>
				{#if stories && stories.length === 0}
					<p class="empty-state-text">
						No stories are kept on this device yet. They are copied here while you are online,
						unless you signed in on a shared computer.
					</p>
				{/if}
				<ul class="offline-list">
					{#each stories ?? [] as item (item.id)}
						<li>
							<a href={here({ story: item.id })}>{item.title}</a>
							<span class="offline-meta">{item.universe}</span>
						</li>
					{/each}
				</ul>
			{:else if story === null}
				<div class="empty-state">
					<p class="empty-state-text">This story is not kept on this device.</p>
					<a class="btn btn-primary empty-state-action" href={here({})}>Open your library</a>
				</div>
			{:else if story}
				<h1 class="page-title">{story.title}</h1>
				<nav class="offline-tabs" aria-label="Panes">
					{#each [['write', 'Write'], ['review', 'Review'], ['plan', 'Plan']] as [id, label] (id)}
						<a
							href={here({ story: story.id, scene: scene?.id ?? null, pane: id })}
							aria-current={pane === id ? 'page' : undefined}
						>
							{label}
						</a>
					{/each}
				</nav>

				<div class="offline-split">
					<nav class="offline-outline" aria-label="Chapters and scenes">
						{#each [...story.chapters, null] as chapter, index (chapter?.id ?? 'none')}
							{@const ids = story.order.get(chapter?.id ?? null) ?? []}
							{#if chapter || ids.length > 0}
								<section>
									<h2 class="offline-chapter">
										{chapter ? chapter.title || `Chapter ${index + 1}` : 'Not in a chapter'}
									</h2>
									{#if chapter && pane === 'write'}
										{@const name = chapter.title || `Chapter ${index + 1}`}
										{#if renaming === chapter.id}
											<form
												class="offline-actions"
												onsubmit={(event) => {
													event.preventDefault();
													const field = new FormData(event.currentTarget).get('title');
													void renameChapter(chapter.id, String(field ?? ''));
												}}
											>
												<label class="visually-hidden" for="chapter-name">Name of {name}</label>
												<!-- svelte-ignore a11y_autofocus (the field only appears on the rename click) -->
												<input
													id="chapter-name"
													class="input"
													name="title"
													value={chapter.title ?? ''}
													placeholder={name}
													maxlength={MAX_TITLE}
													autofocus
													onkeydown={(e) => {
														if (e.key === 'Escape') void renameChapter(chapter.id, '');
													}}
												/>
												<button class="btn btn-sm btn-secondary" type="submit">Save</button>
											</form>
										{/if}
										<div class="offline-actions">
											<button
												id="rename-{chapter.id}"
												type="button"
												class="btn btn-sm btn-ghost"
												onclick={() => (renaming = chapter.id)}
											>
												Rename<span class="visually-hidden"> {name}</span>
											</button>
											<button
												type="button"
												class="btn btn-sm btn-ghost"
												disabled={index === 0}
												onclick={() => moveChapter(index, -1)}
											>
												Up<span class="visually-hidden">: move {name} up</span>
											</button>
											<button
												type="button"
												class="btn btn-sm btn-ghost"
												disabled={index === story.chapters.length - 1}
												onclick={() => moveChapter(index, 1)}
											>
												Down<span class="visually-hidden">: move {name} down</span>
											</button>
											<button
												type="button"
												class="btn btn-sm btn-ghost"
												onclick={() => newScene(chapter.id)}
											>
												New scene<span class="visually-hidden"> in {name}</span>
											</button>
										</div>
									{/if}
									<ol>
										{#each ids as id (id)}
											{@const item = story.scenes.get(id)!}
											{@const name = item.title || 'Untitled scene'}
											<li class:current={item.id === scene?.id}>
												<a
													href={here({ story: story.id, scene: id, pane })}
													aria-current={item.id === scene?.id ? 'page' : undefined}
												>
													{name}
												</a>
												{#if pane === 'write'}
													<span class="offline-actions">
														<button
															type="button"
															class="btn btn-sm btn-ghost"
															disabled={!stepMove(story, id, -1)}
															onclick={() => moveScene(id, -1)}
														>
															Up<span class="visually-hidden">: move {name} up</span>
														</button>
														<button
															type="button"
															class="btn btn-sm btn-ghost"
															disabled={!stepMove(story, id, 1)}
															onclick={() => moveScene(id, 1)}
														>
															Down<span class="visually-hidden">: move {name} down</span>
														</button>
														<button
															type="button"
															class="btn btn-sm btn-ghost"
															onclick={() => queued({ type: 'scene.trash', sceneId: id })}
														>
															Trash<span class="visually-hidden">: move {name} to the trash</span>
														</button>
													</span>
												{/if}
											</li>
										{/each}
									</ol>
								</section>
							{/if}
						{/each}
						{#if pane === 'write'}
							<div class="offline-actions">
								<button type="button" class="btn btn-sm btn-secondary" onclick={newChapter}>
									New chapter
								</button>
								<button
									type="button"
									class="btn btn-sm btn-secondary"
									onclick={() => newScene(null)}
								>
									New scene
								</button>
							</div>
							{#if trashed.length > 0}
								<h2 class="offline-chapter">Trash</h2>
								<ul>
									{#each trashed as item (item.id)}
										{@const name = item.title || 'Untitled scene'}
										<li>
											{name}
											<button
												type="button"
												class="btn btn-sm btn-ghost"
												onclick={() => queued({ type: 'scene.restore', sceneId: item.id })}
											>
												Restore<span class="visually-hidden"> {name}</span>
											</button>
										</li>
									{/each}
								</ul>
								<p class="offline-meta">Deleting for good needs a connection.</p>
							{/if}
						{/if}
					</nav>

					<section class="offline-pane" aria-label={pane}>
						{#if pane === 'plan'}
							<p class="offline-meta">The plan is read only while offline.</p>
							{#each scenes as item (item.id)}
								<article class="offline-plan">
									<h2>{item.title || 'Untitled scene'}</h2>
									<p class="offline-meta">{item.status}</p>
									{#if item.summaryMd}<p>{item.summaryMd}</p>{/if}
								</article>
							{/each}
						{:else if !scene}
							<p class="empty-state-text">This story has no scenes yet.</p>
						{:else if pane === 'write'}
							{#key scene.id}
								<SceneEditor
									bind:this={editor}
									sceneId={scene.id}
									storyId={story.id}
									title={scene.title}
									body={scene.bodyMd}
									offline
									onStatus={(status) => (saveStatus = status)}
								/>
							{/key}
						{:else}
							<h2>{scene.title || 'Untitled scene'}</h2>
							{#if !review || (review.threads.length === 0 && review.suggestions.length === 0)}
								<p class="empty-state-text">No review notes on this scene.</p>
							{/if}
							{#each review?.suggestions ?? [] as suggestion (suggestion.id)}
								{@const thread = review?.threads.find((t) => t.suggestionId === suggestion.id)}
								<article class="offline-note-card">
									<p class="offline-meta">
										Suggested edit by {suggestion.reviewerName}, {suggestion.status}
									</p>
									<p><del>{suggestion.original}</del> <ins>{suggestion.replacement}</ins></p>
									{#each thread?.comments ?? [] as comment (comment.id)}
										<p><strong>{comment.authorName}:</strong> {comment.body}</p>
									{/each}
									{#if suggestion.status === 'pending'}
										<div class="offline-actions">
											{#if suggestion.stamp}
												<button
													type="button"
													class="btn btn-sm btn-primary"
													onclick={() =>
														queued({
															type: 'suggestion.accept',
															suggestionId: suggestion.id,
															stamp: suggestion.stamp
														})}
												>
													Accept
												</button>
											{/if}
											<button
												type="button"
												class="btn btn-sm btn-secondary"
												onclick={() =>
													queued({ type: 'suggestion.reject', suggestionId: suggestion.id })}
											>
												Reject
											</button>
										</div>
										{#if suggestion.stamp}
											<p class="offline-meta">
												An accepted edit changes the scene's text once you are back online.
											</p>
										{/if}
									{/if}
									{@render replyForm(suggestion.id, 'suggestion')}
								</article>
							{/each}
							{#each review?.threads.filter((t) => !t.suggestionId) ?? [] as thread (thread.id)}
								<article class="offline-note-card">
									{#each thread.comments as comment (comment.id)}
										<p><strong>{comment.authorName}:</strong> {comment.body}</p>
									{/each}
									<div class="offline-actions">
										<button
											type="button"
											class="btn btn-sm btn-secondary"
											onclick={() =>
												queued({
													type: thread.resolvedAt ? 'thread.reopen' : 'thread.resolve',
													threadId: thread.id
												})}
										>
											{thread.resolvedAt ? 'Reopen' : 'Resolve'}
										</button>
									</div>
									{@render replyForm(thread.id, 'thread')}
								</article>
							{/each}
						{/if}
					</section>
				</div>
			{:else}
				<p class="offline-meta">Opening...</p>
			{/if}
		</div>
	</main>
</div>

{#snippet replyForm(id: string, kind: 'thread' | 'suggestion')}
	<form
		class="offline-reply"
		onsubmit={async (event) => {
			event.preventDefault();
			const body = reply[id]?.trim();
			if (!body || sending[id]) return;
			// The box empties only once the reply is kept on the device.
			sending[id] = true;
			try {
				await queue(
					kind === 'thread'
						? { type: 'thread.reply', threadId: id, body }
						: { type: 'suggestion.reply', suggestionId: id, body }
				);
			} catch {
				news =
					'Your reply could not be kept on this device (its storage may be full). It is still in the box: copy it before you leave.';
				return;
			} finally {
				sending[id] = false;
			}
			if (reply[id]?.trim() === body) reply[id] = '';
		}}
	>
		<label class="visually-hidden" for="reply-{id}">Reply</label>
		<textarea
			id="reply-{id}"
			class="input"
			rows="2"
			maxlength={MAX_COMMENT_LENGTH}
			bind:value={reply[id]}></textarea>
		<button type="submit" class="btn btn-sm btn-secondary">Reply</button>
	</form>
{/snippet}

<style>
	.offline-note {
		color: var(--text-muted);
		font-size: var(--text-sm);
		margin: 0 0 var(--space-4);
	}
	.offline-tabs {
		display: flex;
		gap: var(--space-3);
		margin-bottom: var(--space-3);
	}
	.offline-tabs a[aria-current='page'] {
		font-weight: 600;
		text-decoration: underline;
	}
	.offline-split {
		display: grid;
		grid-template-columns: minmax(220px, 300px) 1fr;
		gap: var(--space-5);
	}
	@media (max-width: 760px) {
		.offline-split {
			grid-template-columns: 1fr;
		}
	}
	.offline-outline ol,
	.offline-outline ul,
	.offline-list {
		list-style: none;
		padding: 0;
		margin: 0 0 var(--space-3);
	}
	.offline-outline li {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px;
		padding: 2px 0;
	}
	.offline-outline li.current > a {
		font-weight: 600;
	}
	.offline-chapter {
		font-size: var(--text-sm);
		margin: var(--space-3) 0 4px;
	}
	.offline-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 4px;
	}
	.offline-meta {
		color: var(--text-muted);
		font-size: var(--text-meta);
	}
	.offline-list li {
		display: flex;
		gap: var(--space-2);
		align-items: baseline;
		padding: 4px 0;
	}
	.offline-pane {
		min-width: 0;
	}
	.offline-note-card,
	.offline-plan {
		border: 1px solid var(--border);
		border-radius: var(--radius);
		padding: var(--space-2) var(--space-3);
		margin-bottom: var(--space-3);
	}
	.offline-reply {
		display: grid;
		gap: 4px;
		justify-items: start;
		margin-top: var(--space-2);
	}
	.offline-reply textarea {
		width: 100%;
	}
</style>
