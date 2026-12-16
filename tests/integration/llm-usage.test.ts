import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

process.env.APP_SECRET = process.env.APP_SECRET || 'llm-usage-test-secret';

import {
	withBilledUsage,
	type HttpRequest,
	type Provider
} from '../../src/lib/server/llm/providers/types';
import { saveModelPricing, saveAccountLlmConfig } from './llm-seed';
import { seedEmbeddings } from './seed';

const { accountLlmView } = await import('../../src/lib/server/llm/config');
const { WEB_SEARCH_FEE_USD, cacheReadRate, usageRowCostUsd } =
	await import('../../src/lib/assistant-cost');
const { complete, completeDetailed, stream } = await import('../../src/lib/server/llm/gateway');
const { recentAssistantUsage, recordAssistantUsage } =
	await import('../../src/lib/server/llm/usage');

let pool: pg.Pool;
let db: Database;
let userId: string;

const noHttp: HttpRequest = async () => {
	throw new Error('the injected provider should not call the transport');
};

async function configure() {
	await saveAccountLlmConfig(db, userId, {
		enabled: true,
		assistantName: '',
		persona: 'balanced',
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
	await pool.query('truncate table assistant_usage, app_settings, users cascade');
	const [user] = await db
		.insert(users)
		.values({ email: 'w@example.com', displayName: 'Wren', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	userId = user.id;
});

afterAll(async () => {
	await pool.end();
});

describe('gateway usage recording', () => {
	it('logs a row with the token counts a buffered turn reported', async () => {
		await configure();
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				return {
					content: 'ok',
					toolCalls: [],
					usage: { promptTokens: 100, completionTokens: 20 }
				};
			},
			async listModels() {
				return [];
			}
		};
		await complete(db, { userId, role: 'chat', messages: [] }, { provider, http: noHttp });
		const summary = await recentAssistantUsage(db, userId);
		expect(summary.recent).toHaveLength(1);
		expect(summary.recent[0]).toMatchObject({
			role: 'chat',
			model: 'chat-model',
			promptTokens: 100,
			completionTokens: 20
		});
		expect(summary.totals).toEqual({
			requests: 1,
			promptTokens: 100,
			completionTokens: 20,
			estimatedRequests: 0,
			webSearchRequests: 0
		});
	});

	it('consumes the streamed usage frame: logged, never forwarded', async () => {
		await configure();
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'token', text: 'hi' };
				yield { type: 'usage', usage: { promptTokens: 7, completionTokens: 1 } };
				yield { type: 'done' };
			},
			async respond() {
				return { content: '', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		const events = [];
		for await (const event of stream(
			db,
			{ userId, role: 'chat', messages: [] },
			{ provider, http: noHttp }
		)) {
			events.push(event);
		}
		expect(events).toEqual([{ type: 'token', text: 'hi' }, { type: 'done' }]);
		const summary = await recentAssistantUsage(db, userId);
		expect(summary.recent[0]).toMatchObject({ promptTokens: 7, completionTokens: 1 });
	});

	it('still logs the request when the endpoint reported no counts', async () => {
		await configure();
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				return { content: 'ok', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		await complete(db, { userId, role: 'chat', messages: [] }, { provider, http: noHttp });
		const summary = await recentAssistantUsage(db, userId);
		expect(summary.recent[0]).toMatchObject({ promptTokens: null, completionTokens: null });
		expect(summary.totals.requests).toBe(1);
	});

	// The chat route stops reading at done (and at error), so the generator
	// never runs past its loop; the row must land anyway.
	it('logs a streamed turn whose caller stops reading at done (#1102)', async () => {
		await configure();
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'token', text: 'hi' };
				yield { type: 'usage', usage: { promptTokens: 7, completionTokens: 1 } };
				yield { type: 'done' };
				yield { type: 'token', text: 'never read' };
			},
			async respond() {
				return { content: '', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		for await (const event of stream(
			db,
			{ userId, role: 'chat', messages: [] },
			{ provider, http: noHttp }
		)) {
			if (event.type === 'done') break;
		}
		const summary = await recentAssistantUsage(db, userId);
		expect(summary.recent).toHaveLength(1);
		expect(summary.recent[0]).toMatchObject({ promptTokens: 7, completionTokens: 1 });
	});

	it('logs a streamed turn that was cancelled partway (#1102)', async () => {
		await configure();
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'token', text: 'hi' };
				throw Object.assign(new Error('aborted'), { name: 'AbortError' });
			},
			async respond() {
				return { content: '', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		};
		await expect(async () => {
			for await (const event of stream(
				db,
				{ userId, role: 'chat', messages: [] },
				{ provider, http: noHttp }
			)) {
				void event;
			}
		}).rejects.toThrow('aborted');
		const summary = await recentAssistantUsage(db, userId);
		expect(summary.recent).toHaveLength(1);
		expect(summary.recent[0]).toMatchObject({ promptTokens: null, completionTokens: null });
	});

	it('marks an estimated attempt in the log, apart from reported counts (#1116)', async () => {
		await configure();
		let attempts = 0;
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				attempts += 1;
				if (attempts === 1) {
					throw withBilledUsage(new Error('Endpoint returned 529: overloaded'), {
						promptTokens: 50,
						completionTokens: 16384,
						estimated: true
					});
				}
				return {
					content: 'ok',
					toolCalls: [],
					usage: { promptTokens: 50, completionTokens: 10, webSearchRequests: 2 }
				};
			},
			async listModels() {
				return [];
			}
		};
		await complete(
			db,
			{ userId, role: 'chat', messages: [] },
			{ provider, http: noHttp, sleep: async () => {} }
		);
		const summary = await recentAssistantUsage(db, userId);
		const [reported, estimated] = summary.recent;
		expect(estimated).toMatchObject({ completionTokens: 16384, estimated: true });
		expect(reported).toMatchObject({
			completionTokens: 10,
			estimated: false,
			webSearchRequests: 2
		});
		expect(summary.totals).toMatchObject({
			requests: 2,
			estimatedRequests: 1,
			webSearchRequests: 2
		});
	});

	it('sums the cache shares of a failed attempt and its retry', async () => {
		await configure();
		let attempts = 0;
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				attempts += 1;
				if (attempts === 1) {
					throw withBilledUsage(new Error('Endpoint returned 529: overloaded'), {
						promptTokens: 100,
						completionTokens: 1,
						cacheWriteTokens: 80,
						cacheWrite1hTokens: 50
					});
				}
				return {
					content: 'ok',
					toolCalls: [],
					usage: {
						promptTokens: 100,
						completionTokens: 10,
						cachedPromptTokens: 70,
						cacheWriteTokens: 20,
						cacheWrite1hTokens: 5
					}
				};
			},
			async listModels() {
				return [];
			}
		};
		const result = await completeDetailed(
			db,
			{ userId, role: 'chat', messages: [] },
			{ provider, http: noHttp, sleep: async () => {} }
		);
		expect(result.usage).toEqual({
			promptTokens: 200,
			completionTokens: 11,
			cachedPromptTokens: 70,
			cacheWriteTokens: 100,
			cacheWrite1hTokens: 55
		});
	});
});

// Structured logs are the only output here; the tests read them off stdout.
function captureLogs(): { lines: () => Record<string, unknown>[]; restore: () => void } {
	const captured: Record<string, unknown>[] = [];
	const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
		if (typeof line === 'string' && line.startsWith('{')) {
			captured.push(JSON.parse(line) as Record<string, unknown>);
		}
	});
	return { lines: () => captured, restore: () => spy.mockRestore() };
}

describe('estimate-vs-actual token accounting', () => {
	it('logs the estimate against the endpoint report for a turn that had one', async () => {
		await configure();
		const provider: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond() {
				return {
					content: 'ok',
					toolCalls: [],
					usage: { promptTokens: 100, completionTokens: 20 }
				};
			},
			async listModels() {
				return [];
			}
		};
		const logs = captureLogs();
		try {
			await complete(
				db,
				{ userId, role: 'chat', messages: [{ role: 'user', content: 'hello there' }] },
				{ provider, http: noHttp }
			);
		} finally {
			logs.restore();
		}
		const line = logs.lines().find((l) => l.event === 'assistant.usage.estimate');
		expect(line).toBeDefined();
		expect(line).toMatchObject({ model: 'chat-model', actual: 100 });
		// The persona prompt alone puts the estimate well above zero, and the
		// logged ratio is the two counts divided.
		const estimated = line!.estimated as number;
		expect(estimated).toBeGreaterThan(0);
		expect(line!.ratio).toBe(Math.round((estimated / 100) * 100) / 100);
		// The row itself is unchanged: no estimate column, phase one is logs only.
		const summary = await recentAssistantUsage(db, userId);
		expect(summary.recent[0]).toMatchObject({ promptTokens: 100, completionTokens: 20 });
	});

	it('logs nothing when the endpoint reported no prompt tokens', async () => {
		const logs = captureLogs();
		try {
			await recordAssistantUsage(db, { userId, role: 'chat', model: 'm', usage: undefined });
			await recordAssistantUsage(db, {
				userId,
				role: 'chat',
				model: 'm',
				usage: { promptTokens: 0, completionTokens: 4 },
				estimatedPromptTokens: 40
			});
		} finally {
			logs.restore();
		}
		expect(logs.lines().some((l) => l.event === 'assistant.usage.estimate')).toBe(false);
	});

	it('reports the ratio of estimate to report', async () => {
		const logs = captureLogs();
		try {
			await recordAssistantUsage(db, {
				userId,
				role: 'chat',
				model: 'm',
				usage: { promptTokens: 500, completionTokens: 10 },
				estimatedPromptTokens: 425
			});
		} finally {
			logs.restore();
		}
		expect(logs.lines().find((l) => l.event === 'assistant.usage.estimate')).toMatchObject({
			model: 'm',
			estimated: 425,
			actual: 500,
			ratio: 0.85
		});
	});
});

describe('recordAssistantUsage and the connection profile', () => {
	it('keeps the row, with no profile, when the profile was deleted while the request ran', async () => {
		const profileId = await seedEmbeddings(db, userId);
		const usage = { promptTokens: 10, completionTokens: 0 };
		await recordAssistantUsage(db, { userId, role: 'embeddings', model: 'm', profileId, usage });
		await pool.query(`delete from connection_profiles where id = $1`, [profileId]);
		await recordAssistantUsage(db, { userId, role: 'embeddings', model: 'm', profileId, usage });
		const { rows } = await pool.query(
			`select profile_id from assistant_usage where user_id = $1 order by created_at`,
			[userId]
		);
		// The first row's profile is cleared by the foreign key, the second written without one.
		expect(rows).toEqual([{ profile_id: null }, { profile_id: null }]);
	});

	it('keeps the row when the profile is deleted while the row is written', async () => {
		const profileId = await seedEmbeddings(db, userId);
		const other = await pool.connect();
		try {
			await other.query('begin');
			await other.query(`delete from connection_profiles where id = $1`, [profileId]);
			const { rows: me } = await other.query('select pg_backend_pid() as pid');
			const recording = recordAssistantUsage(db, {
				userId,
				role: 'embeddings',
				model: 'm',
				profileId,
				usage: { promptTokens: 10, completionTokens: 0 }
			});
			// The foreign key check waits on the delete, then fails once it commits.
			let blocked = false;
			for (let i = 0; i < 200 && !blocked; i++) {
				const { rows } = await pool.query(
					`select count(*)::int as n from pg_stat_activity
					 where datname = current_database() and $1 = any(pg_blocking_pids(pid))`,
					[me[0].pid]
				);
				blocked = rows[0].n > 0;
				if (!blocked) await new Promise((resolve) => setTimeout(resolve, 10));
			}
			await other.query('commit');
			expect(blocked).toBe(true);
			await recording;
		} finally {
			other.release();
		}
		const { rows } = await pool.query(`select profile_id from assistant_usage where user_id = $1`, [
			userId
		]);
		expect(rows).toEqual([{ profile_id: null }]);
	});
});

describe('recentAssistantUsage', () => {
	it('sums thirty-day totals per model for cost estimates', async () => {
		await recordAssistantUsage(db, {
			userId,
			role: 'chat',
			model: 'a',
			usage: { promptTokens: 10, completionTokens: 2 }
		});
		await recordAssistantUsage(db, {
			userId,
			role: 'coauthor',
			model: 'a',
			usage: {
				promptTokens: 30,
				completionTokens: 8,
				cachedPromptTokens: 4,
				cacheWriteTokens: 20,
				cacheWrite1hTokens: 12
			}
		});
		await recordAssistantUsage(db, {
			userId,
			role: 'chat',
			model: 'b',
			usage: { promptTokens: 5, completionTokens: 1 }
		});
		const summary = await recentAssistantUsage(db, userId);
		expect(summary.totals).toEqual({
			requests: 3,
			promptTokens: 45,
			completionTokens: 11,
			estimatedRequests: 0,
			webSearchRequests: 0
		});
		expect(summary.byModel.sort((x, y) => x.model.localeCompare(y.model))).toEqual([
			{
				provider: null,
				model: 'a',
				promptTokens: 40,
				completionTokens: 10,
				cachedPromptTokens: 4,
				cacheWriteTokens: 20,
				cacheWrite1hTokens: 12,
				webSearchRequests: 0,
				price: null,
				unreported: 0
			},
			{
				provider: null,
				model: 'b',
				promptTokens: 5,
				completionTokens: 1,
				cachedPromptTokens: 0,
				cacheWriteTokens: 0,
				cacheWrite1hTokens: 0,
				webSearchRequests: 0,
				price: null,
				unreported: 0
			}
		]);
	});

	it('keeps the cache shares on a row, and null where none were reported (#1274)', async () => {
		await recordAssistantUsage(db, {
			userId,
			role: 'chat',
			model: 'a',
			usage: { promptTokens: 10, completionTokens: 2 }
		});
		await recordAssistantUsage(db, {
			userId,
			role: 'chat',
			model: 'a',
			usage: {
				promptTokens: 100,
				completionTokens: 5,
				cachedPromptTokens: 30,
				cacheWriteTokens: 60,
				cacheWrite1hTokens: 60
			}
		});
		const { recent } = await recentAssistantUsage(db, userId);
		expect(recent[0]).toMatchObject({
			promptTokens: 100,
			cachedPromptTokens: 30,
			cacheWriteTokens: 60,
			cacheWrite1hTokens: 60
		});
		expect(recent[1]).toMatchObject({
			cachedPromptTokens: null,
			cacheWriteTokens: null,
			cacheWrite1hTokens: null
		});
	});

	it('prices a model whose rows reported no counts as unknown, not free', async () => {
		const price = { prompt: 0.001, completion: 0.002 };
		await recordAssistantUsage(db, { userId, role: 'chat', model: 'silent', price });
		await recordAssistantUsage(db, { userId, role: 'chat', model: 'silent', price });
		await recordAssistantUsage(db, {
			userId,
			role: 'chat',
			model: 'counted',
			price,
			usage: { promptTokens: 1000, completionTokens: 0 }
		});
		await recordAssistantUsage(db, { userId, role: 'chat', model: 'counted', price });
		const { byModel } = await recentAssistantUsage(db, userId);
		const silent = byModel.find((row) => row.model === 'silent')!;
		expect(silent).toMatchObject({ promptTokens: null, completionTokens: null });
		expect(usageRowCostUsd({}, silent)).toBeNull();
		// A group with some counts sums the ones it has.
		const counted = byModel.find((row) => row.model === 'counted')!;
		expect(counted).toMatchObject({ promptTokens: 1000, completionTokens: 0, unreported: 1 });
		expect(usageRowCostUsd({}, counted)).toBeCloseTo(1, 10);
		expect(silent.unreported).toBe(2);
	});

	it('pages fifty at a time, newest first', async () => {
		for (let i = 0; i < 55; i++) {
			await recordAssistantUsage(db, {
				userId,
				role: 'chat',
				model: `m${i}`,
				usage: { promptTokens: i, completionTokens: 0 }
			});
		}
		const first = await recentAssistantUsage(db, userId, 0);
		expect(first.recent).toHaveLength(50);
		expect(first.page).toBe(0);
		expect(first.hasMore).toBe(true);
		const second = await recentAssistantUsage(db, userId, 1);
		expect(second.recent).toHaveLength(5);
		expect(second.hasMore).toBe(false);
		// No overlap between pages; totals are page-independent.
		const ids = new Set([...first.recent, ...second.recent].map((r) => r.id));
		expect(ids.size).toBe(55);
		expect(second.totals.requests).toBe(55);
		// A page past the end is empty, and a negative page clamps to the first.
		expect((await recentAssistantUsage(db, userId, 9)).recent).toHaveLength(0);
		expect((await recentAssistantUsage(db, userId, -3)).page).toBe(0);
		// A huge page number is an empty page, not an offset Postgres refuses.
		const far = await recentAssistantUsage(db, userId, 1e20);
		expect(far).toMatchObject({ recent: [], hasMore: false });
		expect(far.totals.requests).toBe(55);
	});

	it('only counts the requesting user', async () => {
		const [other] = await db
			.insert(users)
			.values({ email: 'o@example.com', displayName: 'O', passwordHash: 'x', role: 'user' })
			.returning({ id: users.id });
		await recordAssistantUsage(db, {
			userId: other.id,
			role: 'chat',
			model: 'a',
			usage: { promptTokens: 9, completionTokens: 9 }
		});
		const summary = await recentAssistantUsage(db, userId);
		expect(summary.totals.requests).toBe(0);
		expect(summary.recent).toHaveLength(0);
	});
});

describe('usage provider (#1373)', () => {
	const cachedProvider: Provider = {
		async *chatStream() {
			yield { type: 'done' };
		},
		async respond() {
			return {
				content: 'ok',
				toolCalls: [],
				usage: { promptTokens: 1000, completionTokens: 0, cachedPromptTokens: 1000 }
			};
		},
		async listModels() {
			return [];
		}
	};
	const pricing = { 'chat-model': { prompt: 0.001, completion: 0.002 } };

	async function configureProvider(provider: 'deepseek' | 'custom') {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			provider,
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'chat-model' },
			toolCallBudget: 8
		});
	}

	it('records the provider the request went to', async () => {
		await configureProvider('deepseek');
		await complete(
			db,
			{ userId, role: 'chat', messages: [] },
			{ provider: cachedProvider, http: noHttp }
		);
		const { recent, byModel } = await recentAssistantUsage(db, userId);
		expect(recent[0]).toMatchObject({ provider: 'deepseek', model: 'chat-model' });
		expect(byModel).toEqual([expect.objectContaining({ provider: 'deepseek' })]);
	});

	it('records the connection the request went through (#2415)', async () => {
		await configureProvider('deepseek');
		await complete(
			db,
			{ userId, role: 'chat', messages: [] },
			{ provider: cachedProvider, http: noHttp }
		);
		const [{ profileName }] = (await recentAssistantUsage(db, userId)).recent;
		expect(profileName).toBe('Assistant - DeepSeek');
	});

	it('prices a row by its recorded provider after the saved one changes', async () => {
		await configureProvider('deepseek');
		await complete(
			db,
			{ userId, role: 'chat', messages: [] },
			{ provider: cachedProvider, http: noHttp }
		);
		await configureProvider('custom');
		const view = await accountLlmView(db, userId);
		expect(view.provider).toBe('custom');
		const { recent, byModel } = await recentAssistantUsage(db, userId);
		const deepseekCost = 1000 * 0.001 * cacheReadRate('deepseek');
		expect(usageRowCostUsd(pricing, recent[0], view.provider)).toBeCloseTo(deepseekCost, 10);
		expect(usageRowCostUsd(pricing, byModel[0], view.provider)).toBeCloseTo(deepseekCost, 10);
	});

	it('stores the price in force on each row, so a later switch does not reprice it (#1520)', async () => {
		await configureProvider('deepseek');
		await saveModelPricing(db, userId, pricing);
		await complete(
			db,
			{ userId, role: 'chat', messages: [] },
			{ provider: cachedProvider, http: noHttp }
		);
		// A switch replaces the discovered prices, here with a dearer one. The
		// first save resets the model picks; the second puts the model back.
		await configureProvider('custom');
		await configureProvider('custom');
		const dearer = { 'chat-model': { prompt: 0.1, completion: 0.2 } };
		await saveModelPricing(db, userId, dearer);
		await complete(
			db,
			{ userId, role: 'chat', messages: [] },
			{ provider: cachedProvider, http: noHttp }
		);
		const view = await accountLlmView(db, userId);
		const { recent, byModel } = await recentAssistantUsage(db, userId);
		const old = recent.find((row) => row.provider === 'deepseek')!;
		expect(old.price).toEqual(pricing['chat-model']);
		const oldCost = 1000 * 0.001 * cacheReadRate('deepseek');
		expect(usageRowCostUsd(dearer, old, view.provider)).toBeCloseTo(oldCost, 10);
		// The sums keep rows sent at different prices apart.
		expect(byModel).toHaveLength(2);
		const oldSum = byModel.find((row) => row.provider === 'deepseek')!;
		expect(usageRowCostUsd(dearer, oldSum, view.provider)).toBeCloseTo(oldCost, 10);
		const newSum = byModel.find((row) => row.provider === 'custom')!;
		expect(usageRowCostUsd({}, newSum, view.provider)).toBeCloseTo(1000 * 0.1, 10);
	});

	it('keeps rows at the same model and provider apart when their prices differ', async () => {
		for (const prompt of [0.001, 0.002]) {
			await recordAssistantUsage(db, {
				userId,
				role: 'chat',
				provider: 'custom',
				model: 'chat-model',
				price: { prompt, completion: 0 },
				usage: { promptTokens: 1000, completionTokens: 0 }
			});
		}
		const { byModel } = await recentAssistantUsage(db, userId);
		expect(byModel).toHaveLength(2);
		const total = byModel.reduce((sum, row) => sum + (usageRowCostUsd({}, row) ?? 0), 0);
		expect(total).toBeCloseTo(3, 10);
	});

	it('pins the search fee on a row that searched, and leaves the price null without one', async () => {
		await recordAssistantUsage(db, {
			userId,
			role: 'reviewer',
			provider: 'anthropic',
			model: 'chat-model',
			price: pricing['chat-model'],
			usage: { promptTokens: 1000, completionTokens: 0, webSearchRequests: 2 }
		});
		await recordAssistantUsage(db, {
			userId,
			role: 'chat',
			model: 'unpriced',
			usage: { promptTokens: 1, completionTokens: 0 }
		});
		const { recent } = await recentAssistantUsage(db, userId);
		const searched = recent.find((row) => row.model === 'chat-model')!;
		expect(searched.price).toEqual({ ...pricing['chat-model'], webSearch: WEB_SEARCH_FEE_USD });
		expect(usageRowCostUsd({}, searched)).toBeCloseTo(1 + 2 * WEB_SEARCH_FEE_USD, 10);
		expect(recent.find((row) => row.model === 'unpriced')!.price).toBeNull();
	});

	it('prices a row with no recorded provider by the saved one', async () => {
		await recordAssistantUsage(db, {
			userId,
			role: 'chat',
			model: 'chat-model',
			usage: { promptTokens: 1000, completionTokens: 0, cachedPromptTokens: 1000 }
		});
		await recordAssistantUsage(db, {
			userId,
			role: 'chat',
			provider: 'anthropic',
			model: 'chat-model',
			usage: { promptTokens: 1000, completionTokens: 0, cachedPromptTokens: 1000 }
		});
		const { recent, byModel } = await recentAssistantUsage(db, userId);
		const legacy = recent.find((row) => row.provider === null)!;
		expect(usageRowCostUsd(pricing, legacy, 'openai')).toBeCloseTo(
			1000 * 0.001 * cacheReadRate('openai'),
			10
		);
		// The sums keep the two providers apart, so each is priced at its own rate.
		expect(byModel).toHaveLength(2);
	});
});
