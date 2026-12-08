import { createHash } from 'node:crypto';
import { and, desc, eq, inArray, lt, ne, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { assistantReviewRuns, scenes, type ReviewRunState } from './db/schema.ts';
import { parseCategories, type PatternScope, type ReviewCategory } from '../review-shape.ts';
import type { PreferenceSetting } from '../assistant-preferences.ts';
import type { LanguageSetting } from '../writing-languages.ts';
import { hintedNative } from './llm/prompts/language.ts';
import { queriesOnly, readsNative, readsWording } from './llm/prompts/review.ts';

// Progress storage for the background review job. The job writes its state as
// it advances (one row per pg-boss job id), so the status endpoint can report
// where it is and a retry of the same job after a worker restart can skip the
// scenes already handled.

// What a run was over: the mode, the target and, for a copyedit, the
// categories it checks (in canonical order; "general" is the sparing pass with
// none). The queue holds one unfinished job per key, so a copyedit for other
// categories is its own job rather than refused as a repeat. Stored on the run
// state so a later job over the same scope can pick up where a capped run
// stopped (see adoptCappedRun) - the writer starts that one from the same
// button, so it arrives with a job id the earlier run never saw.
type ScopeInput = {
	storyId?: string;
	universeId?: string;
	chapterId?: string;
	categories?: ReviewCategory[];
	mode?: 'full' | 'continuity';
	patterns?: PatternScope;
};

function scopeTarget(input: ScopeInput): string {
	return input.universeId
		? `universe:${input.universeId}`
		: input.chapterId
			? `${input.storyId}:${input.chapterId}`
			: `${input.storyId}`;
}

export function reviewScopeKey(input: ScopeInput): string {
	const target = scopeTarget(input);
	if (input.mode === 'continuity') return `continuity:${target}`;
	const categories = parseCategories(input.categories);
	const base = `full:${target}:${categories.length ? categories.join('+') : 'general'}`;
	// A pattern pass is part of what the run does, so it is its own scope; a run
	// without one keeps the key it always had.
	return input.patterns ? `${base}:patterns-${input.patterns}` : base;
}

// The house-style keys every key has listed, set or not. A key added since
// (#2273) is listed only when set, so a run made before it existed keeps its
// key.
const FIRST_HOUSE_STYLE_KEYS: readonly string[] = [
	'quoteMarks',
	'serialComma',
	'thoughts',
	'tense',
	'narration'
];

// A short hash of the settings a review's prompts read: the story language,
// the Assistant preferences (the style sheet among them) each pass states (see storyReviewSettingsKey for
// which), the story's style notes for a pass that reads the wording (null
// otherwise, so changing them does not restart a lore-only review), and the
// native language only where the prompts hint at it (see readsNative). Kept
// on the run state rather than in the scope key, so the queue still holds one
// job per scope, and compared when a capped run is adopted: a changed setting
// starts a fresh run instead of carrying the old notes forward as done.
export function reviewSettingsKey(
	language: LanguageSetting,
	preferences: PreferenceSetting | null,
	readsNative: boolean,
	styleNotes: string | null = null,
	// The choices every pass states whatever it reads: how much feedback, the
	// reasons on edits and the content limits.
	choices: PreferenceSetting | null = null,
	// Whether the universe is an established setting, for a run with the
	// queries category (its canon line depends on it); null otherwise.
	established: boolean | null = null
): string {
	// By the warning's id, which a rename keeps (the name and slug change), so
	// an admin renaming a warning does not restart a capped run.
	const limits = [...(choices?.contentLimits ?? [])]
		.map(({ id, limit }) => `${id}:${limit}`)
		.sort();
	const input = JSON.stringify({
		language: language.language,
		native: readsNative ? hintedNative(language) : null,
		preferences: preferences && {
			houseStyle: Object.entries(preferences.houseStyle)
				.filter(([key, value]) => value !== null || FIRST_HOUSE_STYLE_KEYS.includes(key))
				.sort(([a], [b]) => a.localeCompare(b)),
			leaveAlone: [...preferences.leaveAlone].sort(),
			notes: preferences.notes,
			// Only when set, so a run made before the style sheet was keyed keeps
			// its key.
			...(preferences.styleSheet ? { styleSheet: preferences.styleSheet } : {}),
			...(preferences.universeStyleSheet
				? { universeStyleSheet: preferences.universeStyleSheet }
				: {})
		},
		// Only when set, so a run made before style notes were keyed, on a story
		// without them, keeps its key.
		...(styleNotes?.trim() ? { styleNotes: styleNotes.trim() } : {}),
		// Each only when set, so a run made before these were keyed keeps its key.
		...(choices?.feedback ? { feedback: choices.feedback } : {}),
		// "When not obvious" gives the same prompt as not set.
		...(choices?.editReasons && choices.editReasons !== 'unobvious'
			? { editReasons: choices.editReasons }
			: {}),
		...(limits.length ? { contentLimits: limits } : {}),
		// Only for a queries run, so every other run keeps its key.
		...(established === null ? {} : { established })
	});
	return createHash('sha256').update(input).digest('hex').slice(0, 16);
}

// The settings key for a story review run. The preferences and style notes
// count where the scene passes read the wording, which covers every review a
// pattern pass runs in (see runPatternScope).
export function storyReviewSettingsKey(
	settings: ReviewSettings,
	categories: ReviewCategory[] | undefined,
	patterns: PatternScope | undefined
): string {
	const parsed = parseCategories(categories);
	const reads = readsWording(parsed);
	return reviewSettingsKey(
		settings.language,
		reads ? settings.preferences : null,
		readsNative(parsed, patterns),
		reads ? settings.styleNotes : null,
		// Only the sparing pass (no categories) states how much feedback, and a
		// queries-only pass, which suggests no edits, states no reasons.
		parsed.length
			? {
					...settings.preferences,
					feedback: null,
					...(queriesOnly(parsed) ? { editReasons: null } : {})
				}
			: settings.preferences,
		parsed.includes('queries') ? (settings.established ?? false) : null
	);
}

// The settings a review run reads once when it opens: what it keys itself on
// (reviewSettingsKey) and what every scene review and the pattern pass state,
// so an edit made while the run is going cannot split it between two sets.
export type ReviewSettings = {
	language: LanguageSetting;
	preferences: PreferenceSetting;
	styleNotes: string | null;
	// The universe is an established published setting (see storyReviewSettingsKey).
	established?: boolean;
};

// The earlier progress of a review could not be read. The review does not
// start over in its place (that would bill every scene again); the attempt
// fails so pg-boss can retry it.
export class ReviewRunLoadError extends Error {
	constructor(cause: unknown) {
		super('Could not read the earlier progress of this review. Try again in a moment.', { cause });
		this.name = 'ReviewRunLoadError';
	}
}

export function emptyReviewRun(): ReviewRunState {
	return {
		phase: 'summaries',
		total: 0,
		completed: [],
		reviewed: 0,
		failed: 0,
		notes: 0,
		failures: []
	};
}

export async function loadReviewRun(
	db: Database,
	jobId: string,
	userId?: string
): Promise<ReviewRunState | null> {
	const where = userId
		? and(eq(assistantReviewRuns.jobId, jobId), eq(assistantReviewRuns.userId, userId))
		: eq(assistantReviewRuns.jobId, jobId);
	const [row] = await db
		.select({ state: assistantReviewRuns.state })
		.from(assistantReviewRuns)
		.where(where);
	return row?.state ?? null;
}

// The work a capped run over this scope already did, for a later run to carry
// forward. Only the newest run over the scope counts, and only if it was
// capped: a run that finished within its ceiling is done, and a fresh review of
// the same story must really review every scene again, even when an older
// capped run is still on record.
//
// A continuation of a capped run saves its own row (not capped) as soon as it
// starts, so it becomes the newest. If it then never finished (it threw, which
// completes its job with the row part-way, or it was cancelled), its row holds
// the capped run's scenes plus its own, and that is what is carried forward.
//
// The counts come across, but not the ceiling: each run gets the whole budget
// again, which is what "run the review again to continue" promises.
//
// A run made under other settings (see reviewSettingsKey) is not continued.
// A row saved before the settings were recorded has none, and is continued as
// it always was.
export async function adoptCappedRun(
	db: Database,
	opts: { userId: string; scope: string; settings?: string }
): Promise<ReviewRunState | null> {
	const row = await newestRun(db, opts.userId, opts.scope);
	if (!row || !resumable(row.state)) return null;
	if (opts.settings && row.state.settings && row.state.settings !== opts.settings) return null;
	return carryForward(db, row.state, opts.scope);
}

// The writer chose to start a review over instead of carrying on from a run
// that stopped: every run over the scope that a later run could adopt is
// dropped, so neither this run nor one after it picks the old work up. Only
// those rows go; a finished run's row stays for the status endpoint. keepJobId
// is the starting run's own job, which a retry must not lose.
export async function dropCappedRuns(
	db: Database,
	opts: { userId: string; scope: string; keepJobId?: string }
): Promise<number> {
	const where = [
		eq(assistantReviewRuns.userId, opts.userId),
		sql`${assistantReviewRuns.state} ->> 'scope' = ${opts.scope}`
	];
	if (opts.keepJobId) where.push(ne(assistantReviewRuns.jobId, opts.keepJobId));
	const rows = await db
		.select({ jobId: assistantReviewRuns.jobId, state: assistantReviewRuns.state })
		.from(assistantReviewRuns)
		.where(and(...where));
	const drop = rows.filter((row) => resumable(row.state)).map((row) => row.jobId);
	if (drop.length === 0) return 0;
	await db.delete(assistantReviewRuns).where(inArray(assistantReviewRuns.jobId, drop));
	return drop.length;
}

// The stopped-pass counts (see ReviewRunState.budgetStops) that still apply:
// a scene rewritten since its stopped pass starts its count over, so its next
// pass is a fresh one. Used when a run is picked up again, by a retry of the
// same job or by a continuation.
export async function currentBudgetStops(
	db: Database,
	state: ReviewRunState
): Promise<Record<string, number>> {
	const stopped = Object.keys(state.budgetStops ?? {});
	const rewritten = stopped.length ? await editedSince(db, state, stopped) : new Set<string>();
	return Object.fromEntries(
		Object.entries(state.budgetStops ?? {}).filter(([id]) => !rewritten.has(id))
	);
}

// The scenes among ids edited since their last pass read them. A scene with no
// recorded time (a row saved before they were kept) is taken as unedited.
async function editedSince(
	db: Database,
	state: ReviewRunState,
	ids: string[]
): Promise<Set<string>> {
	const stamps = state.reviewedAt ?? {};
	const stamped = ids.filter((id) => stamps[id]);
	if (stamped.length === 0) return new Set();
	// Compared in SQL at full precision: a JS Date keeps only milliseconds, so
	// an edit in the same millisecond as the stamp would read as before it.
	const rows = await db
		.select({ id: scenes.id })
		.from(scenes)
		.innerJoin(
			sql`unnest(array[${sql.join(
				stamped.map((id) => sql`${id}`),
				sql`, `
			)}]::uuid[], array[${sql.join(
				stamped.map((id) => sql`${stamps[id]}`),
				sql`, `
			)}]::timestamptz[]) as stamp(id, at)`,
			sql`stamp.id = ${scenes.id}`
		)
		.where(sql`${scenes.updatedAt} > stamp.at`);
	return new Set(rows.map((row) => row.id));
}

async function newestRun(
	db: Database,
	userId: string,
	scope: string
): Promise<{ jobId: string; state: ReviewRunState } | null> {
	const [row] = await db
		.select({ jobId: assistantReviewRuns.jobId, state: assistantReviewRuns.state })
		.from(assistantReviewRuns)
		.where(
			and(
				eq(assistantReviewRuns.userId, userId),
				sql`${assistantReviewRuns.state} ->> 'scope' = ${scope}`
			)
		)
		.orderBy(desc(assistantReviewRuns.updatedAt))
		.limit(1);
	return row ?? null;
}

// Capped, or a continuation of a capped run that stopped before it finished.
// A run that finished cleanly, or a fresh run that never carried anything
// forward, is not resumed.
function resumable(state: ReviewRunState): boolean {
	if (state.capped) return true;
	return !!state.carriedForward && (state.phase !== 'done' || !!state.aborted);
}

// A failed scene, and one the writer edited since its pass, leave the completed
// list so the continuation reviews them again; their counts and messages go
// with them. Notes the earlier pass left stay on the scene, and the next pass
// is shown them so it does not repeat them. A failed scene that had stopped on
// the tool budget keeps its stopped-pass count and the stamp it is judged by,
// so the failure does not hand it a fresh set of passes.
async function carryForward(
	db: Database,
	state: ReviewRunState,
	scope: string
): Promise<ReviewRunState> {
	const failedScenes = new Set(state.failedScenes ?? []);
	const kept = state.completed.filter((id) => !failedScenes.has(id));
	const edited = await editedSince(db, state, kept);
	const redo = new Set([...failedScenes, ...edited]);
	const budgetStops = await currentBudgetStops(db, state);
	const reviewedAt = Object.fromEntries(
		Object.entries(state.reviewedAt ?? {}).filter(
			([id]) => !redo.has(id) || budgetStops[id] !== undefined
		)
	);
	// A scene that stays done is not reviewed again, so its stamp has nothing
	// left to do; an unfinished, failed or edited scene keeps its own.
	const completed = kept.filter((id) => !edited.has(id));
	const finished = new Set(completed);
	const stopSequenceStart = Object.fromEntries(
		Object.entries(state.stopSequenceStart ?? {}).filter(([id]) => !finished.has(id))
	);
	return {
		...emptyReviewRun(),
		scope,
		completed,
		reviewed: Math.max(0, state.reviewed - edited.size),
		failed: Math.max(0, state.failed - failedScenes.size),
		notes: state.notes,
		// Scene failures only, for the scenes that stay done: the earlier run's
		// own messages (a cap it hit, a price it lacked) say nothing about this
		// one.
		failures: state.failures.filter((failure) => failure.sceneId && !redo.has(failure.sceneId)),
		...(Object.keys(reviewedAt).length ? { reviewedAt } : {}),
		// The passes a scene that stopped on the tool budget has had, so its
		// bound holds across the continuation.
		...(Object.keys(budgetStops).length ? { budgetStops } : {}),
		// Kept for an edited scene too, whose count starts over: its fresh pass
		// is still shown the notes the stopped passes left that were turned down.
		...(Object.keys(stopSequenceStart).length ? { stopSequenceStart } : {}),
		...(state.summariesRefreshed ? { summariesRefreshed: true } : {}),
		// The pattern pass's surveys, notes, and fixed scenes, so a continued run
		// neither pays for them again nor raises the same habits twice.
		...(state.patterns ? { patterns: state.patterns } : {}),
		capped: false,
		spentUsd: 0,
		carriedForward: true
	};
}

// How long a finished run's progress is kept. The rows only serve the status
// endpoint and a resume, so old ones are swept rather than kept for good.
export const REVIEW_RUN_RETENTION_DAYS = 30;

export async function purgeReviewRuns(
	db: Database,
	retentionDays = REVIEW_RUN_RETENTION_DAYS
): Promise<number> {
	const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
	const deleted = await db
		.delete(assistantReviewRuns)
		.where(lt(assistantReviewRuns.updatedAt, cutoff))
		.returning({ jobId: assistantReviewRuns.jobId });
	return deleted.length;
}

export async function saveReviewRun(
	db: Database,
	opts: { jobId: string; userId: string; state: ReviewRunState }
): Promise<void> {
	await db
		.insert(assistantReviewRuns)
		.values({ jobId: opts.jobId, userId: opts.userId, state: opts.state })
		.onConflictDoUpdate({
			target: assistantReviewRuns.jobId,
			set: { state: opts.state, updatedAt: sql`clock_timestamp()` }
		});
}
