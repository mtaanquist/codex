import type { HttpResponse } from '../llm/providers/types.ts';
import {
	SpeechProviderError,
	type SpeechConnection,
	type SpeechCredits,
	type SpeechErrorKind,
	type SpeechProvider,
	type SpeechVoice,
	type Synthesis,
	type SynthesisRequest
} from './types.ts';
import { abortReason, audioStream, readErrorBody, sendRequest } from './stream.ts';

// The ElevenLabs adapter. The endpoint comes from the connection like the
// Assistant adapters, so the settings layer stores ELEVENLABS_BASE_URL and
// tests point it at a fake server.

export const ELEVENLABS_BASE_URL = 'https://api.elevenlabs.io';

export const ELEVENLABS_DEFAULT_MODEL = 'eleven_multilingual_v2';
export const ELEVENLABS_DEFAULT_FORMAT = 'mp3_44100_64';

// The most characters one request may carry, per model, from the ElevenLabs
// models page (checked 2026-12). The text-splitting caller picks its chunk size
// from here.
export const ELEVENLABS_CHARACTER_LIMITS: Readonly<Record<string, number>> = {
	eleven_multilingual_v2: 10_000,
	eleven_v3: 5_000,
	eleven_flash_v2_5: 40_000,
	eleven_turbo_v2_5: 40_000
};

// For a model not in the table, the smallest listed limit, so a chunk sized by
// it is never refused for length.
const FALLBACK_CHARACTER_LIMIT = 5_000;

export function elevenLabsCharacterLimit(model: string): number {
	return ELEVENLABS_CHARACTER_LIMITS[model] ?? FALLBACK_CHARACTER_LIMIT;
}

// The API takes at most this many request ids on each side. Ids older than two
// hours are ignored by the service.
const MAX_CONTINUITY_IDS = 3;

const NO_STITCHING_MODELS: ReadonlySet<string> = new Set(['eleven_v3']);

// /v2/voices pages at 100 at most. The cap stops a misbehaving server from
// looping forever; 50 pages is 5,000 voices. A workspace past that gets the
// first 5,000 on purpose: a picker that long is unusable anyway, and failing
// the whole list would leave the writer with none.
const VOICES_PAGE_SIZE = 100;
const MAX_VOICE_PAGES = 50;

function base(endpoint: string): string {
	return endpoint.replace(/\/+$/, '');
}

function headers(conn: SpeechConnection, extra: Record<string, string> = {}) {
	return { 'xi-api-key': conn.apiKey, ...extra };
}

// ElevenLabs reports errors as {"detail": {"status" | "code": "...", "message":
// "..."}}, or {"detail": "..."}, or a validation list for a 422.
function parseErrorBody(text: string): { code?: string; message?: string } {
	try {
		const body = JSON.parse(text) as { detail?: unknown };
		const detail = body?.detail;
		if (typeof detail === 'string') return { message: detail };
		if (Array.isArray(detail)) {
			const first = detail[0] as { msg?: unknown } | undefined;
			return { message: typeof first?.msg === 'string' ? first.msg : undefined };
		}
		if (detail && typeof detail === 'object') {
			const d = detail as { status?: unknown; code?: unknown; message?: unknown };
			const code = typeof d.status === 'string' ? d.status : d.code;
			return {
				code: typeof code === 'string' ? code : undefined,
				message: typeof d.message === 'string' ? d.message : undefined
			};
		}
	} catch {
		// Not JSON: fall through to the raw text.
	}
	const trimmed = text.trim();
	return trimmed ? { message: trimmed.slice(0, 300) } : {};
}

const CODE_KINDS: Record<string, SpeechErrorKind> = {
	invalid_api_key: 'auth',
	missing_permissions: 'auth',
	quota_exceeded: 'quota',
	voice_not_found: 'voice-not-found',
	max_character_limit_exceeded: 'too-long',
	too_many_concurrent_requests: 'rate-limit',
	system_busy: 'rate-limit'
};

// The error code wins over the status: ElevenLabs answers an exhausted quota
// with a 401, the same status as a bad key.
export function errorFromReply(
	status: number,
	text: string,
	context: 'voice' | 'account'
): SpeechProviderError {
	const { code, message } = parseErrorBody(text);
	let kind: SpeechErrorKind | undefined = code ? CODE_KINDS[code] : undefined;
	if (!kind) {
		if (status === 401 || status === 403) kind = 'auth';
		else if (status === 402) kind = 'quota';
		else if (status === 404 && context === 'voice') kind = 'voice-not-found';
		else if (status === 429) kind = 'rate-limit';
		else if (status >= 500) kind = 'unavailable';
		else kind = 'rejected';
	}
	return new SpeechProviderError(kind, { status, detail: message });
}

async function failIfNotOk(
	res: HttpResponse,
	context: 'voice' | 'account',
	signal?: AbortSignal
): Promise<void> {
	if (res.status >= 200 && res.status < 300) return;
	let text = '';
	try {
		text = await readErrorBody(res);
	} catch {
		if (signal?.aborted) throw abortReason(signal);
		// Otherwise the status alone is enough to classify.
	}
	throw errorFromReply(res.status, text, context);
}

async function readJson<T>(res: HttpResponse, signal?: AbortSignal): Promise<T> {
	try {
		return JSON.parse(await res.text()) as T;
	} catch (cause) {
		if (signal?.aborted) throw abortReason(signal);
		throw new SpeechProviderError('bad-reply', { status: res.status, cause });
	}
}

function lastIds(ids: string[] | undefined): string[] | undefined {
	const kept = ids?.filter((id) => id.length > 0).slice(-MAX_CONTINUITY_IDS);
	return kept?.length ? kept : undefined;
}

function firstIds(ids: string[] | undefined): string[] | undefined {
	const kept = ids?.filter((id) => id.length > 0).slice(0, MAX_CONTINUITY_IDS);
	return kept?.length ? kept : undefined;
}

// Content type by output format prefix, for when the reply does not say.
export function contentTypeFor(format: string): string {
	if (format.startsWith('mp3')) return 'audio/mpeg';
	if (format.startsWith('opus')) return 'audio/ogg';
	if (format.startsWith('wav')) return 'audio/wav';
	if (format.startsWith('ulaw')) return 'audio/basic';
	return 'application/octet-stream';
}

// A 2xx that is plainly not audio: a JSON error body or a proxy's web page.
function looksLikeAudio(contentType: string | undefined): boolean {
	if (!contentType) return true;
	return !/json|html|^text\//i.test(contentType);
}

function countCharacters(text: string): number {
	return Array.from(text).length;
}

type VoiceWire = {
	voice_id?: unknown;
	name?: unknown;
	category?: unknown;
	description?: unknown;
	preview_url?: unknown;
	labels?: unknown;
};

function toVoice(raw: VoiceWire): SpeechVoice | null {
	if (typeof raw.voice_id !== 'string' || !raw.voice_id) return null;
	const voice: SpeechVoice = {
		id: raw.voice_id,
		name: typeof raw.name === 'string' && raw.name ? raw.name : raw.voice_id
	};
	if (typeof raw.category === 'string') voice.category = raw.category;
	if (typeof raw.description === 'string' && raw.description) voice.description = raw.description;
	if (typeof raw.preview_url === 'string' && raw.preview_url) voice.previewUrl = raw.preview_url;
	if (raw.labels && typeof raw.labels === 'object') {
		const labels = Object.fromEntries(
			Object.entries(raw.labels as Record<string, unknown>).filter(
				(entry): entry is [string, string] => typeof entry[1] === 'string'
			)
		);
		if (Object.keys(labels).length) voice.labels = labels;
	}
	return voice;
}

export const elevenLabsProvider: SpeechProvider = {
	// /v2/voices rather than /v1/voices: v1 stops answering once a workspace has
	// more than 500 voices. Both include the account's cloned voices.
	async listVoices(conn, http, signal) {
		const voices: SpeechVoice[] = [];
		let pageToken: string | undefined;
		for (let page = 0; page < MAX_VOICE_PAGES; page++) {
			const query = new URLSearchParams({ page_size: String(VOICES_PAGE_SIZE) });
			if (pageToken) query.set('next_page_token', pageToken);
			const res = await sendRequest(http, `${base(conn.endpoint)}/v2/voices?${query}`, {
				method: 'GET',
				headers: headers(conn),
				signal
			});
			await failIfNotOk(res, 'account', signal);
			const body = await readJson<{
				voices?: unknown;
				has_more?: unknown;
				next_page_token?: unknown;
			}>(res, signal);
			if (!Array.isArray(body.voices)) throw new SpeechProviderError('bad-reply');
			for (const raw of body.voices as VoiceWire[]) {
				const voice = toVoice(raw);
				if (voice) voices.push(voice);
			}
			if (body.has_more !== true || typeof body.next_page_token !== 'string') break;
			pageToken = body.next_page_token;
		}
		return voices;
	},

	async synthesize(req: SynthesisRequest, conn, http, signal): Promise<Synthesis> {
		const model = req.options?.model || ELEVENLABS_DEFAULT_MODEL;
		const format = req.options?.format || ELEVENLABS_DEFAULT_FORMAT;
		// Request stitching is not listed for Eleven v3, so its ids are not sent
		// there rather than risk a refused request.
		const stitch = !NO_STITCHING_MODELS.has(model);
		const previous = stitch ? lastIds(req.continuity?.previousRequestIds) : undefined;
		const next = stitch ? firstIds(req.continuity?.nextRequestIds) : undefined;
		const body = JSON.stringify({
			text: req.text,
			model_id: model,
			...(req.options?.voiceSettings ? { voice_settings: req.options.voiceSettings } : {}),
			...(previous ? { previous_request_ids: previous } : {}),
			...(next ? { next_request_ids: next } : {})
		});
		const url =
			`${base(conn.endpoint)}/v1/text-to-speech/${encodeURIComponent(req.voice)}/stream?` +
			new URLSearchParams({ output_format: format });
		const res = await sendRequest(http, url, {
			method: 'POST',
			headers: headers(conn, { 'content-type': 'application/json', accept: 'audio/*' }),
			body,
			signal
		});
		await failIfNotOk(res, 'voice', signal);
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
		const costHeader = res.headers['character-cost'];
		const reported = costHeader ? Number(costHeader) : NaN;
		const charactersReported = Number.isInteger(reported) && reported >= 0;
		return {
			audio: audioStream(res.body, signal),
			contentType: replyType || contentTypeFor(format),
			model,
			format,
			requestId: res.headers['request-id'] || res.headers['x-request-id'] || null,
			charactersBilled: charactersReported ? reported : countCharacters(req.text),
			charactersReported
		};
	},

	async remainingCredits(conn, http, signal): Promise<SpeechCredits> {
		const res = await sendRequest(http, `${base(conn.endpoint)}/v1/user/subscription`, {
			method: 'GET',
			headers: headers(conn),
			signal
		});
		await failIfNotOk(res, 'account', signal);
		const body = await readJson<{
			character_count?: unknown;
			character_limit?: unknown;
			next_character_count_reset_unix?: unknown;
		}>(res, signal);
		// Checked as numbers, not coerced: Number(null) is 0, which would read a
		// missing limit as no credits left.
		const used = body.character_count;
		const limit = body.character_limit;
		if (
			typeof used !== 'number' ||
			typeof limit !== 'number' ||
			!Number.isFinite(used) ||
			!Number.isFinite(limit)
		) {
			throw new SpeechProviderError('bad-reply', { status: res.status });
		}
		const reset = body.next_character_count_reset_unix;
		return {
			used,
			limit,
			remaining: Math.max(0, limit - used),
			resetsAt:
				typeof reset === 'number' && Number.isFinite(reset) && reset > 0
					? new Date(reset * 1000)
					: null
		};
	}
};
