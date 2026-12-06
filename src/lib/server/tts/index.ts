import { elevenLabsProvider } from './elevenlabs.ts';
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
