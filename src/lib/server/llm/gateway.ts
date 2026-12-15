import type { Database } from '../auth.ts';
import { logEvent } from '../log.ts';
import { claudeEffort, defaultMaxTokens, roleMayThink } from '../../assistant-tuning.ts';
import {
	modelContextWindow,
	pickModel,
	resolveLlmConfig,
	roleExtraParams,
	roleMaxTokens,
	withRoleOverride,
	type AssistantRole,
	type EffortLevel,
	type ResolvedConfig,
	type RoleTuning,
	modelReadsImages
} from './config.ts';
import { loadStoryScope, loadUniverseScope } from './context/sources.ts';
import { adapterKind, type ProviderId } from './providers/presets.ts';
import { estimateTokens } from './context/assemble.ts';
import { ceilingTokens } from './context/budgets.ts';
import { advisedHttpRequest, egressHttpRequest, egressPolicy } from './egress.ts';
import { providerFor } from './providers/index.ts';
import { WEB_SEARCH_MAX_USES } from './providers/anthropic.ts';
import { buildPersonaPrompt } from './prompts/persona.ts';
import { recordAssistantUsage } from './usage.ts';
import { isTransientFailure, RETRY_DELAYS_MS } from './retry.ts';
import {
	dispatchToolCall,
	ownedStoryUniverse,
	ownsUniverse,
	type ToolContext,
	type ToolScope,
	type ToolOutcome
} from './tools/dispatch.ts';
import { MINIMAL_TOOL_NAMES, toolSpecs } from './tools/registry.ts';
import { PASSAGE_SEARCH_TOOL, passageSearchReady } from './tools/passages.ts';
import type { EmbedDeps } from './embeddings/embed.ts';
import type { AssetObjectStore } from '../assets.ts';
import {
	type ChatMessage,
	type ImagePart,
	type CompletionRequest,
	type Connection,
	type HttpRequest,
	type Provider,
	type ProviderResponse,
	type StreamEvent,
	type TokenUsage,
	type ToolSpec,
	billedUsage
} from './providers/types.ts';
import type { TokenPrice } from '../../assistant-cost.ts';
import { SpendCapError, type SpendMeter } from './spend.ts';
import type { ChatModelSettings } from '../../assistant-chat.ts';

// Adds one request's reported counts to a running total, so a caller can price
// a whole agentic turn. Undefined stays undefined until something is reported.
// The total is estimated once any part of it is.
function addUsage(total: TokenUsage | undefined, next?: TokenUsage): TokenUsage | undefined {
	if (!next) return total;
	const cached = (total?.cachedPromptTokens ?? 0) + (next.cachedPromptTokens ?? 0);
	const written = (total?.cacheWriteTokens ?? 0) + (next.cacheWriteTokens ?? 0);
	const writtenHour = (total?.cacheWrite1hTokens ?? 0) + (next.cacheWrite1hTokens ?? 0);
	const searches = (total?.webSearchRequests ?? 0) + (next.webSearchRequests ?? 0);
	return {
		promptTokens: (total?.promptTokens ?? 0) + next.promptTokens,
		completionTokens: (total?.completionTokens ?? 0) + next.completionTokens,
		...(cached > 0 ? { cachedPromptTokens: cached } : {}),
		...(written > 0 ? { cacheWriteTokens: written } : {}),
		...(writtenHour > 0 ? { cacheWrite1hTokens: writtenHour } : {}),
		...(searches > 0 ? { webSearchRequests: searches } : {}),
		...(total?.estimated || next.estimated ? { estimated: true } : {})
	};
}

// The gateway is the one public entry the rest of the app calls. It resolves
// config, enforces the egress policy, picks the model and provider, runs the
// tool loop, and streams or buffers the answer.
//
// The streaming endpoint will call stream(); the worker calls complete() or
// stream() directly with no HTTP hop. Neither path ever exposes the key or the
// endpoint URL to the browser.

export class AssistantDisabledError extends Error {
	constructor(message = 'The Assistant is not enabled for this account.') {
		super(message);
		this.name = 'AssistantDisabledError';
	}
}

// Refused like a disabled Assistant (a retry would be refused the same way),
// but the fix is to pick a model, not to switch the Assistant on.
export class NoModelError extends AssistantDisabledError {
	constructor() {
		super('No model is configured for this action.');
		this.name = 'NoModelError';
	}
}

// A reply stopped at its token limit. Trying again with the same limit stops in
// the same place, so the worker reports it instead of retrying.
export class ReplyCutOffError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ReplyCutOffError';
	}
}

// The model declined to answer. The same request is declined again, so it is
// reported rather than retried, and a review counts it as a failed scene.
export class ReplyRefusedError extends Error {
	constructor(message = 'The model declined to answer this request. Nothing was applied.') {
		super(message);
		this.name = 'ReplyRefusedError';
	}
}

const REFUSED_STREAM_MESSAGE = 'The model declined to answer this request.';

// Claude pauses a turn whose server-side web search loop ran long; sending the
// paused turn back resumes it. A turn still paused after this many resumes is
// reported instead of returned half done.
const MAX_PAUSE_RESUMES = 2;
const PAUSED_MESSAGE =
	'The reply stopped partway through a web search and could not be finished. Try again.';

// The absolute ceiling on tool calls in one run, whatever the request asks
// for; a cross-scene pass over a long story is the case that needs the room.
export const REQUEST_TOOL_BUDGET_CEILING = 200;
// The minimal tool profile halves the budget: a weaker model that keeps calling
// tools is usually looping on malformed calls rather than making progress, so
// it is pushed to answer sooner. Never below two, so it can read a scene and
// then act on it.
const MINIMAL_PROFILE_BUDGET_DIVISOR = 2;
const MINIMAL_PROFILE_MIN_BUDGET = 2;

// Every message costs more on the wire than its text: a role, the framing, and
// for a tool turn its call id. Provisional flat allowance, not measured.
const MESSAGE_OVERHEAD_TOKENS = 8;
// The share of a known context window the agent loop leaves free. The estimate
// is chars/4, which runs short on non-English prose, so the margin absorbs the
// skew as well as whatever the endpoint's own framing adds.
const CONTEXT_SAFETY_MARGIN = 0.15;
// Sent when the context guard fires, so the round that follows knows why it can
// no longer call tools.
const CONTEXT_NUDGE =
	'The context window is nearly full, so no more tools are available. Conclude now with what you already have.';

// An assistant turn that called tools carries far more than its text: the call
// name and the whole arguments JSON go back on the wire every round, and a
// staged suggest_edit holds an entire passage in its arguments. Counting content
// alone let a run of edit-heavy rounds sail past the context guard. A turn with
// provider blocks (raw) is resent as those blocks instead, and they hold the
// text, the calls, and any thinking or earlier search results, so they are what
// is counted.
// What one image costs in prompt tokens. Claude bills about width times
// height over 750, and current models keep up to about 4,800 tokens' worth of
// a large image (a 2560 px long edge), so on Claude this is an upper bound.
// The other hosted presets bill images by their own schemes, and the same cap
// is only an estimate there: most bill less, but a model that prices images
// high (gpt-4o-mini bills a large image at about 25,000 tokens) bills far
// more, so the spend check before a request undercounts it. The meter still
// records what the endpoint reports. Counting every preset as high as the
// worst would stop the context guard early on the models that bill less, and
// per-model tables go stale. An endpoint the writer set up
// themselves (the custom provider, often a local model) may not scale it down
// at all: a Qwen-VL style model spends about one token per 28 x 28 pixel
// patch, some 8,400 for a 2560 x 2560 image, so it gets the same rate with no
// ceiling. That overcounts a hosted model reached through a custom URL, which
// errs on the side of the context guard and the spend cap. An image of unknown
// size counts as a 2560 px square, the size uploads are shrunk to.
const MAX_IMAGE_TOKENS = 4_800;

export function imageTokens(image: ImagePart, uncapped: boolean): number {
	const tokens = Math.ceil(((image.width || 2560) * (image.height || 2560)) / 750);
	return uncapped ? tokens : Math.min(MAX_IMAGE_TOKENS, tokens);
}

// Whether images count uncapped for this provider (see imageTokens).
export function uncappedImages(providerId: ProviderId): boolean {
	return providerId === 'custom';
}

// The most images one turn hands the model. Past 20 images in a request Claude
// takes none over 2000 px a side, so the turn stops attaching them instead.
const MAX_IMAGES_PER_TURN = 20;
// The most base64 image data one turn attaches. Every round of the agent loop
// resends the whole conversation, so each request carries every image attached
// so far: this total is what the largest request holds. It stays well under the
// request size limits hosted endpoints enforce (32 MB on Claude), leaving room
// for the text.
export const MAX_IMAGE_BYTES_PER_TURN = 20_000_000;

// A request the endpoint turned away because of the images it carried: a 413
// (too large) from any endpoint, a 400 or 422 from an OpenAI-compatible one,
// since some (Mistral-style templates) refuse a user message after tool
// messages, or any image at all, and a 400 from Claude that refuses an image
// (one it could not process, too large, or not of its stated media type). A
// Claude 400 that only lists 'image' among the content types it accepts is a
// request error, not a refused image.
const CLAUDE_IMAGE_REFUSAL =
	/could not process image|\bimage\.source\b|\bimage\b[^\n'"]{0,80}?\b(exceeds?|invalid|media type|too large|dimensions|unsupported|not supported)\b/i;

function refusedImages(err: unknown, claude: boolean): boolean {
	if (!(err instanceof Error)) return false;
	if (/^Endpoint returned 413\b/.test(err.message)) return true;
	if (claude) {
		return /^Endpoint returned 400\b/.test(err.message) && CLAUDE_IMAGE_REFUSAL.test(err.message);
	}
	return /^Endpoint returned (400|422)\b/.test(err.message);
}

const IMAGES_REFUSED_NOTE =
	'(The endpoint did not accept the image, so it is not attached. Go by the caption and description.)';
const IMAGES_CAPPED_NOTE = `(This turn already holds ${MAX_IMAGES_PER_TURN} images, so this one is not attached. Go by the caption and description.)`;
const IMAGES_TOO_LARGE_NOTE =
	'(The images already attached this turn are as much as one request can carry, so this one is not attached. Go by the caption and description.)';

// Takes the images off every message that has them, leaving a note in place.
function withoutImages(messages: ChatMessage[]): void {
	for (const message of messages) {
		if (!message.images?.length) continue;
		delete message.images;
		message.content = `${message.content}\n${IMAGES_REFUSED_NOTE}`;
	}
}

function messageTokens(
	message: ChatMessage,
	count: (text: string) => number,
	uncapped: boolean
): number {
	if (message.raw !== undefined) {
		return count(JSON.stringify(message.raw)) + MESSAGE_OVERHEAD_TOKENS;
	}
	let tokens =
		count(message.content) +
		MESSAGE_OVERHEAD_TOKENS +
		(message.images ?? []).reduce((sum, image) => sum + imageTokens(image, uncapped), 0);
	for (const call of message.toolCalls ?? []) {
		tokens += count(call.name) + count(call.arguments);
	}
	return tokens;
}

function conversationTokens(
	messages: ChatMessage[],
	count: (text: string) => number,
	uncapped: boolean
): number {
	return messages.reduce((sum, message) => sum + messageTokens(message, count, uncapped), 0);
}

// What a request's prompt could be billed as at most, for the spend cap: the
// messages and tool specs counted high (ceilingTokens), and images as
// imageTokens counts them (not an upper bound on every preset, see there).
// The one count every cap check uses, drafting's own included.
export function ceilingPromptTokens(
	messages: ChatMessage[],
	tools: CompletionRequest['tools'] | undefined,
	// Whether images count uncapped (uncappedImages).
	uncapped: boolean
): number {
	return (
		conversationTokens(messages, ceilingTokens, uncapped) +
		(tools ? ceilingTokens(JSON.stringify(tools)) : 0)
	);
}

// What a request that may search can bill as input, for the spend cap. The
// search loop runs on Anthropic's side, up to SERVER_LOOP_MAX_ROUNDS model
// rounds before it pauses the turn (a round can also be a filtering step or a
// search refused past max_uses), and every round bills as input: the whole
// prompt, the results so far, and what it wrote so far. Nothing holds the
// model to one search per round (it can run several in the first), so every
// search's results are counted in every round after the first, and so is the
// reply; the prompt is counted once per round. All of it is priced at the
// cache-write rate: the cache markers sit on the system block and the last user
// block, so each round resends the cached prefix, and a missed lookup writes it
// again rather than reading it.
//
// The 10k ceiling is per search, and with the dated 2026 tool it assumes what
// dynamic filtering adds to the context (the filtering code and its output, on
// top of or in place of the raw results) stays within it. Nothing in the
// request can enforce that, so a search whose filtered output adds more than
// 10k is under-counted.
const WEB_SEARCH_RESULT_CEILING_TOKENS = 10_000;
const SERVER_LOOP_MAX_ROUNDS = 10;

export function searchingPromptTokens(promptTokens: number, maxTokens: number): number {
	const later = SERVER_LOOP_MAX_ROUNDS - 1;
	const results = WEB_SEARCH_MAX_USES * WEB_SEARCH_RESULT_CEILING_TOKENS * later;
	return SERVER_LOOP_MAX_ROUNDS * promptTokens + results + later * maxTokens;
}

// How a searching request's reported input compares with the room the cap held
// for it, so the per-search ceiling above can be tuned from real figures (see
// #1560). Undefined unless the endpoint reported searches and real counts.
// maxTokens is the reply limit the round was sent at, which a round resent
// after a cut-off reply raises.
export function searchAllowanceFields(
	promptTokens: number,
	maxTokens: number,
	usage?: TokenUsage
): { searches: number; reported: number; allowance: number; overAllowance: boolean } | undefined {
	if (!usage?.webSearchRequests || usage.estimated) return undefined;
	const allowance = searchingPromptTokens(promptTokens, maxTokens);
	return {
		searches: usage.webSearchRequests,
		reported: usage.promptTokens,
		allowance,
		overAllowance: usage.promptTokens > allowance
	};
}

// The persona system message the gateway puts at the front of every turn.
export function personaMessage(config: {
	assistantName: string;
	persona: Parameters<typeof buildPersonaPrompt>[1];
}): ChatMessage {
	return { role: 'system', content: buildPersonaPrompt(config.assistantName, config.persona) };
}

export type GatewayRequest = {
	userId: string;
	storyId?: string;
	// The universe the work is in when there is no one story: it brings the
	// models chosen for that universe, and is the retrieval reach for tools.
	// On the story-focused surfaces both come from storyId's own universe.
	universeId?: string;
	role: AssistantRole;
	// A chat's own model and effort for this role (the composer's model chip).
	override?: ChatModelSettings;
	messages: ChatMessage[];
	// Offer the read/write tools this turn. Requires a story context and an
	// endpoint that can call tools; off for plain continuation/co-author turns.
	enableTools?: boolean;
	// Restrict the offered tools to this set (the review-reply turn names the
	// scoped tools here); the default set otherwise.
	toolNames?: string[];
	// Tools to leave out of whatever set is offered (a queries-only review
	// pass, which leaves comments and never edits).
	withoutTools?: readonly string[];
	// The turn is a review pass with the fact-queries category, which may
	// search in any universe (see webSearchAllowed).
	factQueries?: boolean;
	// Targets for the scoped tools, fixed server-side and never taken from the
	// model's arguments.
	toolScope?: ToolScope;
	maxTokens?: number;
	// maxTokens is what this reply needs, worked out by the surface (a draft of
	// a known length). The writer's "Longest reply" for the role may then lower
	// it but not raise it, unless the role may think.
	boundedReply?: boolean;
	// Asked before a request is sent again after a transient failure. False
	// gives the failure up instead: for a job that must not spend past a
	// ceiling, since the failed attempt may have been billed.
	mayResend?: () => boolean;
	// Raise the tool-call ceiling for this run above the account's budget. A
	// full review needs one call per note plus one read per scene, far beyond
	// the conservative account default; server-set only, never client input.
	toolBudget?: number;
	// A background run's spend meter. The gateway records every request it
	// sends into it, failed attempts the endpoint billed included.
	meter?: SpendMeter;
	signal?: AbortSignal;
};

// Test seam: callers may inject a provider and/or transport. Production passes
// neither and gets the configured provider's adapter over the egress-guarded
// transport.
export type GatewayDeps = {
	provider?: Provider;
	http?: HttpRequest;
	// Waits out the backoff between request retries; tests pass a no-op so the
	// suite does not sleep.
	sleep?: (ms: number) => Promise<void>;
	// The embeddings request a tool sends (search_passages).
	embeddings?: EmbedDeps;
	// How long a review's related-passage embed may take; tests pass a short one.
	embedTimeoutMs?: number;
	// Where get_entity_image reads images; tests pass an in-memory store.
	assetStore?: AssetObjectStore;
};

// The retry rule is shared with the embeddings requests (see ./retry).
export { isTransientFailure };

// One provider request, retried on a transient failure. This wraps the REQUEST
// only: tool dispatch happens after a response is in hand, so a retry can never
// re-run a write tool. An attempt that failed after the endpoint began
// generating was still billed: it is logged and metered before the retry or
// the give-up, and the response carries those counts as failedUsage.
async function respondWithRetry(
	db: Database,
	p: Prepared,
	req: GatewayRequest,
	request: CompletionRequest
): Promise<ProviderResponse & { failedUsage?: TokenUsage }> {
	let failedUsage: TokenUsage | undefined;
	for (let attempt = 0; ; attempt += 1) {
		if (attempt === 0 && wouldPassCap(p, req, request)) throw heldAtCap(p, req, request);
		try {
			const response = await p.provider.respond(request, p.conn, p.http, req.signal);
			return failedUsage ? { ...response, failedUsage } : response;
		} catch (err) {
			const billed = billedUsage(err);
			if (billed) {
				await recordUsage(db, p, req, request.messages, billed, request.maxTokens);
				failedUsage = addUsage(failedUsage, billed);
			}
			if (attempt >= RETRY_DELAYS_MS.length || req.signal?.aborted || !isTransientFailure(err)) {
				throw err;
			}
			if (req.mayResend && !req.mayResend()) throw err;
			if (wouldPassCap(p, req, request)) throw heldAtCap(p, req, request);
			logEvent('warn', 'assistant.retry', {
				userId: req.userId,
				model: p.model,
				attempt: attempt + 1,
				error: err instanceof Error ? err.message : 'request failed'
			});
			await p.sleep(RETRY_DELAYS_MS[attempt]);
		}
	}
}

// Whether sending this request could take a metered run past its spend cap:
// what the run has spent, plus this request with its reply at the limit. Asked
// before every send (a first send, a resend after a failure the endpoint may
// have billed, a resume, a tool round), so the rule lives here and not in each
// job. The prompt is counted high (ceilingPromptTokens) and as written to
// Claude's cache, the dearest way it can be billed. A request that may search
// is counted as every round of the search loop (searchingPromptTokens), all at
// the write rate, plus the fee for every search it may make. A caller with its
// own mayResend hook holds its own ceiling (drafting, against the cap in force
// at each request).
type CappedRequest = Pick<CompletionRequest, 'messages' | 'maxTokens' | 'tools'>;

function ceilingUsage(p: Prepared, request: CappedRequest): TokenUsage {
	return capCeilingUsage(
		ceilingPromptTokens(request.messages, request.tools, uncappedImages(p.providerId)),
		request.maxTokens,
		p
	);
}

// The usage one request is held against the cap at, from its prompt and reply
// limit. Exported so the review estimate can tell when a single request would
// already pass the cap.
export function capCeilingUsage(
	prompt: number,
	maxTokens: number,
	p: { webSearch?: boolean; claude: boolean; cacheTtl?: '5m' | '1h' }
): TokenUsage {
	const promptTokens = p.webSearch ? searchingPromptTokens(prompt, maxTokens) : prompt;
	const written = p.claude ? promptTokens : 0;
	return {
		promptTokens,
		completionTokens: maxTokens,
		cacheWriteTokens: written,
		cacheWrite1hTokens: p.cacheTtl === '1h' ? written : 0,
		...(p.webSearch ? { webSearchRequests: WEB_SEARCH_MAX_USES } : {})
	};
}

function wouldPassCap(p: Prepared, req: GatewayRequest, request: CappedRequest): boolean {
	if (!req.meter || req.mayResend) return false;
	return req.meter.wouldPassCap(p.model, ceilingUsage(p, request), p.price, p.providerId);
}

function heldAtCap(p: Prepared, req: GatewayRequest, request: CappedRequest): SpendCapError {
	req.meter?.hold(req.meter.exceedsCap(p.model, ceilingUsage(p, request), p.price, p.providerId));
	return new SpendCapError();
}

// Parameters that change how much a request can be billed for. A writer's
// extra parameters may carry one; on a bounded request it would undo the
// limit the cost was counted at, so it is left out there.
// Names endpoints take a reply limit by, left out at any depth (Ollama takes
// its limit as options.num_predict).
const REPLY_LIMIT_PARAMS = [
	'max_tokens',
	'maxTokens',
	'max_tokens_to_sample',
	'max_completion_tokens',
	'maxOutputTokens',
	'max_output_tokens',
	'max_new_tokens',
	'max_length',
	'max_gen_len',
	'n_predict',
	'num_predict'
];
// Names that ask for several replies at once. Short enough to mean something
// else elsewhere, so they are left out only at the top level and in the
// groups endpoints read options from.
const REPLY_COUNT_PARAMS = [
	'n',
	'best_of',
	'candidate_count',
	'candidateCount',
	'num_return_sequences'
];
const OPTION_GROUPS = [
	'options',
	'extra_body',
	'parameters',
	'generationConfig',
	'generation_config'
];
// Keys that carry a schema for the reply (OpenAI response_format and
// text.format, Ollama format, Gemini responseSchema): its property names are
// the writer's own, so nothing inside one is left out.
const REPLY_SCHEMA_KEYS = [
	'response_format',
	'format',
	'responseSchema',
	'response_schema',
	'responseJsonSchema',
	'response_json_schema'
];
export function withoutReplySizeParams<T extends Record<string, unknown> | undefined>(
	params: T,
	options = true
): T {
	if (!params) return params;
	const kept: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(params)) {
		if (REPLY_SCHEMA_KEYS.includes(key)) {
			kept[key] = value;
			continue;
		}
		if (REPLY_LIMIT_PARAMS.includes(key)) continue;
		if (options && REPLY_COUNT_PARAMS.includes(key)) continue;
		const nested = value !== null && typeof value === 'object' && !Array.isArray(value);
		const inner = nested
			? withoutReplySizeParams(
					value as Record<string, unknown>,
					options && OPTION_GROUPS.includes(key)
				)
			: value;
		// A group emptied by this goes too; one the writer left empty stays.
		if (nested && inner === undefined && Object.keys(value as object).length > 0) continue;
		kept[key] = inner ?? value;
	}
	return (Object.keys(kept).length > 0 ? kept : undefined) as T;
}

// The reply cap when the writer set none: the surface's own, or the role's
// default. Thinking counts toward the cap, so when the role may think a
// surface's small cap is raised to the thinking default; the prompt still
// keeps the text itself short.
export function surfaceMaxTokens(
	role: AssistantRole,
	requested: number | undefined,
	thinks: boolean,
	contextWindow?: number
): number {
	const fallback = defaultMaxTokens(role, thinks, contextWindow);
	if (requested === undefined) return fallback;
	return thinks ? Math.max(requested, fallback) : requested;
}

// The reply limit a request for this role goes out with, and why: a figure the
// writer set for the role wins over the surface's own (a local model that
// answers in 300 tokens or one that needs 8000 is theirs to know, and the
// surfaces cannot), else the surface's figure, raised to the thinking default
// when the role may think. A bounded request knows what its reply needs, so
// there the writer's figure only ever lowers the limit while the role does not
// think: a reply that needs 800 tokens is not sent with room for 8000. An
// estimate reads the same resolution, so what it counts is what is sent.
// setByWriter says the limit sent is the writer's figure and not the surface's.
export function requestReplyLimit(
	config: ResolvedConfig,
	role: AssistantRole,
	requested: number | undefined,
	contextWindow?: number,
	bounded = false
): { maxTokens: number; thinks: boolean; setByWriter: boolean } {
	const thinks = roleMayThink(adapterKind(config.provider) === 'anthropic', config.tuning[role]);
	const set = roleMaxTokens(config, role);
	let maxTokens = set ?? surfaceMaxTokens(role, requested, thinks, contextWindow);
	let setByWriter = set !== undefined;
	if (bounded && !thinks && set !== undefined && requested !== undefined) {
		maxTokens = Math.min(set, requested);
		// Equal is the surface's own figure: raising the setting changes nothing.
		setByWriter = set < requested;
	}
	return { maxTokens, thinks, setByWriter };
}

type Prepared = {
	conn: Connection;
	model: string;
	messages: ChatMessage[];
	http: HttpRequest;
	provider: Provider;
	// The account's provider id and Assistant profile, recorded on each usage row.
	providerId: ProviderId;
	profileId?: string | null;
	// The model's price now, recorded on each usage row; undefined when none.
	price?: TokenPrice;
	// Set only when tools are active this turn (enabled, story owned, endpoint
	// capable); the agent loop runs when present.
	tools?: ToolSpec[];
	toolContext?: ToolContext;
	toolBudget: number;
	// Thinking/effort/temperature for this role, from the account config;
	// undefined when the role has none set. Only the fields an adapter reads are
	// carried: the role's reply length and extra parameters are resolved into
	// maxTokens and extraParams below, and must not ride along here as a second
	// copy that a future spread could put on the wire.
	tuning?: { thinking?: boolean; effort?: EffortLevel; temperature?: number };
	// Extra request fields for this role, account-wide merged with the role's
	// own; undefined when the writer has set none.
	extraParams?: Record<string, unknown>;
	// Offer the provider's own web search this turn (see webSearchAllowed).
	webSearch?: boolean;
	// The account's prompt cache lifetime (see CompletionRequest.cacheTtl).
	cacheTtl?: '5m' | '1h';
	// The requests go to Claude, which bills a cache write above the prompt rate.
	claude: boolean;
	// The reply length for this turn: what the writer set for this role, else
	// what the surface asked for, else the role's default.
	maxTokens: number;
	// The context window of this turn's model, in tokens, where it is known;
	// carried for the callers that size what they send.
	contextWindow?: number;
	sleep: (ms: number) => Promise<void>;
};

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// The tuning an adapter acts on, without the fields the gateway resolves for
// itself. Undefined when the role sets none of them, which is what keeps a
// request identical to one from an account that never tuned anything.
// On Claude the effort comes resolved (the role's own or the Codex default for
// the role); elsewhere it is the stored one, which those adapters ignore.
function roleRequestTuning(
	tuning: RoleTuning | undefined,
	effort = tuning?.effort
): { thinking?: boolean; effort?: EffortLevel; temperature?: number } | undefined {
	const out: { thinking?: boolean; effort?: EffortLevel; temperature?: number } = {};
	if (tuning?.thinking !== undefined) out.thinking = tuning.thinking;
	if (effort !== undefined) out.effort = effort;
	if (tuning?.temperature !== undefined) out.temperature = tuning.temperature;
	return Object.keys(out).length > 0 ? out : undefined;
}

// The roles that may search: the two where the writer is asking a question and
// waiting for a considered answer. Continuation is ghost text, where a search
// round trip would stall the keystroke it is racing; co-author is drafting
// prose, not checking facts; and utility is background work over every scene in
// a story, where a search per scene would be a bill nobody asked for.
const WEB_SEARCH_ROLES: readonly AssistantRole[] = ['reviewer', 'chat'];

// Whether the provider's own web search may be offered this turn: the account
// opted in, the provider is one that runs the search itself, the role is one
// where a search is worth waiting for, and this turn's universe is an
// established published setting. That last condition is the point of the
// feature - checking a draft against a canon somebody else published - and it
// keeps a search off every turn about a world the writer invented, where there
// is nothing to look up. The scope loaders check ownership, so a universe the
// user does not own answers false. A review pass with the fact-queries
// category on a story the user owns is the exception (decided on #2274):
// real-world facts can be looked up in any universe, so it may search wherever
// the account opted in. A pass that mixes queries with other categories is one
// request and may search for any of them, under the same opt-in.
export async function webSearchAllowed(
	db: Database,
	config: ResolvedConfig,
	req: Pick<GatewayRequest, 'userId' | 'storyId' | 'universeId' | 'role' | 'factQueries'>
): Promise<boolean> {
	if (!config.webSearch || adapterKind(config.provider) !== 'anthropic') return false;
	if (!WEB_SEARCH_ROLES.includes(req.role)) return false;
	if (req.universeId) {
		const scope = await loadUniverseScope(db, req.userId, req.universeId);
		return scope?.universeEstablished === true;
	}
	if (req.storyId) {
		const scope = await loadStoryScope(db, req.userId, req.storyId);
		if (!scope) return false;
		if (req.factQueries && req.role === 'reviewer') return true;
		return scope.universeEstablished === true;
	}
	return false;
}

async function prepare(db: Database, req: GatewayRequest, deps: GatewayDeps): Promise<Prepared> {
	const base = await resolveLlmConfig(db, req.userId, {
		storyId: req.storyId,
		universeId: req.universeId
	});
	const resolved = { ...base, config: withRoleOverride(base.config, req.role, req.override) };
	// The backstop gate: surfaces check this before calling, but a background
	// caller might not, so refuse here too. surfacesEnabled is account-on and
	// this story not muted.
	if (!resolved.gate.surfacesEnabled) throw new AssistantDisabledError();
	const model = pickModel(resolved.config, req.role);
	if (!model) throw new NoModelError();
	const policy = await egressPolicy(db);
	// The persona system message rides at the front of every turn, so the
	// Assistant's name and tone are consistent across surfaces. Any
	// surface-supplied system message (the assembled world context) follows it.
	const persona = personaMessage(resolved.config);

	// The window of the model this role runs on, where one is known; the tools
	// size their results against it and later callers can size what they send.
	const contextWindow = modelContextWindow(resolved.config, req.role);

	// Tools are offered only with a universe context the user owns and an
	// endpoint that can call them; otherwise the turn is a plain completion. The
	// reach is the universe (the cross-story retrieval payoff): given explicitly
	// on the universe surface, or derived from the focus story's own universe on
	// the story-focused surfaces. The supportsTools flag comes from stored config
	// only (a manual opt-out for an endpoint that cannot call tools); nothing
	// probes it automatically.
	let tools: ToolSpec[] | undefined;
	let toolContext: ToolContext | undefined;
	if (req.enableTools && resolved.config.supportsTools !== false) {
		let universeId: string | undefined;
		if (req.universeId) {
			if (await ownsUniverse(db, req.userId, req.universeId)) universeId = req.universeId;
		} else if (req.storyId) {
			universeId = (await ownedStoryUniverse(db, req.userId, req.storyId)) ?? undefined;
		}
		if (universeId) {
			// A surface that names its own tools (the scoped review-reply turn) is
			// left alone; the profile only shapes the default set.
			const names =
				req.toolNames ??
				(resolved.config.toolProfile === 'minimal' ? MINIMAL_TOOL_NAMES : undefined);
			// Passage search only where the search index can answer; asked only
			// when the tool could be offered at all.
			const passageSearch =
				(!names || names.includes(PASSAGE_SEARCH_TOOL)) &&
				(await passageSearchReady(db, req.userId, universeId));
			tools = toolSpecs(names, { passageSearch }).filter(
				(tool) => !req.withoutTools?.includes(tool.name)
			);
			toolContext = {
				db,
				userId: req.userId,
				universeId,
				storyId: req.storyId,
				scope: req.toolScope,
				allowedTools: tools.map((tool) => tool.name),
				contextWindow,
				vision: modelReadsImages(resolved.config, model),
				meter: req.meter,
				signal: req.signal,
				embedDeps: deps.embeddings,
				assetStore: deps.assetStore
			};
		}
	}

	const budget = Math.min(
		Math.max(req.toolBudget ?? 0, resolved.config.toolCallBudget),
		REQUEST_TOOL_BUDGET_CEILING
	);

	return {
		conn: { endpoint: resolved.config.endpoint, apiKey: resolved.config.apiKey },
		model,
		messages: [persona, ...req.messages],
		http: deps.http ?? advisedHttpRequest(egressHttpRequest(policy), policy),
		provider: deps.provider ?? providerFor(resolved.config.provider),
		providerId: resolved.config.provider,
		profileId: resolved.config.profileId,
		price: resolved.config.modelPricing?.[model],
		tools,
		toolContext,
		toolBudget:
			resolved.config.toolProfile === 'minimal'
				? Math.max(MINIMAL_PROFILE_MIN_BUDGET, Math.floor(budget / MINIMAL_PROFILE_BUDGET_DIVISOR))
				: budget,
		tuning: roleRequestTuning(
			resolved.config.tuning[req.role],
			adapterKind(resolved.config.provider) === 'anthropic'
				? claudeEffort(req.role, model, resolved.config.tuning[req.role])
				: undefined
		),
		// A run held to a spend cap is checked at the reply limit (see
		// wouldPassCap), so an extra parameter must not raise or multiply it.
		extraParams:
			req.boundedReply || req.meter?.capUsd !== undefined
				? withoutReplySizeParams(roleExtraParams(resolved.config, req.role))
				: roleExtraParams(resolved.config, req.role),
		webSearch: await webSearchAllowed(db, resolved.config, req),
		cacheTtl: resolved.config.cacheTtl,
		claude: adapterKind(resolved.config.provider) === 'anthropic',
		maxTokens: requestReplyLimit(
			resolved.config,
			req.role,
			req.maxTokens,
			contextWindow,
			req.boundedReply
		).maxTokens,
		contextWindow,
		sleep: deps.sleep ?? realSleep
	};
}

// Every provider request logs a usage row (see ./usage), so the account page
// can show what the Assistant has been costing, and lands in the run's spend
// meter when it has one. The endpoint's token report rides along when it sent
// one; the row still lands without it.
function recordUsage(
	db: Database,
	p: Prepared,
	req: GatewayRequest,
	messages: ChatMessage[],
	usage?: TokenUsage,
	// The reply limit this round was sent at, for the search log.
	maxTokens = p.maxTokens
): Promise<void> {
	// Metered at the price the row stores. A model whose price was removed
	// during the run has none to store (the row's cost is unknown), and the
	// meter then keeps to the price the run started with rather than count the
	// request as free.
	req.meter?.record(p.model, usage, p.price, p.providerId);
	const search =
		p.webSearch && usage?.webSearchRequests
			? searchAllowanceFields(
					ceilingPromptTokens(messages, p.tools, uncappedImages(p.providerId)),
					maxTokens,
					usage
				)
			: undefined;
	if (search) {
		logEvent(search.overAllowance ? 'warn' : 'info', 'assistant.usage.search', {
			model: p.model,
			...search
		});
	}
	return recordAssistantUsage(db, {
		userId: req.userId,
		storyId: req.storyId,
		role: req.role,
		provider: p.providerId,
		profileId: p.profileId,
		model: p.model,
		price: p.price,
		usage,
		// Only worth the pass over the messages when there is a reported count to
		// compare it against (see ./usage).
		estimatedPromptTokens: usage?.promptTokens
			? conversationTokens(messages, estimateTokens, uncappedImages(p.providerId))
			: undefined
	});
}

// What a tool-using turn produced: the final text, plus any staged actions a
// surface should render alongside it (split proposals and the like).
type AgentResult = {
	content: string;
	surfaces: Extract<StreamEvent, { type: 'proposal' | 'suggested' }>[];
	// Review notes the run staged, counted as the tool calls resolve.
	notes: number;
	// The token counts of every request this turn made, summed; the rounds of an
	// agentic turn all land here. Absent when the endpoint reported none.
	usage?: TokenUsage;
	// Why the run had to stop calling tools, when it did: the tool-call budget
	// ran out, or the conversation neared the model's context window. Unset when
	// the model finished on its own. Set on the concluding round.
	stopped?: 'context' | 'budget';
};

// The agent loop: ask the model, run any tool calls it requests (read tools
// fetch, write tools stage), feed the results back, and repeat until it answers
// or the tool-call budget is spent. Once the model asks for a call past the
// budget, one concluding round runs with tool calls forbidden, so the model must
// answer; that bounds the loop. The same happens when the conversation nears the model's context
// window, since every tool result appended to it brings the whole run closer to
// overflowing.
//
// An error thrown part-way (a cancel, the spend cap, a refusal, a provider
// failure) still leaves the notes staged before it on the scene; how many is
// kept against the error (see notesStagedBefore) so a run that counts notes
// can add them.
async function runAgent(db: Database, p: Prepared, req: GatewayRequest): Promise<AgentResult> {
	const progress = { notes: 0 };
	try {
		return await agentLoop(db, p, req, progress);
	} catch (err) {
		keepNotesStagedBefore(err, progress.notes);
		throw err;
	}
}

const stagedBeforeError = new WeakMap<object, number>();

// Records notes against an error on its way out, for a caller that runs several
// agent loops and rethrows: its own count so far plus the failing loop's.
export function keepNotesStagedBefore(err: unknown, notes: number): void {
	if (typeof err === 'object' && err !== null) stagedBeforeError.set(err, notes);
}

// How many review notes the agent loop had staged before it threw this error.
// Read once: the entry goes, so the same error cannot be counted twice.
export function notesStagedBefore(err: unknown): number {
	if (typeof err !== 'object' || err === null) return 0;
	const notes = stagedBeforeError.get(err) ?? 0;
	stagedBeforeError.delete(err);
	return notes;
}

async function agentLoop(
	db: Database,
	p: Prepared,
	req: GatewayRequest,
	progress: { notes: number }
): Promise<AgentResult> {
	const messages = [...p.messages];
	const surfaces: AgentResult['surfaces'] = [];
	const roundTokens = p.maxTokens;
	// Room the conversation may take up before tools are withdrawn; unknown
	// window means no guard, which is the behaviour every endpoint had before
	// windows were tracked.
	const usableWindow = p.contextWindow
		? Math.floor(p.contextWindow * (1 - CONTEXT_SAFETY_MARGIN))
		: undefined;
	let estimated = conversationTokens(messages, estimateTokens, uncappedImages(p.providerId));
	let calls = 0;
	// Set once the model asked for a call past the budget. Reaching the budget
	// exactly is not enough: the next round still offers the tools, so a model
	// that had read all it needed answers there without a false cut-short note.
	// A budget of zero allows no call at all, so it concludes from the start.
	let overBudget = p.toolBudget <= 0;
	let notes = 0;
	let usage: TokenUsage | undefined;
	let stopped: AgentResult['stopped'];
	// Text from paused rounds of the current answer, put ahead of the text the
	// resumed round finishes with, and how many times that answer has paused.
	// Both start over once a round ends in tool calls.
	let pausedText = '';
	let pauses = 0;
	// Images attached so far this turn, their base64 size, and whether the
	// endpoint refused them.
	let imagesSent = 0;
	let imageBytes = 0;
	let imagesRefused = false;
	const push = (message: ChatMessage) => {
		messages.push(message);
		estimated += messageTokens(message, estimateTokens, uncappedImages(p.providerId));
	};
	for (;;) {
		const outOfContext = usableWindow !== undefined && estimated + roundTokens > usableWindow;
		// The concluding round: the loop is over, so the model must answer with
		// what it has. The tools stay in the request - a history holding tool_use
		// and tool_result turns is only valid alongside the definitions that
		// produced them, and dropping them would also break the cached prefix -
		// and tool_choice none is what actually forbids another call.
		let concluding = Boolean(p.tools) && (overBudget || outOfContext);
		// Whether this round added the context nudge, so a round that fits once
		// refused images are dropped can take it back.
		let nudged = false;
		if (concluding && !stopped) {
			stopped = outOfContext ? 'context' : 'budget';
			if (outOfContext) {
				logEvent('info', 'assistant.context-guard', {
					userId: req.userId,
					model: p.model,
					estimated,
					window: p.contextWindow
				});
				push({ role: 'user', content: CONTEXT_NUDGE });
				nudged = true;
			}
		}
		const round = async (maxTokens: number) => {
			const result = await respondWithRetry(db, p, req, {
				model: p.model,
				messages,
				maxTokens,
				tools: p.tools,
				...(concluding ? { toolChoice: 'none' as const } : {}),
				tuning: p.tuning,
				extraParams: p.extraParams,
				webSearch: p.webSearch,
				cacheTtl: p.cacheTtl
			});
			await recordUsage(db, p, req, messages, result.usage, maxTokens);
			usage = addUsage(addUsage(usage, result.failedUsage), result.usage);
			return result;
		};
		// A reply cut off at the token cap is unusable: its text stops mid-sentence
		// and its tool-call arguments stop mid-JSON, which either fails to parse or,
		// worse, parses into a plausible but wrong edit. Never act on one - retry
		// the round with more room, and give up loudly if that is still not enough.
		// Where the window is known, the extra room is capped at what is actually
		// left in it, so the retry cannot ask for a reply the model has no room to
		// write.
		const retryTokens = () =>
			usableWindow !== undefined
				? Math.max(roundTokens, Math.min(roundTokens * 2, usableWindow - estimated))
				: roundTokens * 2;
		// An endpoint that refuses a round carrying images gets it once more
		// without them, and no images for the rest of the turn.
		const firstRound = async () => {
			try {
				return await round(roundTokens);
			} catch (err) {
				if (imagesSent === 0 || imagesRefused || !refusedImages(err, p.claude)) throw err;
				imagesRefused = true;
				logEvent('info', 'assistant.images_refused', { userId: req.userId, model: p.model });
				withoutImages(messages);
				// The images are gone from every later request, so the context
				// guard stops counting them. A round that concluded only because
				// they did not fit goes on with its tools.
				const count = () =>
					conversationTokens(messages, estimateTokens, uncappedImages(p.providerId));
				if (nudged) {
					messages.pop();
					if (count() + roundTokens <= usableWindow!) {
						stopped = overBudget ? 'budget' : undefined;
						concluding = overBudget;
					} else {
						messages.push({ role: 'user', content: CONTEXT_NUDGE });
					}
				}
				estimated = count();
				return await round(roundTokens);
			}
		};
		let response = await firstRound();
		if (response.finishReason === 'length') {
			const tokens = retryTokens();
			response = await round(tokens);
			if (response.finishReason === 'length') {
				throw new Error(
					`The model's reply was cut off at the ${tokens} token limit, twice in a row. Nothing was applied. Raise the role's Longest reply in its Tune window under Account, Assistant.`
				);
			}
		}
		if (response.finishReason === 'refusal') throw new ReplyRefusedError();
		if (response.finishReason === 'paused') {
			pauses += 1;
			if (pauses > MAX_PAUSE_RESUMES) throw new Error(PAUSED_MESSAGE);
			if (req.mayResend && !req.mayResend()) throw new Error(PAUSED_MESSAGE);
			pausedText += response.content;
			push({ role: 'assistant', content: response.content, raw: response.raw });
			continue;
		}
		// A concluding round's answer is final. Some endpoints emit tool calls even
		// under tool_choice none; dispatching them would restart a loop that has
		// already been stopped, so they are ignored.
		if (!p.tools || concluding || response.toolCalls.length === 0) {
			return { content: pausedText + response.content, surfaces, notes, usage, stopped };
		}
		pausedText = '';
		pauses = 0;

		push({
			role: 'assistant',
			content: response.content,
			toolCalls: response.toolCalls,
			raw: response.raw
		});
		for (const call of response.toolCalls) {
			calls += 1;
			if (calls > p.toolBudget) overBudget = true;
			const outcome: ToolOutcome =
				calls > p.toolBudget
					? { result: 'Tool-call budget reached; answer with what you have.', staged: false }
					: await dispatchToolCall(p.toolContext!, call);
			notes += outcome.noteCount ?? (outcome.note ? 1 : 0);
			progress.notes = notes;
			if (outcome.surface?.type === 'proposal') {
				surfaces.push({ type: 'proposal', proposal: outcome.surface.proposal });
			} else if (outcome.surface?.type === 'suggested') {
				// One card for the turn, counting every entry it suggested.
				const suggested = surfaces.find((s) => s.type === 'suggested');
				if (suggested) suggested.count += 1;
				else surfaces.push({ type: 'suggested', count: 1, href: outcome.surface.href });
			}
			logEvent('info', 'assistant.tool', {
				userId: req.userId,
				tool: call.name,
				staged: outcome.staged
			});
			let content = outcome.result;
			let images: ImagePart[] | undefined;
			if (outcome.image) {
				if (imagesRefused) content += `\n${IMAGES_REFUSED_NOTE}`;
				else if (imagesSent >= MAX_IMAGES_PER_TURN) content += `\n${IMAGES_CAPPED_NOTE}`;
				else if (imageBytes + outcome.image.data.length > MAX_IMAGE_BYTES_PER_TURN) {
					content += `\n${IMAGES_TOO_LARGE_NOTE}`;
				} else {
					images = [outcome.image];
					imagesSent += 1;
					imageBytes += outcome.image.data.length;
				}
			}
			push({ role: 'tool', content, toolCallId: call.id, ...(images ? { images } : {}) });
		}
	}
}

export async function* stream(
	db: Database,
	req: GatewayRequest,
	deps: GatewayDeps = {}
): AsyncGenerator<StreamEvent> {
	const prepared = await prepare(db, req, deps);
	logEvent('info', 'assistant.stream', {
		userId: req.userId,
		role: req.role,
		model: prepared.model,
		tools: Boolean(prepared.tools)
	});
	// A tool-using turn resolves its rounds buffered (tool results interleave
	// with generation), then emits the final answer; a plain turn streams live.
	if (prepared.tools) {
		const { content, surfaces, stopped } = await runAgent(db, prepared, req);
		if (content) yield { type: 'token', text: content };
		for (const surface of surfaces) yield surface;
		if (stopped) yield { type: 'stopped', reason: stopped };
		yield { type: 'done' };
		return;
	}
	// The usage frame is the gateway's to log, not the client's to render. The
	// row is written in finally: a caller stops reading at done or error, and a
	// cancel throws, and every one of those still sent a request.
	let usage: TokenUsage | undefined;
	try {
		for await (const event of prepared.provider.chatStream(
			{
				model: prepared.model,
				messages: prepared.messages,
				maxTokens: prepared.maxTokens,
				tuning: prepared.tuning,
				extraParams: prepared.extraParams,
				webSearch: prepared.webSearch,
				cacheTtl: prepared.cacheTtl
			},
			prepared.conn,
			prepared.http,
			req.signal
		)) {
			if (event.type === 'usage') {
				usage = event.usage;
				continue;
			}
			// A declined reply ends as an error and the caller does not keep it. A
			// paused one ends as done: the stream cannot resume it, and its text was
			// paid for, so the writer keeps what arrived.
			if (event.type === 'done' && event.finishReason === 'refusal') {
				yield { type: 'error', message: REFUSED_STREAM_MESSAGE };
				return;
			}
			yield event;
		}
	} finally {
		await recordUsage(db, prepared, req, prepared.messages, usage);
	}
}

// What a buffered run produced. Most callers want the text only (complete);
// the review runs also need how many notes it staged, which the agent loop
// already sees as the tool calls resolve.
export type CompletionResult = {
	content: string;
	notes: number;
	// Set when the agent loop had to withdraw its tools before the model was
	// done: 'budget' for the tool-call ceiling, 'context' for the window guard.
	stopped?: 'context' | 'budget';
	// Which model answered, and the token counts of every request this run made,
	// summed. Together they let a caller price what the run cost (see spend.ts);
	// usage is absent when the endpoint reported no counts.
	model: string;
	usage?: TokenUsage;
	// Set when the reply stopped at the token cap, so its text is incomplete.
	// Only the plain path reports it; the agent loop retries a cut-off round
	// and throws if it is cut off again.
	cutOff?: boolean;
};

export async function complete(
	db: Database,
	req: GatewayRequest,
	deps: GatewayDeps = {}
): Promise<string> {
	return (await completeDetailed(db, req, deps)).content;
}

export async function completeDetailed(
	db: Database,
	req: GatewayRequest,
	deps: GatewayDeps = {}
): Promise<CompletionResult> {
	const prepared = await prepare(db, req, deps);
	logEvent('info', 'assistant.complete', {
		userId: req.userId,
		role: req.role,
		model: prepared.model,
		tools: Boolean(prepared.tools)
	});
	// Buffered callers have no stream to carry staged surfaces; the proposals
	// surface only on the streaming chat path.
	if (prepared.tools) {
		const { content, notes, usage, stopped } = await runAgent(db, prepared, req);
		return { content, notes, usage, stopped, model: prepared.model };
	}
	const messages = [...prepared.messages];
	let usage: TokenUsage | undefined;
	let content = '';
	for (let pauses = 0; ; pauses += 1) {
		const response = await respondWithRetry(db, prepared, req, {
			model: prepared.model,
			messages,
			maxTokens: prepared.maxTokens,
			tuning: prepared.tuning,
			extraParams: prepared.extraParams,
			webSearch: prepared.webSearch,
			cacheTtl: prepared.cacheTtl
		});
		await recordUsage(db, prepared, req, messages, response.usage);
		usage = addUsage(addUsage(usage, response.failedUsage), response.usage);
		content += response.content;
		if (response.finishReason === 'refusal') throw new ReplyRefusedError();
		if (response.finishReason === 'paused') {
			if (pauses >= MAX_PAUSE_RESUMES) throw new Error(PAUSED_MESSAGE);
			// A resume is one more billed request, so the caller's ceiling is
			// asked here as it is before a retry.
			if (req.mayResend && !req.mayResend()) throw new Error(PAUSED_MESSAGE);
			messages.push({ role: 'assistant', content: response.content, raw: response.raw });
			continue;
		}
		return {
			content,
			notes: 0,
			usage,
			model: prepared.model,
			cutOff: response.finishReason === 'length'
		};
	}
}
