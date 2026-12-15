import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { embeddingIndexes, stories, universes, users } from '../../src/lib/server/db/schema';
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
const { actions } = await import('../../src/routes/account/[[section]]/+page.server');

let userId: string;
// The Assistant connection the account points at.
let profileId: string;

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
			role: 'user'
		})
		.returning({ id: users.id });
	userId = user.id;
	profileId = await addProfile('Local', 'custom', 'http://local/v1');
	await pool.query('update users set assistant_profile_id = $2 where id = $1', [userId, profileId]);
	cancelEmbeddingsJobs.mockClear();
});

afterAll(async () => {
	await pool.end();
});

async function addProfile(name: string, provider: string, endpoint: string): Promise<string> {
	const { rows } = await pool.query(
		`insert into connection_profiles (type, user_id, name, provider, endpoint)
		 values ('assistant', $1, $2, $3, $4) returning id`,
		[userId, name, provider, endpoint]
	);
	return rows[0].id;
}

// Stands a stored config up by hand, as earlier saves would have left it: the
// picks under the profile in use, its connection settings on the profile, and
// the rest on the account.
async function storeConfig(config: Record<string, unknown>) {
	const { models, tuning, toolProfile, cacheTtl, extraParams, webSearch, ...account } = config;
	const settings = { cacheTtl, extraParams, webSearch };
	await pool.query('update connection_profiles set settings = $2 where id = $1', [
		profileId,
		JSON.stringify(settings)
	]);
	await db
		.update(users)
		.set({ llmConfig: { ...account, byProfile: { [profileId]: { models, tuning, toolProfile } } } })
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

// The Endpoint form posts the connection it was shown with.
function endpointForm(fields: Record<string, string>) {
	const form = new FormData();
	form.set('shownProfile', profileId);
	for (const [key, value] of Object.entries(fields)) form.set(key, value);
	return form;
}

function saveEndpoint(fields: Record<string, string>) {
	return call('saveAssistantEndpoint', endpointForm(fields));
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
		const result = await saveEndpoint({ spendWarnUsd: '1' });
		expect(result).toEqual({ scope: 'assistant-endpoint', saved: true });
		expect(await stored()).toMatchObject({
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
	it('keeps the picks it was not sent', async () => {
		await storeConfig({ models: { chat: 'newer-model', reviewer: 'b' } });
		await saveModels({ shownProfile: profileId, reviewer: '' });
		expect((await stored()).models).toEqual({ chat: 'newer-model' });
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
			`update users set llm_config = jsonb_set(llm_config, array['byProfile', assistant_profile_id::text], '{"models":{"chat":"a","reviewer":"from-tab-2"},"tuning":{"chat":{"maxTokens":900}}}') where id = $1`,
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

// #2415: a form names the connection it was shown for; switching is a
// pointer change, and a save made for the one before is refused.
describe('saves for another connection', () => {
	it('refuses picks and settings shown for the connection the account has since left', async () => {
		await storeConfig({ models: { chat: 'local-model' }, extraParams: { min_p: 0.1 } });
		const other = await addProfile('Claude', 'anthropic', 'https://api.anthropic.com');
		await pool.query('update users set assistant_profile_id = $2 where id = $1', [userId, other]);

		const models = (await saveModels({
			shownProfile: profileId,
			chat: 'meant-for-local'
		})) as Refusal;
		expect(models.status).toBe(409);
		const endpoint = (await saveEndpoint({
			extraParams: '{"top_p":0.5}',
			spendCapUsd: '9'
		})) as Refusal;
		expect(endpoint.status).toBe(409);
		expect(await stored()).toMatchObject({ provider: 'anthropic', models: {} });
		expect((await stored()).spendCapUsd).toBeUndefined();

		// Back on the first one, its picks and settings are as they were.
		await pool.query('update users set assistant_profile_id = $2 where id = $1', [
			userId,
			profileId
		]);
		expect(await stored()).toMatchObject({
			models: { chat: 'local-model' },
			extraParams: { min_p: 0.1 }
		});
	});

	it('switching through Connections changes the pointer only', async () => {
		await storeConfig({ models: { chat: 'local-model' } });
		const other = await addProfile('Claude', 'anthropic', 'https://api.anthropic.com');
		const use = new FormData();
		use.set('type', 'assistant');
		use.set('profileId', other);
		expect(await call('useConnection', use)).toEqual({
			scope: 'connection-use',
			type: 'assistant',
			saved: true
		});
		expect(await stored()).toMatchObject({ profileId: other, models: {} });
		use.set('profileId', profileId);
		await call('useConnection', use);
		expect((await stored()).models).toEqual({ chat: 'local-model' });
	});
});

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
		['Models', () => saveModels({ shownProfile: profileId, chat: 'new-model' })]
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
			`update users set llm_config = jsonb_set(llm_config, array['byProfile', assistant_profile_id::text, 'models'], '{"chat":"new-model"}') where id = $1`,
			() => call('toggleAssistant', killSwitch)
		);
		const view = await stored();
		expect(view.enabled).toBe(false);
		expect(view.models.chat).toBe('new-model');
	});

	it('keeps model picks that land during an Endpoint save', async () => {
		await whileRowLocked(
			`update users set llm_config = jsonb_set(llm_config, array['byProfile', assistant_profile_id::text, 'models'], '{"chat":"new-model"}') where id = $1`,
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

	it('saves the form before testing, so settings typed just now are used', async () => {
		const result = await call('testAssistant', endpointForm({ extraParams: '{"top_p":0.5}' }));
		expect(testedWith).toEqual([{ hasKey: false }]);
		expect(result).toEqual({ scope: 'assistant-test', reply: 'Hello.' });
		expect((await stored()).extraParams).toEqual({ top_p: 0.5 });
	});

	it('does not test when the save is refused', async () => {
		const result = (await call('testAssistant', endpointForm({ spendCapUsd: 'abc' }))) as {
			status?: number;
		};
		expect(result.status).toBe(400);
		expect(testedWith).toEqual([]);
	});

	it('does not test, or save, when the connection shown is no longer the one in use', async () => {
		const other = await addProfile('Claude', 'anthropic', 'https://api.anthropic.com');
		await pool.query('update users set assistant_profile_id = $2 where id = $1', [userId, other]);
		const result = (await call('testAssistant', endpointForm({ spendCapUsd: '4' }))) as Refusal;
		expect(result.status).toBe(409);
		expect(testedWith).toEqual([]);
		expect((await stored()).spendCapUsd).toBeUndefined();
	});
});

describe('saveEmbeddings', () => {
	const SHOWN = {
		embeddingsShownProvider: 'custom',
		embeddingsShownEndpoint: 'http://localhost:11434/v1'
	};
	function saveEmbeddings(
		fields: Record<string, string>,
		action: keyof typeof actions = 'saveEmbeddings'
	) {
		const form = new FormData();
		for (const [key, value] of Object.entries(SHOWN)) form.set(key, value);
		form.set('embeddingsModel', 'nomic-embed-text');
		for (const [key, value] of Object.entries(fields)) form.set(key, value);
		return call(action, form);
	}
	function switchEmbeddings(fields: Record<string, string>) {
		const form = new FormData();
		for (const [key, value] of Object.entries(SHOWN)) form.set(key, value);
		form.set('embeddingsProvider', 'custom');
		form.set('embeddingsEndpoint', 'http://localhost:11434/v1');
		for (const [key, value] of Object.entries(fields)) form.set(key, value);
		return call('switchEmbeddingsConnection', form);
	}
	async function storeEmbeddings(config: Record<string, unknown>) {
		await db
			.update(users)
			.set({
				llmConfig: {
					enabled: true,
					embeddings: { provider: 'custom', endpoint: 'http://localhost:11434/v1', ...config }
				}
			})
			.where(eq(users.id, userId));
	}

	beforeEach(async () => {
		await storeEmbeddings({});
	});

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
		const result = (await saveEmbeddings({ embeddingsPrice: '-1' })) as Refusal;
		expect(result.status).toBe(400);
		expect(result.data?.scope).toBe('embeddings');
	});

	it('ignores a provider and base URL posted with a save', async () => {
		await saveEmbeddings({
			embeddingsProvider: 'openai',
			embeddingsEndpoint: 'http://elsewhere/v1',
			embeddingsEnabled: 'on'
		});
		expect(await embeddingsView(db, userId)).toMatchObject({
			provider: 'custom',
			endpoint: 'http://localhost:11434/v1',
			enabled: true
		});
	});

	describe('switchEmbeddingsConnection', () => {
		it('clears the model and price on a provider switch, and says so', async () => {
			await storeEmbeddings({ model: 'nomic-embed-text', pricePerToken: 0.00000002 });
			const result = (await switchEmbeddings({ embeddingsProvider: 'openai' })) as {
				message: string;
			};
			expect(result.message).toMatch(/model name was cleared/);
			expect(result.message).toMatch(/price you typed was cleared/);
			const view = await embeddingsView(db, userId);
			expect(view).toMatchObject({ provider: 'openai', model: '' });
			expect(view.pricePerToken).toBeUndefined();
		});

		it('clears the price on a move to another server, and keeps the model', async () => {
			await storeEmbeddings({ model: 'nomic-embed-text', pricePerToken: 0.00000002 });
			await switchEmbeddings({ embeddingsEndpoint: 'http://other-server/v1' });
			const view = await embeddingsView(db, userId);
			expect(view).toMatchObject({ endpoint: 'http://other-server/v1', model: 'nomic-embed-text' });
			expect(view.pricePerToken).toBeUndefined();
		});

		it('clears the price on a switch to a custom server with no base URL', async () => {
			await storeEmbeddings({
				provider: 'openai',
				endpoint: 'https://api.openai.com/v1',
				pricePerToken: 0.00000002
			});
			await switchEmbeddings({
				embeddingsShownProvider: 'openai',
				embeddingsShownEndpoint: 'https://api.openai.com/v1',
				embeddingsEndpoint: ''
			});
			expect((await embeddingsView(db, userId)).pricePerToken).toBeUndefined();
		});

		it('keeps the stored embeddings key', async () => {
			await saveEmbeddings({ embeddingsApiKey: 'sk-local' });
			await saveEmbeddings({ embeddingsApiKey: '  ' });
			const { resolveEmbeddings } = await import('#lib/server/llm/embeddings');
			expect((await resolveEmbeddings(db, userId)).apiKey).toBe('sk-local');
		});

		it('keeps the key with the server it was saved for', async () => {
			await saveEmbeddings({ embeddingsApiKey: 'sk-local' });
			expect((await embeddingsView(db, userId)).hasKey).toBe(true);
			await switchEmbeddings({ embeddingsProvider: 'openai' });
			expect((await embeddingsView(db, userId)).hasKey).toBe(false);
			await switchEmbeddings({
				embeddingsShownProvider: 'openai',
				embeddingsShownEndpoint: 'https://api.openai.com/v1'
			});
			expect((await embeddingsView(db, userId)).hasKey).toBe(true);
		});

		it('changes nothing else, even when the post carries other fields', async () => {
			await switchEmbeddings({
				embeddingsProvider: 'openai',
				embeddingsApiKey: 'sk-sneaked',
				embeddingsModel: 'sneaked',
				embeddingsEnabled: 'on'
			});
			expect(await embeddingsView(db, userId)).toMatchObject({
				provider: 'openai',
				hasKey: false,
				model: '',
				enabled: false
			});
		});

		// #2008: a move stops the index jobs running under the old settings and
		// says so, and says a finished index needs indexing again.
		it('stops running index jobs on a move and says what is out of date', async () => {
			await storeEmbeddings({ enabled: true, model: 'nomic-embed-text' });
			const [universe] = await db
				.insert(universes)
				.values({ ownerId: userId, name: 'Tides', slug: 'tides' })
				.returning({ id: universes.id });
			await db.insert(embeddingIndexes).values({
				userId,
				universeId: universe.id,
				model: 'nomic-embed-text',
				server: 'custom http://localhost:11434',
				completedAt: new Date()
			});
			cancelEmbeddingsJobs.mockResolvedValueOnce(1);
			const result = (await switchEmbeddings({
				embeddingsEndpoint: 'http://other-server/v1'
			})) as { message: string };
			expect(cancelEmbeddingsJobs).toHaveBeenCalledWith(userId);
			expect(result.message).toMatch(
				/Your search index was made with the previous model or server/
			);
			expect(result.message).toMatch(
				/Indexing that was running has stopped. Index your universes again under Search index to use the new model or server/
			);
		});

		it('stops nothing when the server stays the same', async () => {
			await storeEmbeddings({ enabled: true, model: 'nomic-embed-text' });
			const result = await switchEmbeddings({ embeddingsEndpoint: 'http://localhost:11434/v2' });
			expect(result).toEqual({ scope: 'embeddings', saved: true });
			expect(cancelEmbeddingsJobs).not.toHaveBeenCalled();
		});

		// #2016: an emptied base URL leaves embeddings not ready, so a running
		// index stops now rather than at its next batch, and the page says so.
		it('stops running index jobs when the base URL is emptied', async () => {
			await storeEmbeddings({ enabled: true, model: 'nomic-embed-text' });
			cancelEmbeddingsJobs.mockResolvedValueOnce(1);
			const result = (await switchEmbeddings({ embeddingsEndpoint: '' })) as {
				message: string;
			};
			expect(cancelEmbeddingsJobs).toHaveBeenCalledWith(userId);
			expect(result.message).toMatch(
				/Indexing that was running has stopped, because embeddings are now turned off or not fully set up/
			);
			expect(result.message).not.toMatch(/previous model or server/);
		});

		// A move that also leaves embeddings not ready (a provider with no key
		// yet) says why it stopped, not that the new model or server needs an index.
		it('words a move that leaves embeddings not ready as not set up', async () => {
			await storeEmbeddings({ enabled: true, model: 'nomic-embed-text' });
			cancelEmbeddingsJobs.mockResolvedValueOnce(1);
			const result = (await switchEmbeddings({ embeddingsProvider: 'openai' })) as {
				message: string;
			};
			expect(cancelEmbeddingsJobs).toHaveBeenCalledWith(userId);
			expect(result.message).toMatch(/not fully set up/);
			expect(result.message).not.toMatch(/to use the new model or server/);
		});

		// #2003: the page judges a new base URL against the server set before
		// the box was emptied, as the save does.
		it('shows the server a new base URL is judged against while the box is empty', async () => {
			await storeEmbeddings({ pricePerToken: 0.00000002 });
			expect((await embeddingsView(db, userId)).previousServer).toBe(
				'custom http://localhost:11434'
			);
			await switchEmbeddings({ embeddingsEndpoint: '' });
			const emptied = await embeddingsView(db, userId);
			expect(emptied).toMatchObject({
				endpoint: '',
				previousServer: 'custom http://localhost:11434'
			});
			expect(emptied.pricePerToken).toBeCloseTo(0.00000002, 12);
			await switchEmbeddings({
				embeddingsShownEndpoint: '',
				embeddingsEndpoint: 'http://other-server/v1'
			});
			expect((await embeddingsView(db, userId)).pricePerToken).toBeUndefined();
		});

		it('refuses with 409 when the provider shown is no longer stored', async () => {
			await storeEmbeddings({ provider: 'openai', endpoint: 'https://api.openai.com/v1' });
			const result = (await switchEmbeddings({ embeddingsProvider: 'voyage' })) as Refusal;
			expect(result.status).toBe(409);
			expect(result.data?.scope).toBe('embeddings');
			expect((await embeddingsView(db, userId)).provider).toBe('openai');
		});

		it('refuses with 409 when the base URL shown is no longer stored', async () => {
			await storeEmbeddings({ endpoint: 'http://other-tab/v1', pricePerToken: 0.00000002 });
			const result = (await switchEmbeddings({
				embeddingsEndpoint: 'http://third/v1'
			})) as Refusal;
			expect(result.status).toBe(409);
			const view = await embeddingsView(db, userId);
			expect(view.endpoint).toBe('http://other-tab/v1');
			expect(view.pricePerToken).toBeCloseTo(0.00000002, 12);
		});
	});

	// #1998, #2000: a save from a page shown before another tab's change.
	it('refuses a save shown for another provider, key and all', async () => {
		await storeEmbeddings({
			provider: 'openai',
			endpoint: 'https://api.openai.com/v1',
			model: 'text-embedding-3-small',
			pricePerToken: 0.00000003
		});
		const result = (await saveEmbeddings({
			embeddingsApiKey: 'sk-for-custom',
			embeddingsPrice: '0.02',
			embeddingsEnabled: 'on'
		})) as Refusal;
		expect(result.status).toBe(409);
		expect(result.data?.scope).toBe('embeddings');
		const view = await embeddingsView(db, userId);
		expect(view).toMatchObject({
			provider: 'openai',
			model: 'text-embedding-3-small',
			enabled: false,
			hasKey: false
		});
		expect(view.pricePerToken).toBeCloseTo(0.00000003, 12);
	});

	it('refuses a save shown for another base URL', async () => {
		await storeEmbeddings({ endpoint: 'http://other-tab/v1', pricePerToken: 0.00000003 });
		const result = (await saveEmbeddings({ embeddingsPrice: '0.02' })) as Refusal;
		expect(result.status).toBe(409);
		const view = await embeddingsView(db, userId);
		expect(view.endpoint).toBe('http://other-tab/v1');
		expect(view.pricePerToken).toBeCloseTo(0.00000003, 12);
	});

	// #2014: a tab loaded earlier writes only what was edited in it.
	it('keeps the model, price and switch another tab saved when they are not posted', async () => {
		await storeEmbeddings({
			enabled: true,
			model: 'mxbai-embed-large',
			pricePerToken: 0.00000005
		});
		const form = new FormData();
		for (const [key, value] of Object.entries(SHOWN)) form.set(key, value);
		form.set('embeddingsApiKey', 'sk-local');
		const result = await call('saveEmbeddings', form);
		expect(result).toEqual({ scope: 'embeddings', saved: true });
		expect(cancelEmbeddingsJobs).not.toHaveBeenCalled();
		const view = await embeddingsView(db, userId);
		expect(view).toMatchObject({ enabled: true, model: 'mxbai-embed-large', hasKey: true });
		expect(view.pricePerToken).toBeCloseTo(0.00000005, 12);
	});

	it('writes the fields posted, and turns the switch off when it is posted unchecked', async () => {
		await storeEmbeddings({ enabled: true, model: 'nomic-embed-text' });
		await saveEmbeddings({
			embeddingsModel: 'mxbai',
			embeddingsPrice: '0.02',
			embeddingsEnabled: ''
		});
		const view = await embeddingsView(db, userId);
		expect(view).toMatchObject({ enabled: false, model: 'mxbai' });
		expect(view.pricePerToken).toBeCloseTo(0.00000002, 12);
	});

	// #2022: a save that leaves embeddings not ready stops a running index now.
	it('stops running index jobs when a save turns embeddings off, and says so', async () => {
		await storeEmbeddings({ enabled: true, model: 'nomic-embed-text' });
		cancelEmbeddingsJobs.mockResolvedValueOnce(1);
		const result = (await saveEmbeddings({ embeddingsEnabled: '' })) as { message: string };
		expect(cancelEmbeddingsJobs).toHaveBeenCalledWith(userId);
		expect(result.message).toMatch(
			/Indexing that was running has stopped, because embeddings are now turned off or not fully set up/
		);
		expect((await embeddingsView(db, userId)).enabled).toBe(false);
	});

	it('says nothing about indexing when a save leaves embeddings not ready with none running', async () => {
		await storeEmbeddings({ enabled: true, model: 'nomic-embed-text' });
		const result = await saveEmbeddings({ embeddingsEnabled: '' });
		expect(cancelEmbeddingsJobs).toHaveBeenCalledWith(userId);
		expect(result).toEqual({ scope: 'embeddings', saved: true });
	});

	it('writes nothing for a change of connection given up on', async () => {
		const form = new FormData();
		for (const [key, value] of Object.entries(SHOWN)) form.set(key, value);
		form.set('embeddingsProvider', 'openai');
		const result = (await call('switchEmbeddingsConnection', form, AbortSignal.abort())) as Refusal;
		expect(result.status).toBe(400);
		expect((await embeddingsView(db, userId)).provider).toBe('custom');
	});

	it('refuses a switch that would clear a model saved meanwhile', async () => {
		await storeEmbeddings({ model: 'saved-in-another-tab' });
		const result = (await switchEmbeddings({
			embeddingsProvider: 'openai',
			mayClear: ''
		})) as Refusal;
		expect(result.status).toBe(409);
		expect((await embeddingsView(db, userId)).model).toBe('saved-in-another-tab');
	});

	it('drops the price when the model changes without one, and keeps one posted with it', async () => {
		await storeEmbeddings({ model: 'nomic-embed-text', pricePerToken: 0.00000002 });
		await saveEmbeddings({ embeddingsModel: 'mxbai' });
		expect((await embeddingsView(db, userId)).pricePerToken).toBeUndefined();
		await storeEmbeddings({ model: 'nomic-embed-text', pricePerToken: 0.00000002 });
		await saveEmbeddings({ embeddingsModel: 'mxbai', embeddingsPrice: '0.02' });
		expect((await embeddingsView(db, userId)).pricePerToken).toBeCloseTo(0.00000002, 12);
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

	it('refuses a save when a switch commits while it runs', async () => {
		const result = (await whileRowLocked(
			`update users set llm_config = jsonb_set(llm_config, '{embeddings,provider}', '"openai"'::jsonb) where id = $1`,
			() => saveEmbeddings({ embeddingsApiKey: 'sk-local' })
		)) as Refusal;
		expect(result.status).toBe(409);
		expect((await embeddingsView(db, userId)).hasKey).toBe(false);
	});

	it('saves before it tests, and reports a failed test under its own scope', async () => {
		await storeEmbeddings({ endpoint: 'http://127.0.0.1:9/v1' });
		const result = (await saveEmbeddings(
			{ embeddingsShownEndpoint: 'http://127.0.0.1:9/v1', embeddingsModel: 'other-model' },
			'testEmbeddings'
		)) as { scope: string; message: string };
		expect((await embeddingsView(db, userId)).model).toBe('other-model');
		// Not a fail(): the save landed, so the page must reload its data. The
		// default egress policy refuses a loopback address before connecting.
		expect(result.scope).toBe('embeddings-test');
		expect(result.message).toMatch(
			/^Codex is not allowed to connect to 127\.0\.0\.1, because it is on a private or local network\./
		);
	});
});
