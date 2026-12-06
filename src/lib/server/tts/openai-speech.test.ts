import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EgressDeniedError, egressHttpRequest } from '../llm/egress';
import {
	OPENAI_SPEECH_CHARACTER_LIMIT,
	PROBE_FALLBACK_VOICE,
	PROBE_TEXT,
	openAiSpeechProvider,
	parseVoices,
	speechBase
} from './openai-speech';
import { speechProviderFor } from './index';
import { SpeechProviderError, type SpeechConnection } from './types';

// The OpenAI-compatible speech adapter against a fake server on localhost.

type Seen = { method: string; url: string; headers: IncomingMessage['headers']; body: string };
type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

let server: Server;
let base: string;
let handler: Handler;
let seen: Seen[];

const http = egressHttpRequest({ policy: 'open', allowlist: [] });
const conn = (apiKey = '', path = '/v1'): SpeechConnection => ({
	endpoint: `${base}${path}`,
	apiKey
});

beforeAll(async () => {
	server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (c: Buffer) => chunks.push(c));
		req.on('end', () => {
			const body = Buffer.concat(chunks).toString('utf8');
			seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
			handler(req, res, body);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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

// Audio sent piece by piece while it is "made", with no length up front.
function streamed(res: ServerResponse, type = 'audio/mpeg') {
	res.writeHead(200, { 'content-type': type });
	res.write(Buffer.from([1, 2]));
	setTimeout(() => res.write(Buffer.from([3])), 15);
	setTimeout(() => res.end(Buffer.from([4])), 30);
}

// The whole file at once, with its length.
function whole(res: ServerResponse, type = 'audio/mpeg') {
	const bytes = Buffer.from([9, 8, 7]);
	res.writeHead(200, { 'content-type': type, 'content-length': String(bytes.length) }).end(bytes);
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

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => null,
		(e: unknown) => e
	);
}

async function speechError(promise: Promise<unknown>): Promise<SpeechProviderError> {
	const err = await rejection(promise);
	expect(err).toBeInstanceOf(SpeechProviderError);
	return err as SpeechProviderError;
}

describe('speechBase', () => {
	it('takes the base URL with or without /v1', () => {
		expect(speechBase('http://h:8880/v1/')).toBe('http://h:8880');
		expect(speechBase('http://h:8880')).toBe('http://h:8880');
		expect(speechBase(' https://api.openai.com/v1 ')).toBe('https://api.openai.com');
		expect(speechBase('http://h/tts/v1')).toBe('http://h/tts');
	});
});

describe('openAiSpeechProvider.synthesize', () => {
	it('is the adapter for openai-compatible', () => {
		expect(speechProviderFor('openai-compatible')).toBe(openAiSpeechProvider);
		expect(OPENAI_SPEECH_CHARACTER_LIMIT).toBe(4096);
	});

	it('posts the protocol body with the key, and streams the audio back', async () => {
		handler = (_req, res) => streamed(res);
		const result = await openAiSpeechProvider.synthesize(
			{
				text: 'Hello there',
				voice: 'af_bella',
				options: { model: 'kokoro', format: 'mp3', voiceSettings: { speed: 1.25 } }
			},
			conn('sk-test'),
			http
		);
		expect(await readAll(result.audio)).toEqual(Buffer.from([1, 2, 3, 4]));
		expect(result).toMatchObject({
			contentType: 'audio/mpeg',
			model: 'kokoro',
			format: 'mp3',
			requestId: null,
			charactersBilled: 11,
			charactersReported: false
		});
		const [req] = seen;
		expect(req.method).toBe('POST');
		expect(req.url).toBe('/v1/audio/speech');
		expect(req.headers.authorization).toBe('Bearer sk-test');
		expect(JSON.parse(req.body)).toEqual({
			model: 'kokoro',
			input: 'Hello there',
			voice: 'af_bella',
			response_format: 'mp3',
			speed: 1.25
		});
	});

	it('takes a whole-file reply, and sends no key header when there is no key', async () => {
		handler = (_req, res) => whole(res, 'application/octet-stream');
		const result = await openAiSpeechProvider.synthesize(
			{ text: 'Hi', voice: 'alloy', options: { format: 'flac', voiceSettings: { speed: 9 } } },
			conn('', ''),
			http
		);
		expect(await readAll(result.audio)).toEqual(Buffer.from([9, 8, 7]));
		// The format's type stands in for a bare octet-stream, and the
		// defaults apply.
		expect(result).toMatchObject({ contentType: 'audio/flac', model: 'tts-1', format: 'flac' });
		expect(seen[0].url).toBe('/v1/audio/speech');
		expect(seen[0].headers.authorization).toBeUndefined();
		// A speed out of range is not sent.
		expect(JSON.parse(seen[0].body).speed).toBeUndefined();
	});

	it('counts characters, not UTF-16 units', async () => {
		handler = (_req, res) => whole(res);
		const result = await openAiSpeechProvider.synthesize(
			{ text: 'Hi \u{1F44B}', voice: 'v' },
			conn(),
			http
		);
		await readAll(result.audio);
		expect(result.charactersBilled).toBe(4);
	});

	const errors: [string, number, unknown, string][] = [
		[
			'a bad key',
			401,
			{ error: { message: 'Incorrect API key', code: 'invalid_api_key' } },
			'auth'
		],
		['an exhausted quota', 429, { error: { code: 'insufficient_quota', message: 'x' } }, 'quota'],
		['a busy server', 429, { error: { message: 'slow down' } }, 'rate-limit'],
		['a server fault', 500, { detail: 'boom' }, 'unavailable'],
		[
			'an unknown voice',
			400,
			{ detail: { error: 'validation_error', message: "Voice 'nope' not found" } },
			'voice-not-found'
		],
		['an unsupported format', 400, { detail: 'Unsupported response_format: flac' }, 'rejected'],
		[
			'a validation list',
			422,
			{ detail: [{ msg: "Input should be 'mp3', 'wav'", loc: ['body', 'response_format'] }] },
			'rejected'
		]
	];
	for (const [label, status, body, kind] of errors) {
		it(`reports ${label} as ${kind}`, async () => {
			handler = (_req, res) => json(res, status, body);
			const err = await speechError(
				openAiSpeechProvider.synthesize({ text: 'x', voice: 'v' }, conn(), http)
			);
			expect(err.kind).toBe(kind);
			expect(err.status).toBe(status);
		});
	}

	it("keeps the server's own words for a refusal", async () => {
		handler = (_req, res) => json(res, 422, { detail: [{ msg: 'Input too long' }] });
		const err = await speechError(
			openAiSpeechProvider.synthesize({ text: 'x', voice: 'v' }, conn(), http)
		);
		expect(err.message).toBe('The voice service refused the request. Input too long');
	});

	it('refuses a 2xx that is not audio', async () => {
		handler = (_req, res) => json(res, 200, { ok: true });
		const err = await speechError(
			openAiSpeechProvider.synthesize({ text: 'x', voice: 'v' }, conn(), http)
		);
		expect(err.kind).toBe('bad-reply');
	});

	it('goes through the egress guard', async () => {
		const guarded = egressHttpRequest({ policy: 'block-private', allowlist: [] });
		const err = await rejection(
			openAiSpeechProvider.synthesize({ text: 'x', voice: 'v' }, conn(), guarded)
		);
		expect(err).toBeInstanceOf(EgressDeniedError);
		expect(seen).toEqual([]);
	});
});

describe('voice discovery', () => {
	it('reads the shapes servers send', () => {
		// Kokoro-FastAPI before 0.3, and with ?legacy=true.
		expect(parseVoices({ voices: ['af_bella', 'am_adam', 'af_bella', ''] })).toEqual({
			voices: [
				{ id: 'af_bella', name: 'af_bella' },
				{ id: 'am_adam', name: 'am_adam' }
			]
		});
		// Kokoro-FastAPI now, with its default voice.
		expect(
			parseVoices({
				voices: [{ id: 'af_heart', name: 'af_heart', overall_grade: 'A' }],
				default_voice: 'af_heart'
			})
		).toEqual({ voices: [{ id: 'af_heart', name: 'af_heart' }], defaultVoice: 'af_heart' });
		// Speaches: a name with a language and an id.
		expect(
			parseVoices({
				voices: [{ name: 'af_sky', language: 'en-us', gender: 'female', id: 'af_sky' }],
				object: 'list'
			})
		).toEqual({ voices: [{ id: 'af_sky', name: 'af_sky', category: 'en-us' }] });
		// A data list, a bare array, and voice_id.
		expect(parseVoices({ data: [{ voice_id: 'v1', name: 'One' }] })).toEqual({
			voices: [{ id: 'v1', name: 'One' }]
		});
		expect(parseVoices(['a', { id: 'b' }, 7, null, {}])).toEqual({
			voices: [
				{ id: 'a', name: 'a' },
				{ id: 'b', name: 'b' }
			]
		});
		expect(parseVoices({ models: [] })).toBeNull();
		expect(parseVoices('voices')).toBeNull();
		expect(parseVoices(null)).toBeNull();
	});

	it('lists the voices from GET /v1/audio/voices', async () => {
		handler = (_req, res) => json(res, 200, { voices: ['af_bella'] });
		expect(await openAiSpeechProvider.listVoices(conn('k'), http)).toEqual([
			{ id: 'af_bella', name: 'af_bella' }
		]);
		expect(seen[0]).toMatchObject({ method: 'GET', url: '/v1/audio/voices' });
		expect(seen[0].headers.authorization).toBe('Bearer k');
	});

	for (const [label, reply] of [
		['no list at that address', (res: ServerResponse) => json(res, 404, { detail: 'Not Found' })],
		['a method it does not take', (res: ServerResponse) => res.writeHead(405).end()],
		[
			'a web page',
			(res: ServerResponse) =>
				res.writeHead(200, { 'content-type': 'text/html' }).end('<html></html>')
		],
		['an odd shape', (res: ServerResponse) => json(res, 200, { count: 3 })]
	] as const) {
		it(`finds no list on ${label}`, async () => {
			handler = (_req, res) => reply(res);
			expect(await openAiSpeechProvider.listVoices(conn(), http)).toEqual([]);
		});
	}

	it('reports a refused key', async () => {
		handler = (_req, res) => json(res, 401, { error: { message: 'no' } });
		expect((await speechError(openAiSpeechProvider.listVoices(conn(), http))).kind).toBe('auth');
	});
});

describe('openAiSpeechProvider.probe', () => {
	const probe = openAiSpeechProvider.probe!;

	it('finds the voices, and a server that streams', async () => {
		handler = (req, res) => {
			if (req.url === '/v1/audio/voices') json(res, 200, { voices: ['af_bella', 'am_adam'] });
			else streamed(res);
		};
		const found = await probe({ format: 'mp3', model: 'kokoro' }, conn(), http);
		expect(found).toEqual({
			voices: [
				{ id: 'af_bella', name: 'af_bella' },
				{ id: 'am_adam', name: 'am_adam' }
			],
			sampleVoice: 'af_bella',
			streams: true,
			formats: [{ format: 'mp3', accepted: true }]
		});
		const sample = JSON.parse(seen[1].body);
		expect(sample).toMatchObject({ input: PROBE_TEXT, voice: 'af_bella', model: 'kokoro' });
	});

	it('finds a server that sends the whole file, and tries a fallback voice when none is listed', async () => {
		handler = (req, res) => {
			if (req.url === '/v1/audio/voices') res.writeHead(404).end();
			else whole(res);
		};
		const found = await probe({}, conn(), http);
		expect(found).toMatchObject({
			voices: null,
			sampleVoice: PROBE_FALLBACK_VOICE,
			streams: false,
			formats: [{ format: 'mp3', accepted: true }]
		});
	});

	it('reads with the chosen voice, else the default the server names', async () => {
		handler = (req, res) => {
			if (req.url === '/v1/audio/voices')
				json(res, 200, { voices: [{ id: 'a' }, { id: 'b' }], default_voice: 'b' });
			else whole(res);
		};
		expect((await probe({}, conn(), http)).sampleVoice).toBe('b');
		expect((await probe({ voice: 'mine' }, conn(), http)).sampleVoice).toBe('mine');
	});

	it('tells a format the server lacks from another fault', async () => {
		handler = (req, res, body) => {
			if (req.url === '/v1/audio/voices') return res.writeHead(404).end();
			if (JSON.parse(body).response_format === 'opus')
				return json(res, 400, { detail: 'Unsupported format opus' });
			whole(res);
		};
		const found = await probe({ format: 'opus' }, conn(), http);
		expect(found.failure).toBeUndefined();
		expect(found.formats).toEqual([
			{ format: 'opus', accepted: false },
			{ format: 'mp3', accepted: true }
		]);
		// Two samples at most.
		expect(seen.filter((s) => s.method === 'POST')).toHaveLength(2);
	});

	it('reports a sample that fails in every format, with the voices found', async () => {
		handler = (req, res) => {
			if (req.url === '/v1/audio/voices') return json(res, 200, { voices: ['a'] });
			json(res, 400, { detail: "Voice 'zz' not found" });
		};
		const found = await probe({ voice: 'zz', format: 'wav' }, conn(), http);
		expect(found.voices).toEqual([{ id: 'a', name: 'a' }]);
		expect(found.formats).toEqual([]);
		expect(found.failure?.kind).toBe('voice-not-found');
	});

	it('counts a sample cut off midway as read, since it may be billed', async () => {
		handler = (req, res) => {
			if (req.url === '/v1/audio/voices') return res.writeHead(404).end();
			res.writeHead(200, { 'content-type': 'audio/mpeg' });
			res.write(Buffer.from([1, 2]));
			setTimeout(() => res.destroy(), 15);
		};
		const found = await probe({ format: 'opus' }, conn(), http);
		expect(found.formats).toEqual([{ format: 'opus', accepted: true }]);
		expect(found.failure?.kind).toBe('interrupted');
		expect(seen.filter((s) => s.method === 'POST')).toHaveLength(1);
	});

	it('counts a sample whose server goes silent partway, as interrupted', async () => {
		handler = (req, res) => {
			if (req.url === '/v1/audio/voices') return res.writeHead(404).end();
			res.writeHead(200, { 'content-type': 'audio/mpeg' });
			res.write(Buffer.from([1]));
		};
		let sent = 0;
		const found = await probe(
			{ onSent: () => (sent += 1) },
			conn(),
			egressHttpRequest({ policy: 'open', allowlist: [] }, 100)
		);
		expect(found.formats).toEqual([{ format: 'mp3', accepted: true }]);
		expect(found.failure?.kind).toBe('interrupted');
		expect(sent).toBe(1);
	});

	it('goes on to the sample when the voice list fails for another reason', async () => {
		handler = (req, res) => {
			if (req.url === '/v1/audio/voices') return json(res, 500, { detail: 'boom' });
			whole(res);
		};
		const found = await probe({}, conn(), http);
		expect(found).toMatchObject({ voices: null, formats: [{ format: 'mp3', accepted: true }] });
	});

	it('does not take a file sent in pieces only once it is all made for streaming', async () => {
		handler = (req, res) => {
			if (req.url === '/v1/audio/voices') return res.writeHead(404).end();
			res.writeHead(200, { 'content-type': 'audio/mpeg' });
			setTimeout(() => {
				res.write(Buffer.from([1]));
				res.end(Buffer.from([2]));
			}, 80);
		};
		expect((await probe({}, conn(), http)).streams).toBe(false);
	});

	it('lists the voices only when asked not to read a sample', async () => {
		handler = (req, res) => {
			if (req.url === '/v1/audio/voices') return json(res, 200, { voices: ['a'] });
			whole(res);
		};
		expect(await probe({ sample: false }, conn(), http)).toEqual({
			voices: [{ id: 'a', name: 'a' }],
			sampleVoice: 'a',
			streams: null,
			formats: []
		});
		expect(seen.filter((r) => r.method === 'POST')).toHaveLength(0);
	});

	it('throws on a refused key', async () => {
		handler = (req, res) => {
			if (req.url === '/v1/audio/voices') return res.writeHead(404).end();
			json(res, 401, { error: { message: 'Missing bearer token' } });
		};
		expect((await speechError(probe({}, conn(), http))).kind).toBe('auth');
	});
});
