import { and, asc, eq, inArray, sql, type AnyColumn } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { reviewComments, reviewSuggestions, reviewThreads, scenes, stories } from './db/schema.ts';
import { storyIsLive } from './universe-scope.ts';
import { clearedSuggestions } from '../review-clear.ts';
import { MAX_COMMENT_LENGTH } from '../review-shape.ts';
import { type ReviewViewer, ownsComment } from './review-threads.ts';
export {
	reviewerCookie,
	createReviewInvitation,
	listReviewInvitations,
	revokeReviewInvitation,
	invitationByToken,
	ensureReviewer,
	issueReviewerToken,
	readReviewerToken,
	reviewerAccess
} from './review-invitations.ts';

export {
	type ClientAuthor,
	type MachineAuthor,
	openAssistantNote,
	createThread,
	ensureSuggestionThread,
	addComment,
	setThreadResolved,
	type ReviewViewer,
	listThreads
} from './review-threads.ts';

export {
	suggestionStamp,
	SUGGESTION_CHANGED,
	NOT_CHECKED,
	clientNotesWaiting,
	FOLLOW_UP_EXISTS,
	FOLLOWED_EDIT_UNDONE,
	proposal,
	withdrawnFollowUp,
	createSuggestion,
	listSuggestions,
	acceptedPatternEdit,
	placeAcceptedEdit,
	FOLLOW_UP_NEIGHBOURS,
	isOwnNote,
	isOwnThread,
	followUpExists,
	getOthersNote,
	listOthersNotes,
	listOwnNotes,
	getOwnNote,
	updateAssistantSuggestion,
	decideSuggestion,
	SCENE_IN_TRASH,
	PASSAGE_CHANGED_SINCE_ACCEPT,
	REOPEN_OVERLAPS,
	ACCEPTED_BEFORE_REOPEN,
	FOLLOWED_EDIT_NOT_ACCEPTED,
	reviseAcceptedSuggestion,
	reopenRejectedSuggestion,
	BULK_DECISION_MAX,
	decideSuggestions,
	deleteSuggestion
} from './review-suggestions.ts';

// Guest review: invitations, guest identity, threaded comments, and
// suggested edits. An author invites someone to one story by magic link; the
// guest reads the manuscript, leaves comments anchored to text ranges, and
// proposes edits, and the author replies, resolves, and decides. Only the
// link token's hash is stored, and revoking an invitation cuts access while
// keeping the threads.

// The body caps are checked here, in the functions every caller goes through
// (author actions, guest actions, assistant tools), not per route. The comment
// cap is shared with the reply box.
export { MAX_COMMENT_LENGTH };

// Retracts a comment the viewer authored. A reply is removed on its own; the
// thread's opening comment can only be removed when no one else has joined the
// thread (so a retraction never takes someone else's reply with it), and then
// the whole thread goes. The Assistant's comments are not retractable here.
// Scoped to the given story, in a live universe.
export async function deleteComment(
	db: Database,
	actor: ReviewViewer,
	storyId: string,
	commentId: string
): Promise<{ ok: true } | { ok: false; reason: string }> {
	const [found] = await db
		.select({ comment: reviewComments })
		.from(reviewComments)
		.innerJoin(reviewThreads, eq(reviewComments.threadId, reviewThreads.id))
		.innerJoin(stories, eq(reviewThreads.storyId, stories.id))
		.where(
			and(eq(reviewComments.id, commentId), eq(reviewThreads.storyId, storyId), storyIsLive())
		);
	const target = found?.comment;
	if (!target) return { ok: false, reason: 'That comment does not exist.' };
	if (!ownsComment(target, actor)) {
		return { ok: false, reason: 'You can only delete your own comments.' };
	}
	// Checked and deleted under the thread's row lock (addComment takes the
	// same lock), so a reply cannot land between the "everyone here is me"
	// check and the delete and vanish with the thread.
	return await db.transaction(async (tx) => {
		await tx
			.select({ id: reviewThreads.id })
			.from(reviewThreads)
			.where(eq(reviewThreads.id, target.threadId))
			.for('update');
		const all = await tx
			.select()
			.from(reviewComments)
			.where(eq(reviewComments.threadId, target.threadId))
			.orderBy(asc(reviewComments.createdAt));
		const isRoot = all[0]?.id === commentId;
		if (!isRoot) {
			await tx.delete(reviewComments).where(eq(reviewComments.id, commentId));
			return { ok: true };
		}
		if (!all.every((comment) => ownsComment(comment, actor))) {
			return { ok: false, reason: 'Others have replied; resolve the thread instead.' };
		}
		await tx.delete(reviewComments).where(eq(reviewComments.threadId, target.threadId));
		await tx.delete(reviewThreads).where(eq(reviewThreads.id, target.threadId));
		return { ok: true };
	});
}

export type ClearScope = 'finished' | 'all';

// What a page load counts as seen for "Clear review notes": notes stamped before now on
// the database clock (to the microsecond, compared in SQL), moved back to the start of
// the oldest open transaction so a note not yet committed counts as unseen.
export async function reviewSeenCutoff(db: Database): Promise<string> {
	const { rows } = await db.execute<{ at: string }>(
		sql`select to_char(
			least(
				now(),
				(select min(xact_start) from pg_stat_activity
					where datname = current_database() and pid <> pg_backend_pid())
			) at time zone 'UTC',
			'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
		) as at`
	);
	return rows[0].at;
}

// Clears the story's review notes: 'finished' takes resolved threads and decided
// suggestions with their discussions, 'all' takes everything. Notes on deleted scenes
// stay with them. Only what the writer could have seen goes: anything created after
// `seenBefore`, or with a reply since, is kept (see reviewSeenCutoff). Suggestions are
// locked before threads, each in id order (as an undo does): a first reply creates its
// thread behind the suggestion lock, so none appears unseen, and no reply lands in a
// thread being deleted.
export async function clearReviews(
	db: Database,
	storyId: string,
	scope: ClearScope,
	seenBefore: string
): Promise<void> {
	const after = (column: AnyColumn) => sql<boolean>`${column} > ${seenBefore}::timestamptz`;
	await db.transaction(async (tx) => {
		const liveScene = sql`(select ${scenes.id} from ${scenes} where ${scenes.storyId} = ${storyId} and ${scenes.deletedAt} is null)`;
		const suggestions = await tx
			.select({
				id: reviewSuggestions.id,
				status: reviewSuggestions.status,
				followsId: reviewSuggestions.followsSuggestionId,
				fresh: after(reviewSuggestions.createdAt)
			})
			.from(reviewSuggestions)
			.where(
				and(eq(reviewSuggestions.storyId, storyId), inArray(reviewSuggestions.sceneId, liveScene))
			)
			.orderBy(asc(reviewSuggestions.id))
			.for('update');
		const threads = await tx
			.select({
				id: reviewThreads.id,
				resolvedAt: reviewThreads.resolvedAt,
				suggestionId: reviewThreads.suggestionId,
				fresh: after(reviewThreads.createdAt)
			})
			.from(reviewThreads)
			.where(and(eq(reviewThreads.storyId, storyId), inArray(reviewThreads.sceneId, liveScene)))
			.orderBy(asc(reviewThreads.id))
			.for('update');
		// The thread locks hold back new replies, so this read is final.
		const replied =
			threads.length === 0
				? []
				: await tx
						.selectDistinct({ threadId: reviewComments.threadId })
						.from(reviewComments)
						.where(
							and(
								inArray(
									reviewComments.threadId,
									threads.map((thread) => thread.id)
								),
								after(reviewComments.createdAt)
							)
						);
		const newSince = new Set(replied.map((row) => row.threadId));
		for (const thread of threads) {
			if (thread.fresh) newSince.add(thread.id);
		}
		const discussed = new Map(
			threads
				.filter((thread) => thread.suggestionId)
				.map((thread) => [thread.suggestionId!, thread.id])
		);
		// An edit's discussion thread sits on the edit's own scene (also a pass
		// edit's), so it was locked above with the edit.
		const going = clearedSuggestions(
			suggestions,
			(suggestion) =>
				(scope === 'all' || suggestion.status !== 'pending') &&
				!suggestion.fresh &&
				!newSince.has(discussed.get(suggestion.id) ?? '')
		);
		const goingSuggestions = [...going];
		const goingThreads = threads
			.filter((thread) =>
				thread.suggestionId
					? going.has(thread.suggestionId)
					: (scope === 'all' || thread.resolvedAt !== null) && !newSince.has(thread.id)
			)
			.map((thread) => thread.id);
		if (goingThreads.length > 0) {
			await tx.delete(reviewComments).where(inArray(reviewComments.threadId, goingThreads));
			await tx.delete(reviewThreads).where(inArray(reviewThreads.id, goingThreads));
		}
		if (goingSuggestions.length > 0) {
			await tx.delete(reviewSuggestions).where(inArray(reviewSuggestions.id, goingSuggestions));
		}
	});
}
