import { describe, expect, it } from 'vitest';
import {
	ChunkDownload,
	PLAYBACK_MESSAGE,
	STOPPED_PARTWAY_MESSAGE,
	serverSpeechBackend,
	type AudioOutput,
	type ServiceVoice
} from './speech-server.ts';
import { speechChunkHash } from './speech-text.ts';

const VOICE: ServiceVoice = {
	service: 'Test',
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

function setup(paragraphs: string[]) {
	const net = fakeFetch();
	const out = fakeOutput();
	const errors: string[] = [];
	const backend = serverSpeechBackend({
		sceneId: 'scene-1',
		voice: VOICE,
		output: out.output,
		onError: (message) => errors.push(message),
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
	speechChunkHash(text, { voice: VOICE.voiceId, model: VOICE.model, format: VOICE.format });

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
});
