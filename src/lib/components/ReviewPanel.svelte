<script lang="ts">
	import { enhance } from '#lib/enhance';
	import { flashActivity } from '#lib/activity.svelte';
	import { MAX_COMMENT_LENGTH } from '#lib/review-shape';
	import FormStatus from './FormStatus.svelte';
	import Icon from './Icon.svelte';
	import ReviewCommentCard from './ReviewCommentCard.svelte';
	import ReviewSuggestionCard from './ReviewSuggestionCard.svelte';
	import {
		anchorPos,
		replyFailure,
		stagedInDiscussions,
		suggestionInFilter,
		threadInFilter,
		type ReviewFilter,
		type ReviewSuggestion,
		type ReviewThread
	} from '#lib/review-ui';

	// A pending comment or edit the reviewer is composing, anchored to a
	// selection (or to the whole scene when anchored is false).
	export type Composer = {
		sceneId: string;
		start: number;
		end: number;
		text: string;
		mode: 'comment' | 'suggest';
		anchored: boolean;
	};

	let {
		scene,
		threads,
		suggestions,
		discussions = new Map(),
		filter,
		setFilter,
		focusedId,
		setFocused,
		role,
		canSuggest,
		composer,
		onCloseComposer,
		onStartSceneComment,
		onAccepted = null,
		beforeAccept = null,
		assistant = null,
		onAssistantReply = null,
		onClearReviews = null,
		onDecideTogether = null,
		patternCounts = new Map(),
		onWorkThrough = null
	}: {
		scene: { id: string; bodyMd: string };
		threads: ReviewThread[];
		suggestions: ReviewSuggestion[];
		// Suggestion discussions, keyed by suggestion id; rendered on the cards.
		discussions?: Map<string, ReviewThread>;
		filter: ReviewFilter;
		setFilter: (f: ReviewFilter) => void;
		focusedId: string | null;
		setFocused: (id: string | null) => void;
		role: 'author' | 'guest';
		canSuggest: boolean;
		composer: Composer | null;
		onCloseComposer: () => void;
		onStartSceneComment: () => void;
		// Called with the applied suggestion ids the moment the server confirms
		// an accept, before the page data reloads, so the author's live editor
		// can apply the changes at once.
		onAccepted?:
			((ids: string[], accepted: { bodyMd: string; baseHash: string } | null) => void) | null;
		beforeAccept?: (() => Promise<boolean>) | null;
		// Set when the Assistant answers replies in its threads (author page,
		// Assistant live); carries its display name for the waiting note.
		assistant?: { name: string } | null;
		onAssistantReply?: ((threadId: string) => Promise<void>) | null;
		// Opens the story-wide clear dialog (author only, when there are notes).
		onClearReviews?: (() => void) | null;
		// Opens the list of this scene's pending edits to accept or reject
		// several at once (author only).
		onDecideTogether?: (() => void) | null;
		// Pending edits per Assistant pattern note, and the guided pass over them.
		patternCounts?: Map<string, number>;
		onWorkThrough?: ((threadId: string) => void) | null;
	} = $props();

	const nComments = $derived(threads.filter((t) => t.resolvedAt === null).length);
	const nSugg = $derived(suggestions.filter((s) => s.status === 'pending').length);
	const nResolved = $derived(
		threads.filter((t) => t.resolvedAt !== null).length +
			suggestions.filter((s) => s.status !== 'pending').length
	);
	const FILTERS = $derived([
		{ id: 'all' as const, label: 'Open', n: nComments + nSugg },
		{ id: 'resolved' as const, label: 'Done', n: nResolved }
	]);

	// Edits staged from another edit's discussion (a standalone edit or one of
	// a pattern note) show under that edit, when it is listed too, rather than
	// in their own place in the list.
	const listedSuggestions = $derived(suggestions.filter((s) => suggestionInFilter(s, filter)));
	const staged = $derived(stagedInDiscussions(listedSuggestions, discussions));
	const nested = $derived(new Set([...staged.values()].flat().map((s) => s.id)));

	// Threads and suggestions for this scene that pass the filter, in document
	// order. Each carries a sort position and, for threads, the live excerpt.
	const listed = $derived(
		[
			...threads
				.filter((t) => threadInFilter(t, filter))
				.map((t) => ({
					type: 'comment' as const,
					id: t.id,
					pos: anchorPos(t.anchor),
					thread: t,
					excerpt:
						t.anchor && !t.anchorLost ? scene.bodyMd.slice(t.anchor.start, t.anchor.end) : null
				})),
			...listedSuggestions
				.filter((s) => !nested.has(s.id))
				.map((s) => ({
					type: 'suggestion' as const,
					id: s.id,
					pos: anchorPos(s.anchor),
					suggestion: s,
					depth: 0
				}))
		].sort((a, b) => a.pos - b.pos)
	);
	// The list with each edit's staged edits right after it, indented, under a
	// line that says where they came from. One flat keyed list, so a card
	// that moves in or out of a discussion keeps what was typed in it.
	type Card = (typeof listed)[number] | { type: 'staged-label'; id: string; depth: number };
	const cards = $derived.by(() => {
		const out: Card[] = [];
		const addStaged = (parentId: string, depth: number) => {
			const edits = staged.get(parentId);
			if (!edits) return;
			out.push({ type: 'staged-label', id: `staged-${parentId}`, depth });
			for (const s of edits) {
				out.push({
					type: 'suggestion',
					id: s.id,
					pos: anchorPos(s.anchor),
					suggestion: s,
					depth
				});
				addStaged(s.id, depth + 1);
			}
		};
		for (const card of listed) {
			out.push(card);
			if (card.type === 'suggestion') addStaged(card.id, 1);
		}
		return out;
	});

	let scrollEl: HTMLElement | undefined = $state();
	// Bring the focused card into view when focus arrives from the centre or nav.
	$effect(() => {
		const id = focusedId;
		if (!id || !scrollEl) return;
		const el = scrollEl.querySelector<HTMLElement>(`#rv-card-${CSS.escape(id)}`);
		if (!el) return;
		const er = el.getBoundingClientRect();
		const sr = scrollEl.getBoundingClientRect();
		if (er.top < sr.top + 8 || er.bottom > sr.bottom - 8)
			scrollEl.scrollTop += er.top - sr.top - 16;
	});

	let composerBody = $state('');
	let composerSending = $state(false);
	let composerFailure = $state<string | null>(null);
	// Reset the draft whenever a fresh composer opens.
	$effect(() => {
		if (composer) composerBody = composer.mode === 'suggest' ? composer.text : '';
		composerSending = false;
		composerFailure = null;
	});
	const canSave = $derived(
		composer?.mode === 'suggest'
			? composerBody.trim().length > 0 && composerBody.trim() !== composer.text.trim()
			: composerBody.trim().length > 0
	);
</script>

<div class="review-panel">
	{#if composer && composer.sceneId === scene.id}
		<!-- Drafting takes over the panel: other notes are tucked away. -->
		<div class="inspector-head">
			<button class="back-btn" type="button" onclick={onCloseComposer}>
				<span class="rv-back-ic"><Icon name="chevron" size={14} /></span> Back
			</button>
			<span class="inspector-kind">{composer.mode === 'suggest' ? 'Suggestion' : 'Comment'}</span>
		</div>
		<div class="rv-panel-scroll">
			<div class="rv-compose-hint">
				Other notes are tucked away while you write. They'll return as soon as you save or cancel.
			</div>
			<form
				method="POST"
				action={composer.mode === 'suggest' ? '?/suggest' : '?/comment'}
				class="rv-card is-draft"
				style="--auth: var(--accent);"
				use:enhance={() => {
					const sent = composer;
					composerSending = true;
					composerFailure = null;
					return ({ result, update }) => {
						const failure = replyFailure(result);
						// Cancelled, or another passage picked, while it was sent.
						if (composer === sent) {
							composerSending = false;
							composerFailure = failure;
							if (!failure) onCloseComposer();
						} else if (failure) flashActivity('failed', 'A note was not posted', failure);
						// No reset: the form may already hold the next note.
						return failure ? undefined : update({ reset: false });
					};
				}}
			>
				<div class="rv-card-top">
					<div class="rv-who">
						<div class="rv-who-name">
							{composer.mode === 'suggest' ? 'New suggestion' : 'New comment'}
						</div>
						<div class="rv-when">
							{composer.anchored ? 'On the selected passage' : 'On the whole scene'}
						</div>
					</div>
					<span class="pill">
						{#if composer.mode === 'suggest'}<Icon name="suggest" size={11} /> Edit{:else}<Icon
								name="comment"
								size={11}
							/> Comment{/if}
					</span>
				</div>

				<input type="hidden" name="sceneId" value={scene.id} />
				{#if composer.anchored}
					<input type="hidden" name="start" value={composer.start} />
					<input type="hidden" name="end" value={composer.end} />
					<input type="hidden" name="original" value={composer.text} />
				{/if}

				{#if composer.mode === 'suggest'}
					<div class="rv-draft-from">
						<span class="rv-draft-k">Original</span>
						<span class="rv-draft-orig">"{composer.text}"</span>
					</div>
					<span class="rv-draft-k rv-draft-to">Suggest instead</span>
					<textarea
						name="replacement"
						class="rv-draft-input"
						aria-label="Suggested text"
						readonly={composerSending}
						bind:value={composerBody}></textarea>
					<div class="rv-draft-help">
						The original stays struck through; your replacement is offered for the author to accept
						or reject.
					</div>
				{:else}
					{#if composer.anchored}
						<div class="rv-quote" style="--auth: var(--accent);">"{composer.text}"</div>
					{/if}
					<textarea
						name="body"
						class="rv-draft-input"
						placeholder="Add your comment..."
						aria-label="Your comment"
						maxlength={MAX_COMMENT_LENGTH}
						readonly={composerSending}
						bind:value={composerBody}></textarea>
				{/if}

				<div class="rv-actions">
					<button
						class="btn btn-sm btn-primary"
						type="submit"
						disabled={!canSave || composerSending}
					>
						{composer.mode === 'suggest' ? 'Save suggestion' : 'Comment'}
					</button>
					<button class="btn btn-sm btn-ghost" type="button" onclick={onCloseComposer}>
						Cancel
					</button>
				</div>
				{#if composerFailure}<FormStatus error={composerFailure} block />{/if}
			</form>
		</div>
	{:else}
		<div class="rv-panel-head">
			<!-- The panel's own title, and under it the panel's own filter: two
			     segmented controls in one pane are never mistaken for each other
			     when only one of them sits under a heading. -->
			<div class="panel-head">
				<h2 class="panel-head-title">Comments</h2>
				<button
					class="btn btn-sm btn-secondary"
					type="button"
					style="margin-left: auto"
					onclick={onStartSceneComment}
				>
					<Icon name="comment-plus" size={13} /> On the whole scene
				</button>
			</div>
			<div class="seg full" aria-label="Filter comments">
				{#each FILTERS as f (f.id)}
					<button
						class="seg-btn"
						class:active={filter === f.id}
						type="button"
						onclick={() => setFilter(f.id)}
					>
						{f.label}<span class="seg-count">{f.n}</span>
					</button>
				{/each}
			</div>
			<!-- The review toolbar: decisions on more than one note at a time. It
			     only opens a list of what would change; nothing is decided here. -->
			{#if onDecideTogether && filter !== 'resolved' && nSugg > 1}
				<div class="rv-toolbar" role="group" aria-label="Suggested edits">
					<span class="rv-toolbar-count">{nSugg} suggested edits</span>
					<button class="btn btn-sm btn-secondary" type="button" onclick={onDecideTogether}>
						<Icon name="check" size={13} /> Decide together...
					</button>
				</div>
			{/if}
		</div>

		<div class="rv-panel-scroll" bind:this={scrollEl}>
			{#if cards.length === 0}
				<div class="empty-state tight">
					<div class="empty-state-icon"><Icon name="check-circle" size={22} /></div>
					<p class="empty-state-text">
						{#if filter === 'resolved'}
							Nothing resolved in this scene yet.
						{:else}
							No open notes here. Select text in the manuscript to leave a comment{canSuggest
								? ' or suggest an edit'
								: ''}.
						{/if}
					</p>
				</div>
			{/if}

			{#each cards as card (card.id)}
				{#if card.type === 'comment'}
					<ReviewCommentCard
						thread={card.thread}
						excerpt={card.excerpt}
						{role}
						focused={focusedId === card.id}
						onFocus={setFocused}
						{assistant}
						{onAssistantReply}
						patternCount={patternCounts.get(card.thread.id) ?? 0}
						{onWorkThrough}
					/>
				{:else if card.type === 'staged-label'}
					<p class="rv-staged-label" style="--depth: {card.depth};">
						Asked for in the discussion above
					</p>
				{:else}
					<ReviewSuggestionCard
						suggestion={card.suggestion}
						discussion={discussions.get(card.suggestion.id) ?? null}
						{role}
						focused={focusedId === card.id}
						onFocus={setFocused}
						{onAccepted}
						{beforeAccept}
						{assistant}
						{onAssistantReply}
						depth={card.depth}
					/>
				{/if}
			{/each}
			{#if onClearReviews}
				<div class="rv-clear">
					<button class="btn btn-sm btn-ghost" type="button" onclick={onClearReviews}>
						<Icon name="trash" size={13} /> Clear review notes...
					</button>
				</div>
			{/if}
		</div>
	{/if}
</div>
