import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { embeddingIndexes, stories, universes, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';
import { seedEmbeddings } from './seed';

// The Assistant model and endpoint forms, called as the real account actions
// against the test database, with what they stored read back afterwards.

vi.mock('#lib/server/db', () => import('./mock-db'));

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

// A move of the embeddings model or server stops the writer's index jobs.
const cancelEmbeddingsJobs = vi.fn<(userId: string) => Promise<number>>(async () => 0);
vi.mock('#lib/server/jobs', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/jobs')>()),
	cancelEmbeddingsJobs
}));

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { accountLlmView } = await import('#lib/server/llm/config');
const { embeddingsView } = await import('#lib/server/llm/embeddings');
const { encryptSecret } = await import('#lib/server/crypto');
const { createProfile } = await import('#lib/server/connection-profiles');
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
	cancelEmbeddingsJobs.mockClear();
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

function call(action: keyof typeof actions, form: FormData, signal = new AbortController().signal) {
	const run = actions[action] as (event: unknown) => Promise<unknown>;
	return run({ request: { formData: async () => form, signal }, locals: { user: { id: userId } } });
}

function saveModels(fields: Record<string, string>) {
	const form = new FormData();
	for (const [key, value] of Object.entries(fields)) form.set(key, value);
	return call('saveAssistantModels', form);
}

// The Endpoint form posts the connection it was shown with, never a new one.
function endpointForm(fields: Record<string, string>) {
	const form = new FormData();
	form.set('shownProvider', 'custom');
	form.set('shownEndpoint', 'http://local/v1');
	for (const [key, value] of Object.entries(fields)) form.set(key, value);
	return form;
}

function saveEndpoint(fields: Record<string, string>) {
	return call('saveAssistantEndpoint', endpointForm(fields));
}

// A change of provider or base URL, made from a page showing the stored
// connection unless the fields say otherwise.
function switchConnection(fields: Record<string, string>) {
	const form = new FormData();
	form.set('shownProvider', 'custom');
	form.set('shownEndpoint', 'http://local/v1');
	form.set('provider', 'custom');
	form.set('endpoint', 'http://local/v1');
	for (const [key, value] of Object.entries(fields)) form.set(key, value);
	return call('switchAssistantConnection', form);
}

type Refusal = { status?: number; data?: { scope?: string; message?: string } };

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

describe('saveAssistantModels image reading', () => {
	it('marks a model whose box was ticked, and unmarks one whose box was cleared', async () => {
		await storeConfig({ modelVision: { 'small-model': true } });
		await saveModels({ reviewer: 'big-model', 'vision-big-model': 'on' });
		expect((await stored()).modelVision).toEqual({ 'big-model': true, 'small-model': true });
		await saveModels({ reviewer: 'big-model', 'vision-small-model': '' });
		expect((await stored()).modelVision).toEqual({ 'big-model': true });
	});

	it('leaves the marks alone when no box was edited', async () => {
		await storeConfig({ modelVision: { 'big-model': true } });
		await saveModels({ reviewer: 'big-model' });
		expect((await stored()).modelVision).toEqual({ 'big-model': true });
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
				message: expect.stringMatching(/except the price for big-model\. Enter both prices/),
				// The page keeps these price edits unsaved (#2037).
				unfinished: ['big-model']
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
		await switchConnection({ endpoint: 'http://elsewhere/v1' });
		const view = await stored();
		expect(view.endpoint).toBe('http://elsewhere/v1');
		expect(view.modelPricingManual).toBeUndefined();
		expect(view.modelContextManual).toEqual({ 'big-model': 4096 });
	});

	it('drops them when the provider changes', async () => {
		await storeConfig({ modelPricingManual: typed });
		await switchConnection({ provider: 'anthropic' });
		expect((await stored()).modelPricingManual).toBeUndefined();
	});

	it('says which prices a change of endpoint cleared (staging review 2)', async () => {
		await storeConfig({
			modelPricingManual: { ...typed, 'small-model': { prompt: 3, completion: 4 } }
		});
		const moved = await switchConnection({ endpoint: 'http://127.0.0.1/v1' });
		expect(moved).toMatchObject({
			scope: 'assistant-endpoint',
			saved: true,
			message: expect.stringMatching(
				/prices you typed for big-model, small-model were cleared.*spend cap/
			)
		});
		// Nothing left to clear, and a change that clears nothing says nothing.
		const again = await switchConnection({
			shownEndpoint: 'http://127.0.0.1/v1',
			endpoint: 'http://elsewhere/v1'
		});
		expect(again).toEqual({ scope: 'assistant-endpoint', saved: true });
		await storeConfig({ modelPricingManual: typed });
		const same = await switchConnection({ endpoint: 'http://local/v2' });
		expect(same).toEqual({ scope: 'assistant-endpoint', saved: true });
	});

	it('keeps them when the endpoint stays on the same host', async () => {
		await storeConfig({ modelPricingManual: typed });
		await switchConnection({ endpoint: 'http://local/v2' });
		expect((await stored()).modelPricingManual).toEqual(typed);
	});

	it('keeps them when only the port or the scheme changes', async () => {
		await storeConfig({ modelPricingManual: typed });
		await switchConnection({ endpoint: 'https://local:8443/v1' });
		expect((await stored()).modelPricingManual).toEqual(typed);
	});
});

describe('"Can read images" marks when the endpoint changes', () => {
	const marks = { 'big-model': true };
	const vision = async () => (await stored()).modelVision ?? {};

	it('drops them, and says so, when the endpoint moves to another host', async () => {
		await storeConfig({ modelVision: marks });
		const moved = await switchConnection({ endpoint: 'http://elsewhere/v1', mayClear: 'vision' });
		expect(moved).toMatchObject({
			saved: true,
			message: expect.stringContaining('models you marked as able to read images were cleared')
		});
		expect(await vision()).toEqual({});
	});

	it('drops them when the provider changes', async () => {
		await storeConfig({ modelVision: marks });
		await switchConnection({ provider: 'anthropic' });
		expect(await vision()).toEqual({});
	});

	it('refuses a change that did not ask about them', async () => {
		await storeConfig({ modelVision: marks });
		const result = (await switchConnection({
			endpoint: 'http://elsewhere/v1',
			mayClear: ''
		})) as Refusal;
		expect(result.status).toBe(409);
		expect(await vision()).toEqual(marks);
	});

	it('keeps them when only the port or the scheme changes', async () => {
		await storeConfig({ modelVision: marks });
		await switchConnection({ endpoint: 'https://local:8443/v1', mayClear: '' });
		expect(await vision()).toEqual(marks);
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

// #2014: the forms post only the fields the writer edited, and a save writes
// only what it posts, so a tab loaded before another tab's change never puts
// the old value back.
describe('saveAssistantEndpoint writes only the fields posted', () => {
	it('leaves every field it was not sent', async () => {
		await storeConfig({
			spendCapUsd: 2,
			spendWarnUsd: 1,
			toolProfile: 'minimal',
			cacheTtl: '1h',
			extraParams: { min_p: 0.1 },
			webSearch: true,
			toolCallLimit: 30
		});
		const result = await saveEndpoint({ apiKey: 'sk-local' });
		expect(result).toEqual({ scope: 'assistant-endpoint', saved: true });
		expect(await stored()).toMatchObject({
			hasKey: true,
			spendCapUsd: 2,
			spendWarnUsd: 1,
			toolProfile: 'minimal',
			cacheTtl: '1h',
			extraParams: { min_p: 0.1 },
			webSearch: true,
			toolCallBudget: 30
		});
	});

	it('writes each field posted, even one posted as stored', async () => {
		await storeConfig({ spendCapUsd: 10, spendWarnUsd: 3, extraParams: { top_p: 0.9 } });
		await saveEndpoint({
			spendCapUsd: '',
			spendWarnUsd: '3',
			toolProfile: 'minimal',
			cacheTtl: '1h',
			extraParams: '',
			webSearch: 'on'
		});
		const view = await stored();
		expect(view).toMatchObject({
			spendWarnUsd: 3,
			toolProfile: 'minimal',
			cacheTtl: '1h',
			webSearch: true
		});
		expect(view.spendCapUsd).toBeUndefined();
		expect(view.extraParams ?? {}).toEqual({});
	});

	it('turns web search off only when the box is posted unchecked', async () => {
		await storeConfig({ webSearch: true });
		await saveEndpoint({ spendCapUsd: '5' });
		expect((await stored()).webSearch).toBe(true);
		await saveEndpoint({ webSearch: '' });
		expect((await stored()).webSearch).toBe(false);
	});
});

describe('a key of only spaces', () => {
	async function storedKey(): Promise<string | null> {
		const { decryptSecret } = await import('#lib/server/crypto');
		const [row] = await db
			.select({ llmConfig: users.llmConfig })
			.from(users)
			.where(eq(users.id, userId));
		const enc = (row.llmConfig as { apiKeyEnc?: string; embeddings?: { apiKeyEnc?: string } })
			.apiKeyEnc;
		return enc ? decryptSecret(enc) : null;
	}

	it('keeps the stored Assistant key, and a key with spaces around it is saved trimmed', async () => {
		await storeConfig({ apiKeyEnc: encryptSecret('sk-real') });
		await saveEndpoint({ apiKey: '   ' });
		expect(await storedKey()).toBe('sk-real');
		await saveEndpoint({ apiKey: ' sk-new ' });
		expect(await storedKey()).toBe('sk-new');
	});
});

describe('saveAssistantIdentity writes only the fields posted', () => {
	it('keeps the name another tab saved when only the style is posted (#2014)', async () => {
		await storeConfig({ assistantName: 'Renamed in tab 2', persona: 'balanced' });
		const style = new FormData();
		style.set('persona', 'concise');
		await call('saveAssistantIdentity', style);
		expect(await stored()).toMatchObject({ assistantName: 'Renamed in tab 2', persona: 'concise' });
		const name = new FormData();
		name.set('assistantName', 'Wren');
		await call('saveAssistantIdentity', name);
		expect(await stored()).toMatchObject({ assistantName: 'Wren', persona: 'concise' });
	});
});

describe('saveAssistantModels writes only the fields posted', () => {
	it('keeps the picks, context windows and prices it was not sent', async () => {
		await storeConfig({
			models: { chat: 'newer-model', reviewer: 'b' },
			modelContextManual: { m: 64000 },
			modelPricingManual: { m: { prompt: 0.000003, completion: 0.00001 } }
		});
		await saveModels({ shownProvider: 'custom', shownEndpoint: 'http://local/v1', reviewer: '' });
		const view = await stored();
		expect(view.models).toEqual({ chat: 'newer-model' });
		expect(view.modelContextManual).toEqual({ m: 64000 });
		expect(view.modelPricingManual?.m?.prompt).toBeCloseTo(0.000003, 12);
	});

	it('changes one half of a price and keeps the stored other half', async () => {
		await storeConfig({ modelPricingManual: { m: { prompt: 0.000003, completion: 0.00001 } } });
		await saveModels({ 'price-in-m': '1' });
		const price = (await stored()).modelPricingManual?.m;
		expect(price?.prompt).toBeCloseTo(0.000001, 12);
		expect(price?.completion).toBeCloseTo(0.00001, 12);
	});

	// #2014: Tune posts only what was changed in it.
	it("changes only a role's temperature, keeping its other tuning another tab saved", async () => {
		await storeConfig({
			tuning: {
				chat: { maxTokens: 4000, thinking: true, extraParams: { top_k: 20 } },
				reviewer: { temperature: 0.2 }
			}
		});
		await saveModels({ 'chat-temperature': '0.7' });
		const { tuning } = await stored();
		expect(tuning.chat).toEqual({
			maxTokens: 4000,
			thinking: true,
			extraParams: { top_k: 20 },
			temperature: 0.7
		});
		expect(tuning.reviewer).toEqual({ temperature: 0.2 });
	});

	it('keeps a pick another tab saved while its own save waited for the row', async () => {
		await storeConfig({ models: { chat: 'a' } });
		await whileRowLocked(
			`update users set llm_config = llm_config || '{"models":{"chat":"a","reviewer":"from-tab-2"},"tuning":{"chat":{"maxTokens":900}}}'::jsonb where id = $1`,
			() => saveModels({ chat: 'b', 'chat-temperature': '0.5' })
		);
		const view = await stored();
		expect(view.models).toEqual({ chat: 'b', reviewer: 'from-tab-2' });
		expect(view.tuning.chat).toEqual({ maxTokens: 900, temperature: 0.5 });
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
		await saveEndpoint({ spendCapUsd: '5' });
		expect(await storedLimit()).toBeUndefined();
		expect((await stored()).toolCallBudget).toBe(20);
	});

	it('stores a limit the writer changed', async () => {
		await saveEndpoint({ toolCallLimit: '35' });
		expect(await storedLimit()).toBe(35);
		expect((await stored()).toolCallBudget).toBe(35);
	});

	it('refuses a limit outside 1 to 100, or not a whole number', async () => {
		await storeConfig({ toolCallLimit: 30 });
		for (const value of ['0', '101', '2.5', 'abc']) {
			const result = (await saveEndpoint({ toolCallLimit: value })) as { status?: number };
			expect(result.status).toBe(400);
		}
		expect((await stored()).toolCallBudget).toBe(30);
	});
});

describe('saveAssistantEndpoint lookups per review area', () => {
	async function storedAreaLimit() {
		const [row] = await db
			.select({ llmConfig: users.llmConfig })
			.from(users)
			.where(eq(users.id, userId));
		return (row.llmConfig as Record<string, unknown>).reviewAreaBudget;
	}

	it('does not pin the default when an unrelated field is saved', async () => {
		await saveEndpoint({ spendCapUsd: '5' });
		expect(await storedAreaLimit()).toBeUndefined();
		expect((await stored()).reviewAreaBudget).toBe(64);
	});

	it('does not pin the default when the whole form is posted as shown', async () => {
		await saveEndpoint({
			toolProfile: 'full',
			toolCallLimit: '20',
			reviewAreaLimit: '64',
			spendCapUsd: '5',
			spendWarnUsd: '',
			cacheTtl: '5m',
			extraParams: ''
		});
		expect(await storedAreaLimit()).toBeUndefined();
		expect((await stored()).reviewAreaBudget).toBe(64);
	});

	it('stores the default once the writer has chosen another figure', async () => {
		await storeConfig({ reviewAreaBudget: 80 });
		await saveEndpoint({ reviewAreaLimit: '64' });
		expect(await storedAreaLimit()).toBe(64);
	});

	it('stores a figure the writer changed, at either end of the range', async () => {
		await saveEndpoint({ reviewAreaLimit: '90' });
		expect(await storedAreaLimit()).toBe(90);
		expect((await stored()).reviewAreaBudget).toBe(90);
		await saveEndpoint({ reviewAreaLimit: '16' });
		expect((await stored()).reviewAreaBudget).toBe(16);
		await saveEndpoint({ reviewAreaLimit: '100' });
		expect((await stored()).reviewAreaBudget).toBe(100);
	});

	it('refuses a figure outside 16 to 100, or not a whole number', async () => {
		await storeConfig({ reviewAreaBudget: 40 });
		for (const value of ['15', '101', '0', '32.5', 'abc']) {
			const result = (await saveEndpoint({ reviewAreaLimit: value })) as { status?: number };
			expect(result.status).toBe(400);
		}
		expect((await stored()).reviewAreaBudget).toBe(40);
	});
});

describe('switchAssistantConnection', () => {
	it('switches the provider and clears what belonged to the old one', async () => {
		await storeConfig({
			apiKeyEnc: encryptSecret('sk-local'),
			models: { chat: 'local-model' },
			modelPricingManual: { 'local-model': { prompt: 1, completion: 2 } },
			modelPricing: { 'local-model': { prompt: 3, completion: 4 } },
			modelContext: { 'local-model': 8192 },
			extraParams: { min_p: 0.05 },
			tuning: { chat: { temperature: 0.4, extraParams: { top_k: 20 } } },
			spendCapUsd: 5
		});
		const result = await switchConnection({ provider: 'anthropic' });
		expect(result).toEqual({
			scope: 'assistant-endpoint',
			saved: true,
			message: expect.any(String)
		});
		const view = await stored();
		expect(view).toMatchObject({
			provider: 'anthropic',
			endpoint: 'https://api.anthropic.com',
			hasKey: false,
			models: {},
			tuning: { chat: { temperature: 0.4 } },
			spendCapUsd: 5
		});
		expect(view.modelPricingManual ?? {}).toEqual({});
		expect(view.modelPricing ?? {}).toEqual({});
		expect(view.modelContext ?? {}).toEqual({});
		expect(view.extraParams ?? {}).toEqual({});
	});

	// #2006: what a switch clears that the page does not show as gone.
	it('names the universe and story model choices and the extra settings it cleared', async () => {
		await storeConfig({ tuning: { chat: { extraParams: { top_k: 20 } } } });
		const [universe] = await db
			.insert(universes)
			.values({
				ownerId: userId,
				name: 'Tides',
				slug: 'tides',
				llmConfig: { models: { chat: 'local-model' } }
			})
			.returning({ id: universes.id });
		await db.insert(stories).values({
			universeId: universe.id,
			ownerId: userId,
			title: 'Ebb',
			slug: 'ebb',
			llmConfig: { enabled: false, models: { review: 'local-model' } }
		});
		const result = (await switchConnection({ provider: 'openai' })) as { message: string };
		expect(result.message).toBe(
			'Saved. The models chosen for your universes and stories, and your extra request settings were cleared because the provider or base URL changed.'
		);
		const [story] = await db.select({ llmConfig: stories.llmConfig }).from(stories);
		expect(story.llmConfig).toEqual({ enabled: false });
		expect((await stored()).tuning.chat?.extraParams).toBeUndefined();
	});

	it('says nothing more when the switch had nothing else to clear', async () => {
		expect(await switchConnection({ provider: 'openai' })).toEqual({
			scope: 'assistant-endpoint',
			saved: true
		});
	});

	it('names account extra settings alone', async () => {
		await storeConfig({ extraParams: { min_p: 0.05 } });
		const result = (await switchConnection({ provider: 'openai' })) as { message: string };
		expect(result.message).toBe(
			'Saved. Your extra request settings were cleared because the provider or base URL changed.'
		);
	});

	it('names the key and the picks it cleared', async () => {
		await storeConfig({ apiKeyEnc: encryptSecret('sk-local'), models: { chat: 'local-model' } });
		const result = (await switchConnection({ provider: 'openai' })) as { message: string };
		expect(result.message).toBe(
			'Saved. Your API key and the models picked for each role were cleared because the provider or base URL changed.'
		);
	});

	// Round 14 review M1: a switch applies only when it clears nothing beyond
	// what the page asked about; another tab may have saved more meanwhile.
	it('refuses with 409 a switch that would clear something it did not ask about', async () => {
		await storeConfig({ apiKeyEnc: encryptSecret('sk-other-tab'), models: { chat: 'm' } });
		const result = (await switchConnection({ provider: 'openai', mayClear: 'key' })) as Refusal;
		expect(result.status).toBe(409);
		expect(result.data?.message).toMatch(/saved somewhere else meanwhile/);
		expect(await stored()).toMatchObject({
			provider: 'custom',
			hasKey: true,
			models: { chat: 'm' }
		});
		const asked = await switchConnection({ provider: 'openai', mayClear: 'key,picks' });
		expect(asked).toMatchObject({ saved: true });
		expect((await stored()).provider).toBe('openai');
	});

	it('refuses a switch that asked about nothing when a universe choice was saved meanwhile', async () => {
		await db.insert(universes).values({
			ownerId: userId,
			name: 'Tides',
			slug: 'tides',
			llmConfig: { models: { chat: 'x' } }
		});
		const result = (await switchConnection({ provider: 'openai', mayClear: '' })) as Refusal;
		expect(result.status).toBe(409);
		const [universe] = await db.select({ llmConfig: universes.llmConfig }).from(universes);
		expect(universe.llmConfig).toEqual({ models: { chat: 'x' } });
	});

	// #2015: counted as the page counts them.
	it('does not refuse a switch over universe choices that hold no model', async () => {
		await db.insert(universes).values({
			ownerId: userId,
			name: 'Tides',
			slug: 'tides',
			llmConfig: { models: {} }
		});
		const result = await switchConnection({ provider: 'openai', mayClear: '' });
		expect(result).toEqual({ scope: 'assistant-endpoint', saved: true });
		expect((await stored()).provider).toBe('openai');
	});

	it('writes nothing once its request was given up on', async () => {
		const form = new FormData();
		form.set('shownProvider', 'custom');
		form.set('shownEndpoint', 'http://local/v1');
		form.set('provider', 'openai');
		const result = (await call('switchAssistantConnection', form, AbortSignal.abort())) as Refusal;
		expect(result.status).toBe(400);
		expect((await stored()).provider).toBe('custom');
	});

	it('refuses a base URL change that would clear a key saved meanwhile', async () => {
		await storeConfig({ apiKeyEnc: encryptSecret('sk-other-tab') });
		const result = (await switchConnection({
			endpoint: 'http://elsewhere/v1',
			mayClear: ''
		})) as Refusal;
		expect(result.status).toBe(409);
		expect((await stored()).hasKey).toBe(true);
	});

	it('moves a custom endpoint to another server, which clears the key', async () => {
		await storeConfig({ apiKeyEnc: encryptSecret('sk-local'), models: { chat: 'm' } });
		await switchConnection({ endpoint: 'http://other/v1' });
		const view = await stored();
		expect(view).toMatchObject({ endpoint: 'http://other/v1', hasKey: false });
		expect(view.models.chat).toBe('m');
	});

	it('keeps the key when the first base URL is entered after it', async () => {
		await storeConfig({ endpoint: '', apiKeyEnc: encryptSecret('sk-local') });
		await switchConnection({ shownEndpoint: '', endpoint: 'http://first/v1' });
		expect(await stored()).toMatchObject({ endpoint: 'http://first/v1', hasKey: true });
	});

	it('changes nothing else, even when the post carries other fields', async () => {
		await storeConfig({ apiKeyEnc: encryptSecret('sk-local'), spendCapUsd: 5 });
		await switchConnection({ provider: 'openai', apiKey: 'sk-sneaked', spendCapUsd: '9' });
		expect(await stored()).toMatchObject({ provider: 'openai', hasKey: false, spendCapUsd: 5 });
	});

	it('refuses a bad URL and leaves the connection as it was', async () => {
		const result = (await switchConnection({ endpoint: 'ftp://nope' })) as Refusal;
		expect(result.status).toBe(400);
		expect((await stored()).endpoint).toBe('http://local/v1');
	});

	// #1997, #2001: a change made from a page showing another provider.
	it('refuses with 409 when the provider shown is no longer stored', async () => {
		await storeConfig({ provider: 'anthropic', apiKeyEnc: encryptSecret('sk-ant') });
		const result = (await switchConnection({ provider: 'openai' })) as Refusal;
		expect(result.status).toBe(409);
		expect(result.data?.scope).toBe('assistant-endpoint');
		expect(result.data?.message).toMatch(/changed somewhere else/);
		expect(await stored()).toMatchObject({ provider: 'anthropic', hasKey: true });
	});

	it('refuses a switch back to the provider the page showed, made after another tab switched', async () => {
		await storeConfig({ provider: 'anthropic', apiKeyEnc: encryptSecret('sk-ant') });
		const result = (await switchConnection({ endpoint: 'http://local/v1' })) as Refusal;
		expect(result.status).toBe(409);
		expect(await stored()).toMatchObject({ provider: 'anthropic', hasKey: true });
	});

	// #2000: a page showing an old base URL.
	it('refuses with 409 when the base URL shown is no longer stored', async () => {
		await storeConfig({
			endpoint: 'http://other-tab/v1',
			apiKeyEnc: encryptSecret('sk-other'),
			modelPricingManual: { m: { prompt: 1, completion: 2 } }
		});
		const result = (await switchConnection({ endpoint: 'http://third/v1' })) as Refusal;
		expect(result.status).toBe(409);
		const view = await stored();
		expect(view).toMatchObject({ endpoint: 'http://other-tab/v1', hasKey: true });
		expect(view.modelPricingManual?.m).toBeDefined();
	});

	it('refuses when another change commits while it runs', async () => {
		const result = (await whileRowLocked(
			`update users set llm_config = llm_config || '{"provider":"anthropic","endpoint":"https://api.anthropic.com"}'::jsonb where id = $1`,
			() => switchConnection({ provider: 'openai' })
		)) as Refusal;
		expect(result.status).toBe(409);
		expect((await stored()).provider).toBe('anthropic');
	});
});

describe('ordinary saves never change the connection', () => {
	it('ignores a provider and base URL posted with an Endpoint save', async () => {
		await saveEndpoint({
			provider: 'anthropic',
			endpoint: 'http://elsewhere/v1',
			spendCapUsd: '5'
		});
		expect(await stored()).toMatchObject({
			provider: 'custom',
			endpoint: 'http://local/v1',
			spendCapUsd: 5
		});
	});

	it('the Models form leaves it out too', async () => {
		await storeConfig({ provider: 'anthropic', endpoint: 'https://api.anthropic.com' });
		await saveModels({ chat: 'some-model' });
		expect((await stored()).provider).toBe('anthropic');
	});

	// #1982, #1998: an Endpoint save from a page shown before a switch.
	it('refuses an Endpoint save shown for another provider, key and all', async () => {
		await storeConfig({ provider: 'openai', endpoint: 'https://api.openai.com/v1' });
		const result = (await saveEndpoint({ apiKey: 'sk-for-custom', spendCapUsd: '5' })) as Refusal;
		expect(result.status).toBe(409);
		expect(result.data?.scope).toBe('assistant-endpoint');
		expect(await stored()).toMatchObject({ provider: 'openai', hasKey: false });
		expect((await stored()).spendCapUsd).toBeUndefined();
	});

	// #2000: an Endpoint save from a page shown before the base URL moved.
	it("refuses an Endpoint save shown for another base URL, keeping the other tab's key and prices", async () => {
		await storeConfig({
			endpoint: 'http://other-tab/v1',
			apiKeyEnc: encryptSecret('sk-other'),
			modelPricingManual: { m: { prompt: 1, completion: 2 } }
		});
		const result = (await saveEndpoint({ spendCapUsd: '5' })) as Refusal;
		expect(result.status).toBe(409);
		const view = await stored();
		expect(view).toMatchObject({ endpoint: 'http://other-tab/v1', hasKey: true });
		expect(view.modelPricingManual?.m).toBeDefined();
		expect(view.spendCapUsd).toBeUndefined();
	});

	// #1999: the extra settings box still holds the old provider's settings.
	it("does not put the old provider's extra settings on the new one", async () => {
		await storeConfig({ extraParams: { min_p: 0.05 } });
		await switchConnection({ provider: 'openai' });
		const result = (await saveEndpoint({ extraParams: '{"min_p": 0.05}' })) as Refusal;
		expect(result.status).toBe(409);
		expect((await stored()).extraParams ?? {}).toEqual({});
	});

	it('stores a key typed on a page showing the stored connection, for that connection', async () => {
		await switchConnection({ provider: 'openai' });
		await call(
			'saveAssistantEndpoint',
			endpointForm({
				shownProvider: 'openai',
				shownEndpoint: 'https://api.openai.com/v1',
				apiKey: 'sk-openai'
			})
		);
		expect(await stored()).toMatchObject({ provider: 'openai', hasKey: true });
	});

	it('refuses an Endpoint save when a switch commits while it runs', async () => {
		await storeConfig({ models: { chat: 'local-model' } });
		const result = (await whileRowLocked(
			`update users set llm_config = '{"provider":"anthropic","models":{"chat":"claude-x"}}'::jsonb where id = $1`,
			() => saveEndpoint({ apiKey: 'sk-local', spendCapUsd: '5' })
		)) as Refusal;
		expect(result.status).toBe(409);
		const view = await stored();
		expect(view).toMatchObject({ provider: 'anthropic', hasKey: false });
		expect(view.models.chat).toBe('claude-x');
	});

	// #1956: a Models save made before a switch's reload landed.
	it('refuses picks and prices shown for a provider the account has since left', async () => {
		await storeConfig({ provider: 'anthropic', endpoint: 'https://api.anthropic.com' });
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

// #1978: a Models save shown before the endpoint moved still carries the old
// server's prices.
describe('Models saves shown for an endpoint the account has since left', () => {
	const oldPrices = {
		shownProvider: 'custom',
		shownEndpoint: 'http://local/v1',
		chat: 'some-model',
		'price-in-some-model': '3',
		'price-out-some-model': '15'
	};

	it('refuses prices shown for another base URL', async () => {
		await storeConfig({ endpoint: 'http://other-host/v1' });
		const result = (await saveModels(oldPrices)) as { status: number; data: { scope: string } };
		expect(result.status).toBe(409);
		expect(result.data.scope).toBe('assistant-models');
		expect((await stored()).modelPricingManual ?? {}).toEqual({});
	});

	it('refuses when a base URL change commits while the save is running', async () => {
		const result = (await whileRowLocked(
			`update users set llm_config = llm_config || '{"endpoint":"http://other-host/v1","modelPricingManual":{}}'::jsonb where id = $1`,
			() => saveModels(oldPrices)
		)) as { status?: number };
		expect(result.status).toBe(409);
		const view = await stored();
		expect(view.endpoint).toBe('http://other-host/v1');
		expect(view.modelPricingManual ?? {}).toEqual({});
	});

	it('saves a form shown with no base URL yet, while there is none', async () => {
		await storeConfig({ endpoint: '' });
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
		[
			'Models',
			() =>
				saveModels({ shownProvider: 'custom', shownEndpoint: 'http://local/v1', chat: 'new-model' })
		]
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
		const result = await call('testAssistant', endpointForm({ apiKey: 'sk-new' }));
		expect(testedWith).toEqual([{ hasKey: true }]);
		expect(result).toEqual({ scope: 'assistant-test', reply: 'Hello.' });
	});

	it('does not test when the save is refused', async () => {
		const result = (await call('testAssistant', endpointForm({ spendCapUsd: 'abc' }))) as {
			status?: number;
		};
		expect(result.status).toBe(400);
		expect(testedWith).toEqual([]);
	});

	it('does not test, or store the key, when the connection shown is no longer stored', async () => {
		await storeConfig({ provider: 'anthropic', endpoint: 'https://api.anthropic.com' });
		const result = (await call('testAssistant', endpointForm({ apiKey: 'sk-local' }))) as Refusal;
		expect(result.status).toBe(409);
		expect(testedWith).toEqual([]);
		expect(await stored()).toMatchObject({ provider: 'anthropic', hasKey: false });
	});
});

describe('saveEmbeddings', () => {
	let profileId: string;
	function saveEmbeddings(
		fields: Record<string, string>,
		action: keyof typeof actions = 'saveEmbeddings'
	) {
		const form = new FormData();
		form.set('embeddingsShownProfile', profileId);
		form.set('embeddingsModel', 'nomic-embed-text');
		for (const [key, value] of Object.entries(fields)) form.set(key, value);
		return call(action, form);
	}
	function useConnection(id: string) {
		const form = new FormData();
		form.set('type', 'embeddings');
		form.set('profileId', id);
		return call('useConnection', form);
	}
	async function indexed(server = 'custom http://localhost:11434') {
		const [universe] = await db
			.insert(universes)
			.values({ ownerId: userId, name: 'Tides', slug: 'tides' })
			.returning({ id: universes.id });
		await db.insert(embeddingIndexes).values({
			userId,
			universeId: universe.id,
			model: 'nomic-embed-text',
			server,
			completedAt: new Date()
		});
	}

	beforeEach(async () => {
		await storeConfig({ enabled: true });
		profileId = await seedEmbeddings(db, userId, {
			endpoint: 'http://localhost:11434/v1',
			model: 'nomic-embed-text'
		});
	});

	it('saves the switches and the model under the connection in use, and leaves the Assistant alone', async () => {
		const result = await saveEmbeddings({ embeddingsEnabled: 'on', embeddingsModel: 'mxbai' });
		expect(result).toEqual({ scope: 'embeddings', saved: true });
		expect(await embeddingsView(db, userId)).toMatchObject({
			enabled: true,
			model: 'mxbai',
			profileId
		});
		expect((await stored()).endpoint).toBe('http://local/v1');
		const [row] = await db
			.select({ llmConfig: users.llmConfig })
			.from(users)
			.where(eq(users.id, userId));
		expect(row.llmConfig).toMatchObject({ byProfile: { [profileId]: { model: 'mxbai' } } });
	});

	it('refuses with 409 a save shown for another connection', async () => {
		await seedEmbeddings(db, userId, { endpoint: 'http://other-server/v1' });
		const result = (await saveEmbeddings({ embeddingsModel: 'mxbai' })) as Refusal;
		expect(result.status).toBe(409);
		expect((await embeddingsView(db, userId)).model).toBe('fake-embed');
	});

	// #2008: a switch stops the index jobs running under the old settings and
	// says so, and says a finished index needs indexing again.
	it('stops running index jobs on a switch to another server and says what is out of date', async () => {
		await indexed();
		const other = await seedEmbeddings(db, userId, { endpoint: 'http://other-server/v1' });
		await useConnection(profileId);
		cancelEmbeddingsJobs.mockResolvedValueOnce(1);
		const result = (await useConnection(other)) as { message: string };
		expect(cancelEmbeddingsJobs).toHaveBeenCalledWith(userId);
		expect(result.message).toMatch(/Your search index was made with another model or server/);
		expect(result.message).toMatch(
			/Indexing that was running has stopped. Index your universes again under Search index to finish/
		);
		// Switching back makes the index current again.
		const back = (await useConnection(profileId)) as { message?: string };
		expect(back.message ?? '').not.toMatch(/search index was made/);
	});

	it('stops running index jobs on a switch to another connection on the same server and model, and says the index is current', async () => {
		await indexed();
		const twin = await seedEmbeddings(db, userId, {
			endpoint: 'http://localhost:11434/v2',
			model: 'nomic-embed-text'
		});
		await useConnection(profileId);
		cancelEmbeddingsJobs.mockClear();
		expect(await useConnection(twin)).toEqual({
			scope: 'connection-use',
			type: 'embeddings',
			saved: true,
			message: 'Your search index is current.'
		});
		expect(cancelEmbeddingsJobs).toHaveBeenCalledWith(userId);
	});

	it('stops running index jobs when a connection is added in use, and says it is not set up yet', async () => {
		await indexed();
		await useConnection(profileId);
		cancelEmbeddingsJobs.mockClear();
		cancelEmbeddingsJobs.mockResolvedValueOnce(1);
		const form = new FormData();
		form.set('type', 'embeddings');
		form.set('provider', 'custom');
		form.set('name', 'Elsewhere');
		form.set('endpoint', 'http://other-server/v1');
		form.set('use', '1');
		const result = (await call('createConnection', form)) as { message: string };
		expect(cancelEmbeddingsJobs).toHaveBeenCalledWith(userId);
		// No model yet: the not-ready notice speaks, not the index state.
		expect(result.message).toMatch(/because embeddings are now turned off or not fully set up/);
		expect(result.message).not.toMatch(/search index/);
	});

	it('stops no index jobs on a switch of the Assistant or Narration connection', async () => {
		await indexed();
		await useConnection(profileId);
		cancelEmbeddingsJobs.mockClear();
		for (const [type, provider] of [
			['assistant', 'custom'],
			['narration', 'openai-compatible']
		]) {
			const made = await createProfile(db, userId, {
				type: type as 'assistant' | 'narration',
				provider,
				name: `A ${type}`,
				endpoint: 'http://other-server/v1'
			});
			if (!made.ok) throw new Error(made.reason);
			const form = new FormData();
			form.set('type', type);
			form.set('profileId', made.id);
			expect(await call('useConnection', form)).toEqual({
				scope: 'connection-use',
				type,
				saved: true
			});
		}
		expect(cancelEmbeddingsJobs).not.toHaveBeenCalled();
	});

	it('stops running index jobs when the connection in use moves to another server', async () => {
		await indexed();
		const form = new FormData();
		form.set('id', profileId);
		form.set('endpoint', 'http://other-server/v1');
		form.set('shownEndpoint', 'http://localhost:11434/v1');
		const result = (await call('moveConnection', form)) as { message: string };
		expect(cancelEmbeddingsJobs).toHaveBeenCalledWith(userId);
		expect(result.message).toMatch(/Your search index was made with another model or server/);
	});

	it('stops running index jobs when the connection in use is deleted for one on another server, and says so', async () => {
		await indexed();
		const other = await seedEmbeddings(db, userId, { endpoint: 'http://other-server/v1' });
		await useConnection(profileId);
		cancelEmbeddingsJobs.mockClear();
		const form = new FormData();
		form.set('id', profileId);
		form.set('replacement', other);
		const result = (await call('deleteConnection', form)) as { deleted: boolean; notice: string };
		expect(result.deleted).toBe(true);
		expect(cancelEmbeddingsJobs).toHaveBeenCalledWith(userId);
		expect(result.notice).toMatch(/Your search index was made with another model or server/);
	});

	it('stops running index jobs when embeddings are set to no connection', async () => {
		await indexed();
		cancelEmbeddingsJobs.mockClear();
		await useConnection('');
		expect(cancelEmbeddingsJobs).toHaveBeenCalledWith(userId);
	});

	it('stops running index jobs on a base URL change on the same server, and says the index is current', async () => {
		await indexed('custom http://other-server');
		const other = await seedEmbeddings(db, userId, {
			endpoint: 'http://other-server/v1',
			model: 'nomic-embed-text'
		});
		cancelEmbeddingsJobs.mockClear();
		const form = new FormData();
		form.set('id', other);
		form.set('endpoint', 'http://other-server/v2');
		form.set('shownEndpoint', 'http://other-server/v1');
		const result = (await call('moveConnection', form)) as { message: string };
		expect(cancelEmbeddingsJobs).toHaveBeenCalledWith(userId);
		expect(result.message).toBe('Your search index is current.');
	});

	it('stops running index jobs when only the model changes, and says what is out of date', async () => {
		await indexed();
		cancelEmbeddingsJobs.mockClear();
		const result = (await saveEmbeddings({ embeddingsModel: 'mxbai' })) as { message: string };
		expect(cancelEmbeddingsJobs).toHaveBeenCalledWith(userId);
		expect(result.message).toMatch(/Your search index was made with another model or server/);
	});

	it('stops nothing when an Embeddings connection not in use moves or is deleted', async () => {
		await indexed();
		const other = await seedEmbeddings(db, userId, { endpoint: 'http://other-server/v1' });
		await useConnection(profileId);
		cancelEmbeddingsJobs.mockClear();
		const move = new FormData();
		move.set('id', other);
		move.set('endpoint', 'http://third-server/v1');
		move.set('shownEndpoint', 'http://other-server/v1');
		expect(await call('moveConnection', move)).toMatchObject({ saved: true });
		const remove = new FormData();
		remove.set('id', other);
		expect(await call('deleteConnection', remove)).toEqual({
			scope: 'connection-delete',
			deleted: true
		});
		expect(cancelEmbeddingsJobs).not.toHaveBeenCalled();
	});

	// #2022: a save that leaves embeddings not ready stops a running index now.
	it('stops running index jobs when a save turns embeddings off, and says so', async () => {
		cancelEmbeddingsJobs.mockResolvedValueOnce(1);
		const result = (await saveEmbeddings({ embeddingsEnabled: '' })) as { message: string };
		expect(cancelEmbeddingsJobs).toHaveBeenCalledWith(userId);
		expect(result.message).toMatch(
			/Indexing that was running has stopped, because embeddings are now turned off or not fully set up/
		);
		expect((await embeddingsView(db, userId)).enabled).toBe(false);
	});

	it('says nothing about indexing when a save leaves embeddings not ready with none running', async () => {
		const result = await saveEmbeddings({ embeddingsEnabled: '' });
		expect(cancelEmbeddingsJobs).toHaveBeenCalledWith(userId);
		expect(result).toEqual({ scope: 'embeddings', saved: true });
	});

	it('saves before it tests, and reports a failed test under its own scope', async () => {
		profileId = await seedEmbeddings(db, userId, { endpoint: 'http://127.0.0.1:9/v1' });
		const result = (await saveEmbeddings({ embeddingsModel: 'other-model' }, 'testEmbeddings')) as {
			scope: string;
			message: string;
		};
		expect((await embeddingsView(db, userId)).model).toBe('other-model');
		// Not a fail(): the save landed, so the page must reload its data. The
		// default egress policy refuses a loopback address before connecting.
		expect(result.scope).toBe('embeddings-test');
		expect(result.message).toMatch(
			/^Codex is not allowed to connect to 127\.0\.0\.1, because it is on a private or local network\./
		);
	});
});
