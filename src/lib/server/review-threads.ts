// Review threads: who wrote a comment, opening threads and notes, replies,
// resolving, and the threads a scene shows. Also the scene's base revision
// that a thread or suggestion is anchored to.
import { advisoryLock } from './row-locks.ts';
import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { clientDisplayName } from '../mcp-access.ts';
import type { Database } from './auth.ts';
import {
	reviewComments,
	reviewers,
	reviewSuggestions,
	reviewThreads,
	revisions,
	scenes,
	stories,
	users
} from './db/schema.ts';
import { shownName } from './shown-name.ts';
import { storyIsLive } from './universe-scope.ts';
import { type AnchorMapper } from '../review-anchor.ts';
import { wordCount } from '../word-count.ts';
import { MAX_COMMENT_LENGTH } from '../review-shape.ts';
import { normaliseAssistantName } from './llm/prompts/persona.ts';
import { isForeignKeyViolation } from './db-errors.ts';
import { toLf } from '../line-endings.ts';

// The base revision a new thread pins its anchor to: the latest scene
// revision when it matches the current text, else a fresh snapshot, so the
// anchor always has the exact text it was placed against. Must run inside a
// transaction holding the scene's revision advisory lock (sceneRevisionLock):
// between reading the latest revision here and the caller pinning it, an
// unserialised autosave could roll the revision's body forward and the anchor
// would point at text it was never placed on.
export async function ensureBaseRevision(
	db: Database,
	sceneId: string,
	bodyMd: string
): Promise<string> {
	const [latest] = await db
		.select({ id: revisions.id, bodyMd: revisions.bodyMd })
		.from(revisions)
		.where(and(eq(revisions.entityType, 'scene'), eq(revisions.entityId, sceneId)))
		.orderBy(desc(revisions.createdAt))
		.limit(1);
	if (latest && latest.bodyMd === bodyMd) return latest.id;
	const [created] = await db
		.insert(revisions)
		.values({
			entityType: 'scene',
			entityId: sceneId,
			bodyMd,
			wordCount: wordCount(bodyMd),
			reason: 'autosave'
		})
		.returning({ id: revisions.id });
	return created.id;
}

// The same per-entity advisory lock recordRevision takes for autosave
// coalescing, so pinning a base revision serialises against autosaves. The
// scene row is locked first, the order a save takes them in (row, then
// advisory), so the two cannot deadlock.
export async function sceneRevisionLock(db: Database, sceneId: string): Promise<void> {
	await db.select({ id: scenes.id }).from(scenes).where(eq(scenes.id, sceneId)).for('key share');
	await advisoryLock(db, 'scene', sceneId);
}

// A comment or suggestion is authored by the signed-in owner, a guest
// reviewer, the Assistant, or an outside app the owner connected. The
// Assistant carries no FK; its display name is resolved live from the owner's
// config (assistantDisplayName). An app is the registered client it connected
// as; its name and host are copied onto each row (see the schema).
export type ClientAuthor = { id: string; name: string; host: string };
// The two authors that are programs. They share the rules a person does not
// need: a repeat of their own note is dropped, and only they revise their own
// pending suggestion.
export type MachineAuthor = { assistant: true } | { client: ClientAuthor };
export type ThreadAuthor = { userId: string } | { reviewerId: string } | MachineAuthor;

export function isMachine(author: ThreadAuthor): author is MachineAuthor {
	return 'assistant' in author || 'client' in author;
}

export function clientColumns(author: ThreadAuthor) {
	return 'client' in author
		? {
				clientId: author.client.id,
				clientName: author.client.name,
				clientHost: author.client.host
			}
		: { clientId: null, clientName: null, clientHost: null };
}

function commentAuthorColumns(author: ThreadAuthor) {
	const client = clientColumns(author);
	if ('userId' in author) {
		return { authorUserId: author.userId, authorReviewerId: null, assistant: false, ...client };
	}
	if ('reviewerId' in author) {
		return {
			authorUserId: null,
			authorReviewerId: author.reviewerId,
			assistant: false,
			...client
		};
	}
	return {
		authorUserId: null,
		authorReviewerId: null,
		assistant: 'assistant' in author,
		...client
	};
}

// A where-clause condition: the row was written by this program.
export function writtenBy(
	table: typeof reviewComments | typeof reviewSuggestions,
	author: MachineAuthor
): SQL {
	return 'assistant' in author ? eq(table.assistant, true) : eq(table.clientId, author.client.id);
}

// How a row's author is shown when an app wrote it; null for any other
// author. The one place the stored name and host become a label, so it reads
// the same after the client row itself is gone.
export function clientAuthorName(row: {
	clientName: string | null;
	clientHost: string | null;
}): string | null {
	if (row.clientHost === null) return null;
	return clientDisplayName({ clientName: row.clientName ?? '', host: row.clientHost });
}

// The Assistant's name to show on its comments and suggestions: the owner's
// chosen assistant name, resolved at read time so a rename relabels everything
// on the fly, falling back to a generic label.
export async function assistantDisplayName(db: Database, storyId: string): Promise<string> {
	const [row] = await db
		.select({ llmConfig: users.llmConfig })
		.from(stories)
		.innerJoin(users, eq(stories.ownerId, users.id))
		.where(eq(stories.id, storyId));
	const raw = (row?.llmConfig ?? {}) as { assistantName?: unknown };
	return normaliseAssistantName(raw.assistantName) || 'Assistant';
}

// Whether the Assistant (or the app) already has an open comment saying
// exactly this, in the same place. A weak model repeats a tool call within a
// run and across runs; the repeat is dropped instead of stacking identical
// cards on the author's review. Only a program's own writes are deduped, and
// only while the thread is unresolved, so an author who wants the same note
// twice still gets it and a resolved note can be raised again.
async function ownThreadExists(
	db: Database,
	author: MachineAuthor,
	sceneId: string,
	anchor: { start: number; end: number } | null,
	body: string
): Promise<boolean> {
	const [row] = await db
		.select({ id: reviewThreads.id })
		.from(reviewThreads)
		.innerJoin(reviewComments, eq(reviewComments.threadId, reviewThreads.id))
		.where(
			and(
				eq(reviewThreads.sceneId, sceneId),
				isNull(reviewThreads.suggestionId),
				isNull(reviewThreads.resolvedAt),
				anchor
					? and(
							eq(reviewThreads.anchorStart, anchor.start),
							eq(reviewThreads.anchorEnd, anchor.end)
						)
					: and(isNull(reviewThreads.anchorStart), isNull(reviewThreads.anchorEnd)),
				writtenBy(reviewComments, author),
				eq(reviewComments.bodyMd, body)
			)
		)
		.limit(1);
	return Boolean(row);
}

// In a query that joins a thread to its comments: the comment is the thread's
// opening one, not a reply.
export const IS_OPENING_COMMENT = sql`not exists (select 1 from ${reviewComments} as earlier where earlier.thread_id = ${reviewThreads.id} and earlier.created_at < ${reviewComments.createdAt})`;

// The Assistant's (or the app's) open whole-scene note on a scene that begins
// with this text, for a pattern note retried with the same comment: the retry
// adds its edits to the note rather than opening a second one.
export async function openAssistantNote(
	db: Database,
	sceneId: string,
	opening: string,
	author: MachineAuthor = { assistant: true },
	// Only a note that already has edits linked to it as a pattern note, or
	// only this note.
	options: { linkedEdits?: boolean; threadId?: string } = {}
): Promise<string | null> {
	const [row] = await db
		.select({ id: reviewThreads.id })
		.from(reviewThreads)
		.innerJoin(reviewComments, eq(reviewComments.threadId, reviewThreads.id))
		.where(
			and(
				eq(reviewThreads.sceneId, sceneId),
				isNull(reviewThreads.suggestionId),
				isNull(reviewThreads.resolvedAt),
				isNull(reviewThreads.anchorStart),
				writtenBy(reviewComments, author),
				sql`starts_with(${reviewComments.bodyMd}, ${opening})`,
				IS_OPENING_COMMENT,
				options.linkedEdits
					? sql`exists (select 1 from ${reviewSuggestions} where ${reviewSuggestions.patternThreadId} = ${reviewThreads.id})`
					: undefined,
				options.threadId ? eq(reviewThreads.id, options.threadId) : undefined
			)
		)
		.orderBy(asc(reviewThreads.createdAt))
		.limit(1);
	return row?.id ?? null;
}

// Opens a thread with its first comment. A null anchor is a whole-scene
// comment; a range must be a real selection inside the current text.
export async function createThread(
	db: Database,
	input: {
		storyId: string;
		sceneId: string;
		anchor: { start: number; end: number } | null;
		// The passage the anchor was placed on, as the page showed it: refused
		// when the scene no longer has it there.
		original?: string;
		author: ThreadAuthor;
		body: string;
		// Characters the caller added to the body on top of what it was given
		// (a label), which do not count towards the limit.
		added?: number;
	}
): Promise<{ ok: true; threadId: string } | { ok: false; reason: string }> {
	const body = input.body.trim();
	if (!body) return { ok: false, reason: 'Write a comment first.' };
	if (body.length > MAX_COMMENT_LENGTH + (input.added ?? 0)) {
		return { ok: false, reason: 'That comment is too long.' };
	}
	const opened = await db.transaction(async (tx) => {
		// Before the read, so the anchor is checked on the text it is pinned to.
		if (input.anchor) await sceneRevisionLock(tx, input.sceneId);
		const [scene] = await tx
			.select({ id: scenes.id, bodyMd: scenes.bodyMd })
			.from(scenes)
			.where(
				and(
					eq(scenes.id, input.sceneId),
					eq(scenes.storyId, input.storyId),
					isNull(scenes.deletedAt)
				)
			);
		if (!scene) return { reason: 'That scene does not exist.' };
		if (
			input.anchor &&
			(input.anchor.start < 0 ||
				input.anchor.end > scene.bodyMd.length ||
				input.anchor.start >= input.anchor.end)
		) {
			return { reason: 'That selection no longer matches the text.' };
		}
		// The editor reads \r\n as one line break, so line ends may differ.
		if (
			input.anchor &&
			input.original !== undefined &&
			toLf(scene.bodyMd.slice(input.anchor.start, input.anchor.end)) !== toLf(input.original)
		) {
			return {
				reason:
					'The scene has changed since. Copy your comment, reload the page and select the passage again.'
			};
		}

		if (isMachine(input.author)) {
			const duplicate = await ownThreadExists(tx, input.author, input.sceneId, input.anchor, body);
			if (duplicate) {
				return {
					reason: 'You have already left this comment on this scene; do not repeat it.'
				};
			}
		}

		const baseRevisionId = input.anchor
			? await ensureBaseRevision(tx, scene.id, scene.bodyMd)
			: null;
		const [thread] = await tx
			.insert(reviewThreads)
			.values({
				storyId: input.storyId,
				sceneId: input.sceneId,
				anchorStart: input.anchor?.start ?? null,
				anchorEnd: input.anchor?.end ?? null,
				baseRevisionId
			})
			.returning({ id: reviewThreads.id });
		await tx.insert(reviewComments).values({
			threadId: thread.id,
			...commentAuthorColumns(input.author),
			bodyMd: body
		});
		return { threadId: thread.id };
	});
	return opened.reason === undefined
		? { ok: true, threadId: opened.threadId }
		: { ok: false, reason: opened.reason };
}

// A suggestion's discussion thread, created lazily on the first reply. The
// thread carries no anchor or opening comment of its own: the suggestion's
// card is the anchor, and the first reply is the first comment. Idempotent -
// the unique suggestion_id makes a concurrent first reply settle on one row.
// body: the reply it is made for, so one that is refused leaves no empty thread.
export async function ensureSuggestionThread(
	db: Database,
	input: { storyId: string; suggestionId: string; body: string }
): Promise<{ ok: true; threadId: string } | { ok: false; reason: string }> {
	const refused = refusedComment(input.body.trim());
	if (refused) return { ok: false, reason: refused };
	const [suggestion] = await db
		.select({ id: reviewSuggestions.id, sceneId: reviewSuggestions.sceneId })
		.from(reviewSuggestions)
		.where(
			and(
				eq(reviewSuggestions.id, input.suggestionId),
				eq(reviewSuggestions.storyId, input.storyId)
			)
		);
	if (!suggestion) return { ok: false, reason: 'That suggestion does not exist.' };
	let created: { id: string } | undefined;
	try {
		// The scene row is locked before the insert's foreign keys lock the
		// story: purging a story locks its scenes and then the story, and the
		// other order deadlocks with it.
		created = await db.transaction(async (tx) => {
			await tx
				.select({ id: scenes.id })
				.from(scenes)
				.where(eq(scenes.id, suggestion.sceneId))
				.for('key share');
			const [row] = await tx
				.insert(reviewThreads)
				.values({
					storyId: input.storyId,
					sceneId: suggestion.sceneId,
					suggestionId: suggestion.id
				})
				.onConflictDoNothing({ target: reviewThreads.suggestionId })
				.returning({ id: reviewThreads.id });
			return row;
		});
	} catch (err) {
		// The suggestion was cleared between the check and the insert.
		if (isForeignKeyViolation(err)) return { ok: false, reason: 'That suggestion does not exist.' };
		throw err;
	}
	if (created) return { ok: true, threadId: created.id };
	const [existing] = await db
		.select({ id: reviewThreads.id })
		.from(reviewThreads)
		.where(eq(reviewThreads.suggestionId, suggestion.id));
	return existing
		? { ok: true, threadId: existing.id }
		: { ok: false, reason: 'That thread could not be created.' };
}

function refusedComment(body: string): string | null {
	if (!body) return 'Write a comment first.';
	return body.length > MAX_COMMENT_LENGTH ? 'That comment is too long.' : null;
}

// Replies to an existing thread. The caller has already established the
// author's right to this story; the thread only needs to belong to it.
export async function addComment(
	db: Database,
	input: {
		storyId: string;
		threadId: string;
		author: ThreadAuthor;
		body: string;
		// For a program: refuse when its own comment is the thread's latest, so
		// it says one thing and then waits for someone else.
		waitsItsTurn?: boolean;
		// For the Assistant's background answer: the writer comment it answers.
		// Refused when the thread already holds an answer to it, so one run
		// posts one answer.
		answersCommentId?: string;
	}
): Promise<{ ok: true; commentId: string } | { ok: false; reason: string }> {
	const body = input.body.trim();
	const refused = refusedComment(body);
	if (refused) return { ok: false, reason: refused };
	const { author } = input;
	// The thread row is locked with the insert so a reply cannot land between
	// a retraction's "everyone here is me" check and its delete; the retraction
	// takes the same lock. The turn check reads under it too, so two replies
	// sent at once cannot both find the other's missing.
	const inserted = await db.transaction(async (tx) => {
		const [thread] = await tx
			.select({ id: reviewThreads.id })
			.from(reviewThreads)
			.where(and(eq(reviewThreads.id, input.threadId), eq(reviewThreads.storyId, input.storyId)))
			.for('update');
		if (!thread) return null;
		if (input.answersCommentId) {
			const [answer] = await tx
				.select({ id: reviewComments.id })
				.from(reviewComments)
				.where(
					and(
						eq(reviewComments.threadId, thread.id),
						eq(reviewComments.answersCommentId, input.answersCommentId)
					)
				)
				.limit(1);
			if (answer) return 'answered' as const;
		}
		if (input.waitsItsTurn && isMachine(author)) {
			const [last] = await tx
				.select({ assistant: reviewComments.assistant, clientId: reviewComments.clientId })
				.from(reviewComments)
				.where(eq(reviewComments.threadId, thread.id))
				.orderBy(desc(reviewComments.createdAt))
				.limit(1);
			const mine =
				last && ('assistant' in author ? last.assistant : last.clientId === author.client.id);
			if (mine) return 'wait' as const;
		}
		const [comment] = await tx
			.insert(reviewComments)
			.values({
				threadId: thread.id,
				...commentAuthorColumns(input.author),
				answersCommentId: input.answersCommentId ?? null,
				bodyMd: body
			})
			.returning({ id: reviewComments.id });
		return { id: comment.id };
	});
	if (!inserted) return { ok: false, reason: 'That thread does not exist.' };
	if (inserted === 'answered') {
		return { ok: false, reason: 'You have already answered in this thread. Do not reply again.' };
	}
	if (inserted === 'wait') {
		return {
			ok: false,
			reason: 'Your reply is the latest in this thread. Wait for the writer to answer.'
		};
	}
	return { ok: true, commentId: inserted.id };
}

// Only the story's owner resolves or reopens a thread, and only one of that
// story's threads.
export async function setThreadResolved(
	db: Database,
	userId: string,
	storyId: string,
	threadId: string,
	resolved: boolean
): Promise<boolean> {
	const updated = await db
		.update(reviewThreads)
		.set(
			resolved
				? { resolvedAt: sql`now()`, resolvedByUserId: userId }
				: { resolvedAt: null, resolvedByUserId: null }
		)
		.where(
			and(
				eq(reviewThreads.id, threadId),
				eq(reviewThreads.storyId, storyId),
				inArray(
					reviewThreads.storyId,
					db
						.select({ id: stories.id })
						.from(stories)
						.where(and(eq(stories.ownerId, userId), storyIsLive()))
				)
			)
		)
		.returning({ id: reviewThreads.id });
	return updated.length > 0;
}

export type ThreadView = {
	id: string;
	sceneId: string;
	// Set when this thread is a suggestion's discussion; it renders on that
	// suggestion's card, not in the standalone comment list.
	suggestionId: string | null;
	// The anchor mapped onto the current text; null for whole-scene comments
	// and for anchors that no longer fit (anchorLost says which).
	anchor: { start: number; end: number } | null;
	anchorLost: boolean;
	// Lost because that part of the scene was not compared with the version
	// the comment was made on (comparing would have cost too much), not
	// because the words are gone.
	anchorNotSought?: true;
	// What the anchor pointed at when the comment was made, for an anchor
	// that is lost; only when asked for (the export), as the pages that show
	// threads to a guest must not show text the writer has since rewritten.
	originalText?: string;
	resolvedAt: Date | null;
	createdAt: Date;
	comments: {
		id: string;
		body: string;
		authorName: string;
		isOwner: boolean;
		// The Assistant authored it; the frontend can badge it.
		isAssistant: boolean;
		// An outside app authored it; authorName is the app's name and host.
		isApp: boolean;
		// The viewer passed to listThreads authored it, so they may retract it.
		mine: boolean;
		createdAt: Date;
	}[];
};

// Whoever is looking at the review: the signed-in owner, or a guest reviewer.
// Used to flag their own comments and suggestions as retractable.
export type ReviewViewer = { userId: string } | { reviewerId: string };

export function ownsComment(
	comment: { authorUserId: string | null; authorReviewerId: string | null },
	viewer: ReviewViewer | undefined
): boolean {
	if (!viewer) return false;
	return 'userId' in viewer
		? comment.authorUserId === viewer.userId
		: comment.authorReviewerId === viewer.reviewerId;
}

// Threads for a set of scenes, with comments and attribution, anchors
// re-mapped against the current scene text by the caller-supplied mapper
// (kept injectable so the pure logic stays unit-tested in review-anchor). A
// plain function maps ranges only, and never reports a range as unchecked.
export async function listThreads(
	db: Database,
	storyId: string,
	mapAnchor:
		| (Pick<AnchorMapper, 'range' | 'unchecked'> & Partial<Pick<AnchorMapper, 'prepare'>>)
		| ((
				baseText: string,
				currentText: string,
				start: number,
				end: number
		  ) => { start: number; end: number } | null),
	viewer?: ReviewViewer,
	// sceneIds: only these scenes' threads.
	opts?: { originalText?: boolean; sceneIds?: string[] }
): Promise<ThreadView[]> {
	const mapper = typeof mapAnchor === 'function' ? { range: mapAnchor } : mapAnchor;
	const threadRows = await db
		.select({
			thread: reviewThreads,
			baseBody: revisions.bodyMd,
			currentBody: scenes.bodyMd
		})
		.from(reviewThreads)
		.innerJoin(scenes, eq(reviewThreads.sceneId, scenes.id))
		.leftJoin(revisions, eq(reviewThreads.baseRevisionId, revisions.id))
		.where(
			and(
				eq(reviewThreads.storyId, storyId),
				opts?.sceneIds && inArray(reviewThreads.sceneId, opts.sceneIds)
			)
		)
		.orderBy(asc(reviewThreads.createdAt));
	if (threadRows.length === 0) return [];

	const commentRows = await db
		.select({
			comment: reviewComments,
			reviewerName: reviewers.displayName,
			userName: shownName
		})
		.from(reviewComments)
		.leftJoin(reviewers, eq(reviewComments.authorReviewerId, reviewers.id))
		.leftJoin(users, eq(reviewComments.authorUserId, users.id))
		.where(
			inArray(
				reviewComments.threadId,
				threadRows.map((row) => row.thread.id)
			)
		)
		.orderBy(asc(reviewComments.createdAt));

	const assistantName = commentRows.some((c) => c.comment.assistant)
		? await assistantDisplayName(db, storyId)
		: 'Assistant';

	// Compared up front, letting the server answer others between pairs, so a
	// page of many threads does not hold the thread for all of them at once.
	if ('prepare' in mapper && mapper.prepare) {
		await mapper.prepare(
			threadRows.flatMap((row) =>
				row.baseBody ? [[row.baseBody, row.currentBody] as [string, string]] : []
			)
		);
	}

	return threadRows.map((row) => {
		let anchor: { start: number; end: number } | null = null;
		let anchorLost = false;
		const lost: Pick<ThreadView, 'anchorNotSought' | 'originalText'> = {};
		const { anchorStart, anchorEnd } = row.thread;
		if (anchorStart !== null && anchorEnd !== null) {
			anchor = row.baseBody
				? mapper.range(row.baseBody, row.currentBody, anchorStart, anchorEnd)
				: null;
			anchorLost = anchor === null;
			if (anchorLost && row.baseBody) {
				if (opts?.originalText) lost.originalText = row.baseBody.slice(anchorStart, anchorEnd);
				if (
					'unchecked' in mapper &&
					mapper.unchecked(row.baseBody, row.currentBody, anchorStart, anchorEnd)
				) {
					lost.anchorNotSought = true;
				}
			}
		}
		return {
			id: row.thread.id,
			sceneId: row.thread.sceneId,
			suggestionId: row.thread.suggestionId,
			anchor,
			anchorLost,
			...lost,
			resolvedAt: row.thread.resolvedAt,
			createdAt: row.thread.createdAt,
			comments: commentRows
				.filter((commentRow) => commentRow.comment.threadId === row.thread.id)
				.map((commentRow) => ({
					id: commentRow.comment.id,
					body: commentRow.comment.bodyMd,
					authorName: commentRow.comment.assistant
						? assistantName
						: commentRow.comment.authorUserId
							? (commentRow.userName ?? 'Author')
							: (clientAuthorName(commentRow.comment) ?? commentRow.reviewerName ?? 'Reviewer'),
					isOwner: commentRow.comment.authorUserId !== null,
					isAssistant: commentRow.comment.assistant,
					isApp: commentRow.comment.clientHost !== null,
					mine: ownsComment(commentRow.comment, viewer),
					createdAt: commentRow.comment.createdAt
				}))
		};
	});
}
