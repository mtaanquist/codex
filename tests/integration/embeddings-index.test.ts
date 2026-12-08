import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import type { JobWithMetadata } from 'pg-boss';
import * as schema from '../../src/lib/server/db/schema';
import {
	assistantUsage,
	embeddingIndexes,
	sceneChunks,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import type { EmbeddingsProvider } from '../../src/lib/server/llm/embeddings';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

process.env.APP_SECRET = process.env.APP_SECRET || 'embeddings-index-test-secret';

const { saveAccountLlmConfig, saveStoryLlmOverride } =
	await import('../../src/lib/server/llm/config');
const { saveEmbeddingsConfig } = await import('../../src/lib/server/llm/embeddings/config');
const { EMBED_BATCH_SIZE } = await import('../../src/lib/server/llm/embeddings/embed');
const { encryptSecret } = await import('../../src/lib/server/crypto');
const {
	indexScenes,
	enableEmbeddingIndex,
	completeEmbeddingIndex,
	removeEmbeddingIndex,
	nearestChunks,
	storyIndexOwner,
	storiesBehindIndex,
	estimateEmbeddingIndex,
	embeddingIndexStatus
} = await import('../../src/lib/server/llm/embeddings/scene-index');
const { trashScene, restoreScene, destroyScene } =
	await import('../../src/lib/server/scene-lifecycle');
const { purgeStory } = await import('../../src/lib/server/story-delete');
const { purgeUniverse } = await import('../../src/lib/server/universe-lifecycle');
const { purgeAccount } = await import('../../src/lib/server/account-deletion');
const { createHandlers } = await import('../../src/worker/handlers');
type WorkerDeps = import('../../src/worker/handlers').WorkerDeps;

// The search index (scene_chunks), against the test database and a fake
// embeddings provider. A passage's vector counts a few words, so a query for
// "sea" lands nearest the passages about the sea.

const WORDS = ['sea', 'fire', 'love'];
function vectorOf(text: string): number[] {
	const lower = text.toLowerCase();
	return [...WORDS.map((w) => lower.split(w).length - 1), 1];
}

let pool: pg.Pool;
let db: Database;
let inputs: string[][] = [];
let failWith: Error | null = null;
const provider: EmbeddingsProvider = {
	async embed(request) {
		if (failWith) throw failWith;
		inputs.push(request.input);
		return {
			vectors: request.input.map(vectorOf),
			usage: { promptTokens: request.input.length * 10, completionTokens: 0 }
		};
	}
};
const deps = { provider, sleep: async () => {} };

let userId: string;
let universeId: string;
let storyId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

afterAll(async () => {
	await pool.end();
});

async function makeUser(email: string) {
	const [user] = await db
		.insert(users)
		.values({ email, displayName: email.split('@')[0], passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	await saveAccountLlmConfig(db, user.id, {
		enabled: true,
		assistantName: '',
		persona: 'balanced',
		provider: 'anthropic',
		endpoint: '',
		apiKey: 'sk-ant',
		models: {}
	});
	await saveEmbeddingsConfig(db, user.id, {
		enabled: true,
		provider: 'custom',
		endpoint: 'http://embeddings.test/v1',
		apiKey: '',
		model: 'fake-embed',
		pricePerToken: 0.000001
	});
	return user.id;
}

async function makeStory(ownerId: string, inUniverse: string, title = 'Tides') {
	const [story] = await db
		.insert(stories)
		.values({ universeId: inUniverse, ownerId, title })
		.returning({ id: stories.id });
	return story.id;
}

async function makeScene(inStory: string, bodyMd: string, position = 0) {
	const [scene] = await db
		.insert(scenes)
		.values({ storyId: inStory, globalPosition: position, bodyMd, title: `Scene ${position}` })
		.returning({ id: scenes.id });
	return scene.id;
}

async function chunksOf(sceneId: string) {
	return await db
		.select()
		.from(sceneChunks)
		.where(eq(sceneChunks.sceneId, sceneId))
		.orderBy(sceneChunks.chunkIndex);
}

async function allChunks() {
	return await db.select().from(sceneChunks);
}

// Stores an embeddings key sealed with another APP_SECRET, as a secret
// rotated since the key was saved leaves it.
async function storeUnreadableKey(id: string) {
	const secret = process.env.APP_SECRET;
	process.env.APP_SECRET = 'a-secret-since-rotated';
	const sealed = encryptSecret('sk-embed');
	process.env.APP_SECRET = secret;
	await pool.query(
		`update users set llm_config = jsonb_set(llm_config, '{embeddings,apiKeyEnc}', to_jsonb($1::text)) where id = $2`,
		[sealed, id]
	);
}

const run = (scope: { storyId: string } | { universeId: string } = { universeId }) =>
	indexScenes(db, { userId, scope, deps });

beforeEach(async () => {
	await pool.query(
		'truncate table scene_chunks, embedding_indexes, assistant_usage, assistant_job_spend, scenes, stories, universes, app_settings, users cascade'
	);
	inputs = [];
	failWith = null;
	userId = await makeUser('w@example.com');
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: userId, name: 'Saltmarsh' })
		.returning({ id: universes.id });
	universeId = universe.id;
	storyId = await makeStory(userId, universeId);
});

describe('indexing a universe', () => {
	it('embeds every passage, records the model and size, and logs usage', async () => {
		const a = await makeScene(storyId, 'The sea was grey.\n\nThe fire was out.', 0);
		const b = await makeScene(storyId, 'Love, of a kind.', 1);
		await makeScene(storyId, '   \n', 2);
		await enableEmbeddingIndex(db, userId, universeId);

		const result = await run();
		expect(result).toMatchObject({ complete: true, scenes: 2, embedded: 2, reused: 0 });
		const [chunkA] = await chunksOf(a);
		expect(chunkA).toMatchObject({
			chunkIndex: 0,
			content: 'The sea was grey.\n\nThe fire was out.',
			model: 'fake-embed',
			dimensions: 4,
			embedding: [1, 1, 0, 1]
		});
		expect((await chunksOf(b))[0].embedding).toEqual([0, 0, 1, 1]);
		// One request for both scenes of the story.
		expect(inputs).toHaveLength(1);
		const usage = await db.select().from(assistantUsage);
		expect(usage).toEqual([expect.objectContaining({ role: 'embeddings', storyId })]);

		// Nothing changed, so nothing is sent again.
		inputs = [];
		expect(await run()).toMatchObject({ complete: true, scenes: 0, embedded: 0 });
		expect(inputs).toEqual([]);
	});

	it('leaves scene text alone', async () => {
		const body = 'The sea was grey.\r\n\r\nNothing else.';
		const id = await makeScene(storyId, body);
		const [before] = await db.select().from(scenes).where(eq(scenes.id, id));
		await enableEmbeddingIndex(db, userId, universeId);
		await run();
		const [after] = await db.select().from(scenes).where(eq(scenes.id, id));
		expect(after).toEqual(before);
	});

	it('embeds again only the passages an edit changed', async () => {
		const long = Array.from({ length: 6 }, (_, i) => `Paragraph ${i} about the sea. `.repeat(12));
		const id = await makeScene(storyId, long.join('\n\n'));
		const other = await makeScene(storyId, 'Untouched fire.', 1);
		await enableEmbeddingIndex(db, userId, universeId);
		await run();
		const before = await chunksOf(id);
		expect(before.length).toBeGreaterThan(1);

		inputs = [];
		await db
			.update(scenes)
			.set({ bodyMd: [...long, 'A new ending with love.'].join('\n\n') })
			.where(eq(scenes.id, id));
		const result = await run();
		expect(result.scenes).toBe(1);
		expect(inputs.flat()).toHaveLength(1);
		expect(inputs[0][0]).toContain('A new ending with love.');
		const after = await chunksOf(id);
		expect(after.slice(0, -1).map((c) => c.contentHash)).toEqual(
			before.slice(0, -1).map((c) => c.contentHash)
		);
		expect((await chunksOf(other))[0].sceneUpdatedAt).toBeTruthy();
	});

	it('embeds everything again after a model change', async () => {
		const id = await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		await run();
		await saveEmbeddingsConfig(db, userId, {
			enabled: true,
			endpoint: 'http://embeddings.test/v1',
			apiKey: '',
			model: 'fake-embed-2'
		});
		inputs = [];
		expect(await run()).toMatchObject({ scenes: 1, embedded: 1, reused: 0 });
		expect(inputs).toEqual([['The sea.']]);
		expect((await chunksOf(id)).map((c) => c.model)).toEqual(['fake-embed-2']);
	});

	it('stops, and stores nothing of the new model under the old name, when the model changes mid-run', async () => {
		const first = await makeScene(storyId, 'The sea.');
		const second = await makeScene(await makeStory(userId, universeId, 'Embers'), 'The fire.');
		await enableEmbeddingIndex(db, userId, universeId);
		let calls = 0;
		const switching: EmbeddingsProvider = {
			async embed(request) {
				calls += 1;
				if (calls === 1) {
					await saveEmbeddingsConfig(db, userId, {
						enabled: true,
						endpoint: 'http://embeddings.test/v1',
						apiKey: '',
						model: 'fake-embed-2'
					});
				}
				return provider.embed(request, { endpoint: '', apiKey: '' }, undefined as never);
			}
		};
		const result = await indexScenes(db, {
			userId,
			scope: { universeId },
			deps: { provider: switching, sleep: async () => {} }
		});
		expect(result.complete).toBe(false);
		expect(result.error).toMatch(/model or server changed/);
		expect(result.retryable).toBeUndefined();
		// The change was saved while the first request ran, so its vectors are not
		// stored either.
		expect([...(await chunksOf(first)), ...(await chunksOf(second))]).toEqual([]);
	});

	it('stops, and keeps no vector from the old server, when the server changes mid-run', async () => {
		const first = await makeScene(storyId, 'The sea.');
		const second = await makeScene(await makeStory(userId, universeId, 'Embers'), 'The fire.');
		await enableEmbeddingIndex(db, userId, universeId);
		let calls = 0;
		const moving: EmbeddingsProvider = {
			async embed(request) {
				calls += 1;
				if (calls === 1) {
					await saveEmbeddingsConfig(db, userId, {
						enabled: true,
						endpoint: 'http://elsewhere.test/v1',
						apiKey: '',
						model: 'fake-embed'
					});
				}
				return provider.embed(request, { endpoint: '', apiKey: '' }, undefined as never);
			}
		};
		const result = await indexScenes(db, {
			userId,
			scope: { universeId },
			deps: { provider: moving, sleep: async () => {} }
		});
		expect(result.complete).toBe(false);
		expect(result.error).toMatch(/server changed/);
		expect(result.retryable).toBeUndefined();
		expect([...(await chunksOf(first)), ...(await chunksOf(second))]).toEqual([]);
	});

	it('keeps the index on a move to another server, reading it as made with another one (#1917)', async () => {
		const scene = await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		await run();
		await completeEmbeddingIndex(db, userId, universeId, 'fake-embed');
		const save = (endpoint: string) =>
			saveEmbeddingsConfig(db, userId, {
				enabled: true,
				endpoint,
				apiKey: '',
				model: 'fake-embed'
			});
		const sea = {
			model: 'fake-embed',
			server: 'custom http://embeddings.test',
			vector: vectorOf('sea')
		};
		const seaThere = { ...sea, server: 'custom http://other-embeddings.test' };
		// A new path on the same server keeps it.
		await save('http://embeddings.test/v1/');
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('current');

		// The same model name on another server: nothing is deleted, but
		// nothing of the old server is used either.
		await save('http://other-embeddings.test/v1');
		expect(await chunksOf(scene)).toHaveLength(1);
		expect((await embeddingIndexStatus(db, userId))[0]).toMatchObject({
			state: 'model-changed',
			indexed: 0
		});
		expect(await storyIndexOwner(db, storyId)).toBeNull();
		expect(await storiesBehindIndex(db)).toEqual([]);
		expect(await nearestChunks(db, userId, { universeId }, seaThere)).toEqual([]);
		expect((await estimateEmbeddingIndex(db, userId, { universeId })).scenes).toBe(1);

		// Going back makes it current again, with nothing sent.
		inputs = [];
		await save('http://embeddings.test/v1');
		expect((await embeddingIndexStatus(db, userId))[0]).toMatchObject({
			state: 'current',
			indexed: 1
		});
		expect(await storyIndexOwner(db, storyId)).toBe(userId);
		expect(await nearestChunks(db, userId, { universeId }, sea)).toHaveLength(1);

		// Indexing again on the new server replaces the old passages.
		await save('http://other-embeddings.test/v1');
		await enableEmbeddingIndex(db, userId, universeId);
		const again = await run();
		expect(again).toMatchObject({ complete: true, embedded: 1, reused: 0 });
		expect(inputs).toEqual([['The sea.']]);
		expect(await completeEmbeddingIndex(db, userId, universeId, again.model, again.server)).toBe(
			true
		);
		expect(await chunksOf(scene)).toMatchObject([
			{ server: 'custom http://other-embeddings.test' }
		]);
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('current');
		expect(await nearestChunks(db, userId, { universeId }, seaThere)).toHaveLength(1);
		expect(await nearestChunks(db, userId, { universeId }, sea)).toEqual([]);
	});

	it('keeps the index when the base URL is emptied (#1917)', async () => {
		const scene = await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		await run();
		await completeEmbeddingIndex(db, userId, universeId, 'fake-embed');
		const emptied = await saveEmbeddingsConfig(db, userId, {
			enabled: true,
			endpoint: '',
			apiKey: '',
			model: 'fake-embed'
		});
		expect(emptied.ok).toBe(true);
		expect(emptied).not.toHaveProperty('moved');
		expect(emptied).not.toHaveProperty('indexStale');
		expect(await chunksOf(scene)).toHaveLength(1);
		// While the box is empty the index reads as made with the last server set.
		expect((await embeddingIndexStatus(db, userId))[0]).toMatchObject({
			state: 'current',
			indexed: 1
		});
		const save = (endpoint: string) =>
			saveEmbeddingsConfig(db, userId, {
				enabled: true,
				endpoint,
				apiKey: '',
				model: 'fake-embed'
			});
		// Back to the same server: nothing moved (#1930).
		expect(await save('http://embeddings.test/v1')).toEqual({ ok: true });
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('current');
		// Emptied, then another server: a move that leaves the index stale.
		await save('');
		expect(await save('http://elsewhere.test/v1')).toMatchObject({
			ok: true,
			moved: true,
			indexStale: true
		});
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('model-changed');
	});

	it('says when a save leaves a finished index on the old model or server, and only then', async () => {
		await makeScene(storyId, 'The sea.');
		const stale = async (fields: { endpoint?: string; model?: string }) => {
			const result = await saveEmbeddingsConfig(db, userId, {
				enabled: true,
				endpoint: 'http://embeddings.test/v1',
				apiKey: '',
				model: 'fake-embed',
				...fields
			});
			expect(result.ok).toBe(true);
			return 'indexStale' in result && result.indexStale === true;
		};
		// Nothing indexed yet.
		expect(await stale({ endpoint: 'http://elsewhere.test/v1' })).toBe(false);
		await stale({});
		await enableEmbeddingIndex(db, userId, universeId);
		await run();
		// Not finished yet.
		expect(await stale({ model: 'other-embed' })).toBe(false);
		await stale({});
		await completeEmbeddingIndex(db, userId, universeId, 'fake-embed');
		// The same server under a new path.
		expect(await stale({ endpoint: 'http://embeddings.test/v2' })).toBe(false);
		// The same machine under another name is another server.
		expect(await stale({ endpoint: 'http://127.0.0.1:9/v1' })).toBe(true);
		// Moving on again from a server the index was not made on.
		expect(await stale({ endpoint: 'http://elsewhere.test/v1' })).toBe(false);
		await stale({});
		expect(await stale({ model: 'other-embed' })).toBe(true);
	});

	it('sends nothing to a server the writer moved to while a full index ran (#1918)', async () => {
		// Two batches' worth of scenes in one story.
		for (let i = 0; i < EMBED_BATCH_SIZE + 10; i += 1) await makeScene(storyId, `The sea ${i}.`, i);
		await enableEmbeddingIndex(db, userId, universeId);
		const endpoints: string[] = [];
		// One passage per scene, so the first request's scenes are stored in as
		// many writes.
		let firstBatch = 0;
		const recording: EmbeddingsProvider = {
			async embed(request, connection) {
				endpoints.push(connection.endpoint);
				if (endpoints.length === 1) firstBatch = request.input.length;
				return provider.embed(request, connection, undefined as never);
			}
		};
		// The move is saved once the first batch is stored: after the check
		// that follows its request, before the next request is made. Only the
		// run's expected model and server stop that request.
		let writes = 0;
		const racing = new Proxy(db, {
			get(target, prop) {
				const value = Reflect.get(target, prop);
				if (prop === 'transaction') {
					return async (...args: Parameters<Database['transaction']>) => {
						const result = await target.transaction(...args);
						writes += 1;
						if (writes === firstBatch) {
							await saveEmbeddingsConfig(db, userId, {
								enabled: true,
								endpoint: 'http://elsewhere.test/v1',
								apiKey: '',
								model: 'fake-embed'
							});
						}
						return result;
					};
				}
				return typeof value === 'function' ? value.bind(target) : value;
			}
		});
		const result = await indexScenes(racing, {
			userId,
			scope: { universeId },
			deps: { provider: recording, sleep: async () => {} }
		});
		expect(writes).toBe(firstBatch);
		expect(result).toMatchObject({ complete: false, modelChanged: true });
		expect(endpoints).toEqual(['http://embeddings.test/v1']);
		const stored = await allChunks();
		expect(stored).toHaveLength(firstBatch);
		expect(stored.every((c) => c.server === 'custom http://embeddings.test')).toBe(true);
	});

	it('stops a started full index at its next request once the price changes (#1952)', async () => {
		for (let i = 0; i < EMBED_BATCH_SIZE + 10; i += 1) await makeScene(storyId, `The sea ${i}.`, i);
		await enableEmbeddingIndex(db, userId, universeId);
		let requests = 0;
		let sent = 0;
		const counting: EmbeddingsProvider = {
			async embed(request, connection) {
				requests += 1;
				if (requests === 1) {
					sent = request.input.length;
					await saveEmbeddingsConfig(db, userId, {
						enabled: true,
						endpoint: 'http://embeddings.test/v1',
						apiKey: '',
						model: 'fake-embed',
						pricePerToken: 0.00001
					});
				}
				return provider.embed(request, connection, undefined as never);
			}
		};
		const result = await indexScenes(db, {
			userId,
			scope: { universeId },
			expect: { model: 'fake-embed', server: 'custom http://embeddings.test', price: 0.000001 },
			deps: { provider: counting, sleep: async () => {} }
		});
		expect(requests).toBe(1);
		expect(result).toMatchObject({ complete: false, modelChanged: true });
		expect(result.error).toMatch(/price changed/);
		// The batch already paid for is the run's model, so it is kept (#1961).
		expect(sent).toBeGreaterThan(0);
		expect(await allChunks()).toHaveLength(sent);
		expect(result.embedded).toBe(sent);
		// Upkeep, which expects no price, is not stopped by it.
		const upkeep = await indexScenes(db, {
			userId,
			scope: { storyId },
			expect: { model: 'fake-embed', server: 'custom http://embeddings.test' },
			deps
		});
		expect(upkeep.complete).toBe(true);
	});

	it('stops between the batches of one long scene once the price changes (#1961)', async () => {
		const paragraph = (i: number) => `The sea ${i}. ` + 'Waves roll in. '.repeat(70);
		const body = Array.from({ length: EMBED_BATCH_SIZE + 6 }, (_, i) => paragraph(i)).join('\n\n');
		await makeScene(storyId, body);
		await enableEmbeddingIndex(db, userId, universeId);
		let requests = 0;
		const counting: EmbeddingsProvider = {
			async embed(request, connection) {
				requests += 1;
				if (requests === 1) {
					expect(request.input).toHaveLength(EMBED_BATCH_SIZE);
					await saveEmbeddingsConfig(db, userId, {
						enabled: true,
						endpoint: 'http://embeddings.test/v1',
						apiKey: '',
						model: 'fake-embed',
						pricePerToken: 0.00001
					});
				}
				return provider.embed(request, connection, undefined as never);
			}
		};
		const result = await indexScenes(db, {
			userId,
			scope: { universeId },
			expect: { model: 'fake-embed', server: 'custom http://embeddings.test', price: 0.000001 },
			deps: { provider: counting, sleep: async () => {} }
		});
		expect(requests).toBe(1);
		expect(result).toMatchObject({ complete: false, modelChanged: true });
		expect(result.error).toMatch(/price changed/);
		// Half a scene is never stored.
		expect(await allChunks()).toHaveLength(0);
	});

	it('says when a provider switch cleared the model name (#1903)', async () => {
		const result = await saveEmbeddingsConfig(db, userId, { provider: 'openai', endpoint: '' });
		expect(result).toMatchObject({ ok: true, modelCleared: true });
		// A name typed for the new provider in the same save is kept.
		const typed = await saveEmbeddingsConfig(db, userId, {
			enabled: true,
			provider: 'voyage',
			endpoint: '',
			apiKey: 'pa-new',
			model: 'voyage-3.5'
		});
		expect(typed).toEqual({ ok: true, moved: true });
	});

	it('stores nothing from the old server when the move lands after the last check (#1908)', async () => {
		const scene = await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		// The move is saved just before the run's first write, after the check
		// that follows its request.
		let moved = false;
		const racing = new Proxy(db, {
			get(target, prop) {
				const value = Reflect.get(target, prop);
				if (prop === 'transaction' && !moved) {
					return async (...args: Parameters<Database['transaction']>) => {
						moved = true;
						await saveEmbeddingsConfig(db, userId, {
							enabled: true,
							endpoint: 'http://elsewhere.test/v1',
							apiKey: '',
							model: 'fake-embed'
						});
						return target.transaction(...args);
					};
				}
				return typeof value === 'function' ? value.bind(target) : value;
			}
		});
		const result = await indexScenes(racing, { userId, scope: { universeId }, deps });
		expect(moved).toBe(true);
		expect(result.complete).toBe(false);
		expect(result.error).toMatch(/server changed/);
		expect(await chunksOf(scene)).toEqual([]);
	});

	it('does not record a finished index for a server the writer has since left (#1908)', async () => {
		await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		const result = await run();
		expect(result.complete).toBe(true);
		await saveEmbeddingsConfig(db, userId, {
			enabled: true,
			endpoint: 'http://elsewhere.test/v1',
			apiKey: '',
			model: 'fake-embed'
		});
		expect(await completeEmbeddingIndex(db, userId, universeId, result.model, result.server)).toBe(
			false
		);
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('partial');
		expect(await storyIndexOwner(db, storyId)).toBeNull();
	});

	it('reads as not finished while a full index runs again (#1912)', async () => {
		await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		await run();
		await completeEmbeddingIndex(db, userId, universeId, 'fake-embed');
		await saveEmbeddingsConfig(db, userId, {
			enabled: true,
			endpoint: 'http://embeddings.test/v1',
			apiKey: '',
			model: 'fake-embed-2'
		});
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('model-changed');
		// Starting the index again: a run that stops early reads as one to
		// continue, as its stop reason says.
		await enableEmbeddingIndex(db, userId, universeId);
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('partial');
	});

	it('drops a trashed scene and an emptied one, and indexes a restored one', async () => {
		const trashed = await makeScene(storyId, 'The sea.');
		const emptied = await makeScene(storyId, 'Fire.', 1);
		await enableEmbeddingIndex(db, userId, universeId);
		await run();
		expect(await allChunks()).toHaveLength(2);

		await trashScene(db, userId, trashed);
		await db.update(scenes).set({ bodyMd: '' }).where(eq(scenes.id, emptied));
		inputs = [];
		expect(await run()).toMatchObject({ removed: 2, embedded: 0 });
		expect(await allChunks()).toEqual([]);

		await restoreScene(db, userId, trashed);
		expect(await run()).toMatchObject({ scenes: 1, embedded: 1 });
		expect(inputs).toEqual([['The sea.']]);
	});

	it('sends one request per story, and treats a scene of no-break spaces as blank', async () => {
		const second = await makeStory(userId, universeId, 'Embers');
		for (let i = 0; i < 3; i += 1) {
			await makeScene(storyId, `Sea ${i}.`, i);
			await makeScene(second, `Fire ${i}.`, i);
		}
		const blank = await makeScene(storyId, '\u00a0\u00a0\ufeff', 9);
		await enableEmbeddingIndex(db, userId, universeId);
		await run();
		expect(inputs).toHaveLength(2);
		expect(await chunksOf(blank)).toEqual([]);
		await completeEmbeddingIndex(db, userId, universeId, 'fake-embed');
		expect(await storiesBehindIndex(db)).toEqual([]);
	});

	it('skips a story muted for the Assistant', async () => {
		await makeScene(storyId, 'The sea.');
		const muted = await makeStory(userId, universeId, 'Quiet');
		await makeScene(muted, 'Hidden fire.');
		await saveStoryLlmOverride(db, muted, { enabled: false });
		await enableEmbeddingIndex(db, userId, universeId);
		expect(await run()).toMatchObject({ complete: true, scenes: 1 });
		expect(inputs.flat()).toEqual(['The sea.']);
	});

	it('skips a story muted while the run is going, and carries on with the rest', async () => {
		const embers = await makeStory(userId, universeId, 'Embers');
		const sea = await makeScene(storyId, 'The sea.');
		const fire = await makeScene(embers, 'The fire.');
		await enableEmbeddingIndex(db, userId, universeId);
		let calls = 0;
		const muting: EmbeddingsProvider = {
			async embed(request) {
				calls += 1;
				// The first request mutes the other story.
				if (calls === 1) {
					const other = request.input[0] === 'The sea.' ? embers : storyId;
					await saveStoryLlmOverride(db, other, { enabled: false });
				}
				return provider.embed(request, { endpoint: '', apiKey: '' }, undefined as never);
			}
		};
		const result = await indexScenes(db, {
			userId,
			scope: { universeId },
			deps: { provider: muting, sleep: async () => {} }
		});
		expect(result).toMatchObject({ complete: true, scenes: 1 });
		expect((await chunksOf(sea)).length + (await chunksOf(fire)).length).toBe(1);
	});

	it('skips a story muted while its request is retried, without resending, and carries on (#1986)', async () => {
		const embers = await makeStory(userId, universeId, 'Embers');
		const sea = await makeScene(storyId, 'The sea.');
		const fire = await makeScene(embers, 'The fire.');
		await enableEmbeddingIndex(db, userId, universeId);
		let attempts = 0;
		let mutedScene: string | null = null;
		const busy: EmbeddingsProvider = {
			async embed(request) {
				attempts += 1;
				// The first request fails as a busy server, and its story is muted
				// during the wait.
				if (attempts === 1) {
					const first = request.input[0] === 'The sea.';
					mutedScene = first ? sea : fire;
					await saveStoryLlmOverride(db, first ? storyId : embers, { enabled: false });
					throw new Error('Endpoint returned 503: busy');
				}
				return provider.embed(request, { endpoint: '', apiKey: '' }, undefined as never);
			}
		};
		const result = await indexScenes(db, {
			userId,
			scope: { universeId },
			deps: { provider: busy, sleep: async () => {} }
		});
		expect(result).toMatchObject({ complete: true, scenes: 1 });
		expect(result.disabled).toBeUndefined();
		expect(attempts).toBe(2);
		expect(inputs).toHaveLength(1);
		expect(await chunksOf(mutedScene!)).toHaveLength(0);
		expect(await chunksOf(mutedScene === sea ? fire : sea)).toHaveLength(1);
	});

	it('skips a story muted before it is embedded again at a new size, and carries on (#1976)', async () => {
		const embers = await makeStory(userId, universeId, 'Embers');
		const longOf = (word: string) =>
			Array.from({ length: 4 }, (_, i) => `Paragraph ${i} about the ${word}. `.repeat(40));
		const sea = await makeScene(storyId, longOf('sea').join('\n\n'));
		const fire = await makeScene(embers, longOf('fire').join('\n\n'));
		await enableEmbeddingIndex(db, userId, universeId);
		await run();
		const before = { [sea]: await chunksOf(sea), [fire]: await chunksOf(fire) };
		for (const [id, word] of [
			[sea, 'sea'],
			[fire, 'fire']
		]) {
			await db
				.update(scenes)
				.set({ bodyMd: [...longOf(word), `A new ending by the ${word}.`].join('\n\n') })
				.where(eq(scenes.id, id));
		}
		// The server now returns longer vectors under the same model name, so
		// each scene is embedded again whole. The first request mutes its story.
		let mutedStory: string | null = null;
		const resized: EmbeddingsProvider = {
			async embed(request) {
				if (!mutedStory) {
					mutedStory = request.input[0].includes('sea') ? storyId : embers;
					await saveStoryLlmOverride(db, mutedStory, { enabled: false });
				}
				inputs.push(request.input);
				return {
					vectors: request.input.map((text) => [...vectorOf(text), 0]),
					usage: { promptTokens: request.input.length * 10, completionTokens: 0 }
				};
			}
		};
		const result = await indexScenes(db, {
			userId,
			scope: { universeId },
			deps: { provider: resized, sleep: async () => {} }
		});
		expect(result).toMatchObject({ complete: true, scenes: 1 });
		expect(result.disabled).toBeUndefined();
		const quiet = mutedStory === storyId ? sea : fire;
		const kept = quiet === sea ? fire : sea;
		expect((await chunksOf(quiet)).map((c) => c.contentHash)).toEqual(
			before[quiet].map((c) => c.contentHash)
		);
		const after = await chunksOf(kept);
		expect(after).toHaveLength(before[kept].length);
		expect(after.every((c) => c.dimensions === 5)).toBe(true);
	});

	it('indexes only the writer own stories, and nothing where the index is off', async () => {
		const other = await makeUser('o@example.com');
		await makeStory(other, universeId, 'Theirs').then((id) => makeScene(id, 'Their sea.'));
		await makeScene(storyId, 'My sea.');
		expect(await run()).toMatchObject({ complete: true, scenes: 0 });
		await enableEmbeddingIndex(db, userId, universeId);
		await run();
		expect(inputs.flat()).toEqual(['My sea.']);
	});

	it('stops at the spend cap and keeps what it finished', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			provider: 'anthropic',
			endpoint: '',
			apiKey: '',
			models: {},
			spendCapUsd: 0.000001
		});
		await makeScene(storyId, 'The sea. '.repeat(200));
		await enableEmbeddingIndex(db, userId, universeId);
		const result = await indexScenes(db, { userId, scope: { universeId }, jobId: 'j1', deps });
		expect(result).toMatchObject({ complete: false, capped: true, scenes: 0 });
		expect(inputs).toEqual([]);
	});

	it('sends nothing while the Assistant is off', async () => {
		await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		await saveAccountLlmConfig(db, userId, {
			enabled: false,
			assistantName: '',
			persona: 'balanced',
			provider: 'anthropic',
			endpoint: '',
			apiKey: '',
			models: {}
		});
		expect(await run()).toMatchObject({ disabled: true, complete: false });
		expect(inputs).toEqual([]);
	});

	it('reports a key that no longer decrypts as a failure that will not pass, and sends nothing', async () => {
		await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		await storeUnreadableKey(userId);
		const result = await run();
		expect(result).toMatchObject({ complete: false, error: expect.stringContaining('API key') });
		expect(result.retryable).toBeUndefined();
		expect(inputs).toEqual([]);
	});

	it('says whether a failure might pass on its own', async () => {
		await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		failWith = new Error('Endpoint returned 503: busy');
		expect(await run()).toMatchObject({ complete: false, retryable: true });
		failWith = new Error('Endpoint returned 401: bad key');
		expect((await run()).retryable).toBeUndefined();
	});

	it('reports a failing endpoint without throwing', async () => {
		await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		failWith = new Error('Endpoint returned 400: bad model');
		expect(await run()).toMatchObject({ complete: false, error: expect.stringContaining('400') });
	});
});

describe('nearestChunks', () => {
	it('finds the closest passages in the writer own indexed stories only', async () => {
		const sea = await makeScene(storyId, 'Sea sea sea.');
		await makeScene(storyId, 'Fire and fire.', 1);
		const second = await makeStory(userId, universeId, 'Embers');
		await makeScene(second, 'Love and the sea.');
		// Another writer's story in the same universe, indexed by them.
		const other = await makeUser('o@example.com');
		const theirs = await makeStory(other, universeId, 'Theirs');
		await makeScene(theirs, 'Sea sea sea sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		await enableEmbeddingIndex(db, other, universeId);
		await run();
		await indexScenes(db, { userId: other, scope: { universeId }, deps });

		const query = {
			model: 'fake-embed',
			server: 'custom http://embeddings.test',
			vector: vectorOf('sea')
		};
		const found = await nearestChunks(db, userId, { universeId }, query, 2);
		expect(found.map((f) => f.content)).toEqual(['Sea sea sea.', 'Love and the sea.']);
		expect(found[0]).toMatchObject({
			sceneId: sea,
			storyId,
			universeId,
			chunkIndex: 0,
			storyTitle: 'Tides',
			sceneTitle: 'Scene 0'
		});
		expect(found[0].distance).toBeLessThan(found[1].distance);

		const inStory = await nearestChunks(db, userId, { storyId: second }, query, 5);
		expect(inStory.map((f) => f.content)).toEqual(['Love and the sea.']);
		// Another model, size or server compares with nothing.
		expect(await nearestChunks(db, userId, { universeId }, { ...query, model: 'x' })).toEqual([]);
		expect(await nearestChunks(db, userId, { universeId }, { ...query, vector: [1, 0] })).toEqual(
			[]
		);
		expect(
			await nearestChunks(db, userId, { universeId }, { ...query, server: 'custom http://x.test' })
		).toEqual([]);
	});

	it('leaves out trashed scenes, muted stories, and a universe whose index is off', async () => {
		const sea = await makeScene(storyId, 'Sea.');
		const muted = await makeStory(userId, universeId, 'Quiet');
		await makeScene(muted, 'Sea again.');
		await enableEmbeddingIndex(db, userId, universeId);
		await run();
		await saveStoryLlmOverride(db, muted, { enabled: false });
		const query = {
			model: 'fake-embed',
			server: 'custom http://embeddings.test',
			vector: vectorOf('sea')
		};
		expect((await nearestChunks(db, userId, { universeId }, query)).map((f) => f.sceneId)).toEqual([
			sea
		]);
		await trashScene(db, userId, sea);
		expect(await nearestChunks(db, userId, { universeId }, query)).toEqual([]);
		await restoreScene(db, userId, sea);
		await removeEmbeddingIndex(db, userId, universeId);
		expect(await nearestChunks(db, userId, { universeId }, query)).toEqual([]);
		expect(await allChunks()).toEqual([]);
	});

	it('leaves excluded scenes out before the limit, and edited scenes when asked', async () => {
		const own = await makeScene(storyId, 'Sea sea sea sea.');
		const other = await makeScene(storyId, 'Sea and fire.', 1);
		await enableEmbeddingIndex(db, userId, universeId);
		await run();
		const query = {
			model: 'fake-embed',
			server: 'custom http://embeddings.test',
			vector: vectorOf('sea')
		};
		const ids = (rows: { sceneId: string }[]) => rows.map((r) => r.sceneId);
		expect(ids(await nearestChunks(db, userId, { universeId }, query, 1))).toEqual([own]);
		expect(
			ids(await nearestChunks(db, userId, { universeId }, query, 1, { excludeScenes: [own] }))
		).toEqual([other]);

		await db
			.update(scenes)
			.set({ bodyMd: 'Fire.', updatedAt: new Date(Date.now() + 1000) })
			.where(eq(scenes.id, own));
		expect(ids(await nearestChunks(db, userId, { universeId }, query, 1))).toEqual([own]);
		expect(
			ids(await nearestChunks(db, userId, { universeId }, query, 1, { currentOnly: true }))
		).toEqual([other]);
	});
});

describe('keeping the index current', () => {
	it('keeps a story current only once its universe has a finished index on the current model', async () => {
		const id = await makeScene(storyId, 'The sea.');
		expect(await storyIndexOwner(db, storyId)).toBeNull();
		await enableEmbeddingIndex(db, userId, universeId);
		expect(await storyIndexOwner(db, storyId)).toBeNull();
		await run();
		await completeEmbeddingIndex(db, userId, universeId, 'fake-embed');
		expect(await storyIndexOwner(db, storyId)).toBe(userId);
		expect(await storiesBehindIndex(db)).toEqual([]);

		await db.update(scenes).set({ bodyMd: 'The fire.' }).where(eq(scenes.id, id));
		expect(await storiesBehindIndex(db)).toEqual([{ userId, storyId }]);
		await run({ storyId });
		expect(await storiesBehindIndex(db)).toEqual([]);

		// A trashed scene with passages is behind too, until they are dropped.
		await trashScene(db, userId, id);
		expect(await storiesBehindIndex(db)).toEqual([{ userId, storyId }]);
		await run({ storyId });
		expect(await storiesBehindIndex(db)).toEqual([]);

		// Another model needs a full index the writer starts.
		await saveEmbeddingsConfig(db, userId, {
			enabled: true,
			endpoint: 'http://embeddings.test/v1',
			apiKey: '',
			model: 'fake-embed-2'
		});
		expect(await storyIndexOwner(db, storyId)).toBeNull();
		expect(await storiesBehindIndex(db)).toEqual([]);
	});

	it('estimates the first full index and reports where each universe stands', async () => {
		await makeScene(storyId, 'x'.repeat(4000));
		await makeScene(storyId, 'y'.repeat(400), 1);
		await makeScene(storyId, '', 2);
		const estimate = await estimateEmbeddingIndex(db, userId, { universeId });
		expect(estimate).toEqual({
			model: 'fake-embed',
			server: expect.any(String),
			price: expect.any(Number),
			scenes: 2,
			estTokens: 1100,
			estCostUsd: expect.closeTo(0.0011, 8),
			confirm: false
		});
		expect(await embeddingIndexStatus(db, userId)).toEqual([
			{ universeId, name: 'Saltmarsh', state: 'off', held: false, scenes: 2, indexed: 0 }
		]);

		await enableEmbeddingIndex(db, userId, universeId);
		await run();
		expect((await embeddingIndexStatus(db, userId))[0]).toMatchObject({
			state: 'partial',
			indexed: 2
		});
		await completeEmbeddingIndex(db, userId, universeId, 'fake-embed');
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('current');
		expect((await estimateEmbeddingIndex(db, userId, { universeId })).scenes).toBe(0);
		await saveEmbeddingsConfig(db, userId, {
			enabled: true,
			endpoint: 'http://embeddings.test/v1',
			apiKey: '',
			model: 'fake-embed-2'
		});
		expect((await embeddingIndexStatus(db, userId))[0]).toMatchObject({
			state: 'model-changed',
			indexed: 0
		});
	});
});

describe('the index list', () => {
	it('keeps a universe with an index listed after its stories are muted or trashed', async () => {
		await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		await run();
		await saveStoryLlmOverride(db, storyId, { enabled: false });
		expect(await embeddingIndexStatus(db, userId)).toEqual([
			{ universeId, name: 'Saltmarsh', state: 'partial', held: false, scenes: 0, indexed: 0 }
		]);
		await saveStoryLlmOverride(db, storyId, { enabled: null });
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, storyId));
		expect((await embeddingIndexStatus(db, userId)).map((i) => i.universeId)).toEqual([universeId]);
		// One with no index and no live story is not listed.
		await removeEmbeddingIndex(db, userId, universeId);
		expect(await embeddingIndexStatus(db, userId)).toEqual([]);
	});
});

describe('a stored key that no longer decrypts', () => {
	it('still reports where each universe stands and what indexing would send', async () => {
		await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		await run();
		await completeEmbeddingIndex(db, userId, universeId, 'fake-embed');
		await storeUnreadableKey(userId);
		expect(await embeddingIndexStatus(db, userId)).toEqual([
			{ universeId, name: 'Saltmarsh', state: 'current', held: false, scenes: 1, indexed: 1 }
		]);
		expect(await estimateEmbeddingIndex(db, userId, { universeId })).toMatchObject({
			model: 'fake-embed',
			scenes: 0
		});
	});
});

describe('an Assistant key that no longer decrypts', () => {
	it('does not stop indexing, which never sends that key', async () => {
		await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		const secret = process.env.APP_SECRET;
		process.env.APP_SECRET = 'a-secret-since-rotated';
		const sealed = encryptSecret('sk-ant');
		process.env.APP_SECRET = secret;
		await pool.query(
			`update users set llm_config = jsonb_set(llm_config, '{apiKeyEnc}', to_jsonb($1::text)) where id = $2`,
			[sealed, userId]
		);
		const result = await indexScenes(db, {
			userId,
			scope: { universeId },
			jobId: randomUUID(),
			deps
		});
		expect(result).toMatchObject({ complete: true, scenes: 1 });
	});
});

describe('the sweep', () => {
	it('takes the oldest change first, and every writer before a second story of one', async () => {
		const other = await makeUser('o@example.com');
		const [otherUniverse] = await db
			.insert(universes)
			.values({ ownerId: other, name: 'Fenland' })
			.returning({ id: universes.id });
		const busyA = await makeStory(userId, universeId, 'A');
		const busyB = await makeStory(userId, universeId, 'B');
		const quiet = await makeStory(other, otherUniverse.id, 'C');
		const sceneA = await makeScene(busyA, 'The sea.');
		const sceneB = await makeScene(busyB, 'The sea.');
		const sceneC = await makeScene(quiet, 'The sea.');
		for (const [owner, universe] of [
			[userId, universeId],
			[other, otherUniverse.id]
		]) {
			await enableEmbeddingIndex(db, owner, universe);
			await indexScenes(db, { userId: owner, scope: { universeId: universe }, deps });
			await completeEmbeddingIndex(db, owner, universe, 'fake-embed');
		}
		const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes));
		await db
			.update(scenes)
			.set({ bodyMd: 'B', updatedAt: at(1) })
			.where(eq(scenes.id, sceneB));
		await db
			.update(scenes)
			.set({ bodyMd: 'A', updatedAt: at(2) })
			.where(eq(scenes.id, sceneA));
		await db
			.update(scenes)
			.set({ bodyMd: 'C', updatedAt: at(3) })
			.where(eq(scenes.id, sceneC));
		expect(await storiesBehindIndex(db)).toEqual([
			{ userId, storyId: busyB },
			{ userId: other, storyId: quiet },
			{ userId, storyId: busyA }
		]);
		expect(await storiesBehindIndex(db, 2)).toEqual([
			{ userId, storyId: busyB },
			{ userId: other, storyId: quiet }
		]);
	});
});

describe('deleting', () => {
	async function indexed() {
		const id = await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		await run();
		expect(await allChunks()).toHaveLength(1);
		return id;
	}

	it('goes with a scene deleted for good', async () => {
		const id = await indexed();
		await trashScene(db, userId, id);
		await destroyScene(db, userId, id);
		expect(await allChunks()).toEqual([]);
	});

	it('goes with a purged story', async () => {
		await indexed();
		await db.update(stories).set({ deletedAt: new Date() }).where(eq(stories.id, storyId));
		expect(await purgeStory(db, storyId)).toBe(true);
		expect(await allChunks()).toEqual([]);
	});

	it('goes with a purged universe, index setting included', async () => {
		await indexed();
		await db.update(universes).set({ deletedAt: new Date() }).where(eq(universes.id, universeId));
		expect(await purgeUniverse(db, universeId)).toBe(true);
		expect(await allChunks()).toEqual([]);
		expect(await db.select().from(embeddingIndexes)).toEqual([]);
	});

	it('goes with a deleted account', async () => {
		await indexed();
		await purgeAccount(db, userId, null, { requireSchedule: false });
		expect(await allChunks()).toEqual([]);
		expect(await db.select().from(embeddingIndexes)).toEqual([]);
	});
});

describe('the worker job', () => {
	function harness() {
		const sent: { queue: string; data: unknown }[] = [];
		const completed: { id: string; data: unknown }[] = [];
		const boss = {
			async complete(_queue: string, id: string, data: unknown) {
				completed.push({ id, data });
				return null;
			},
			async send(queue: string, data: unknown) {
				sent.push({ queue, data });
				return null;
			},
			async getJobById() {
				return null;
			}
		} as unknown as WorkerDeps['boss'];
		const handlers = createHandlers({
			db,
			boss,
			origin: 'https://codex.test',
			services: { indexScenes: (d, opts) => indexScenes(d, { ...opts, deps }) }
		});
		return { handlers, sent, completed };
	}

	function job<T>(data: T): JobWithMetadata<T> {
		return {
			id: randomUUID(),
			name: 'embeddings-index',
			data,
			signal: new AbortController().signal,
			startedOn: new Date(),
			retryCount: 0,
			retryLimit: 2
		} as JobWithMetadata<T>;
	}

	it('records a finished universe index, so upkeep starts, and settles a failing one as failed', async () => {
		const id = await makeScene(storyId, 'The sea.');
		const { handlers, completed, sent } = harness();
		// Not turned on: nothing runs.
		await handlers.embeddingsIndex([job({ userId, universeId })]);
		expect(inputs).toEqual([]);

		await enableEmbeddingIndex(db, userId, universeId);
		await handlers.embeddingsIndex([job({ userId, universeId })]);
		expect(await storyIndexOwner(db, storyId)).toBe(userId);
		expect(completed).toEqual([]);

		await db.update(scenes).set({ bodyMd: 'The fire.' }).where(eq(scenes.id, id));
		await handlers.reconcileEmbeddings();
		expect(sent).toEqual([{ queue: 'embeddings-index', data: { userId, storyId } }]);
		await handlers.embeddingsIndex([job({ userId, storyId })]);
		expect((await chunksOf(id))[0].content).toBe('The fire.');

		failWith = new Error('Endpoint returned 400: bad model');
		await db.update(scenes).set({ bodyMd: 'The love.' }).where(eq(scenes.id, id));
		const failing = job({ userId, universeId });
		await handlers.embeddingsIndex([failing]);
		expect(completed).toEqual([
			{
				id: failing.id,
				data: {
					failed: true,
					reason: 'Endpoint returned 400: bad model'
				}
			}
		]);
	});

	it('settles as failed, not finished, when the server changed after the last write (#1908)', async () => {
		await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		const completed: { id: string; data: unknown }[] = [];
		const boss = {
			async complete(_queue: string, id: string, data: unknown) {
				completed.push({ id, data });
				return null;
			}
		} as unknown as WorkerDeps['boss'];
		const handlers = createHandlers({
			db,
			boss,
			origin: 'https://codex.test',
			services: {
				indexScenes: async (d, opts) => {
					const result = await indexScenes(d, { ...opts, deps });
					await saveEmbeddingsConfig(db, userId, {
						enabled: true,
						endpoint: 'http://elsewhere.test/v1',
						apiKey: '',
						model: 'fake-embed'
					});
					return result;
				}
			}
		});
		const moved = job({ userId, universeId });
		await handlers.embeddingsIndex([moved]);
		expect(completed).toEqual([
			{ id: moved.id, data: { failed: true, reason: expect.stringMatching(/server changed/) } }
		]);
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('partial');
	});

	it('sends nothing when the settings moved after the writer started a full index (#1929)', async () => {
		await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		const { handlers, completed } = harness();
		const queued = job({
			userId,
			universeId,
			expect: { model: 'fake-embed', server: 'custom http://embeddings.test' }
		});
		await saveEmbeddingsConfig(db, userId, {
			enabled: true,
			endpoint: 'http://elsewhere.test/v1',
			apiKey: '',
			model: 'fake-embed'
		});
		await handlers.embeddingsIndex([queued]);
		expect(inputs).toEqual([]);
		expect(await allChunks()).toEqual([]);
		expect(completed).toEqual([
			{ id: queued.id, data: { failed: true, reason: expect.stringMatching(/server changed/) } }
		]);
	});

	it('sends nothing when only the price changed after the writer started a full index (#1952)', async () => {
		await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		const { handlers, completed } = harness();
		const queued = job({
			userId,
			universeId,
			expect: { model: 'fake-embed', server: 'custom http://embeddings.test', price: 0.000001 }
		});
		// The price is cleared: the run would go unmetered.
		await saveEmbeddingsConfig(db, userId, {
			enabled: true,
			endpoint: 'http://embeddings.test/v1',
			apiKey: '',
			model: 'fake-embed',
			pricePerToken: null
		});
		await handlers.embeddingsIndex([queued]);
		expect(inputs).toEqual([]);
		expect(completed).toEqual([
			{ id: queued.id, data: { failed: true, reason: expect.stringMatching(/price changed/) } }
		]);
	});

	it('runs a full index queued before the price was recorded (#1952)', async () => {
		await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		const { handlers, completed } = harness();
		await handlers.embeddingsIndex([
			job({
				userId,
				universeId,
				expect: { model: 'fake-embed', server: 'custom http://embeddings.test' }
			})
		]);
		expect(inputs).toEqual([['The sea.']]);
		expect(completed).toEqual([]);
	});

	it('does not hand back upkeep stopped by a move to another server (#1923)', async () => {
		const id = await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		const { handlers } = harness();
		await handlers.embeddingsIndex([job({ userId, universeId })]);
		expect(await storyIndexOwner(db, storyId)).toBe(userId);
		await db.update(scenes).set({ bodyMd: 'The fire.' }).where(eq(scenes.id, id));
		const save = (endpoint: string) =>
			saveEmbeddingsConfig(db, userId, {
				enabled: true,
				endpoint,
				apiKey: '',
				model: 'fake-embed'
			});
		const moving = createHandlers({
			db,
			boss: { async complete() {} } as unknown as WorkerDeps['boss'],
			origin: 'https://codex.test',
			services: {
				indexScenes: async (d, opts) => {
					await save('http://elsewhere.test/v1');
					return await indexScenes(d, { ...opts, deps });
				}
			}
		});
		inputs = [];
		await moving.embeddingsIndex([job({ userId, storyId })]);
		expect(inputs).toEqual([]);
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('model-changed');
		// Back on the old server, the index is kept current again.
		await save('http://embeddings.test/v1');
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('current');
		expect(await storyIndexOwner(db, storyId)).toBe(userId);
	});

	it('keeps what a stopped index finished, without settling the job as failed', async () => {
		await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		const stop = new AbortController();
		stop.abort();
		const { handlers, completed } = harness();
		const stopped = { ...job({ userId, universeId }), signal: stop.signal };
		await handlers.embeddingsIndex([stopped]);
		expect(completed).toEqual([]);
		expect(inputs).toEqual([]);
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('partial');
	});

	it('says why a full index stopped at the spend cap', async () => {
		await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			provider: 'anthropic',
			endpoint: '',
			apiKey: '',
			models: {},
			spendCapUsd: 0.000001
		});
		const { handlers, completed } = harness();
		const capped = job({ userId, universeId });
		await handlers.embeddingsIndex([capped]);
		expect(completed).toEqual([
			{
				id: capped.id,
				data: { failed: true, reason: expect.stringMatching(/spend cap/) }
			}
		]);
	});

	it('hands a large or capped upkeep back to the writer', async () => {
		const id = await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		const { handlers } = harness();
		await handlers.embeddingsIndex([job({ userId, universeId })]);
		expect(await storyIndexOwner(db, storyId)).toBe(userId);

		// A long story pasted in: nothing is sent, and the universe waits for
		// the writer to index it again.
		inputs = [];
		await db
			.update(scenes)
			.set({ bodyMd: 'The sea. '.repeat(30_000) })
			.where(eq(scenes.id, id));
		await handlers.embeddingsIndex([job({ userId, storyId })]);
		expect(inputs).toEqual([]);
		expect(await storyIndexOwner(db, storyId)).toBeNull();
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('partial');

		// Upkeep that reaches the cap does the same.
		await handlers.embeddingsIndex([job({ userId, universeId })]);
		expect(await storyIndexOwner(db, storyId)).toBe(userId);
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			provider: 'anthropic',
			endpoint: '',
			apiKey: '',
			models: {},
			spendCapUsd: 0.000001
		});
		await db.update(scenes).set({ bodyMd: 'The fire.' }).where(eq(scenes.id, id));
		await handlers.embeddingsIndex([job({ userId, storyId })]);
		expect(await storyIndexOwner(db, storyId)).toBeNull();
	});

	it('hands upkeep back when the endpoint refuses it, and keeps it on a passing failure', async () => {
		const id = await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		const { handlers, completed } = harness();
		await handlers.embeddingsIndex([job({ userId, universeId })]);
		expect(await storyIndexOwner(db, storyId)).toBe(userId);

		await db.update(scenes).set({ bodyMd: 'The fire.' }).where(eq(scenes.id, id));
		failWith = new Error('Endpoint returned 503: busy');
		const busy = job({ userId, storyId });
		await handlers.embeddingsIndex([busy]);
		expect(completed).toEqual([
			{ id: busy.id, data: { failed: true, reason: expect.stringContaining('503') } }
		]);
		expect(await storyIndexOwner(db, storyId)).toBe(userId);

		failWith = new Error('Endpoint returned 401: the key was revoked');
		await handlers.embeddingsIndex([job({ userId, storyId })]);
		expect(await storyIndexOwner(db, storyId)).toBeNull();
		expect((await embeddingIndexStatus(db, userId))[0].state).toBe('partial');
		expect(await storiesBehindIndex(db)).toEqual([]);
	});

	it('runs no upkeep for a story whose universe index has not finished', async () => {
		await makeScene(storyId, 'The sea.');
		await enableEmbeddingIndex(db, userId, universeId);
		const { handlers } = harness();
		await handlers.embeddingsIndex([job({ userId, storyId })]);
		expect(inputs).toEqual([]);
	});
});
