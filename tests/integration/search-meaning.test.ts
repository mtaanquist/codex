import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { isHttpError } from '@sveltejs/kit';
import type pg from 'pg';
import { assistantUsage, scenes, stories, universes, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';

// Search by meaning (#1787), through its endpoint against the test database.
// Only the embeddings provider is stubbed: a text's vector counts a few
// words, so a query about the sea ranks the passages about the sea first.

process.env.APP_SECRET = process.env.APP_SECRET || 'search-meaning-test-secret';

const WORDS = ['sea', 'fire', 'love'];
function vectorOf(text: string): number[] {
	const lower = text.toLowerCase();
	return [...WORDS.map((w) => lower.split(w).length - 1), 1];
}

const stub = vi.hoisted(() => ({
	inputs: [] as string[][],
	failWith: null as Error | null,
	// Run during the next request, which then fails as a busy server.
	busyOnce: null as (() => Promise<unknown>) | null,
	attempts: 0,
	// Answers only by giving up when the request is stopped.
	hang: false,
	entered: () => {},
	// The signal the last request to the endpoint was given.
	signal: undefined as AbortSignal | undefined
}));

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});
vi.mock('../../src/lib/server/llm/embeddings/openai.ts', () => ({
	openaiEmbeddings: {
		async embed(request: { input: string[] }, _c: unknown, _h: unknown, signal?: AbortSignal) {
			stub.signal = signal;
			stub.attempts += 1;
			if (stub.failWith) throw stub.failWith;
			if (stub.busyOnce) {
				const act = stub.busyOnce;
				stub.busyOnce = null;
				await act();
				throw new Error('Endpoint returned 503: busy');
			}
			if (stub.hang) {
				stub.entered();
				return new Promise((_resolve, reject) =>
					signal?.addEventListener('abort', () => reject(signal.reason))
				);
			}
			stub.inputs.push(request.input);
			return {
				vectors: request.input.map(vectorOf),
				usage: { promptTokens: request.input.length * 10, completionTokens: 0 }
			};
		}
	}
}));

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { resetRateLimits } = await import('#lib/server/rate-limit');
const { saveAccountLlmConfig, saveStoryLlmOverride } =
	await import('../../src/lib/server/llm/config');
const { saveEmbeddingsConfig } = await import('../../src/lib/server/llm/embeddings/config');
const { EmbeddingsDisabledError, EmbeddingsKeyError } =
	await import('../../src/lib/server/llm/embeddings');
const { indexScenes, enableEmbeddingIndex, completeEmbeddingIndex } =
	await import('../../src/lib/server/llm/embeddings/scene-index');
const route = await import('../../src/routes/api/search/meaning/+server');

let userId: string;
let universeId: string;
let storyId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

afterAll(async () => {
	await pool.end();
});

async function makeUser(email: string, model = 'fake-embed') {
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
	await useModel(user.id, model);
	return user.id;
}

async function useModel(id: string, model: string, enabled = true) {
	await saveEmbeddingsConfig(db, id, {
		enabled,
		provider: 'custom',
		endpoint: 'http://embeddings.test/v1',
		apiKey: '',
		model,
		pricePerToken: 0.000001
	});
}

async function makeUniverse(ownerId: string, name: string) {
	const [universe] = await db
		.insert(universes)
		.values({ ownerId, name })
		.returning({ id: universes.id });
	return universe.id;
}

async function makeStory(ownerId: string, inUniverse: string, title: string) {
	const [story] = await db
		.insert(stories)
		.values({ universeId: inUniverse, ownerId, title })
		.returning({ id: stories.id, slug: stories.slug });
	return story;
}

async function makeScene(inStory: string, title: string, bodyMd: string, position = 0) {
	const [scene] = await db
		.insert(scenes)
		.values({ storyId: inStory, globalPosition: position, bodyMd, title })
		.returning({ id: scenes.id });
	return scene.id;
}

// A finished index of the writer's stories in the universe, as the account
// page's indexing job leaves it.
async function indexUniverse(owner: string, universe: string, model = 'fake-embed') {
	await enableEmbeddingIndex(db, owner, universe);
	await indexScenes(db, { userId: owner, scope: { universeId: universe } });
	await completeEmbeddingIndex(db, owner, universe, model);
}

function status(params: Record<string, string>, as = userId) {
	return route.GET({
		url: new URL(`http://localhost/api/search/meaning?${new URLSearchParams(params)}`),
		locals: { user: { id: as } }
	} as unknown as Parameters<typeof route.GET>[0]) as Promise<Response>;
}

function search(body: object, as = userId, signal?: AbortSignal) {
	const request = new Request('http://localhost/api/search/meaning', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
		signal
	});
	return route.POST({
		request,
		locals: { user: { id: as } }
	} as unknown as Parameters<typeof route.POST>[0]) as Promise<Response>;
}

async function refused(promise: Promise<unknown>): Promise<{ status: number; message: string }> {
	try {
		await promise;
	} catch (err) {
		if (isHttpError(err)) return { status: err.status, message: err.body.message };
		throw err;
	}
	throw new Error('expected a refusal');
}

beforeEach(async () => {
	await pool.query(
		'truncate table scene_chunks, embedding_indexes, assistant_usage, assistant_job_spend, scenes, stories, universes, app_settings, users cascade'
	);
	resetRateLimits();
	stub.inputs = [];
	stub.failWith = null;
	stub.busyOnce = null;
	stub.attempts = 0;
	stub.hang = false;
	userId = await makeUser('w@example.com');
	universeId = await makeUniverse(userId, 'Saltmarsh');
	storyId = (await makeStory(userId, universeId, 'Tides')).id;
});

describe('whether a universe can be searched by meaning', () => {
	it('only once it has a finished index on the current model', async () => {
		await makeScene(storyId, 'Harbour', 'The sea.');
		const [story] = await db.select().from(stories).where(eq(stories.id, storyId));
		const ready = async () => (await (await status({ story: story.slug })).json()).universeId;

		expect(await ready()).toBeNull();
		await enableEmbeddingIndex(db, userId, universeId);
		expect(await ready()).toBeNull();
		await indexScenes(db, { userId, scope: { universeId } });
		expect(await ready()).toBeNull();
		await completeEmbeddingIndex(db, userId, universeId, 'fake-embed');
		expect(await ready()).toBe(universeId);
		expect(await (await status({ universe: universeId })).json()).toEqual({ universeId });

		// Another model needs a full index again; embeddings off hide it too.
		await useModel(userId, 'other-embed');
		expect(await ready()).toBeNull();
		await useModel(userId, 'fake-embed', false);
		expect(await ready()).toBeNull();
		// Opening the palette sends nothing to the model.
		expect(stub.inputs.flat()).not.toContain('sea');
	});

	it("is a 404 for another writer's story or universe", async () => {
		const other = await makeUser('o@example.com');
		const theirUniverse = await makeUniverse(other, 'Elsewhere');
		const theirs = await makeStory(other, theirUniverse, 'Theirs');
		await indexUniverse(other, theirUniverse);
		expect((await refused(status({ story: theirs.id }))).status).toBe(404);
		expect((await refused(status({ universe: theirUniverse }))).status).toBe(404);
		expect((await refused(search({ universeId: theirUniverse, query: 'sea' }))).status).toBe(404);
	});
});

describe('searching by meaning', () => {
	it('ranks scenes by their nearest passage, one result per scene', async () => {
		const harbour = await makeScene(storyId, 'Harbour', 'The sea, the sea, the sea.\n\nThen fire.');
		const forge = await makeScene(storyId, 'Forge', 'Fire and fire and fire.', 1);
		const embers = await makeStory(userId, universeId, 'Embers');
		const letters = await makeScene(embers.id, 'Letters', 'Love, and the sea.', 0);
		// Not the writer's: another universe, and another writer's story here.
		const elsewhere = await makeUniverse(userId, 'Elsewhere');
		const far = await makeStory(userId, elsewhere, 'Far');
		await makeScene(far.id, 'Far shore', 'Sea sea sea sea.');
		const other = await makeUser('o@example.com');
		const theirs = await makeStory(other, universeId, 'Theirs');
		await makeScene(theirs.id, 'Their sea', 'Sea sea sea sea sea.');
		await indexUniverse(userId, universeId);
		await indexUniverse(userId, elsewhere);
		await indexUniverse(other, universeId);
		await db.delete(assistantUsage);
		stub.inputs = [];

		const response = await search({ universeId, query: '  the sea  ' });
		const { results } = await response.json();
		expect(results.map((r: { sceneId: string }) => r.sceneId)).toEqual([harbour, letters, forge]);
		const [story] = await db.select().from(stories).where(eq(stories.id, storyId));
		expect(results[0]).toEqual({
			sceneId: harbour,
			sceneTitle: 'Harbour',
			storyTitle: 'Tides',
			passage: 'The sea, the sea, the sea. Then fire.',
			href: `/stories/${story.slug}?scene=${harbour}`
		});
		expect(results[1]).toMatchObject({ storyTitle: 'Embers', sceneTitle: 'Letters' });
		// One request for the query, counted as usage with no story.
		expect(stub.inputs).toEqual([['the sea']]);
		expect(await db.select().from(assistantUsage)).toEqual([
			expect.objectContaining({ userId, role: 'embeddings', storyId: null })
		]);
	});

	it('finds other scenes past a long scene whose every passage is nearer', async () => {
		const long = Array.from({ length: 45 }, (_, i) => `The sea. ${'Waves. '.repeat(200)}${i}`);
		const harbour = await makeScene(storyId, 'Harbour', long.join('\n\n'));
		const letters = await makeScene(storyId, 'Letters', 'Love, love, love, and the sea.', 1);
		await indexUniverse(userId, universeId);
		const { results } = await (await search({ universeId, query: 'sea' })).json();
		expect(results.map((r: { sceneId: string }) => r.sceneId)).toEqual([harbour, letters]);
	});

	it('leaves out stories muted for the Assistant', async () => {
		const sea = await makeScene(storyId, 'Harbour', 'The sea.');
		const quiet = await makeStory(userId, universeId, 'Quiet');
		await makeScene(quiet.id, 'Hush', 'Sea sea sea.');
		await indexUniverse(userId, universeId);
		await saveStoryLlmOverride(db, quiet.id, { enabled: false });
		const { results } = await (await search({ universeId, query: 'sea' })).json();
		expect(results.map((r: { sceneId: string }) => r.sceneId)).toEqual([sea]);
	});

	it('refuses an empty or long query and a universe with no index, sending nothing', async () => {
		await makeScene(storyId, 'Harbour', 'The sea.');
		expect((await refused(search({ universeId, query: 'sea' }))).status).toBe(404);
		await indexUniverse(userId, universeId);
		stub.inputs = [];
		expect((await refused(search({ universeId, query: '   ' }))).status).toBe(400);
		expect((await refused(search({ universeId, query: 'x'.repeat(501) }))).status).toBe(400);
		expect((await refused(search({ universeId: 'nope', query: 'sea' }))).status).toBe(400);
		expect(stub.inputs).toEqual([]);
	});

	it('answers a failed request with a plain message', async () => {
		await makeScene(storyId, 'Harbour', 'The sea.');
		await indexUniverse(userId, universeId);
		stub.failWith = new EmbeddingsDisabledError();
		expect((await refused(search({ universeId, query: 'sea' }))).status).toBe(403);
		stub.failWith = new Error('Endpoint returned 401: Unauthorized');
		const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
		try {
			expect((await refused(search({ universeId, query: 'sea' }))).status).toBe(502);
			expect(logged.mock.calls.flat().join('\n')).toContain('search.meaning_failed');
		} finally {
			logged.mockRestore();
		}
	});

	it('does not resend to the old server once the writer moves while it waits (#1985)', async () => {
		await makeScene(storyId, 'Harbour', 'The sea.');
		await indexUniverse(userId, universeId);
		stub.attempts = 0;
		stub.busyOnce = () =>
			saveEmbeddingsConfig(db, userId, {
				enabled: true,
				provider: 'custom',
				endpoint: 'http://other-embeddings.test/v1',
				apiKey: '',
				model: 'fake-embed',
				pricePerToken: 0.000001
			});
		const answer = await refused(search({ universeId, query: 'sea' }));
		expect(answer).toEqual({
			status: 409,
			message:
				'Your embeddings settings changed during the search. This universe may need indexing again with the new settings, from your account Assistant page.'
		});
		expect(stub.attempts).toBe(1);
	});

	it('stops waiting on the endpoint once the request is closed', async () => {
		await makeScene(storyId, 'Harbour', 'The sea.');
		await indexUniverse(userId, universeId);
		stub.hang = true;
		const close = new AbortController();
		const entered = new Promise<void>((resolve) => (stub.entered = resolve));
		const pending = refused(search({ universeId, query: 'sea' }, userId, close.signal));
		await entered;
		const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
		try {
			close.abort();
			expect((await pending).status).toBe(502);
			// The request to the endpoint was stopped too, and nothing is logged
			// as a failure.
			expect(stub.signal?.aborted).toBe(true);
			expect(logged.mock.calls.flat().join('\n')).not.toContain('search.meaning_failed');
		} finally {
			logged.mockRestore();
		}
	});

	it('asks for the key again when the saved one can no longer be read (#1912)', async () => {
		await makeScene(storyId, 'Harbour', 'The sea.');
		await indexUniverse(userId, universeId);
		// A key saved under another APP_SECRET.
		const secret = process.env.APP_SECRET;
		process.env.APP_SECRET = 'another-secret';
		try {
			await saveEmbeddingsConfig(db, userId, {
				enabled: true,
				provider: 'custom',
				endpoint: 'http://embeddings.test/v1',
				apiKey: 'sk-old',
				model: 'fake-embed'
			});
		} finally {
			process.env.APP_SECRET = secret;
		}
		stub.inputs = [];
		expect(await refused(search({ universeId, query: 'sea' }))).toEqual({
			status: 409,
			message: new EmbeddingsKeyError().message
		});
		expect(stub.inputs).toEqual([]);
	});
});
