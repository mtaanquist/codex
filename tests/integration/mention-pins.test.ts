import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	characters,
	entityMentions,
	places,
	placeStoryMemberships,
	universes
} from '../../src/lib/server/db/schema';
import { clearMentionPin, listMentionPins, setMentionPin } from '../../src/lib/server/mention-pins';
import { rebuildSceneMentions } from '../../src/lib/server/mentions';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { seedScene, seedStory, seedUser } from './seed';

// Shared names: "Will" is both a character and a place. Attribution is
// deterministic, story members outrank, and a pin overrides.

let pool: pg.Pool;
let db: Database;
let ownerId: string;
let strangerId: string;
let storyId: string;
let sceneId: string;
let willCharacterId: string;
let willPlaceId: string;

async function attributedTo() {
	const rows = await db
		.select({ targetType: entityMentions.targetType, targetId: entityMentions.targetId })
		.from(entityMentions)
		.where(eq(entityMentions.sourceId, sceneId));
	expect(rows).toHaveLength(1);
	return rows[0];
}

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table mention_pins, entity_mentions, character_story_memberships, place_story_memberships, scenes, chapters, places, characters, stories, universes, users cascade'
	);

	const owner = await seedUser(db, { email: 'pin@example.com', displayName: 'P' });
	ownerId = owner.id;
	const stranger = await seedUser(db, { email: 'pin2@example.com', displayName: 'P2' });
	strangerId = stranger.id;
	const [universe] = await db.insert(universes).values({ ownerId, name: 'U' }).returning();
	const story = await seedStory(db, ownerId, { universeId: universe.id, title: 'S' });
	storyId = story.id;
	const scene = await seedScene(db, storyId, {
		globalPosition: 1,
		bodyMd: 'Will stood at the gate.'
	});
	sceneId = scene.id;

	const [willCharacter] = await db
		.insert(characters)
		.values({ universeId: universe.id, ownerId, name: 'Will' })
		.returning();
	willCharacterId = willCharacter.id;
	const [willPlace] = await db
		.insert(places)
		.values({ universeId: universe.id, ownerId, name: 'Will' })
		.returning();
	willPlaceId = willPlace.id;
});

afterAll(async () => {
	await pool.end();
});

describe('shared-name attribution in the index', () => {
	it('the deterministic default prefers the character', async () => {
		await rebuildSceneMentions(db, sceneId);
		expect(await attributedTo()).toEqual({ targetType: 'character', targetId: willCharacterId });
	});

	it('a story member outranks the default', async () => {
		await db.insert(placeStoryMemberships).values({ placeId: willPlaceId, storyId });
		await rebuildSceneMentions(db, sceneId);
		expect(await attributedTo()).toEqual({ targetType: 'place', targetId: willPlaceId });
	});

	it('a pin overrides the member rule', async () => {
		await db.insert(placeStoryMemberships).values({ placeId: willPlaceId, storyId });
		const result = await setMentionPin(db, ownerId, storyId, 'Will', 'character', willCharacterId);
		expect(result).toMatchObject({ ok: true });
		await rebuildSceneMentions(db, sceneId);
		expect(await attributedTo()).toEqual({ targetType: 'character', targetId: willCharacterId });
	});

	it('clearing the pin falls back to the member rule', async () => {
		await db.insert(placeStoryMemberships).values({ placeId: willPlaceId, storyId });
		await setMentionPin(db, ownerId, storyId, 'Will', 'character', willCharacterId);
		expect(await clearMentionPin(db, ownerId, storyId, 'Will')).toBe(true);
		expect(await listMentionPins(db, storyId)).toEqual(new Map());
		await rebuildSceneMentions(db, sceneId);
		expect(await attributedTo()).toEqual({ targetType: 'place', targetId: willPlaceId });
	});

	it('keeps one pin for a name in both apostrophe styles, and clears either', async () => {
		await setMentionPin(db, ownerId, storyId, "W'ill", 'character', willCharacterId);
		await setMentionPin(db, ownerId, storyId, 'W\u2019ill', 'place', willPlaceId);
		expect(await listMentionPins(db, storyId)).toEqual(new Map([['W\u2019ill', willPlaceId]]));
		expect(await clearMentionPin(db, ownerId, storyId, "W'ill")).toBe(true);
		expect(await listMentionPins(db, storyId)).toEqual(new Map());
	});

	it('only the owner can pin, and the target must share the universe', async () => {
		expect(
			await setMentionPin(db, strangerId, storyId, 'Will', 'place', willPlaceId)
		).toMatchObject({
			ok: false,
			code: 'not_found'
		});
		expect(
			await setMentionPin(db, ownerId, storyId, 'Will', 'character', willPlaceId)
		).toMatchObject({ ok: false });
	});
});
