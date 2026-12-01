// The request fields an adapter owns, and which a writer's stored extra
// parameters may never rewrite: they carry the model, the conversation, the
// tool definitions, and the streaming contract the response parser depends on.
//
// The server's config layer refuses these on save and strips them on read
// (#lib/server/llm/config), and the OpenAI-compatible adapter strips them
// again as it builds the body, so neither layer alone is load-bearing. The
// account page's Tune window checks them too, before it closes, so a refused
// value is still on screen to fix.

export const RESERVED_PARAM_KEYS = [
	'model',
	'messages',
	'max_tokens',
	'tools',
	'tool_choice',
	'stream',
	'stream_options'
] as const;

// Which of a writer's parameters name a reserved field, so a save can say so
// rather than dropping them silently.
export function reservedParamKeys(params: Record<string, unknown>): string[] {
	return Object.keys(params).filter((key) =>
		(RESERVED_PARAM_KEYS as readonly string[]).includes(key)
	);
}

// What a save refused for reserved fields says.
export function reservedParamsMessage(keys: string[]): string {
	const names = [...new Set(keys)].sort();
	return `Codex sets ${names.join(', ')} itself. Remove ${names.length === 1 ? 'it' : 'them'} from your extra settings.`;
}

export const EXTRA_PARAMS_MESSAGE = 'Extra settings must be a JSON object, like {"top_p": 0.9}.';

// Why typed extra settings would be refused on save, or '' when they would
// not. Empty text clears them.
export function extraParamsProblem(text: string): string {
	if (!text.trim()) return '';
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return EXTRA_PARAMS_MESSAGE;
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return EXTRA_PARAMS_MESSAGE;
	const reserved = reservedParamKeys(parsed as Record<string, unknown>);
	return reserved.length > 0 ? reservedParamsMessage(reserved) : '';
}

// The same object with any reserved field removed. Returns undefined when
// nothing is left, so a caller can omit the spread entirely.
export function withoutReservedParams(
	params: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
	if (!params) return undefined;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(params)) {
		if ((RESERVED_PARAM_KEYS as readonly string[]).includes(key)) continue;
		out[key] = value;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}
