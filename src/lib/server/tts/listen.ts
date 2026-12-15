import type { Database } from '../auth.ts';
import { ownedScene } from '../scene-access.ts';
import {
	sceneChunks,
	serverChunkHash,
	speechServer,
	voiceKey,
	type SceneVoice
} from './chunk-hash.ts';
import { speechCharacterLimit } from './index.ts';
import { ProfileKeyError } from '../connection-profiles.ts';
import { accountVoice, resolveVoiceIdentity, resolveVoiceSettings, voiceView } from './settings.ts';
import { speechPreset } from './presets.ts';
import { layerVoice, scopeVoices, voiceNotice, type VoiceScope } from './scope-voice.ts';
import {
	SPEECH_NOT_SAVED_HEADER,
	SPEECH_REQUEST_ID_HEADER,
	type PlayerVoice
} from '../../speech-server.ts';
import { REQUEST_ID, speakChunk, speechIdleTimeoutMs } from './speak.ts';
import type { HttpRequest } from './types.ts';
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

export { speechIdleTimeoutMs } from './speak.ts';

export const MAX_PREVIOUS_IDS = 3;
const CHUNK_HASH = /^[0-9a-f]{64}$/;

// The previous request ids, comma separated, or null when any is malformed.
export function parsePreviousIds(raw: string | null): string[] | null {
	if (!raw) return [];
	const ids = raw.split(',');
	if (ids.length > MAX_PREVIOUS_IDS || !ids.every((id) => REQUEST_ID.test(id))) return null;
	return ids;
}

// The voice the player reads with: the service voice, or null for a device
// voice (the default is the device voice, or the service has no base URL).
// A service that needs a key and has none is still offered, since audio saved
// before plays without it; a paragraph not saved is then refused (see
// KEY_MISSING_MESSAGE). The voice chosen for the story or universe counts
// (see scope-voice.ts).
export async function playerVoiceFor(
	db: Database,
	userId: string,
	scope: VoiceScope
): Promise<PlayerVoice> {
	const [view, chosen] = await Promise.all([voiceView(db, userId), scopeVoices(db, userId, scope)]);
	const layered = layerVoice(accountVoice(view), chosen.universe, chosen.story);
	const usable = !!view.provider && !!view.endpoint;
	const notice =
		usable && !view.connected && layered.voice.kind === 'provider'
			? KEY_MISSING_NOTICE
			: voiceNotice(layered, usable);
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
			server: speechServer(view.endpoint),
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
export const KEY_MISSING_NOTICE =
	'Your voice service has no API key saved, so only paragraphs read before can play in its voice. Enter the key for your voice connection under Connections, or choose a device voice here.';
export const KEY_MISSING_MESSAGE =
	'This paragraph has not been read before, and your voice service has no API key saved. Enter the key for your voice connection under Connections, or choose a device voice here.';
export const NO_SERVICE_MESSAGE =
	'Pick a voice service and a voice in your Voice settings, or choose a device voice here.';
export const NO_PRICE_MESSAGE =
	'You have a monthly spend cap but no price per 1,000 characters, so the cost of this paragraph is unknown. Enter the price of the model on your voice connection under Connections (0 for a free server), or empty the cap, or choose a device voice here.';

function refuse(status: number, kind: string, message: string): Response {
	return Response.json({ kind, message }, { status, headers: { 'cache-control': 'no-store' } });
}

function capMessage(spentUsd: number, capUsd: number, overCap: boolean): string {
	if (capUsd === 0) {
		return 'Your monthly spend cap is $0, so nothing new can be read in your service voice. Raise the cap in your Voice settings, or choose a device voice here.';
	}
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

export async function listenToChunk(
	db: Database,
	req: ListenRequest,
	// audio: where saved audio lives; looked up when not given, null for none.
	// idleMs: how long a reply read in the background may go silent.
	deps: { http?: HttpRequest; audio?: SpeechAudioStore | null; idleMs?: number } = {}
): Promise<Response> {
	const index = /^\d{1,6}$/.test(req.chunk) ? Number(req.chunk) : NaN;
	const previousIds = parsePreviousIds(req.previous);
	if (!Number.isInteger(index) || !req.hash || !CHUNK_HASH.test(req.hash) || !previousIds) {
		return refuse(400, 'bad-request', 'That request could not be read.');
	}

	const scene = await ownedScene(db, req.userId, req.sceneId);
	if (!scene) return refuse(404, 'not-found', 'Scene not found.');

	// The scene's story and universe may choose their own voice. Saved audio
	// plays without the key, so it is read only when the service is needed.
	const identity = await resolveVoiceIdentity(db, req.userId, { storyId: scene.storyId });
	const { provider, voice, model, format } = identity;
	// The scene's story or universe now reads with a device voice: a 409 makes
	// the player read the voice again and move over to it.
	if (provider && identity.endpoint && voice.kind === 'device') {
		return refuse(409, 'voice-changed', VOICE_CHANGED_MESSAGE);
	}
	if (!provider || !identity.endpoint || voice.kind !== 'provider') {
		return refuse(400, 'no-service', NO_SERVICE_MESSAGE);
	}

	const sceneVoice: SceneVoice = {
		provider,
		server: speechServer(identity.endpoint),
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

	// Not saved: the service reads it, with the key.
	let settings;
	try {
		settings = await resolveVoiceSettings(db, req.userId, { storyId: scene.storyId });
	} catch (err) {
		if (err instanceof ProfileKeyError) return refuse(400, 'key', err.message);
		throw err;
	}
	const { connection } = settings;
	if (!connection) return refuse(400, 'no-service', KEY_MISSING_MESSAGE);
	// Changed in the moment between the two reads: the player reads it again.
	if (
		settings.profileId !== identity.profileId ||
		settings.provider !== provider ||
		settings.voice.kind !== 'provider' ||
		voiceKey({
			provider,
			server: speechServer(connection.endpoint),
			voiceId: settings.voice.id,
			model: settings.model,
			format: settings.format
		}) !== voiceKey(sceneVoice)
	) {
		return refuse(409, 'voice-changed', VOICE_CHANGED_MESSAGE);
	}
	const saving = audio ? await audioSaving(db, req.userId) : 'off';
	const keep = !!audio && saving === 'save';

	// A reply that will be saved is read to the end even when the listener goes
	// away once the service has started answering (see keepWhole), so for it
	// the listener's stop closes the connection only while no reply has
	// arrived. A reply passed straight through keeps it: cancelling the body
	// cannot close the connection while a read is waiting for the service.
	const upstream = new AbortController();
	const stop = () => upstream.abort(req.signal?.reason);
	const detach = () => req.signal?.removeEventListener('abort', stop);
	if (req.signal?.aborted) stop();
	else req.signal?.addEventListener('abort', stop, { once: true });

	const result = await speakChunk(
		db,
		{
			userId: req.userId,
			sceneId: scene.id,
			profileId: settings.profileId,
			provider,
			connection,
			voiceId: voice.id,
			model,
			format,
			pricePer1kCharsUsd: settings.pricePer1kCharsUsd,
			spendCapUsd: settings.spendCapUsd,
			text: chunk.text,
			previousIds,
			timeZone: req.timeZone,
			signal: upstream.signal,
			// Detached before the usage is settled: a stop during it must not
			// cut off a reply that is already paid for.
			onAnswered: keep ? detach : undefined
		},
		{ http: deps.http }
	);
	if (keep || !result.ok) detach();
	if (!result.ok) {
		if (result.kind === 'cap') {
			return refuse(402, 'cap', capMessage(result.spentUsd, result.capUsd, result.overCap));
		}
		if (result.kind === 'no-price') return refuse(402, 'no-price', NO_PRICE_MESSAGE);
		if (result.kind === 'cancelled') return refuse(499, 'cancelled', 'Cancelled.');
		return refuse(502, result.kind, result.message);
	}
	const { spoken } = result;
	// Errors partway make the stream error, so the browser sees a cut-off
	// reply, never a short file passed off as whole, and nothing is saved.
	const body =
		audio && keep
			? streamAndSave(
					db,
					audio,
					spoken.audio,
					{
						userId: req.userId,
						sceneId: scene.id,
						hash: req.hash,
						voiceKey: voiceKey(sceneVoice),
						contentType: spoken.contentType,
						requestId: spoken.requestId,
						characters: spoken.charactersBilled
					},
					{
						idleMs: deps.idleMs ?? (await speechIdleTimeoutMs(connection.endpoint)),
						stopUpstream: () => upstream.abort()
					}
				)
			: spoken.audio;
	// The player says why when the writer's saved audio is full.
	const extra: Record<string, string> =
		saving === 'full' ? { [SPEECH_NOT_SAVED_HEADER]: 'limit' } : {};
	return audioResponse(body, spoken.contentType, spoken.requestId, extra);
}
