import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	characters,
	characterStoryMemberships,
	characterStoryNotes,
	entityCategories,
	entityMentions,
	entityRelationships,
	entitySuggestions,
	loreEntries,
	mentionPins,
	places,
	relationTypes,
	revisions
} from '../../src/lib/server/db/schema';
import {
	destroyEntity,
	ENTITY_TRASH_DAYS,
	listEntitiesDueForPurge,
	listTrashedEntities,
	purgeEntity,
	restoreEntity,
	trashEntity
} from '../../src/lib/server/entity-trash';
import { entryNamed } from '../../src/lib/server/entity-lookups';
import { listEntityChanges } from '../../src/lib/server/entity-suggestions';
import { saveEntity } from '../../src/lib/server/entity-save';
import { rebuildSceneMentions } from '../../src/lib/server/mentions';
import { reviewMentionData } from '../../src/lib/server/mention-entities';
import { storyEntityLists } from '../../src/lib/server/membership';
import { getEntityCard, planEntityLists, resolvePlanEntity } from '../../src/lib/server/plan-data';
import { listEntityRelationships } from '../../src/lib/server/relationships';
import { recordEntityRevision, restoreRevision } from '../../src/lib/server/revisions';
import { saveCategories, universeContents } from '../../src/lib/server/categories';
import { getDraft, saveDraft } from '../../src/lib/server/story-drafts';
import { searchAll } from '../../src/lib/server/search';
import { readChanges } from '../../src/lib/server/sync-changes';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { seedScene, seedStory, seedUser } from './seed';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let strangerId: string;
let universeId: string;
let storyId: string;
let sceneId: string;
let foxId: string;
let denId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

afterAll(async () => {
	await pool.end();
});

beforeEach(async () => {
	await pool.query('truncate table universes, users, revisions, entity_mentions cascade');
	ownerId = (await seedUser(db)).id;
	strangerId = (await seedUser(db)).id;
	const story = await seedStory(db, ownerId);
	storyId = story.id;
	universeId = story.universeId;
	sceneId = (await seedScene(db, storyId, { bodyMd: 'Fox ran to the Den.' })).id;
	[{ id: foxId }] = await db
		.insert(characters)
		.values({ universeId, ownerId, name: 'Fox', bodyMd: 'Red.' })
		.returning();
	[{ id: denId }] = await db
		.insert(places)
		.values({ universeId, ownerId, name: 'Den' })
		.returning();
	const [type] = await db
		.insert(relationTypes)
		.values({
			universeId,
			key: 'lives',
			forwardLabel: 'lives in',
			reverseLabel: 'home of',
			fromType: 'character',
			toType: 'place'
		})
		.returning();
	await db.insert(entityRelationships).values({
		universeId,
		ownerId,
		relationTypeId: type.id,
		fromType: 'character',
		fromId: foxId,
		toType: 'place',
		toId: denId
	});
	await db.insert(characterStoryMemberships).values({ characterId: foxId, storyId });
	await db.insert(characterStoryNotes).values({ characterId: foxId, storyId, notesMd: 'Limps.' });
	await db
		.insert(mentionPins)
		.values({ storyId, name: 'Fox', targetType: 'character', targetId: foxId });
	await db.insert(entitySuggestions).values({
		ownerId,
		entityKind: 'character',
		entityId: foxId,
		universeId,
		field: 'alias',
		value: 'Reynard'
	});
	await recordEntityRevision(db, 'character', foxId);
	await rebuildSceneMentions(db, sceneId);
});

const trash = (id = foxId) => trashEntity(db, ownerId, universeId, id);
const denRelations = () => listEntityRelationships(db, universeId, { kind: 'place', id: denId });

// What each reader shows of the fox.
async function seen() {
	const lists = await planEntityLists(db, universeId);
	return {
		plan: lists.characters.length,
		page: (await resolvePlanEntity(db, universeId, foxId)) !== null,
		card: (await getEntityCard(db, ownerId, foxId)) !== null,
		story: (await storyEntityLists(db, universeId, storyId)).characters.length,
		named: (await entryNamed(db, universeId, 'Fox')) !== null,
		search: (await searchAll(db, ownerId, 'Fox')).filter((hit) => hit.type === 'character').length,
		cards: (
			await reviewMentionData(db, {
				universeId,
				storyId,
				sceneIds: [sceneId],
				restrictToMentioned: false
			})
		).entities.filter((entity) => entity.id === foxId).length,
		relations: (await denRelations()).length,
		changes: (await listEntityChanges(db, ownerId, universeId)).length,
		contents: (await universeContents(db, universeId)).characters
	};
}

describe('entity trash', () => {
	it('hides a deleted entry everywhere and brings it back whole', async () => {
		const before = await seen();
		expect(before).toEqual({
			plan: 1,
			page: true,
			card: true,
			story: 1,
			named: true,
			search: 1,
			cards: 1,
			relations: 1,
			changes: 1,
			contents: 1
		});
		expect(await trash()).toBe(true);
		expect(await trash()).toBe(false);
		expect(await seen()).toEqual({
			plan: 0,
			page: false,
			card: false,
			story: 0,
			named: false,
			search: 0,
			cards: 0,
			relations: 0,
			changes: 0,
			contents: 0
		});
		await rebuildSceneMentions(db, sceneId);
		expect(
			await db.select().from(entityMentions).where(eq(entityMentions.targetId, foxId))
		).toEqual([]);
		expect(await listTrashedEntities(db, ownerId, universeId)).toMatchObject([
			{ id: foxId, type: 'character', name: 'Fox', daysLeft: ENTITY_TRASH_DAYS }
		]);
		const save = { name: 'Fox', tags: [], summaryMd: '', bodyMd: 'Grey.' };
		expect(await saveEntity(db, 'character', foxId, ownerId, save)).toMatchObject({
			code: 'not_found'
		});

		expect(await restoreEntity(db, ownerId, universeId, foxId)).toBe(true);
		await rebuildSceneMentions(db, sceneId);
		expect(await seen()).toEqual(before);
		expect(await listTrashedEntities(db, ownerId, universeId)).toEqual([]);
	});

	it('is only for the owner, in the universe it is in', async () => {
		const other = await seedStory(db, ownerId);
		expect(await trashEntity(db, strangerId, universeId, foxId)).toBe(false);
		expect(await trashEntity(db, ownerId, other.universeId, foxId)).toBe(false);
		// A live entry is neither restored nor deleted for good.
		expect(await restoreEntity(db, ownerId, universeId, foxId)).toBe(false);
		expect(await destroyEntity(db, ownerId, universeId, foxId)).toBe(false);
		await trash();
		for (const [user, universe] of [
			[strangerId, universeId],
			[ownerId, other.universeId]
		]) {
			expect(await listTrashedEntities(db, user, universe)).toEqual([]);
			expect(await restoreEntity(db, user, universe, foxId)).toBe(false);
			expect(await destroyEntity(db, user, universe, foxId)).toBe(false);
		}
	});

	it('deletes for good with everything it held, and nothing of the others', async () => {
		await trash();
		expect(await destroyEntity(db, ownerId, universeId, foxId)).toBe(true);
		for (const table of [
			characters,
			characterStoryNotes,
			characterStoryMemberships,
			entityRelationships,
			entitySuggestions,
			mentionPins,
			revisions
		]) {
			expect(await db.select().from(table)).toEqual([]);
		}
		expect(await db.select().from(places)).toHaveLength(1);
		expect(await restoreEntity(db, ownerId, universeId, foxId)).toBe(false);
	});

	it('is due for the purge once its days are up', async () => {
		await trash();
		expect(await listEntitiesDueForPurge(db)).toEqual([]);
		const due = { dueAfterDays: ENTITY_TRASH_DAYS };
		expect(await purgeEntity(db, 'character', foxId, due)).toBe(false);
		await db
			.update(characters)
			.set({ deletedAt: new Date(Date.now() - (ENTITY_TRASH_DAYS + 1) * 86_400_000) });
		expect(await listEntitiesDueForPurge(db)).toEqual([{ type: 'character', id: foxId }]);
		expect(await purgeEntity(db, 'character', foxId, due)).toBe(true);
		expect(await db.select().from(characters)).toEqual([]);
	});

	it('keeps the relationship when the other entry is restored from History meanwhile', async () => {
		await recordEntityRevision(db, 'place', denId);
		const [revision] = await db.select().from(revisions).where(eq(revisions.entityId, denId));
		await trash();
		expect(await restoreRevision(db, ownerId, revision.id, 'place', denId)).toMatchObject({
			ok: true
		});
		await restoreEntity(db, ownerId, universeId, foxId);
		expect(await denRelations()).toHaveLength(1);
	});

	// Both ways round: the revision was made while the other entry was in the
	// trash, and is restored before or after that entry is back.
	it.each([true, false])(
		'keeps the relationship across a revision made meanwhile (other entry back first: %s)',
		async (backFirst) => {
			await trash();
			await recordEntityRevision(db, 'place', denId);
			const [revision] = await db.select().from(revisions).where(eq(revisions.entityId, denId));
			await db.update(places).set({ bodyMd: 'Dug deeper.' }).where(eq(places.id, denId));
			if (backFirst) await restoreEntity(db, ownerId, universeId, foxId);
			expect(await restoreRevision(db, ownerId, revision.id, 'place', denId)).toMatchObject({
				ok: true
			});
			if (!backFirst) await restoreEntity(db, ownerId, universeId, foxId);
			expect(await denRelations()).toHaveLength(1);
		}
	);

	it('keeps a relationship changed since the revision while the other entry is in the trash', async () => {
		await recordEntityRevision(db, 'place', denId);
		const [revision] = await db.select().from(revisions).where(eq(revisions.entityId, denId));
		await db.update(entityRelationships).set({ notesMd: 'Since spring.' });
		await trash();
		await restoreRevision(db, ownerId, revision.id, 'place', denId);
		await restoreEntity(db, ownerId, universeId, foxId);
		expect(await denRelations()).toMatchObject([{ notesMd: 'Since spring.' }]);
	});

	it('is left out of a draft saved meanwhile, with its relationships', async () => {
		await trash();
		const saved = await saveDraft(db, ownerId, storyId, { label: 'Without', note: '' });
		if (!saved.ok) throw new Error('The draft was not saved');
		const draft = await getDraft(db, storyId, saved.id);
		expect(draft?.content.entities.map((entity) => entity.id)).toEqual([denId]);
		expect(draft?.content.relationships).toEqual([]);
	});

	it('holds its category while in the trash', async () => {
		const [keep, used] = await db
			.insert(entityCategories)
			.values([
				{ universeId, ownerId, name: 'Lore', sortOrder: 0 },
				{ universeId, ownerId, name: 'Songs', sortOrder: 1 }
			])
			.returning();
		const [song] = await db
			.insert(loreEntries)
			.values({ universeId, ownerId, title: 'Lament', categoryId: used.id })
			.returning();
		await trash(song.id);
		expect(
			await saveCategories(
				db,
				{ universeId, ownerId },
				[{ id: keep.id, name: 'Lore', color: null }],
				[used.id]
			)
		).toMatchObject({ ok: false, inUse: used.id });
	});

	it('leaves the offline copies, and comes back to them', async () => {
		const first = await readChanges(db, ownerId, null);
		expect(first.characters).toHaveLength(1);
		await trash();
		const gone = await readChanges(db, ownerId, first.cursor);
		expect(gone.characters).toEqual([]);
		expect(gone.deleted).toContainEqual({ kind: 'character', id: foxId });
		expect((await readChanges(db, ownerId, null)).characters).toEqual([]);
		await restoreEntity(db, ownerId, universeId, foxId);
		const back = await readChanges(db, ownerId, gone.cursor);
		expect(back.characters.map((row) => row.id)).toEqual([foxId]);
		expect(back.deleted).toEqual([]);
	});
});
