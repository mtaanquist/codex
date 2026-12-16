import { randomUUID } from 'node:crypto';
import type { Database } from '../../src/lib/server/auth';
import { eq } from 'drizzle-orm';
import {
	connectionProfiles,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';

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

/**
 * An Embeddings connection profile put in use, with the model picked under
 * it and embeddings switched on unless `enabled` says otherwise. A price is
 * USD per token on that model. Inserted directly, so a loopback base URL is
 * not held to the egress policy at save. Returns the profile id.
 */
export async function seedEmbeddings(
	db: Database,
	userId: string,
	opts: {
		provider?: 'openai' | 'voyage' | 'custom';
		endpoint?: string;
		apiKey?: string;
		model?: string;
		pricePerToken?: number;
		enabled?: boolean;
		autoIndex?: boolean;
	} = {}
): Promise<string> {
	const { profileServer } = await import('../../src/lib/server/connection-profiles');
	const { embeddingPreset } = await import('../../src/lib/server/llm/embeddings/presets');
	const { encryptSecret } = await import('../../src/lib/server/crypto');
	const { saveEmbeddingsConfig } = await import('../../src/lib/server/llm/embeddings/config');
	const provider = opts.provider ?? 'custom';
	const endpoint = embeddingPreset(provider)?.baseUrl ?? opts.endpoint ?? '';
	const model = opts.model ?? 'fake-embed';
	const [profile] = await db
		.insert(connectionProfiles)
		.values({
			type: 'embeddings',
			userId,
			name: `Embeddings ${randomUUID()}`,
			provider,
			endpoint,
			apiKeyEnc: opts.apiKey ? encryptSecret(opts.apiKey) : null,
			keyServer: opts.apiKey ? profileServer({ type: 'embeddings', provider, endpoint }) : null,
			models:
				opts.pricePerToken === undefined ? {} : { [model]: { pricePerToken: opts.pricePerToken } }
		})
		.returning({ id: connectionProfiles.id });
	await db.update(users).set({ embeddingsProfileId: profile.id }).where(eq(users.id, userId));
	const saved = await saveEmbeddingsConfig(db, userId, {
		enabled: opts.enabled ?? true,
		model,
		...(opts.autoIndex === undefined ? {} : { autoIndex: opts.autoIndex })
	});
	if (!saved.ok) throw new Error(saved.reason);
	return profile.id;
}
