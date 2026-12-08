// Reading aloud in the writer's service voice. The Codex server fetches each
// chunk from the voice service and streams it back; the browser plays the
// chunks one after another in one audio element, starting as soon as the
// first one begins to arrive, and fetches the next chunk while the current
// one plays. The server reads the saved scene, and each request names the
// chunk by index and the hash of the text the player expects, so audio is
// only ever made from the scene as saved.

import type { SpeechBackend } from './speech-queue.ts';
import { chunkParagraphs, speechChunkHash, type SpeechChunk } from './speech-text.ts';

// The base URL as it goes into the chunk hash: the whole of it, not only the
// origin, since two voice servers can share a domain under different paths.
// Case in the scheme and host and slashes at the end do not make another
// server. Everything that asks whether two base URLs are the same server (the
// account, story and universe voices, the hash) goes through here.
export function speechServer(endpoint: string): string {
	const trimmed = endpoint.trim().replace(/\/+$/, '');
	try {
		const url = new URL(trimmed);
		return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
	} catch {
		return trimmed;
	}
}

export function sameSpeechServer(a: string, b: string): boolean {
	return speechServer(a) === speechServer(b);
}

// The service voice the player reads with (see GET /api/speech).
export type ServiceVoice = {
	// The service's name, as the picker shows it.
	service: string;
	// The service id and its base URL, which go into each chunk's
	// hash (see speechChunkHash).
	provider: string;
	server: string;
	voiceId: string;
	voiceName: string;
	model: string;
	format: string;
	// The most characters one chunk may hold for this model.
	limit: number;
};

// What GET /api/speech gives for a scene: the service voice, or null to read
// with a device voice, then the device voice's name when the scene's story or
// universe chose one (only a hint: voices differ per device), and a note for
// the player when the voice chosen there cannot be used.
export type PlayerVoice = {
	service: ServiceVoice | null;
	deviceVoiceName: string | null;
	notice: string | null;
};

// The reply header carrying the service's request id for a chunk.
export const SPEECH_REQUEST_ID_HEADER = 'x-speech-request-id';

// Set on a chunk that was made but not saved because the writer's saved
// audio has reached the limit the site's admin set ('limit').
export const SPEECH_NOT_SAVED_HEADER = 'x-speech-not-saved';

export const AUDIO_LIMIT_MESSAGE =
	'Your saved audio has reached the limit on this site, so new paragraphs are read but not saved, and listening to them again sends them to the voice service again. Audio you have not played for 90 days is cleared over time, which makes room. The person who runs this site can also raise the limit.';

// Sent with every chunk request. A page on another site can make the browser
// open the chunk URL (a link, say), but cannot add a header to it, so the
// server refuses a request without it rather than spend the writer's credits.
export const SPEECH_CLIENT_HEADER = 'x-codex-speech';

// The service keeps the voice continuous from up to this many earlier pieces.
const CONTINUITY_IDS = 3;

export const STOPPED_PARTWAY_MESSAGE =
	'The voice service stopped partway through this paragraph. Press Play to try again.';
export const UNREACHABLE_MESSAGE =
	'Could not reach Codex to read this paragraph. Check your connection, then press Play to try again.';
export const PLAYBACK_MESSAGE = 'This browser could not play the audio from the voice service.';

// The voice the server says this scene is read in. Throws when the server
// cannot be reached or does not answer with one (a 401 or a 500 says nothing
// about the voice, so it must not read as "no service voice").
export async function loadPlayerVoice(
	sceneId: string,
	signal?: AbortSignal,
	fetchFn: typeof fetch = fetch
): Promise<PlayerVoice> {
	const res = await fetchFn(`/api/speech?${new URLSearchParams({ scene: sceneId })}`, { signal });
	if (!res.ok) throw new Error(`voice lookup failed: ${res.status}`);
	return (await res.json()) as PlayerVoice;
}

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
	// Why the server did not save this chunk, when it says.
	notSaved: string | null = null;
	readonly parts: Uint8Array[] = [];
	state: 'loading' | 'done' | 'failed' = 'loading';
	error = '';
	// The reply's status when the server refused the chunk.
	status = 0;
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
			const res = await fetchFn(url, {
				signal: this.controller.signal,
				headers: { [SPEECH_CLIENT_HEADER]: '1' }
			});
			if (!res.ok || !res.body) {
				this.status = res.status;
				this.fail(await refusalMessage(res));
				return;
			}
			this.contentType = res.headers.get('content-type') ?? 'audio/mpeg';
			this.requestId = res.headers.get(SPEECH_REQUEST_ID_HEADER);
			this.notSaved = res.headers.get(SPEECH_NOT_SAVED_HEADER);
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

export const VOICE_REMOVED_MESSAGE =
	'This scene is no longer read with a service voice, so the player has moved to a device voice. Press Play to carry on.';
// The same, in a browser that cannot read aloud with its own voices.
export const VOICE_REMOVED_NO_DEVICE_MESSAGE =
	'This scene is no longer read with a service voice, and this browser cannot read aloud with its own voices. Pick a service voice in the story, universe or account Voice settings.';

function sameVoice(a: ServiceVoice, b: ServiceVoice): boolean {
	return (
		a.provider === b.provider &&
		a.server === b.server &&
		a.voiceId === b.voiceId &&
		a.model === b.model &&
		a.format === b.format &&
		a.limit === b.limit
	);
}

export function serverSpeechBackend(opts: {
	sceneId: string;
	voice: ServiceVoice;
	output: AudioOutput;
	onError: (message: string) => void;
	// A note for the writer that does not stop playback (saved audio full).
	onNotice?: (message: string) => void;
	// Reads the service voice again. Called when the server says the chunk
	// does not match, which also happens when the Voice settings changed in
	// another tab since the player opened.
	refreshVoice?: () => Promise<ServiceVoice | null>;
	// Said when refreshVoice finds no service voice (VOICE_REMOVED_MESSAGE).
	voiceRemovedMessage?: string;
	fetch?: typeof fetch;
}): SpeechBackend {
	const fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
	let voice = opts.voice;
	let paragraphs: string[] = [];
	let chunks: SpeechChunk[] = [];
	const hashes = new Map<number, string>();
	// Request ids by chunk hash, for the next chunk's continuity. Kept across
	// readings, so a Play after a refusal carries on in the same voice as long
	// as the text before it is unchanged.
	const requestIds = new Map<string, string>();
	let current: ChunkDownload | null = null;
	let ahead: ChunkDownload | null = null;
	// Bumped on every speak and cancel, so callbacks from before are ignored.
	let turn = 0;

	function rechunk() {
		chunks = chunkParagraphs(paragraphs, voice.limit);
		hashes.clear();
	}

	function hashOf(index: number): string {
		let hash = hashes.get(index);
		if (!hash) {
			hash = speechChunkHash(chunks[index].text, {
				provider: voice.provider,
				server: voice.server,
				voice: voice.voiceId,
				model: voice.model,
				format: voice.format
			});
			hashes.set(index, hash);
		}
		return hash;
	}

	// The ids of the chunks just before, oldest first, as long as they run on
	// without a gap.
	function previousIds(index: number): string[] {
		const ids: string[] = [];
		for (let i = index - 1; i >= 0 && ids.length < CONTINUITY_IDS; i--) {
			const id = requestIds.get(hashOf(i));
			if (!id) break;
			ids.unshift(id);
		}
		return ids;
	}

	function download(index: number): ChunkDownload {
		const dl = new ChunkDownload(index);
		const hash = hashOf(index);
		const stop = dl.subscribe(() => {
			if (!dl.contentType) return;
			stop();
			if (dl.requestId) requestIds.set(hash, dl.requestId);
			if (dl.notSaved === 'limit') opts.onNotice?.(AUDIO_LIMIT_MESSAGE);
		});
		void dl.start(fetchFn, chunkUrl(opts.sceneId, index, hash, previousIds(index)));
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

	type Done = { ended: () => void; failed: () => void };

	function playParagraph(paragraph: number, myTurn: number, done: Done, retried: boolean) {
		const first = chunks.findIndex((chunk) => chunk.paragraph === paragraph);
		if (first < 0) queueMicrotask(done.ended);
		else playChunk(first, myTurn, done, retried);
	}

	// A refused chunk that may only be out of step with changed Voice
	// settings: read them again, and when they did change, start the
	// paragraph again with them, once.
	function retryWithFreshVoice(
		dl: ChunkDownload,
		myTurn: number,
		done: Done,
		fail: (message: string) => void
	) {
		const paragraph = chunks[dl.index].paragraph;
		opts.refreshVoice!().then(
			(fresh) => {
				if (myTurn !== turn) return;
				if (!fresh) return fail(opts.voiceRemovedMessage ?? VOICE_REMOVED_MESSAGE);
				if (sameVoice(fresh, voice)) return fail(dl.error);
				voice = fresh;
				ahead?.abort();
				ahead = null;
				rechunk();
				playParagraph(paragraph, myTurn, done, true);
			},
			() => fail(dl.error)
		);
	}

	function playChunk(index: number, myTurn: number, done: Done, retried = false) {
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
			if (dl.state === 'failed') {
				if (dl.status === 409 && !retried && opts.refreshVoice && !settled) {
					// Settled here, so the retry owns what happens next. The output
					// is left as it is (its next play resets it): stop() would clear
					// a pause pressed while this chunk was loading.
					settled = true;
					unsubscribe();
					retryWithFreshVoice(dl, myTurn, done, (message) => {
						if (myTurn !== turn) return;
						opts.onError(message);
						done.failed();
					});
				} else fail(dl.error);
			}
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
						playChunk(next, myTurn, done, retried);
					} else {
						done.ended();
					}
				}),
			failed: () => fail(dl.state === 'failed' ? dl.error : PLAYBACK_MESSAGE)
		});
	}

	return {
		resumable: true,
		prepare(next) {
			paragraphs = next;
			rechunk();
		},
		speak(_text, done, paragraph) {
			playParagraph(paragraph, ++turn, done, false);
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
	// Set by pause() until resume() or stop(), so a chunk that arrives or
	// follows while paused is loaded but stays quiet until resume().
	let paused = false;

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
		if (paused) return;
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
		pause: () => {
			paused = true;
			audio.pause();
		},
		resume: () => {
			paused = false;
			if (audio.getAttribute('src')) audio.play().catch(() => {});
		},
		stop: () => {
			paused = false;
			reset();
		},
		unlock() {
			if (unlocked || audio.src) return;
			unlocked = true;
			audio.src = SILENCE;
			audio.play().catch(() => {});
		}
	};
}
