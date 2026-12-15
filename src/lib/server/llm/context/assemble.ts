import {
	CHAPTER_ROLE_LABELS,
	chapterNumbers,
	UNNUMBERED_CHAPTER_LABEL
} from '../../../chapter-role.ts';
import type { Database } from '../../auth.ts';
import type { ChatMessage } from '../providers/types.ts';
import { DEFAULT_BUDGET_TOKENS, estimateTokens } from './budgets.ts';
import {
	activeLore,
	inScopeEntities,
	liveSceneIds,
	loadStoryScope,
	loadUniverseScope,
	precedingSceneBody,
	sceneNeighbourhood,
	scenesUpTo,
	scopeNotes,
	storySkeleton,
	universeEntities,
	universeSkeleton,
	type ChapterSkeleton,
	type CurrentScene,
	type NeighbourScene,
	type PrecedingScene,
	type RecapScene,
	type ScopeEntity,
	type ScopeLore,
	type ScopeNote,
	type SceneSummary,
	type StorySkeleton,
	type StoryScope,
	type UniverseScope
} from './sources.ts';
import { reviewMentionData } from '../../mention-entities.ts';
import { seriesPlaceLine } from '../../series.ts';
import { OUT_OF_DATE_SCENE_SUMMARY_NOTE } from '../../summary-currency.ts';
import type { MentionEntity } from '#lib/editor-mentions';
import type { LanguageSetting } from '../../../writing-languages.ts';
import type { PreferenceSetting } from '../../../assistant-preferences.ts';
import { chatLanguageRule } from '../prompts/language.ts';
import {
	chatEditReasonLine,
	contentLimitsLine,
	habitNotesLine,
	houseStyleLine,
	leaveAloneLine,
	styleSheetLine
} from '../prompts/preferences.ts';

// Assemble the world context for a request, in tiers, against a token budget.
// The gathering (sources.ts) is settled design; the budget and the order tiers
// are dropped in are calibration decisions the design defers until there is a
// real prose corpus to tune against (see assistant.md "Context assembly" TODO).
// So the numbers and the drop order here are deliberately simple and provisional
// - a single overall budget and a greedy fit - not a tuned per-tier strategy.

export { estimateTokens };

export type ContextTier = { name: string; text: string };

export type BudgetedContext = {
	text: string;
	includedTiers: string[];
	droppedTiers: string[];
	estimatedTokens: number;
};

// Greedily include whole tiers in priority order until the budget is spent;
// a tier that does not fit is dropped and the next, smaller one still gets a
// chance. Empty tiers are skipped silently. Pure, so the policy is testable
// without a database.
export function selectWithinBudget(tiers: ContextTier[], budgetTokens: number): BudgetedContext {
	const blocks: string[] = [];
	const includedTiers: string[] = [];
	const droppedTiers: string[] = [];
	let used = 0;
	for (const tier of tiers) {
		if (!tier.text.trim()) continue;
		const cost = estimateTokens(tier.text);
		if (used > 0 && used + cost > budgetTokens) {
			droppedTiers.push(tier.name);
			continue;
		}
		blocks.push(tier.text);
		includedTiers.push(tier.name);
		used += cost;
	}
	return { text: blocks.join('\n\n'), includedTiers, droppedTiers, estimatedTokens: used };
}

export type AssembledContext = {
	// Which surface this was assembled for: a story focus or the whole universe.
	// Drives the system preamble (see buildSystemMessage).
	kind: 'story' | 'universe';
	text: string;
	estimatedTokens: number;
	budgetTokens: number;
	includedTiers: string[];
	droppedTiers: string[];
	// True when the universe is an established published setting; the system
	// preamble then permits canon knowledge instead of forbidding invention.
	establishedSetting: boolean;
	// What was drawn on, for a future grounding step that cites sources.
	sources: {
		entities: { id: string; kind: ScopeEntity['kind']; name: string }[];
		scenes: { id: string; title: string | null }[];
		lore: { id: string; title: string }[];
	};
};

export type AssembleOptions = {
	userId: string;
	// The focus path: a story (and optionally a scene) the writer has open. When
	// absent, universeId drives the universe-Plan path.
	storyId?: string;
	// The universe path: no story focus, the whole universe in view.
	universeId?: string;
	// The scene in focus, if any; drives the scene-local tier and lore keyword
	// activation. Only meaningful on the focus path.
	sceneId?: string;
	// The writer's question or selection, folded into lore keyword activation.
	focusText?: string;
	// Opt-in for the Write action: include the immediately preceding scene's
	// prose tail in the scene-local tier as a continuity and voice anchor. Off by
	// default so ordinary chat turns are not inflated.
	precedingProse?: boolean;
	budgetTokens?: number;
	// An allow-list of tier names: only these are gathered and rendered. Left
	// out, every tier of the path is assembled. A surface that does not need the
	// world (a review pass that checks no lore, the review survey) names the
	// few tiers it wants; assembly only filters by name, the caller decides.
	includeTiers?: readonly string[];
	// Shared by the assemblies of one run over several scenes of the same
	// story, for the same user and tiers (a chapter draft's estimate): the
	// scope and the scene-independent tiers are read once for all of them.
	cache?: StoryContextCache;
	// The story's language, house style, the habits to leave alone and the
	// writer's notes, stated in the frame. Only the chat passes them: every
	// other surface states them in its own task message, in the mode it needs
	// (a review checks against the house style, a draft keeps to it).
	writingRules?: WritingRules;
};

export type WritingRules = { language: LanguageSetting; preferences: PreferenceSetting };

// See AssembleOptions.cache. Made empty with {} and filled by the first
// assembly that uses it.
export type StoryContextCache = {
	scope?: Promise<StoryScope | null>;
	stable?: Promise<Awaited<ReturnType<typeof gatherStableTiers>>>;
};

function tierWanted(includeTiers: readonly string[] | undefined, name: string): boolean {
	return !includeTiers || includeTiers.includes(name);
}

function keepTiers(tiers: ContextTier[], includeTiers?: readonly string[]): ContextTier[] {
	if (!includeTiers) return tiers;
	return tiers.filter((tier) => includeTiers.includes(tier.name));
}

// The one entry: gather every tier, render, and fit to budget. Branches on the
// scope - a story focus (the Write/Review/story-Plan path) or the whole
// universe (the universe-Plan path). Returns null when the scope is not the
// user's (owner-scoped through the loaders).
export async function assembleContext(
	db: Database,
	options: AssembleOptions
): Promise<AssembledContext | null> {
	if (options.storyId) return assembleStoryContext(db, options, options.storyId);
	if (options.universeId) return assembleUniverseContext(db, options, options.universeId);
	return null;
}

// The tiers that do not depend on the scene in focus: the story frame, its
// outline, the entities, the notes, and the other stories in the universe
// (bodies stay out of the backbone; the model pulls them with get_scene).
// A tier left out of includeTiers is not queried at all. The entities are
// loaded for the lore tier too, since their names drive keyword activation.
async function gatherStableTiers(
	db: Database,
	userId: string,
	scope: StoryScope,
	includeTiers?: readonly string[],
	writingRules?: WritingRules
) {
	const skeleton = tierWanted(includeTiers, 'summaries')
		? await storySkeleton(db, scope.storyId)
		: { chapters: [], orphans: [] };
	const entities =
		tierWanted(includeTiers, 'entities') || tierWanted(includeTiers, 'lore')
			? await inScopeEntities(db, scope.universeId, scope.storyId)
			: [];
	const notes = tierWanted(includeTiers, 'notes')
		? await scopeNotes(db, userId, scope.universeId, scope.storyId)
		: [];
	// The later books of the story's series are left out: the backbone is
	// taken as what the story stands on, and they have not happened yet for it.
	const backbone = tierWanted(includeTiers, 'universe-backbone')
		? (await universeSkeleton(db, scope.universeId, undefined, scope.storyId)).filter(
				(s) => s.storyId !== scope.storyId
			)
		: [];
	return {
		entities,
		frame: { name: 'frame', text: renderFrame(scope, { writingRules }) },
		summaries: { name: 'summaries', text: renderSkeleton(skeleton) },
		entityTier: { name: 'entities', text: renderEntities(entities) },
		notes: { name: 'notes', text: renderNotes(notes) },
		backbone: { name: 'universe-backbone', text: renderUniverseBackbone(backbone) }
	};
}

// The tiers that change with the scene in focus: the scene neighbourhood and
// the lore its text activates. entityNames feeds the same keyword matching the
// full assembly does, without reloading the entities.
async function gatherSceneTiers(
	db: Database,
	scope: StoryScope,
	options: Pick<AssembleOptions, 'sceneId' | 'focusText' | 'precedingProse' | 'includeTiers'>,
	entityNames: string[]
) {
	const neighbourhood = await sceneNeighbourhood(db, scope.storyId, options.sceneId);
	// The Write action anchors voice and continuity on the preceding scene's
	// actual prose; ordinary turns skip it (the opt-in flag).
	const preceding =
		options.precedingProse && options.sceneId
			? await precedingSceneBody(db, scope.storyId, options.sceneId)
			: null;
	// What a 'keyword' lore entry matches against: the writer's focus, the
	// current scene, neighbour summaries, and the in-scope entity names. The
	// out-of-date note is left out, so its words match no keyword.
	const scopeText = [
		options.focusText ?? '',
		neighbourhood.current?.bodyMd ?? '',
		...neighbourhood.neighbours.map(
			(n) => n.summaryMd?.replace(OUT_OF_DATE_SCENE_SUMMARY_NOTE, '') ?? ''
		),
		...entityNames
	].join('\n');
	const lore = tierWanted(options.includeTiers, 'lore')
		? await activeLore(db, scope.universeId, scope.storyId, scopeText)
		: [];
	return {
		neighbourhood,
		lore,
		sceneLocal: { name: 'scene-local', text: renderSceneLocal(neighbourhood, preceding) },
		loreTier: { name: 'lore', text: renderLore(lore) }
	};
}

function sceneSources(neighbourhood: {
	current: CurrentScene | null;
	neighbours: NeighbourScene[];
}): { id: string; title: string | null }[] {
	return [
		...(neighbourhood.current
			? [{ id: neighbourhood.current.id, title: neighbourhood.current.title }]
			: []),
		...neighbourhood.neighbours.map((n) => ({ id: n.id, title: n.title }))
	];
}

async function assembleStoryContext(
	db: Database,
	options: AssembleOptions,
	storyId: string
): Promise<AssembledContext | null> {
	const cache = options.cache ?? {};
	const scope = await (cache.scope ??= loadStoryScope(db, options.userId, storyId));
	if (!scope) return null;
	const budgetTokens = options.budgetTokens ?? DEFAULT_BUDGET_TOKENS;

	const stable = await (cache.stable ??= gatherStableTiers(
		db,
		options.userId,
		scope,
		options.includeTiers,
		options.writingRules
	));
	const scene = await gatherSceneTiers(
		db,
		scope,
		options,
		stable.entities.map((e) => e.name)
	);

	// Tier order is the spec's: frame, scene-local, summaries, entities, lore,
	// notes, then the low-priority universe backbone last so it drops first
	// under budget pressure. Provisional.
	const tiers: ContextTier[] = [
		stable.frame,
		scene.sceneLocal,
		stable.summaries,
		stable.entityTier,
		scene.loreTier,
		stable.notes,
		stable.backbone
	];
	const budgeted = selectWithinBudget(keepTiers(tiers, options.includeTiers), budgetTokens);

	return {
		kind: 'story',
		text: budgeted.text,
		estimatedTokens: budgeted.estimatedTokens,
		budgetTokens,
		includedTiers: budgeted.includedTiers,
		droppedTiers: budgeted.droppedTiers,
		establishedSetting: scope.universeEstablished,
		sources: {
			entities: stable.entities.map((e) => ({ id: e.id, kind: e.kind, name: e.name })),
			scenes: sceneSources(scene.neighbourhood),
			lore: scene.lore.map((l) => ({ id: l.id, title: l.title }))
		}
	};
}

// A run over many scenes of one story splits the assembly in two: the stable
// part below, assembled once and rendered into a system message that stays
// byte-identical from scene to scene (so an endpoint's prompt prefix cache
// keeps hitting), and the per-scene delta (assembleSceneDelta), which rides in
// the user message. The stable part takes the larger share of the budget; each
// part fits its own share, so neither re-runs the other's fit.
const STABLE_BUDGET_SHARE = 2 / 3;

function stableBudget(budgetTokens: number): number {
	return Math.floor(budgetTokens * STABLE_BUDGET_SHARE);
}

// The scene-independent context for a story: frame, outline, entities, notes,
// and the universe backbone last so it drops first under budget pressure.
// includeTiers narrows that set (see AssembleOptions). Null when the story is
// not the user's.
export async function assembleStoryFrame(
	db: Database,
	options: {
		userId: string;
		storyId: string;
		budgetTokens?: number;
		includeTiers?: readonly string[];
		// The style notes a review run read once and keyed itself on, so the
		// frame cannot follow an edit made after the run started.
		styleNotes?: string | null;
	}
): Promise<AssembledContext | null> {
	const loaded = await loadStoryScope(db, options.userId, options.storyId);
	if (!loaded) return null;
	const scope =
		options.styleNotes === undefined ? loaded : { ...loaded, storyStyleNotes: options.styleNotes };
	const budgetTokens = stableBudget(options.budgetTokens ?? DEFAULT_BUDGET_TOKENS);

	const stable = await gatherStableTiers(db, options.userId, scope, options.includeTiers);
	const budgeted = selectWithinBudget(
		keepTiers(
			[stable.frame, stable.summaries, stable.entityTier, stable.notes, stable.backbone],
			options.includeTiers
		),
		budgetTokens
	);

	return {
		kind: 'story',
		text: budgeted.text,
		estimatedTokens: budgeted.estimatedTokens,
		budgetTokens,
		includedTiers: budgeted.includedTiers,
		droppedTiers: budgeted.droppedTiers,
		establishedSetting: scope.universeEstablished,
		sources: {
			entities: stable.entities.map((e) => ({ id: e.id, kind: e.kind, name: e.name })),
			scenes: [],
			lore: []
		}
	};
}

// The context for a review-thread reply. The reply is posted where guest
// reviewers can read it and the thread carries their words, so this holds only
// what the guest review page itself shows: the story frame without the world
// description, and the quick cards of the entities mentioned in the story's
// live scenes (id, summary, aliases, the first few details; no relationships and
// no full records). The reply reads a whole entry with get_entity when it
// needs one (reviewReplyToolNames). Null when the story is not the user's.
export async function assembleReviewReplyContext(
	db: Database,
	options: { userId: string; storyId: string }
): Promise<AssembledContext | null> {
	const scope = await loadStoryScope(db, options.userId, options.storyId);
	if (!scope) return null;
	const budgetTokens = stableBudget(DEFAULT_BUDGET_TOKENS);
	const { entities } = await reviewMentionData(db, {
		universeId: scope.universeId,
		storyId: scope.storyId,
		sceneIds: await liveSceneIds(db, scope.storyId),
		restrictToMentioned: true
	});
	const budgeted = selectWithinBudget(
		[
			{ name: 'frame', text: renderFrame(scope, { world: false }) },
			{ name: 'entities', text: renderQuickCards(entities) }
		],
		budgetTokens
	);
	return {
		kind: 'story',
		text: budgeted.text,
		estimatedTokens: budgeted.estimatedTokens,
		budgetTokens,
		includedTiers: budgeted.includedTiers,
		droppedTiers: budgeted.droppedTiers,
		establishedSetting: scope.universeEstablished,
		sources: {
			entities: entities.map((e) => ({
				id: e.id,
				kind: e.type === 'lore_entry' ? ('lore' as const) : e.type,
				name: e.name
			})),
			scenes: [],
			lore: []
		}
	};
}

// The part of a story assembly that changes with the scene in focus: the scene
// neighbourhood and the lore its text activates, fitted to what the stable part
// left. The caller prepends the text to its task message. Null when the story
// is not the user's.
export async function assembleSceneDelta(
	db: Database,
	options: {
		userId: string;
		storyId: string;
		sceneId?: string;
		focusText?: string;
		precedingProse?: boolean;
		// The in-scope entity names, from the stable part's sources, for lore
		// keyword activation.
		entityNames?: string[];
		budgetTokens?: number;
		includeTiers?: readonly string[];
	}
): Promise<BudgetedContext | null> {
	const scope = await loadStoryScope(db, options.userId, options.storyId);
	if (!scope) return null;
	const total = options.budgetTokens ?? DEFAULT_BUDGET_TOKENS;
	const scene = await gatherSceneTiers(db, scope, options, options.entityNames ?? []);
	return selectWithinBudget(
		keepTiers([scene.sceneLocal, scene.loreTier], options.includeTiers),
		total - stableBudget(total)
	);
}

async function assembleUniverseContext(
	db: Database,
	options: AssembleOptions,
	universeId: string
): Promise<AssembledContext | null> {
	const scope = await loadUniverseScope(db, options.userId, universeId);
	if (!scope) return null;
	const budgetTokens = options.budgetTokens ?? DEFAULT_BUDGET_TOKENS;

	const stories = await universeSkeleton(db, universeId);
	const entities = await universeEntities(db, universeId);
	const notes = await scopeNotes(db, options.userId, universeId);

	const scopeText = [options.focusText ?? '', ...entities.map((e) => e.name)].join('\n');
	const lore = await activeLore(db, universeId, undefined, scopeText);

	// No scene-local tier (no story focus): frame, the per-story outline,
	// entities, lore, notes. Later tiers drop first under budget pressure.
	const tiers: ContextTier[] = [
		{ name: 'universe-frame', text: renderUniverseFrame(scope) },
		{ name: 'universe-outline', text: renderUniverseOutline(stories) },
		{ name: 'entities', text: renderEntities(entities) },
		{ name: 'lore', text: renderLore(lore) },
		{ name: 'notes', text: renderNotes(notes) }
	];
	const budgeted = selectWithinBudget(keepTiers(tiers, options.includeTiers), budgetTokens);

	return {
		kind: 'universe',
		text: budgeted.text,
		estimatedTokens: budgeted.estimatedTokens,
		budgetTokens,
		includedTiers: budgeted.includedTiers,
		droppedTiers: budgeted.droppedTiers,
		establishedSetting: scope.universeEstablished,
		sources: {
			entities: entities.map((e) => ({ id: e.id, kind: e.kind, name: e.name })),
			scenes: stories.flatMap((s) => [
				...s.chapters.flatMap((c) => c.scenes.map((sc) => ({ id: sc.id, title: sc.title }))),
				...s.orphans.map((sc) => ({ id: sc.id, title: sc.title }))
			]),
			lore: lore.map((l) => ({ id: l.id, title: l.title }))
		}
	};
}

const PREAMBLE =
	'You are assisting the writer with their own story. The following is the world ' +
	'context for it - the story, its world, the scene in focus, characters, places, ' +
	'and lore. Ground your answers in this material and say when something is not ' +
	'covered here rather than inventing it.';

// For a story set in an established published setting (Forgotten Realms,
// Azeroth): the model may draw on the setting's canon, but the writer's own
// material wins where they differ.
const PREAMBLE_ESTABLISHED =
	'You are assisting the writer with their own story, set in an established ' +
	'published setting. The following is the context for it - the story, its world, ' +
	'the scene in focus, characters, places, and lore. Ground your answers in this ' +
	'material first; you may also draw on your knowledge of the published canon of ' +
	"the setting named below, but the writer's own material here overrides that " +
	'canon wherever they differ. Say when something rests on neither rather than ' +
	'inventing it.';

// The universe-Plan surface: no single story is in focus, the whole universe
// is the working set. The retrieval tools reach across every story in it, so
// the model can check continuity between books.
const PREAMBLE_UNIVERSE =
	'You are assisting the writer across their whole universe - every story in ' +
	'it, its characters, places, and lore. The following is the context: the ' +
	'world, its stories in outline, characters, places, and lore. Ground your ' +
	'answers in this material and the stories you can read through the tools, ' +
	'and say when something is not covered rather than inventing it.';

const PREAMBLE_UNIVERSE_ESTABLISHED =
	'You are assisting the writer across their whole universe, set in an ' +
	'established published setting. The following is the context: the world, its ' +
	'stories in outline, characters, places, and lore. Ground your answers in ' +
	'this material first; you may also draw on the published canon, but the ' +
	"writer's own material here overrides that canon wherever they differ. Say " +
	'when something rests on neither rather than inventing it.';

// Appended only when the turn offers tools; a tool-less surface must not be
// told about tools it cannot call. The reads reach across every story in the
// universe, not just the story in focus.
const TOOL_HINT =
	'Any scene in this universe can be read in full with the get_scene tool ' +
	'using the scene ids shown in the outline; list_scenes returns the chapter ' +
	'and scene list for every story in the universe, and search_text and ' +
	'find_appearances reach across all of them, so you can check one story ' +
	'against another.';

function pickPreamble(kind: 'story' | 'universe', established: boolean): string {
	if (kind === 'universe') {
		return established ? PREAMBLE_UNIVERSE_ESTABLISHED : PREAMBLE_UNIVERSE;
	}
	return established ? PREAMBLE_ESTABLISHED : PREAMBLE;
}

// Wrap assembled context as a system message for the gateway. The surfaces call
// this, then hand the messages to the gateway; the gateway stays generic.
export function buildSystemMessage(
	context: AssembledContext,
	options?: { tools?: boolean }
): ChatMessage {
	const preamble = pickPreamble(context.kind, context.establishedSetting);
	const head = options?.tools ? `${preamble} ${TOOL_HINT}` : preamble;
	return { role: 'system', content: `${head}\n\n${context.text}` };
}

// Recap ("catch me up"): the story so far, up to and including the open scene.
// A separate assembly from the per-scene context above - it walks the scenes in
// order rather than a neighbour window, and falls back to a body excerpt where a
// scene has no summary yet (summaries are sparse until summary maintenance fills
// them). Budgets and the excerpt length are provisional, like the rest of this
// file (see the calibration note at the top).
const RECAP_BUDGET_TOKENS = 8000;
const RECAP_BODY_EXCERPT_CHARS = 1500;

// The head of a body, cut to a character budget and marked where it was cut, for
// the places that stand a scene's opening in for a summary it does not have yet.
// The survey listing in prompts/review.ts builds the same excerpt from its own
// constant and should take this instead.
export function bodyExcerpt(body: string, chars = RECAP_BODY_EXCERPT_CHARS): string {
	const trimmed = body.trim();
	if (trimmed.length <= chars) return trimmed;
	return trimmed.slice(0, chars).trimEnd() + ' [...]';
}

function recapSceneBlock(scene: RecapScene): string {
	const heading = `### ${scene.title?.trim() || 'Untitled'}`;
	const summary = scene.summaryMd?.trim();
	const body = scene.bodyMd.trim();
	let content: string;
	if (summary) content = summary;
	else if (!body) content = '(empty)';
	else content = bodyExcerpt(body);
	return `${heading}\n${content}`;
}

// Greedily fit scene blocks newest-first (a recap cares most about where the
// story stands now), then restore chronological order for the prose. The most
// recent scene is always kept even if it alone exceeds the budget. Pure, so the
// drop policy is testable without a database.
export function fitRecapScenes(
	scenes: RecapScene[],
	budgetTokens = RECAP_BUDGET_TOKENS
): { blocks: string[]; dropped: number } {
	const kept: { index: number; text: string }[] = [];
	let used = 0;
	let dropped = 0;
	for (let i = scenes.length - 1; i >= 0; i--) {
		const text = recapSceneBlock(scenes[i]);
		const cost = estimateTokens(text);
		if (used > 0 && used + cost > budgetTokens) {
			dropped += 1;
			continue;
		}
		kept.push({ index: i, text });
		used += cost;
	}
	kept.sort((a, b) => a.index - b.index);
	return { blocks: kept.map((k) => k.text), dropped };
}

// The world frame plus the story so far, as a single system-message body. Null
// when the story is not the user's (owner-scoped through loadStoryScope).
export async function assembleRecapContext(
	db: Database,
	options: { userId: string; storyId: string; sceneId?: string }
): Promise<string | null> {
	const scope = await loadStoryScope(db, options.userId, options.storyId);
	if (!scope) return null;
	const scenes = await scenesUpTo(db, scope.storyId, options.sceneId);
	const entities = await inScopeEntities(db, scope.universeId, scope.storyId);

	const { blocks, dropped } = fitRecapScenes(scenes);
	const parts = [renderFrame(scope)];
	if (dropped > 0) {
		parts.push(
			`(The first ${dropped} scene${dropped === 1 ? '' : 's'} ${dropped === 1 ? 'is' : 'are'} omitted to fit; recap from what follows.)`
		);
	}
	parts.push(['## The story so far', ...blocks].join('\n\n'));
	const renderedEntities = renderEntities(entities);
	if (renderedEntities) parts.push(renderedEntities);
	return parts.join('\n\n');
}

// Exported for the unit tests: with no writing rules set, the frame must stay
// byte-identical, so a prompt prefix cache keeps hitting.
export function renderFrame(
	scope: StoryScope,
	options?: { world?: boolean; writingRules?: WritingRules }
): string {
	const lines = [`# Story: ${scope.storyTitle}`];
	if (scope.storyBrief) lines.push(scope.storyBrief);
	if (scope.storyDescription) lines.push(scope.storyDescription);
	if (scope.storyStyleNotes) {
		lines.push(
			`Genre and style the author is aiming for (judge the prose against this, not against general taste): ${scope.storyStyleNotes}`
		);
	}
	// Left out of the guest-facing reply frame with the rest of the world.
	if (scope.series && options?.world !== false) lines.push(seriesFrameLine(scope));
	if (options?.writingRules) {
		const { language, preferences } = options.writingRules;
		const rule = chatLanguageRule(language);
		if (rule) lines.push(rule);
		const style = houseStyleLine(preferences, 'chat');
		if (style) lines.push(style);
		const limits = contentLimitsLine(preferences, 'chat');
		if (limits) lines.push(limits);
		const reasons = chatEditReasonLine(preferences);
		if (reasons) lines.push(reasons);
		const leaveAlone = leaveAloneLine(preferences, 'chat');
		if (leaveAlone) lines.push(leaveAlone);
		const notes = habitNotesLine(preferences, 'chat');
		if (notes) lines.push(notes);
		const sheet = styleSheetLine(preferences, 'chat');
		if (sheet) lines.push(sheet);
	}
	if (options?.world === false) return lines.join('\n');
	lines.push('', `## World: ${scope.universeName}`);
	if (scope.universeDescription) lines.push(scope.universeDescription);
	return lines.join('\n');
}

// Where the story sits in its series, and what that makes canon for it. No
// series id: search_passages with one searches the later books too, so the
// frame points the model at beforeStoryId instead.
function seriesFrameLine(scope: StoryScope): string {
	const place = scope.series!;
	const lines = [
		`This story is book ${place.number} of ${place.of} in the series "${place.seriesTitle}" (story id: ${scope.storyId}).`
	];
	if (place.number > 1) {
		lines.push(
			'The earlier books of the series are established canon for it. To search them with search_passages, pass this story id as beforeStoryId.'
		);
	}
	if (place.number < place.of) {
		lines.push(
			'The later books of the series have not happened yet for it: they are not part of this context, so do not treat them as canon or flag a difference from them.'
		);
	}
	return lines.join(' ');
}

function renderUniverseFrame(scope: UniverseScope): string {
	const lines = [`# World: ${scope.universeName}`];
	if (scope.universeDescription) lines.push(scope.universeDescription);
	return lines.join('\n');
}

// Every story in the universe as a titled outline block: brief, scene count,
// and its chapter/scene summary lines (with scene ids, so a tool turn can read
// any of them). The universe-Plan surface's backbone.
function renderUniverseOutline(stories: StorySkeleton[]): string {
	const blocks = stories.map(renderStoryOutlineBlock).filter(Boolean);
	if (!blocks.length) return '';
	return ['## Stories in this universe', ...blocks].join('\n\n');
}

// A compact index of the other stories for a focused turn: title, brief, and
// scene count, but no scene-by-scene lines (the focus story already carries the
// detailed outline). Lets the model know what else exists and pull specifics
// with the tools.
function renderUniverseBackbone(stories: StorySkeleton[]): string {
	if (!stories.length) return '';
	const lines = ['## Other stories in this universe'];
	for (const story of stories) {
		const parts = [`### ${story.storyTitle}`];
		if (story.series) parts.push(`${seriesPlaceLine(story.series)}.`);
		if (story.storyBrief) parts.push(story.storyBrief);
		parts.push(`${story.sceneCount} scene${story.sceneCount === 1 ? '' : 's'}.`);
		lines.push(parts.join('\n'));
	}
	return lines.join('\n');
}

function renderStoryOutlineBlock(story: StorySkeleton): string {
	const lines = [`### Story: ${story.storyTitle}`];
	if (story.series) lines.push(`${seriesPlaceLine(story.series)}.`);
	if (story.storyBrief) lines.push(story.storyBrief);
	const headings = chapterHeadings(story.chapters);
	for (const [index, chapter] of story.chapters.entries()) {
		lines.push(`#### ${headings[index]}`);
		if (chapter.summaryMd) lines.push(chapter.summaryMd);
		for (const scene of chapter.scenes) lines.push(renderSceneSummaryLine(scene));
	}
	if (story.orphans.length) {
		lines.push('#### Unfiled scenes');
		for (const scene of story.orphans) lines.push(renderSceneSummaryLine(scene));
	}
	return lines.join('\n');
}

// The tail of a body, so a continuation reads from where the prose actually left
// off. Marks the cut when the body is longer than the excerpt. Exported for the
// unit test; pure.
export function bodyTail(body: string): string {
	const trimmed = body.trim();
	if (trimmed.length <= RECAP_BODY_EXCERPT_CHARS) return trimmed;
	return '[...] ' + trimmed.slice(trimmed.length - RECAP_BODY_EXCERPT_CHARS).trimStart();
}

function renderSceneLocal(
	neighbourhood: {
		current: CurrentScene | null;
		neighbours: NeighbourScene[];
	},
	preceding: PrecedingScene | null = null
): string {
	if (!neighbourhood.current) return '';
	const { current, neighbours } = neighbourhood;
	const lines = [`## Current scene${current.title ? `: ${current.title}` : ''}`];
	if (current.summaryMd) lines.push(`Summary: ${current.summaryMd}`);
	// The preceding scene's prose tail, for the Write action: the voice to match
	// and the moment the current scene continues from.
	const tail = preceding ? bodyTail(preceding.bodyMd) : '';
	if (tail) {
		lines.push(
			'',
			`### Previous scene (the prose continues into this one)${title(preceding!.title)}`,
			tail
		);
	}
	lines.push('', current.bodyMd.trim() || '(empty)');
	const before = neighbours.filter((n) => n.side === 'before');
	const after = neighbours.filter((n) => n.side === 'after');
	if (before.length || after.length) {
		lines.push('', '### Nearby scenes');
		for (const n of before)
			lines.push(`- Before${title(n.title)} (scene id: ${n.id}): ${n.summaryMd ?? '(no summary)'}`);
		for (const n of after)
			lines.push(`- After${title(n.title)} (scene id: ${n.id}): ${n.summaryMd ?? '(no summary)'}`);
	}
	return lines.join('\n');
}

function renderSkeleton(skeleton: {
	chapters: ChapterSkeleton[];
	orphans: SceneSummary[];
}): string {
	const blocks: string[] = [];
	const headings = chapterHeadings(skeleton.chapters);
	for (const [index, chapter] of skeleton.chapters.entries()) {
		const lines = [`### ${headings[index]}`];
		if (chapter.summaryMd) lines.push(chapter.summaryMd);
		for (const scene of chapter.scenes) lines.push(renderSceneSummaryLine(scene));
		blocks.push(lines.join('\n'));
	}
	if (skeleton.orphans.length) {
		const lines = ['### Unfiled scenes'];
		for (const scene of skeleton.orphans) lines.push(renderSceneSummaryLine(scene));
		blocks.push(lines.join('\n'));
	}
	if (!blocks.length) return '';
	return ['## Story outline', ...blocks].join('\n\n');
}

// How a character's arc is given to the model. One that is out of date is
// still sent, with a note so the scenes in context win where they differ.
// Return null for `entity.arcOutOfDate` to leave such an arc out instead.
// A per-book arc (arcUpToBook) covers the stories up to the focus book.
function arcLine(entity: ScopeEntity): string | null {
	if (!entity.arcSummaryMd) return null;
	const across = entity.arcUpToBook ? 'Across the stories up to this book' : 'Across the stories';
	if (entity.arcOutOfDate)
		return `${across} (written before later changes to the story, so it may be out of date; where it differs from the scenes, the scenes are right): ${entity.arcSummaryMd}`;
	return `${across}: ${entity.arcSummaryMd}`;
}

function renderSceneSummaryLine(scene: SceneSummary): string {
	// The id rides along so a tool-capable turn can read any scene in full
	// with get_scene, not just the one in focus.
	return `- ${scene.title ?? 'Untitled'} [${scene.status}] (scene id: ${scene.id}): ${scene.summaryMd ?? '(no summary)'}`;
}

function renderEntities(entities: ScopeEntity[]): string {
	if (!entities.length) return '';
	const lines = ['## Characters and places in this story'];
	for (const entity of entities) {
		lines.push(`### ${entity.name} (${entity.kind})`);
		if (entity.summaryMd) lines.push(entity.summaryMd);
		if (entity.aliases.length) lines.push(`Also known as: ${entity.aliases.join(', ')}`);
		for (const detail of entity.details) lines.push(`- ${detail.label}: ${detail.value}`);
		for (const rel of entity.relationships) lines.push(`- ${rel.label} ${rel.otherName}`);
		if (entity.storyNote) lines.push(`In this story: ${entity.storyNote}`);
		const arc = arcLine(entity);
		if (arc) lines.push(arc);
	}
	return lines.join('\n');
}

// The guest quick card's content (mention-entities.ts already trims it to
// what that card shows). Related entities are left out.
function renderQuickCards(entities: MentionEntity[]): string {
	if (!entities.length) return '';
	const lines = ['## Characters, places, and lore mentioned in this story'];
	for (const entity of entities) {
		const kind = entity.type === 'lore_entry' ? 'lore' : entity.type;
		lines.push(`### ${entity.name} (${kind}, entity id: ${entity.id})`);
		if (entity.summaryMd) lines.push(entity.summaryMd);
		if (entity.aliases.length) lines.push(`Also known as: ${entity.aliases.join(', ')}`);
		for (const detail of entity.details ?? []) lines.push(`- ${detail.label}: ${detail.value}`);
	}
	return lines.join('\n');
}

function renderLore(lore: ScopeLore[]): string {
	if (!lore.length) return '';
	const lines = ['## Lore'];
	for (const entry of lore) {
		lines.push(`### ${entry.title}`);
		if (entry.summaryMd) lines.push(entry.summaryMd);
		if (entry.bodyMd.trim()) lines.push(entry.bodyMd.trim());
		for (const detail of entry.details) lines.push(`- ${detail.label}: ${detail.value}`);
		if (entry.storyNote) lines.push(`In this story: ${entry.storyNote}`);
	}
	return lines.join('\n');
}

function renderNotes(notes: ScopeNote[]): string {
	if (!notes.length) return '';
	const lines = ['## Notes'];
	for (const note of notes) {
		if (!note.bodyMd.trim()) continue;
		lines.push(`### ${note.title ?? 'Note'} (${note.scope})`);
		lines.push(note.bodyMd.trim());
	}
	return lines.length > 1 ? lines.join('\n') : '';
}

// Each chapter's heading, numbered the way the app numbers it (only regular
// chapters with scenes), so "chapter 3" means the same chapter to the model
// as to the writer: `Chapter 3 "Title"`, `Prologue "Title"`, `Chapter "Title"`
// for an empty titled one, or "Untitled chapter". Exported for the unit test.
export function chapterHeadings(chapters: ChapterSkeleton[]): string[] {
	const numbers = chapterNumbers(chapters);
	return chapters.map((chapter, index) => {
		const number = numbers[index];
		const named = title(chapter.title);
		if (chapter.role) return `${CHAPTER_ROLE_LABELS[chapter.role]}${named}`;
		if (number !== null) return `Chapter ${number}${named}`;
		return named ? `Chapter${named}` : UNNUMBERED_CHAPTER_LABEL;
	});
}

// Trimmed as chapterLabel trims, so a blank title reads as none.
function title(value: string | null): string {
	const trimmed = value?.trim();
	return trimmed ? ` "${trimmed}"` : '';
}
