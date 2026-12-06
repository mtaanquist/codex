import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

process.env.APP_SECRET = process.env.APP_SECRET || 'llm-models-test-secret';

import type { ModelMap } from '../../src/lib/server/llm/config';
import type { Provider } from '../../src/lib/server/llm/providers/types';

const { saveAccountLlmConfig } = await import('../../src/lib/server/llm/config');
const { discoverModels, testAccountConnection } = await import('../../src/lib/server/llm/models');

let pool: pg.Pool;
let db: Database;
let userId: string;

// A provider that answers discovery and a test ping; the transport is never
// touched because both are injected.
const stub: Provider = {
	async *chatStream() {
		yield { type: 'done' };
	},
	async respond() {
		return { content: 'Hello, I can read you.', toolCalls: [] };
	},
	async listModels() {
		return [{ id: 'gemma2' }, { id: 'llama3.1:8b' }];
	}
};
const noHttp = async () => {
	throw new Error('the injected provider should not call the transport');
};

async function configure(endpoint: string, models: ModelMap) {
	await saveAccountLlmConfig(db, userId, {
		enabled: false,
		assistantName: '',
		persona: 'balanced',
		endpoint,
		apiKey: endpoint ? 'sk' : '',
		models,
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
	await pool.query('truncate table app_settings, users cascade');
	const [user] = await db
		.insert(users)
		.values({ email: 'w@example.com', displayName: 'Wren', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	userId = user.id;
});

afterAll(async () => {
	await pool.end();
});

describe('discoverModels', () => {
	it('lists the endpoint models, even before the master toggle is on', async () => {
		await configure('https://api.example.com/v1', {});
		const result = await discoverModels(db, userId, { provider: stub, http: noHttp });
		expect(result).toEqual({
			ok: true,
			models: [{ id: 'gemma2' }, { id: 'llama3.1:8b' }],
			provider: 'custom',
			endpoint: 'https://api.example.com/v1'
		});
	});

	it('snapshots reported prices and clears them when a discovery has none', async () => {
		const priced: Provider = {
			...stub,
			async listModels() {
				return [{ id: 'paid', pricing: { prompt: 0.000003, completion: 0.000015 } }];
			}
		};
		await configure('https://openrouter.ai/api/v1', {});
		await discoverModels(db, userId, { provider: priced, http: noHttp });
		const { accountLlmView } = await import('../../src/lib/server/llm/config');
		expect((await accountLlmView(db, userId)).modelPricing).toEqual({
			paid: { prompt: 0.000003, completion: 0.000015 }
		});
		// A later discovery from an endpoint without prices clears the snapshot.
		await discoverModels(db, userId, { provider: stub, http: noHttp });
		expect((await accountLlmView(db, userId)).modelPricing).toBeUndefined();
	});

	it('keeps a reported cache read price with the snapshot, for the spend meter', async () => {
		const cached: Provider = {
			...stub,
			async listModels() {
				return [
					{ id: 'cached', pricing: { prompt: 0.000003, completion: 0.000015, cacheRead: 3e-7 } }
				];
			}
		};
		await configure('https://openrouter.ai/api/v1', {});
		await discoverModels(db, userId, { provider: cached, http: noHttp });
		const { resolveLlmConfig } = await import('../../src/lib/server/llm/config');
		const { config } = await resolveLlmConfig(db, userId);
		expect(config.modelPricing).toEqual({
			cached: { prompt: 0.000003, completion: 0.000015, cacheRead: 3e-7 }
		});
	});

	it('snapshots reported context windows and clears them when a discovery has none', async () => {
		const withContext: Provider = {
			...stub,
			async listModels() {
				return [{ id: 'big', contextLength: 200000 }, { id: 'unknown' }];
			}
		};
		await configure('https://openrouter.ai/api/v1', {});
		await discoverModels(db, userId, { provider: withContext, http: noHttp });
		const { accountLlmView } = await import('../../src/lib/server/llm/config');
		expect((await accountLlmView(db, userId)).modelContext).toEqual({ big: 200000 });
		// An endpoint that reports no windows clears the snapshot.
		await discoverModels(db, userId, { provider: stub, http: noHttp });
		expect((await accountLlmView(db, userId)).modelContext).toBeUndefined();
	});

	// #1983: the endpoint changed while the catalogue was being fetched, so
	// what it reports is the old endpoint's.
	it('stores nothing when the endpoint moved while it was asking', async () => {
		await configure('https://host-a.example.com/v1', {});
		const moving: Provider = {
			...stub,
			async listModels() {
				await saveAccountLlmConfig(db, userId, { endpoint: 'https://host-b.example.com/v1' });
				return [
					{ id: 'paid', pricing: { prompt: 0.000003, completion: 0.000015 }, contextLength: 8000 }
				];
			}
		};
		const result = await discoverModels(db, userId, { provider: moving, http: noHttp });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toMatch(/discover models again/i);
		const { accountLlmView } = await import('../../src/lib/server/llm/config');
		const view = await accountLlmView(db, userId);
		expect(view.endpoint).toBe('https://host-b.example.com/v1');
		expect(view.modelPricing).toBeUndefined();
		expect(view.modelContext).toBeUndefined();
	});

	it('stores nothing when the provider changed while it was asking', async () => {
		await configure('https://host-a.example.com/v1', {});
		const switching: Provider = {
			...stub,
			async listModels() {
				await saveAccountLlmConfig(db, userId, { provider: 'anthropic' });
				return [{ id: 'paid', pricing: { prompt: 0.000003, completion: 0.000015 } }];
			}
		};
		const result = await discoverModels(db, userId, { provider: switching, http: noHttp });
		expect(result.ok).toBe(false);
		const { accountLlmView } = await import('../../src/lib/server/llm/config');
		expect((await accountLlmView(db, userId)).modelPricing).toBeUndefined();
	});

	it('stores the answer when only the path changed while it was asking', async () => {
		await configure('https://host-a.example.com/v1', {});
		const repathing: Provider = {
			...stub,
			async listModels() {
				await saveAccountLlmConfig(db, userId, { endpoint: 'https://host-a.example.com/api/v1' });
				return [{ id: 'paid', pricing: { prompt: 0.000003, completion: 0.000015 } }];
			}
		};
		const result = await discoverModels(db, userId, { provider: repathing, http: noHttp });
		expect(result.ok).toBe(true);
		const { accountLlmView } = await import('../../src/lib/server/llm/config');
		expect((await accountLlmView(db, userId)).modelPricing).toEqual({
			paid: { prompt: 0.000003, completion: 0.000015 }
		});
	});

	it('asks for an endpoint when none is configured', async () => {
		await configure('', {});
		const result = await discoverModels(db, userId, { provider: stub, http: noHttp });
		expect(result.ok).toBe(false);
	});

	it('fails gracefully when the endpoint is blocked by the egress guard', async () => {
		await configure('http://127.0.0.1:9/v1', {});
		const result = await discoverModels(db, userId); // real provider + egress
		expect(result.ok).toBe(false);
		if (!result.ok)
			expect(result.reason.toLowerCase()).toMatch(/not allowed to connect to 127\.0\.0\.1/);
	});
});

describe('testAccountConnection', () => {
	it("returns the model's reply", async () => {
		await configure('https://api.example.com/v1', { chat: 'llama3.1:8b' });
		const result = await testAccountConnection(db, userId, undefined, {
			provider: stub,
			http: noHttp
		});
		expect(result).toEqual({ ok: true, reply: 'Hello, I can read you.' });
	});

	it('uses an explicitly chosen model over the configured default', async () => {
		await configure('https://api.example.com/v1', { chat: 'default-model' });
		let askedModel = '';
		const capturing: Provider = {
			...stub,
			async respond(req) {
				askedModel = req.model;
				return { content: 'ok', toolCalls: [] };
			}
		};
		await testAccountConnection(db, userId, 'gemma2', { provider: capturing, http: noHttp });
		expect(askedModel).toBe('gemma2');
	});

	it("sends the account's extra request parameters, so the test covers them", async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: false,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'llama3.1:8b' },
			extraParams: { top_p: 0.9 },
			toolCallBudget: 8
		});
		let sent: Record<string, unknown> | undefined;
		const capturing: Provider = {
			...stub,
			async respond(req) {
				sent = req.extraParams;
				return { content: 'ok', toolCalls: [] };
			}
		};
		await testAccountConnection(db, userId, undefined, { provider: capturing, http: noHttp });
		expect(sent).toEqual({ top_p: 0.9 });
	});

	it('asks for a model when none is configured or given', async () => {
		await configure('https://api.example.com/v1', {});
		const result = await testAccountConnection(db, userId, undefined, {
			provider: stub,
			http: noHttp
		});
		expect(result.ok).toBe(false);
	});

	it('fails gracefully when the endpoint is blocked by the egress guard', async () => {
		await configure('http://127.0.0.1:9/v1', { chat: 'm' });
		const result = await testAccountConnection(db, userId); // real provider + egress
		expect(result.ok).toBe(false);
	});
});
