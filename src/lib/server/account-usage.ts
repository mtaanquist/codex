import { usageRowCostUsd, usageTotalPhrase, type TokenPrice } from '../assistant-cost.ts';
import type { Database } from './auth.ts';
import { accountLlmConfig, effectivePricing } from './llm/config.ts';
import { embeddingsSettings } from './llm/embeddings/config.ts';
import { recentAssistantUsage, type UsageKind, type UsageSummary } from './llm/usage.ts';

// The account's Usage page: one section per metered source, each with its
// thirty-day totals and a paged list of recent requests, priced on the server
// so the page needs no price list. A new source (narration, say) adds an id
// here and a loader below; the page renders whatever list it is given.

export type UsageSourceId = UsageKind;
export const USAGE_SOURCE_IDS: readonly UsageSourceId[] = ['assistant', 'embeddings'];

export type UsageListRow = {
	id: string;
	// What the request was for: the Assistant role, or 'embeddings'.
	role: string;
	model: string;
	promptTokens: number | null;
	completionTokens: number | null;
	estimated: boolean;
	webSearchRequests: number | null;
	createdAt: Date;
	// Null when the model has no price or the request reported no counts.
	costUsd: number | null;
};

export type UsageSource = {
	id: UsageSourceId;
	page: number;
	hasMore: boolean;
	totals: UsageSummary['totals'];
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

function priced(id: UsageSourceId, summary: UsageSummary, pricing: Pricing): UsageSource {
	return {
		id,
		page: summary.page,
		hasMore: summary.hasMore,
		totals: summary.totals,
		costPhrase: usageTotalPhrase(pricing.prices, summary.byModel, pricing.provider),
		rows: summary.recent.map((row) => ({
			id: row.id,
			role: row.role,
			model: row.model,
			promptTokens: row.promptTokens,
			completionTokens: row.completionTokens,
			estimated: row.estimated,
			webSearchRequests: row.webSearchRequests,
			createdAt: row.createdAt,
			costUsd: usageRowCostUsd(pricing.prices, row, pricing.provider)
		}))
	};
}

// pages gives each source's zero-based page (from ?assistant=N, ?embeddings=N).
export async function accountUsage(
	db: Database,
	userId: string,
	pages: Partial<Record<UsageSourceId, number>> = {}
): Promise<UsageSource[]> {
	const [assistant, embeddings] = await Promise.all([
		assistantPricing(db, userId),
		embeddingsPricing(db, userId)
	]);
	const pricing: Record<UsageSourceId, Pricing> = { assistant, embeddings };
	return Promise.all(
		USAGE_SOURCE_IDS.map(async (id) =>
			priced(id, await recentAssistantUsage(db, userId, pages[id] ?? 0, id), pricing[id])
		)
	);
}
