import { hasNullCharacter } from '../../prose-limit.ts';
import { sql } from 'drizzle-orm';
import { advisoryLock } from '../../row-locks.ts';
import { STAGING_LOCK_TIMEOUT_MS, STAGING_TRANSACTION_TIMEOUT_MS } from '../../mcp/constants.ts';
import { GateBusyError, stagingGate, stagingKey } from '../../mcp/call-gate.ts';
import { type ProviderToolCall } from '../providers/types.ts';
import { PASSAGES_BUSY, PassageSearchBusy, PassageSearchRefused } from './passages.ts';
import { findTool } from './registry.ts';
import { type ToolContext, type ToolOutcome, ToolAbort, asString, asList } from './context.ts';
import {
	suggestEdit,
	proposeSceneSplit,
	suggestEntity,
	suggestEntityChange,
	suggestSceneSummary,
	stageSceneDraft,
	listReviewNotes,
	getReviewNote,
	replyInThread,
	updateSuggestion,
	leaveComment,
	leavePatternNote
} from './write-tools.ts';
import {
	listUniverses,
	listStories,
	listScenes,
	getScene,
	getEntity,
	listEntities,
	getEntityImage,
	searchEntityImages,
	findAppearances,
	passageSearch,
	searchText
} from './read-tools.ts';
export {
	NO_STORY,
	GALLERY_DESCRIPTION_CLIP,
	MAX_TOOL_IMAGE_BYTES,
	NO_SERIES,
	NO_EARLIER_BOOKS
} from './read-tools.ts';

export {
	type ToolScope,
	type ToolContext,
	type ToolOutcome,
	ownedStoryUniverse,
	ownsUniverse
} from './context.ts';

// Executes one tool call in an owner-scoped universe context: reads reach every story in
// the universe, writes stage a suggestion or comment on the loaded scene's own story,
// never authored content (never a fixed ctx.storyId, undefined on the universe surface).
// Every handler is scoped to the context's universe and user, so an invented id reaches nothing.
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
		// One writer's staging calls run one at a time, waiting in memory (no connection held);
		// the advisory lock inside is the same rule kept by the database, taken first so it
		// orders nothing against the handlers' locks. Lock and transaction
		// timeouts make a stuck call give up and ask to try again (the pool survives the
		// session ending, see createPool).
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

// What a throw inside a handler becomes. A database error is never quoted:
// its message is the statement with its parameters.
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
		case 'list_entities':
			return {
				result: await listEntities(ctx, asString(args.kind), asString(args.storyId), args.offset),
				staged: false
			};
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
			return {
				result: await listReviewNotes(ctx, asString(args.storyId), {
					everyone: args.everyone === true,
					sceneId: asString(args.sceneId)
				}),
				staged: false
			};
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
		case 'suggest_entity_change':
			return await suggestEntityChange(ctx, asString(args.entityId), {
				field: asString(args.field),
				label: asString(args.label),
				original: asString(args.original),
				value: asString(args.value),
				seenIn: asString(args.seenIn)
			});
		case 'suggest_scene_summary':
			return await suggestSceneSummary(
				ctx,
				asString(args.sceneId),
				asString(args.summary),
				asString(args.version)
			);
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
