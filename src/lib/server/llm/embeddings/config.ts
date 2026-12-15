import { and, eq, isNotNull, sql, type SQL } from 'drizzle-orm';
import type { Database } from '../../auth.ts';
import { embeddingIndexes, stories } from '../../db/schema.ts';
import { decryptSecret } from '../../crypto.ts';
import type { TokenPrice } from '../../../assistant-cost.ts';
import { normaliseProfileModels, profileServer, updateProfile } from '../../connection-profiles.ts';
import {
	embeddingPreset,
	normaliseEmbeddingProviderId,
	type EmbeddingProviderId
} from './presets.ts';

// The writer's embeddings: the Embeddings connection profile the account
// points at (users.embeddings_profile_id) for the server, key, prices and
// vector sizes; the model picked under that profile, remembered per profile
// in llm_config.byProfile[id].model; and two switches of the use under
// llm_config.embeddings (enabled, autoIndex). The connection fields once kept
// beside those switches stay there, unread, for one release (#2412). Off by
// default, and never running while the Assistant's kill switch is engaged:
// the switch promises that nothing is sent to a model.

// Which server makes the vectors: a provider, or a custom server by its
// origin (see profileServer). Another server may give other vectors under the
// same model name, so the search index records it beside the model, not the
// profile: two profiles on one server share an index.
export function embeddingsServer(config: { provider: string; endpoint: string }): string {
	return profileServer({ type: 'embeddings', ...config });
}

// The settings without the key: enough to tell whether embeddings may run,
// with which model and at what price. Status, estimates and readiness checks
// read this, so a key that no longer decrypts fails only the request that
// would send it.
export type EmbeddingsSettings = {
	ready: boolean;
	// The Embeddings profile in use; null for none.
	profileId: string | null;
	provider: EmbeddingProviderId;
	endpoint: string;
	// See embeddingsServer.
	server: string;
	model: string;
	// The price as the usage log and the spend meter take it; undefined when
	// the profile has none for the model.
	price?: TokenPrice;
	dimensions?: number;
	autoIndex: boolean;
};

// What a request runs with. The key is plaintext here and must not leave the
// server.
export type ResolvedEmbeddings = EmbeddingsSettings & { apiKey: string };

// What the settings are read from, as one jsonb value per writer, in a query
// over users aliased usr. Only the parts read, since llm_config also holds
// large snapshots. The encrypted key comes along only for the request that
// sends it.
export function embeddingsSource(withKey = false): SQL {
	return sql`jsonb_build_object(
		'assistantEnabled', usr.llm_config -> 'enabled',
		'use', usr.llm_config -> 'embeddings',
		'pick', usr.llm_config -> 'byProfile' -> (usr.embeddings_profile_id::text),
		'profile', (
			select jsonb_build_object(
				'id', cp.id, 'provider', cp.provider, 'endpoint', cp.endpoint, 'models', cp.models,
				'hasKeyEnc', cp.api_key_enc is not null, 'keyServer', cp.key_server
				${withKey ? sql`, 'apiKeyEnc', cp.api_key_enc` : sql``}
			)
			from connection_profiles cp
			where cp.id = usr.embeddings_profile_id and cp.user_id = usr.id
		)
	)`;
}

function asObject(raw: unknown): Record<string, unknown> {
	return raw && typeof raw === 'object' && !Array.isArray(raw)
		? (raw as Record<string, unknown>)
		: {};
}

type Read = {
	settings: EmbeddingsSettings;
	// The use's own switch, apart from the kill switch and the setup.
	enabled: boolean;
	hasKey: boolean;
	// No embeddings settings were ever saved.
	firstSetup: boolean;
	// Only from embeddingsSource(true), and only a key saved for the server
	// the profile names now.
	apiKeyEnc: string | null;
};

// Pure, so the truth table is easy to pin down.
export function readEmbeddings(raw: unknown): Read {
	const source = asObject(raw);
	const use = asObject(source.use);
	const profile = source.profile ? asObject(source.profile) : null;
	const provider = normaliseEmbeddingProviderId(profile?.provider);
	const endpoint = typeof profile?.endpoint === 'string' ? profile.endpoint : '';
	const server = embeddingsServer({ provider, endpoint });
	const picked = asObject(source.pick).model;
	const model = profile && typeof picked === 'string' ? picked.trim() : '';
	const entry = profile ? normaliseProfileModels('embeddings', profile.models)[model] : undefined;
	// A key with no key server recorded belongs to the server stored with it.
	const keyServer = typeof profile?.keyServer === 'string' ? profile.keyServer : server;
	const hasKey = profile?.hasKeyEnc === true && keyServer === server;
	const enabled = use.enabled === true;
	return {
		enabled,
		hasKey,
		firstSetup: source.use === undefined || source.use === null,
		apiKeyEnc: hasKey && typeof profile?.apiKeyEnc === 'string' ? profile.apiKeyEnc : null,
		settings: {
			// A hosted provider needs a key saved for it.
			ready:
				source.assistantEnabled === true &&
				enabled &&
				!!endpoint &&
				!!model &&
				(!embeddingPreset(provider) || hasKey),
			profileId: typeof profile?.id === 'string' ? profile.id : null,
			provider,
			endpoint,
			server,
			model,
			price:
				entry?.pricePerToken === undefined
					? undefined
					: { prompt: entry.pricePerToken, completion: 0 },
			dimensions: entry?.dimensions,
			autoIndex: use.autoIndex === true
		}
	};
}

async function readRow(
	db: Database,
	userId: string,
	opts: { lock?: 'share' | 'no key update'; withKey?: boolean } = {}
): Promise<Read> {
	const { rows } = await db.execute<{ source: unknown }>(sql`
		select ${embeddingsSource(opts.withKey)} as source from users usr where usr.id = ${userId}
		${opts.lock === 'share' ? sql`for share` : opts.lock ? sql`for no key update` : sql``}
	`);
	return readEmbeddings(rows[0]?.source);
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

// A key-free view for the account page. hasKey says whether the profile has
// a key saved for the server it names now.
export type EmbeddingsView = Omit<EmbeddingsSettings, 'price'> & {
	enabled: boolean;
	hasKey: boolean;
	pricePerToken?: number;
};

export async function embeddingsView(db: Database, userId: string): Promise<EmbeddingsView> {
	const { settings, enabled, hasKey, firstSetup } = await readRow(db, userId);
	const { price, ...rest } = settings;
	return {
		...rest,
		enabled,
		hasKey,
		pricePerToken: price?.prompt,
		// What the first save will store (see saveEmbeddingsConfig).
		autoIndex: firstSetup || settings.autoIndex
	};
}

export async function embeddingsSettings(
	db: Database,
	userId: string
): Promise<EmbeddingsSettings> {
	return (await readRow(db, userId)).settings;
}

// The settings as they stand, with the users row held FOR SHARE until the
// transaction ends. A save of the settings, a switch of profile and every
// change to a profile lock that row first, so none of them can commit while
// this transaction runs. A read that waited on one may still show the profile
// as it was before it (the profile is read under the statement's snapshot);
// the writer's own cancel of index runs and the next check catch that.
export async function heldEmbeddingsSettings(
	tx: Database,
	userId: string
): Promise<EmbeddingsSettings> {
	return (await readRow(tx, userId, { lock: 'share' })).settings;
}

// A stored key that cannot be read back: APP_SECRET changed since it was
// saved, or the value is damaged. Trying again does not help; the writer
// enters the key again.
export class EmbeddingsKeyError extends Error {
	constructor() {
		super(
			'The saved embeddings API key can no longer be read. Enter it again on the Connections page.'
		);
		this.name = 'EmbeddingsKeyError';
	}
}

// Throws EmbeddingsKeyError when the stored key cannot be decrypted.
export async function resolveEmbeddings(db: Database, userId: string): Promise<ResolvedEmbeddings> {
	const { settings, apiKeyEnc } = await readRow(db, userId, { withKey: true });
	let apiKey = '';
	if (apiKeyEnc) {
		try {
			apiKey = decryptSecret(apiKeyEnc);
		} catch {
			throw new EmbeddingsKeyError();
		}
	}
	return { ...settings, apiKey };
}

// A field left out keeps what is stored. The connection itself is picked
// with setUseProfile and edited on the Connections page.
export type SaveEmbeddingsInput = {
	enabled?: boolean;
	autoIndex?: boolean;
	// The model to run under the profile in use, remembered for that profile.
	model?: string;
	// The profile the form was shown with ('' for none). The model is that
	// profile's, so a save shown for another one is refused.
	shownProfileId?: string;
};

// stale: the form was shown for another profile than the one in use, so the
// page should load the settings again.
export type SaveEmbeddingsResult = { ok: true } | { ok: false; reason: string; stale?: true };

// A json value of llm_config that must be an object to merge into.
function objectOr(value: SQL): SQL {
	return sql`(case when jsonb_typeof(${value}) = 'object' then ${value} else '{}'::jsonb end)`;
}

// Nothing indexed is changed here: passages and indexes record the model and
// server they were made with, so on another model they read as made with
// another one until the writer indexes again, and going back makes them
// current again (see embeddingsMove for what the page says about it).
export async function saveEmbeddingsConfig(
	db: Database,
	userId: string,
	input: SaveEmbeddingsInput
): Promise<SaveEmbeddingsResult> {
	return db.transaction(async (tx) => {
		const now = await readRow(tx, userId, { lock: 'no key update' });
		const profileId = now.settings.profileId;
		if (input.shownProfileId !== undefined && input.shownProfileId !== (profileId ?? '')) {
			return {
				ok: false,
				stale: true,
				reason:
					'Not changed, because the embeddings connection was changed somewhere else meanwhile, such as in another tab. Check the settings and make the change again.'
			};
		}
		if (input.model !== undefined && !profileId) {
			return { ok: false, reason: 'Pick an embeddings connection first.' };
		}
		const use = {
			enabled: input.enabled ?? now.enabled,
			// On by default for a writer setting up embeddings for the first time.
			autoIndex: input.autoIndex ?? (now.firstSetup || now.settings.autoIndex)
		};
		const byProfile = objectOr(sql`llm_config -> 'byProfile'`);
		const pick =
			input.model === undefined || !profileId
				? sql``
				: sql`, 'byProfile', ${byProfile} || jsonb_build_object(${profileId}::text,
						${objectOr(sql`llm_config -> 'byProfile' -> ${profileId}::text`)}
						|| ${JSON.stringify({ model: input.model.trim() })}::jsonb)`;
		// Only these keys change; the Assistant's and the old connection fields
		// beside them are left alone.
		await tx.execute(sql`
			update users set llm_config = llm_config || jsonb_build_object(
				'embeddings', ${objectOr(sql`llm_config -> 'embeddings'`)} || ${JSON.stringify(use)}::jsonb
				${pick}
			)
			where id = ${userId}
		`);
		return { ok: true };
	});
}

// What a change of profile, server or model did, from the settings before it
// to the settings after: moved says what embeddings run on changed;
// switched that the profile in use or its base URL changed. Either way runs
// under the old settings should stop. For such a change, indexStale says a
// finished index is not current for the new settings, indexCurrent that every
// finished one is (switching back to the profile one was made with makes it
// current again).
export async function embeddingsMove(
	db: Database,
	userId: string,
	before: EmbeddingsSettings,
	after: EmbeddingsSettings
): Promise<{ moved?: true; switched?: true; indexStale?: true; indexCurrent?: true }> {
	// Judged even when the old settings had no model: an index made before then
	// may still be current for the new ones.
	const moved = before.model !== after.model || before.server !== after.server;
	const switched = before.profileId !== after.profileId || before.endpoint !== after.endpoint;
	if (!moved && !switched) return {};
	const flags = {
		...(moved ? { moved: true as const } : {}),
		...(switched ? { switched: true as const } : {})
	};
	// No model yet: nothing can be current, and the not-ready notice speaks.
	if (!after.model) return flags;
	const same = sql`(${embeddingIndexes.model} = ${after.model} and ${embeddingIndexes.server} = ${after.server})`;
	const [index] = await db
		.select({
			stale: sql<boolean>`coalesce(bool_or(not ${same}), false)`,
			current: sql<boolean>`coalesce(bool_or(${same}), false)`
		})
		.from(embeddingIndexes)
		.where(and(eq(embeddingIndexes.userId, userId), isNotNull(embeddingIndexes.completedAt)));
	return {
		...flags,
		...(index?.stale ? { indexStale: true } : index?.current ? { indexCurrent: true } : {})
	};
}

// Store the vector size a test found on the profile's model, only if the
// profile still names the base URL tested: one moved meanwhile has its own
// size to find.
export async function saveEmbeddingsDimensions(
	db: Database,
	userId: string,
	tested: { profileId: string | null; endpoint: string; model: string },
	dimensions: number
): Promise<void> {
	if (!tested.profileId) return;
	await updateProfile(db, userId, tested.profileId, {
		patch: (stored) =>
			stored.endpoint === tested.endpoint
				? {
						models: {
							...stored.models,
							[tested.model]: { ...stored.models[tested.model], dimensions }
						}
					}
				: {}
	});
}
