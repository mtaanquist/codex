// The notes the Assistant already left on a scene, which a new pass is shown
// so it neither repeats nor contradicts them.
import { and, asc, desc, eq, isNotNull, isNull, not, sql } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { listOthersNotes, proposal, withdrawnFollowUp } from '../review.ts';
import { reviewComments, reviewSuggestions, reviewThreads, revisions } from '../db/schema.ts';
import { type PriorNote } from './prompts/review.ts';
import { REQUEST_TOOL_BUDGET_CEILING } from './gateway.ts';
import { DEFAULT_REVIEW_AREA_BUDGET } from './config.ts';

// The Assistant's pending notes on a scene, for reporting how many a run added.
export async function countAssistantNotes(db: Database, sceneId: string): Promise<number> {
	const [suggestions] = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(reviewSuggestions)
		.where(
			and(
				eq(reviewSuggestions.sceneId, sceneId),
				eq(reviewSuggestions.assistant, true),
				eq(reviewSuggestions.status, 'pending')
			)
		);
	const [comments] = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(reviewComments)
		.innerJoin(reviewThreads, eq(reviewComments.threadId, reviewThreads.id))
		.where(and(eq(reviewThreads.sceneId, sceneId), eq(reviewComments.assistant, true)));
	return (suggestions?.n ?? 0) + (comments?.n ?? 0);
}

// The Assistant's notes on a scene, staged since a time, that the writer has
// rejected or resolved: its rejected suggestions (as proposed, not in any
// wording of the writer's, and not follow-ups an undo withdrew), and its standalone threads
// (opened by it, judged by their first comment) that are now resolved. Shown to
// a pass after a stopped one, so it does not raise again what the writer has
// just dismissed. At most TURNED_DOWN_CAP of each kind, the newest, so a scene
// with many dismissed notes cannot crowd the scene out of the request.
export const TURNED_DOWN_CAP = 40;

export async function turnedDownAssistantNotes(
	db: Database,
	sceneId: string,
	since: string
): Promise<PriorNote[]> {
	const first = db
		.selectDistinctOn([reviewComments.threadId], {
			body: reviewComments.bodyMd,
			assistant: reviewComments.assistant,
			openedAt: reviewThreads.createdAt
		})
		.from(reviewComments)
		.innerJoin(reviewThreads, eq(reviewComments.threadId, reviewThreads.id))
		.where(
			and(
				eq(reviewThreads.sceneId, sceneId),
				isNull(reviewThreads.suggestionId),
				isNotNull(reviewThreads.resolvedAt),
				sql`${reviewThreads.createdAt} >= ${since}::timestamptz`
			)
		)
		.orderBy(reviewComments.threadId, asc(reviewComments.createdAt))
		.as('first');
	const firsts = await db
		.select({ body: first.body })
		.from(first)
		.where(eq(first.assistant, true))
		.orderBy(desc(first.openedAt))
		.limit(TURNED_DOWN_CAP);
	const suggestions = await db
		.select({
			rangeStart: reviewSuggestions.rangeStart,
			rangeEnd: reviewSuggestions.rangeEnd,
			replacement: proposal(),
			baseBody: revisions.bodyMd
		})
		.from(reviewSuggestions)
		.innerJoin(revisions, eq(reviewSuggestions.baseRevisionId, revisions.id))
		.where(
			and(
				eq(reviewSuggestions.sceneId, sceneId),
				eq(reviewSuggestions.assistant, true),
				eq(reviewSuggestions.status, 'rejected'),
				not(withdrawnFollowUp()),
				sql`${reviewSuggestions.createdAt} >= ${since}::timestamptz`
			)
		)
		.orderBy(desc(reviewSuggestions.createdAt))
		.limit(TURNED_DOWN_CAP);
	return [
		...firsts.map((c) => ({ kind: 'comment' as const, body: c.body })),
		...suggestions.map((s) => ({
			kind: 'suggestion' as const,
			quote: s.baseBody.slice(s.rangeStart, s.rangeEnd),
			body: s.replacement
		}))
	];
}

// The Assistant's still-open notes on a scene, carried into the next review
// run so it does not stage the same observations twice: its comments on
// unresolved standalone threads, and its pending suggestions with the passage
// each was anchored to. With since, only those staged at or after it. Oldest
// first across both kinds, so a pass can keep the newest that fit (see
// newestNotesWithin).
export async function openAssistantNotes(
	db: Database,
	sceneId: string,
	since?: string
): Promise<PriorNote[]> {
	const after = (column: typeof reviewComments.createdAt | typeof reviewSuggestions.createdAt) =>
		since === undefined ? undefined : sql`${column} >= ${since}::timestamptz`;
	const comments = await db
		.select({ body: reviewComments.bodyMd, createdAt: reviewComments.createdAt })
		.from(reviewComments)
		.innerJoin(reviewThreads, eq(reviewComments.threadId, reviewThreads.id))
		.where(
			and(
				eq(reviewThreads.sceneId, sceneId),
				isNull(reviewThreads.resolvedAt),
				isNull(reviewThreads.suggestionId),
				eq(reviewComments.assistant, true),
				after(reviewComments.createdAt)
			)
		)
		.orderBy(asc(reviewComments.createdAt));
	const suggestions = await db
		.select({
			rangeStart: reviewSuggestions.rangeStart,
			rangeEnd: reviewSuggestions.rangeEnd,
			replacement: reviewSuggestions.replacement,
			baseBody: revisions.bodyMd,
			createdAt: reviewSuggestions.createdAt
		})
		.from(reviewSuggestions)
		.innerJoin(revisions, eq(reviewSuggestions.baseRevisionId, revisions.id))
		.where(
			and(
				eq(reviewSuggestions.sceneId, sceneId),
				eq(reviewSuggestions.assistant, true),
				eq(reviewSuggestions.status, 'pending'),
				after(reviewSuggestions.createdAt)
			)
		)
		.orderBy(asc(reviewSuggestions.createdAt));
	const notes: { note: PriorNote; at: number }[] = [
		...comments.map((c) => ({
			note: { kind: 'comment' as const, body: c.body },
			at: c.createdAt.getTime()
		})),
		...suggestions.map((s) => ({
			note: {
				kind: 'suggestion' as const,
				quote: s.baseBody.slice(s.rangeStart, s.rangeEnd),
				body: s.replacement
			},
			at: s.createdAt.getTime()
		}))
	];
	return notes.sort((a, b) => a.at - b.at).map((n) => n.note);
}

const AUTHOR = {
	writer: 'the writer',
	'guest reviewer': 'a guest reviewer',
	Assistant: 'the Assistant',
	app: 'an app'
};

// Everyone else's open notes on a scene, so a pass does not raise a point someone has
// already made. Oldest first.
export async function openOthersNotes(
	db: Database,
	storyId: string,
	sceneId: string
): Promise<PriorNote[]> {
	const { notes, edits } = await listOthersNotes(db, storyId, { assistant: true }, { sceneId });
	return [
		...notes
			.filter((note) => !note.resolved)
			.map((note) => ({
				kind: 'comment' as const,
				from: AUTHOR[note.from],
				quote: note.passage ?? undefined,
				body: note.lastReply
					? `${note.text} (last reply, from ${AUTHOR[note.lastReply.from]}: ${note.lastReply.text})`
					: note.text,
				at: note.createdAt.getTime()
			})),
		...edits
			.filter((edit) => edit.status === 'pending')
			.map((edit) => ({
				kind: 'suggestion' as const,
				from: AUTHOR[edit.from],
				quote: edit.original,
				body: edit.replacement,
				at: edit.createdAt.getTime()
			}))
	]
		.sort((a, b) => a.at - b.at)
		.map(({ kind, from, quote, body }) => ({ kind, from, quote, body }));
}

// The most a pass may spend listing its carried notes: a share of the model's
// whole window, so they are trimmed only where they would crowd it. An unknown
// window has no context guard, so it gets a fixed budget, sized so a full
// review's first two passes (min(3 x A, 200) + A notes, with A the lookups per
// review area) still fit in the compact line: 12,000 tokens for the 256 notes
// at the default 64.
const PRIOR_NOTES_WINDOW_SHARE = 0.15;
const UNKNOWN_WINDOW_PRIOR_NOTES_TOKENS = 12_000;
const UNKNOWN_WINDOW_NOTES_AT_DEFAULT = 3 * DEFAULT_REVIEW_AREA_BUDGET + DEFAULT_REVIEW_AREA_BUDGET;

export function priorNotesBudget(
	contextWindow: number | undefined,
	perArea = DEFAULT_REVIEW_AREA_BUDGET
): number {
	if (contextWindow) return Math.floor(contextWindow * PRIOR_NOTES_WINDOW_SHARE);
	const notes = Math.min(3 * perArea, REQUEST_TOOL_BUDGET_CEILING) + perArea;
	return Math.ceil((UNKNOWN_WINDOW_PRIOR_NOTES_TOKENS / UNKNOWN_WINDOW_NOTES_AT_DEFAULT) * notes);
}
