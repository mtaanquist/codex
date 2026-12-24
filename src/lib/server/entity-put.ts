import { error } from '@sveltejs/kit';
import { db } from './db';
import { throwActionError } from './action-result';
import { ENTITY_TYPE, saveEntity, type EntitySaveKind } from './entity-save.ts';
import {
	entityAliasColumn,
	entityNameColumn,
	entityTable,
	ownedLiveEntity,
	ownsStoryInUniverse
} from './entity-lookups';
import { readStoryNotes } from './entity-story-notes';
import { isUuid } from '#lib/slug';
import { landedAnswer } from './landed-saves';
import { outdatedApp } from './outdated-app';
import { queueUniverseMentions } from './jobs';
import { rateLimitWrites } from './write-guard';
import { checkProseLength, readBaseHashes, readJson } from './validation';
import { cleanDetails } from '#lib/entity-snapshot';
import { entityFields, savedCategory } from '#lib/record-fields';
import { parseSaveOrder } from '#lib/save-order';

// The shared body of the character/place/lore PUT autosave endpoints: parse
// and validate the payload, save through the one entity flow, and queue the
// mention reindex when the name or tags changed.
export async function handleEntityPut(
	kind: EntitySaveKind,
	entityId: string,
	request: Request,
	userId: string
): Promise<Response> {
	const outdated = outdatedApp(request);
	if (outdated) return outdated;
	const payload = await readJson<{
		name?: unknown;
		aliases?: unknown;
		keywords?: unknown;
		summaryMd?: unknown;
		bodyMd?: unknown;
		details?: unknown;
		categoryId?: unknown;
		storyId?: unknown;
		storyNotesMd?: unknown;
		baseHashes?: unknown;
		overwrite?: unknown;
		order?: unknown;
		account?: unknown;
	}>(request);
	// Sent from a device copy of another account than the one signed in now:
	// the device keeps it, rather than reading the 404 as the entry gone.
	// A missing or unreadable account counts as none; checked before the rate
	// limit, so another account's replay does not use up this writer's allowance.
	if (typeof payload.account === 'string' && payload.account !== userId) {
		return Response.json({ wrongAccount: true }, { status: 409 });
	}
	rateLimitWrites(userId);
	if (typeof payload.name !== 'string' || typeof payload.bodyMd !== 'string') {
		error(400, 'name and bodyMd must be strings');
	}
	const order = parseSaveOrder(payload.order);
	if (order === 'invalid') error(400, 'order must name the copy saving and number the save');
	for (const id of [payload.categoryId, payload.storyId]) {
		if (typeof id === 'string' && !isUuid(id)) error(400, 'categoryId and storyId must be ids');
	}
	const rawTags = kind === 'lore' ? payload.keywords : payload.aliases;
	const tags = Array.isArray(rawTags)
		? rawTags.filter((tag): tag is string => typeof tag === 'string')
		: [];

	for (const text of [payload.bodyMd, payload.summaryMd, payload.storyNotesMd, tags.join('')]) {
		if (typeof text === 'string') checkProseLength(text);
	}

	const result = await saveEntity(db, kind, entityId, userId, {
		name: payload.name,
		tags,
		summaryMd: typeof payload.summaryMd === 'string' ? payload.summaryMd : null,
		bodyMd: payload.bodyMd,
		details: payload.details !== undefined ? cleanDetails(payload.details) : undefined,
		// Characters and places accept null to clear the category; lore's
		// category is NOT NULL in the schema, so null is not accepted there.
		categoryId: savedCategory(
			kind,
			payload.categoryId === null || typeof payload.categoryId === 'string'
				? payload.categoryId
				: undefined
		),
		storyId: typeof payload.storyId === 'string' ? payload.storyId : undefined,
		storyNotesMd: typeof payload.storyNotesMd === 'string' ? payload.storyNotesMd : undefined,
		baseHashes: readBaseHashes(payload.baseHashes),
		overwrite: payload.overwrite === true,
		order
	});
	if (!result.ok && 'conflict' in result) {
		// Changed in another tab or device since this editor last saw it; the
		// editor offers the stored version or keeping its own.
		return Response.json({ conflict: true, ...result.conflict }, { status: 409 });
	}
	if (!result.ok) throwActionError(result);
	if (result.mentionsAffected) {
		await queueUniverseMentions(result.universeId);
	}
	return Response.json({
		savedAt: new Date().toISOString(),
		// A later save from the same editor landed first; this one changed nothing.
		...(result.superseded ? { superseded: true } : {})
	});
}

// The shared GET of the same endpoints: whether a device copy's save landed
// (see landedAnswer), with the fields as the editor opened in ?story= loads them.
export async function handleEntityLanded(
	kind: EntitySaveKind,
	entityId: string,
	url: URL,
	userId: string
): Promise<Response> {
	const type = ENTITY_TYPE[kind];
	const table = entityTable(type);
	const [row] = await db
		.select({
			landedSaves: table.landedSaves,
			name: entityNameColumn(table),
			tags: entityAliasColumn(table),
			summaryMd: table.summaryMd,
			bodyMd: table.bodyMd,
			details: table.details,
			categoryId: table.categoryId,
			universeId: table.universeId
		})
		.from(table)
		.where(ownedLiveEntity(table, entityId, userId));
	const story = url.searchParams.get('story');
	return landedAnswer(url, row?.landedSaves, async () => {
		// Like the PUT: only a live story of the owner's in this universe.
		// shortcut: a story trashed during the restore leaves its notes out, so the
		// next save meets a needless conflict copy (no words lost); answer them
		// from the trashed story too if that shows up.
		const ownStory =
			story && isUuid(story) && (await ownsStoryInUniverse(db, story, userId, row.universeId));
		return entityFields({
			...row,
			categoryId: savedCategory(kind, row.categoryId),
			storyNotesMd: ownStory ? await readStoryNotes(db, type, entityId, story) : undefined
		});
	});
}
