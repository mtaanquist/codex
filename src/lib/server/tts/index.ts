import { contentTypeFor, elevenLabsCharacterLimit, elevenLabsProvider } from './elevenlabs.ts';
import {
	OPENAI_SPEECH_CHARACTER_LIMIT,
	OPENAI_SPEECH_CONTENT_TYPES,
	openAiSpeechProvider
} from './openai-speech.ts';
import type { SpeechProvider } from './types.ts';

// The one place a speech provider id becomes an adapter.
export const SPEECH_PROVIDER_IDS = ['elevenlabs', 'openai-compatible'] as const;
export type SpeechProviderId = (typeof SPEECH_PROVIDER_IDS)[number];

const ADAPTERS: Record<SpeechProviderId, SpeechProvider> = {
	elevenlabs: elevenLabsProvider,
	'openai-compatible': openAiSpeechProvider
};

export function speechProviderFor(id: SpeechProviderId): SpeechProvider {
	return ADAPTERS[id];
}

// The most characters one request to this service and model may carry, which
// sets the size the scene text is cut to.
export function speechCharacterLimit(id: SpeechProviderId, model: string): number {
	switch (id) {
		case 'elevenlabs':
			return elevenLabsCharacterLimit(model);
		case 'openai-compatible':
			return OPENAI_SPEECH_CHARACTER_LIMIT;
	}
}

// The content type audio in this service's format plays as, for a reply that
// does not name an audio type of its own.
export function speechContentType(id: SpeechProviderId, format: string): string {
	switch (id) {
		case 'elevenlabs':
			return contentTypeFor(format);
		case 'openai-compatible':
			return OPENAI_SPEECH_CONTENT_TYPES[format] ?? 'application/octet-stream';
	}
}
