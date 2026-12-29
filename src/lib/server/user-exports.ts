import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, lt, sql, type SQL } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { errorFields, logEvent } from './log.ts';
import { stories, universes, userExports } from './db/schema.ts';
import {
	ASSET_PREFIX_DEFAULT,
	queueObjectRemovals,
	removeQueuedObjects,
	scheduleObjectDeletions,
	type AssetObjectStore
} from './assets.ts';
import {
	bucketAssetLoader,
	buildAccountExport,
	buildStoryZip,
	buildUniverseExport,
	gatherDrafts,
	gatherSceneFronts,
	gatherStory,
	type AssetLoader
} from './export.ts';
import { buildEpub } from './epub.ts';
import { reviewLoader } from './export-reviews.ts';
import { effectiveLanguage } from '../writing-languages.ts';
import { storyPageSetup } from './page-setup.ts';
import { storySeriesPlace } from './series.ts';
import { withLibraryEntries } from './library-file.ts';
import { uploadZip, type ZipArchive, type ZipEntry } from './zip-stream.ts';

// User-requested exports (account, story, or universe archive, or a story
// EPUB). The build runs in the worker, never on the web request path, and
// streams into the asset bucket as it is written, so one large export cannot
// freeze the instance. The owner downloads it from /exports/[id].

export type ExportScope = 'account' | 'story' | 'universe' | 'library';
export type ExportFormat = 'zip' | 'epub';

// How long a finished export stays downloadable before it is swept.
const EXPORT_TTL_HOURS = 24;
// At most this many exports per owner survive; requesting another sweeps the
// oldest. Expired ones go in the daily object sweep (dropExpiredExports).
const MAX_EXPORTS_PER_OWNER = 10;
// A build still pending after this long is taken as dead: a worker killed
// mid-build (out of memory, say) never reaches the code that marks it failed.
// Longer than one run may take (LONG_JOB_OPTIONS) after waiting for another.
const STALE_EXPORT_HOURS = 13;

export type ExportRow = typeof userExports.$inferSelect;

const CONTENT_TYPE: Record<ExportFormat, string> = {
	zip: 'application/zip',
	epub: 'application/epub+zip'
};

export type RequestExportInput = {
	scope: ExportScope;
	targetId?: string | null;
	format: ExportFormat;
};

// Validate the request belongs to the owner, then record a pending row. The
// caller enqueues the worker job and marks the row failed if the enqueue fails.
export async function requestExport(
	db: Database,
	ownerId: string,
	input: RequestExportInput
): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
	if (input.scope === 'account' || input.scope === 'library') {
		if (input.format !== 'zip') return { ok: false, reason: 'Account exports are zip only.' };
	} else if (input.scope === 'universe') {
		if (input.format !== 'zip') return { ok: false, reason: 'Universe exports are zip only.' };
		if (!input.targetId) return { ok: false, reason: 'No universe given.' };
		const [row] = await db
			.select({ id: universes.id })
			.from(universes)
			.where(
				and(
					eq(universes.id, input.targetId),
					eq(universes.ownerId, ownerId),
					isNull(universes.deletedAt)
				)
			);
		if (!row) return { ok: false, reason: 'That universe does not exist.' };
	} else {
		if (!input.targetId) return { ok: false, reason: 'No story given.' };
		// Unlike the universe branch, no trashed-universe filter: an export is
		// the safety net, so a story stays exportable while its universe sits
		// in the trash.
		const [row] = await db
			.select({ id: stories.id })
			.from(stories)
			.where(and(eq(stories.id, input.targetId), eq(stories.ownerId, ownerId)));
		if (!row) return { ok: false, reason: 'That story does not exist.' };
	}

	const expiresAt = new Date(Date.now() + EXPORT_TTL_HOURS * 3_600_000);
	const [created] = await db
		.insert(userExports)
		.values({
			ownerId,
			scope: input.scope,
			targetId: input.targetId ?? null,
			format: input.format,
			status: 'pending',
			expiresAt
		})
		.returning({ id: userExports.id });
	return { ok: true, id: created.id };
}

// Marks a pending export failed, used when the worker enqueue itself fails so
// the row does not sit pending forever. (The enqueue lives in the page action,
// not here, so this module stays importable by the worker.)
export async function markExportFailed(
	db: Database,
	exportId: string,
	reason: string
): Promise<void> {
	await db
		.update(userExports)
		.set({ status: 'failed', error: reason })
		.where(and(eq(userExports.id, exportId), eq(userExports.status, 'pending')));
}

// Fails exports left pending past STALE_EXPORT_HOURS, for one owner or all.
// Returns how many it failed.
export async function failStaleExports(db: Database, ownerId?: string): Promise<number> {
	const cutoff = new Date(Date.now() - STALE_EXPORT_HOURS * 3_600_000);
	const conditions = [eq(userExports.status, 'pending'), lt(userExports.createdAt, cutoff)];
	if (ownerId) conditions.push(eq(userExports.ownerId, ownerId));
	// Rows locked in id order, as dropExports and the account purge take them.
	const failed = await db
		.update(userExports)
		.set({ status: 'failed', error: 'The export did not finish. Try again.' })
		.where(
			inArray(
				userExports.id,
				db
					.select({ id: userExports.id })
					.from(userExports)
					.where(and(...conditions))
					.orderBy(asc(userExports.id))
					.for('update')
			)
		)
		.returning({ id: userExports.id });
	return failed.length;
}

// The archive of a build whose row was dropped, so no run can use it: queued
// for the sweep, or removed now when the queue cannot take it, or its key
// logged when that fails too.
async function discardArchive(
	db: Database,
	store: AssetObjectStore,
	archive: { storageKey: string; ownerId: string }
): Promise<void> {
	const key = archive.storageKey;
	await queueObjectRemovals(db, [archive]).catch(async (error) => {
		logEvent('error', 'export.queue_failed', { key, ...errorFields(error) });
		await store.remove(key).catch((removeError) => {
			logEvent('error', 'export.orphaned', { key, ...errorFields(removeError) });
		});
	});
}

// Builds the requested export and stores it in the bucket, run by the worker.
// Returns the owner id on success so the caller can notify them. A null store
// (asset storage not configured) fails the row rather than leaving it pending.
export async function runUserExport(
	db: Database,
	exportId: string,
	store: AssetObjectStore | null,
	prefix = ASSET_PREFIX_DEFAULT
): Promise<{ ok: true; ownerId: string; missingImages: number } | { ok: false; reason: string }> {
	const [row] = await db.select().from(userExports).where(eq(userExports.id, exportId));
	if (!row) return { ok: false, reason: 'That export no longer exists.' };
	if (row.status !== 'pending') return { ok: false, reason: 'That export has already run.' };
	if (!store) {
		const reason = 'File storage is not set up on this server.';
		await markExportFailed(db, row.id, reason);
		return { ok: false, reason };
	}

	let uploaded: { storageKey: string; ownerId: string } | null = null;
	const missing = new Set<string>();
	try {
		const bucketAssets = bucketAssetLoader(db, row.ownerId);
		const loadAssets: AssetLoader = async (ids) => {
			const loaded = await bucketAssets(ids);
			const found = new Set(loaded.map((asset) => asset.id));
			for (const id of ids) if (!found.has(id)) missing.add(id);
			return loaded;
		};
		let built: ZipArchive | null = null;

		if (row.scope === 'account') {
			built = await buildAccountExport(db, row.ownerId, loadAssets, reviewLoader(db));
		} else if (row.scope === 'library') {
			// Built below, while its rows wait on disk.
		} else if (row.scope === 'universe') {
			const [universe] = await db
				.select()
				.from(universes)
				.where(and(eq(universes.id, row.targetId!), eq(universes.ownerId, row.ownerId)));
			if (!universe) throw new Error('universe not found');
			built = await buildUniverseExport(db, universe, loadAssets);
		} else {
			const [found] = await db
				.select({ story: stories, universeLanguage: universes.language })
				.from(stories)
				.innerJoin(universes, eq(stories.universeId, universes.id))
				.where(and(eq(stories.id, row.targetId!), eq(stories.ownerId, row.ownerId)));
			if (!found) throw new Error('story not found');
			const { story, universeLanguage } = found;
			const content = await gatherStory(db, story);
			built =
				row.format === 'epub'
					? await buildEpub(
							story,
							content,
							loadAssets,
							story.coverAssetId,
							await storyPageSetup(db, story.id),
							effectiveLanguage(story.language, universeLanguage) ?? undefined
						)
					: await buildStoryZip(
							story,
							{
								...content,
								drafts: await gatherDrafts(db, story.id),
								series: await storySeriesPlace(db, story.id),
								sceneFronts: await gatherSceneFronts(db, story.id)
							},
							loadAssets
						);
		}

		// Safari unpacks what it knows to be a zip.
		const contentType =
			row.scope === 'library' ? 'application/octet-stream' : CONTENT_TYPE[row.format];
		// A fresh key per run, queued before the upload with the usual wait, which
		// outlasts any build. The sweep keeps (and unqueues) it if a row points at
		// it by then, and removes it otherwise: the archive of a run that was
		// killed, failed or overwritten by an overlapping run is never leaked.
		const storageKey = `${prefix}/exports/${row.ownerId}/${row.id}-${randomUUID()}.${row.format}`;
		// shortcut: a build running longer than the wait could have its archive
		// swept before its row is marked ready; builds take minutes, the wait at
		// least a day, so this needs a requeue at ready time only if that changes.
		await scheduleObjectDeletions(db, [{ storageKey, ownerId: row.ownerId }]);
		const upload = (entries: ZipEntry[]) => uploadZip(store, storageKey, entries, contentType);
		const byteSize = built
			? await upload(built.entries)
			: await withLibraryEntries(db, row.ownerId, loadAssets, upload);
		uploaded = { storageKey, ownerId: row.ownerId };
		const updated = await db
			.update(userExports)
			.set({
				status: 'ready',
				// Clears a stale sweep's note when a slow build finishes after all.
				error: null,
				storageKey,
				filename: built?.filename ?? 'library.codex',
				contentType,
				byteSize
			})
			.where(eq(userExports.id, row.id))
			.returning({ id: userExports.id });
		// The row was dropped (pruned, or its account purged) while the build ran:
		// nothing points at the archive, so it goes with the next sweep.
		if (updated.length === 0) {
			await discardArchive(db, store, uploaded);
			return { ok: false, reason: 'export removed during build' };
		}
		return { ok: true, ownerId: row.ownerId, missingImages: missing.size };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		// The ready update may have committed with only its reply lost: the
		// export is ready then. Otherwise the archive waits in the queue.
		const archive = uploaded;
		if (archive) {
			const ready = await db
				.select({ storageKey: userExports.storageKey })
				.from(userExports)
				.where(eq(userExports.id, row.id))
				.then(([current]) => current?.storageKey === archive.storageKey)
				.catch(() => false);
			if (ready) return { ok: true, ownerId: row.ownerId, missingImages: missing.size };
		}
		// Pending only, so a failed run never overwrites another run's ready row.
		await db
			.update(userExports)
			.set({ status: 'failed', error: reason })
			.where(and(eq(userExports.id, row.id), eq(userExports.status, 'pending')));
		return { ok: false, reason };
	}
}

// The owner-gated row for the download route: ready, owned, and not expired.
export async function exportForDownload(
	db: Database,
	exportId: string,
	userId: string
): Promise<ExportRow | null> {
	const [row] = await db
		.select()
		.from(userExports)
		.where(
			and(
				eq(userExports.id, exportId),
				eq(userExports.ownerId, userId),
				eq(userExports.status, 'ready')
			)
		);
	if (!row || !row.storageKey) return null;
	if (row.expiresAt && row.expiresAt.getTime() < Date.now()) return null;
	return row;
}

// The owner's recent exports for one scope (and target), newest first, for the
// page that requests them. Stale pending rows are failed first, so the page
// never shows a build that will not finish as still running.
export async function listUserExports(
	db: Database,
	ownerId: string,
	filter: { scope: ExportScope; targetId?: string | null }
): Promise<ExportRow[]> {
	await failStaleExports(db, ownerId);
	const conditions = [eq(userExports.ownerId, ownerId), eq(userExports.scope, filter.scope)];
	conditions.push(
		filter.targetId ? eq(userExports.targetId, filter.targetId) : isNull(userExports.targetId)
	);
	return db
		.select()
		.from(userExports)
		.where(and(...conditions))
		.orderBy(desc(userExports.createdAt))
		.limit(5);
}

// Deletes the matching export rows and, in the same transaction, queues their
// archives for removal, so a failed or interrupted removal is retried by the
// object sweep. Returns the queued keys.
async function dropExports(db: Database, where: SQL): Promise<string[]> {
	return db.transaction(async (tx) => {
		// Locked in id order first, so two overlapping drops cannot deadlock.
		const locked = await tx
			.select({ id: userExports.id })
			.from(userExports)
			.where(where)
			.orderBy(asc(userExports.id))
			.for('update');
		if (locked.length === 0) return [];
		const rows = await tx
			.delete(userExports)
			.where(
				inArray(
					userExports.id,
					locked.map((row) => row.id)
				)
			)
			.returning({ ownerId: userExports.ownerId, storageKey: userExports.storageKey });
		const objects = rows.flatMap(({ ownerId, storageKey }) =>
			storageKey ? [{ storageKey, ownerId }] : []
		);
		await queueObjectRemovals(tx, objects);
		return objects.map((object) => object.storageKey);
	});
}

// Removes the owner's expired and over-limit exports, deleting their stored
// objects too. Run by the worker after a build.
export async function pruneOwnerExports(
	db: Database,
	store: AssetObjectStore,
	ownerId: string
): Promise<void> {
	const rows = await db
		.select({ id: userExports.id, expiresAt: userExports.expiresAt })
		.from(userExports)
		.where(eq(userExports.ownerId, ownerId))
		.orderBy(desc(userExports.createdAt));
	const now = Date.now();
	const doomed = rows.filter(
		(row, index) =>
			index >= MAX_EXPORTS_PER_OWNER || (row.expiresAt != null && row.expiresAt.getTime() < now)
	);
	if (doomed.length === 0) return;
	const keys = await dropExports(
		db,
		inArray(
			userExports.id,
			doomed.map((row) => row.id)
		)
	);
	await removeQueuedObjects(db, store, keys, 'export.prune_failed');
}

// Every owner's expired exports, for the daily object sweep, which then
// removes their queued archives. Covers owners who never export again.
export async function dropExpiredExports(db: Database): Promise<number> {
	return (await dropExports(db, lt(userExports.expiresAt, sql`now()`))).length;
}
