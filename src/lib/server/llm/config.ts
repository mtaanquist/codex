import { and, eq, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { connectionProfiles, stories, universes, users } from '../db/schema.ts';
import {
	normaliseProfileModels,
	normaliseProfileSettings,
	resolveUseProfile,
	useProfile,
	type Profile,
	type ProfileModel,
	type ProfileModels
} from '../connection-profiles.ts';
import { normaliseAssistantName, normalisePersona, type Persona } from './prompts/persona.ts';
import { adapterKind, normaliseProviderId, type ProviderId } from './providers/presets.ts';
import { suggestedModel } from './providers/model-guide.ts';
import {
	RESERVED_PARAM_KEYS,
	reservedParamKeys,
	reservedParamsMessage
} from '../../reserved-params.ts';
import {
	ASSISTANT_ROLES,
	EFFORT_LEVELS,
	MAX_REPLY_TOKENS,
	MAX_TEMPERATURE,
	claudeEffort,
	modelTakesEffort,
	resolveRoleModel,
	type AssistantRole,
	type EffortLevel,
	type ExtraParams,
	type RoleTuning,
	type TuningMap
} from '../../assistant-tuning.ts';
import type { ChatModelInfo, ChatModelSettings } from '../../assistant-chat.ts';
import type { TokenPrice } from '../../assistant-cost.ts';

// The Assistant's per-account and per-story configuration. The reserved
// users.llm_config and stories.llm_config jsonb columns hold this; both are
// inert {} until the writer configures the Assistant. Everything is optional on
// disk and normalised on read, the way preferences.ts treats its column.
//
// The account config is the source of truth (endpoint, key, budget, master
// switch); a story may only ever subtract - mute the Assistant, or pick a
// different model. A per-story override never lights the Assistant up when the
// account master is off; account-off is dark everywhere.

// The roles, the effort levels, and the bounds on each tuning value live in
// #lib/assistant-tuning, which the settings page can import too; re-exported
// here so server callers keep one import. 'utility' was added after the other
// four, so an older config has no utility model; pickModel's fallback keeps
// those accounts on the chat model, exactly as before.
export { ASSISTANT_ROLES, EFFORT_LEVELS };
export type { AssistantRole, EffortLevel, ExtraParams, RoleTuning, TuningMap };

export type ModelMap = Partial<Record<AssistantRole, string>>;

// The fields an adapter owns, which a stored parameter may never rewrite, live
// in #lib/reserved-params, which the settings page can check them with too.
// Re-exported here so callers of the config keep one import.
export { RESERVED_PARAM_KEYS, reservedParamKeys };

export function normaliseExtraParams(raw: unknown): ExtraParams | undefined {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
	const out: ExtraParams = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!key.trim() || (RESERVED_PARAM_KEYS as readonly string[]).includes(key)) continue;
		if (value === undefined) continue;
		out[key] = value;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function normaliseTuning(raw: unknown): TuningMap {
	const out: TuningMap = {};
	if (raw && typeof raw === 'object') {
		for (const role of ASSISTANT_ROLES) {
			const value = (raw as Record<string, unknown>)[role];
			if (!value || typeof value !== 'object') continue;
			const tuning: RoleTuning = {};
			const { thinking, effort, temperature, maxTokens, extraParams } = value as {
				thinking?: unknown;
				effort?: unknown;
				temperature?: unknown;
				maxTokens?: unknown;
				extraParams?: unknown;
			};
			if (thinking === true || thinking === false) tuning.thinking = thinking;
			if (typeof effort === 'string' && (EFFORT_LEVELS as readonly string[]).includes(effort)) {
				tuning.effort = effort as EffortLevel;
			}
			if (typeof temperature === 'number' && Number.isFinite(temperature)) {
				tuning.temperature = Math.min(Math.max(temperature, 0), MAX_TEMPERATURE);
			}
			if (typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens >= 1) {
				tuning.maxTokens = Math.min(Math.floor(maxTokens), MAX_REPLY_TOKENS);
			}
			const extras = normaliseExtraParams(extraParams);
			if (extras) tuning.extraParams = extras;
			if (Object.keys(tuning).length > 0) out[role] = tuning;
		}
	}
	return out;
}

// How many tools the Assistant is offered on a tool-enabled turn. 'full' offers
// the whole default catalogue; 'minimal' offers the three that matter most, for
// endpoints running a smaller local model that handles many tool schemas badly.
export const TOOL_PROFILES = ['full', 'minimal'] as const;
export type ToolProfile = (typeof TOOL_PROFILES)[number];

function normaliseToolProfile(raw: unknown): ToolProfile {
	return raw === 'minimal' ? 'minimal' : 'full';
}

// What the Assistant runs with, read from two places: users.llm_config holds
// what belongs to the use (the switch, the name and tone, the lookups and the
// spend caps) and, under byProfile[profile id], the picks made for each
// Assistant profile (role models, tuning, tool profile); the profile the
// account points at (users.assistant_profile_id, see connection-profiles.ts)
// holds the connection, its settings and what is known of its models. The
// connection fields stored in llm_config before profiles stay there, unread.
export type StoredAccountConfig = {
	// The master kill switch (the opt-in). Off by default; the writer flips it on
	// once and the Assistant becomes available across their stories.
	enabled: boolean;
	// The Assistant's display name and tone preset - a little personality. Both
	// cosmetic-to-the-task: the name is shown in the UI, the persona nudges tone.
	assistantName: string;
	persona: Persona;
	// The Assistant profile the account points at; null when none, and then
	// the provider is 'custom' with no endpoint.
	profileId: string | null;
	provider: ProviderId;
	endpoint: string;
	// A usable key is saved on the profile (see useProfile).
	hasKey: boolean;
	models: ModelMap;
	// Per-role thinking, effort, temperature, reply length and extra parameters;
	// each adapter reads the ones it can act on.
	tuning: TuningMap;
	// Extra request fields for every role, merged into the body the
	// OpenAI-compatible adapter sends. A role's own extras lay over these.
	extraParams?: ExtraParams;
	// Let the provider run its own web search (the Claude API's server-side
	// tool). Off unless the writer turns it on, and even then only on a universe
	// marked as an established published setting, where canon is the thing a
	// search can settle. The search runs on the provider's servers, so it adds
	// no outbound traffic of Codex's own.
	webSearch: boolean;
	// The most tool calls the Assistant may make in one turn. Stored under the
	// toolCallLimit key: the older toolCallBudget key was written on every save
	// while no screen could set it, so it only ever holds the old default and is
	// ignored rather than rewritten.
	toolCallBudget: number;
	// The tool calls a focused or full review pass gets for each area it checks
	// (see focusedPassBudget). Written only once the writer sets it.
	reviewAreaBudget: number;
	// Which tools a tool-enabled turn offers (see TOOL_PROFILES).
	toolProfile: ToolProfile;
	// Capabilities stored with the profile; set by hand for an endpoint that
	// cannot stream or call tools.
	supportsStreaming?: boolean;
	supportsTools?: boolean;
	// Per-token USD prices, from the profile's models. modelPricing is what the
	// last model discovery reported (OpenRouter reports prices), modelPricingManual
	// what the writer typed, which always wins. A model in neither map has no
	// known price.
	modelPricing?: ModelPricing;
	modelPricingManual?: ModelPricing;
	// How long Claude keeps a cached prompt prefix: five minutes unless the
	// writer chose an hour. Only the Anthropic adapter reads it.
	cacheTtl: CacheTtl;
	// Context windows in tokens, per model id: the last discovery's, and the
	// writer's own, which always win, because a local server's operative window
	// is what it was launched with, not what the model card claims.
	modelContext?: ModelContextMap;
	modelContextManual?: ModelContextMap;
	// The models the writer marked as able to read images, by model id. Only
	// those are handed gallery images by get_entity_image; any other model gets
	// the caption and description. Set by hand: no endpoint reports it reliably.
	modelVision?: ModelVisionMap;
	// The most one background review run may spend before it stops at the next
	// scene boundary, in USD. Absent means no ceiling. Only meaningful when the
	// model has a price in modelPricing; without one a run cannot be priced, and
	// says so rather than stopping or carrying on silently.
	spendCapUsd?: number;
	// What a pre-flight estimate has to reach before the confirm step turns into
	// a warning, in USD. Absent means the default below.
	spendWarnUsd?: number;
};

// The estimate warns above this when the writer has set no figure of their own.
export const DEFAULT_SPEND_WARN_USD = 2;

function normaliseUsd(raw: unknown): number | undefined {
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? value : undefined;
}

export type ModelContextMap = Record<string, number>;

export type ModelVisionMap = Record<string, true>;

export function normaliseVision(raw: unknown): ModelVisionMap | undefined {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
	const out: ModelVisionMap = Object.create(null);
	for (const [model, value] of Object.entries(raw as Record<string, unknown>)) {
		if (model === '__proto__') continue;
		if (value === true && model.trim()) out[model] = true;
	}
	return Object.keys(out).length > 0 ? { ...out } : undefined;
}

/** Whether the writer marked this model as able to read images. */
export function modelReadsImages(config: { modelVision?: ModelVisionMap }, model: string): boolean {
	return config.modelVision?.[model] === true;
}

export type ModelPricing = Record<string, TokenPrice>;

export const CACHE_TTLS = ['5m', '1h'] as const;
export type CacheTtl = (typeof CACHE_TTLS)[number];

export function normaliseCacheTtl(raw: unknown): CacheTtl {
	return raw === '1h' ? '1h' : '5m';
}

// A price is kept only when both halves are real, non-negative numbers: a
// negative or half-entered price would make a run look cheaper than it is.
export function normalisePricing(raw: unknown): ModelPricing | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	// No prototype, so a model named constructor is a plain key; __proto__
	// is dropped (SvelteKit cannot send it to the page).
	const out: ModelPricing = Object.create(null);
	for (const [model, value] of Object.entries(raw as Record<string, unknown>)) {
		if (model === '__proto__' || !value || typeof value !== 'object') continue;
		const { prompt, completion, cacheRead, webSearch } = value as {
			prompt?: unknown;
			completion?: unknown;
			cacheRead?: unknown;
			webSearch?: unknown;
		};
		if (typeof prompt !== 'number' || typeof completion !== 'number') continue;
		if (!Number.isFinite(prompt) || !Number.isFinite(completion)) continue;
		if (prompt < 0 || completion < 0) continue;
		// A cache read price that is not a real figure is dropped, leaving the
		// provider's rate (see cacheReadRate) rather than the price.
		const read =
			typeof cacheRead === 'number' && Number.isFinite(cacheRead) && cacheRead >= 0
				? { cacheRead }
				: {};
		// Likewise a search fee, leaving WEB_SEARCH_FEE_USD.
		const search =
			typeof webSearch === 'number' && Number.isFinite(webSearch) && webSearch >= 0
				? { webSearch }
				: {};
		out[model] = { prompt, completion, ...read, ...search };
	}
	return Object.keys(out).length > 0 ? { ...out } : undefined;
}

// The prices everything downstream reads: the discovered snapshot with the
// writer's own entries laid over it.
export function effectivePricing(config: {
	modelPricing?: ModelPricing;
	modelPricingManual?: ModelPricing;
}): ModelPricing | undefined {
	const merged = { ...(config.modelPricing ?? {}), ...(config.modelPricingManual ?? {}) };
	return Object.keys(merged).length > 0 ? merged : undefined;
}

// One field of the profile's models as a map by model id, or undefined when
// no model has it.
function modelField<T>(
	models: ProfileModels,
	key: keyof ProfileModel
): Record<string, T> | undefined {
	const out = Object.fromEntries(
		Object.entries(models).flatMap(([id, model]) =>
			model[key] === undefined ? [] : [[id, model[key] as T]]
		)
	);
	return Object.keys(out).length > 0 ? out : undefined;
}

export function normaliseContext(raw: unknown): ModelContextMap | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const out: ModelContextMap = Object.create(null);
	for (const [model, value] of Object.entries(raw as Record<string, unknown>)) {
		const tokens = Number(value);
		if (model !== '__proto__' && Number.isFinite(tokens) && tokens > 0)
			out[model] = Math.floor(tokens);
	}
	return Object.keys(out).length > 0 ? { ...out } : undefined;
}

// Stored in stories.llm_config: a mute, and under byProfile[profile id] the
// models picked for each of the owner's Assistant profiles (as on universes).
export type StoredStoryOverride = {
	enabled?: false;
};

export const DEFAULT_TOOL_BUDGET = 20;
export const MAX_TOOL_BUDGET = 100;
export const DEFAULT_REVIEW_AREA_BUDGET = 64;
export const MIN_REVIEW_AREA_BUDGET = 16;
export const MAX_REVIEW_AREA_BUDGET = 100;

function normaliseModels(raw: unknown): ModelMap {
	const out: ModelMap = {};
	if (raw && typeof raw === 'object') {
		for (const role of ASSISTANT_ROLES) {
			const value = (raw as Record<string, unknown>)[role];
			if (typeof value === 'string' && value.trim()) out[role] = value.trim();
		}
	}
	return out;
}

function normaliseBudget(raw: unknown): number {
	if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return DEFAULT_TOOL_BUDGET;
	return Math.min(Math.floor(raw), MAX_TOOL_BUDGET);
}

export function normaliseReviewAreaBudget(raw: unknown): number {
	if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
		return DEFAULT_REVIEW_AREA_BUDGET;
	}
	return Math.max(MIN_REVIEW_AREA_BUDGET, Math.min(Math.floor(raw), MAX_REVIEW_AREA_BUDGET));
}

export function normaliseCapability(raw: unknown): boolean | undefined {
	return raw === true ? true : raw === false ? false : undefined;
}

function asRecord(raw: unknown): Record<string, unknown> {
	return raw && typeof raw === 'object' && !Array.isArray(raw)
		? (raw as Record<string, unknown>)
		: {};
}

// The Assistant profile as the account reads it, without its key.
// hasKey is left out where nothing reads it (a save's patch, resolveLlmConfig).
type AccountProfile = Pick<Profile, 'id' | 'provider' | 'endpoint' | 'models' | 'settings'> & {
	hasKey?: boolean;
};

function normaliseAccount(
	raw: Record<string, unknown>,
	profile: AccountProfile | null
): StoredAccountConfig {
	const picks = profile ? asRecord(asRecord(raw.byProfile)[profile.id]) : {};
	const settings = profile?.settings ?? {};
	const models = profile?.models ?? {};
	const provider = normaliseProviderId(profile?.provider);
	// The Anthropic API always streams and calls tools, so a manual opt-out
	// never disables surfaces there.
	const claude = adapterKind(provider) === 'anthropic';
	return {
		enabled: raw.enabled === true,
		assistantName: normaliseAssistantName(raw.assistantName),
		persona: normalisePersona(raw.persona),
		profileId: profile?.id ?? null,
		provider,
		endpoint: profile?.endpoint ?? '',
		hasKey: profile?.hasKey ?? false,
		models: normaliseModels(picks.models),
		tuning: normaliseTuning(picks.tuning),
		extraParams: settings.extraParams,
		webSearch: settings.webSearch === true,
		toolCallBudget: normaliseBudget(raw.toolCallLimit),
		reviewAreaBudget: normaliseReviewAreaBudget(raw.reviewAreaBudget),
		toolProfile: normaliseToolProfile(picks.toolProfile),
		supportsStreaming: claude || settings.supportsStreaming,
		supportsTools: claude || settings.supportsTools,
		modelPricing: modelField(models, 'price'),
		modelPricingManual: modelField(models, 'priceManual'),
		cacheTtl: normaliseCacheTtl(settings.cacheTtl),
		modelContext: modelField(models, 'context'),
		modelContextManual: modelField(models, 'contextManual'),
		modelVision: modelField(models, 'vision'),
		spendCapUsd: normaliseUsd(raw.spendCapUsd),
		spendWarnUsd: normaliseUsd(raw.spendWarnUsd)
	};
}

function normaliseOverride(raw: Record<string, unknown>): StoredStoryOverride {
	// Only a mute is meaningful; a story cannot turn the Assistant on.
	return raw.enabled === false ? { enabled: false } : {};
}

// The gate every surface checks (see assistant.md "Gating and discoverability").
// Pure, so the truth table is easy to pin down in tests.
export type AssistantGate = {
	// An endpoint is set on the account.
	configured: boolean;
	// Configured and the master switch on.
	accountEnabled: boolean;
	// The Assistant tab is shown (per-story on/off lives here). Same condition as
	// accountEnabled; the tab stays even on a muted story, to un-mute.
	tabEnabled: boolean;
	// The in-editor and in-menu surfaces, and any actual generation, are live:
	// configured, account on, and this story not muted.
	surfacesEnabled: boolean;
};

export function assistantGate(
	account: StoredAccountConfig,
	override?: StoredStoryOverride
): AssistantGate {
	const configured = account.endpoint.length > 0;
	const accountEnabled = configured && account.enabled;
	const storyMuted = override?.enabled === false;
	return {
		configured,
		accountEnabled,
		tabEnabled: accountEnabled,
		surfacesEnabled: accountEnabled && !storyMuted
	};
}

// What the editor page load needs to decide what Assistant UI to render, with
// no key decryption: whether the tab shows, whether the in-editor surfaces are
// live, whether this story is muted, and the Assistant's display name for the
// tab. Mirrors the gate (see assistantGate) for the layout, the way the asset
// config feeds the pages that hide asset-backed features.
export type AssistantLayout = {
	tabEnabled: boolean;
	surfacesEnabled: boolean;
	muted: boolean;
	name: string;
};

export async function assistantLayout(
	db: Database,
	userId: string,
	storyId?: string
): Promise<AssistantLayout> {
	const account = await accountLlmConfig(db, userId);
	const override = storyId ? await storyOverride(db, storyId) : undefined;
	const gate = assistantGate(account, override);
	return {
		tabEnabled: gate.tabEnabled,
		surfacesEnabled: gate.surfacesEnabled,
		// The tab stays on a muted story to un-mute; tabEnabled-but-not-surfaces is
		// exactly the muted state (account on, this story off).
		muted: gate.tabEnabled && !gate.surfacesEnabled,
		// A blank name is allowed at rest; the surfaces show a default label.
		name: account.assistantName || 'Assistant'
	};
}

async function rawAccount(db: Database, userId: string): Promise<Record<string, unknown>> {
	const [row] = await db
		.select({ llmConfig: users.llmConfig })
		.from(users)
		.where(eq(users.id, userId));
	return asRecord(row?.llmConfig);
}

export async function accountLlmConfig(db: Database, userId: string): Promise<StoredAccountConfig> {
	const [raw, profile] = await Promise.all([
		rawAccount(db, userId),
		useProfile(db, userId, 'assistant')
	]);
	return normaliseAccount(raw, profile);
}

async function storyOverride(db: Database, storyId: string): Promise<StoredStoryOverride> {
	const [row] = await db
		.select({ llmConfig: stories.llmConfig })
		.from(stories)
		.where(eq(stories.id, storyId));
	return normaliseOverride((row?.llmConfig ?? {}) as Record<string, unknown>);
}

// What a request is about, for the settings that can differ by universe and
// story. A story brings its own universe; universeId is for work with no one
// story (a universe chat, a pass over a universe's entries, a character arc).
export type LlmScope = { storyId?: string; universeId?: string };

// The models picked on a universe or a story for one Assistant profile.
function profileModels(column: AnyColumn, profileId: string | null): SQL<unknown> {
	return profileId
		? sql<unknown>`${column} -> 'byProfile' -> ${profileId}::text -> 'models'`
		: sql<unknown>`null`;
}

// What a scope adds to the account's settings: the story's mute, and the
// models chosen on the story and on its universe for the profile in use
// (each empty when nothing is set there; a pick made for another profile is
// kept for it, not read). The universe is the story's own when a story is
// given. Models count only from the user's own story and universe; the mute
// is read whoever owns the story, since it can only switch things off.
async function scopeOverrides(
	db: Database,
	userId: string,
	scope: LlmScope,
	profileId: string | null
): Promise<{ override?: StoredStoryOverride; universe: ModelMap; story: ModelMap }> {
	const universeModels = profileModels(universes.llmConfig, profileId);
	if (scope.storyId) {
		const [row] = await db
			.select({
				llmConfig: stories.llmConfig,
				storyModels: profileModels(stories.llmConfig, profileId),
				universeModels,
				storyOwner: stories.ownerId,
				universeOwner: universes.ownerId
			})
			.from(stories)
			.innerJoin(universes, eq(universes.id, stories.universeId))
			.where(eq(stories.id, scope.storyId));
		return {
			override: normaliseOverride(asRecord(row?.llmConfig)),
			universe: row?.universeOwner === userId ? normaliseModels(row.universeModels) : {},
			story: row?.storyOwner === userId ? normaliseModels(row.storyModels) : {}
		};
	}
	if (!scope.universeId) return { universe: {}, story: {} };
	const [row] = await db
		.select({ universeModels })
		.from(universes)
		.where(and(eq(universes.id, scope.universeId), eq(universes.ownerId, userId)));
	return { universe: normaliseModels(row?.universeModels), story: {} };
}

// The models chosen on the universe and on the story, for the settings pages.
// The universe's and story's picks for the given Assistant profile of the
// account (StoredAccountConfig.profileId).
export async function scopeModels(
	db: Database,
	userId: string,
	scope: LlmScope,
	profileId: string | null
): Promise<{ universe: ModelMap; story: ModelMap }> {
	const { universe, story } = await scopeOverrides(db, userId, scope, profileId);
	return { universe, story };
}

// The most specific choice wins, role by role: the story's, then the
// universe's, then the account's. A role's tuning stays the account's.
export function layerModels(account: ModelMap, universe: ModelMap, story: ModelMap): ModelMap {
	return { ...account, ...universe, ...story };
}

// What the gateway runs with: the account config merged with the story override
// (story models win, the override can only mute), the key decrypted. The key is
// plaintext here and must not leave the server.
export type ResolvedConfig = {
	assistantName: string;
	persona: Persona;
	// The Assistant profile the request runs on (see StoredAccountConfig),
	// recorded on its usage row.
	profileId?: string | null;
	provider: ProviderId;
	endpoint: string;
	apiKey: string;
	models: ModelMap;
	tuning: TuningMap;
	extraParams?: ExtraParams;
	webSearch: boolean;
	toolCallBudget: number;
	reviewAreaBudget: number;
	toolProfile: ToolProfile;
	supportsStreaming?: boolean;
	supportsTools?: boolean;
	// Context windows per model id: the discovered snapshot with the writer's own
	// entries laid over it. A model missing here has an unknown window.
	modelContext: ModelContextMap;
	// The models marked as able to read images (see StoredAccountConfig).
	modelVision?: ModelVisionMap;
	// Per-token prices for the runs that price what they spend: the discovered
	// snapshot with the writer's own entries laid over it. A model missing from
	// it has no known price at all.
	modelPricing?: ModelPricing;
	cacheTtl: CacheTtl;
	spendCapUsd?: number;
	spendWarnUsd?: number;
};

export type Resolved = {
	gate: AssistantGate;
	config: ResolvedConfig;
};

// scope is a story id, or a story and/or a universe (see LlmScope).
export async function resolveLlmConfig(
	db: Database,
	userId: string,
	scope?: string | LlmScope
): Promise<Resolved> {
	const where: LlmScope = typeof scope === 'string' ? { storyId: scope } : (scope ?? {});
	const [raw, profile] = await Promise.all([
		rawAccount(db, userId),
		resolveUseProfile(db, userId, 'assistant')
	]);
	const account = normaliseAccount(raw, profile);
	const chosen = await scopeOverrides(db, userId, where, account.profileId);
	const gate = assistantGate(account, chosen.override);
	return {
		gate,
		config: {
			assistantName: account.assistantName,
			persona: account.persona,
			profileId: account.profileId,
			provider: account.provider,
			endpoint: account.endpoint,
			apiKey: profile?.apiKey ?? '',
			models: layerModels(account.models, chosen.universe, chosen.story),
			tuning: account.tuning,
			extraParams: account.extraParams,
			webSearch: account.webSearch,
			toolCallBudget: account.toolCallBudget,
			reviewAreaBudget: account.reviewAreaBudget,
			toolProfile: account.toolProfile,
			supportsStreaming: account.supportsStreaming,
			supportsTools: account.supportsTools,
			modelContext: { ...(account.modelContext ?? {}), ...(account.modelContextManual ?? {}) },
			modelVision: account.modelVision,
			modelPricing: effectivePricing(account),
			cacheTtl: account.cacheTtl,
			spendCapUsd: account.spendCapUsd,
			spendWarnUsd: account.spendWarnUsd
		}
	};
}

// The model a role runs on; see resolveRoleModel for the order.
export function pickModel(config: ResolvedConfig, role: AssistantRole): string {
	return resolveRoleModel(config.models, role, suggestedModel(config.provider, role));
}

// A chat's own model and effort (the composer's model chip) laid over a role.
// Effort is a Claude setting, so any other provider or model drops it.
export function withRoleOverride(
	config: ResolvedConfig,
	role: AssistantRole,
	override: ChatModelSettings | undefined
): ResolvedConfig {
	const model = override?.model;
	const models = model ? { ...config.models, [role]: model } : config.models;
	// Only a Claude model that takes an effort level gets one; others reject it,
	// so a model picked for the chat also drops the account's effort for it.
	const takesEffort =
		adapterKind(config.provider) === 'anthropic' &&
		modelTakesEffort(resolveRoleModel(models, role, suggestedModel(config.provider, role)));
	const effort = takesEffort ? override?.effort : undefined;
	if (!model && !effort) return config;
	// The role's tuning (output cap, temperature, extra parameters) was set for
	// its own model, so another model starts from the defaults.
	const swapped = model !== undefined && model !== pickModel(config, role);
	let roleTuning = swapped ? {} : config.tuning[role];
	if (effort) roleTuning = { ...roleTuning, effort };
	else if (!takesEffort && roleTuning?.effort) {
		roleTuning = { ...roleTuning };
		delete roleTuning.effort;
	}
	return { ...config, models, tuning: { ...config.tuning, [role]: roleTuning } };
}

// What the composer's model chip shows when a chat has no setting of its own.
export function chatModelInfo(config: ResolvedConfig): ChatModelInfo {
	const model = pickModel(config, 'chat');
	const claude = adapterKind(config.provider) === 'anthropic';
	return {
		model,
		effort:
			claude && modelTakesEffort(model)
				? (claudeEffort('chat', model, config.tuning.chat) ?? null)
				: null,
		claude
	};
}

// The context window of the model this role runs on, in tokens; undefined when
// neither discovery nor the writer has supplied one.
export function modelContextWindow(
	config: ResolvedConfig,
	role: AssistantRole
): number | undefined {
	return config.modelContext[pickModel(config, role)];
}

// The extra request fields for a role: the account-wide object with the role's
// own laid over it, key by key, so a role can add to or replace a single
// parameter without restating the rest. Undefined when neither is set, which is
// what keeps a request byte-identical to one from before this existed.
export function roleExtraParams(
	config: ResolvedConfig,
	role: AssistantRole
): ExtraParams | undefined {
	const account = config.extraParams;
	const own = config.tuning[role]?.extraParams;
	if (!account && !own) return undefined;
	return { ...account, ...own };
}

// The reply length the writer set for this role, in tokens; undefined leaves
// the surface's own figure in place.
// What a role's reply depends on besides the request: its model, and its
// tuning and extra fields (reply length, thinking, effort). See
// unusableReplyMark.
export function roleReplySettings(config: ResolvedConfig, role: AssistantRole): string {
	return JSON.stringify([
		pickModel(config, role),
		config.tuning[role] ?? {},
		roleExtraParams(config, role) ?? {}
	]);
}

export function roleMaxTokens(config: ResolvedConfig, role: AssistantRole): number | undefined {
	return config.tuning[role]?.maxTokens;
}

// A key-free view for the account settings page; never exposes the key, only
// whether one is set.
export type AccountLlmView = StoredAccountConfig & { configured: boolean };

export async function accountLlmView(db: Database, userId: string): Promise<AccountLlmView> {
	const c = await accountLlmConfig(db, userId);
	return {
		configured: c.endpoint.length > 0,
		enabled: c.enabled,
		assistantName: c.assistantName,
		persona: c.persona,
		profileId: c.profileId,
		provider: c.provider,
		endpoint: c.endpoint,
		hasKey: c.hasKey,
		models: c.models,
		tuning: c.tuning,
		extraParams: c.extraParams,
		webSearch: c.webSearch,
		toolCallBudget: c.toolCallBudget,
		reviewAreaBudget: c.reviewAreaBudget,
		toolProfile: c.toolProfile,
		supportsStreaming: c.supportsStreaming,
		supportsTools: c.supportsTools,
		modelPricing: c.modelPricing,
		modelPricingManual: c.modelPricingManual,
		cacheTtl: c.cacheTtl,
		modelContext: c.modelContext,
		modelContextManual: c.modelContextManual,
		modelVision: c.modelVision,
		spendCapUsd: c.spendCapUsd,
		spendWarnUsd: c.spendWarnUsd
	};
}

// A field left out keeps what is stored when the save is written (the
// partial-save pattern): the stored config is read under a row lock in the
// write's transaction, so a save from one form never writes back another
// form's field as it was before that form's save landed (#1973).
export type SaveAccountInput = {
	enabled?: boolean;
	assistantName?: string;
	persona?: Persona;
	// Kept for the profile in use (byProfile), restored when it is used again.
	models?: ModelMap;
	tuning?: TuningMap;
	toolProfile?: ToolProfile;
	// Stored on the profile in use. Extra request fields; absent keeps what is
	// stored, {} clears it.
	extraParams?: ExtraParams;
	webSearch?: boolean;
	cacheTtl?: CacheTtl;
	// Absent keeps the stored limit (or the default, when none was ever set).
	toolCallBudget?: number;
	// Absent keeps the stored figure (or the default, when none was ever set).
	reviewAreaBudget?: number;
	// The spend ceiling and the estimate's warning threshold, in USD. Absent
	// keeps what is stored; null, zero, or anything unreadable clears it.
	spendCapUsd?: number | null;
	spendWarnUsd?: number | null;
	// The profile the form was shown for ('' for none). When the account
	// points at another one now (switched in another tab), nothing is saved:
	// the form's picks and settings were for that one.
	profileId?: string;
	// Fields worked out from the stored config as it is when the save is
	// written, under the row lock: a save that changes some entries of a map
	// keeps the entries another save wrote meanwhile.
	patch?: (stored: StoredAccountConfig) => Pick<SaveAccountInput, 'models' | 'tuning'>;
};

export function originOf(endpoint: string): string {
	try {
		return new URL(endpoint).origin;
	} catch {
		return endpoint;
	}
}

// stale says the form was shown for another profile than the one in use
// now, so the page should load the stored settings.
// elsewhere: the save was shown for another profile than the one in use and
// sent only the Assistant's own fields, so it landed; savedSome says whether
// a stored value changed.
export type SaveResult =
	{ ok: true; elsewhere?: { savedSome: boolean } } | { ok: false; reason: string; stale?: true };

// A change of connection the page gave up on before it was written.
export const NOT_CHANGED = 'Not changed, because the request was stopped. Try again.';

const NO_PROFILE = 'Pick a connection for the Assistant first.';

export const OTHER_PROFILE =
	'Not saved, because the Assistant now uses another connection, picked somewhere else such as in another tab. Check the settings and make your change again.';

// The fields saved for the profile in use, as the writer knows them.
const PROFILE_FIELDS: [keyof SaveAccountInput, string][] = [
	['models', 'models'],
	['tuning', 'model settings'],
	['patch', 'models and model settings'],
	['toolProfile', 'tools offered'],
	['extraParams', 'extra request settings'],
	['webSearch', 'web search'],
	['cacheTtl', 'how long repeated text is kept ready']
];

// What a save keeps for the Assistant use whatever the profile.
const ACCOUNT_FIELDS = [
	'enabled',
	'assistantName',
	'persona',
	'toolCallBudget',
	'reviewAreaBudget',
	'spendCapUsd',
	'spendWarnUsd'
] as const;

// A save made for another profile than the one in use: the fields of the
// Assistant use (spend cap, warning, lookups) are still saved, so a safety
// setting is never lost; those for the profile are not, and the reason
// names them. Null when nothing for the profile was sent.
function staleSave(
	input: SaveAccountInput
): { rest: SaveAccountInput; refused: (savedSome: boolean) => SaveResult } | null {
	const notSaved = PROFILE_FIELDS.filter(([key]) => input[key] !== undefined).map(
		([, label]) => label
	);
	if (notSaved.length === 0) return null;
	const rest: SaveAccountInput = { ...input, profileId: undefined };
	for (const [key] of PROFILE_FIELDS) delete rest[key];
	return {
		rest,
		refused: (savedSome) => ({
			ok: false,
			stale: true,
			reason: `Your changes to ${notSaved.join(', ')} were not saved, because the Assistant now uses another connection, picked somewhere else such as in another tab.${savedSome ? ' Your other changes were saved.' : ''} Check the settings and make your change again.`
		})
	};
}

export async function saveAccountLlmConfig(
	db: Database,
	userId: string,
	input: SaveAccountInput
): Promise<SaveResult> {
	return db.transaction(async (tx) => {
		const [row] = await tx
			.select({ llmConfig: users.llmConfig, profileId: users.assistantProfileId })
			.from(users)
			.where(eq(users.id, userId))
			.for('no key update');
		const profileId = row?.profileId ?? null;
		let refused: ((savedSome: boolean) => SaveResult) | null = null;
		if (input.profileId !== undefined && input.profileId !== (profileId ?? '')) {
			const stale = staleSave(input);
			if (stale) ({ rest: input, refused } = stale);
			else refused = (savedSome) => ({ ok: true, elsewhere: { savedSome } });
		}
		const [profile] = profileId
			? await tx
					.select()
					.from(connectionProfiles)
					.where(eq(connectionProfiles.id, profileId))
					.for('update')
			: [];
		const raw = asRecord(row?.llmConfig);
		// The account form posts the lookups per area box as shown, so the
		// default it showed is not taken as a choice: an account that never set
		// one keeps following the default.
		const pinsDefault =
			raw.reviewAreaBudget === undefined && input.reviewAreaBudget === DEFAULT_REVIEW_AREA_BUDGET;
		const stored = profile
			? {
					id: profile.id,
					provider: profile.provider,
					endpoint: profile.endpoint,
					models: normaliseProfileModels('assistant', profile.models),
					settings: normaliseProfileSettings('assistant', profile.settings)
				}
			: null;
		const result = await writeAccountLlmConfig(
			tx,
			userId,
			raw,
			stored,
			pinsDefault ? { ...input, reviewAreaBudget: undefined } : input
		);
		if (!refused || !result.ok) return result;
		// The form posts some boxes as shown, so only a stored change counts.
		const [after] = await tx
			.select({ llmConfig: users.llmConfig })
			.from(users)
			.where(eq(users.id, userId));
		const was = normaliseAccount(raw, null);
		const now = normaliseAccount(asRecord(after?.llmConfig), null);
		return refused(ACCOUNT_FIELDS.some((key) => was[key] !== now[key]));
	});
}

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

// Why a save is refused because the stored connection is not the one the form
// was shown with, or null when it is (or the caller sent none). Embeddings and
// Voice still use it.
export function staleConnection(
	stored: { provider: string; endpoint: string },
	shown: { provider?: unknown; endpoint?: unknown; shownProvider?: string; shownEndpoint?: string }
): string | null {
	const providerMoved =
		shown.shownProvider !== undefined && shown.shownProvider !== stored.provider;
	const endpointMoved =
		shown.shownEndpoint !== undefined && shown.shownEndpoint.trim() !== stored.endpoint;
	if (!providerMoved && !endpointMoved) return null;
	if (shown.provider !== undefined || shown.endpoint !== undefined) {
		return 'Not changed, because the provider or base URL was changed somewhere else, such as in another tab. Check the settings and try again.';
	}
	return providerMoved
		? 'Not saved, because the provider changed. Check the settings and make your change again.'
		: 'Not saved, because the base URL changed. Check the settings and make your change again.';
}

async function writeAccountLlmConfig(
	tx: Tx,
	userId: string,
	raw: Record<string, unknown>,
	profile: AccountProfile | null,
	input: SaveAccountInput
): Promise<SaveResult> {
	const existing = normaliseAccount(raw, profile);
	if (input.patch) input = { ...input, ...input.patch(existing) };
	// A parameter that would rewrite a field the adapter owns is refused rather
	// than dropped, so the writer finds out why it did not take effect.
	const reserved = new Set<string>();
	for (const extras of [
		input.extraParams,
		...ASSISTANT_ROLES.map((role) => input.tuning?.[role]?.extraParams)
	]) {
		if (extras) for (const key of reservedParamKeys(extras)) reserved.add(key);
	}
	if (reserved.size > 0) {
		return { ok: false, reason: reservedParamsMessage([...reserved]) };
	}
	const profileId = existing.profileId;
	const picks = {
		...(input.models === undefined ? {} : { models: normaliseModels(input.models) }),
		...(input.tuning === undefined ? {} : { tuning: normaliseTuning(input.tuning) }),
		...(input.toolProfile === undefined
			? {}
			: { toolProfile: normaliseToolProfile(input.toolProfile) })
	};
	const settings = {
		...(input.extraParams === undefined ? {} : { extraParams: input.extraParams }),
		...(input.webSearch === undefined ? {} : { webSearch: input.webSearch === true }),
		...(input.cacheTtl === undefined ? {} : { cacheTtl: input.cacheTtl })
	};
	const forProfile = Object.keys(picks).length + Object.keys(settings).length > 0;
	if (forProfile && !profileId) {
		return { ok: false, reason: NO_PROFILE };
	}

	const value: Record<string, unknown> = {};
	if (input.enabled !== undefined) value.enabled = input.enabled;
	if (input.assistantName !== undefined) {
		value.assistantName = normaliseAssistantName(input.assistantName);
	}
	if (input.persona !== undefined) value.persona = normalisePersona(input.persona);
	// The limits are written only when the writer set them, the lookups per
	// reply under its own key (see StoredAccountConfig), so an account that
	// never chose one follows the default.
	if (input.toolCallBudget !== undefined) {
		value.toolCallLimit = normaliseBudget(input.toolCallBudget);
	}
	if (input.reviewAreaBudget !== undefined) {
		value.reviewAreaBudget = normaliseReviewAreaBudget(input.reviewAreaBudget);
	}
	// Written as null rather than left out when cleared: a jsonb merge cannot
	// delete a key by omitting it.
	if (input.spendCapUsd !== undefined) value.spendCapUsd = normaliseUsd(input.spendCapUsd) ?? null;
	if (input.spendWarnUsd !== undefined) {
		value.spendWarnUsd = normaliseUsd(input.spendWarnUsd) ?? null;
	}
	// The whole map is written back from what was read under the users row
	// lock (saveAccountLlmConfig), which any other UPDATE of the row waits for,
	// so the other uses' entries (embeddings, merged in SQL) are not lost.
	if (profileId && Object.keys(picks).length > 0) {
		const byProfile = asRecord(raw.byProfile);
		value.byProfile = {
			...byProfile,
			[profileId]: { ...asRecord(byProfile[profileId]), ...picks }
		};
	}
	// A jsonb merge, so any unknown keys (a future config field) survive.
	if (Object.keys(value).length > 0) {
		await tx
			.update(users)
			.set({ llmConfig: sql`${users.llmConfig} || ${JSON.stringify(value)}::jsonb` })
			.where(eq(users.id, userId));
	}
	if (profile && Object.keys(settings).length > 0) {
		await tx
			.update(connectionProfiles)
			.set({
				settings: normaliseProfileSettings('assistant', { ...profile.settings, ...settings }),
				updatedAt: sql`now()`
			})
			.where(eq(connectionProfiles.id, profile.id));
	}
	return { ok: true };
}

// The models picked on a universe or a story, under the owner's Assistant
// profile (see scopeOverrides): {} clears them, so it runs on the account's
// again. Merged in as {byProfile}, nothing while the owner has no profile.
function profileModelsValue(column: AnyColumn, owner: AnyColumn, models: ModelMap): SQL {
	const profileId = sql`(select ${users.assistantProfileId}::text from ${users} where ${users.id} = ${owner})`;
	const byProfile = sql`coalesce(${column} -> 'byProfile', '{}'::jsonb)`;
	const own = sql`(coalesce(${byProfile} -> ${profileId}, '{}'::jsonb) - 'models')`;
	const value = JSON.stringify(Object.keys(models).length > 0 ? { models } : {});
	return sql`jsonb_build_object('byProfile', ${byProfile} || jsonb_build_object(${profileId}, ${own} || ${value}::jsonb))`;
}

// What a save of universe or story picks needs of the owner's Assistant
// profile: one to keep the picks for, and the one the form was shown for
// ('' for none; undefined when the caller names none).
function ownerProfileIs(
	owner: AnyColumn,
	shown: string | undefined,
	picks: boolean
): SQL | undefined {
	const profileId = sql`(select ${users.assistantProfileId}::text from ${users} where ${users.id} = ${owner})`;
	return and(
		shown === undefined ? undefined : sql`coalesce(${profileId}, '') = ${shown}`,
		picks ? sql`${profileId} is not null` : undefined
	);
}

// Why a save of universe or story picks wrote nothing, from the owner's
// Assistant profile now.
async function scopeRefusal(
	owner: Promise<{ profileId: string | null }[]>,
	shown: string | undefined
): Promise<SaveResult> {
	const [row] = await owner;
	return !row?.profileId && !shown
		? { ok: false, reason: NO_PROFILE }
		: { ok: false, reason: OTHER_PROFILE, stale: true };
}

// Replaces the models chosen for a universe; an empty map clears them, so the
// universe runs on the account's again. The caller checks ownership. Nothing
// is saved when the owner has no Assistant profile to keep them for, or it is
// no longer shownProfile (stale, see SaveAccountInput.profileId).
export async function saveUniverseModels(
	db: Database,
	universeId: string,
	models: ModelMap,
	shownProfile?: string
): Promise<SaveResult> {
	const value = profileModelsValue(universes.llmConfig, universes.ownerId, normaliseModels(models));
	const saved = await db
		.update(universes)
		.set({
			llmConfig: sql`${universes.llmConfig} || ${value}`,
			updatedAt: sql`${universes.updatedAt}`
		})
		.where(and(eq(universes.id, universeId), ownerProfileIs(universes.ownerId, shownProfile, true)))
		.returning({ id: universes.id });
	if (saved.length > 0) return { ok: true };
	return scopeRefusal(
		db
			.select({ profileId: users.assistantProfileId })
			.from(universes)
			.innerJoin(users, eq(users.id, universes.ownerId))
			.where(eq(universes.id, universeId)),
		shownProfile
	);
}

// Sets or clears a story's override: a value writes the key, null removes it so
// the story falls back to the account again (the saveStoryPreferences pattern).
// enabled can only be false (mute) or null (clear); a story cannot turn the
// Assistant on against the account master.
export async function saveStoryLlmOverride(
	db: Database,
	storyId: string,
	patch: { enabled?: false | null; models?: ModelMap | null },
	// As in saveUniverseModels.
	shownProfile?: string
): Promise<SaveResult> {
	let expression: SQL =
		patch.enabled === null
			? sql`${stories.llmConfig} - 'enabled'`
			: patch.enabled === false
				? sql`${stories.llmConfig} || '{"enabled":false}'::jsonb`
				: sql`${stories.llmConfig}`;
	if (patch.models !== undefined) {
		const models = normaliseModels(patch.models ?? {});
		expression = sql`(${expression}) || ${profileModelsValue(stories.llmConfig, stories.ownerId, models)}`;
	}
	// Nothing else to write: arcs, enrich reads and chapter summaries are out of
	// date by their request fingerprints, and a mute or an unmute changes the
	// requests of exactly the ones that read this story.
	const saved = await db
		.update(stories)
		.set({ llmConfig: expression })
		.where(
			and(
				eq(stories.id, storyId),
				ownerProfileIs(stories.ownerId, shownProfile, patch.models !== undefined)
			)
		)
		.returning({ id: stories.id });
	if (saved.length > 0) return { ok: true };
	return scopeRefusal(
		db
			.select({ profileId: users.assistantProfileId })
			.from(stories)
			.innerJoin(users, eq(users.id, stories.ownerId))
			.where(eq(stories.id, storyId)),
		shownProfile
	);
}
