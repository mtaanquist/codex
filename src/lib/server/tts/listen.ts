import type { Database } from '../auth.ts';
import { ownedScene } from '../scene-access.ts';
import { originOf } from '../llm/config.ts';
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
import { sceneChunks, serverChunkHash, voiceKey } from './chunk-hash.ts';
import { speechCharacterLimit, speechContentType, speechProviderFor } from './index.ts';
import { resolveVoiceSettings, voiceView, VoiceKeyError } from './settings.ts';
import { speechPreset } from './presets.ts';
import { layerVoice, scopeVoices, voiceNotice, type VoiceScope } from './scope-voice.ts';
import {
	SPEECH_NOT_SAVED_HEADER,
	SPEECH_REQUEST_ID_HEADER,
	type PlayerVoice
} from '../../speech-server.ts';
import { releaseSpeech, reserveSpeech, settleSpeech } from './usage.ts';
import { SpeechProviderError, type HttpRequest } from './types.ts';
import {
	audioSaving,
	openSavedChunk,
	speechAudioStore,
	streamAndSave,
	type SpeechAudioStore
} from './saved-audio.ts';

// Listening to one chunk of a saved scene in the writer's service voice. The
// text comes from the stored scene, never from the browser, so the endpoint
// cannot be used to read out anything else on the writer's credits. The
// browser names the chunk by index and the hash it expects; a saved text that
// differs (unsaved edits, or a change since Play) is refused with 409 so the
// player can say so. The audio streams straight through and, with an asset
// bucket set up, is saved once it has arrived whole; a saved chunk is played
// from the bucket with nothing sent to the service and nothing spent (see
// saved-audio.ts).

// A speech service answers within seconds; one silent for this long is stuck.
// Far shorter than the egress default, which allows for slow local models.
export const SPEECH_IDLE_TIMEOUT_MS = 30_000;
// A server on the writer's own network may make speech slower than it plays
// on a CPU, and many send nothing until the whole paragraph is made.
export const LOCAL_SPEECH_IDLE_TIMEOUT_MS = 5 * 60_000;

export async function speechIdleTimeoutMs(endpoint: string): Promise<number> {
	return (await endpointIsPrivate(endpoint))
		? LOCAL_SPEECH_IDLE_TIMEOUT_MS
		: SPEECH_IDLE_TIMEOUT_MS;
}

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
// voice (the default is the device voice, or the service is not set up enough
// to use: no base URL, or no key for a service that needs one). The voice
// chosen for the story or universe counts (see scope-voice.ts).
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
	const usable = !!view.provider && view.connected;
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
			provider: view.provider,
			server: originOf(view.endpoint),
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

function audioResponse(
	body: ReadableStream<Uint8Array>,
	contentType: string,
	requestId: string | null,
	extra: Record<string, string> = {}
): Response {
	const headers: Record<string, string> = {
		...extra,
		'content-type': contentType,
		'cache-control': 'no-store'
	};
	if (requestId) headers[SPEECH_REQUEST_ID_HEADER] = requestId;
	return new Response(body, { headers });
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
	// audio: where saved audio lives; looked up when not given, null for none.
	deps: { http?: HttpRequest; audio?: SpeechAudioStore | null } = {}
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

	const sceneVoice = {
		provider,
		server: originOf(connection.endpoint),
		voiceId: voice.id,
		model,
		format
	};
	const chunk = sceneChunks(scene.bodyMd, sceneVoice)[index];
	if (!chunk || serverChunkHash(chunk.text, sceneVoice) !== req.hash) {
		return refuse(409, 'changed', CHANGED_MESSAGE);
	}

	let audio = deps.audio === undefined ? await speechAudioStore(db) : deps.audio;
	if (audio) {
		const { saved, mayStore } = await openSavedChunk(db, audio, scene.id, req.hash);
		if (saved) return audioResponse(saved.body, saved.contentType, saved.requestId);
		if (!mayStore) audio = null;
	}
	const saving = audio ? await audioSaving(db, req.userId) : 'off';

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

	let policy: EgressPolicy | undefined;
	try {
		policy = await egressPolicy(db);
		const http =
			deps.http ?? egressHttpRequest(policy, await speechIdleTimeoutMs(connection.endpoint));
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
		// Only an audio type goes to the browser: a server of the writer's own
		// could label its reply anything.
		const contentType = /^audio\/[\w.+-]+/i.test(synthesis.contentType)
			? synthesis.contentType
			: speechContentType(provider, synthesis.format);
		const requestId =
			synthesis.requestId && REQUEST_ID.test(synthesis.requestId) ? synthesis.requestId : null;
		// Errors partway make the stream error, so the browser sees a cut-off
		// reply, never a short file passed off as whole, and nothing is saved.
		const body =
			audio && saving === 'save'
				? streamAndSave(db, audio, synthesis.audio, {
						userId: req.userId,
						sceneId: scene.id,
						hash: req.hash,
						voiceKey: voiceKey(sceneVoice),
						contentType,
						requestId,
						characters: synthesis.charactersBilled
					})
				: synthesis.audio;
		// The player says why when the writer's saved audio is full.
		const extra: Record<string, string> =
			saving === 'full' ? { [SPEECH_NOT_SAVED_HEADER]: 'limit' } : {};
		return audioResponse(body, contentType, requestId, extra);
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
			return refuse(
				502,
				'egress',
				policy ? egressAdvice(err, policy, connection.endpoint) : err.message
			);
		}
		logEvent('error', 'speech.synthesize', {
			error: err instanceof Error ? err.message : String(err)
		});
		return refuse(502, 'unreachable', 'Could not reach the voice service. Try again.');
	}
}
