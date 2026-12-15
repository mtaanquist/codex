import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { embeddingIndexes, universes, users } from '../../src/lib/server/db/schema';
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
const { createProfile } = await import('#lib/server/connection-profiles');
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
	it('saves only the Assistant fields edited, as Saved, once the connection changed elsewhere (#2602)', async () => {
		const other = await addProfile('Claude', 'anthropic', 'https://api.anthropic.com');
		await pool.query('update users set assistant_profile_id = $2 where id = $1', [userId, other]);
		// Shown for the connection before; only the cap was edited.
		const result = await saveEndpoint({ spendCapUsd: '7' });
		expect(result).toEqual({ scope: 'assistant-endpoint', saved: true });
		expect((await stored()).spendCapUsd).toBe(7);
	});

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
		// The spend cap is the Assistant's and is saved; the extra settings were
		// for the connection left, and the answer names them.
		expect(endpoint.data?.message).toMatch(
			/^Your changes to extra request settings were not saved/
		);
		expect(await stored()).toMatchObject({ provider: 'anthropic', models: {}, spendCapUsd: 9 });
		expect((await stored()).extraParams).toBeUndefined();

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

	it('does not test when the connection shown is no longer the one in use, and saves the cap', async () => {
		const other = await addProfile('Claude', 'anthropic', 'https://api.anthropic.com');
		await pool.query('update users set assistant_profile_id = $2 where id = $1', [userId, other]);
		// As the real form posts: the tool profile and lookup boxes as shown.
		const { toolCallBudget, reviewAreaBudget } = await stored();
		const shown = {
			toolProfile: 'full',
			toolCallLimit: String(toolCallBudget),
			reviewAreaLimit: String(reviewAreaBudget)
		};
		for (const action of ['testAssistant', 'saveAssistantEndpoint'] as const) {
			await pool.query(`update users set llm_config = llm_config - 'spendCapUsd' where id = $1`, [
				userId
			]);
			const result = (await call(action, endpointForm({ ...shown, spendCapUsd: '4' }))) as Refusal;
			expect(result.status).toBe(409);
			// The cap is the Assistant's, whatever the connection, so it is saved.
			expect((await stored()).spendCapUsd).toBe(4);
			expect(result.data?.message).toContain('Your other changes were saved.');

			// Unchanged boxes saved nothing to mention.
			const unchanged = (await call(
				action,
				endpointForm({ ...shown, spendCapUsd: '4' })
			)) as Refusal;
			expect(unchanged.status).toBe(409);
			expect(unchanged.data?.message).not.toContain('Your other changes were saved.');
		}
		expect(testedWith).toEqual([]);
	});

	it('does not test when the page showed no connection and one is in use now', async () => {
		// With no connection shown, the form has no Tools offered box to post.
		const { toolCallBudget, reviewAreaBudget } = await stored();
		const shown = {
			shownProfile: '',
			toolCallLimit: String(toolCallBudget),
			reviewAreaLimit: String(reviewAreaBudget)
		};
		const saved = (await call(
			'testAssistant',
			endpointForm({ ...shown, spendCapUsd: '6' })
		)) as Refusal;
		expect(saved.status).toBe(409);
		expect(saved.data?.message).toMatch(/^Not tested, .* Your other changes were saved\./);
		expect((await stored()).spendCapUsd).toBe(6);

		const unchanged = (await call(
			'testAssistant',
			endpointForm({ ...shown, spendCapUsd: '6' })
		)) as Refusal;
		expect(unchanged.status).toBe(409);
		expect(unchanged.data?.message).toMatch(/^Not tested, /);
		expect(unchanged.data?.message).not.toContain('Your other changes were saved.');
		expect(testedWith).toEqual([]);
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
