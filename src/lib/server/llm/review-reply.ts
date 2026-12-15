import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import {
	reviewComments,
	reviewSuggestions,
	reviewThreads,
	revisions,
	scenes,
	stories
} from '../db/schema.ts';
import {
	addComment,
	isOwnThread,
	listSuggestions,
	listThreads,
	MAX_COMMENT_LENGTH
} from '../review.ts';
import { storyIsLive } from '../universe-scope.ts';
import { createAnchorMapper, WRITER_DIFF_BUDGET } from '../../review-anchor.ts';
import { assembleReviewReplyContext, buildSystemMessage } from './context/assemble.ts';
import {
	buildReviewReplyMessage,
	editExcerpt,
	excerptAround,
	REPLY_MAX_EDITS,
	reviewReplyToolNames,
	stagedEditLines
} from './prompts/review-reply.ts';
import { complete, type GatewayDeps, type GatewayRequest } from './gateway.ts';
import { assistantLayout } from './config.ts';
import { jobSpendMeter } from './job-spend.ts';
import { SpendCapError } from './spend.ts';
import { storyLanguage } from '../language.ts';
import { storyAssistantPreferences } from '../assistant-preferences.ts';
import type { ChatMessage } from './providers/types.ts';

// A thread or edit the reply cannot be about. status is what the endpoint
// answers with; the worker drops the job.
export class ReviewReplyRefused extends Error {
	readonly status: 400 | 404;
	constructor(status: 400 | 404, message: string) {
		super(message);
		this.name = 'ReviewReplyRefused';
		this.status = status;
	}
}

// The checks a reply request must pass, without building the turn: the thread
// is this story's and the Assistant's (a note it opened, or the discussion
// under its own edit, also one of a pattern note), and its scene is not in
// the trash. Throws ReviewReplyRefused. The endpoint runs only this; the job
// runs it again through prepareReviewReply, against the thread as it is then.
export async function checkReviewReplyTarget(
	db: Database,
	input: { storyId: string; threadId: string }
): Promise<void> {
	const [thread] = await db
		.select({ sceneDeletedAt: scenes.deletedAt })
		.from(reviewThreads)
		.innerJoin(scenes, eq(scenes.id, reviewThreads.sceneId))
		.where(and(eq(reviewThreads.id, input.threadId), eq(reviewThreads.storyId, input.storyId)));
	if (!thread) throw new ReviewReplyRefused(404, 'That thread does not exist.');
	if (thread.sceneDeletedAt) throw new ReviewReplyRefused(404, 'That scene does not exist.');
	// The test reply_in_thread applies: a note the Assistant opened, or the
	// discussion under its own edit, where the writer's reply is the first
	// comment.
	if (!(await isOwnThread(db, input.threadId, { assistant: true }))) {
		throw new ReviewReplyRefused(400, 'The Assistant only replies in its own threads.');
	}
}

// How much of a pattern note's opening comment a reply about one of its
// edits reads: the reasoning, not a note an app padded out.
const NOTE_OPENING_MAX = 1000;

// The opening comment of the pattern note an edit belongs to: the note's
// reasoning, which the edit's own discussion does not repeat.
async function noteOpening(
	db: Database,
	noteId: string,
	assistantName: string
): Promise<{ author: string; body: string } | null> {
	const [opening] = await db
		.select({
			assistant: reviewComments.assistant,
			clientName: reviewComments.clientName,
			bodyMd: reviewComments.bodyMd
		})
		.from(reviewComments)
		.where(eq(reviewComments.threadId, noteId))
		.orderBy(asc(reviewComments.createdAt))
		.limit(1);
	if (!opening) return null;
	const body =
		opening.bodyMd.length > NOTE_OPENING_MAX
			? `${opening.bodyMd.slice(0, NOTE_OPENING_MAX)}...`
			: opening.bodyMd;
	return {
		author: opening.assistant ? assistantName : (opening.clientName ?? 'Author'),
		body
	};
}

// The gateway request for the Assistant's answer in a review thread of its
// own, for a story the caller has already checked the user owns. For the
// discussion under an edit of a pattern note, the turn also carries the note's
// opening comment, the edit's reason and what the writer decided. Throws
// ReviewReplyRefused for a thread that is missing or not the Assistant's.
// Guests read the reply and wrote part of the transcript, so the context stops
// at what the guest review page shows, and the reads at the story's scenes and
// whole entity entries (see assembleReviewReplyContext and reviewReplyToolNames).
export async function prepareReviewReply(
	db: Database,
	input: {
		userId: string;
		storyId: string;
		threadId: string;
		assistantName: string;
	}
): Promise<Omit<GatewayRequest, 'signal'>> {
	const { userId, storyId, threadId } = input;
	await checkReviewReplyTarget(db, input);
	// The full thread view carries the re-anchored range and display names. One
	// mapper covers the threads and the suggestion lookup below, so a scene
	// revision is diffed once rather than once per anchor.
	const anchors = createAnchorMapper(WRITER_DIFF_BUDGET);
	const threads = await listThreads(db, storyId, anchors, { userId });
	const thread = threads.find((t) => t.id === threadId);
	if (!thread) throw new ReviewReplyRefused(404, 'That thread does not exist.');

	// The edit under discussion: the thread's own suggestion. A pass edit is
	// shown whatever the writer decided, so the answer can say so; a
	// standalone one only while it is pending.
	let edit = null;
	if (thread.suggestionId) {
		[edit] = await listSuggestions(db, storyId, undefined, anchors, { id: thread.suggestionId });
		if (edit && !edit.patternThreadId && edit.status !== 'pending') edit = null;
	}
	const pending = edit?.status === 'pending' ? edit : null;
	const note = edit?.patternThreadId
		? await noteOpening(db, edit.patternThreadId, input.assistantName)
		: null;

	// The newest comment the writer wrote in the thread. A guest's comment is
	// read as part of the transcript but never answered.
	const asked = thread.comments.filter((c) => c.isOwner).at(-1);

	// The run may stage new edits in the thread's scene when the writer's
	// comment asks for them (the prompt says so; a guest's request does not
	// count). Not when someone other than the writer and the Assistant wrote
	// after it, so the newest words in the prompt are never a guest's. Nor
	// when an earlier attempt already staged edits for this same question: a
	// retry cannot stage them twice. Edits staged for an earlier question
	// whose run then failed do not hold back a newer one; either way the
	// prompt lists them to be named.
	const staged = await editsStagedSinceAnswer(db, threadId);
	const askedAt = asked ? thread.comments.indexOf(asked) : -1;
	const guestAfter = thread.comments
		.slice(askedAt + 1)
		.some((comment) => !comment.isOwner && !comment.isAssistant);
	const newEdits =
		asked !== undefined && !guestAfter && !staged.some((e) => e.forCommentId === asked.id);
	// Staged edits join the note they came from: the note itself, or, for the
	// discussion under an edit of a pattern note, that note (so they join its
	// guided pass). The discussion under a standalone edit has no note, and a
	// resolved note takes no more edits, so those stand on their own.
	const linked = thread.suggestionId ? (edit?.patternThreadId ?? null) : thread.id;
	const noteId = threads.some((t) => t.id === linked && t.resolvedAt === null) ? linked : null;

	const [scene] = await db
		.select({ title: scenes.title, bodyMd: scenes.bodyMd })
		.from(scenes)
		.where(and(eq(scenes.id, thread.sceneId), isNull(scenes.deletedAt)));
	if (!scene) throw new ReviewReplyRefused(404, 'That scene does not exist.');

	const task: ChatMessage = {
		role: 'user',
		content: buildReviewReplyMessage({
			sceneTitle: scene.title,
			// An edit's discussion has no anchor of its own; the passage is the
			// edit's.
			excerpt: edit ? editExcerpt(scene.bodyMd, edit) : excerptAround(scene.bodyMd, thread.anchor),
			transcript: thread.comments.map((comment) => ({
				author: comment.isAssistant ? input.assistantName : comment.authorName,
				body: comment.body
			})),
			suggestion: edit
				? {
						original: edit.original,
						replacement: edit.replacement,
						...(edit.patternThreadId
							? { ofNote: true, reason: edit.reason, status: edit.status }
							: {})
					}
				: null,
			...(note ? { note } : {}),
			...(asked ? { answering: asked.body } : {}),
			...(newEdits ? { newEdits: { sceneId: thread.sceneId, max: REPLY_MAX_EDITS } } : {}),
			...(staged.length ? { staged } : {}),
			// A revision of the pending suggestion or a new edit writes prose, so
			// it keeps to the story's language and house style.
			...(pending || newEdits
				? {
						language: await storyLanguage(db, storyId, userId),
						preferences: await storyAssistantPreferences(db, storyId, userId)
					}
				: {})
		})
	};
	// The passage is already in the task message as an excerpt; the reply needs
	// the story frame (with the style notes the note was judged against) and the
	// entities the passage may name. Anything else it reads with the tools.
	const context = await assembleReviewReplyContext(db, { userId, storyId });
	const messages: ChatMessage[] = context
		? // No tool hint: the slim reply context ships no outline for the hint's
			// "scene ids shown in the outline" to point at, and the task message
			// already names the scoped tools this turn may use.
			[buildSystemMessage(context), task]
		: [task];

	return {
		userId,
		storyId,
		role: 'reviewer',
		enableTools: true,
		toolNames: reviewReplyToolNames(pending !== null, newEdits),
		toolScope: {
			threadId,
			// update_suggestion reaches only the edit under discussion, offered
			// only while it is pending, and updateAssistantSuggestion checks
			// that again when it runs.
			suggestionId: thread.suggestionId ?? undefined,
			...(asked ? { answersCommentId: asked.id } : {}),
			storyOnly: true,
			...(newEdits
				? {
						editWindow: { sceneId: thread.sceneId, start: 0, end: Number.MAX_SAFE_INTEGER },
						maxEdits: REPLY_MAX_EDITS,
						...(noteId ? { patternThreadId: noteId } : {}),
						...(staged.length
							? { stagedForCommentIds: [...new Set(staged.map((e) => e.forCommentId))] }
							: {})
					}
				: {})
		},
		messages
	};
}

export type ReviewReplyOutcome =
	| { outcome: 'replied' | 'answered' | 'missing' }
	| { outcome: 'nothing' | 'too_long'; revised?: boolean }
	| { outcome: 'capped'; spentUsd: number; spentEstimated?: boolean; revised?: boolean };

// The Assistant's answer in a review thread, run by the worker after the
// writer wrote there. It posts in the thread, may revise the edit under
// discussion while that edit is still pending (whatever the writer decided in
// the meantime stands), and may stage a few new edits in the thread's scene
// when the writer asks for them (see prepareReviewReply). Each answer records the newest writer
// comment of its conversation that the run read, and a run whose newest
// writer comment is already answered ('answered') posts nothing: a retry
// after an attempt that answered, or a follow-up queued for a question the
// running answer had already read. 'missing': the story, thread or edit is
// gone, or no longer the writer's. 'capped': the spend cap held a request
// back before anything was posted. 'nothing': the turn ended with no reply,
// no prose and no edits staged for the question (staged edits are listed as
// the answer); 'too_long': its prose was longer than a comment may be. For
// these three, revised says the edit's wording changed first.
export async function answerReviewThread(
	db: Database,
	input: {
		userId: string;
		storyId: string;
		threadId: string;
		jobId?: string;
		signal?: AbortSignal;
	},
	deps: GatewayDeps = {}
): Promise<ReviewReplyOutcome> {
	const { userId, storyId, threadId } = input;
	const [story] = await db
		.select({ id: stories.id })
		.from(stories)
		.where(and(eq(stories.id, storyId), eq(stories.ownerId, userId), storyIsLive()));
	if (!story) return { outcome: 'missing' };

	const layout = await assistantLayout(db, userId, storyId);
	let turn: Omit<GatewayRequest, 'signal'>;
	try {
		turn = await prepareReviewReply(db, {
			userId,
			storyId,
			threadId,
			assistantName: layout.name
		});
	} catch (err) {
		if (err instanceof ReviewReplyRefused) return { outcome: 'missing' };
		throw err;
	}
	const answers = turn.toolScope?.answersCommentId;
	if (!answers) return { outcome: 'answered' };
	// Edits staged for the questions not yet answered (this run's or an
	// earlier attempt's) are announced even when the run could not write its
	// own answer: as the answer, in place of nothing, of prose too long to
	// post, or of what the spend cap held back.
	const announceStaged = async () => {
		const edits = await editsStagedSinceAnswer(db, threadId);
		if (edits.length === 0) return null;
		const posted = await addComment(db, {
			storyId,
			threadId,
			author: { assistant: true },
			body: stagedEditsAnswer(edits),
			answersCommentId: answers
		});
		return { outcome: posted.ok ? ('replied' as const) : ('missing' as const) };
	};
	// Whether this run's question has an answer: the run's own reply_in_thread
	// call records it.
	const answered = async () => {
		const [row] = await db
			.select({ id: reviewComments.id })
			.from(reviewComments)
			.where(
				and(eq(reviewComments.threadId, threadId), eq(reviewComments.answersCommentId, answers))
			)
			.limit(1);
		return row !== undefined;
	};
	if (await answered()) return { outcome: 'answered' };

	// Counted towards the spend cap like any other background run; the meter
	// carries what earlier attempts of the job spent.
	const meter = await jobSpendMeter(db, { userId, jobId: input.jobId });
	const capped = (revised = false) => ({
		outcome: 'capped' as const,
		spentUsd: meter.spentUsd,
		...(meter.spentEstimated ? { spentEstimated: true } : {}),
		...(revised ? { revised: true } : {})
	});
	// Whether the edit was reworded for this question, also by an earlier
	// attempt of the job: a revision records the comment it answers.
	const editId = turn.toolScope?.suggestionId;
	const revised = async () => (editId ? (await revisedFor(db, editId)) === answers : false);
	// A retry that starts at the cap still announces what an earlier attempt
	// staged.
	if (meter.capReached) return (await announceStaged()) ?? capped(await revised());
	let content: string;
	try {
		content = await complete(db, { ...turn, meter, signal: input.signal }, deps);
	} catch (err) {
		if (err instanceof SpendCapError) {
			// An answer posted before the cap held the next request back stands.
			if (await answered()) return { outcome: 'replied' };
			return (await announceStaged()) ?? capped(await revised());
		}
		throw err;
	} finally {
		await meter.flush();
	}
	if (await answered()) return { outcome: 'replied' };
	const unanswered = async (outcome: 'nothing' | 'too_long') =>
		(await revised()) ? { outcome, revised: true } : { outcome };
	// The writer asked a question and must hear back in the thread: if the turn
	// ended in prose without a reply_in_thread call, that prose is the reply.
	const body = content.trim();
	if (!body) return (await announceStaged()) ?? (await unanswered('nothing'));
	if (body.length > MAX_COMMENT_LENGTH) {
		return (await announceStaged()) ?? (await unanswered('too_long'));
	}
	const staged = await addComment(db, {
		storyId,
		threadId,
		author: { assistant: true },
		body,
		answersCommentId: answers
	});
	return { outcome: staged.ok ? 'replied' : 'missing' };
}

export type StagedEdit = {
	original: string;
	replacement: string;
	status: 'pending' | 'accepted' | 'rejected';
	// The writer comment the edit was staged for.
	forCommentId: string;
};

// The edits the Assistant staged for the writer's comments it has not yet
// answered (the questions a run answers), oldest first, with the words each
// replaces as they were when it was staged and what the writer has done with
// it since. An answer covers the comment it records and every comment before
// that one, so a question asked while an earlier answer was being written
// stays open even though that answer lands after it.
async function editsStagedSinceAnswer(db: Database, threadId: string): Promise<StagedEdit[]> {
	const comments = await db
		.select({
			id: reviewComments.id,
			assistant: reviewComments.assistant,
			authorUserId: reviewComments.authorUserId,
			answersCommentId: reviewComments.answersCommentId
		})
		.from(reviewComments)
		.where(eq(reviewComments.threadId, threadId))
		.orderBy(asc(reviewComments.createdAt), asc(reviewComments.id));
	const position = new Map(comments.map((comment, index) => [comment.id, index]));
	// An Assistant comment that records no question (the opening of a note)
	// covers what came before it.
	const answeredUpTo = Math.max(
		-1,
		...comments.map((comment, index) =>
			!comment.assistant
				? -1
				: comment.answersCommentId
					? (position.get(comment.answersCommentId) ?? index)
					: index
		)
	);
	const questions = comments
		.slice(answeredUpTo + 1)
		.filter((comment) => comment.authorUserId !== null)
		.map((comment) => comment.id);
	if (questions.length === 0) return [];
	const rows = await db
		.select({
			bodyMd: revisions.bodyMd,
			start: reviewSuggestions.rangeStart,
			end: reviewSuggestions.rangeEnd,
			replacement: reviewSuggestions.replacement,
			status: reviewSuggestions.status,
			forCommentId: reviewSuggestions.stagedForCommentId
		})
		.from(reviewSuggestions)
		.innerJoin(reviewThreads, eq(reviewThreads.id, threadId))
		.innerJoin(revisions, eq(revisions.id, reviewSuggestions.baseRevisionId))
		.where(
			and(
				eq(reviewSuggestions.sceneId, reviewThreads.sceneId),
				inArray(reviewSuggestions.stagedForCommentId, questions),
				eq(reviewSuggestions.assistant, true)
			)
		)
		.orderBy(asc(reviewSuggestions.createdAt), asc(reviewSuggestions.id));
	return rows.map((row) => ({
		original: row.bodyMd.slice(row.start, row.end),
		replacement: row.replacement,
		status: row.status,
		// Never null: the query matches on it.
		forCommentId: row.forCommentId!
	}));
}

function stagedEditsAnswer(edits: StagedEdit[]): string {
	const heading =
		edits.length === 1
			? 'I staged a suggested edit for you:'
			: `I staged ${edits.length} suggested edits for you:`;
	return [heading, ...stagedEditLines(edits)].join('\n');
}

async function revisedFor(db: Database, id: string): Promise<string | null> {
	const [edit] = await db
		.select({ commentId: reviewSuggestions.revisedForCommentId })
		.from(reviewSuggestions)
		.where(eq(reviewSuggestions.id, id));
	return edit?.commentId ?? null;
}
