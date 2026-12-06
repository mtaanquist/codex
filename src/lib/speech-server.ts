// Reading aloud in the writer's service voice. The Codex server fetches each
// chunk from the voice service and streams it back; the browser plays the
// chunks one after another in one audio element, starting as soon as the
// first one begins to arrive, and fetches the next chunk while the current
// one plays. The server reads the saved scene, and each request names the
// chunk by index and the hash of the text the player expects, so audio is
// only ever made from the scene as saved.

import type { SpeechBackend } from './speech-queue.ts';
import { chunkParagraphs, speechChunkHash, type SpeechChunk } from './speech-text.ts';

// The service voice the player reads with (see GET /api/speech).
export type ServiceVoice = {
	// The service's name, as the picker shows it.
	service: string;
	voiceId: string;
	voiceName: string;
	model: string;
	format: string;
	// The most characters one chunk may hold for this model.
	limit: number;
};

// The reply header carrying the service's request id for a chunk.
export const SPEECH_REQUEST_ID_HEADER = 'x-speech-request-id';

// The service keeps the voice continuous from up to this many earlier pieces.
const CONTINUITY_IDS = 3;

export const STOPPED_PARTWAY_MESSAGE =
	'The voice service stopped partway through this paragraph. Press Play to try again.';
export const UNREACHABLE_MESSAGE =
	'Could not reach Codex to read this paragraph. Check your connection, then press Play to try again.';
export const PLAYBACK_MESSAGE = 'This browser could not play the audio from the voice service.';

export function chunkUrl(sceneId: string, index: number, hash: string, previous: string[]): string {
	const query = new URLSearchParams({ hash });
	if (previous.length > 0) query.set('prev', previous.join(','));
	return `/api/scenes/${sceneId}/speech/${index}?${query}`;
}

async function refusalMessage(res: Response): Promise<string> {
	try {
		const body = (await res.json()) as { message?: unknown };
		if (typeof body.message === 'string' && body.message) return body.message;
	} catch {
		// Not a reply from the endpoint: fall through.
	}
	return res.status >= 500
		? 'The voice service could not read this paragraph. Try again later.'
		: 'This paragraph could not be read aloud.';
}

// One chunk's audio as it downloads. Parts are kept from the start, so it can
// be played from the beginning whether it was fetched ahead or just now.
export class ChunkDownload {
	readonly index: number;
	contentType = '';
	requestId: string | null = null;
	readonly parts: Uint8Array[] = [];
	state: 'loading' | 'done' | 'failed' = 'loading';
	error = '';
	private readonly controller = new AbortController();
	private readonly listeners = new Set<() => void>();

	constructor(index: number) {
		this.index = index;
	}

	get aborted(): boolean {
		return this.controller.signal.aborted;
	}

	// Called on every change: headers in, a part in, done, failed.
	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private notify() {
		for (const listener of [...this.listeners]) listener();
	}

	private fail(message: string) {
		if (this.state !== 'loading') return;
		this.state = 'failed';
		this.error = message;
		this.notify();
	}

	async start(fetchFn: typeof fetch, url: string): Promise<void> {
		try {
			const res = await fetchFn(url, { signal: this.controller.signal });
			if (!res.ok || !res.body) {
				this.fail(await refusalMessage(res));
				return;
			}
			this.contentType = res.headers.get('content-type') ?? 'audio/mpeg';
			this.requestId = res.headers.get(SPEECH_REQUEST_ID_HEADER);
			this.notify();
			const reader = res.body.getReader();
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				if (value?.length) {
					this.parts.push(value);
					this.notify();
				}
			}
			this.state = 'done';
			this.notify();
		} catch {
			if (this.aborted) return;
			this.fail(this.contentType ? STOPPED_PARTWAY_MESSAGE : UNREACHABLE_MESSAGE);
		}
	}

	abort() {
		this.listeners.clear();
		this.controller.abort();
	}
}

// Where the audio plays. play() starts one chunk from its beginning, as it
// downloads where the browser can, and must call exactly one of the callbacks
// unless stop() comes first.
export interface AudioOutput {
	play(download: ChunkDownload, done: { ended: () => void; failed: () => void }): void;
	pause(): void;
	resume(): void;
	stop(): void;
	// Called from the Play press itself, so a browser that only lets a page
	// play sound in answer to a press (Safari) lets the later chunks play.
	unlock?(): void;
}

export function serverSpeechBackend(opts: {
	sceneId: string;
	voice: ServiceVoice;
	output: AudioOutput;
	onError: (message: string) => void;
	fetch?: typeof fetch;
}): SpeechBackend {
	const fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
	let chunks: SpeechChunk[] = [];
	const hashes = new Map<number, string>();
	// Request ids by chunk index, for the next chunk's continuity.
	const requestIds = new Map<number, string>();
	let current: ChunkDownload | null = null;
	let ahead: ChunkDownload | null = null;
	// Bumped on every speak and cancel, so callbacks from before are ignored.
	let turn = 0;

	function hashOf(index: number): string {
		let hash = hashes.get(index);
		if (!hash) {
			hash = speechChunkHash(chunks[index].text, {
				voice: opts.voice.voiceId,
				model: opts.voice.model,
				format: opts.voice.format
			});
			hashes.set(index, hash);
		}
		return hash;
	}

	// The ids of the chunks just before, oldest first, as long as they run on
	// without a gap (after a skip there is nothing to carry on from).
	function previousIds(index: number): string[] {
		const ids: string[] = [];
		for (let i = index - 1; i >= 0 && ids.length < CONTINUITY_IDS; i--) {
			const id = requestIds.get(i);
			if (!id) break;
			ids.unshift(id);
		}
		return ids;
	}

	function download(index: number): ChunkDownload {
		const dl = new ChunkDownload(index);
		const stop = dl.subscribe(() => {
			if (dl.requestId) {
				requestIds.set(index, dl.requestId);
				stop();
			}
		});
		void dl.start(fetchFn, chunkUrl(opts.sceneId, index, hashOf(index), previousIds(index)));
		return dl;
	}

	// The fetched-ahead chunk when it is the one wanted, else a fresh fetch.
	function take(index: number): ChunkDownload {
		if (ahead && ahead.index === index && ahead.state !== 'failed') {
			const dl = ahead;
			ahead = null;
			return dl;
		}
		ahead?.abort();
		ahead = null;
		return download(index);
	}

	function fetchAhead(index: number) {
		if (index >= chunks.length || ahead?.index === index) return;
		ahead?.abort();
		ahead = download(index);
	}

	function playChunk(
		index: number,
		myTurn: number,
		done: { ended: () => void; failed: () => void }
	) {
		const dl = take(index);
		current = dl;
		let settled = false;
		const settle = (result: () => void) => {
			if (settled || myTurn !== turn) return;
			settled = true;
			unsubscribe();
			result();
		};
		const fail = (message: string) =>
			settle(() => {
				opts.output.stop();
				dl.abort();
				opts.onError(message);
				done.failed();
			});
		const check = () => {
			if (dl.state === 'failed') fail(dl.error);
			// Fetch the next chunk once this one is in, so the two do not share
			// the connection and the next one has this one's request id.
			else if (dl.state === 'done') fetchAhead(index + 1);
		};
		const unsubscribe = dl.subscribe(check);
		check();
		if (settled) return;
		opts.output.play(dl, {
			ended: () =>
				settle(() => {
					const next = index + 1;
					if (next < chunks.length && chunks[next].paragraph === chunks[index].paragraph) {
						playChunk(next, myTurn, done);
					} else {
						done.ended();
					}
				}),
			failed: () => fail(dl.state === 'failed' ? dl.error : PLAYBACK_MESSAGE)
		});
	}

	return {
		resumable: true,
		prepare(paragraphs) {
			chunks = chunkParagraphs(paragraphs, opts.voice.limit);
			hashes.clear();
			requestIds.clear();
		},
		speak(_text, done, paragraph) {
			const myTurn = ++turn;
			const first = chunks.findIndex((chunk) => chunk.paragraph === paragraph);
			if (first < 0) {
				queueMicrotask(done.ended);
				return;
			}
			playChunk(first, myTurn, done);
		},
		pause: () => opts.output.pause(),
		resume: () => opts.output.resume(),
		cancel() {
			turn++;
			current?.abort();
			current = null;
			ahead?.abort();
			ahead = null;
			opts.output.stop();
		}
	};
}

// The browser's audio element as the output. Where the browser can play the
// format while it downloads (Media Source Extensions), playback starts with
// the first bytes; elsewhere the chunk plays once it is all in.
// No samples: played once on the first press to unlock the element.
const SILENCE =
	'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';

export function elementAudioOutput(audio: HTMLAudioElement): AudioOutput {
	let objectUrl: string | null = null;
	let unlocked = false;
	let detach: (() => void) | null = null;

	function reset() {
		detach?.();
		detach = null;
		audio.onended = null;
		audio.onerror = null;
		audio.pause();
		audio.removeAttribute('src');
		audio.load();
		if (objectUrl) URL.revokeObjectURL(objectUrl);
		objectUrl = null;
	}

	function start(url: string, failed: () => void) {
		objectUrl = url;
		audio.src = url;
		audio.play().catch((err: unknown) => {
			// A play cut short by stop() or the next chunk is not a failure.
			if (err instanceof DOMException && err.name === 'AbortError') return;
			failed();
		});
	}

	function canStream(type: string): boolean {
		return typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(type);
	}

	function streamInto(dl: ChunkDownload, failed: () => void) {
		const source = new MediaSource();
		let buffer: SourceBuffer | null = null;
		let appended = 0;
		let closed = false;
		const pump = () => {
			if (!buffer || buffer.updating || closed || source.readyState !== 'open') return;
			if (appended < dl.parts.length) {
				try {
					buffer.appendBuffer(dl.parts[appended++] as BufferSource);
				} catch {
					closed = true;
					failed();
				}
			} else if (dl.state === 'done') {
				closed = true;
				source.endOfStream();
			}
		};
		source.addEventListener('sourceopen', () => {
			try {
				buffer = source.addSourceBuffer(dl.contentType);
			} catch {
				failed();
				return;
			}
			buffer.addEventListener('updateend', pump);
			pump();
		});
		const unsubscribe = dl.subscribe(pump);
		detach = unsubscribe;
		start(URL.createObjectURL(source), failed);
	}

	return {
		play(dl, done) {
			reset();
			audio.onended = () => done.ended();
			audio.onerror = () => done.failed();
			// Headers in and, unless the browser can play it as it arrives, the
			// whole chunk.
			const ready = () =>
				dl.state !== 'failed' &&
				!!dl.contentType &&
				(canStream(dl.contentType) || dl.state === 'done');
			const begin = () => {
				if (canStream(dl.contentType)) streamInto(dl, done.failed);
				else {
					const blob = new Blob(dl.parts as BlobPart[], { type: dl.contentType });
					start(URL.createObjectURL(blob), done.failed);
				}
			};
			if (ready()) {
				begin();
				return;
			}
			const waiting = dl.subscribe(() => {
				if (!ready()) return;
				waiting();
				detach = null;
				begin();
			});
			detach = waiting;
		},
		pause: () => audio.pause(),
		resume: () => {
			audio.play().catch(() => {});
		},
		stop: reset,
		unlock() {
			if (unlocked || audio.src) return;
			unlocked = true;
			audio.src = SILENCE;
			audio.play().catch(() => {});
		}
	};
}
