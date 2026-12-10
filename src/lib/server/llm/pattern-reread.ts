import { storyLanguage } from '../language.ts';
import { storyAssistantPreferences } from '../assistant-preferences.ts';
import { and, asc, eq } from 'drizzle-orm';
import type { Database } from '../auth';
import { reviewComments, reviewSuggestions, reviewThreads } from '../db/schema';
import {
	acceptedPatternEdit,
	FOLLOW_UP_NEIGHBOURS,
	followUpExists,
	placeAcceptedEdit,
	suggestionStamp
} from '../review';
import { paragraphWindow } from '#lib/paragraphs';
import { isPatternNote } from '#lib/review-shape';
import { assembleReviewReplyContext, buildSystemMessage } from './context/assemble';
import { buildRereadMessage } from './prompts/review';
import { resolveLlmConfig } from './config';
import { completeDetailed, type GatewayDeps } from './gateway';
import type { ChatMessage } from './providers/types';

// The re-read after the writer accepts one fix from a pattern note during the
// guided pass: the Assistant reads the changed paragraph and one either side,
// and stages at most one follow-up edit there, linked to the same note and to
// the accepted edit, so the pass adds it at the end of its queue. Only
// suggest_edit is offered, held to that stretch of the scene.

// One edit and an answer; a little room for a retry of an edit that misquoted.
// The gateway never goes below the account's own budget, so maxEdits in the
// scope is what holds the re-read to one follow-up.
const REREAD_TOOL_BUDGET = 3;

// Accepted edits already re-read by this process, with the accept and the
// wording read. The client asks once per accept (and once per new wording,
// when the writer rewords an accepted edit); this stops a repeat (a double
// fire, a retry) from paying for the same re-read again and stacking
// follow-ups. An accept after an undo and a reopen records a new revision, so
// it is re-read afresh. Bounded, oldest first out.
const reread = new Set<string>();
const REREAD_MEMORY = 5000;

// ids are the follow-up edits this re-read staged, so the pass can say one was
// added.
export type RereadResult =
	{ staged: number; ids: string[] } | { skipped: 'gone' | 'not-found' | 'done' };

export async function rereadPatternEdit(
	db: Database,
	input: { userId: string; suggestionId: string; signal?: AbortSignal },
	deps: GatewayDeps = {}
): Promise<RereadResult> {
	const edit = await acceptedPatternEdit(db, input.userId, input.suggestionId);
	if (!edit) return { skipped: 'gone' };
	// An edit the writer asked for in a thread is theirs already: no follow-up
	// is looked for (its note may not be a pattern note at all).
	if (edit.askedFor) return { skipped: 'done' };
	// A follow-up is staged through suggest_edit; without tools there is none.
	const { config } = await resolveLlmConfig(db, input.userId, edit.storyId);
	if (config.supportsTools === false) return { skipped: 'done' };
	// One follow-up per accepted edit: after a reword, a re-read is only worth
	// asking for when the first one staged none. One an undo withdrew does not
	// count (see withdrawnFollowUp).
	if (await followUpExists(db, input.suggestionId, { assistant: true })) {
		return { skipped: 'done' };
	}
	const key = `${input.suggestionId}:${edit.appliedRevisionId}:${suggestionStamp(edit.replacement)}`;
	if (reread.has(key)) return { skipped: 'done' };
	reread.add(key);
	if (reread.size > REREAD_MEMORY) reread.delete(reread.values().next().value!);
	// Not found, or the scene changed too much since to look for it: either way
	// there is nothing to re-read.
	const spot = placeAcceptedEdit(edit);
	if (!spot) return { skipped: 'not-found' };
	// The note is the thread's opening comment, left by the Assistant or by an
	// app the writer connected. Either way the follow-up is the Assistant's own.
	const [note] = await db
		.select({
			body: reviewComments.bodyMd,
			resolvedAt: reviewThreads.resolvedAt,
			assistant: reviewComments.assistant,
			clientHost: reviewComments.clientHost
		})
		.from(reviewComments)
		.innerJoin(reviewThreads, eq(reviewComments.threadId, reviewThreads.id))
		.where(eq(reviewComments.threadId, edit.patternThreadId))
		.orderBy(asc(reviewComments.createdAt))
		.limit(1);
	if (!note || !(note.assistant || note.clientHost !== null)) return { skipped: 'gone' };
	// A resolved note takes no more edits, so there is nothing to ask for.
	if (note.resolvedAt) return { skipped: 'done' };
	// An app may link an edit to any note of its own; only a pattern note has
	// other instances a follow-up could fix. An app's leave_pattern_note always
	// writes the label, so its pattern notes pass. The Assistant links edits only to
	// its pattern notes (a thread answer's are asked for, see above), whose
	// label may be in the story's language, so its notes are not checked.
	if (note.clientHost !== null && !isPatternNote(note.body)) return { skipped: 'done' };

	const window = paragraphWindow(edit.bodyMd, spot.start, spot.end, FOLLOW_UP_NEIGHBOURS);
	const task: ChatMessage = {
		role: 'user',
		content: buildRereadMessage({
			sceneId: edit.sceneId,
			sceneTitle: edit.sceneTitle,
			passage: edit.bodyMd.slice(window.start, window.end),
			changed: edit.replacement,
			note: note.body,
			language: await storyLanguage(db, edit.storyId, input.userId),
			preferences: await storyAssistantPreferences(db, edit.storyId, input.userId)
		})
	};
	// The slim review-reply frame: the style notes the pattern was judged
	// against and the entities the passage may name.
	const context = await assembleReviewReplyContext(db, {
		userId: input.userId,
		storyId: edit.storyId
	});
	const pendingHere = async () =>
		(
			await db
				.select({ id: reviewSuggestions.id })
				.from(reviewSuggestions)
				.where(
					and(
						eq(reviewSuggestions.patternThreadId, edit.patternThreadId),
						eq(reviewSuggestions.sceneId, edit.sceneId),
						eq(reviewSuggestions.status, 'pending')
					)
				)
		).map((row) => row.id);
	const before = new Set(await pendingHere());
	// A re-read that fails can be asked for again.
	const result = await completeDetailed(
		db,
		{
			userId: input.userId,
			storyId: edit.storyId,
			role: 'reviewer',
			enableTools: true,
			toolNames: ['suggest_edit'],
			toolBudget: REREAD_TOOL_BUDGET,
			toolScope: {
				patternThreadId: edit.patternThreadId,
				followsSuggestionId: input.suggestionId,
				editWindow: { sceneId: edit.sceneId, ...window },
				maxEdits: 1,
				storyOnly: true
			},
			messages: context ? [buildSystemMessage(context), task] : [task],
			signal: input.signal
		},
		deps
	).catch((err: unknown) => {
		reread.delete(key);
		throw err;
	});
	if (!result.notes) return { staged: 0, ids: [] };
	const ids = (await pendingHere()).filter((id) => !before.has(id));
	return { staged: result.notes, ids };
}
