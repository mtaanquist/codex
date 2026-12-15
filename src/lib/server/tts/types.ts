// Provider-neutral shapes for server-side speech (text-to-speech). Each adapter
// (ElevenLabs, and the OpenAI-compatible /v1/audio/speech protocol) implements
// SpeechProvider. Browser speech is a client backend and not part of
// this interface.
//
// Like the Assistant adapters, every call takes the transport as an argument:
// the caller hands in the egress-guarded one (see ../llm/egress), tests hand in
// one pointed at a fake server, so no adapter can reach the network around the
// SSRF guard.

import type { HttpRequest } from '../llm/providers/types.ts';

export type { HttpRequest };

// Where to reach the service and how to authenticate. The key is decrypted by
// the caller and never leaves the server.
export type SpeechConnection = {
	endpoint: string;
	apiKey: string;
};

export type SpeechVoice = {
	id: string;
	name: string;
	// The service's own grouping, e.g. 'premade' or 'cloned' on ElevenLabs.
	category?: string;
	description?: string;
	previewUrl?: string;
	labels?: Record<string, string>;
};

export type SynthesisOptions = {
	// The adapter's default applies when unset.
	model?: string;
	// Audio format in the service's own spelling (ElevenLabs: mp3_44100_64).
	format?: string;
	// Per-request voice tuning, passed through as the service expects it.
	voiceSettings?: Record<string, unknown>;
};

// Request ids of the neighbouring pieces of a text that was split, so the
// service can keep the voice continuous across them. Adapters that do not
// support it ignore it.
export type SynthesisContinuity = {
	previousRequestIds?: string[];
	nextRequestIds?: string[];
};

export type SynthesisRequest = {
	text: string;
	voice: string;
	options?: SynthesisOptions;
	continuity?: SynthesisContinuity;
};

export type Synthesis = {
	// The audio bytes as they arrive. Errors partway through (the service
	// dropped the connection) make the stream error with a SpeechProviderError
	// of kind 'interrupted'; it never just ends short. Aborting the signal
	// errors it with the abort reason instead. Cancelling it closes the
	// upstream request.
	audio: ReadableStream<Uint8Array>;
	contentType: string;
	// The model and format actually requested, defaults applied, for the cache key.
	model: string;
	format: string;
	// The service's id for this request, for continuity on the next piece.
	requestId: string | null;
	// Characters the service billed. When it did not report a count this is the
	// length of the text sent, and charactersReported is false.
	charactersBilled: number;
	charactersReported: boolean;
};

// What is left on the account for the current billing period.
export type SpeechCredits = {
	used: number;
	limit: number;
	remaining: number;
	resetsAt: Date | null;
};

// What Test connection found on a service that is checked by trying it
// rather than by listing an account's voices.
export type SpeechProbe = {
	// null when the service has no way to list its voices.
	voices: SpeechVoice[] | null;
	// The voice the sample was read with.
	sampleVoice: string;
	// Whether the sample arrived while it was being made (true) or as one
	// whole file (false); null when no sample came back.
	streams: boolean | null;
	// The formats tried, in order, and whether each was accepted. Each one
	// accepted was a sample the service read (and may have billed).
	formats: { format: string; accepted: boolean }[];
	// Why the sample failed, when it did for a reason other than the format.
	failure?: SpeechProviderError;
};

export type ProbeRequest = {
	voice?: string;
	model?: string;
	format?: string;
	// False lists the voices only, without reading a sample.
	sample?: boolean;
	// Called as each sample request goes out, so a caller can count what the
	// service may bill even when the probe then throws (a stop, a timeout).
	onSent?: () => void;
};

export interface SpeechProvider {
	// Throws SpeechProviderError on a non-2xx reply or an unreachable service.
	listVoices(
		conn: SpeechConnection,
		http: HttpRequest,
		signal?: AbortSignal
	): Promise<SpeechVoice[]>;
	// Resolves once the service has started answering with audio. Throws
	// SpeechProviderError on a non-2xx or non-audio reply.
	synthesize(
		req: SynthesisRequest,
		conn: SpeechConnection,
		http: HttpRequest,
		signal?: AbortSignal
	): Promise<Synthesis>;
	// Only for services that are checked by reading a short sample. Throws
	// SpeechProviderError when the key is refused or the service cannot be
	// reached.
	probe?(
		req: ProbeRequest,
		conn: SpeechConnection,
		http: HttpRequest,
		signal?: AbortSignal
	): Promise<SpeechProbe>;
	// Only for services that report a balance.
	remainingCredits?(
		conn: SpeechConnection,
		http: HttpRequest,
		signal?: AbortSignal
	): Promise<SpeechCredits>;
}

export type SpeechErrorKind =
	| 'auth'
	| 'quota'
	| 'rate-limit'
	| 'unavailable'
	| 'unreachable'
	| 'voice-not-found'
	| 'too-long'
	| 'rejected'
	| 'bad-reply'
	| 'interrupted';

// Plain-words messages for the writer, one per kind. 'rejected' adds the
// service's own message after it.
const MESSAGES: Record<SpeechErrorKind, string> = {
	auth: 'The voice service did not accept your API key. Check the key of your voice connection under Connections.',
	quota: 'Your voice service account does not have enough credits left for this.',
	'rate-limit': 'The voice service is busy right now. Wait a moment and try again.',
	unavailable: 'The voice service is having trouble right now. Try again later.',
	unreachable:
		'This Codex server could not reach the voice service. Check the base URL of your voice connection under Connections, or try again later.',
	'voice-not-found':
		'The voice service could not find the chosen voice. Pick another voice in your Voice settings.',
	'too-long': 'The text is too long for one request to this voice model.',
	rejected: 'The voice service refused the request.',
	'bad-reply': 'The voice service sent back an answer that could not be read.',
	interrupted: 'The voice service stopped partway through the audio. Try again.'
};

// Also the message for an unexpected failure while talking to the service.
export const UNREACHABLE_MESSAGE = MESSAGES.unreachable;

const RETRYABLE: ReadonlySet<SpeechErrorKind> = new Set([
	'rate-limit',
	'unavailable',
	'unreachable',
	'interrupted'
]);

export class SpeechProviderError extends Error {
	readonly kind: SpeechErrorKind;
	// The HTTP status, when the error came from a reply.
	readonly status?: number;
	// The service's own message, for logs and for 'rejected'.
	readonly detail?: string;

	constructor(
		kind: SpeechErrorKind,
		opts: { status?: number; detail?: string; cause?: unknown } = {}
	) {
		const base = MESSAGES[kind];
		super(kind === 'rejected' && opts.detail ? `${base} ${opts.detail}` : base, {
			cause: opts.cause
		});
		this.name = 'SpeechProviderError';
		this.kind = kind;
		this.status = opts.status;
		this.detail = opts.detail;
	}

	// Whether the same request might succeed if sent again later.
	get retryable(): boolean {
		return RETRYABLE.has(this.kind);
	}
}
