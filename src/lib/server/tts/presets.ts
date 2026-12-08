import {
	ELEVENLABS_BASE_URL,
	ELEVENLABS_CHARACTER_LIMITS,
	ELEVENLABS_DEFAULT_FORMAT,
	ELEVENLABS_DEFAULT_MODEL
} from './elevenlabs.ts';
import {
	OPENAI_SPEECH_CONTENT_TYPES,
	OPENAI_SPEECH_DEFAULT_FORMAT,
	OPENAI_SPEECH_DEFAULT_MODEL
} from './openai-speech.ts';
import { SPEECH_PROVIDER_IDS, type SpeechProviderId } from './index.ts';

// What the Voice settings show and store for each speech service. A service
// with a fixed address carries it here; one the writer points at a server of
// their choosing leaves it empty and takes a base URL instead.
export type SpeechPreset = {
	id: SpeechProviderId;
	label: string;
	// Empty for a service at an address the writer enters.
	endpoint: string;
	keyHint: string;
	// Where to get a key; empty when that depends on the server.
	docsUrl: string;
	// A server the writer runs may need no key at all.
	keyRequired: boolean;
	// The voice is typed (with the server's voices as suggestions, when it
	// lists them), rather than picked from the account's list.
	voiceTyped: boolean;
	// The format is one of `formats`, rather than any name the service takes.
	formatFixed: boolean;
	defaultModel: string;
	defaultFormat: string;
	// Suggestions for the model and format boxes, in the service's own spelling.
	models: string[];
	formats: string[];
};

export const SPEECH_PRESETS: readonly SpeechPreset[] = [
	{
		id: 'elevenlabs',
		label: 'ElevenLabs',
		endpoint: ELEVENLABS_BASE_URL,
		keyHint: 'sk_...',
		docsUrl: 'https://elevenlabs.io/app/settings/api-keys',
		keyRequired: true,
		voiceTyped: false,
		formatFixed: false,
		defaultModel: ELEVENLABS_DEFAULT_MODEL,
		defaultFormat: ELEVENLABS_DEFAULT_FORMAT,
		models: Object.keys(ELEVENLABS_CHARACTER_LIMITS),
		formats: ['mp3_22050_32', 'mp3_44100_64', 'mp3_44100_96', 'mp3_44100_128', 'mp3_44100_192']
	},
	{
		id: 'openai-compatible',
		label: 'OpenAI-compatible speech server',
		endpoint: '',
		keyHint: 'Leave blank if your server needs no key',
		docsUrl: '',
		keyRequired: false,
		voiceTyped: true,
		formatFixed: true,
		defaultModel: OPENAI_SPEECH_DEFAULT_MODEL,
		defaultFormat: OPENAI_SPEECH_DEFAULT_FORMAT,
		// tts-1 is the name most servers accept; kokoro is Kokoro-FastAPI's own.
		models: ['tts-1', 'tts-1-hd', 'gpt-4o-mini-tts', 'kokoro'],
		// Raw pcm has no header, so an audio element cannot play it.
		formats: Object.keys(OPENAI_SPEECH_CONTENT_TYPES).filter((format) => format !== 'pcm')
	}
];

export function speechPreset(id: SpeechProviderId): SpeechPreset {
	return SPEECH_PRESETS.find((preset) => preset.id === id)!;
}

// A posted or stored provider id, or null for no service (device voice only).
export function normaliseSpeechProviderId(raw: unknown): SpeechProviderId | null {
	return (SPEECH_PROVIDER_IDS as readonly unknown[]).includes(raw)
		? (raw as SpeechProviderId)
		: null;
}
