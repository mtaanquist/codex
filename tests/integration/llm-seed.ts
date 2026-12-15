import { eq, sql } from 'drizzle-orm';
import type { Database } from '../../src/lib/server/auth';
import { users } from '../../src/lib/server/db/schema';
import type { ModelContextMap, ModelPricing } from '../../src/lib/server/llm/config';

// Seeds the discovered price snapshot directly, without the row lock or the
// provider check. The app stores snapshots with saveDiscoverySnapshots.
export async function saveModelPricing(
	db: Database,
	userId: string,
	pricing: ModelPricing
): Promise<void> {
	await db
		.update(users)
		.set({
			llmConfig: sql`${users.llmConfig} || ${JSON.stringify({ modelPricing: pricing })}::jsonb`
		})
		.where(eq(users.id, userId));
}

// Seeds the discovered context windows, like saveModelPricing. The writer's
// own entries live in a separate map and are not touched.
export async function saveModelContext(
	db: Database,
	userId: string,
	context: ModelContextMap
): Promise<void> {
	await db
		.update(users)
		.set({
			llmConfig: sql`${users.llmConfig} || ${JSON.stringify({ modelContext: context })}::jsonb`
		})
		.where(eq(users.id, userId));
}
