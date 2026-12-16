import {
	costTotalPhrase,
	usageRowCostUsd,
	usageTotalPhrase,
	type TokenPrice
} from '../assistant-cost.ts';
import type { Database } from './auth.ts';
import { accountLlmConfig, effectivePricing } from './llm/config.ts';
import { embeddingsSettings } from './llm/embeddings/config.ts';
import { normaliseProviderId, providerPreset } from './llm/providers/presets.ts';
import { recentAssistantUsage, type UsageKind, type UsageSummary } from './llm/usage.ts';
import { recentSpeechUsage } from './tts/usage.ts';

// The account's Usage page: one section per metered source, each with its
// thirty-day totals and a paged list of recent requests, priced on the server
// so the page needs no price list. A new source adds its id, a loader in
// USAGE_LOADERS, and its title on the page; a source that counts something
// other than tokens adds a unit as well.

// The provider an older row recorded, by the name the writer picked it by.
function providerLabel(id: string | null): string | null {
	return id === null ? null : (providerPreset(normaliseProviderId(id))?.label ?? 'Custom endpoint');
}

export type UsageSourceId = 'assistant' | 'embeddings' | 'voice';

// What a source's counts measure. Chat requests count tokens sent and received,
// embeddings only tokens sent, and the voice service characters read.
export type UsageUnit = 'tokens' | 'tokens-sent' | 'characters';

type UsageListRow = {
	id: string;
	// What the request was for: the Assistant role, or 'embeddings'.
	role: string;
	model: string;
	// The connection the request went through: its profile's name,
	// else the provider an older row recorded; null when neither is known.
	connection: string | null;
	promptTokens: number | null;
	completionTokens: number | null;
	estimated: boolean;
	webSearchRequests: number | null;
	// Characters read, for a 'characters' source; null for the others.
	characters: number | null;
	createdAt: Date;
	// Null when the model has no price or the request reported no counts.
	costUsd: number | null;
};

export type UsageSource = {
	id: UsageSourceId;
	unit: UsageUnit;
	page: number;
	hasMore: boolean;
	// characters is 0 for a token source, and the token counts 0 for a
	// 'characters' one.
	totals: UsageSummary['totals'] & { characters: number };
	// The thirty-day cost as a phrase (see usageTotalPhrase), or null.
	costPhrase: string | null;
	rows: UsageListRow[];
};

// The prices a row from before prices were stored on it falls back to, and the
// provider that sets its cache rates. Each source has its own: the Assistant's
// price for a model is not the embeddings price for a model of the same name.
type Pricing = { prices: Record<string, TokenPrice>; provider?: string };

async function assistantPricing(db: Database, userId: string): Promise<Pricing> {
	const config = await accountLlmConfig(db, userId);
	return { prices: effectivePricing(config) ?? {}, provider: config.provider };
}

async function embeddingsPricing(db: Database, userId: string): Promise<Pricing> {
	const settings = await embeddingsSettings(db, userId);
	return {
		prices: settings.model && settings.price ? { [settings.model]: settings.price } : {},
		provider: settings.provider
	};
}

function priced(
	id: UsageSourceId,
	unit: UsageUnit,
	summary: UsageSummary,
	pricing: Pricing
): UsageSource {
	return {
		id,
		unit,
		page: summary.page,
		hasMore: summary.hasMore,
		totals: { ...summary.totals, characters: 0 },
		costPhrase: usageTotalPhrase(pricing.prices, summary.byModel, pricing.provider),
		rows: summary.recent.map((row) => ({
			id: row.id,
			role: row.role,
			model: row.model,
			// An older embeddings row has no profile, and its provider is not an Assistant one.
			connection:
				row.profileName ?? (row.role === 'embeddings' ? null : providerLabel(row.provider)),
			promptTokens: row.promptTokens,
			completionTokens: row.completionTokens,
			estimated: row.estimated,
			webSearchRequests: row.webSearchRequests,
			characters: null,
			createdAt: row.createdAt,
			costUsd: usageRowCostUsd(pricing.prices, row, pricing.provider)
		}))
	};
}

// A source from the assistant_usage log, of one kind and priced its own way.
function logSource(
	id: UsageSourceId,
	kind: UsageKind,
	unit: UsageUnit,
	pricing: (db: Database, userId: string) => Promise<Pricing>
) {
	return async (db: Database, userId: string, page: number): Promise<UsageSource> => {
		const [summary, prices] = await Promise.all([
			recentAssistantUsage(db, userId, page, kind),
			pricing(db, userId)
		]);
		return priced(id, unit, summary, prices);
	};
}

// The speech_usage log: each row was priced when it was read, at the price
// the writer had entered then, so no price list is needed.
async function voiceSource(db: Database, userId: string, page: number): Promise<UsageSource> {
	const summary = await recentSpeechUsage(db, userId, page);
	const { totals } = summary;
	return {
		id: 'voice',
		unit: 'characters',
		page: summary.page,
		hasMore: summary.hasMore,
		totals: {
			requests: totals.requests,
			promptTokens: 0,
			completionTokens: 0,
			estimatedRequests: totals.estimatedRequests,
			webSearchRequests: 0,
			characters: totals.characters
		},
		costPhrase: costTotalPhrase(
			totals.costUsd,
			totals.requests > totals.unpriced,
			totals.unpriced > 0
		),
		rows: summary.recent.map((row) => ({
			id: row.id,
			role: 'voice',
			model: row.model,
			connection: row.profileName,
			promptTokens: null,
			completionTokens: null,
			estimated: row.estimated,
			webSearchRequests: null,
			characters: row.characters,
			createdAt: row.createdAt,
			costUsd: row.costUsd
		}))
	};
}

type UsageLoader = (db: Database, userId: string, page: number) => Promise<UsageSource>;

// In the order the page shows them.
const USAGE_LOADERS: Record<UsageSourceId, UsageLoader> = {
	assistant: logSource('assistant', 'assistant', 'tokens', assistantPricing),
	embeddings: logSource('embeddings', 'embeddings', 'tokens-sent', embeddingsPricing),
	voice: voiceSource
};

export const USAGE_SOURCE_IDS = Object.keys(USAGE_LOADERS) as UsageSourceId[];

// pages gives each source's zero-based page (from ?assistant=N, ?embeddings=N,
// ?voice=N).
export async function accountUsage(
	db: Database,
	userId: string,
	pages: Partial<Record<UsageSourceId, number>> = {}
): Promise<UsageSource[]> {
	return Promise.all(USAGE_SOURCE_IDS.map((id) => USAGE_LOADERS[id](db, userId, pages[id] ?? 0)));
}
