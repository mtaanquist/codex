import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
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

process.env.APP_SECRET = process.env.APP_SECRET || 'review-related-passages-secret';

const { saveAccountLlmConfig, saveStoryLlmOverride } =
	await import('../../src/lib/server/llm/config');
const { saveEmbeddingsConfig } = await import('../../src/lib/server/llm/embeddings/config');
const { enableEmbeddingIndex, completeEmbeddingIndex, indexScenes } =
	await import('../../src/lib/server/llm/embeddings/scene-index');
const { reviewOneScene, reviewStoryContinuity, reviewUniverseContinuity } =
	await import('../../src/lib/server/llm/scene-review');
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
let embedFails: Error | null = null;
const embeddingsProvider: EmbeddingsProvider = {
	async embed(request) {
		if (embedFails) throw embedFails;
		embedded.push(...request.input);
		return {
			vectors: request.input.map(vectorOf),
			usage: { promptTokens: request.input.length * 10, completionTokens: 0 }
		};
	}
};
const embedDeps = { provider: embeddingsProvider, sleep: async () => {} };
const deps: GatewayDeps = { provider, sleep: async () => {}, embeddings: embedDeps };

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
	embedFails = null;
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
	await db.delete(assistantUsage);
});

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
		const related = new Map();
		await reviewScene({ related });
		await reviewScene({ related, resumed: true });
		expect(embedded).toHaveLength(1);
		expect(seen).toHaveLength(2);
		expect(userText(seen[1])).toContain('ELSEWHERE');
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
});
