import type { Database } from '../auth.ts';
import { ownedScene } from '../scene-access.ts';
import {
	EgressDeniedError,
	EgressTimeoutError,
	egressHttpRequest,
	egressPolicy
} from '../llm/egress.ts';
import { contentTypeFor } from './elevenlabs.ts';
import { logEvent } from '../log.ts';
import { speechChunkHash, speechChunks } from '../../speech-text.ts';
import { speechCharacterLimit, speechProviderFor } from './index.ts';
import { resolveVoiceSettings, voiceView, VoiceKeyError } from './settings.ts';
import { speechPreset } from './presets.ts';
import { layerVoice, scopeVoices, voiceNotice, type VoiceScope } from './scope-voice.ts';
import { SPEECH_REQUEST_ID_HEADER, type PlayerVoice } from '../../speech-server.ts';
import { releaseSpeech, reserveSpeech, settleSpeech } from './usage.ts';
import { SpeechProviderError, type HttpRequest } from './types.ts';

// Listening to one chunk of a saved scene in the writer's service voice. The
// text comes from the stored scene, never from the browser, so the endpoint
// cannot be used to read out anything else on the writer's credits. The
// browser names the chunk by index and the hash it expects; a saved text that
// differs (unsaved edits, or a change since Play) is refused with 409 so the
// player can say so. Nothing is saved: the audio streams straight through.

// A speech service answers within seconds; one silent for this long is stuck.
// Far shorter than the egress default, which allows for slow local models.
export const SPEECH_IDLE_TIMEOUT_MS = 30_000;

export const MAX_PREVIOUS_IDS = 3;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CHUNK_HASH = /^[0-9a-f]{64}$/;

// The previous request ids, comma separated, or null when any is malformed.
export function parsePreviousIds(raw: string | null): string[] | null {
	if (!raw) return [];
	const ids = raw.split(',');
	if (ids.length > MAX_PREVIOUS_IDS || !ids.every((id) => REQUEST_ID.test(id))) return null;
	return ids;
}

// The voice the player reads with: the service voice, or null for a device
// voice (the default is the device voice, or no key is saved, so the service
// cannot be used). The voice chosen for the story or universe counts (see
// scope-voice.ts).
export async function playerVoiceFor(
	db: Database,
	userId: string,
	scope: VoiceScope
): Promise<PlayerVoice> {
	const [view, chosen] = await Promise.all([voiceView(db, userId), scopeVoices(db, userId, scope)]);
	const layered = layerVoice(
		{
			provider: view.provider,
			endpoint: view.endpoint,
			voice: view.voice ? { kind: 'provider', ...view.voice } : { kind: 'device' }
		},
		chosen.universe,
		chosen.story
	);
	const usable = !!view.provider && view.hasKey;
	const notice = voiceNotice(layered, usable);
	if (layered.voice.kind === 'device' || !usable || !view.provider) {
		return {
			service: null,
			deviceVoiceName: layered.voice.kind === 'device' ? (layered.voice.name ?? null) : null,
			notice
		};
	}
	return {
		service: {
			service: speechPreset(view.provider).label,
			voiceId: layered.voice.id,
			voiceName: layered.voice.name,
			model: view.model,
			format: view.format,
			limit: speechCharacterLimit(view.provider, view.model)
		},
		deviceVoiceName: null,
		notice
	};
}

export type ListenRequest = {
	userId: string;
	sceneId: string;
	chunk: string;
	hash: string | null;
	previous: string | null;
	timeZone: string;
	signal?: AbortSignal;
};

export const CHANGED_MESSAGE =
	'This paragraph is not saved yet, or the scene changed after you pressed Play. Wait a moment for the scene to save, then press Play again.';
export const VOICE_CHANGED_MESSAGE =
	'The voice for this scene changed since you pressed Play. Press Play again.';
export const NO_SERVICE_MESSAGE =
	'Pick a voice service and a voice in your Voice settings, or choose a device voice here.';

function refuse(status: number, kind: string, message: string): Response {
	return Response.json({ kind, message }, { status, headers: { 'cache-control': 'no-store' } });
}

function capMessage(spentUsd: number, capUsd: number, overCap: boolean): string {
	if (overCap) {
		return `This paragraph alone would cost more than your monthly spend cap of $${capUsd.toFixed(2)}. Raise the cap in your Voice settings, or choose a device voice here.`;
	}
	return `Listening has reached your monthly spend cap: about $${spentUsd.toFixed(2)} of $${capUsd.toFixed(2)} used this month. Raise the cap in your Voice settings, or choose a device voice here.`;
}

function mayHaveBilled(err: unknown): boolean {
	if (!(err instanceof SpeechProviderError)) return false;
	return err.kind === 'bad-reply' || err.cause instanceof EgressTimeoutError;
}

function isAbort(err: unknown): boolean {
	return err instanceof Error && err.name === 'AbortError';
}

export async function listenToChunk(
	db: Database,
	req: ListenRequest,
	deps: { http?: HttpRequest } = {}
): Promise<Response> {
	const index = /^\d{1,6}$/.test(req.chunk) ? Number(req.chunk) : NaN;
	const previousIds = parsePreviousIds(req.previous);
	if (!Number.isInteger(index) || !req.hash || !CHUNK_HASH.test(req.hash) || !previousIds) {
		return refuse(400, 'bad-request', 'That request could not be read.');
	}

	const scene = await ownedScene(db, req.userId, req.sceneId);
	if (!scene) return refuse(404, 'not-found', 'Scene not found.');

	let settings;
	try {
		// The scene's story and universe may choose their own voice.
		settings = await resolveVoiceSettings(db, req.userId, { storyId: scene.storyId });
	} catch (err) {
		if (err instanceof VoiceKeyError) return refuse(400, 'key', err.message);
		throw err;
	}
	const { provider, connection, voice, model, format } = settings;
	// The scene's story or universe now reads with a device voice: a 409 makes
	// the player read the voice again and move over to it.
	if (provider && connection && voice.kind === 'device') {
		return refuse(409, 'voice-changed', VOICE_CHANGED_MESSAGE);
	}
	if (!provider || !connection || voice.kind !== 'provider') {
		return refuse(400, 'no-service', NO_SERVICE_MESSAGE);
	}

	const chunk = speechChunks(scene.bodyMd, speechCharacterLimit(provider, model))[index];
	if (!chunk || speechChunkHash(chunk.text, { voice: voice.id, model, format }) !== req.hash) {
		return refuse(409, 'changed', CHANGED_MESSAGE);
	}

	const reservation = await reserveSpeech(db, {
		userId: req.userId,
		sceneId: scene.id,
		provider,
		model,
		voiceId: voice.id,
		characters: Array.from(chunk.text).length,
		pricePer1kCharsUsd: settings.pricePer1kCharsUsd,
		spendCapUsd: settings.spendCapUsd,
		timeZone: req.timeZone
	});
	if (!reservation.ok) {
		return refuse(
			402,
			'cap',
			capMessage(reservation.spentUsd, reservation.capUsd, reservation.overCap)
		);
	}

	try {
		const http = deps.http ?? egressHttpRequest(await egressPolicy(db), SPEECH_IDLE_TIMEOUT_MS);
		const synthesis = await speechProviderFor(provider).synthesize(
			{
				text: chunk.text,
				voice: voice.id,
				options: { model, format },
				continuity: { previousRequestIds: previousIds }
			},
			connection,
			http,
			req.signal
		);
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
		const headers: Record<string, string> = {
			// Only an audio type goes to the browser: a server of the writer's own
			// could label its reply anything.
			'content-type': /^audio\/[\w.+-]+/i.test(synthesis.contentType)
				? synthesis.contentType
				: contentTypeFor(synthesis.format),
			'cache-control': 'no-store'
		};
		if (synthesis.requestId && REQUEST_ID.test(synthesis.requestId)) {
			headers[SPEECH_REQUEST_ID_HEADER] = synthesis.requestId;
		}
		// Errors partway make the stream error, so the browser sees a cut-off
		// reply, never a short file passed off as whole.
		return new Response(synthesis.audio, { headers });
	} catch (err) {
		// A stop before the service answered may still have been billed, so the
		// reservation stays. Every other failure was refused or never arrived.
		if (isAbort(err) || req.signal?.aborted) return refuse(499, 'cancelled', 'Cancelled.');
		// Kept as well when the service accepted the request but then went
		// silent or answered with something other than audio: it may still
		// have billed. Only a refusal or a request that never arrived is freed.
		if (!mayHaveBilled(err)) await releaseSpeech(db, reservation.id).catch(() => {});
		if (err instanceof SpeechProviderError) {
			logEvent('warn', 'speech.synthesize', {
				kind: err.kind,
				status: err.status,
				detail: err.detail
			});
			return refuse(502, err.kind, err.message);
		}
		if (err instanceof EgressDeniedError) {
			return refuse(502, 'egress', `The voice service could not be reached: ${err.message}`);
		}
		logEvent('error', 'speech.synthesize', {
			error: err instanceof Error ? err.message : String(err)
		});
		return refuse(502, 'unreachable', 'Could not reach the voice service. Try again.');
	}
}
