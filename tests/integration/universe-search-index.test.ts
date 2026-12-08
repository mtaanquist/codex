import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import {
	embeddingIndexes,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';

// The search index block on the universe page: who sees it, and when.

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});

process.env.APP_SECRET = process.env.APP_SECRET || 'universe-search-index-secret';

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { saveAccountLlmConfig } = await import('#lib/server/llm/config');
const { saveEmbeddingsConfig } = await import('#lib/server/llm/embeddings');
const universePage = await import('../../src/routes/universes/[id]/[[section]]/+page.server');

type User = { id: string };
let owner: User;
let other: User;
let universeId: string;

async function makeUser(email: string): Promise<User> {
	const [user] = await db
		.insert(users)
		.values({ email, displayName: 'W', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	return user;
}

async function assistantOn(userId: string, enabled = true) {
	await saveAccountLlmConfig(db, userId, {
		enabled,
		assistantName: '',
		persona: 'balanced',
		provider: 'anthropic',
		endpoint: '',
		apiKey: 'sk-ant',
		models: {}
	});
}

async function embeddingsOn(userId: string, enabled = true) {
	await saveEmbeddingsConfig(db, userId, {
		enabled,
		provider: 'custom',
		endpoint: 'http://embeddings.test/v1',
		apiKey: '',
		model: 'fake-embed',
		pricePerToken: 0.000001
	});
}

type Loaded = { searchIndex: { status: Record<string, unknown>; autoIndex: boolean } | null };
async function load(user: User, id = 'saltmarsh'): Promise<Loaded> {
	return (await universePage.load({
		params: { id },
		locals: { user, session: null },
		url: new URL(`http://localhost/universes/${id}`)
	} as never)) as Loaded;
}

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table scene_chunks, embedding_indexes, scenes, stories, universes, users cascade'
	);
	owner = await makeUser('owner@example.com');
	other = await makeUser('other@example.com');
	for (const user of [owner, other]) {
		await assistantOn(user.id);
		await embeddingsOn(user.id);
	}
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: owner.id, name: 'Saltmarsh', slug: 'saltmarsh' })
		.returning({ id: universes.id });
	universeId = universe.id;
	const [story] = await db
		.insert(stories)
		.values({ universeId, ownerId: owner.id, title: 'Tides' })
		.returning({ id: stories.id });
	await db.insert(scenes).values([
		{ storyId: story.id, globalPosition: 0, bodyMd: 'x'.repeat(400) },
		{ storyId: story.id, globalPosition: 1, bodyMd: 'y'.repeat(400) }
	]);
});

describe('the universe page search index', () => {
	it('shows the owner how far the index is', async () => {
		const { searchIndex } = await load(owner);
		expect(searchIndex).toEqual({
			autoIndex: expect.any(Boolean),
			status: {
				universeId,
				name: 'Saltmarsh',
				state: 'off',
				held: false,
				scenes: 2,
				indexed: 0
			}
		});
		// Only this universe, also when the owner has others.
		const [second] = await db
			.insert(universes)
			.values({ ownerId: owner.id, name: 'Brine', slug: 'brine' })
			.returning({ id: universes.id });
		await db.insert(stories).values({ universeId: second.id, ownerId: owner.id, title: 'Salt' });
		expect((await load(owner)).searchIndex?.status.universeId).toBe(universeId);
		expect((await load(owner, 'brine')).searchIndex?.status.universeId).toBe(second.id);
	});

	it('shows a started index as partly done', async () => {
		await db.insert(embeddingIndexes).values({ userId: owner.id, universeId });
		expect((await load(owner)).searchIndex?.status).toMatchObject({ state: 'partial' });
	});

	it('says when the universe is held back for the writer', async () => {
		await saveEmbeddingsConfig(db, owner.id, {
			enabled: true,
			provider: 'custom',
			endpoint: 'http://embeddings.test/v1',
			apiKey: '',
			model: 'fake-embed',
			pricePerToken: 0.000001,
			autoIndex: true
		});
		// What the automatic sweep records when the total rule holds it back.
		await pool.query(
			`update users set llm_config = llm_config || jsonb_build_object('embeddingAutoIndexHeld', jsonb_build_array($2::text)) where id = $1`,
			[owner.id, universeId]
		);
		expect((await load(owner)).searchIndex).toMatchObject({
			autoIndex: true,
			status: { held: true }
		});
	});

	it('loads only on Details', async () => {
		const data = (await universePage.load({
			params: { id: 'saltmarsh', section: 'history' },
			locals: { user: owner, session: null },
			url: new URL('http://localhost/universes/saltmarsh/history')
		} as never)) as Loaded;
		expect(data.searchIndex).toBeNull();
	});

	it('is not there for anyone but the owner', async () => {
		await expect(load(other)).rejects.toMatchObject({ status: 404 });
	});

	it('hides while the Assistant is off', async () => {
		await assistantOn(owner.id, false);
		expect((await load(owner)).searchIndex).toBeNull();
	});

	it('hides while embeddings are off or not set up', async () => {
		await embeddingsOn(owner.id, false);
		expect((await load(owner)).searchIndex).toBeNull();
		await saveEmbeddingsConfig(db, owner.id, {
			enabled: true,
			provider: 'custom',
			endpoint: 'http://embeddings.test/v1',
			apiKey: '',
			model: '',
			pricePerToken: 0.000001
		});
		expect((await load(owner)).searchIndex).toBeNull();
	});

	it('hides when the owner has no story here', async () => {
		await pool.query('truncate table scenes, stories cascade');
		expect((await load(owner)).searchIndex).toBeNull();
	});
});
