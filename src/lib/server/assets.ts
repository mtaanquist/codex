import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout } from 'node:timers/promises';
import { and, asc, eq, gt, inArray, isNull, lte, sql, type SQL } from 'drizzle-orm';
import {
	DeleteObjectCommand,
	GetObjectCommand,
	HeadObjectCommand,
	PutObjectCommand
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import type { Database } from './auth.ts';
import { errorFields, logEvent } from './log.ts';
import {
	assets,
	characters,
	exportArtifacts,
	loreEntries,
	pendingObjectDeletions,
	places,
	sceneAudioChunks,
	userExports,
	stories,
	universes,
	users
} from './db/schema.ts';
import { isMissingObject, sharedS3Client } from './s3-client.ts';
import { sniffImageType } from './media-types.ts';
import { encryptSecret, secretsAvailable } from './crypto.ts';
import {
	clearSetting,
	effectiveS3,
	readSetting,
	s3SettingsView,
	saveS3Settings,
	writeSetting,
	type S3SettingsView,
	type SaveS3Input,
	type SaveS3Result,
	type StoredS3
} from './settings.ts';
import type { ActionFailure } from './action-result.ts';
import { accountLimits, lockStorageOwners, releaseStorage, reserveStorage } from './quotas.ts';
import { MAX_IMAGE_BYTES, quotaMessage } from '../quota.ts';
import { formatBytes } from '../format.ts';

// Uploaded images live in an S3-compatible bucket, separate from the backups
// bucket, which holds database dumps only. Deleting an image removes its row
// at once but only queues the object (scheduleObjectDeletions); the worker
// removes it after the backup retention window, so restoring any kept dump
// still finds every image it points at. Off until configured, in
// the admin panel or through the ASSET_S3_* environment variables; settings
// saved in the panel win, the environment is the seed.

export type AssetConfig = {
	endpoint: string | undefined;
	region: string;
	bucket: string;
	prefix: string;
	accessKeyId: string;
	secretAccessKey: string;
	// Set only by the desktop app: files go in this folder, not a bucket.
	directory?: string;
};

export function assetConfig(
	env: Record<string, string | undefined> = process.env
): AssetConfig | null {
	if (env.ASSET_DIR) {
		return {
			endpoint: undefined,
			region: '',
			bucket: '',
			prefix: ASSET_PREFIX_DEFAULT,
			accessKeyId: '',
			secretAccessKey: '',
			directory: env.ASSET_DIR
		};
	}
	const bucket = env.ASSET_S3_BUCKET;
	const accessKeyId = env.ASSET_S3_ACCESS_KEY_ID;
	const secretAccessKey = env.ASSET_S3_SECRET_ACCESS_KEY;
	if (!bucket || !accessKeyId || !secretAccessKey) return null;
	return {
		endpoint: env.ASSET_S3_ENDPOINT || undefined,
		region: env.ASSET_S3_REGION || 'auto',
		bucket,
		prefix: (env.ASSET_S3_PREFIX || 'codex-assets').replace(/\/+$/, ''),
		accessKeyId,
		secretAccessKey
	};
}

const ASSETS_KEY = 'asset-storage';
export const ASSET_PREFIX_DEFAULT = 'codex-assets';

// The effective asset storage: settings saved in the admin panel win, the
// environment is the fallback for instances configured the old way. Every
// image and download asks for it, so it is cached in process for a minute.
// A save clears this process's copy at once; another process (the worker)
// picks the change up when its copy expires.
const CONFIG_CACHE_MS = 60_000;
let cachedConfig: { value: AssetConfig | null; at: number } | null = null;

export function clearAssetConfigCache(): void {
	cachedConfig = null;
}

export async function effectiveAssetConfig(db: Database): Promise<AssetConfig | null> {
	if (cachedConfig && Date.now() - cachedConfig.at < CONFIG_CACHE_MS) return cachedConfig.value;
	const value = await readAssetConfig(db);
	cachedConfig = { value, at: Date.now() };
	return value;
}

async function readAssetConfig(db: Database): Promise<AssetConfig | null> {
	// Before any saved bucket: a library restored from a server may carry one.
	if (process.env.ASSET_DIR) return assetConfig();
	const stored = await effectiveS3(db, ASSETS_KEY);
	if (stored) {
		return {
			endpoint: stored.endpoint || undefined,
			region: stored.region || 'auto',
			bucket: stored.bucket,
			prefix: stored.prefix,
			accessKeyId: stored.accessKeyId,
			secretAccessKey: stored.secretAccessKey
		};
	}
	return assetConfig();
}

export async function assetStorageView(db: Database): Promise<S3SettingsView> {
	return s3SettingsView(db, ASSETS_KEY, assetConfig());
}

type StoragePlace = Pick<AssetConfig, 'endpoint' | 'region' | 'bucket'>;

// Whether two connections reach the same bucket, whatever keys they use.
export function sameStorage(a: StoragePlace, b: StoragePlace): boolean {
	return (
		a.bucket === b.bucket && (a.endpoint ?? '') === (b.endpoint ?? '') && a.region === b.region
	);
}

// Saves the asset storage settings. When storage that already holds objects
// is being pointed somewhere else, the old connection is stashed first so a
// migration can copy the objects over (see the migration functions below).
export async function saveAssetStorage(db: Database, input: SaveS3Input): Promise<SaveS3Result> {
	const previous = await readAssetConfig(db);
	// Only one earlier storage is remembered, so a second move would lose track of
	// the files still in the first. Moving back to it is fine.
	const waiting = await assetMigrationSource(db);
	const place = {
		endpoint: input.endpoint.trim(),
		region: input.region.trim() || 'auto',
		bucket: input.bucket.trim()
	};
	if (previous && waiting && !sameStorage(previous, place) && !sameStorage(waiting, place)) {
		return {
			ok: false,
			reason:
				'Files from the earlier storage have not all been copied yet. Copy them, or dismiss the copy, before you change the storage again. If you entered the current storage wrongly, save the earlier one again and dismiss the copy first, so its files are not lost track of.'
		};
	}
	const result = await saveS3Settings(db, ASSETS_KEY, input, ASSET_PREFIX_DEFAULT);
	if (!result.ok) return result;
	clearAssetConfigCache();
	const next = await readAssetConfig(db);
	if (previous && next && !sameStorage(previous, next) && (await countStoredObjects(db)) > 0) {
		await stashMigrationSource(db, previous);
	}
	return result;
}

export type AssetObjectStore = {
	put(key: string, body: Buffer, contentType: string): Promise<void>;
	// A multipart upload from a stream of unknown length, for files built on
	// the fly (exports) that should never be held whole in memory.
	upload(key: string, body: Readable, contentType: string): Promise<void>;
	// Throws ObjectNotFoundError when the key is absent.
	get(key: string): Promise<Readable>;
	remove(key: string): Promise<void>;
};

export class ObjectNotFoundError extends Error {
	constructor(key: string) {
		super(`object not found: ${key}`);
		this.name = 'ObjectNotFoundError';
	}
}

// The object's stream, or null when the bucket no longer has it, so a route
// can answer 404 instead of failing with a server error.
export async function getObjectOrNull(
	store: AssetObjectStore,
	key: string
): Promise<Readable | null> {
	try {
		return await store.get(key);
	} catch (error) {
		if (error instanceof ObjectNotFoundError) return null;
		throw error;
	}
}

// A store that can also say whether an object is there, without reading it.
export type CheckableStore = AssetObjectStore & { has(key: string): Promise<boolean> };

export function assetStore(config: AssetConfig): CheckableStore {
	return config.directory ? diskStore(config.directory) : s3Store(config);
}

function isMissingFile(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

// Windows refuses to replace a file that is being read, as by a download or a
// virus scan, for as long as that takes.
async function replaceFile(from: string, to: string) {
	for (let attempt = 0; ; attempt++) {
		try {
			return await rename(from, to);
		} catch (error) {
			const { code = '' } = error as NodeJS.ErrnoException;
			if (attempt >= 10 || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error;
			await setTimeout(100 * attempt);
		}
	}
}

function diskStore(directory: string): CheckableStore {
	function pathOf(key: string): string {
		const path = join(directory, key);
		if (!path.startsWith(join(directory, sep))) throw new Error('The key is outside the folder.');
		return path;
	}
	async function upload(key: string, body: Readable) {
		const path = pathOf(key);
		await mkdir(dirname(path), { recursive: true });
		// Written apart and moved in whole, so a crash part way never leaves half a
		// file under the key. The desktop app empties `partial` when it starts.
		const partial = join(directory, 'partial', randomUUID());
		await mkdir(dirname(partial), { recursive: true });
		try {
			await pipeline(body, createWriteStream(partial, { flush: true }));
			await replaceFile(partial, path);
			// The new name has to reach the disk too, or a power cut can lose the
			// file. Windows cannot open a folder, and does not need this.
			if (process.platform !== 'win32') {
				await using folder = await open(dirname(path));
				await folder.sync();
			}
		} catch (error) {
			await rm(partial, { force: true });
			throw error;
		}
	}
	return {
		put: (key, body) => upload(key, Readable.from([body])),
		upload,
		async get(key) {
			try {
				// Opened here, so a missing file fails now and not as the stream is read.
				return (await open(pathOf(key))).createReadStream();
			} catch (error) {
				if (isMissingFile(error)) throw new ObjectNotFoundError(key);
				throw error;
			}
		},
		async has(key) {
			try {
				await access(pathOf(key));
				return true;
			} catch (error) {
				if (isMissingFile(error)) return false;
				throw error;
			}
		},
		remove: async (key) => rm(pathOf(key), { force: true })
	};
}

function s3Store(config: AssetConfig): CheckableStore {
	const client = sharedS3Client(config);
	return {
		async put(key, body, contentType) {
			await client.send(
				new PutObjectCommand({
					Bucket: config.bucket,
					Key: key,
					Body: body,
					ContentType: contentType
				})
			);
		},
		async upload(key, body, contentType) {
			try {
				await new Upload({
					client,
					params: { Bucket: config.bucket, Key: key, Body: body, ContentType: contentType }
				}).done();
			} catch (error) {
				// A failed upload stops reading the body; destroying it releases what
				// feeds it (the zip being written and any open image download).
				body.destroy();
				throw error;
			}
		},
		async get(key) {
			let object;
			try {
				object = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
			} catch (error) {
				if (isMissingObject(error)) throw new ObjectNotFoundError(key);
				throw error;
			}
			if (!object.Body) throw new Error(`empty object: ${key}`);
			return object.Body as Readable;
		},
		async has(key) {
			try {
				await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }));
				return true;
			} catch (error) {
				if (isMissingObject(error)) return false;
				throw error;
			}
		},
		async remove(key) {
			await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
		}
	};
}

// The row and column an avatar, cover or badge goes into. createAsset locks
// the row, reads the image it holds now, and points it at the new one, all in
// the transaction that checks the storage limit, so two uploads at once cannot
// both count the same old image as freed. The caller checks the row is the
// writer's own.
type AssetSlot =
	| { table: typeof users; column: 'avatarAssetId'; id: string }
	| { table: typeof stories; column: 'coverAssetId'; id: string }
	| {
			table: typeof characters | typeof places | typeof loreEntries;
			column: 'badgeAssetId';
			id: string;
	  };

export type AssetInput = {
	universeId: string | null;
	kind: 'inline' | 'cover' | 'avatar' | 'badge' | 'gallery';
	filename: string;
	contentType: string;
	bytes: Buffer;
	// Where the image goes. The image it takes the place of stays until the
	// unused image sweep frees it, but counts as freed in the storage check, so
	// a writer at the limit can still swap.
	slot?: AssetSlot;
	// Run in the transaction that inserts the asset row, after it: for a row
	// that points at the new image (a gallery entry). A throw rolls the upload
	// back, and the stored object is removed.
	link?: (tx: Database, assetId: string) => Promise<void>;
};

// The slot's row and column, typed loosely: every slot table has an id and
// the named uuid column.
function slotParts(slot: AssetSlot) {
	const table = slot.table as typeof users;
	const column = (slot.table as unknown as Record<string, typeof users.avatarAssetId>)[slot.column];
	return { table, column, where: eq(table.id, slot.id) as SQL };
}

// The image the slot holds now: undefined when its row is gone. With lock,
// the row is locked until the transaction ends.
async function slotImage(
	db: Database,
	slot: AssetSlot | undefined,
	lock = false
): Promise<string | null | undefined> {
	if (!slot) return null;
	const { table, column, where } = slotParts(slot);
	const query = db.select({ asset: column }).from(table).where(where);
	const [row] = lock ? await query.for('no key update') : await query;
	return row ? row.asset : undefined;
}

export async function createAsset(
	db: Database,
	store: AssetObjectStore,
	config: AssetConfig,
	userId: string,
	input: AssetInput
): Promise<{ ok: true; id: string } | ActionFailure> {
	if (input.bytes.length === 0)
		return { ok: false, code: 'invalid', reason: 'That image file is empty.' };
	if (input.bytes.length > MAX_IMAGE_BYTES) {
		return {
			ok: false,
			code: 'invalid',
			reason: `That image is larger than ${formatBytes(MAX_IMAGE_BYTES)}.`
		};
	}
	const limits = await accountLimits(db, userId);
	if (limits.max_image_bytes !== null && input.bytes.length > limits.max_image_bytes) {
		return {
			ok: false,
			code: 'over_limit',
			reason: quotaMessage('max_image_bytes', limits.max_image_bytes)
		};
	}
	// Trust the bytes, not the client-supplied content type: sniff the magic
	// number and store (and later serve) the detected type, so arbitrary bytes
	// cannot be stashed under an image label.
	const contentType = sniffImageType(input.bytes);
	if (!contentType) {
		return {
			ok: false,
			code: 'invalid',
			reason: 'Only PNG, JPEG, WebP, GIF and AVIF images are supported.'
		};
	}
	if (input.universeId) {
		const [universe] = await db
			.select({ id: universes.id })
			.from(universes)
			.where(
				and(
					eq(universes.id, input.universeId),
					eq(universes.ownerId, userId),
					isNull(universes.deletedAt)
				)
			);
		if (!universe) return { ok: false, code: 'not_found', reason: 'That universe does not exist.' };
	}

	// Checked once here so a file that cannot fit is never sent to the bucket,
	// and again, binding, with the insert below.
	const limit = limits.storage_bytes;
	if (limit !== null) {
		const [owner] = await db
			.select({ used: users.storageUsedBytes })
			.from(users)
			.where(eq(users.id, userId));
		const credit = await replacedBytes(db, userId, await slotImage(db, input.slot));
		if ((owner?.used ?? 0) - credit + input.bytes.length > limit) {
			return overStorageLimit(limit);
		}
	}

	const id = randomUUID();
	const storageKey = `${config.prefix}/${id}`;
	await store.put(storageKey, input.bytes, contentType);
	let reserved: Awaited<ReturnType<typeof reserveStorage>> | { ok: false; gone: true };
	try {
		reserved = await db.transaction(async (tx) => {
			// The account row before the slot's row (see lockStorageOwners).
			await lockStorageOwners(tx, [userId]);
			const current = await slotImage(tx, input.slot, true);
			if (current === undefined) return { ok: false as const, gone: true as const };
			const result = await reserveStorage(
				tx,
				userId,
				input.bytes.length,
				await replacedBytes(tx, userId, current)
			);
			if (!result.ok) return result;
			await tx.insert(assets).values({
				id,
				ownerId: userId,
				universeId: input.universeId,
				kind: input.kind,
				filename: input.filename.slice(0, 255) || 'upload',
				contentType,
				byteSize: input.bytes.length,
				storageKey
			});
			if (input.slot) {
				const { table, where } = slotParts(input.slot);
				await tx
					.update(table)
					.set({ [input.slot.column]: id } as Partial<typeof table.$inferInsert>)
					.where(where);
			}
			if (input.link) await input.link(tx, id);
			return result;
		});
	} catch (error) {
		// No orphaned objects: if the row cannot land, the object goes too.
		await store.remove(storageKey).catch(() => {});
		throw error;
	}
	if (!reserved.ok) {
		await store.remove(storageKey).catch(() => {});
		if ('gone' in reserved) {
			return { ok: false, code: 'not_found', reason: 'This no longer exists. Reload the page.' };
		}
		return reserved.limit === null
			? { ok: false, code: 'not_found', reason: 'This account no longer exists.' }
			: overStorageLimit(reserved.limit);
	}
	return { ok: true, id };
}

// The size of the user's own image being replaced, or 0.
async function replacedBytes(
	db: Database,
	userId: string,
	assetId: string | null | undefined
): Promise<number> {
	if (!assetId) return 0;
	const [row] = await db
		.select({ bytes: assets.byteSize })
		.from(assets)
		.where(and(eq(assets.id, assetId), eq(assets.ownerId, userId)));
	return row?.bytes ?? 0;
}

function overStorageLimit(limit: number): ActionFailure {
	return { ok: false, code: 'over_limit', reason: quotaMessage('storage_bytes', limit) };
}

// The asset row plus its content stream, ownership checked. Null when the
// row is not the user's, or its object is missing from the bucket.
export async function openAsset(
	db: Database,
	store: AssetObjectStore,
	userId: string,
	assetId: string
) {
	const [row] = await db
		.select()
		.from(assets)
		.where(and(eq(assets.id, assetId), eq(assets.ownerId, userId)));
	if (!row) return null;
	const body = await getObjectOrNull(store, row.storageKey);
	return body ? { asset: row, body } : null;
}

// Deletes the row now; the object follows after the grace period.
export async function deleteAsset(db: Database, userId: string, assetId: string): Promise<boolean> {
	return db.transaction(async (tx) => {
		// The account row before the asset row, the order every storage path
		// takes them in (see lockStorageOwners).
		await lockStorageOwners(tx, [userId]);
		const deleted = await tx
			.delete(assets)
			.where(and(eq(assets.id, assetId), eq(assets.ownerId, userId)))
			.returning({
				storageKey: assets.storageKey,
				ownerId: assets.ownerId,
				byteSize: assets.byteSize
			});
		if (deleted.length === 0) return false;
		await releaseStorage(tx, deleted);
		await scheduleObjectDeletions(tx, deleted);
		return true;
	});
}

// ============ Deferred object deletion ============
// A database restore brings back rows deleted since the dump was taken. If
// their objects were already gone, those images would break. So objects are
// queued here when their rows go (in the same transaction, where the caller
// has one) and removed by the worker's sweep once no kept backup can still
// reference them.

type Inserter = Pick<Database, 'insert'>;

// extraDays holds the object back that much longer than the usual wait, by
// queueing it as if deleted in the future (the unused-image sweep does this,
// so an image it freed can still be restored by hand for a while).
// ownerId is the account the file belonged to (see purgeAccount).
export async function scheduleObjectDeletions(
	db: Inserter,
	objects: { storageKey: string; ownerId: string }[],
	extraDays = 0
): Promise<void> {
	if (objects.length === 0) return;
	const deletedAt = extraDays > 0 ? sql`now() + make_interval(days => ${extraDays})` : undefined;
	await db
		.insert(pendingObjectDeletions)
		.values(
			objects.map(({ storageKey, ownerId }) => ({
				storageKey,
				ownerId,
				...(deletedAt ? { deletedAt } : {})
			}))
		)
		.onConflictDoNothing();
}

// Queues objects to go on the next sweep, skipping the backup wait (an
// account's erasure, or an export archive no backup needs). One that a later
// removal attempt fails on, or that a crash skips, is retried by the sweep.
const DUE_AT_ONCE = new Date(0);
export async function queueObjectRemovals(
	db: Inserter,
	objects: { storageKey: string; ownerId: string }[]
): Promise<void> {
	// Unique keys, since one insert cannot update the same row twice.
	const unique = [...new Map(objects.map((object) => [object.storageKey, object])).values()];
	for (let i = 0; i < unique.length; i += SWEEP_BATCH) {
		await db
			.insert(pendingObjectDeletions)
			.values(
				unique.slice(i, i + SWEEP_BATCH).map((object) => ({ ...object, deletedAt: DUE_AT_ONCE }))
			)
			.onConflictDoUpdate({
				target: pendingObjectDeletions.storageKey,
				set: { deletedAt: DUE_AT_ONCE }
			});
	}
}

// Removes queued objects now rather than on the next sweep, unqueueing each
// one that goes. A failure is logged and left queued for the sweep.
export async function removeQueuedObjects(
	db: Database,
	store: AssetObjectStore,
	keys: string[],
	failedEvent: string
): Promise<void> {
	for (const key of new Set(keys)) {
		try {
			await store.remove(key);
		} catch (error) {
			logEvent('error', failedEvent, { key, ...errorFields(error) });
			continue;
		}
		// A row left queued only costs the sweep a repeat removal.
		await db
			.delete(pendingObjectDeletions)
			.where(eq(pendingObjectDeletions.storageKey, key))
			.catch((error) => logEvent('error', failedEvent, { key, ...errorFields(error) }));
	}
}

// Days an object waits before removal: one day longer than the oldest kept
// backup, counting both the hourly window and the daily one, or one day when
// backups are off (a manual dump may still exist).
export function objectDeletionGraceDays(
	backups: { keepDays: number; keepRecentHours: number } | null
): number {
	if (!backups) return 1;
	return Math.max(backups.keepDays, Math.ceil(backups.keepRecentHours / 24)) + 1;
}

// Keys looked up per query, well under the bind parameter limit.
const SWEEP_BATCH = 1000;

// Removes the queued objects older than the grace period. A failed removal is
// logged and left queued for the next sweep. A key that a row points at again
// (a restore from a dump taken while it was queued) is unqueued, not removed.
export async function sweepDeletedObjects(
	db: Database,
	store: AssetObjectStore,
	graceDays: number
): Promise<{ removed: number; kept: number; failed: number }> {
	let removed = 0;
	let kept = 0;
	let failed = 0;
	// Keyset paging, since failed keys stay in the table.
	let after = '';
	for (;;) {
		const due = await db
			.select({
				storageKey: pendingObjectDeletions.storageKey,
				// As text: a JS Date drops the microseconds the match below needs.
				deletedAt: sql<string>`${pendingObjectDeletions.deletedAt}::text`
			})
			.from(pendingObjectDeletions)
			.where(
				and(
					lte(pendingObjectDeletions.deletedAt, sql`now() - make_interval(days => ${graceDays})`),
					gt(pendingObjectDeletions.storageKey, after)
				)
			)
			.orderBy(asc(pendingObjectDeletions.storageKey))
			.limit(SWEEP_BATCH);
		if (due.length === 0) break;
		const keys = due.map((row) => row.storageKey);
		after = keys[keys.length - 1];
		const inUse = new Set(
			[
				...(await db
					.select({ storageKey: assets.storageKey })
					.from(assets)
					.where(inArray(assets.storageKey, keys))),
				...(await db
					.select({ storageKey: exportArtifacts.storageKey })
					.from(exportArtifacts)
					.where(inArray(exportArtifacts.storageKey, keys))),
				...(await db
					.select({ storageKey: sceneAudioChunks.storageKey })
					.from(sceneAudioChunks)
					.where(inArray(sceneAudioChunks.storageKey, keys))),
				// An export build queues its archive before the upload (see
				// runUserExport); a ready row keeps it.
				...(await db
					.select({ storageKey: userExports.storageKey })
					.from(userExports)
					.where(inArray(userExports.storageKey, keys)))
			].map((row) => row.storageKey)
		);
		const done: string[] = [];
		for (const { storageKey: key, deletedAt } of due) {
			if (inUse.has(key)) {
				kept += 1;
				// Only the entry as read: one requeued meanwhile (its row dropped by a
				// prune or purge whose own removal failed) must stay queued.
				await db
					.delete(pendingObjectDeletions)
					.where(
						and(
							eq(pendingObjectDeletions.storageKey, key),
							eq(pendingObjectDeletions.deletedAt, sql`${deletedAt}::timestamptz`)
						)
					);
				continue;
			}
			try {
				await store.remove(key);
				removed += 1;
			} catch (error) {
				failed += 1;
				logEvent('error', 'assets.sweep_failed', { key, ...errorFields(error) });
				continue;
			}
			done.push(key);
		}
		if (done.length > 0) {
			await db
				.delete(pendingObjectDeletions)
				.where(inArray(pendingObjectDeletions.storageKey, done));
		}
	}
	return { removed, kept, failed };
}

// Uploads a new account avatar and points the user at it. The previous one is
// left for the unused image sweep, which frees it once nothing else shows it
// (a scene or an edition may link it too).
export async function setUserAvatar(
	db: Database,
	store: AssetObjectStore,
	config: AssetConfig,
	userId: string,
	input: { filename: string; contentType: string; bytes: Buffer }
): Promise<{ ok: true; id: string } | ActionFailure> {
	return await createAsset(db, store, config, userId, {
		universeId: null,
		kind: 'avatar',
		filename: input.filename,
		contentType: input.contentType,
		bytes: input.bytes,
		slot: { table: users, column: 'avatarAssetId', id: userId }
	});
}

/** Uploads a cover for the writer's own story and points the story at it.
 * The replaced cover is left for the unused image sweep. */
export async function setStoryCover(
	db: Database,
	store: AssetObjectStore,
	config: AssetConfig,
	userId: string,
	story: { id: string; universeId: string },
	input: { filename: string; contentType: string; bytes: Buffer }
): Promise<{ ok: true; id: string } | ActionFailure> {
	return await createAsset(db, store, config, userId, {
		universeId: story.universeId,
		kind: 'cover',
		filename: input.filename,
		contentType: input.contentType,
		bytes: input.bytes,
		slot: { table: stories, column: 'coverAssetId', id: story.id }
	});
}

// ============ Storage migration ============
// When the asset settings move to a different bucket or host, the objects
// already uploaded stay behind. Saving such a change stashes the previous
// connection; the admin can then run a copy job (or dismiss the offer), and
// the worker streams every known object from the old storage to the new.
// Keys are copied verbatim, so nothing in the database needs rewriting.

const ASSET_MIGRATION_KEY = 'asset-storage-migration';

async function stashMigrationSource(db: Database, config: AssetConfig): Promise<void> {
	if (!secretsAvailable()) return;
	const value: StoredS3 = {
		endpoint: config.endpoint ?? '',
		region: config.region,
		bucket: config.bucket,
		prefix: config.prefix,
		accessKeyId: config.accessKeyId,
		secretAccessKeyEnc: encryptSecret(config.secretAccessKey)
	};
	await writeSetting(db, ASSET_MIGRATION_KEY, value);
}

// The stashed previous connection, or null when there is nothing to migrate.
export async function assetMigrationSource(db: Database): Promise<AssetConfig | null> {
	const stored = await effectiveS3(db, ASSET_MIGRATION_KEY);
	if (!stored) return null;
	return {
		endpoint: stored.endpoint || undefined,
		region: stored.region || 'auto',
		bucket: stored.bucket,
		prefix: stored.prefix,
		accessKeyId: stored.accessKeyId,
		secretAccessKey: stored.secretAccessKey
	};
}

export async function clearAssetMigrationSource(db: Database): Promise<void> {
	await clearSetting(db, ASSET_MIGRATION_KEY);
}

// The outcome of the last copy run, shown in the admin panel. The worker
// records it; failures keep the stash so the copy can be run again.
const ASSET_MIGRATION_RESULT_KEY = 'asset-storage-migration-result';

export type AssetMigrationResult = { finishedAt: string; copied: number; failed: number };

export async function recordAssetMigrationResult(
	db: Database,
	result: AssetMigrationResult
): Promise<void> {
	await writeSetting(db, ASSET_MIGRATION_RESULT_KEY, result);
}

export async function assetMigrationResult(db: Database): Promise<AssetMigrationResult | null> {
	return readSetting<AssetMigrationResult>(db, ASSET_MIGRATION_RESULT_KEY);
}

// Every object the database knows about: uploaded assets, the stored export
// files of published editions and saved speech audio, which live in the same
// bucket.
async function listStoredObjects(
	db: Database
): Promise<{ storageKey: string; contentType: string }[]> {
	const uploaded = await db
		.select({ storageKey: assets.storageKey, contentType: assets.contentType })
		.from(assets);
	const artifacts = await db
		.select({ storageKey: exportArtifacts.storageKey, contentType: exportArtifacts.contentType })
		.from(exportArtifacts);
	const audio = await db
		.select({ storageKey: sceneAudioChunks.storageKey, contentType: sceneAudioChunks.contentType })
		.from(sceneAudioChunks);
	return [...uploaded, ...artifacts, ...audio];
}

async function countStoredObjects(db: Database): Promise<number> {
	return (await listStoredObjects(db)).length;
}

async function streamToBuffer(stream: Readable): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return Buffer.concat(chunks);
}

// Copies every known object from one store to the other. A missing or
// unreadable object is counted and skipped rather than stopping the run, so
// one lost image cannot strand the rest.
export async function migrateAssetObjects(
	db: Database,
	source: AssetObjectStore,
	target: CheckableStore
): Promise<{ copied: number; failed: number }> {
	let copied = 0;
	let failed = 0;
	for (const object of await listStoredObjects(db)) {
		try {
			// After a move back, files that never left the target are not in the source.
			const stream = await source.get(object.storageKey).catch(async (error) => {
				if (error instanceof ObjectNotFoundError && (await target.has(object.storageKey)))
					return null;
				throw error;
			});
			if (!stream) continue;
			const body = await streamToBuffer(stream);
			await target.put(object.storageKey, body, object.contentType);
			copied += 1;
		} catch (error) {
			failed += 1;
			logEvent('error', 'assets.migration_failed', {
				key: object.storageKey,
				...errorFields(error)
			});
		}
	}
	return { copied, failed };
}

// Clears the account avatar. Falls back to initials wherever the avatar is
// shown; the image is left for the unused image sweep, like a replaced one.
export async function clearUserAvatar(db: Database, userId: string): Promise<void> {
	await db.update(users).set({ avatarAssetId: null }).where(eq(users.id, userId));
}
