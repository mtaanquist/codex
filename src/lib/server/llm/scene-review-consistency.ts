// The consistency pass: a survey of the scenes' summaries for facts that
// contradict each other, then confirm rounds that read the scenes concerned
// and leave notes.
import { storyAssistantPreferences, universePreferences } from '../assistant-preferences.ts';
import type { PreferenceSetting } from '../../assistant-preferences.ts';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { scenes, stories } from '../db/schema.ts';
import {
	assembleContext,
	assembleStoryFrame,
	buildSystemMessage,
	estimateTokens
} from './context/assemble.ts';
import { DEFAULT_BUDGET_TOKENS, windowBudget } from './context/budgets.ts';
import {
	buildConfirmMessage,
	buildSurveyMessage,
	parseCandidates,
	splitSurveyChunks,
	SURVEY_RETRY_MESSAGE,
	type ContinuityCandidate,
	type SurveyScene
} from './prompts/review.ts';
import { relatedBudgetTokens } from './enrich-context.ts';
import { sceneSummaryToSend, type SceneSummarySource } from '../summary-currency.ts';
import {
	completeDetailed,
	keepNotesStagedBefore,
	notesStagedBefore,
	type GatewayDeps
} from './gateway.ts';
import { modelContextWindow, resolveLlmConfig } from './config.ts';
import { SpendCapError, type SpendMeter } from './spend.ts';
import { logEvent } from '../log.ts';
import type { ChatMessage } from './providers/types.ts';
import { assistantReadable, storyIsLive } from '../universe-scope.ts';
import {
	RELATED_FRAME_TOKENS,
	MIN_RELATED_TOKENS,
	type RelatedRun,
	newRelatedRun,
	lookupWhere,
	reviewRelated
} from './scene-review-related.ts';

// Continuity pass sizing (provisional, like the context budgets): the survey listing
// takes half the reviewer's window (the context assembly's default when unknown) and
// splits into sequential chunks past it.
const SURVEY_WINDOW_SHARE = 0.5;
// Confirm rounds carry the full text of the scenes a candidate names, so each
// body is capped at a quarter of the same budget (four scenes' worth of room).
const CONFIRM_SCENE_SHARE = 4;
// The most candidates one pass will confirm. A confirm round costs a request
// each, so a survey that flags everything is cut off rather than run for hours;
// the result reports that it was capped.
const MAX_CANDIDATES = 24;
// A confirm round reads no scenes (the text is in the message) and stages at
// most a note or two, so a small budget is enough.
const CONFIRM_TOOL_BUDGET = 6;
// Only the two note-staging tools are offered; nothing else has a job here.
const CONFIRM_TOOL_NAMES = ['leave_comment', 'suggest_edit'];

export function surveyBudgetTokens(contextWindow: number | undefined): number {
	return windowBudget(contextWindow, SURVEY_WINDOW_SHARE, DEFAULT_BUDGET_TOKENS);
}

function confirmBodyChars(budgetTokens: number): number {
	return Math.floor((budgetTokens * 4) / CONFIRM_SCENE_SHARE);
}

// What one pass produced: the notes it staged, and why it had to stop calling
// tools when it did not finish on its own.
export type ScenePassResult = {
	notes: number;
	stopped?: 'context' | 'budget';
	// Set when the run's spend ceiling stopped the pass part-way.
	spendCapped?: boolean;
};

// The world context both stages sit on. The survey judges continuity from the
// summaries in its own message, so the frame (story, world, style) and the
// entities (the names, titles, and facts that drift) are what help; the outline
// would only repeat the listing, and the notes and the universe backbone say
// nothing about whether two scenes disagree.
const CONSISTENCY_TIERS = ['frame', 'entities'] as const;
const UNIVERSE_CONSISTENCY_TIERS = ['universe-frame', 'entities'] as const;

export type ConsistencyScope = { storyId: string } | { universeId: string };

function scopeIds(scope: ConsistencyScope) {
	return 'storyId' in scope ? { storyId: scope.storyId } : { universeId: scope.universeId };
}

// What a consistency pass produced: the notes it staged, how many candidate
// contradictions the survey raised, whether the candidate cap cut it short, and
// whether a confirm round had to stop calling tools before it was done.
export type ConsistencyPassResult = {
	notes: number;
	candidates: number;
	capped: boolean;
	stopped?: 'context' | 'budget';
	// Set when the run's spend ceiling was reached and the remaining candidates
	// were left unconfirmed.
	spendCapped?: boolean;
};

// Stage A over one chunk of the listing: no tools, structured output, and one
// corrective retry when the reply does not parse. Throws when the second reply
// is unreadable too, so the run fails loudly rather than reporting a clean pass
// it never made.
async function surveyChunk(
	db: Database,
	opts: {
		userId: string;
		scope: ConsistencyScope;
		system: ChatMessage | null;
		scenes: SurveyScene[];
		chunk?: { index: number; total: number };
		meter?: SpendMeter;
		signal?: AbortSignal;
	},
	deps: GatewayDeps
): Promise<ContinuityCandidate[]> {
	const task: ChatMessage = {
		role: 'user',
		content: buildSurveyMessage(opts.scenes, {
			scope: 'storyId' in opts.scope ? 'story' : 'universe',
			chunk: opts.chunk
		})
	};
	const messages: ChatMessage[] = opts.system ? [opts.system, task] : [task];
	const request = {
		userId: opts.userId,
		...scopeIds(opts.scope),
		role: 'reviewer' as const,
		meter: opts.meter,
		signal: opts.signal
	};
	const first = await completeDetailed(db, { ...request, messages }, deps);
	const parsed = parseCandidates(first.content);
	if (parsed) return parsed;
	const retry = await completeDetailed(
		db,
		{
			...request,
			messages: [
				...messages,
				{ role: 'assistant', content: first.content },
				{ role: 'user', content: SURVEY_RETRY_MESSAGE }
			]
		},
		deps
	);
	const reparsed = parseCandidates(retry.content);
	if (reparsed) return reparsed;
	throw new Error(
		'The continuity survey did not answer with the JSON it was asked for, twice in a row. Nothing was staged.'
	);
}

// The scenes that may still be sent. The gateway refuses a muted story's own
// requests; a universe pass speaks for many stories, so it is asked here.
async function stillReadable(
	db: Database,
	scope: ConsistencyScope,
	list: SurveyScene[]
): Promise<SurveyScene[]> {
	if (!('universeId' in scope)) return list;
	const readable = await assistantReadable(db, [...new Set(list.map((scene) => scene.storyId!))]);
	return list.filter((scene) => readable.has(scene.storyId!));
}

// The shared body of every consistency pass, in two stages: survey the scene
// summaries for candidate contradictions (no tools, one request per chunk of
// the listing), then confirm each candidate against the full text of the scenes
// it names (the note-staging tools only). The scope drives the assembled
// context and the gateway's retrieval reach (a story focus, or the whole
// universe). Throws on gateway failure, like reviewOneScene.
export async function runConsistencyPass(
	db: Database,
	opts: {
		userId: string;
		scope: ConsistencyScope;
		scenes: SurveyScene[];
		// A story run's style notes as read when it opened; read now when unset.
		styleNotes?: string | null;
		// The Assistant preferences as read when the run opened; read now when
		// unset (the story's, or the universe's for a universe pass).
		preferences?: PreferenceSetting;
		// The run's lookups by meaning, so a failure earlier in a story run
		// keeps the confirm rounds from asking again; a fresh one when unset.
		related?: RelatedRun;
		meter?: SpendMeter;
		signal?: AbortSignal;
	},
	deps: GatewayDeps = {}
): Promise<ConsistencyPassResult> {
	const story = 'storyId' in opts.scope ? opts.scope.storyId : undefined;
	const preferences =
		opts.preferences ??
		('storyId' in opts.scope
			? await storyAssistantPreferences(db, opts.scope.storyId, opts.userId)
			: await universePreferences(db, opts.scope.universeId, opts.userId));
	const resolved = await resolveLlmConfig(db, opts.userId, opts.scope);
	const budgetTokens = surveyBudgetTokens(modelContextWindow(resolved.config, 'reviewer'));

	const context = story
		? await assembleStoryFrame(db, {
				userId: opts.userId,
				storyId: story,
				includeTiers: CONSISTENCY_TIERS,
				styleNotes: opts.styleNotes
			})
		: await assembleContext(db, {
				userId: opts.userId,
				universeId: (opts.scope as { universeId: string }).universeId,
				includeTiers: UNIVERSE_CONSISTENCY_TIERS
			});
	// Both stages carry the world context without the tool hint: the survey has
	// no tools at all, and the confirm rounds are handed the scene text already.
	const system = context ? buildSystemMessage(context) : null;

	const chunks = splitSurveyChunks(opts.scenes, budgetTokens);
	const candidates: ContinuityCandidate[] = [];
	let spendCapped = false;
	for (const [i, listed] of chunks.entries()) {
		opts.signal?.throwIfAborted();
		// Between chunks, like between candidates below: the survey has staged
		// nothing yet, so stopping here loses only the chunks not yet listed.
		if (opts.meter?.capReached) {
			spendCapped = true;
			break;
		}
		const chunk = await stillReadable(db, opts.scope, listed);
		if (!chunk.length) continue;
		try {
			candidates.push(
				...(await surveyChunk(
					db,
					{
						userId: opts.userId,
						scope: opts.scope,
						system,
						scenes: chunk,
						...(chunks.length > 1 ? { chunk: { index: i + 1, total: chunks.length } } : {}),
						meter: opts.meter,
						signal: opts.signal
					},
					deps
				))
			);
		} catch (err) {
			if (!(err instanceof SpendCapError)) throw err;
			spendCapped = true;
			break;
		}
	}

	const capped = candidates.length > MAX_CANDIDATES;
	if (capped) {
		logEvent('info', 'assistant.continuity.capped', {
			userId: opts.userId,
			...scopeIds(opts.scope),
			candidates: candidates.length,
			cap: MAX_CANDIDATES
		});
	}

	const byId = new Map(opts.scenes.map((scene) => [scene.id, scene]));
	const bodyChars = confirmBodyChars(budgetTokens);
	const relatedRun = opts.related ?? newRelatedRun();
	const where = await lookupWhere(db, opts.scope, relatedRun, opts.userId);
	let notes = 0;
	let stopped: ConsistencyPassResult['stopped'];
	// Whatever stops the pass part-way (a cancel, a failed request or lookup),
	// the notes earlier rounds staged stay on their scenes; they go out with the
	// error for the run to count.
	try {
		for (const candidate of candidates.slice(0, MAX_CANDIDATES)) {
			opts.signal?.throwIfAborted();
			// Between candidates is the boundary where stopping stages nothing partial.
			if (opts.meter?.capReached) {
				spendCapped = true;
				break;
			}
			// A scene id the survey invented is dropped; a candidate that names none
			// we know is skipped entirely.
			const involved = [...new Set(candidate.sceneIds)]
				.map((id) => byId.get(id))
				.filter((scene): scene is SurveyScene => Boolean(scene));
			if (involved.length < candidate.sceneIds.length) {
				logEvent('info', 'assistant.continuity.unknown-scene', {
					userId: opts.userId,
					...scopeIds(opts.scope),
					named: candidate.sceneIds.length,
					known: involved.length
				});
			}
			if (!involved.length) continue;
			// The claim itself tells of every scene it names, so one that may no
			// longer be read drops the candidate.
			if ((await stillReadable(db, opts.scope, involved)).length < involved.length) continue;
			// One embeddings request per candidate, at most MAX_CANDIDATES a pass.
			// The scene bodies are cut to the survey budget, so the passages get what
			// is left of it after the block's framing, at most their usual share, and
			// none are asked for when not even one would fit.
			const left =
				budgetTokens -
				estimateTokens(buildConfirmMessage(candidate.claim, involved, bodyChars, preferences)) -
				RELATED_FRAME_TOKENS;
			const relatedBudget = Math.min(relatedBudgetTokens(budgetTokens), left);
			const related =
				relatedBudget < MIN_RELATED_TOKENS
					? []
					: await reviewRelated(
							db,
							{
								userId: opts.userId,
								where,
								query: candidate.claim,
								exclude: involved.map((scene) => scene.id),
								budgetTokens: relatedBudget,
								run: relatedRun,
								meter: opts.meter,
								signal: opts.signal
							},
							deps
						);
			opts.signal?.throwIfAborted();
			const task: ChatMessage = {
				role: 'user',
				content: buildConfirmMessage(candidate.claim, involved, bodyChars, preferences, related)
			};
			let result: Awaited<ReturnType<typeof completeDetailed>>;
			try {
				result = await completeDetailed(
					db,
					{
						userId: opts.userId,
						...scopeIds(opts.scope),
						role: 'reviewer',
						enableTools: true,
						toolNames: CONFIRM_TOOL_NAMES,
						toolBudget: CONFIRM_TOOL_BUDGET,
						messages: system ? [system, task] : [task],
						meter: opts.meter,
						signal: opts.signal
					},
					deps
				);
			} catch (err) {
				notes += notesStagedBefore(err);
				if (!(err instanceof SpendCapError)) throw err;
				spendCapped = true;
				break;
			}
			notes += result.notes;
			stopped ??= result.stopped;
		}
	} catch (err) {
		keepNotesStagedBefore(err, notes);
		throw err;
	}
	return {
		notes,
		candidates: candidates.length,
		capped,
		...(stopped ? { stopped } : {}),
		...(spendCapped ? { spendCapped: true } : {})
	};
}

// The story's scenes in order, owner-scoped, with what both stages need: the
// summary (or the body it falls back to) for the survey, the full body for the
// confirm rounds.
export async function storySurveyScenes(
	db: Database,
	userId: string,
	storyId: string
): Promise<SurveyScene[]> {
	const rows = await db
		.select({
			id: scenes.id,
			title: scenes.title,
			summaryMd: scenes.summaryMd,
			summaryGeneratedAt: scenes.summaryGeneratedAt,
			updatedAt: scenes.updatedAt,
			bodyMd: scenes.bodyMd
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
		)
		.orderBy(asc(scenes.globalPosition));
	return rows.map(surveyScene);
}

// A scene as the survey lists it, with an out-of-date summary labelled.
export function surveyScene(row: SceneSummarySource & Omit<SurveyScene, 'summaryMd'>): SurveyScene {
	return {
		id: row.id,
		title: row.title,
		summaryMd: sceneSummaryToSend(row),
		bodyMd: row.bodyMd,
		storyTitle: row.storyTitle,
		storySeries: row.storySeries,
		storySeriesId: row.storySeriesId,
		storyId: row.storyId
	};
}

// The cross-scene pass of a full story review: the two-stage continuity run
// over every scene, looking only for issues that span scenes. Anchors its notes
// like any other review note. Returns how many notes it staged, and why the run
// stopped calling tools when it was cut short. Throws on gateway failure, like
// reviewOneScene.
export async function reviewStoryConsistency(
	db: Database,
	opts: {
		userId: string;
		storyId: string;
		styleNotes?: string | null;
		preferences?: PreferenceSetting;
		related?: RelatedRun;
		meter?: SpendMeter;
		signal?: AbortSignal;
	},
	deps: GatewayDeps = {}
): Promise<ScenePassResult> {
	const surveyScenes = await storySurveyScenes(db, opts.userId, opts.storyId);
	if (surveyScenes.length < 2) return { notes: 0 };
	const result = await runConsistencyPass(
		db,
		{
			userId: opts.userId,
			scope: { storyId: opts.storyId },
			scenes: surveyScenes,
			styleNotes: opts.styleNotes,
			preferences: opts.preferences,
			related: opts.related,
			meter: opts.meter,
			signal: opts.signal
		},
		deps
	);
	return {
		notes: result.notes,
		...(result.stopped ? { stopped: result.stopped } : {}),
		...(result.spendCapped ? { spendCapped: true } : {})
	};
}
