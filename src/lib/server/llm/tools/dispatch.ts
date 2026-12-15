import { and, asc, count, eq, inArray, isNull, sql } from 'drizzle-orm';
import { advisoryLock } from '../../row-locks.ts';
import { reviewMentionData } from '../../mention-entities.ts';
import { liveSceneIds } from '../context/sources.ts';
import type { Database } from '../../auth.ts';
import {
	characters,
	reviewSuggestions,
	reviewThreads,
	scenes,
	series,
	stories,
	universes
} from '../../db/schema.ts';
import { isPatternNote } from '../../../review-shape.ts';
import { seriesField, seriesPlaces, storyReadingOrder } from '../../series.ts';
import { resolveOwnedEntity } from '../../entity-lookups.ts';
import { ownedUniverseRow, storyAssistantOn, storyIsLive } from '../../universe-scope.ts';
import { entityAppearances, getEntityCard } from '../../plan-data.ts';
import { searchAll } from '../../search.ts';
import {
	addComment,
	acceptedPatternEdit,
	placeAcceptedEdit,
	clientNotesWaiting,
	createSuggestion,
	createThread,
	FOLLOW_UP_EXISTS,
	FOLLOW_UP_NEIGHBOURS,
	followUpExists,
	getOwnNote,
	isOwnNote,
	isOwnThread,
	listOwnNotes,
	listSuggestions,
	MAX_COMMENT_LENGTH,
	openAssistantNote,
	updateAssistantSuggestion,
	type ClientAuthor,
	type MachineAuthor
} from '../../review.ts';
import { toLf } from '#lib/line-endings';
import { PROPOSAL_KIND_LABEL, stageEntityProposal, stageSplitProposal } from '../../proposals.ts';
import { stageAppDraft } from '../../scene-drafts.ts';
import {
	APP_DIFF_BUDGET,
	STAGING_LOCK_TIMEOUT_MS,
	STAGING_TRANSACTION_TIMEOUT_MS
} from '../../mcp/constants.ts';
import { GateBusyError, stagingGate, stagingKey } from '../../mcp/call-gate.ts';
import { isUuid } from '#lib/slug';
import { effectiveLanguage, normaliseLanguage, writingLanguageName } from '#lib/writing-languages';
import { effectivePreferences, type PreferenceSetting } from '#lib/assistant-preferences';
import { liveWarnings } from '../../assistant-preferences.ts';
import { paragraphWindow } from '#lib/paragraphs';
import { chapterLabels } from '#lib/chapter-role';
import { locateSplitBefore } from '#lib/scene-split-locate';
import { locateQuote } from '#lib/quote-locate';
import { universeSkeleton, type SceneSummary } from '../context/sources.ts';
import { arcsInScope } from '../arc-scope.ts';
import { sceneSummaryToSend } from '../../summary-currency.ts';
import {
	MODEL_IMAGE_TYPES,
	type ImagePart,
	type ProviderToolCall,
	type SplitProposal
} from '../providers/types.ts';
import {
	effectiveAssetConfig,
	getObjectOrNull,
	s3AssetStore,
	type AssetObjectStore
} from '../../assets.ts';
import { imageSize } from '../../media-types.ts';
import {
	galleryImageInUniverse,
	galleryImagesFor,
	searchGalleryImages,
	type GalleryImage
} from '../../entity-gallery.ts';
import type { EmbedDeps } from '../embeddings/embed.ts';
import type { IndexScope } from '../embeddings/scene-index.ts';
import type { SpendMeter } from '../spend.ts';
import {
	PASSAGES_BUSY,
	PassageSearchBusy,
	PassageSearchRefused,
	searchPassages
} from './passages.ts';
import { findTool } from './registry.ts';

// Executes one tool call within an owner-scoped universe context. Read tools
// query and return data across every story in the universe; write tools stage a
// review suggestion or comment on a specific scene and report "staged" without
// touching authored content. Every handler is scoped to the context's universe
// and user, so a tool cannot reach another author's work even if the model
// invents an id. The reads reach the whole universe (the cross-story continuity
// payoff); the writes resolve the loaded scene's own owning story, never a
// fixed ctx.storyId, which is undefined on the universe surface.

export type ToolScope = {
	// Targets for the scoped tools (reply_in_thread, update_suggestion), fixed
	// by the calling surface so the model cannot reach another thread or
	// suggestion even by inventing ids. While that suggestion is pending, a
	// suggest_edit over the same words is refused: it is revised instead.
	threadId?: string;
	suggestionId?: string;
	// The newest writer comment of the thread this turn read, recorded
	// on the reply (and on each edit the turn stages) so a later background
	// run does not answer it again.
	answersCommentId?: string;
	// Confine the scene reads (list_scenes, get_scene) to the focus story. Set
	// where the reply is posted somewhere a guest reviewer can read it, so an
	// injected instruction cannot pull in stories the guest was never shown.
	storyOnly?: boolean;
	// Link every suggest_edit this turn stages to this note (the chapter
	// pattern pass, the re-read after an accept, and a thread answer that
	// stages edits the writer asked for).
	patternThreadId?: string;
	// The writer comments of the thread still open whose edits an earlier run
	// staged: a new edit may not cover the words of one still pending.
	stagedForCommentIds?: string[];
	// Mark every suggest_edit this turn stages as a follow-up to this accepted
	// edit (the re-read after an accept).
	followsSuggestionId?: string;
	// Refuse a suggest_edit outside this stretch of this scene (the re-read
	// after an accept looks at one paragraph and its neighbours).
	editWindow?: { sceneId: string; start: number; end: number };
	// The most suggest_edit calls that may stage in this turn (the re-read stages
	// at most one follow-up).
	maxEdits?: number;
};

// Edits staged so far per turn, for ToolScope.maxEdits. The gateway builds one
// context per turn and reuses it across the rounds of the tool loop.
const stagedEdits = new WeakMap<ToolContext, number>();
// Pattern notes opened so far per turn, by scene and comment, so a retry in
// the same turn extends one even before any edit is linked to it.
const openedNotes = new WeakMap<ToolContext, Map<string, string>>();

export type ToolContext = {
	db: Database;
	userId: string;
	// The retrieval reach: every story the user owns in this universe.
	universeId: string;
	// The focus story, when a single one is open (Write/Review/story-Plan). The
	// universe surface has none; write tools use the loaded scene's story, not
	// this.
	storyId?: string;
	scope?: ToolScope;
	// The tools actually offered this turn. A call to anything else is refused:
	// the prompt-level restriction ("do not leave new comments elsewhere") must
	// hold even when the model ignores it or answers a cached tool schema.
	allowedTools?: string[];
	// The turn's model context window in tokens, when known; it bounds how much
	// of a scene get_scene may return (see sceneBodyCap).
	contextWindow?: number;
	// A background run's spend meter, for a tool that sends a request of its
	// own (search_passages embeds its query); the gateway passes the run's.
	meter?: SpendMeter;
	signal?: AbortSignal;
	// Test seam for the embeddings request: production passes none.
	embedDeps?: EmbedDeps;
	// The model this turn can view images (the account marked it so), and
	// get_entity_image attaches them. Outside apps always get the image.
	vision?: boolean;
	// Test seam for get_entity_image's read of the image: production reads the
	// configured asset storage.
	assetStore?: AssetObjectStore;
	// Set when the call comes from an outside app through the MCP endpoint,
	// which is the only surface the external tools run on.
	external?: {
		// The most characters of a scene's text get_scene may return, where no
		// model window is known and the client caps the size of a result.
		sceneBodyCap: number;
		// The app, which is the author of anything the call stages.
		client: ClientAuthor;
		// The most notes the app may have waiting on one scene.
		maxNotesPerScene: number;
		// Where this Codex is reached, for a link the app can hand the writer.
		origin: string;
		// Asked inside a staging call's transaction, after any wait for its
		// turn: whether the connection and the universe are still good. False
		// ends the call with `refused` and nothing staged.
		stillAllowed?: (tx: Database) => Promise<boolean>;
		// Shorter limits for a staging call's transaction, in place of the
		// constants. For tests.
		timeouts?: { lockMs?: number; transactionMs?: number };
		// search_passages: the longest its embeddings request may take, and the
		// place its database work waits for (see PassageSearchContext). Each of
		// its own reads asks stillAllowed first, as the request and any wait for
		// a place may have taken long.
		embedTimeoutMs?: number;
		readSlot?: <T>(work: () => Promise<T>, paid: boolean) => Promise<T>;
	};
};

// Who a staged note is from: the app on the MCP surface, the Assistant
// everywhere else.
function stagingAuthor(ctx: ToolContext): MachineAuthor {
	return ctx.external ? { client: ctx.external.client } : { assistant: true };
}

// The refusal for an app that already has its fill of notes waiting on a
// scene, or null when it may stage another. The Assistant has no such ceiling:
// its runs are bounded by the writer's own tool budget.
const NO_SCENE = 'No scene with that id in this story.';

async function overCeiling(ctx: ToolContext, sceneId: string): Promise<string | null> {
	if (!ctx.external) return null;
	const waiting = await clientNotesWaiting(ctx.db, sceneId, ctx.external.client.id);
	if (waiting < ctx.external.maxNotesPerScene) return null;
	return `This scene already has ${waiting} of your notes waiting for the writer. Stage nothing more on it until they have decided on some.`;
}

export type ToolOutcome = {
	// The text fed back to the model as the tool result.
	result: string;
	// True when the call staged a human-approved change.
	staged: boolean;
	// True when what it staged is a review note on a scene (a suggested edit or
	// a comment). The review runs tally these from the agent loop rather than
	// counting rows before and after.
	note?: boolean;
	// How many notes the call staged, when one call stages several (a pattern
	// note with its edits); counts in place of note.
	noteCount?: number;
	// The call was turned away by `external.stillAllowed`.
	refused?: true;
	// The call came while the writer's other staging calls held its turn, and
	// did nothing.
	busy?: true;
	// With busy: a passage search that paid for its query before it found no
	// place to read, so the call did cost something.
	paid?: true;
	// True when the handler threw. The result says only that it failed, unless
	// the error was one of the app's own with a message meant to be read.
	failed?: boolean;
	// The database's error code, when it was the database that failed. The one
	// detail of such an error that is safe to log: its message carries the
	// statement and the values bound to it, which are the writer's prose.
	errorCode?: string;
	// An image to hand the model with the result (get_entity_image), set only
	// where the model can view it.
	image?: ImagePart;
	// A staged action the surface should show alongside the reply (a proposal
	// card with a confirm button, or a link to suggested entries); the gateway
	// forwards it on the stream.
	surface?: { type: 'proposal'; proposal: SplitProposal } | { type: 'suggested'; href: string };
};

// Bounds a get_scene result. Generous on purpose: a long novel scene runs
// 8-15K words (50-90K characters), and a review of a clipped scene is a
// review of the wrong text. The cap only guards against pathological bodies
// (a pasted data dump); prompt caching keeps the cost of big results down.
const MAX_SCENE_BODY = 200_000;
// With a known context window, one scene may take about a quarter of it, so the
// world context, the conversation, and the answer still fit. Tokens convert to
// characters at the usual rough four-to-one. The floor keeps a small window from
// clipping a scene to uselessness.
const CHARS_PER_TOKEN = 4;
const SCENE_BODY_WINDOW_SHARE = 0.25;
const MIN_SCENE_BODY = 8_000;
const MAX_APPEARANCES = 20;

function sceneBodyCap(ctx: ToolContext): number {
	if (ctx.external) return Math.min(MAX_SCENE_BODY, ctx.external.sceneBodyCap);
	const { contextWindow } = ctx;
	if (!contextWindow) return MAX_SCENE_BODY;
	const share = Math.floor(contextWindow * SCENE_BODY_WINDOW_SHARE * CHARS_PER_TOKEN);
	return Math.min(MAX_SCENE_BODY, Math.max(MIN_SCENE_BODY, share));
}

// The universe a story belongs to, but only if the user owns the story. The
// gateway derives the tool reach from the focus story when no universe is
// passed explicitly (the Write/Review/story-Plan surfaces); null means the
// story is not the user's.
export async function ownedStoryUniverse(
	db: Database,
	userId: string,
	storyId: string
): Promise<string | null> {
	const [row] = await db
		.select({ universeId: stories.universeId })
		.from(stories)
		.where(and(eq(stories.id, storyId), eq(stories.ownerId, userId), storyIsLive()));
	return row?.universeId ?? null;
}

// Whether the universe belongs to the user; the gateway gates universe-scoped
// tool use on this so the retrieval reach is trusted.
export async function ownsUniverse(
	db: Database,
	userId: string,
	universeId: string
): Promise<boolean> {
	return Boolean(await ownedUniverseRow(db, userId, universeId));
}

export async function dispatchToolCall(
	ctx: ToolContext,
	call: ProviderToolCall
): Promise<ToolOutcome> {
	const tool = findTool(call.name);
	if (!tool || (tool.external && !ctx.external)) {
		return { result: `Unknown tool: ${call.name}.`, staged: false };
	}
	if (ctx.allowedTools && !ctx.allowedTools.includes(call.name)) {
		return {
			result: `The tool ${call.name} is not available in this turn. Use one of the offered tools.`,
			staged: false
		};
	}
	let args: Record<string, unknown>;
	try {
		args = call.arguments ? JSON.parse(call.arguments) : {};
	} catch {
		return { result: 'Could not parse the tool arguments as JSON.', staged: false };
	}
	// The database takes no text with a null character in it, and would answer
	// with an error that quotes the statement.
	if (hasNullCharacter(args)) {
		return {
			result: 'Text cannot contain the null character. Remove it and try again.',
			staged: false
		};
	}
	try {
		const { external } = ctx;
		if (!external || tool.kind !== 'write') return await runTool(ctx, call.name, args);
		// One writer's staging calls run one at a time, whichever of their apps
		// sent them (see the staging gate). They wait in memory, so a waiting
		// call holds no connection. The advisory lock inside is the same rule
		// kept by the database, should two processes ever serve one writer; it
		// is taken first, so it orders nothing against the locks the handlers
		// take. No lock in the call is waited on for long, and the transaction
		// itself has an end: a call that cannot get a lock gives up and is asked
		// to try again. Postgres ends the whole session at that end, which the
		// pool survives (see createPool).
		const lockMs = Number(external.timeouts?.lockMs ?? STAGING_LOCK_TIMEOUT_MS);
		const transactionMs = Number(
			external.timeouts?.transactionMs ?? STAGING_TRANSACTION_TIMEOUT_MS
		);
		return await stagingGate.run(ctx.userId, () =>
			ctx.db.transaction(async (tx) => {
				await tx.execute(sql.raw(`set local lock_timeout = ${lockMs}`));
				await tx.execute(sql.raw(`set local transaction_timeout = ${transactionMs}`));
				await advisoryLock(tx, stagingKey(ctx.userId));
				// What the endpoint checked before the wait may no longer hold.
				if (external.stillAllowed && !(await external.stillAllowed(tx))) {
					return { result: '', staged: false, refused: true };
				}
				return await runTool({ ...ctx, db: tx }, call.name, args);
			})
		);
	} catch (err) {
		return toolFailure(err);
	}
}

// Postgres: a lock was not available within lock_timeout.
const LOCK_NOT_AVAILABLE = '55P03';
const STAGING_BUSY = 'Another call is still running. Try again.';

function hasNullCharacter(value: unknown): boolean {
	if (typeof value === 'string') return value.includes('\u0000');
	if (Array.isArray(value)) return value.some(hasNullCharacter);
	if (value && typeof value === 'object') return Object.values(value).some(hasNullCharacter);
	return false;
}

// What a throw inside a handler becomes. A database error is never quoted:
// its message is the statement with its parameters.
// Thrown by a handler to end the call with an answer and stage nothing: on
// the MCP surface the call is one transaction, so what it staged so far is
// undone.
class ToolAbort extends Error {
	answer: string;
	constructor(answer: string) {
		super(answer);
		this.answer = answer;
	}
}

function toolFailure(err: unknown): ToolOutcome {
	if (err instanceof ToolAbort) return { result: err.answer, staged: false };
	if (err instanceof PassageSearchRefused) return { result: '', staged: false, refused: true };
	if (err instanceof PassageSearchBusy) {
		return { result: PASSAGES_BUSY, staged: false, busy: true, paid: true };
	}
	const cause = (err as { cause?: { code?: unknown } } | null)?.cause;
	const code = typeof cause?.code === 'string' ? cause.code : undefined;
	// Nothing went wrong; the call came at a busy moment and staged nothing.
	if (err instanceof GateBusyError || code === LOCK_NOT_AVAILABLE) {
		return { result: STAGING_BUSY, staged: false, busy: true };
	}
	const fromDatabase =
		code !== undefined || typeof (err as { query?: unknown })?.query === 'string';
	return {
		result:
			err instanceof Error && !fromDatabase
				? `Tool error: ${err.message.replace(/\.$/, '')}.`
				: 'Tool error: the request could not be completed.',
		staged: false,
		failed: true,
		errorCode: code
	};
}

async function runTool(
	ctx: ToolContext,
	name: string,
	args: Record<string, unknown>
): Promise<ToolOutcome> {
	switch (name) {
		case 'list_universes':
			return { result: await listUniverses(ctx), staged: false };
		case 'list_stories':
			return { result: await listStories(ctx), staged: false };
		case 'list_scenes':
			return { result: await listScenes(ctx), staged: false };
		case 'get_scene':
			return { result: await getScene(ctx, asString(args.sceneId)), staged: false };
		case 'get_entity':
			return {
				result: await getEntity(ctx, asString(args.entityId), asString(args.storyId)),
				staged: false
			};
		case 'get_entity_image':
			return await getEntityImage(ctx, asString(args.imageId));
		case 'search_entity_images':
			return { result: await searchEntityImages(ctx, asString(args.query)), staged: false };
		case 'find_appearances':
			return { result: await findAppearances(ctx, asString(args.entityId)), staged: false };
		case 'search_text':
			return { result: await searchText(ctx, asString(args.query)), staged: false };
		case 'search_passages':
			return {
				result: await passageSearch(ctx, asString(args.query), args.limit, {
					seriesId: asString(args.seriesId),
					beforeStoryId: asString(args.beforeStoryId)
				}),
				staged: false
			};
		case 'list_review_notes':
			return { result: await listReviewNotes(ctx, asString(args.storyId)), staged: false };
		case 'get_review_note':
			return { result: await getReviewNote(ctx, asString(args.noteId)), staged: false };
		case 'suggest_edit':
			return await suggestEdit(ctx, {
				sceneId: asString(args.sceneId),
				original: asString(args.original),
				replacement: asString(args.replacement),
				reason: asString(args.reason),
				patternNoteId: asString(args.patternNoteId),
				followsSuggestionId: asString(args.followsSuggestionId)
			});
		case 'leave_comment':
			return await leaveComment(ctx, {
				sceneId: asString(args.sceneId),
				comment: asString(args.comment),
				quote: typeof args.quote === 'string' ? args.quote : undefined
			});
		case 'leave_pattern_note':
			return await leavePatternNote(ctx, {
				sceneId: asString(args.sceneId),
				comment: asString(args.comment),
				edits: asList(args.edits).map((edit) => ({
					original: asString(edit.original),
					replacement: asString(edit.replacement),
					reason: asString(edit.reason)
				})),
				kept: asList(args.kept).map((entry) => ({
					quote: asString(entry.quote),
					reason: asString(entry.reason)
				}))
			});
		case 'propose_scene_split':
			return await proposeSceneSplit(ctx, {
				sceneId: asString(args.sceneId),
				// The old parameter name rides as a fallback for any provider
				// still answering against a cached tool schema. Remove once
				// cached schemas have aged out; nothing else uses "before".
				before: asString(args.newSceneStart) || asString(args.before),
				rationale: asString(args.rationale)
			});
		case 'suggest_entity':
			return await suggestEntity(ctx, {
				kind: asString(args.kind),
				name: asString(args.name),
				description: asString(args.description),
				seenIn: asString(args.seenIn)
			});
		case 'stage_scene_draft':
			return await stageSceneDraft(ctx, {
				sceneId: asString(args.sceneId),
				text: asString(args.text),
				brief: asString(args.brief)
			});
		case 'reply_in_thread':
			return await replyInThread(ctx, asString(args.comment), asString(args.threadId));
		case 'update_suggestion':
			return await updateSuggestion(ctx, asString(args.replacement), asString(args.suggestionId));
		default:
			return { result: `Unhandled tool: ${name}.`, staged: false };
	}
}

function asString(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

function asList(value: unknown): Record<string, unknown>[] {
	if (!Array.isArray(value)) return [];
	return value.filter(
		(entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object'
	);
}

// An owner-scoped scene fetch shared by the read and write handlers. Scoped to
// the universe (any owned scene in it, not just the focus story), and it
// selects the scene's own owning storyId so the write tools attribute a staged
// change to the right story even when the pass was launched from another.
async function loadScene(ctx: ToolContext, sceneId: string) {
	if (ctx.scope?.storyOnly && !ctx.storyId) return null;
	// An id that is not one at all is a miss like any other, not a query error.
	if (!isUuid(sceneId)) return null;
	const [row] = await ctx.db
		.select({
			id: scenes.id,
			storyId: scenes.storyId,
			title: scenes.title,
			status: scenes.status,
			summaryMd: scenes.summaryMd,
			summaryGeneratedAt: scenes.summaryGeneratedAt,
			updatedAt: scenes.updatedAt,
			bodyMd: scenes.bodyMd
		})
		.from(scenes)
		.innerJoin(stories, eq(scenes.storyId, stories.id))
		.where(
			and(
				eq(scenes.id, sceneId),
				eq(stories.universeId, ctx.universeId),
				eq(stories.ownerId, ctx.userId),
				isNull(stories.deletedAt),
				isNull(scenes.deletedAt),
				storyAssistantOn(),
				ctx.scope?.storyOnly && ctx.storyId ? eq(scenes.storyId, ctx.storyId) : undefined
			)
		);
	return row ?? null;
}

// The language and spelling convention as the list tools give it: the tag
// and its name, or null for both when not set (infer it from the text).
function languageFields(tag: string | null) {
	const language = normaliseLanguage(tag);
	return { language, languageName: language ? writingLanguageName(language) : null };
}

// The Assistant preferences as the list tools give them: each house-style
// choice (null when not set: infer it from the text), the habit checks the
// writer leaves alone, their own notes and style sheet (each null when none),
// how much a review points out, reasons on suggested edits, the summary
// length and the default draft length (each null when not set), and the
// content limits by warning. A story gives only its own sheet: the universe's
// applies too, and list_universes gives it once rather than on every story.
function preferenceFields(setting: PreferenceSetting) {
	return {
		...setting.houseStyle,
		leaveAlone: setting.leaveAlone,
		notes: setting.notes,
		styleSheet: setting.styleSheet,
		feedback: setting.feedback,
		editReasons: setting.editReasons,
		summaryLength: setting.summaryLength,
		draftWords: setting.draftWords,
		contentLimits: setting.contentLimits.map(({ name, limit }) => ({ name, limit }))
	};
}

// The writer's live universes. The one tool that needs no universe: it is how
// an outside app finds the ids the others take.
async function listUniverses(ctx: ToolContext): Promise<string> {
	const rows = await ctx.db
		.select({
			id: universes.id,
			name: universes.name,
			description: universes.descriptionMd,
			establishedSetting: universes.establishedSetting,
			language: universes.language,
			assistantPreferences: universes.assistantPreferences,
			assistantNotes: universes.assistantNotes,
			styleSheet: universes.styleSheet
		})
		.from(universes)
		.where(and(eq(universes.ownerId, ctx.userId), isNull(universes.deletedAt)))
		.orderBy(asc(universes.name), asc(universes.createdAt));
	// Stories the other tools can reach: live, and not muted.
	const counts = await ctx.db
		.select({ universeId: stories.universeId, n: count() })
		.from(stories)
		.where(and(eq(stories.ownerId, ctx.userId), isNull(stories.deletedAt), storyAssistantOn()))
		.groupBy(stories.universeId);
	const storyCount = new Map(counts.map((row) => [row.universeId, row.n]));
	const warnings = await liveWarnings(ctx.db);
	return JSON.stringify({
		universes: rows.map(({ assistantPreferences, assistantNotes, styleSheet, ...row }) => ({
			...row,
			...languageFields(row.language),
			preferences: preferenceFields(
				effectivePreferences(
					null,
					{ preferences: assistantPreferences, notes: assistantNotes, styleSheet },
					warnings
				)
			),
			storyCount: storyCount.get(row.id) ?? 0
		}))
	});
}

// The stories of the universe, in reading order (see storyReadingOrder). A
// muted story is left out, as it is from every other tool; its book still
// counts in the reading numbers, which are the ones the writer sees.
async function listStories(ctx: ToolContext): Promise<string> {
	const rows = await ctx.db
		.select({
			id: stories.id,
			title: stories.title,
			brief: stories.brief,
			language: stories.language,
			universeLanguage: universes.language,
			assistantPreferences: stories.assistantPreferences,
			assistantNotes: stories.assistantNotes,
			styleSheet: stories.styleSheet,
			universePreferences: universes.assistantPreferences,
			universeNotes: universes.assistantNotes,
			universeSheet: universes.styleSheet
		})
		.from(stories)
		.innerJoin(universes, eq(stories.universeId, universes.id))
		.where(
			and(
				eq(stories.universeId, ctx.universeId),
				eq(stories.ownerId, ctx.userId),
				isNull(stories.deletedAt),
				storyAssistantOn()
			)
		)
		.orderBy(storyReadingOrder());
	const places = await seriesPlaces(ctx.db, ctx.universeId);
	const counts = rows.length
		? await ctx.db
				.select({ storyId: scenes.storyId, n: count() })
				.from(scenes)
				.where(
					and(
						inArray(
							scenes.storyId,
							rows.map((row) => row.id)
						),
						isNull(scenes.deletedAt)
					)
				)
				.groupBy(scenes.storyId)
		: [];
	const sceneCount = new Map(counts.map((row) => [row.storyId, row.n]));
	const warnings = await liveWarnings(ctx.db);
	return JSON.stringify({
		stories: rows.map(
			({
				language,
				universeLanguage,
				assistantPreferences,
				assistantNotes,
				styleSheet,
				universePreferences,
				universeNotes,
				universeSheet,
				...row
			}) => ({
				...row,
				series: seriesField(places.get(row.id)),
				...languageFields(effectiveLanguage(language, universeLanguage)),
				preferences: preferenceFields(
					effectivePreferences(
						{ preferences: assistantPreferences, notes: assistantNotes, styleSheet },
						{ preferences: universePreferences, notes: universeNotes, styleSheet: universeSheet },
						warnings
					)
				),
				sceneCount: sceneCount.get(row.id) ?? 0
			})
		)
	});
}

// An entity card, but only for an entity of the context's universe. The card
// lookup is scoped to the owner alone, and an id from another of the writer's
// universes must read as a miss here like any other.
async function loadEntityCard(ctx: ToolContext, entityId: string) {
	if (!isUuid(entityId)) return null;
	const entity = await resolveOwnedEntity(ctx.db, ctx.userId, entityId, (table) => ({
		universeId: table.universeId
	}));
	if (entity?.universeId !== ctx.universeId) return null;
	return getEntityCard(ctx.db, ctx.userId, entityId);
}

// The chapter and scene skeleton for every story in the universe (or only the
// focus story under scope.storyOnly), so the model can find any scene's id and
// read it with get_scene. ctx.universeId is owner-verified by the gateway
// before any tool runs, so the skeleton query needs no further scoping.
async function listScenes(ctx: ToolContext): Promise<string> {
	const stories = await universeSkeleton(
		ctx.db,
		ctx.universeId,
		ctx.scope?.storyOnly ? (ctx.storyId ?? null) : undefined
	);
	const scene = (s: SceneSummary) => ({
		id: s.id,
		title: s.title,
		status: s.status,
		summary: s.summaryMd
	});
	return JSON.stringify({
		stories: stories.map((story) => {
			// The name the writer sees: the title, the type, or "Chapter N".
			const labels = chapterLabels(story.chapters);
			return {
				storyId: story.storyId,
				storyTitle: story.storyTitle,
				series: seriesField(story.series),
				chapters: story.chapters.map((c, index) => ({
					// Two empty untitled chapters share a label; the id tells them apart.
					id: c.id,
					title: c.title,
					label: labels[index],
					...(c.role && { role: c.role }),
					summary: c.summaryMd,
					scenes: c.scenes.map(scene)
				})),
				unfiledScenes: story.orphans.map(scene)
			};
		})
	});
}

async function getScene(ctx: ToolContext, sceneId: string): Promise<string> {
	const scene = await loadScene(ctx, sceneId);
	if (!scene) return 'No scene with that id in this story.';
	const cap = sceneBodyCap(ctx);
	const body =
		scene.bodyMd.length > cap
			? `${scene.bodyMd.slice(0, cap)}\n...(truncated: showing the first ${cap} of ${scene.bodyMd.length} characters)`
			: scene.bodyMd;
	return JSON.stringify({
		id: scene.id,
		title: scene.title,
		status: scene.status,
		summary: sceneSummaryToSend(scene),
		body
	});
}

export const NO_STORY = 'No story with that id in this universe.';

// A storyId the Assistant is turned off for reads as missing, like a trashed
// one. A character comes with the arc the Assistant wrote for them: for the focus
// story of an in-app session, or else (an outside app has none) storyId, the
// arc as context for that story would give it (see arcsInScope), so for a
// book of a series its per-book arc, and never one that tells a later book.
// Left out where scene reads are confined to the focus story (ToolScope), as
// an arc retells other stories.
async function getEntity(ctx: ToolContext, entityId: string, storyId: string): Promise<string> {
	// An in-app session's open story decides; the argument is for outside apps.
	if (ctx.storyId) storyId = ctx.storyId;
	else if (storyId) {
		const [story] = isUuid(storyId)
			? await ctx.db
					.select({ id: stories.id })
					.from(stories)
					.where(
						and(
							eq(stories.id, storyId),
							eq(stories.universeId, ctx.universeId),
							eq(stories.ownerId, ctx.userId),
							isNull(stories.deletedAt),
							storyAssistantOn()
						)
					)
			: [];
		if (!story) return NO_STORY;
	}
	// A review reply (storyOnly) lands where guests read it, so it reaches only
	// the entries its quick cards show, and their links among them (#2564).
	let inStory: Set<string> | null = null;
	if (ctx.scope?.storyOnly) {
		if (!ctx.storyId) return 'No entity with that id.';
		const { entities } = await reviewMentionData(ctx.db, {
			universeId: ctx.universeId,
			storyId: ctx.storyId,
			sceneIds: await liveSceneIds(ctx.db, ctx.storyId),
			restrictToMentioned: true
		});
		inStory = new Set(entities.map((entity) => entity.id));
		if (!inStory.has(entityId)) return 'No entity with that id.';
	}
	const card = await loadEntityCard(ctx, entityId);
	if (!card) return 'No entity with that id.';
	return JSON.stringify({
		id: card.id,
		kind: card.kind,
		name: card.name,
		summary: card.summaryMd,
		description: card.bodyMd,
		aliases: card.aliases,
		details: card.details,
		related: card.related
			.filter((r) => !inStory || inStory.has(r.id))
			.map((r) => ({ id: r.id, name: r.name, kind: r.kind, label: r.label })),
		// The arc goes before the gallery: an outside app's result is cut at a
		// length limit, and a long gallery must not push the arc past it.
		...(card.kind === 'character'
			? { arc: await characterArc(ctx, card.id, storyId || undefined) }
			: {}),
		gallery: ((await galleryImagesFor(ctx.db, [card.id])).get(card.id) ?? []).map(galleryEntry)
	});
}

// How much of an image's description get_entity shows; get_entity_image has
// it whole. A gallery holds up to 50 images of up to 4000 characters each.
export const GALLERY_DESCRIPTION_CLIP = 200;

function galleryEntry(image: GalleryImage) {
	const description =
		image.descriptionMd.length > GALLERY_DESCRIPTION_CLIP
			? `${image.descriptionMd.slice(0, GALLERY_DESCRIPTION_CLIP).trimEnd()}...`
			: image.descriptionMd;
	return { id: image.id, caption: image.caption, description };
}

const ENTITY_KIND = { character: 'character', place: 'place', lore_entry: 'lore' } as const;

// The largest image handed to a model: base64 makes it a third bigger, and
// Claude takes at most 5 MB an image. Gallery uploads are shrunk to this in
// the browser (GALLERY_IMAGE_BYTES), so only an image that could not be
// shrunk, such as an animated one, is held back.
export const MAX_TOOL_IMAGE_BYTES = 3_750_000;
// The longest side in pixels an image handed to a model may have: Claude takes
// none longer than 8000 px. Uploads are shrunk to 2560 px in the browser.
export const MAX_TOOL_IMAGE_EDGE = 8000;

// One gallery image: what is known of it as text, and the image itself where
// the model can view it and the endpoints take its type and size. The image
// must be the writer's and in this universe; any other id reads as missing.
async function getEntityImage(ctx: ToolContext, imageId: string): Promise<ToolOutcome> {
	const image = isUuid(imageId)
		? await galleryImageInUniverse(ctx.db, ctx.userId, ctx.universeId, imageId)
		: null;
	if (!image) return { result: 'No image with that id.', staged: false };
	let attached: ImagePart | undefined;
	let notShown: string | undefined;
	if (!ctx.external && !ctx.vision) {
		notShown =
			'This model is not set to view images, so go by the caption and description. The writer can turn on "Can read images" for the model under Account, Assistant, Models.';
	} else if (!MODEL_IMAGE_TYPES.includes(image.contentType)) {
		notShown = 'The image is in a format that cannot be sent; go by the caption and description.';
	} else if (image.byteSize > MAX_TOOL_IMAGE_BYTES) {
		notShown = 'The image is too large to send; go by the caption and description.';
	} else {
		const store = ctx.assetStore ?? (await configuredStore(ctx.db));
		const body = store ? await getObjectOrNull(store, image.storageKey) : null;
		if (body) {
			const chunks: Buffer[] = [];
			for await (const chunk of body) chunks.push(Buffer.from(chunk));
			const bytes = Buffer.concat(chunks);
			const size = imageSize(bytes);
			if (!size || Math.max(size.width, size.height) > MAX_TOOL_IMAGE_EDGE) {
				notShown = size
					? 'The image is too large to send; go by the caption and description.'
					: 'The size of the image could not be read; go by the caption and description.';
			} else {
				attached = { mediaType: image.contentType, data: bytes.toString('base64'), ...size };
			}
		} else {
			notShown = 'The image file could not be read; go by the caption and description.';
		}
	}
	return {
		result: JSON.stringify({
			id: image.id,
			entity: { id: image.entityId, kind: ENTITY_KIND[image.entityType], name: image.entityName },
			caption: image.caption,
			description: image.descriptionMd,
			image: attached ? 'attached' : `not attached: ${notShown}`
		}),
		staged: false,
		...(attached ? { image: attached } : {})
	};
}

async function configuredStore(db: Database): Promise<AssetObjectStore | null> {
	const config = await effectiveAssetConfig(db);
	return config ? s3AssetStore(config) : null;
}

async function searchEntityImages(ctx: ToolContext, query: string): Promise<string> {
	if (!query.trim()) return 'Provide a search query.';
	const found = await searchGalleryImages(ctx.db, ctx.userId, ctx.universeId, query);
	return JSON.stringify(
		found.map((image) => ({
			imageId: image.id,
			entity: { id: image.entityId, kind: ENTITY_KIND[image.entityType], name: image.entityName },
			caption: image.caption,
			description: image.descriptionMd
		}))
	);
}

async function characterArc(ctx: ToolContext, characterId: string, storyId: string | undefined) {
	if (ctx.scope?.storyOnly) return null;
	const rows = await ctx.db
		.select({
			id: characters.id,
			name: characters.name,
			arcSummaryMd: characters.arcSummaryMd,
			arcSummaryInput: characters.arcSummaryInput,
			arcSummaryStories: characters.arcSummaryStories
		})
		.from(characters)
		.where(eq(characters.id, characterId));
	const arc = (await arcsInScope(ctx.db, ctx.universeId, rows, storyId || undefined)).get(
		characterId
	);
	return arc ? { text: arc.summaryMd, outOfDate: arc.outOfDate, upToBook: arc.upToBook } : null;
}

async function findAppearances(ctx: ToolContext, entityId: string): Promise<string> {
	const card = await loadEntityCard(ctx, entityId);
	if (!card) return 'No entity with that id.';
	const appearances = await entityAppearances(
		ctx.db,
		{ kind: card.kind, id: entityId },
		{ universeId: ctx.universeId },
		{ assistant: true }
	);
	const places = await seriesPlaces(ctx.db, ctx.universeId);
	return JSON.stringify(
		appearances.slice(0, MAX_APPEARANCES).map((a) => ({
			storyId: a.storyId,
			storyTitle: a.storyTitle,
			series: seriesField(places.get(a.storyId)),
			sceneId: a.sceneId,
			sceneTitle: a.sceneTitle,
			position: a.position,
			snippet: a.snippet
		}))
	);
}

export const NO_SERIES = 'No series with that id in this universe.';
export const NO_EARLIER_BOOKS =
	'That story is not in a series, or is not in this universe, so it has no earlier books.';

// Where search_passages looks: the universe, one series of it, or the books
// of a story's series before that story. The series and the story are
// checked against the call's universe; the index itself checks the owner.
async function passageScope(
	ctx: ToolContext,
	args: { seriesId: string; beforeStoryId: string }
): Promise<IndexScope | string> {
	if (args.beforeStoryId) {
		const [story] = isUuid(args.beforeStoryId)
			? await ctx.db
					.select({ seriesId: stories.seriesId })
					.from(stories)
					.where(
						and(
							eq(stories.id, args.beforeStoryId),
							eq(stories.universeId, ctx.universeId),
							eq(stories.ownerId, ctx.userId),
							isNull(stories.deletedAt),
							storyAssistantOn()
						)
					)
			: [];
		if (!story?.seriesId) return NO_EARLIER_BOOKS;
		if (args.seriesId && args.seriesId.toLowerCase() !== story.seriesId) {
			return 'That story is in another series. Give one of seriesId or beforeStoryId.';
		}
		return { seriesId: story.seriesId, before: args.beforeStoryId };
	}
	if (args.seriesId) {
		const [row] = isUuid(args.seriesId)
			? await ctx.db
					.select({ id: series.id })
					.from(series)
					.where(
						and(
							eq(series.id, args.seriesId),
							eq(series.universeId, ctx.universeId),
							eq(series.ownerId, ctx.userId)
						)
					)
			: [];
		if (!row) return NO_SERIES;
		return { seriesId: row.id };
	}
	return { universeId: ctx.universeId };
}

// Confined to the focus story where the scene reads are (see ToolScope); the
// series arguments then have nothing to narrow.
async function passageSearch(
	ctx: ToolContext,
	query: string,
	limit: unknown,
	where: { seriesId: string; beforeStoryId: string }
): Promise<string> {
	if (ctx.scope?.storyOnly && !ctx.storyId) return JSON.stringify({ passages: [] });
	const stillAllowed = ctx.external?.stillAllowed;
	// The series lookups are reads of the search like any other (see
	// PassageSearchContext): in a read place, and only while the app is still
	// allowed, so a universe it lost reads as refused, not as a missing series.
	const lookup = () =>
		(ctx.external?.readSlot ?? (<T>(work: () => Promise<T>) => work()))(async () => {
			if (stillAllowed && !(await stillAllowed(ctx.db))) throw new PassageSearchRefused();
			return await passageScope(ctx, where);
		}, false);
	// A refusal or a full read line ends the call as the search's own reads do
	// (toolFailure); nothing has been paid for yet.
	// With no series arguments, a session on a book leaves out the later books
	// of its series, as get_entity does; MCP has no book and searches it all.
	const scope: IndexScope | string =
		ctx.scope?.storyOnly && ctx.storyId
			? { storyId: ctx.storyId }
			: where.seriesId || where.beforeStoryId
				? await lookup()
				: ctx.storyId
					? { universeId: ctx.universeId, canonFor: ctx.storyId }
					: { universeId: ctx.universeId };
	if (typeof scope === 'string') return scope;
	return await searchPassages(
		{
			db: ctx.db,
			userId: ctx.userId,
			universeId: ctx.universeId,
			scope,
			meter: ctx.meter,
			signal: ctx.signal,
			embedTimeoutMs: ctx.external?.embedTimeoutMs,
			readSlot: ctx.external?.readSlot,
			stillAllowed: stillAllowed && (() => stillAllowed(ctx.db)),
			deps: ctx.embedDeps
		},
		query,
		limit
	);
}

async function searchText(ctx: ToolContext, query: string): Promise<string> {
	if (!query.trim()) return 'Provide a search query.';
	const results = await searchAll(ctx.db, ctx.userId, query, {
		universeId: ctx.universeId,
		assistant: true,
		oneAtATime: ctx.external !== undefined
	});
	return JSON.stringify(
		results.map((r) => ({ type: r.type, label: r.label, detail: r.sublabel, href: r.href }))
	);
}

// The link an outside app asked for on a suggest_edit: the note the edit
// belongs to, and the accepted edit it follows up. In the app the calling
// surface fixes both (ToolScope); an app names them, so each is checked here:
// the note must be one the app opened, and a follow-up is held to the changed
// paragraph and its neighbours, one per accepted edit, as the Assistant's
// re-read is.
type EditLink = {
	patternThreadId?: string;
	followsSuggestionId?: string;
	editWindow?: { sceneId: string; start: number; end: number };
};
async function appEditLink(
	ctx: ToolContext,
	input: { sceneId: string; patternNoteId: string; followsSuggestionId: string }
): Promise<EditLink | { refusal: string }> {
	const author = stagingAuthor(ctx);
	const noteId = input.patternNoteId;
	if (noteId) {
		const reached = await reachableStory(ctx, reviewThreads, noteId);
		if (!reached || !(await isOwnNote(ctx.db, noteId, author))) {
			return { refusal: NO_REVIEW_NOTE };
		}
	}
	if (!input.followsSuggestionId) return { patternThreadId: noteId };
	const followed = (await reachableStory(ctx, reviewSuggestions, input.followsSuggestionId))
		? await acceptedPatternEdit(ctx.db, ctx.userId, input.followsSuggestionId)
		: null;
	if (
		!followed ||
		(noteId && followed.patternThreadId !== noteId) ||
		!(await isOwnNote(ctx.db, followed.patternThreadId, author))
	) {
		return { refusal: 'No accepted edit with that id in a note of yours.' };
	}
	if (followed.sceneId !== input.sceneId) {
		return { refusal: 'A follow-up must be in the scene of the edit it follows.' };
	}
	if (await followUpExists(ctx.db, input.followsSuggestionId, author)) {
		return { refusal: FOLLOW_UP_EXISTS };
	}
	// Last, as it is the costly check: comparing the scene as it was with the
	// scene as it is. Past the budget the change counts as not found.
	const spot = placeAcceptedEdit(followed, APP_DIFF_BUDGET);
	if (!spot) {
		return {
			refusal: 'That change can no longer be found in the scene; there is nothing to follow.'
		};
	}
	const span = paragraphWindow(followed.bodyMd, spot.start, spot.end, FOLLOW_UP_NEIGHBOURS);
	return {
		patternThreadId: followed.patternThreadId,
		followsSuggestionId: input.followsSuggestionId,
		editWindow: { sceneId: followed.sceneId, ...span }
	};
}

async function suggestEdit(
	ctx: ToolContext,
	input: {
		sceneId: string;
		original: string;
		replacement: string;
		reason: string;
		patternNoteId: string;
		followsSuggestionId: string;
	}
): Promise<ToolOutcome> {
	if (!input.original) return { result: 'Provide the exact text to replace.', staged: false };
	const limit = ctx.scope?.maxEdits;
	if (limit !== undefined && (stagedEdits.get(ctx) ?? 0) >= limit) {
		return {
			result: `Only ${limit} edit${limit === 1 ? '' : 's'} may be staged in this turn; answer now.`,
			staged: false
		};
	}
	let link: EditLink = ctx.scope ?? {};
	if (ctx.external && (input.patternNoteId || input.followsSuggestionId)) {
		const asked = await appEditLink(ctx, input);
		if ('refusal' in asked) return { result: asked.refusal, staged: false };
		link = asked;
	}
	const window = link.editWindow;
	if (window && window.sceneId !== input.sceneId) {
		return { result: 'Only the scene under review can be edited in this turn.', staged: false };
	}
	const scene = await loadScene(ctx, input.sceneId);
	if (!scene) return { result: 'No scene with that id in this story.', staged: false };
	const full = await overCeiling(ctx, scene.id);
	if (full) return { result: full, staged: false };
	// Tolerates a quote echoed back with the quotes or whitespace reshaped, but
	// the staged range still indexes the scene's real text (see locateQuote).
	const found = locateQuote(scene.bodyMd, input.original);
	if (!found.ok) {
		return {
			result:
				found.reason === 'ambiguous'
					? 'That passage appears more than once; include more surrounding text to make it unique.'
					: 'That exact passage was not found in the scene.',
			staged: false
		};
	}
	if (window && (found.start < window.start || found.end > window.end)) {
		return {
			result: 'That passage is outside the paragraphs under review; leave it alone.',
			staged: false
		};
	}
	const overlap = ctx.external ? null : await overlapsPendingEdit(ctx, scene, found);
	if (overlap === 'discussed') {
		return {
			result:
				'Those words are in the suggestion under discussion; change it with update_suggestion instead.',
			staged: false
		};
	}
	if (overlap === 'note') {
		return {
			result: 'Those words are already in a pending suggested edit of this note; leave them.',
			staged: false
		};
	}
	if (overlap === 'staged') {
		return {
			result:
				'Those words are already in a pending suggested edit you staged earlier in this thread. Leave them, and tell the author to accept or reject that edit first.',
			staged: false
		};
	}
	const result = await createSuggestion(ctx.db, {
		// The loaded scene's own story, so a cross-story pass attributes the
		// suggestion to the right book, not the surface it was launched from.
		storyId: scene.storyId,
		sceneId: input.sceneId,
		author: stagingAuthor(ctx),
		range: { start: found.start, end: found.end },
		original: scene.bodyMd.slice(found.start, found.end),
		replacement: input.replacement,
		reason: input.reason,
		patternThreadId: link.patternThreadId,
		followsSuggestionId: link.followsSuggestionId,
		...(!ctx.external && ctx.scope?.answersCommentId
			? { stagedForCommentId: ctx.scope.answersCommentId }
			: {})
	});
	if (!result.ok) return { result: result.reason, staged: false };
	if (limit !== undefined) stagedEdits.set(ctx, (stagedEdits.get(ctx) ?? 0) + 1);
	return {
		result: `Staged a suggested edit (id ${result.suggestionId}). The author will accept or reject it; nothing has changed yet.`,
		staged: true,
		note: true
	};
}

// What a thread answer's new edit at this range would cover, placed in the
// scene as it reads now: words of the pending edit the thread discusses
// (ToolScope.suggestionId), or of another pending edit of the note the new
// edits join (ToolScope.patternThreadId), or of one an earlier run staged for
// an open question of the thread (ToolScope.stagedForCommentIds). Two pending
// edits over the same
// words would undo each other. Only the thread answer (answersCommentId) is
// held to this; the pattern pass and the re-read keep their own rules.
async function overlapsPendingEdit(
	ctx: ToolContext,
	scene: { id: string; storyId: string },
	range: { start: number; end: number }
): Promise<'discussed' | 'note' | 'staged' | null> {
	const scope = ctx.scope;
	if (!scope?.answersCommentId) return null;
	const covers = (anchor: { start: number; end: number } | null) => {
		if (!anchor) return false;
		const { start, end } = anchor;
		if (start === end || range.start === range.end) {
			return range.start <= end && start <= range.end;
		}
		return range.start < end && start < range.end;
	};
	const live = (edit: { sceneId: string; status: string }) =>
		edit.sceneId === scene.id && edit.status === 'pending';
	if (scope.suggestionId) {
		const [edit] = await listSuggestions(ctx.db, scene.storyId, undefined, undefined, {
			id: scope.suggestionId
		});
		if (edit && live(edit) && covers(edit.anchor)) return 'discussed';
	}
	if (scope.patternThreadId) {
		const edits = await listSuggestions(ctx.db, scene.storyId, undefined, undefined, {
			patternThreadId: scope.patternThreadId
		});
		if (edits.some((edit) => live(edit) && covers(edit.anchor))) return 'note';
	}
	if (scope.stagedForCommentIds?.length) {
		const edits = await listSuggestions(ctx.db, scene.storyId, undefined, undefined, {
			stagedForCommentIds: scope.stagedForCommentIds
		});
		if (edits.some((edit) => live(edit) && covers(edit.anchor))) return 'staged';
	}
	return null;
}

// Stages nothing in the database: the proposal lives in the transcript as a
// card with a confirm button, and the confirm re-locates the text against the
// scene as it stands then. A bad split point goes back to the model as a
// retryable tool result.
async function proposeSceneSplit(
	ctx: ToolContext,
	input: { sceneId: string; before: string; rationale: string }
): Promise<ToolOutcome> {
	const scene = await loadScene(ctx, input.sceneId);
	if (!scene) return { result: 'No scene with that id in this story.', staged: false };
	// Checked the way the confirm step locates it, so a scene stored with
	// CRLF line endings (an older import) takes a passage across a line break.
	// An app has no chat to show the card in: its proposal is stored, and the
	// writer confirms it in the universe's Suggestions.
	if (ctx.external) {
		const stored = await stageSplitProposal(ctx.db, {
			ownerId: ctx.userId,
			storyId: scene.storyId,
			sceneId: scene.id,
			bodyMd: scene.bodyMd,
			before: input.before,
			rationale: input.rationale,
			author: { client: ctx.external.client }
		});
		if (!stored.ok) return { result: stored.reason, staged: false };
		return {
			result: `The split is proposed to the writer. Nothing has changed; the scene is split only if they confirm it here: ${suggestionsLink(ctx)}`,
			staged: true
		};
	}
	const location = locateSplitBefore(toLf(scene.bodyMd), toLf(input.before));
	if (!location.ok) return { result: location.reason, staged: false };
	return {
		result:
			'The split proposal is shown to the writer with a confirm button. Nothing has changed yet; do not call this again for the same point.',
		staged: true,
		surface: {
			type: 'proposal',
			proposal: {
				sceneId: scene.id,
				sceneTitle: scene.title,
				before: input.before,
				rationale: input.rationale.trim()
			}
		}
	};
}

// Where the writer decides on suggested entries and proposed splits.
function suggestionsLink(ctx: ToolContext): string {
	return `${ctx.external?.origin ?? ''}/universes/${ctx.universeId}/suggestions`;
}

// A new entry for the universe of the call, staged for the writer to accept.
async function suggestEntity(
	ctx: ToolContext,
	input: { kind: string; name: string; description: string; seenIn: string }
): Promise<ToolOutcome> {
	const staged = await stageEntityProposal(ctx.db, {
		ownerId: ctx.userId,
		universeId: ctx.universeId,
		...input,
		author: stagingAuthor(ctx)
	});
	if (!staged.ok) {
		// An app is not told why a name is refused: that an entry of that name
		// exists (it may be in the trash) or was turned down is the writer's to
		// know.
		const result =
			ctx.external && staged.nameRefused ? 'That name cannot be suggested.' : staged.reason;
		return { result, staged: false };
	}
	const label = PROPOSAL_KIND_LABEL[input.kind as keyof typeof PROPOSAL_KIND_LABEL];
	const result = `Suggested the ${label} "${input.name.trim()}" to the writer. Nothing is created until they accept it here: ${suggestionsLink(ctx)}`;
	// In the app the chat also shows a link under the reply, so the writer finds
	// the entries without relying on the reply to pass the link on.
	if (ctx.external) return { result, staged: true };
	return { result, staged: true, surface: { type: 'suggested', href: suggestionsLink(ctx) } };
}

// A draft an app wrote for a scene (see stageAppDraft). Only on the MCP
// surface: in the app the writer asks for a draft with /draft and sees its
// cost first, and the model does not start one unasked.
async function stageSceneDraft(
	ctx: ToolContext,
	input: { sceneId: string; text: string; brief: string }
): Promise<ToolOutcome> {
	if (!ctx.external) return { result: 'Unknown tool: stage_scene_draft.', staged: false };
	const scene = await loadScene(ctx, input.sceneId);
	if (!scene) return { result: 'No scene with that id in this story.', staged: false };
	const { client, origin } = ctx.external;
	const staged = await stageAppDraft(ctx.db, {
		userId: ctx.userId,
		storyId: scene.storyId,
		sceneId: scene.id,
		textMd: input.text,
		brief: input.brief,
		client: { name: client.name, host: client.host }
	});
	if (!staged.ok) return { result: staged.reason, staged: false };
	return {
		result: `Staged the draft. It waits on the scene, where the writer keeps or discards it; the scene's own text has not changed. The scene opens here: ${origin}/stories/${scene.storyId}?scene=${scene.id}&draft=show`,
		staged: true
	};
}

// The story of a thread or a suggestion an outside app names by id, but only
// when that story is the connected writer's, live, not muted, and in the
// universe of the call, and the scene it is on is not in the trash. In the app
// the calling surface fixes the target; an app has no surface, so the id is an
// argument and this check stands in.
async function reachableStory(
	ctx: ToolContext,
	table: typeof reviewThreads | typeof reviewSuggestions,
	id: string
): Promise<string | null> {
	if (!isUuid(id)) return null;
	if (ctx.scope?.storyOnly && !ctx.storyId) return null;
	const [row] = await ctx.db
		.select({ storyId: table.storyId })
		.from(table)
		.innerJoin(stories, eq(table.storyId, stories.id))
		.innerJoin(scenes, eq(table.sceneId, scenes.id))
		.where(
			and(
				eq(table.id, id),
				eq(stories.universeId, ctx.universeId),
				eq(stories.ownerId, ctx.userId),
				isNull(stories.deletedAt),
				isNull(scenes.deletedAt),
				storyAssistantOn(),
				ctx.scope?.storyOnly && ctx.storyId ? eq(table.storyId, ctx.storyId) : undefined
			)
		);
	return row?.storyId ?? null;
}

const NO_REVIEW_NOTE = 'No review note of yours with that id.';

// Where the writer works through a pattern note one edit at a time.
function passLink(
	ctx: ToolContext,
	storyId: string,
	sceneId: string,
	noteId: string
): string | null {
	if (!ctx.external) return null;
	return `${ctx.external.origin}/stories/${storyId}/review?scene=${sceneId}&pass=${noteId}`;
}

// The caller's own notes on one story of the universe (see listOwnNotes).
async function listReviewNotes(ctx: ToolContext, storyId: string): Promise<string> {
	const [story] = isUuid(storyId)
		? await ctx.db
				.select({ id: stories.id })
				.from(stories)
				.where(
					and(
						eq(stories.id, storyId),
						eq(stories.universeId, ctx.universeId),
						eq(stories.ownerId, ctx.userId),
						isNull(stories.deletedAt),
						storyAssistantOn()
					)
				)
		: [];
	if (!story || (ctx.scope?.storyOnly && storyId !== ctx.storyId)) {
		return 'No story with that id.';
	}
	const listed = await listOwnNotes(ctx.db, storyId, stagingAuthor(ctx));
	return JSON.stringify({
		notes: listed.notes,
		// Suggested edits that belong to no note.
		otherEdits: listed.edits,
		...(listed.truncated ? { truncated: 'Only the newest are listed.' } : {})
	});
}

// One of the caller's own notes, by the id of the note or of one of its own
// edits. The id is checked like any target an app names (reachableStory), and
// the note must be the caller's: anything else is the same miss.
async function getReviewNote(ctx: ToolContext, noteId: string): Promise<string> {
	const storyId =
		(await reachableStory(ctx, reviewThreads, noteId)) ??
		(await reachableStory(ctx, reviewSuggestions, noteId));
	// An app can ask many times a minute, so what one call may cost is bounded.
	const view = storyId
		? await getOwnNote(
				ctx.db,
				storyId,
				stagingAuthor(ctx),
				noteId,
				ctx.external ? { diffBudget: APP_DIFF_BUDGET } : undefined
			)
		: null;
	if (!storyId || !view) return NO_REVIEW_NOTE;
	const pending = view.edits.some((edit) => edit.status === 'pending');
	const link =
		view.note && pending ? passLink(ctx, storyId, view.note.sceneId, view.note.id) : null;
	return JSON.stringify({
		storyId,
		...(view.note ? { note: view.note } : {}),
		edits: view.edits,
		// Where the writer goes through the pending edits one at a time.
		...(link ? { workThroughLink: link } : {})
	});
}

// The scoped reply: posts into the thread fixed by the calling surface, as
// the Assistant. No thread id crosses the model boundary. An outside app
// names the thread instead (see reachableStory). It may speak only in a
// thread of its own (a note it opened, or the discussion under its own edit),
// and may not answer itself: it replies once, then waits for someone else.
// The Assistant's background answer replies once per run: addComment refuses
// a second answer to the same writer comment.
async function replyInThread(
	ctx: ToolContext,
	comment: string,
	threadArgument: string
): Promise<ToolOutcome> {
	let threadId = ctx.scope?.threadId;
	let storyId = ctx.storyId;
	if (ctx.external) {
		const reached = await reachableStory(ctx, reviewThreads, threadArgument);
		if (!reached || !(await isOwnThread(ctx.db, threadArgument, stagingAuthor(ctx)))) {
			return { result: 'No thread with that id.', staged: false };
		}
		threadId = threadArgument;
		storyId = reached;
	}
	if (!threadId) return { result: 'There is no thread under discussion.', staged: false };
	// The scoped review tools are only offered with a story in focus; the
	// universe surface never reaches here.
	if (!storyId) return { result: 'There is no thread under discussion.', staged: false };
	if (!comment.trim()) return { result: 'Provide the reply text.', staged: false };
	const result = await addComment(ctx.db, {
		storyId,
		threadId,
		author: stagingAuthor(ctx),
		body: comment,
		waitsItsTurn: Boolean(ctx.external),
		...(!ctx.external && ctx.scope?.answersCommentId
			? { answersCommentId: ctx.scope.answersCommentId }
			: {})
	});
	if (!result.ok) return { result: result.reason, staged: false };
	return { result: 'Your reply was posted to the thread.', staged: true, note: true };
}

// The scoped revision: amends the Assistant's own pending suggestion fixed by
// the calling surface (or the one an outside app names, see reachableStory).
// updateAssistantSuggestion enforces authorship and the pending status. An
// app revises only after the writer has answered in the edit's discussion,
// and is told the same for a suggestion that is not its own pending one as
// for one that does not exist.
async function updateSuggestion(
	ctx: ToolContext,
	replacement: string,
	suggestionArgument: string
): Promise<ToolOutcome> {
	let suggestionId = ctx.scope?.suggestionId;
	let storyId = ctx.storyId;
	if (ctx.external) {
		const reached = await reachableStory(ctx, reviewSuggestions, suggestionArgument);
		if (!reached) return { result: 'No suggestion with that id.', staged: false };
		suggestionId = suggestionArgument;
		storyId = reached;
	}
	if (!suggestionId || !storyId) {
		return { result: 'There is no suggestion under discussion.', staged: false };
	}
	const result = await updateAssistantSuggestion(ctx.db, {
		storyId,
		suggestionId,
		replacement,
		author: ctx.external ? stagingAuthor(ctx) : undefined,
		afterWriter: Boolean(ctx.external),
		// The Assistant's answer revises once per writer comment it answers.
		...(!ctx.external && ctx.scope?.answersCommentId
			? { forCommentId: ctx.scope.answersCommentId }
			: {})
	});
	if (!result.ok) {
		return {
			result: ctx.external && result.notFound ? 'No suggestion with that id.' : result.reason,
			staged: false
		};
	}
	return {
		result: 'Your suggestion now proposes the revised text; the author still decides on it.',
		staged: true
	};
}

async function leaveComment(
	ctx: ToolContext,
	input: { sceneId: string; comment: string; quote?: string }
): Promise<ToolOutcome> {
	if (!input.comment.trim()) return { result: 'Provide the comment text.', staged: false };
	const scene = await loadScene(ctx, input.sceneId);
	if (!scene) return { result: 'No scene with that id in this story.', staged: false };
	const full = await overCeiling(ctx, scene.id);
	if (full) return { result: full, staged: false };
	// An anchor the same tolerant locate finds; a quote that matches nothing (or
	// several places) still leaves a whole-scene comment rather than failing.
	let anchor: { start: number; end: number } | null = null;
	if (input.quote) {
		const found = locateQuote(scene.bodyMd, input.quote);
		if (found.ok) anchor = { start: found.start, end: found.end };
	}
	const result = await createThread(ctx.db, {
		// The loaded scene's own story (see suggestEdit), not ctx.storyId.
		storyId: scene.storyId,
		sceneId: input.sceneId,
		anchor,
		author: stagingAuthor(ctx),
		body: input.comment
	});
	if (!result.ok) return { result: result.reason, staged: false };
	return {
		// An app needs the id to reply in the thread later; the Assistant's
		// thread is fixed by the page it is asked from.
		result: ctx.external
			? `Staged a review comment for the author (thread id ${result.threadId}).`
			: 'Staged a review comment for the author.',
		staged: true,
		note: true
	};
}

// The longest original echoed back in a report on edits that did not land.
const REPORT_QUOTE = 80;

// A pattern note and the edits that fix its instances, staged together and
// linked, so the writer can work through them in order (the guided pass). The
// note stages even when some edits do not locate; those are reported back so
// the model can retry them. A retry with the same comment adds to the open
// note rather than opening a second one.
// The most edits one leave_pattern_note call may carry.
const MAX_PATTERN_EDITS = 40;

async function leavePatternNote(
	ctx: ToolContext,
	input: {
		sceneId: string;
		comment: string;
		edits: { original: string; replacement: string; reason: string }[];
		kept: { quote: string; reason: string }[];
	}
): Promise<ToolOutcome> {
	// A turn confined to one note, a stretch of a scene or a number of edits
	// offers suggest_edit only; this tool would step around those limits.
	if (ctx.scope?.patternThreadId || ctx.scope?.editWindow || ctx.scope?.maxEdits !== undefined) {
		return { result: 'Use suggest_edit for this task.', staged: false };
	}
	let comment = input.comment.trim();
	if (!comment) return { result: 'Provide the note text.', staged: false };
	// An app's note is marked a pattern note by its label: the re-read after an
	// accept and the retry below both go by it. The Assistant's label may be in
	// the story's language, so its notes are left as written.
	const label = ctx.external && !isPatternNote(comment) ? 'Pattern note: ' : '';
	comment = label + comment;
	if (!input.edits.length) {
		return {
			result: 'Give at least one edit. For an observation with no line edits, use leave_comment.',
			staged: false
		};
	}
	const scene = await loadScene(ctx, input.sceneId);
	if (!scene) return { result: NO_SCENE, staged: false };
	const full = await overCeiling(ctx, scene.id);
	if (full) return { result: full, staged: false };

	// A retry extends the note it opened. A comment without the label (the
	// Assistant may write it in the story's language) extends only a note this
	// turn opened or one that already has pattern edits, so a plain comment is
	// never taken over.
	const noteKey = `${scene.id}\n${comment}`;
	const opened = openedNotes.get(ctx)?.get(noteKey);
	let threadId = await openAssistantNote(
		ctx.db,
		scene.id,
		comment,
		stagingAuthor(ctx),
		isPatternNote(comment) ? {} : opened ? { threadId: opened } : { linkedEdits: true }
	);
	let staged = 0;
	if (!threadId) {
		// The kept list is cut to what the note has room for, so a long one
		// cannot fail the whole call.
		const heading = '\n\nLeft as is on purpose:';
		const lines: string[] = [];
		let length = comment.length - label.length + heading.length;
		for (const entry of input.kept) {
			if (!entry.quote.trim()) continue;
			const line = `\n- "${entry.quote.trim()}": ${entry.reason.trim()}`;
			if (length + line.length > MAX_COMMENT_LENGTH) break;
			lines.push(line);
			length += line.length;
		}
		const body = lines.length ? `${comment}${heading}${lines.join('')}` : comment;
		const created = await createThread(ctx.db, {
			storyId: scene.storyId,
			sceneId: scene.id,
			anchor: null,
			author: stagingAuthor(ctx),
			body,
			added: label.length
		});
		if (!created.ok) return { result: created.reason, staged: false };
		threadId = created.threadId;
		staged += 1;
		const notes = openedNotes.get(ctx) ?? new Map<string, string>();
		notes.set(noteKey, threadId);
		openedNotes.set(ctx, notes);
	}

	const missed: string[] = [];
	let edits = 0;
	for (const edit of input.edits.slice(0, MAX_PATTERN_EDITS)) {
		const quote = edit.original.trim().slice(0, REPORT_QUOTE);
		if (!edit.original.trim()) {
			missed.push('- an edit with no original text: give the exact passage to replace');
			continue;
		}
		const found = locateQuote(scene.bodyMd, edit.original);
		if (!found.ok) {
			missed.push(
				`- "${quote}": ${found.reason === 'ambiguous' ? 'appears more than once; include more surrounding text' : 'not found in the scene'}`
			);
			continue;
		}
		const stop = await overCeiling(ctx, scene.id);
		if (stop) {
			missed.push(`- "${quote}": ${stop}`);
			continue;
		}
		const result = await createSuggestion(ctx.db, {
			storyId: scene.storyId,
			sceneId: scene.id,
			author: stagingAuthor(ctx),
			range: { start: found.start, end: found.end },
			original: scene.bodyMd.slice(found.start, found.end),
			replacement: edit.replacement,
			reason: edit.reason,
			patternThreadId: threadId
		});
		// The scene went to the trash while the note was being staged: an app's
		// call stages none of it.
		if (!result.ok && result.gone && ctx.external) throw new ToolAbort(NO_SCENE);
		if (result.ok) edits += 1;
		else missed.push(`- "${quote}": ${result.reason}`);
	}
	if (input.edits.length > MAX_PATTERN_EDITS) {
		missed.push(
			`- ${input.edits.length - MAX_PATTERN_EDITS} more: only the first ${MAX_PATTERN_EDITS} edits of a call are read`
		);
	}
	staged += edits;
	const lines = [
		`Staged the pattern note with ${edits} linked edit${edits === 1 ? '' : 's'}. The author decides on each; nothing has changed yet.`
	];
	const link = edits ? passLink(ctx, scene.storyId, scene.id, threadId) : null;
	if (ctx.external) lines.push(`Note id ${threadId}.`);
	if (link) {
		lines.push(
			`Give the writer this link; it opens the note in Codex and takes them through the edits one at a time: ${link}`
		);
	}
	if (missed.length) {
		lines.push(
			'These edits were not staged:',
			...missed,
			'To retry them, call leave_pattern_note again with the same sceneId and comment and only those edits, corrected.'
		);
	}
	return { result: lines.join('\n'), staged: staged > 0, note: staged > 0, noteCount: staged };
}
