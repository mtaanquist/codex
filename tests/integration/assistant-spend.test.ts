import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { asc, eq, sql } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { assistantUsage, scenes, stories, universes, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

process.env.APP_SECRET = process.env.APP_SECRET || 'assistant-spend-test-secret';

import type { ChatMessage, Provider } from '../../src/lib/server/llm/providers/types';
import type { ReviewCategory } from '../../src/lib/review-shape';
import { saveModelPricing } from './llm-seed';

const { accountLlmView, saveAccountLlmConfig } = await import('../../src/lib/server/llm/config');
const { countAssistantNotes, reviewStoryContinuity, reviewStoryScenes, SUMMARIES_CAPPED_MESSAGE } =
	await import('../../src/lib/server/llm/scene-review');
const { summariseStory } = await import('../../src/lib/server/llm/summaries');
const { CAP_NOT_APPLIED_MESSAGE } = await import('../../src/lib/server/llm/spend');
const { estimateStoryReview } = await import('../../src/lib/server/llm/estimate');
const { emptyReviewRun, loadReviewRun, ReviewRunLoadError, reviewScopeKey, saveReviewRun } =
	await import('../../src/lib/server/review-runs');

let pool: pg.Pool;
let db: Database;
let userId: string;
let universeId: string;

const MODEL = 'review-model';
// A round number so the arithmetic in the cap tests is obvious: every request
// reports 100,000 prompt tokens, priced at $0.00001 each, so one scene costs
// $1. What a request is held to before it is sent (its own few thousand
// tokens) stays a few cents, so the stops fall where the reported spend says.
const PROMPT_TOKENS = 100_000;
const PRICE_PER_TOKEN = 0.00001;

// fail: a scene title whose pass throws. The reply is an empty JSON list, which
// a scene pass ignores and the continuity survey reads as no candidates.
function provider(fail?: string): { provider: Provider; seen: ChatMessage[][] } {
	const seen: ChatMessage[][] = [];
	return {
		seen,
		provider: {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				seen.push(req.messages);
				if (fail && req.messages.some((m) => m.content.includes(`Review the scene "${fail}"`))) {
					throw new Error(`${fail} broke`);
				}
				return {
					content: '[]',
					toolCalls: [],
					usage: { promptTokens: PROMPT_TOKENS, completionTokens: 0 }
				};
			},
			async listModels() {
				return [];
			}
		}
	};
}

// A provider that cancels the run once it has answered, so the run stops after
// the scene it was reviewing.
function cancelledAfterOneScene(controller: AbortController) {
	const stub = provider();
	const respond = stub.provider.respond.bind(stub.provider);
	stub.provider.respond = async (...args) => {
		const reply = await respond(...args);
		controller.abort();
		return reply;
	};
	return stub;
}

async function configure(
	opts: {
		spendCapUsd?: number | null;
		spendWarnUsd?: number | null;
		modelPricingManual?: Record<string, { prompt: number; completion: number }>;
	} = {}
) {
	await saveAccountLlmConfig(db, userId, {
		enabled: true,
		assistantName: '',
		persona: 'balanced',
		endpoint: 'https://api.example.com/v1',
		apiKey: 'sk',
		models: { reviewer: MODEL },
		toolCallBudget: 8,
		...opts
	});
}

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table assistant_review_runs, assistant_job_spend, assistant_usage, review_suggestions, review_comments, review_threads, scenes, chapters, stories, universes, users cascade'
	);
	const [user] = await db
		.insert(users)
		.values({ email: 's@example.com', displayName: 'Sam', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	userId = user.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: userId, name: 'U' })
		.returning({ id: universes.id });
	universeId = universe.id;
	await configure();
});

afterAll(async () => {
	await pool.end();
});

// Summaries carry no generated-at watermark, so nothing is stale and the run
// goes straight to the scene passes.
async function seedStory(sceneCount: number): Promise<string> {
	const [story] = await db
		.insert(stories)
		.values({ universeId, ownerId: userId, title: 'S' })
		.returning({ id: stories.id });
	for (let i = 0; i < sceneCount; i++) {
		await db.insert(scenes).values({
			storyId: story.id,
			globalPosition: i + 1,
			title: `Scene ${i + 1}`,
			bodyMd: `Body of scene ${i + 1}.`,
			summaryMd: `Summary of scene ${i + 1}.`
		});
	}
	return story.id;
}

const priceModel = () =>
	saveModelPricing(db, userId, { [MODEL]: { prompt: PRICE_PER_TOKEN, completion: 0 } });

const countRows = async (table: string) =>
	Number((await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n);

describe('pre-flight review estimate (#548)', () => {
	it('reports a scene count and a token figure', async () => {
		const storyId = await seedStory(3);
		const estimate = await estimateStoryReview(db, { userId, storyId });

		expect(estimate.scenes).toBe(3);
		expect(estimate.estTokens).toBeGreaterThan(0);
		expect(estimate.model).toBe(MODEL);
	});

	it("counts the story's Assistant preferences on each scene", async () => {
		const storyId = await seedStory(2);
		const bare = await estimateStoryReview(db, { userId, storyId });
		await db
			.update(stories)
			.set({ assistantPreferences: { tense: 'past' }, assistantNotes: 'x'.repeat(800) })
			.where(eq(stories.id, storyId));
		const withPreferences = await estimateStoryReview(db, { userId, storyId });
		expect(withPreferences.estTokens).toBeGreaterThan(bare.estTokens);
	});

	it('counts the feedback and reasons choices on each scene', async () => {
		const storyId = await seedStory(2);
		const bare = await estimateStoryReview(db, { userId, storyId });
		await db
			.update(stories)
			.set({ assistantPreferences: { editReasons: 'always' } })
			.where(eq(stories.id, storyId));
		const withReasons = await estimateStoryReview(db, { userId, storyId });
		expect(withReasons.estTokens).toBeGreaterThan(bare.estTokens);
		await db
			.update(stories)
			.set({ assistantPreferences: { editReasons: 'always', feedback: 'sparing' } })
			.where(eq(stories.id, storyId));
		const sparing = await estimateStoryReview(db, { userId, storyId });
		expect(sparing.estTokens).toBeGreaterThan(withReasons.estTokens);
		// A copyedit reports everything, so the feedback choice is not stated.
		const copyedit = () => estimateStoryReview(db, { userId, storyId, categories: ['mechanics'] });
		const withFeedback = await copyedit();
		await db
			.update(stories)
			.set({ assistantPreferences: { editReasons: 'always' } })
			.where(eq(stories.id, storyId));
		expect((await copyedit()).estTokens).toBe(withFeedback.estTokens);
	});

	it("counts the story's language lines on each scene", async () => {
		const storyId = await seedStory(2);
		const bare = await estimateStoryReview(db, { userId, storyId, categories: ['prose'] });
		await db.update(stories).set({ language: 'en-GB' }).where(eq(stories.id, storyId));
		const withRule = await estimateStoryReview(db, { userId, storyId, categories: ['prose'] });
		expect(withRule.estTokens).toBeGreaterThan(bare.estTokens);
		await db.update(users).set({ nativeLanguage: 'da' }).where(eq(users.id, userId));
		const withNative = await estimateStoryReview(db, { userId, storyId, categories: ['prose'] });
		expect(withNative.estTokens).toBeGreaterThan(withRule.estTokens);
	});

	it('says when the run may search the web', async () => {
		const storyId = await seedStory(2);
		expect((await estimateStoryReview(db, { userId, storyId })).webSearch).toBeUndefined();
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			provider: 'anthropic',
			endpoint: 'https://api.anthropic.com',
			apiKey: 'sk-ant',
			models: { reviewer: MODEL },
			toolCallBudget: 8,
			webSearch: true
		});
		// Search is only offered on an established setting.
		expect((await estimateStoryReview(db, { userId, storyId })).webSearch).toBeUndefined();
		await db
			.update(universes)
			.set({ establishedSetting: true })
			.where(eq(universes.id, universeId));
		expect((await estimateStoryReview(db, { userId, storyId })).webSearch).toBe(true);
	});

	it('says a review with web search stops at a scene when the cap cannot hold one', async () => {
		const storyId = await seedStory(2);
		await db
			.update(universes)
			.set({ establishedSetting: true })
			.where(eq(universes.id, universeId));
		const searching = async (spendCapUsd: number, webSearch: boolean) => {
			await saveAccountLlmConfig(db, userId, {
				enabled: true,
				assistantName: '',
				persona: 'balanced',
				provider: 'anthropic',
				endpoint: 'https://api.anthropic.com',
				apiKey: 'sk-ant',
				models: { reviewer: MODEL },
				toolCallBudget: 8,
				webSearch,
				spendCapUsd
			});
			// The Anthropic preset may pick its own reviewer model; price that one.
			const { model } = await estimateStoryReview(db, { userId, storyId });
			await saveModelPricing(db, userId, { [model]: { prompt: PRICE_PER_TOKEN, completion: 0 } });
		};

		// Every round of the search loop for one scene is far more than $1.
		await searching(1, true);
		const low = await estimateStoryReview(db, { userId, storyId });
		expect(low.webSearch).toBe(true);
		expect(low.capEnforceable).toBe(true);
		expect(low.overCap).toBe(true);
		expect(low.overCapAt).toBe('scene');

		await searching(10_000, true);
		expect((await estimateStoryReview(db, { userId, storyId })).overCap).toBeUndefined();

		// Without search a scene's own request is a few cents, well under $1.
		await searching(1, false);
		expect((await estimateStoryReview(db, { userId, storyId })).overCap).toBeUndefined();
	});

	// Search on, a 1M window so the whole book is read in one request, and the
	// reviewer priced. Every round of the search loop is held for each request,
	// so the room kept for one request runs to several dollars.
	async function searchingWithPatterns(storyId: string, spendCapUsd: number) {
		await db
			.update(universes)
			.set({ establishedSetting: true })
			.where(eq(universes.id, universeId));
		const save = () =>
			saveAccountLlmConfig(db, userId, {
				enabled: true,
				assistantName: '',
				persona: 'balanced',
				provider: 'anthropic',
				endpoint: 'https://api.anthropic.com',
				apiKey: 'sk-ant',
				models: { reviewer: MODEL },
				modelContextManual: { [MODEL]: 1_000_000 },
				toolCallBudget: 8,
				webSearch: true,
				spendCapUsd
			});
		// The first save switches provider, which resets the model picks to the
		// preset's; the second puts this test's model back.
		await save();
		await save();
		const { model } = await estimateStoryReview(db, { userId, storyId });
		expect(model).toBe(MODEL);
		await saveModelPricing(db, userId, { [MODEL]: { prompt: PRICE_PER_TOKEN, completion: 0 } });
	}

	async function seedBodies(bodies: string[]): Promise<string> {
		const [story] = await db
			.insert(stories)
			.values({ universeId, ownerId: userId, title: 'S' })
			.returning({ id: stories.id });
		for (const [i, bodyMd] of bodies.entries()) {
			await db
				.insert(scenes)
				.values({ storyId: story.id, globalPosition: i + 1, title: `Scene ${i + 1}`, bodyMd });
		}
		return story.id;
	}

	it('warns when the whole-book habits pass would be held, though every scene fits', async () => {
		// Each scene's own request stays small (the context leaves a long scene
		// out), but the habits pass sends the whole book in one request.
		const storyId = await seedBodies(Array.from({ length: 30 }, () => 'word '.repeat(2400)));
		await searchingWithPatterns(storyId, 16);
		const scenesOnly = await estimateStoryReview(db, { userId, storyId, categories: ['prose'] });
		expect(scenesOnly.webSearch).toBe(true);
		expect(scenesOnly.overCap).toBeUndefined();

		const withHabits = await estimateStoryReview(db, {
			userId,
			storyId,
			categories: ['prose'],
			patterns: 'book'
		});
		expect(withHabits.wholeBook).toBe('fits');
		expect(withHabits.overCap).toBe(true);
		expect(withHabits.overCapAt).toBe('habits');
	});

	// #2274: a queries run's scene passes may search in any universe, but its
	// habits survey only in an established one.
	it('holds room for search only on the scene requests of a queries run outside canon', async () => {
		const storyId = await seedBodies(Array.from({ length: 30 }, () => 'word '.repeat(2400)));
		await searchingWithPatterns(storyId, 16);
		await db
			.update(universes)
			.set({ establishedSetting: false })
			.where(eq(universes.id, universeId));
		const opts = { userId, storyId, patterns: 'book' as const };
		const withQueries = await estimateStoryReview(db, {
			...opts,
			categories: ['prose', 'queries']
		});
		expect(withQueries.wholeBook).toBe('fits');
		expect(withQueries.webSearch).toBe(true);
		expect(withQueries.overCap).toBeUndefined();
		const without = await estimateStoryReview(db, { ...opts, categories: ['prose'] });
		expect(without.webSearch).toBeUndefined();
		// In an established setting the survey may search too, and is held.
		await db
			.update(universes)
			.set({ establishedSetting: true })
			.where(eq(universes.id, universeId));
		const canon = await estimateStoryReview(db, { ...opts, categories: ['prose', 'queries'] });
		expect(canon.overCapAt).toBe('habits');
	});

	it('warns when the consistency pass would be held, though every scene fits', async () => {
		// Each scene's own request stays small, but the consistency survey sends
		// every scene's summary in one request.
		const storyId = await seedBodies(Array.from({ length: 30 }, () => 'A short scene.'));
		await db
			.update(scenes)
			.set({ summaryMd: 'word '.repeat(4800) })
			.where(eq(scenes.storyId, storyId));
		await searchingWithPatterns(storyId, 16);
		const scenesOnly = await estimateStoryReview(db, { userId, storyId, categories: ['prose'] });
		expect(scenesOnly.overCap).toBeUndefined();

		const full = await estimateStoryReview(db, {
			userId,
			storyId,
			categories: ['mechanics', 'prose', 'lore']
		});
		expect(full.overCap).toBe(true);
		expect(full.overCapAt).toBe('continuity');
	});

	it('counts text outside plain English the way the cap does, not at four characters a token', async () => {
		// The same number of characters: three bytes each in CJK, one in ASCII.
		// chars/4 counts both the same and under the cap; the cap's own count
		// (bytes/3) puts the CJK book over it.
		const cjk = await seedBodies(['\u6587'.repeat(40_000), '\u5b57'.repeat(40_000)]);
		const ascii = await seedBodies(['a'.repeat(40_000), 'b'.repeat(40_000)]);
		await searchingWithPatterns(cjk, 14);
		const opts = { userId, categories: ['prose'] as ReviewCategory[], patterns: 'book' as const };
		const overCjk = await estimateStoryReview(db, { ...opts, storyId: cjk });
		const overAscii = await estimateStoryReview(db, { ...opts, storyId: ascii });
		expect(overCjk.estTokens).toBe(overAscii.estTokens);
		expect(overAscii.overCap).toBeUndefined();
		expect(overCjk.overCap).toBe(true);
		expect(overCjk.overCapAt).toBe('habits');
	});

	it('omits the cost when the model has no known price', async () => {
		const storyId = await seedStory(2);
		const estimate = await estimateStoryReview(db, { userId, storyId });

		expect(estimate.estTokens).toBeGreaterThan(0);
		expect(estimate.estCostUsd).toBeUndefined();
		expect(estimate.capEnforceable).toBe(false);
	});

	it('reports a cost only when the model has a price', async () => {
		const storyId = await seedStory(2);
		await priceModel();
		const estimate = await estimateStoryReview(db, { userId, storyId });

		expect(estimate.estCostUsd).toBeCloseTo(estimate.estTokens * PRICE_PER_TOKEN, 6);
		expect(estimate.capEnforceable).toBe(true);
	});

	it('says a set cap cannot be applied to a model with no price', async () => {
		const storyId = await seedStory(2);
		await configure({ spendCapUsd: 5 });
		const estimate = await estimateStoryReview(db, { userId, storyId });

		expect(estimate.capUsd).toBe(5);
		expect(estimate.capEnforceable).toBe(false);
		expect(estimate.estCostUsd).toBeUndefined();
	});

	it('falls back to the static multiplier without enough history', async () => {
		const storyId = await seedStory(1);
		for (let i = 0; i < 3; i++) {
			await db
				.insert(assistantUsage)
				.values({ userId, role: 'reviewer', model: MODEL, promptTokens: 50_000 });
		}
		const estimate = await estimateStoryReview(db, { userId, storyId });

		expect(estimate.basis).toBe('static');
		expect(estimate.multiplier).toBe(2.5);
	});

	it('scales by the account history once there is enough of it', async () => {
		const storyId = await seedStory(1);
		const bare = await estimateStoryReview(db, { userId, storyId });
		// Big enough per-request prompts that the measured ratio lands on the
		// ceiling, which is a value the static basis never produces.
		for (let i = 0; i < 6; i++) {
			await db
				.insert(assistantUsage)
				.values({ userId, role: 'reviewer', model: MODEL, promptTokens: 5_000_000 });
		}
		const estimate = await estimateStoryReview(db, { userId, storyId });

		expect(estimate.basis).toBe('history');
		expect(estimate.multiplier).toBeGreaterThan(2.5);
		expect(estimate.estTokens).toBeGreaterThan(bare.estTokens);
	});

	it('prices the answers the run would write, not the prompt alone', async () => {
		const storyId = await seedStory(2);
		await saveModelPricing(db, userId, {
			[MODEL]: { prompt: PRICE_PER_TOKEN, completion: PRICE_PER_TOKEN * 4 }
		});
		const estimate = await estimateStoryReview(db, { userId, storyId });

		expect(estimate.estCompletionTokens).toBeGreaterThan(0);
		expect(estimate.estCompletionCostUsd).toBeCloseTo(
			estimate.estCompletionTokens * PRICE_PER_TOKEN * 4,
			6
		);
		expect(estimate.estCostUsd).toBeCloseTo(
			estimate.estTokens * PRICE_PER_TOKEN + (estimate.estCompletionCostUsd ?? 0),
			6
		);
	});

	it("prices a first read at Claude's cache write rate (#1274)", async () => {
		const storyId = await seedStory(1);
		const claude = (cacheTtl: '5m' | '1h') =>
			saveAccountLlmConfig(db, userId, {
				enabled: true,
				assistantName: '',
				persona: 'balanced',
				provider: 'anthropic',
				endpoint: '',
				apiKey: 'sk',
				models: { reviewer: 'claude-review' },
				toolCallBudget: 8,
				cacheTtl,
				modelPricingManual: { 'claude-review': { prompt: PRICE_PER_TOKEN, completion: 0 } }
			});
		// One scene on the static basis: 2.5 requests' worth of prompt, the first
		// of them written to the cache at 2x (one hour) or 1.25x (five minutes).
		await claude('1h');
		const hour = await estimateStoryReview(db, { userId, storyId });
		expect(hour.multiplier).toBe(2.5);
		expect(hour.estCostUsd! / (hour.estTokens * PRICE_PER_TOKEN)).toBeCloseTo(3.5 / 2.5, 3);

		await claude('5m');
		const minutes = await estimateStoryReview(db, { userId, storyId });
		expect(minutes.estTokens).toBe(hour.estTokens);
		expect(minutes.estCostUsd! / (minutes.estTokens * PRICE_PER_TOKEN)).toBeCloseTo(2.75 / 2.5, 3);
	});

	it('draws the completion figure from history once there is enough of it', async () => {
		const storyId = await seedStory(1);
		const bare = await estimateStoryReview(db, { userId, storyId });
		expect(bare.basis).toBe('static');
		for (let i = 0; i < 6; i++) {
			await db.insert(assistantUsage).values({
				userId,
				role: 'reviewer',
				model: MODEL,
				promptTokens: 5_000_000,
				completionTokens: 9_000
			});
		}
		const estimate = await estimateStoryReview(db, { userId, storyId });

		expect(estimate.basis).toBe('history');
		expect(estimate.estCompletionTokens).toBeGreaterThan(bare.estCompletionTokens);
	});

	it('refuses to estimate when no reviewer model is configured', async () => {
		const storyId = await seedStory(1);
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: {},
			toolCallBudget: 8
		});
		await expect(estimateStoryReview(db, { userId, storyId })).rejects.toThrow(
			/No model is configured/
		);
	});

	it('changes nothing: no job, no usage row, no summary written', async () => {
		const storyId = await seedStory(2);
		await estimateStoryReview(db, { userId, storyId });

		expect(await countRows('assistant_usage')).toBe(0);
		expect(await countRows('assistant_review_runs')).toBe(0);
		const rows = await db
			.select({ summaryMd: scenes.summaryMd })
			.from(scenes)
			.where(eq(scenes.storyId, storyId))
			.orderBy(asc(scenes.globalPosition));
		expect(rows.map((r) => r.summaryMd)).toEqual(['Summary of scene 1.', 'Summary of scene 2.']);
	});
});

describe('per-run spend cap (#549)', () => {
	it('stops at a scene boundary once the cap is spent', async () => {
		const storyId = await seedStory(3);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		const { provider: p } = provider();
		const result = await reviewStoryScenes(db, { userId, storyId }, { provider: p });

		// One dollar a scene: the third scene is never started.
		expect(result.reviewed).toBe(2);
		expect(result.total).toBe(3);
		expect(result.capped).toBe(true);
		expect(result.spentUsd).toBeCloseTo(2, 6);
	});

	it('stops before a scene whose review could pass the cap, as a capped run (#1331)', async () => {
		const storyId = await seedStory(3);
		await priceModel();
		// One dollar a scene already spent by an earlier attempt of the job, and
		// the next scene's prompt alone priced past what is left.
		await configure({ spendCapUsd: 1.01 });
		await pool.query(
			`insert into assistant_job_spend (job_id, user_id, spent_usd) values ('held-1', $1, 1)`,
			[userId]
		);
		const { provider: p, seen } = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'held-1' },
			{ provider: p }
		);

		expect(seen).toHaveLength(0);
		expect(result.reviewed).toBe(0);
		expect(result.failed).toBe(0);
		expect(result.failures).toHaveLength(0);
		expect(result.capped).toBe(true);
		const run = await loadReviewRun(db, 'held-1');
		expect(run?.completed ?? []).toHaveLength(0);
	});

	it('stops on a price the writer typed, with nothing discovered', async () => {
		const storyId = await seedStory(3);
		await configure({
			spendCapUsd: 1.5,
			modelPricingManual: { [MODEL]: { prompt: PRICE_PER_TOKEN, completion: 0 } }
		});
		expect((await accountLlmView(db, userId)).modelPricing).toBeUndefined();
		const { provider: p } = provider();
		const result = await reviewStoryScenes(db, { userId, storyId }, { provider: p });

		expect(result.reviewed).toBe(2);
		expect(result.capped).toBe(true);
		expect(result.spentUsd).toBeCloseTo(2, 6);
		expect(result.failures).toHaveLength(0);
	});

	// Nine in ten prompt tokens come back as read from the endpoint's cache.
	function mostlyCached() {
		const stub = provider();
		const respond = stub.provider.respond.bind(stub.provider);
		stub.provider.respond = async (...args) => {
			const reply = await respond(...args);
			return {
				...reply,
				usage: { promptTokens: PROMPT_TOKENS, completionTokens: 0, cachedPromptTokens: 90_000 }
			};
		};
		return stub.provider;
	}

	it('counts cached text at the full price on an OpenAI-compatible endpoint', async () => {
		const storyId = await seedStory(3);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		const result = await reviewStoryScenes(db, { userId, storyId }, { provider: mostlyCached() });

		// No discount is assumed, so a scene still costs a dollar.
		expect(result.reviewed).toBe(2);
		expect(result.capped).toBe(true);
		expect(result.spentUsd).toBeCloseTo(2, 6);
	});

	it('counts cached text at a tenth on Claude, as before', async () => {
		const storyId = await seedStory(3);
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			provider: 'anthropic',
			endpoint: '',
			apiKey: 'sk',
			models: { reviewer: 'claude-review' },
			toolCallBudget: 8,
			spendCapUsd: 1.5,
			modelPricingManual: { 'claude-review': { prompt: PRICE_PER_TOKEN, completion: 0 } }
		});
		const result = await reviewStoryScenes(db, { userId, storyId }, { provider: mostlyCached() });

		// A tenth fresh, nine tenths at a tenth of the price: 19 cents a scene.
		expect(result.reviewed).toBe(3);
		expect(result.capped).toBeUndefined();
	});

	it('is its own outcome, not a failure or a cancellation', async () => {
		const storyId = await seedStory(3);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		const { provider: p } = provider();
		const result = await reviewStoryScenes(db, { userId, storyId }, { provider: p });

		expect(result.failed).toBe(0);
		expect(result.failures).toHaveLength(0);
		expect(result.aborted).toBeUndefined();
	});

	// #2190: the notes stay on the scene, so the run's count must include them.
	it('counts the notes a scene pass staged before the cap stopped it part-way', async () => {
		const storyId = await seedStory(1);
		const [scene] = await db.select({ id: scenes.id }).from(scenes);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		let rounds = 0;
		const p: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			// The first round stages two notes and reports $1.49 spent, so the
			// next round is held before it is sent.
			async respond() {
				rounds += 1;
				return {
					content: '',
					toolCalls: ['One.', 'Two.'].map((comment, i) => ({
						id: `c${i}`,
						name: 'leave_comment',
						arguments: JSON.stringify({ sceneId: scene.id, comment })
					})),
					usage: { promptTokens: 149_000, completionTokens: 0 }
				};
			},
			async listModels() {
				return [];
			}
		};
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'cap-notes' },
			{ provider: p }
		);

		expect(rounds).toBe(1);
		expect(result.capped).toBe(true);
		expect(result.notes).toBe(2);
		expect(await countAssistantNotes(db, scene.id)).toBe(2);
		const run = await loadReviewRun(db, 'cap-notes');
		expect(run?.notes).toBe(2);
		// Left unfinished, so a continuation reviews it again.
		expect(run?.completed ?? []).toHaveLength(0);
	});

	// A reviewer with Note 01 to Note 12 to leave on one scene. plan says, for
	// each request, how many of the notes not yet open or called for to stage
	// and how many prompt tokens to report ($0.00001 each).
	function stagingReviewer(
		sceneId: string,
		plan: (req: { resumed: boolean; concluding: boolean }) => { stage: number; tokens: number }
	): { provider: Provider; passes: ChatMessage[][]; wanted: string[] } {
		const wanted = Array.from({ length: 12 }, (_, i) => `Note ${String(i + 1).padStart(2, '0')}.`);
		const passes: ChatMessage[][] = [];
		let call = 0;
		return {
			wanted,
			passes,
			provider: {
				async *chatStream() {
					yield { type: 'done' };
				},
				async respond(req) {
					if (!req.messages.some((m) => m.role === 'assistant')) passes.push(req.messages);
					const prompt = req.messages
						.filter((m) => m.role === 'user')
						.map((m) => m.content)
						.join('\n');
					const called = new Set(
						req.messages.flatMap((m) =>
							(m.toolCalls ?? []).map((c) => JSON.parse(c.arguments).comment as string)
						)
					);
					const { stage, tokens } = plan({
						resumed: prompt.includes('ran out of tool calls'),
						concluding: req.toolChoice === 'none'
					});
					const next = wanted
						.filter((note) => !prompt.includes(`[comment] ${note}`) && !called.has(note))
						.slice(0, stage);
					return {
						content: next.length ? '' : 'Done.',
						toolCalls: next.map((comment) => ({
							id: `c${++call}`,
							name: 'leave_comment',
							arguments: JSON.stringify({ sceneId, comment })
						})),
						usage: { promptTokens: tokens, completionTokens: 0 }
					};
				},
				async listModels() {
					return [];
				}
			}
		};
	}

	it('leaves a scene unfinished when the cap is reached between its passes', async () => {
		const storyId = await seedStory(1);
		const [scene] = await db.select({ id: scenes.id }).from(scenes);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		// The sparing pass has the account's 8 calls: it stages 8 notes, stops on
		// the budget, and its closing answer spends $1.60.
		const { provider: p, passes } = stagingReviewer(scene.id, ({ concluding }) =>
			concluding ? { stage: 0, tokens: 160_000 } : { stage: 4, tokens: 0 }
		);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'cap-between' },
			{ provider: p }
		);

		expect(passes).toHaveLength(1);
		expect(result.capped).toBe(true);
		expect(result.notes).toBe(8);
		const run = await loadReviewRun(db, 'cap-between');
		expect(run?.capped).toBe(true);
		expect(run?.completed).toEqual([]);
		expect(run?.budgetStops).toEqual({ [scene.id]: 1 });
	});

	it('counts both passes when the cap stops a resumed pass, and a continuation finishes', async () => {
		const storyId = await seedStory(1);
		const [scene] = await db.select({ id: scenes.id }).from(scenes);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		// First pass: 8 notes, stopped on the budget. Resumed pass: 2 notes in a
		// round that reports $1.49, so its next round is held.
		const first = stagingReviewer(scene.id, ({ resumed }) =>
			resumed ? { stage: 2, tokens: 149_000 } : { stage: 4, tokens: 0 }
		);
		const capped = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'cap-resumed' },
			{ provider: first.provider }
		);

		expect(first.passes).toHaveLength(2);
		expect(capped.capped).toBe(true);
		expect(capped.notes).toBe(10);
		const run = await loadReviewRun(db, 'cap-resumed');
		expect(run?.completed).toEqual([]);
		expect(run?.budgetStops).toEqual({ [scene.id]: 1 });

		await configure({ spendCapUsd: 10 });
		const next = stagingReviewer(scene.id, () => ({ stage: 4, tokens: 0 }));
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'cap-resumed-2' },
			{ provider: next.provider }
		);

		// One more pass, told to carry on, stages the last two.
		expect(next.passes).toHaveLength(1);
		expect(result.notes).toBe(12);
		expect(result.failures).toEqual([]);
		expect(await countAssistantNotes(db, scene.id)).toBe(12);
		const done = await loadReviewRun(db, 'cap-resumed-2');
		expect(done?.completed).toEqual([scene.id]);
		expect(done?.budgetStops).toEqual({});
	});

	it('counts the note a confirm round staged before the cap stopped it (#2190)', async () => {
		const storyId = await seedStory(2);
		const [one, two] = await db
			.select({ id: scenes.id })
			.from(scenes)
			.where(eq(scenes.storyId, storyId))
			.orderBy(asc(scenes.globalPosition));
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		let confirmRounds = 0;
		const p: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				// The survey has no tools: one candidate, at no cost.
				if (!req.tools?.length) {
					return {
						content: JSON.stringify([{ sceneIds: [one.id, two.id], claim: 'The gate moves.' }]),
						toolCalls: [],
						usage: { promptTokens: 0, completionTokens: 0 }
					};
				}
				// The confirm round stages one note and reports $1.49, so its next
				// round is held before it is sent.
				confirmRounds += 1;
				return {
					content: '',
					toolCalls: [
						{
							id: 'c1',
							name: 'leave_comment',
							arguments: JSON.stringify({ sceneId: two.id, comment: 'The gate is open here.' })
						}
					],
					usage: { promptTokens: 149_000, completionTokens: 0 }
				};
			},
			async listModels() {
				return [];
			}
		};
		const result = await reviewStoryContinuity(db, { userId, storyId }, { provider: p });

		expect(confirmRounds).toBe(1);
		expect(result.capped).toBe(true);
		expect(result.notes).toBe(1);
		expect(await countAssistantNotes(db, two.id)).toBe(1);
	});

	it('records the stop on the run so the modal and a retry can see it', async () => {
		const storyId = await seedStory(3);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		const { provider: p } = provider();
		await reviewStoryScenes(db, { userId, storyId, jobId: 'cap-1' }, { provider: p });

		const run = await loadReviewRun(db, 'cap-1');
		expect(run?.capped).toBe(true);
		expect(run?.spentUsd).toBeCloseTo(2, 6);
		expect(run?.completed).toHaveLength(2);
	});

	it('running the same review again continues where it stopped', async () => {
		const storyId = await seedStory(3);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		const first = provider();
		await reviewStoryScenes(db, { userId, storyId, jobId: 'cap-2' }, { provider: first.provider });

		await configure({ spendCapUsd: 10 });
		const second = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'cap-2' },
			{ provider: second.provider }
		);

		// Only the scene the first attempt never reached is sent again.
		expect(second.seen).toHaveLength(1);
		expect(second.seen[0].map((m) => m.content).join('\n')).toContain('Review the scene "Scene 3"');
		expect(result.reviewed).toBe(3);
		expect(result.capped).toBeUndefined();
	});

	it('continues under a new job id, the way the writer starts it again', async () => {
		const storyId = await seedStory(3);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		const first = provider();
		await reviewStoryScenes(db, { userId, storyId, jobId: 'cap-3' }, { provider: first.provider });

		// The capped job completed, so the button mints a fresh job id; the run it
		// stopped part-way is picked up by its scope rather than re-billed.
		await configure({ spendCapUsd: 10 });
		const second = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'cap-4' },
			{ provider: second.provider }
		);

		expect(second.seen).toHaveLength(1);
		expect(second.seen[0].map((m) => m.content).join('\n')).toContain('Review the scene "Scene 3"');
		expect(result.reviewed).toBe(3);
		expect(result.capped).toBeUndefined();
		// The new run starts with the whole ceiling again, not the old spend.
		const run = await loadReviewRun(db, 'cap-4');
		expect(run?.capped).toBe(false);
		expect(run?.spentUsd).toBe(0);
	});

	it('does not adopt a run that finished inside its ceiling', async () => {
		const storyId = await seedStory(2);
		await priceModel();
		await configure({ spendCapUsd: 10 });
		const first = provider();
		await reviewStoryScenes(db, { userId, storyId, jobId: 'done-1' }, { provider: first.provider });

		const second = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'done-2' },
			{ provider: second.provider }
		);

		// A fresh full review really reviews the story again.
		expect(second.seen).toHaveLength(2);
		expect(result.reviewed).toBe(2);
	});

	it('does not adopt a capped run over a different scope', async () => {
		const other = await seedStory(3);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		await reviewStoryScenes(db, { userId, storyId: other, jobId: 'cap-5' }, provider());

		const storyId = await seedStory(2);
		await configure({ spendCapUsd: 10 });
		const second = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'cap-6' },
			{ provider: second.provider }
		);

		expect(result.reviewed).toBe(2);
		expect(second.seen).toHaveLength(2);
	});

	it('does not adopt a capped run that checked other categories', async () => {
		const storyId = await seedStory(3);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		const first = await reviewStoryScenes(
			db,
			{ userId, storyId, categories: ['mechanics'], jobId: 'cap-7' },
			{ provider: provider().provider }
		);
		expect(first.capped).toBe(true);

		// The scenes the mechanics pass covered were never checked for prose.
		await configure({ spendCapUsd: 10 });
		const second = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, categories: ['prose'], jobId: 'cap-8' },
			{ provider: second.provider }
		);

		expect(second.seen).toHaveLength(3);
		expect(result.reviewed).toBe(3);
	});

	// #1552: the notes already left followed the old settings, so a changed
	// language, preference or style notes (#1648) starts the review over rather
	// than counting them done.
	it('does not adopt a capped run made under other preferences, style notes or another language', async () => {
		for (const change of [
			{ assistantNotes: 'Comma splices are on purpose.' },
			{ styleNotes: 'Hardboiled noir, short sentences.' },
			{ language: 'da' }
		]) {
			const storyId = await seedStory(3);
			await priceModel();
			await configure({ spendCapUsd: 1.5 });
			const first = await reviewStoryScenes(
				db,
				{ userId, storyId, jobId: `set-${storyId}-1` },
				{ provider: provider().provider }
			);
			expect(first.capped).toBe(true);

			await db.update(stories).set(change).where(eq(stories.id, storyId));
			await configure({ spendCapUsd: 10 });
			const second = provider();
			const result = await reviewStoryScenes(
				db,
				{ userId, storyId, jobId: `set-${storyId}-2` },
				{ provider: second.provider }
			);

			expect(second.seen).toHaveLength(3);
			expect(result.reviewed).toBe(3);
		}
	});

	it('continues a lore-only capped run after a preference change it does not read', async () => {
		const storyId = await seedStory(3);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		const first = await reviewStoryScenes(
			db,
			{ userId, storyId, categories: ['lore'], jobId: 'lore-pref-1' },
			{ provider: provider().provider }
		);
		expect(first.capped).toBe(true);

		await db
			.update(stories)
			.set({ assistantNotes: 'Comma splices are on purpose.' })
			.where(eq(stories.id, storyId));
		await configure({ spendCapUsd: 10 });
		const second = provider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, categories: ['lore'], jobId: 'lore-pref-2' },
			{ provider: second.provider }
		);

		expect(second.seen).toHaveLength(1);
	});

	// #1625: only a pass whose prompts hint at the native language restarts on
	// a change to it.
	it('restarts on a native language change only when the review reads it', async () => {
		for (const [categories, scenesSeen] of [
			[['lore'], 1],
			[['prose'], 3]
		] as const) {
			const storyId = await seedStory(3);
			await db.update(stories).set({ language: 'en-GB' }).where(eq(stories.id, storyId));
			await db.update(users).set({ nativeLanguage: 'da' }).where(eq(users.id, userId));
			await priceModel();
			await configure({ spendCapUsd: 1.5 });
			const first = await reviewStoryScenes(
				db,
				{ userId, storyId, categories: [...categories], jobId: `native-${storyId}-1` },
				{ provider: provider().provider }
			);
			expect(first.capped).toBe(true);

			await db.update(users).set({ nativeLanguage: 'sv' }).where(eq(users.id, userId));
			await configure({ spendCapUsd: 10 });
			const second = provider();
			await reviewStoryScenes(
				db,
				{ userId, storyId, categories: [...categories], jobId: `native-${storyId}-2` },
				{ provider: second.provider }
			);

			expect(second.seen).toHaveLength(scenesSeen);
		}
	});

	it('continues a capped run saved before the settings were recorded', async () => {
		const storyId = await seedStory(3);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'legacy-1' },
			{ provider: provider().provider }
		);
		// What a row written by the previous release holds: no settings key.
		await pool.query(
			`update assistant_review_runs set state = state - 'settings' where job_id = 'legacy-1'`
		);
		await db
			.update(stories)
			.set({ assistantNotes: 'Comma splices are on purpose.' })
			.where(eq(stories.id, storyId));

		await configure({ spendCapUsd: 10 });
		const second = provider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'legacy-2' },
			{ provider: second.provider }
		);

		expect(second.seen).toHaveLength(1);
	});

	it('does not adopt a capped run that a later run already finished', async () => {
		const storyId = await seedStory(3);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		await reviewStoryScenes(db, { userId, storyId, jobId: 'cap-9' }, provider());

		// The writer continues it, and that run finishes the story.
		await configure({ spendCapUsd: 10 });
		const finish = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'cap-10' },
			{ provider: provider().provider }
		);
		expect(finish.reviewed).toBe(3);

		// Weeks later a fresh review must read every scene again, not carry the
		// capped run's scenes forward a second time.
		const fresh = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'cap-11' },
			{ provider: fresh.provider }
		);
		expect(fresh.seen).toHaveLength(3);
		expect(result.reviewed).toBe(3);
	});

	// A continuation saves its own uncapped row as soon as it starts, so a
	// continuation that never finished must not hide the capped run behind it.
	it('carries on from a continuation that threw part-way', async () => {
		const storyId = await seedStory(4);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		await reviewStoryScenes(db, { userId, storyId, jobId: 'cap-12' }, provider());
		const capped = await loadReviewRun(db, 'cap-12');
		expect(capped?.completed).toHaveLength(2);

		// What the continuation's row holds when it throws after one more scene:
		// its job completes and the row stays in the scene phase.
		const ids = await db
			.select({ id: scenes.id })
			.from(scenes)
			.where(eq(scenes.storyId, storyId))
			.orderBy(asc(scenes.globalPosition));
		await saveReviewRun(db, {
			jobId: 'cap-13',
			userId,
			state: {
				...capped!,
				phase: 'scenes',
				completed: ids.slice(0, 3).map((row) => row.id),
				reviewed: 3,
				capped: false,
				spentUsd: 0,
				carriedForward: true
			}
		});

		await configure({ spendCapUsd: 10 });
		const next = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'cap-14' },
			{ provider: next.provider }
		);
		expect(next.seen).toHaveLength(1);
		expect(next.seen[0].map((m) => m.content).join('\n')).toContain('Review the scene "Scene 4"');
		expect(result.reviewed).toBe(4);
	});

	it('carries on from a continuation that was cancelled', async () => {
		const storyId = await seedStory(4);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		await reviewStoryScenes(db, { userId, storyId, jobId: 'cap-15' }, provider());

		// The continuation is cancelled after it reviews one more scene.
		await configure({ spendCapUsd: 10 });
		const controller = new AbortController();
		const cancelled = cancelledAfterOneScene(controller);
		const stopped = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'cap-16', signal: controller.signal },
			{ provider: cancelled.provider }
		);
		expect(stopped.aborted).toBe(true);
		const row = await loadReviewRun(db, 'cap-16');
		expect(row?.completed.length).toBeGreaterThanOrEqual(2);

		const next = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'cap-17' },
			{ provider: next.provider }
		);
		expect(next.seen).toHaveLength(4 - row!.completed.length);
		expect(result.reviewed).toBe(4);
	});

	it('does not adopt a fresh run that was cancelled', async () => {
		const storyId = await seedStory(3);
		const controller = new AbortController();
		const cancelled = cancelledAfterOneScene(controller);
		await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'cap-18', signal: controller.signal },
			{ provider: cancelled.provider }
		);

		const next = provider();
		await reviewStoryScenes(db, { userId, storyId, jobId: 'cap-19' }, { provider: next.provider });
		expect(next.seen).toHaveLength(3);
	});

	it('does not adopt a continuation that went on to finish', async () => {
		const storyId = await seedStory(4);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		await reviewStoryScenes(db, { userId, storyId, jobId: 'cap-20' }, provider());

		// The first continuation is cancelled, the second picks it up and finishes.
		await configure({ spendCapUsd: 10 });
		const controller = new AbortController();
		const cancelled = cancelledAfterOneScene(controller);
		await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'cap-21', signal: controller.signal },
			{ provider: cancelled.provider }
		);
		const finish = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'cap-22' },
			{ provider: provider().provider }
		);
		expect(finish.reviewed).toBe(4);

		const fresh = provider();
		await reviewStoryScenes(db, { userId, storyId, jobId: 'cap-23' }, { provider: fresh.provider });
		expect(fresh.seen).toHaveLength(4);
	});

	it('says so when the model has no price, rather than skipping the cap in silence', async () => {
		const storyId = await seedStory(2);
		await configure({ spendCapUsd: 0.5 });
		const { provider: p } = provider();
		const result = await reviewStoryScenes(db, { userId, storyId }, { provider: p });

		expect(result.capped).toBeUndefined();
		expect(result.reviewed).toBe(2);
		expect(result.failures.map((f) => f.message)).toContain(
			'A spend cap is set but the model has no known price, so it was not applied. Enter its price in your Assistant settings.'
		);
	});

	it("does not repeat the earlier run's own messages when it continues", async () => {
		const storyId = await seedStory(3);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		await reviewStoryScenes(db, { userId, storyId, jobId: 'msg-1' }, provider());
		const capped = await loadReviewRun(db, 'msg-1');
		const [first] = await db
			.select({ id: scenes.id })
			.from(scenes)
			.where(eq(scenes.storyId, storyId))
			.orderBy(asc(scenes.globalPosition))
			.limit(1);
		// The capped run's summary phase hit the cap too, and one scene failed.
		await saveReviewRun(db, {
			jobId: 'msg-1',
			userId,
			state: {
				...capped!,
				failures: [
					{ message: SUMMARIES_CAPPED_MESSAGE },
					{ message: CAP_NOT_APPLIED_MESSAGE },
					{ sceneId: first.id, sceneTitle: 'Scene 1', message: 'Scene one broke' }
				]
			}
		});

		await configure({ spendCapUsd: 10 });
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'msg-2' },
			{ provider: provider().provider }
		);
		expect(result.capped).toBeUndefined();
		expect(result.failures.map((f) => f.message)).toEqual(['Scene one broke']);
		const run = await loadReviewRun(db, 'msg-2');
		expect(run?.failures.map((f) => f.message)).toEqual(['Scene one broke']);
	});

	it('lists a cap it could not apply once when the same job runs again', async () => {
		const storyId = await seedStory(2);
		await configure({ spendCapUsd: 0.5 });
		// The first attempt stops after one scene, as a worker restart would.
		const controller = new AbortController();
		const first = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'np-1', signal: controller.signal },
			{ provider: cancelledAfterOneScene(controller).provider }
		);
		expect(first.failures.map((f) => f.message)).toEqual([CAP_NOT_APPLIED_MESSAGE]);
		const again = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'np-1' },
			{ provider: provider().provider }
		);
		expect(again.failures.map((f) => f.message)).toEqual([CAP_NOT_APPLIED_MESSAGE]);
	});

	it('spends one ceiling across the summary phase and the scene passes', async () => {
		const storyId = await seedStory(3);
		// No summaries at all, so the run must write them before it reviews.
		await db.update(scenes).set({ summaryMd: null }).where(eq(scenes.storyId, storyId));
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		const { provider: p } = provider();
		const result = await reviewStoryScenes(db, { userId, storyId }, { provider: p });

		// The summary phase spends the ceiling first, so no scene is reviewed.
		expect(result.reviewed).toBe(0);
		expect(result.capped).toBe(true);
	});
});

describe('spend settings normalisation (#549)', () => {
	it('keeps positive figures and drops anything else', async () => {
		await configure({ spendCapUsd: 3.5, spendWarnUsd: 0.75 });
		let view = await accountLlmView(db, userId);
		expect(view.spendCapUsd).toBe(3.5);
		expect(view.spendWarnUsd).toBe(0.75);

		await configure({ spendCapUsd: null, spendWarnUsd: null });
		view = await accountLlmView(db, userId);
		expect(view.spendCapUsd).toBeUndefined();
		expect(view.spendWarnUsd).toBeUndefined();
	});

	it('rejects a stored figure that is not a positive number', async () => {
		await db
			.update(users)
			.set({
				llmConfig: sql`${users.llmConfig} || '{"spendCapUsd": -2, "spendWarnUsd": "lots"}'::jsonb`
			})
			.where(eq(users.id, userId));
		const view = await accountLlmView(db, userId);

		expect(view.spendCapUsd).toBeUndefined();
		expect(view.spendWarnUsd).toBeUndefined();
	});
});

describe('spend cap on the standalone summaries job (#622)', () => {
	// Blank summaries, so every scene needs one and each costs a dollar.
	async function seedUnsummarised(sceneCount: number): Promise<string> {
		const storyId = await seedStory(sceneCount);
		await db.update(scenes).set({ summaryMd: null }).where(eq(scenes.storyId, storyId));
		return storyId;
	}

	it('stops between summaries once the cap is spent', async () => {
		const storyId = await seedUnsummarised(3);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		const { provider: p, seen } = provider();
		const result = await summariseStory(db, { userId, storyId }, { provider: p });

		expect(seen).toHaveLength(2);
		expect(result.scenes).toBe(2);
		expect(result.capped).toBe(true);
		expect(result.spentUsd).toBeCloseTo(2, 6);
		const rows = await db
			.select({ summaryMd: scenes.summaryMd })
			.from(scenes)
			.where(eq(scenes.storyId, storyId))
			.orderBy(asc(scenes.globalPosition));
		expect(rows[2].summaryMd).toBeNull();
	});

	it('stops before a summary that could take the job past the cap (#1331)', async () => {
		const storyId = await seedUnsummarised(3);
		// A summary's reply, at its 200-token limit, could add another $1.
		await saveModelPricing(db, userId, {
			[MODEL]: { prompt: PRICE_PER_TOKEN, completion: 0.005 }
		});
		await configure({ spendCapUsd: 1.5 });
		const { provider: p, seen } = provider();
		const result = await summariseStory(db, { userId, storyId }, { provider: p });

		// The second would fit under the old check ($1 spent), but not with
		// its own cost counted.
		expect(seen).toHaveLength(1);
		expect(result.scenes).toBe(1);
		expect(result.failed).toBe(0);
		expect(result.capped).toBe(true);
		expect(result.spentUsd).toBeCloseTo(1, 6);
	});

	it('runs to the end with no cap set', async () => {
		const storyId = await seedUnsummarised(3);
		await priceModel();
		const { provider: p } = provider();
		const result = await summariseStory(db, { userId, storyId }, { provider: p });

		expect(result.scenes).toBe(3);
		expect(result.capped).toBeUndefined();
		expect(result.capNotApplied).toBeUndefined();
	});

	it('says the cap could not be applied when the model has no price', async () => {
		const storyId = await seedUnsummarised(2);
		await configure({ spendCapUsd: 1.5 });
		const { provider: p } = provider();
		const result = await summariseStory(db, { userId, storyId }, { provider: p });

		expect(result.scenes).toBe(2);
		expect(result.capped).toBeUndefined();
		expect(result.capNotApplied).toBe(CAP_NOT_APPLIED_MESSAGE);
	});
});

const sent = (seen: ChatMessage[][]) => seen.map((m) => m.map((x) => x.content).join('\n'));
const reviewedTitles = (seen: ChatMessage[][]) =>
	sent(seen)
		.map((text) => /Review the scene "([^"]+)"/.exec(text)?.[1])
		.filter((title): title is string => Boolean(title));

describe('a retried job keeps what it already spent (#1117)', () => {
	it('a review retried under the same job id carries on against the same ceiling', async () => {
		const storyId = await seedStory(4);
		await priceModel();
		await configure({ spendCapUsd: 2.5 });
		// The first attempt reviews one scene ($1) and stops, as a worker that
		// died would.
		const controller = new AbortController();
		await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'retry-1', signal: controller.signal },
			{ provider: cancelledAfterOneScene(controller).provider }
		);

		const again = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'retry-1' },
			{ provider: again.provider }
		);
		// $1 carried, then two more scenes reach the $2.50 ceiling.
		expect(reviewedTitles(again.seen)).toEqual(['Scene 2', 'Scene 3']);
		expect(result.capped).toBe(true);
		expect(result.spentUsd).toBeCloseTo(3, 6);
	});

	it('a summaries job retried under the same id starts from its recorded spend', async () => {
		const storyId = await seedStory(3);
		await db.update(scenes).set({ summaryMd: null }).where(eq(scenes.storyId, storyId));
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		await pool.query(
			`insert into assistant_job_spend (job_id, user_id, spent_usd) values ('sum-1', $1, 1)`,
			[userId]
		);

		const { provider: p, seen } = provider();
		const result = await summariseStory(db, { userId, storyId, jobId: 'sum-1' }, { provider: p });
		expect(seen).toHaveLength(1);
		expect(result.capped).toBe(true);
		expect(result.spentUsd).toBeCloseTo(2, 6);
		const { rows } = await pool.query(
			`select spent_usd from assistant_job_spend where job_id = 'sum-1'`
		);
		expect(rows[0].spent_usd).toBeCloseTo(2, 6);
	});

	it('records nothing when no cap is set', async () => {
		const storyId = await seedStory(2);
		await db.update(scenes).set({ summaryMd: null }).where(eq(scenes.storyId, storyId));
		await priceModel();
		await summariseStory(
			db,
			{ userId, storyId, jobId: 'sum-2' },
			{ provider: provider().provider }
		);
		expect(await countRows('assistant_job_spend')).toBe(0);
	});
});

describe('a cap reached on the last scene (#1103)', () => {
	it('marks the run capped, and running it again does only the cross-scene pass', async () => {
		const storyId = await seedStory(3);
		await priceModel();
		await configure({ spendCapUsd: 3 });
		const full: ReviewCategory[] = ['mechanics', 'prose', 'lore'];
		const first = await reviewStoryScenes(
			db,
			{ userId, storyId, categories: full, jobId: 'last-1' },
			{ provider: provider().provider }
		);
		expect(first.reviewed).toBe(3);
		expect(first.capped).toBe(true);

		await configure({ spendCapUsd: 10 });
		const next = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, categories: full, jobId: 'last-2' },
			{ provider: next.provider }
		);
		expect(reviewedTitles(next.seen)).toEqual([]);
		expect(next.seen.length).toBeGreaterThan(0);
		expect(result.capped).toBeUndefined();
		expect(result.reviewed).toBe(3);
	});

	it('is not capped when nothing is left to do', async () => {
		const storyId = await seedStory(2);
		await priceModel();
		await configure({ spendCapUsd: 2 });
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, categories: ['prose'], jobId: 'last-3' },
			{ provider: provider().provider }
		);
		expect(result.reviewed).toBe(2);
		expect(result.capped).toBeUndefined();
	});
});

describe('continuing a capped review (#1093)', () => {
	it('reviews a scene again when it was edited after its pass', async () => {
		const storyId = await seedStory(3);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		await reviewStoryScenes(db, { userId, storyId, jobId: 'edit-1' }, provider());
		const [first] = await db
			.select({ id: scenes.id })
			.from(scenes)
			.where(eq(scenes.storyId, storyId))
			.orderBy(asc(scenes.globalPosition))
			.limit(1);
		await db.update(scenes).set({ bodyMd: 'Rewritten.' }).where(eq(scenes.id, first.id));

		await configure({ spendCapUsd: 10 });
		const next = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'edit-2' },
			{ provider: next.provider }
		);
		expect(reviewedTitles(next.seen)).toEqual(['Scene 1', 'Scene 3']);
		expect(result.reviewed).toBe(3);
	});

	it('tries a scene whose pass failed again', async () => {
		const storyId = await seedStory(4);
		await priceModel();
		await configure({ spendCapUsd: 1.5 });
		const first = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'fail-1' },
			{ provider: provider('Scene 1').provider }
		);
		expect(first.failed).toBe(1);
		expect(first.capped).toBe(true);

		await configure({ spendCapUsd: 10 });
		const next = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'fail-2' },
			{ provider: next.provider }
		);
		expect(reviewedTitles(next.seen)).toEqual(['Scene 1', 'Scene 4']);
		expect(result.reviewed).toBe(4);
		expect(result.failed).toBe(0);
		expect(result.failures).toEqual([]);
	});
});

describe('a continuity continuation (#1106)', () => {
	it('counts only its own notes, not the capped run it continues', async () => {
		const storyId = await seedStory(3);
		await saveReviewRun(db, {
			jobId: 'cont-1',
			userId,
			state: {
				...emptyReviewRun(),
				phase: 'done',
				scope: `continuity:${storyId}`,
				total: 3,
				notes: 5,
				capped: true
			}
		});
		const result = await reviewStoryContinuity(
			db,
			{ userId, storyId, jobId: 'cont-2' },
			{ provider: provider().provider }
		);
		expect(result.notes).toBe(0);
		expect((await loadReviewRun(db, 'cont-2'))?.notes).toBe(0);
	});
});

describe('adopting a capped run fails loudly (#1113)', () => {
	it('fails the attempt rather than reviewing every scene again', async () => {
		const storyId = await seedStory(3);
		const [first] = await db
			.select({ id: scenes.id })
			.from(scenes)
			.where(eq(scenes.storyId, storyId))
			.orderBy(asc(scenes.globalPosition))
			.limit(1);
		// A stored review time Postgres cannot read makes carrying the run forward throw.
		await saveReviewRun(db, {
			jobId: 'capped',
			userId,
			state: {
				...emptyReviewRun(),
				phase: 'done',
				scope: reviewScopeKey({ storyId }),
				total: 3,
				completed: [first.id],
				reviewed: 1,
				reviewedAt: { [first.id]: 'not a time' },
				capped: true
			}
		});
		const p = provider();
		await expect(
			reviewStoryScenes(db, { userId, storyId, jobId: 'continued' }, { provider: p.provider })
		).rejects.toBeInstanceOf(ReviewRunLoadError);
		expect(p.seen).toHaveLength(0);
	});
});

describe('a stopped summaries job (#1045)', () => {
	it('stops between summaries and says it was stopped', async () => {
		const storyId = await seedStory(3);
		await db.update(scenes).set({ summaryMd: null }).where(eq(scenes.storyId, storyId));
		const controller = new AbortController();
		const stub = provider();
		const respond = stub.provider.respond.bind(stub.provider);
		stub.provider.respond = async (...args) => {
			const reply = await respond(...args);
			controller.abort();
			return reply;
		};
		const result = await summariseStory(
			db,
			{ userId, storyId, signal: controller.signal },
			{ provider: stub.provider }
		);
		expect(stub.seen).toHaveLength(1);
		expect(result.aborted).toBe(true);
	});
});
