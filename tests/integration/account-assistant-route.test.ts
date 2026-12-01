import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';

// The Assistant model and endpoint forms, called as the real account actions
// against the test database, with what they stored read back afterwards.

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});

// Saving a key encrypts it with APP_SECRET.
process.env.APP_SECRET = process.env.APP_SECRET || 'account-assistant-route-secret';

// Test connection must run after its own save; the stub records what was
// stored at the moment it ran.
const testedWith: { hasKey: boolean }[] = [];
vi.mock('#lib/server/llm/models', () => ({
	discoverModels: vi.fn(async () => ({ ok: true, models: [] })),
	testAccountConnection: vi.fn(async (_db: unknown, id: string) => {
		const { accountLlmView: view } = await import('#lib/server/llm/config');
		const { db: testDb } = (await import('#lib/server/db')) as unknown as { db: Database };
		testedWith.push({ hasKey: (await view(testDb, id)).hasKey });
		return { ok: true, reply: 'Hello.' };
	})
}));

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { accountLlmView } = await import('#lib/server/llm/config');
const { embeddingsView } = await import('#lib/server/llm/embeddings');
const { encryptSecret } = await import('#lib/server/crypto');
const { actions } = await import('../../src/routes/account/[[section]]/+page.server');

let userId: string;

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table users cascade');
	const [user] = await db
		.insert(users)
		.values({
			email: 'assistant-form@example.com',
			displayName: 'A',
			passwordHash: 'x',
			role: 'user',
			llmConfig: { provider: 'custom', endpoint: 'http://local/v1' }
		})
		.returning({ id: users.id });
	userId = user.id;
});

afterAll(async () => {
	await pool.end();
});

// Stands a stored config up by hand, as an earlier save would have left it.
async function storeConfig(config: Record<string, unknown>) {
	await db
		.update(users)
		.set({ llmConfig: { provider: 'custom', endpoint: 'http://local/v1', ...config } })
		.where(eq(users.id, userId));
}

function call(action: keyof typeof actions, form: FormData) {
	const run = actions[action] as (event: unknown) => Promise<unknown>;
	return run({ request: { formData: async () => form }, locals: { user: { id: userId } } });
}

function saveModels(fields: Record<string, string>) {
	const form = new FormData();
	for (const [key, value] of Object.entries(fields)) form.set(key, value);
	return call('saveAssistantModels', form);
}

function saveEndpoint(fields: Record<string, string>) {
	const form = new FormData();
	form.set('provider', 'custom');
	form.set('endpoint', 'http://local/v1');
	for (const [key, value] of Object.entries(fields)) form.set(key, value);
	return call('saveAssistantEndpoint', form);
}

async function stored() {
	return await accountLlmView(db, userId);
}

// Runs `update` on the user's row in another connection's open transaction,
// starts `save`, waits until the save is blocked on that transaction's row
// lock, then commits, so the update lands while the save is running.
async function whileRowLocked<T>(update: string, save: () => Promise<T>): Promise<T> {
	const other = await pool.connect();
	try {
		await other.query('begin');
		await other.query(update, [userId]);
		const { rows } = await other.query('select pg_backend_pid() as pid');
		const saving = save();
		let blocked = false;
		for (let i = 0; i < 200 && !blocked; i++) {
			const waiting = await pool.query(
				`select count(*)::int as n from pg_stat_activity
				 where datname = current_database() and $1 = any(pg_blocking_pids(pid))`,
				[rows[0].pid]
			);
			blocked = waiting.rows[0].n > 0;
			if (!blocked) await new Promise((resolve) => setTimeout(resolve, 10));
		}
		await other.query('commit');
		expect(blocked).toBe(true);
		return await saving;
	} finally {
		other.release();
	}
}

describe('saveAssistantModels tuning', () => {
	it('stores the three thinking states and a temperature per role', async () => {
		await saveModels({
			reviewer: 'big-model',
			'reviewer-thinking': 'on',
			'reviewer-temperature': '0.2',
			'continuation-thinking': 'off',
			'continuation-temperature': '',
			'chat-thinking': ''
		});
		const { tuning } = await stored();
		expect(tuning.reviewer).toEqual({ thinking: true, temperature: 0.2 });
		expect(tuning.continuation).toEqual({ thinking: false });
		expect(tuning.chat).toBeUndefined();
	});

	it('drops a temperature the writer emptied, and junk in the box', async () => {
		await storeConfig({ tuning: { reviewer: { temperature: 0.2 }, chat: { temperature: 0.9 } } });
		await saveModels({ 'reviewer-temperature': '', 'chat-temperature': 'warm' });
		const { tuning } = await stored();
		expect(tuning.reviewer).toBeUndefined();
		expect(tuning.chat).toBeUndefined();
	});

	it('keeps tuning the form did not show: effort survives a temperature save', async () => {
		// The effort control only renders for the Claude provider, so a save from
		// an OpenAI-compatible endpoint carries no effort field at all.
		await storeConfig({ tuning: { reviewer: { effort: 'high', thinking: true } } });
		await saveModels({ 'reviewer-temperature': '0.2', 'reviewer-thinking': 'on' });
		expect((await stored()).tuning.reviewer).toEqual({
			effort: 'high',
			thinking: true,
			temperature: 0.2
		});
	});

	it('keeps a stored temperature when the form shows effort instead', async () => {
		await storeConfig({ tuning: { coauthor: { temperature: 0.7 } } });
		await saveModels({ 'coauthor-effort': 'low', 'coauthor-thinking': 'off' });
		expect((await stored()).tuning.coauthor).toEqual({
			temperature: 0.7,
			effort: 'low',
			thinking: false
		});
	});

	it('carries the utility role through like any other', async () => {
		await saveModels({ utility: 'small-model', 'utility-thinking': 'off' });
		const view = await stored();
		expect(view.models).toEqual({ utility: 'small-model' });
		expect(view.tuning.utility).toEqual({ thinking: false });
	});
});

describe('saveAssistantModels context windows', () => {
	it('stores a number typed into a rendered box', async () => {
		await saveModels({ reviewer: 'big-model', 'context-big-model': '32768' });
		expect((await stored()).modelContextManual).toEqual({ 'big-model': 32768 });
	});

	it('clears the entry when the writer empties a rendered box', async () => {
		await storeConfig({ modelContextManual: { 'big-model': 32768 } });
		await saveModels({ reviewer: 'big-model', 'context-big-model': '' });
		expect((await stored()).modelContextManual?.['big-model']).toBeUndefined();
	});

	it('keeps entries for models the form did not render', async () => {
		// The form only renders a box for the models currently picked for a role,
		// so a save from a form showing one model must not wipe the other's entry.
		await storeConfig({ modelContextManual: { 'big-model': 32768, 'small-model': 8192 } });
		await saveModels({ reviewer: 'big-model', 'context-big-model': '65536' });
		expect((await stored()).modelContextManual).toEqual({
			'big-model': 65536,
			'small-model': 8192
		});
	});
});

describe('saveAssistantModels prices', () => {
	it('stores prices typed per million tokens as per-token prices', async () => {
		await saveModels({
			reviewer: 'big-model',
			'price-in-big-model': '3',
			'price-out-big-model': '15'
		});
		expect((await stored()).modelPricingManual).toEqual({
			'big-model': { prompt: 3 / 1_000_000, completion: 15 / 1_000_000 }
		});
	});

	it('clears the entry when the writer empties both boxes', async () => {
		await storeConfig({ modelPricingManual: { 'big-model': { prompt: 1, completion: 2 } } });
		await saveModels({
			reviewer: 'big-model',
			'price-in-big-model': '',
			'price-out-big-model': ''
		});
		expect((await stored()).modelPricingManual?.['big-model']).toBeUndefined();
	});

	it('saves the rest of the form around half a price, or a negative one, and says so (#1274)', async () => {
		await storeConfig({ modelPricingManual: { 'big-model': { prompt: 1, completion: 2 } } });
		for (const [priceIn, priceOut, context] of [
			['3', '', '1000'],
			['', '15', '2000'],
			['-1', '15', '3000'],
			['abc', '15', '4000']
		]) {
			const result = await saveModels({
				reviewer: 'big-model',
				'context-big-model': context,
				'price-in-big-model': priceIn,
				'price-out-big-model': priceOut,
				'price-in-small-model': '5',
				'price-out-small-model': '6'
			});
			expect(result).toMatchObject({
				saved: true,
				message: expect.stringMatching(/except the price for big-model\. Enter both prices/)
			});
			const view = await stored();
			expect(view.models.reviewer).toBe('big-model');
			expect(view.modelContextManual).toEqual({ 'big-model': Number(context) });
			// The unfinished pair leaves its stored entry alone; a whole pair saves.
			expect(view.modelPricingManual).toEqual({
				'big-model': { prompt: 1, completion: 2 },
				'small-model': { prompt: 5 / 1_000_000, completion: 6 / 1_000_000 }
			});
		}
	});

	it('says nothing about half a price for a model the same save unassigned', async () => {
		await storeConfig({ models: { reviewer: 'big-model' } });
		const result = await saveModels({
			reviewer: 'small-model',
			'price-in-big-model': '3',
			'price-out-big-model': ''
		});
		expect(result).toEqual({ scope: 'assistant-models', saved: true });
		const view = await stored();
		expect(view.models.reviewer).toBe('small-model');
		expect(view.modelPricingManual).toBeUndefined();
	});

	it('keeps entries for models the form did not render', async () => {
		await storeConfig({
			modelPricingManual: {
				'big-model': { prompt: 1, completion: 2 },
				'small-model': { prompt: 3, completion: 4 }
			}
		});
		await saveModels({
			reviewer: 'big-model',
			'price-in-big-model': '5',
			'price-out-big-model': '6'
		});
		expect((await stored()).modelPricingManual).toEqual({
			'big-model': { prompt: 5 / 1_000_000, completion: 6 / 1_000_000 },
			'small-model': { prompt: 3, completion: 4 }
		});
	});
});

describe('typed prices when the endpoint changes (#1274)', () => {
	const typed = { 'big-model': { prompt: 1, completion: 2 } };

	it('drops them when the endpoint moves to another host', async () => {
		await storeConfig({ modelPricingManual: typed, modelContextManual: { 'big-model': 4096 } });
		await saveEndpoint({ endpoint: 'http://elsewhere/v1' });
		const view = await stored();
		expect(view.endpoint).toBe('http://elsewhere/v1');
		expect(view.modelPricingManual).toBeUndefined();
		expect(view.modelContextManual).toEqual({ 'big-model': 4096 });
	});

	it('drops them when the provider changes', async () => {
		await storeConfig({ modelPricingManual: typed });
		await saveEndpoint({ provider: 'anthropic' });
		expect((await stored()).modelPricingManual).toBeUndefined();
	});

	it('says which prices an endpoint save cleared (staging review 2)', async () => {
		await storeConfig({
			modelPricingManual: { ...typed, 'small-model': { prompt: 3, completion: 4 } }
		});
		const moved = await saveEndpoint({ endpoint: 'http://127.0.0.1/v1' });
		expect(moved).toMatchObject({
			scope: 'assistant-endpoint',
			saved: true,
			message: expect.stringMatching(
				/prices you typed for big-model, small-model were cleared.*spend cap/
			)
		});
		// Nothing left to clear, and a save that clears nothing says nothing.
		const again = await saveEndpoint({ endpoint: 'http://elsewhere/v1' });
		expect(again).toEqual({ scope: 'assistant-endpoint', saved: true });
		await storeConfig({ modelPricingManual: typed });
		const same = await saveEndpoint({ endpoint: 'http://local/v2' });
		expect(same).toEqual({ scope: 'assistant-endpoint', saved: true });
	});

	it('carries the cleared prices on a Test connection reply too', async () => {
		await storeConfig({ modelPricingManual: typed });
		const form = new FormData();
		form.set('provider', 'custom');
		form.set('endpoint', 'http://elsewhere/v1');
		expect(await call('testAssistant', form)).toMatchObject({
			scope: 'assistant-test',
			reply: 'Hello.',
			message: expect.stringMatching(/prices you typed for big-model were cleared/)
		});
	});

	it('keeps them when the endpoint stays on the same host', async () => {
		await storeConfig({ modelPricingManual: typed });
		await saveEndpoint({ endpoint: 'http://local/v2' });
		expect((await stored()).modelPricingManual).toEqual(typed);
	});

	it('keeps them when only the port or the scheme changes', async () => {
		await storeConfig({ modelPricingManual: typed });
		await saveEndpoint({ endpoint: 'https://local:8443/v1' });
		expect((await stored()).modelPricingManual).toEqual(typed);
	});
});

describe('saveAssistantEndpoint cache lifetime', () => {
	it('stores the choice, and a save without the field keeps it', async () => {
		await saveEndpoint({ cacheTtl: '1h' });
		expect((await stored()).cacheTtl).toBe('1h');
		await saveEndpoint({ spendCapUsd: '5' });
		expect((await stored()).cacheTtl).toBe('1h');
		await saveEndpoint({ cacheTtl: '5m' });
		expect((await stored()).cacheTtl).toBe('5m');
	});
});

describe('saveAssistantEndpoint spend fields', () => {
	it('stores the amounts typed into the boxes', async () => {
		await saveEndpoint({ spendCapUsd: '5', spendWarnUsd: '1.50' });
		const view = await stored();
		expect(view.spendCapUsd).toBe(5);
		expect(view.spendWarnUsd).toBe(1.5);
	});

	it('clears a figure the writer emptied', async () => {
		await storeConfig({ spendCapUsd: 5, spendWarnUsd: 1.5 });
		await saveEndpoint({ spendCapUsd: '', spendWarnUsd: '' });
		const view = await stored();
		expect(view.spendCapUsd).toBeUndefined();
		expect(view.spendWarnUsd).toBeUndefined();
	});

	it('refuses junk rather than clearing the figure in silence', async () => {
		await storeConfig({ spendCapUsd: 5 });
		const result = (await saveEndpoint({ spendCapUsd: 'abc' })) as {
			status?: number;
			data?: { scope?: string; message?: string };
		};
		expect(result.status).toBe(400);
		expect(result.data?.scope).toBe('assistant-endpoint');
		expect(result.data?.message).toBe('Enter an amount in dollars, or leave it blank.');
		expect((await stored()).spendCapUsd).toBe(5);
	});

	it('refuses a negative amount', async () => {
		await storeConfig({ spendWarnUsd: 1.5 });
		const result = (await saveEndpoint({ spendWarnUsd: '-5' })) as { status?: number };
		expect(result.status).toBe(400);
		expect((await stored()).spendWarnUsd).toBe(1.5);
	});
});

describe('saveAssistantEndpoint lookups per reply', () => {
	async function storedLimit() {
		const [row] = await db
			.select({ llmConfig: users.llmConfig })
			.from(users)
			.where(eq(users.id, userId));
		return (row.llmConfig as Record<string, unknown>).toolCallLimit;
	}

	it('does not pin the default when an unrelated field is saved', async () => {
		await saveEndpoint({ toolCallLimit: '20', toolCallLimitShown: '20', spendCapUsd: '5' });
		expect(await storedLimit()).toBeUndefined();
		expect((await stored()).toolCallBudget).toBe(20);
	});

	it('stores a limit the writer changed', async () => {
		await saveEndpoint({ toolCallLimit: '35', toolCallLimitShown: '20' });
		expect(await storedLimit()).toBe(35);
		expect((await stored()).toolCallBudget).toBe(35);
	});

	it('refuses a limit outside 1 to 100, or not a whole number', async () => {
		await storeConfig({ toolCallLimit: 30 });
		for (const value of ['0', '101', '2.5', 'abc']) {
			const result = (await saveEndpoint({ toolCallLimit: value, toolCallLimitShown: '30' })) as {
				status?: number;
			};
			expect(result.status).toBe(400);
		}
		expect((await stored()).toolCallBudget).toBe(30);
	});
});

describe('which saves carry the provider', () => {
	it('the endpoint form switches to the picked provider', async () => {
		await saveEndpoint({ provider: 'anthropic' });
		expect((await stored()).provider).toBe('anthropic');
	});

	it('other forms leave it out, so they cannot undo a switch', async () => {
		await storeConfig({ provider: 'anthropic' });
		await saveModels({ chat: 'some-model' });
		expect((await stored()).provider).toBe('anthropic');
	});

	// #1956: a Models save made before a switch's reload landed.
	it('refuses picks and prices shown for a provider the account has since left', async () => {
		await storeConfig({ provider: 'anthropic' });
		const result = (await saveModels({
			shownProvider: 'custom',
			chat: 'old-model',
			'price-in-old-model': '3',
			'price-out-old-model': '15'
		})) as { status: number; data: { scope: string; message: string } };
		expect(result.status).toBe(409);
		expect(result.data.scope).toBe('assistant-models');
		expect((await stored()).models.chat).toBeUndefined();
		expect((await stored()).modelPricingManual ?? {}).toEqual({});
		// Shown for the stored provider, it saves.
		await saveModels({ shownProvider: 'anthropic', chat: 'claude-x' });
		expect((await stored()).models.chat).toBe('claude-x');
	});

	// #1967: a switch that commits while the Models save is running.
	it('refuses picks when a switch commits between its check and its write', async () => {
		await storeConfig({ models: { chat: 'old-model' } });
		const result = (await whileRowLocked(
			`update users set llm_config = '{"provider":"anthropic","models":{}}'::jsonb where id = $1`,
			() => saveModels({ shownProvider: 'custom', chat: 'old-model-2' })
		)) as { status?: number };
		expect(result.status).toBe(409);
		const view = await stored();
		expect(view.provider).toBe('anthropic');
		expect(view.models.chat).toBeUndefined();
	});
});

// #1982: an Endpoint save shown for one provider, posting that provider back,
// while another is stored. It would switch back and clear the key, the picks
// and the prices.
describe('Endpoint saves shown for a provider the account has since left', () => {
	it('refuses a save that posts the shown provider back', async () => {
		await storeConfig({ provider: 'anthropic', models: { chat: 'claude-x' } });
		const result = (await saveEndpoint({ shownProvider: 'custom', spendCapUsd: '5' })) as {
			status: number;
			data: { scope: string };
		};
		expect(result.status).toBe(409);
		expect(result.data.scope).toBe('assistant-endpoint');
		const view = await stored();
		expect(view.provider).toBe('anthropic');
		expect(view.models.chat).toBe('claude-x');
		expect(view.spendCapUsd).toBeUndefined();
	});

	it('does not test when the save is refused', async () => {
		testedWith.length = 0;
		await storeConfig({ provider: 'anthropic' });
		const form = new FormData();
		form.set('provider', 'custom');
		form.set('shownProvider', 'custom');
		form.set('endpoint', 'http://local/v1');
		const result = (await call('testAssistant', form)) as { status?: number };
		expect(result.status).toBe(409);
		expect(testedWith).toEqual([]);
		expect((await stored()).provider).toBe('anthropic');
	});

	it('saves a switch away from the provider shown', async () => {
		await saveEndpoint({ shownProvider: 'custom', provider: 'anthropic' });
		expect((await stored()).provider).toBe('anthropic');
	});

	it('saves a save made before the switch reloaded, which still posts the new provider', async () => {
		await storeConfig({ provider: 'anthropic' });
		await saveEndpoint({
			shownProvider: 'custom',
			pickedProviders: 'anthropic',
			provider: 'anthropic',
			spendCapUsd: '5'
		});
		const view = await stored();
		expect(view.provider).toBe('anthropic');
		expect(view.spendCapUsd).toBe(5);
	});

	// #1989: a switch to a preset and straight back, the second save made
	// before the first one's reload, is the form's own switch, not another tab's.
	it('saves a switch back to the shown provider after a switch this form made', async () => {
		await storeConfig({ provider: 'anthropic', apiKeyEnc: encryptSecret('sk-ant') });
		await saveEndpoint({
			shownProvider: 'custom',
			pickedProviders: 'anthropic,custom',
			endpoint: 'http://back/v1'
		});
		const view = await stored();
		expect(view.provider).toBe('custom');
		expect(view.endpoint).toBe('http://back/v1');
		expect(view.hasKey).toBe(false);
	});

	it('refuses a switch back when the provider was changed elsewhere', async () => {
		await storeConfig({ provider: 'anthropic' });
		const result = (await saveEndpoint({
			shownProvider: 'custom',
			pickedProviders: 'openai,custom'
		})) as { status?: number };
		expect(result.status).toBe(409);
		expect((await stored()).provider).toBe('anthropic');
	});

	// #1992: a form shown for one provider picking the one another tab already
	// switched to would save its stale fields over that provider's: an empty
	// custom base URL, which also drops the key.
	it('refuses a pick of the provider already stored, made from a form shown for another', async () => {
		await storeConfig({ endpoint: 'http://other-tab/v1', apiKeyEnc: encryptSecret('sk-x') });
		const result = (await saveEndpoint({
			shownProvider: 'anthropic',
			provider: 'custom',
			endpoint: ''
		})) as { status?: number };
		expect(result.status).toBe(409);
		const view = await stored();
		expect(view.endpoint).toBe('http://other-tab/v1');
		expect(view.hasKey).toBe(true);
	});

	it('refuses when a switch commits while the save is running', async () => {
		await storeConfig({ models: { chat: 'local-model' } });
		const result = (await whileRowLocked(
			`update users set llm_config = '{"provider":"anthropic","models":{"chat":"claude-x"}}'::jsonb where id = $1`,
			() => saveEndpoint({ shownProvider: 'custom', spendCapUsd: '5' })
		)) as { status?: number };
		expect(result.status).toBe(409);
		const view = await stored();
		expect(view.provider).toBe('anthropic');
		expect(view.models.chat).toBe('claude-x');
	});
});

// #1978: a Models save shown before the endpoint moved to another host still
// carries the old host's prices.
describe('Models saves shown for an endpoint the account has since left', () => {
	const oldPrices = {
		shownProvider: 'custom',
		shownEndpoint: 'http://local/v1',
		chat: 'some-model',
		'price-in-some-model': '3',
		'price-out-some-model': '15'
	};

	it('refuses prices shown for another host', async () => {
		await storeConfig({ endpoint: 'http://other-host/v1' });
		const result = (await saveModels(oldPrices)) as { status: number; data: { scope: string } };
		expect(result.status).toBe(409);
		expect(result.data.scope).toBe('assistant-models');
		expect((await stored()).modelPricingManual ?? {}).toEqual({});
	});

	it('refuses when a host change commits while the save is running', async () => {
		const result = (await whileRowLocked(
			`update users set llm_config = llm_config || '{"endpoint":"http://other-host/v1","modelPricingManual":{}}'::jsonb where id = $1`,
			() => saveModels(oldPrices)
		)) as { status?: number };
		expect(result.status).toBe(409);
		const view = await stored();
		expect(view.endpoint).toBe('http://other-host/v1');
		expect(view.modelPricingManual ?? {}).toEqual({});
	});

	it('saves when only the port changed, which keeps the prices', async () => {
		await storeConfig({ endpoint: 'http://local:8080/v1' });
		const result = (await saveModels(oldPrices)) as { status?: number };
		expect(result.status).toBeUndefined();
		expect((await stored()).modelPricingManual?.['some-model']).toBeDefined();
	});

	it('saves a form shown with no base URL yet', async () => {
		const result = (await saveModels({ ...oldPrices, shownEndpoint: '' })) as {
			status?: number;
		};
		expect(result.status).toBeUndefined();
	});
});

// #1973: each form's save merges onto what is stored when it writes, so a
// save that started before another form's landed does not write that form's
// fields back as they were.
describe('saves from different forms at once', () => {
	const identity = new FormData();
	identity.set('assistantName', 'Wren');
	identity.set('persona', 'concise');

	beforeEach(async () => {
		await storeConfig({ enabled: true });
	});

	it.each([
		['Identity', () => call('saveAssistantIdentity', identity)],
		['Endpoint', () => saveEndpoint({ spendCapUsd: '5' })],
		['Models', () => saveModels({ shownProvider: 'custom', chat: 'new-model' })]
	])('keeps the kill switch engaged when it lands during the %s form save', async (_, save) => {
		const result = (await whileRowLocked(
			`update users set llm_config = llm_config || '{"enabled":false}'::jsonb where id = $1`,
			save
		)) as { status?: number };
		expect(result.status).toBeUndefined();
		expect((await stored()).enabled).toBe(false);
	});

	it('keeps model picks that land during a kill switch save', async () => {
		const killSwitch = new FormData();
		killSwitch.set('killSwitch', 'on');
		await whileRowLocked(
			`update users set llm_config = llm_config || '{"models":{"chat":"new-model"}}'::jsonb where id = $1`,
			() => call('toggleAssistant', killSwitch)
		);
		const view = await stored();
		expect(view.enabled).toBe(false);
		expect(view.models.chat).toBe('new-model');
	});

	it('keeps model picks that land during an Endpoint save', async () => {
		await whileRowLocked(
			`update users set llm_config = llm_config || '{"models":{"chat":"new-model"}}'::jsonb where id = $1`,
			() => saveEndpoint({ spendCapUsd: '5' })
		);
		const view = await stored();
		expect(view.models.chat).toBe('new-model');
		expect(view.spendCapUsd).toBe(5);
	});
});

describe('testAssistant', () => {
	beforeEach(() => {
		testedWith.length = 0;
	});

	it('saves the form before testing, so a key typed just now is used', async () => {
		const form = new FormData();
		form.set('provider', 'custom');
		form.set('endpoint', 'http://local/v1');
		form.set('apiKey', 'sk-new');
		const result = await call('testAssistant', form);
		expect(testedWith).toEqual([{ hasKey: true }]);
		expect(result).toEqual({ scope: 'assistant-test', reply: 'Hello.' });
	});

	it('does not test when the save is refused', async () => {
		const form = new FormData();
		form.set('provider', 'custom');
		form.set('endpoint', 'http://local/v1');
		form.set('spendCapUsd', 'abc');
		const result = (await call('testAssistant', form)) as { status?: number };
		expect(result.status).toBe(400);
		expect(testedWith).toEqual([]);
	});
});

describe('saveEmbeddings', () => {
	function saveEmbeddings(
		fields: Record<string, string>,
		action: keyof typeof actions = 'saveEmbeddings'
	) {
		const form = new FormData();
		form.set('embeddingsProvider', 'custom');
		form.set('embeddingsEndpoint', 'http://localhost:11434/v1');
		form.set('embeddingsModel', 'nomic-embed-text');
		for (const [key, value] of Object.entries(fields)) form.set(key, value);
		return call(action, form);
	}

	it('stores the price per token from dollars per million, and leaves the Assistant alone', async () => {
		const result = await saveEmbeddings({ embeddingsEnabled: 'on', embeddingsPrice: '0.02' });
		expect(result).toEqual({ scope: 'embeddings', saved: true });
		const view = await embeddingsView(db, userId);
		expect(view).toMatchObject({ enabled: true, model: 'nomic-embed-text' });
		expect(view.pricePerToken).toBeCloseTo(0.00000002, 12);
		expect((await stored()).endpoint).toBe('http://local/v1');
		// An emptied box clears the price.
		await saveEmbeddings({ embeddingsPrice: '' });
		expect((await embeddingsView(db, userId)).pricePerToken).toBeUndefined();
	});

	it('refuses a price that is not an amount', async () => {
		const result = (await saveEmbeddings({ embeddingsPrice: '-1' })) as {
			status: number;
			data: { scope: string };
		};
		expect(result.status).toBe(400);
		expect(result.data.scope).toBe('embeddings');
	});

	// The form posts what it was shown with; the server alone clears what a
	// provider switch leaves behind (#1951, #1958).
	describe('on a provider switch', () => {
		const shownCustom = {
			embeddingsShownProvider: 'custom',
			embeddingsShownModel: 'nomic-embed-text',
			embeddingsShownPrice: '0.02'
		};
		async function setUpCustom() {
			await saveEmbeddings({ embeddingsPrice: '0.02' });
			expect(await embeddingsView(db, userId)).toMatchObject({
				provider: 'custom',
				model: 'nomic-embed-text'
			});
		}

		it('clears the model and price the form carried over', async () => {
			await setUpCustom();
			const result = (await saveEmbeddings({
				...shownCustom,
				embeddingsProvider: 'openai',
				embeddingsPrice: '0.02'
			})) as { message: string };
			expect(result.message).toMatch(/model name was cleared/);
			const view = await embeddingsView(db, userId);
			expect(view).toMatchObject({ provider: 'openai', model: '' });
			expect(view.pricePerToken).toBeUndefined();
		});

		it('clears them again from a save made before the switch reloaded the form', async () => {
			await setUpCustom();
			await saveEmbeddings({
				...shownCustom,
				embeddingsProvider: 'openai',
				embeddingsPrice: '0.02'
			});
			await saveEmbeddings({
				...shownCustom,
				embeddingsPickedProviders: 'openai',
				embeddingsProvider: 'openai',
				embeddingsPrice: '0.02',
				embeddingsEnabled: 'on'
			});
			const view = await embeddingsView(db, userId);
			expect(view).toMatchObject({ provider: 'openai', model: '', enabled: true });
			expect(view.pricePerToken).toBeUndefined();
		});

		it('keeps a model and price typed for the new provider', async () => {
			await setUpCustom();
			await saveEmbeddings({
				...shownCustom,
				embeddingsProvider: 'openai',
				embeddingsModel: 'text-embedding-3-small',
				embeddingsPrice: '0.03'
			});
			const view = await embeddingsView(db, userId);
			expect(view.model).toBe('text-embedding-3-small');
			expect(view.pricePerToken).toBeCloseTo(0.00000003, 12);
		});

		// #1958: the switch's save failed, so the form still shows the old
		// provider with its model and price, and the next save keeps them.
		it('keeps them on a save back on the provider shown', async () => {
			await setUpCustom();
			await saveEmbeddings({ ...shownCustom, embeddingsPrice: '0.02', embeddingsEnabled: 'on' });
			const view = await embeddingsView(db, userId);
			expect(view.model).toBe('nomic-embed-text');
			expect(view.pricePerToken).toBeCloseTo(0.00000002, 12);
		});

		// #1964: the base URL moved, and a save made before that reload still
		// carries the old server's price.
		it('clears a carried price from a save made before a base URL change reloaded', async () => {
			await setUpCustom();
			const shownA = { ...shownCustom, embeddingsShownEndpoint: 'http://localhost:11434/v1' };
			await saveEmbeddings({
				...shownA,
				embeddingsEndpoint: 'http://other-server/v1',
				embeddingsPrice: '0.02'
			});
			await saveEmbeddings({
				...shownA,
				embeddingsEndpoint: 'http://other-server/v1',
				embeddingsPrice: '0.02',
				embeddingsEnabled: 'on'
			});
			const view = await embeddingsView(db, userId);
			expect(view).toMatchObject({ endpoint: 'http://other-server/v1', enabled: true });
			expect(view.pricePerToken).toBeUndefined();
		});

		it('clears a carried price from a save made before a model change reloaded', async () => {
			await setUpCustom();
			await saveEmbeddings({ ...shownCustom, embeddingsModel: 'mxbai', embeddingsPrice: '0.02' });
			await saveEmbeddings({
				...shownCustom,
				embeddingsModel: 'mxbai',
				embeddingsPrice: '0.02',
				embeddingsEnabled: 'on'
			});
			expect((await embeddingsView(db, userId)).pricePerToken).toBeUndefined();
		});

		// #1961: the confirm says the price is cleared on a switch to a custom
		// server with no base URL yet, so it is.
		it('clears a carried price on a switch to a custom server with no base URL', async () => {
			await saveEmbeddings({
				embeddingsProvider: 'openai',
				embeddingsModel: '',
				embeddingsPrice: '0.02'
			});
			await saveEmbeddings({
				embeddingsShownProvider: 'openai',
				embeddingsShownModel: '',
				embeddingsShownPrice: '0.02',
				embeddingsProvider: 'custom',
				embeddingsEndpoint: '',
				embeddingsModel: '',
				embeddingsPrice: '0.02'
			});
			expect((await embeddingsView(db, userId)).pricePerToken).toBeUndefined();
		});
	});

	// #1982: a save shown for the provider the account had before a switch
	// landed, posting that provider back.
	it('refuses a save that posts back a provider the account has since left', async () => {
		await saveEmbeddings({ embeddingsPrice: '0.02' });
		await saveEmbeddings({
			embeddingsShownProvider: 'custom',
			embeddingsShownModel: 'nomic-embed-text',
			embeddingsShownPrice: '0.02',
			embeddingsProvider: 'openai',
			embeddingsModel: 'text-embedding-3-small',
			embeddingsPrice: '0.03'
		});
		const result = (await saveEmbeddings({
			embeddingsShownProvider: 'custom',
			embeddingsShownModel: 'nomic-embed-text',
			embeddingsShownPrice: '0.02',
			embeddingsPrice: '0.02',
			embeddingsEnabled: 'on'
		})) as { status: number; data: { scope: string } };
		expect(result.status).toBe(409);
		expect(result.data.scope).toBe('embeddings');
		const view = await embeddingsView(db, userId);
		expect(view).toMatchObject({
			provider: 'openai',
			model: 'text-embedding-3-small',
			enabled: false
		});
		expect(view.pricePerToken).toBeCloseTo(0.00000003, 12);
	});

	// #1992: a form shown for the provider before another tab's switch,
	// picking the provider that tab switched to, would clear its model and
	// price as if it were switching from the shown one.
	it('refuses a pick of the provider already stored, made from a form shown for another', async () => {
		await saveEmbeddings({
			embeddingsProvider: 'openai',
			embeddingsModel: 'text-embedding-3-small',
			embeddingsPrice: '0.03'
		});
		const result = (await saveEmbeddings({
			embeddingsShownProvider: 'custom',
			embeddingsShownEndpoint: 'http://localhost:11434/v1',
			embeddingsShownModel: 'nomic-embed-text',
			embeddingsShownPrice: '0.02',
			embeddingsProvider: 'openai',
			embeddingsModel: 'nomic-embed-text',
			embeddingsPrice: '0.02'
		})) as { status?: number };
		expect(result.status).toBe(409);
		const view = await embeddingsView(db, userId);
		expect(view).toMatchObject({ provider: 'openai', model: 'text-embedding-3-small' });
		expect(view.pricePerToken).toBeCloseTo(0.00000003, 12);
	});

	// #1989: a switch away and straight back, the second save made before the
	// first one's reload.
	it('saves a switch back to the shown provider after a switch this form made', async () => {
		await saveEmbeddings({ embeddingsProvider: 'openai', embeddingsModel: '' });
		const result = (await saveEmbeddings({
			embeddingsShownProvider: 'custom',
			embeddingsShownEndpoint: 'http://localhost:11434/v1',
			embeddingsShownModel: 'nomic-embed-text',
			embeddingsShownPrice: '',
			embeddingsPickedProviders: 'openai,custom'
		})) as { status?: number };
		expect(result.status).toBeUndefined();
		expect((await embeddingsView(db, userId)).provider).toBe('custom');
	});

	it('refuses a switch back when the provider was changed elsewhere', async () => {
		await saveEmbeddings({ embeddingsProvider: 'openai', embeddingsModel: '' });
		const result = (await saveEmbeddings({
			embeddingsShownProvider: 'custom',
			embeddingsShownEndpoint: 'http://localhost:11434/v1',
			embeddingsShownModel: 'nomic-embed-text',
			embeddingsShownPrice: '',
			embeddingsPickedProviders: 'voyage,custom'
		})) as { status?: number };
		expect(result.status).toBe(409);
		expect((await embeddingsView(db, userId)).provider).toBe('openai');
	});

	// #1984: the save reads and writes under one lock, so a key another tab
	// saved meanwhile is kept by a save with a blank key box.
	it('keeps a key saved by another tab while it runs', async () => {
		await saveEmbeddings({});
		const enc = encryptSecret('sk-other-tab');
		const result = (await whileRowLocked(
			`update users set llm_config = jsonb_set(llm_config, '{embeddings,apiKeyEnc}', '"${enc}"'::jsonb) where id = $1`,
			() => saveEmbeddings({ embeddingsEnabled: 'on' })
		)) as { status?: number };
		expect(result.status).toBeUndefined();
		const view = await embeddingsView(db, userId);
		expect(view).toMatchObject({ enabled: true, hasKey: true });
	});

	it('saves before it tests, and reports a failed test under its own scope', async () => {
		const result = (await saveEmbeddings(
			{ embeddingsEndpoint: 'http://127.0.0.1:9/v1' },
			'testEmbeddings'
		)) as { scope: string; message: string };
		expect((await embeddingsView(db, userId)).endpoint).toBe('http://127.0.0.1:9/v1');
		// Not a fail(): the save landed, so the page must reload its data. The
		// default egress policy refuses a loopback address before connecting.
		expect(result.scope).toBe('embeddings-test');
		expect(result.message).toMatch(/Blocked egress/);
	});
});
