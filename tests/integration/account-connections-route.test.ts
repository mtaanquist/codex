import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';

// The Connections page actions, called as the account page calls them, against
// a fake OpenAI-compatible server for Test connection and Discover models.

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});

process.env.APP_SECRET = process.env.APP_SECRET || 'account-connections-route-secret';

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { listProfiles } = await import('#lib/server/connection-profiles');
const { saveEgressPolicy } = await import('#lib/server/llm/egress');
const { actions } = await import('../../src/routes/account/[[section]]/+page.server');

const KEY = 'sk-connections-route-key';
let userId: string;
let server: Server;
let endpoint: string;
const seenAuth: (string | undefined)[] = [];

function reply(req: IncomingMessage, res: ServerResponse) {
	seenAuth.push(req.headers.authorization);
	const json = (body: unknown) =>
		res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
	if (req.url?.endsWith('/models')) {
		return json({
			data: [
				{
					id: 'big',
					context_length: 64000,
					pricing: { prompt: '0.000002', completion: '0.00001' }
				},
				{ id: 'plain' }
			]
		});
	}
	if (req.url?.endsWith('/embeddings')) {
		return json({ data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }], usage: { total_tokens: 4 } });
	}
	return json({
		choices: [{ message: { role: 'assistant', content: 'Loud and clear.' }, finish_reason: 'stop' }]
	});
}

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
	server = createServer(reply);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

beforeEach(async () => {
	await pool.query('truncate table users cascade');
	// The fake server is on this machine.
	await saveEgressPolicy(db, { policy: 'open', allowlist: [] });
	const [user] = await db
		.insert(users)
		.values({ email: 'connections@example.com', displayName: 'C', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	userId = user.id;
	seenAuth.length = 0;
});

afterAll(async () => {
	await pool.query(`delete from app_settings where key = 'llm-egress'`);
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	await pool.end();
});

function call(action: keyof typeof actions, fields: Record<string, string | string[]>) {
	const form = new FormData();
	for (const [key, value] of Object.entries(fields)) {
		for (const item of [value].flat()) form.append(key, item);
	}
	const run = actions[action] as (event: unknown) => Promise<unknown>;
	return run({
		request: { formData: async () => form, signal: new AbortController().signal },
		locals: { user: { id: userId } },
		cookies: { get: () => undefined }
	});
}

async function add(type: string, extra: Record<string, string> = {}): Promise<string> {
	const result = (await call('createConnection', {
		type,
		provider: type === 'narration' ? 'openai-compatible' : 'custom',
		name: `${type} here`,
		endpoint,
		apiKey: KEY,
		...extra
	})) as { created?: string };
	if (!result.created) throw new Error(JSON.stringify(result));
	return result.created;
}

describe('Connections page actions', () => {
	it('adds a connection, in use when asked, and refuses one the egress policy would', async () => {
		const id = await add('assistant', { use: '1' });
		const [view] = await listProfiles(db, userId);
		expect(view).toMatchObject({ id, inUse: true, hasKey: true, endpoint });

		await saveEgressPolicy(db, { policy: 'block-private', allowlist: [] });
		expect(
			await call('createConnection', {
				type: 'assistant',
				provider: 'custom',
				name: 'Other',
				endpoint
			})
		).toMatchObject({
			status: 400,
			data: { scope: 'connection-create', message: expect.stringMatching(/private or local/) }
		});
	});

	it('tests an Assistant connection with its key and discovers its models', async () => {
		const id = await add('assistant');
		expect(await call('testConnection', { id, model: 'big' })).toEqual({
			scope: 'connection-test',
			reply: 'big replied: Loud and clear.'
		});
		expect(seenAuth).toContain(`Bearer ${KEY}`);
		expect(await call('discoverConnectionModels', { id })).toMatchObject({
			scope: 'connection-discover',
			listed: ['big', 'plain']
		});
		const [view] = await listProfiles(db, userId);
		expect(view.models).toEqual({
			big: { price: { prompt: 0.000002, completion: 0.00001 }, context: 64000 }
		});
	});

	it('saves per-model settings in the units the page shows', async () => {
		const id = await add('assistant');
		expect(
			await call('saveConnectionModels', {
				id,
				shownEndpoint: endpoint,
				type: 'assistant',
				model: ['big', 'small'],
				'price-in-big': '2',
				'price-out-big': '10',
				'context-big': '32000',
				'vision-big': 'on',
				'price-in-small': '',
				'price-out-small': ''
			})
		).toEqual({ scope: 'connection-models', saved: true });
		expect((await listProfiles(db, userId))[0].models).toEqual({
			big: {
				priceManual: { prompt: 0.000002, completion: 0.00001 },
				contextManual: 32000,
				vision: true
			}
		});
		// Half a price is refused, and nothing is written.
		expect(
			await call('saveConnectionModels', {
				id,
				shownEndpoint: endpoint,
				type: 'assistant',
				model: 'big',
				'price-in-big': '3',
				'price-out-big': ''
			})
		).toMatchObject({ status: 400, data: { message: expect.stringMatching(/both prices/) } });
		expect((await listProfiles(db, userId))[0].models.big.priceManual?.prompt).toBe(0.000002);

		const voice = await add('narration');
		await call('saveConnectionModels', {
			id: voice,
			shownEndpoint: endpoint,
			type: 'narration',
			model: 'tts-1',
			'price-tts-1': '0.015'
		});
		const narration = (await listProfiles(db, userId, 'narration'))[0];
		expect(narration.models).toEqual({ 'tts-1': { pricePer1kCharsUsd: 0.015 } });
	});

	describe('the Models form (#2620)', () => {
		const models = async () => (await listProfiles(db, userId))[0].models;
		const save = (id: string, fields: Record<string, string | string[]>) =>
			call('saveConnectionModels', { id, type: 'assistant', shownEndpoint: endpoint, ...fields });

		it('stores prices typed per million tokens as per-token prices', async () => {
			const id = await add('assistant');
			await save(id, { model: 'm', 'price-in-m': '0.5', 'price-out-m': '1.25' });
			const price = (await models()).m.priceManual!;
			expect(price.prompt).toBeCloseTo(0.5e-6, 15);
			expect(price.completion).toBeCloseTo(1.25e-6, 15);

			const embed = await add('embeddings');
			await call('saveConnectionModels', {
				id: embed,
				type: 'embeddings',
				shownEndpoint: endpoint,
				model: 'e',
				'price-e': '0.02'
			});
			const embedModels = (await listProfiles(db, userId, 'embeddings'))[0].models;
			expect(embedModels.e.pricePerToken).toBeCloseTo(0.02e-6, 15);
		});

		it('clears what the writer emptied in a rendered box, and keeps what discovery found', async () => {
			const id = await add('assistant');
			await call('discoverConnectionModels', { id });
			await save(id, {
				model: 'big',
				'price-in-big': '3',
				'price-out-big': '15',
				'context-big': '8000',
				'vision-big': 'on'
			});
			expect(
				await save(id, {
					'price-in-big': '',
					'price-out-big': '',
					'context-big': '',
					'vision-big': ''
				})
			).toEqual({ scope: 'connection-models', saved: true });
			expect((await models()).big).toEqual({
				price: { prompt: 0.000002, completion: 0.00001 },
				context: 64000
			});
		});

		it('keeps the entries of models the form did not render', async () => {
			const id = await add('assistant');
			await save(id, {
				model: ['a', 'b'],
				'price-in-a': '1',
				'price-out-a': '2',
				'price-in-b': '3',
				'price-out-b': '4',
				'context-b': '9000',
				'vision-b': 'on'
			});
			const before = (await models()).b;
			await save(id, { model: 'a', 'price-in-a': '', 'price-out-a': '' });
			const after = await models();
			expect(after.a?.priceManual).toBeUndefined();
			expect(after.b).toEqual(before);
		});

		it('keeps what was not posted: another tab saved it (#2636)', async () => {
			const id = await add('assistant');
			await save(id, {
				'price-in-big': '3',
				'price-out-big': '15',
				'context-big': '8000',
				'vision-big': 'on'
			});
			await save(id, { 'price-in-big': '4', 'price-out-big': '16' });
			expect((await models()).big).toMatchObject({ contextManual: 8000, vision: true });
			await save(id, { 'vision-big': '' });
			const big = (await models()).big;
			expect(big.vision).toBeUndefined();
			expect(big.priceManual?.prompt).toBeCloseTo(4e-6, 15);
		});

		it('refuses a save over a version of the profile it was not shown (#2636)', async () => {
			const id = await add('assistant');
			const shown = (await listProfiles(db, userId))[0].updatedAt.toISOString();
			await save(id, { 'context-a': '1000', shownVersion: shown });
			// This tab still shows the profile before that save.
			expect(await save(id, { 'context-b': '2000', shownVersion: shown })).toMatchObject({
				status: 409,
				data: { scope: 'connection-models', message: expect.stringMatching(/another tab/) }
			});
			expect(await models()).toEqual({ a: { contextManual: 1000 } });
			// A refused save writes nothing, so the version shown stays current.
			const version = (await listProfiles(db, userId))[0].updatedAt.toISOString();
			expect(await save(id, { 'price-in-a': '1', shownVersion: version })).toMatchObject({
				status: 400
			});
			expect((await listProfiles(db, userId))[0].updatedAt.toISOString()).toBe(version);
			const now = (await listProfiles(db, userId))[0].updatedAt.toISOString();
			await save(id, { 'context-b': '2000', shownVersion: now });
			expect(await models()).toEqual({ a: { contextManual: 1000 }, b: { contextManual: 2000 } });
		});

		it('refuses half a price, either half, a negative or a non-number, and writes nothing', async () => {
			const id = await add('assistant');
			await save(id, { model: ['a', 'b'], 'price-in-a': '1', 'price-out-a': '2' });
			const before = await models();
			for (const [fields, refusal] of [
				[{ 'price-in-b': '3', 'price-out-b': '' }, /both prices for b/],
				[{ 'price-in-b': '', 'price-out-b': '3' }, /both prices for b/],
				[{ 'price-in-b': '-1', 'price-out-b': '3' }, /as numbers/],
				[{ 'price-in-b': '1', 'price-out-b': 'lots' }, /as numbers/],
				[{ 'context-b': '-5' }, /as numbers/]
			] as const) {
				expect(
					await save(id, {
						model: ['a', 'b'],
						'price-in-a': '7',
						'price-out-a': '8',
						...fields
					})
				).toMatchObject({
					status: 400,
					data: { scope: 'connection-models', message: expect.stringMatching(refusal) }
				});
			}
			expect(await models()).toEqual(before);
		});
	});

	it('keeps the vector size an embeddings test finds', async () => {
		const id = await add('embeddings');
		expect(await call('testConnection', { id, model: 'embed-small' })).toEqual({
			scope: 'connection-test',
			reply: 'embed-small works. Each of its vectors holds 3 numbers.'
		});
		expect((await listProfiles(db, userId))[0].models).toEqual({
			'embed-small': { dimensions: 3 }
		});
	});

	it('renames, moves (dropping the key), duplicates, and deletes with a replacement', async () => {
		const id = await add('assistant', { use: '1' });
		const before = (await listProfiles(db, userId))[0].updatedAt.toISOString();
		// The versions it went from and to, so the page knows its own save.
		expect(await call('renameConnection', { id, name: 'Renamed' })).toEqual({
			scope: 'connection-name',
			saved: true,
			versions: { before, after: (await listProfiles(db, userId))[0].updatedAt.toISOString() }
		});
		expect(
			await call('moveConnection', {
				id,
				endpoint: 'http://other.example/v1',
				shownEndpoint: endpoint
			})
		).toMatchObject({
			saved: true,
			message: expect.stringMatching(/key was cleared/)
		});
		expect(
			await call('connectionKey', {
				id,
				apiKey: 'new-key',
				shownEndpoint: 'http://other.example/v1'
			})
		).toMatchObject({
			scope: 'connection-key',
			saved: true
		});
		const copy = (await call('duplicateConnection', { id, name: 'Copy' })) as { created: string };
		expect(copy.created).toBeTruthy();
		expect(await call('deleteConnection', { id })).toMatchObject({
			status: 400,
			data: { scope: 'connection-delete' }
		});
		expect(await call('deleteConnection', { id, replacement: copy.created })).toEqual({
			scope: 'connection-delete',
			deleted: true
		});
		const views = await listProfiles(db, userId);
		expect(views.map((v) => [v.name, v.inUse, v.hasKey])).toEqual([['Copy', true, true]]);
		expect(await call('deleteConnection', { id: copy.created, replacement: 'none' })).toEqual({
			scope: 'connection-delete',
			deleted: true
		});
	});

	it('points a use at a connection, or at none', async () => {
		const id = await add('narration');
		expect(await call('useConnection', { type: 'narration', profileId: id })).toEqual({
			scope: 'connection-use',
			type: 'narration',
			saved: true
		});
		expect((await listProfiles(db, userId))[0].inUse).toBe(true);
		await call('useConnection', { type: 'narration', profileId: '' });
		expect((await listProfiles(db, userId))[0].inUse).toBe(false);
	});

	it('refuses a key, base URL or model prices posted for a server that is no longer stored', async () => {
		const id = await add('assistant');
		// Another tab moved the profile; this one still shows the old server.
		await call('moveConnection', { id, endpoint: 'http://b.example/v1', shownEndpoint: endpoint });
		expect(
			await call('connectionKey', { id, apiKey: 'for-a', shownEndpoint: endpoint })
		).toMatchObject({ status: 409, data: { scope: 'connection-key' } });
		expect(
			await call('moveConnection', { id, endpoint: 'http://c.example/v1', shownEndpoint: endpoint })
		).toMatchObject({ status: 409, data: { scope: 'connection-url' } });
		// Prices and marks typed for the old server are not stored for the new one.
		expect(
			await call('saveConnectionModels', {
				id,
				type: 'assistant',
				shownEndpoint: endpoint,
				model: 'big',
				'price-in-big': '1',
				'price-out-big': '1',
				'vision-big': 'on'
			})
		).toMatchObject({ status: 409, data: { scope: 'connection-models' } });
		const [view] = await listProfiles(db, userId);
		expect(view).toMatchObject({ endpoint: 'http://b.example/v1', hasKey: false, models: {} });
	});

	it("does not let another writer test, discover or change a writer's connection", async () => {
		const id = await add('assistant');
		const [other] = await db
			.insert(users)
			.values({ email: 'other@example.com', displayName: 'O', passwordHash: 'x', role: 'user' })
			.returning({ id: users.id });
		const owner = userId;
		userId = other.id;
		seenAuth.length = 0;
		expect(await call('testConnection', { id, model: 'big' })).not.toHaveProperty('reply');
		expect(await call('discoverConnectionModels', { id })).toMatchObject({ status: 400 });
		expect(
			await call('saveConnectionModels', {
				id,
				shownEndpoint: endpoint,
				type: 'assistant',
				model: 'big',
				'price-in-big': '1',
				'price-out-big': '1'
			})
		).toMatchObject({ status: 400 });
		expect(seenAuth).toEqual([]);
		userId = owner;
		expect((await listProfiles(db, userId))[0].models).toEqual({});
	});

	it('keeps a model named constructor and drops one named __proto__', async () => {
		const id = await add('assistant');
		expect(
			await call('saveConnectionModels', {
				id,
				shownEndpoint: endpoint,
				type: 'assistant',
				model: ['constructor', '__proto__'],
				'price-in-constructor': '1',
				'price-out-constructor': '2',
				'price-in-__proto__': '3',
				'price-out-__proto__': '4',
				'vision-__proto__': 'on'
			})
		).toEqual({ scope: 'connection-models', saved: true });
		const { models } = (await listProfiles(db, userId))[0];
		// SvelteKit cannot send a __proto__ key to the page.
		expect(Object.keys(models)).toEqual(['constructor']);
		expect(models['constructor'].priceManual).toEqual({ prompt: 0.000001, completion: 0.000002 });
		// Nothing reached the global prototypes.
		expect(({} as Record<string, unknown>).priceManual).toBeUndefined();
		expect((Object as unknown as Record<string, unknown>).priceManual).toBeUndefined();
	});
});
