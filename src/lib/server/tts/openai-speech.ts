import type { HttpResponse } from '../llm/providers/types.ts';
import {
	SpeechProviderError,
	type SpeechConnection,
	type SpeechErrorKind,
	type SpeechProbe,
	type SpeechProvider,
	type SpeechVoice,
	type Synthesis,
	type SynthesisRequest
} from './types.ts';
import { abortReason, audioStream, readErrorBody, sendRequest } from './stream.ts';

// The OpenAI-compatible speech adapter: POST {base}/v1/audio/speech with
// {model, input, voice, response_format, speed}. OpenAI is one base URL among
// many; most self-hosted voice servers speak the same protocol through a
// wrapper. The protocol has no request ids for continuity, no character
// count in the reply and no voice list, so voices are free text, with
// discovery where the server adds GET /v1/audio/voices.

export const OPENAI_SPEECH_DEFAULT_MODEL = 'tts-1';
export const OPENAI_SPEECH_DEFAULT_FORMAT = 'mp3';

// The formats the protocol defines, with the content type each comes back as
// when the reply does not say. pcm is raw 16-bit samples at 24 kHz with no
// header, which an audio element cannot play, so the settings do not offer it.
export const OPENAI_SPEECH_CONTENT_TYPES: Readonly<Record<string, string>> = {
	mp3: 'audio/mpeg',
	opus: 'audio/ogg',
	aac: 'audio/aac',
	flac: 'audio/flac',
	wav: 'audio/wav',
	pcm: 'audio/pcm'
};

// OpenAI documents 4096 input characters per request. Self-hosted servers
// rarely state a limit; this one keeps every request inside OpenAI's.
export const OPENAI_SPEECH_CHARACTER_LIMIT = 4096;

// The sample Test connection reads: two sentences, so a server that streams
// sentence by sentence shows it, and short enough to cost next to nothing.
export const PROBE_TEXT = 'This is a test of your voice in Codex. It is two sentences long.';

// Tried when no voice is chosen and the server lists none: the first voice
// OpenAI documents, which several wrappers map to one of their own.
export const PROBE_FALLBACK_VOICE = 'alloy';

// Accepts the base URL with or without the /v1 the protocol puts first, as
// OpenAI-style clients disagree on which to ask for.
export function speechBase(endpoint: string): string {
	return endpoint.trim().replace(/\/+$/, '').replace(/\/v1$/, '');
}

function headers(conn: SpeechConnection, extra: Record<string, string> = {}) {
	// Local servers often take no key; an empty Authorization header would make
	// some of them refuse the request.
	return conn.apiKey ? { authorization: `Bearer ${conn.apiKey}`, ...extra } : extra;
}

// OpenAI: {"error": {"message", "code", "type"}}. FastAPI servers:
// {"detail": "..."}, {"detail": {"message": "..."}} or a validation list.
function parseErrorBody(text: string): { code?: string; message?: string } {
	try {
		const body = JSON.parse(text) as { error?: unknown; detail?: unknown; message?: unknown };
		const source = body?.error ?? body?.detail ?? body;
		if (typeof source === 'string') return { message: source };
		if (Array.isArray(source)) {
			const first = source[0] as { msg?: unknown } | undefined;
			return { message: typeof first?.msg === 'string' ? first.msg : undefined };
		}
		if (source && typeof source === 'object') {
			const s = source as { message?: unknown; code?: unknown; error?: unknown; type?: unknown };
			const code = [s.code, s.type, s.error].find((v) => typeof v === 'string') as
				string | undefined;
			return { code, message: typeof s.message === 'string' ? s.message : undefined };
		}
	} catch {
		// Not JSON: fall through to the raw text.
	}
	const trimmed = text.trim();
	return trimmed ? { message: trimmed.slice(0, 300) } : {};
}

export function errorFromReply(status: number, text: string): SpeechProviderError {
	const { code, message } = parseErrorBody(text);
	let kind: SpeechErrorKind;
	if (code === 'insufficient_quota') kind = 'quota';
	else if (status === 401 || status === 403) kind = 'auth';
	else if (status === 402) kind = 'quota';
	else if (status === 429) kind = 'rate-limit';
	else if (status >= 500) kind = 'unavailable';
	else if (
		message &&
		/voice/i.test(message) &&
		/not found|unknown|invalid|not exist/i.test(message)
	)
		kind = 'voice-not-found';
	else kind = 'rejected';
	return new SpeechProviderError(kind, { status, detail: message });
}

async function failIfNotOk(res: HttpResponse, signal?: AbortSignal): Promise<void> {
	if (res.status >= 200 && res.status < 300) return;
	let text = '';
	try {
		text = await readErrorBody(res);
	} catch {
		if (signal?.aborted) throw abortReason(signal);
	}
	throw errorFromReply(res.status, text);
}

function looksLikeAudio(contentType: string | undefined): boolean {
	if (!contentType) return true;
	return !/json|html|^text\//i.test(contentType);
}

// The reply's own type when it names one, else the format's. A bare
// octet-stream says nothing an audio element can use.
function replyContentType(replyType: string | undefined, format: string): string {
	if (replyType && !/^application\/octet-stream/i.test(replyType)) return replyType;
	return OPENAI_SPEECH_CONTENT_TYPES[format] ?? 'application/octet-stream';
}

type VoiceWire = { id?: unknown; voice_id?: unknown; name?: unknown; language?: unknown };

function toVoice(raw: unknown): SpeechVoice | null {
	if (typeof raw === 'string') return raw ? { id: raw, name: raw } : null;
	if (!raw || typeof raw !== 'object') return null;
	const wire = raw as VoiceWire;
	const id = [wire.voice_id, wire.id, wire.name].find(
		(v): v is string => typeof v === 'string' && v.length > 0
	);
	if (!id) return null;
	const voice: SpeechVoice = {
		id,
		name: typeof wire.name === 'string' && wire.name ? wire.name : id
	};
	if (typeof wire.language === 'string' && wire.language) voice.category = wire.language;
	return voice;
}

// The voices list, in the shapes servers are known to send: {voices: [...]}
// (Kokoro-FastAPI, Speaches), {data: [...]}, or a bare array; each entry a
// name, or an object with id/voice_id and name. null for a body that is none
// of these.
export function parseVoices(
	body: unknown
): { voices: SpeechVoice[]; defaultVoice?: string } | null {
	const container = body as { voices?: unknown; data?: unknown; default_voice?: unknown } | null;
	const list = Array.isArray(body)
		? body
		: Array.isArray(container?.voices)
			? container.voices
			: Array.isArray(container?.data)
				? container.data
				: null;
	if (!list) return null;
	const seen = new Set<string>();
	const voices: SpeechVoice[] = [];
	for (const raw of list as unknown[]) {
		const voice = toVoice(raw);
		if (voice && !seen.has(voice.id)) {
			seen.add(voice.id);
			voices.push(voice);
		}
	}
	const defaultVoice =
		typeof container?.default_voice === 'string' && container.default_voice
			? container.default_voice
			: undefined;
	return { voices, ...(defaultVoice ? { defaultVoice } : {}) };
}

// Statuses that mean the server has no voice list, rather than a fault.
const NO_LIST_STATUSES = new Set([404, 405, 501]);

// The server's voices, or null when it does not list them. An answer that
// is not a list (a web page at that address) counts as no list too: the
// voice can still be typed.
export async function discoverVoices(
	conn: SpeechConnection,
	http: Parameters<SpeechProvider['listVoices']>[1],
	signal?: AbortSignal
): Promise<{ voices: SpeechVoice[]; defaultVoice?: string } | null> {
	const res = await sendRequest(http, `${speechBase(conn.endpoint)}/v1/audio/voices`, {
		method: 'GET',
		headers: headers(conn, { accept: 'application/json' }),
		signal
	});
	if (NO_LIST_STATUSES.has(res.status)) {
		await readErrorBody(res).catch(() => '');
		return null;
	}
	await failIfNotOk(res, signal);
	let text: string;
	try {
		text = await res.text();
	} catch (cause) {
		if (signal?.aborted) throw abortReason(signal);
		throw new SpeechProviderError('interrupted', { cause });
	}
	try {
		return parseVoices(JSON.parse(text));
	} catch {
		return null;
	}
}

// The speed the protocol takes, when the caller set one in range.
function speedOf(settings: Record<string, unknown> | undefined): number | undefined {
	const speed = settings?.speed;
	return typeof speed === 'number' && Number.isFinite(speed) && speed >= 0.25 && speed <= 4
		? speed
		: undefined;
}

async function synthesize(
	req: SynthesisRequest,
	conn: SpeechConnection,
	http: Parameters<SpeechProvider['synthesize']>[2],
	signal?: AbortSignal
): Promise<{ synthesis: Synthesis; response: HttpResponse }> {
	const model = req.options?.model || OPENAI_SPEECH_DEFAULT_MODEL;
	const format = req.options?.format || OPENAI_SPEECH_DEFAULT_FORMAT;
	const speed = speedOf(req.options?.voiceSettings);
	const res = await sendRequest(http, `${speechBase(conn.endpoint)}/v1/audio/speech`, {
		method: 'POST',
		headers: headers(conn, { 'content-type': 'application/json', accept: 'audio/*' }),
		body: JSON.stringify({
			model,
			input: req.text,
			voice: req.voice,
			response_format: format,
			...(speed !== undefined ? { speed } : {})
		}),
		signal
	});
	await failIfNotOk(res, signal);
	const replyType = res.headers['content-type'];
	if (!looksLikeAudio(replyType)) {
		let detail: string | undefined;
		try {
			detail = (await readErrorBody(res)).slice(0, 300);
		} catch {
			if (signal?.aborted) throw abortReason(signal);
		}
		throw new SpeechProviderError('bad-reply', { status: res.status, detail });
	}
	const synthesis: Synthesis = {
		audio: audioStream(res.body, signal),
		contentType: replyContentType(replyType, format),
		model,
		format,
		requestId: null,
		// The protocol reports no count: this is the length sent, which is what
		// OpenAI bills.
		charactersBilled: Array.from(req.text).length,
		charactersReported: false
	};
	return { synthesis, response: res };
}

// A refusal that might be the format alone: a plain 4xx about the request,
// not the key, the address or the rate.
function mayBeFormat(err: unknown): boolean {
	return (
		err instanceof SpeechProviderError &&
		err.kind === 'rejected' &&
		err.status !== undefined &&
		err.status >= 400 &&
		err.status < 500 &&
		err.status !== 404
	);
}

// Reads the whole sample and guesses whether it was sent while being made:
// more than one piece, no length announced up front, and the first audio
// arriving well before the last (a server that buffers the file and then
// sends it in pieces delivers them all at the end). A guess from a short
// sample, so the page words it as one.
async function sampleStreams(
	result: { synthesis: Synthesis; response: HttpResponse },
	sentAt: number
): Promise<boolean> {
	const reader = result.synthesis.audio.getReader();
	let pieces = 0;
	let firstAt = 0;
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		if (value.length === 0) continue;
		pieces++;
		if (pieces === 1) firstAt = performance.now();
	}
	if (pieces < 2 || result.response.headers['content-length']) return false;
	const endAt = performance.now();
	const spread = endAt - firstAt;
	return spread >= MIN_STREAM_SPREAD_MS && spread >= (endAt - sentAt) / 4;
}

// How long the audio must keep arriving after its first piece to count as
// sent while being made.
const MIN_STREAM_SPREAD_MS = 10;

export const openAiSpeechProvider: SpeechProvider = {
	async listVoices(conn, http, signal) {
		return (await discoverVoices(conn, http, signal))?.voices ?? [];
	},

	async synthesize(req, conn, http, signal) {
		return (await synthesize(req, conn, http, signal)).synthesis;
	},

	// Lists the voices if the server can, then reads a short sample in the
	// chosen format, and in mp3 when that format is refused, to tell a format
	// the server lacks from another fault. A refused key or an unreachable
	// server throws; a failed sample comes back as `failure`, so the voices
	// found are still shown.
	async probe(req, conn, http, signal): Promise<SpeechProbe> {
		// A list that fails for any reason but the key or the connection is
		// treated as no list: the sample says more.
		let listed: Awaited<ReturnType<typeof discoverVoices>> = null;
		try {
			listed = await discoverVoices(conn, http, signal);
		} catch (err) {
			if (
				!(err instanceof SpeechProviderError) ||
				err.kind === 'auth' ||
				err.kind === 'unreachable'
			) {
				throw err;
			}
		}
		const voice =
			req.voice || listed?.defaultVoice || listed?.voices[0]?.id || PROBE_FALLBACK_VOICE;
		const format = req.format || OPENAI_SPEECH_DEFAULT_FORMAT;
		const formats: SpeechProbe['formats'] = [];
		if (req.sample === false) {
			return { voices: listed?.voices ?? null, sampleVoice: voice, streams: null, formats };
		}
		const tryFormat = async (f: string) => {
			const sentAt = performance.now();
			req.onSent?.();
			const result = await synthesize(
				{ text: PROBE_TEXT, voice, options: { model: req.model, format: f } },
				conn,
				http,
				signal
			);
			// Taken: the service may bill it even if the audio is cut off.
			formats.push({ format: f, accepted: true });
			return sampleStreams(result, sentAt);
		};
		let streams: boolean | null = null;
		let failure: SpeechProviderError | undefined;
		try {
			streams = await tryFormat(format);
		} catch (err) {
			if (!(err instanceof SpeechProviderError)) throw err;
			if (err.kind === 'auth' || err.kind === 'unreachable') throw err;
			failure = err;
			if (mayBeFormat(err) && format !== OPENAI_SPEECH_DEFAULT_FORMAT) {
				try {
					streams = await tryFormat(OPENAI_SPEECH_DEFAULT_FORMAT);
					formats.unshift({ format, accepted: false });
					failure = undefined;
				} catch (second) {
					if (!(second instanceof SpeechProviderError)) throw second;
					// mp3 failed too, so the first refusal was not about the format.
				}
			}
		}
		return {
			voices: listed?.voices ?? null,
			sampleVoice: voice,
			streams,
			formats,
			...(failure ? { failure } : {})
		};
	}
};
