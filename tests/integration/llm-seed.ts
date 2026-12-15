import { eq } from 'drizzle-orm';
import type { Database } from '../../src/lib/server/auth';
import { connectionProfiles, users } from '../../src/lib/server/db/schema';
import type { ModelContextMap, ModelPricing } from '../../src/lib/server/llm/config';

// Seeds the discovered price snapshot on the Assistant profile in use
// directly, without the row lock. The app stores it with discoverProfileModels.
export async function saveModelPricing(
	db: Database,
	userId: string,
	pricing: ModelPricing
): Promise<void> {
	await seedDiscovered(db, userId, 'price', pricing);
}

// Seeds the discovered context windows, like saveModelPricing. The writer's
// own entries are not touched.
export async function saveModelContext(
	db: Database,
	userId: string,
	context: ModelContextMap
): Promise<void> {
	await seedDiscovered(db, userId, 'context', context);
}

// Replaces one field on every model of the profile in use with the map.
async function seedDiscovered(
	db: Database,
	userId: string,
	key: 'price' | 'context',
	map: Record<string, unknown>
): Promise<void> {
	const [row] = await db
		.select({ id: connectionProfiles.id, models: connectionProfiles.models })
		.from(users)
		.innerJoin(connectionProfiles, eq(connectionProfiles.id, users.assistantProfileId))
		.where(eq(users.id, userId));
	if (!row) return;
	const models: Record<string, Record<string, unknown>> = {};
	for (const [id, model] of Object.entries(row.models as Record<string, object>)) {
		const rest: Record<string, unknown> = { ...model };
		delete rest[key];
		models[id] = rest;
	}
	for (const [id, value] of Object.entries(map)) models[id] = { ...models[id], [key]: value };
	await db
		.update(connectionProfiles)
		.set({ models: models as never })
		.where(eq(connectionProfiles.id, row.id));
}
