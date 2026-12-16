import { and, asc, eq, sql } from 'drizzle-orm';
import type { Database } from './auth.ts';
import { connectionProfiles, users } from './db/schema.ts';
import { decryptSecret, encryptSecret, secretsAvailable } from './crypto.ts';
import { isUniqueViolation } from './db-errors.ts';
import type { TokenPrice } from '../assistant-cost.ts';
import { speechServer } from '../speech-server.ts';
import {
	normaliseCacheTtl,
	normaliseCapability,
	normaliseContext,
	normaliseExtraParams,
	normalisePricing,
	normaliseVision,
	hostOf,
	originOf,
	type CacheTtl,
	type ExtraParams
} from './llm/config.ts';
import {
	PROVIDER_IDS,
	PROVIDER_PRESETS,
	providerPreset,
	type ProviderId
} from './llm/providers/presets.ts';
import {
	EMBEDDING_PRESETS,
	EMBEDDING_PROVIDER_IDS,
	embeddingPreset,
	type EmbeddingProviderId
} from './llm/embeddings/presets.ts';
import { SPEECH_PROVIDER_IDS, type SpeechProviderId } from './tts/index.ts';
import { SPEECH_PRESETS, speechPreset } from './tts/presets.ts';
import { endpointRefusal } from './llm/egress.ts';
import { isUuid } from '../slug.ts';

// Connection profiles: a writer's saved connections to model services, each
// for one type of use (the Assistant's chat, embeddings, narration). A use
// points at one profile of its type (users.*_profile_id, held to the type by
// a composite foreign key). The key is encrypted at rest and is never in a
// view: only resolveUseProfile decrypts it, for the request that sends it.
// Every write takes the users row lock first, as the settings writers do.

export const PROFILE_TYPES = ['assistant', 'embeddings', 'narration'] as const;
export type ProfileType = (typeof PROFILE_TYPES)[number];

const PROVIDERS: Record<ProfileType, readonly string[]> = {
	assistant: PROVIDER_IDS,
	embeddings: EMBEDDING_PROVIDER_IDS,
	narration: SPEECH_PROVIDER_IDS
};

// What Codex knows of one model on the profile's service, by model id. Each
// type keeps its own fields (see normaliseProfileModels): the Assistant its
// discovered and typed token prices, context windows and "Can read images";
// embeddings a price per token and the vector size; narration a price per
// 1,000 characters.
export type ProfileModel = {
	price?: TokenPrice;
	priceManual?: TokenPrice;
	context?: number;
	contextManual?: number;
	vision?: true;
	pricePerToken?: number;
	dimensions?: number;
	pricePer1kCharsUsd?: number;
};
export type ProfileModels = Record<string, ProfileModel>;

// The connection's own settings; only Assistant profiles have any.
export type ProfileSettings = {
	supportsStreaming?: boolean;
	supportsTools?: boolean;
	cacheTtl?: CacheTtl;
	webSearch?: boolean;
	extraParams?: ExtraParams;
};

export type Profile = {
	id: string;
	type: ProfileType;
	name: string;
	provider: string;
	endpoint: string;
	models: ProfileModels;
	settings: ProfileSettings;
	createdAt: Date;
	updatedAt: Date;
};

// The key-free view: hasKey says a key is saved for the server the profile
// names now, inUse that a use points at it.
export type ProfileView = Profile & { hasKey: boolean; inUse: boolean };

// What a request runs with. The key is plaintext here and must not leave the
// server; it is empty when none is saved for this server.
export type ResolvedProfile = Profile & { apiKey: string };

type Row = typeof connectionProfiles.$inferSelect;
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

const MAX_NAME_LENGTH = 200;
const NOT_FOUND = 'That connection profile no longer exists.';

// A stored JSON object, or {} for anything else.
export function asObject(raw: unknown): Record<string, unknown> {
	return raw && typeof raw === 'object' && !Array.isArray(raw)
		? (raw as Record<string, unknown>)
		: {};
}

function amounts(raw: Record<string, unknown>): Record<string, number> {
	return Object.fromEntries(
		Object.entries(raw).filter(
			(entry): entry is [string, number] =>
				typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] >= 0
		)
	);
}

export function normaliseProfileModels(type: ProfileType, raw: unknown): ProfileModels {
	// SvelteKit cannot send a __proto__ key to the page, so that id is dropped.
	const entries = Object.entries(asObject(raw)).filter(([id]) => id !== '__proto__');
	const field = (key: keyof ProfileModel) =>
		Object.fromEntries(entries.map(([id, model]) => [id, asObject(model)[key]]));
	const parts: Record<string, Record<string, unknown> | undefined> =
		type === 'assistant'
			? {
					price: normalisePricing(field('price')),
					priceManual: normalisePricing(field('priceManual')),
					context: normaliseContext(field('context')),
					contextManual: normaliseContext(field('contextManual')),
					vision: normaliseVision(field('vision'))
				}
			: type === 'embeddings'
				? {
						pricePerToken: amounts(field('pricePerToken')),
						dimensions: normaliseContext(field('dimensions'))
					}
				: { pricePer1kCharsUsd: amounts(field('pricePer1kCharsUsd')) };
	// No prototype while built: out[id] ??= {} must not find constructor.
	const out: Record<string, Record<string, unknown>> = Object.create(null);
	for (const [key, map] of Object.entries(parts)) {
		for (const [id, value] of Object.entries(map ?? {})) (out[id] ??= {})[key] = value;
	}
	// Spread back to a plain object (Drizzle reads a value's prototype); spread
	// defines keys, so __proto__ stays a key.
	return { ...out } as ProfileModels;
}

export function normaliseProfileSettings(type: ProfileType, raw: unknown): ProfileSettings {
	if (type !== 'assistant') return {};
	const value = asObject(raw);
	return {
		supportsStreaming: normaliseCapability(value.supportsStreaming),
		supportsTools: normaliseCapability(value.supportsTools),
		cacheTtl: normaliseCacheTtl(value.cacheTtl),
		webSearch: value.webSearch === true,
		extraParams: normaliseExtraParams(value.extraParams)
	};
}

const MAX_ENDPOINT_LENGTH = 2000;

// A base URL as stored, or why it is refused. Plain http is allowed, since a
// server on the writer's own network rarely has a certificate.
function checkEndpoint(raw: string): { endpoint: string } | { reason: string } {
	const endpoint = raw.trim();
	if (!endpoint) return { endpoint };
	if (endpoint.length > MAX_ENDPOINT_LENGTH) return { reason: 'That base URL is too long.' };
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		return { reason: 'Enter the base URL as a web address, such as http://localhost:8880/v1.' };
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		return { reason: 'The base URL must start with http:// or https://.' };
	}
	if (url.username || url.password) {
		return { reason: 'Put the key in the API key box, not in the base URL.' };
	}
	// Request paths are added to the end, so anything after ? or # would
	// swallow them.
	if (url.search || url.hash || /[?#]/.test(endpoint)) {
		return { reason: 'Enter the base URL without anything after a ? or #.' };
	}
	return { endpoint };
}

// A preset's fixed base URL, or undefined for a server the writer enters.
function presetEndpoint(type: ProfileType, provider: string): string | undefined {
	if (type === 'assistant') return providerPreset(provider as ProviderId)?.baseUrl;
	if (type === 'embeddings') return embeddingPreset(provider as EmbeddingProviderId)?.baseUrl;
	return speechPreset(provider as SpeechProviderId)?.endpoint || undefined;
}

// Which server a key is for: a preset, or a custom server by its origin (by
// its whole base URL for speech, see speechServer). The same form as
// embeddingsServer, so keyServer values carried over from embeddings match.
export function profileServer(p: { type: string; provider: string; endpoint: string }): string {
	const type = p.type as ProfileType;
	if (presetEndpoint(type, p.provider)) return p.provider;
	return `${p.provider} ${type === 'narration' ? speechServer(p.endpoint) : originOf(p.endpoint)}`;
}

// A key with no key server recorded (carried over from the Assistant or
// Voice settings) belongs to the server stored with it.
function keyFor(row: Row): string {
	return row.keyServer ?? profileServer(row);
}

function hasUsableKey(row: Row): boolean {
	return !!row.apiKeyEnc && keyFor(row) === profileServer(row);
}

function toProfile(row: Row): Profile {
	return {
		id: row.id,
		type: row.type,
		name: row.name,
		provider: row.provider,
		endpoint: row.endpoint,
		models: normaliseProfileModels(row.type, row.models),
		settings: normaliseProfileSettings(row.type, row.settings),
		createdAt: row.createdAt,
		updatedAt: row.updatedAt
	};
}

// The models a profile keeps on another server. Like the key, what was typed
// for a server (prices, context, vision marks) goes with it, except from no
// base URL to the first one; what a server reported always goes.
function modelsOn(row: Row, endpoint: string, models: ProfileModels): ProfileModels {
	if (profileServer({ ...row, endpoint }) === profileServer(row)) return models;
	if (!row.endpoint && endpoint) return withoutDiscovered(models);
	// As in 4.3.2, the Assistant's typed values stay through a port or scheme change.
	return row.type === 'assistant' && hostOf(row.endpoint) === hostOf(endpoint)
		? withoutDiscovered(models)
		: {};
}

// What the server said about its models goes with the server.
function withoutDiscovered(models: ProfileModels): ProfileModels {
	const out: ProfileModels = Object.create(null);
	for (const [id, model] of Object.entries(models)) {
		const rest = { ...model };
		delete rest.price;
		delete rest.context;
		delete rest.dimensions;
		if (Object.keys(rest).length > 0) out[id] = rest;
	}
	return { ...out };
}

function checkName(raw: string): { name: string } | { reason: string } {
	const name = raw.trim();
	if (!name) return { reason: 'Give the connection a name.' };
	if (name.length > MAX_NAME_LENGTH) return { reason: 'That name is too long.' };
	return { name };
}

// The base URL a profile stores: a preset's own, or the one entered.
function endpointFor(
	type: ProfileType,
	provider: string,
	raw: string
): { endpoint: string } | { reason: string } {
	return presetEndpoint(type, provider) !== undefined
		? { endpoint: presetEndpoint(type, provider)! }
		: checkEndpoint(raw);
}

function encryptKey(raw: string | undefined): { apiKeyEnc?: string } | { reason: string } {
	// A key of only spaces is no key.
	const apiKey = raw?.trim();
	if (!apiKey) return {};
	if (!secretsAvailable()) {
		return { reason: 'Set APP_SECRET on the server before storing an API key.' };
	}
	return { apiKeyEnc: encryptSecret(apiKey) };
}

const USE_COLUMN = {
	assistant: 'assistantProfileId',
	embeddings: 'embeddingsProfileId',
	narration: 'narrationProfileId'
} as const;

// The users row, locked, with the profile each use points at.
async function lockOwner(tx: Tx, userId: string) {
	const [row] = await tx
		.select({
			assistantProfileId: users.assistantProfileId,
			embeddingsProfileId: users.embeddingsProfileId,
			narrationProfileId: users.narrationProfileId
		})
		.from(users)
		.where(eq(users.id, userId))
		.for('no key update');
	return row;
}

async function ownProfile(tx: Tx, userId: string, id: string): Promise<Row | undefined> {
	if (!isUuid(id)) return undefined;
	const [row] = await tx
		.select()
		.from(connectionProfiles)
		.where(and(eq(connectionProfiles.id, id), eq(connectionProfiles.userId, userId)))
		.for('update');
	return row;
}

export type ProfileResult = { ok: true; id: string } | { ok: false; reason: string };

async function insertProfile(
	tx: Tx,
	values: typeof connectionProfiles.$inferInsert
): Promise<ProfileResult> {
	try {
		// A savepoint, so a taken name leaves the caller's transaction usable.
		const [row] = await tx.transaction((sp) =>
			sp.insert(connectionProfiles).values(values).returning({ id: connectionProfiles.id })
		);
		return { ok: true, id: row.id };
	} catch (err) {
		if (isUniqueViolation(err, 'connection_profiles_user_type_name')) {
			return { ok: false, reason: 'You already have a connection of this kind with that name.' };
		}
		throw err;
	}
}

export async function listProfiles(
	db: Database,
	userId: string,
	type?: ProfileType
): Promise<ProfileView[]> {
	const [owner] = await db
		.select({
			assistant: users.assistantProfileId,
			embeddings: users.embeddingsProfileId,
			narration: users.narrationProfileId
		})
		.from(users)
		.where(eq(users.id, userId));
	const rows = await db
		.select()
		.from(connectionProfiles)
		.where(
			and(
				eq(connectionProfiles.userId, userId),
				type ? eq(connectionProfiles.type, type) : undefined
			)
		)
		.orderBy(asc(connectionProfiles.type), asc(connectionProfiles.name));
	return rows.map((row) => ({
		...toProfile(row),
		hasKey: hasUsableKey(row),
		inUse: owner?.[row.type] === row.id
	}));
}

export type CreateProfileInput = {
	type: ProfileType;
	name: string;
	provider: string;
	// Ignored for a preset, which has its own.
	endpoint?: string;
	apiKey?: string;
	models?: ProfileModels;
	settings?: ProfileSettings;
	// Also point the use of this type at it, in the same step.
	use?: boolean;
};

export async function createProfile(
	db: Database,
	userId: string,
	input: CreateProfileInput
): Promise<ProfileResult> {
	const type = input.type;
	if (!PROFILE_TYPES.includes(type))
		return { ok: false, reason: 'Pick what the connection is for.' };
	if (!PROVIDERS[type].includes(input.provider)) return { ok: false, reason: 'Pick a provider.' };
	const named = checkName(input.name);
	if ('reason' in named) return { ok: false, reason: named.reason };
	const url = endpointFor(type, input.provider, input.endpoint ?? '');
	if ('reason' in url) return { ok: false, reason: url.reason };
	const key = encryptKey(input.apiKey);
	if ('reason' in key) return { ok: false, reason: key.reason };
	const refused = url.endpoint ? await endpointRefusal(db, url.endpoint) : null;
	if (refused) return { ok: false, reason: refused };
	return db.transaction(async (tx) => {
		if (!(await lockOwner(tx, userId))) return { ok: false, reason: NOT_FOUND };
		const server = profileServer({ type, provider: input.provider, endpoint: url.endpoint });
		const made = await insertProfile(tx, {
			type,
			userId,
			name: named.name,
			provider: input.provider,
			endpoint: url.endpoint,
			apiKeyEnc: key.apiKeyEnc ?? null,
			keyServer: key.apiKeyEnc ? server : null,
			models: normaliseProfileModels(type, input.models),
			settings: normaliseProfileSettings(type, input.settings)
		});
		if (made.ok && input.use) {
			await tx
				.update(users)
				.set({ [USE_COLUMN[type]]: made.id })
				.where(eq(users.id, userId));
		}
		return made;
	});
}

// A field left out keeps what is stored. The provider is fixed once created.
export type UpdateProfileInput = {
	name?: string;
	// Blank keeps the stored key.
	apiKey?: string;
	// A custom server's new base URL. A key saved for another server is
	// dropped, as is what the old server reported about its models.
	endpoint?: string;
	// Worked out under the lock from the profile as this call leaves it, so a
	// save of some entries keeps those another save wrote meanwhile.
	// null: nothing is written, so a refused save leaves the version alone.
	patch?: (stored: Profile) => { models?: ProfileModels; settings?: ProfileSettings } | null;
	// The base URL the page showed. When the stored one differs, nothing is
	// saved: a key typed there was for another server.
	shownEndpoint?: string;
	// The profile's updatedAt the page showed (ISO). When it has changed since
	// (another tab saved), nothing is saved and the page shows what is stored.
	shownUpdatedAt?: string;
};

// `versions`: the profile's updatedAt before and after the save (ISO), so a
// page can tell its own save from another tab's.
export type UpdateProfileResult =
	| { ok: true; keyDropped?: true; versions?: { before: string; after: string } }
	| { ok: false; reason: string; stale?: true };

export async function updateProfile(
	db: Database,
	userId: string,
	id: string,
	input: UpdateProfileInput
): Promise<UpdateProfileResult> {
	const named = input.name === undefined ? undefined : checkName(input.name);
	if (named && 'reason' in named) return { ok: false, reason: named.reason };
	const key = encryptKey(input.apiKey);
	if ('reason' in key) return { ok: false, reason: key.reason };
	const refused = input.endpoint?.trim() ? await endpointRefusal(db, input.endpoint.trim()) : null;
	if (refused) return { ok: false, reason: refused };
	return db.transaction(async (tx) => {
		await lockOwner(tx, userId);
		const row = await ownProfile(tx, userId, id);
		if (!row) return { ok: false, reason: NOT_FOUND };
		if (input.shownEndpoint !== undefined && input.shownEndpoint.trim() !== row.endpoint) {
			return {
				ok: false,
				stale: true,
				reason:
					'Not saved, because the base URL was changed somewhere else, such as in another tab. Check it and try again.'
			};
		}
		if (
			input.shownUpdatedAt !== undefined &&
			new Date(input.shownUpdatedAt).getTime() !== row.updatedAt.getTime()
		) {
			return {
				ok: false,
				stale: true,
				reason:
					'Not saved, because this connection was changed somewhere else, such as in another tab. Your changes are still here: check them and save again.'
			};
		}
		let { endpoint, apiKeyEnc, keyServer } = row;
		let models = normaliseProfileModels(row.type, row.models);
		let keyDropped = false;
		if (input.endpoint !== undefined) {
			if (presetEndpoint(row.type, row.provider) !== undefined) {
				return { ok: false, reason: "This provider's base URL is fixed." };
			}
			const checked = checkEndpoint(input.endpoint);
			if ('reason' in checked) return { ok: false, reason: checked.reason };
			endpoint = checked.endpoint;
			const server = profileServer({ ...row, endpoint });
			models = modelsOn(row, endpoint, models);
			// A key saved before any base URL was entered is for the first one.
			const forNoServer = keyFor(row) === profileServer({ ...row, endpoint: '' });
			if (apiKeyEnc && keyFor(row) !== server && !(forNoServer && endpoint)) {
				apiKeyEnc = null;
				keyServer = null;
				keyDropped = true;
			} else if (apiKeyEnc) keyServer = server;
		}
		if (key.apiKeyEnc) {
			apiKeyEnc = key.apiKeyEnc;
			keyServer = profileServer({ ...row, endpoint });
			keyDropped = false;
		}
		const patched = input.patch?.({ ...toProfile(row), endpoint, models });
		// Only for patch-only calls: a name, key or base URL passed too is not saved.
		if (patched === null) return { ok: true };
		const update = {
			name: named?.name ?? row.name,
			endpoint,
			apiKeyEnc,
			keyServer,
			models:
				patched?.models === undefined ? models : normaliseProfileModels(row.type, patched.models),
			settings:
				patched?.settings === undefined
					? row.settings
					: normaliseProfileSettings(row.type, patched.settings),
			updatedAt: sql`now()`
		};
		let after: Date;
		try {
			[{ after }] = await tx.transaction((sp) =>
				sp
					.update(connectionProfiles)
					.set(update)
					.where(eq(connectionProfiles.id, row.id))
					.returning({ after: connectionProfiles.updatedAt })
			);
		} catch (err) {
			if (isUniqueViolation(err, 'connection_profiles_user_type_name')) {
				return { ok: false, reason: 'You already have a connection of this kind with that name.' };
			}
			throw err;
		}
		// The default voice, model and format were picked on the old server.
		if (
			row.type === 'narration' &&
			row.endpoint &&
			profileServer({ ...row, endpoint }) !== profileServer(row)
		) {
			await tx
				.update(users)
				.set({ voiceConfig: sql`${users.voiceConfig} #- array['byProfile', ${row.id}]` })
				.where(eq(users.id, userId));
		}
		const versions = { before: row.updatedAt.toISOString(), after: after.toISOString() };
		return keyDropped ? { ok: true, keyDropped: true, versions } : { ok: true, versions };
	});
}

// A copy under a new name, optionally on another base URL. The key comes
// along only when it is for the server the copy names.
export async function duplicateProfile(
	db: Database,
	userId: string,
	id: string,
	input: { name: string; endpoint?: string }
): Promise<ProfileResult> {
	const named = checkName(input.name);
	if ('reason' in named) return { ok: false, reason: named.reason };
	// Checked before the lock (it may look the host up): the base URL sent, or
	// the source's.
	const [from] = isUuid(id)
		? await db
				.select({ endpoint: connectionProfiles.endpoint })
				.from(connectionProfiles)
				.where(and(eq(connectionProfiles.id, id), eq(connectionProfiles.userId, userId)))
		: [];
	const target = input.endpoint?.trim() || from?.endpoint;
	const refused = target ? await endpointRefusal(db, target) : null;
	if (refused) return { ok: false, reason: refused };
	return db.transaction(async (tx) => {
		await lockOwner(tx, userId);
		const source = await ownProfile(tx, userId, id);
		if (!source) return { ok: false, reason: NOT_FOUND };
		const url =
			input.endpoint === undefined
				? { endpoint: source.endpoint }
				: endpointFor(source.type, source.provider, input.endpoint);
		if ('reason' in url) return { ok: false, reason: url.reason };
		const server = profileServer({ ...source, endpoint: url.endpoint });
		const keyMoves = hasUsableKey(source) && server === profileServer(source);
		const models = normaliseProfileModels(source.type, source.models);
		return insertProfile(tx, {
			type: source.type,
			userId,
			name: named.name,
			provider: source.provider,
			endpoint: url.endpoint,
			apiKeyEnc: keyMoves ? source.apiKeyEnc : null,
			keyServer: keyMoves ? server : null,
			models: modelsOn(source, url.endpoint, models),
			settings: source.settings
		});
	});
}

export type DeleteProfileResult = { ok: true } | { ok: false; reason: string; inUse?: true };

// Refused while a use points at the profile, unless the writer picks what
// the use runs on instead: another profile of the same type, or null for
// none (the Voice then reads in the device voice).
export async function deleteProfile(
	db: Database,
	userId: string,
	id: string,
	replacement?: string | null
): Promise<DeleteProfileResult> {
	return db.transaction(async (tx) => {
		const owner = await lockOwner(tx, userId);
		const row = await ownProfile(tx, userId, id);
		if (!owner || !row) return { ok: false, reason: NOT_FOUND };
		const column = USE_COLUMN[row.type];
		if (owner[column] === row.id) {
			if (replacement === undefined) {
				return {
					ok: false,
					inUse: true,
					reason: 'This connection is in use. Pick another one to use instead, then delete it.'
				};
			}
			if (replacement !== null) {
				const other = await ownProfile(tx, userId, replacement);
				if (!other || other.type !== row.type || other.id === row.id) {
					return { ok: false, reason: 'Pick another connection of the same kind.' };
				}
			}
			await tx
				.update(users)
				.set({ [column]: replacement })
				.where(eq(users.id, userId));
		}
		await tx.delete(connectionProfiles).where(eq(connectionProfiles.id, row.id));
		return { ok: true };
	});
}

// Points a use at one of the writer's profiles of its type, or at none.
export async function setUseProfile(
	db: Database,
	userId: string,
	type: ProfileType,
	profileId: string | null
): Promise<{ ok: true } | { ok: false; reason: string }> {
	if (!PROFILE_TYPES.includes(type))
		return { ok: false, reason: 'Pick what the connection is for.' };
	return db.transaction(async (tx) => {
		if (!(await lockOwner(tx, userId))) return { ok: false, reason: NOT_FOUND };
		if (profileId !== null) {
			const row = await ownProfile(tx, userId, profileId);
			if (!row || row.type !== type) return { ok: false, reason: NOT_FOUND };
		}
		await tx
			.update(users)
			.set({ [USE_COLUMN[type]]: profileId })
			.where(eq(users.id, userId));
		return { ok: true };
	});
}

async function pointedRow(db: Database, userId: string, type: ProfileType) {
	const [row] = await db
		.select({ profile: connectionProfiles })
		.from(users)
		.innerJoin(
			connectionProfiles,
			and(
				eq(connectionProfiles.id, users[USE_COLUMN[type]]),
				eq(connectionProfiles.userId, users.id)
			)
		)
		.where(eq(users.id, userId));
	return row?.profile;
}

// The profile a use points at, without the key; null when it points at none.
export async function useProfile(
	db: Database,
	userId: string,
	type: ProfileType
): Promise<ProfileView | null> {
	const row = await pointedRow(db, userId, type);
	return row ? { ...toProfile(row), hasKey: hasUsableKey(row), inUse: true } : null;
}

// A stored key that cannot be read back: APP_SECRET changed since it was
// saved, or the value is damaged. The writer enters the key again.
export class ProfileKeyError extends Error {
	constructor(name: string) {
		super(
			`The saved API key of the connection "${name}" can no longer be read. Enter it again under Connections.`
		);
		this.name = 'ProfileKeyError';
	}
}

function withKey(row: Row): ResolvedProfile {
	let apiKey = '';
	if (hasUsableKey(row)) {
		try {
			apiKey = decryptSecret(row.apiKeyEnc!);
		} catch {
			throw new ProfileKeyError(row.name);
		}
	}
	return { ...toProfile(row), apiKey };
}

// The profile a use points at, with its key decrypted for the request that
// sends it. Throws ProfileKeyError when the key cannot be decrypted.
export async function resolveUseProfile(
	db: Database,
	userId: string,
	type: ProfileType
): Promise<ResolvedProfile | null> {
	const row = await pointedRow(db, userId, type);
	return row ? withKey(row) : null;
}

// One of the writer's profiles with its key, for Test connection and model
// discovery on the Connections page. Throws as resolveUseProfile does.
export async function resolveProfile(
	db: Database,
	userId: string,
	id: string
): Promise<ResolvedProfile | null> {
	if (!isUuid(id)) return null;
	const [row] = await db
		.select()
		.from(connectionProfiles)
		.where(and(eq(connectionProfiles.id, id), eq(connectionProfiles.userId, userId)));
	return row ? withKey(row) : null;
}

// The providers a profile of each type can be made with, for the page: a
// preset carries its own base URL (empty for a server the writer enters).
export type ProfileProvider = {
	id: string;
	label: string;
	baseUrl: string;
	keyHint: string;
	keyRequired: boolean;
	// An embeddings preset's model, shown as the model box's placeholder.
	suggestedModel?: string;
};

export function profileProviders(): Record<ProfileType, ProfileProvider[]> {
	const preset = (p: { id: string; label: string; baseUrl: string; keyHint: string }) => ({
		id: p.id,
		label: p.label,
		baseUrl: p.baseUrl,
		keyHint: p.keyHint,
		keyRequired: true
	});
	const custom: ProfileProvider = {
		id: 'custom',
		label: 'Custom endpoint',
		baseUrl: '',
		keyHint: 'Leave blank if your server needs no key',
		keyRequired: false
	};
	return {
		assistant: [...PROVIDER_PRESETS.map(preset), custom],
		embeddings: [
			...EMBEDDING_PRESETS.map((p) => ({ ...preset(p), suggestedModel: p.suggestedModel })),
			custom
		],
		narration: SPEECH_PRESETS.map((p) => ({
			...preset({ ...p, baseUrl: p.endpoint }),
			keyRequired: p.keyRequired
		}))
	};
}
