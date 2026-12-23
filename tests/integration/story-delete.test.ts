import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	characters,
	characterStoryMemberships,
	characterStoryNotes,
	chapters,
	entityCategories,
	entityMentions,
	entityRelationships,
	loreEntries,
	notes,
	placeStoryMemberships,
	places,
	publicationAssets,
	publications,
	refusedEdits,
	relationTypes,
	revisions,
	sceneMarkers,
	scenes,
	stories,
	universes
} from '../../src/lib/server/db/schema';
import { destroyScene, trashScene } from '../../src/lib/server/scene-lifecycle';
import { destroyStory, trashStory } from '../../src/lib/server/story-lifecycle';
import { purgeUniverse, trashUniverse } from '../../src/lib/server/universe-lifecycle';
import type { Database } from '../../src/lib/server/auth';
import { ensureBuiltInRelationTypes, ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { seedScene, seedStory, seedUser } from './seed';

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let universeId: string;
let storyId: string;
let otherStoryId: string;
let characterId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table publication_assets, publications, scene_markers, revisions, entity_mentions, entity_relationships, character_story_memberships, place_story_memberships, character_story_notes, place_story_notes, lore_story_notes, scenes, chapters, characters, places, lore_entries, entity_categories, stories, universes, users cascade'
	);
	await ensureBuiltInRelationTypes(pool);

	const owner = await seedUser(db, { email: 'del@example.com', displayName: 'Del' });
	ownerId = owner.id;
	const [universe] = await db.insert(universes).values({ ownerId, name: 'U' }).returning();
	universeId = universe.id;
	const [story] = await db
		.insert(stories)
		.values({ universeId, ownerId, title: 'Doomed', visibility: 'public', isAdult: false })
		.returning();
	storyId = story.id;
	const other = await seedStory(db, ownerId, { universeId, title: 'Survivor' });
	otherStoryId = other.id;

	// Universe-scoped entities that must survive the story delete.
	const [category] = await db
		.insert(entityCategories)
		.values({ universeId, ownerId, name: 'Lore', sortOrder: 0 })
		.returning();
	const [alice] = await db
		.insert(characters)
		.values({ universeId, ownerId, name: 'Alice' })
		.returning();
	characterId = alice.id;
	const [place] = await db
		.insert(places)
		.values({ universeId, ownerId, name: 'Halden' })
		.returning();
	await db
		.insert(loreEntries)
		.values({ universeId, ownerId, categoryId: category.id, title: 'Toll-pass' });

	// One of every story-scoped row.
	const [chapter] = await db
		.insert(chapters)
		.values({ storyId, title: 'Ch1', position: 1 })
		.returning();
	const scene = await seedScene(db, storyId, {
		chapterId: chapter.id,
		globalPosition: 1,
		title: 'S1',
		bodyMd: 'Alice.'
	});
	await db
		.insert(sceneMarkers)
		.values({ sceneId: scene.id, ownerId, anchorStart: 0, anchorEnd: 5 });
	await db.insert(revisions).values({ entityType: 'scene', entityId: scene.id, bodyMd: 'Alice.' });
	// A note pinned to the scene; notes.scene_id has no ON DELETE action.
	await db
		.insert(notes)
		.values({ ownerId, universeId, storyId, sceneId: scene.id, title: 'Scene note' });
	await db.insert(entityMentions).values({
		sourceType: 'scene',
		sourceId: scene.id,
		targetType: 'character',
		targetId: alice.id,
		position: 0,
		surroundingText: 'Alice.'
	});
	await db.insert(characterStoryNotes).values({ characterId: alice.id, storyId, notesMd: 'note' });
	await db.insert(characterStoryMemberships).values({ characterId: alice.id, storyId });
	await db.insert(placeStoryMemberships).values({ placeId: place.id, storyId });
	// A story-scoped relationship and a universe-wide one.
	const [livesIn] = await db.select().from(relationTypes).where(eq(relationTypes.key, 'lives_in'));
	await db.insert(entityRelationships).values({
		universeId,
		ownerId,
		fromType: 'character',
		fromId: alice.id,
		toType: 'place',
		toId: place.id,
		relationTypeId: livesIn.id,
		storyId
	});
	await db.insert(entityRelationships).values({
		universeId,
		ownerId,
		fromType: 'character',
		fromId: alice.id,
		toType: 'place',
		toId: place.id,
		relationTypeId: livesIn.id,
		storyId: null
	});
	// A published edition with an asset reference.
	const [pub] = await db
		.insert(publications)
		.values({ storyId, ownerId, handle: 'del', title: 'Doomed', content: {}, isCurrent: true })
		.returning();
	const [asset] = await db
		.insert(schema.assets)
		.values({
			ownerId,
			universeId,
			kind: 'inline',
			filename: 'x.png',
			contentType: 'image/png',
			byteSize: 1,
			storageKey: 'k'
		})
		.returning();
	await db.insert(publicationAssets).values({ publicationId: pub.id, assetId: asset.id });
});

afterAll(async () => {
	await pool.end();
});

describe('destroyStory', () => {
	it('refuses a story the user does not own', async () => {
		const stranger = await seedUser(db, { email: 's@example.com', displayName: 'S' });
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, storyId));
		expect(await destroyStory(db, stranger.id, storyId)).toBe(false);
		const [stillThere] = await db.select().from(stories).where(eq(stories.id, storyId));
		expect(stillThere).toBeDefined();
	});

	it('clears every story-scoped row and leaves the universe intact', async () => {
		expect(await trashStory(db, ownerId, storyId)).toBe(true);
		expect(await destroyStory(db, ownerId, storyId)).toBe(true);

		// The story and all its scoped rows are gone.
		expect(await db.select().from(stories).where(eq(stories.id, storyId))).toHaveLength(0);
		expect(await db.select().from(chapters).where(eq(chapters.storyId, storyId))).toHaveLength(0);
		expect(await db.select().from(scenes).where(eq(scenes.storyId, storyId))).toHaveLength(0);
		expect(await db.select().from(notes).where(eq(notes.storyId, storyId))).toHaveLength(0);
		expect(
			await db.select().from(publications).where(eq(publications.storyId, storyId))
		).toHaveLength(0);
		expect(
			await db
				.select()
				.from(characterStoryMemberships)
				.where(eq(characterStoryMemberships.storyId, storyId))
		).toHaveLength(0);
		expect(
			await db.select().from(entityRelationships).where(eq(entityRelationships.storyId, storyId))
		).toHaveLength(0);

		// Universe-scoped entities survive.
		const [alice] = await db.select().from(characters).where(eq(characters.id, characterId));
		expect(alice).toBeDefined();
		expect(
			await db.select().from(characters).where(eq(characters.universeId, universeId))
		).toHaveLength(1);
		// The other story and the universe-wide relationship survive.
		expect(await db.select().from(stories).where(eq(stories.id, otherStoryId))).toHaveLength(1);
		const universeWide = await db
			.select()
			.from(entityRelationships)
			.where(and(eq(entityRelationships.universeId, universeId)));
		expect(universeWide).toHaveLength(1);
	});
});

// Ids are unique per table only, and offline ops choose the ids of new scenes
// and chapters, so an item of another type (and owner) can carry the same one.
describe('History of another item under the same id', () => {
	type Kept = 'scene' | 'character';
	async function keep(entityType: Kept, entityId: string) {
		const victim = await seedUser(db);
		await db.insert(revisions).values({ entityType, entityId, bodyMd: 'Theirs.', wordCount: 1 });
		await db
			.insert(refusedEdits)
			.values({ ownerId: victim.id, entityType, entityId, bodyMd: 'Theirs, waiting.' });
	}
	async function kept(entityType: Kept, entityId: string) {
		const history = await db
			.select()
			.from(revisions)
			.where(and(eq(revisions.entityType, entityType), eq(revisions.entityId, entityId)));
		const copies = await db
			.select()
			.from(refusedEdits)
			.where(and(eq(refusedEdits.entityType, entityType), eq(refusedEdits.entityId, entityId)));
		return [history.length, copies.length];
	}

	it('stays when a story with a chapter and a scene of those ids is deleted for good', async () => {
		const story = await seedStory(db, ownerId, { universeId });
		const [chapter] = await db
			.insert(chapters)
			.values({ storyId: story.id, position: 1 })
			.returning();
		const scene = await seedScene(db, story.id);
		await keep('scene', chapter.id);
		await keep('character', scene.id);
		await trashStory(db, ownerId, story.id);
		expect(await destroyStory(db, ownerId, story.id)).toBe(true);
		expect(await kept('scene', chapter.id)).toEqual([1, 1]);
		expect(await kept('character', scene.id)).toEqual([1, 1]);
	});

	it('stays when a scene of that id is deleted for good', async () => {
		const scene = await seedScene(db, otherStoryId);
		await keep('character', scene.id);
		await trashScene(db, ownerId, scene.id);
		expect(await destroyScene(db, ownerId, scene.id)).toBe(true);
		expect(await kept('character', scene.id)).toEqual([1, 1]);
	});

	it('stays when a universe with an entity of that id is purged', async () => {
		await keep('scene', characterId);
		await trashUniverse(db, ownerId, universeId);
		expect(await purgeUniverse(db, universeId)).toBe(true);
		expect(await kept('scene', characterId)).toEqual([1, 1]);
	});
});
