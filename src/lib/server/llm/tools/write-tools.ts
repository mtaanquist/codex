// The write tools: each stages a suggestion, comment, note or draft for the
// writer to accept, and never changes the writer's text itself.
import { and, eq, isNull } from 'drizzle-orm';
import { reviewSuggestions, reviewThreads, scenes, stories } from '../../db/schema.ts';
import { isPatternNote } from '../../../review-shape.ts';
import { storyAssistantOn } from '../../universe-scope.ts';
import {
	addComment,
	acceptedPatternEdit,
	placeAcceptedEdit,
	createSuggestion,
	createThread,
	FOLLOW_UP_EXISTS,
	FOLLOW_UP_NEIGHBOURS,
	followUpExists,
	getOthersNote,
	getOwnNote,
	isOwnNote,
	isOwnThread,
	listOthersNotes,
	listOwnNotes,
	listSuggestions,
	MAX_COMMENT_LENGTH,
	openAssistantNote,
	updateAssistantSuggestion
} from '../../review.ts';
import { toLf } from '#lib/line-endings';
import {
	PROPOSAL_KIND_LABEL,
	stageEntityProposal,
	stageSplitProposal,
	stageSummaryProposal
} from '../../proposals.ts';
import { stageEntityChange } from '../../entity-suggestions.ts';
import { loadEntityCard } from './read-tools.ts';
import { stageAppDraft } from '../../app-drafts.ts';
import { APP_DIFF_BUDGET } from '../../mcp/constants.ts';
import { isUuid } from '#lib/slug';
import { paragraphWindow } from '#lib/paragraphs';
import { locateSplitBefore } from '#lib/scene-split-locate';
import { locateQuote } from '#lib/quote-locate';
import {
	stagedEdits,
	openedNotes,
	type ToolContext,
	stagingAuthor,
	NO_SCENE,
	overCeiling,
	type ToolOutcome,
	ToolAbort,
	loadScene
} from './context.ts';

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

export async function suggestEdit(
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

// The pending edit a thread answer's new edit at this range would overlap, in the scene
// as it reads now: the one discussed, another of the note's, or one staged earlier for an
// open question. Two pending edits on the same words would undo each other. Only thread
// answers (answersCommentId) are held to this.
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
export async function proposeSceneSplit(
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
export async function suggestEntity(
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

export async function suggestEntityChange(
	ctx: ToolContext,
	entityId: string,
	change: { field: string; label: string; original: string; value: string; seenIn: string }
): Promise<ToolOutcome> {
	const card = await loadEntityCard(ctx, entityId);
	if (!card) return { result: 'No entity with that id.', staged: false };
	const staged = await stageEntityChange(ctx.db, {
		ownerId: ctx.userId,
		kind: card.kind,
		entityId: card.id,
		...change,
		author: stagingAuthor(ctx)
	});
	if (!staged.ok) {
		// As in suggestEntity, that it waits or was turned down is the writer's to know.
		const result =
			ctx.external && staged.repeat ? 'That change cannot be suggested.' : staged.reason;
		return { result, staged: false };
	}
	const result = `Suggested the change to "${staged.name}" to the writer. The entry stays as it is until they accept it here: ${suggestionsLink(ctx)}`;
	if (ctx.external) return { result, staged: true };
	return { result, staged: true, surface: { type: 'suggested', href: suggestionsLink(ctx) } };
}

export async function suggestSceneSummary(
	ctx: ToolContext,
	sceneId: string,
	summary: string,
	version: string
): Promise<ToolOutcome> {
	const scene = await loadScene(ctx, sceneId);
	if (!scene) return { result: NO_SCENE, staged: false };
	const staged = await stageSummaryProposal(ctx.db, {
		ownerId: ctx.userId,
		sceneId: scene.id,
		summary,
		version,
		author: stagingAuthor(ctx)
	});
	if (!staged.ok) {
		// As in suggestEntityChange, what the writer decided is theirs to know.
		const result =
			ctx.external && staged.turnedDown ? 'That summary cannot be suggested.' : staged.reason;
		return { result, staged: false };
	}
	const result = `Suggested the summary to the writer. The scene keeps its current one until they accept it here: ${suggestionsLink(ctx)}`;
	if (ctx.external) return { result, staged: true };
	return { result, staged: true, surface: { type: 'suggested', href: suggestionsLink(ctx) } };
}

// A draft an app wrote for a scene (see stageAppDraft). Only on the MCP
// surface: in the app the writer asks for a draft with /draft and sees its
// cost first, and the model does not start one unasked.
export async function stageSceneDraft(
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

// Where a listing of notes ends, in characters, so it fits an outside app's length limit.
const LISTING_CHARS = 130_000;

// The caller's own notes on one story of the universe (see listOwnNotes).
export async function listReviewNotes(
	ctx: ToolContext,
	storyId: string,
	opts: { everyone?: boolean; sceneId?: string } = {}
): Promise<string> {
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
	// A review reply lands where guests read it, so it is not handed the others' notes.
	const everyone = opts.everyone && !ctx.scope?.storyOnly;
	if (everyone && opts.sceneId && (await loadScene(ctx, opts.sceneId))?.storyId !== storyId) {
		return 'No scene with that id in this story.';
	}
	const others = everyone
		? await listOthersNotes(ctx.db, storyId, stagingAuthor(ctx), { sceneId: opts.sceneId })
		: null;
	const own = {
		notes: listed.notes,
		// Suggested edits that belong to no note.
		otherEdits: listed.edits,
		...(listed.truncated ? { truncated: 'Only the newest are listed.' } : {})
	};
	if (others) {
		// The caller's own come first; the others' that no longer fit an outside app's length
		// limit are left out, from the end of the longer list, where the older ones are.
		let room = LISTING_CHARS - JSON.stringify(own).length;
		for (const row of [...others.notes, ...others.edits]) room -= JSON.stringify(row).length + 1;
		while (room < 0 && others.notes.length + others.edits.length > 0) {
			const longer = others.notes.length >= others.edits.length ? others.notes : others.edits;
			room += JSON.stringify(longer.pop()).length + 1;
			others.truncated = true;
		}
	}
	return JSON.stringify({
		...own,
		...(others && {
			others: {
				notes: others.notes,
				edits: others.edits,
				...(others.truncated
					? {
							truncated: opts.sceneId
								? 'Only some are listed.'
								: 'Only some are listed. Pass a sceneId to see the ones on one scene.'
						}
					: {})
			}
		})
	});
}

// One of the caller's own notes, by the id of the note or of one of its own
// edits, or someone else's to read only. The id is checked like any target an
// app names (reachableStory).
export async function getReviewNote(ctx: ToolContext, noteId: string): Promise<string> {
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
	if (storyId && !view && !ctx.scope?.storyOnly) {
		const others = await getOthersNote(ctx.db, storyId, stagingAuthor(ctx), noteId);
		if (others) return JSON.stringify({ storyId, yours: false, ...others });
	}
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
export async function replyInThread(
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
export async function updateSuggestion(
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

export async function leaveComment(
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
		original: anchor ? scene.bodyMd.slice(anchor.start, anchor.end) : undefined,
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

export async function leavePatternNote(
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
