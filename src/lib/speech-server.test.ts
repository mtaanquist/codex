import { describe, expect, it } from 'vitest';
import {
	AUDIO_LIMIT_MESSAGE,
	ChunkDownload,
	elementAudioOutput,
	loadPlayerVoice,
	PLAYBACK_MESSAGE,
	VOICE_REMOVED_MESSAGE,
	VOICE_REMOVED_NO_DEVICE_MESSAGE,
	STOPPED_PARTWAY_MESSAGE,
	serverSpeechBackend,
	type AudioOutput,
	type ServiceVoice
} from './speech-server.ts';
import { speechChunkHash } from './speech-text.ts';

const VOICE: ServiceVoice = {
	service: 'Test',
	provider: 'elevenlabs',
	server: 'https://speech.test',
	voiceId: 'v1',
	voiceName: 'Voice',
	model: 'm',
	format: 'mp3_44100_64',
	limit: 20
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// A fake endpoint: each request waits until the test answers it.
type Pending = {
	url: URL;
	signal: AbortSignal;
	answer: (res: Response) => void;
	// Streams the body by hand: push parts, then end or break it.
	stream: () => { push: (text: string) => void; end: () => void; error: () => void };
};

function fakeFetch() {
	const requests: Pending[] = [];
	const fn = ((input: RequestInfo | URL, init?: RequestInit) =>
		new Promise<Response>((resolve, reject) => {
			const signal = init!.signal!;
			signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
			requests.push({
				url: new URL(String(input), 'http://codex.test'),
				signal,
				answer: resolve,
				stream: () => {
					let controller!: ReadableStreamDefaultController<Uint8Array>;
					const body = new ReadableStream<Uint8Array>({ start: (c) => (controller = c) });
					signal.addEventListener('abort', () => {
						try {
							controller.error(new DOMException('aborted', 'AbortError'));
						} catch {
							// Already closed.
						}
					});
					resolve(
						new Response(body, {
							headers: {
								'content-type': 'audio/mpeg',
								'x-speech-request-id': `req-${requests.length}`
							}
						})
					);
					return {
						push: (text) => controller.enqueue(new TextEncoder().encode(text)),
						end: () => controller.close(),
						error: () => controller.error(new TypeError('network'))
					};
				}
			});
		})) as typeof fetch;
	return { fn, requests };
}

// Plays a chunk "instantly" once the test says it has finished.
function fakeOutput() {
	const plays: { download: ChunkDownload; ended: () => void; failed: () => void }[] = [];
	let stops = 0;
	const output: AudioOutput = {
		play: (download, done) => plays.push({ download, ...done }),
		pause: () => {},
		resume: () => {},
		stop: () => stops++
	};
	return { output, plays, stops: () => stops };
}

function setup(paragraphs: string[], refreshVoice?: () => Promise<ServiceVoice | null>) {
	const net = fakeFetch();
	const out = fakeOutput();
	const errors: string[] = [];
	const backend = serverSpeechBackend({
		sceneId: 'scene-1',
		voice: VOICE,
		output: out.output,
		onError: (message) => errors.push(message),
		refreshVoice,
		fetch: net.fn
	});
	backend.prepare!(paragraphs);
	const results: string[] = [];
	const speak = (index: number) =>
		backend.speak(
			paragraphs[index],
			{
				ended: () => results.push(`ended ${index}`),
				failed: () => results.push(`failed ${index}`)
			},
			index
		);
	return { net, out, errors, backend, results, speak };
}

const hashFor = (text: string) =>
	speechChunkHash(text, {
		provider: VOICE.provider,
		server: VOICE.server,
		voice: VOICE.voiceId,
		model: VOICE.model,
		format: VOICE.format
	});

describe('server speech backend', () => {
	it('asks for the chunk by index and the hash of its text, and plays it as it arrives', async () => {
		const t = setup(['One.', 'Two.']);
		t.speak(0);
		expect(t.net.requests).toHaveLength(1);
		const url = t.net.requests[0].url;
		expect(url.pathname).toBe('/api/scenes/scene-1/speech/0');
		expect(url.searchParams.get('hash')).toBe(hashFor('One.'));
		expect(url.searchParams.has('prev')).toBe(false);
		// Playback is handed the download straight away, before any bytes.
		expect(t.out.plays).toHaveLength(1);
		expect(t.out.plays[0].download.index).toBe(0);
	});

	it('fetches the next chunk once the current one is in, with its request id', async () => {
		const t = setup(['One.', 'Two.']);
		t.speak(0);
		const body = t.net.requests[0].stream();
		body.push('abc');
		await tick();
		expect(t.net.requests).toHaveLength(1);
		body.end();
		await tick();
		expect(t.net.requests).toHaveLength(2);
		expect(t.net.requests[1].url.pathname).toBe('/api/scenes/scene-1/speech/1');
		expect(t.net.requests[1].url.searchParams.get('prev')).toBe('req-1');

		// The paragraph ends; the next one plays from the download fetched ahead.
		t.out.plays[0].ended();
		expect(t.results).toEqual(['ended 0']);
		t.speak(1);
		expect(t.net.requests).toHaveLength(2);
		expect(t.out.plays[1].download.index).toBe(1);
	});

	it('plays every chunk of a long paragraph before reporting it ended', async () => {
		// Over the 20-character limit: two chunks for paragraph 0.
		const t = setup(['First sentence here. Second sentence.', 'Next.']);
		t.speak(0);
		t.net.requests[0].stream().end();
		await tick();
		t.out.plays[0].ended();
		expect(t.results).toEqual([]);
		expect(t.out.plays[1].download.index).toBe(1);
		t.net.requests[1].stream().end();
		await tick();
		t.out.plays[1].ended();
		expect(t.results).toEqual(['ended 0']);
	});

	it('stop aborts the request in flight and the one fetched ahead', async () => {
		const t = setup(['One.', 'Two.']);
		t.speak(0);
		t.net.requests[0].stream().end();
		await tick();
		expect(t.net.requests).toHaveLength(2);
		t.backend.cancel();
		expect(t.net.requests[1].signal.aborted).toBe(true);
		expect(t.out.stops()).toBeGreaterThan(0);
		// A late end from the stopped chunk is ignored.
		t.out.plays[0].ended();
		expect(t.results).toEqual([]);
	});

	it('a skip drops the chunk fetched ahead and carries no request ids over', async () => {
		const t = setup(['One.', 'Two.', 'Three.']);
		t.speak(0);
		t.net.requests[0].stream().end();
		await tick();
		t.backend.cancel();
		t.speak(2);
		const last = t.net.requests.at(-1)!;
		expect(last.url.pathname).toBe('/api/scenes/scene-1/speech/2');
		expect(last.url.searchParams.has('prev')).toBe(false);
	});

	it('says why in plain words when the server refuses a chunk', async () => {
		const t = setup(['One.']);
		t.speak(0);
		t.net.requests[0].answer(
			Response.json(
				{ kind: 'cap', message: 'Listening has reached your monthly spend cap.' },
				{ status: 402 }
			)
		);
		await tick();
		expect(t.errors).toEqual(['Listening has reached your monthly spend cap.']);
		expect(t.results).toEqual(['failed 0']);
	});

	it('a refusal of the chunk fetched ahead waits until its turn', async () => {
		const t = setup(['One.', 'Two.']);
		t.speak(0);
		t.net.requests[0].stream().end();
		await tick();
		t.net.requests[1].answer(Response.json({ message: 'Changed.' }, { status: 409 }));
		await tick();
		expect(t.errors).toEqual([]);
		t.out.plays[0].ended();
		t.speak(1);
		// A failed download is not reused: it is asked for again.
		expect(t.net.requests).toHaveLength(3);
		t.net.requests[2].answer(Response.json({ message: 'Changed.' }, { status: 409 }));
		await tick();
		expect(t.errors).toEqual(['Changed.']);
		expect(t.results).toEqual(['ended 0', 'failed 1']);
	});

	it('stops at the paragraph when the audio is cut off partway', async () => {
		const t = setup(['One.', 'Two.']);
		t.speak(0);
		const body = t.net.requests[0].stream();
		body.push('abc');
		await tick();
		body.error();
		await tick();
		expect(t.errors).toEqual([STOPPED_PARTWAY_MESSAGE]);
		expect(t.results).toEqual(['failed 0']);
		expect(t.out.stops()).toBeGreaterThan(0);
	});

	it('reports audio the browser cannot play', async () => {
		const t = setup(['One.']);
		t.speak(0);
		t.net.requests[0].stream().end();
		await tick();
		t.out.plays[0].failed();
		expect(t.errors).toEqual([PLAYBACK_MESSAGE]);
		expect(t.results).toEqual(['failed 0']);
	});

	it('marks every request as coming from the player', async () => {
		const seen: Headers[] = [];
		const backend = serverSpeechBackend({
			sceneId: 's',
			voice: VOICE,
			output: fakeOutput().output,
			onError: () => {},
			fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
				seen.push(new Headers(init?.headers));
				return Response.json({ message: 'x' }, { status: 409 });
			}) as typeof fetch
		});
		backend.prepare!(['One.']);
		backend.speak('One.', { ended: () => {}, failed: () => {} }, 0);
		await tick();
		expect(seen[0].get('x-codex-speech')).toBe('1');
	});

	it('keeps the request ids across a new Play when the text before is unchanged', async () => {
		const t = setup(['One.', 'Two.']);
		t.speak(0);
		t.net.requests[0].stream().end();
		await tick();
		t.backend.cancel();
		// Play again from paragraph 2, after a refusal say.
		t.backend.prepare!(['One.', 'Two.']);
		t.speak(1);
		expect(t.net.requests.at(-1)!.url.searchParams.get('prev')).toBe('req-1');
	});

	it('on a mismatch, reads the Voice settings again and retries once with changed ones', async () => {
		const fresh = { ...VOICE, voiceId: 'v2' };
		let refreshed = 0;
		const t = setup(['One.'], async () => {
			refreshed++;
			return fresh;
		});
		t.speak(0);
		t.net.requests[0].answer(Response.json({ message: 'Not saved yet.' }, { status: 409 }));
		await tick();
		await tick();
		expect(refreshed).toBe(1);
		expect(t.errors).toEqual([]);
		const retry = t.net.requests[1];
		expect(retry.url.searchParams.get('hash')).toBe(
			speechChunkHash('One.', {
				provider: VOICE.provider,
				server: VOICE.server,
				voice: 'v2',
				model: VOICE.model,
				format: VOICE.format
			})
		);
		// A second mismatch is the real thing: no second retry.
		retry.answer(Response.json({ message: 'Not saved yet.' }, { status: 409 }));
		await tick();
		expect(refreshed).toBe(1);
		expect(t.errors).toEqual(['Not saved yet.']);
		expect(t.results).toEqual(['failed 0']);
	});

	it('on a mismatch with unchanged settings, says the text is not saved', async () => {
		const t = setup(['One.'], async () => VOICE);
		t.speak(0);
		t.net.requests[0].answer(Response.json({ message: 'Not saved yet.' }, { status: 409 }));
		await tick();
		await tick();
		expect(t.net.requests).toHaveLength(1);
		expect(t.errors).toEqual(['Not saved yet.']);
		expect(t.results).toEqual(['failed 0']);
	});

	it('says so when the service voice was taken out of the settings', async () => {
		const t = setup(['One.'], async () => null);
		t.speak(0);
		t.net.requests[0].answer(Response.json({ message: 'Not saved yet.' }, { status: 409 }));
		await tick();
		await tick();
		expect(t.errors).toEqual([VOICE_REMOVED_MESSAGE]);
		expect(t.results).toEqual(['failed 0']);
	});

	it('says the message it was given when the service voice is gone', async () => {
		const net = fakeFetch();
		const errors: string[] = [];
		const backend = serverSpeechBackend({
			sceneId: 'scene-1',
			voice: VOICE,
			output: fakeOutput().output,
			onError: (message) => errors.push(message),
			refreshVoice: async () => null,
			voiceRemovedMessage: VOICE_REMOVED_NO_DEVICE_MESSAGE,
			fetch: net.fn
		});
		backend.prepare!(['One.']);
		backend.speak('One.', { ended: () => {}, failed: () => {} }, 0);
		net.requests[0].answer(Response.json({ message: 'x' }, { status: 409 }));
		await tick();
		await tick();
		expect(errors).toEqual([VOICE_REMOVED_NO_DEVICE_MESSAGE]);
	});

	it('keeps the refusal when the voice settings cannot be read again', async () => {
		const t = setup(['One.'], () =>
			loadPlayerVoice('scene-1', undefined, async () => new Response('', { status: 500 })).then(
				(found) => found.service
			)
		);
		t.speak(0);
		t.net.requests[0].answer(Response.json({ message: 'Not saved yet.' }, { status: 409 }));
		await tick();
		await tick();
		expect(t.errors).toEqual(['Not saved yet.']);
		expect(t.results).toEqual(['failed 0']);
	});
});

describe('loadPlayerVoice', () => {
	it('reads the voice, and throws on a reply that is not one', async () => {
		const voice = { service: VOICE, deviceVoiceName: null, notice: null };
		const ok = async () => Response.json(voice);
		await expect(loadPlayerVoice('scene-1', undefined, ok)).resolves.toEqual(voice);
		for (const status of [401, 404, 500]) {
			const refused = async () => new Response('', { status });
			await expect(loadPlayerVoice('scene-1', undefined, refused)).rejects.toThrow();
		}
	});
});

// A stand-in for the audio element: records play() calls and the source.
function fakeElement() {
	const attrs = new Map<string, string>();
	const el = {
		plays: 0,
		onended: null as (() => void) | null,
		onerror: null as (() => void) | null,
		get src() {
			return attrs.get('src') ?? '';
		},
		set src(value: string) {
			attrs.set('src', value);
		},
		getAttribute: (name: string) => attrs.get(name) ?? null,
		removeAttribute: (name: string) => attrs.delete(name),
		load: () => {},
		pause: () => {},
		play() {
			el.plays++;
			return Promise.resolve();
		}
	};
	return el;
}

async function loadedDownload(done: boolean) {
	const dl = new ChunkDownload(0);
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({ start: (c) => (controller = c) });
	void dl.start(
		(async () => new Response(body, { headers: { 'content-type': 'audio/wav' } })) as typeof fetch,
		'/x'
	);
	await tick();
	controller.enqueue(new Uint8Array([1, 2, 3]));
	if (done) controller.close();
	return { dl, finish: () => controller.close() };
}

describe('saved audio notice', () => {
	it('tells the writer when the server says a chunk was not saved', async () => {
		const notices: string[] = [];
		// Chunk 0 was saved, chunk 1 (fetched ahead once chunk 0 is in) was not.
		const backend = serverSpeechBackend({
			sceneId: 'scene-1',
			voice: VOICE,
			output: fakeOutput().output,
			onError: () => {},
			onNotice: (message) => notices.push(message),
			fetch: (async (input: RequestInfo | URL) =>
				new Response('abc', {
					headers: {
						'content-type': 'audio/mpeg',
						...(String(input).includes('/speech/1?') ? { 'x-speech-not-saved': 'limit' } : {})
					}
				})) as typeof fetch
		});
		backend.prepare!(['One.', 'Two.']);
		backend.speak('One.', { ended: () => {}, failed: () => {} }, 0);
		await tick();
		await tick();
		expect(notices).toEqual([AUDIO_LIMIT_MESSAGE]);
	});

	it('says nothing for a saved chunk', async () => {
		const notices: string[] = [];
		const backend = serverSpeechBackend({
			sceneId: 'scene-1',
			voice: VOICE,
			output: fakeOutput().output,
			onError: () => {},
			onNotice: (message) => notices.push(message),
			fetch: (async () =>
				new Response('abc', { headers: { 'content-type': 'audio/mpeg' } })) as typeof fetch
		});
		backend.prepare!(['One.']);
		backend.speak('One.', { ended: () => {}, failed: () => {} }, 0);
		await tick();
		await tick();
		expect(notices).toEqual([]);
	});
});

describe('audio element output', () => {
	const ignore = { ended: () => {}, failed: () => {} };

	it('stays quiet when a chunk arrives while paused, and plays it on resume', async () => {
		const el = fakeElement();
		const output = elementAudioOutput(el as unknown as HTMLAudioElement);
		const { dl, finish } = await loadedDownload(false);
		output.play(dl, ignore);
		output.pause();
		finish();
		await tick();
		expect(el.src).toMatch(/^blob:/);
		expect(el.plays).toBe(0);
		output.resume();
		expect(el.plays).toBe(1);
	});

	it('stays quiet for the next chunk started while paused', async () => {
		const el = fakeElement();
		const output = elementAudioOutput(el as unknown as HTMLAudioElement);
		output.pause();
		const { dl } = await loadedDownload(true);
		await tick();
		output.play(dl, ignore);
		expect(el.plays).toBe(0);
		output.resume();
		expect(el.plays).toBe(1);
	});

	it('plays at once when not paused, and stop clears a pause', async () => {
		const el = fakeElement();
		const output = elementAudioOutput(el as unknown as HTMLAudioElement);
		output.pause();
		output.stop();
		const { dl } = await loadedDownload(true);
		await tick();
		output.play(dl, ignore);
		expect(el.plays).toBe(1);
	});
});

describe('a pause during a retry', () => {
	it('stays paused when a chunk loading under the pause is retried with a fresh voice', async () => {
		const el = fakeElement();
		const output = elementAudioOutput(el as unknown as HTMLAudioElement);
		const net = fakeFetch();
		const backend = serverSpeechBackend({
			sceneId: 'scene-1',
			voice: VOICE,
			output,
			onError: () => {},
			refreshVoice: async () => ({ ...VOICE, voiceId: 'v2' }),
			fetch: net.fn
		});
		backend.prepare!(['One.']);
		backend.speak('One.', { ended: () => {}, failed: () => {} }, 0);
		backend.pause();
		net.requests[0].answer(Response.json({ message: 'Changed.' }, { status: 409 }));
		await tick();
		await tick();
		const retry = net.requests[1];
		expect(retry).toBeDefined();
		const audio = retry.stream();
		audio.push('abc');
		audio.end();
		await tick();
		await tick();
		expect(el.src).toMatch(/^blob:/);
		expect(el.plays).toBe(0);
		backend.resume();
		expect(el.plays).toBe(1);
	});
});
