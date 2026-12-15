import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { assistantUsage, scenes, stories, universes, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import type { GatewayDeps } from '../../src/lib/server/llm/gateway';
import type { ChatMessage, Provider } from '../../src/lib/server/llm/providers/types';
import type { EmbeddingsProvider } from '../../src/lib/server/llm/embeddings';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

// Review passes with a finished search index (#2186): a scene pass and a
// continuity confirm round also send the passages from elsewhere in the
// universe closest in meaning to the scene or the suspected contradiction.
// Against the test database, a stub chat provider, and a fake embeddings
// provider whose vectors count a few words.
//
// That the scenes in the request are left out in SQL before the candidate limit
// (excludeScenes), so they cannot take its slots, is covered for the shared
// nearestChunks query in entity-enrich-related.test.ts, not repeated here.

process.env.APP_SECRET = process.env.APP_SECRET || 'review-related-passages-secret';

const { saveAccountLlmConfig, saveStoryLlmOverride } =
	await import('../../src/lib/server/llm/config');
const { saveEmbeddingsConfig } = await import('../../src/lib/server/llm/embeddings/config');
const { enableEmbeddingIndex, completeEmbeddingIndex, indexScenes } =
	await import('../../src/lib/server/llm/embeddings/scene-index');
const {
	newRelatedRun,
	reviewOneScene,
	reviewStoryContinuity,
	reviewStoryScenes,
	reviewUniverseContinuity
} = await import('../../src/lib/server/llm/scene-review');
const { estimateStoryReview } = await import('../../src/lib/server/llm/estimate');
const { relatedPassages } = await import('../../src/lib/server/llm/enrich-context');
const { REVIEW_RELATED_HEADING } = await import('../../src/lib/server/llm/prompts/review');
const { SpendMeter, SpendCapError } = await import('../../src/lib/server/llm/spend');

// Every request's messages; replies come from `reply`, the last one repeating.
let seen: ChatMessage[][] = [];
let replies: string[] = [];
const provider: Provider = {
	async *chatStream() {
		yield { type: 'done' };
	},
	async respond(req) {
		seen.push(req.messages);
		const content = replies.length > 1 ? replies.shift()! : (replies[0] ?? 'Nothing to note.');
		return { content, toolCalls: [] };
	},
	async listModels() {
		return [];
	}
};

const WORDS = ['eyes', 'grey', 'boat'];
function vectorOf(text: string): number[] {
	const lower = text.toLowerCase();
	return [...WORDS.map((w) => lower.split(w).length - 1), 1];
}
let embedded: string[] = [];
let embedCalls = 0;
let embedFails: Error | null = null;
// A server that never answers: the request waits until its signal aborts.
let embedStalls = false;
const embeddingsProvider: EmbeddingsProvider = {
	async embed(request, _connection, _http, signal) {
		embedCalls += 1;
		if (embedStalls) {
			await new Promise((_, reject) => {
				if (signal?.aborted) reject(signal.reason);
				signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
			});
		}
		if (embedFails) throw embedFails;
		embedded.push(...request.input);
		return {
			vectors: request.input.map(vectorOf),
			usage: { promptTokens: request.input.length * 10, completionTokens: 0 }
		};
	}
};
const embedDeps = { provider: embeddingsProvider, sleep: async () => {} };
const deps: GatewayDeps = {
	provider,
	sleep: async () => {},
	embeddings: embedDeps,
	embedTimeoutMs: 50
};

let pool: pg.Pool;
let db: Database;
let userId: string;
let universeId: string;
let storyId: string;
let sceneId: string;
let otherSceneId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

afterAll(async () => {
	await pool.end();
});

async function makeStory(title: string) {
	const [story] = await db
		.insert(stories)
		.values({ universeId, ownerId: userId, title })
		.returning({ id: stories.id });
	return story.id;
}

async function makeScene(inStory: string, title: string, bodyMd: string, position: number) {
	const [scene] = await db
		.insert(scenes)
		.values({ storyId: inStory, globalPosition: position, title, bodyMd, summaryMd: bodyMd })
		.returning({ id: scenes.id });
	return scene.id;
}

beforeEach(async () => {
	seen = [];
	replies = [];
	embedded = [];
	embedCalls = 0;
	embedFails = null;
	embedStalls = false;
	await pool.query(
		'truncate table scene_chunks, embedding_indexes, assistant_usage, assistant_job_spend, review_suggestions, review_comments, review_threads, revisions, scenes, chapters, stories, universes, app_settings, users cascade'
	);
	const [user] = await db
		.insert(users)
		.values({ email: 'r@example.com', displayName: 'Rae', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	userId = user.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: userId, name: 'Aldermoor' })
		.returning({ id: universes.id });
	universeId = universe.id;
	await saveAccountLlmConfig(db, userId, {
		enabled: true,
		assistantName: '',
		persona: 'balanced',
		endpoint: 'https://api.example.com/v1',
		apiKey: 'sk',
		models: { reviewer: 'review-model' },
		toolCallBudget: 8
	});
	await saveEmbeddingsConfig(db, userId, {
		enabled: true,
		provider: 'custom',
		endpoint: 'http://embeddings.test/v1',
		apiKey: '',
		model: 'fake-embed',
		pricePerToken: 0.000001
	});

	storyId = await makeStory('The Tide Below');
	sceneId = await makeScene(storyId, 'The quay', 'UNDER-REVIEW Her eyes were blue.', 1);
	otherSceneId = await makeScene(storyId, 'The market', 'NEARBY she bought bread.', 2);
	const earlier = await makeStory('The Salt Road');
	await makeScene(earlier, 'The boat', 'ELSEWHERE Her eyes were grey, grey as the sea.', 1);
	const muted = await makeStory('Drafts');
	await makeScene(muted, 'Muted', 'MUTED Her eyes were grey eyes.', 1);
	const trashed = await makeScene(earlier, 'Gone', 'TRASHED Her grey eyes.', 2);

	await enableEmbeddingIndex(db, userId, universeId);
	expect((await indexScenes(db, { userId, scope: { universeId }, deps: embedDeps })).complete).toBe(
		true
	);
	await completeEmbeddingIndex(db, userId, universeId, 'fake-embed');
	await saveStoryLlmOverride(db, muted, { enabled: false });
	await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, trashed));
	embedded = [];
	embedCalls = 0;
	await db.delete(assistantUsage);
});

afterEach(() => {
	vi.restoreAllMocks();
});

// The log lines a test wrote for one event.
function logged(spy: { mock: { calls: unknown[][] } }, event: string) {
	return spy.mock.calls
		.map((call) => String(call[0]))
		.filter((line) => line.includes(`"event":"${event}"`));
}

const userText = (messages: ChatMessage[]) =>
	messages
		.filter((m) => m.role === 'user')
		.map((m) => m.content)
		.join('\n');

const reviewScene = (extra: Record<string, unknown> = {}) =>
	reviewOneScene(
		db,
		{ userId, storyId, scene: { id: sceneId, title: 'The quay' }, ...extra },
		deps
	);

describe('a scene pass', () => {
	it('sends the closest passages from elsewhere, not the scene itself, muted stories or trash', async () => {
		await reviewScene();
		expect(seen).toHaveLength(1);
		const text = userText(seen[0]);
		expect(text).toContain(REVIEW_RELATED_HEADING);
		const related = text.slice(text.indexOf(REVIEW_RELATED_HEADING));
		expect(related).toContain('[Passage from "The Salt Road", scene "The boat"]\nELSEWHERE');
		expect(related).not.toContain('UNDER-REVIEW');
		expect(related).not.toContain('MUTED');
		expect(related).not.toContain('TRASHED');
		// The closest first: the passage about grey eyes before the one about bread.
		expect(related).toContain('NEARBY');
		expect(related.indexOf('ELSEWHERE')).toBeLessThan(related.indexOf('NEARBY'));

		// One query, from the scene, logged as embeddings usage.
		expect(embedded).toHaveLength(1);
		expect(embedded[0]).toContain('UNDER-REVIEW');
		const usage = await db.select().from(assistantUsage);
		expect(usage.filter((u) => u.role === 'embeddings')).toHaveLength(1);
	});

	it('counts the query against the pass spend meter', async () => {
		const meter = new SpendMeter({
			capUsd: 100,
			pricing: { 'review-model': { prompt: 0, completion: 0 } }
		});
		await reviewScene({ meter });
		expect(meter.spentUsd).toBeCloseTo(0.00001, 10);
	});

	it('asks the embeddings model once per scene in a run, however many passes', async () => {
		const related = newRelatedRun();
		await reviewScene({ related });
		// A pass that carries on after the last one stopped on the tool budget.
		await reviewScene({ related, stoppedSince: new Date().toISOString() });
		expect(embedded).toHaveLength(1);
		expect(seen).toHaveLength(2);
		expect(userText(seen[1])).toContain('ELSEWHERE');
	});

	it('looks again on a later pass when a scene its passages came from was edited', async () => {
		const related = newRelatedRun();
		await reviewScene({ related });
		expect(userText(seen[0])).toContain('grey as the sea');
		await db
			.update(scenes)
			.set({ bodyMd: 'ELSEWHERE Her eyes were blue after all.', updatedAt: new Date() })
			.where(eq(scenes.title, 'The boat'));
		await reviewScene({ related, stoppedSince: new Date().toISOString() });
		expect(embedded).toHaveLength(2);
		// The edited scene is not indexed again yet, so its old passage is left out.
		expect(userText(seen[1])).not.toContain('grey as the sea');
		expect(userText(seen[1])).toContain('NEARBY');
	});

	it('asks for no passages when the context window cannot fit one', async () => {
		await pool.query(
			`update connection_profiles set models = '{"review-model":{"contextManual":8000}}'::jsonb
			 where id = (select assistant_profile_id from users where id = $1)`,
			[userId]
		);
		await reviewScene();
		expect(embedCalls).toBe(0);
		expect(userText(seen[0])).not.toContain(REVIEW_RELATED_HEADING);
		const tokens = async () =>
			(await estimateStoryReview(db, { userId, storyId })).lines[0].tokens ?? 0;
		const withIndex = await tokens();
		await db
			.update(schema.embeddingIndexes)
			.set({ completedAt: null })
			.where(eq(schema.embeddingIndexes.userId, userId));
		expect(await tokens()).toBe(withIndex);
	});

	it('leaves the passages out when the index check fails', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		// A database whose reads fail, for the lookup alone: the pass itself reads
		// the same table for the passage tool, so a broken table would fail it.
		const broken = new Proxy(db, {
			get(target, prop, receiver) {
				if (prop === 'select') {
					return () => {
						throw new Error('connection lost');
					};
				}
				return Reflect.get(target, prop, receiver);
			}
		});
		let failed = false;
		const found = await relatedPassages(
			broken,
			{
				userId,
				scope: { universeId },
				universeId,
				query: 'grey eyes',
				exclude: new Set(),
				budgetTokens: 10_000,
				feature: 'review',
				onFailure: () => {
					failed = true;
				}
			},
			embedDeps
		);
		expect(found).toEqual([]);
		expect(failed).toBe(true);
		expect(embedCalls).toBe(0);
		expect(logged(log, 'assistant.review_related_failed')).toHaveLength(1);
	});

	it('leaves the passages out when finding where to search fails, and still reviews', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const related = newRelatedRun();
		await pool.query('alter table universes rename column standalone to standalone_off');
		try {
			await reviewScene({ related });
		} finally {
			await pool.query('alter table universes rename column standalone_off to standalone');
		}
		expect(seen).toHaveLength(1);
		expect(userText(seen[0])).not.toContain(REVIEW_RELATED_HEADING);
		expect(embedCalls).toBe(0);
		expect(logged(log, 'assistant.review_related_failed')).toHaveLength(1);
		expect(related.off).toBe(true);
	});

	it('sends no passages when the index is not finished on the current model', async () => {
		await saveEmbeddingsConfig(db, userId, { model: 'other-embed', mayClear: ['price'] });
		await reviewScene();
		expect(embedded).toEqual([]);
		expect(userText(seen[0])).not.toContain(REVIEW_RELATED_HEADING);

		seen = [];
		await saveEmbeddingsConfig(db, userId, { model: 'fake-embed', mayClear: ['price'] });
		await db
			.update(schema.embeddingIndexes)
			.set({ completedAt: null })
			.where(eq(schema.embeddingIndexes.userId, userId));
		await reviewScene();
		expect(embedded).toEqual([]);
		expect(userText(seen[0])).not.toContain(REVIEW_RELATED_HEADING);
	});

	it('sends none to a pass that checks only spelling or prose', async () => {
		await reviewScene({ categories: ['mechanics'] });
		await reviewScene({ categories: ['prose'] });
		expect(embedded).toEqual([]);
		expect(seen.map(userText).join('\n')).not.toContain(REVIEW_RELATED_HEADING);

		seen = [];
		await reviewScene({ categories: ['mechanics', 'lore'] });
		expect(embedded).toHaveLength(1);
		expect(userText(seen[0])).toContain(REVIEW_RELATED_HEADING);
	});

	it('never sends passages from another writer in the same universe', async () => {
		const [other] = await db
			.insert(users)
			.values({ email: 'w2@example.com', displayName: 'Wen', passwordHash: 'x', role: 'user' })
			.returning({ id: users.id });
		await saveAccountLlmConfig(db, other.id, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { reviewer: 'review-model' }
		});
		await saveEmbeddingsConfig(db, other.id, {
			enabled: true,
			provider: 'custom',
			endpoint: 'http://embeddings.test/v1',
			apiKey: '',
			model: 'fake-embed'
		});
		const [theirs] = await db
			.insert(stories)
			.values({ universeId, ownerId: other.id, title: 'Theirs' })
			.returning({ id: stories.id });
		await makeScene(theirs.id, 'Theirs', 'OTHER-WRITER Her grey eyes, grey eyes.', 1);
		await enableEmbeddingIndex(db, other.id, universeId);
		await indexScenes(db, { userId: other.id, scope: { universeId }, deps: embedDeps });
		await completeEmbeddingIndex(db, other.id, universeId, 'fake-embed');
		embedded = [];

		await reviewScene();
		expect(userText(seen[0])).toContain('ELSEWHERE');
		expect(userText(seen[0])).not.toContain('OTHER-WRITER');
	});

	it('keeps to the story in the standalone universe', async () => {
		const [home] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Standalone', standalone: true })
			.returning({ id: universes.id });
		const oneOff = await makeStory('One-off');
		const unrelated = await makeStory('Unrelated');
		await db.update(stories).set({ universeId: home.id }).where(eq(stories.id, oneOff));
		await db.update(stories).set({ universeId: home.id }).where(eq(stories.id, unrelated));
		const target = await makeScene(oneOff, 'Start', 'ONE-OFF Her eyes.', 1);
		await makeScene(oneOff, 'Later', 'SAME-STORY Her grey eyes.', 2);
		await makeScene(unrelated, 'Other book', 'OTHER-BOOK Her grey eyes, grey.', 1);
		await enableEmbeddingIndex(db, userId, home.id);
		await indexScenes(db, { userId, scope: { universeId: home.id }, deps: embedDeps });
		await completeEmbeddingIndex(db, userId, home.id, 'fake-embed');

		await reviewOneScene(
			db,
			{ userId, storyId: oneOff, scene: { id: target, title: 'Start' } },
			deps
		);
		const text = userText(seen[0]);
		expect(text).toContain('SAME-STORY');
		expect(text).not.toContain('OTHER-BOOK');
	});

	it('drops the passages and stops as capped when the cap holds the query back', async () => {
		await saveEmbeddingsConfig(db, userId, { pricePerToken: 1 });
		const meter = new SpendMeter({
			capUsd: 0.000001,
			pricing: { 'review-model': { prompt: 0, completion: 0 } }
		});
		await expect(reviewScene({ meter })).rejects.toBeInstanceOf(SpendCapError);
		expect(embedded).toEqual([]);
		expect(seen).toEqual([]);
	});

	it('leaves the passages out when the embeddings request fails, and still reviews', async () => {
		embedFails = new Error('Endpoint returned 400: bad model');
		const result = await reviewScene();
		expect(seen).toHaveLength(1);
		expect(userText(seen[0])).not.toContain(REVIEW_RELATED_HEADING);
		expect(result.notes).toBe(0);
	});

	it('gives up on a stalled embeddings server, logs it, and skips the rest of the run', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		embedStalls = true;
		const related = newRelatedRun();
		await reviewScene({ related });
		expect(seen).toHaveLength(1);
		expect(userText(seen[0])).not.toContain(REVIEW_RELATED_HEADING);
		const failed = logged(log, 'assistant.review_related_failed');
		expect(failed).toHaveLength(1);
		expect(failed[0]).toContain('"timedOut":true');
		expect(related.off).toBe(true);

		// Another scene in the same run does not ask again.
		await reviewOneScene(
			db,
			{ userId, storyId, scene: { id: otherSceneId, title: 'The market' }, related },
			deps
		);
		expect(embedCalls).toBe(1);
		expect(seen).toHaveLength(2);
	});

	it('treats an abort the run did not ask for as a failure, and skips the rest of the run', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		// The HTTP layer dropping the request, not the run's stop or the timeout.
		embedFails = new DOMException('The operation was aborted.', 'AbortError');
		const related = newRelatedRun();
		await reviewScene({ related });
		expect(seen).toHaveLength(1);
		expect(userText(seen[0])).not.toContain(REVIEW_RELATED_HEADING);
		const failed = logged(log, 'assistant.review_related_failed');
		expect(failed).toHaveLength(1);
		expect(failed[0]).not.toContain('timedOut');
		expect(related.off).toBe(true);

		const calls = embedCalls;
		await reviewOneScene(
			db,
			{ userId, storyId, scene: { id: otherSceneId, title: 'The market' }, related },
			deps
		);
		expect(embedCalls).toBe(calls);
	});

	it('stops quietly when the run itself is stopped during the embeddings request', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		embedStalls = true;
		const controller = new AbortController();
		let stopped: unknown;
		const originalEmbed = embeddingsProvider.embed;
		embeddingsProvider.embed = async (...args) => {
			controller.abort();
			return originalEmbed(...args);
		};
		try {
			stopped = await reviewOneScene(
				db,
				{ userId, storyId, scene: { id: sceneId, title: 'The quay' }, signal: controller.signal },
				{ ...deps, embedTimeoutMs: 5_000 }
			).catch((err: unknown) => err);
		} finally {
			embeddingsProvider.embed = originalEmbed;
		}
		// The run's own stop, not a timeout or a failure of its own.
		expect(stopped).toBe(controller.signal.reason);
		expect(stopped).toMatchObject({ name: 'AbortError' });
		expect(logged(log, 'assistant.review_related_failed')).toEqual([]);
		// The stub provider records a request whatever its signal, so a pass
		// that went on after the stop would show here.
		expect(seen).toEqual([]);
	});

	it('fills the passages from other scenes when one long scene is closest', async () => {
		// A scene of many passages, each closer to the query than anything else.
		const filler = 'and so on '.repeat(140);
		const long = Array.from(
			{ length: 60 },
			(_, i) => `LONG-${i} Her grey eyes, grey eyes, grey eyes. ${filler}`
		).join('\n\n');
		const [extra] = await db
			.insert(scenes)
			.values({ storyId, globalPosition: 5, title: 'Long', bodyMd: long })
			.returning({ id: scenes.id });
		await indexScenes(db, { userId, scope: { universeId }, deps: embedDeps });
		expect(extra.id).toBeTruthy();
		embedded = [];
		await reviewScene();
		const text = userText(seen[0]);
		const related = text.slice(text.indexOf(REVIEW_RELATED_HEADING));
		expect(related).toContain('ELSEWHERE');
		expect(related.split('LONG-').length - 1).toBe(1);
	});

	it('leaves out a passage from a scene edited since it was indexed', async () => {
		await db
			.update(scenes)
			.set({ bodyMd: 'ELSEWHERE Her eyes were blue after all.', updatedAt: new Date() })
			.where(eq(scenes.title, 'The boat'));
		await reviewScene();
		const text = userText(seen[0]);
		expect(text).toContain('NEARBY');
		expect(text).not.toContain('grey as the sea');
	});

	it('leaves out a story in the trash', async () => {
		await db
			.update(stories)
			.set({ deletedAt: new Date() })
			.where(eq(stories.title, 'The Salt Road'));
		await reviewScene();
		expect(userText(seen[0])).toContain('NEARBY');
		expect(userText(seen[0])).not.toContain('ELSEWHERE');
	});
});

describe('a whole-story review run', () => {
	it('asks once per scene, and after a failure not again for the rest of the run', async () => {
		await reviewStoryScenes(db, { userId, storyId }, deps);
		expect(embedCalls).toBe(2);

		embedCalls = 0;
		seen = [];
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		embedFails = new Error('Endpoint returned 400: bad model');
		const result = await reviewStoryScenes(db, { userId, storyId }, deps);
		expect(result.reviewed).toBe(2);
		expect(embedCalls).toBe(1);
		expect(logged(log, 'assistant.review_related_failed')).toHaveLength(1);
	});

	it('keeps the cross-scene pass from asking again after a failure in the scene passes', async () => {
		vi.spyOn(console, 'log').mockImplementation(() => {});
		embedFails = new Error('Endpoint returned 400: bad model');
		// Every reply names one candidate: the scene passes ignore it, and the
		// survey of the cross-scene pass turns it into a confirm round.
		replies = [
			JSON.stringify([
				{ sceneIds: [sceneId, otherSceneId], claim: 'Her eyes are blue here but grey elsewhere.' }
			])
		];
		await reviewStoryScenes(
			db,
			{ userId, storyId, categories: ['mechanics', 'prose', 'lore'] },
			deps
		);
		const confirms = seen.filter((messages) =>
			userText(messages).includes('Her eyes are blue here but grey elsewhere.')
		);
		expect(confirms.length).toBeGreaterThan(0);
		expect(embedCalls).toBe(1);
	});

	it('counts the passages in the estimate only when the index is ready', async () => {
		const tokens = async (categories?: ('mechanics' | 'lore')[]) =>
			(await estimateStoryReview(db, { userId, storyId, categories })).lines[0].tokens ?? 0;
		const withIndex = await tokens();
		const spelling = await tokens(['mechanics']);
		await db
			.update(schema.embeddingIndexes)
			.set({ completedAt: null })
			.where(eq(schema.embeddingIndexes.userId, userId));
		expect(withIndex).toBeGreaterThan(await tokens());
		expect(spelling).toBe(await tokens(['mechanics']));
	});
});

describe('a continuity confirm round', () => {
	it('sends passages closest to the suspected contradiction, not the scenes involved', async () => {
		replies = [
			JSON.stringify([
				{ sceneIds: [sceneId, otherSceneId], claim: 'Her eyes are blue here but grey elsewhere.' }
			]),
			'discarded'
		];
		const result = await reviewStoryContinuity(db, { userId, storyId }, deps);
		expect(result.candidates).toBe(1);
		// The survey, then one confirm round.
		expect(seen).toHaveLength(2);
		const confirm = userText(seen[1]);
		expect(confirm).toContain(REVIEW_RELATED_HEADING);
		const related = confirm.slice(confirm.indexOf(REVIEW_RELATED_HEADING));
		expect(related).toContain('ELSEWHERE');
		expect(related).not.toContain('UNDER-REVIEW');
		expect(related).not.toContain('NEARBY');
		expect(related).not.toContain('MUTED');
		// The survey sends none: one query, for the one candidate.
		expect(userText(seen[0])).not.toContain(REVIEW_RELATED_HEADING);
		expect(embedded).toEqual(['Her eyes are blue here but grey elsewhere.']);
	});

	it('does the same in a check across the whole universe', async () => {
		replies = [
			JSON.stringify([
				{ sceneIds: [sceneId, otherSceneId], claim: 'Her eyes are blue here but grey elsewhere.' }
			]),
			'discarded'
		];
		const result = await reviewUniverseContinuity(db, { userId, universeId }, deps);
		expect(result.candidates).toBe(1);
		const confirm = userText(seen[1]);
		expect(confirm).toContain(REVIEW_RELATED_HEADING);
		const related = confirm.slice(confirm.indexOf(REVIEW_RELATED_HEADING));
		expect(related).toContain('ELSEWHERE');
		expect(related).not.toContain('UNDER-REVIEW');
		expect(related).not.toContain('MUTED');
		// The survey sends none: one query, for the one candidate.
		expect(userText(seen[0])).not.toContain(REVIEW_RELATED_HEADING);
		expect(embedded).toEqual(['Her eyes are blue here but grey elsewhere.']);
	});

	const oneCandidate = () => [
		JSON.stringify([
			{ sceneIds: [sceneId, otherSceneId], claim: 'Her eyes are blue here but grey elsewhere.' }
		]),
		'discarded'
	];

	it('asks for no passages when the survey budget leaves no room for one', async () => {
		await pool.query(
			`update connection_profiles set models = '{"review-model":{"contextManual":2000}}'::jsonb
			 where id = (select assistant_profile_id from users where id = $1)`,
			[userId]
		);
		replies = oneCandidate();
		const result = await reviewStoryContinuity(db, { userId, storyId }, deps);
		expect(result.candidates).toBe(1);
		expect(seen).toHaveLength(2);
		expect(embedCalls).toBe(0);
		expect(userText(seen[1])).not.toContain(REVIEW_RELATED_HEADING);
	});

	it('confirms without passages when the embeddings request fails', async () => {
		vi.spyOn(console, 'log').mockImplementation(() => {});
		embedFails = new Error('Endpoint returned 400: bad model');
		replies = oneCandidate();
		await reviewStoryContinuity(db, { userId, storyId }, deps);
		expect(seen).toHaveLength(2);
		expect(userText(seen[1])).not.toContain(REVIEW_RELATED_HEADING);
	});

	it('stops when the run is stopped during the embeddings request', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		embedStalls = true;
		const controller = new AbortController();
		let stopped: unknown;
		replies = oneCandidate();
		const originalEmbed = embeddingsProvider.embed;
		embeddingsProvider.embed = async (...args) => {
			controller.abort();
			return originalEmbed(...args);
		};
		try {
			stopped = await reviewStoryContinuity(
				db,
				{ userId, storyId, signal: controller.signal },
				{ ...deps, embedTimeoutMs: 5_000 }
			).catch((err: unknown) => err);
		} finally {
			embeddingsProvider.embed = originalEmbed;
		}
		// The run's own stop, not a timeout or a failure of its own.
		expect(stopped).toBe(controller.signal.reason);
		expect(stopped).toMatchObject({ name: 'AbortError' });
		expect(logged(log, 'assistant.review_related_failed')).toEqual([]);
		// The survey only: the stub provider records a request whatever its
		// signal, so a confirm round sent after the stop would show here.
		expect(seen).toHaveLength(1);
	});

	it('sends nothing in a check across a standalone universe', async () => {
		await db.update(universes).set({ standalone: true }).where(eq(universes.id, universeId));
		replies = oneCandidate();
		await reviewUniverseContinuity(db, { userId, universeId }, deps);
		expect(seen).toHaveLength(2);
		expect(embedCalls).toBe(0);
		expect(userText(seen[1])).not.toContain(REVIEW_RELATED_HEADING);
	});

	it('keeps to the story in the standalone universe', async () => {
		await db.update(universes).set({ standalone: true }).where(eq(universes.id, universeId));
		await makeScene(storyId, 'Later', 'SAME-STORY Her grey eyes.', 3);
		await indexScenes(db, { userId, scope: { universeId }, deps: embedDeps });
		embedded = [];
		replies = oneCandidate();
		await reviewStoryContinuity(db, { userId, storyId }, deps);
		const confirm = userText(seen[1]);
		expect(confirm).toContain('SAME-STORY');
		expect(confirm).not.toContain('ELSEWHERE');
	});
});
