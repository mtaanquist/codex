import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { Database } from '../../auth.ts';
import { embeddingIndexes, sceneChunks, scenes, stories, users } from '../../db/schema.ts';
import { decryptSecret, encryptSecret, secretsAvailable } from '../../crypto.ts';
import type { TokenPrice } from '../../../assistant-cost.ts';
import { hostOf, originOf } from '../config.ts';
import {
	embeddingPreset,
	normaliseEmbeddingProviderId,
	type EmbeddingProviderId
} from './presets.ts';

// The writer's embeddings model, kept under the `embeddings` key of
// users.llm_config beside the Assistant's own settings. It has its own
// endpoint and key, because the Assistant's provider may have no embeddings
// endpoint at all (Claude does not). It is off by default, and it never runs
// while the Assistant's kill switch is engaged: the switch promises that
// nothing is sent to a model.

export type StoredEmbeddingsConfig = {
	enabled: boolean;
	provider: EmbeddingProviderId;
	endpoint: string;
	apiKeyEnc: string | null;
	model: string;
	// USD per token sent. Absent means no known price, so the spend cap cannot
	// meter it; 0 is a free model, such as one on the writer's own machine.
	pricePerToken?: number;
	// How many numbers each vector holds, as the last Test connection found
	// for this endpoint and model. Cleared when either changes.
	dimensions?: number;
};

function normalisePrice(raw: unknown): number | undefined {
	return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}

function normaliseDimensions(raw: unknown): number | undefined {
	return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : undefined;
}

export function normaliseEmbeddings(raw: unknown): StoredEmbeddingsConfig {
	const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
	return {
		enabled: value.enabled === true,
		provider: normaliseEmbeddingProviderId(value.provider),
		endpoint: typeof value.endpoint === 'string' ? value.endpoint.trim() : '',
		apiKeyEnc: typeof value.apiKeyEnc === 'string' && value.apiKeyEnc ? value.apiKeyEnc : null,
		model: typeof value.model === 'string' ? value.model.trim() : '',
		pricePerToken: normalisePrice(value.pricePerToken),
		dimensions: normaliseDimensions(value.dimensions)
	};
}

// Whether embeddings may run: switched on, set up (a hosted provider needs a
// key), and the Assistant's kill switch not engaged. Pure, so the truth table
// is easy to pin down. EMBEDDINGS_ON in ./scene-index.ts is its SQL twin.
export function embeddingsReady(
	assistantEnabled: boolean,
	config: StoredEmbeddingsConfig
): boolean {
	return (
		assistantEnabled &&
		config.enabled &&
		!!config.endpoint &&
		!!config.model &&
		(!embeddingPreset(config.provider) || config.apiKeyEnc !== null)
	);
}

async function readRow(
	db: Database,
	userId: string
): Promise<{ assistantEnabled: boolean; config: StoredEmbeddingsConfig }> {
	const [row] = await db
		.select({ llmConfig: users.llmConfig })
		.from(users)
		.where(eq(users.id, userId));
	const raw = (row?.llmConfig ?? {}) as { enabled?: unknown; embeddings?: unknown };
	return { assistantEnabled: raw.enabled === true, config: normaliseEmbeddings(raw.embeddings) };
}

// A story muted for the Assistant (stories.llm_config.enabled false) keeps
// its text from every model, embeddings included, whoever owns it.
export async function storyMuted(db: Database, storyId: string): Promise<boolean> {
	const [row] = await db
		.select({ llmConfig: stories.llmConfig })
		.from(stories)
		.where(eq(stories.id, storyId));
	return (row?.llmConfig as { enabled?: unknown } | undefined)?.enabled === false;
}

// A key-free view for the account page.
export type EmbeddingsView = Omit<StoredEmbeddingsConfig, 'apiKeyEnc'> & {
	hasKey: boolean;
	ready: boolean;
};

export async function embeddingsView(db: Database, userId: string): Promise<EmbeddingsView> {
	const { assistantEnabled, config } = await readRow(db, userId);
	const { apiKeyEnc, ...rest } = config;
	return { ...rest, hasKey: apiKeyEnc !== null, ready: embeddingsReady(assistantEnabled, config) };
}

// The settings without the key: enough to tell whether embeddings may run,
// with which model and at what price. Status, estimates and readiness checks
// read this, so a key that no longer decrypts fails only the request that
// would send it.
export type EmbeddingsSettings = {
	ready: boolean;
	provider: EmbeddingProviderId;
	endpoint: string;
	model: string;
	// The price as the usage log and the spend meter take it; undefined when
	// the writer has entered none.
	price?: TokenPrice;
	dimensions?: number;
};

// What a request runs with. The key is plaintext here and must not leave the
// server.
export type ResolvedEmbeddings = EmbeddingsSettings & { apiKey: string };

// A stored key that cannot be read back: APP_SECRET changed since it was
// saved, or the value is damaged. Trying again does not help; the writer
// enters the key again.
export class EmbeddingsKeyError extends Error {
	constructor() {
		super(
			'The saved embeddings API key can no longer be read. Enter it again on the Assistant page.'
		);
		this.name = 'EmbeddingsKeyError';
	}
}

function settingsOf(assistantEnabled: boolean, config: StoredEmbeddingsConfig): EmbeddingsSettings {
	return {
		ready: embeddingsReady(assistantEnabled, config),
		provider: config.provider,
		endpoint: config.endpoint,
		model: config.model,
		price:
			config.pricePerToken === undefined
				? undefined
				: { prompt: config.pricePerToken, completion: 0 },
		dimensions: config.dimensions
	};
}

export async function embeddingsSettings(
	db: Database,
	userId: string
): Promise<EmbeddingsSettings> {
	const { assistantEnabled, config } = await readRow(db, userId);
	return settingsOf(assistantEnabled, config);
}

// The settings as they stand, with the users row held FOR SHARE until the
// transaction ends. A save of the settings updates that row before it drops
// the index (see saveEmbeddingsConfig), so a write that checks the model and
// server here either lands before the save, which then drops it, or waits for
// the save and sees the new settings.
export async function heldEmbeddingsSettings(
	tx: Database,
	userId: string
): Promise<EmbeddingsSettings> {
	const [row] = await tx
		.select({ llmConfig: users.llmConfig })
		.from(users)
		.where(eq(users.id, userId))
		.for('share');
	const raw = (row?.llmConfig ?? {}) as { enabled?: unknown; embeddings?: unknown };
	return settingsOf(raw.enabled === true, normaliseEmbeddings(raw.embeddings));
}

// Which server makes the vectors: moving to another one (see
// saveEmbeddingsConfig) drops the index, even under the same model name.
export function embeddingsServer(settings: Pick<EmbeddingsSettings, 'provider' | 'endpoint'>) {
	return embeddingPreset(settings.provider)
		? settings.provider
		: `${settings.provider} ${originOf(settings.endpoint)}`;
}

// Throws EmbeddingsKeyError when the stored key cannot be decrypted.
export async function resolveEmbeddings(db: Database, userId: string): Promise<ResolvedEmbeddings> {
	const { assistantEnabled, config } = await readRow(db, userId);
	let apiKey = '';
	if (config.apiKeyEnc) {
		try {
			apiKey = decryptSecret(config.apiKeyEnc);
		} catch {
			throw new EmbeddingsKeyError();
		}
	}
	return { ...settingsOf(assistantEnabled, config), apiKey };
}

export type SaveEmbeddingsInput = {
	enabled: boolean;
	// Absent keeps the stored provider.
	provider?: EmbeddingProviderId;
	endpoint: string;
	// Blank keeps the stored key.
	apiKey: string;
	model: string;
	// USD per token. Absent keeps the stored price; null clears it.
	pricePerToken?: number | null;
};

// priceCleared says the save dropped a price the writer had typed, because the
// model or the server changed, so the page can ask for it again. modelCleared
// says it dropped the model name a provider switch carried over, and
// indexCleared that it deleted indexed passages, so the page can say so.
export type SaveEmbeddingsResult =
	| { ok: true; priceCleared?: true; modelCleared?: true; indexCleared?: true }
	| { ok: false; reason: string };

export async function saveEmbeddingsConfig(
	db: Database,
	userId: string,
	input: SaveEmbeddingsInput
): Promise<SaveEmbeddingsResult> {
	const { config: existing } = await readRow(db, userId);
	const provider =
		input.provider === undefined ? existing.provider : normaliseEmbeddingProviderId(input.provider);
	const preset = embeddingPreset(provider);
	const endpoint = preset ? preset.baseUrl : input.endpoint.trim();
	if (endpoint) {
		let url: URL;
		try {
			url = new URL(endpoint);
		} catch {
			return { ok: false, reason: 'Enter a valid endpoint URL.' };
		}
		if (url.protocol !== 'http:' && url.protocol !== 'https:') {
			return { ok: false, reason: 'The endpoint must be an http or https URL.' };
		}
	}
	const typedModel = input.model.trim();
	// On a provider switch the model box still holds the old provider's model,
	// which the new one does not serve.
	const modelCleared =
		provider !== existing.provider && !!typedModel && typedModel === existing.model;
	const model = modelCleared ? '' : typedModel;

	// The Assistant's rules: a key never follows a switch to another provider
	// or another custom server, since it would be sent somewhere new, and a
	// typed price belongs to the server and the model it was looked up for.
	const providerChanged = provider !== existing.provider;
	const hadEndpoint = !preset && !!existing.endpoint;
	const connectionChanged =
		providerChanged || (hadEndpoint && originOf(endpoint) !== originOf(existing.endpoint));
	const serverChanged =
		providerChanged || (hadEndpoint && hostOf(endpoint) !== hostOf(existing.endpoint));
	const modelChanged = !!existing.model && model !== existing.model;

	let apiKeyEnc = connectionChanged ? null : existing.apiKeyEnc;
	if (input.apiKey) {
		if (!secretsAvailable()) {
			return { ok: false, reason: 'Set APP_SECRET on the server before storing an API key.' };
		}
		apiKeyEnc = encryptSecret(input.apiKey);
	}

	const sent =
		input.pricePerToken === undefined
			? existing.pricePerToken
			: (normalisePrice(input.pricePerToken) ?? undefined);
	// A price the form only carried over (unchanged) is dropped on a switch; one
	// typed in the same save is kept.
	const dropPrice =
		(serverChanged || modelChanged) &&
		existing.pricePerToken !== undefined &&
		sent === existing.pricePerToken;
	const pricePerToken = dropPrice ? undefined : sent;
	const dimensions =
		providerChanged || endpoint !== existing.endpoint || model !== existing.model
			? undefined
			: existing.dimensions;

	const value: StoredEmbeddingsConfig = {
		enabled: input.enabled,
		provider,
		endpoint,
		apiKeyEnc,
		model,
		...(pricePerToken === undefined ? {} : { pricePerToken }),
		...(dimensions === undefined ? {} : { dimensions })
	};
	const indexCleared = await db.transaction(async (tx) => {
		// The whole embeddings object is replaced; the Assistant's keys beside it
		// are left alone by the merge. The row is updated first: an index write
		// checks the settings under a lock on it (see heldEmbeddingsSettings).
		await tx
			.update(users)
			.set({
				llmConfig: sql`${users.llmConfig} || ${JSON.stringify({ embeddings: value })}::jsonb`
			})
			.where(eq(users.id, userId));
		// Another server may give other vectors under the same model name, so
		// what was indexed is dropped, and a finished index reads as made with
		// another model until the writer indexes it again.
		if (!(connectionChanged && existing.endpoint)) return false;
		const own = tx
			.select({ id: scenes.id })
			.from(scenes)
			.innerJoin(stories, eq(stories.id, scenes.storyId))
			.where(eq(stories.ownerId, userId));
		const dropped = await tx
			.select({ sceneId: sceneChunks.sceneId })
			.from(sceneChunks)
			.where(inArray(sceneChunks.sceneId, own))
			.limit(1);
		await tx.delete(sceneChunks).where(inArray(sceneChunks.sceneId, own));
		const reset = await tx
			.update(embeddingIndexes)
			.set({ model: null })
			.where(and(eq(embeddingIndexes.userId, userId), isNotNull(embeddingIndexes.model)))
			.returning({ universeId: embeddingIndexes.universeId });
		return dropped.length > 0 || reset.length > 0;
	});
	return {
		ok: true,
		...(dropPrice ? { priceCleared: true as const } : {}),
		...(modelCleared ? { modelCleared: true as const } : {}),
		...(indexCleared ? { indexCleared: true as const } : {})
	};
}

// Store the vector size a test found, only if the endpoint and model are still
// the ones tested: a save that landed meanwhile has its own size to find.
export async function saveEmbeddingsDimensions(
	db: Database,
	userId: string,
	tested: { endpoint: string; model: string },
	dimensions: number
): Promise<void> {
	await db
		.update(users)
		.set({
			llmConfig: sql`jsonb_set(${users.llmConfig}, '{embeddings,dimensions}', to_jsonb(${dimensions}::int))`
		})
		.where(
			and(
				eq(users.id, userId),
				sql`${users.llmConfig} -> 'embeddings' ->> 'endpoint' = ${tested.endpoint}`,
				sql`${users.llmConfig} -> 'embeddings' ->> 'model' = ${tested.model}`
			)
		);
}
