import { and, asc, eq, inArray, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { scheduleObjectDeletions } from './assets.ts';
import { dropSceneAudio } from './tts/saved-audio.ts';
import { BY_WRITER, holdEventOwner, recordActivityEvent } from './activity-events.ts';
import {
	assistantChatMessages,
	assistantChatSummaries,
	assistantChats,
	chapters,
	characterStoryMemberships,
	characterStoryNotes,
	entityMentions,
	entityRelationships,
	exportArtifacts,
	loreStoryNotes,
	notes,
	placeStoryMemberships,
	placeStoryNotes,
	publicationAssets,
	publications,
	reviewComments,
	reviewers,
	reviewInvitations,
	reviewSuggestions,
	reviewThreads,
	revisions,
	sceneMarkers,
	scenes,
	stories,
	storyDrafts
} from './db/schema.ts';
import { deleteRefusedEdits } from './refused-edits.ts';

// The transaction handle drizzle passes to db.transaction's callback.
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

// Deletes a story and everything scoped to it, child-first, within a caller's
// transaction. Universe-scoped entities (characters, places, lore) are not the
// story's to delete; only the per-story overlays, memberships, and story-scoped
// relationship rows go. Shared by purgeStory and the account purge.
export async function deleteStoryWithin(tx: Tx, storyId: string): Promise<void> {
	// The scene rows are locked first, lowest id first: a mention rebuild holds
	// its scene row while it rewrites the scene's mentions, so deleting those
	// mentions before the scene would take the two in the opposite order.
	// Then the story and its chapters, in the order row-locks.ts sets.
	const sceneRows = await tx
		.select({ id: scenes.id })
		.from(scenes)
		.where(eq(scenes.storyId, storyId))
		.orderBy(asc(scenes.id))
		.for('update');
	await tx.select({ id: stories.id }).from(stories).where(eq(stories.id, storyId)).for('update');
	const chapterRows = await tx
		.select({ id: chapters.id })
		.from(chapters)
		.where(eq(chapters.storyId, storyId))
		.orderBy(asc(chapters.id))
		.for('update');
	const pubRows = await tx
		.select({ id: publications.id })
		.from(publications)
		.where(eq(publications.storyId, storyId));

	const sceneIds = sceneRows.map((row) => row.id);
	const pubIds = pubRows.map((row) => row.id);
	// Revisions and mentions are polymorphic (no FK); match by the ids of
	// this story's revisable items and scenes.
	const revisableIds = [...sceneIds, ...chapterRows.map((r) => r.id)];

	if (pubIds.length > 0) {
		await tx.delete(publicationAssets).where(inArray(publicationAssets.publicationId, pubIds));
	}
	await tx.delete(publications).where(eq(publications.storyId, storyId));
	// Saved drafts after the editions that may point at them.
	await tx.delete(storyDrafts).where(eq(storyDrafts.storyId, storyId));

	// Review rows before revisions and scenes: threads and suggestions
	// reference both, and guests are personal data that goes with the story.
	// Threads go first: a suggestion's discussion thread references it.
	const threadRows = await tx
		.select({ id: reviewThreads.id })
		.from(reviewThreads)
		.where(eq(reviewThreads.storyId, storyId));
	if (threadRows.length > 0) {
		await tx.delete(reviewComments).where(
			inArray(
				reviewComments.threadId,
				threadRows.map((row) => row.id)
			)
		);
	}
	await tx.delete(reviewThreads).where(eq(reviewThreads.storyId, storyId));
	await tx.delete(reviewSuggestions).where(eq(reviewSuggestions.storyId, storyId));
	const invitationRows = await tx
		.select({ id: reviewInvitations.id })
		.from(reviewInvitations)
		.where(eq(reviewInvitations.storyId, storyId));
	if (invitationRows.length > 0) {
		await tx.delete(reviewers).where(
			inArray(
				reviewers.invitationId,
				invitationRows.map((row) => row.id)
			)
		);
	}
	await tx.delete(reviewInvitations).where(eq(reviewInvitations.storyId, storyId));

	// The Assistant chat transcripts on this story.
	await tx.delete(assistantChatMessages).where(eq(assistantChatMessages.storyId, storyId));
	await tx.delete(assistantChatSummaries).where(eq(assistantChatSummaries.storyId, storyId));
	await tx.delete(assistantChats).where(eq(assistantChats.storyId, storyId));

	if (sceneIds.length > 0) {
		await tx.delete(sceneMarkers).where(inArray(sceneMarkers.sceneId, sceneIds));
		await tx
			.delete(entityMentions)
			.where(
				and(eq(entityMentions.sourceType, 'scene'), inArray(entityMentions.sourceId, sceneIds))
			);
	}
	if (revisableIds.length > 0) {
		await tx.delete(revisions).where(inArray(revisions.entityId, revisableIds));
		await deleteRefusedEdits(tx, revisableIds);
	}

	// Freeform story notes and their polymorphic revisions. A note can point at
	// a scene, so notes go before scenes.
	const noteRows = await tx.select({ id: notes.id }).from(notes).where(eq(notes.storyId, storyId));
	if (noteRows.length > 0) {
		const noteIds = noteRows.map((row) => row.id);
		await tx.delete(notes).where(eq(notes.storyId, storyId));
		// History after the rows: the notes are not locked above, so a save that
		// held one when the delete reached it may have written a revision or kept
		// a refused edit as it committed, and only a later statement sees those.
		// (The scenes are locked, so their history is all in place.)
		await tx
			.delete(revisions)
			.where(and(eq(revisions.entityType, 'note'), inArray(revisions.entityId, noteIds)));
		await deleteRefusedEdits(tx, noteIds);
	}

	// Saved speech audio is queued for the object sweep before its scenes go.
	await dropSceneAudio(tx, sceneIds);
	// Scenes reference chapters, so scenes first.
	await tx.delete(scenes).where(eq(scenes.storyId, storyId));
	await tx.delete(chapters).where(eq(chapters.storyId, storyId));

	await tx.delete(characterStoryNotes).where(eq(characterStoryNotes.storyId, storyId));
	await tx.delete(loreStoryNotes).where(eq(loreStoryNotes.storyId, storyId));
	await tx.delete(placeStoryNotes).where(eq(placeStoryNotes.storyId, storyId));
	await tx.delete(characterStoryMemberships).where(eq(characterStoryMemberships.storyId, storyId));
	await tx.delete(placeStoryMemberships).where(eq(placeStoryMemberships.storyId, storyId));
	// Only story-scoped relationship rows; universe-wide rows (story_id null)
	// belong to the universe and stay.
	await tx.delete(entityRelationships).where(eq(entityRelationships.storyId, storyId));

	await tx.delete(stories).where(eq(stories.id, storyId));
}

// Hard-deletes a story in the trash, with no owner check, for the trash purge
// and for deleting it for good from the dashboard. Nothing happens, and false
// comes back, when the story is no longer in the trash (a restore got there
// first) or, with dueAfterDays, has not been there that long: the scheduled
// purge read its list before the lock. The stored export files of the story's
// editions, whose rows cascade away with the publications, are queued for the
// deferred object sweep. The images the story alone used are not touched
// here: the nightly unused image sweep (sweepUnusedAssets) marks them and
// frees them once they have stayed unused long enough.
export async function purgeStory(
	db: Database,
	storyId: string,
	// byWriter: the writer deleted it for good, which goes in their activity
	// log; the scheduled purge does not.
	options: { dueAfterDays?: number; byWriter?: boolean } = {}
): Promise<boolean> {
	return db.transaction(async (tx) => {
		// The event's share on the owner's row before anything else, as the
		// account purge takes the owner first.
		if (options.byWriter) {
			const [owner] = await tx
				.select({ id: stories.ownerId })
				.from(stories)
				.where(eq(stories.id, storyId));
			if (owner) await holdEventOwner(tx, owner.id);
		}
		// The scenes before the story row, the order row-locks.ts sets; the
		// story row is then read under its lock, so a restore either finished
		// before this (deleted_at is null, nothing is purged) or waits for it.
		await tx
			.select({ id: scenes.id })
			.from(scenes)
			.where(eq(scenes.storyId, storyId))
			.orderBy(asc(scenes.id))
			.for('update');
		const [row] = await tx
			.select({
				deletedAt: stories.deletedAt,
				due: trashedFor(stories.deletedAt, options.dueAfterDays)
			})
			.from(stories)
			.where(eq(stories.id, storyId))
			.for('update');
		if (!row?.deletedAt || !row.due) return false;
		if (options.byWriter) {
			await recordActivityEvent(tx, {
				...BY_WRITER,
				action: 'destroyed',
				itemKind: 'story',
				itemId: storyId
			});
		}
		await purgeStoryWithin(tx, storyId);
		return true;
	});
}

// Whether a row's deleted_at is at least `days` ago; always true without days.
export function trashedFor(deletedAt: AnyColumn, days?: number): SQL<boolean> {
	return days === undefined
		? sql<boolean>`true`
		: sql<boolean>`coalesce(${deletedAt} <= now() - make_interval(days => ${days}), false)`;
}

async function purgeStoryWithin(tx: Tx, storyId: string): Promise<void> {
	// Capture the edition export keys before the rows cascade away.
	const artifactRows = await tx
		.select({ storageKey: exportArtifacts.storageKey, ownerId: publications.ownerId })
		.from(exportArtifacts)
		.innerJoin(publications, eq(exportArtifacts.publicationId, publications.id))
		.where(eq(publications.storyId, storyId));
	await deleteStoryWithin(tx, storyId);
	await scheduleObjectDeletions(tx, artifactRows);
}
