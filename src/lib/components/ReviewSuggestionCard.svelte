<script lang="ts">
	import type { Snippet } from 'svelte';
	import { page } from '$app/state';
	import { invalidateAll } from '$app/navigation';
	import { enhance } from '#lib/enhance';
	import { confirmEnhance } from '#lib/confirm.svelte';
	import Icon from './Icon.svelte';
	import ReviewAvatar from './ReviewAvatar.svelte';
	import ReviewReplyRow from './ReviewReplyRow.svelte';
	import ReviewReplyForm from './ReviewReplyForm.svelte';
	import { formatDateTime } from '#lib/format';
	import {
		roleLabel,
		authorColor,
		suggestionAuthor,
		appAuthorParts,
		suggestionKind,
		closedFollowUpNote,
		type ReviewSuggestion,
		type ReviewThread
	} from '#lib/review-ui';
	import { cancelCardClick, focusOnCardClick } from '#lib/review-card-click';

	let {
		suggestion,
		discussion = null,
		role,
		focused,
		onFocus,
		onAccepted = null,
		beforeAccept = null,
		assistant = null,
		onAssistantReply = null,
		staged = [],
		stagedCard = null
	}: {
		suggestion: ReviewSuggestion;
		// The suggestion's discussion thread, once someone has replied on it.
		discussion?: ReviewThread | null;
		role: 'author' | 'guest';
		focused: boolean;
		// Clicking the card jumps to and pulses its passage in the manuscript.
		onFocus: (id: string) => void;
		// Called with the suggestion id the moment the server confirms an
		// accept (or an undo of one), before the page data reloads, so the
		// author's live editor can apply the change at once.
		onAccepted?:
			((ids: string[], accepted: { bodyMd: string; baseHash: string } | null) => void) | null;
		// Saves the author's open editor before an accept or undo; false stops it.
		beforeAccept?: (() => Promise<boolean>) | null;
		// Set when the Assistant answers replies on its suggestions (author
		// page, Assistant live); carries its display name for the waiting note.
		assistant?: { name: string } | null;
		onAssistantReply?: ((threadId: string) => Promise<void>) | null;
		// Edits an answer in this discussion staged because the writer asked
		// for them, each drawn as its own card by stagedCard.
		staged?: ReviewSuggestion[];
		stagedCard?: Snippet<[ReviewSuggestion]> | null;
	} = $props();

	const author = $derived(suggestionAuthor(suggestion));
	const color = $derived(authorColor(author));
	const kind = $derived(suggestionKind(suggestion));
	const verb = $derived(kind === 'insert' ? 'Insert' : kind === 'delete' ? 'Delete' : 'Replace');
	const byline = $derived(roleLabel(author));
	// An app's name and its host, shown on lines of their own.
	const who = $derived(
		author.isApp ? appAuthorParts(author.name) : { name: author.name, host: null }
	);
	const pending = $derived(suggestion.status === 'pending');
	const closedNote = $derived(closedFollowUpNote(suggestion));
	// The author works an open suggestion straight from the card corner.
	const canDecide = $derived(role === 'author' && pending);
	// While an accept or reject runs (an accept first saves the open editor,
	// which can stall), so repeated clicks do not queue more. The buttons are
	// marked aria-disabled rather than disabled so they keep focus.
	let deciding = $state(false);
	// Why the last accept or undo stopped before it reached the server.
	let failure = $state<string | null>(null);

	// The server's reason for refusing an Undo or Reopen, shown on the card.
	const refusal = (data: Record<string, unknown> | undefined, fallback: string) =>
		typeof data?.message === 'string' ? data.message : fallback;

	const confirmRetract = confirmEnhance({
		title: 'Delete your suggested edit?',
		body: 'This cannot be undone.',
		confirmLabel: 'Delete suggestion',
		danger: true
	});

	// The discussion on this suggestion: every comment of its lazily created
	// thread (it has no opening comment of its own).
	const replies = $derived(discussion?.comments ?? []);

	// The Assistant answers replies on its own pending suggestions; the thread
	// id comes back from the reply action that created or found the thread.
	const assistantAnswers = $derived(
		Boolean(assistant && onAssistantReply && suggestion.isAssistant && pending)
	);
</script>

<!-- The card jumps to its passage in the manuscript; the label keeps its
     accessible name off the action buttons inside it. -->
<div
	id="rv-card-{suggestion.id}"
	class="rv-card sugg"
	class:is-focused={focused}
	style="--auth: {color};"
	role="button"
	tabindex="0"
	aria-label="Go to this suggestion in the manuscript"
	onclick={(e) => focusOnCardClick(e, () => onFocus(suggestion.id))}
	onkeydown={(e) => {
		if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
			e.preventDefault();
			onFocus(suggestion.id);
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
			<div class="rv-when">{formatDateTime(suggestion.createdAt, page.data.timeZone)}</div>
		</div>
		{#if canDecide}
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<div
				class="rv-quick"
				onclick={(e) => {
					e.stopPropagation();
					cancelCardClick();
				}}
				onkeydown={() => {}}
			>
				{#if !suggestion.anchorLost}
					<form
						method="POST"
						action="?/acceptSuggestion"
						use:enhance={async ({ cancel }) => {
							if (deciding) return cancel();
							deciding = true;
							failure = null;
							if (beforeAccept && !(await beforeAccept())) {
								deciding = false;
								failure = 'Your latest typing could not be saved, so nothing was accepted.';
								cancel();
								return;
							}
							return async ({ result, update }) => {
								try {
									if (result.type === 'success') {
										const { bodyMd, baseHash } = result.data ?? {};
										onAccepted?.(
											[suggestion.id],
											typeof bodyMd === 'string' && typeof baseHash === 'string'
												? { bodyMd, baseHash }
												: null
										);
									} else if (result.type === 'failure') {
										// The suggestion may have been revised; show it as it is now.
										await invalidateAll();
									}
									await update();
								} finally {
									deciding = false;
								}
							};
						}}
					>
						<input type="hidden" name="suggestionId" value={suggestion.id} />
						<input type="hidden" name="seen" value={suggestion.stamp ?? ''} />
						<button
							class="icon-btn sm accept"
							type="submit"
							title="Accept suggestion"
							aria-label="Accept suggestion"
							aria-disabled={deciding}
						>
							<Icon name="check" size={15} />
						</button>
					</form>
				{/if}
				<form
					method="POST"
					action="?/rejectSuggestion"
					use:enhance={({ cancel }) => {
						if (deciding) return cancel();
						deciding = true;
						return async ({ update }) => {
							try {
								await update();
							} finally {
								deciding = false;
							}
						};
					}}
				>
					<input type="hidden" name="suggestionId" value={suggestion.id} />
					<button
						class="icon-btn sm reject"
						type="submit"
						title="Reject suggestion"
						aria-label="Reject suggestion"
						aria-disabled={deciding}
					>
						<Icon name="close" size={15} />
					</button>
				</form>
			</div>
		{:else}
			<span class="pill"><Icon name="suggest" size={11} /> {verb}</span>
		{/if}
	</div>

	<div class="rv-diff">
		{#if suggestion.original}<span class="rv-diff-del">{suggestion.original}</span>{/if}
		{#if suggestion.replacement}<span class="rv-diff-ins">{suggestion.replacement}</span>{/if}
	</div>
	{#if suggestion.reason}
		<p class="rv-reason"><span class="rv-reason-k">Why:</span>{suggestion.reason}</p>
	{/if}
	{#if closedNote && role === 'author'}<p class="rv-reason">{closedNote}</p>{/if}

	{#if pending && suggestion.anchorLost}
		<div class="rv-anchor-lost">
			<Icon name="close" size={12} />
			{suggestion.anchorNotSought
				? 'This could not be checked against the current text. It can only be rejected.'
				: 'The text changed since; this can only be rejected.'}
		</div>
	{/if}
	{#if failure}<p class="pp-failure" role="alert">{failure}</p>{/if}

	{#if replies.length > 0}
		<div class="rv-replies">
			{#each replies as reply (reply.id)}
				<ReviewReplyRow {reply} />
			{/each}
		</div>
	{/if}

	{#if staged.length > 0 && stagedCard}
		<!-- A click on a staged edit's card is that card's own, not this one's. -->
		<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
		<div
			class="rv-staged"
			role="group"
			aria-label="Edits staged in this discussion"
			onclick={(e) => e.stopPropagation()}
		>
			{#each staged as edit (edit.id)}
				{@render stagedCard(edit)}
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
		{#if pending}
			<ReviewReplyForm
				action="?/replySuggestion"
				fieldName="suggestionId"
				fieldValue={suggestion.id}
				threadId={discussion?.id ?? null}
				{assistant}
				{assistantAnswers}
				threadIdFromResult={(result) =>
					result.type === 'success' && typeof result.data?.threadId === 'string'
						? result.data.threadId
						: null}
				{onAssistantReply}
			/>
			{#if suggestion.mine}
				<div class="rv-actions">
					<form method="POST" action="?/deleteSuggestion" use:enhance={confirmRetract}>
						<input type="hidden" name="suggestionId" value={suggestion.id} />
						<button
							class="icon-btn sm danger"
							type="submit"
							aria-label="Delete your suggested edit"
							title="Delete"
						>
							<Icon name="trash" size={15} />
						</button>
					</form>
				</div>
			{:else if role === 'guest'}
				<div class="rv-actions">
					<span class="rv-status resolved">Waiting on the author</span>
				</div>
			{/if}
		{:else}
			<div class="rv-actions">
				{#if suggestion.status === 'accepted'}
					<span class="rv-status accepted"><Icon name="check" size={12} /> Accepted</span>
					{#if role === 'author' && suggestion.reopenable}
						<form
							method="POST"
							action="?/reviseSuggestion"
							use:enhance={async ({ cancel }) => {
								if (deciding) return cancel();
								deciding = true;
								failure = null;
								if (beforeAccept && !(await beforeAccept())) {
									deciding = false;
									failure = 'Your latest typing could not be saved, so nothing was changed.';
									cancel();
									return;
								}
								return async ({ result, update }) => {
									try {
										if (result.type === 'success') {
											const { bodyMd, baseHash } = result.data ?? {};
											onAccepted?.(
												[suggestion.id],
												typeof bodyMd === 'string' && typeof baseHash === 'string'
													? { bodyMd, baseHash }
													: null
											);
										} else if (result.type === 'failure') {
											failure = refusal(result.data, 'The original could not be put back.');
											// Said on the card, so it is not handed to the page as well.
											await invalidateAll();
											return;
										}
										await update();
									} finally {
										deciding = false;
									}
								};
							}}
						>
							<input type="hidden" name="suggestionId" value={suggestion.id} />
							<input type="hidden" name="seen" value={suggestion.stamp ?? ''} />
							<input type="hidden" name="undo" value="1" />
							<button
								class="btn btn-sm btn-ghost"
								type="submit"
								title="Put back the original"
								aria-disabled={deciding}
							>
								<Icon name="restore" size={13} /> Undo
							</button>
						</form>
					{/if}
				{:else}
					<span class="rv-status rejected">
						<Icon name="close" size={12} />
						{suggestion.withdrawn ? 'Withdrawn' : 'Rejected'}
					</span>
					{#if role === 'author' && suggestion.reopenable}
						<!-- Takes back an Undo or a rejection: the change waits again. -->
						<form
							method="POST"
							action="?/reopenSuggestion"
							use:enhance={({ cancel }) => {
								if (deciding) return cancel();
								deciding = true;
								failure = null;
								return async ({ result, update }) => {
									try {
										if (result.type === 'failure') {
											failure = refusal(result.data, 'That change could not be reopened.');
											await invalidateAll();
											return;
										}
										await update();
									} finally {
										deciding = false;
									}
								};
							}}
						>
							<input type="hidden" name="suggestionId" value={suggestion.id} />
							<button
								class="btn btn-sm btn-ghost"
								type="submit"
								title="Offer this change again"
								aria-disabled={deciding}
							>
								<Icon name="restore" size={13} /> Reopen
							</button>
						</form>
					{/if}
				{/if}
			</div>
		{/if}
	</div>
</div>
