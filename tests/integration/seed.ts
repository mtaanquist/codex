import { randomUUID } from 'node:crypto';
import type { Database } from '../../src/lib/server/auth';
import { scenes, stories, universes, users } from '../../src/lib/server/db/schema';

// The rows most tests start from, with every required column filled in; pass
// only what the test is about. Each returns the inserted row.

export async function seedUser(db: Database, values: Partial<typeof users.$inferInsert> = {}) {
	const email = values.email ?? `${randomUUID()}@example.com`;
	const [user] = await db
		.insert(users)
		.values({ email, displayName: email, passwordHash: 'x', role: 'user', ...values })
		.returning();
	return user;
}

async function seedUniverse(
	db: Database,
	ownerId: string,
	values: Partial<typeof universes.$inferInsert> = {}
) {
	const [universe] = await db
		.insert(universes)
		.values({ ownerId, name: 'U', ...values })
		.returning();
	return universe;
}

/** A story, in a new universe unless `values.universeId` names one. */
export async function seedStory(
	db: Database,
	ownerId: string,
	values: Partial<typeof stories.$inferInsert> = {}
) {
	const universeId = values.universeId ?? (await seedUniverse(db, ownerId)).id;
	const [story] = await db
		.insert(stories)
		.values({ ownerId, title: 'S', ...values, universeId })
		.returning();
	return story;
}

export async function seedScene(
	db: Database,
	storyId: string,
	values: Partial<typeof scenes.$inferInsert> = {}
) {
	const [scene] = await db
		.insert(scenes)
		.values({ storyId, globalPosition: 1, ...values })
		.returning();
	return scene;
}
