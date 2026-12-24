import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	assistantUsage,
	reviewSuggestions,
	scenes,
	stories,
	universes,
	users
} from '../../src/lib/server/db/schema';
import { and, eq } from 'drizzle-orm';
import { EgressTimeoutError } from '../../src/lib/server/llm/egress';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

process.env.APP_SECRET = process.env.APP_SECRET || 'llm-gateway-test-secret';

import type { GatewayDeps, GatewayRequest } from '../../src/lib/server/llm/gateway';
import type {
	ChatMessage,
	Provider,
	ProviderToolCall,
	HttpRequest,
	StreamEvent
} from '../../src/lib/server/llm/providers/types';
import { saveModelContext, saveModelPricing, saveAccountLlmConfig } from './llm-seed';

const { resolveLlmConfig } = await import('../../src/lib/server/llm/config');
const { WEB_SEARCH_FEE_USD } = await import('../../src/lib/assistant-cost');
const { listSuggestions, decideSuggestion } = await import('../../src/lib/server/review');
const { complete, completeDetailed, stream, AssistantDisabledError, webSearchAllowed } =
	await import('../../src/lib/server/llm/gateway');
const { anthropicProvider } = await import('../../src/lib/server/llm/providers/anthropic');
const { SpendMeter, SpendCapError, spentFields } = await import('../../src/lib/server/llm/spend');

let pool: pg.Pool;
let db: Database;
let userId: string;
let universeId: string;

// A provider scripted with a queue of turns, so the agent loop can be driven:
// each call shifts the next { content, toolCalls } off the queue.
function scriptedProvider(turns: { content: string; toolCalls?: ProviderToolCall[] }[]): {
	provider: Provider;
	count: () => number;
	seen: ChatMessage[][];
	offered: string[][];
} {
	let calls = 0;
	const seen: ChatMessage[][] = [];
	const offered: string[][] = [];
	const provider: Provider = {
		async *chatStream() {
			yield { type: 'done' };
		},
		async respond(req) {
			calls += 1;
			seen.push(req.messages);
			offered.push((req.tools ?? []).map((tool) => tool.name));
			const turn = turns.shift() ?? { content: '' };
			return { content: turn.content, toolCalls: turn.toolCalls ?? [] };
		},
		async listModels() {
			return [];
		}
	};
	return { provider, count: () => calls, seen, offered };
}

// A provider that records the request and emits canned events, so the gateway's
// resolve -> pick model -> stream path is exercised without a network.
let captured: {
	model: string;
	messages: ChatMessage[];
	maxTokens?: number;
	tuning?: { thinking?: boolean; effort?: string };
	extraParams?: Record<string, unknown>;
	webSearch?: boolean;
} | null = null;
const stubProvider: Provider = {
	async *chatStream(req) {
		captured = {
			model: req.model,
			messages: req.messages,
			maxTokens: req.maxTokens,
			tuning: req.tuning,
			extraParams: req.extraParams,
			webSearch: req.webSearch
		};
		yield { type: 'token', text: `[${req.model}]` };
		yield { type: 'done' };
	},
	async respond(req) {
		captured = {
			model: req.model,
			messages: req.messages,
			maxTokens: req.maxTokens,
			tuning: req.tuning,
			extraParams: req.extraParams,
			webSearch: req.webSearch
		};
		return { content: `done:${req.model}`, toolCalls: [] };
	},
	async listModels() {
		return [];
	}
};
const noHttp: HttpRequest = async () => {
	throw new Error('the injected provider should not call the transport');
};
const stubDeps: GatewayDeps = { provider: stubProvider, http: noHttp };

async function drain(events: AsyncIterable<StreamEvent>) {
	const out: StreamEvent[] = [];
	for await (const event of events) out.push(event);
	return out;
}

async function configure(
	enabled: boolean,
	persona: 'balanced' | 'concise' = 'balanced',
	name = ''
) {
	await saveAccountLlmConfig(db, userId, {
		enabled,
		assistantName: name,
		persona,
		endpoint: 'https://api.example.com/v1',
		apiKey: 'sk',
		models: { chat: 'chat-model' },
		toolCallBudget: 8
	});
}

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	captured = null;
	await pool.query(
		'truncate table review_suggestions, review_comments, review_threads, revisions, scenes, chapters, stories, app_settings, universes, users cascade'
	);
	const [user] = await db
		.insert(users)
		.values({ email: 'w@example.com', displayName: 'Wren', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	userId = user.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: userId, name: 'U' })
		.returning({ id: universes.id });
	universeId = universe.id;
});

// A story with one scene, owned by the test user, for the tool tests.
async function seedStoryScene(body: string): Promise<{ storyId: string; sceneId: string }> {
	const [story] = await db
		.insert(stories)
		.values({ universeId, ownerId: userId, title: 'S' })
		.returning({ id: stories.id });
	const [scene] = await db
		.insert(scenes)
		.values({ storyId: story.id, globalPosition: 1, title: 'Scene 1', bodyMd: body })
		.returning({ id: scenes.id });
	return { storyId: story.id, sceneId: scene.id };
}

afterAll(async () => {
	await pool.end();
});

describe('gateway gating', () => {
	it('streams provider tokens when the account is enabled', async () => {
		await configure(true);
		const events = await drain(stream(db, { userId, role: 'chat', messages: [] }, stubDeps));
		expect(events).toEqual([{ type: 'token', text: '[chat-model]' }, { type: 'done' }]);
	});

	it('passes the saved per-role tuning to the provider, and none when unset', async () => {
		await configure(true);
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: '',
			models: { chat: 'chat-model', reviewer: 'review-model' },
			tuning: { reviewer: { thinking: true, effort: 'xhigh' } },
			toolCallBudget: 8
		});
		await complete(db, { userId, role: 'reviewer', messages: [] }, stubDeps);
		expect(captured?.tuning).toEqual({ thinking: true, effort: 'xhigh' });
		await complete(db, { userId, role: 'chat', messages: [] }, stubDeps);
		expect(captured?.tuning).toBeUndefined();
	});

	it('sends each role its default effort on Claude', async () => {
		const base = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			endpoint: 'https://api.anthropic.com',
			apiKey: 'sk',
			provider: 'anthropic' as const,
			models: {
				chat: 'claude-sonnet-5-5',
				reviewer: 'claude-opus-5-5',
				continuation: 'claude-haiku-4-5'
			},
			toolCallBudget: 8
		};
		await saveAccountLlmConfig(db, userId, { ...base, tuning: { chat: { effort: 'xhigh' } } });
		await complete(db, { userId, role: 'reviewer', messages: [] }, stubDeps);
		expect(captured?.tuning).toEqual({ effort: 'high' });
		// The role's own effort wins.
		await complete(db, { userId, role: 'chat', messages: [] }, stubDeps);
		expect(captured?.tuning).toEqual({ effort: 'xhigh' });
		// A model that rejects effort gets none.
		await complete(db, { userId, role: 'continuation', messages: [] }, stubDeps);
		expect(captured?.tuning).toBeUndefined();
	});

	it('keeps the stored tuning when a save omits it, and clears it on {}', async () => {
		await configure(true);
		const base = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			endpoint: 'https://api.example.com/v1',
			apiKey: '',
			models: { chat: 'chat-model' },
			toolCallBudget: 8
		};
		await saveAccountLlmConfig(db, userId, {
			...base,
			tuning: { chat: { effort: 'low' } }
		});
		// A save without the field (another form's partial save) keeps it.
		await saveAccountLlmConfig(db, userId, base);
		await complete(db, { userId, role: 'chat', messages: [] }, stubDeps);
		expect(captured?.tuning).toEqual({ effort: 'low' });
		// An explicit empty map clears it.
		await saveAccountLlmConfig(db, userId, { ...base, provider: 'custom', tuning: {} });
		await complete(db, { userId, role: 'chat', messages: [] }, stubDeps);
		expect(captured?.tuning).toBeUndefined();
	});

	it('sends the extra parameters for the role, account ones under its own', async () => {
		await configure(true);
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: '',
			models: { chat: 'chat-model' },
			extraParams: { top_p: 0.9 },
			tuning: { reviewer: { extraParams: { top_p: 0.4, min_p: 0.05 } } },
			toolCallBudget: 8
		});
		await complete(db, { userId, role: 'chat', messages: [] }, stubDeps);
		expect(captured?.extraParams).toEqual({ top_p: 0.9 });
		await complete(db, { userId, role: 'reviewer', messages: [] }, stubDeps);
		expect(captured?.extraParams).toEqual({ top_p: 0.4, min_p: 0.05 });
	});

	it('leaves reply limits and counts in the extra parameters of an unbounded request', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: '',
			models: { chat: 'chat-model' },
			extraParams: { max_completion_tokens: 900, n: 2 },
			toolCallBudget: 8
		});
		for (const role of ['chat', 'reviewer'] as const) {
			await complete(db, { userId, role, messages: [] }, stubDeps);
			expect(captured?.extraParams).toEqual({ max_completion_tokens: 900, n: 2 });
		}
		// Only a request that knows what its reply needs has them taken out.
		await complete(
			db,
			{ userId, role: 'chat', messages: [], maxTokens: 500, boundedReply: true },
			stubDeps
		);
		expect(captured?.extraParams).toBeUndefined();
		// Nor a run held to a spend cap, which is checked at the reply limit (#1331).
		await complete(
			db,
			{ userId, role: 'chat', messages: [], meter: new SpendMeter({ capUsd: 5 }) },
			stubDeps
		);
		expect(captured?.extraParams).toBeUndefined();
		await complete(db, { userId, role: 'chat', messages: [], meter: new SpendMeter({}) }, stubDeps);
		expect(captured?.extraParams).toEqual({ max_completion_tokens: 900, n: 2 });
	});

	it('offers the provider web search only on an established universe, when opted in', async () => {
		const anthropic = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			provider: 'anthropic' as const,
			endpoint: 'https://api.anthropic.com',
			apiKey: 'sk-ant',
			models: { chat: 'claude-opus-5' },
			toolCallBudget: 8
		};
		const [ordinary] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Mine' })
			.returning({ id: universes.id });
		const [established] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Faerun', establishedSetting: true })
			.returning({ id: universes.id });

		// Opted in: the established universe gets it, the writer's own does not.
		await saveAccountLlmConfig(db, userId, { ...anthropic, webSearch: true });
		await complete(
			db,
			{ userId, universeId: established.id, role: 'chat', messages: [] },
			stubDeps
		);
		expect(captured?.webSearch).toBe(true);
		await complete(db, { userId, universeId: ordinary.id, role: 'chat', messages: [] }, stubDeps);
		expect(captured?.webSearch).toBe(false);
		// No universe at all means nothing to check canon against.
		await complete(db, { userId, role: 'chat', messages: [] }, stubDeps);
		expect(captured?.webSearch).toBe(false);

		// Opted out: never, not even there.
		await saveAccountLlmConfig(db, userId, { ...anthropic, webSearch: false });
		await complete(
			db,
			{ userId, universeId: established.id, role: 'chat', messages: [] },
			stubDeps
		);
		expect(captured?.webSearch).toBe(false);
	});

	// #2274: a review pass with fact queries may search in any universe; the
	// opt-in, provider and role checks stand.
	it('offers web search to a fact-queries review pass in any universe', async () => {
		const anthropic = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			provider: 'anthropic' as const,
			endpoint: 'https://api.anthropic.com',
			apiKey: 'sk-ant',
			models: { chat: 'claude-opus-5', reviewer: 'claude-opus-5' },
			webSearch: true,
			toolCallBudget: 8
		};
		await saveAccountLlmConfig(db, userId, anthropic);
		// universeId is the one seeded per test, which is not established.
		const [ownWorld] = await db
			.insert(stories)
			.values({ universeId, ownerId: userId, title: 'T' })
			.returning({ id: stories.id });
		const ask = (over: Partial<GatewayRequest>) =>
			complete(
				db,
				{ userId, storyId: ownWorld.id, messages: [], role: 'reviewer', ...over },
				stubDeps
			);

		await ask({ factQueries: true });
		expect(captured?.webSearch).toBe(true);
		await ask({});
		expect(captured?.webSearch).toBe(false);
		// Only the reviewer role takes the exception.
		await ask({ role: 'chat', factQueries: true });
		expect(captured?.webSearch).toBe(false);
		// Still only on a story the writer owns.
		const [stranger] = await db
			.insert(users)
			.values({ email: 'q@example.com', displayName: 'Q', passwordHash: 'x', role: 'user' })
			.returning({ id: users.id });
		const { config } = await resolveLlmConfig(db, userId);
		expect(
			await webSearchAllowed(db, config, {
				userId: stranger.id,
				storyId: ownWorld.id,
				role: 'reviewer',
				factQueries: true
			})
		).toBe(false);
		expect(
			await webSearchAllowed(db, config, {
				userId,
				storyId: ownWorld.id,
				role: 'reviewer',
				factQueries: true
			})
		).toBe(true);
		// Opted out: never.
		await saveAccountLlmConfig(db, userId, { ...anthropic, webSearch: false });
		await ask({ factQueries: true });
		expect(captured?.webSearch).toBe(false);
	});

	it('offers web search through a story, the way every real surface asks', async () => {
		// The surfaces pass storyId and no universeId, so this is the branch that
		// actually ships; the universeId one above is the Plan surface's.
		const anthropic = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			provider: 'anthropic' as const,
			endpoint: 'https://api.anthropic.com',
			apiKey: 'sk-ant',
			models: { chat: 'claude-opus-5' },
			webSearch: true,
			toolCallBudget: 8
		};
		await saveAccountLlmConfig(db, userId, anthropic);
		const [established] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Faerun', establishedSetting: true })
			.returning({ id: universes.id });
		const [inCanon] = await db
			.insert(stories)
			.values({ universeId: established.id, ownerId: userId, title: 'S' })
			.returning({ id: stories.id });
		// universeId is the one seeded per test, which is not established.
		const [ownWorld] = await db
			.insert(stories)
			.values({ universeId, ownerId: userId, title: 'T' })
			.returning({ id: stories.id });

		await complete(db, { userId, storyId: inCanon.id, role: 'chat', messages: [] }, stubDeps);
		expect(captured?.webSearch).toBe(true);
		await complete(db, { userId, storyId: ownWorld.id, role: 'chat', messages: [] }, stubDeps);
		expect(captured?.webSearch).toBe(false);
	});

	it('keeps web search off the roles that must not wait for one', async () => {
		const [established] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Faerun', establishedSetting: true })
			.returning({ id: universes.id });
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			provider: 'anthropic',
			endpoint: 'https://api.anthropic.com',
			apiKey: 'sk-ant',
			models: { chat: 'claude-opus-5' },
			webSearch: true,
			toolCallBudget: 8
		});
		// Ghost text is racing a keystroke, drafting is not fact-checking, and
		// background work runs over every scene: a search on any of those is a
		// delay and a bill nobody asked for.
		for (const role of ['continuation', 'coauthor', 'utility'] as const) {
			await complete(db, { userId, universeId: established.id, role, messages: [] }, stubDeps);
			expect(captured?.webSearch).toBe(false);
		}
		// The two that may: the writer asked and is waiting for the answer.
		for (const role of ['reviewer', 'chat'] as const) {
			await complete(db, { userId, universeId: established.id, role, messages: [] }, stubDeps);
			expect(captured?.webSearch).toBe(true);
		}
	});

	it('counts the web search results before a capped send', async () => {
		const [established] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Faerun', establishedSetting: true })
			.returning({ id: universes.id });
		const [inCanon] = await db
			.insert(stories)
			.values({ universeId: established.id, ownerId: userId, title: 'S' })
			.returning({ id: stories.id });
		const config = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			provider: 'anthropic' as const,
			endpoint: 'https://api.anthropic.com',
			apiKey: 'sk-ant',
			models: { reviewer: 'claude-opus-5' },
			toolCallBudget: 8
		};
		let calls = 0;
		// Five searches whose results bill 60k input tokens: $0.60 at this price.
		const searching: Provider = {
			...stubProvider,
			async respond() {
				calls += 1;
				return {
					content: 'checked',
					toolCalls: [],
					usage: { promptTokens: 60_000, completionTokens: 0, webSearchRequests: 5 }
				};
			}
		};
		const run = () => {
			const meter = new SpendMeter({
				pricing: { 'claude-opus-5': { prompt: 0.00001, completion: 0 } },
				provider: 'anthropic',
				capUsd: 0.5
			});
			const done = completeDetailed(
				db,
				{
					userId,
					storyId: inCanon.id,
					role: 'reviewer',
					messages: [{ role: 'user', content: 'Check this scene.' }],
					maxTokens: 100,
					meter
				},
				{ provider: searching, http: noHttp }
			);
			return { meter, done };
		};

		await saveAccountLlmConfig(db, userId, { ...config, webSearch: true });
		const capped = run();
		await expect(capped.done).rejects.toThrow(SpendCapError);
		expect(calls).toBe(0);
		expect(capped.meter.spentUsd).toBeLessThanOrEqual(0.5);

		// Without search the same request fits, so only the allowance held it.
		await saveAccountLlmConfig(db, userId, { ...config, webSearch: false });
		await run().done;
		expect(calls).toBe(1);
	});

	it('charges the web search fee to the spend meter and pins it on the usage row', async () => {
		const [established] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Faerun', establishedSetting: true })
			.returning({ id: universes.id });
		const [inCanon] = await db
			.insert(stories)
			.values({ universeId: established.id, ownerId: userId, title: 'S' })
			.returning({ id: stories.id });
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			provider: 'anthropic',
			endpoint: 'https://api.anthropic.com',
			apiKey: 'sk-ant',
			models: { reviewer: 'claude-opus-5' },
			toolCallBudget: 8,
			webSearch: true
		});
		// A fee other than the default, so a meter or row that fell back to
		// WEB_SEARCH_FEE_USD would not match.
		const price = { prompt: 0.00001, completion: 0, webSearch: 0.025 };
		await saveModelPricing(db, userId, { 'claude-opus-5': price });
		let offered: boolean | undefined;
		const searching: Provider = {
			...stubProvider,
			async respond(req) {
				offered = req.webSearch;
				return {
					content: 'checked',
					toolCalls: [],
					usage: { promptTokens: 1000, completionTokens: 0, webSearchRequests: 3 }
				};
			}
		};
		// Built with the default fee: the gateway meters at the saved price it
		// stores on the row, not at the meter's own snapshot.
		const meter = new SpendMeter({
			pricing: { 'claude-opus-5': { prompt: price.prompt, completion: 0 } },
			provider: 'anthropic',
			capUsd: 100
		});
		await completeDetailed(
			db,
			{
				userId,
				storyId: inCanon.id,
				role: 'reviewer',
				messages: [{ role: 'user', content: 'Check this scene.' }],
				maxTokens: 100,
				meter
			},
			{ provider: searching, http: noHttp }
		);
		expect(offered).toBe(true);
		const expected = 1000 * price.prompt + 3 * price.webSearch;
		expect(price.webSearch).not.toBe(WEB_SEARCH_FEE_USD);
		expect(meter.spentUsd).toBeCloseTo(expected, 10);
		const [row] = await db.select().from(assistantUsage).where(eq(assistantUsage.userId, userId));
		expect(row.webSearchRequests).toBe(3);
		expect(row.price).toEqual(price);
	});

	it('logs the search allowance at the reply limit each round was sent at', async () => {
		const [established] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Faerun', establishedSetting: true })
			.returning({ id: universes.id });
		const [inCanon] = await db
			.insert(stories)
			.values({ universeId: established.id, ownerId: userId, title: 'S' })
			.returning({ id: stories.id });
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			provider: 'anthropic',
			endpoint: 'https://api.anthropic.com',
			apiKey: 'sk-ant',
			models: { reviewer: 'claude-opus-5' },
			toolCallBudget: 8,
			webSearch: true
		});
		const sent: number[] = [];
		// The first round is cut off, so the second goes out with more room.
		const searching: Provider = {
			...stubProvider,
			async respond(req) {
				sent.push(req.maxTokens ?? 0);
				return {
					content: sent.length === 1 ? 'Half a' : 'checked',
					toolCalls: [],
					finishReason: sent.length === 1 ? 'length' : 'stop',
					usage: { promptTokens: 1000, completionTokens: 0, webSearchRequests: 1 }
				};
			}
		};
		const logged: Record<string, unknown>[] = [];
		const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
			if (typeof line === 'string' && line.startsWith('{')) logged.push(JSON.parse(line));
		});
		try {
			await completeDetailed(
				db,
				{
					userId,
					storyId: inCanon.id,
					role: 'reviewer',
					enableTools: true,
					messages: [{ role: 'user', content: 'Check this scene.' }]
				},
				{ provider: searching, http: noHttp }
			);
		} finally {
			spy.mockRestore();
		}
		expect(sent).toHaveLength(2);
		expect(sent[1]).toBeGreaterThan(sent[0]);
		const allowances = logged
			.filter((line) => line.event === 'assistant.usage.search')
			.map((line) => line.allowance as number);
		expect(allowances).toHaveLength(2);
		// The allowance grows with the reply limit, by the nine later rounds' worth.
		expect(allowances[1] - allowances[0]).toBe(9 * (sent[1] - sent[0]));
	});

	it('meters each request at the price stored on its usage row when prices change mid-run', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			provider: 'custom',
			endpoint: 'https://llm.example',
			apiKey: 'sk',
			models: { reviewer: 'priced-model' },
			toolCallBudget: 8
		});
		const before = { prompt: 0.001, completion: 0 };
		const after = { prompt: 0.003, completion: 0 };
		await saveModelPricing(db, userId, { 'priced-model': before });
		const provider: Provider = {
			...stubProvider,
			async respond() {
				return {
					content: 'ok',
					toolCalls: [],
					usage: { promptTokens: 100, completionTokens: 0 }
				};
			}
		};
		// The run's meter is built once, from the prices at the start.
		const meter = new SpendMeter({ pricing: { 'priced-model': before }, capUsd: 1 });
		const send = () =>
			completeDetailed(
				db,
				{
					userId,
					role: 'reviewer',
					messages: [{ role: 'user', content: 'Check this scene.' }],
					maxTokens: 10,
					meter
				},
				{ provider, http: noHttp }
			);
		await send();
		await saveModelPricing(db, userId, { 'priced-model': after });
		await send();
		const rows = await db.select().from(assistantUsage).where(eq(assistantUsage.userId, userId));
		expect(rows.map((r) => r.price)).toEqual(expect.arrayContaining([before, after]));
		expect(meter.spentUsd).toBeCloseTo(100 * before.prompt + 100 * after.prompt, 10);
	});

	it('counts every round of the search loop over the prompt before a capped send', async () => {
		const [established] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Eberron', establishedSetting: true })
			.returning({ id: universes.id });
		const [inCanon] = await db
			.insert(stories)
			.values({ universeId: established.id, ownerId: userId, title: 'S' })
			.returning({ id: stories.id });
		const config = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			provider: 'anthropic' as const,
			endpoint: 'https://api.anthropic.com',
			apiKey: 'sk-ant',
			models: { reviewer: 'claude-opus-5' },
			toolCallBudget: 8,
			webSearch: true
		};
		await saveAccountLlmConfig(db, userId, config);
		let calls = 0;
		const searching: Provider = {
			...stubProvider,
			async respond() {
				calls += 1;
				return {
					content: 'checked',
					toolCalls: [],
					usage: { promptTokens: 1, completionTokens: 0 }
				};
			}
		};
		// A scene of about 40k tokens, with the reviewer's 16k reply limit. Read
		// once with every search's results, it fits under $1; every round of the
		// search loop, with all five searches in every round after the first,
		// comes to about 1M tokens of input. Each round resends the cached
		// prefix and a missed lookup writes it again, so all of it is priced at
		// the cache-write rate: about $12.48, over $12 and under $13.
		const scene = 'x'.repeat(120_000);
		const meterFor = (capUsd: number) =>
			new SpendMeter({
				pricing: { 'claude-opus-5': { prompt: 0.00001, completion: 0 } },
				provider: 'anthropic',
				capUsd
			});
		const run = (meter: InstanceType<typeof SpendMeter>) =>
			completeDetailed(
				db,
				{
					userId,
					storyId: inCanon.id,
					role: 'reviewer',
					messages: [{ role: 'user', content: scene }],
					maxTokens: 100,
					meter
				},
				{ provider: searching, http: noHttp }
			);
		const held = meterFor(12);
		await expect(run(held)).rejects.toThrow(SpendCapError);
		expect(calls).toBe(0);
		// The request alone could cost more than the whole cap, so a rerun would
		// stop at it again.
		expect(spentFields(held)).toEqual({ spentUsd: 0, overCap: true });
		await run(meterFor(13));
		expect(calls).toBe(1);
	});

	it('counts the provider blocks a resumed request resends before a capped send', async () => {
		await configure(true);
		// A paused turn's blocks (earlier search results) go back verbatim and bill
		// as input: 600k characters is about $2 at this price, past the $1 cap.
		const raw = [{ type: 'web_search_tool_result', content: 'x'.repeat(600_000) }];
		let calls = 0;
		const pausing: Provider = {
			...stubProvider,
			async respond(req) {
				calls += 1;
				const resent = req.messages.some((m) => m.raw !== undefined);
				return {
					content: '',
					toolCalls: [],
					finishReason: resent ? 'stop' : 'paused',
					raw: resent ? undefined : raw,
					usage: { promptTokens: resent ? 200_000 : 100, completionTokens: 0 }
				};
			}
		};
		const meter = new SpendMeter({
			pricing: { 'chat-model': { prompt: 0.00001, completion: 0 } },
			capUsd: 1
		});
		const done = completeDetailed(
			db,
			{
				userId,
				role: 'chat',
				messages: [{ role: 'user', content: 'Look this up.' }],
				maxTokens: 100,
				meter
			},
			{ provider: pausing, http: noHttp }
		);
		await expect(done).rejects.toThrow(SpendCapError);
		expect(calls).toBe(1);
		expect(meter.spentUsd).toBeLessThanOrEqual(1);
	});

	it('never offers web search on an OpenAI-compatible endpoint', async () => {
		const [established] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Faerun', establishedSetting: true })
			.returning({ id: universes.id });
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'chat-model' },
			webSearch: true,
			toolCallBudget: 8
		});
		await complete(
			db,
			{ userId, universeId: established.id, role: 'chat', messages: [] },
			stubDeps
		);
		expect(captured?.webSearch).toBe(false);
	});

	it('sends no extra parameters when none are configured', async () => {
		await configure(true);
		await complete(db, { userId, role: 'chat', messages: [] }, stubDeps);
		expect(captured?.extraParams).toBeUndefined();
	});

	it("lets a role's reply length override what the surface asked for", async () => {
		await configure(true);
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: '',
			models: { chat: 'chat-model' },
			tuning: { chat: { maxTokens: 300 } },
			toolCallBudget: 8
		});
		await complete(db, { userId, role: 'chat', maxTokens: 2048, messages: [] }, stubDeps);
		expect(captured?.maxTokens).toBe(300);
		// A role with none set keeps the surface's figure, and its default
		// otherwise.
		await complete(db, { userId, role: 'reviewer', maxTokens: 900, messages: [] }, stubDeps);
		expect(captured?.maxTokens).toBe(900);
		await complete(db, { userId, role: 'reviewer', messages: [] }, stubDeps);
		expect(captured?.maxTokens).toBe(4096);
	});

	it('gives a role that may think a longer default reply', async () => {
		const base = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			endpoint: 'https://api.example.com/v1',
			apiKey: '',
			models: { chat: 'chat-model' },
			toolCallBudget: 8
		};
		await saveAccountLlmConfig(db, userId, {
			...base,
			tuning: { reviewer: { thinking: true } }
		});
		await complete(db, { userId, role: 'reviewer', messages: [] }, stubDeps);
		expect(captured?.maxTokens).toBe(16_384);
		// A known window holds the room to a quarter of it, so a small local
		// model keeps space for the prompt and its tools.
		await saveModelContext(db, userId, { 'chat-model': 32_768 });
		await complete(db, { userId, role: 'reviewer', messages: [] }, stubDeps);
		expect(captured?.maxTokens).toBe(8192);
		await saveModelContext(db, userId, {});
		// Claude thinks on its own, so the provider alone is enough.
		await saveAccountLlmConfig(db, userId, { ...base, provider: 'anthropic', tuning: {} });
		await complete(db, { userId, role: 'reviewer', messages: [] }, stubDeps);
		expect(captured?.maxTokens).toBe(16_384);
		// Thinking counts toward the cap, so a surface's small figure is raised to
		// the thinking default too.
		await complete(db, { userId, role: 'reviewer', maxTokens: 900, messages: [] }, stubDeps);
		expect(captured?.maxTokens).toBe(16_384);
		// Without thinking, the surface's figure stands.
		await saveAccountLlmConfig(db, userId, { ...base, provider: 'custom', tuning: {} });
		await complete(db, { userId, role: 'reviewer', maxTokens: 900, messages: [] }, stubDeps);
		expect(captured?.maxTokens).toBe(900);
	});

	it('reports a plain reply cut off at the cap', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: '',
			models: { chat: 'chat-model' },
			toolCallBudget: 8
		});
		const cut: Provider = {
			...stubProvider,
			async respond() {
				return { content: 'Half a', toolCalls: [], finishReason: 'length' };
			}
		};
		const result = await completeDetailed(
			db,
			{ userId, role: 'utility', enableTools: false, messages: [] },
			{ ...stubDeps, provider: cut }
		);
		expect(result.cutOff).toBe(true);
		const whole = await completeDetailed(
			db,
			{ userId, role: 'utility', enableTools: false, messages: [] },
			stubDeps
		);
		expect(whole.cutOff).toBe(false);
	});

	it('falls back to the chat model when a role has none set', async () => {
		await configure(true);
		await drain(stream(db, { userId, role: 'continuation', messages: [] }, stubDeps));
		expect(captured?.model).toBe('chat-model');
	});

	it('complete returns the buffered text', async () => {
		await configure(true);
		expect(await complete(db, { userId, role: 'chat', messages: [] }, stubDeps)).toBe(
			'done:chat-model'
		);
	});

	it('prepends a persona system message carrying the name and tone', async () => {
		await configure(true, 'concise', 'Muse');
		await drain(
			stream(db, { userId, role: 'chat', messages: [{ role: 'user', content: 'hi' }] }, stubDeps)
		);
		expect(captured?.messages[0].role).toBe('system');
		expect(captured?.messages[0].content).toContain('Muse');
		expect(captured?.messages[0].content).toContain('concise');
		// The caller's turns follow the persona message.
		expect(captured?.messages[1]).toEqual({ role: 'user', content: 'hi' });
	});

	it('refuses to stream when the account master is off', async () => {
		await configure(false);
		await expect(
			drain(stream(db, { userId, role: 'chat', messages: [] }, stubDeps))
		).rejects.toBeInstanceOf(AssistantDisabledError);
		expect(captured).toBeNull();
	});

	it('refuses when the Assistant is unconfigured', async () => {
		await expect(
			complete(db, { userId, role: 'chat', messages: [] }, stubDeps)
		).rejects.toBeInstanceOf(AssistantDisabledError);
	});
});

describe('gateway over the real egress guard', () => {
	it('a private endpoint under the default policy yields an egress error event', async () => {
		// Enabled, but pointed at loopback with no egress policy row, so the
		// default block-private applies. The real OpenAI adapter over the real
		// egress transport turns the denial into a clean error event. The
		// profile goes in directly: a save would refuse that base URL already.
		await pool.query(
			`with made as (insert into connection_profiles (type, user_id, name, provider, endpoint)
			 values ('assistant', $1, 'Local', 'custom', 'http://127.0.0.1:9/v1') returning id)
			 update users set assistant_profile_id = (select id from made) where id = $1`,
			[userId]
		);
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			models: { chat: 'm' },
			toolCallBudget: 8
		});
		const events = await drain(stream(db, { userId, role: 'chat', messages: [] }));
		expect(events).toHaveLength(1);
		expect(events[0].type).toBe('error');
		expect(events[0]).toHaveProperty('message');
		expect((events[0] as { message: string }).message.toLowerCase()).toMatch(
			/not allowed to connect to 127\.0\.0\.1/
		);
	});
});

describe('gateway tool loop', () => {
	const noHttp: HttpRequest = async () => {
		throw new Error('the injected provider should not call the transport');
	};

	it('runs a read tool, feeds the result back, and returns the final answer', async () => {
		await configure(true);
		const { storyId, sceneId } = await seedStoryScene('The bell tolled over the harbour.');
		const script = scriptedProvider([
			{
				content: '',
				toolCalls: [{ id: 'c1', name: 'get_scene', arguments: JSON.stringify({ sceneId }) }]
			},
			{ content: 'The scene is about a tolling bell.' }
		]);
		const text = await complete(
			db,
			{
				userId,
				storyId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'what happens?' }]
			},
			{ provider: script.provider, http: noHttp }
		);
		expect(text).toBe('The scene is about a tolling bell.');
		expect(script.count()).toBe(2);
		// The second turn saw a tool result carrying the scene body.
		const toolMessage = script.seen[1].find((m) => m.role === 'tool');
		expect(toolMessage?.content).toContain('tolled over the harbour');
	});

	it('get_scene returns a long scene in full, truncating only pathological bodies', async () => {
		await configure(true);
		// ~8K words / ~48K characters: a long but realistic novel scene, which a
		// review must see whole. Word 7999 sits near the end.
		const longBody = Array.from({ length: 8000 }, (_, i) => `word${i}`).join(' ');
		const { storyId, sceneId } = await seedStoryScene(longBody);
		const script = scriptedProvider([
			{
				content: '',
				toolCalls: [{ id: 'c1', name: 'get_scene', arguments: JSON.stringify({ sceneId }) }]
			},
			{ content: 'read it all' }
		]);
		await complete(
			db,
			{
				userId,
				storyId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'review this' }]
			},
			{ provider: script.provider, http: noHttp }
		);
		const toolMessage = script.seen[1].find((m) => m.role === 'tool');
		expect(toolMessage?.content).toContain('word7999');
		expect(toolMessage?.content).not.toContain('truncated');

		// Past the cap, the result says exactly how much was cut.
		const huge = 'x'.repeat(250_000);
		const seeded = await seedStoryScene(huge);
		const script2 = scriptedProvider([
			{
				content: '',
				toolCalls: [
					{ id: 'c1', name: 'get_scene', arguments: JSON.stringify({ sceneId: seeded.sceneId }) }
				]
			},
			{ content: 'ok' }
		]);
		await complete(
			db,
			{
				userId,
				storyId: seeded.storyId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'review this' }]
			},
			{ provider: script2.provider, http: noHttp }
		);
		const toolMessage2 = script2.seen[1].find((m) => m.role === 'tool');
		expect(toolMessage2?.content).toContain('truncated: showing the first 200000 of 250000');
	});

	it('a known context window caps get_scene at about a quarter of it', async () => {
		await configure(true);
		// A 4K-token window: a quarter of it is about 4000 characters, under the
		// 8000 character floor, so the floor applies.
		await saveModelContext(db, userId, { 'chat-model': 4096 });
		const body = 'x'.repeat(20_000);
		const { storyId, sceneId } = await seedStoryScene(body);
		const script = scriptedProvider([
			{
				content: '',
				toolCalls: [{ id: 'c1', name: 'get_scene', arguments: JSON.stringify({ sceneId }) }]
			},
			{ content: 'ok' }
		]);
		await complete(
			db,
			{
				userId,
				storyId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'read it' }]
			},
			{ provider: script.provider, http: noHttp }
		);
		expect(script.seen[1].find((m) => m.role === 'tool')?.content).toContain(
			'truncated: showing the first 8000 of 20000'
		);

		// A 32K window leaves room for 32000 characters, so the same scene is whole.
		await saveModelContext(db, userId, { 'chat-model': 32768 });
		const script2 = scriptedProvider([
			{
				content: '',
				toolCalls: [{ id: 'c1', name: 'get_scene', arguments: JSON.stringify({ sceneId }) }]
			},
			{ content: 'ok' }
		]);
		await complete(
			db,
			{
				userId,
				storyId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'read it' }]
			},
			{ provider: script2.provider, http: noHttp }
		);
		expect(script2.seen[1].find((m) => m.role === 'tool')?.content).not.toContain('truncated');
	});

	it('list_scenes returns the chapter and scene skeleton with ids', async () => {
		await configure(true);
		const { storyId, sceneId } = await seedStoryScene('A quiet opening.');
		const script = scriptedProvider([
			{
				content: '',
				toolCalls: [{ id: 'c1', name: 'list_scenes', arguments: '{}' }]
			},
			{ content: 'One scene so far.' }
		]);
		const text = await complete(
			db,
			{
				userId,
				storyId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'what scenes are there?' }]
			},
			{ provider: script.provider, http: noHttp }
		);
		expect(text).toBe('One scene so far.');
		const toolMessage = script.seen[1].find((m) => m.role === 'tool');
		const listed = JSON.parse(toolMessage!.content) as {
			stories: {
				storyId: string;
				chapters: unknown[];
				unfiledScenes: { id: string; title: string | null }[];
			}[];
		};
		// The skeleton is grouped by story across the universe; the seeded scene
		// has no chapter, so it lists as unfiled under its story, id included.
		const allUnfiled = listed.stories.flatMap((s) => s.unfiledScenes.map((sc) => sc.id));
		expect(allUnfiled).toContain(sceneId);
	});

	it('list_scenes gives each chapter the label the writer sees (#1900)', async () => {
		await configure(true);
		const { storyId, sceneId } = await seedStoryScene('Once.');
		const [prologue, empty, first, alsoEmpty] = await db
			.insert(schema.chapters)
			.values([
				{ storyId, position: 1, title: null, role: 'prologue' },
				{ storyId, position: 2, title: null },
				{ storyId, position: 3, title: null },
				{ storyId, position: 4, title: null }
			])
			.returning({ id: schema.chapters.id });
		await db
			.insert(scenes)
			.values({ storyId, chapterId: prologue.id, globalPosition: 2, title: 'Before', bodyMd: 'x' });
		await db.update(scenes).set({ chapterId: first.id }).where(eq(scenes.id, sceneId));
		const script = scriptedProvider([
			{ content: '', toolCalls: [{ id: 'c1', name: 'list_scenes', arguments: '{}' }] },
			{ content: 'Done.' }
		]);
		await complete(
			db,
			{
				userId,
				storyId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'what chapters are there?' }]
			},
			{ provider: script.provider, http: noHttp }
		);
		const toolMessage = script.seen[1].find((m) => m.role === 'tool');
		const listed = JSON.parse(toolMessage!.content) as {
			stories: {
				storyId: string;
				chapters: { id: string; title: string | null; label: string }[];
			}[];
		};
		const story = listed.stories.find((s) => s.storyId === storyId)!;
		expect(story.chapters.map((c) => [c.title, c.label])).toEqual([
			[null, 'Prologue'],
			[null, 'Untitled chapter'],
			[null, 'Chapter 1'],
			[null, 'Untitled chapter']
		]);
		// The two empty untitled chapters share a label, so each carries its id (#1902).
		expect(story.chapters.map((c) => c.id)).toEqual([
			prologue.id,
			empty.id,
			first.id,
			alsoEmpty.id
		]);
	});

	it('a write tool stages a suggestion authored by the Assistant and changes nothing', async () => {
		await configure(true, 'balanced', 'Muse');
		const { storyId, sceneId } = await seedStoryScene('The cat sat on the mat.');
		const script = scriptedProvider([
			{
				content: '',
				toolCalls: [
					{
						id: 'c1',
						name: 'suggest_edit',
						arguments: JSON.stringify({ sceneId, original: 'cat', replacement: 'dog' })
					}
				]
			},
			{ content: 'I suggested a change.' }
		]);
		const text = await complete(
			db,
			{
				userId,
				storyId,
				role: 'reviewer',
				enableTools: true,
				messages: [{ role: 'user', content: 'edit it' }]
			},
			{ provider: script.provider, http: noHttp }
		);
		expect(text).toBe('I suggested a change.');

		// The scene body is untouched - the edit is only staged.
		const [scene] = await db
			.select({ bodyMd: scenes.bodyMd })
			.from(scenes)
			.where(eq(scenes.id, sceneId));
		expect(scene.bodyMd).toBe('The cat sat on the mat.');

		// A pending, assistant-authored suggestion exists, shown under the name.
		const staged = await db
			.select()
			.from(reviewSuggestions)
			.where(and(eq(reviewSuggestions.storyId, storyId), eq(reviewSuggestions.assistant, true)));
		expect(staged).toHaveLength(1);
		expect(staged[0].status).toBe('pending');

		const suggestions = await listSuggestions(db, storyId);
		expect(suggestions).toHaveLength(1);
		expect(suggestions[0].isAssistant).toBe(true);
		expect(suggestions[0].reviewerName).toBe('Muse');
		expect(suggestions[0].replacement).toBe('dog');

		// The owner accepts it the same way as any reviewer's suggestion.
		const decided = await decideSuggestion(db, userId, storyId, staged[0].id, true);
		expect(decided.ok).toBe(true);
		const [after] = await db
			.select({ bodyMd: scenes.bodyMd })
			.from(scenes)
			.where(eq(scenes.id, sceneId));
		expect(after.bodyMd).toBe('The dog sat on the mat.');
	});

	it('runs none of the tool calls left once the writer has stopped the turn', async () => {
		await configure(true);
		const { storyId, sceneId } = await seedStoryScene('The cat sat on the mat.');
		const stop = new AbortController();
		const script = scriptedProvider([
			{
				content: '',
				toolCalls: [
					{
						id: 'c1',
						name: 'suggest_edit',
						arguments: JSON.stringify({ sceneId, original: 'cat', replacement: 'dog' })
					}
				]
			}
		]);
		const respond = script.provider.respond;
		script.provider.respond = async (...args) => {
			const response = await respond(...args);
			stop.abort();
			return response;
		};
		await expect(
			complete(
				db,
				{
					userId,
					storyId,
					role: 'reviewer',
					enableTools: true,
					messages: [{ role: 'user', content: 'edit it' }],
					signal: stop.signal
				},
				{ provider: script.provider, http: noHttp }
			)
		).rejects.toThrow();
		expect(await listSuggestions(db, storyId)).toEqual([]);
	});

	it('suggest_edit tolerates reshaped quotes and refuses a repeat of itself', async () => {
		await configure(true);
		const body = 'She said "run", and the dog\'s ears  went flat.';
		const { storyId, sceneId } = await seedStoryScene(body);
		// The quote comes back with curly quotes and a collapsed whitespace run,
		// as a small local model tends to echo it.
		const original = `She said \u201crun\u201d, and the dog\u2019s ears went flat.`;
		const call = {
			id: 'c1',
			name: 'suggest_edit',
			arguments: JSON.stringify({ sceneId, original, replacement: 'She said nothing.' })
		};
		const script = scriptedProvider([
			{ content: '', toolCalls: [call] },
			{ content: '', toolCalls: [{ ...call, id: 'c2' }] },
			{ content: 'Staged.' }
		]);
		await complete(
			db,
			{
				userId,
				storyId,
				role: 'reviewer',
				enableTools: true,
				messages: [{ role: 'user', content: 'edit it' }]
			},
			{ provider: script.provider, http: noHttp }
		);

		const staged = await db
			.select()
			.from(reviewSuggestions)
			.where(and(eq(reviewSuggestions.storyId, storyId), eq(reviewSuggestions.assistant, true)));
		expect(staged).toHaveLength(1);
		// The staged range indexes the real body, curly quotes and all.
		expect(body.slice(staged[0].rangeStart, staged[0].rangeEnd)).toBe(body);
		// The repeat came back as a tool result saying it was already staged.
		const repeatResult = script.seen[2].filter((m) => m.role === 'tool').at(-1);
		expect(repeatResult?.content).toContain('already staged');
	});

	it('propose_scene_split finds a passage across a line break in a scene stored with CRLF', async () => {
		await configure(true);
		const { storyId, sceneId } = await seedStoryScene(
			'The first half ends here.\r\n\r\nThe second half\r\nstarts here.'
		);
		const script = scriptedProvider([
			{
				content: '',
				toolCalls: [
					{
						id: 'c1',
						name: 'propose_scene_split',
						arguments: JSON.stringify({
							sceneId,
							newSceneStart: 'The second half\nstarts',
							rationale: 'A clean change of focus.'
						})
					}
				]
			},
			{ content: 'I propose splitting before the second half.' }
		]);
		const events = await drain(
			stream(
				db,
				{
					userId,
					storyId,
					role: 'chat',
					enableTools: true,
					messages: [{ role: 'user', content: 'where should this split?' }]
				},
				{ provider: script.provider, http: noHttp }
			)
		);
		expect(events.some((e) => e.type === 'proposal')).toBe(true);
	});

	it('propose_scene_split stages nothing and surfaces a proposal frame on the stream', async () => {
		await configure(true);
		const body = 'The first half ends here.\n\nThe second half starts here.';
		const { storyId, sceneId } = await seedStoryScene(body);
		const script = scriptedProvider([
			{
				content: '',
				toolCalls: [
					{
						id: 'c1',
						name: 'propose_scene_split',
						arguments: JSON.stringify({
							sceneId,
							newSceneStart: 'The second half',
							rationale: 'A clean change of focus.'
						})
					}
				]
			},
			{ content: 'I propose splitting before the second half.' }
		]);
		const events = await drain(
			stream(
				db,
				{
					userId,
					storyId,
					role: 'chat',
					enableTools: true,
					messages: [{ role: 'user', content: 'where should this split?' }]
				},
				{ provider: script.provider, http: noHttp }
			)
		);
		expect(events).toEqual([
			{ type: 'token', text: 'I propose splitting before the second half.' },
			{
				type: 'proposal',
				proposal: {
					sceneId,
					sceneTitle: 'Scene 1',
					before: 'The second half',
					rationale: 'A clean change of focus.'
				}
			},
			{ type: 'done' }
		]);
		// The scene itself is untouched; the proposal lives in the transcript.
		const [scene] = await db
			.select({ bodyMd: scenes.bodyMd })
			.from(scenes)
			.where(eq(scenes.id, sceneId));
		expect(scene.bodyMd).toBe(body);
	});

	it('suggest_entity links the entries in its result and surfaces one card for the turn', async () => {
		await configure(true);
		const { storyId } = await seedStoryScene('Marta and Olek walk into the inn.');
		const call = (id: string, name: string) => ({
			id,
			name: 'suggest_entity',
			arguments: JSON.stringify({ kind: 'character', name })
		});
		const script = scriptedProvider([
			{ content: '', toolCalls: [call('c1', 'Marta'), call('c2', 'Olek')] },
			{ content: 'I suggested two characters.' }
		]);
		const events = await drain(
			stream(
				db,
				{
					userId,
					storyId,
					role: 'chat',
					enableTools: true,
					messages: [{ role: 'user', content: 'who is missing from the codex?' }]
				},
				{ provider: script.provider, http: noHttp }
			)
		);
		const href = `/universes/${universeId}/suggestions`;
		expect(events).toEqual([
			{ type: 'token', text: 'I suggested two characters.' },
			{ type: 'suggested', count: 2, href },
			{ type: 'done' }
		]);
		// The model is told where the entries wait, as an app is.
		const results = script.seen[1].filter((m) => m.role === 'tool');
		expect(results).toHaveLength(2);
		for (const result of results) expect(result.content).toContain(href);
	});

	it('a bad split point goes back to the model as a retryable tool result', async () => {
		await configure(true);
		const { storyId, sceneId } = await seedStoryScene('Half and half and half again.');
		const script = scriptedProvider([
			{
				content: '',
				toolCalls: [
					{
						id: 'c1',
						name: 'propose_scene_split',
						// The legacy parameter name still lands (cached tool schemas).
						arguments: JSON.stringify({ sceneId, before: 'half', rationale: 'x' })
					}
				]
			},
			{ content: 'I could not pin the spot down.' }
		]);
		const events = await drain(
			stream(
				db,
				{
					userId,
					storyId,
					role: 'chat',
					enableTools: true,
					messages: [{ role: 'user', content: 'split it' }]
				},
				{ provider: script.provider, http: noHttp }
			)
		);
		// No proposal frame; the ambiguity went back as the tool result.
		expect(events.some((e) => e.type === 'proposal')).toBe(false);
		const toolMessage = script.seen[1].find((m) => m.role === 'tool');
		expect(toolMessage?.content).toMatch(/more than once/);
	});

	it('caps the loop at the tool-call budget then forces an answer', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'm' },
			toolCallBudget: 2
		});
		const { storyId, sceneId } = await seedStoryScene('Body.');
		// A provider that always asks for another tool; the budget must stop it.
		let calls = 0;
		const choices: (string | undefined)[] = [];
		const toolCounts: number[] = [];
		const alwaysTool: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				calls += 1;
				choices.push(req.toolChoice);
				toolCounts.push(req.tools?.length ?? 0);
				return req.toolChoice === 'none'
					? { content: 'forced answer', toolCalls: [] }
					: {
							content: '',
							toolCalls: [
								{ id: `c${calls}`, name: 'get_scene', arguments: JSON.stringify({ sceneId }) }
							]
						};
			},
			async listModels() {
				return [];
			}
		};
		const text = await complete(
			db,
			{
				userId,
				storyId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'go' }]
			},
			{ provider: alwaysTool, http: noHttp }
		);
		expect(text).toBe('forced answer');
		// Two tool rounds (budget), one that asks past it, then the concluding answer.
		expect(calls).toBe(4);
		// The tools are declared on every round, the history depends on them; only
		// the choice changes on the last one.
		expect(toolCounts.every((count) => count > 0)).toBe(true);
		expect(choices).toEqual([undefined, undefined, undefined, 'none']);
	});

	it('tells the stream when the tool-call limit cut a reply short', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'm' },
			toolCallBudget: 1
		});
		const { storyId, sceneId } = await seedStoryScene('Body.');
		const reader: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				return req.toolChoice === 'none'
					? { content: 'partial answer', toolCalls: [] }
					: {
							content: '',
							toolCalls: [{ id: 'c1', name: 'get_scene', arguments: JSON.stringify({ sceneId }) }]
						};
			},
			async listModels() {
				return [];
			}
		};
		const events = await drain(
			stream(
				db,
				{
					userId,
					storyId,
					role: 'chat',
					enableTools: true,
					messages: [{ role: 'user', content: 'go' }]
				},
				{ provider: reader, http: noHttp }
			)
		);
		expect(events).toContainEqual({ type: 'stopped', reason: 'budget' });
		// The note comes before the terminator, so the route persists it with the reply.
		const stoppedAt = events.findIndex((e) => e.type === 'stopped');
		expect(stoppedAt).toBeLessThan(events.findIndex((e) => e.type === 'done'));
	});

	it('sends no stopped frame when the model uses exactly the budget, then answers', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'm' },
			toolCallBudget: 1
		});
		const { storyId, sceneId } = await seedStoryScene('Body.');
		const turns = [
			{
				content: '',
				toolCalls: [{ id: 'c1', name: 'get_scene', arguments: JSON.stringify({ sceneId }) }]
			},
			{ content: 'all read', toolCalls: [] }
		];
		const exact: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				return turns.shift() ?? { content: '', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		const events = await drain(
			stream(
				db,
				{
					userId,
					storyId,
					role: 'chat',
					enableTools: true,
					messages: [{ role: 'user', content: 'go' }]
				},
				{ provider: exact, http: noHttp }
			)
		);
		expect(events).toContainEqual({ type: 'token', text: 'all read' });
		expect(events.some((e) => e.type === 'stopped')).toBe(false);
	});

	it('sends no stopped frame when the model finishes on its own', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'm' },
			toolCallBudget: 4
		});
		const { storyId } = await seedStoryScene('Body.');
		const answerer: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				return { content: 'done reading', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		const events = await drain(
			stream(
				db,
				{
					userId,
					storyId,
					role: 'chat',
					enableTools: true,
					messages: [{ role: 'user', content: 'go' }]
				},
				{ provider: answerer, http: noHttp }
			)
		);
		expect(events.some((e) => e.type === 'stopped')).toBe(false);
	});

	it('never drops the tools mid-conversation, and dispatches nothing on the concluding round', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'm' },
			toolCallBudget: 1
		});
		const { storyId, sceneId } = await seedStoryScene('The cat sat on the mat.');
		let calls = 0;
		const requests: { tools: number; choice?: string }[] = [];
		// A non-compliant endpoint: it emits a write tool call even under
		// tool_choice none. Nothing may be staged from it.
		const defiant: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				calls += 1;
				requests.push({ tools: req.tools?.length ?? 0, choice: req.toolChoice });
				return {
					content: calls === 1 ? '' : 'concluded',
					toolCalls: [
						{
							id: `c${calls}`,
							name: 'suggest_edit',
							arguments: JSON.stringify({ sceneId, original: 'cat', replacement: 'dog' })
						}
					]
				};
			},
			async listModels() {
				return [];
			}
		};
		const result = await completeDetailed(
			db,
			{
				userId,
				storyId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'go' }]
			},
			{ provider: defiant, http: noHttp }
		);

		expect(calls).toBe(3);
		expect(result.content).toBe('concluded');
		expect(result.stopped).toBe('budget');
		expect(requests[0]).toMatchObject({ choice: undefined });
		expect(requests[1]).toMatchObject({ choice: undefined });
		expect(requests[2]).toMatchObject({ choice: 'none' });
		expect(requests[0].tools).toBeGreaterThan(0);
		expect(requests[2].tools).toBe(requests[0].tools);
		// One edit staged by the budgeted round; the call past the budget was
		// refused and the concluding round's call ignored, neither dispatched.
		const staged = await db
			.select({ id: reviewSuggestions.id })
			.from(reviewSuggestions)
			.where(eq(reviewSuggestions.sceneId, sceneId));
		expect(staged).toHaveLength(1);
	});

	it('the minimal tool profile offers three tools and halves the budget', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'm' },
			toolCallBudget: 8,
			toolProfile: 'minimal'
		});
		const { storyId, sceneId } = await seedStoryScene('Body.');
		let calls = 0;
		const seenTools: string[][] = [];
		const alwaysTool: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				calls += 1;
				seenTools.push((req.tools ?? []).map((tool) => tool.name));
				return req.toolChoice === 'none'
					? { content: 'forced answer', toolCalls: [] }
					: {
							content: '',
							toolCalls: [
								{ id: `c${calls}`, name: 'get_scene', arguments: JSON.stringify({ sceneId }) }
							]
						};
			},
			async listModels() {
				return [];
			}
		};
		const text = await complete(
			db,
			{
				userId,
				storyId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'go' }]
			},
			{ provider: alwaysTool, http: noHttp }
		);
		expect(seenTools[0]).toEqual(['get_scene', 'suggest_edit', 'leave_comment']);
		expect(text).toBe('forced answer');
		// Budget 8 halved to 4: four tool rounds, one that asks past the budget,
		// then the concluding answer.
		expect(calls).toBe(6);
	});

	it('a surface naming its own tools is unaffected by the minimal profile', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'm' },
			toolCallBudget: 8,
			toolProfile: 'minimal'
		});
		const { storyId } = await seedStoryScene('Body.');
		const script = scriptedProvider([{ content: 'ok' }]);
		await complete(
			db,
			{
				userId,
				storyId,
				role: 'chat',
				enableTools: true,
				toolNames: ['reply_in_thread', 'update_suggestion'],
				messages: [{ role: 'user', content: 'go' }]
			},
			{ provider: script.provider, http: noHttp }
		);
		expect(script.offered[0]).toEqual(['reply_in_thread', 'update_suggestion']);
	});

	it('refuses a tool call the turn did not offer and stages nothing', async () => {
		await configure(true);
		const { storyId, sceneId } = await seedStoryScene('The cat sat on the mat.');
		// The turn offers only read tools; the model calls suggest_edit anyway
		// (a cached schema, or it ignored the prompt).
		const script = scriptedProvider([
			{
				content: '',
				toolCalls: [
					{
						id: 'c1',
						name: 'suggest_edit',
						arguments: JSON.stringify({ sceneId, original: 'cat', replacement: 'dog' })
					}
				]
			},
			{ content: 'understood' }
		]);
		const text = await complete(
			db,
			{
				userId,
				storyId,
				role: 'chat',
				enableTools: true,
				toolNames: ['list_scenes', 'get_scene'],
				messages: [{ role: 'user', content: 'go' }]
			},
			{ provider: script.provider, http: noHttp }
		);
		expect(text).toBe('understood');
		// The refusal went back as a retryable tool result.
		const toolMessage = script.seen[1].find((m) => m.role === 'tool');
		expect(toolMessage?.content).toContain('not available in this turn');
		// Nothing was staged.
		const staged = await db
			.select()
			.from(reviewSuggestions)
			.where(eq(reviewSuggestions.storyId, storyId));
		expect(staged).toHaveLength(0);
	});

	it('never dispatches tool calls from a truncated round, and retries with more room', async () => {
		await configure(true);
		const { storyId, sceneId } = await seedStoryScene('The cat sat on the mat.');
		// The first round hits the token cap mid-arguments; the retry has room and
		// asks for a read instead, so nothing is ever staged from the cut-off edit.
		const maxTokens: number[] = [];
		let round = 0;
		const truncating: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				maxTokens.push(req.maxTokens);
				round += 1;
				if (round === 1) {
					return {
						content: '',
						finishReason: 'length',
						toolCalls: [
							{
								id: 'c1',
								name: 'suggest_edit',
								// Truncated JSON that still parses into a plausible edit.
								arguments: JSON.stringify({ sceneId, original: 'cat sat', replacement: 'dog' })
							}
						]
					};
				}
				if (round === 2) {
					return {
						content: '',
						finishReason: 'toolCalls',
						toolCalls: [{ id: 'c2', name: 'get_scene', arguments: JSON.stringify({ sceneId }) }]
					};
				}
				return { content: 'I read it first.', toolCalls: [], finishReason: 'stop' };
			},
			async listModels() {
				return [];
			}
		};
		const text = await complete(
			db,
			{
				userId,
				storyId,
				role: 'reviewer',
				enableTools: true,
				messages: [{ role: 'user', content: 'go' }]
			},
			{ provider: truncating, http: noHttp }
		);
		expect(text).toBe('I read it first.');
		// The retry doubled the room.
		expect(maxTokens[1]).toBe(maxTokens[0] * 2);
		// The truncated suggest_edit never ran.
		const staged = await db
			.select()
			.from(reviewSuggestions)
			.where(eq(reviewSuggestions.storyId, storyId));
		expect(staged).toHaveLength(0);
	});

	it('caps the truncation retry at the room left in a known window', async () => {
		await configure(true);
		// A small window: doubling the reviewer's 4096-token round would ask for
		// more output than the window has left once the prompt is in it.
		await saveModelContext(db, userId, { 'chat-model': 8192 });
		const { storyId } = await seedStoryScene('The cat sat on the mat.');
		const maxTokens: number[] = [];
		const truncating: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				maxTokens.push(req.maxTokens);
				return maxTokens.length === 1
					? { content: '', finishReason: 'length' as const, toolCalls: [] }
					: { content: 'shorter this time', toolCalls: [], finishReason: 'stop' as const };
			},
			async listModels() {
				return [];
			}
		};
		const text = await complete(
			db,
			{
				userId,
				storyId,
				role: 'reviewer',
				enableTools: true,
				maxTokens: 4096,
				messages: [{ role: 'user', content: 'go' }]
			},
			{ provider: truncating, http: noHttp }
		);
		expect(text).toBe('shorter this time');
		expect(maxTokens[0]).toBe(4096);
		// Doubling would be 8192, more than the 85 percent usable window; the
		// retry asks for what is actually left instead.
		expect(maxTokens[1]).toBeGreaterThanOrEqual(4096);
		expect(maxTokens[1]).toBeLessThan(8192);
	});

	it('fails the round when the retry is truncated too', async () => {
		await configure(true);
		const { storyId, sceneId } = await seedStoryScene('The cat sat on the mat.');
		const alwaysTruncated: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				return {
					content: '',
					finishReason: 'length' as const,
					toolCalls: [
						{
							id: 'c1',
							name: 'suggest_edit',
							arguments: JSON.stringify({ sceneId, original: 'cat', replacement: 'dog' })
						}
					]
				};
			},
			async listModels() {
				return [];
			}
		};
		await expect(
			complete(
				db,
				{
					userId,
					storyId,
					role: 'reviewer',
					enableTools: true,
					messages: [{ role: 'user', content: 'go' }]
				},
				{ provider: alwaysTruncated, http: noHttp }
			)
		).rejects.toThrow(/cut off/);
		const staged = await db
			.select()
			.from(reviewSuggestions)
			.where(eq(reviewSuggestions.storyId, storyId));
		expect(staged).toHaveLength(0);
	});

	it('does not offer tools without a story or universe context', async () => {
		await configure(true);
		const script = scriptedProvider([{ content: 'plain answer' }]);
		const text = await complete(
			db,
			{ userId, role: 'chat', enableTools: true, messages: [{ role: 'user', content: 'hi' }] },
			{ provider: script.provider, http: noHttp }
		);
		expect(text).toBe('plain answer');
		// No story and no universe -> tools never offered.
		expect(script.seen[0].some((m) => m.role === 'tool')).toBe(false);
	});
});

// The read tools reach every story in the universe, which is the cross-story
// continuity payoff. A scene in another story of the same universe is readable
// from a story focus or from the universe surface; one in another universe or
// another user's work is not.
describe('gateway universe-scoped tools', () => {
	const noHttp: HttpRequest = async () => {
		throw new Error('the injected provider should not call the transport');
	};

	async function seedSceneIn(universe: string, body: string): Promise<string> {
		const [story] = await db
			.insert(stories)
			.values({ universeId: universe, ownerId: userId, title: 'S' })
			.returning({ id: stories.id });
		const [scene] = await db
			.insert(scenes)
			.values({ storyId: story.id, globalPosition: 1, title: 'Scene', bodyMd: body })
			.returning({ id: scenes.id });
		return scene.id;
	}

	async function readSceneVia(
		req: { storyId?: string; universeId?: string },
		sceneId: string
	): Promise<string> {
		const script = scriptedProvider([
			{
				content: '',
				toolCalls: [{ id: 'c1', name: 'get_scene', arguments: JSON.stringify({ sceneId }) }]
			},
			{ content: 'read' }
		]);
		await complete(
			db,
			{
				userId,
				...req,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'go' }]
			},
			{ provider: script.provider, http: noHttp }
		);
		return script.seen[1].find((m) => m.role === 'tool')!.content;
	}

	it('reads another story in the same universe from a story focus and from the universe surface', async () => {
		await configure(true);
		const { storyId: storyA } = await seedStoryScene('Story A opening.');
		const sceneB = await seedSceneIn(universeId, 'Story B holds the secret.');

		// From story A's focus: the other story in the universe is reachable.
		expect(await readSceneVia({ storyId: storyA }, sceneB)).toContain('Story B holds the secret.');
		// From the universe surface (no story focus): also reachable.
		expect(await readSceneVia({ universeId }, sceneB)).toContain('Story B holds the secret.');
	});

	it('refuses a scene in another universe or another user, even with a valid id', async () => {
		await configure(true);
		const [otherUniverse] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Other' })
			.returning({ id: universes.id });
		const sceneElsewhere = await seedSceneIn(otherUniverse.id, 'A different world.');
		// The universe surface is scoped to universeId; a scene in another universe
		// is not found.
		expect(await readSceneVia({ universeId }, sceneElsewhere)).toContain('No scene with that id');

		const [stranger] = await db
			.insert(users)
			.values({ email: 's@example.com', displayName: 'Sam', passwordHash: 'x', role: 'user' })
			.returning({ id: users.id });
		const [strangerUniverse] = await db
			.insert(universes)
			.values({ ownerId: stranger.id, name: 'Strangers' })
			.returning({ id: universes.id });
		const [strangerStory] = await db
			.insert(stories)
			.values({ universeId: strangerUniverse.id, ownerId: stranger.id, title: 'X' })
			.returning({ id: stories.id });
		const [strangerScene] = await db
			.insert(scenes)
			.values({ storyId: strangerStory.id, globalPosition: 1, bodyMd: 'Secret.' })
			.returning({ id: scenes.id });
		expect(await readSceneVia({ universeId }, strangerScene.id)).toContain('No scene with that id');
	});
});

// The provider discriminator on the saved config picks the adapter; no
// provider is injected here, so the real selection runs and the stub
// transport sees the wire format the adapter speaks.
describe('provider selection', () => {
	function jsonHttp(body: unknown, capture: (url: string, sent: string) => void): HttpRequest {
		return async (url, init) => {
			capture(url, init.body ?? '');
			const text = JSON.stringify(body);
			return {
				status: 200,
				headers: { 'content-type': 'application/json' },
				body: (async function* () {
					yield new TextEncoder().encode(text);
				})(),
				text: async () => text
			};
		};
	}

	it('routes an anthropic config to the Messages API', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			provider: 'anthropic',
			endpoint: '',
			apiKey: 'sk-ant-x',
			models: { chat: 'claude-x' },
			toolCallBudget: 8
		});
		let calledUrl = '';
		let sentBody: Record<string, unknown> = {};
		const http = jsonHttp({ content: [{ type: 'text', text: 'hello' }] }, (url, sent) => {
			calledUrl = url;
			sentBody = JSON.parse(sent);
		});
		const text = await complete(
			db,
			{ userId, role: 'chat', messages: [{ role: 'user', content: 'hi' }] },
			{ http }
		);
		expect(text).toBe('hello');
		expect(calledUrl).toBe('https://api.anthropic.com/v1/messages');
		// The persona system message hoists into the top-level system parameter,
		// as a block array carrying the prompt-cache marker.
		const system = sentBody.system as { type: string; text: string }[];
		expect(system).toHaveLength(1);
		expect(system[0].type).toBe('text');
		expect(typeof system[0].text).toBe('string');
		expect(sentBody.messages).toEqual([
			{
				role: 'user',
				content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }]
			}
		]);
	});

	it('routes a custom config to the chat completions API', async () => {
		await configure(true);
		let calledUrl = '';
		const http = jsonHttp({ choices: [{ message: { content: 'hello' } }] }, (url) => {
			calledUrl = url;
		});
		const text = await complete(db, { userId, role: 'chat', messages: [] }, { http });
		expect(text).toBe('hello');
		expect(calledUrl).toBe('https://api.example.com/v1/chat/completions');
	});
});

// A long run appends every tool result to the conversation, so a small window
// fills up mid-loop. The guard withdraws the tools before the next request
// would overflow the endpoint.
describe('gateway context guard', () => {
	const noHttp: HttpRequest = async () => {
		throw new Error('the injected provider should not call the transport');
	};

	// A provider that keeps asking for the same scene for as long as tools are
	// offered, and answers plainly once they are gone.
	function greedyReader(sceneId: string): {
		provider: Provider;
		offered: string[][];
		choices: (string | undefined)[];
		seen: ChatMessage[][];
	} {
		const offered: string[][] = [];
		const choices: (string | undefined)[] = [];
		const seen: ChatMessage[][] = [];
		let calls = 0;
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				calls += 1;
				offered.push((req.tools ?? []).map((tool) => tool.name));
				choices.push(req.toolChoice);
				seen.push(req.messages.map((m) => ({ ...m })));
				return req.toolChoice === 'none'
					? { content: 'wrapping up', toolCalls: [] }
					: {
							content: '',
							toolCalls: [
								{ id: `c${calls}`, name: 'get_scene', arguments: JSON.stringify({ sceneId }) }
							]
						};
			},
			async listModels() {
				return [];
			}
		};
		return { provider, offered, choices, seen };
	}

	it('withdraws tools and nudges the model when the conversation nears the window', async () => {
		await configure(true);
		// A 4K window: one full scene read (capped at 8000 characters, about 2000
		// tokens) plus the next round's output allowance crosses the margin.
		await saveModelContext(db, userId, { 'chat-model': 4096 });
		const { storyId, sceneId } = await seedStoryScene('x'.repeat(40_000));
		const script = greedyReader(sceneId);
		const result = await completeDetailed(
			db,
			{
				userId,
				storyId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'read everything' }]
			},
			{ provider: script.provider, http: noHttp }
		);
		expect(result.content).toBe('wrapping up');
		expect(result.stopped).toBe('context');
		// Both rounds declare the tools (the history holds tool turns that need
		// them); the second forbids calling them and carries the nudge.
		expect(script.offered).toHaveLength(2);
		expect(script.offered[0].length).toBeGreaterThan(0);
		expect(script.offered[1]).toEqual(script.offered[0]);
		expect(script.choices).toEqual([undefined, 'none']);
		expect(script.seen[1].at(-1)?.content).toMatch(/context window is nearly full/i);
	});

	it('counts a tool call arguments towards the window, not just its text', async () => {
		await configure(true);
		await saveModelContext(db, userId, { 'chat-model': 8192 });
		const { storyId, sceneId } = await seedStoryScene('The cat sat on the mat.');
		// Every round stages a long passage. The assistant turns carry almost no
		// content; the weight is entirely in the tool-call arguments, which go back
		// on the wire every round.
		const passage = 'x'.repeat(6000);
		let calls = 0;
		const choices: (string | undefined)[] = [];
		const stager: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				calls += 1;
				choices.push(req.toolChoice);
				return req.toolChoice === 'none'
					? { content: 'out of room', toolCalls: [] }
					: {
							content: '',
							toolCalls: [
								{
									id: `c${calls}`,
									name: 'leave_comment',
									arguments: JSON.stringify({ sceneId, quote: 'cat', comment: passage })
								}
							]
						};
			},
			async listModels() {
				return [];
			}
		};
		const result = await completeDetailed(
			db,
			{
				userId,
				storyId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'annotate' }]
			},
			{ provider: stager, http: noHttp }
		);

		expect(result.stopped).toBe('context');
		expect(result.content).toBe('out of room');
		// Two staged comments at 1500 tokens of arguments each fill the usable
		// window; without counting them the loop would have run the full budget.
		expect(calls).toBeLessThan(8);
		expect(choices.at(-1)).toBe('none');
	});

	it('does not guard when the window is unknown, and reports a budget stop', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'chat-model' },
			toolCallBudget: 3
		});
		// No stored context for the model, so nothing bounds the conversation but
		// the tool-call budget.
		const { storyId, sceneId } = await seedStoryScene('x'.repeat(40_000));
		const script = greedyReader(sceneId);
		const result = await completeDetailed(
			db,
			{
				userId,
				storyId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'read everything' }]
			},
			{ provider: script.provider, http: noHttp }
		);
		expect(result.content).toBe('wrapping up');
		expect(result.stopped).toBe('budget');
		// Three tool rounds (the budget), one that asks past it, then the
		// concluding answer, with no context nudge among them.
		expect(script.offered).toHaveLength(5);
		expect(script.offered[3].length).toBeGreaterThan(0);
		expect(script.offered[4]).toEqual(script.offered[0]);
		expect(script.choices).toEqual([undefined, undefined, undefined, undefined, 'none']);
		expect(script.seen[4].some((m) => m.content.includes('context window is nearly full'))).toBe(
			false
		);
	});

	it('leaves a run that finishes on its own unmarked', async () => {
		await configure(true);
		await saveModelContext(db, userId, { 'chat-model': 128_000 });
		const { storyId } = await seedStoryScene('A short scene.');
		const script = scriptedProvider([{ content: 'done reading' }]);
		const result = await completeDetailed(
			db,
			{
				userId,
				storyId,
				role: 'chat',
				enableTools: true,
				messages: [{ role: 'user', content: 'hi' }]
			},
			{ provider: script.provider, http: noHttp }
		);
		expect(result).toMatchObject({ content: 'done reading' });
		expect(result.stopped).toBeUndefined();
	});
});

// A local endpoint reloading a model answers one request with a 500 and the
// next one fine; the round should not die on the blip.
describe('gateway request retries', () => {
	const noHttp: HttpRequest = async () => {
		throw new Error('the injected provider should not call the transport');
	};
	// Injected so the backoff does not slow the suite down.
	const noSleep = async () => {};

	// Fails the first attempt with the given error, then answers.
	function flakyProvider(
		err: Error,
		content: string
	): { provider: Provider; attempts: () => number } {
		let attempts = 0;
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				attempts += 1;
				if (attempts === 1) throw err;
				return { content, toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		return { provider, attempts: () => attempts };
	}

	it('retries a 5xx on the plain completion path', async () => {
		await configure(true);
		const flaky = flakyProvider(
			new Error('Endpoint returned 503: model loading'),
			'second time lucky'
		);
		const text = await complete(
			db,
			{ userId, role: 'chat', messages: [{ role: 'user', content: 'hi' }] },
			{ provider: flaky.provider, http: noHttp, sleep: noSleep }
		);
		expect(text).toBe('second time lucky');
		expect(flaky.attempts()).toBe(2);
	});

	it('retries a 429', async () => {
		await configure(true);
		const flaky = flakyProvider(new Error('Endpoint returned 429: slow down'), 'after the wait');
		const text = await complete(
			db,
			{ userId, role: 'chat', messages: [] },
			{ provider: flaky.provider, http: noHttp, sleep: noSleep }
		);
		expect(text).toBe('after the wait');
		expect(flaky.attempts()).toBe(2);
	});

	it("dispatches a retried round's tools exactly once", async () => {
		await configure(true);
		const { storyId, sceneId } = await seedStoryScene('The cat sat on the mat.');
		// The request that carries the edit fails once at the transport, then
		// succeeds. The retry re-sends the request only, so the staged edit lands
		// a single time.
		let attempts = 0;
		let answered = 0;
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				attempts += 1;
				if (attempts === 1) throw new Error('fetch failed');
				answered += 1;
				return answered === 1
					? {
							content: '',
							toolCalls: [
								{
									id: 'c1',
									name: 'suggest_edit',
									arguments: JSON.stringify({ sceneId, original: 'cat', replacement: 'dog' })
								}
							]
						}
					: { content: 'staged it', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		const text = await complete(
			db,
			{
				userId,
				storyId,
				role: 'reviewer',
				enableTools: true,
				messages: [{ role: 'user', content: 'edit it' }]
			},
			{ provider, http: noHttp, sleep: noSleep }
		);
		expect(text).toBe('staged it');
		expect(attempts).toBe(3);
		const staged = await db
			.select()
			.from(reviewSuggestions)
			.where(eq(reviewSuggestions.storyId, storyId));
		expect(staged).toHaveLength(1);
	});

	it('gives up after two retries and surfaces the failure', async () => {
		await configure(true);
		let attempts = 0;
		const alwaysDown: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				attempts += 1;
				throw new Error('Endpoint returned 500: upstream error');
			},
			async listModels() {
				return [];
			}
		};
		await expect(
			complete(
				db,
				{ userId, role: 'chat', messages: [] },
				{ provider: alwaysDown, http: noHttp, sleep: noSleep }
			)
		).rejects.toThrow(/500/);
		expect(attempts).toBe(3);
	});

	it('never retries a bad request, an abort, or an aborted signal', async () => {
		await configure(true);
		async function attemptsFor(err: Error, signal?: AbortSignal): Promise<number> {
			let attempts = 0;
			const provider: Provider = {
				async *chatStream() {
					yield { type: 'done' };
				},
				async respond() {
					attempts += 1;
					throw err;
				},
				async listModels() {
					return [];
				}
			};
			await expect(
				complete(
					db,
					{ userId, role: 'chat', messages: [], signal },
					{ provider, http: noHttp, sleep: noSleep }
				)
			).rejects.toThrow();
			return attempts;
		}
		expect(await attemptsFor(new Error('Endpoint returned 400: bad request'))).toBe(1);
		expect(await attemptsFor(new Error('Endpoint returned 401: no key'))).toBe(1);
		const aborted = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
		expect(await attemptsFor(aborted)).toBe(1);
		// A 200 with a body that is not JSON: the adapter's JSON.parse throws a
		// SyntaxError. The endpoint will produce the same broken body on a retry,
		// and it bills for every attempt.
		let syntaxError: Error = new Error('unreachable');
		try {
			JSON.parse('<html>gateway timeout</html>');
		} catch (err) {
			syntaxError = err as Error;
		}
		expect(syntaxError).toBeInstanceOf(SyntaxError);
		expect(await attemptsFor(syntaxError)).toBe(1);
		// An endpoint that already sat silent for the whole idle timeout.
		expect(await attemptsFor(new EgressTimeoutError())).toBe(1);
		// A transport error that would normally be retried, but the caller has
		// walked away.
		const controller = new AbortController();
		controller.abort();
		expect(await attemptsFor(new Error('fetch failed'), controller.signal)).toBe(1);
	});

	// The real Anthropic adapter over a scripted transport, so what is retried is
	// decided by what the adapter throws for a given body.
	function scriptedHttp(answer: () => { type: string; body: string }): {
		http: HttpRequest;
		calls: () => number;
	} {
		let calls = 0;
		const http: HttpRequest = async () => {
			calls += 1;
			const { type, body } = answer();
			return {
				status: 200,
				headers: { 'content-type': type },
				body: (async function* () {
					yield new TextEncoder().encode(body);
				})(),
				text: async () => body
			};
		};
		return { http, calls: () => calls };
	}
	const sse = (frames: unknown[]) =>
		frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('');

	const failingStream = (error: unknown) =>
		sse([
			{ type: 'message_start', message: { usage: { input_tokens: 5 } } },
			{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
			{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hal' } },
			{ type: 'error', error }
		]);

	it('retries an overload partway through the stream, as it would a 529', async () => {
		await configure(true);
		let attempt = 0;
		const endpoint = scriptedHttp(() => {
			attempt += 1;
			return {
				type: 'text/event-stream',
				body:
					attempt === 1
						? failingStream({ type: 'overloaded_error', message: 'Overloaded' })
						: sse([
								{ type: 'message_start', message: { usage: { input_tokens: 5 } } },
								{
									type: 'content_block_start',
									index: 0,
									content_block: { type: 'text', text: '' }
								},
								{
									type: 'content_block_delta',
									index: 0,
									delta: { type: 'text_delta', text: 'whole' }
								},
								{ type: 'content_block_stop', index: 0 },
								{ type: 'message_delta', delta: { stop_reason: 'end_turn' } },
								{ type: 'message_stop' }
							])
			};
		});
		const reply = await complete(
			db,
			{ userId, role: 'chat', messages: [] },
			{ provider: anthropicProvider, http: endpoint.http, sleep: noSleep }
		);
		expect(reply).toBe('whole');
		expect(endpoint.calls()).toBe(2);
	});

	// An overload that arrives after the endpoint has started generating. The
	// input side is billed on message_start; the real API sends message_delta only
	// at the end, so the output so far is estimated from the 28 characters
	// streamed (7 tokens at four characters each), not message_start's 1.
	const billedFailure = sse([
		{ type: 'message_start', message: { usage: { input_tokens: 40, output_tokens: 1 } } },
		{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
		{
			type: 'content_block_delta',
			index: 0,
			delta: { type: 'text_delta', text: 'Halfway through a long reply' }
		},
		{ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }
	]);
	const pricing = { 'chat-model': { prompt: 0.001, completion: 0.01 } };
	const usageRows = () =>
		db
			.select({
				promptTokens: assistantUsage.promptTokens,
				completionTokens: assistantUsage.completionTokens
			})
			.from(assistantUsage)
			.where(eq(assistantUsage.userId, userId));

	it('records and meters the tokens a failed attempt was billed for, then retries', async () => {
		await configure(true);
		let attempt = 0;
		const endpoint = scriptedHttp(() => {
			attempt += 1;
			return {
				type: 'text/event-stream',
				body:
					attempt === 1
						? billedFailure
						: sse([
								{ type: 'message_start', message: { usage: { input_tokens: 40 } } },
								{
									type: 'content_block_start',
									index: 0,
									content_block: { type: 'text', text: '' }
								},
								{
									type: 'content_block_delta',
									index: 0,
									delta: { type: 'text_delta', text: 'whole' }
								},
								{ type: 'content_block_stop', index: 0 },
								{
									type: 'message_delta',
									delta: { stop_reason: 'end_turn' },
									usage: { output_tokens: 2 }
								},
								{ type: 'message_stop' }
							])
			};
		});
		const meter = new SpendMeter({ pricing, capUsd: 100 });
		const result = await completeDetailed(
			db,
			{ userId, role: 'chat', messages: [], meter },
			{ provider: anthropicProvider, http: endpoint.http, sleep: noSleep }
		);
		expect(result.content).toBe('whole');
		const rows = await usageRows();
		expect(rows).toHaveLength(2);
		expect(rows).toEqual(
			expect.arrayContaining([
				{ promptTokens: 40, completionTokens: 7 },
				{ promptTokens: 40, completionTokens: 2 }
			])
		);
		// The failed attempt's output is an estimate, so the total is marked one.
		expect(result.usage).toEqual({ promptTokens: 80, completionTokens: 9, estimated: true });
		expect(meter.spentEstimated).toBe(true);
		expect(meter.spentUsd).toBeCloseTo(80 * 0.001 + 9 * 0.01);
		expect(meter.notApplied).toBe(false);
	});

	it('records and meters every billed attempt when it gives up', async () => {
		await configure(true);
		const endpoint = scriptedHttp(() => ({ type: 'text/event-stream', body: billedFailure }));
		const meter = new SpendMeter({ pricing, capUsd: 100 });
		await expect(
			completeDetailed(
				db,
				{ userId, role: 'chat', messages: [], meter },
				{ provider: anthropicProvider, http: endpoint.http, sleep: noSleep }
			)
		).rejects.toThrow(/Endpoint returned 529/);
		expect(endpoint.calls()).toBe(3);
		const rows = await usageRows();
		expect(rows).toHaveLength(3);
		for (const row of rows) expect(row).toEqual({ promptTokens: 40, completionTokens: 7 });
		expect(meter.spentUsd).toBeCloseTo(3 * (40 * 0.001 + 7 * 0.01));
	});

	it('does not resend a billed failure when the next attempt could pass the cap (#1331)', async () => {
		await configure(true);
		const endpoint = scriptedHttp(() => ({ type: 'text/event-stream', body: billedFailure }));
		// With the prompt priced at nothing, the request could cost $1.00 at its
		// 100-token reply: it fits under $1.05, but not after the failed attempt
		// billed $0.07.
		const meter = new SpendMeter({
			pricing: { 'chat-model': { prompt: 0, completion: 0.01 } },
			capUsd: 1.05
		});
		await expect(
			completeDetailed(
				db,
				{ userId, role: 'chat', messages: [], maxTokens: 100, meter },
				{ provider: anthropicProvider, http: endpoint.http, sleep: noSleep }
			)
		).rejects.toThrow(SpendCapError);
		expect(endpoint.calls()).toBe(1);
		expect(meter.spentUsd).toBeCloseTo(7 * 0.01);
	});

	it('does not send a first request that could pass the cap (#1331)', async () => {
		await configure(true);
		const endpoint = scriptedHttp(() => ({ type: 'text/event-stream', body: billedFailure }));
		// What an earlier attempt of the job spent, carried into its retry.
		const meter = new SpendMeter({ pricing, capUsd: 1, spentUsd: 0.5 });
		await expect(
			completeDetailed(
				db,
				{ userId, role: 'chat', messages: [], maxTokens: 100, meter },
				{ provider: anthropicProvider, http: endpoint.http, sleep: noSleep }
			)
		).rejects.toThrow(SpendCapError);
		expect(endpoint.calls()).toBe(0);
		expect(await usageRows()).toHaveLength(0);
	});

	it('counts a non-English prompt high enough for the cap (#1331)', async () => {
		await configure(true);
		const endpoint = scriptedHttp(() => ({ type: 'text/event-stream', body: billedFailure }));
		const prompted = (text: string) =>
			completeDetailed(
				db,
				{
					userId,
					role: 'chat',
					messages: [{ role: 'user', content: text }],
					maxTokens: 1,
					meter: new SpendMeter({
						pricing: { 'chat-model': { prompt: 0.001, completion: 0 } },
						capUsd: 2
					})
				},
				{ provider: anthropicProvider, http: endpoint.http, sleep: noSleep }
			);
		// 3000 CJK characters are about 3000 tokens ($3), not the 750 that
		// chars/4 gives ($0.75), so the request is held.
		await expect(prompted('\u6587'.repeat(3000))).rejects.toThrow(SpendCapError);
		expect(endpoint.calls()).toBe(0);
		// The same length in English is about 750 tokens, and it is sent.
		await expect(prompted('word '.repeat(600))).rejects.toThrow(/Endpoint returned 529/);
		expect(endpoint.calls()).toBeGreaterThan(0);
	});

	it('leaves the ceiling to a caller that holds its own', async () => {
		await configure(true);
		const endpoint = scriptedHttp(() => ({ type: 'text/event-stream', body: billedFailure }));
		const meter = new SpendMeter({ pricing, capUsd: 1, spentUsd: 0.5 });
		await expect(
			completeDetailed(
				db,
				{ userId, role: 'chat', messages: [], maxTokens: 100, meter, mayResend: () => false },
				{ provider: anthropicProvider, http: endpoint.http, sleep: noSleep }
			)
		).rejects.toThrow(/Endpoint returned 529/);
		expect(endpoint.calls()).toBe(1);
	});

	it('gives up on a stream that keeps failing with a server fault after the usual retries', async () => {
		await configure(true);
		const endpoint = scriptedHttp(() => ({
			type: 'text/event-stream',
			body: failingStream({ type: 'api_error', message: 'Internal error' })
		}));
		await expect(
			complete(
				db,
				{ userId, role: 'chat', messages: [] },
				{ provider: anthropicProvider, http: endpoint.http, sleep: noSleep }
			)
		).rejects.toThrow(/Endpoint returned 500: Internal error/);
		expect(endpoint.calls()).toBe(3);
	});

	it('does not retry any other error event partway through the stream', async () => {
		await configure(true);
		const endpoint = scriptedHttp(() => ({
			type: 'text/event-stream',
			body: failingStream({ type: 'invalid_request_error', message: 'Bad request' })
		}));
		await expect(
			complete(
				db,
				{ userId, role: 'chat', messages: [] },
				{ provider: anthropicProvider, http: endpoint.http, sleep: noSleep }
			)
		).rejects.toThrow(/Bad request/);
		expect(endpoint.calls()).toBe(1);
	});

	it('does not retry a 2xx web page in place of a reply', async () => {
		await configure(true);
		const endpoint = scriptedHttp(() => ({
			type: 'text/html',
			body: '<html>Sign in to the network</html>'
		}));
		await expect(
			complete(
				db,
				{ userId, role: 'chat', messages: [] },
				{ provider: anthropicProvider, http: endpoint.http, sleep: noSleep }
			)
		).rejects.toThrow(/text\/html/);
		expect(endpoint.calls()).toBe(1);
	});

	it('still retries a stream cut off before the reply finished', async () => {
		await configure(true);
		let attempt = 0;
		const endpoint = scriptedHttp(() => {
			attempt += 1;
			const opening = [
				{ type: 'message_start', message: { usage: { input_tokens: 5 } } },
				{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
				{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'whole' } }
			];
			return {
				type: 'text/event-stream',
				body: sse(
					attempt === 1
						? opening
						: [
								...opening,
								{ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
								{ type: 'message_stop' }
							]
				)
			};
		});
		const text = await complete(
			db,
			{ userId, role: 'chat', messages: [] },
			{ provider: anthropicProvider, http: endpoint.http, sleep: noSleep }
		);
		expect(text).toBe('whole');
		expect(endpoint.calls()).toBe(2);
	});
});

describe('gateway refusal and paused turns (#1083)', () => {
	const noHttp: HttpRequest = async () => {
		throw new Error('the injected provider should not call the transport');
	};

	// Answers each request with the next canned response.
	function queued(responses: Awaited<ReturnType<Provider['respond']>>[]) {
		const seen: ChatMessage[][] = [];
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'token', text: 'partial' };
				yield { type: 'done', finishReason: 'refusal' };
			},
			async respond(req) {
				seen.push([...req.messages]);
				return responses.shift() ?? { content: '', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		return { provider, seen };
	}

	it('reports a refused reply as a failure, not as an empty answer', async () => {
		await configure(true);
		const { provider } = queued([{ content: '', toolCalls: [], finishReason: 'refusal' }]);
		await expect(
			completeDetailed(db, { userId, role: 'chat', messages: [] }, { provider, http: noHttp })
		).rejects.toThrow(/declined/);
	});

	it('reports a refused round of the tool loop as a failure', async () => {
		await configure(true);
		const { storyId } = await seedStoryScene('Text.');
		const { provider } = queued([{ content: '', toolCalls: [], finishReason: 'refusal' }]);
		await expect(
			completeDetailed(
				db,
				{ userId, storyId, role: 'chat', enableTools: true, messages: [] },
				{ provider, http: noHttp }
			)
		).rejects.toThrow(/declined/);
	});

	it('resumes a paused turn and returns the whole answer', async () => {
		await configure(true);
		const blocks = [{ type: 'text', text: 'First, ' }];
		const { provider, seen } = queued([
			{ content: 'First, ', toolCalls: [], finishReason: 'paused', raw: blocks },
			{ content: 'then done.', toolCalls: [], finishReason: 'stop' }
		]);
		const result = await completeDetailed(
			db,
			{ userId, role: 'chat', messages: [{ role: 'user', content: 'q' }] },
			{ provider, http: noHttp }
		);
		expect(result.content).toBe('First, then done.');
		expect(seen).toHaveLength(2);
		expect(seen[1].at(-1)).toEqual({ role: 'assistant', content: 'First, ', raw: blocks });
	});

	it('asks the caller before resuming a paused turn, as before a retry', async () => {
		await configure(true);
		const paused = { content: 'x', toolCalls: [], finishReason: 'paused' as const, raw: [] };
		const { provider, seen } = queued([paused, { content: 'y', toolCalls: [] }]);
		await expect(
			completeDetailed(
				db,
				{ userId, role: 'chat', messages: [], mayResend: () => false },
				{ provider, http: noHttp }
			)
		).rejects.toThrow(/stopped partway/);
		expect(seen).toHaveLength(1);

		const { storyId } = await seedStoryScene('Text.');
		const tools = queued([paused, { content: 'y', toolCalls: [] }]);
		await expect(
			completeDetailed(
				db,
				{ userId, storyId, role: 'chat', enableTools: true, messages: [], mayResend: () => false },
				{ provider: tools.provider, http: noHttp }
			)
		).rejects.toThrow(/stopped partway/);
		expect(tools.seen).toHaveLength(1);
	});

	// With the prompt priced at nothing, a request at a 100-token reply could
	// cost $1.00: the first fits under $1.05, the next does not once the first
	// billed $0.07 (#1331).
	const capPricing = { 'chat-model': { prompt: 0, completion: 0.01 } };
	const billed = { promptTokens: 40, completionTokens: 7 };

	it('does not resume a paused turn that could pass the spend cap (#1331)', async () => {
		await configure(true);
		const paused = {
			content: 'x',
			toolCalls: [],
			finishReason: 'paused' as const,
			raw: [],
			usage: billed
		};
		const { provider, seen } = queued([paused, { content: 'y', toolCalls: [] }]);
		const meter = new SpendMeter({ pricing: capPricing, capUsd: 1.05 });
		await expect(
			completeDetailed(
				db,
				{ userId, role: 'chat', messages: [], maxTokens: 100, meter },
				{ provider, http: noHttp }
			)
		).rejects.toThrow(SpendCapError);
		expect(seen).toHaveLength(1);

		const { storyId } = await seedStoryScene('Text.');
		const tools = queued([paused, { content: 'y', toolCalls: [] }]);
		await expect(
			completeDetailed(
				db,
				{
					userId,
					storyId,
					role: 'chat',
					enableTools: true,
					messages: [],
					maxTokens: 100,
					meter: new SpendMeter({ pricing: capPricing, capUsd: 1.05 })
				},
				{ provider: tools.provider, http: noHttp }
			)
		).rejects.toThrow(SpendCapError);
		expect(tools.seen).toHaveLength(1);

		// Under a cap it fits, the turn resumes as before.
		const roomy = queued([paused, { content: 'y', toolCalls: [] }]);
		const result = await completeDetailed(
			db,
			{
				userId,
				role: 'chat',
				messages: [],
				maxTokens: 100,
				meter: new SpendMeter({ pricing: capPricing, capUsd: 100 })
			},
			{ provider: roomy.provider, http: noHttp }
		);
		expect(result.content).toBe('xy');
		expect(roomy.seen).toHaveLength(2);
	});

	it('does not retry a cut-off tool round that could pass the spend cap (#1331)', async () => {
		await configure(true);
		const { storyId } = await seedStoryScene('Text.');
		const { provider, seen } = queued([
			{ content: 'Half', toolCalls: [], finishReason: 'length', usage: billed },
			{ content: 'Whole.', toolCalls: [] }
		]);
		await expect(
			completeDetailed(
				db,
				{
					userId,
					storyId,
					role: 'chat',
					enableTools: true,
					messages: [],
					maxTokens: 100,
					meter: new SpendMeter({ pricing: capPricing, capUsd: 1.05 })
				},
				{ provider, http: noHttp }
			)
		).rejects.toThrow(SpendCapError);
		expect(seen).toHaveLength(1);
	});

	it('resumes a paused round of the tool loop', async () => {
		await configure(true);
		const { storyId } = await seedStoryScene('Text.');
		const { provider, seen } = queued([
			{ content: 'Looking. ', toolCalls: [], finishReason: 'paused', raw: [] },
			{ content: 'Found it.', toolCalls: [], finishReason: 'stop' }
		]);
		const result = await completeDetailed(
			db,
			{ userId, storyId, role: 'chat', enableTools: true, messages: [] },
			{ provider, http: noHttp }
		);
		expect(result.content).toBe('Looking. Found it.');
		expect(seen).toHaveLength(2);
	});

	it('allows the pause resumes again in each round of the tool loop', async () => {
		await configure(true);
		const { storyId, sceneId } = await seedStoryScene('Text.');
		const paused = { content: 'x', toolCalls: [], finishReason: 'paused' as const, raw: [] };
		const read = (id: string) => ({
			content: '',
			toolCalls: [{ id, name: 'get_scene', arguments: JSON.stringify({ sceneId }) }]
		});
		// A pause in each of three rounds: no one round pauses more than it may.
		const { provider, seen } = queued([
			paused,
			read('c1'),
			paused,
			read('c2'),
			paused,
			{ content: 'Done.', toolCalls: [], finishReason: 'stop' }
		]);
		const result = await completeDetailed(
			db,
			{ userId, storyId, role: 'chat', enableTools: true, messages: [] },
			{ provider, http: noHttp }
		);
		expect(result.content).toBe('xDone.');
		expect(seen).toHaveLength(6);
	});

	it('gives up on a turn that keeps pausing', async () => {
		await configure(true);
		const paused = { content: 'x', toolCalls: [], finishReason: 'paused' as const, raw: [] };
		const { provider, seen } = queued([paused, paused, paused, paused]);
		await expect(
			completeDetailed(db, { userId, role: 'chat', messages: [] }, { provider, http: noHttp })
		).rejects.toThrow(/stopped partway/);
		expect(seen).toHaveLength(3);
	});

	it('ends a refused stream with an error instead of done', async () => {
		await configure(true);
		const { provider } = queued([]);
		const events: StreamEvent[] = [];
		for await (const event of stream(
			db,
			{ userId, role: 'chat', messages: [] },
			{ provider, http: noHttp }
		)) {
			events.push(event);
		}
		expect(events).toEqual([
			{ type: 'token', text: 'partial' },
			{ type: 'error', message: 'The model declined to answer this request.' }
		]);
	});

	it('keeps the text of a paused stream instead of discarding it', async () => {
		await configure(true);
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'token', text: 'Partly there.' };
				yield { type: 'done', finishReason: 'paused' };
			},
			async respond() {
				return { content: '', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		const events: StreamEvent[] = [];
		for await (const event of stream(
			db,
			{ userId, role: 'chat', messages: [] },
			{ provider, http: noHttp }
		)) {
			events.push(event);
		}
		expect(events).toEqual([
			{ type: 'token', text: 'Partly there.' },
			{ type: 'done', finishReason: 'paused' }
		]);
	});
});
