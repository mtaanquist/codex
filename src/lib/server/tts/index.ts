import { elevenLabsProvider } from './elevenlabs.ts';
import { openAiSpeechProvider } from './openai-speech.ts';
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
