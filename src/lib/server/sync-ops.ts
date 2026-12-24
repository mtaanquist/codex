import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { activityEvents, chapters, scenes, stories, syncOps } from './db/schema.ts';
import {
	createChapter,
	createScene,
	placeChapter,
	renameChapter,
	restoreScene,
	trashScene
} from './scene-lifecycle.ts';
import { applySceneOrder, type SceneOrder } from './scene-order.ts';
import { lockStoryScenes } from './row-locks.ts';
import {
	addComment,
	decideSuggestion,
	ensureSuggestionThread,
	setThreadResolved
} from './review.ts';
import { storyIsLive } from './universe-scope.ts';
import { queueSceneMentions } from './jobs.ts';
import { notifySuggestionDiscussion, notifyThreadReviewers } from './notify.ts';
import { shownNameOf } from './shown-name.ts';
import { errorFields, logEvent } from './log.ts';
import { isTransientDbError } from './db-errors.ts';
import { teaser } from '../notifications.ts';
import { isUuid } from '../slug.ts';
import { MAX_COMMENT_LENGTH } from '../review-shape.ts';

// The structure and review changes a device queued while offline (#2054),
// applied in order and each at most once: the device's id for an op is
// recorded with its answer in the op's own transaction, so an op sent again
// gets the answer it got the first time. Each op goes through the same server
// function as its online form. Scene text is not an op: it keeps to the scene
// save, with its fingerprints. Deleting for good and emptying the trash are not
// ops either; they wait for a connection.
//
// Where the server moved on meanwhile, nothing the writer wrote is dropped,
// and the answer says what happened in plain words for "Changed elsewhere".

export const MAX_OPS = 100;
// As long as a title the outline lets a writer type.
const MAX_TITLE = 500;

type OpBase = { id: string; storyId: string };
export type SyncOp = OpBase &
	(
		| { type: 'chapter.create'; chapterId: string; title?: string }
		// seen: the name the device showed before the rename.
		| { type: 'chapter.rename'; chapterId: string; title: string; seen?: string }
		// afterId: the chapter it follows; null puts it first.
		| { type: 'chapter.move'; chapterId: string; afterId: string | null }
		| { type: 'scene.create'; sceneId: string; chapterId: string | null }
		// chapterId null is outside any chapter; afterId null is first there.
		| { type: 'scene.move'; sceneId: string; chapterId: string | null; afterId: string | null }
		| { type: 'scene.trash' | 'scene.restore'; sceneId: string }
		// Sent before the scene's offline text, so the scene is there to take it.
		| { type: 'scene.keep'; sceneId: string; chapterId: string | null }
		| { type: 'thread.reply'; threadId: string; body: string }
		| { type: 'suggestion.reply'; suggestionId: string; body: string }
		| { type: 'thread.resolve' | 'thread.reopen'; threadId: string }
		// stamp: the suggestion's stamp as the device showed it.
		| { type: 'suggestion.accept'; suggestionId: string; stamp: string }
		| { type: 'suggestion.reject'; suggestionId: string }
	);

export type OpResult = {
	id: string;
	// Everything but applied has a message for "Changed elsewhere", and the
	// device keeps the words of any op not applied (body, title, and for
	// scene.create and scene.keep the scene's offline text).
	// applied: as asked; the device drops the op.
	// changed: done, but not quite as asked, because of a change made
	// elsewhere; the device drops the op and shows the message.
	// skipped: not done, because of a change made elsewhere; the same.
	// refused: not done, and never will be (not the writer's, invalid, the
	// story is gone or in the trash); the same.
	// failed: not done because of an error on the server, or because an
	// earlier op on the same scene, chapter, thread or suggestion failed; not
	// recorded. The device keeps the op and sends it again later, in order,
	// and holds back a scene's text save while that scene's scene.create or
	// scene.keep is failed (the save would 404).
	status: 'applied' | 'changed' | 'skipped' | 'refused' | 'failed';
	message?: string;
	// scene.keep that made the scene again: send its text with
	// baseHashes [textHash('')].
	recreated?: true;
	// scene.keep of a scene merged into this one: send its text there with
	// partial: true, and no title; it waits as a copy to take from.
	mergedInto?: string;
	// suggestion.reply: the discussion thread the reply went into.
	threadId?: string;
	// A reply, rename or new chapter not applied: its words, whole.
	body?: string;
	title?: string;
};

type Field = 'id' | 'id?' | 'text' | 'text?';
const FIELDS: Record<SyncOp['type'], Record<string, Field>> = {
	'chapter.create': { chapterId: 'id', title: 'text?' },
	'chapter.rename': { chapterId: 'id', title: 'text', seen: 'text?' },
	'chapter.move': { chapterId: 'id', afterId: 'id?' },
	'scene.create': { sceneId: 'id', chapterId: 'id?' },
	'scene.move': { sceneId: 'id', chapterId: 'id?', afterId: 'id?' },
	'scene.trash': { sceneId: 'id' },
	'scene.restore': { sceneId: 'id' },
	'scene.keep': { sceneId: 'id', chapterId: 'id?' },
	'thread.reply': { threadId: 'id', body: 'text' },
	'suggestion.reply': { suggestionId: 'id', body: 'text' },
	'thread.resolve': { threadId: 'id' },
	'thread.reopen': { threadId: 'id' },
	'suggestion.accept': { suggestionId: 'id', stamp: 'text' },
	'suggestion.reject': { suggestionId: 'id' }
};

/** The op as sent, checked field by field; null when it is not one a device
 * could have queued. */
export function parseOp(raw: unknown): SyncOp | null {
	if (typeof raw !== 'object' || raw === null) return null;
	const value = raw as Record<string, unknown>;
	const fields = FIELDS[value.type as SyncOp['type']];
	if (!fields || !Object.hasOwn(FIELDS, value.type as string)) return null;
	const op: Record<string, unknown> = { type: value.type };
	for (const [name, kind] of Object.entries({ id: 'id', storyId: 'id', ...fields })) {
		const field = value[name];
		if (kind.endsWith('?') && (field === undefined || field === null)) {
			op[name] = kind === 'id?' ? null : undefined;
			continue;
		}
		if (typeof field !== 'string') return null;
		if (kind.startsWith('id') ? !isUuid(field) : field.includes('\u0000')) return null;
		op[name] = field;
	}
	const title = op.title as string | undefined;
	if (title !== undefined && title.length > MAX_TITLE) return null;
	if (typeof op.seen === 'string' && op.seen.length > MAX_TITLE) return null;
	if (typeof op.body === 'string' && op.body.length > MAX_COMMENT_LENGTH) return null;
	if (op.stamp === '') return null;
	return op as SyncOp;
}

type Outcome = { result: Omit<OpResult, 'id'>; after?: () => Promise<void> };
const applied: Outcome = { result: { status: 'applied' } };
const outcome = (status: OpResult['status'], message: string, extra = {}): Outcome => ({
	result: { status, message, ...extra }
});

/** Applies the ops in order. Stops at an op that failed for a reason that may
 * pass at once (the connection, a lock): the answers stop there, and the
 * device sends the rest again later. An op that failed otherwise is answered
 * failed, not recorded, and the rest go on. */
export async function applyOps(
	db: Database,
	writer: { id: string },
	ops: SyncOp[]
): Promise<{ results: OpResult[] }> {
	const results: OpResult[] = [];
	// The scenes, chapters, threads and suggestions of ops that failed: a later
	// op naming one would act on a state the writer never left it in, so it
	// fails too and goes again, in order, with them.
	const held = new Set<string>();
	const failed = (op: SyncOp) => {
		for (const id of refs(op)) held.add(id);
		results.push(
			answer(op, {
				status: 'failed',
				message:
					'A change made offline could not be applied right now. It is kept on this device and tried again later.'
			})
		);
	};
	for (const op of ops) {
		if (refs(op).some((id) => held.has(id))) {
			failed(op);
			continue;
		}
		let after: (() => Promise<void>) | undefined;
		try {
			const result = await db.transaction(async (tx) => {
				const key = and(eq(syncOps.ownerId, writer.id), eq(syncOps.opId, op.id));
				const [claimed] = await tx
					.insert(syncOps)
					.values({ ownerId: writer.id, opId: op.id, storyId: op.storyId })
					.onConflictDoNothing()
					.returning({ opId: syncOps.opId });
				if (!claimed) {
					const [done] = await tx.select({ result: syncOps.result }).from(syncOps).where(key);
					// Its answer was cleared with age (purgeSyncRecords); it was applied once.
					return (done.result as OpResult | null) ?? answer(op, applied.result);
				}
				const done = await applyOp(tx, db, writer, op);
				after = done.after;
				const result = answer(op, done.result);
				await tx.update(syncOps).set({ result }).where(key);
				return result;
			});
			results.push(result);
		} catch (err) {
			logEvent('error', 'sync_op_failed', { type: op.type, ...errorFields(err) });
			if (isTransientDbError(err)) break;
			// Its transaction rolled back, so nothing is recorded: sent again
			// once the cause is fixed, it applies. The rest go on meanwhile.
			failed(op);
			continue;
		}
		// After the commit: a mention rebuild or an email for a change that
		// rolled back would be wrong.
		// shortcut: runs only on the request that applied the op, so a lost answer
		// (the resend gets the recorded result) never sends the email or rebuild;
		// queue it as a job inside the op's transaction if that is ever reported.
		await after?.().catch((err) =>
			logEvent('error', 'sync_op_follow_up_failed', { type: op.type, ...errorFields(err) })
		);
	}
	return { results };
}

// The ids an op acts on or places against, a device-made one included.
function refs(op: SyncOp): string[] {
	return Object.entries(op).flatMap(([key, value]) =>
		key !== 'id' && key !== 'storyId' && key.endsWith('Id') && typeof value === 'string'
			? [value]
			: []
	);
}

// An op not applied gives back the words it carried, so the device keeps them.
function answer(op: SyncOp, result: Omit<OpResult, 'id'>): OpResult {
	if (result.status === 'applied') return { id: op.id, ...result };
	const body = 'body' in op ? { body: op.body } : {};
	const title = 'title' in op && op.title !== undefined ? { title: op.title } : {};
	return { id: op.id, ...result, ...body, ...title };
}

// A scene by id: where it is and whether it is in the trash. other: the id is
// in use by a row the op cannot touch (another story's, another account's).
async function sceneState(tx: Database, storyId: string, sceneId: string) {
	const [row] = await tx
		.select({ storyId: scenes.storyId, deletedAt: scenes.deletedAt })
		.from(scenes)
		.where(eq(scenes.id, sceneId));
	if (!row) return 'gone' as const;
	if (row.storyId !== storyId) return 'other' as const;
	return row.deletedAt ? ('trash' as const) : ('live' as const);
}

async function chapterState(tx: Database, storyId: string, chapterId: string) {
	const [row] = await tx
		.select({ storyId: chapters.storyId })
		.from(chapters)
		.where(eq(chapters.id, chapterId));
	if (!row) return 'gone' as const;
	return row.storyId === storyId ? ('live' as const) : ('other' as const);
}

const NOT_FOUND = 'This change could not be applied: what it changes is not in this story.';
const quoted = (text: string) => `“${teaser(text)}”`;

// Where the text of a scene merged away lives now: merged_into followed to the
// first live scene; null when the chain ends in the trash or deleted for good;
// undefined for a scene not merged away. A scene deleted for good has no row:
// its merge is read from the events recorded for it (a restore undoes one).
// shortcut: activity events are purged after 90 days (ACTIVITY_EVENT_DAYS), so a
// scene merged away longer ago is made again; record the merge on the deletion if
// devices may stay offline that long.
async function mergedEnd(
	tx: Database,
	ownerId: string,
	storyId: string,
	sceneId: string,
	state: 'trash' | 'gone'
): Promise<{ id: string; title: string | null } | null | undefined> {
	if (state === 'gone') {
		const [last] = await tx
			.select({ action: activityEvents.action })
			.from(activityEvents)
			.where(
				and(
					eq(activityEvents.ownerId, ownerId),
					eq(activityEvents.itemKind, 'scene'),
					eq(activityEvents.itemId, sceneId),
					inArray(activityEvents.action, ['merged', 'restored'])
				)
			)
			.orderBy(desc(activityEvents.createdAt))
			.limit(1);
		return last?.action === 'merged' ? null : undefined;
	}
	const seen = new Set<string>();
	let id: string | null = sceneId;
	while (id && !seen.has(id)) {
		seen.add(id);
		const [row] = await tx
			.select({
				title: scenes.title,
				storyId: scenes.storyId,
				deletedAt: scenes.deletedAt,
				mergedInto: scenes.mergedInto
			})
			.from(scenes)
			.where(eq(scenes.id, id));
		if (!row || row.storyId !== storyId) return null;
		if (!row.deletedAt) return { id, title: row.title };
		if (!row.mergedInto) return id === sceneId ? undefined : null;
		id = row.mergedInto;
	}
	return null;
}

// A lifecycle helper's own check failed: the item changed between this op's
// checks and its write. Thrown, so the op rolls back and is answered failed;
// sent again, its checks see the new state.
function changedMeanwhile(): never {
	throw new Error('the item changed while the op was applied');
}

// db: for what runs after the commit, when tx is done.
async function applyOp(
	tx: Database,
	db: Database,
	writer: { id: string },
	op: SyncOp
): Promise<Outcome> {
	const [story] = await tx
		.select({ title: stories.title, live: storyIsLive().mapWith(Boolean) })
		.from(stories)
		.where(and(eq(stories.id, op.storyId), eq(stories.ownerId, writer.id)));
	if (!story) {
		// Deleted for good, or another account's: the words fit both.
		return outcome(
			'refused',
			'This story was deleted, or is not yours to change, so a change made offline was not applied.'
		);
	}
	if (!story.live) {
		return outcome(
			'refused',
			`“${story.title}” is in the trash, so a change made offline was not applied. Restore it and the change can be made again.`
		);
	}
	const { storyId } = op;
	const uid = writer.id;
	switch (op.type) {
		case 'chapter.create': {
			const state = await chapterState(tx, storyId, op.chapterId);
			if (state === 'other') return outcome('refused', NOT_FOUND);
			if (state === 'gone' && !(await createChapter(tx, uid, storyId, op.chapterId)))
				changedMeanwhile();
			if (op.title && !(await renameChapter(tx, uid, op.chapterId, op.title))) changedMeanwhile();
			return applied;
		}
		case 'chapter.rename': {
			const state = await chapterState(tx, storyId, op.chapterId);
			if (state === 'other') return outcome('refused', NOT_FOUND);
			if (state === 'gone') {
				return outcome(
					'skipped',
					`A chapter you renamed to ${quoted(op.title)} was deleted elsewhere, so the name was not kept. Its scenes are outside any chapter.`
				);
			}
			const [{ title: was }] = await tx
				.select({ title: chapters.title })
				.from(chapters)
				.where(eq(chapters.id, op.chapterId));
			if (!(await renameChapter(tx, uid, op.chapterId, op.title))) changedMeanwhile();
			// Renamed elsewhere meanwhile: the offline name wins, and the writer is told.
			if (op.seen !== undefined && (was ?? '') !== op.seen && (was ?? '') !== op.title) {
				return outcome(
					'changed',
					// Whole, not a teaser: the writer may want it back.
					`A chapter was renamed elsewhere to “${was || 'no name'}”. It now has the name you gave it offline, ${quoted(op.title)}.`
				);
			}
			return applied;
		}
		case 'chapter.move': {
			const state = await chapterState(tx, storyId, op.chapterId);
			if (state === 'other') return outcome('refused', NOT_FOUND);
			if (state === 'gone') {
				return outcome('skipped', 'A chapter you moved was deleted elsewhere.');
			}
			const placed = await placeChapter(tx, uid, op.chapterId, op.afterId);
			// Deleted between the check and the move: failed, and the next try says so.
			if (!placed) changedMeanwhile();
			if (placed.atEnd) {
				return outcome(
					'changed',
					'A chapter you moved is now at the end of the story: the chapter it followed was deleted elsewhere.'
				);
			}
			return applied;
		}
		case 'scene.create': {
			const state = await sceneState(tx, storyId, op.sceneId);
			if (state === 'other') return outcome('refused', NOT_FOUND);
			if (state !== 'gone') return applied;
			const chapter = op.chapterId === null ? null : await chapterState(tx, storyId, op.chapterId);
			if (chapter === 'other') return outcome('refused', NOT_FOUND);
			const chapterGone = chapter === 'gone';
			const made = await createScene(
				tx,
				uid,
				storyId,
				chapterGone ? null : op.chapterId,
				op.sceneId
			);
			if (!made) changedMeanwhile();
			return chapterGone
				? outcome(
						'changed',
						'The chapter of a scene you added was deleted elsewhere, so the scene is at the end of the story, outside any chapter.'
					)
				: applied;
		}
		case 'scene.move':
			return await moveScene(tx, op);
		case 'scene.trash': {
			const state = await sceneState(tx, storyId, op.sceneId);
			if (state === 'other') return outcome('refused', NOT_FOUND);
			if (state === 'live' && !(await trashScene(tx, uid, op.sceneId))) changedMeanwhile();
			return applied;
		}
		case 'scene.restore': {
			const state = await sceneState(tx, storyId, op.sceneId);
			if (state === 'other') return outcome('refused', NOT_FOUND);
			if (state === 'gone') {
				return outcome('skipped', 'A scene you restored was deleted for good elsewhere.');
			}
			if (state === 'live') return applied;
			if (!(await restoreScene(tx, uid, op.sceneId))) changedMeanwhile();
			return { ...applied, after: () => queueSceneMentions(op.sceneId) };
		}
		case 'scene.keep': {
			const state = await sceneState(tx, storyId, op.sceneId);
			if (state === 'other') return outcome('refused', NOT_FOUND);
			if (state === 'live') return applied;
			const merged = await mergedEnd(tx, uid, storyId, op.sceneId, state);
			// Merged into a scene still in the story: not brought back beside it,
			// which would put its text there twice. The text goes to the merged
			// scene as a copy to take from (mergedInto).
			if (merged) {
				return outcome(
					'changed',
					`A scene you changed offline was merged into ${merged.title ? `“${merged.title}”` : 'another scene'} elsewhere. If you changed its text offline, that text waits there as a second version: open the story to copy what you need from it.`,
					{ mergedInto: merged.id }
				);
			}
			// Merged into a scene since trashed or deleted for good, or merged away
			// and then deleted for good (which scene it went to is not recorded):
			// not brought back either. The text goes to this scene as sent, and its
			// own notice says where it is kept.
			if (merged === null) {
				return outcome(
					'skipped',
					'A scene you changed offline was merged into another scene elsewhere, so it was not brought back.'
				);
			}
			if (state === 'trash') {
				if (!(await restoreScene(tx, uid, op.sceneId))) changedMeanwhile();
				return {
					...outcome(
						'changed',
						'A scene you changed offline was moved to the trash elsewhere. It is back in the story, with your changes.'
					),
					after: () => queueSceneMentions(op.sceneId)
				};
			}
			const chapterLive =
				op.chapterId !== null && (await chapterState(tx, storyId, op.chapterId)) === 'live';
			const made = await createScene(
				tx,
				uid,
				storyId,
				chapterLive ? op.chapterId : null,
				op.sceneId
			);
			if (!made) changedMeanwhile();
			return outcome(
				'changed',
				'A scene you changed offline was deleted elsewhere. It was made again from your offline text.',
				{ recreated: true }
			);
		}
		case 'thread.reply': {
			const reply = await addComment(tx, {
				storyId,
				threadId: op.threadId,
				author: { userId: uid },
				body: op.body
			});
			if (!reply.ok) return replyNotKept(reply.reason, op.body);
			return {
				...applied,
				after: async () =>
					notifyThreadReviewers(db, op.threadId, {
						title: `${await shownNameOf(db, uid)} replied to your comment on "${story.title}"`,
						detail: teaser(op.body),
						threadId: op.threadId,
						commentId: reply.commentId
					})
			};
		}
		case 'suggestion.reply': {
			const thread = await ensureSuggestionThread(tx, {
				storyId,
				suggestionId: op.suggestionId
			});
			if (!thread.ok) return replyNotKept(thread.reason, op.body);
			const reply = await addComment(tx, {
				storyId,
				threadId: thread.threadId,
				author: { userId: uid },
				body: op.body
			});
			if (!reply.ok) return replyNotKept(reply.reason, op.body);
			return {
				result: { status: 'applied', threadId: thread.threadId },
				after: async () =>
					notifySuggestionDiscussion(
						db,
						{ suggestionId: op.suggestionId, threadId: thread.threadId },
						{
							title: `${await shownNameOf(db, uid)} replied on your suggested edit on "${story.title}"`,
							detail: teaser(op.body),
							threadId: thread.threadId,
							commentId: reply.commentId
						}
					)
			};
		}
		case 'thread.resolve':
		case 'thread.reopen': {
			const resolved = op.type === 'thread.resolve';
			if (await setThreadResolved(tx, uid, storyId, op.threadId, resolved)) return applied;
			return outcome(
				'skipped',
				`A comment you ${resolved ? 'resolved' : 'reopened'} was deleted elsewhere.`
			);
		}
		case 'suggestion.accept':
		case 'suggestion.reject': {
			const accept = op.type === 'suggestion.accept';
			const decided = await decideSuggestion(
				tx,
				uid,
				storyId,
				op.suggestionId,
				accept,
				undefined,
				accept ? op.stamp : undefined
			);
			if (!decided.ok) {
				return outcome(
					'skipped',
					`A suggestion you ${accept ? 'accepted' : 'rejected'} was not ${accept ? 'applied' : 'changed'}: ${decided.reason}`
				);
			}
			// The device's text never holds an offline accept: its scene text, sent
			// next on its own bases, meets the conflict check against the accept.
			const sceneId = decided.sceneId;
			if (!sceneId || decided.bodyMd === null) return applied;
			return { ...applied, after: () => queueSceneMentions(sceneId) };
		}
	}
}

// A reply that could not go in keeps its words in the message, so the writer
// can post it again.
function replyNotKept(reason: string, body: string): Outcome {
	return outcome('skipped', `Your reply ${quoted(body)} was not posted: ${reason}`);
}

// Puts the scene where the device had it, on top of the order the server has
// now: after its neighbour, or at the end of its chapter when the neighbour is
// not there; outside any chapter, at the end, when its chapter is gone.
async function moveScene(
	tx: Database,
	op: Extract<SyncOp, { type: 'scene.move' }>
): Promise<Outcome> {
	const { storyId } = op;
	const state = await sceneState(tx, storyId, op.sceneId);
	if (state === 'other') return outcome('refused', NOT_FOUND);
	if (state === 'gone') return outcome('skipped', 'A scene you moved was deleted elsewhere.');
	if (state === 'trash') {
		return outcome('skipped', 'A scene you moved was moved to the trash elsewhere.');
	}
	await lockStoryScenes(tx, storyId);
	const chapterRows = await tx
		.select({ id: chapters.id })
		.from(chapters)
		.where(eq(chapters.storyId, storyId))
		.orderBy(asc(chapters.position));
	const sceneRows = await tx
		.select({ id: scenes.id, chapterId: scenes.chapterId })
		.from(scenes)
		.where(and(eq(scenes.storyId, storyId), isNull(scenes.deletedAt)))
		.orderBy(asc(scenes.globalPosition));
	const others = sceneRows.filter((row) => row.id !== op.sceneId);
	const inChapter = (chapterId: string | null) =>
		others.filter((row) => row.chapterId === chapterId).map((row) => row.id);
	const order: SceneOrder = {
		chapters: chapterRows.map((chapter) => ({ id: chapter.id, sceneIds: inChapter(chapter.id) })),
		orphanSceneIds: inChapter(null)
	};
	const target =
		op.chapterId === null
			? order.orphanSceneIds
			: order.chapters.find((chapter) => chapter.id === op.chapterId)?.sceneIds;
	const list = target ?? order.orphanSceneIds;
	const missing = op.afterId !== null && !list.includes(op.afterId);
	const at =
		!target || missing ? list.length : op.afterId === null ? 0 : list.indexOf(op.afterId) + 1;
	list.splice(at, 0, op.sceneId);
	const moved = await applySceneOrder(tx, storyId, order);
	if (!moved.ok) throw new Error(`scene order refused under the lock: ${moved.reason}`);
	if (!target) {
		return outcome(
			'changed',
			'The chapter you moved a scene to was deleted elsewhere, so the scene is at the end of the story, outside any chapter.'
		);
	}
	if (missing) {
		return outcome(
			'changed',
			'A scene you moved is at the end of its chapter: the scene it followed was moved or deleted elsewhere.'
		);
	}
	return applied;
}
