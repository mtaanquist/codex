import { and, asc, eq, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { queueObjectRemovals, removeQueuedObjects, type AssetObjectStore } from './assets.ts';
import {
	assets,
	entitySuggestions,
	assistantChatMessages,
	assistantChatSummaries,
	assistantChats,
	exportArtifacts,
	notes,
	notifications,
	pendingObjectDeletions,
	publications,
	reviewComments,
	reviewers,
	reviewSuggestions,
	revisions,
	sceneAudioChunks,
	sessions,
	syncDeletions,
	syncOps,
	totpRecoveryCodes,
	universes,
	userTotp,
	users,
	userExports,
	authTokens,
	webauthnCredentials
} from './db/schema.ts';
import { purgeUniverseWithin } from './universe-lifecycle.ts';
import { deleteRefusedEdits } from './refused-edits.ts';
import { isDeadlock, isForeignKeyViolation } from './db-errors.ts';
import { consumeToken, reserveToken, revokeTokens } from './tokens.ts';
import { revokeAllGrants } from './mcp/oauth.ts';

const GRACE_DAYS = 7;
const GRACE_MS = GRACE_DAYS * 24 * 60 * 60 * 1000;

export const DELETION_GRACE_DAYS = GRACE_DAYS;

// Schedules self-service deletion: the account is deactivated at once (the
// sign-in and session gates block on the schedule itself, and live sessions
// drop) and its public editions taken down right away, with the hard purge
// deferred by the grace window. suspendedAt stays untouched - that column
// belongs to admin suspension, so cancelling a deletion can never lift one.
// Returns the id of a reserved cancellation token for the emailed link.
export async function scheduleAccountDeletion(db: Database, userId: string): Promise<string> {
	return db.transaction(async (tx) => {
		const scheduled = new Date(Date.now() + GRACE_MS);
		await tx.update(users).set({ deletionScheduledAt: scheduled }).where(eq(users.id, userId));
		await tx
			.update(sessions)
			.set({ revokedAt: sql`now()` })
			.where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
		// Outside apps and unused sign-in links go with the sessions;
		// cancelling the deletion does not bring them back.
		await revokeAllGrants(tx, userId);
		await revokeTokens(tx, userId, 'sign_in');
		// Public editions come down immediately - the public-facing erasure must
		// be prompt even though the rows are purged after the grace window.
		// Every edition is marked, those already taken down too, so restoring a
		// takedown later never puts one back up (see restorePublication).
		await tx
			.update(publications)
			.set({
				removedAt: sql`coalesce(${publications.removedAt}, now())`,
				hiddenByAccountDeletion: true
			})
			.where(eq(publications.ownerId, userId));
		// In the same transaction, so no account is scheduled without its cancel
		// link; the caller queues the email with it after the commit.
		return reserveToken(tx, userId, 'deletion_cancel', GRACE_DAYS * 24 * 60);
	});
}

// Cancels a scheduled deletion if the token is valid, reactivating the account
// unless an admin suspension stands. Editions stay down (the user can
// republish, since these removals carry no takedown reason); restoring them
// is not automatic.
export async function cancelAccountDeletion(db: Database, token: string): Promise<boolean> {
	const userId = await consumeToken(db, 'deletion_cancel', token);
	if (!userId) return false;
	// No row when the purge ran in between: there is no account left to keep.
	const [row] = await db
		.update(users)
		.set({ deletionScheduledAt: null })
		.where(eq(users.id, userId))
		.returning({ id: users.id });
	return Boolean(row);
}

// The admin's way to rescue an account from a pending deletion (the user's
// own way is the emailed link). Clears only the schedule; a suspension is
// its own decision.
export async function adminCancelDeletion(db: Database, userId: string): Promise<boolean> {
	const [row] = await db
		.update(users)
		.set({ deletionScheduledAt: null })
		.where(and(eq(users.id, userId), isNotNull(users.deletionScheduledAt)))
		.returning({ id: users.id });
	return Boolean(row);
}

// Accounts whose grace window has elapsed and are due for the hard purge.
export async function listAccountsDueForPurge(db: Database): Promise<string[]> {
	const rows = await db
		.select({ id: users.id })
		.from(users)
		.where(and(isNotNull(users.deletionScheduledAt), lte(users.deletionScheduledAt, sql`now()`)));
	return rows.map((row) => row.id);
}

// Hard-deletes an account and everything it owns, in one transaction in dependency
// order, queueing every bucket object as due at once (removed after the commit, or by
// the next object sweep). requireSchedule (the scheduled purge) aborts when a
// cancellation raced the worker; admin deletion skips that check.
export async function purgeAccount(
	db: Database,
	userId: string,
	store: AssetObjectStore | null,
	options: { requireSchedule?: boolean } = {}
): Promise<void> {
	const purgeOnce = () =>
		db.transaction(async (tx) => {
			// The schedule is checked again under the row lock: a cancellation either ran first
			// (skip) or waits for the commit. The lock comes first either way, as every storage path
			// locks the account before asset rows (see lockStorageOwners); no key update lets
			// foreign-key checks through until the row is deleted.
			const [account] = await tx
				.select({ scheduledAt: users.deletionScheduledAt })
				.from(users)
				.where(eq(users.id, userId))
				.for('no key update');
			if (!account) return null;
			if (options.requireSchedule && !account.scheduledAt) return null;

			// The bucket keys, read under the lock so an image uploaded while the
			// purge waited is in them, including the stored export files of the
			// account's editions (their rows cascade with publications) and its
			// export archives.
			const assetRows = await tx
				.select({ storageKey: assets.storageKey })
				.from(assets)
				.where(eq(assets.ownerId, userId));
			const artifactRows = await tx
				.select({ storageKey: exportArtifacts.storageKey })
				.from(exportArtifacts)
				.innerJoin(publications, eq(exportArtifacts.publicationId, publications.id))
				.where(eq(publications.ownerId, userId));
			// Deleted here rather than by the user cascade, so the rows are locked
			// before their keys are queued, in id order as dropExports takes them.
			// Pending builds too: one finishing meanwhile then updates no row and
			// queues its own archive.
			const userExportRows = await tx
				.delete(userExports)
				.where(
					inArray(
						userExports.id,
						tx
							.select({ id: userExports.id })
							.from(userExports)
							.where(eq(userExports.ownerId, userId))
							.orderBy(asc(userExports.id))
							.for('update')
					)
				)
				.returning({ storageKey: userExports.storageKey });
			const keys = [
				...assetRows.map((row) => row.storageKey),
				...artifactRows.map((row) => row.storageKey),
				...userExportRows.flatMap((row) => (row.storageKey ? [row.storageKey] : []))
			];

			// Each universe purges through the shared cascade (stories first, then
			// entities, history, categories, relation types, and assets).
			const universeRows = await tx
				.select({ id: universes.id })
				.from(universes)
				.where(eq(universes.ownerId, userId));
			for (const universe of universeRows) await purgeUniverseWithin(tx, universe.id);

			// Notes that belong to no universe, with their history after the rows, as
			// the universe purge takes its own.
			const looseNotes = await tx
				.delete(notes)
				.where(eq(notes.ownerId, userId))
				.returning({ id: notes.id });
			const looseIds = looseNotes.map((row) => row.id);
			if (looseIds.length > 0) {
				await tx
					.delete(revisions)
					.where(and(eq(revisions.entityType, 'note'), inArray(revisions.entityId, looseIds)));
				await deleteRefusedEdits(tx, 'note', looseIds);
			}

			// Saved speech audio: the scene purges above queued their chunks (after
			// locking the scenes, so none saved meanwhile is missed); any row left
			// goes here too.
			const audioRows = await tx
				.delete(sceneAudioChunks)
				.where(eq(sceneAudioChunks.userId, userId))
				.returning({ storageKey: sceneAudioChunks.storageKey });
			keys.push(...audioRows.map((row) => row.storageKey));
			// Files waiting out their delay in the queue (already deleted images and
			// editions, and the audio just queued) go now too.
			const queuedRows = await tx
				.select({ storageKey: pendingObjectDeletions.storageKey })
				.from(pendingObjectDeletions)
				.where(eq(pendingObjectDeletions.ownerId, userId));
			keys.push(...queuedRows.map((row) => row.storageKey));
			await queueObjectRemovals(
				tx,
				keys.map((storageKey) => ({ storageKey, ownerId: userId }))
			);

			// Account-level assets (avatars) sit outside any universe.
			await tx.delete(assets).where(eq(assets.ownerId, userId));

			// Reviews this account left on other people's stories: the author keeps
			// the thread, but the identity is erased.
			const erased = await tx
				.update(reviewers)
				.set({ userId: null, displayName: 'Deleted account', email: null })
				.where(eq(reviewers.userId, userId))
				.returning({ id: reviewers.id });
			// Stamped (sync_stamp), so the authors' offline copies lose the name too.
			const reviewerIds = erased.map((row) => row.id);
			if (reviewerIds.length > 0) {
				await tx
					.update(reviewComments)
					.set({ authorReviewerId: sql`${reviewComments.authorReviewerId}` })
					.where(inArray(reviewComments.authorReviewerId, reviewerIds));
				await tx
					.update(reviewSuggestions)
					.set({ reviewerId: sql`${reviewSuggestions.reviewerId}` })
					.where(inArray(reviewSuggestions.reviewerId, reviewerIds));
			}

			// Assistant chat transcripts the user holds anywhere (their own stories'
			// transcripts already went with the universes above; this is the
			// belt-and-braces sweep by user).
			await tx.delete(assistantChatMessages).where(eq(assistantChatMessages.userId, userId));
			await tx.delete(assistantChatSummaries).where(eq(assistantChatSummaries.userId, userId));
			await tx.delete(assistantChats).where(eq(assistantChats.userId, userId));

			// Those from a details read hang on no universe.
			await tx.delete(entitySuggestions).where(eq(entitySuggestions.ownerId, userId));

			await tx.delete(authTokens).where(eq(authTokens.userId, userId));
			await tx.delete(totpRecoveryCodes).where(eq(totpRecoveryCodes.userId, userId));
			await tx.delete(userTotp).where(eq(userTotp.userId, userId));
			await tx.delete(webauthnCredentials).where(eq(webauthnCredentials.userId, userId));
			await tx.delete(notifications).where(eq(notifications.userId, userId));
			await tx.delete(sessions).where(eq(sessions.userId, userId));
			// After the purges above, which record their deletions here.
			await tx.delete(syncDeletions).where(eq(syncDeletions.ownerId, userId));
			await tx.delete(syncOps).where(eq(syncOps.ownerId, userId));
			await tx.delete(users).where(eq(users.id, userId));
			return keys;
		});
	// A row that refers to the account and was added while the purge ran (a
	// new universe, say) makes the final delete fail; the next attempt lists
	// it too. The account row is not locked against such inserts, since they
	// take it after rows the purge locks later (see lock-order.test.ts). A
	// deadlock (with the export sweep, say) is retried the same way.
	let purged: Awaited<ReturnType<typeof purgeOnce>>;
	for (let attempt = 1; ; attempt++) {
		try {
			purged = await purgeOnce();
			break;
		} catch (err) {
			if (attempt >= 3 || !(isForeignKeyViolation(err) || isDeadlock(err))) throw err;
		}
	}

	// Only sweep the bucket if the account was actually purged (not cancelled
	// by the locked re-check). Removed at once rather than left to the sweep:
	// this is the owner's erasure. A failure stays queued for the sweep.
	if (purged && store) await removeQueuedObjects(db, store, purged, 'purge.object_failed');
}
