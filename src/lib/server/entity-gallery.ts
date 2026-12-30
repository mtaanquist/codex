import { and, asc, count, eq, inArray, isNull, max, or } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { assets, entityGalleryImages } from './db/schema.ts';
import {
	entityNameColumn,
	entityTable,
	ownedLiveEntity,
	resolveOwnedEntity,
	ENTITY_TYPES,
	type EntityTable,
	type EntityType
} from './entity-lookups.ts';
import { createAsset, type AssetConfig, type AssetObjectStore } from './assets.ts';
import type { ActionFailure } from './action-result.ts';
import { containsText } from './sql-like.ts';
import { inLiveUniverse } from './universe-scope.ts';

// An entity's gallery: ordered images, each with a caption and an optional
// longer description. Owner-scoped throughout: every call resolves the entity
// against the writer first, so an id from another account reads as missing.
// Removing an image only drops its gallery row; the image itself is left for
// the unused image sweep, like a replaced badge.

export const MAX_GALLERY_IMAGES = 50;
const MAX_CAPTION_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 4000;

export type GalleryImage = {
	id: string;
	caption: string;
	descriptionMd: string;
	contentType: string;
	byteSize: number;
};

const ENTRY_NOT_FOUND: ActionFailure = {
	ok: false,
	code: 'not_found',
	reason: 'This entry no longer exists. Reload the page.'
};
const IMAGE_NOT_FOUND: ActionFailure = {
	ok: false,
	code: 'not_found',
	reason: 'This image is no longer in the gallery. Reload the page.'
};
const GALLERY_FULL: ActionFailure = {
	ok: false,
	code: 'over_limit',
	reason: `A gallery holds up to ${MAX_GALLERY_IMAGES} images. Remove one to add another.`
};

class GalleryFullError extends Error {}
class EntryGoneError extends Error {}

const entityColumns = (table: EntityTable) => ({ universeId: table.universeId });

function ownedEntity(db: Database, userId: string, entityId: string) {
	return resolveOwnedEntity(db, userId, entityId, entityColumns);
}

/** Trims and checks a caption or description: the text, or the refusal. */
function cleanText(value: string, limit: number, what: string): string | ActionFailure {
	const text = value.replace(/\r\n?/g, '\n').trim();
	if (text.includes('\u0000')) {
		return { ok: false, code: 'invalid', reason: `The ${what} cannot contain a null character.` };
	}
	if (text.length > limit) {
		return {
			ok: false,
			code: 'invalid',
			reason: `The ${what} is longer than ${limit} characters.`
		};
	}
	return text;
}

function isFailure(value: unknown): value is ActionFailure {
	return typeof value === 'object' && value !== null && (value as ActionFailure).ok === false;
}

const imageColumns = {
	id: entityGalleryImages.assetId,
	caption: entityGalleryImages.caption,
	descriptionMd: entityGalleryImages.descriptionMd,
	contentType: assets.contentType,
	byteSize: assets.byteSize
};

/** The images of entities given by id, in gallery order, with no ownership
 * check: for callers that have already resolved the entities as the
 * writer's (the tools, the export). */
export async function galleryImagesFor(
	db: Database,
	entityIds: string[]
): Promise<Map<string, GalleryImage[]>> {
	const byEntity = new Map<string, GalleryImage[]>();
	if (entityIds.length === 0) return byEntity;
	const rows = await db
		.select({ entityId: entityGalleryImages.entityId, ...imageColumns })
		.from(entityGalleryImages)
		.innerJoin(assets, eq(assets.id, entityGalleryImages.assetId))
		.where(inArray(entityGalleryImages.entityId, entityIds))
		.orderBy(asc(entityGalleryImages.position), asc(entityGalleryImages.createdAt));
	for (const { entityId, ...image } of rows) {
		byEntity.set(entityId, [...(byEntity.get(entityId) ?? []), image]);
	}
	return byEntity;
}

/** The writer's entity's gallery, or null when the entity is not theirs. */
export async function listGallery(
	db: Database,
	userId: string,
	entityId: string
): Promise<GalleryImage[] | null> {
	if (!(await ownedEntity(db, userId, entityId))) return null;
	return galleryOf(db, entityId);
}

/** One entity's gallery, in order, for a caller that has checked ownership. */
export async function galleryOf(db: Database, entityId: string): Promise<GalleryImage[]> {
	return (await galleryImagesFor(db, [entityId])).get(entityId) ?? [];
}

/** Uploads an image into the entity's gallery, at the end. */
export async function addGalleryImage(
	db: Database,
	store: AssetObjectStore,
	config: AssetConfig,
	userId: string,
	entityId: string,
	input: {
		filename: string;
		contentType: string;
		bytes: Buffer;
		caption?: string;
		descriptionMd?: string;
	}
): Promise<{ ok: true; id: string } | ActionFailure> {
	const ref = await ownedEntity(db, userId, entityId);
	if (!ref) return ENTRY_NOT_FOUND;
	const caption = cleanText(input.caption ?? '', MAX_CAPTION_LENGTH, 'caption');
	if (isFailure(caption)) return caption;
	const descriptionMd = cleanText(input.descriptionMd ?? '', MAX_DESCRIPTION_LENGTH, 'description');
	if (isFailure(descriptionMd)) return descriptionMd;
	// Checked here so a full gallery never sends a file to the bucket, and
	// again, binding, under the entity's lock below.
	if ((await galleryCount(db, entityId)) >= MAX_GALLERY_IMAGES) return GALLERY_FULL;
	const table = entityTable(ref.type);
	try {
		const created = await createAsset(db, store, config, userId, {
			universeId: ref.universeId,
			kind: 'gallery',
			filename: input.filename,
			contentType: input.contentType,
			bytes: input.bytes,
			link: async (tx, assetId) => {
				// The entity row locked, so two uploads at once cannot both take
				// the last place or the same position.
				const [entity] = await tx
					.select({ id: table.id })
					.from(table)
					.where(ownedLiveEntity(table, entityId, userId))
					.for('no key update');
				if (!entity) throw new EntryGoneError();
				if ((await galleryCount(tx, entityId)) >= MAX_GALLERY_IMAGES) {
					throw new GalleryFullError();
				}
				const [last] = await tx
					.select({ position: max(entityGalleryImages.position) })
					.from(entityGalleryImages)
					.where(eq(entityGalleryImages.entityId, entityId));
				await tx.insert(entityGalleryImages).values({
					assetId,
					ownerId: userId,
					universeId: ref.universeId,
					entityType: ref.type,
					entityId,
					position: (last?.position ?? -1) + 1,
					caption,
					descriptionMd
				});
			}
		});
		if (!created.ok && created.code === 'not_found') return ENTRY_NOT_FOUND;
		return created;
	} catch (error) {
		if (error instanceof GalleryFullError) return GALLERY_FULL;
		if (error instanceof EntryGoneError) return ENTRY_NOT_FOUND;
		throw error;
	}
}

async function galleryCount(db: Database, entityId: string): Promise<number> {
	const [row] = await db
		.select({ n: count() })
		.from(entityGalleryImages)
		.where(eq(entityGalleryImages.entityId, entityId));
	return row?.n ?? 0;
}

function imageWhere(userId: string, entityId: string, imageId: string) {
	return and(
		eq(entityGalleryImages.assetId, imageId),
		eq(entityGalleryImages.entityId, entityId),
		eq(entityGalleryImages.ownerId, userId)
	);
}

/** Changes an image's caption and/or description; a field left out stays. */
export async function updateGalleryImage(
	db: Database,
	userId: string,
	entityId: string,
	imageId: string,
	patch: { caption?: string; descriptionMd?: string }
): Promise<{ ok: true } | ActionFailure> {
	if (!(await ownedEntity(db, userId, entityId))) return ENTRY_NOT_FOUND;
	const set: { caption?: string; descriptionMd?: string } = {};
	if (patch.caption !== undefined) {
		const caption = cleanText(patch.caption, MAX_CAPTION_LENGTH, 'caption');
		if (isFailure(caption)) return caption;
		set.caption = caption;
	}
	if (patch.descriptionMd !== undefined) {
		const description = cleanText(patch.descriptionMd, MAX_DESCRIPTION_LENGTH, 'description');
		if (isFailure(description)) return description;
		set.descriptionMd = description;
	}
	if (Object.keys(set).length === 0) return { ok: true };
	const updated = await db
		.update(entityGalleryImages)
		.set(set)
		.where(imageWhere(userId, entityId, imageId))
		.returning({ id: entityGalleryImages.assetId });
	return updated.length > 0 ? { ok: true } : IMAGE_NOT_FOUND;
}

/** Takes an image out of the gallery. The image is left for the unused image
 * sweep, which frees it once nothing else shows it. */
export async function removeGalleryImage(
	db: Database,
	userId: string,
	entityId: string,
	imageId: string
): Promise<{ ok: true } | ActionFailure> {
	if (!(await ownedEntity(db, userId, entityId))) return ENTRY_NOT_FOUND;
	const removed = await db
		.delete(entityGalleryImages)
		.where(imageWhere(userId, entityId, imageId))
		.returning({ id: entityGalleryImages.assetId });
	return removed.length > 0 ? { ok: true } : IMAGE_NOT_FOUND;
}

/** Puts the gallery in the given order. The ids must be exactly the
 * gallery's images, so an order made before another tab's change is refused
 * rather than half applied. */
export async function reorderGallery(
	db: Database,
	userId: string,
	entityId: string,
	ids: string[]
): Promise<{ ok: true } | ActionFailure> {
	const ref = await ownedEntity(db, userId, entityId);
	if (!ref) return ENTRY_NOT_FOUND;
	const table = entityTable(ref.type);
	return db.transaction(async (tx) => {
		await tx
			.select({ id: table.id })
			.from(table)
			.where(eq(table.id, entityId))
			.for('no key update');
		const current = await tx
			.select({ id: entityGalleryImages.assetId })
			.from(entityGalleryImages)
			.where(eq(entityGalleryImages.entityId, entityId));
		const have = new Set(current.map((row) => row.id));
		if (
			ids.length !== have.size ||
			new Set(ids).size !== ids.length ||
			ids.some((id) => !have.has(id))
		) {
			return {
				ok: false,
				code: 'conflict',
				reason: 'The gallery changed somewhere else. Reload the page and try again.'
			} satisfies ActionFailure;
		}
		for (const [position, id] of ids.entries()) {
			await tx
				.update(entityGalleryImages)
				.set({ position })
				.where(
					and(eq(entityGalleryImages.assetId, id), eq(entityGalleryImages.entityId, entityId))
				);
		}
		return { ok: true as const };
	});
}

export type GalleryImageRef = GalleryImage & {
	entityType: EntityType;
	entityId: string;
	entityName: string;
};

/** One gallery image of the writer's, in the given universe, with its entity:
 * null when it is not theirs, not in a gallery, or not in that universe. */
export async function galleryImageInUniverse(
	db: Database,
	userId: string,
	universeId: string,
	imageId: string
): Promise<(GalleryImageRef & { storageKey: string }) | null> {
	const [row] = await db
		.select({
			...imageColumns,
			storageKey: assets.storageKey,
			entityType: entityGalleryImages.entityType,
			entityId: entityGalleryImages.entityId
		})
		.from(entityGalleryImages)
		.innerJoin(assets, eq(assets.id, entityGalleryImages.assetId))
		.where(
			and(
				eq(entityGalleryImages.assetId, imageId),
				eq(entityGalleryImages.ownerId, userId),
				eq(assets.ownerId, userId),
				eq(entityGalleryImages.universeId, universeId),
				inLiveUniverse(entityGalleryImages.universeId)
			)
		);
	if (!row) return null;
	const table = entityTable(row.entityType);
	const [entity] = await db
		.select({ name: entityNameColumn(table) })
		.from(table)
		.where(ownedLiveEntity(table, row.entityId, userId));
	if (!entity) return null;
	return { ...row, entityName: entity.name };
}

/** The writer's gallery images in a universe whose caption, description or
 * entity name holds the query, as a plain substring. */
export async function searchGalleryImages(
	db: Database,
	userId: string,
	universeId: string,
	query: string,
	limit = 20
): Promise<GalleryImageRef[]> {
	const find = query.trim();
	const found: GalleryImageRef[] = [];
	for (const type of ENTITY_TYPES) {
		const table = entityTable(type);
		const name = entityNameColumn(table);
		const rows = await db
			.select({ ...imageColumns, entityId: entityGalleryImages.entityId, entityName: name })
			.from(entityGalleryImages)
			.innerJoin(assets, eq(assets.id, entityGalleryImages.assetId))
			.innerJoin(table, eq(table.id, entityGalleryImages.entityId))
			.where(
				and(
					eq(entityGalleryImages.entityType, type),
					eq(entityGalleryImages.ownerId, userId),
					eq(entityGalleryImages.universeId, universeId),
					eq(table.ownerId, userId),
					isNull(table.deletedAt),
					inLiveUniverse(table.universeId),
					or(
						containsText(entityGalleryImages.caption, find),
						containsText(entityGalleryImages.descriptionMd, find),
						containsText(name, find)
					)
				)
			)
			.orderBy(asc(name), asc(entityGalleryImages.position))
			.limit(limit);
		found.push(...rows.map((row) => ({ ...row, entityType: type })));
	}
	return found.slice(0, limit);
}
