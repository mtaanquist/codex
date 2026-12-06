import { elevenLabsCharacterLimit, elevenLabsProvider } from './elevenlabs.ts';
import type { SpeechProvider } from './types.ts';

// The one place a speech provider id becomes an adapter. The OpenAI-compatible
// /v1/audio/speech adapter joins here when it is built.
export const SPEECH_PROVIDER_IDS = ['elevenlabs'] as const;
export type SpeechProviderId = (typeof SPEECH_PROVIDER_IDS)[number];

const ADAPTERS: Record<SpeechProviderId, SpeechProvider> = {
	elevenlabs: elevenLabsProvider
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
	}
}
