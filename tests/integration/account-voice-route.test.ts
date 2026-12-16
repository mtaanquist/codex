import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { connectionProfiles, speechUsage, users } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { setVoiceConfig } from './voice-profile';
import { ensureTestDatabase } from './test-db';

// The Voice settings, called as the real account actions against the test
// database, with the stored settings read back. Test connection talks to a
// fake speech service over HTTP.

vi.mock('#lib/server/db', () => import('./mock-db'));

process.env.APP_SECRET = process.env.APP_SECRET || 'account-voice-route-secret';

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { resolveVoiceSettings, voiceView } = await import('#lib/server/tts/settings');
const { ProfileKeyError, setUseProfile } = await import('#lib/server/connection-profiles');
const { encryptSecret } = await import('#lib/server/crypto');
const { saveEgressPolicy } = await import('#lib/server/llm/egress');
const { ELEVENLABS_BASE_URL } = await import('#lib/server/tts/elevenlabs');
const { PROBE_TEXT } = await import('#lib/server/tts/openai-speech');
const { actions, load } = await import('../../src/routes/account/[[section]]/+page.server');
const voicesRoute = await import('../../src/routes/api/speech/voices/+server');

const KEY = 'sk_voice-secret-key-123';
let userId: string;

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
let server: Server;
let fakeEndpoint: string;
let handler: Handler;
const seenKeys: (string | undefined)[] = [];
const seenAuth: (string | undefined)[] = [];

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
	server = createServer((req, res) => {
		seenKeys.push(req.headers['xi-api-key'] as string | undefined);
		seenAuth.push(req.headers.authorization);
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
	seenAuth.length = 0;
	handler = (_req, res) => res.writeHead(500).end();
});

afterAll(async () => {
	// Other test files expect the default egress policy.
	await pool.query(`delete from app_settings where key = 'llm-egress'`);
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	await pool.end();
});

function call(
	action: keyof typeof actions,
	fields: Record<string, string>,
	signal = new AbortController().signal
) {
	const form = new FormData();
	for (const [key, value] of Object.entries(fields)) form.set(key, value);
	const run = actions[action] as (event: unknown) => Promise<unknown>;
	return run({
		request: { formData: async () => form, signal },
		locals: { user: { id: userId } },
		cookies: { get: () => undefined }
	});
}

// The Voice form posts the connection it was shown with, plus the edited
// fields. Unless told otherwise, the page shows the one in use.
async function shownFields(shown?: string) {
	return { voiceShownProfile: shown ?? (await voiceView(db, userId)).profileId ?? '' };
}

async function save(fields: Record<string, string>, shown?: string) {
	return call('saveVoice', { ...(await shownFields(shown)), ...fields });
}

async function storedRaw() {
	const [row] = await db
		.select({ voiceConfig: users.voiceConfig })
		.from(users)
		.where(eq(users.id, userId));
	return row.voiceConfig as Record<string, unknown>;
}

// Points the Voice at a Narration profile for the service (see
// setVoiceConfig), with the key and the price of the model read with.
async function connect(
	provider: string,
	opts: { endpoint?: string; key?: string; price?: number } = {}
): Promise<string> {
	return (await setVoiceConfig(db, userId, {
		provider,
		endpoint: opts.endpoint,
		apiKeyEnc: opts.key ? encryptSecret(opts.key) : null,
		pricePer1kCharsUsd: opts.price
	}))!;
}

const connectElevenLabs = (opts: { endpoint?: string; key?: string; price?: number } = {}) =>
	connect('elevenlabs', opts);

// The price per 1,000 characters on the profile in use, for one model.
async function setPrice(model: string, price: number) {
	const { profileId } = await voiceView(db, userId);
	await db
		.update(connectionProfiles)
		.set({ models: { [model]: { pricePer1kCharsUsd: price } } })
		.where(eq(connectionProfiles.id, profileId!));
}

type Refusal = { status?: number; data?: { scope?: string; message?: string } };

describe('Voice settings', () => {
	it('starts with no connection and the device voice', async () => {
		expect(await voiceView(db, userId)).toEqual({
			profileId: null,
			profileName: null,
			provider: null,
			endpoint: '',
			hasKey: false,
			connected: false,
			voice: null,
			model: '',
			format: ''
		});
		const resolved = await resolveVoiceSettings(db, userId);
		expect(resolved).toMatchObject({ provider: null, connection: null, voice: { kind: 'device' } });
	});

	it('reads the service, key and price from the Narration connection in use', async () => {
		const profileId = await connectElevenLabs({ key: KEY, price: 0.1 });
		expect(await voiceView(db, userId)).toMatchObject({
			profileId,
			provider: 'elevenlabs',
			endpoint: ELEVENLABS_BASE_URL,
			hasKey: true,
			connected: true,
			model: 'eleven_multilingual_v2',
			format: 'mp3_44100_64',
			pricePer1kCharsUsd: 0.1
		});
		expect(await resolveVoiceSettings(db, userId)).toMatchObject({
			profileId,
			connection: { endpoint: ELEVENLABS_BASE_URL, apiKey: KEY }
		});
	});

	it('saves the voice, model, format and cap for the connection, and writes only the posted fields', async () => {
		const profileId = await connectElevenLabs({ key: KEY });
		// The old connection keys stay in place, unread.
		await db
			.update(users)
			.set({ voiceConfig: { ...(await storedRaw()), provider: 'elevenlabs', apiKeyEnc: 'old' } })
			.where(eq(users.id, userId));
		await setPrice('eleven_flash_v2_5', 0.05);
		await save({
			voice: 'v-1',
			voiceName: 'Mine',
			voiceModel: 'eleven_flash_v2_5',
			voiceFormat: 'mp3_44100_128',
			voiceSpendCap: '2.5'
		});
		// A later save of the cap alone leaves the rest as stored.
		await save({ voiceSpendCap: '3' });
		expect(await resolveVoiceSettings(db, userId)).toEqual({
			profileId,
			provider: 'elevenlabs',
			endpoint: ELEVENLABS_BASE_URL,
			connection: { endpoint: ELEVENLABS_BASE_URL, apiKey: KEY },
			voice: { kind: 'provider', id: 'v-1', name: 'Mine' },
			from: 'account',
			model: 'eleven_flash_v2_5',
			format: 'mp3_44100_128',
			// The profile's price for the model picked.
			pricePer1kCharsUsd: 0.05,
			spendCapUsd: 3
		});
		expect(await storedRaw()).toEqual({
			provider: 'elevenlabs',
			apiKeyEnc: 'old',
			spendCapUsd: 3,
			byProfile: {
				[profileId]: {
					voice: { id: 'v-1', name: 'Mine' },
					model: 'eleven_flash_v2_5',
					format: 'mp3_44100_128'
				}
			}
		});
		// Blank boxes put the defaults back and clear the cap.
		await save({ voice: 'device', voiceModel: '', voiceFormat: '', voiceSpendCap: '' });
		expect(await voiceView(db, userId)).toMatchObject({
			voice: null,
			model: 'eleven_multilingual_v2',
			format: 'mp3_44100_64',
			spendCapUsd: undefined
		});
	});

	it('remembers the picks per connection, so switching back restores them', async () => {
		const first = await connectElevenLabs({ key: KEY });
		await save({ voice: 'v-1', voiceName: 'Mine', voiceModel: 'eleven_v3', voiceSpendCap: '5' });
		const [second] = await db
			.insert(connectionProfiles)
			.values({
				type: 'narration',
				userId,
				name: 'Server',
				provider: 'openai-compatible',
				endpoint: 'http://kokoro.lan:8880/v1'
			})
			.returning();
		await setUseProfile(db, userId, 'narration', second.id);
		expect(await voiceView(db, userId)).toMatchObject({
			profileId: second.id,
			provider: 'openai-compatible',
			voice: null,
			model: 'tts-1',
			// The cap is the use's, not the connection's.
			spendCapUsd: 5
		});
		await save({ voice: 'af_bella' });
		await setUseProfile(db, userId, 'narration', first);
		expect(await voiceView(db, userId)).toMatchObject({
			profileId: first,
			voice: { id: 'v-1', name: 'Mine' },
			model: 'eleven_v3',
			hasKey: true
		});
		// To none: the device voice, with nothing cleared.
		await setUseProfile(db, userId, 'narration', null);
		expect((await resolveVoiceSettings(db, userId)).voice).toEqual({ kind: 'device' });
		await setUseProfile(db, userId, 'narration', second.id);
		expect((await voiceView(db, userId)).voice).toEqual({ id: 'af_bella', name: 'af_bella' });
	});

	it('keeps a cap of 0 as a cap, and a blank box as no cap', async () => {
		await connectElevenLabs();
		await save({ voiceSpendCap: '0' });
		expect((await voiceView(db, userId)).spendCapUsd).toBe(0);
		expect((await resolveVoiceSettings(db, userId)).spendCapUsd).toBe(0);
		await save({ voiceSpendCap: '' });
		expect((await voiceView(db, userId)).spendCapUsd).toBeUndefined();
	});

	it('stores the service default as no choice', async () => {
		const profileId = await connectElevenLabs();
		await save({ voiceModel: 'eleven_multilingual_v2', voiceFormat: 'mp3_44100_64' });
		expect((await storedRaw()).byProfile).toEqual({ [profileId]: {} });
	});

	it('refuses a cap that is not an amount, and a malformed format', async () => {
		await connectElevenLabs();
		const cap = (await save({ voiceSpendCap: '-1' })) as Refusal;
		expect(cap.status).toBe(400);
		const format = (await save({ voiceFormat: 'mp3 44100' })) as Refusal;
		expect(format.status).toBe(400);
	});

	it('takes no service voice before a connection is picked', async () => {
		const voice = (await save({ voice: 'v-1' }, '')) as Refusal;
		expect(voice.status).toBe(400);
		expect(voice.data?.message).toBe('Pick a voice connection first.');
		// A cap needs no connection.
		expect(await save({ voiceSpendCap: '3' }, '')).toEqual({ scope: 'voice', saved: true });
		expect((await voiceView(db, userId)).spendCapUsd).toBe(3);
	});

	it('refuses a save made for another connection than the one in use', async () => {
		await connectElevenLabs();
		const stale = (await save({ voice: 'v-1' }, '')) as Refusal;
		expect(stale.status).toBe(409);
		expect((await voiceView(db, userId)).voice).toBeNull();
		// The cap is the account's, so a cap-only edit still saves.
		expect(await save({ voiceSpendCap: '4' }, '')).toEqual({ scope: 'voice', saved: true });
		expect((await voiceView(db, userId)).spendCapUsd).toBe(4);
		// With picks for the connection before, the cap still saves, and the
		// answer says so (#2610).
		const both = (await save({ voice: 'v-1', voiceSpendCap: '5' }, '')) as Refusal;
		expect(both.status).toBe(409);
		expect(both.data?.message).toContain('Your spend cap was saved.');
		expect(await voiceView(db, userId)).toMatchObject({ spendCapUsd: 5, voice: null });
		// A cap posted as it was stored is saved all the same, and said so.
		const same = (await save({ voice: 'v-1', voiceSpendCap: '5' }, '')) as Refusal;
		expect(same.data?.message).toContain('Your spend cap was saved.');
	});

	it('refuses a voice picked for a base URL that has moved since', async () => {
		await connectElevenLabs();
		const shown = (await voiceView(db, userId)).endpoint;
		await db
			.update(connectionProfiles)
			.set({ endpoint: 'https://moved.example/v1' })
			.where(eq(connectionProfiles.userId, userId));
		const stale = (await save({ voice: 'v-1', voiceShownEndpoint: shown })) as Refusal;
		expect(stale.status).toBe(409);
		expect((await voiceView(db, userId)).voice).toBeNull();
		// The cap is the account's, so a cap-only edit still saves.
		expect(await save({ voiceSpendCap: '5', voiceShownEndpoint: shown })).toEqual({
			scope: 'voice',
			saved: true
		});
		expect((await voiceView(db, userId)).spendCapUsd).toBe(5);
		// With picks made for the server before, the cap still saves, and the
		// answer says so.
		const both = (await save({
			voice: 'v-1',
			voiceSpendCap: '6',
			voiceShownEndpoint: shown
		})) as Refusal;
		expect(both.status).toBe(409);
		expect(both.data?.message).toContain('Your spend cap was saved.');
		expect(await voiceView(db, userId)).toMatchObject({ spendCapUsd: 6, voice: null });
	});

	it('names a connection whose service it cannot read with', async () => {
		await connectElevenLabs();
		await db
			.update(connectionProfiles)
			.set({ provider: 'unknown' })
			.where(eq(connectionProfiles.userId, userId));
		const refused = (await save({ voice: 'v-1' })) as Refusal;
		expect(refused.data?.message).toBe(
			'The voice connection in use names a service Codex cannot read with. Pick another voice connection.'
		);
	});

	it('reports a key that no longer decrypts', async () => {
		await setVoiceConfig(db, userId, { provider: 'elevenlabs', apiKeyEnc: 'a:b:c' });
		await expect(resolveVoiceSettings(db, userId)).rejects.toBeInstanceOf(ProfileKeyError);
	});
});

describe('the key stays on the server', () => {
	it('is not in the page data or any action result', async () => {
		await connectElevenLabs({ key: KEY });
		const saved = await save({ voice: 'v-1', voiceName: 'Mine' });
		expect(JSON.stringify(saved)).not.toContain(KEY);
		const [profile] = await db
			.select()
			.from(connectionProfiles)
			.where(eq(connectionProfiles.userId, userId));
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
		expect(text).not.toContain(profile.apiKeyEnc as string);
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
		await connectElevenLabs({ key: KEY, endpoint: fakeEndpoint });
		await saveEgressPolicy(db, { policy: 'open', allowlist: [] });
		const tested = await call('testVoice', await shownFields());
		expect(JSON.stringify(tested)).not.toContain(KEY);
		// It was sent to the service, and only there.
		expect(seenKeys).toEqual([KEY]);
	});
});

describe('Test connection', () => {
	beforeEach(async () => {
		await connectElevenLabs({ key: KEY, endpoint: fakeEndpoint });
		await saveEgressPolicy(db, { policy: 'open', allowlist: [] });
	});

	async function test(fields: Record<string, string> = {}) {
		return call('testVoice', { ...(await shownFields()), ...fields });
	}

	function json(res: ServerResponse, status: number, body: unknown) {
		res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
	}

	it('sends nothing when the connection was switched since the form was shown', async () => {
		const tested = (await test({ voiceShownProfile: '' })) as { message?: string };
		expect(tested.message).toMatch(/^Not tested, because the voice connection was changed/);
		expect(seenKeys).toEqual([]);
	});

	it('names a connection whose service it cannot read with', async () => {
		await db
			.update(connectionProfiles)
			.set({ provider: 'unknown' })
			.where(eq(connectionProfiles.userId, userId));
		const tested = (await test()) as { message?: string };
		expect(tested.message).toBe(
			'The voice connection in use names a service Codex cannot read with. Pick another voice connection.'
		);
		expect(seenKeys).toEqual([]);
	});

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

	const cases: [string, number, unknown, string][] = [
		[
			'a bad key',
			401,
			{ detail: { status: 'invalid_api_key' } },
			'The voice service did not accept your API key. Check the key of your voice connection under Connections.'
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
		await connectElevenLabs({ key: KEY, endpoint: `http://127.0.0.1:${port}` });
		expect(await test()).toEqual({
			scope: 'voice-test',
			message:
				'This Codex server could not reach the voice service. Check the base URL of your voice connection under Connections, or try again later.'
		});
	});

	it('goes through the egress guard', async () => {
		await pool.query(`delete from app_settings where key = 'llm-egress'`);
		const result = (await test()) as { message?: string };
		expect(result.message).toBeTruthy();
		expect(seenKeys).toEqual([]);
	});

	it('asks for a key first when none is saved', async () => {
		await connectElevenLabs();
		expect(await test()).toEqual({
			scope: 'voice-test',
			message: "Enter the connection's API key under Connections first."
		});
	});
});

describe('an OpenAI-compatible speech server', () => {
	async function connectServer(endpoint = fakeEndpoint + '/v1', key?: string) {
		return connect('openai-compatible', { endpoint, key });
	}

	function body(req: IncomingMessage): Promise<string> {
		return new Promise((resolve) => {
			const chunks: Buffer[] = [];
			req.on('data', (c: Buffer) => chunks.push(c));
			req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		});
	}

	function json(res: ServerResponse, status: number, data: unknown) {
		res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
	}

	// A Kokoro-like server: lists voices, streams audio, refuses flac.
	const kokoro: Handler = (req, res) => {
		if (req.url === '/v1/audio/voices') return json(res, 200, { voices: ['af_bella', 'am_adam'] });
		void body(req).then((text) => {
			if (JSON.parse(text).response_format === 'flac') {
				return json(res, 400, { detail: 'Unsupported format: flac' });
			}
			res.writeHead(200, { 'content-type': 'audio/mpeg' });
			res.write(Buffer.from([1]));
			setTimeout(() => res.end(Buffer.from([2])), 20);
		});
	};

	it('needs no key once it has a base URL', async () => {
		await connectServer('');
		expect(await voiceView(db, userId)).toMatchObject({
			provider: 'openai-compatible',
			endpoint: '',
			connected: false,
			model: 'tts-1',
			format: 'mp3'
		});
		expect((await resolveVoiceSettings(db, userId)).connection).toBeNull();
		await connectServer('http://kokoro.lan:8880/v1');
		expect(await voiceView(db, userId)).toMatchObject({
			endpoint: 'http://kokoro.lan:8880/v1',
			hasKey: false,
			connected: true
		});
		expect((await resolveVoiceSettings(db, userId)).connection).toEqual({
			endpoint: 'http://kokoro.lan:8880/v1',
			apiKey: ''
		});
	});

	it('saves a typed voice, the model and a format from the list only', async () => {
		await connectServer();
		await save({ voice: 'my_clone', voiceModel: 'kokoro', voiceFormat: 'wav' });
		expect(await resolveVoiceSettings(db, userId)).toMatchObject({
			voice: { kind: 'provider', id: 'my_clone', name: 'my_clone' },
			model: 'kokoro',
			format: 'wav'
		});
		const odd = (await save({ voiceFormat: 'pcm' })) as Refusal;
		expect(odd.status).toBe(400);
		// An empty voice is the device voice.
		await save({ voice: '' });
		expect((await voiceView(db, userId)).voice).toBeNull();
	});

	describe('Test connection', () => {
		beforeEach(async () => {
			await saveEgressPolicy(db, { policy: 'open', allowlist: [] });
		});

		async function test(fields: Record<string, string> = {}) {
			return call('testVoice', { ...(await shownFields()), ...fields });
		}

		it('says what it found in plain words, with no key sent', async () => {
			await connectServer();
			handler = kokoro;
			expect(await test()).toEqual({
				scope: 'voice-test',
				voices: [
					{ id: 'af_bella', name: 'af_bella', category: '' },
					{ id: 'am_adam', name: 'am_adam', category: '' }
				],
				summary:
					'The server listed 2 voices. It read a short sample with the voice af_bella. It seems to send audio while it is still making it, so playback starts quickly.'
			});
			expect(seenAuth).toEqual([undefined, undefined]);
		});

		it('names a format the server does not take, and one it does', async () => {
			await connectServer();
			await save({ voice: 'am_adam', voiceFormat: 'flac' });
			handler = kokoro;
			const result = (await test()) as { summary?: string };
			expect(result.summary).toBe(
				'The server listed 2 voices. It read a short sample with the voice am_adam. It seems to send audio while it is still making it, so playback starts quickly. It does not take the flac format, but it does take mp3. Choose mp3 under Audio format.'
			);
		});

		it('says so for a server that lists no voices and sends whole files', async () => {
			await connectServer();
			await save({ voice: 'en_US-amy' });
			handler = (req, res) => {
				if (req.url === '/v1/audio/voices') return res.writeHead(404).end();
				void body(req).then(() =>
					res
						.writeHead(200, { 'content-type': 'audio/wav', 'content-length': '3' })
						.end(Buffer.from([1, 2, 3]))
				);
			};
			expect(await test()).toEqual({
				scope: 'voice-test',
				voices: [],
				summary:
					'The server does not list its voices, so type the voice name its documentation gives. It read a short sample with the voice en_US-amy. It seems to send each paragraph only once all of it is ready, so there may be a pause before each one plays.'
			});
		});

		it('sends the key, and reports one the server refuses', async () => {
			await connectServer(undefined, KEY);
			handler = (_req, res) => json(res, 401, { error: { message: 'Invalid API key' } });
			const result = await test();
			expect(result).toEqual({
				scope: 'voice-test',
				message:
					'The voice service did not accept your API key. Check the key of your voice connection under Connections.'
			});
			expect(seenAuth).toEqual([`Bearer ${KEY}`]);
			expect(JSON.stringify(result)).not.toContain(KEY);
		});

		it('asks for a key when the server wants one and none is saved', async () => {
			await connectServer();
			handler = (_req, res) => json(res, 401, { detail: 'Not authenticated' });
			expect(await test()).toEqual({
				scope: 'voice-test',
				message:
					'The server asks for an API key. Enter it for this connection under Connections, then test again.'
			});
		});

		it('keeps the voices found when the sample fails', async () => {
			await connectServer();
			await save({ voice: 'nobody' });
			handler = (req, res) => {
				if (req.url === '/v1/audio/voices') return json(res, 200, { voices: ['af_bella'] });
				void body(req).then(() => json(res, 400, { detail: "Voice 'nobody' not found" }));
			};
			expect(await test()).toEqual({
				scope: 'voice-test',
				message:
					'Reading a short sample with the voice nobody did not work. The voice service could not find the chosen voice. Pick another voice in your Voice settings.',
				found: [{ id: 'af_bella', name: 'af_bella', category: '' }]
			});
		});

		it('counts the sample toward the month, and reads none once the cap is reached', async () => {
			await connectServer();
			await setPrice('tts-1', 1);
			await save({ voiceSpendCap: '1' });
			handler = kokoro;
			await test();
			const [row] = await db.select().from(speechUsage).where(eq(speechUsage.userId, userId));
			expect(row).toMatchObject({
				sceneId: null,
				profileId: (await voiceView(db, userId)).profileId,
				provider: 'openai-compatible',
				characters: Array.from(PROBE_TEXT).length,
				estimated: true
			});
			await db.update(speechUsage).set({ costUsd: 1 }).where(eq(speechUsage.id, row.id));
			seenAuth.length = 0;
			expect(await test()).toEqual({
				scope: 'voice-test',
				voices: [
					{ id: 'af_bella', name: 'af_bella', category: '' },
					{ id: 'am_adam', name: 'am_adam', category: '' }
				],
				summary:
					'The server listed 2 voices. It did not read a sample, because listening has reached your monthly spend cap.'
			});
			// Only the voice list was asked for.
			expect(seenAuth).toHaveLength(1);
		});

		it('reads no sample with a cap and no price', async () => {
			await connectServer();
			await save({ voiceSpendCap: '1' });
			handler = kokoro;
			const result = (await test()) as { summary?: string };
			expect(result.summary).toMatch(
				/It did not read a sample, because you have a monthly spend cap but no price\./
			);
			expect(await db.select().from(speechUsage).where(eq(speechUsage.userId, userId))).toEqual([]);
			expect(seenAuth).toHaveLength(1);
		});

		it('keeps the sample counted when Test connection is stopped while it is read', async () => {
			await connectServer();
			await setPrice('tts-1', 1);
			const controller = new AbortController();
			handler = (req, res) => {
				if (req.url === '/v1/audio/voices') return json(res, 200, { voices: ['af_bella'] });
				void body(req).then(() => {
					res.writeHead(200, { 'content-type': 'audio/mpeg' });
					res.write(Buffer.from([1]));
					controller.abort();
				});
			};
			await call('testVoice', await shownFields(), controller.signal).catch(() => {});
			const rows = await db.select().from(speechUsage).where(eq(speechUsage.userId, userId));
			expect(rows).toHaveLength(1);
			expect(rows[0].characters).toBe(Array.from(PROBE_TEXT).length);
		});

		it('asks for the base URL first', async () => {
			await connectServer('');
			expect(await test()).toEqual({
				scope: 'voice-test',
				message: "Enter the server's base URL under Connections first."
			});
		});

		it('tells the writer what to ask the site admin when the address is not allowed', async () => {
			await connectServer();
			handler = kokoro;
			await saveEgressPolicy(db, { policy: 'allowlist', allowlist: ['speech.example.com'] });
			expect(await test()).toEqual({
				scope: 'voice-test',
				message:
					'Codex is not allowed to connect to 127.0.0.1. Ask your site admin to add 127.0.0.1 to Allowed hosts in the admin panel, under AI.'
			});
			await pool.query(`delete from app_settings where key = 'llm-egress'`);
			expect(((await test()) as { message?: string }).message).toBe(
				'Codex is not allowed to connect to 127.0.0.1, because it is on a private or local network. Ask your site admin to allow it in the admin panel, under AI: either choose "Only allow the hosts listed below" and list 127.0.0.1 together with every other service writers use, since nothing else can be reached then, or choose "Allow any address" if only people the admin trusts use this Codex.'
			);
			expect(seenAuth).toEqual([]);
			// Once the host is on the list, it goes through.
			await saveEgressPolicy(db, { policy: 'allowlist', allowlist: ['127.0.0.1'] });
			expect(await test()).toMatchObject({ scope: 'voice-test', voices: expect.any(Array) });
		});
	});
	describe('the voice list for the universe and story pickers', () => {
		beforeEach(async () => {
			await saveEgressPolicy(db, { policy: 'open', allowlist: [] });
		});

		function listVoices(headers: Record<string, string> = { 'x-codex-speech': '1' }) {
			const get = voicesRoute.GET as (event: unknown) => Promise<Response>;
			return get({
				request: new Request('http://localhost/api/speech/voices', { headers }),
				locals: { user: { id: userId } }
			});
		}

		it('lists the voices without reading a sample', async () => {
			await connectServer();
			await setPrice('tts-1', 1);
			await save({ voiceSpendCap: '5' });
			const methods: string[] = [];
			handler = (req, res) => {
				methods.push(req.method ?? '');
				kokoro(req, res);
			};
			const response = await listVoices();
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				voices: [
					{ id: 'af_bella', name: 'af_bella', category: '' },
					{ id: 'am_adam', name: 'am_adam', category: '' }
				]
			});
			expect(methods).toEqual(['GET']);
			expect(await db.select().from(speechUsage).where(eq(speechUsage.userId, userId))).toEqual([]);
		});

		it('refuses a request without the page header', async () => {
			await connectServer();
			handler = kokoro;
			const response = await listVoices({});
			expect(response.status).toBe(403);
			expect(seenAuth).toEqual([]);
		});
	});
});
