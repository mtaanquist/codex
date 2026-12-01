import { and, eq, isNotNull, sql } from 'drizzle-orm';
import type { Database } from '../../auth.ts';
import { embeddingIndexes, stories, users } from '../../db/schema.ts';
import { decryptSecret, encryptSecret, secretsAvailable } from '../../crypto.ts';
import type { TokenPrice } from '../../../assistant-cost.ts';
import { originOf } from '../config.ts';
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
	// The server the key was saved for (see embeddingsServer). The key is
	// sent only there: on another server it is kept unused, and comes back
	// into use when the writer returns to that server. Absent on a key saved
	// before this was recorded, which belongs to the server stored with it.
	keyServer?: string;
	// While a custom base URL is empty: the server set before it was emptied,
	// if any. The price, a move and a stale index are judged against it, so
	// emptying the box and entering a URL again reads as one change.
	lastServer?: string;
	// The price was typed while a custom base URL was empty: like the key, it
	// is for the first base URL entered.
	priceForNextServer?: true;
};

// Which server makes the vectors: a provider, or a custom server by its
// origin. Another server may give other vectors under the same model name, so
// the search index records it beside the model.
export function embeddingsServer(config: { provider: EmbeddingProviderId; endpoint: string }) {
	return embeddingPreset(config.provider)
		? config.provider
		: `${config.provider} ${originOf(config.endpoint)}`;
}

// A custom server with no base URL yet.
const NO_CUSTOM_SERVER = embeddingsServer({ provider: 'custom', endpoint: '' });

// The server the settings name, or the last one they named while a custom
// base URL is empty. Undefined when no server was ever set.
function realServer(config: StoredEmbeddingsConfig): string | undefined {
	const server = embeddingsServer(config);
	return server === NO_CUSTOM_SERVER ? config.lastServer : server;
}

// The stored key, when it was saved for the server the settings name now.
function usableKeyEnc(config: StoredEmbeddingsConfig): string | null {
	if (!config.apiKeyEnc) return null;
	const server = embeddingsServer(config);
	return (config.keyServer ?? server) === server ? config.apiKeyEnc : null;
}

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
		dimensions: normaliseDimensions(value.dimensions),
		keyServer: typeof value.keyServer === 'string' && value.keyServer ? value.keyServer : undefined,
		lastServer:
			typeof value.lastServer === 'string' && value.lastServer ? value.lastServer : undefined,
		priceForNextServer: value.priceForNextServer === true ? true : undefined
	};
}

// Whether embeddings may run: switched on, set up (a hosted provider needs a
// key saved for it), and the Assistant's kill switch not engaged. Pure, so the truth table
// is easy to pin down.
export function embeddingsReady(
	assistantEnabled: boolean,
	config: StoredEmbeddingsConfig
): boolean {
	return (
		assistantEnabled &&
		config.enabled &&
		!!config.endpoint &&
		!!config.model &&
		(!embeddingPreset(config.provider) || usableKeyEnc(config) !== null)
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

// A key-free view for the account page. hasKey says whether a key is saved
// for the server the settings name now.
export type EmbeddingsView = Omit<
	StoredEmbeddingsConfig,
	'apiKeyEnc' | 'keyServer' | 'lastServer'
> & {
	hasKey: boolean;
	ready: boolean;
	server: string;
};

export async function embeddingsView(db: Database, userId: string): Promise<EmbeddingsView> {
	const { assistantEnabled, config } = await readRow(db, userId);
	return {
		enabled: config.enabled,
		provider: config.provider,
		endpoint: config.endpoint,
		model: config.model,
		pricePerToken: config.pricePerToken,
		dimensions: config.dimensions,
		hasKey: usableKeyEnc(config) !== null,
		ready: embeddingsReady(assistantEnabled, config),
		server: embeddingsServer(config)
	};
}

// The settings without the key: enough to tell whether embeddings may run,
// with which model and at what price. Status, estimates and readiness checks
// read this, so a key that no longer decrypts fails only the request that
// would send it.
export type EmbeddingsSettings = {
	ready: boolean;
	provider: EmbeddingProviderId;
	endpoint: string;
	// See embeddingsServer.
	server: string;
	// The server an index is judged against: server, or the last one set while
	// a custom base URL is empty, so emptying the box does not read as a move.
	indexServer: string;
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
		server: embeddingsServer(config),
		indexServer: realServer(config) ?? embeddingsServer(config),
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
// transaction ends. A save of the settings updates that row, so a write that
// checks the model and server here either lands before the save or waits for
// it and sees the new settings.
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

// Throws EmbeddingsKeyError when the stored key cannot be decrypted.
export async function resolveEmbeddings(db: Database, userId: string): Promise<ResolvedEmbeddings> {
	const { assistantEnabled, config } = await readRow(db, userId);
	const apiKeyEnc = usableKeyEnc(config);
	let apiKey = '';
	if (apiKeyEnc) {
		try {
			apiKey = decryptSecret(apiKeyEnc);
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
	// What the form showed when the save was made. A model or price equal to
	// it was carried over, not typed. A form shown before a provider switch
	// landed still holds the old provider's, and a switch that failed leaves
	// them in place (#1951, #1958). A form shown before a base URL or model
	// change landed holds the old server's price (#1964). Absent: judged
	// against the stored config.
	shown?: {
		provider: EmbeddingProviderId;
		endpoint: string;
		model: string;
		pricePerToken: number | null;
	};
	// The providers the form has switched to since it was shown (see
	// SaveAccountInput.pickedProviders, #1989).
	picked?: EmbeddingProviderId[];
};

// priceCleared says the save dropped a price the writer had typed, because the
// model or the server changed, so the page can ask for it again. modelCleared
// says it dropped the model name a provider switch carried over. moved says
// the model or the server changed, so runs under the old ones should stop,
// and indexStale that a finished search index was made with the old ones, so
// the page can say it needs indexing again.
export type SaveEmbeddingsResult =
	| {
			ok: true;
			priceCleared?: true;
			modelCleared?: true;
			moved?: true;
			indexStale?: true;
	  }
	// stale: the form was shown for another provider than the stored one, so
	// the page should load the stored settings.
	| { ok: false; reason: string; stale?: true };

// Nothing indexed is deleted here: passages and indexes record the model and
// server they were made with, so on another model or server they read as made
// with another one until the writer indexes again, and going back makes them
// current again. An empty base URL is a server not set up yet, not another
// server: the key and the index stay as they are.
//
// The row is read and written under one lock, so a save from another tab that
// lands meanwhile (a new key) is not written back as it was (#1984).
export async function saveEmbeddingsConfig(
	db: Database,
	userId: string,
	input: SaveEmbeddingsInput
): Promise<SaveEmbeddingsResult> {
	return db.transaction(async (tx) => {
		const [row] = await tx
			.select({ llmConfig: users.llmConfig })
			.from(users)
			.where(eq(users.id, userId))
			.for('no key update');
		const raw = (row?.llmConfig ?? {}) as { embeddings?: unknown };
		return writeEmbeddingsConfig(tx, userId, normaliseEmbeddings(raw.embeddings), input);
	});
}

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

async function writeEmbeddingsConfig(
	tx: Tx,
	userId: string,
	existing: StoredEmbeddingsConfig,
	input: SaveEmbeddingsInput
): Promise<SaveEmbeddingsResult> {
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
	const shown = input.shown
		? {
				provider: normaliseEmbeddingProviderId(input.shown.provider),
				endpoint: input.shown.endpoint.trim(),
				model: input.shown.model.trim(),
				pricePerToken: normalisePrice(input.shown.pricePerToken)
			}
		: existing;
	// A form shown before a switch landed, posting the provider it showed
	// back, would undo the switch with the old provider's fields (#1982).
	// Posting the provider now stored, it would save them over that one's as
	// a switch from the shown one (#1992). A switch this form made itself is
	// not another tab's.
	if (
		shown.provider !== existing.provider &&
		!input.picked?.includes(existing.provider) &&
		(provider === shown.provider || provider === existing.provider)
	) {
		return {
			ok: false,
			reason:
				'Not saved, because the provider changed. Check the settings and make your change again.',
			stale: true
		};
	}
	const providerChanged = provider !== existing.provider;
	// On a switch from the provider the form showed, its model box still holds
	// that provider's model, which the new one does not serve.
	const switched = provider !== shown.provider;
	const modelCleared = switched && !!typedModel && typedModel === shown.model;
	const model = modelCleared ? '' : typedModel;

	// A typed price belongs to the server and the model it was looked up for.
	// An emptied base URL is no server yet, not another one: what changed is
	// judged against the last server set (see realServer).
	const oldServer = embeddingsServer(existing);
	const server = embeddingsServer({ provider, endpoint });
	const previous = realServer(existing);
	// A switch to another provider is another server even when no base URL was
	// ever set: a price typed for a custom server is not the new provider's.
	const serverChanged =
		server !== NO_CUSTOM_SERVER && server !== previous && (!!previous || providerChanged);
	const lastServer = server === NO_CUSTOM_SERVER ? previous : undefined;
	const modelChanged = !!existing.model && model !== existing.model;
	const moved = serverChanged || modelChanged;

	// The key stays with the server it was saved for (see usableKeyEnc). One
	// saved while a custom base URL was still empty is for the first one
	// entered.
	let apiKeyEnc = existing.apiKeyEnc;
	let keyServer = existing.apiKeyEnc ? (existing.keyServer ?? oldServer) : undefined;
	if (keyServer === NO_CUSTOM_SERVER && !preset && endpoint) keyServer = server;
	if (input.apiKey) {
		if (!secretsAvailable()) {
			return { ok: false, reason: 'Set APP_SECRET on the server before storing an API key.' };
		}
		apiKeyEnc = encryptSecret(input.apiKey);
		keyServer = server;
	}

	const sent =
		input.pricePerToken === undefined
			? existing.pricePerToken
			: (normalisePrice(input.pricePerToken) ?? undefined);
	const carried = shown.pricePerToken !== undefined && sent === shown.pricePerToken;
	// A price the form only carried over (unchanged) is dropped on a switch of
	// provider, server or model; one typed in the same save is kept, as is one
	// typed while the custom base URL was empty when the first base URL is
	// entered.
	const keptForServer =
		existing.priceForNextServer === true && !preset && !!endpoint && !modelChanged;
	// Against what the form showed too: a save made before a base URL or model
	// change reloaded still carries the old price. A shown custom server with
	// no base URL is no server yet, as above.
	const shownServer = embeddingsServer(shown);
	const movedFromShown =
		(shownServer !== NO_CUSTOM_SERVER && server !== NO_CUSTOM_SERVER && server !== shownServer) ||
		(!!shown.model && model !== shown.model);
	const dropPrice =
		(switched || serverChanged || modelChanged || movedFromShown) && carried && !keptForServer;
	const pricePerToken = dropPrice ? undefined : sent;
	const priceForNextServer =
		server === NO_CUSTOM_SERVER &&
		pricePerToken !== undefined &&
		(!carried || existing.priceForNextServer === true);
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
		...(dimensions === undefined ? {} : { dimensions }),
		...(keyServer === undefined ? {} : { keyServer }),
		...(lastServer === undefined ? {} : { lastServer }),
		...(priceForNextServer ? { priceForNextServer: true as const } : {})
	};
	// The whole embeddings object is replaced; the Assistant's keys beside it
	// are left alone by the merge.
	await tx
		.update(users)
		.set({
			llmConfig: sql`${users.llmConfig} || ${JSON.stringify({ embeddings: value })}::jsonb`
		})
		.where(eq(users.id, userId));
	const stale =
		moved &&
		previous &&
		(await tx
			.select({ universeId: embeddingIndexes.universeId })
			.from(embeddingIndexes)
			.where(
				and(
					eq(embeddingIndexes.userId, userId),
					isNotNull(embeddingIndexes.completedAt),
					eq(embeddingIndexes.model, existing.model),
					eq(embeddingIndexes.server, previous)
				)
			)
			.limit(1));
	return {
		ok: true,
		...(dropPrice ? { priceCleared: true as const } : {}),
		...(modelCleared ? { modelCleared: true as const } : {}),
		...(moved ? { moved: true as const } : {}),
		...(stale && stale.length > 0 ? { indexStale: true as const } : {})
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
