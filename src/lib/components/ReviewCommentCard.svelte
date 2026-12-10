<script lang="ts">
	import { page } from '$app/state';
	import { enhance } from '#lib/enhance';
	import { confirmEnhance } from '#lib/confirm.svelte';
	import Icon from './Icon.svelte';
	import ReviewAvatar from './ReviewAvatar.svelte';
	import ReviewReplyRow from './ReviewReplyRow.svelte';
	import ReviewReplyForm from './ReviewReplyForm.svelte';
	import {
		appAuthorParts,
		authorColor,
		roleLabel,
		threadAuthor,
		type ReviewThread
	} from '#lib/review-ui';
	import { cancelCardClick, focusOnCardClick } from '#lib/review-card-click';
	import { formatDateTime } from '#lib/format';
	import { QUERY_LABELS, splitQuery } from '#lib/review-shape';
	import { renderReplyMarkdown } from '#lib/markdown';

	let {
		thread,
		excerpt,
		role,
		focused,
		onFocus,
		assistant = null,
		onAssistantReply = null,
		patternCount = 0,
		onWorkThrough = null
	}: {
		thread: ReviewThread;
		// The anchored passage, sliced from the live scene text; null for a
		// whole-scene comment or one whose anchor was lost.
		excerpt: string | null;
		role: 'author' | 'guest';
		focused: boolean;
		// Clicking the card jumps to and pulses its passage in the manuscript.
		onFocus: (id: string) => void;
		// Set when the Assistant answers replies in threads it opened (author
		// page, Assistant live); carries its display name for the waiting note.
		assistant?: { name: string } | null;
		onAssistantReply?: ((threadId: string) => Promise<void>) | null;
		// The pending edits linked to this note when it is an Assistant pattern
		// note, and the guided pass that works through them (author only).
		patternCount?: number;
		onWorkThrough?: ((threadId: string) => void) | null;
	} = $props();

	const author = $derived(threadAuthor(thread));
	const color = $derived(authorColor(author));
	const root = $derived(thread.comments[0]);
	const replies = $derived(thread.comments.slice(1));
	// A fact query from the Assistant or an app shows its source as a label
	// in place of the opening "Query (...):".
	const query = $derived(
		root && (root.isAssistant || root.isApp)
			? splitQuery(root.body)
			: { source: null, text: root?.body ?? '' }
	);
	const open = $derived(thread.resolvedAt === null);
	const byline = $derived(roleLabel(author));
	// An app's name and its host, shown on lines of their own.
	const who = $derived(
		author.isApp ? appAuthorParts(author.name) : { name: author.name, host: null }
	);
	// The viewer can retract the whole thread only when every comment in it is
	// their own, so a retraction never takes someone else's reply with it.
	const canDeleteThread = $derived(
		thread.comments.length > 0 && thread.comments.every((c) => c.mine)
	);

	// The Assistant answers in threads it opened: a posted reply triggers its
	// turn, with a waiting note until the fresh thread loads in.
	const assistantAnswers = $derived(Boolean(assistant && onAssistantReply && root?.isAssistant));

	const confirmRetract = confirmEnhance({
		title: 'Delete your comment?',
		body: 'This cannot be undone.',
		confirmLabel: 'Delete comment',
		danger: true
	});
</script>

<!-- The card jumps to its passage in the manuscript; the label keeps its
     accessible name off the action buttons inside it. -->
<div
	id="rv-card-{thread.id}"
	class="rv-card"
	class:is-focused={focused}
	style="--auth: {color};"
	role="button"
	tabindex="0"
	aria-label="Go to this comment in the manuscript"
	onclick={(e) => focusOnCardClick(e, () => onFocus(thread.id))}
	onkeydown={(e) => {
		// Only when the card itself has focus, so typing in the reply field is
		// untouched.
		if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
			e.preventDefault();
			onFocus(thread.id);
		}
	}}
>
	<div class="rv-card-top">
		<ReviewAvatar {author} />
		<div class="rv-who">
			<div class="rv-who-line">
				<span class="rv-who-name">{who.name}</span>
				<span class="rv-role">{byline}</span>
			</div>
			{#if who.host}<div class="rv-who-host">{who.host}</div>{/if}
			<div class="rv-when">{formatDateTime(root.createdAt, page.data.timeZone)}</div>
		</div>
		{#if open && role === 'author'}
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<div
				class="rv-quick"
				onclick={(e) => {
					e.stopPropagation();
					cancelCardClick();
				}}
				onkeydown={() => {}}
			>
				<form method="POST" action="?/resolve" use:enhance>
					<input type="hidden" name="threadId" value={thread.id} />
					<button
						class="icon-btn sm resolve"
						type="submit"
						title="Resolve comment"
						aria-label="Resolve comment"
					>
						<Icon name="check" size={15} />
					</button>
				</form>
			</div>
		{:else}
			<span class="pill"><Icon name="comment" size={11} /> Comment</span>
		{/if}
	</div>

	{#if thread.anchorLost}
		<div class="rv-anchor-lost">
			<Icon name="close" size={12} />
			{thread.anchorNotSought
				? 'This could not be checked against the current text.'
				: 'The text this pointed at has changed.'}
		</div>
	{:else if excerpt}
		<div class="rv-quote">"{excerpt}"</div>
	{:else}
		<div class="rv-scene-wide">On the whole scene</div>
	{/if}

	{#if query.source}
		<div class="rv-query"><span class="pill">{QUERY_LABELS[query.source]}</span></div>
	{/if}
	{#if root.isAssistant || root.isApp}
		<!-- eslint-disable-next-line svelte/no-at-html-tags (reply renderer escapes raw HTML) -->
		<div class="rv-body reply-md">{@html renderReplyMarkdown(query.text)}</div>
	{:else}
		<div class="rv-body">{root.body}</div>
	{/if}

	{#if replies.length > 0}
		<div class="rv-replies">
			{#each replies as reply (reply.id)}
				<ReviewReplyRow {reply} retractAction="?/deleteComment" />
			{/each}
		</div>
	{/if}

	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		class="rv-card-foot"
		onclick={(e) => {
			e.stopPropagation();
			cancelCardClick();
		}}
		onkeydown={() => {}}
	>
		{#if open && role === 'author' && (root?.isAssistant || root?.isApp) && patternCount > 0 && onWorkThrough}
			<div class="rv-actions rv-work-through">
				<button
					class="btn btn-sm btn-secondary"
					type="button"
					onclick={() => onWorkThrough(thread.id)}
				>
					<Icon name="suggest" size={13} /> Work through this ({patternCount})
				</button>
			</div>
		{/if}
		{#if open}
			<ReviewReplyForm
				action="?/reply"
				fieldName="threadId"
				fieldValue={thread.id}
				threadId={thread.id}
				{assistant}
				{assistantAnswers}
				threadIdFromResult={(result) => (result.type === 'success' ? thread.id : null)}
				{onAssistantReply}
			/>
			{#if canDeleteThread}
				<div class="rv-actions">
					<form method="POST" action="?/deleteComment" use:enhance={confirmRetract}>
						<input type="hidden" name="commentId" value={root.id} />
						<button
							class="icon-btn sm danger"
							type="submit"
							aria-label="Delete your comment"
							title="Delete"
						>
							<Icon name="trash" size={15} />
						</button>
					</form>
				</div>
			{/if}
		{:else}
			<div class="rv-actions">
				<span class="rv-status resolved"><Icon name="check-circle" size={12} /> Resolved</span>
				{#if role === 'author'}
					<form method="POST" action="?/reopen" use:enhance>
						<input type="hidden" name="threadId" value={thread.id} />
						<button class="btn btn-sm btn-ghost" type="submit">
							<Icon name="reply" size={14} /> Reopen
						</button>
					</form>
				{/if}
				{#if canDeleteThread}
					<form method="POST" action="?/deleteComment" use:enhance={confirmRetract}>
						<input type="hidden" name="commentId" value={root.id} />
						<button
							class="icon-btn sm danger"
							type="submit"
							aria-label="Delete your comment"
							title="Delete"
						>
							<Icon name="trash" size={15} />
						</button>
					</form>
				{/if}
			</div>
		{/if}
	</div>
</div>
