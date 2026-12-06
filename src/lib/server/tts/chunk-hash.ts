import { speechChunkHash, speechChunks } from '../../speech-text.ts';
import { speechCharacterLimit, type SpeechProviderId } from './index.ts';

// The one place the server turns a chunk of text and a voice into the hash
// listening checks and saved audio is filed under. Listening and the unused
// audio sweep both go through it, so they cannot disagree on what goes into
// the hash; when it gains a field (a provider or an endpoint, say), add it to
// SceneVoice and here, and both follow.

export type SceneVoice = {
	provider: SpeechProviderId;
	// The service's base URL (see speechServer), so the same voice name on two
	// servers is not taken for one voice.
	server: string;
	voiceId: string;
	model: string;
	format: string;
};

// The base URL as it goes into the hash: the whole of it, not only the origin,
// since two voice servers can share a domain under different paths. Case in
// the scheme and host and slashes at the end do not make another server.
export function speechServer(endpoint: string): string {
	const trimmed = endpoint.trim().replace(/\/+$/, '');
	try {
		const url = new URL(trimmed);
		return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
	} catch {
		return trimmed;
	}
}

export function serverChunkHash(text: string, voice: SceneVoice): string {
	return speechChunkHash(text, {
		provider: voice.provider,
		server: voice.server,
		voice: voice.voiceId,
		model: voice.model,
		format: voice.format
	});
}

// The scene body's chunks in this voice, as listening cuts them.
export function sceneChunks(bodyMd: string, voice: SceneVoice) {
	return speechChunks(bodyMd, speechCharacterLimit(voice.provider, voice.model));
}

// The voice alone, as the hash of an empty text: equal for every chunk read in
// the same voice, and different whenever anything the hash covers besides the
// text changes.
export function voiceKey(voice: SceneVoice): string {
	return serverChunkHash('', voice);
}

export function sceneChunkHashes(bodyMd: string, voice: SceneVoice): string[] {
	return sceneChunks(bodyMd, voice).map((chunk) => serverChunkHash(chunk.text, voice));
}
