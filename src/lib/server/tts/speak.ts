import type { Database } from '../auth.ts';
import {
	EgressDeniedError,
	EgressTimeoutError,
	egressAdvice,
	egressHttpRequest,
	endpointIsPrivate,
	egressPolicy,
	type EgressPolicy
} from '../llm/egress.ts';
import { logEvent } from '../log.ts';
import { speechContentType, speechProviderFor, type SpeechProviderId } from './index.ts';
import { releaseSpeech, reserveSpeech, settleSpeech } from './usage.ts';
import {
	SpeechProviderError,
	type HttpRequest,
	type SpeechConnection,
	type SpeechErrorKind,
	UNREACHABLE_MESSAGE
} from './types.ts';

// One chunk of a scene read by the writer's speech service, with its cost
// held against the monthly spend cap first. Listening (listen.ts) and
// narrating ahead of time (narrate.ts) both go through here, so the
// reservation, the settling and the freeing of a request that was never
// billed cannot drift apart between them.

// A speech service answers within seconds; one silent for this long is stuck.
// Far shorter than the egress default, which allows for slow local models.
const SPEECH_IDLE_TIMEOUT_MS = 30_000;
// A server on the writer's own network may make speech slower than it plays
// on a CPU, and many send nothing until the whole paragraph is made.
const LOCAL_SPEECH_IDLE_TIMEOUT_MS = 5 * 60_000;

export async function speechIdleTimeoutMs(endpoint: string): Promise<number> {
	return (await endpointIsPrivate(endpoint))
		? LOCAL_SPEECH_IDLE_TIMEOUT_MS
		: SPEECH_IDLE_TIMEOUT_MS;
}

export const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/;

export type SpeakInput = {
	userId: string;
	sceneId: string;
	profileId: string | null;
	provider: SpeechProviderId;
	connection: SpeechConnection;
	voiceId: string;
	model: string;
	format: string;
	pricePer1kCharsUsd?: number;
	spendCapUsd?: number;
	text: string;
	// The service's ids for the chunks just before this one, oldest first.
	previousIds: string[];
	timeZone: string;
	signal?: AbortSignal;
	// Called once the service has started answering, before the usage is
	// settled: from then on the reply is paid for.
	onAnswered?: () => void;
};

type Spoken = {
	// Errors partway with a SpeechProviderError, never just ends short.
	audio: ReadableStream<Uint8Array>;
	contentType: string;
	requestId: string | null;
	charactersBilled: number;
};

export type SpeakResult =
	| { ok: true; spoken: Spoken }
	// The cap would be passed. overCap: this chunk alone costs more than it.
	| { ok: false; kind: 'cap'; spentUsd: number; capUsd: number; overCap: boolean }
	// A spend cap is set but no price, so nothing is sent (see reserveSpeech).
	| { ok: false; kind: 'no-price' }
	// The writer (or the job) stopped it before the service answered.
	| { ok: false; kind: 'cancelled' }
	| {
			ok: false;
			kind: SpeechErrorKind | 'egress' | 'unreachable';
			// In plain words, for the writer.
			message: string;
			// Whether the same request might work if sent again later.
			retryable: boolean;
	  };

// The service accepted the request but then went silent or answered with
// something other than audio: it may still have billed.
function mayHaveBilled(err: unknown): boolean {
	if (!(err instanceof SpeechProviderError)) return false;
	return err.kind === 'bad-reply' || err.cause instanceof EgressTimeoutError;
}

function isAbort(err: unknown): boolean {
	return err instanceof Error && err.name === 'AbortError';
}

// Stopped before anything was sent: nothing can have been billed.
async function cancelled(db: Database, reservationId: string): Promise<SpeakResult> {
	await releaseSpeech(db, reservationId).catch(() => {});
	return { ok: false, kind: 'cancelled' };
}

export async function speakChunk(
	db: Database,
	input: SpeakInput,
	deps: { http?: HttpRequest } = {}
): Promise<SpeakResult> {
	const reservation = await reserveSpeech(db, {
		userId: input.userId,
		sceneId: input.sceneId,
		profileId: input.profileId,
		provider: input.provider,
		model: input.model,
		voiceId: input.voiceId,
		characters: Array.from(input.text).length,
		pricePer1kCharsUsd: input.pricePer1kCharsUsd,
		spendCapUsd: input.spendCapUsd,
		timeZone: input.timeZone
	});
	if (!reservation.ok) {
		if (reservation.reason === 'no-price') return { ok: false, kind: 'no-price' };
		const { spentUsd, capUsd, overCap } = reservation;
		return { ok: false, kind: 'cap', spentUsd, capUsd, overCap };
	}

	let policy: EgressPolicy | undefined;
	// Whether the request may have gone to the service.
	let sent = false;
	try {
		policy = await egressPolicy(db);
		// Audio is passed on as it arrives, however long; what is kept of it has
		// its own limit (MAX_SAVED_CHUNK_BYTES).
		const http =
			deps.http ??
			egressHttpRequest(policy, await speechIdleTimeoutMs(input.connection.endpoint), Infinity);
		if (input.signal?.aborted) return await cancelled(db, reservation.id);
		sent = true;
		const synthesis = await speechProviderFor(input.provider).synthesize(
			{
				text: input.text,
				voice: input.voiceId,
				options: { model: input.model, format: input.format },
				continuity: { previousRequestIds: input.previousIds }
			},
			input.connection,
			http,
			input.signal
		);
		input.onAnswered?.();
		try {
			await settleSpeech(db, reservation.id, {
				characters: synthesis.charactersBilled,
				reported: synthesis.charactersReported,
				requestId: synthesis.requestId
			});
		} catch (err) {
			// The reservation stays as it was; the audio still plays.
			logEvent('warn', 'speech.usage', {
				error: err instanceof Error ? err.message : 'update failed'
			});
		}
		return {
			ok: true,
			spoken: {
				audio: synthesis.audio,
				// Only an audio type goes on: a server of the writer's own could
				// label its reply anything.
				contentType: /^audio\/[\w.+-]+/i.test(synthesis.contentType)
					? synthesis.contentType
					: speechContentType(input.provider, synthesis.format),
				requestId:
					synthesis.requestId && REQUEST_ID.test(synthesis.requestId) ? synthesis.requestId : null,
				charactersBilled: synthesis.charactersBilled
			}
		};
	} catch (err) {
		// A stop after the request went out may still have been billed, so the
		// reservation stays. Every other failure was refused or never arrived.
		if (isAbort(err) || input.signal?.aborted) {
			if (!sent) return await cancelled(db, reservation.id);
			return { ok: false, kind: 'cancelled' };
		}
		// Kept as well when the service may have billed. Only a refusal or a
		// request that never arrived is freed.
		if (!mayHaveBilled(err)) await releaseSpeech(db, reservation.id).catch(() => {});
		if (err instanceof SpeechProviderError) {
			logEvent('warn', 'speech.synthesize', {
				kind: err.kind,
				status: err.status,
				detail: err.detail
			});
			return { ok: false, kind: err.kind, message: err.message, retryable: err.retryable };
		}
		if (err instanceof EgressDeniedError) {
			return {
				ok: false,
				kind: 'egress',
				message: policy ? egressAdvice(err, policy, input.connection.endpoint) : err.message,
				retryable: false
			};
		}
		logEvent('error', 'speech.synthesize', {
			error: err instanceof Error ? err.message : String(err)
		});
		return {
			ok: false,
			kind: 'unreachable',
			message: UNREACHABLE_MESSAGE,
			retryable: true
		};
	}
}
