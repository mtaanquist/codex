import { eq, sql } from 'drizzle-orm';
import type { Database } from '../../src/lib/server/auth';
import { connectionProfiles, users } from '../../src/lib/server/db/schema';
import type {
	ModelContextMap,
	ModelPricing,
	ModelVisionMap,
	SaveAccountInput,
	SaveResult
} from '../../src/lib/server/llm/config';
import type { ProviderId } from '../../src/lib/server/llm/providers/presets';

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
	key: 'price' | 'context' | 'priceManual' | 'contextManual' | 'vision',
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

// saveAccountLlmConfig with the connection set up first, as a writer does on
// Account > Connections: provider, endpoint and apiKey point the account at
// its Assistant profile for that provider and base URL, adding one when there
// is none, and save the key on it. Blank keeps the stored key.
export async function saveAccountLlmConfig(
	db: Database,
	userId: string,
	input: SaveAccountInput & {
		provider?: ProviderId;
		endpoint?: string;
		apiKey?: string;
		// What Account > Connections stores on the profile in use. A map
		// replaces the field on every model; {} clears it.
		supportsStreaming?: boolean;
		supportsTools?: boolean;
		modelContextManual?: ModelContextMap;
		modelVision?: ModelVisionMap;
		modelPricingManual?: ModelPricing;
	}
): Promise<SaveResult> {
	const {
		provider: given,
		endpoint: typed,
		apiKey,
		supportsStreaming,
		supportsTools,
		modelContextManual,
		modelVision,
		modelPricingManual,
		...rest
	} = input;
	const config = await import('../../src/lib/server/llm/config');
	if (given !== undefined || typed !== undefined || apiKey?.trim()) {
		const profiles = await import('../../src/lib/server/connection-profiles');
		const { providerPreset } = await import('../../src/lib/server/llm/providers/presets');
		const current = await profiles.useProfile(db, userId, 'assistant');
		const provider = given ?? (current?.provider as ProviderId | undefined) ?? 'custom';
		const preset = providerPreset(provider);
		const endpoint = preset?.baseUrl ?? (typed ?? current?.endpoint ?? '').trim();
		const same = (await profiles.listProfiles(db, userId, 'assistant')).find(
			(p) => p.provider === provider && p.endpoint === endpoint
		);
		if (!same) {
			const made = await profiles.createProfile(db, userId, {
				type: 'assistant',
				name: `Assistant - ${preset?.label ?? (endpoint || 'Custom endpoint')}`,
				provider,
				endpoint,
				apiKey,
				use: true
			});
			if (!made.ok) return { ok: false, reason: made.reason };
		} else {
			if (apiKey?.trim()) {
				const keyed = await profiles.updateProfile(db, userId, same.id, { apiKey });
				if (!keyed.ok) return keyed;
			}
			if (!same.inUse) await profiles.setUseProfile(db, userId, 'assistant', same.id);
		}
	}
	const saved = await config.saveAccountLlmConfig(db, userId, rest);
	if (!saved.ok) return saved;
	const settings = Object.fromEntries(
		Object.entries({ supportsStreaming, supportsTools }).filter(([, v]) => v !== undefined)
	);
	if (Object.keys(settings).length > 0) {
		await db
			.update(connectionProfiles)
			.set({ settings: sql`${connectionProfiles.settings} || ${JSON.stringify(settings)}::jsonb` })
			.where(
				eq(
					connectionProfiles.id,
					sql`(select ${users.assistantProfileId} from ${users} where ${users.id} = ${userId})`
				)
			);
	}
	for (const [key, map] of [
		['contextManual', modelContextManual],
		['vision', modelVision],
		['priceManual', modelPricingManual]
	] as const) {
		if (map) await seedDiscovered(db, userId, key, map);
	}
	return saved;
}
