import { storyLanguage } from '../language.ts';
import { storyAssistantPreferences } from '../assistant-preferences.ts';
import { IN_CONTEXT } from './prompts/format.ts';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { dbNowText } from '../db-clock.ts';
import {
	scenes,
	stories,
	universes,
	type ReviewFailure,
	type ReviewRunState
} from '../db/schema.ts';
import {
	adoptCappedRun,
	currentBudgetStops,
	dropCappedRuns,
	emptyReviewRun,
	loadReviewRun,
	ReviewRunLoadError,
	reviewScopeKey,
	saveReviewRun,
	storyReviewSettingsKey,
	type ReviewSettings
} from '../review-runs.ts';
import { needsSummary, summariseStory } from './summaries.ts';
import {
	planBookPass,
	reviewerReplyTokens,
	runPatternPass,
	type PatternUnit
} from './pattern-pass.ts';
import {
	assembleContext,
	assembleSceneDelta,
	assembleStoryFrame,
	buildSystemMessage,
	type AssembledContext
} from './context/assemble.ts';
import {
	buildReviewMessage,
	priorForPass,
	queriesOnly,
	QUERIES_ONLY_WITHOUT,
	newestNotesWithin,
	relatedPassagesBlock,
	type PriorNote,
	type SurveyScene
} from './prompts/review.ts';
import {
	runPatternScope,
	isFullReview,
	type PatternScope,
	type ReviewCategory
} from '../../review-shape.ts';
import { summaryIsCurrent } from '../summary-currency.ts';
import { completeDetailed, notesStagedBefore, type GatewayDeps } from './gateway.ts';
import { modelContextWindow, resolveLlmConfig, type ResolvedConfig } from './config.ts';
import { CAP_NOT_APPLIED_MESSAGE, SpendCapError, spentFields, type SpendMeter } from './spend.ts';
import { jobSpendMeter } from './job-spend.ts';
import { errorFields, logEvent } from '../log.ts';
import type { ChatMessage } from './providers/types.ts';
import { storyAssistantOn, storyIsLive } from '../universe-scope.ts';
import { seriesPlaceLine, seriesPlaces, storyReadingOrder } from '../series.ts';
import {
	sendsRelated,
	type RelatedRun,
	newRelatedRun,
	sceneRelated
} from './scene-review-related.ts';
import {
	surveyBudgetTokens,
	type ScenePassResult,
	type ConsistencyScope,
	type ConsistencyPassResult,
	runConsistencyPass,
	storySurveyScenes,
	surveyScene,
	reviewStoryConsistency
} from './scene-review-consistency.ts';
import {
	turnedDownAssistantNotes,
	openAssistantNotes,
	priorNotesBudget
} from './scene-review-notes.ts';
export { countAssistantNotes, TURNED_DOWN_CAP, priorNotesBudget } from './scene-review-notes.ts';

export { surveyBudgetTokens, type ScenePassResult } from './scene-review-consistency.ts';

export {
	sendsRelated,
	relatedWhere,
	type RelatedRun,
	newRelatedRun,
	sceneRelatedTokens
} from './scene-review-related.ts';

// Tool budgets for the exhaustive passes. A focused or full pass stages one
// tool call per note plus the scene read, so the account's conservative
// default would cut it off mid-review; the consistency pass must read every
// scene before it can compare anything. The gateway clamps both to its own
// ceiling.
//
// A focused pass gets the account's lookups per review area (A, 16 to 100,
// default 64; see config.ts) for each area it checks, since each area stages
// its own notes: a full review (all three) asks for 3 x A, which the gateway
// caps at 200. The minimal tool profile halves whatever is asked for (see
// gateway.ts).
//
// The tool budget a pass over these areas asks for; none for the sparing pass,
// which runs on the account's own limit. A later pass on a scene whose last
// pass stopped on the budget (resumed) only finishes what is left, so it gets
// one area's worth. With L the account limit (the gateway takes the larger),
// a full-review scene costs at most min(max(3 x A, L), 200) + 2 x max(A, L)
// calls (max(192, L) + 2 x max(64, L) at the default), and a general review (no
// areas, every pass on L) at most 3 x L, all halved under the minimal profile.
// The bound is per edit: a scene edited since its
// stopped pass (accepting a suggestion counts) starts its count over. A pass the
// spend cap stops, or one that fails, is not counted, but the scene is not tried
// again until the writer runs the review again.
export function focusedPassBudget(
	categories: ReviewCategory[],
	perArea: number,
	resumed = false
): number | undefined {
	if (categories.length === 0) return undefined;
	return perArea * (resumed ? 1 : categories.length);
}

// How many passes a scene gets in one run when each stops on the tool budget
// with notes staged: the first and two more that carry on from its staged
// notes. A pass that stopped without staging anything is not repeated, since
// another would likely do the same.
const MAX_BUDGET_PASSES = 3;

// The world tiers (entities, lore, notes, the universe backbone) only matter to
// the lore and queries categories (a query must not be a clash with the
// writer's own world, and needs the setting). A pass that checks spelling or prose alone is judged on the
// scene text and the style notes in the frame, so it ships the lean set instead
// and saves the rest of the prefill. The sparing pass (no categories) can raise
// anything, so it keeps the full stack.
const LEAN_REVIEW_TIERS = ['frame', 'summaries', 'scene-local'] as const;

// The minimal tool profile offers only the three basic tools, and an endpoint
// marked as unable to call tools offers none.
function offersPatternTool(config: ResolvedConfig): boolean {
	return config.toolProfile !== 'minimal' && config.supportsTools !== false;
}

// One pattern unit per chapter in scope (the unfiled scenes count as one), in
// story order. A chapter of a single scene has nothing to recur across; its
// scene review covers it.
export function chapterPatternUnits(
	targets: { id: string; title: string | null; chapterId: string | null; bodyMd: string }[]
): PatternUnit[] {
	const units = new Map<string, PatternUnit>();
	for (const scene of targets) {
		const key = scene.chapterId ?? 'unfiled';
		let unit = units.get(key);
		if (!unit) {
			unit = { key, scope: 'chapter', scenes: [] };
			units.set(key, unit);
		}
		unit.scenes.push({ id: scene.id, title: scene.title, bodyMd: scene.bodyMd });
	}
	return [...units.values()].filter((unit) => unit.scenes.length > 1);
}

export function reviewTiers(categories: ReviewCategory[]): readonly string[] | undefined {
	if (categories.length === 0 || categories.includes('lore') || categories.includes('queries')) {
		return undefined;
	}
	return LEAN_REVIEW_TIERS;
}

// The Assistant-as-reviewer run, shared by the inline single-scene endpoint and
// the whole-story / chapter background job. It assembles the scene's context,
// asks the reviewer to leave its notes through the staging tools, and runs the
// gateway. Nothing here touches the prose: suggest_edit / leave_comment stage
// review suggestions and comments the author later accepts or rejects.

// The text a caught error contributes to a failure list. Long provider messages
// are cut so a notification title stays readable.
const MAX_FAILURE_MESSAGE = 200;

export function failureMessage(err: unknown): string {
	const text = (err instanceof Error ? err.message : String(err)).trim();
	if (!text) return 'The review failed for an unknown reason.';
	return text.length > MAX_FAILURE_MESSAGE ? `${text.slice(0, MAX_FAILURE_MESSAGE)}...` : text;
}

// A pass that answered but was cut short is a degraded outcome, not a clean
// run, so it is named in the failure list even though nothing threw.
function stoppedMessage(stopped: 'context' | 'budget'): string {
	return stopped === 'context'
		? 'Stopped early: the scene filled the model context window.'
		: 'Stopped early: the run reached its tool-call limit.';
}

// One scene through the reviewer. Returns how many notes the run staged.
// Throws if the gateway fails (no endpoint, unreachable, disabled), so the
// caller can report it.
//
// storyFrame is the scene-independent context, assembled once by a multi-scene
// caller: the system message is then identical from scene to scene, and only
// the scene-local delta changes, in the user message. Without it the scene
// carries the whole seven-tier assembly in its system message, which is what a
// single inline review wants.
export async function reviewOneScene(
	db: Database,
	opts: {
		userId: string;
		storyId: string;
		scene: { id: string; title: string | null };
		categories?: ReviewCategory[];
		storyFrame?: AssembledContext;
		// Accumulates what this pass spends, for a run with a ceiling.
		meter?: SpendMeter;
		signal?: AbortSignal;
		// Whether leave_pattern_note is on offer; resolved from the account's
		// tool profile when the caller has not.
		patternTool?: boolean;
		// Notes from the same run that cover this scene but sit elsewhere (a
		// chapter pattern noted on another scene), carried like its own.
		extraPrior?: PriorNote[];
		// The run's language and preferences, read once when it opened; read
		// here when unset (a single inline review).
		settings?: ReviewSettings;
		// Set when the last pass over this scene stopped on the tool budget: when
		// the first pass of that sequence read the scene. This pass gets one
		// area's budget, carries on from the notes still open, and is shown the
		// ones the writer rejected or resolved since then.
		stoppedSince?: string;
		// Where the notes the writer turned down are listed from, when that is
		// not stoppedSince: the start of a run of stopped passes the writer has
		// since edited the scene in. The pass keeps its full budget.
		turnedDownSince?: string;
		// The run's resolved config; resolved here when unset.
		config?: ResolvedConfig;
		// The run's lookups by meaning (see RelatedRun); a fresh one when unset.
		related?: RelatedRun;
	},
	deps: GatewayDeps = {}
): Promise<ScenePassResult> {
	const categories = opts.categories ?? [];
	const config = opts.config ?? (await resolveLlmConfig(db, opts.userId, opts.storyId)).config;
	const patternTool = !queriesOnly(categories) && (opts.patternTool ?? offersPatternTool(config));
	const includeTiers = reviewTiers(categories);
	let system: ChatMessage | null = null;
	let scenePrefix = '';
	let sceneTextIncluded = false;
	let established = opts.storyFrame?.establishedSetting ?? false;
	if (opts.storyFrame) {
		system = buildSystemMessage(opts.storyFrame, { tools: true });
		const delta = await assembleSceneDelta(db, {
			userId: opts.userId,
			storyId: opts.storyId,
			sceneId: opts.scene.id,
			entityNames: opts.storyFrame.sources.entities.map((e) => e.name),
			includeTiers
		});
		if (delta?.text) scenePrefix = `${delta.text}\n\n`;
		sceneTextIncluded = delta?.includedTiers.includes('scene-local') ?? false;
	} else {
		const context = await assembleContext(db, {
			userId: opts.userId,
			storyId: opts.storyId,
			sceneId: opts.scene.id,
			includeTiers
		});
		if (context) {
			system = buildSystemMessage(context, { tools: true });
			sceneTextIncluded = context.includedTiers.includes('scene-local');
			established = context.establishedSetting;
		}
	}
	const own = await openAssistantNotes(db, opts.scene.id);
	// Within their own share of the model's window (see priorNotesBudget), so a
	// long run of stopped passes cannot crowd the scene out of the request. The
	// chapter pattern notes go last, as the newest.
	const prior = newestNotesWithin(
		priorForPass(categories, [
			...own,
			...(opts.extraPrior ?? []).filter(
				(note) => !own.some((o) => o.kind === note.kind && o.body === note.body)
			)
		]),
		priorNotesBudget(modelContextWindow(config, 'reviewer'), config.reviewAreaBudget)
	);
	// The carry-on wording only while a note from the stopped passes is still
	// open; the writer may have decided all of them. The budget stays cut either
	// way, which keeps the bound on a scene's calls.
	const stopped = opts.stoppedSince !== undefined;
	const carryOn =
		stopped && (await openAssistantNotes(db, opts.scene.id, opts.stoppedSince)).length > 0;
	const turnedDownSince = opts.turnedDownSince ?? opts.stoppedSince;
	const turnedDown =
		turnedDownSince === undefined
			? []
			: await turnedDownAssistantNotes(db, opts.scene.id, turnedDownSince);
	const task: ChatMessage = {
		role: 'user',
		content:
			scenePrefix +
			buildReviewMessage(
				opts.scene,
				prior,
				categories,
				sceneTextIncluded,
				patternTool,
				IN_CONTEXT,
				opts.settings?.language ?? (await storyLanguage(db, opts.storyId, opts.userId)),
				opts.settings?.preferences ??
					(await storyAssistantPreferences(db, opts.storyId, opts.userId)),
				{ carryOn, stopped, turnedDown },
				established
			)
	};
	// A spelling, prose or queries pass is told to stay inside its categories,
	// and would only pay for passages it must not use.
	const related = !sendsRelated(categories)
		? []
		: await sceneRelated(
				db,
				{
					userId: opts.userId,
					storyId: opts.storyId,
					sceneId: opts.scene.id,
					contextWindow: modelContextWindow(config, 'reviewer'),
					run: opts.related ?? newRelatedRun(),
					meter: opts.meter,
					signal: opts.signal
				},
				deps
			);
	// The lookup leaves the passages out quietly on a stop, so the stop is
	// raised here rather than sending the request anyway.
	opts.signal?.throwIfAborted();
	if (related.length > 0) task.content += `\n\n${relatedPassagesBlock(related)}`;
	const messages: ChatMessage[] = system ? [system, task] : [task];
	const result = await completeDetailed(
		db,
		{
			userId: opts.userId,
			storyId: opts.storyId,
			role: 'reviewer',
			enableTools: true,
			messages,
			factQueries: categories.includes('queries'),
			...(queriesOnly(categories) ? { withoutTools: QUERIES_ONLY_WITHOUT } : {}),
			...(categories.length === 0
				? {}
				: { toolBudget: focusedPassBudget(categories, config.reviewAreaBudget, stopped) }),
			meter: opts.meter,
			signal: opts.signal
		},
		deps
	);
	return { notes: result.notes, ...(result.stopped ? { stopped: result.stopped } : {}) };
}

// Scenes whose summary is missing or out of date, by the same rule the summary
// pass applies. Checked before a story-level review so the run only enters the
// summary pass when there is something for it to write.
async function staleSummaryCount(db: Database, userId: string, storyId: string): Promise<number> {
	const rows = await db
		.select({
			bodyMd: scenes.bodyMd,
			summaryMd: scenes.summaryMd,
			summaryGeneratedAt: scenes.summaryGeneratedAt,
			updatedAt: scenes.updatedAt
		})
		.from(scenes)
		.innerJoin(stories, eq(scenes.storyId, stories.id))
		.where(
			and(
				eq(scenes.storyId, storyId),
				eq(stories.ownerId, userId),
				storyIsLive(),
				isNull(scenes.deletedAt)
			)
		);
	return rows.filter((row) =>
		!row.bodyMd?.trim()
			? // The pass clears an Assistant summary of an emptied scene.
				row.summaryGeneratedAt !== null && row.summaryMd !== null
			: needsSummary({
					summaryMd: row.summaryMd,
					summaryGeneratedAt: row.summaryGeneratedAt,
					changedSince: row.summaryGeneratedAt
						? !summaryIsCurrent(row.summaryGeneratedAt, row.updatedAt)
						: false
				})
	).length;
}

// A story-level review reads scene summaries (the survey stage works from them
// alone), so it brings them up to date first. The summary pass skips fresh rows
// internally; the count above keeps the run out of it entirely when nothing is
// stale. A failure here is reported, not fatal: the review still runs on the
// summaries that exist.
async function refreshSummaries(
	db: Database,
	opts: { userId: string; storyId: string; meter?: SpendMeter; signal?: AbortSignal },
	deps: GatewayDeps
): Promise<{ refreshed: boolean; failures: ReviewFailure[]; capped: boolean }> {
	try {
		if ((await staleSummaryCount(db, opts.userId, opts.storyId)) === 0) {
			return { refreshed: false, failures: [], capped: false };
		}
		const result = await summariseStory(db, opts, deps);
		const failures: ReviewFailure[] =
			result.failed > 0
				? [
						{
							message: `${result.failed} summar${result.failed === 1 ? 'y' : 'ies'} could not be written before the review.`
						}
					]
				: [];
		// The ceiling is shared with the rest of the run, so a summary phase that
		// spends it stops the review before it starts. Said plainly here, or the
		// run reports a stop with nothing to explain it.
		if (result.capped) failures.push({ message: SUMMARIES_CAPPED_MESSAGE });
		return {
			refreshed: result.scenes + result.chapters > 0,
			failures,
			capped: result.capped ?? false
		};
	} catch (err) {
		return {
			refreshed: false,
			failures: [{ message: `Summaries could not be updated: ${failureMessage(err)}` }],
			capped: false
		};
	}
}

export const SUMMARIES_CAPPED_MESSAGE =
	'Bringing the summaries up to date stopped before the next request could take it past your spend cap.';

// How a standalone continuity review went: how many scenes were in scope, how
// many notes it staged, and whether the pass ran at all (it is skipped when
// there is nothing to compare, fewer than two scenes). candidates and
// candidatesCapped report the survey stage: how many contradictions it raised,
// and whether the candidate cap left some unconfirmed. failures names anything
// degraded that did not stop the run (a summary that could not be written, a
// pass cut short).
export type ContinuityReviewResult = {
	scenes: number;
	notes: number;
	ran: boolean;
	candidates?: number;
	candidatesCapped?: boolean;
	failures?: ReviewFailure[];
	summariesRefreshed?: boolean;
	// Set when the run stopped because it had spent the account's ceiling.
	capped?: boolean;
	spentUsd?: number;
	spentEstimated?: boolean;
	// Set when the request held back could alone cost more than the whole cap.
	overCap?: boolean;
};

// The settings a review run states, read once when it opens. The style notes
// are what the review frame asks the reviewer to judge the prose against.
export async function readReviewSettings(
	db: Database,
	storyId: string,
	userId: string
): Promise<ReviewSettings> {
	const [row] = await db
		.select({ styleNotes: stories.styleNotes, established: universes.establishedSetting })
		.from(stories)
		.innerJoin(universes, eq(stories.universeId, universes.id))
		.where(eq(stories.id, storyId));
	return {
		language: await storyLanguage(db, storyId, userId),
		preferences: await storyAssistantPreferences(db, storyId, userId),
		styleNotes: row?.styleNotes ?? null,
		established: row?.established ?? false
	};
}

// The run state a review writes as it advances, when it was queued with a job
// id. Saving progress is a convenience: a write that fails is logged and the
// review carries on, and without a job id nothing is stored at all (the inline
// and test callers). Loading it is not: a run that could not read the earlier
// progress would review and bill every scene again, so the attempt fails with
// ReviewRunLoadError and the worker leaves it to pg-boss to retry.
type RunWriter = { state: ReviewRunState; save: () => Promise<void> };

async function openRun(
	db: Database,
	opts: {
		jobId?: string;
		userId: string;
		scope: string;
		// The run's settings key (see reviewSettingsKey); left out where the run
		// carries nothing forward that the settings shape.
		settings?: string;
		// False when the writer chose to start over: a stopped run over the scope
		// is dropped rather than adopted (see dropCappedRuns). A retry of this
		// same job still picks up its own progress.
		carryOn?: boolean;
	}
): Promise<RunWriter> {
	let state: ReviewRunState | null = null;
	if (opts.jobId) {
		try {
			state = await loadReviewRun(db, opts.jobId);
			// A retry of the same job after a settings change starts over: the
			// scenes it already did followed the old settings, and keeping them
			// under either key would let a continuation carry them forward wrongly.
			if (state?.settings && opts.settings && state.settings !== opts.settings) state = null;
			// A retry of the same job: a scene the writer edited since its stopped
			// pass starts its count over (a continuation does this in carryForward).
			if (state?.budgetStops) state.budgetStops = await currentBudgetStops(db, state);
			// A capped run completes its job, so the writer's "run the review again
			// to continue" arrives as a new job with no row of its own. The capped
			// run over the same scope is adopted under the new id, so the scenes it
			// already reviewed are not reviewed (and billed) a second time.
			if (!state && opts.carryOn === false) {
				await dropCappedRuns(db, {
					userId: opts.userId,
					scope: opts.scope,
					keepJobId: opts.jobId
				});
			} else {
				state ??= await adoptCappedRun(db, {
					userId: opts.userId,
					scope: opts.scope,
					settings: opts.settings
				});
			}
		} catch (err) {
			logEvent('error', 'review_run.load_failed', { jobId: opts.jobId, ...errorFields(err) });
			throw new ReviewRunLoadError(err);
		}
	}
	const current = state ?? emptyReviewRun();
	current.scope = opts.scope;
	if (opts.settings) current.settings = opts.settings;
	// The earlier attempt's stop flags and reported spend described that attempt,
	// so they are cleared. The cap is the meter's (jobSpendMeter): a retry of the
	// same job carries on from what its earlier attempts spent, and only a new
	// job picking up a capped run starts with the whole ceiling.
	current.capped = false;
	current.aborted = false;
	current.spentUsd = 0;
	delete current.spentEstimated;
	delete current.overCap;
	return {
		state: current,
		async save() {
			if (!opts.jobId) return;
			try {
				await saveReviewRun(db, { jobId: opts.jobId, userId: opts.userId, state: current });
			} catch (err) {
				logEvent('error', 'review_run.save_failed', { jobId: opts.jobId, ...errorFields(err) });
			}
		}
	};
}

// A standalone story continuity review: the consistency pass on its own, with
// no per-scene copyedit passes before it. Reuses reviewStoryConsistency over
// every non-deleted scene in the story, owner-scoped. Skipped when the story has
// fewer than two scenes (nothing spans).
export async function reviewStoryContinuity(
	db: Database,
	opts: { userId: string; storyId: string; jobId?: string; signal?: AbortSignal },
	deps: GatewayDeps = {}
): Promise<ContinuityReviewResult> {
	const run = await openRun(db, {
		...opts,
		scope: reviewScopeKey({ storyId: opts.storyId, mode: 'continuity' })
	});
	// Fresh per attempt: the pass re-runs from the start every time, so a retry
	// after a crash must not report the crash the earlier attempt hit.
	const failures: ReviewFailure[] = [];
	const meter = await jobSpendMeter(db, opts);

	// The survey stage compares scene summaries, so they are brought up to date
	// before anything is compared.
	run.state.phase = 'summaries';
	await run.save();
	const summaries = await refreshSummaries(db, { ...opts, meter }, deps);
	failures.push(...summaries.failures);
	run.state.summariesRefreshed = summaries.refreshed;
	run.state.failures = failures;

	const targets = await storySurveyScenes(db, opts.userId, opts.storyId);
	run.state.total = targets.length;
	if (targets.length < 2) {
		run.state.phase = 'done';
		await run.save();
		await meter.flush();
		return {
			scenes: targets.length,
			notes: 0,
			ran: false,
			failures,
			summariesRefreshed: summaries.refreshed
		};
	}
	// The summary phase shares the ceiling, so it can spend it before the pass
	// starts. Reported as a capped run rather than as a pass that found nothing.
	if (summaries.capped || meter.capReached) {
		run.state.phase = 'done';
		run.state.failures = failures;
		run.state.capped = true;
		Object.assign(run.state, spentFields(meter));
		await run.save();
		await meter.flush();
		return {
			scenes: targets.length,
			notes: 0,
			ran: false,
			failures,
			summariesRefreshed: summaries.refreshed,
			capped: true,
			...spentFields(meter)
		};
	}
	const pass = await continuityPass(
		db,
		run,
		meter,
		{ userId: opts.userId, scope: { storyId: opts.storyId }, scenes: targets, signal: opts.signal },
		failures,
		deps
	);
	return { scenes: targets.length, ...pass, summariesRefreshed: summaries.refreshed };
}

// The consistency pass of a continuity review, recorded on its run: the
// notes, and failures added to those the run had before it.
async function continuityPass(
	db: Database,
	run: RunWriter,
	meter: SpendMeter,
	input: { userId: string; scope: ConsistencyScope; scenes: SurveyScene[]; signal?: AbortSignal },
	failures: ReviewFailure[],
	deps: GatewayDeps
): Promise<Omit<ContinuityReviewResult, 'scenes' | 'summariesRefreshed'>> {
	// The pass re-runs from the start on a continuation or a retry, so the notes
	// an earlier attempt counted are not added to this one's.
	run.state.notes = 0;
	run.state.phase = 'consistency';
	await run.save();
	let result: ConsistencyPassResult;
	try {
		result = await runConsistencyPass(db, { ...input, meter }, deps);
	} catch (err) {
		// The confirm rounds' notes before the stop stay on their scenes.
		run.state.notes = notesStagedBefore(err);
		run.state.failed += 1;
		run.state.failures = [...failures, { message: failureMessage(err) }];
		run.state.phase = 'done';
		await run.save();
		throw err;
	}
	if (result.stopped) failures.push({ message: stoppedMessage(result.stopped) });
	if (meter.notApplied)
		failures.push({ message: meter.notAppliedMessage ?? CAP_NOT_APPLIED_MESSAGE });
	run.state.notes = result.notes;
	run.state.failures = failures;
	run.state.phase = 'done';
	if (result.spendCapped) {
		run.state.capped = true;
		Object.assign(run.state, spentFields(meter));
	}
	await run.save();
	await meter.flush();
	return {
		notes: result.notes,
		ran: true,
		candidates: result.candidates,
		candidatesCapped: result.capped,
		failures,
		...(result.spendCapped ? { capped: true, ...spentFields(meter) } : {})
	};
}

// A universe-wide continuity review: one pass across every story in the
// universe, looking for facts that contradict each other between books. The
// universe-scoped tools reach any story, and leave_comment resolves a scene's
// own owning story, so a contradiction found in one story anchors there even
// though the pass was launched at the universe. Skipped when the universe holds
// fewer than two scenes.
export async function reviewUniverseContinuity(
	db: Database,
	opts: { userId: string; universeId: string; jobId?: string; signal?: AbortSignal },
	deps: GatewayDeps = {}
): Promise<ContinuityReviewResult> {
	const run = await openRun(db, {
		...opts,
		scope: reviewScopeKey({ universeId: opts.universeId, mode: 'continuity' })
	});
	const meter = await jobSpendMeter(db, { userId: opts.userId, jobId: opts.jobId });
	const places = await seriesPlaces(db, opts.universeId);
	// In reading order (series by series, each book by book), so the survey
	// listing groups each story's scenes together and reads earlier books
	// first.
	const rows = (
		await db
			.select({
				id: scenes.id,
				title: scenes.title,
				summaryMd: scenes.summaryMd,
				summaryGeneratedAt: scenes.summaryGeneratedAt,
				updatedAt: scenes.updatedAt,
				bodyMd: scenes.bodyMd,
				storyTitle: stories.title,
				storyId: stories.id
			})
			.from(scenes)
			.innerJoin(stories, eq(scenes.storyId, stories.id))
			.where(
				and(
					eq(stories.universeId, opts.universeId),
					eq(stories.ownerId, opts.userId),
					storyIsLive(),
					storyAssistantOn(),
					isNull(scenes.deletedAt)
				)
			)
			.orderBy(storyReadingOrder(), asc(scenes.globalPosition))
	).map((row) => {
		const place = places.get(row.storyId);
		return surveyScene({
			...row,
			storySeries: place ? seriesPlaceLine(place) : undefined,
			storySeriesId: place?.seriesId
		});
	});
	run.state.total = rows.length;
	if (rows.length < 2) {
		run.state.phase = 'done';
		await run.save();
		return { scenes: rows.length, notes: 0, ran: false, failures: [] };
	}
	const pass = await continuityPass(
		db,
		run,
		meter,
		{
			userId: opts.userId,
			scope: { universeId: opts.universeId },
			scenes: rows,
			signal: opts.signal
		},
		[],
		deps
	);
	return { scenes: rows.length, ...pass };
}

// How a whole-story or chapter review went: the counts, everything degraded
// along the way (#528), whether the run was cancelled part-way, and whether it
// had to write summaries before it could start.
export type StoryReviewResult = {
	reviewed: number;
	failed: number;
	notes: number;
	failures: ReviewFailure[];
	aborted?: boolean;
	summariesRefreshed?: boolean;
	// How many scenes were in scope, so a report can say "N of M".
	total: number;
	// Set when the run stopped at a scene boundary because it had spent the
	// account's ceiling; a distinct outcome from a failure or a cancellation.
	// spentUsd is what it had spent when it stopped, approximate when
	// spentEstimated is set.
	capped?: boolean;
	spentUsd?: number;
	spentEstimated?: boolean;
	// Set when the request held back could alone cost more than the whole cap.
	overCap?: boolean;
};

// A whole-story or single-chapter review: every non-deleted scene in scope,
// owner-scoped through the story. Errors on one scene are caught so a single
// unreachable turn does not abandon the rest; the result reports how many
// scenes were reviewed, how many failed and why, and how many notes were
// staged. Cancelling through the signal stops the loop and marks the result
// aborted, rather than counting the scenes never reached as failures.
//
// With a jobId the run records its progress as it goes, so the status endpoint
// can show it and a retry of the same job skips the scenes already handled,
// unless its settings key changed, which starts the run over.
export async function reviewStoryScenes(
	db: Database,
	opts: {
		userId: string;
		storyId: string;
		chapterId?: string;
		categories?: ReviewCategory[];
		// The pattern pass to run before the scene reviews; none when unset.
		patterns?: PatternScope;
		// Read every scene, rather than carry on from a run over the same scope
		// that stopped at the spend cap (see openRun).
		startOver?: boolean;
		jobId?: string;
		signal?: AbortSignal;
	},
	deps: GatewayDeps = {}
): Promise<StoryReviewResult> {
	const patterns = runPatternScope(opts.categories ?? [], opts.patterns, opts.chapterId);
	const scope = {
		storyId: opts.storyId,
		chapterId: opts.chapterId,
		categories: opts.categories,
		patterns
	};
	const settings = await readReviewSettings(db, opts.storyId, opts.userId);
	const run = await openRun(db, {
		userId: opts.userId,
		jobId: opts.jobId,
		scope: reviewScopeKey(scope),
		settings: storyReviewSettingsKey(settings, opts.categories, patterns),
		carryOn: !opts.startOver
	});
	const done = new Set(run.state.completed);
	// Only the scene failures carry over from an earlier attempt, alongside the
	// scenes they belong to. Run-level messages (the summary phase, the cap, the
	// cross-scene pass) are this attempt's own and are raised again if they still
	// apply, so an earlier attempt's cap is not reported for one that hit none.
	const failures: ReviewFailure[] = run.state.failures.filter((failure) => failure.sceneId);
	let reviewed = run.state.reviewed;
	let failed = run.state.failed;
	let notes = run.state.notes;

	// The ceiling is shared across every phase of the run (summaries, the scene
	// passes, the cross-scene pass), so one review cannot spend it several times
	// over.
	const meter = await jobSpendMeter(db, opts);
	// The reviewer's window sizes the pattern pass; its tool support decides
	// whether the scene reviews offer leave_pattern_note.
	const resolved = await resolveLlmConfig(db, opts.userId, opts.storyId);

	// Scene summaries feed both the context assembly and the cross-scene pass, so
	// the run brings them up to date before it reviews anything.
	run.state.phase = 'summaries';
	await run.save();
	const summaries = await refreshSummaries(db, { ...opts, meter }, deps);
	failures.push(...summaries.failures);
	if (summaries.refreshed) run.state.summariesRefreshed = true;

	const where = [
		eq(scenes.storyId, opts.storyId),
		eq(stories.ownerId, opts.userId),
		storyIsLive(),
		isNull(scenes.deletedAt)
	];
	if (opts.chapterId) where.push(eq(scenes.chapterId, opts.chapterId));
	const targets = await db
		.select({
			id: scenes.id,
			title: scenes.title,
			chapterId: scenes.chapterId,
			bodyMd: scenes.bodyMd
		})
		.from(scenes)
		.innerJoin(stories, eq(scenes.storyId, stories.id))
		.where(and(...where))
		.orderBy(asc(scenes.globalPosition));

	// The scene-independent context, assembled once for the whole run: every
	// scene then shares one system message, byte for byte, so an endpoint's
	// prompt prefix cache holds across the run.
	const storyFrame =
		targets.length > 0
			? ((await assembleStoryFrame(db, {
					userId: opts.userId,
					storyId: opts.storyId,
					includeTiers: reviewTiers(opts.categories ?? []),
					styleNotes: settings.styleNotes
				})) ?? undefined)
			: undefined;

	run.state.phase = 'scenes';
	run.state.total = targets.length;
	run.state.failures = failures;
	await run.save();

	let aborted = false;
	// A summary phase that spent the ceiling stops the run here: the scene loop
	// would break on its first check anyway, and this way the outcome is capped
	// rather than a review that reports nothing.
	let capped = summaries.capped;

	// The pattern pass runs before the scene reviews when the review covers the
	// prose, so its notes reach each scene review as already said.
	let scenePrior = new Map<string, PriorNote[]>();
	// The fixes are staged through suggest_edit, so an endpoint that cannot call
	// tools would pay for the pass and get nothing from it.
	if (!capped && patterns && resolved.config.supportsTools !== false) {
		const contextWindow = modelContextWindow(resolved.config, 'reviewer');
		const budgetTokens = surveyBudgetTokens(contextWindow);
		const units =
			patterns === 'chapter'
				? chapterPatternUnits(targets)
				: targets.length > 1
					? [
							(
								await planBookPass(db, {
									userId: opts.userId,
									storyId: opts.storyId,
									scenes: targets,
									contextWindow,
									budgetTokens,
									replyTokens: reviewerReplyTokens(resolved.config, contextWindow),
									settings
								})
							).unit
						]
					: [];
		if (units.length) {
			run.state.phase = 'patterns';
			run.state.patterns ??= [];
			await run.save();
			const notesBefore = notes;
			const failuresBefore = [...failures];
			// What the pass had staged at its last save, kept for a pass that
			// throws (a stop) so the run still reports it.
			let saved: { notes: number; failures: ReviewFailure[] } = { notes: 0, failures: [] };
			try {
				const pass = await runPatternPass(
					db,
					{
						userId: opts.userId,
						storyId: opts.storyId,
						units,
						budgetTokens,
						state: run.state.patterns,
						save: async (progress) => {
							saved = { notes: progress.notes, failures: [...progress.failures] };
							run.state.notes = notesBefore + progress.notes;
							run.state.failures = [...failuresBefore, ...progress.failures];
							await run.save();
						},
						meter,
						signal: opts.signal,
						settings
					},
					deps
				);
				notes += pass.notes;
				failures.push(...pass.failures);
				if (pass.capped) capped = true;
				scenePrior = pass.prior;
			} catch (err) {
				notes += saved.notes;
				failures.push(...saved.failures);
				if (opts.signal?.aborted) aborted = true;
				else
					failures.push({
						message: `The search for repeated habits failed: ${failureMessage(err)}`
					});
			}
			run.state.notes = notes;
			run.state.failures = failures;
			run.state.phase = 'scenes';
			await run.save();
		}
	}

	// The passages each scene was sent, so a second pass after a budget stop
	// does not embed the scene again, and whether the lookups are off for the
	// rest of the run, the cross-scene pass included.
	const relatedRun = newRelatedRun();
	sceneLoop: for (const scene of targets) {
		if (aborted) break;
		if (opts.signal?.aborted) {
			aborted = true;
			break;
		}
		// Checked between scenes, so a stop never leaves a scene half reviewed.
		if (meter.capReached) {
			capped = true;
			break;
		}
		if (done.has(scene.id)) continue;
		run.state.currentSceneTitle = scene.title;
		// A scene whose pass stopped on the tool budget is reviewed again, from
		// its staged notes (they reach the next pass as prior notes), until it
		// finishes or has had MAX_BUDGET_PASSES. Until then it stays out of done,
		// so a retry or a continuation of this run carries on with it too.
		// How the scene's last pass ended, for what it keeps once it is done.
		let ended: 'clean' | 'stopped' | 'failed' = 'clean';
		for (;;) {
			const stops = run.state.budgetStops?.[scene.id] ?? 0;
			// When the pass read the scene, so a continuation can tell an edit made
			// since then and review the scene again (see adoptCappedRun). The
			// database clock, the one updated_at is stamped with. A pass that carries
			// on after a stopped one keeps the first pass's stamp, so an edit made
			// while any pass of the sequence ran still starts the count over.
			if (stops === 0) {
				run.state.reviewedAt = { ...run.state.reviewedAt, [scene.id]: await dbNowText(db) };
				await run.save();
			}
			const sequenceStart = run.state.stopSequenceStart?.[scene.id];
			// Read before the pass, so nothing between counting its notes and saving
			// them can fail. A row saved without the stamp has no start to the
			// sequence, so nothing counts as turned down since it.
			const passStart = run.state.reviewedAt?.[scene.id] ?? (await dbNowText(db));
			try {
				const pass = await reviewOneScene(
					db,
					{
						userId: opts.userId,
						storyId: opts.storyId,
						scene,
						categories: opts.categories,
						storyFrame,
						meter,
						signal: opts.signal,
						patternTool: offersPatternTool(resolved.config),
						config: resolved.config,
						related: relatedRun,
						extraPrior: scenePrior.get(scene.id),
						settings,
						...(stops > 0 ? { stoppedSince: passStart } : {}),
						// Set after a stop, also when an edit has since started the count
						// over: that fresh pass keeps its full budget but is still shown
						// what the writer turned down from the stopped passes. A row saved
						// without it falls back to stoppedSince.
						...(sequenceStart ? { turnedDownSince: sequenceStart } : {})
					},
					deps
				);
				notes += pass.notes;
				const passes = stops + 1;
				if (pass.stopped === 'budget' && pass.notes > 0 && passes < MAX_BUDGET_PASSES) {
					run.state.budgetStops = { ...run.state.budgetStops, [scene.id]: passes };
					run.state.stopSequenceStart = {
						...run.state.stopSequenceStart,
						[scene.id]: sequenceStart ?? passStart
					};
					run.state.notes = notes;
					await run.save();
					// The same stops as between scenes; the scene stays unfinished.
					if (opts.signal?.aborted) {
						aborted = true;
						break sceneLoop;
					}
					if (meter.capReached) {
						capped = true;
						break sceneLoop;
					}
					continue;
				}
				reviewed += 1;
				if (pass.stopped) {
					ended = 'stopped';
					failures.push({
						sceneId: scene.id,
						sceneTitle: scene.title,
						message: stoppedMessage(pass.stopped)
					});
				}
			} catch (err) {
				// What the pass staged before it stopped stays on the scene, so it
				// counts however the pass ended.
				notes += notesStagedBefore(err);
				// A cancelled run is not a failed scene: stop where it was told to.
				if (opts.signal?.aborted) {
					aborted = true;
					break sceneLoop;
				}
				// Left out of done, so a continuation reviews it (see adoptCappedRun).
				if (err instanceof SpendCapError) {
					capped = true;
					break sceneLoop;
				}
				failed += 1;
				ended = 'failed';
				failures.push({
					sceneId: scene.id,
					sceneTitle: scene.title,
					message: failureMessage(err)
				});
				// A continuation tries it again (see adoptCappedRun).
				run.state.failedScenes = [...(run.state.failedScenes ?? []), scene.id];
			}
			break;
		}
		// Only unfinished scenes keep a count, so an edit that has a done scene
		// reviewed again starts it from nothing. A failed scene keeps its count,
		// since the continuation that tries it again has had no edit to start it
		// over (see carryForward), and its sequence stamp with it. A scene whose
		// last pass finished without a stop has no turned-down notes left to show.
		if (ended !== 'failed' && run.state.budgetStops?.[scene.id] !== undefined) {
			const budgetStops = { ...run.state.budgetStops };
			delete budgetStops[scene.id];
			run.state.budgetStops = budgetStops;
		}
		if (ended === 'clean' && run.state.stopSequenceStart?.[scene.id] !== undefined) {
			const stopSequenceStart = { ...run.state.stopSequenceStart };
			delete stopSequenceStart[scene.id];
			run.state.stopSequenceStart = stopSequenceStart;
		}
		done.add(scene.id);
		run.state.completed = [...done];
		run.state.reviewed = reviewed;
		run.state.failed = failed;
		run.state.notes = notes;
		run.state.failures = failures;
		await run.save();
	}
	run.state.currentSceneTitle = null;

	// A full review ends with one cross-scene pass: the only run that can see
	// drift between scenes (names, timelines, idiom conventions). Pointless
	// for a single scene, and skipped when every per-scene pass failed. When the
	// last scene spent the ceiling, the run is capped so that running it again
	// does only this pass.
	const crossScene =
		!aborted && isFullReview(opts.categories ?? []) && targets.length > 1 && reviewed > 0;
	if (crossScene && meter.capReached) capped = true;
	if (crossScene && !capped) {
		run.state.phase = 'consistency';
		await run.save();
		try {
			const pass = await reviewStoryConsistency(
				db,
				{
					userId: opts.userId,
					storyId: opts.storyId,
					styleNotes: settings.styleNotes,
					preferences: settings.preferences,
					related: relatedRun,
					meter,
					signal: opts.signal
				},
				deps
			);
			notes += pass.notes;
			if (pass.spendCapped) capped = true;
			if (pass.stopped) failures.push({ message: stoppedMessage(pass.stopped) });
		} catch (err) {
			notes += notesStagedBefore(err);
			if (opts.signal?.aborted) aborted = true;
			else {
				failed += 1;
				failures.push({ message: `The cross-scene pass failed: ${failureMessage(err)}` });
			}
		}
	}

	// A ceiling that could not be priced is reported rather than quietly ignored.
	if (meter.notApplied)
		failures.push({ message: meter.notAppliedMessage ?? CAP_NOT_APPLIED_MESSAGE });

	run.state.phase = 'done';
	run.state.reviewed = reviewed;
	run.state.failed = failed;
	run.state.notes = notes;
	run.state.failures = failures;
	if (aborted) run.state.aborted = true;
	if (capped) {
		run.state.capped = true;
		Object.assign(run.state, spentFields(meter));
	}
	await run.save();
	await meter.flush();
	return {
		reviewed,
		failed,
		notes,
		failures,
		total: targets.length,
		...(aborted ? { aborted: true } : {}),
		...(capped ? { capped: true, ...spentFields(meter) } : {}),
		...(summaries.refreshed ? { summariesRefreshed: true } : {})
	};
}
