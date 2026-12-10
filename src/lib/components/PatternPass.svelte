<script lang="ts">
	import { tick } from 'svelte';
	import { SvelteMap, SvelteSet } from 'svelte/reactivity';
	import { invalidateAll } from '$app/navigation';
	import { enhance } from '#lib/enhance';
	import Icon from './Icon.svelte';
	import PatternPassCard from './PatternPassCard.svelte';
	import ReviewReplyForm from './ReviewReplyForm.svelte';
	import ReviewReplyRow from './ReviewReplyRow.svelte';
	import { passageAround } from '#lib/paragraphs';
	import {
		followUpWithDraft,
		patternName,
		type ReviewSuggestion,
		type ReviewThread
	} from '#lib/review-ui';

	// The guided pass over an Assistant pattern note: every edit of the note as
	// one list of cards, worked one at a time. The current edit is shown inside
	// its whole paragraph with the buttons; the rest are faded, with what became
	// of them, so the writer can scroll back over what they did. The author
	// accepts, edits, or skips each, and can stop at any point. An earlier card
	// opens in place to be read again or changed (PatternPassCard); a later one
	// can be picked to work next. The pass itself (which edit is current, what
	// was skipped) lives in the review workspace. Any edit can be discussed
	// with its author in the edit's own discussion thread, shown under it; the
	// Assistant answers in the background while the writer carries on.

	let {
		note,
		discussions,
		edits,
		step,
		scene,
		sceneOf,
		skipped,
		accepted,
		rereading,
		position,
		total,
		earlier,
		onAccepted,
		onSkip,
		onChoose,
		onRevised,
		onReopened,
		beforeAccept,
		onStop,
		assistant = null,
		onAssistantReply = null
	}: {
		note: ReviewThread;
		// Each edit's discussion thread, by edit id, once someone has written in it.
		discussions: Map<string, ReviewThread>;
		// Every edit of the note, decided or not, in the order the pass shows them.
		edits: ReviewSuggestion[];
		// The current edit, or null when none is left.
		step: ReviewSuggestion | null;
		// The scene the current edit sits in.
		scene: { bodyMd: string; title: string | null; chapterTitle: string } | null;
		// Any edit's scene as it now reads, for the faded cards.
		sceneOf: (
			sceneId: string
		) => { bodyMd: string; title: string | null; chapterTitle: string } | null;
		// Skipped in this pass: still pending, but behind the writer.
		skipped: (id: string) => boolean;
		// Accepted in this pass, before the page data says so.
		accepted: (id: string) => boolean;
		// A re-read after an accept is still running, so a follow-up may yet come.
		rereading: boolean;
		position: number;
		total: number;
		// Edits decided before this pass started, which the count leaves out.
		earlier: number;
		onAccepted: (
			id: string,
			accepted: { bodyMd: string; baseHash: string } | null,
			replacement: string | undefined
		) => void;
		onSkip: (id: string) => void;
		// Makes an edit the pass has not reached, or one skipped, the current
		// step. The step it replaces stays pending, so the pass comes back to it.
		onChoose: (id: string) => void;
		// An accepted edit was put back or reworded (see PatternPassCard).
		onRevised: (
			id: string,
			changed: { bodyMd: string; baseHash: string } | null,
			reworded: boolean
		) => void;
		// A rejected edit is pending again.
		onReopened: (id: string) => void;
		// Saves the open editor first, so the accept is checked against the
		// writer's latest text; false when that save failed.
		beforeAccept: () => Promise<boolean>;
		onStop: () => void;
		// Set when the Assistant answers in its threads; carries its name.
		assistant?: { name: string } | null;
		// Asks the Assistant to answer in an edit's discussion.
		onAssistantReply?: ((threadId: string) => Promise<void>) | null;
	} = $props();

	// An edit's author can answer about it: the Assistant, or an outside app
	// that reads its notes. (The Assistant's follow-up on an app's note is the
	// Assistant's to answer.)
	const canDiscuss = (edit: ReviewSuggestion) => edit.isAssistant || Boolean(edit.isApp);
	const assistantAnswers = (edit: ReviewSuggestion) =>
		Boolean(assistant && onAssistantReply && edit.isAssistant);
	// The edits the writer opened a reply box under.
	const talking = new SvelteSet<string>();
	// The edit's conversation box is open: replies on it, or Discuss pressed.
	const hasTalk = (edit: ReviewSuggestion) =>
		(discussions.get(edit.id)?.comments.length ?? 0) > 0 || talking.has(edit.id);

	async function discuss(id: string) {
		talking.add(id);
		await tick();
		cardOf(id)?.querySelector<HTMLInputElement>('.rv-reply input[name="body"]')?.focus();
	}

	const name = $derived(patternName(note.comments[0]?.body ?? ''));

	// The paragraph around the edit, split at the change so it renders inline.
	const context = $derived(step?.anchor && scene ? passageAround(scene.bodyMd, step.anchor) : null);

	// The writer's own wording from Edit, by edit id, with the suggested wording
	// it started from (so a revision that lands while they type can be shown
	// beside it). Kept by id, so wording typed on a step the writer leaves for
	// another change is there again when they come back to it.
	const drafts = new SvelteMap<string, { text: string; from: string }>();
	let busy = $state(false);
	let failure = $state<string | null>(null);
	// A new step starts without the last one's refusal. Keyed on the id, not the
	// object: a data refresh rebuilds the step object.
	const stepId = $derived(step?.id);
	$effect(() => {
		void stepId;
		failure = null;
	});
	const draft = $derived(stepId ? drafts.get(stepId) : undefined);
	const editing = $derived(draft !== undefined);
	function startEdit() {
		if (!step) return;
		drafts.set(step.id, { text: step.replacement, from: step.replacement });
	}
	function setDraft(text: string) {
		if (step && draft) drafts.set(step.id, { ...draft, text });
	}
	const revisedUnder = $derived(
		draft !== undefined && step != null && step.replacement !== draft.from
	);

	// Each new step scrolls its card to the top of the list, leaving a little of
	// the card before it in view. Only a new step does, so a writer scrolling
	// back over the list is not pulled away while they read.
	let scroller = $state<HTMLElement | null>(null);
	const reduceMotion = () =>
		typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
	function cardOf(id: string): HTMLElement | null {
		return scroller?.querySelector<HTMLElement>(`[data-edit="${CSS.escape(id)}"]`) ?? null;
	}
	// After a refused accept the pressed button may be gone or disabled, which
	// would leave the keyboard on the page; it goes to the step's card.
	async function refocus(id: string) {
		await tick();
		cardOf(id)?.focus({ preventScroll: true });
	}
	// Reading the page's data again after an accept can drop the focus that
	// already moved on to the next step; it is put back there, or on the end
	// of the pass, unless the writer has moved it somewhere else.
	async function refocusIfLost() {
		await tick();
		const active = document.activeElement;
		if (active && active !== document.body) return;
		const card = stepId ? cardOf(stepId) : scroller?.querySelector<HTMLElement>('.pp-end');
		card?.focus({ preventScroll: true });
	}
	// The button the writer pressed goes with the step, so focus moves to the
	// new step rather than falling back to the page, unless the writer had
	// already moved it somewhere outside the pass.
	// Keyed on the step, or for the end of the pass on whether it is still
	// waiting, so a re-read finishing under a step on screen moves nothing.
	let shownKey: string | null = null;
	$effect(() => {
		const id = stepId;
		const key = id ?? (rereading ? 'end:waiting' : 'end:done');
		if (!scroller || key === shownKey) return;
		// The wait at the end turning into the end itself is the same place: it
		// only picks up focus the swap dropped, without scrolling.
		const settled = shownKey === 'end:waiting' && key === 'end:done';
		shownKey = key;
		void tick().then(() => {
			const card = id ? cardOf(id) : scroller?.querySelector<HTMLElement>('.pp-end');
			const active = document.activeElement;
			const lost = !active || active === document.body;
			if (settled) {
				if (card && lost) card.focus({ preventScroll: true });
				return;
			}
			card?.scrollIntoView({ block: 'start', behavior: reduceMotion() ? 'auto' : 'smooth' });
			if (card && (lost || scroller?.contains(active))) card.focus({ preventScroll: true });
		});
	});

	// A follow-up's link scrolls to the edit it follows and marks it briefly.
	// That card then offers a way back to the current step until the step
	// changes or another link is followed.
	let flashId = $state<string | null>(null);
	let shownId = $state<string | null>(null);
	function showOriginal(id: string) {
		const card = cardOf(id);
		if (!card) return;
		card.scrollIntoView({ block: 'center', behavior: reduceMotion() ? 'auto' : 'smooth' });
		card.focus({ preventScroll: true });
		flashId = shownId = id;
		setTimeout(() => {
			if (flashId === id) flashId = null;
		}, 1600);
	}
	$effect(() => {
		void stepId;
		shownId = null;
	});
	function backToCurrent() {
		shownId = null;
		const card = stepId ? cardOf(stepId) : null;
		if (!card) return;
		card.scrollIntoView({ block: 'start', behavior: reduceMotion() ? 'auto' : 'smooth' });
		card.focus({ preventScroll: true });
	}
	const listed = $derived(new Set(edits.map((e) => e.id)));

	// What became of an edit; null for one the pass has not reached. A rejection
	// is read first: an edit accepted in this pass and then put back is rejected.
	function outcome(
		edit: ReviewSuggestion
	): 'Accepted' | 'Rejected' | 'Withdrawn' | 'Skipped' | null {
		if (edit.status === 'rejected') return edit.withdrawn ? 'Withdrawn' : 'Rejected';
		if (edit.status === 'accepted' || accepted(edit.id)) return 'Accepted';
		if (skipped(edit.id)) return 'Skipped';
		return null;
	}

	// The earlier cards the writer opened to read again.
	const expanded = new SvelteSet<string>();
	function toggle(id: string) {
		if (expanded.has(id)) expanded.delete(id);
		else expanded.add(id);
	}
	function choose(id: string) {
		expanded.delete(id);
		onChoose(id);
	}
	function reopened(id: string) {
		expanded.delete(id);
		onReopened(id);
	}
</script>

<div class="review-panel">
	<div class="inspector-head pp-head">
		<button class="back-btn" type="button" onclick={onStop}>
			<span class="rv-back-ic"><Icon name="chevron" size={14} /></span> Stop
		</button>
		<span class="inspector-kind pp-title">{name}</span>
		<span class="pp-count" aria-live="polite">
			{#if step}{position} of {total}{#if earlier > 0}<span class="visually-hidden">,</span>
					<span class="pp-earlier">{earlier} done earlier</span>{/if}{/if}
		</span>
	</div>
	<div class="rv-panel-scroll" bind:this={scroller}>
		{#snippet followUpPill(edit: ReviewSuggestion)}
			{#if edit.followsId}
				<span class="pill"><Icon name="sparkles" size={11} /> Follow-up</span>
			{/if}
		{/snippet}
		{#snippet followsLink(edit: ReviewSuggestion)}
			{#if edit.followsId && listed.has(edit.followsId)}
				<button class="pp-follows" type="button" onclick={() => showOriginal(edit.followsId!)}>
					Follows an earlier change
				</button>
			{/if}
		{/snippet}

		{#snippet discussButton(edit: ReviewSuggestion, tight = false)}
			<button
				class="btn btn-sm btn-ghost"
				class:btn-tight={tight}
				type="button"
				onclick={() => discuss(edit.id)}
			>
				Discuss
			</button>
		{/snippet}
		<!-- inRow: the card's action row already carries the Discuss button. -->
		{#snippet editTalk(edit: ReviewSuggestion, inRow = false)}
			{@const discussion = discussions.get(edit.id) ?? null}
			{@const said = discussion?.comments ?? []}
			{#if said.length > 0}
				<div class="rv-replies">
					{#each said as reply, i (reply.id)}
						<!-- The opening question goes with the whole thread, so it can be
						     taken back only while no one else has written there. -->
						<ReviewReplyRow
							{reply}
							retractAction={i > 0 || said.every((c) => c.mine) ? '?/deleteComment' : null}
						/>
					{/each}
				</div>
			{/if}
			{#if canDiscuss(edit) && hasTalk(edit)}
				<ReviewReplyForm
					action="?/replySuggestion"
					fieldName="suggestionId"
					fieldValue={edit.id}
					threadId={discussion?.id ?? null}
					placeholder="Ask about this change..."
					{assistant}
					assistantAnswers={assistantAnswers(edit)}
					threadIdFromResult={(result) =>
						result.type === 'success' && typeof result.data?.threadId === 'string'
							? result.data.threadId
							: null}
					{onAssistantReply}
				/>
			{:else if canDiscuss(edit) && !inRow}
				<div class="rv-actions">{@render discussButton(edit)}</div>
			{/if}
		{/snippet}

		{#each edits as edit (edit.id)}
			{#if step && edit.id === step.id}
				<div
					class="rv-card is-draft pp-card"
					style="--auth: var(--cat-violet);"
					data-edit={step.id}
					aria-current="step"
					tabindex="-1"
				>
					<div class="rv-card-top">
						<div class="rv-who">
							<div class="rv-who-name">{scene?.title?.trim() || 'Untitled scene'}</div>
							<div class="rv-when">{scene?.chapterTitle ?? ''}</div>
						</div>
						{@render followUpPill(step)}
					</div>

					{#if context}
						<div class="rv-diff pp-para">
							{context.before}{#if step.original}<span class="rv-diff-del">
									{step.original}
								</span>{/if}{#if !editing && step.replacement}<span class="rv-diff-ins">
									{step.replacement}
								</span>{/if}{context.after}
						</div>
					{:else}
						<div class="rv-anchor-lost">
							<Icon name="close" size={12} />
							{step.anchorNotSought
								? 'This could not be checked against the current text; skip this one.'
								: 'The text changed since; skip this one.'}
						</div>
						<div class="rv-diff">
							{#if step.original}<span class="rv-diff-del">{step.original}</span>{/if}
							{#if step.replacement}<span class="rv-diff-ins">{step.replacement}</span>{/if}
						</div>
					{/if}
					{#if step.reason}
						<p class="rv-reason"><span class="rv-reason-k">Why:</span>{step.reason}</p>
					{/if}
					{@render followsLink(step)}

					<form
						method="POST"
						action="?/acceptSuggestion"
						use:enhance={async ({ cancel }) => {
							busy = true;
							failure = null;
							// The wording as submitted, not as it reads after the save.
							const replacement = draft?.text;
							if (!(await beforeAccept())) {
								busy = false;
								failure = 'Your latest typing could not be saved, so nothing was accepted.';
								cancel();
								void refocus(step!.id);
								return;
							}
							const id = step!.id;
							return async ({ result, update }) => {
								busy = false;
								if (result.type === 'success') {
									const { bodyMd, baseHash } = result.data ?? {};
									drafts.delete(id);
									onAccepted(
										id,
										typeof bodyMd === 'string' && typeof baseHash === 'string'
											? { bodyMd, baseHash }
											: null,
										replacement
									);
								} else if (result.type === 'failure') {
									failure =
										typeof result.data?.message === 'string'
											? result.data.message
											: 'That change could not be accepted.';
									// The edit may have been revised; show it as it is now.
									// The refusal is said in the card, so it is not handed to
									// the page as well, which would show it a second time.
									await invalidateAll();
									await refocus(id);
									return;
								}
								await update();
								if (result.type === 'success') await refocusIfLost();
								else await refocus(id);
							};
						}}
					>
						<input type="hidden" name="suggestionId" value={step.id} />
						<input type="hidden" name="seen" value={step.stamp ?? ''} />
						{#if revisedUnder}
							<span class="rv-draft-k">The suggestion now reads</span>
							<div class="rv-diff pp-revised">
								{#if step.replacement}<span class="rv-diff-ins">
										{step.replacement}
									</span>{:else}Remove these words.{/if}
							</div>
						{/if}
						{#if editing}
							<span class="rv-draft-k rv-draft-to">Your wording</span>
							<textarea
								name="replacement"
								class="rv-draft-input"
								aria-label="Your wording"
								bind:value={() => draft?.text ?? '', setDraft}></textarea>
						{/if}
						<!-- Once the passage is gone the notice above says so, and
						     there is no Accept left for this line to be about. -->
						{#if failure && context}<p class="pp-failure" role="alert">{failure}</p>{/if}
						<!-- Text-only buttons with tight ghost padding, so the four fit one
						     row in the default right pane. -->
						<div class="rv-actions pp-step-actions">
							{#if context}
								<button
									class="btn btn-sm btn-primary"
									type="submit"
									disabled={busy ||
										(draft !== undefined && !draft.text.trim() && step.replacement !== '')}
								>
									{editing ? 'Accept my wording' : 'Accept'}
								</button>
								{#if !editing}
									<button class="btn btn-sm btn-secondary" type="button" onclick={startEdit}>
										Edit
									</button>
								{/if}
							{/if}
							{#if canDiscuss(step) && !hasTalk(step)}{@render discussButton(step, true)}{/if}
							<button
								class="btn btn-sm btn-ghost btn-tight pp-skip"
								type="button"
								disabled={busy}
								onclick={() => onSkip(step!.id)}
							>
								Skip
							</button>
						</div>
					</form>
					{@render editTalk(step, true)}
				</div>
			{:else}
				{@const done = outcome(edit)}
				<PatternPassCard
					{edit}
					scene={sceneOf(edit.sceneId)}
					outcome={done}
					expanded={done !== null && expanded.has(edit.id)}
					flash={flashId === edit.id}
					onToggle={() => toggle(edit.id)}
					onChoose={() => choose(edit.id)}
					onShowFollowed={edit.followsId && listed.has(edit.followsId)
						? () => showOriginal(edit.followsId!)
						: null}
					onBack={step && (shownId === edit.id || (done !== null && expanded.has(edit.id)))
						? backToCurrent
						: null}
					{beforeAccept}
					withdrawsDraft={followUpWithDraft(edit.id, edits, drafts)}
					{onRevised}
					onReopened={reopened}
					talk={editTalk}
				/>
			{/if}
		{/each}

		{#if !step && rereading}
			<div class="empty-state tight pp-end" tabindex="-1">
				<div class="empty-state-icon"><Icon name="sparkles" size={22} /></div>
				<p class="empty-state-text">
					The Assistant is still re-reading your last changes and may suggest a follow-up.
				</p>
			</div>
		{:else if !step}
			<div class="empty-state tight pp-end" tabindex="-1">
				<div class="empty-state-icon"><Icon name="check-circle" size={22} /></div>
				<p class="empty-state-text">You have been through every change in this note.</p>
				<div class="rv-actions">
					{#if note.resolvedAt === null}
						<form
							method="POST"
							action="?/resolve"
							use:enhance={() =>
								async ({ update }) => {
									onStop();
									await update();
								}}
						>
							<input type="hidden" name="threadId" value={note.id} />
							<button class="btn btn-sm btn-primary" type="submit">Resolve the note</button>
						</form>
					{/if}
					<button class="btn btn-sm btn-ghost" type="button" onclick={onStop}>Close</button>
				</div>
			</div>
		{/if}
	</div>
</div>

<style>
	/* Skip sits apart from the buttons that apply the change. */
	.pp-skip {
		margin-left: auto;
	}
	/* Stop and the count take equal side columns so the title sits centred
	   between them, clear of both. */
	.pp-head {
		display: grid;
		grid-template-columns: minmax(max-content, 1fr) minmax(0, auto) minmax(max-content, 1fr);
		gap: 12px;
	}
	.pp-head .back-btn {
		justify-self: start;
	}
	.pp-title {
		text-align: center;
	}
	.pp-count {
		justify-self: end;
		white-space: nowrap;
		font-size: var(--text-meta);
		color: var(--text-faint);
		font-variant-numeric: tabular-nums;
		text-align: right;
	}
	.pp-earlier {
		display: block;
	}
</style>
