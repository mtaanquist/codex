import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EgressDeniedError, EgressTimeoutError, egressHttpRequest } from '../llm/egress';
import {
	ELEVENLABS_DEFAULT_FORMAT,
	ELEVENLABS_DEFAULT_MODEL,
	elevenLabsCharacterLimit,
	elevenLabsProvider
} from './elevenlabs';
import { speechProviderFor } from './index';
import { SpeechProviderError, type SpeechConnection } from './types';

type Seen = { method: string; url: string; headers: IncomingMessage['headers']; body: string };
type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: Server;
let conn: SpeechConnection;
let handler: Handler;
let seen: Seen[];

const http = egressHttpRequest({ policy: 'open', allowlist: [] });

beforeAll(async () => {
	server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (c: Buffer) => chunks.push(c));
		req.on('end', () => {
			seen.push({
				method: req.method ?? '',
				url: req.url ?? '',
				headers: req.headers,
				body: Buffer.concat(chunks).toString('utf8')
			});
			handler(req, res);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	conn = { endpoint: `http://127.0.0.1:${port}/`, apiKey: 'xi-test-key' };
});

afterAll(async () => {
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
	seen = [];
	handler = (_req, res) => res.writeHead(500).end();
});

function json(res: ServerResponse, status: number, body: unknown) {
	res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
	const parts: Uint8Array[] = [];
	const reader = stream.getReader();
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		parts.push(value);
	}
	return Buffer.concat(parts);
}

async function rejection(promise: Promise<unknown>): Promise<SpeechProviderError> {
	const err = await promise.then(
		() => null,
		(e: unknown) => e
	);
	expect(err).toBeInstanceOf(SpeechProviderError);
	return err as SpeechProviderError;
}

describe('elevenLabsProvider.synthesize', () => {
	it('sends the key, model, format and continuity ids, and streams the audio back', async () => {
		handler = (_req, res) => {
			res.writeHead(200, {
				'content-type': 'audio/mpeg',
				'request-id': 'req-123',
				'character-cost': '11'
			});
			res.write(Buffer.from([1, 2, 3]));
			setTimeout(() => res.end(Buffer.from([4, 5])), 10);
		};
		const result = await elevenLabsProvider.synthesize(
			{
				text: 'Hello there',
				voice: 'voice/1',
				continuity: {
					previousRequestIds: ['p1', 'p2', 'p3', 'p4'],
					nextRequestIds: ['n1', 'n2', 'n3', 'n4']
				}
			},
			conn,
			http
		);
		expect(await readAll(result.audio)).toEqual(Buffer.from([1, 2, 3, 4, 5]));
		expect(result).toMatchObject({
			requestId: 'req-123',
			charactersBilled: 11,
			charactersReported: true,
			contentType: 'audio/mpeg',
			model: ELEVENLABS_DEFAULT_MODEL,
			format: ELEVENLABS_DEFAULT_FORMAT
		});

		const [req] = seen;
		expect(req.method).toBe('POST');
		expect(req.url).toBe('/v1/text-to-speech/voice%2F1/stream?output_format=mp3_44100_64');
		expect(req.headers['xi-api-key']).toBe('xi-test-key');
		expect(req.headers['content-type']).toBe('application/json');
		expect(JSON.parse(req.body)).toEqual({
			text: 'Hello there',
			model_id: 'eleven_multilingual_v2',
			// The ids nearest this piece: the last three before, the first three after.
			previous_request_ids: ['p2', 'p3', 'p4'],
			next_request_ids: ['n1', 'n2', 'n3']
		});
	});

	it('uses the model, format and voice settings from the options', async () => {
		handler = (_req, res) => res.writeHead(200, { 'content-type': 'audio/ogg' }).end('x');
		const result = await elevenLabsProvider.synthesize(
			{
				text: 'Hi',
				voice: 'v',
				options: {
					model: 'eleven_flash_v2_5',
					format: 'opus_48000_64',
					voiceSettings: { stability: 0.5 }
				}
			},
			conn,
			http
		);
		await readAll(result.audio);
		expect(seen[0].url).toBe('/v1/text-to-speech/v/stream?output_format=opus_48000_64');
		expect(JSON.parse(seen[0].body)).toEqual({
			text: 'Hi',
			model_id: 'eleven_flash_v2_5',
			voice_settings: { stability: 0.5 }
		});
		expect(result.model).toBe('eleven_flash_v2_5');
		expect(result.format).toBe('opus_48000_64');
	});

	it('falls back to the text length when no character count is reported', async () => {
		handler = (_req, res) => res.writeHead(200, { 'content-type': 'audio/mpeg' }).end('x');
		const result = await elevenLabsProvider.synthesize(
			{ text: 'Caf\u00e9, ok', voice: 'v' },
			conn,
			http
		);
		await readAll(result.audio);
		expect(result.requestId).toBeNull();
		expect(result.charactersBilled).toBe(8);
		expect(result.charactersReported).toBe(false);
	});

	it('errors the stream when the connection drops partway through', async () => {
		handler = (req, res) => {
			res.writeHead(200, { 'content-type': 'audio/mpeg' });
			res.write(Buffer.from([9, 9, 9]));
			setTimeout(() => req.socket.destroy(), 20);
		};
		const result = await elevenLabsProvider.synthesize({ text: 'Hi', voice: 'v' }, conn, http);
		const err = await rejection(readAll(result.audio));
		expect(err.kind).toBe('interrupted');
		expect(err.retryable).toBe(true);
	});

	it('closes the upstream response when the stream is cancelled', async () => {
		let closed!: () => void;
		const upstreamClosed = new Promise<void>((resolve) => (closed = resolve));
		handler = (_req, res) => {
			res.writeHead(200, { 'content-type': 'audio/mpeg' });
			const timer = setInterval(() => res.write(Buffer.from([1])), 5);
			res.on('close', () => {
				clearInterval(timer);
				closed();
			});
		};
		const result = await elevenLabsProvider.synthesize({ text: 'Hi', voice: 'v' }, conn, http);
		const reader = result.audio.getReader();
		await reader.read();
		await reader.cancel();
		await upstreamClosed;
	});

	it('reports a stop after the audio started as the abort, not a fault', async () => {
		handler = (_req, res) => {
			res.writeHead(200, { 'content-type': 'audio/mpeg' });
			res.write(Buffer.from([1]));
		};
		const controller = new AbortController();
		const result = await elevenLabsProvider.synthesize(
			{ text: 'Hi', voice: 'v' },
			conn,
			http,
			controller.signal
		);
		const reader = result.audio.getReader();
		await reader.read();
		const stop = new Error('stopped');
		stop.name = 'AbortError';
		controller.abort(stop);
		const err = await reader.read().then(
			() => null,
			(e: unknown) => e
		);
		expect(err).toBe(stop);
	});

	it('reports a service that goes silent partway as interrupted', async () => {
		handler = (_req, res) => {
			res.writeHead(200, { 'content-type': 'audio/mpeg' });
			res.write(Buffer.from([1]));
		};
		const result = await elevenLabsProvider.synthesize(
			{ text: 'Hi', voice: 'v' },
			conn,
			egressHttpRequest({ policy: 'open', allowlist: [] }, 100)
		);
		const err = await rejection(readAll(result.audio));
		expect(err.kind).toBe('interrupted');
		expect(err.cause).toBeInstanceOf(EgressTimeoutError);
	});

	it('reads the request id from x-request-id when request-id is missing', async () => {
		handler = (_req, res) =>
			res.writeHead(200, { 'content-type': 'audio/mpeg', 'x-request-id': 'x-1' }).end('x');
		const result = await elevenLabsProvider.synthesize({ text: 'Hi', voice: 'v' }, conn, http);
		await readAll(result.audio);
		expect(result.requestId).toBe('x-1');
	});

	it('sends no continuity ids to Eleven v3', async () => {
		handler = (_req, res) => res.writeHead(200, { 'content-type': 'audio/mpeg' }).end('x');
		const result = await elevenLabsProvider.synthesize(
			{
				text: 'Hi',
				voice: 'v',
				options: { model: 'eleven_v3' },
				continuity: { previousRequestIds: ['p1'], nextRequestIds: ['n1'] }
			},
			conn,
			http
		);
		await readAll(result.audio);
		expect(JSON.parse(seen[0].body)).toEqual({ text: 'Hi', model_id: 'eleven_v3' });
	});

	it('refuses a 200 that is not audio', async () => {
		handler = (_req, res) => json(res, 200, { detail: 'nope' });
		const err = await rejection(
			elevenLabsProvider.synthesize({ text: 'Hi', voice: 'v' }, conn, http)
		);
		expect(err.kind).toBe('bad-reply');
	});

	const cases: [string, number, unknown, string][] = [
		[
			'a bad key',
			401,
			{ detail: { status: 'invalid_api_key', message: 'Invalid API key' } },
			'auth'
		],
		[
			'an exhausted quota (sent as a 401)',
			401,
			{ detail: { status: 'quota_exceeded', message: 'This request exceeds your quota.' } },
			'quota'
		],
		['a 401 with no code', 401, {}, 'auth'],
		[
			'too many requests',
			429,
			{ detail: { status: 'too_many_concurrent_requests' } },
			'rate-limit'
		],
		['a bare 429', 429, {}, 'rate-limit'],
		['a server fault', 503, {}, 'unavailable'],
		['an unknown voice', 404, { detail: { status: 'voice_not_found' } }, 'voice-not-found'],
		[
			'text over the model limit',
			400,
			{ detail: { status: 'max_character_limit_exceeded', message: 'Too long' } },
			'too-long'
		],
		['a validation error', 422, { detail: [{ msg: 'field required' }] }, 'rejected']
	];
	for (const [label, status, body, kind] of cases) {
		it(`maps ${label} to '${kind}'`, async () => {
			handler = (_req, res) => json(res, status, body);
			const err = await rejection(
				elevenLabsProvider.synthesize({ text: 'Hi', voice: 'v' }, conn, http)
			);
			expect(err.kind).toBe(kind);
			expect(err.status).toBe(status);
		});
	}

	it("carries the service's message on a 'rejected' error", async () => {
		handler = (_req, res) => json(res, 422, { detail: [{ msg: 'field required' }] });
		const err = await rejection(
			elevenLabsProvider.synthesize({ text: 'Hi', voice: 'v' }, conn, http)
		);
		expect(err.message).toBe('The voice service refused the request. field required');
	});

	it('reports a closed port as unreachable', async () => {
		const closedPort = createServer();
		await new Promise<void>((resolve) => closedPort.listen(0, '127.0.0.1', resolve));
		const { port } = closedPort.address() as AddressInfo;
		await new Promise<void>((resolve) => closedPort.close(() => resolve()));
		const err = await rejection(
			elevenLabsProvider.synthesize(
				{ text: 'Hi', voice: 'v' },
				{ endpoint: `http://127.0.0.1:${port}`, apiKey: 'k' },
				http
			)
		);
		expect(err.kind).toBe('unreachable');
	});

	it('goes through the egress guard', async () => {
		const guarded = egressHttpRequest({ policy: 'block-private', allowlist: [] });
		await expect(
			elevenLabsProvider.synthesize({ text: 'Hi', voice: 'v' }, conn, guarded)
		).rejects.toBeInstanceOf(EgressDeniedError);
		expect(seen).toHaveLength(0);
	});
});

describe('elevenLabsProvider.listVoices', () => {
	it('follows the pages and maps the voices', async () => {
		handler = (req, res) => {
			const url = new URL(req.url ?? '', 'http://x');
			if (url.searchParams.get('next_page_token') === 'page-2') {
				json(res, 200, {
					voices: [
						{ voice_id: 'b', name: 'Mine', category: 'cloned', labels: { accent: 'danish' } }
					],
					has_more: false,
					next_page_token: null
				});
			} else {
				json(res, 200, {
					voices: [
						{
							voice_id: 'a',
							name: 'Rachel',
							category: 'premade',
							description: 'Calm',
							preview_url: 'https://example.com/a.mp3'
						},
						{ name: 'no id, skipped' }
					],
					has_more: true,
					next_page_token: 'page-2'
				});
			}
		};
		const voices = await elevenLabsProvider.listVoices(conn, http);
		expect(voices).toEqual([
			{
				id: 'a',
				name: 'Rachel',
				category: 'premade',
				description: 'Calm',
				previewUrl: 'https://example.com/a.mp3'
			},
			{ id: 'b', name: 'Mine', category: 'cloned', labels: { accent: 'danish' } }
		]);
		expect(seen.map((r) => r.url)).toEqual([
			'/v2/voices?page_size=100',
			'/v2/voices?page_size=100&next_page_token=page-2'
		]);
		expect(seen[0].headers['xi-api-key']).toBe('xi-test-key');
	});

	it('refuses a voices reply that is not a list', async () => {
		handler = (_req, res) => json(res, 200, { voices: 'none' });
		expect((await rejection(elevenLabsProvider.listVoices(conn, http))).kind).toBe('bad-reply');
		handler = (_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<html>');
		expect((await rejection(elevenLabsProvider.listVoices(conn, http))).kind).toBe('bad-reply');
	});

	it('reports a stop while reading the list as the abort', async () => {
		handler = (_req, res) => {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.write('{"voices": [');
		};
		const controller = new AbortController();
		const pending = elevenLabsProvider.listVoices(conn, http, controller.signal);
		setTimeout(() => controller.abort(), 30);
		const err = await pending.then(
			() => null,
			(e: unknown) => e
		);
		expect(err).not.toBeInstanceOf(SpeechProviderError);
		expect((err as Error).name).toBe('AbortError');
	});

	it('maps a bad key to auth', async () => {
		handler = (_req, res) => json(res, 401, { detail: { status: 'invalid_api_key' } });
		const err = await rejection(elevenLabsProvider.listVoices(conn, http));
		expect(err.kind).toBe('auth');
	});
});

describe('elevenLabsProvider.remainingCredits', () => {
	it('reads the balance from the subscription', async () => {
		handler = (_req, res) =>
			json(res, 200, {
				tier: 'creator',
				character_count: 1200,
				character_limit: 100000,
				next_character_count_reset_unix: 1_800_000_000
			});
		const credits = await elevenLabsProvider.remainingCredits!(conn, http);
		expect(credits).toEqual({
			used: 1200,
			limit: 100000,
			remaining: 98800,
			resetsAt: new Date(1_800_000_000 * 1000)
		});
		expect(seen[0].method).toBe('GET');
		expect(seen[0].url).toBe('/v1/user/subscription');
		expect(seen[0].headers['xi-api-key']).toBe('xi-test-key');
	});

	it('refuses a null limit rather than reading it as zero', async () => {
		handler = (_req, res) => json(res, 200, { character_count: 0, character_limit: null });
		const err = await rejection(elevenLabsProvider.remainingCredits!(conn, http));
		expect(err.kind).toBe('bad-reply');
	});

	it('refuses a reply without the counts', async () => {
		handler = (_req, res) => json(res, 200, { tier: 'free' });
		const err = await rejection(elevenLabsProvider.remainingCredits!(conn, http));
		expect(err.kind).toBe('bad-reply');
	});
});

describe('character limits', () => {
	it('knows the listed models and falls back to the smallest limit', () => {
		expect(elevenLabsCharacterLimit('eleven_multilingual_v2')).toBe(10_000);
		expect(elevenLabsCharacterLimit('eleven_v3')).toBe(5_000);
		expect(elevenLabsCharacterLimit('eleven_flash_v2_5')).toBe(40_000);
		expect(elevenLabsCharacterLimit('some_future_model')).toBe(5_000);
	});
});

describe('speechProviderFor', () => {
	it('returns the ElevenLabs adapter', () => {
		expect(speechProviderFor('elevenlabs')).toBe(elevenLabsProvider);
	});
});
