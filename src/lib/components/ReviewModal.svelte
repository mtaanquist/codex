<script lang="ts">
	import { chapterInSentence, chapterNumbers, type ChapterRole } from '#lib/chapter-role';
	import {
		NO_PRICE_NOTE,
		capNotAppliedNote,
		estimateCostNote,
		money,
		overCapNote,
		overLimit,
		overWarnNote
	} from '#lib/cost-notes';
	import { resolve } from '$app/paths';
	import { modal } from '#lib/modal';
	import { capContinueAdvice, capStopPhrase, formatNumber } from '#lib/format';
	import HelpLink from '#lib/components/HelpLink.svelte';
	import { reviewModal, closeReviewModal } from '#lib/review-modal.svelte';
	import {
		reviewSceneWithAssistant,
		startBackgroundReview,
		type JobStartFailure
	} from '#lib/assistant-actions';
	import {
		coversProse,
		isFullReview,
		REVIEW_CATEGORIES,
		type PatternScope,
		type ReviewCategory,
		type ReviewLevel
	} from '#lib/review-shape';

	// The review modal: pick a level (this scene, this chapter, the whole story)
	// and which categories the Assistant should check, then start the review. The
	// page that owns the story renders this and supplies its chapters and scenes;
	// the open request comes from the shared store, raised by the row menu, the
	// command palette, the review pane, or the chat's /review command.

	let {
		storyId,
		storySlug,
		chapters,
		scenes,
		defaultSceneId = null
	}: {
		storyId: string;
		storySlug: string;
		chapters: { id: string; title: string | null; role?: ChapterRole | null }[];
		scenes: { id: string; chapterId: string | null; title: string | null }[];
		// The scene open in the editor, used when the request names no scene.
		defaultSceneId?: string | null;
	} = $props();

	const reviewHref = $derived(resolve('/stories/[id]/review', { id: storySlug }));

	// The scene and chapter the review can target, from the request or the page.
	const sceneId = $derived(reviewModal.request.sceneId ?? defaultSceneId ?? null);
	const scene = $derived(scenes.find((s) => s.id === sceneId) ?? null);
	const chapterId = $derived(reviewModal.request.chapterId ?? scene?.chapterId ?? null);
	const chapter = $derived(chapters.find((c) => c.id === chapterId) ?? null);

	// How the job's label names the chapter in a sentence, as a chapter draft's
	// does: "this chapter" for an untitled one with no number.
	function chapterInLabel(c: (typeof chapters)[number]): string {
		const number = chapterNumbers(chapters, scenes)[chapters.findIndex((x) => x.id === c.id)];
		return chapterInSentence(c, number)?.name ?? 'this chapter';
	}

	// Which levels are offered, narrowed to what the context allows.
	const levels = $derived.by(() => {
		const out: { id: ReviewLevel; label: string }[] = [];
		if (sceneId) out.push({ id: 'scene', label: 'This scene' });
		if (chapterId) out.push({ id: 'chapter', label: 'This chapter' });
		out.push({ id: 'story', label: 'The whole story' });
		return out;
	});

	// What the running review reports back while it works. The modal stays open
	// on a chapter or story pass and polls the job; closing it leaves the review
	// running, tracked by the card in the corner.
	// The job reports 'running', 'done' and 'failed'; 'notstarted' is this
	// component's own, set when the enqueue never produced a job to poll. The
	// state is left open so a state added on the server still lands in the
	// "no longer running" branch rather than reading as progress.
	type Progress = {
		state: string;
		phase?: 'summaries' | 'patterns' | 'scenes' | 'consistency' | 'done';
		// Why the run never started, shown under the notstarted heading. refused
		// marks a server rejection, which is what a duplicate of a review already
		// running comes back as.
		message?: string;
		refused?: boolean;
		// The server said yes, but its answer could not be read.
		unconfirmed?: boolean;
		completed?: number;
		total?: number;
		currentSceneTitle?: string | null;
		reviewed?: number;
		notes?: number;
		failures?: { sceneTitle?: string | null; message: string }[];
		// The run stopped because it reached the account's spend cap.
		capped?: boolean;
		// The run gave up because request after request failed.
		stoppedFailing?: boolean;
		spentUsd?: number | null;
		spentEstimated?: boolean;
		overCap?: boolean;
	};

	// What the pre-flight estimate reports, and the confirm step built on it. A
	// cost figure is present only when the model has a known price. Only the
	// fields the panel shows are declared.
	type EstimateLine = { label: string; tokens?: number; note?: string };
	type Estimate = {
		scenes: number;
		estTokens: number;
		lines?: EstimateLine[];
		estCostUsd?: number;
		// What the model's replies are expected to cost, where the endpoint prices
		// them; shown alongside the send figure when it is there.
		estCompletionCostUsd?: number;
		warnUsd: number;
		capUsd?: number;
		capEnforceable: boolean;
		wholeBook?: 'fits' | 'chapters' | 'unavailable';
		webSearch?: true;
		// Web search is on and the room the cap keeps for one request is already
		// more than the cap: the review stops at that request. overCapAt names
		// the part of the review it is in. Only each request's first round is
		// checked, so the run can stop sooner, which the note says.
		overCap?: true;
		overCapAt?: 'scene' | 'continuity' | 'habits';
		// A review over the same scope stopped at the spend cap; read of total
		// scenes are done, and the run carries on from it unless started over.
		carryOn?: { read: number; total: number };
		// The writer's reviews already queued or running over the same ground.
		// same: exactly this review, which the queue will not start twice.
		running?: { title: string; areas: string; same: boolean }[];
	};

	// Where a review held at the cap stops, in the names the options carry.
	const OVER_CAP_STOP: Record<'scene' | 'continuity' | 'habits', string> = {
		scene: 'at its longest scene, or sooner',
		continuity:
			'when it starts comparing the scenes to each other (the cross-scene consistency pass), or sooner',
		habits: 'while it looks for habits that repeat in the prose'
	};

	// The estimate is advisory: anything that does not carry the two figures the
	// panel is built on is treated as no estimate at all, and the run goes ahead.
	function isEstimate(value: unknown): value is Estimate {
		const e = value as Estimate | null;
		return (
			!!e &&
			typeof e === 'object' &&
			typeof e.scenes === 'number' &&
			typeof e.estTokens === 'number'
		);
	}

	// The done phase never reaches here: the finished branch above it catches it.
	const PHASE_LABEL: Record<string, string> = {
		summaries: 'Updating scene summaries',
		patterns: 'Looking for habits that repeat in the prose',
		scenes: 'Reading the scenes',
		consistency: 'Comparing the scenes to each other'
	};

	let progress = $state<Progress | null>(null);
	// Bumped on every close and every new run, so a poll loop left over from an
	// earlier run stops writing to the panel.
	let runToken = 0;

	const POLL_MS = 3000;
	const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	async function pollJob(jobId: string, token: number) {
		while (token === runToken) {
			await delay(POLL_MS);
			if (token !== runToken) return;
			try {
				const response = await fetch(
					`/api/jobs/status?kind=review&id=${encodeURIComponent(jobId)}`
				);
				if (!response.ok) continue;
				const next = (await response.json()) as Progress;
				if (token !== runToken) return;
				progress = next;
				if (next.state !== 'running') return;
			} catch {
				// A blip leaves the panel as it was; the next poll catches up.
			}
		}
	}

	// The confirm step: null until an estimate comes back, then the panel that
	// says what the run would send before anything is queued.
	let estimate = $state<Estimate | null>(null);
	let estimating = $state(false);
	const warned = $derived(
		estimate?.estCostUsd !== undefined && overLimit(estimate.estCostUsd, estimate.warnUsd)
	);
	// Carry on from a review over the same scope that stopped at the spend cap.
	// Only offered when the estimate reports one; unticked starts over.
	let carryOn = $state(true);
	const running = $derived(estimate?.running ?? []);
	const runningSame = $derived(running.find((r) => r.same) ?? null);
	// Bumped by every reset of the confirm step, so an estimate request still in
	// flight from before it (the first one, or a carry-on refresh) is dropped
	// rather than landing on a later opening or scope.
	let estimateToken = 0;

	function resetEstimate() {
		estimateToken += 1;
		estimate = null;
		estimating = false;
		carryOn = true;
	}

	function close() {
		runToken += 1;
		progress = null;
		resetEstimate();
		closeReviewModal();
	}

	let level = $state<ReviewLevel>('story');
	// The category checkboxes. "General notes" is the sparing pass; the other
	// three are the exhaustive categories.
	let general = $state(true);
	let picked = $state<Record<ReviewCategory, boolean>>({
		mechanics: false,
		prose: false,
		lore: false,
		queries: false
	});
	// The pattern pass: one note per habit that repeats across a chapter, with
	// the edits that fix it linked to the note.
	let findPatterns = $state(false);
	// How far the pattern pass looks on a whole-story review, and whether the
	// whole-book reach is offered for this story (asked when the modal opens).
	let patternReach = $state<PatternScope>('chapter');
	let wholeBook = $state<'fits' | 'chapters' | 'unavailable'>('unavailable');
	let wholeBookToken = 0;
	// The story the check last ran for, so it runs once per story per opening,
	// and only when the pattern option is ticked on a whole-story review.
	let checkedFor: string | null = null;
	$effect(() => {
		if (!reviewModal.open || level !== 'story' || !findPatterns) return;
		if (checkedFor === storyId) return;
		checkedFor = storyId;
		void checkWholeBook(storyId);
	});
	async function checkWholeBook(forStory: string) {
		const token = ++wholeBookToken;
		wholeBook = 'unavailable';
		try {
			const response = await fetch('/api/assistant/review-job', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ storyId: forStory, wholeBook: true })
			});
			if (!response.ok) return;
			const body = (await response.json()) as { wholeBook?: string };
			if (token !== wholeBookToken) return;
			if (body.wholeBook === 'fits' || body.wholeBook === 'chapters') wholeBook = body.wholeBook;
		} catch {
			// Not offered when the check fails; the chapter pass still is.
		}
	}

	// Reset the form each time the modal opens, choosing the most specific level
	// the context offers.
	let lastOpen = false;
	$effect(() => {
		if (reviewModal.open && !lastOpen) {
			const requested = reviewModal.request.level;
			const available = levels.map((l) => l.id);
			level = requested && available.includes(requested) ? requested : (available[0] ?? 'story');
			general = true;
			picked = { mechanics: false, prose: false, lore: false, queries: false };
			findPatterns = false;
			patternReach = 'chapter';
			wholeBook = 'unavailable';
			checkedFor = null;
			runToken += 1;
			progress = null;
			resetEstimate();
		}
		lastOpen = reviewModal.open;
	});

	// The category set sent to the server: the exhaustive picks, or empty for the
	// sparing general-notes pass.
	const categories = $derived(REVIEW_CATEGORIES.filter((c) => picked[c]));
	// The cross-scene consistency pass runs only over more than one scene.
	const fullReviewNote = $derived.by(() => {
		const extras = [
			picked.queries ? 'fact queries' : null,
			level !== 'scene' ? 'a cross-scene consistency pass' : null
		].filter(Boolean);
		return `A full copyedit of spelling, prose and lore${
			extras.length ? `, plus ${extras.join(' and ')}` : ''
		}.`;
	});
	const patternsOffered = $derived(level !== 'scene' && coversProse(categories));
	const bookOffered = $derived(level === 'story' && wholeBook !== 'unavailable');
	const patterns = $derived<PatternScope | undefined>(
		patternsOffered && findPatterns
			? bookOffered && patternReach === 'book'
				? 'book'
				: 'chapter'
			: undefined
	);

	const CATEGORY_OPTIONS: { id: ReviewCategory; label: string; hint?: string }[] = [
		{ id: 'mechanics', label: 'Spelling and grammar' },
		{ id: 'prose', label: 'Prose and style' },
		{ id: 'lore', label: 'Entities and lore' },
		{
			id: 'queries',
			label: 'Fact queries',
			hint: 'real-world facts, period details, quoted lyrics or poems, and canon in an established setting'
		}
	];

	// Asks what the run would send before queueing it. An estimate that fails
	// never blocks the review: the run starts as it always did.
	async function start() {
		if (level === 'scene' && sceneId) {
			close();
			await reviewSceneWithAssistant(
				sceneId,
				reviewHref,
				categories,
				scene?.title?.trim() ? `"${scene.title}"` : 'this scene'
			);
			return;
		}
		resetEstimate();
		const token = estimateToken;
		estimating = true;
		try {
			const body = await fetchEstimate(false);
			if (token !== estimateToken) return;
			estimating = false;
			if (body) {
				estimate = body;
				return;
			}
		} catch (err) {
			if (token !== estimateToken) return;
			console.warn('review estimate unavailable, starting the review anyway:', err);
			estimating = false;
		}
		await run();
	}

	async function fetchEstimate(startOver: boolean): Promise<Estimate | null> {
		const response = await fetch('/api/assistant/review-job', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				storyId,
				chapterId: level === 'chapter' ? chapterId : undefined,
				categories,
				patterns,
				startOver,
				estimate: true
			})
		});
		if (!response.ok) throw new Error(`estimate failed: ${response.status}`);
		const body: unknown = await response.json();
		return isEstimate(body) ? body : null;
	}

	// The figures follow the carry-on choice: carrying on reads fewer scenes.
	// A refresh that fails keeps the figures shown; the choice still applies.
	async function setCarryOn(next: boolean) {
		carryOn = next;
		const token = ++estimateToken;
		try {
			const body = await fetchEstimate(!next);
			if (body && token === estimateToken && estimate) estimate = body;
		} catch (err) {
			console.warn('review estimate refresh failed:', err);
		}
	}

	async function run() {
		// A chapter or story pass runs in the background: the modal turns into a
		// progress panel over it until the writer closes it.
		const startOver = !!estimate?.carryOn && !carryOn;
		resetEstimate();
		runToken += 1;
		const token = runToken;
		progress = { state: 'running' };
		// Without a job id there is nothing to poll: the run never started, so the
		// panel says so rather than reporting a review that finished with no notes.
		const onJobId = (jobId: string | null, failure?: JobStartFailure) => {
			if (token !== runToken) return;
			if (jobId) {
				void pollJob(jobId, token);
				return;
			}
			progress = {
				state: 'notstarted',
				message: failure?.message,
				refused: failure?.reason === 'rejected' && failure?.status !== 409,
				unconfirmed: failure?.unconfirmed
			};
		};
		if (level === 'chapter' && chapterId && chapter) {
			await startBackgroundReview({
				storyId,
				chapterId,
				categories,
				patterns,
				startOver,
				label: chapterInLabel(chapter),
				reviewHref,
				onJobId
			});
		} else {
			await startBackgroundReview({
				storyId,
				categories,
				patterns,
				startOver,
				label: 'your story',
				reviewHref,
				onJobId
			});
		}
	}
</script>

{#if reviewModal.open}
	<div
		class="modal-backdrop"
		role="presentation"
		onclick={(event) => {
			if (event.target === event.currentTarget) close();
		}}
	>
		<div
			class="modal-panel modal-lg"
			role="dialog"
			aria-modal="true"
			aria-label="Review with the Assistant"
			use:modal={{ close }}
		>
			<div class="modal-head">
				<div class="modal-head-main">
					<h2 class="modal-title">Review with the Assistant</h2>
				</div>
			</div>

			<div class="modal-body">
				{#if progress}
					<div class="rm-progress">
						{#if progress.state === 'failed'}
							<p class="rm-phase">The review did not finish.</p>
							<p class="rm-note">Check the Assistant endpoint in your settings, then try again.</p>
						{:else if progress.state === 'notstarted'}
							<p class="rm-phase">
								{progress.unconfirmed
									? 'The review may have started.'
									: 'The review could not be started.'}
							</p>
							<p class="rm-note">{progress.message ?? 'Try again in a moment.'}</p>
							{#if progress.refused}
								<p class="rm-note">
									If a review of this story is already running, that one carries on. The card in the
									bottom corner shows it.
								</p>
							{/if}
						{:else if progress.capped}
							<p class="rm-phase">
								Stopped after {progress.reviewed ?? 0} of {progress.total ?? 0} scenes, {capStopPhrase(
									progress.spentUsd ?? 0,
									progress.spentEstimated
								)}.
							</p>
							<p class="rm-note">
								{capContinueAdvice(
									progress.spentUsd ?? 0,
									'run the review again',
									progress.overCap
								)}
								<HelpLink topic="assistant-setup" label="usage and cost" />
							</p>
						{:else if progress.stoppedFailing}
							<p class="rm-phase">
								Stopped after {progress.reviewed ?? 0} of {progress.total ?? 0} scenes, because request
								after request failed.
							</p>
							<p class="rm-note">
								Check the endpoint in your settings, then run the review again to continue.
							</p>
						{:else if progress.state === 'done' || progress.phase === 'done'}
							<p class="rm-phase">Review finished.</p>
							<p class="rm-note">
								{#if progress.notes}
									Open the review page to read the {progress.notes} note{progress.notes === 1
										? ''
										: 's'} it left.
								{:else}
									Nothing to read yet. Notes appear on the review page when the Assistant leaves
									any.
								{/if}
							</p>
						{:else if progress.state !== 'running'}
							<p class="rm-phase">The review is no longer running.</p>
							<p class="rm-note">
								Open the review page to see anything it left, or start the review again.
							</p>
						{:else}
							<p class="rm-phase">
								{PHASE_LABEL[progress.phase ?? 'summaries'] ?? 'Working through the story'}...
							</p>
							{#if progress.phase === 'scenes' && progress.total}
								<p class="rm-note">
									Scene {Math.min((progress.completed ?? 0) + 1, progress.total)} of {progress.total}{progress.currentSceneTitle
										? `: ${progress.currentSceneTitle}`
										: ''}
								</p>
							{:else}
								<p class="rm-note">You can close this window. The review keeps running.</p>
							{/if}
						{/if}
						{#if progress.failures?.length}
							<ul class="rm-failures">
								{#each progress.failures as failure, i (i)}
									<li>
										{#if failure.sceneTitle}<strong>{failure.sceneTitle}:</strong>{/if}
										{failure.message}
									</li>
								{/each}
							</ul>
						{/if}
					</div>
				{:else if estimate}
					{#if runningSame}
						<div class="rm-running" role="status">
							<p class="rm-phase">This review is already running or waiting to start.</p>
							<p class="rm-note">
								"{runningSame.title}", checking {runningSame.areas}. Starting it again adds nothing.
								The card in the bottom corner shows how it is going.
							</p>
						</div>
					{:else if running.length}
						<div class="rm-running" role="status">
							<p class="rm-phase">
								{running.length === 1
									? 'A review that covers some of the same scenes is already running or waiting to start.'
									: 'Reviews that cover some of the same scenes are already running or waiting to start.'}
							</p>
							<ul class="rm-lines">
								{#each running as other, i (i)}
									<li>"{other.title}", checking {other.areas}</li>
								{/each}
							</ul>
							<p class="rm-note">
								Go back to change what to review, or start anyway to run both. Both may leave notes
								on the same scenes.
							</p>
						</div>
					{/if}
					<div class="rm-confirm" class:rm-warn={warned}>
						<p class="rm-phase">
							{estimate.scenes} scene{estimate.scenes === 1 ? '' : 's'} to review, about {formatNumber(
								estimate.estTokens
							)} tokens to send.
						</p>
						{#if estimate.carryOn && !runningSame}
							<label class="choice rm-carry">
								<input
									type="checkbox"
									checked={carryOn}
									onchange={(event) => setCarryOn(event.currentTarget.checked)}
									aria-describedby="rm-carry-hint"
								/>
								<span>
									Carry on from the review that stopped ({estimate.carryOn.read} of {estimate
										.carryOn.total} scenes read)
									<span class="choice-hint" id="rm-carry-hint">
										Untick to start over and read every scene again.
									</span>
								</span>
							</label>
						{/if}
						{#if estimate.wholeBook === 'chapters'}
							<p class="rm-note">
								The book is too long for your model to read at once, so it is read chapter by
								chapter.
							</p>
						{/if}
						{#if estimate.lines?.length}
							<ul class="rm-lines">
								{#each estimate.lines as line, i (i)}
									<li>
										<span class="rm-line-label">{line.label}</span>
										<span class="rm-line-value">
											{line.tokens !== undefined
												? `${formatNumber(line.tokens)} tokens`
												: line.note}
										</span>
									</li>
								{/each}
							</ul>
						{/if}
						{#if estimate.estCostUsd !== undefined}
							<p class="rm-note">
								{estimateCostNote(estimate.estCostUsd, estimate.estCompletionCostUsd)}
							</p>
						{:else}
							<p class="rm-note">{NO_PRICE_NOTE}</p>
						{/if}
						{#if estimate.capUsd !== undefined && !estimate.capEnforceable}
							<p class="rm-note">{capNotAppliedNote(estimate.capUsd)}</p>
						{/if}
						{#if estimate.webSearch && estimate.overCap && estimate.capUsd !== undefined}
							<p class="rm-note">
								Web search is on for this story, and these figures do not include it. Your spend cap
								of ${money(estimate.capUsd)} is too low to leave room for searches, so the review will
								stop {OVER_CAP_STOP[estimate.overCapAt ?? 'scene']}. Raise the cap under Account,
								Assistant to review more.
							</p>
						{:else if estimate.webSearch}
							<p class="rm-note">
								Web search is on for this story, and these figures do not include it.{estimate.capUsd !==
									undefined && estimate.capEnforceable
									? ' Your spend cap keeps extra room for searches, so the review can stop at the cap before it has spent it all. If it does, raise the cap.'
									: ''}
							</p>
						{/if}
						{#if !(estimate.webSearch && estimate.overCap) && estimate.capUsd !== undefined && estimate.capEnforceable && estimate.estCostUsd !== undefined && overLimit(estimate.estCostUsd, estimate.capUsd)}
							<p class="rm-note">{overCapNote(estimate.capUsd)}</p>
						{/if}
						{#if warned}
							<p class="rm-note">
								{overWarnNote(estimate.warnUsd)} Review a chapter at a time to spend less.
							</p>
						{/if}
					</div>
				{:else}
					<fieldset class="field-set rm-group">
						<legend>What to review</legend>
						{#each levels as option (option.id)}
							<label class="choice">
								<input type="radio" name="review-level" value={option.id} bind:group={level} />
								<span>{option.label}</span>
							</label>
						{/each}
					</fieldset>

					<fieldset class="field-set rm-group">
						<legend>What to check</legend>
						<label class="choice">
							<input
								type="checkbox"
								bind:checked={general}
								disabled={categories.length > 0}
								aria-describedby="rm-general-hint"
							/>
							<span>
								General notes
								<span class="choice-hint" id="rm-general-hint">a few high-value observations</span>
							</span>
						</label>
						{#each CATEGORY_OPTIONS as option (option.id)}
							<label class="choice">
								<input
									type="checkbox"
									bind:checked={picked[option.id]}
									aria-describedby={option.hint ? `rm-${option.id}-hint` : undefined}
								/>
								<span>
									{option.label}
									{#if option.hint}
										<span class="choice-hint" id="rm-{option.id}-hint">{option.hint}</span>
									{/if}
								</span>
							</label>
						{/each}
						<p class="rm-note">
							{#if categories.length === 0}
								The Assistant leaves a few high-value notes.
							{:else if isFullReview(categories)}
								{fullReviewNote}
							{:else}
								An exhaustive pass over the categories you picked.
							{/if}
						</p>
						{#if patternsOffered}
							<label class="choice">
								<input type="checkbox" bind:checked={findPatterns} />
								<span>
									Look for habits that repeat in the prose
									<span class="choice-hint">
										one note per habit, with the fixes linked to it.
										<a
											href={resolve('/docs/[topic]', { topic: 'assistant-review' })}
											target="_blank"
										>
											How this works
										</a>
									</span>
								</span>
							</label>
							{#if findPatterns && bookOffered}
								<div class="rm-reach">
									<label class="choice">
										<input
											type="radio"
											name="pattern-reach"
											value="chapter"
											bind:group={patternReach}
										/>
										<span>Within each chapter</span>
									</label>
									<label class="choice">
										<input
											type="radio"
											name="pattern-reach"
											value="book"
											bind:group={patternReach}
										/>
										<span>Across the whole book</span>
									</label>
									{#if patternReach === 'book' && wholeBook === 'chapters'}
										<p class="rm-note">
											The book is too long for your model to read at once, so it is read chapter by
											chapter. A habit that shows only faintly in each chapter may be missed.
										</p>
									{/if}
								</div>
							{/if}
						{/if}
					</fieldset>
				{/if}
			</div>

			<div class="modal-foot">
				<div class="modal-foot-note"></div>
				{#if progress}
					<button class="btn btn-sm btn-primary" type="button" onclick={close}>Close</button>
				{:else if estimate}
					<button class="btn btn-sm btn-secondary" type="button" onclick={resetEstimate}>
						Back
					</button>
					{#if !runningSame}
						<button class="btn btn-sm btn-primary" type="button" onclick={run}>
							{warned || running.length ? 'Start anyway' : 'Start review'}
						</button>
					{/if}
				{:else}
					<button class="btn btn-sm btn-secondary" type="button" onclick={close}>Cancel</button>
					<button
						class="btn btn-sm btn-primary"
						type="button"
						onclick={start}
						disabled={estimating}
					>
						{estimating ? 'Checking...' : 'Start review'}
					</button>
				{/if}
			</div>
		</div>
	</div>
{/if}

<style>
	.rm-reach {
		margin-left: 24px;
	}
	/* The overlay, panel, head and footer come from the modal primitive; what is
	   left here is the spacing of the two option groups. */
	.rm-group {
		margin-bottom: 14px;
	}
	.rm-group > legend {
		margin-bottom: 7px;
	}
	.rm-note {
		margin: 8px 0 0;
		font-size: var(--text-meta);
		color: var(--text-faint);
	}
	.rm-progress,
	.rm-confirm {
		padding: 4px 0;
	}
	/* Above the warning threshold the confirm step is deliberately louder, so an
	   expensive run is not started by reflex. */
	.rm-confirm.rm-warn {
		padding: 12px 14px;
		border: 1px solid var(--danger);
		border-radius: var(--radius-sm, 4px);
		background: color-mix(in srgb, var(--danger) 8%, transparent);
	}
	.rm-confirm.rm-warn .rm-phase {
		font-weight: 600;
	}
	/* A review already running over the same ground: a standing notice above
	   the figures, in the colours of the shared warning banner. */
	.rm-running {
		margin-bottom: 12px;
		padding: 12px 14px;
		border: 1px solid color-mix(in oklab, var(--status-draft) 32%, transparent);
		border-radius: var(--radius-sm);
		background: color-mix(in oklab, var(--status-draft) 12%, transparent);
	}
	.rm-carry {
		margin-top: 10px;
	}
	.rm-phase {
		margin: 0;
		font-size: var(--text-base);
		color: var(--text);
	}
	/* The estimate's line items: a quiet breakdown under the headline figure. */
	.rm-lines {
		margin: 10px 0 0;
		padding: 0;
		list-style: none;
		font-size: var(--text-meta);
		color: var(--text-faint);
	}
	.rm-lines li {
		display: flex;
		justify-content: space-between;
		gap: 12px;
		padding: 3px 0;
	}
	.rm-line-value {
		flex: 0 1 auto;
		text-align: right;
	}
	.rm-failures {
		margin: 12px 0 0;
		padding-left: 18px;
		font-size: var(--text-meta);
		color: var(--text-faint);
	}
	.rm-failures li {
		margin-bottom: 4px;
	}
</style>
