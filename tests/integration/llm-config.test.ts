import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { stories, universes, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';
import { saveModelContext, saveModelPricing } from './llm-seed';

// The config decrypts the API key on resolve, so a secret must be set.
process.env.APP_SECRET = process.env.APP_SECRET || 'llm-config-test-secret';

const {
	accountLlmView,
	assistantLayout,
	modelContextWindow,
	pickModel,
	resolveLlmConfig,
	roleExtraParams,
	roleMaxTokens,
	saveAccountLlmConfig,
	saveStoryLlmOverride,
	saveUniverseModels,
	scopeChosenModels,
	chatChosenModels
} = await import('../../src/lib/server/llm/config');
const { modelsFromForm, scopeModelSettings } =
	await import('../../src/lib/server/llm/scope-models');
const { egressPolicy, saveEgressPolicy } = await import('../../src/lib/server/llm/egress');

let pool: pg.Pool;
let db: Database;
let userId: string;
let storyId: string;
let universeId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table app_settings, stories, universes, users cascade');
	const [user] = await db
		.insert(users)
		.values({ email: 'w@example.com', displayName: 'Wren', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	userId = user.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: userId, name: 'U' })
		.returning({ id: universes.id });
	const [story] = await db
		.insert(stories)
		.values({ universeId: universe.id, ownerId: userId, title: 'S' })
		.returning({ id: stories.id });
	storyId = story.id;
	universeId = universe.id;
});

afterAll(async () => {
	await pool.end();
});

describe('account config round-trip', () => {
	it('saves, never exposes the key in the view, and decrypts it on resolve', async () => {
		const result = await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: 'Muse',
			persona: 'concise',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk-secret-123',
			models: { chat: 'gpt-4o-mini' },
			toolCallBudget: 12
		});
		expect(result.ok).toBe(true);

		const view = await accountLlmView(db, userId);
		expect(view).toMatchObject({
			configured: true,
			enabled: true,
			assistantName: 'Muse',
			persona: 'concise',
			endpoint: 'https://api.example.com/v1',
			hasKey: true,
			toolCallBudget: 12
		});
		expect(JSON.stringify(view)).not.toContain('sk-secret-123');

		const resolved = await resolveLlmConfig(db, userId);
		expect(resolved.gate.surfacesEnabled).toBe(true);
		expect(resolved.config.apiKey).toBe('sk-secret-123');
		expect(resolved.config.models.chat).toBe('gpt-4o-mini');
		expect(resolved.config.assistantName).toBe('Muse');
		expect(resolved.config.persona).toBe('concise');
	});

	it('defaults the tool-call limit, keeps a set one across other saves, and ignores the legacy key', async () => {
		const base = {
			enabled: true,
			assistantName: 'Muse',
			persona: 'concise' as const,
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'm' }
		};
		// A save that does not carry the limit stores none, so the default applies.
		await saveAccountLlmConfig(db, userId, base);
		expect((await accountLlmView(db, userId)).toolCallBudget).toBe(20);
		const [row] = await db
			.select({ llmConfig: users.llmConfig })
			.from(users)
			.where(eq(users.id, userId));
		expect(row.llmConfig).not.toHaveProperty('toolCallLimit');

		// The old key only ever held the old default; it no longer applies.
		await pool.query(
			`update users set llm_config = llm_config || '{"toolCallBudget": 8}'::jsonb where id = $1`,
			[userId]
		);
		expect((await accountLlmView(db, userId)).toolCallBudget).toBe(20);

		await saveAccountLlmConfig(db, userId, { ...base, toolCallBudget: 30 });
		expect((await resolveLlmConfig(db, userId)).config.toolCallBudget).toBe(30);
		// Another form's save leaves it alone.
		await saveAccountLlmConfig(db, userId, { ...base, assistantName: 'Other' });
		expect((await accountLlmView(db, userId)).toolCallBudget).toBe(30);
	});

	it('cleans the name and falls back to the default persona for an unknown value', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '  The   Muse \n',
			// An invalid persona id is coerced to the default on save.
			persona: 'wildcard' as never,
			endpoint: 'https://api.example.com/v1',
			apiKey: '',
			models: {},
			toolCallBudget: 8
		});
		const view = await accountLlmView(db, userId);
		expect(view.assistantName).toBe('The Muse');
		expect(view.persona).toBe('balanced');
	});

	it('defaults a config saved without a provider to custom', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: '',
			models: {},
			toolCallBudget: 8
		});
		expect((await accountLlmView(db, userId)).provider).toBe('custom');
		expect((await resolveLlmConfig(db, userId)).config.provider).toBe('custom');
	});

	it('defaults the tool profile to full, saves a minimal one, and keeps it when omitted', async () => {
		const base = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			endpoint: 'https://api.example.com/v1',
			apiKey: '',
			models: {},
			toolCallBudget: 8
		};
		await saveAccountLlmConfig(db, userId, base);
		expect((await accountLlmView(db, userId)).toolProfile).toBe('full');

		await saveAccountLlmConfig(db, userId, { ...base, toolProfile: 'minimal' });
		expect((await accountLlmView(db, userId)).toolProfile).toBe('minimal');
		expect((await resolveLlmConfig(db, userId)).config.toolProfile).toBe('minimal');

		// Another form's partial save leaves the profile alone.
		await saveAccountLlmConfig(db, userId, base);
		expect((await accountLlmView(db, userId)).toolProfile).toBe('minimal');

		// An unknown value falls back to full.
		await saveAccountLlmConfig(db, userId, { ...base, toolProfile: 'chatty' as never });
		expect((await accountLlmView(db, userId)).toolProfile).toBe('full');
	});

	it('a manual context window wins over the discovered one and survives rediscovery', async () => {
		const base = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			endpoint: 'https://api.example.com/v1',
			apiKey: '',
			models: { chat: 'big', reviewer: 'small' },
			toolCallBudget: 8
		};
		await saveAccountLlmConfig(db, userId, base);
		await saveModelContext(db, userId, { big: 200000, small: 32768 });
		expect((await resolveLlmConfig(db, userId)).config.modelContext).toEqual({
			big: 200000,
			small: 32768
		});

		// The writer corrects the small model: the server was launched with 8K.
		await saveAccountLlmConfig(db, userId, { ...base, modelContextManual: { small: 8192 } });
		expect(modelContextWindow((await resolveLlmConfig(db, userId)).config, 'reviewer')).toBe(8192);

		// A rediscovery replaces the discovered snapshot and leaves the entry alone.
		await saveModelContext(db, userId, { big: 200000, small: 32768 });
		const view = await accountLlmView(db, userId);
		expect(view.modelContext).toEqual({ big: 200000, small: 32768 });
		expect(view.modelContextManual).toEqual({ small: 8192 });
		expect(modelContextWindow((await resolveLlmConfig(db, userId)).config, 'reviewer')).toBe(8192);

		// Clearing the entry hands the model back to the discovered value.
		await saveAccountLlmConfig(db, userId, { ...base, modelContextManual: {} });
		expect(modelContextWindow((await resolveLlmConfig(db, userId)).config, 'reviewer')).toBe(32768);

		// A partial save from another form keeps whatever is stored.
		await saveAccountLlmConfig(db, userId, { ...base, modelContextManual: { small: 8192 } });
		await saveAccountLlmConfig(db, userId, base);
		expect((await accountLlmView(db, userId)).modelContextManual).toEqual({ small: 8192 });
	});

	it('a price the writer typed wins over discovery and survives a rediscovery', async () => {
		const base = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			endpoint: 'http://localhost:11434/v1',
			apiKey: '',
			models: { chat: 'big', reviewer: 'small' },
			toolCallBudget: 8
		};
		await saveAccountLlmConfig(db, userId, base);
		// No discovered prices at all, as with Claude: nothing is priced.
		expect((await resolveLlmConfig(db, userId)).config.modelPricing).toBeUndefined();

		const typed = { big: { prompt: 0.000003, completion: 0.000015 } };
		await saveAccountLlmConfig(db, userId, { ...base, modelPricingManual: typed });
		expect((await resolveLlmConfig(db, userId)).config.modelPricing).toEqual(typed);

		// A discovery that reports its own prices replaces only the snapshot.
		await saveModelPricing(db, userId, {
			big: { prompt: 1, completion: 1 },
			small: { prompt: 2, completion: 2 }
		});
		expect((await resolveLlmConfig(db, userId)).config.modelPricing).toEqual({
			...typed,
			small: { prompt: 2, completion: 2 }
		});
		expect((await accountLlmView(db, userId)).modelPricingManual).toEqual(typed);

		// A partial save from another form keeps the typed prices; {} clears them.
		await saveAccountLlmConfig(db, userId, base);
		expect((await accountLlmView(db, userId)).modelPricingManual).toEqual(typed);
		await saveAccountLlmConfig(db, userId, { ...base, modelPricingManual: {} });
		expect((await resolveLlmConfig(db, userId)).config.modelPricing?.big).toEqual({
			prompt: 1,
			completion: 1
		});
	});

	it('keeps the cache lifetime across saves that do not carry it', async () => {
		const base = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			endpoint: 'http://localhost:11434/v1',
			apiKey: '',
			models: {},
			toolCallBudget: 8
		};
		await saveAccountLlmConfig(db, userId, base);
		expect((await resolveLlmConfig(db, userId)).config.cacheTtl).toBe('5m');
		await saveAccountLlmConfig(db, userId, { ...base, cacheTtl: '1h' });
		await saveAccountLlmConfig(db, userId, base);
		expect((await resolveLlmConfig(db, userId)).config.cacheTtl).toBe('1h');
	});

	it('a preset owns its endpoint: the submitted URL is ignored', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			provider: 'anthropic',
			endpoint: 'https://evil.example.com/v1',
			apiKey: 'sk-ant-x',
			models: {},
			toolCallBudget: 8,
			// A preset never carries a manual capability opt-out.
			supportsTools: false
		});
		const view = await accountLlmView(db, userId);
		expect(view.provider).toBe('anthropic');
		expect(view.endpoint).toBe('https://api.anthropic.com');
		expect(view.supportsTools).toBe(true);
		expect(view.supportsStreaming).toBe(true);
	});

	it('switching back to custom frees the endpoint field again', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			provider: 'openrouter',
			endpoint: '',
			apiKey: 'sk-or-x',
			models: {},
			toolCallBudget: 8
		});
		expect((await accountLlmView(db, userId)).endpoint).toBe('https://openrouter.ai/api/v1');
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			provider: 'custom',
			endpoint: 'http://ollama.local:11434/v1',
			apiKey: '',
			models: {},
			toolCallBudget: 8
		});
		const view = await accountLlmView(db, userId);
		expect(view.provider).toBe('custom');
		expect(view.endpoint).toBe('http://ollama.local:11434/v1');
	});

	it('a blank key on save keeps the stored one', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk-original',
			models: {},
			toolCallBudget: 8
		});
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v2',
			apiKey: '',
			models: {},
			toolCallBudget: 8
		});
		const resolved = await resolveLlmConfig(db, userId);
		expect(resolved.config.endpoint).toBe('https://api.example.com/v2');
		expect(resolved.config.apiKey).toBe('sk-original');
		expect((await accountLlmView(db, userId)).hasKey).toBe(true);
	});

	it("a provider switch drops the old provider's key, models, snapshots and extras", async () => {
		const base = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			endpoint: 'http://ollama.local:11434/v1',
			toolCallBudget: 8
		};
		await saveAccountLlmConfig(db, userId, {
			...base,
			apiKey: 'local-key',
			models: { chat: 'local-model' },
			extraParams: { min_p: 0.05 },
			tuning: { chat: { temperature: 0.4, extraParams: { top_k: 20 } } }
		});
		await saveModelContext(db, userId, { 'local-model': 8192 });
		// A switch on its own, as the account page makes it.
		await saveAccountLlmConfig(db, userId, { provider: 'anthropic', endpoint: '' });
		const view = await accountLlmView(db, userId);
		expect(view.hasKey).toBe(false);
		expect(view.models).toEqual({});
		expect(view.modelContext ?? {}).toEqual({});
		expect(view.extraParams ?? {}).toEqual({});
		expect(view.tuning).toEqual({ chat: { temperature: 0.4 } });
		expect((await resolveLlmConfig(db, userId)).config.apiKey).toBe('');

		// A key or picks sent with a switch are for the new provider, so they stay.
		await saveAccountLlmConfig(db, userId, {
			...base,
			provider: 'openai',
			apiKey: 'sk-openai',
			models: { chat: 'gpt-x' }
		});
		expect((await resolveLlmConfig(db, userId)).config.apiKey).toBe('sk-openai');
		expect((await accountLlmView(db, userId)).models).toEqual({ chat: 'gpt-x' });
	});

	it('a save that leaves the provider out keeps the stored one and its key', async () => {
		const base = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			endpoint: '',
			models: {},
			toolCallBudget: 8
		};
		await saveAccountLlmConfig(db, userId, { ...base, provider: 'anthropic', apiKey: 'sk-ant' });
		await saveAccountLlmConfig(db, userId, { ...base, apiKey: '', models: { chat: 'x' } });
		const view = await accountLlmView(db, userId);
		expect(view.provider).toBe('anthropic');
		expect(view.models).toEqual({ chat: 'x' });
		expect((await resolveLlmConfig(db, userId)).config.apiKey).toBe('sk-ant');
	});

	it('moving a custom endpoint to another URL drops the key, but not the first URL', async () => {
		const base = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			models: { chat: 'm' },
			toolCallBudget: 8
		};
		// Key first, URL after: the key stays.
		await saveAccountLlmConfig(db, userId, { ...base, endpoint: '', apiKey: 'k1' });
		await saveAccountLlmConfig(db, userId, {
			...base,
			endpoint: 'https://a.example/v1',
			apiKey: ''
		});
		expect((await resolveLlmConfig(db, userId)).config.apiKey).toBe('k1');
		// A different host must not receive it.
		await saveAccountLlmConfig(db, userId, {
			...base,
			endpoint: 'https://b.example/v1',
			apiKey: ''
		});
		const view = await accountLlmView(db, userId);
		expect(view.hasKey).toBe(false);
		expect(view.models).toEqual({ chat: 'm' });
	});

	it('rejects a non-http endpoint', async () => {
		const result = await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'ftp://nope',
			apiKey: '',
			models: {},
			toolCallBudget: 8
		});
		expect(result.ok).toBe(false);
	});

	it('normalises a per-role temperature: clamped to 0..2, junk dropped', async () => {
		const base = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			endpoint: 'https://api.example.com/v1',
			apiKey: '',
			models: { chat: 'm' },
			toolCallBudget: 8
		};
		await saveAccountLlmConfig(db, userId, {
			...base,
			tuning: {
				reviewer: { temperature: 0.1 },
				chat: { temperature: 7 },
				coauthor: { temperature: -1 },
				// Whatever a hand-edited config holds, only a finite number lands.
				continuation: { temperature: 'hot' } as unknown as { temperature: number }
			}
		});
		const view = await accountLlmView(db, userId);
		expect(view.tuning.reviewer).toEqual({ temperature: 0.1 });
		expect(view.tuning.chat).toEqual({ temperature: 2 });
		expect(view.tuning.coauthor).toEqual({ temperature: 0 });
		expect(view.tuning.continuation).toBeUndefined();
	});

	it('stores both settings of per-role thinking, and drops junk', async () => {
		const base = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			endpoint: 'https://api.example.com/v1',
			apiKey: '',
			models: { chat: 'm' },
			toolCallBudget: 8
		};
		await saveAccountLlmConfig(db, userId, {
			...base,
			tuning: {
				reviewer: { thinking: true },
				continuation: { thinking: false },
				coauthor: { thinking: 'no' as unknown as boolean },
				chat: { thinking: false, temperature: 0.4 }
			}
		});
		const view = await accountLlmView(db, userId);
		expect(view.tuning.reviewer).toEqual({ thinking: true });
		expect(view.tuning.continuation).toEqual({ thinking: false });
		expect(view.tuning.coauthor).toBeUndefined();
		expect(view.tuning.chat).toEqual({ thinking: false, temperature: 0.4 });
	});

	it('stores extra request parameters, and lays a role own over the account ones', async () => {
		const base = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			endpoint: 'https://api.example.com/v1',
			apiKey: '',
			models: { chat: 'm' },
			toolCallBudget: 8
		};
		await saveAccountLlmConfig(db, userId, {
			...base,
			extraParams: { top_p: 0.9, chat_template_kwargs: { enable_thinking: true } },
			tuning: { reviewer: { extraParams: { chat_template_kwargs: { enable_thinking: false } } } }
		});
		const { config } = await resolveLlmConfig(db, userId);
		expect(roleExtraParams(config, 'chat')).toEqual({
			top_p: 0.9,
			chat_template_kwargs: { enable_thinking: true }
		});
		// The role replaces the account's value for the key it names, and keeps
		// the rest.
		expect(roleExtraParams(config, 'reviewer')).toEqual({
			top_p: 0.9,
			chat_template_kwargs: { enable_thinking: false }
		});

		// A blank box clears them; a role with nothing set has none at all.
		await saveAccountLlmConfig(db, userId, { ...base, extraParams: {}, tuning: {} });
		const cleared = await resolveLlmConfig(db, userId);
		expect(roleExtraParams(cleared.config, 'chat')).toBeUndefined();
	});

	it('refuses extra parameters that would rewrite a field the adapter owns', async () => {
		const base = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			endpoint: 'https://api.example.com/v1',
			apiKey: '',
			models: { chat: 'm' },
			toolCallBudget: 8
		};
		const account = await saveAccountLlmConfig(db, userId, {
			...base,
			extraParams: { stream: false, top_p: 0.9 }
		});
		expect(account.ok).toBe(false);
		const role = await saveAccountLlmConfig(db, userId, {
			...base,
			tuning: { chat: { extraParams: { messages: [] } } }
		});
		expect(role.ok).toBe(false);
		// Neither save landed, so nothing reaches a request.
		const { config } = await resolveLlmConfig(db, userId);
		expect(roleExtraParams(config, 'chat')).toBeUndefined();

		// A config hand-edited past the save path still cannot carry one through.
		await db
			.update(users)
			.set({
				llmConfig: {
					enabled: true,
					endpoint: 'https://api.example.com/v1',
					models: { chat: 'm' },
					extraParams: { stream: false, top_p: 0.9 },
					toolCallBudget: 8
				}
			})
			.where(eq(users.id, userId));
		const hand = await resolveLlmConfig(db, userId);
		expect(roleExtraParams(hand.config, 'chat')).toEqual({ top_p: 0.9 });

		// The same holds one level down, where a role carries its own object.
		await db
			.update(users)
			.set({
				llmConfig: {
					enabled: true,
					endpoint: 'https://api.example.com/v1',
					models: { chat: 'm' },
					tuning: { reviewer: { extraParams: { tools: [], min_p: 0.05 } } },
					toolCallBudget: 8
				}
			})
			.where(eq(users.id, userId));
		const role2 = await resolveLlmConfig(db, userId);
		expect(roleExtraParams(role2.config, 'reviewer')).toEqual({ min_p: 0.05 });
	});

	it('stores the web-search opt-in, off by default and kept by a partial save', async () => {
		const base = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			provider: 'anthropic' as const,
			endpoint: 'https://api.anthropic.com',
			apiKey: '',
			models: { chat: 'claude-opus-5' },
			toolCallBudget: 8
		};
		await saveAccountLlmConfig(db, userId, base);
		expect((await accountLlmView(db, userId)).webSearch).toBe(false);

		await saveAccountLlmConfig(db, userId, { ...base, webSearch: true });
		expect((await accountLlmView(db, userId)).webSearch).toBe(true);
		// A save from another form does not carry the box, and must not clear it.
		await saveAccountLlmConfig(db, userId, base);
		expect((await accountLlmView(db, userId)).webSearch).toBe(true);

		await saveAccountLlmConfig(db, userId, { ...base, webSearch: false });
		expect((await accountLlmView(db, userId)).webSearch).toBe(false);
	});

	it('normalises a per-role reply length: a whole positive number or nothing', async () => {
		const base = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			endpoint: 'https://api.example.com/v1',
			apiKey: '',
			models: { chat: 'm' },
			toolCallBudget: 8
		};
		await saveAccountLlmConfig(db, userId, {
			...base,
			tuning: {
				reviewer: { maxTokens: 8000 },
				chat: { maxTokens: 512.7 },
				coauthor: { maxTokens: 0 },
				continuation: { maxTokens: 10_000_000 }
			}
		});
		const { config } = await resolveLlmConfig(db, userId);
		expect(roleMaxTokens(config, 'reviewer')).toBe(8000);
		expect(roleMaxTokens(config, 'chat')).toBe(512);
		expect(roleMaxTokens(config, 'coauthor')).toBeUndefined();
		expect(roleMaxTokens(config, 'continuation')).toBe(65_536);
		expect(roleMaxTokens(config, 'utility')).toBeUndefined();
	});

	it('leaves a config saved before the utility role existed working as it did', async () => {
		// Written the way it sat on disk then: four roles, no utility anywhere.
		await db
			.update(users)
			.set({
				llmConfig: {
					enabled: true,
					endpoint: 'https://api.example.com/v1',
					models: { chat: 'chat-model', reviewer: 'reviewer-model' },
					tuning: { reviewer: { effort: 'high' } },
					toolCallBudget: 8
				}
			})
			.where(eq(users.id, userId));

		const view = await accountLlmView(db, userId);
		expect(view.models).toEqual({ chat: 'chat-model', reviewer: 'reviewer-model' });
		expect(view.tuning).toEqual({ reviewer: { effort: 'high' } });

		const { config } = await resolveLlmConfig(db, userId);
		expect(pickModel(config, 'utility')).toBe('chat-model');
		expect(pickModel(config, 'chat')).toBe('chat-model');
		expect(pickModel(config, 'reviewer')).toBe('reviewer-model');
	});
});

// #1986: the save locks the users row FOR NO KEY UPDATE, which does not wait
// on a row that only references the user (a foreign key takes KEY SHARE).
describe('account config save lock', () => {
	it('does not wait on a transaction holding a key share lock on the user', async () => {
		const other = await pool.connect();
		try {
			await other.query('begin');
			await other.query('select id from users where id = $1 for key share', [userId]);
			await other.query("set local lock_timeout = '2s'");
			const result = await Promise.race([
				saveAccountLlmConfig(db, userId, { assistantName: 'Wren' }),
				new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 1000))
			]);
			expect(result).toEqual({ ok: true });
		} finally {
			await other.query('rollback');
			other.release();
		}
	});
});

describe('story override merge', () => {
	beforeEach(async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'account-model', reviewer: 'account-reviewer' },
			toolCallBudget: 8
		});
	});

	it('a per-story model wins over the account model', async () => {
		await saveStoryLlmOverride(db, storyId, { models: { chat: 'story-model' } });
		const resolved = await resolveLlmConfig(db, userId, storyId);
		expect(resolved.config.models.chat).toBe('story-model');
		// Roles the story did not override still come from the account.
		expect(resolved.config.models.reviewer).toBe('account-reviewer');
	});

	it('a story mute subtracts the surfaces but keeps the tab', async () => {
		await saveStoryLlmOverride(db, storyId, { enabled: false });
		const resolved = await resolveLlmConfig(db, userId, storyId);
		expect(resolved.gate.tabEnabled).toBe(true);
		expect(resolved.gate.surfacesEnabled).toBe(false);
	});

	it('clearing the mute with null restores the account default', async () => {
		await saveStoryLlmOverride(db, storyId, { enabled: false });
		await saveStoryLlmOverride(db, storyId, { enabled: null });
		const resolved = await resolveLlmConfig(db, userId, storyId);
		expect(resolved.gate.surfacesEnabled).toBe(true);
	});

	it('account-off stays dark even with a story override present', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: false,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: '',
			models: { chat: 'account-model' },
			toolCallBudget: 8
		});
		await saveStoryLlmOverride(db, storyId, { models: { chat: 'story-model' } });
		const resolved = await resolveLlmConfig(db, userId, storyId);
		expect(resolved.gate.surfacesEnabled).toBe(false);
		expect(resolved.gate.tabEnabled).toBe(false);
	});
});

describe('models per universe and story', () => {
	beforeEach(async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'account-chat', utility: 'account-utility' }
		});
	});
	const models = async (scope?: Parameters<typeof resolveLlmConfig>[2]) =>
		(await resolveLlmConfig(db, userId, scope)).config;

	it('the most specific choice wins: story, then universe, then account', async () => {
		await saveUniverseModels(db, universeId, {
			utility: 'universe-utility',
			reviewer: 'universe-reviewer'
		});
		await saveStoryLlmOverride(db, storyId, { models: { utility: 'story-utility' } });

		const forStory = await models(storyId);
		expect(pickModel(forStory, 'utility')).toBe('story-utility');
		expect(pickModel(forStory, 'reviewer')).toBe('universe-reviewer');
		expect(pickModel(forStory, 'chat')).toBe('account-chat');

		// Work with no one story runs on the universe's choices.
		const forUniverse = await models({ universeId });
		expect(pickModel(forUniverse, 'utility')).toBe('universe-utility');
		expect(pickModel(forUniverse, 'chat')).toBe('account-chat');

		// With no scope the account's own apply.
		expect(pickModel(await models(), 'utility')).toBe('account-utility');
	});

	it('a cleared choice falls back one level', async () => {
		await saveUniverseModels(db, universeId, { utility: 'universe-utility' });
		await saveStoryLlmOverride(db, storyId, { models: { utility: 'story-utility' } });

		await saveStoryLlmOverride(db, storyId, { models: {} });
		expect(pickModel(await models(storyId), 'utility')).toBe('universe-utility');

		await saveUniverseModels(db, universeId, {});
		expect(pickModel(await models(storyId), 'utility')).toBe('account-utility');
		const [row] = await db
			.select({ llmConfig: universes.llmConfig })
			.from(universes)
			.where(eq(universes.id, universeId));
		expect(row.llmConfig).toEqual({});
	});

	it("clearing a story's models keeps its mute, and a mute keeps its models", async () => {
		await saveStoryLlmOverride(db, storyId, { enabled: false, models: { chat: 'story-chat' } });
		await saveStoryLlmOverride(db, storyId, { models: {} });
		expect((await resolveLlmConfig(db, userId, storyId)).gate.surfacesEnabled).toBe(false);

		await saveStoryLlmOverride(db, storyId, { models: { chat: 'story-chat' } });
		await saveStoryLlmOverride(db, storyId, { enabled: null });
		expect(pickModel(await models(storyId), 'chat')).toBe('story-chat');
	});

	it('a save replaces the choices at that level, it does not add to them', async () => {
		await saveUniverseModels(db, universeId, { utility: 'u-utility', reviewer: 'u-reviewer' });
		await saveUniverseModels(db, universeId, { utility: 'u-utility' });
		expect(pickModel(await models({ universeId }), 'reviewer')).toBe('account-chat');

		await saveStoryLlmOverride(db, storyId, { models: { utility: 's-utility', chat: 's-chat' } });
		await saveStoryLlmOverride(db, storyId, { models: { utility: 's-utility' } });
		expect(pickModel(await models(storyId), 'chat')).toBe('account-chat');
	});

	it('choosing a model does not move the universe up the library', async () => {
		const updatedAt = async () =>
			(await db.select().from(universes).where(eq(universes.id, universeId)))[0].updatedAt;
		const before = await updatedAt();
		await saveUniverseModels(db, universeId, { utility: 'u-utility' });
		expect(await updatedAt()).toEqual(before);
	});

	it('lists every model chosen on a universe or story, for the account page', async () => {
		expect(await scopeChosenModels(db, userId)).toEqual([]);
		await saveUniverseModels(db, universeId, { utility: 'big-local', chat: 'small-local' });
		await saveStoryLlmOverride(db, storyId, { enabled: false, models: { chat: 'big-local' } });
		expect(await scopeChosenModels(db, userId)).toEqual(['big-local', 'small-local']);
	});

	it('lists every model picked for a chat, for the account page', async () => {
		expect(await chatChosenModels(db, userId)).toEqual([]);
		await db.insert(schema.assistantChats).values([
			{ userId, storyId, settings: { model: 'vision-local' } },
			{ userId, universeId, settings: { model: 'vision-local', effort: 'high' } },
			{ userId, storyId, settings: { effort: 'low' } },
			{ userId, storyId, settings: { model: 'another-local' } },
			{ userId, storyId }
		]);
		expect(await chatChosenModels(db, userId)).toEqual(['another-local', 'vision-local']);
		// A chat in a story in the trash does not count.
		const [trashed] = await db
			.insert(stories)
			.values({ ownerId: userId, universeId, title: 'Gone', slug: 'gone', deletedAt: new Date() })
			.returning({ id: stories.id });
		await db
			.insert(schema.assistantChats)
			.values({ userId, storyId: trashed.id, settings: { model: 'trashed-local' } });
		expect(await chatChosenModels(db, userId)).toEqual(['another-local', 'vision-local']);
		// Nor does a chat in a universe in the trash.
		const [gone] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Gone', slug: 'gone-universe', deletedAt: new Date() })
			.returning({ id: universes.id });
		await db
			.insert(schema.assistantChats)
			.values({ userId, universeId: gone.id, settings: { model: 'trashed-universe-local' } });
		expect(await chatChosenModels(db, userId)).toEqual(['another-local', 'vision-local']);

		// A provider switch clears them, and says so; the effort stays.
		const account = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'account-chat' }
		};
		await saveAccountLlmConfig(db, userId, account);
		const switched = await saveAccountLlmConfig(db, userId, {
			...account,
			provider: 'anthropic',
			models: {}
		});
		expect(switched.ok && switched.cleared).toContain('chatModels');
		expect(await chatChosenModels(db, userId)).toEqual([]);
		const settings = (await db.select().from(schema.assistantChats)).map((c) => c.settings);
		expect(settings).toContainEqual({ effort: 'high' });
		expect(settings.some((value) => value && 'model' in value)).toBe(false);
	});

	it('lists at most 50 chat models, in order', async () => {
		await db.insert(schema.assistantChats).values(
			Array.from({ length: 60 }, (_, i) => ({
				userId,
				storyId,
				settings: { model: `model-${String(i).padStart(2, '0')}` }
			}))
		);
		const listed = await chatChosenModels(db, userId);
		expect(listed).toHaveLength(50);
		expect(listed[0]).toBe('model-00');
		expect(listed.at(-1)).toBe('model-49');
	});

	it('a provider switch clears the choices on universes and stories, keeping a mute', async () => {
		await saveUniverseModels(db, universeId, { utility: 'old-provider-model' });
		await saveStoryLlmOverride(db, storyId, { enabled: false, models: { chat: 'old-chat' } });
		const account = {
			enabled: true,
			assistantName: '',
			persona: 'balanced' as const,
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'account-chat', utility: 'account-utility' }
		};

		// A save that keeps the provider keeps them.
		await saveAccountLlmConfig(db, userId, account);
		expect(await scopeChosenModels(db, userId)).toEqual(['old-chat', 'old-provider-model']);

		await saveAccountLlmConfig(db, userId, { ...account, provider: 'anthropic', models: {} });
		expect(await scopeChosenModels(db, userId)).toEqual([]);
		expect((await resolveLlmConfig(db, userId, storyId)).gate.surfacesEnabled).toBe(false);
	});

	it('a role with no choice anywhere follows the nearest Rubber duck model', async () => {
		await saveUniverseModels(db, universeId, { chat: 'universe-chat' });
		const config = await models({ universeId });
		expect(pickModel(config, 'reviewer')).toBe('universe-chat');
		// The account's own pick for a role still beats the universe's Rubber duck.
		expect(pickModel(config, 'utility')).toBe('account-utility');
	});

	it('sizes the context window by the model the scope runs on', async () => {
		await saveModelContext(db, userId, { 'account-utility': 8000, 'big-local': 200000 });
		await saveUniverseModels(db, universeId, { utility: 'big-local' });
		expect(modelContextWindow(await models(), 'utility')).toBe(8000);
		expect(modelContextWindow(await models({ universeId }), 'utility')).toBe(200000);
		expect(modelContextWindow(await models(storyId), 'utility')).toBe(200000);
	});

	it("ignores the models of a universe that is not the user's", async () => {
		const [other] = await db
			.insert(users)
			.values({ email: 'o@example.com', displayName: 'Other', passwordHash: 'x', role: 'user' })
			.returning({ id: users.id });
		const [theirs] = await db
			.insert(universes)
			.values({ ownerId: other.id, name: 'Theirs' })
			.returning({ id: universes.id });
		const [theirStory] = await db
			.insert(stories)
			.values({ universeId: theirs.id, ownerId: other.id, title: 'Theirs' })
			.returning({ id: stories.id });
		await saveUniverseModels(db, theirs.id, { utility: 'their-model' });
		await saveStoryLlmOverride(db, theirStory.id, { models: { utility: 'their-story-model' } });
		expect(pickModel(await models({ universeId: theirs.id }), 'utility')).toBe('account-utility');
		expect(pickModel(await models(theirStory.id), 'utility')).toBe('account-utility');
	});

	it('gives the settings pages what is chosen here and what is chosen above', async () => {
		await saveUniverseModels(db, universeId, { utility: 'universe-utility' });
		await saveStoryLlmOverride(db, storyId, { models: { chat: 'story-chat' } });

		const universe = await scopeModelSettings(db, userId, { universeId });
		expect(universe.saved).toEqual({ utility: 'universe-utility' });
		expect(universe.inherited).toEqual({ chat: 'account-chat', utility: 'account-utility' });

		const story = await scopeModelSettings(db, userId, { storyId });
		expect(story.saved).toEqual({ chat: 'story-chat' });
		expect(story.inherited).toEqual({ chat: 'account-chat', utility: 'universe-utility' });
	});

	it('reads a settings form: one field per role, blank for the default', () => {
		const form = new FormData();
		form.set('chat', '  big-local  ');
		form.set('utility', '');
		form.set('nonsense', 'x');
		expect(modelsFromForm(form)).toEqual({ chat: 'big-local' });
	});
});

describe('assistant layout (the editor page gate)', () => {
	it('renders no Assistant when the account is unconfigured', async () => {
		const layout = await assistantLayout(db, userId, storyId);
		expect(layout).toEqual({
			tabEnabled: false,
			surfacesEnabled: false,
			muted: false,
			name: 'Assistant'
		});
	});

	it('shows the tab and live surfaces when configured and enabled', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: 'Muse',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'm' },
			toolCallBudget: 8
		});
		const layout = await assistantLayout(db, userId, storyId);
		expect(layout).toEqual({
			tabEnabled: true,
			surfacesEnabled: true,
			muted: false,
			name: 'Muse'
		});
	});

	it('keeps the tab but reports muted when the story is muted', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: 'Muse',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'm' },
			toolCallBudget: 8
		});
		await saveStoryLlmOverride(db, storyId, { enabled: false });
		const layout = await assistantLayout(db, userId, storyId);
		expect(layout.tabEnabled).toBe(true);
		expect(layout.surfacesEnabled).toBe(false);
		expect(layout.muted).toBe(true);
	});

	it('stays dark when the master switch is off, ignoring any story override', async () => {
		await saveAccountLlmConfig(db, userId, {
			enabled: false,
			assistantName: 'Muse',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { chat: 'm' },
			toolCallBudget: 8
		});
		const layout = await assistantLayout(db, userId, storyId);
		expect(layout.tabEnabled).toBe(false);
		expect(layout.surfacesEnabled).toBe(false);
		expect(layout.muted).toBe(false);
	});
});

describe('egress policy settings', () => {
	it('defaults to block-private with an empty allowlist', async () => {
		expect(await egressPolicy(db)).toEqual({ policy: 'block-private', allowlist: [] });
	});

	it('saves and reads back a normalised allowlist', async () => {
		const result = await saveEgressPolicy(db, {
			policy: 'allowlist',
			allowlist: ['Ollama.Internal ', 'ollama.internal', '']
		});
		expect(result.ok).toBe(true);
		expect(await egressPolicy(db)).toEqual({
			policy: 'allowlist',
			allowlist: ['ollama.internal']
		});
	});

	it('refuses an allowlist policy with no hosts', async () => {
		const result = await saveEgressPolicy(db, { policy: 'allowlist', allowlist: [] });
		expect(result.ok).toBe(false);
	});
});
