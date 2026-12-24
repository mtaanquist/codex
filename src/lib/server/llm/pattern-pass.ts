import { storyLanguage } from '../language.ts';
import { storyAssistantPreferences } from '../assistant-preferences.ts';
import { NO_LANGUAGE, type LanguageSetting } from '../../writing-languages.ts';
import { NO_PREFERENCES, type PreferenceSetting } from '../../assistant-preferences.ts';
import { patternNoteName } from '../../review-shape.ts';
import { and, asc, eq, inArray, isNull, not, sql } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import {
	chapters,
	reviewComments,
	reviewSuggestions,
	reviewThreads,
	revisions,
	scenes,
	type PatternUnitState,
	type ReviewFailure
} from '../db/schema.ts';
import { createThread, openAssistantNote, proposal, withdrawnFollowUp } from '../review.ts';
import { assembleStoryFrame, buildSystemMessage } from './context/assemble.ts';
import { estimateTokens, PERSONA_TOKENS, tokensForChars } from './context/budgets.ts';
import { roleMaxTokens, type ResolvedConfig } from './config.ts';
import { defaultMaxTokens } from '../../assistant-tuning.ts';
import {
	buildPatternApplyMessage,
	buildPatternSurveyMessage,
	mergePatterns,
	parsePatterns,
	patternNoteBody,
	PATTERN_RETRY_MESSAGE,
	splitPatternChunks,
	type FoundPattern,
	type KnownPattern,
	type PatternEditsSoFar,
	type PatternScene,
	type PriorNote
} from './prompts/review.ts';
import {
	completeDetailed,
	endpointAnswered,
	notesStagedBefore,
	type GatewayDeps
} from './gateway.ts';
import { BOOK_PATTERN_CAP, CHAPTER_PATTERN_CAP } from './prompts/review.ts';
import { logEvent } from '../log.ts';
import { chapterLabels } from '../../chapter-role.ts';
import { SpendCapError, type SpendMeter } from './spend.ts';
import { MAX_FAILURES_IN_A_ROW } from './enrich.ts';
import type { ChatMessage } from './providers/types.ts';
import type { ReviewSettings } from '../review-runs.ts';

// The pattern pass of a chapter or whole-story review (#1136), and its
// whole-book form (#1137). Each unit (a chapter, or the book) is surveyed for
// recurring habits in the prose, then each pattern leaves one note on the first
// scene where it shows and, scene by scene, the linked edits that fix it. The
// scene reviews that follow are handed the notes so they do not repeat them.

export { BOOK_PATTERN_CAP };
// An apply round stages one edit per instance in one scene.
const APPLY_TOOL_BUDGET = 32;
// The most scenes one pattern's fixes are suggested in, in reading order, so a
// habit that runs through a whole book does not send a request per scene of it.
export const APPLY_SCENES_PER_PATTERN = 25;

// The most fix requests the units can send: each pattern's scenes, capped.
export function maxApplyRequests(units: PatternUnit[]): number {
	return units.reduce((sum, unit) => {
		const cap = unit.scope === 'book' ? BOOK_PATTERN_CAP : CHAPTER_PATTERN_CAP;
		return sum + cap * Math.min(APPLY_SCENES_PER_PATTERN, unit.scenes.length);
	}, 0);
}

export type PatternUnit = {
	key: string;
	scenes: PatternScene[];
	scope: 'chapter' | 'book';
	// For the whole book: survey chapter by chapter, carrying the patterns found
	// so far forward, instead of in one request.
	chapters?: PatternScene[][];
	// Survey every scene in one request rather than in chunks of the budget
	// (the whole book, once it is known to fit).
	whole?: boolean;
};

// The share of the reviewer's context window the whole-book survey may fill,
// leaving the rest for the reply.
export const WHOLE_BOOK_SHARE = 0.8;

// Whether the whole book can be surveyed in one request: it fits, it must go
// chapter by chapter, or the window is unknown and the option is not offered.
export type WholeBookFit = 'fits' | 'chapters' | 'unavailable';

export function wholeBookFit(
	surveyTokens: number,
	contextWindow: number | undefined,
	replyTokens = 0
): WholeBookFit {
	if (!contextWindow) return 'unavailable';
	return surveyTokens + replyTokens <= contextWindow * WHOLE_BOOK_SHARE ? 'fits' : 'chapters';
}

// The book as one unit, its scenes in reading order under their chapter
// titles and grouped by chapter. When it fits, the survey reads it in one
// request and goes chapter by chapter only if that request fails.
export function bookPatternUnit(
	scenes: { id: string; title: string | null; bodyMd: string; chapterId: string | null }[],
	chapterNames: Map<string, string>,
	fits: boolean
): PatternUnit {
	const listed = scenes.map((s) => ({
		id: s.id,
		title: s.title,
		bodyMd: s.bodyMd,
		chapterTitle: s.chapterId ? (chapterNames.get(s.chapterId) ?? 'Chapter') : 'Unfiled scenes'
	}));
	const chapters: PatternScene[][] = [];
	scenes.forEach((scene, i) => {
		if (i === 0 || scene.chapterId !== scenes[i - 1].chapterId) chapters.push([]);
		chapters[chapters.length - 1].push(listed[i]);
	});
	return { key: 'book', scope: 'book', scenes: listed, chapters, ...(fits ? { whole: true } : {}) };
}

// The task message of each survey request these units send, in order.
export function patternSurveyMessages(
	units: PatternUnit[],
	budgetTokens: number,
	language: LanguageSetting = NO_LANGUAGE,
	preferences: PreferenceSetting = NO_PREFERENCES
): string[] {
	const messages: string[] = [];
	for (const unit of units) {
		const cap = unit.scope === 'book' ? BOOK_PATTERN_CAP : CHAPTER_PATTERN_CAP;
		for (const part of unit.whole ? [unit.scenes] : (unit.chapters ?? [unit.scenes])) {
			const chunks = unit.whole ? [part] : splitPatternChunks(part, budgetTokens);
			chunks.forEach((chunk, i) => {
				messages.push(
					buildPatternSurveyMessage(chunk, {
						scope: unit.scope,
						cap,
						language,
						preferences,
						...(chunks.length > 1 ? { chunk: { index: i + 1, total: chunks.length } } : {})
					})
				);
			});
		}
	}
	return messages;
}

// The tokens the survey of these units sends: each request's text plus the
// overhead every request carries (the frame and the persona).
export function patternSurveyTokens(
	units: PatternUnit[],
	budgetTokens: number,
	overheadTokens: number,
	language: LanguageSetting = NO_LANGUAGE,
	preferences: PreferenceSetting = NO_PREFERENCES
): number {
	return patternSurveyMessages(units, budgetTokens, language, preferences).reduce(
		(total, message) => total + overheadTokens + estimateTokens(message),
		0
	);
}

// The system message each survey request carries: the story frame alone, the
// style notes the prose is judged against.
export async function patternSurveySystem(
	db: Database,
	userId: string,
	storyId: string,
	styleNotes?: string | null
): Promise<ChatMessage | null> {
	const frame = await assembleStoryFrame(db, {
		userId,
		storyId,
		includeTiers: ['frame'],
		styleNotes
	});
	return frame ? buildSystemMessage(frame) : null;
}

// The overhead each survey request carries: the story frame the pass ships and
// an allowance for the persona.
export async function patternSurveyOverhead(
	db: Database,
	userId: string,
	storyId: string,
	styleNotes?: string | null
): Promise<number> {
	const system = await patternSurveySystem(db, userId, storyId, styleNotes);
	return (system ? estimateTokens(system.content) : 0) + PERSONA_TOKENS;
}

// The reply room a reviewer request reserves: the writer's own figure, or the
// default allowing for a model that thinks, which is the larger.
export function reviewerReplyTokens(config: ResolvedConfig, contextWindow?: number): number {
	return roleMaxTokens(config, 'reviewer') ?? defaultMaxTokens('reviewer', true, contextWindow);
}

// Each chapter's shown name, by id: its title, its type, or "Chapter N".
async function chapterNames(db: Database, storyId: string) {
	const rows = await db
		.select({ id: chapters.id, title: chapters.title, role: chapters.role })
		.from(chapters)
		.where(eq(chapters.storyId, storyId))
		.orderBy(asc(chapters.position));
	const placed = await db
		.select({ chapterId: scenes.chapterId })
		.from(scenes)
		.where(and(eq(scenes.storyId, storyId), isNull(scenes.deletedAt)));
	const labels = chapterLabels(rows, placed);
	return new Map(rows.map((row, index) => [row.id, labels[index]]));
}

type BookScene = { id: string; title: string | null; bodyMd: string; chapterId: string | null };

// The whole-book unit for this story's scenes, whether it fits the window with
// room for the reply, and what the survey sends either way.
export async function planBookPass(
	db: Database,
	opts: {
		userId: string;
		storyId: string;
		scenes: BookScene[];
		contextWindow: number | undefined;
		budgetTokens: number;
		replyTokens: number;
		// The run's settings, read once when it opened; read here when unset.
		settings?: ReviewSettings;
	}
): Promise<{ unit: PatternUnit; fit: WholeBookFit; tokens: number }> {
	const titles = await chapterNames(db, opts.storyId);
	const overhead = await patternSurveyOverhead(
		db,
		opts.userId,
		opts.storyId,
		opts.settings?.styleNotes
	);
	const language = opts.settings?.language ?? (await storyLanguage(db, opts.storyId, opts.userId));
	const preferences =
		opts.settings?.preferences ?? (await storyAssistantPreferences(db, opts.storyId, opts.userId));
	const whole = bookPatternUnit(opts.scenes, titles, true);
	const wholeTokens = patternSurveyTokens(
		[whole],
		opts.budgetTokens,
		overhead,
		language,
		preferences
	);
	const fit = wholeBookFit(wholeTokens, opts.contextWindow, opts.replyTokens);
	if (fit === 'fits') return { unit: whole, fit, tokens: wholeTokens };
	const unit = bookPatternUnit(opts.scenes, titles, false);
	return {
		unit,
		fit,
		tokens: patternSurveyTokens([unit], opts.budgetTokens, overhead, language, preferences)
	};
}

// The fit alone, from the length of each scene rather than its text, for the
// review window's check.
export async function checkBookFit(
	db: Database,
	opts: {
		userId: string;
		storyId: string;
		scenes: (Omit<BookScene, 'bodyMd'> & { bodyChars: number })[];
		contextWindow: number | undefined;
		replyTokens: number;
	}
): Promise<WholeBookFit> {
	if (!opts.contextWindow) return 'unavailable';
	const titles = await chapterNames(db, opts.storyId);
	const overhead = await patternSurveyOverhead(db, opts.userId, opts.storyId);
	const skeleton = bookPatternUnit(
		opts.scenes.map((s) => ({ ...s, bodyMd: '' })),
		titles,
		true
	);
	const bodies = opts.scenes.reduce((sum, s) => sum + tokensForChars(s.bodyChars), 0);
	return wholeBookFit(
		patternSurveyTokens(
			[skeleton],
			0,
			overhead,
			await storyLanguage(db, opts.storyId, opts.userId),
			await storyAssistantPreferences(db, opts.storyId, opts.userId)
		) + bodies,
		opts.contextWindow,
		opts.replyTokens
	);
}

export type PatternPassResult = {
	notes: number;
	failures: ReviewFailure[];
	capped: boolean;
	// The open pattern notes per scene, for the scene reviews that follow.
	prior: Map<string, PriorNote[]>;
	// Set when the pass ended because request after request failed.
	gaveUp: boolean;
};

type PatternState = PatternUnitState['patterns'][number];

// The names of the Assistant's open pattern notes on these scenes, so a second
// run does not report the same pattern again.
async function openPatternNames(db: Database, sceneIds: string[]): Promise<string[]> {
	if (!sceneIds.length) return [];
	const rows = await db
		.select({ body: reviewComments.bodyMd })
		.from(reviewComments)
		.innerJoin(reviewThreads, eq(reviewComments.threadId, reviewThreads.id))
		.where(
			and(
				inArray(reviewThreads.sceneId, sceneIds),
				isNull(reviewThreads.resolvedAt),
				isNull(reviewThreads.suggestionId),
				isNull(reviewThreads.anchorStart),
				eq(reviewComments.assistant, true)
			)
		)
		.orderBy(asc(reviewComments.createdAt));
	const names = rows.flatMap((row) => {
		const name = patternNoteName(row.body);
		return name ? [name] : [];
	});
	return [...new Set(names)];
}

// A reply that was no use still came from an endpoint that is up.
class UnreadableSurveyError extends Error {}

const nameKey = (name: string) => name.trim().toLowerCase();
const answered = (err: unknown) => endpointAnswered(err) || err instanceof UnreadableSurveyError;

// Failed requests in a row across the pass, and whether they ended it.
type Failing = { inARow: number; gaveUp: boolean };
function countFailure(failing: Failing, err: unknown): void {
	failing.inARow = answered(err) ? 0 : failing.inARow + 1;
	if (failing.inARow >= MAX_FAILURES_IN_A_ROW) failing.gaveUp = true;
}

type Request = {
	userId: string;
	storyId: string;
	system: ChatMessage | null;
	language: LanguageSetting;
	preferences: PreferenceSetting;
	meter?: SpendMeter;
	signal?: AbortSignal;
};

// One survey request with one corrective retry. Throws when the reply is
// unreadable twice.

async function surveyOnce(
	db: Database,
	req: Request,
	content: string,
	deps: GatewayDeps,
	askAgain = true
): Promise<FoundPattern[]> {
	const task: ChatMessage = { role: 'user', content };
	const messages: ChatMessage[] = req.system ? [req.system, task] : [task];
	const base = {
		userId: req.userId,
		storyId: req.storyId,
		role: 'reviewer' as const,
		meter: req.meter,
		signal: req.signal
	};
	const first = await completeDetailed(db, { ...base, messages }, deps);
	const parsed = parsePatterns(first.content);
	if (parsed) return parsed;
	if (!askAgain)
		throw new UnreadableSurveyError(
			'The pattern search did not answer with the JSON it was asked for.'
		);
	if (req.meter?.capReached) throw new SpendCapError();
	// The retry repeats the text in the same first message, so a provider that
	// caches the prompt prefix reads it from cache rather than paying for it again.
	const retry = await completeDetailed(
		db,
		{
			...base,
			messages: [
				...messages,
				{ role: 'assistant', content: first.content },
				{ role: 'user', content: PATTERN_RETRY_MESSAGE }
			]
		},
		deps
	);
	const reparsed = parsePatterns(retry.content);
	if (reparsed) return reparsed;
	throw new UnreadableSurveyError(
		'The pattern search did not answer with the JSON it was asked for, twice in a row.'
	);
}

// How many patterns found so far a chapter survey of the book is handed: the
// most widespread, so the list stays short on a long book.
const KNOWN_CARRIED = 20;

const widestFirst = (patterns: FoundPattern[]) =>
	[...patterns].sort((a, b) => b.sceneIds.length - a.sceneIds.length);

// Surveys one part in chunks of the budget (or in one request for a book that
// fits). Throws SpendCapError when the spend cap stopped it.
async function surveyPart(
	db: Database,
	req: Request & { budgetTokens: number },
	unit: PatternUnit,
	part: PatternScene[],
	open: string[],
	known: KnownPattern[],
	deps: GatewayDeps
): Promise<FoundPattern[]> {
	const cap = unit.scope === 'book' ? BOOK_PATTERN_CAP : CHAPTER_PATTERN_CAP;
	const chunks = unit.whole ? [part] : splitPatternChunks(part, req.budgetTokens);
	const found: FoundPattern[][] = [];
	for (const [i, chunk] of chunks.entries()) {
		req.signal?.throwIfAborted();
		if (req.meter?.capReached) throw new SpendCapError();
		const content = buildPatternSurveyMessage(chunk, {
			scope: unit.scope,
			cap,
			open,
			language: req.language,
			preferences: req.preferences,
			...(known.length ? { known } : {}),
			...(chunks.length > 1 ? { chunk: { index: i + 1, total: chunks.length } } : {})
		});
		// The whole book is not sent a second time to ask again: an unreadable
		// reply falls back to the chapters instead.
		found.push(await surveyOnce(db, req, content, deps, !unit.whole));
	}
	return mergePatterns(found);
}

// Stage A for one unit. A chapter, or a book that fits, is one part; the book
// otherwise goes chapter by chapter, carrying the patterns found so far and
// saving after each chapter. A book that fits but whose single request fails
// falls back to the chapters. Returns null when the spend cap stopped it, and
// leaves entry.partial behind when the endpoint kept a chapter from being searched.
async function surveyUnit(
	db: Database,
	req: Request & { budgetTokens: number; failing: Failing },
	unit: PatternUnit,
	entry: PatternUnitState,
	open: string[],
	failures: ReviewFailure[],
	save: () => Promise<void>,
	deps: GatewayDeps
): Promise<FoundPattern[] | null> {
	const cap = unit.scope === 'book' ? BOOK_PATTERN_CAP : CHAPTER_PATTERN_CAP;
	let found: FoundPattern[];
	try {
		if (unit.whole && !entry.partial?.parts) {
			try {
				found = await surveyPart(db, req, unit, unit.scenes, open, [], deps);
			} catch (err) {
				if (err instanceof SpendCapError || req.signal?.aborted || !unit.chapters) throw err;
				logEvent('info', 'assistant.patterns.book_fallback', {
					storyId: req.storyId,
					error: err instanceof Error ? err.message : String(err)
				});
				countFailure(req.failing, err);
				return surveyUnit(db, req, { ...unit, whole: false }, entry, open, failures, save, deps);
			}
		} else if (unit.chapters) {
			const partial = (entry.partial ??= { parts: 0, found: [], sceneIds: [] });
			// A part is done when every scene in it was surveyed, so a chapter the
			// writer added, removed or moved since does not shift the count. State
			// saved before the scene ids were kept only has the count.
			const surveyed = new Set(
				partial.sceneIds ??
					unit.chapters
						.slice(0, partial.parts)
						.flat()
						.map((scene) => scene.id)
			);
			let unsearched = false;
			for (const [index, part] of unit.chapters.entries()) {
				if (part.every((scene) => surveyed.has(scene.id))) continue;
				const known = widestFirst(partial.found)
					.slice(0, KNOWN_CARRIED)
					.map((p) => ({ name: p.name, description: p.description }));
				try {
					const more = await surveyPart(db, req, unit, part, open, known, deps);
					req.failing.inARow = 0;
					partial.found = mergePatterns([partial.found, more]);
				} catch (err) {
					if (err instanceof SpendCapError || req.signal?.aborted) throw err;
					failures.push({
						message: `The search for repeated habits skipped "${part[0]?.chapterTitle ?? 'a chapter'}": ${err instanceof Error ? err.message : String(err)}`
					});
					countFailure(req.failing, err);
					// Not marked, so a continued run searches it.
					if (!answered(err)) {
						unsearched = true;
						if (req.failing.gaveUp) break;
						continue;
					}
				}
				for (const scene of part) surveyed.add(scene.id);
				partial.parts = index + 1;
				partial.sceneIds = [...surveyed];
				await save();
			}
			found = partial.found;
			if (!unsearched) delete entry.partial;
		} else {
			found = await surveyPart(db, req, unit, unit.scenes, open, [], deps);
		}
	} catch (err) {
		if (err instanceof SpendCapError) return null;
		throw err;
	}
	const known = new Set(unit.scenes.map((s) => s.id));
	const openKeys = new Set(open.map(nameKey));
	return widestFirst(
		found
			.map((p) => ({ ...p, sceneIds: p.sceneIds.filter((id) => known.has(id)) }))
			.filter((p) => p.sceneIds.length > 0 && !openKeys.has(nameKey(p.name)))
	).slice(0, cap);
}

// Where a pattern's note says it shows up: the scene titles for a chapter, the
// chapter titles for the book.
function noteWhere(sceneIds: string[], unit: PatternUnit) {
	const byId = new Map(unit.scenes.map((s) => [s.id, s]));
	const scenes = sceneIds.map((id) => byId.get(id)!).filter(Boolean);
	if (unit.scope === 'book') {
		const chapters = [...new Set(scenes.map((s) => s.chapterTitle ?? 'Unfiled scenes'))];
		return { label: 'Shows up in', places: chapters };
	}
	return {
		label: 'Shows up in',
		places: scenes.map(
			(s) => (s.title ?? '').trim() || `Scene ${unit.scenes.indexOf(s) + 1} of the chapter`
		)
	};
}

// The scenes a pattern shows in that this attempt read, in reading order. A
// scene deleted before it started is no place for the note or a fix.
export function patternLiveScenes(sceneIds: string[], order: string[]): string[] {
	return sceneIds
		.filter((id) => order.includes(id))
		.sort((a, b) => order.indexOf(a) - order.indexOf(b));
}

// What the note adds when the pattern shows in more scenes than get fixes.
export function fixLimitLine(liveScenes: number): string {
	return liveScenes > APPLY_SCENES_PER_PATTERN
		? `\n\nFixes are suggested in the first ${APPLY_SCENES_PER_PATTERN} of those scenes.`
		: '';
}

// Which of these scenes exist right now and have text. The unit's scenes were
// read when this attempt started, and a survey can run long after that.
async function scenesWithText(
	db: Database,
	storyId: string,
	sceneIds: string[]
): Promise<Set<string>> {
	if (!sceneIds.length) return new Set();
	const rows = await db
		.select({ id: scenes.id })
		.from(scenes)
		.where(
			and(
				inArray(scenes.id, sceneIds),
				eq(scenes.storyId, storyId),
				isNull(scenes.deletedAt),
				sql`${scenes.bodyMd} ~ '\\S'`
			)
		);
	return new Set(rows.map((row) => row.id));
}

// The pattern's note, on the first scene where it shows. A note already open
// with the same text (an earlier attempt of this run) is reused. 'gone' means
// every scene the pattern showed in was deleted or emptied since the survey,
// so there is nowhere to leave a note and nothing to fix.
async function ensureNote(
	db: Database,
	storyId: string,
	pattern: PatternState,
	unit: PatternUnit
): Promise<'created' | 'reused' | 'gone' | 'failed'> {
	if (pattern.threadId) return 'reused';
	const present = await scenesWithText(db, storyId, pattern.sceneIds);
	const live = patternLiveScenes(
		pattern.sceneIds,
		unit.scenes.map((s) => s.id)
	).filter((id) => present.has(id));
	const first = live[0];
	if (!first) return 'gone';
	const body = patternNoteBody(pattern, noteWhere(live, unit)) + fixLimitLine(live.length);
	const created = await createThread(db, {
		storyId,
		sceneId: first,
		anchor: null,
		author: { assistant: true },
		body
	});
	const threadId = created.ok ? created.threadId : await openAssistantNote(db, first, body);
	if (!threadId) return 'failed';
	pattern.threadId = threadId;
	pattern.noteBody = body;
	pattern.listed = live;
	return created.ok ? 'created' : 'reused';
}

// A note the writer resolved or cleared since an earlier attempt of this run
// gets no more fixes and is not handed to the scene reviews.
async function dropClosedNotes(db: Database, entry: PatternUnitState): Promise<void> {
	const ids = entry.patterns.flatMap((p) => (p.threadId ? [p.threadId] : []));
	if (!ids.length) return;
	const open = await db
		.select({ id: reviewThreads.id })
		.from(reviewThreads)
		.where(and(inArray(reviewThreads.id, ids), isNull(reviewThreads.resolvedAt)));
	const live = new Set(open.map((row) => row.id));
	for (const pattern of entry.patterns) {
		if (!pattern.threadId || live.has(pattern.threadId)) continue;
		closePattern(pattern);
	}
}

async function currentScene(
	db: Database,
	storyId: string,
	sceneId: string
): Promise<{ title: string | null; bodyMd: string } | undefined> {
	const [row] = await db
		.select({ title: scenes.title, bodyMd: scenes.bodyMd })
		.from(scenes)
		.where(and(eq(scenes.id, sceneId), eq(scenes.storyId, storyId), isNull(scenes.deletedAt)));
	return row;
}

function closePattern(pattern: PatternState): void {
	pattern.applied = [...pattern.sceneIds];
	delete pattern.noteBody;
}

async function noteOpen(db: Database, threadId: string): Promise<boolean> {
	const [row] = await db
		.select({ id: reviewThreads.id })
		.from(reviewThreads)
		.where(and(eq(reviewThreads.id, threadId), isNull(reviewThreads.resolvedAt)));
	return Boolean(row);
}

export async function runPatternPass(
	db: Database,
	opts: {
		userId: string;
		storyId: string;
		units: PatternUnit[];
		budgetTokens: number;
		state: PatternUnitState[];
		// Persists the run state, with the notes and failures counted so far, so
		// a run that dies part-way does not lose what it already staged.
		save: (progress: { notes: number; failures: ReviewFailure[] }) => Promise<void>;
		meter?: SpendMeter;
		signal?: AbortSignal;
		// The run's settings, read once when it opened; read here when unset.
		settings?: ReviewSettings;
	},
	deps: GatewayDeps = {}
): Promise<PatternPassResult> {
	const failures: ReviewFailure[] = [];
	let notes = 0;
	let capped = false;
	// The text itself rides in each message.
	const system = await patternSurveySystem(
		db,
		opts.userId,
		opts.storyId,
		opts.settings?.styleNotes
	);
	const language = opts.settings?.language ?? (await storyLanguage(db, opts.storyId, opts.userId));
	const preferences =
		opts.settings?.preferences ?? (await storyAssistantPreferences(db, opts.storyId, opts.userId));
	// Shared by the surveys and the fixes: an endpoint that is down fails them all.
	const failing: Failing = { inARow: 0, gaveUp: false };
	const req = { ...opts, system, language, preferences, failing };
	const save = () => opts.save({ notes, failures });
	const bodyChars = opts.budgetTokens * 4;

	units: for (const unit of opts.units) {
		if (failing.gaveUp) break;
		let entry = opts.state.find((s) => s.key === unit.key);
		if (!entry) {
			entry = { key: unit.key, surveyed: false, patterns: [] };
			opts.state.push(entry);
		}
		if (!entry.surveyed) {
			try {
				// A continued search may find more of the habits it already noted.
				const noted = new Map(entry.patterns.map((p) => [nameKey(p.name), p]));
				const open = (
					await openPatternNames(
						db,
						unit.scenes.map((s) => s.id)
					)
				).filter((name) => !noted.has(nameKey(name)));
				const found = await surveyUnit(db, req, unit, entry, open, failures, save, deps);
				if (!found) {
					capped = true;
					break;
				}
				if (!unit.chapters) failing.inARow = 0;
				for (const p of found) {
					const had = noted.get(nameKey(p.name));
					if (had) had.sceneIds = [...new Set([...had.sceneIds, ...p.sceneIds])];
					else entry.patterns.push({ ...p, applied: [] });
				}
				entry.surveyed = !entry.partial;
			} catch (err) {
				if (opts.signal?.aborted) throw err;
				// Left unsurveyed, so a continued run tries this unit again.
				failures.push({
					message: `The search for repeated habits failed: ${err instanceof Error ? err.message : String(err)}`
				});
				countFailure(failing, err);
			}
			await save();
			if (failing.gaveUp) break;
		}

		await dropClosedNotes(db, entry);
		const byId = new Map(unit.scenes.map((s) => [s.id, s]));
		for (const pattern of entry.patterns) {
			if (!pattern.threadId) {
				let gone = false;
				try {
					const outcome = await ensureNote(db, opts.storyId, pattern, unit);
					if (outcome === 'created') notes += 1;
					gone = outcome === 'gone';
				} catch (err) {
					logEvent('error', 'assistant.patterns.note_failed', {
						storyId: opts.storyId,
						error: err instanceof Error ? err.message : String(err)
					});
				}
				if (!pattern.threadId) {
					if (!gone) {
						failures.push({ message: `The note for "${pattern.name}" could not be left.` });
					}
					// The scenes are left unmarked: a continued run tries the note
					// again, and one left then (scenes restored) still gets its fixes.
					await save();
					continue;
				}
				await save();
			}
			// Only the scenes the note names get fixes. A scene restored from the
			// trash after the note was left is not in it. State saved before the
			// note's scenes were kept falls back to the pattern's live scenes.
			const fixIn =
				pattern.listed ??
				patternLiveScenes(
					pattern.sceneIds,
					unit.scenes.map((s) => s.id)
				);
			for (const sceneId of fixIn) {
				if (pattern.applied.includes(sceneId)) continue;
				// Only a scene that was asked about counts toward the limit, so one
				// skipped below gives its place to the next in reading order.
				if (pattern.applied.length >= APPLY_SCENES_PER_PATTERN) break;
				opts.signal?.throwIfAborted();
				if (opts.meter?.capReached) {
					capped = true;
					break units;
				}
				// The writer may resolve or clear the note while its fixes are still
				// being asked for; stop paying for a pattern nobody wants.
				if (!(await noteOpen(db, pattern.threadId))) {
					closePattern(pattern);
					await save();
					break;
				}
				// The scene as it reads now, not as it read when the run started: a
				// long run reaches a scene well after the writer may have edited it,
				// and a fix quoted from old text would be refused when staged.
				const current = await currentScene(db, opts.storyId, sceneId);
				// Deleted or emptied since this attempt read the scenes: nothing to
				// send. Left unmarked, so a run continued after the scene is restored
				// still asks about it.
				if (!current?.bodyMd.trim()) continue;
				const scene = { ...byId.get(sceneId)!, ...current };
				const task: ChatMessage = {
					role: 'user',
					content: buildPatternApplyMessage(
						pattern,
						scene,
						bodyChars,
						language,
						preferences,
						await earlierPatternEdits(db, pattern.threadId, sceneId)
					)
				};
				try {
					const result = await completeDetailed(
						db,
						{
							userId: opts.userId,
							storyId: opts.storyId,
							role: 'reviewer',
							enableTools: true,
							toolNames: ['suggest_edit'],
							toolBudget: APPLY_TOOL_BUDGET,
							// Edits stay in the scene being fixed.
							toolScope: {
								patternThreadId: pattern.threadId,
								editWindow: { sceneId, start: 0, end: Number.MAX_SAFE_INTEGER },
								storyOnly: true
							},
							messages: system ? [system, task] : [task],
							meter: opts.meter,
							signal: opts.signal
						},
						deps
					);
					failing.inARow = 0;
					notes += result.notes;
					if (result.stopped) {
						logEvent('info', 'assistant.patterns.stopped', {
							storyId: opts.storyId,
							stopped: result.stopped
						});
					}
				} catch (err) {
					// What the round staged before it stopped stays on the scene.
					notes += notesStagedBefore(err);
					if (opts.signal?.aborted) {
						// So the run's count, taken from the last save, has them.
						await save();
						throw err;
					}
					// Left unmarked, so a continued run asks about this scene again.
					if (err instanceof SpendCapError) {
						capped = true;
						break units;
					}
					failures.push({
						sceneId,
						message: `The fixes for "${pattern.name}" could not be suggested here: ${err instanceof Error ? err.message : String(err)}`,
						...(answered(err) ? {} : { retried: true })
					});
					countFailure(failing, err);
					if (failing.gaveUp) {
						await save();
						break units;
					}
					// Left unmarked too, for a continued run.
					if (!answered(err)) continue;
				}
				pattern.applied.push(sceneId);
				await save();
			}
		}
	}

	// The open pattern notes each scene review is handed, so it does not raise
	// the same habit as a note of its own.
	const prior = new Map<string, PriorNote[]>();
	for (const unit of opts.units) {
		const entry = opts.state.find((s) => s.key === unit.key);
		const bodies = (entry?.patterns ?? []).flatMap((p) => (p.noteBody ? [p.noteBody] : []));
		if (!bodies.length) continue;
		for (const scene of unit.scenes) {
			prior.set(scene.id, [
				...(prior.get(scene.id) ?? []),
				...bodies.map((body) => ({ kind: 'comment' as const, body }))
			]);
		}
	}
	if (failing.gaveUp) {
		failures.push({
			message: `The review stopped while looking for repeated habits, after ${MAX_FAILURES_IN_A_ROW} requests in a row failed.`
		});
	}
	return { notes, failures, capped, prior, gaveUp: failing.gaveUp };
}

// The edits for this pattern a scene already has, pending or rejected, as proposed
// (follow-ups an undo withdrew left out). Normally none; after a round the spend cap
// stopped part-way, the continuation is shown them so it neither stages one twice nor
// suggests a turned-down edit again.
async function earlierPatternEdits(
	db: Database,
	patternThreadId: string,
	sceneId: string
): Promise<PatternEditsSoFar> {
	const rows = await db
		.select({
			rangeStart: reviewSuggestions.rangeStart,
			rangeEnd: reviewSuggestions.rangeEnd,
			replacement: proposal(),
			status: reviewSuggestions.status,
			baseBody: revisions.bodyMd
		})
		.from(reviewSuggestions)
		.innerJoin(revisions, eq(reviewSuggestions.baseRevisionId, revisions.id))
		.where(
			and(
				eq(reviewSuggestions.patternThreadId, patternThreadId),
				eq(reviewSuggestions.sceneId, sceneId),
				inArray(reviewSuggestions.status, ['pending', 'rejected']),
				not(withdrawnFollowUp())
			)
		)
		.orderBy(asc(reviewSuggestions.rangeStart));
	const edit = (row: (typeof rows)[number]) => ({
		quote: row.baseBody.slice(row.rangeStart, row.rangeEnd),
		replacement: row.replacement
	});
	return {
		staged: rows.filter((row) => row.status === 'pending').map(edit),
		rejected: rows.filter((row) => row.status === 'rejected').map(edit)
	};
}
