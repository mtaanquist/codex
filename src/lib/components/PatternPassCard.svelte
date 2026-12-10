<script lang="ts">
	import type { Snippet } from 'svelte';
	import { invalidateAll } from '$app/navigation';
	import { enhance } from '#lib/enhance';
	import { askConfirm } from '#lib/confirm.svelte';
	import Icon from './Icon.svelte';
	import { passageAround } from '#lib/paragraphs';
	import { closedFollowUpNote, type ReviewSuggestion } from '#lib/review-ui';

	// One edit in the guided pass list other than the current one. An edit the
	// pass has not reached yet is a button that makes it the current step. One
	// the writer has been past (accepted, rejected or skipped) opens in place to
	// show its paragraph and reason, with what can still be done about it: put
	// back the original or change the wording of an accepted edit, reopen a
	// rejected one, or go back to a skipped one.

	let {
		edit,
		scene,
		outcome,
		expanded,
		flash,
		onToggle,
		onChoose,
		onShowFollowed,
		onBack,
		beforeAccept,
		withdrawsDraft = false,
		onRevised,
		onReopened,
		talk
	}: {
		edit: ReviewSuggestion;
		// The scene the edit sits in, as it now reads.
		scene: { bodyMd: string; title: string | null; chapterTitle: string } | null;
		// What became of it in the pass; null when the pass has not reached it.
		outcome: 'Accepted' | 'Rejected' | 'Withdrawn' | 'Skipped' | null;
		expanded: boolean;
		flash: boolean;
		onToggle: () => void;
		// Makes this edit the current step.
		onChoose: () => void;
		// Scrolls to the edit this one follows; null when it is not in the list.
		onShowFollowed: (() => void) | null;
		// Scrolls back to the current step; null when there is none to go to.
		onBack: (() => void) | null;
		beforeAccept: () => Promise<boolean>;
		// Putting this edit back would withdraw a follow-up the writer has typed
		// wording on, so it asks first.
		withdrawsDraft?: boolean;
		// The server changed the text: the scene's text now and the fingerprint
		// of the text it changed, and whether the writer gave new wording.
		onRevised: (
			id: string,
			changed: { bodyMd: string; baseHash: string } | null,
			reworded: boolean
		) => void;
		onReopened: (id: string) => void;
		// The edit's discussion, shown while the card is open.
		talk?: Snippet<[ReviewSuggestion]>;
	} = $props();

	// The paragraph as it now reads, split where the edit sits: the accepted
	// wording, or for an edit left alone the words it would replace. Null when
	// that text is no longer where the page data last placed it.
	const passage = $derived.by(() => {
		if (!scene) return null;
		const span =
			edit.anchor ?? (edit.position != null ? { start: edit.position, end: edit.position } : null);
		if (!span) return null;
		const expected = edit.status === 'accepted' ? edit.replacement : edit.original;
		const split = passageAround(scene.bodyMd, span);
		return split.middle === expected ? split : null;
	});

	let rewording = $state(false);
	let draft = $state('');
	let busy = $state(false);
	let failure = $state<string | null>(null);
	// Closing the card drops a refusal, but keeps wording being typed: it is
	// there again when the card is opened. Cancel is what discards it.
	$effect(() => {
		if (!expanded) failure = null;
	});
	function startReword() {
		draft = edit.replacement;
		rewording = true;
	}

	const canRevise = $derived(edit.status === 'accepted' && edit.reopenable === true);
	const canReopen = $derived(edit.status === 'rejected' && edit.reopenable === true);
	const closedAccept = $derived(edit.status === 'accepted' && !edit.reopenable);
	const closedNote = $derived(closedFollowUpNote(edit));
</script>

<div
	class="rv-card pp-card pp-faded"
	class:pp-open={expanded}
	class:pp-flash={flash}
	tabindex="-1"
	style="--auth: var(--cat-violet);"
	data-edit={edit.id}
>
	<button
		class="pp-summary"
		type="button"
		aria-expanded={outcome ? expanded : undefined}
		onclick={outcome ? onToggle : onChoose}
	>
		{#if !outcome}<span class="visually-hidden">Go to this change:</span>{/if}
		<span class="rv-card-top">
			<span class="rv-who">
				<span class="rv-who-name">{scene?.title?.trim() || 'Untitled scene'}</span>
				<span class="rv-when">{scene?.chapterTitle ?? ''}</span>
			</span>
			{#if edit.followsId}
				<span class="pill"><Icon name="sparkles" size={11} /> Follow-up</span>
			{/if}
			{#if outcome}<span class="pill">{outcome}</span>{/if}
			{#if outcome}
				<span class="pp-caret" class:is-open={expanded}><Icon name="caret" size={12} /></span>
			{/if}
		</span>
		{#if !expanded}
			<span class="rv-diff">
				{#if edit.original}<span class="rv-diff-del">{edit.original}</span>{/if}
				{#if edit.replacement}<span class="rv-diff-ins">{edit.replacement}</span>{/if}
			</span>
		{/if}
	</button>

	{#if expanded}
		{#if passage}
			<div class="rv-diff pp-para">
				{passage.before}{#if edit.original}<span class="rv-diff-del">
						{edit.original}
					</span>{/if}{#if edit.replacement && !rewording}<span class="rv-diff-ins">
						{edit.replacement}
					</span>{/if}{passage.after}
			</div>
		{:else}
			<div class="rv-diff">
				{#if edit.original}<span class="rv-diff-del">{edit.original}</span>{/if}
				{#if edit.replacement}<span class="rv-diff-ins">{edit.replacement}</span>{/if}
			</div>
		{/if}
		{#if edit.reason}
			<p class="rv-reason"><span class="rv-reason-k">Why:</span>{edit.reason}</p>
		{/if}

		{#if canRevise}
			<form
				method="POST"
				action="?/reviseSuggestion"
				use:enhance={async ({ cancel }) => {
					const reworded = rewording;
					if (
						!reworded &&
						withdrawsDraft &&
						!(await askConfirm({
							title: 'Put back the original?',
							body: 'The follow-up change waiting on this one will be withdrawn, and the wording you typed for it will be lost.',
							confirmLabel: 'Put back the original',
							danger: true
						}))
					) {
						cancel();
						return;
					}
					busy = true;
					failure = null;
					if (!(await beforeAccept())) {
						busy = false;
						failure = 'Your latest typing could not be saved, so nothing was changed.';
						cancel();
						return;
					}
					return async ({ result, update }) => {
						busy = false;
						if (result.type === 'success') {
							const { bodyMd, baseHash } = result.data ?? {};
							rewording = false;
							onRevised(
								edit.id,
								typeof bodyMd === 'string' && typeof baseHash === 'string'
									? { bodyMd, baseHash }
									: null,
								reworded
							);
						} else if (result.type === 'failure') {
							failure =
								typeof result.data?.message === 'string'
									? result.data.message
									: 'That change could not be made.';
							// Said here, so it is not handed to the page as well.
							await invalidateAll();
							return;
						}
						await update();
					};
				}}
			>
				<input type="hidden" name="suggestionId" value={edit.id} />
				<input type="hidden" name="seen" value={edit.stamp ?? ''} />
				{#if rewording}
					<span class="rv-draft-k rv-draft-to">Your wording</span>
					<textarea
						name="replacement"
						class="rv-draft-input"
						aria-label="Your wording"
						bind:value={draft}></textarea>
				{:else}
					<input type="hidden" name="undo" value="1" />
				{/if}
				{#if failure}<p class="pp-failure" role="alert">{failure}</p>{/if}
				<div class="rv-actions">
					{#if rewording}
						<button
							class="btn btn-sm btn-primary"
							type="submit"
							disabled={busy || !draft.trim() || draft === edit.replacement}
						>
							<Icon name="check" size={13} /> Use my wording
						</button>
						<button
							class="btn btn-sm btn-ghost"
							type="button"
							disabled={busy}
							onclick={() => (rewording = false)}
						>
							Cancel
						</button>
					{:else}
						<button class="btn btn-sm btn-secondary" type="submit" disabled={busy}>
							<Icon name="restore" size={13} /> Put back the original
						</button>
						{#if edit.patternThreadId}
							<button class="btn btn-sm btn-ghost" type="button" onclick={startReword}>
								<Icon name="pencil" size={13} /> Change wording
							</button>
						{/if}
					{/if}
				</div>
			</form>
		{:else if canReopen}
			<form
				method="POST"
				action="?/reopenSuggestion"
				use:enhance={() => {
					busy = true;
					failure = null;
					return async ({ result, update }) => {
						busy = false;
						if (result.type === 'success') onReopened(edit.id);
						else if (result.type === 'failure') {
							failure =
								typeof result.data?.message === 'string'
									? result.data.message
									: 'That change could not be reopened.';
							await invalidateAll();
							return;
						}
						await update();
					};
				}}
			>
				<input type="hidden" name="suggestionId" value={edit.id} />
				{#if failure}<p class="pp-failure" role="alert">{failure}</p>{/if}
				<div class="rv-actions">
					<button class="btn btn-sm btn-secondary" type="submit" disabled={busy}>
						Reopen this change
					</button>
				</div>
			</form>
		{:else if closedNote}
			<p class="pp-note">{closedNote}</p>
		{:else if closedAccept}
			<p class="pp-note">
				This change cannot be undone from here. To change it, edit the passage in the manuscript.
			</p>
		{:else if edit.status === 'pending' && outcome === 'Skipped'}
			<div class="rv-actions">
				<button class="btn btn-sm btn-secondary" type="button" onclick={onChoose}>
					Go to this change
				</button>
			</div>
		{/if}
		{@render talk?.(edit)}
	{/if}

	{#if onShowFollowed}
		<button class="pp-follows" type="button" onclick={onShowFollowed}>
			Follows an earlier change
		</button>
	{/if}
	{#if onBack}
		<button class="pp-follows" type="button" onclick={onBack}>Back to the current change</button>
	{/if}
</div>

<style>
	/* The card's own heading and words: a plain button filling the card. */
	.pp-summary {
		display: block;
		width: 100%;
		border: 0;
		background: none;
		padding: 0;
		margin: 0;
		color: inherit;
		font: inherit;
		text-align: left;
		cursor: pointer;
	}
	.pp-summary:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 3px;
		border-radius: 4px;
	}
	.pp-summary .rv-who-name,
	.pp-summary .rv-when,
	.pp-summary .rv-diff {
		display: block;
	}
	/* The summary is a button: its words open the card. */
	.pp-summary .rv-diff {
		cursor: inherit;
	}
	.pp-caret {
		display: inline-flex;
		color: var(--text-faint);
		transform: rotate(-90deg);
		transition: transform 0.15s;
	}
	.pp-caret.is-open {
		transform: none;
	}
	.pp-open {
		opacity: 1;
	}
	.pp-note {
		margin: 8px 0 0;
		font-size: var(--text-meta);
		color: var(--text-muted);
	}
</style>
