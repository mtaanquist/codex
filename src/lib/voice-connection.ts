// What a change of voice service or base URL can clear on the account, shared
// by the account page (which asks first, and posts what it asked about) and
// the server (which refuses a change that would clear anything else, and
// names what it cleared). Like #lib/assistant-connection.
export const VOICE_CLEARS = ['key', 'voice', 'model', 'price'] as const;
export type VoiceClear = (typeof VOICE_CLEARS)[number];

export const VOICE_CLEAR_PHRASE: Record<VoiceClear, string> = {
	key: 'the saved API key',
	voice: 'the default voice',
	model: 'the model and format',
	price: 'the price you typed'
};
