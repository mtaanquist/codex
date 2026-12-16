// What every tool handler shares: the call's context and outcome, ownership
// checks, the scene loader and the argument readers.
import { and, eq, isNull } from 'drizzle-orm';
import type { Database } from '../../auth.ts';
import { scenes, stories } from '../../db/schema.ts';
import { ownedUniverseRow, storyAssistantOn, storyIsLive } from '../../universe-scope.ts';
import { clientNotesWaiting, type ClientAuthor, type MachineAuthor } from '../../review.ts';
import { isUuid } from '#lib/slug';
import { type ImagePart, type SplitProposal } from '../providers/types.ts';
import { type AssetObjectStore } from '../../assets.ts';
import type { EmbedDeps } from '../embeddings/embed.ts';
import type { SpendMeter } from '../spend.ts';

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
export const stagedEdits = new WeakMap<ToolContext, number>();
// Pattern notes opened so far per turn, by scene and comment, so a retry in
// the same turn extends one even before any edit is linked to it.
export const openedNotes = new WeakMap<ToolContext, Map<string, string>>();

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
export function stagingAuthor(ctx: ToolContext): MachineAuthor {
	return ctx.external ? { client: ctx.external.client } : { assistant: true };
}

// The refusal for an app that already has its fill of notes waiting on a
// scene, or null when it may stage another. The Assistant has no such ceiling:
// its runs are bounded by the writer's own tool budget.
export const NO_SCENE = 'No scene with that id in this story.';

export async function overCeiling(ctx: ToolContext, sceneId: string): Promise<string | null> {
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
export const MAX_APPEARANCES = 20;

export function sceneBodyCap(ctx: ToolContext): number {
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

// Thrown by a handler to end the call with an answer and stage nothing: on
// the MCP surface the call is one transaction, so what it staged so far is
// undone.
export class ToolAbort extends Error {
	answer: string;
	constructor(answer: string) {
		super(answer);
		this.answer = answer;
	}
}

export function asString(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

export function asList(value: unknown): Record<string, unknown>[] {
	if (!Array.isArray(value)) return [];
	return value.filter(
		(entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object'
	);
}

// An owner-scoped scene fetch shared by the read and write handlers. Scoped to
// the universe (any owned scene in it, not just the focus story), and it
// selects the scene's own owning storyId so the write tools attribute a staged
// change to the right story even when the pass was launched from another.
export async function loadScene(ctx: ToolContext, sceneId: string) {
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
