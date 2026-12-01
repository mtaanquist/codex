import { sql, type SQL } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { scheduleObjectDeletions } from './assets.ts';
import { releaseStorage } from './quotas.ts';
import { errorFields, logEvent } from './log.ts';
import { isForeignKeyViolation } from './db-errors.ts';
import { SWEEP_UNUSED_ASSETS_QUEUE_OPTIONS } from './queues.ts';
import { CANCEL_ON_MIGRATE_APP_NAME, SWEEP_LOCK_SQL } from './db/migrate.ts';

// Frees the storage of uploaded images nothing uses any more: the worker's
// sweepUnusedAssets, nightly. Deleting an image a writer still uses is the
// one mistake this must never make, so "used" is read as widely as possible:
// an image is in use while its id appears anywhere in the database outside
// its own assets row. That is every
// uuid column (covers, avatars, badges, publication_assets) and the text of
// every text, json and array column (scene and draft bodies, saved drafts,
// staged drafts, frozen editions, history, notes, review suggestions, chat
// transcripts, settings). Columns are read from the catalog on each run
// rather than listed here, so a table added later is covered without anyone
// remembering to add it. Rows in the trash still exist, so their images stay.
//
// An id typed into any row keeps the image, whoever wrote it: another
// writer's prose naming it keeps it counted against its owner. That is
// accepted (see docs/design/schema.md); narrowing the check would risk
// deleting an image someone still shows.

// Deleting is in two phases. A run that finds an image unused marks it
// (assets.unreferenced_since) and keeps it; a run that finds it in use again
// clears the mark, and so does any write that stores its id in the meantime
// (the clear_asset_marks trigger, migration 0112, on every table but
// scene_chunks since 0136, whose passages are copies of scene text), so one used
// only between two runs starts over too. Only an image unused for
// UNREFERENCED_DAYS since its mark is deleted, so one taken out of a field
// with no history (a description, a bio) can still come back from an open
// tab's undo or a save that is retrying.
export const UNREFERENCED_DAYS = 30;
// An image newer than this is never freed, however long it has been unused:
// it may sit only in an editor that has not saved yet.
export const UNUSED_ASSET_GRACE_DAYS = 30;
// How much longer than usual a freed image's stored file is kept, so it can
// still be restored by hand from the logged row (assets.unused_deleted).
export const FREED_OBJECT_EXTRA_DAYS = 30;

// Images deleted per transaction, so each holds its locks briefly.
const CHUNK = 100;

// The reads below scan every row of every column, which on a large database
// outlasts the worker pool's per-statement limit. Each table is read in its
// own read-only transaction, so no one snapshot is held for the whole scan
// (which would hold back vacuum), with the limit raised to well under the
// job's expiry so an expired job never overlaps a read still going. Reading
// the tables one after another rather than all from one snapshot can miss a
// reference that moves between two tables while the scan runs; the write that
// moved it cleared its mark (the clear_asset_marks trigger), so such an image
// is at worst marked by this run and cleared by the next, never deleted.
//
// A plain read takes no lock a write waits on, but it does hold up a
// migration's ALTER TABLE, so each names itself for the migrator to cancel
// (see CANCEL_ON_MIGRATE_APP_NAME) and holds the sweep lock shared: while the
// migrator holds it, no read starts, and the run fails; the next night's run
// starts over.
const LONG_READ_TIMEOUT_MS = Math.floor(
	(SWEEP_UNUSED_ASSETS_QUEUE_OPTIONS.expireInSeconds * 1000) / 2.5
);

export class SweepPausedError extends Error {
	constructor() {
		super('unused-image sweep: a migration is running');
		this.name = 'SweepPausedError';
	}
}

async function longRead<T>(db: Database, read: (tx: Database) => Promise<T>): Promise<T> {
	return await db.transaction(
		async (tx) => {
			await tx.execute(sql.raw(`set local statement_timeout = ${LONG_READ_TIMEOUT_MS}`));
			await tx.execute(sql.raw(`set local application_name = '${CANCEL_ON_MIGRATE_APP_NAME}'`));
			const locked = await tx.execute(
				sql`select pg_try_advisory_xact_lock_shared(${sql.raw(SWEEP_LOCK_SQL)}) as ok`
			);
			if (!(locked.rows[0] as { ok: boolean }).ok) throw new SweepPausedError();
			return await read(tx);
		},
		{ accessMode: 'read only' }
	);
}

// The tables (as referenceColumns reads them) missing the trigger that
// clears a mark on save. Without it a write there could put an image back
// into use unseen, so the sweep deletes nothing while any is missing.
export async function tablesWithoutMarkTrigger(db: Database): Promise<string[]> {
	const result = await db.execute(sql`
		select c.relname as "table"
		from pg_class c
		join pg_namespace n on n.oid = c.relnamespace
		where n.nspname = current_schema()
			and c.relkind in ('r', 'p')
			and not c.relispartition
			and c.relname <> 'assets'
			-- Not read by the sweep (see referenceColumns), so not guarded.
			and c.relname <> 'scene_chunks'
			and not exists (
				select 1 from pg_trigger t
				where t.tgrelid = c.oid and t.tgname = 'clear_asset_marks' and t.tgenabled <> 'D'
			)
		order by c.relname
	`);
	return (result.rows as { table: string }[]).map((row) => row.table);
}

const UUID_PATTERN = sql.raw(`'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'`);

type Column = { table: string; column: string; uuid: boolean };

// Every column that could hold an asset id, from pg_catalog rather than
// information_schema (which leaves out columns the role has no privilege
// on). Numbers, booleans, dates, network and bit types, bytes, search
// vectors and embedding vectors cannot hold one; anything else is read as
// text. The search index's passages are copies of scene text, so an image a
// scene no longer shows is not kept by an old passage.
export async function referenceColumns(db: Database): Promise<Column[]> {
	const result = await db.execute(sql`
		select c.relname as "table", a.attname as "column", t.typname = 'uuid' as uuid
		from pg_class c
		join pg_namespace n on n.oid = c.relnamespace
		join pg_attribute a on a.attrelid = c.oid
		join pg_type t on t.oid = a.atttypid
		where n.nspname = current_schema()
			and c.relkind in ('r', 'p')
			and not c.relispartition
			and c.relname <> 'assets'
			-- Search passages copy scene text, so the scene is the reference.
			and c.relname <> 'scene_chunks'
			and a.attnum > 0
			and not a.attisdropped
			and t.typcategory not in ('N', 'B', 'D', 'T', 'G', 'I', 'V')
			and t.typname not in ('bytea', 'tsvector', 'tsquery', 'vector')
		order by c.relname, a.attname
	`);
	const columns = result.rows as Column[];
	// A catalog read that comes back without the tables prose lives in would
	// make every image look unused; refuse to go on.
	for (const [table, column] of [
		['scenes', 'body_md'],
		['revisions', 'body_md'],
		['stories', 'cover_asset_id']
	]) {
		if (!columns.some((c) => c.table === table && c.column === column)) {
			throw new Error(`unused-asset check cannot see ${table}.${column}`);
		}
	}
	return columns;
}

// The ids (as lowercase text) among `wanted` that the given columns hold.
// wanted is a query yielding one text column named id.
function referencesIn(columns: Column[], wanted: SQL): SQL {
	const parts = columns.map(({ table, column, uuid }) => {
		const t = sql.identifier(table);
		const c = sql.identifier(column);
		return uuid
			? sql`select ${t}.${c}::text as id from ${t}
				where ${t}.${c} in (select w.id::uuid from (${wanted}) w)`
			: sql`select lower(m[1]) as id from ${t}
				cross join lateral regexp_matches(${t}.${c}::text, ${UUID_PATTERN}, 'gi') as m
				where lower(m[1]) in (select w.id from (${wanted}) w)`;
	});
	return sql.join(parts, sql` union all `);
}

const daysAgo = (days: number) => sql`now() - make_interval(days => ${days})`;
// Unused long enough and uploaded long enough ago to delete.
const dueSql = sql`coalesce(unreferenced_since <= ${daysAgo(UNREFERENCED_DAYS)}
	and created_at <= ${daysAgo(UNUSED_ASSET_GRACE_DAYS)}, false)`;

export type UnusedAsset = { id: string; ownerId: string; marked: boolean; due: boolean };

/** The distinct ids among `wanted` (a query yielding one text column named
 * id) that the given columns hold. wanted is run once, in a CTE every
 * column's part reads: run per part, a bound list would be sent once per
 * column. */
export function referencedIdsQuery(columns: Column[], wanted: SQL): SQL {
	return sql`
		with wanted as materialized (${wanted})
		select distinct id from (${referencesIn(columns, sql`select id from wanted`)}) refs`;
}

/**
 * The ids among `wanted` that any column holds, read a table at a time (see
 * LONG_READ_TIMEOUT_MS). wanted is run again by each table's statement, so it
 * should be a query on assets rather than a bound list.
 */
async function referencedIds(db: Database, wanted: SQL): Promise<Set<string>> {
	const byTable = new Map<string, Column[]>();
	for (const column of await referenceColumns(db)) {
		byTable.set(column.table, [...(byTable.get(column.table) ?? []), column]);
	}
	const found = new Set<string>();
	for (const columns of byTable.values()) {
		const result = await longRead(db, (tx) => tx.execute(referencedIdsQuery(columns, wanted)));
		for (const row of result.rows as { id: string }[]) found.add(row.id);
	}
	return found;
}

/**
 * The full read: every column is read once. Returns the images nothing uses,
 * and the marked ones in use again.
 */
export async function scanAssetUse(
	db: Database
): Promise<{ unused: UnusedAsset[]; backInUse: string[] }> {
	const scope = (
		await db.execute(sql`
			select id::text as id, owner_id::text as "ownerId",
				unreferenced_since is not null as marked, ${dueSql} as due
			from assets
			order by owner_id, id
		`)
	).rows as UnusedAsset[];
	const referenced = await referencedIds(db, sql`select id::text as id from assets`);
	return {
		unused: scope.filter((row) => !referenced.has(row.id)),
		backInUse: scope.filter((row) => row.marked && referenced.has(row.id)).map((row) => row.id)
	};
}

/**
 * Marks the unused images not yet marked, and clears the marks of the ones in
 * use again. A mark skips a row another session holds (the next run marks
 * it). A clear never skips one: a mark left on an image in use would let it go
 * early once it is out of use again. Each clear is its own statement, so it
 * waits while holding nothing.
 */
async function recordAssetUse(
	db: Database,
	scan: { unused: UnusedAsset[]; backInUse: string[] }
): Promise<void> {
	const fresh = scan.unused.filter((row) => !row.marked).map((row) => row.id);
	if (fresh.length > 0) {
		await db.execute(sql`
			update assets set unreferenced_since = now()
			where id in (
				select id from assets
				where id = any(string_to_array(${fresh.join(',')}, ',')::uuid[])
					and unreferenced_since is null
				for update skip locked
			)
		`);
	}
	await clearMarks(db, scan.backInUse);
}

async function clearMarks(db: Database, ids: string[]): Promise<void> {
	for (const id of ids) {
		await db.execute(
			sql`update assets set unreferenced_since = null where id = ${id} and unreferenced_since is not null`
		);
	}
}

/**
 * Which of the given image ids some row still references, by the same wide
 * reading as scanAssetUse, so a reference saved after an earlier full read is
 * caught. Only the images due now are looked for (an image no longer due is
 * not deleted anyway), so no id list is sent with every table's statement. It
 * reads every row of every column, so it runs once per sweep (not per chunk)
 * and never while holding locks others wait on.
 */
async function referencedAssetIds(db: Database, ids: string[]): Promise<Set<string>> {
	if (ids.length === 0) return new Set();
	const found = await referencedIds(db, sql`select id::text as id from assets where ${dueSql}`);
	return new Set(ids.filter((id) => found.has(id)));
}

type Freed = {
	id: string;
	ownerId: string;
	storageKey: string;
	byteSize: number;
	contentType: string;
	kind: string;
	universeId: string | null;
	createdAt: string;
};

/**
 * Deletes the given due images (from scanAssetUse) that are still unused, a
 * chunk per transaction, and gives their bytes back. Every column is read
 * again for all of them first, outside any lock, so a reference saved after
 * the full read is caught. Only then does a short transaction per chunk lock
 * the owners' account rows and then the image rows (the order every storage path takes,
 * see lockStorageOwners), skipping any another session holds (those are left
 * for the next run), and delete the rows still marked for long enough. An
 * upload or profile save of the same account waits only for that short
 * transaction. The stored files are queued to go later
 * (scheduleObjectDeletions), never removed here.
 */
export async function deleteUnusedAssets(
	db: Database,
	candidates: { id: string; ownerId: string }[],
	progress: SweepProgress = { count: 0, bytes: 0 }
): Promise<Freed[]> {
	if (candidates.length === 0) return [];
	const referenced = await referencedAssetIds(
		db,
		candidates.map((row) => row.id)
	);
	await clearMarks(db, [...referenced]);
	const stillUnused = candidates.filter((row) => !referenced.has(row.id));
	const freed: Freed[] = [];
	// Logged and counted as each chunk commits, so a later chunk that fails
	// cannot leave a deletion unrecorded.
	const committed = (deleted: Freed[]) => {
		for (const row of deleted) {
			logFreed(row);
			progress.count += 1;
			progress.bytes += row.byteSize;
		}
		freed.push(...deleted);
	};
	for (let start = 0; start < stillUnused.length; start += CHUNK) {
		const unused = stillUnused.slice(start, start + CHUNK);
		try {
			committed(await deleteChunk(db, unused));
		} catch (error) {
			// A row pointing at one of these by foreign key (a publish, a badge)
			// saved after the read above. The chunk rolled back; its images are
			// tried again one at a time, so only the one still pointed at is kept.
			if (!isForeignKeyViolation(error)) throw error;
			for (const row of unused) {
				try {
					committed(await deleteChunk(db, [row]));
				} catch (single) {
					// Its mark is cleared so it starts over rather than going early
					// once that row is gone.
					if (!isForeignKeyViolation(single)) throw single;
					logEvent('warn', 'assets.unused_delete_skipped', { id: row.id, ...errorFields(single) });
					await clearMarks(db, [row.id]);
				}
			}
		}
	}
	return freed;
}

/** One chunk of deleteUnusedAssets, in its own transaction. */
async function deleteChunk(
	db: Database,
	unused: { id: string; ownerId: string }[]
): Promise<Freed[]> {
	const ids = unused.map((row) => row.id).join(',');
	const owners = [...new Set(unused.map((row) => row.ownerId))].sort().join(',');
	return await db.transaction(async (tx) => {
		const locked = await tx.execute(sql`
			select id from users where id = any(string_to_array(${owners}, ',')::uuid[])
			order by id for no key update skip locked
		`);
		if (locked.rows.length === 0) return [];
		const lockedOwners = (locked.rows as { id: string }[]).map((row) => row.id).join(',');
		// Still there, still marked for long enough: a run that saw the
		// image in use since cleared its mark.
		const rows = await tx.execute(sql`
			select id::text as id from assets
			where id = any(string_to_array(${ids}, ',')::uuid[])
				and owner_id = any(string_to_array(${lockedOwners}, ',')::uuid[])
				and ${dueSql}
			order by id for update skip locked
		`);
		const held = (rows.rows as { id: string }[]).map((row) => row.id);
		if (held.length === 0) return [];
		const result = await tx.execute(sql`
			delete from assets where id = any(string_to_array(${held.join(',')}, ',')::uuid[])
			returning id::text as id, owner_id::text as "ownerId", storage_key as "storageKey",
				byte_size::float8 as "byteSize", content_type as "contentType", kind,
				universe_id::text as "universeId", created_at::text as "createdAt"
		`);
		const gone = result.rows as Freed[];
		await freeAssetFiles(tx, gone);
		return gone;
	});
}

/** Gives deleted images' bytes back and queues their files to go, kept
 * FREED_OBJECT_EXTRA_DAYS longer than usual. Run in the deleting transaction. */
async function freeAssetFiles(
	tx: Database,
	gone: { ownerId: string; byteSize: number; storageKey: string }[]
): Promise<void> {
	await releaseStorage(tx, gone);
	await scheduleObjectDeletions(tx, gone, FREED_OBJECT_EXTRA_DAYS);
}

/** Enough to put a freed image's row back by hand while its file is kept.
 * The original filename is left out of the log; any name will do. */
function logFreed(row: Freed): void {
	logEvent('info', 'assets.unused_deleted', row);
}

/** What a run has freed so far, kept up to date as each chunk commits, so a
 * run that fails can still say what it freed. */
export type SweepProgress = { count: number; bytes: number };

/** One run of the sweep: one full read, the marks, then the deletes. */
export async function sweepUnusedAssets(
	db: Database,
	progress: SweepProgress = { count: 0, bytes: 0 }
): Promise<SweepProgress> {
	const scan = await scanAssetUse(db);
	await recordAssetUse(db, scan);
	const unguarded = await tablesWithoutMarkTrigger(db);
	if (unguarded.length > 0) {
		throw new Error(`unused-image sweep: no clear_asset_marks trigger on ${unguarded.join(', ')}`);
	}
	const freed = await deleteUnusedAssets(
		db,
		scan.unused.filter((row) => row.due),
		progress
	);
	return { count: freed.length, bytes: freed.reduce((sum, row) => sum + row.byteSize, 0) };
}
