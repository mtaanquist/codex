import { and, eq, isNull } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { reviewComments, reviewSuggestions, reviewThreads, scenes, stories } from '../db/schema.ts';
import {
	addComment,
	isOwnThread,
	listSuggestions,
	listThreads,
	MAX_COMMENT_LENGTH,
	type ThreadView
} from '../review.ts';
import { storyIsLive } from '../universe-scope.ts';
import { createAnchorMapper, WRITER_DIFF_BUDGET } from '../../review-anchor.ts';
import { assembleReviewReplyContext, buildSystemMessage } from './context/assemble.ts';
import {
	buildReviewReplyMessage,
	excerptAround,
	reviewReplyToolNames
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
// under its own edit), a named edit is one of this note's, and neither the
// thread's scene nor the named edit's is in the trash. Throws
// ReviewReplyRefused. The endpoint runs only this; the job runs it again
// through prepareReviewReply, against the thread as it is then.
export async function checkReviewReplyTarget(
	db: Database,
	input: { storyId: string; threadId: string; suggestionId?: string }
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
	if (!input.suggestionId) return;
	// A named edit of a pattern note may sit on another scene of the story.
	const [edit] = await db
		.select({ sceneDeletedAt: scenes.deletedAt })
		.from(reviewSuggestions)
		.innerJoin(scenes, eq(scenes.id, reviewSuggestions.sceneId))
		.where(
			and(
				eq(reviewSuggestions.id, input.suggestionId),
				eq(reviewSuggestions.storyId, input.storyId),
				eq(reviewSuggestions.patternThreadId, input.threadId)
			)
		);
	if (!edit) throw new ReviewReplyRefused(404, 'That edit is not part of this note.');
	if (edit.sceneDeletedAt) throw new ReviewReplyRefused(404, 'That scene does not exist.');
}

// The comments of the conversation being answered: the whole thread, or,
// for an edit of a pattern note, the note's own comments and the ones about
// that edit.
function conversation(thread: ThreadView, suggestionId: string | undefined) {
	if (!suggestionId) return thread.comments;
	return thread.comments.filter((c) => !c.suggestionId || c.suggestionId === suggestionId);
}

// The gateway request for the Assistant's answer in a review thread it opened,
// for a story the caller has already checked the user owns. suggestionId names
// the edit of a pattern note the writer asked about; it must be one of this
// note's edits. Throws ReviewReplyRefused for a thread that is missing or not
// the Assistant's, or an edit that is not the note's. Guests read the reply
// and wrote part of the transcript, so the context and the reads stop at what
// the guest review page shows (see assembleReviewReplyContext and
// reviewReplyToolNames).
export async function prepareReviewReply(
	db: Database,
	input: {
		userId: string;
		storyId: string;
		threadId: string;
		suggestionId?: string;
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

	// The edit under discussion: the thread's own suggestion, or the named
	// edit of this pattern note.
	let edit = null;
	if (input.suggestionId) {
		[edit] = await listSuggestions(db, storyId, undefined, anchors, { id: input.suggestionId });
		if (!edit) throw new ReviewReplyRefused(404, 'That edit is not part of this note.');
	} else if (thread.suggestionId) {
		[edit] = await listSuggestions(db, storyId, undefined, anchors, { id: thread.suggestionId });
		if (edit?.status !== 'pending') edit = null;
	}
	const pending = edit?.status === 'pending' ? edit : null;

	// The newest comment the writer wrote in this conversation: an edit's own
	// comments, or the note-level ones. A guest's comment is read as part of
	// the transcript but never answered.
	const asked = thread.comments
		.filter((c) => c.isOwner && c.suggestionId === (input.suggestionId ?? null))
		.at(-1);

	// A named edit may sit on another scene of the story than the note, so the
	// passage shown is the edit's own.
	const sceneId = input.suggestionId && edit ? edit.sceneId : thread.sceneId;
	const anchor = input.suggestionId && edit ? edit.anchor : thread.anchor;
	const [scene] = await db
		.select({ title: scenes.title, bodyMd: scenes.bodyMd })
		.from(scenes)
		.where(and(eq(scenes.id, sceneId), isNull(scenes.deletedAt)));
	if (!scene) throw new ReviewReplyRefused(404, 'That scene does not exist.');

	const task: ChatMessage = {
		role: 'user',
		content: buildReviewReplyMessage({
			sceneTitle: scene.title,
			excerpt: excerptAround(scene.bodyMd, anchor),
			transcript: conversation(thread, input.suggestionId).map((comment) => ({
				author: comment.isAssistant ? input.assistantName : comment.authorName,
				body: comment.body
			})),
			suggestion: edit
				? {
						original: edit.original,
						replacement: edit.replacement,
						...(input.suggestionId
							? { ofNote: true, reason: edit.reason, status: edit.status }
							: {})
					}
				: null,
			// A revision of the pending suggestion writes prose, so it keeps to
			// the story's language and house style.
			...(pending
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
		toolNames: reviewReplyToolNames(pending !== null),
		toolScope: {
			threadId,
			// update_suggestion reaches only the edit under discussion, offered
			// only while it is pending, and updateAssistantSuggestion checks
			// that again when it runs.
			suggestionId: input.suggestionId ?? thread.suggestionId ?? undefined,
			...(input.suggestionId ? { noteEditId: input.suggestionId } : {}),
			...(asked ? { answersCommentId: asked.id } : {}),
			storyOnly: true
		},
		messages
	};
}

export type ReviewReplyOutcome =
	| { outcome: 'replied' | 'answered' | 'missing' }
	| { outcome: 'nothing' | 'too_long'; revised?: boolean }
	| { outcome: 'capped'; spentUsd: number; spentEstimated?: boolean; revised?: boolean };

// The Assistant's answer in a review thread, run by the worker after the
// writer wrote there. It only posts in the thread and may revise the edit
// under discussion while that edit is still pending: whatever the writer
// decided in the meantime stands. Each answer records the newest writer
// comment of its conversation that the run read, and a run whose newest
// writer comment is already answered ('answered') posts nothing: a retry
// after an attempt that answered, or a follow-up queued for a question the
// running answer had already read. 'missing': the story, thread or edit is
// gone, or no longer the writer's. 'capped': the spend cap held a request
// back before anything was posted. 'nothing': the turn ended with no reply
// and no prose; 'too_long': its prose was longer than a comment may be. For
// these three, revised says the edit's wording changed first.
export async function answerReviewThread(
	db: Database,
	input: {
		userId: string;
		storyId: string;
		threadId: string;
		suggestionId?: string;
		jobId?: string;
		signal?: AbortSignal;
	},
	deps: GatewayDeps = {}
): Promise<ReviewReplyOutcome> {
	const { userId, storyId, threadId, suggestionId } = input;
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
			suggestionId,
			assistantName: layout.name
		});
	} catch (err) {
		if (err instanceof ReviewReplyRefused) return { outcome: 'missing' };
		throw err;
	}
	const answers = turn.toolScope?.answersCommentId;
	if (!answers) return { outcome: 'answered' };
	// Whether this run's question has an answer: the run's own reply_in_thread
	// call records it, and an answer in another conversation of the thread
	// (another edit of the note) does not count.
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
	if (meter.capReached) return capped();
	const editId = turn.toolScope?.suggestionId;
	const wordingBefore = editId ? await editWording(db, editId) : null;
	const revised = async () => (editId ? (await editWording(db, editId)) !== wordingBefore : false);
	let content: string;
	try {
		content = await complete(db, { ...turn, meter, signal: input.signal }, deps);
	} catch (err) {
		if (err instanceof SpendCapError) {
			// An answer posted before the cap held the next request back stands.
			if (await answered()) return { outcome: 'replied' };
			return capped(await revised());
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
	if (!body) return await unanswered('nothing');
	if (body.length > MAX_COMMENT_LENGTH) return await unanswered('too_long');
	const staged = await addComment(db, {
		storyId,
		threadId,
		author: { assistant: true },
		body,
		answersCommentId: answers,
		...(suggestionId ? { suggestionId } : {})
	});
	return { outcome: staged.ok ? 'replied' : 'missing' };
}

async function editWording(db: Database, id: string): Promise<string | null> {
	const [edit] = await db
		.select({ replacement: reviewSuggestions.replacement })
		.from(reviewSuggestions)
		.where(eq(reviewSuggestions.id, id));
	return edit?.replacement ?? null;
}
