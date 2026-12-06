import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';

// The Voice settings, called as the real account actions against the test
// database, with the stored settings read back. Test connection talks to a
// fake speech service over HTTP.

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});

process.env.APP_SECRET = process.env.APP_SECRET || 'account-voice-route-secret';

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { resolveVoiceSettings, voiceView, VoiceKeyError } = await import('#lib/server/tts/settings');
const { saveEgressPolicy } = await import('#lib/server/llm/egress');
const { ELEVENLABS_BASE_URL } = await import('#lib/server/tts/elevenlabs');
const { actions, load } = await import('../../src/routes/account/[[section]]/+page.server');

const KEY = 'sk_voice-secret-key-123';
let userId: string;

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
let server: Server;
let fakeEndpoint: string;
let handler: Handler;
const seenKeys: (string | undefined)[] = [];

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
	server = createServer((req, res) => {
		seenKeys.push(req.headers['xi-api-key'] as string | undefined);
		handler(req, res);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	fakeEndpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
	await pool.query('truncate table users cascade');
	await pool.query(`delete from app_settings where key = 'llm-egress'`);
	const [user] = await db
		.insert(users)
		.values({
			email: 'voice-form@example.com',
			displayName: 'V',
			passwordHash: 'x',
			role: 'user',
			// The Assistant is off: Voice settings do not depend on it.
			llmConfig: { enabled: false }
		})
		.returning({ id: users.id });
	userId = user.id;
	seenKeys.length = 0;
	handler = (_req, res) => res.writeHead(500).end();
});

afterAll(async () => {
	// Other test files expect the default egress policy.
	await pool.query(`delete from app_settings where key = 'llm-egress'`);
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	await pool.end();
});

function call(action: keyof typeof actions, fields: Record<string, string>) {
	const form = new FormData();
	for (const [key, value] of Object.entries(fields)) form.set(key, value);
	const run = actions[action] as (event: unknown) => Promise<unknown>;
	return run({
		request: { formData: async () => form, signal: new AbortController().signal },
		locals: { user: { id: userId } }
	});
}

// The Voice form posts the service it was shown with, plus the edited fields.
// Unless told otherwise, the page shows the stored service and its address.
async function shownFields(shown?: string) {
	const stored = await voiceView(db, userId);
	const provider = shown ?? stored.provider ?? '';
	const endpoint =
		provider === (stored.provider ?? '') ? stored.endpoint : provider ? ELEVENLABS_BASE_URL : '';
	return { voiceShownProvider: provider, voiceShownEndpoint: endpoint };
}

async function save(fields: Record<string, string>, shown?: string) {
	return call('saveVoice', { ...(await shownFields(shown)), ...fields });
}

async function switchProvider(provider: string, shown: string, mayClear?: string) {
	return call('switchVoiceProvider', {
		voiceProvider: provider,
		...(await shownFields(shown)),
		...(mayClear === undefined ? {} : { mayClear })
	});
}

async function storedRaw() {
	const [row] = await db
		.select({ voiceConfig: users.voiceConfig })
		.from(users)
		.where(eq(users.id, userId));
	return row.voiceConfig as Record<string, unknown>;
}

async function connectElevenLabs() {
	expect(await switchProvider('elevenlabs', '')).toEqual({ scope: 'voice', saved: true });
}

type Refusal = { status?: number; data?: { scope?: string; message?: string } };

describe('Voice settings', () => {
	it('starts with no service and the device voice', async () => {
		expect(await voiceView(db, userId)).toEqual({
			provider: null,
			endpoint: '',
			hasKey: false,
			voice: null,
			model: '',
			format: ''
		});
		const resolved = await resolveVoiceSettings(db, userId);
		expect(resolved).toMatchObject({ provider: null, connection: null, voice: { kind: 'device' } });
	});

	it('connects ElevenLabs with its defaults, and stores the key encrypted', async () => {
		await connectElevenLabs();
		expect(await voiceView(db, userId)).toMatchObject({
			provider: 'elevenlabs',
			endpoint: ELEVENLABS_BASE_URL,
			hasKey: false,
			model: 'eleven_multilingual_v2',
			format: 'mp3_44100_64'
		});
		const result = await save({ voiceApiKey: KEY });
		expect(result).toEqual({ scope: 'voice', saved: true });
		const raw = await storedRaw();
		expect(JSON.stringify(raw)).not.toContain(KEY);
		expect(typeof raw.apiKeyEnc).toBe('string');
		expect((await voiceView(db, userId)).hasKey).toBe(true);
		const resolved = await resolveVoiceSettings(db, userId);
		expect(resolved.connection).toEqual({ endpoint: ELEVENLABS_BASE_URL, apiKey: KEY });
	});

	it('saves the voice, model, format, price and cap, and writes only the posted fields', async () => {
		await connectElevenLabs();
		await save({
			voiceApiKey: KEY,
			voice: 'v-1',
			voiceName: 'Mine',
			voiceModel: 'eleven_flash_v2_5',
			voiceFormat: 'mp3_44100_128',
			voicePrice: '0.1',
			voiceSpendCap: '2.5'
		});
		// A later save of the price alone leaves the rest as stored.
		await save({ voicePrice: '0.05' });
		expect(await resolveVoiceSettings(db, userId)).toEqual({
			provider: 'elevenlabs',
			connection: { endpoint: ELEVENLABS_BASE_URL, apiKey: KEY },
			voice: { kind: 'provider', id: 'v-1', name: 'Mine' },
			from: 'account',
			model: 'eleven_flash_v2_5',
			format: 'mp3_44100_128',
			pricePer1kCharsUsd: 0.05,
			spendCapUsd: 2.5
		});
		// Blank boxes put the defaults back and clear the figures.
		await save({
			voice: 'device',
			voiceModel: '',
			voiceFormat: '',
			voicePrice: '',
			voiceSpendCap: ''
		});
		const view = await voiceView(db, userId);
		expect(view).toEqual({
			provider: 'elevenlabs',
			endpoint: ELEVENLABS_BASE_URL,
			hasKey: true,
			voice: null,
			model: 'eleven_multilingual_v2',
			format: 'mp3_44100_64'
		});
	});

	it('keeps the stored key when only spaces are typed, and trims a typed key', async () => {
		await connectElevenLabs();
		await save({ voiceApiKey: ` ${KEY} ` });
		await save({ voiceApiKey: '   ' });
		expect((await resolveVoiceSettings(db, userId)).connection?.apiKey).toBe(KEY);
	});

	it('stores the service default as no choice', async () => {
		await connectElevenLabs();
		await save({ voiceModel: 'eleven_multilingual_v2', voiceFormat: 'mp3_44100_64' });
		const raw = await storedRaw();
		expect(raw.model).toBeUndefined();
		expect(raw.format).toBeUndefined();
	});

	it('refuses figures that are not amounts, and a malformed format', async () => {
		await connectElevenLabs();
		const price = (await save({ voicePrice: 'cheap' })) as Refusal;
		expect(price.status).toBe(400);
		const cap = (await save({ voiceSpendCap: '-1' })) as Refusal;
		expect(cap.status).toBe(400);
		const format = (await save({ voiceFormat: 'mp3 44100' })) as Refusal;
		expect(format.status).toBe(400);
	});

	it('takes no key or service voice before a service is picked', async () => {
		const key = (await save({ voiceApiKey: KEY }, '')) as Refusal;
		expect(key.status).toBe(400);
		expect(key.data?.message).toBe('Pick a voice service first.');
		const voice = (await save({ voice: 'v-1' }, '')) as Refusal;
		expect(voice.status).toBe(400);
		// The device voice and a cap need no service.
		expect(await save({ voice: 'device', voiceSpendCap: '3' }, '')).toEqual({
			scope: 'voice',
			saved: true
		});
		expect((await voiceView(db, userId)).spendCapUsd).toBe(3);
	});

	it('refuses a save made for another service than the stored one', async () => {
		await connectElevenLabs();
		const stale = (await save({ voicePrice: '1' }, '')) as Refusal;
		expect(stale.status).toBe(409);
		expect((await voiceView(db, userId)).pricePer1kCharsUsd).toBeUndefined();
	});

	it('clears the key, voice, model and price when the service changes, and keeps the cap', async () => {
		await connectElevenLabs();
		await save({
			voiceApiKey: KEY,
			voice: 'v-1',
			voiceName: 'Mine',
			voiceModel: 'eleven_v3',
			voicePrice: '0.1',
			voiceSpendCap: '5'
		});
		const result = (await switchProvider('', 'elevenlabs', 'key,voice,model,price')) as {
			message?: string;
		};
		expect(result.message).toBe(
			'Saved. The saved API key, the default voice, the model and format, and the price you typed were cleared because the service changed.'
		);
		expect(await storedRaw()).toEqual({
			provider: null,
			endpoint: '',
			apiKeyEnc: null,
			spendCapUsd: 5
		});
		expect(await resolveVoiceSettings(db, userId)).toMatchObject({
			provider: null,
			connection: null,
			voice: { kind: 'device' },
			spendCapUsd: 5
		});
	});

	it('refuses a change of service that would clear more than the page asked about', async () => {
		await connectElevenLabs();
		// Another tab saved a key after this page asked (and counted nothing).
		await save({ voiceApiKey: KEY });
		const refused = (await switchProvider('', 'elevenlabs', '')) as Refusal;
		expect(refused.status).toBe(409);
		expect((await voiceView(db, userId)).hasKey).toBe(true);
		// A change from a page showing another service is refused too.
		const stale = (await switchProvider('', '', 'key')) as Refusal;
		expect(stale.status).toBe(409);
	});

	it('reports a key that no longer decrypts', async () => {
		await connectElevenLabs();
		await db
			.update(users)
			.set({ voiceConfig: { provider: 'elevenlabs', apiKeyEnc: 'a:b:c' } })
			.where(eq(users.id, userId));
		await expect(resolveVoiceSettings(db, userId)).rejects.toBeInstanceOf(VoiceKeyError);
	});
});

describe('the key stays on the server', () => {
	it('is not in the page data or any action result', async () => {
		await connectElevenLabs();
		const saved = await save({ voiceApiKey: KEY, voice: 'v-1', voiceName: 'Mine' });
		expect(JSON.stringify(saved)).not.toContain(KEY);
		const raw = await storedRaw();
		const data = await (load as (event: unknown) => Promise<unknown>)({
			locals: {
				user: { id: userId, email: 'voice-form@example.com', displayName: 'V', role: 'user' },
				session: { id: 'no-session' }
			},
			params: { section: 'voice' },
			url: new URL('http://localhost/account/voice'),
			cookies: { get: () => undefined }
		});
		const text = JSON.stringify(data);
		expect(text).not.toContain(KEY);
		expect(text).not.toContain(raw.apiKeyEnc as string);
		expect((data as { voice: unknown }).voice).toMatchObject({
			provider: 'elevenlabs',
			hasKey: true,
			voice: { id: 'v-1', name: 'Mine' }
		});
		// Nothing listened to yet this month.
		expect((data as { voiceSpend: unknown }).voiceSpend).toEqual({ costUsd: 0, characters: 0 });
		handler = (_req, res) =>
			res
				.writeHead(200, { 'content-type': 'application/json' })
				.end(JSON.stringify({ voices: [] }));
		await db
			.update(users)
			.set({ voiceConfig: { ...raw, endpoint: fakeEndpoint } })
			.where(eq(users.id, userId));
		await saveEgressPolicy(db, { policy: 'open', allowlist: [] });
		const tested = await call('testVoice', await shownFields());
		expect(JSON.stringify(tested)).not.toContain(KEY);
		// It was sent to the service, and only there.
		expect(seenKeys).toEqual([KEY]);
	});
});

describe('Test connection', () => {
	beforeEach(async () => {
		await connectElevenLabs();
		await save({ voiceApiKey: KEY });
		const raw = await storedRaw();
		await db
			.update(users)
			.set({ voiceConfig: { ...raw, endpoint: fakeEndpoint } })
			.where(eq(users.id, userId));
		await saveEgressPolicy(db, { policy: 'open', allowlist: [] });
	});

	async function test(fields: Record<string, string> = {}) {
		return call('testVoice', { ...(await shownFields()), ...fields });
	}

	function json(res: ServerResponse, status: number, body: unknown) {
		res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
	}

	it('lists the voices on the service', async () => {
		handler = (_req, res) =>
			json(res, 200, {
				voices: [
					{ voice_id: 'a', name: 'Rachel', category: 'premade' },
					{ voice_id: 'b', name: 'Mine', category: 'cloned' }
				],
				has_more: false
			});
		expect(await test()).toEqual({
			scope: 'voice-test',
			voices: [
				{ id: 'a', name: 'Rachel', category: 'premade' },
				{ id: 'b', name: 'Mine', category: 'cloned' }
			]
		});
	});

	it('saves the edited fields first, so a new key is the one tested', async () => {
		handler = (_req, res) => json(res, 200, { voices: [] });
		await test({ voiceApiKey: 'sk_new' });
		expect(seenKeys).toEqual(['sk_new']);
	});

	const cases: [string, number, unknown, string][] = [
		[
			'a bad key',
			401,
			{ detail: { status: 'invalid_api_key' } },
			'The voice service did not accept your API key. Check the key in your Voice settings.'
		],
		[
			'a busy service',
			429,
			{},
			'The voice service is busy right now. Wait a moment and try again.'
		],
		['a server fault', 503, {}, 'The voice service is having trouble right now. Try again later.']
	];
	for (const [label, status, body, message] of cases) {
		it(`reports ${label} in plain words`, async () => {
			handler = (_req, res) => json(res, status, body);
			expect(await test()).toEqual({ scope: 'voice-test', message });
		});
	}

	it('reports a service it cannot reach', async () => {
		const closed = createServer();
		await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
		const port = (closed.address() as AddressInfo).port;
		await new Promise<void>((resolve) => closed.close(() => resolve()));
		const raw = await storedRaw();
		await db
			.update(users)
			.set({ voiceConfig: { ...raw, endpoint: `http://127.0.0.1:${port}` } })
			.where(eq(users.id, userId));
		expect(await test()).toEqual({
			scope: 'voice-test',
			message: 'Could not reach the voice service. Check your connection and try again.'
		});
	});

	it('goes through the egress guard', async () => {
		await pool.query(`delete from app_settings where key = 'llm-egress'`);
		const result = (await test()) as { message?: string };
		expect(result.message).toBeTruthy();
		expect(seenKeys).toEqual([]);
	});

	it('asks for a key first when none is saved', async () => {
		await switchProvider('', 'elevenlabs', 'key');
		await connectElevenLabs();
		expect(await test()).toEqual({ scope: 'voice-test', message: 'Enter your API key first.' });
	});
});
