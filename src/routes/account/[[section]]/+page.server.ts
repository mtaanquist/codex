import { accountActivity } from '#lib/server/activity-log';
import { accountEvents } from '#lib/server/activity-events';
import { requestTimeZone } from '#lib/server/timezone';
import { error, fail, type Cookies } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { publicOrigin } from '#lib/server/origin';
import type { Actions, PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import { isUuid } from '#lib/slug';
import {
	accountHasPassword,
	claimHandle,
	enableOwnPublishing,
	setPenNameIfUnset,
	listSessions,
	parseLinks,
	saveIdentity,
	saveProfile
} from '#lib/server/account';
import {
	effectiveAssetConfig,
	clearUserAvatar,
	assetStore,
	setUserAvatar
} from '#lib/server/assets';
import { DELETION_GRACE_DAYS } from '#lib/server/account-deletion';
import { users } from '#lib/server/db/schema';
import { cancelEmbeddingsJobs, queueUserExport } from '#lib/server/jobs';
import { listUserExports, markExportFailed, requestExport } from '#lib/server/user-exports';
import { exportLimit, uploadLimit } from '#lib/server/rate-limit';
import { saveLibraryView, savePreferences, userPreferences } from '#lib/server/preferences';
import { createUserInvite, deleteUserInviteCode, listUserInviteCodes } from '#lib/server/invites';
import {
	accountLlmView,
	ASSISTANT_ROLES,
	type ExtraParams,
	type TuningMap,
	saveAccountLlmConfig,
	CACHE_TTLS,
	type CacheTtl,
	type ModelMap,
	MAX_TOOL_BUDGET,
	DEFAULT_REVIEW_AREA_BUDGET,
	MAX_REVIEW_AREA_BUDGET,
	MIN_REVIEW_AREA_BUDGET,
	TOOL_PROFILES,
	type ToolProfile
} from '#lib/server/llm/config';
import { testAccountConnection } from '#lib/server/llm/models';
import {
	embeddingsSettings,
	embeddingsView,
	saveEmbeddingsConfig,
	testEmbeddings
} from '#lib/server/llm/embeddings';
import { embeddingsMove } from '#lib/server/llm/embeddings/config';
import { embeddingIndexStatus } from '#lib/server/llm/embeddings/scene-index';
import { PROVIDER_PRESETS } from '#lib/server/llm/providers/presets';
import { MODEL_GUIDE, ROLE_TIER } from '#lib/server/llm/providers/model-guide';
import { patchRoleTuning } from '#lib/assistant-tuning';
import { EXTRA_PARAMS_MESSAGE } from '#lib/reserved-params';
import { accountUsage, USAGE_SOURCE_IDS } from '#lib/server/account-usage';
import { normalisePersona, PERSONAS } from '#lib/server/llm/prompts/persona';
import { saveUserPageSetup, userPageSetup } from '#lib/server/page-setup';
import {
	clampLineSpacingCm,
	isLineSpacing,
	isPageFont,
	normalisePageSetup,
	sanitiseFontName
} from '#lib/page-setup';
import { isAccentColor, isConcreteTheme, isTheme, normaliseAccent } from '#lib/appearance';
import { notificationKindsFor, type NotificationMatrix } from '#lib/notifications';
import { secretsAvailable } from '#lib/server/crypto';
import { pendingEnrollment, recoveryCodesRemaining, totpStatus } from '#lib/server/two-factor';
import { listPasskeys } from '#lib/server/passkeys';
import { REAUTH_GRANT_COOKIE, reauthGrantExpiry, takeReauthError } from '#lib/server/reauth';
import {
	accountProvider,
	identityProviderName,
	isConfiguredIssuer,
	listIdentities,
	oidcLinkMessage,
	oidcSettings,
	takeOidcLinkResult
} from '#lib/server/oidc';
import { identityRemoval, signInMethods } from '#lib/server/sign-in-methods';
import QRCode from 'qrcode';
import { formText } from '#lib/server/validation';
import { accountLimits } from '#lib/server/quotas';
import { imageLimit, MAX_IMAGE_BYTES } from '#lib/quota';
import { listGrants, listPersonalTokens } from '#lib/server/mcp/oauth';
import { PERSONAL_TOKEN_DEFAULT_DAYS, PERSONAL_TOKEN_EXPIRY_DAYS } from '#lib/server/mcp/constants';
import { mcpAccountEnabled, mcpInstanceEnabled } from '#lib/server/mcp/settings';
import { ASSETS_OFF_MESSAGE } from '#lib/server/asset-storage-message';
import { saveVoiceSettings, testVoiceConnection, voiceView } from '#lib/server/tts/settings';
import { speechSpendThisMonth } from '#lib/server/tts/usage';
import { SPEECH_PRESETS } from '#lib/server/tts/presets';
import {
	createProfile,
	deleteProfile,
	duplicateProfile,
	listProfiles,
	PROFILE_TYPES,
	profileProviders,
	setUseProfile,
	updateProfile,
	type ProfileModels,
	type ProfileType
} from '#lib/server/connection-profiles';
import { discoverProfileModels, testProfile } from '#lib/server/connection-profile-checks';
import { isLocalLibrary } from '#lib/server/local-library';
import { securityActions } from './security.server.ts';

export const load: PageServerLoad = async ({ locals, params, url, cookies }) => {
	// Profile rests on /account itself; the other sections have their own page.
	if (
		params.section !== undefined &&
		![
			'security',
			'display',
			'app',
			'editor',
			'notifications',
			'pagesetup',
			'assistant',
			'connections',
			'voice',
			'invites',
			'apps',
			'activity',
			'usage'
		].includes(params.section)
	)
		error(404, 'Not found');
	if (params.section === 'invites' && isLocalLibrary()) error(404, 'Not found');
	const user = locals.user!;
	// Connected apps is there while the instance allows outside apps. While the
	// admin has them turned off it stays for a writer with apps or tokens left
	// to disconnect, since turning access back on lets those in again.
	const externalAccessAvailable = await mcpInstanceEnabled(db);
	const apps = await listGrants(db, user.id);
	const tokens = await listPersonalTokens(db, user.id);
	const externalAccessShown = externalAccessAvailable || apps.length + tokens.length > 0;
	if (params.section === 'apps' && !externalAccessShown) error(404, 'Not found');
	const sessionId = locals.session!.id;
	const [profile] = await db
		.select({
			handle: users.handle,
			penName: users.penName,
			nativeLanguage: users.nativeLanguage,
			bioMd: users.bioMd,
			links: users.links,
			commissionsOpen: users.commissionsOpen,
			commissionsMd: users.commissionsMd,
			avatarAssetId: users.avatarAssetId,
			profilePublic: users.profilePublic,
			publicArchiveEnabled: users.publicArchiveEnabled,
			hiddenFromBrowse: users.hiddenFromBrowse
		})
		.from(users)
		.where(eq(users.id, user.id));

	const totp = await totpStatus(db, user.id);
	const totpAvailable = secretsAvailable();
	// While setup is pending, hand the screen the secret and a QR to redraw.
	let totpSetup: { secret: string; otpauthUri: string; qr: string } | null = null;
	if (totp.status === 'pending' && totpAvailable) {
		const pending = await pendingEnrollment(db, user.id, user.email);
		if (pending) totpSetup = { ...pending, qr: await QRCode.toDataURL(pending.otpauthUri) };
	}
	const embeddings = await embeddingsView(db, user.id);
	const embeddingIndexes = (await embeddingIndexStatus(db, user.id)).filter(
		(index) => embeddings.ready || (index.state !== 'off' && index.state !== 'deleted')
	);

	return {
		displayName: user.displayName,
		email: user.email,
		assetsConfigured: (await effectiveAssetConfig(db)) !== null,
		// Only the profile's avatar hint shows it.
		maxImageBytes:
			params.section === undefined ? imageLimit(await accountLimits(db, user.id)) : MAX_IMAGE_BYTES,
		isAdmin: user.role === 'admin',
		role: user.role,
		origin: publicOrigin(url),
		profile,
		preferences: await userPreferences(db, user.id),
		pageSetup: await userPageSetup(db, user.id),
		assistant: await accountLlmView(db, user.id),
		toolCallLimitMax: MAX_TOOL_BUDGET,
		// Only the Activity page reads it; it pages through ?page=N.
		activity:
			params.section === 'activity'
				? await accountActivity(
						db,
						user.id,
						requestTimeZone(cookies),
						Number(url.searchParams.get('page')) || 0
					)
				: null,
		// Changes by others, deletes, renames and moves; pages through ?events=N.
		activityEvents:
			params.section === 'activity'
				? await accountEvents(db, user.id, Number(url.searchParams.get('events')) || 0)
				: null,
		reviewAreaLimitDefault: DEFAULT_REVIEW_AREA_BUDGET,
		reviewAreaLimitMin: MIN_REVIEW_AREA_BUDGET,
		reviewAreaLimitMax: MAX_REVIEW_AREA_BUDGET,
		// Only the Usage page reads it; each source pages through its own
		// ?assistant=N, ?embeddings=N, ?voice=N (zero-based, newest first).
		usage:
			params.section === 'usage'
				? await accountUsage(
						db,
						user.id,
						Object.fromEntries(
							USAGE_SOURCE_IDS.map((id) => [id, Number(url.searchParams.get(id)) || 0])
						)
					)
				: null,
		// The provider presets and tone presets, sent through so the client need
		// not import the server-only modules.
		providers: PROVIDER_PRESETS.map((p) => ({
			id: p.id,
			label: p.label,
			baseUrl: p.baseUrl,
			keyHint: p.keyHint,
			docsUrl: p.docsUrl
		})),
		embeddings,
		// The writer's connection profiles, without keys (whole on Connections,
		// the slim list for the Embeddings picker on Assistant, see
		// connectionsData), and what each type can be made with.
		...(await connectionsData(user.id, params.section)),
		connectionProviders: profileProviders(),
		// The Voice section: the speech service settings without the key, and
		// the services on offer.
		voice: await voiceView(db, user.id),
		// What listening has cost this calendar month, in the writer's zone.
		voiceSpend: await speechSpendThisMonth(db, user.id, requestTimeZone(cookies)),
		speechProviders: SPEECH_PRESETS,
		secretsAvailable: secretsAvailable(),
		// The search index of each universe. With embeddings off, only the
		// indexed ones, so their passages can still be deleted.
		embeddingIndexes,
		// Which model to suggest for each role, on every provider.
		modelGuide: { tiers: ROLE_TIER, providers: MODEL_GUIDE },
		personas: PERSONAS.map((p) => ({ id: p.id, label: p.label, description: p.description })),
		sessions: await listSessions(db, user.id, sessionId),
		// How the sensitive actions ask who is there: the password, the outside
		// provider when one is connected, or neither while a fresh provider
		// sign-in is still good.
		reauth: await reauthView(user.id, sessionId, cookies),
		graceDays: DELETION_GRACE_DAYS,
		twoFactor: {
			status: totp.status,
			confirmedAt: totp.confirmedAt,
			available: totpAvailable,
			recoveryRemaining: totp.status === 'on' ? await recoveryCodesRemaining(db, user.id) : 0
		},
		totpSetup,
		passkeys: await listPasskeys(db, user.id),
		passkeysAvailable: secretsAvailable(),
		oidc: await oidcSecurityView(user.id, totp.status === 'on', cookies),
		exports: await listUserExports(db, user.id, { scope: 'account' }),
		libraryFiles: await listUserExports(db, user.id, { scope: 'library' }),
		// The Invites section: how many codes the admin has granted, and the
		// ones already generated. The section hides while both are empty.
		inviteAllowance: await userInviteAllowance(db, user.id),
		myInvites: await listUserInviteCodes(db, user.id),
		externalAccess: {
			available: externalAccessAvailable,
			shown: externalAccessShown,
			enabled: await mcpAccountEnabled(db, user.id),
			apps,
			tokens,
			tokenExpiryDays: [...PERSONAL_TOKEN_EXPIRY_DAYS],
			tokenDefaultDays: PERSONAL_TOKEN_DEFAULT_DAYS,
			// Making a token asks for a code as well when two-factor is on.
			needsCode: totp.status === 'on'
		}
	};
};

async function reauthView(userId: string, sessionId: string, cookies: Cookies) {
	const provider = await accountProvider(db, userId);
	return {
		hasPassword: await accountHasPassword(db, userId),
		// Only an identity at the configured provider can confirm; with neither
		// it nor a password, the page points to the password reset email.
		provider: provider?.connected ? provider.name : null,
		grantExpiresAt: reauthGrantExpiry(cookies.get(REAUTH_GRANT_COOKIE), userId, sessionId),
		// Why the last confirmation with the provider failed, read once.
		error: takeReauthError(cookies)
	};
}

// The provider block on Security: shown while a provider is configured or an
// identity is still connected, so a left-over one can be disconnected.
async function oidcSecurityView(userId: string, needsCode: boolean, cookies: Cookies) {
	const settings = oidcSettings();
	const methods = await signInMethods(db, userId, settings);
	const identities = (await listIdentities(db, userId)).map((identity) => ({
		...identity,
		providerName: identityProviderName(identity.issuer, settings),
		// Shown only; disconnecting checks again under a lock (unlinkIdentity).
		removal: methods ? identityRemoval(methods, identity.id) : 'last_method'
	}));
	const current = identities.find((identity) => isConfiguredIssuer(identity.issuer, settings));
	return {
		name: settings?.name ?? null,
		// One identity per provider: connecting is offered until this one is.
		canConnect: settings !== null && !current,
		identities,
		needsCode,
		// Read once, even with no provider configured, so it does not linger.
		notice: oidcLinkMessage(
			takeOidcLinkResult(cookies),
			settings?.name ?? 'The provider',
			current?.email ?? null
		)
	};
}

async function userInviteAllowance(dbc: typeof db, userId: string): Promise<number> {
	const [row] = await dbc
		.select({ allowance: users.inviteAllowance })
		.from(users)
		.where(eq(users.id, userId));
	return row?.allowance ?? 0;
}

// An extra-parameters box holds a JSON object, or nothing at all: a blank box
// clears what is stored, and anything unreadable is refused rather than saved
// as a setting that would never take effect.
function paramsField(raw: string): ExtraParams | 'invalid' {
	const text = raw.trim();
	if (!text) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return 'invalid';
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'invalid';
	return parsed as ExtraParams;
}

// The Assistant forms post only the fields the writer edited since the form
// last loaded or saved (see AccountAssistant), so each save writes what it
// posts and leaves every other field as stored. A checkbox the writer edited is
// posted, empty when unchecked.
function checkboxField(data: FormData, name: string): boolean | undefined {
	return data.has(name) ? data.get(name) === 'on' : undefined;
}

// Prices are typed in dollars per million tokens and stored per token.
const TOKENS_PER_MILLION = 1_000_000;

// Save the Endpoint form; null when it saved. Test connection submits the
// same form and saves it first, so the test runs against what is on screen.
// test: for Test connection, which must not run on a connection the writer
// was not shown.
async function saveEndpointForm(userId: string, data: FormData, test = false) {
	const profile = formText(data, 'toolProfile');
	// An empty box clears the figure (null), rather than being left out, so the
	// writer can remove a cap they set earlier. Anything that is not a
	// non-negative number is refused instead of silently clearing it.
	const usdField = (name: string): number | null | 'invalid' => {
		const raw = formText(data, name).trim();
		if (!raw) return null;
		const value = Number(raw);
		if (!Number.isFinite(value) || value < 0) return 'invalid';
		return value > 0 ? value : null;
	};
	// A whole number from 1 up to the instance maximum. Written only when
	// posted, so an account that never chose a limit follows the default.
	const limitRaw = formText(data, 'toolCallLimit').trim();
	const toolCallBudget = limitRaw ? Number(limitRaw) : undefined;
	if (
		toolCallBudget !== undefined &&
		(!Number.isInteger(toolCallBudget) || toolCallBudget < 1 || toolCallBudget > MAX_TOOL_BUDGET)
	) {
		return fail(400, {
			scope: 'assistant-endpoint',
			message: `Enter a whole number of lookups from 1 to ${MAX_TOOL_BUDGET}.`
		});
	}
	const areaRaw = formText(data, 'reviewAreaLimit').trim();
	const reviewAreaBudget = areaRaw ? Number(areaRaw) : undefined;
	if (
		reviewAreaBudget !== undefined &&
		(!Number.isInteger(reviewAreaBudget) ||
			reviewAreaBudget < MIN_REVIEW_AREA_BUDGET ||
			reviewAreaBudget > MAX_REVIEW_AREA_BUDGET)
	) {
		return fail(400, {
			scope: 'assistant-endpoint',
			message: `Enter a whole number of lookups per review area from ${MIN_REVIEW_AREA_BUDGET} to ${MAX_REVIEW_AREA_BUDGET}.`
		});
	}
	const spendCapUsd = data.has('spendCapUsd') ? usdField('spendCapUsd') : undefined;
	const spendWarnUsd = data.has('spendWarnUsd') ? usdField('spendWarnUsd') : undefined;
	if (spendCapUsd === 'invalid' || spendWarnUsd === 'invalid') {
		return fail(400, {
			scope: 'assistant-endpoint',
			message: 'Enter an amount in dollars, or leave it blank.'
		});
	}
	const extraParams = data.has('extraParams')
		? paramsField(String(data.get('extraParams')))
		: undefined;
	if (extraParams === 'invalid') {
		return fail(400, { scope: 'assistant-endpoint', message: EXTRA_PARAMS_MESSAGE });
	}
	const webSearch = checkboxField(data, 'webSearch');
	const cacheRaw = formText(data, 'cacheTtl');
	const cacheTtl = (CACHE_TTLS as readonly string[]).includes(cacheRaw)
		? (cacheRaw as CacheTtl)
		: undefined;
	const result = await saveAccountLlmConfig(db, userId, {
		extraParams,
		webSearch,
		cacheTtl,
		spendCapUsd,
		spendWarnUsd,
		toolCallBudget,
		reviewAreaBudget,
		toolProfile: (TOOL_PROFILES as readonly string[]).includes(profile)
			? (profile as ToolProfile)
			: undefined,
		// Saves nothing when it was shown for another connection. The 409
		// reloads the page data.
		...shownAssistantProfile(data)
	});
	if (!result.ok) {
		return fail(result.stale ? 409 : 400, { scope: 'assistant-endpoint', message: result.reason });
	}
	if (test && result.elsewhere) {
		return fail(409, {
			scope: 'assistant-endpoint',
			message: `Not tested, because the Assistant now uses another connection, picked somewhere else such as in another tab.${result.elsewhere.savedSome ? ' Your other changes were saved.' : ''} Check the settings and test again.`
		});
	}
	return null;
}

// The Assistant profile the form was shown for ('' for none).
function shownAssistantProfile(data: FormData) {
	return { profileId: data.has('shownProfile') ? formText(data, 'shownProfile') : undefined };
}

// Runs a change that may move what embeddings run on (the model, the
// profile in use, that profile's server), stops index runs under the old
// model or server, and says what it stopped or left out of date. Only a
// change to an Embeddings connection can (embeddings false runs it alone).
async function embeddingsChange<T extends { ok: boolean }>(
	userId: string,
	embeddings: boolean,
	change: () => Promise<T>
): Promise<{ result: T; notice?: string }> {
	if (!embeddings) return { result: await change() };
	// shortcut: before and after are read outside the users row lock, so a save
	// landing in between can skew the notice (runs still stop on their own
	// check of model and server); read them under the change's lock if that matters.
	const before = await embeddingsSettings(db, userId);
	const result = await change();
	if (!result.ok) return { result };
	const after = await embeddingsSettings(db, userId);
	const move = await embeddingsMove(db, userId, before, after);
	// A run would only stop at its next request. Any switch stops it, as the
	// page's question says.
	const stopped =
		move.moved || move.switched || (before.ready && !after.ready)
			? await cancelEmbeddingsJobs(userId)
			: 0;
	const notices = [
		move.indexStale
			? 'Your search index was made with another model or server. Index your universes again to search them by meaning. That takes a while and, on a paid service, costs money.'
			: '',
		move.indexCurrent ? 'Your search index is current.' : '',
		// Not ready says more than a move: the new model or server cannot run yet.
		stopped > 0 && after.ready
			? 'Indexing that was running has stopped. Index your universes again under Search index to finish.'
			: '',
		stopped > 0 && !after.ready
			? 'Indexing that was running has stopped, because embeddings are now turned off or not fully set up. To keep searching by meaning, finish the settings and index your universes again under Search index.'
			: ''
	].filter(Boolean);
	return { result, ...(notices.length > 0 ? { notice: notices.join(' ') } : {}) };
}

async function isEmbeddings(userId: string, id: string) {
	return (await listProfiles(db, userId, 'embeddings')).some((p) => p.id === id);
}

// Save the Embeddings form. Its Test submits the same form, so the test runs
// against what is on screen.
async function saveEmbeddingsForm(userId: string, data: FormData) {
	const { result, notice } = await embeddingsChange(userId, true, () =>
		saveEmbeddingsConfig(db, userId, {
			enabled: checkboxField(data, 'embeddingsEnabled'),
			autoIndex: checkboxField(data, 'embeddingsAutoIndex'),
			model: data.has('embeddingsModel') ? formText(data, 'embeddingsModel') : undefined,
			shownProfileId: data.has('embeddingsShownProfile')
				? formText(data, 'embeddingsShownProfile')
				: undefined
		})
	);
	if (!result.ok) {
		return fail(result.stale ? 409 : 400, { scope: 'embeddings', message: result.reason });
	}
	return { notice };
}

// Save the Voice form; null when it saved. Only the posted fields are
// written. Test connection submits the same form and saves it first.
async function saveVoiceForm(userId: string, data: FormData) {
	// A blank box clears the figure; anything else must be an amount.
	const usd = (name: string): number | null | undefined | 'invalid' => {
		if (!data.has(name)) return undefined;
		const raw = formText(data, name).trim();
		if (!raw) return null;
		const value = Number(raw);
		return Number.isFinite(value) && value >= 0 ? value : 'invalid';
	};
	const cap = usd('voiceSpendCap');
	if (cap === 'invalid') {
		return fail(400, { scope: 'voice', message: 'Enter an amount in dollars, or leave it blank.' });
	}
	const posted = (name: string) => (data.has(name) ? formText(data, name) : undefined);
	const result = await saveVoiceSettings(db, userId, {
		voiceId: posted('voice'),
		voiceName: posted('voiceName'),
		model: posted('voiceModel'),
		format: posted('voiceFormat'),
		spendCapUsd: cap,
		shownProfileId: posted('voiceShownProfile'),
		shownEndpoint: posted('voiceShownEndpoint')
	});
	if (!result.ok) {
		return fail(result.stale ? 409 : 400, { scope: 'voice', message: result.reason });
	}
	return null;
}

// The Connections section reads the whole profiles; a section with a
// connection picker (Assistant, Voice) reads the slim list.
async function connectionsData(userId: string, section: string | undefined) {
	const whole = section === 'connections';
	const views =
		whole || section === 'assistant' || section === 'voice' ? await listProfiles(db, userId) : [];
	return {
		connections: views.map(({ id, type, name, inUse }) => ({ id, type, name, inUse })),
		connectionDetails: whole ? views : []
	};
}

// The connection type a form names; anything else is refused by the module.
function profileType(data: FormData): ProfileType {
	return formText(data, 'type') as ProfileType;
}

// An amount the writer typed: blank is none, anything else must be a
// non-negative number.
function amountField(data: FormData, name: string): number | undefined | 'invalid' {
	const raw = formText(data, name).trim();
	if (!raw) return undefined;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? value : 'invalid';
}

// The per-model settings a Connections page Models form posts, laid over
// what is stored. The form posts only the boxes the writer edited (a price
// pair whole, an unticked box as empty); a field not posted keeps what is
// stored, so another tab's save of other models or boxes stays. A model's
// entry from discovery stays.
function postedModels(
	type: ProfileType,
	data: FormData,
	stored: ProfileModels
): ProfileModels | string {
	// No prototype, so a model id such as __proto__ is just a key.
	const models: ProfileModels = Object.assign(Object.create(null), stored);
	const prefixes =
		type === 'assistant' ? ['price-in-', 'price-out-', 'context-', 'vision-'] : ['price-'];
	const posted = new Set<string>();
	for (const name of data.keys()) {
		const prefix = prefixes.find((p) => name.startsWith(p));
		if (prefix) posted.add(name.slice(prefix.length));
	}
	// A half not posted keeps what is stored; a posted one is per million.
	const half = (name: string, kept: number | undefined) => {
		if (!data.has(name)) return kept;
		const value = amountField(data, name);
		return value === 'invalid' || value === undefined ? value : value / TOKENS_PER_MILLION;
	};
	for (const model of posted) {
		if (!model.trim()) continue;
		const entry = { ...models[model] };
		if (type === 'assistant') {
			const prompt = half(`price-in-${model}`, entry.priceManual?.prompt);
			const completion = half(`price-out-${model}`, entry.priceManual?.completion);
			const context = amountField(data, `context-${model}`);
			if (prompt === 'invalid' || completion === 'invalid' || context === 'invalid') {
				return `Enter amounts for ${model} as numbers, or leave them empty.`;
			}
			if (data.has(`price-in-${model}`) || data.has(`price-out-${model}`)) {
				if ((prompt === undefined) !== (completion === undefined)) {
					return `Enter both prices for ${model}, or leave both empty.`;
				}
				if (prompt === undefined || completion === undefined) delete entry.priceManual;
				else entry.priceManual = { prompt, completion };
			}
			if (data.has(`context-${model}`)) {
				if (context === undefined) delete entry.contextManual;
				else entry.contextManual = context;
			}
			if (data.has(`vision-${model}`)) {
				if (data.get(`vision-${model}`) === 'on') entry.vision = true;
				else delete entry.vision;
			}
		} else {
			const price = amountField(data, `price-${model}`);
			if (price === 'invalid')
				return `Enter the price for ${model} as a number, or leave it empty.`;
			const key = type === 'embeddings' ? 'pricePerToken' : 'pricePer1kCharsUsd';
			if (price === undefined) delete entry[key];
			else entry[key] = type === 'embeddings' ? price / TOKENS_PER_MILLION : price;
		}
		models[model] = entry;
	}
	return models;
}

export const actions: Actions = {
	// Connections (connection profiles). The key is never sent back; every
	// change answers with a scope the page shows its message under.
	createConnection: async ({ request, locals }) => {
		const data = await request.formData();
		const type = profileType(data);
		const userId = locals.user!.id;
		// Added in use, an Embeddings connection switches embeddings to it.
		const { result, notice } = await embeddingsChange(userId, type === 'embeddings', () =>
			createProfile(db, userId, {
				type,
				provider: formText(data, 'provider'),
				name: formText(data, 'name'),
				endpoint: formText(data, 'endpoint'),
				apiKey: formText(data, 'apiKey'),
				use: data.get('use') === '1'
			})
		);
		if (!result.ok) return fail(400, { scope: 'connection-create', type, message: result.reason });
		return {
			scope: 'connection-create',
			type,
			created: result.id,
			...(notice ? { message: notice } : {})
		};
	},
	useConnection: async ({ request, locals }) => {
		const data = await request.formData();
		const type = profileType(data);
		const userId = locals.user!.id;
		const { result, notice } = await embeddingsChange(userId, type === 'embeddings', () =>
			setUseProfile(db, userId, type, formText(data, 'profileId') || null)
		);
		if (!result.ok) return fail(400, { scope: 'connection-use', type, message: result.reason });
		return { scope: 'connection-use', type, saved: true, ...(notice ? { message: notice } : {}) };
	},
	renameConnection: async ({ request, locals }) => {
		const data = await request.formData();
		const result = await updateProfile(db, locals.user!.id, formText(data, 'id'), {
			name: formText(data, 'name')
		});
		if (!result.ok) return fail(400, { scope: 'connection-name', message: result.reason });
		return { scope: 'connection-name', saved: true, versions: result.versions };
	},
	connectionKey: async ({ request, locals }) => {
		const data = await request.formData();
		const apiKey = formText(data, 'apiKey');
		if (!apiKey.trim()) return fail(400, { scope: 'connection-key', message: 'Enter the key.' });
		const result = await updateProfile(db, locals.user!.id, formText(data, 'id'), {
			apiKey,
			// Strict on purpose: a post without the base URL it was typed for is stale.
			shownEndpoint: formText(data, 'shownEndpoint')
		});
		if (!result.ok) {
			return fail(result.stale ? 409 : 400, { scope: 'connection-key', message: result.reason });
		}
		return { scope: 'connection-key', saved: true, versions: result.versions };
	},
	// Asked first on the page: the key goes when the server changes.
	moveConnection: async ({ request, locals }) => {
		const data = await request.formData();
		const userId = locals.user!.id;
		const id = formText(data, 'id');
		const { result, notice } = await embeddingsChange(userId, await isEmbeddings(userId, id), () =>
			updateProfile(db, userId, id, {
				endpoint: formText(data, 'endpoint'),
				// Strict on purpose, as for the key.
				shownEndpoint: formText(data, 'shownEndpoint')
			})
		);
		if (!result.ok) {
			return fail(result.stale ? 409 : 400, { scope: 'connection-url', message: result.reason });
		}
		const message = [
			result.keyDropped
				? 'Saved. The key was cleared because the server changed. Enter the key for the new server.'
				: '',
			notice ?? ''
		]
			.filter(Boolean)
			.join(' ');
		return {
			scope: 'connection-url',
			saved: true,
			versions: result.versions,
			...(message ? { message } : {})
		};
	},
	duplicateConnection: async ({ request, locals }) => {
		const data = await request.formData();
		const result = await duplicateProfile(db, locals.user!.id, formText(data, 'id'), {
			name: formText(data, 'name')
		});
		if (!result.ok) return fail(400, { scope: 'connection-duplicate', message: result.reason });
		return { scope: 'connection-duplicate', created: result.id };
	},
	deleteConnection: async ({ request, locals }) => {
		const data = await request.formData();
		// Sent only for a connection in use: another one, or 'none'.
		const picked = formText(data, 'replacement');
		const replacement = picked === 'none' ? null : picked || undefined;
		const userId = locals.user!.id;
		// Deleting the one in use switches embeddings to the replacement; the
		// list the page goes back to shows its notice under the Embeddings picker.
		const id = formText(data, 'id');
		const { result, notice } = await embeddingsChange(userId, await isEmbeddings(userId, id), () =>
			deleteProfile(db, userId, id, replacement)
		);
		if (!result.ok) return fail(400, { scope: 'connection-delete', message: result.reason });
		return { scope: 'connection-delete', deleted: true, ...(notice ? { notice } : {}) };
	},
	testConnection: async ({ request, locals }) => {
		const data = await request.formData();
		const result = await testProfile(
			db,
			locals.user!.id,
			formText(data, 'id'),
			formText(data, 'model')
		);
		// Not a fail(): an embeddings test may have stored a vector size.
		return result.ok
			? { scope: 'connection-test', reply: result.message }
			: { scope: 'connection-test', message: result.reason };
	},
	discoverConnectionModels: async ({ request, locals }) => {
		const data = await request.formData();
		const result = await discoverProfileModels(db, locals.user!.id, formText(data, 'id'));
		if (!result.ok) return fail(400, { scope: 'connection-discover', message: result.reason });
		return {
			scope: 'connection-discover',
			listed: result.models.map((model) => model.id),
			versions: result.versions
		};
	},
	saveConnectionModels: async ({ request, locals }) => {
		const data = await request.formData();
		const type = profileType(data);
		if (!PROFILE_TYPES.includes(type)) error(400, 'Bad request');
		let refused: string | null = null;
		const result = await updateProfile(db, locals.user!.id, formText(data, 'id'), {
			// Strict, as for the key: prices and marks typed for one server.
			shownEndpoint: formText(data, 'shownEndpoint'),
			// Another tab's save since the page loaded: the writer checks first.
			shownUpdatedAt: data.has('shownVersion') ? formText(data, 'shownVersion') : undefined,
			patch: (stored) => {
				if (stored.type !== type) {
					refused = 'The page was out of date. Try again.';
					return null;
				}
				const models = postedModels(type, data, stored.models);
				if (typeof models === 'string') {
					refused = models;
					return null;
				}
				return { models };
			}
		});
		if (!result.ok) {
			return fail(result.stale ? 409 : 400, { scope: 'connection-models', message: result.reason });
		}
		if (refused) return fail(400, { scope: 'connection-models', message: refused });
		return { scope: 'connection-models', saved: true };
	},
	requestExport: async ({ request, locals }) => {
		if (!exportLimit(locals.user!.id).allowed) {
			return fail(429, {
				scope: 'export',
				message: 'Too many exports just now. Try again shortly.'
			});
		}
		const result = await requestExport(db, locals.user!.id, {
			scope: formText(await request.formData(), 'scope') === 'library' ? 'library' : 'account',
			format: 'zip'
		});
		if (!result.ok) return fail(400, { scope: 'export', message: result.reason });
		if (!(await queueUserExport(result.id))) {
			await markExportFailed(db, result.id, 'Could not start the export.');
			return fail(503, { scope: 'export', message: 'Could not start the export. Try again.' });
		}
		return { scope: 'export', queued: true };
	},
	updateName: async ({ request, locals }) => {
		const data = await request.formData();
		const result = await saveIdentity(db, locals.user!.id, {
			displayName: formText(data, 'displayName'),
			penName: formText(data, 'penName'),
			// A form without the field leaves the native language as it is.
			nativeLanguage: data.has('nativeLanguage') ? formText(data, 'nativeLanguage') : undefined
		});
		if (!result.ok) return fail(400, { scope: 'name', message: result.reason });
		return { scope: 'name', saved: true };
	},
	saveProfile: async ({ request, locals }) => {
		const data = await request.formData();
		const result = await saveProfile(db, locals.user!.id, {
			bioMd: formText(data, 'bioMd'),
			profilePublic: data.get('profilePublic') === 'on',
			links: parseLinks(formText(data, 'links')),
			commissionsOpen: data.get('commissionsOpen') === 'on',
			commissionsMd: formText(data, 'commissionsMd')
		});
		if (!result.ok) return fail(400, { scope: 'profile', message: result.reason });
		return { scope: 'profile', saved: true };
	},
	saveBrowseOptOut: async ({ request, locals }) => {
		const data = await request.formData();
		await db
			.update(users)
			.set({ hiddenFromBrowse: data.get('hiddenFromBrowse') === 'on' })
			.where(eq(users.id, locals.user!.id));
		return { scope: 'browse', saved: true };
	},
	uploadAvatar: async ({ request, locals }) => {
		if (!uploadLimit(locals.user!.id).allowed) {
			return fail(429, {
				scope: 'avatar',
				message: 'Too many uploads just now. Try again shortly.'
			});
		}
		const config = await effectiveAssetConfig(db);
		if (!config) {
			return fail(503, { scope: 'avatar', message: ASSETS_OFF_MESSAGE });
		}
		const data = await request.formData();
		const file = data.get('file');
		if (!(file instanceof File) || file.size === 0) {
			return fail(400, { scope: 'avatar', message: 'Choose an image to upload.' });
		}
		const result = await setUserAvatar(db, assetStore(config), config, locals.user!.id, {
			filename: file.name,
			contentType: file.type,
			bytes: Buffer.from(await file.arrayBuffer())
		});
		if (!result.ok) {
			return fail(result.code === 'over_limit' ? 403 : 400, {
				scope: 'avatar',
				message: result.reason
			});
		}
		return { scope: 'avatar', saved: true };
	},
	removeAvatar: async ({ locals }) => {
		await clearUserAvatar(db, locals.user!.id);
		return { scope: 'avatar', saved: true };
	},
	claimHandle: async ({ request, locals }) => {
		const data = await request.formData();
		// Claiming the handle is the first step into public, so the form may
		// carry the author-name choice; it lands as the pen name unless one is
		// already set.
		const penName = formText(data, 'penName');
		if (penName) await setPenNameIfUnset(db, locals.user!.id, penName);
		const result = await claimHandle(db, locals.user!.id, formText(data, 'handle'));
		if (!result.ok) return fail(400, { scope: 'handle', message: result.reason });
		return { scope: 'handle', saved: true };
	},
	enablePublishing: async ({ locals }) => {
		const result = await enableOwnPublishing(db, {
			id: locals.user!.id,
			role: locals.user!.role
		});
		if (!result.ok) return fail(403, { scope: 'handle', message: result.reason });
		return { scope: 'handle', saved: true };
	},
	savePreferences: async ({ request, locals }) => {
		const data = await request.formData();
		const mode = formText(data, 'entityAutocomplete');
		const marks = formText(data, 'continuousSceneMarks');
		const editing = formText(data, 'editingMode');
		const spell = formText(data, 'spellCheck');
		const language = formText(data, 'writingLanguage');
		const streak = formText(data, 'sessionStreak');
		const nonPrinting = formText(data, 'nonPrintingMarks');
		const command = formText(data, 'commandMarkers');
		// Blank or non-numeric means no goal (0); normalise clamps the rest.
		const dailyWordGoal = Math.trunc(Number(data.get('dailyWordGoal'))) || 0;
		if (mode !== 'popup' && mode !== 'ghost' && mode !== 'off') {
			return fail(400, { scope: 'prefs', message: 'Pick an autocomplete mode.' });
		}
		if (marks !== 'shown' && marks !== 'hidden') {
			return fail(400, { scope: 'prefs', message: 'Pick a scene marks option.' });
		}
		if (nonPrinting !== 'shown' && nonPrinting !== 'hidden') {
			return fail(400, { scope: 'prefs', message: 'Pick a non-printing characters option.' });
		}
		if (command !== 'shown' && command !== 'hidden') {
			return fail(400, { scope: 'prefs', message: 'Pick a command markers option.' });
		}
		if (editing !== 'markdown' && editing !== 'rich') {
			return fail(400, { scope: 'prefs', message: 'Pick an editing mode.' });
		}
		if (spell !== 'on' && spell !== 'off') {
			return fail(400, { scope: 'prefs', message: 'Pick a spell-check option.' });
		}
		if (streak !== 'shown' && streak !== 'hidden') {
			return fail(400, { scope: 'prefs', message: 'Pick a streak option.' });
		}
		await savePreferences(db, locals.user!.id, {
			entityAutocomplete: mode,
			continuousSceneMarks: marks,
			editingMode: editing,
			spellCheck: spell,
			// The select constrains the tags; normalise drops anything else.
			writingLanguage: language,
			sessionStreak: streak,
			nonPrintingMarks: nonPrinting,
			commandMarkers: command,
			dailyWordGoal
		});
		return { scope: 'prefs', saved: true };
	},
	saveEditorAppearance: async ({ request, locals }) => {
		const data = await request.formData();
		const font = formText(data, 'editorFont');
		const lineSpacing = formText(data, 'editorLineSpacing');
		if (!isPageFont(font)) return fail(400, { scope: 'editorappearance', message: 'Pick a font.' });
		if (!isLineSpacing(lineSpacing)) {
			return fail(400, { scope: 'editorappearance', message: 'Pick a line spacing.' });
		}
		await savePreferences(db, locals.user!.id, {
			editorFont: font,
			editorFontCustom: sanitiseFontName(data.get('editorFontCustom')),
			editorLineSpacing: lineSpacing,
			editorLineSpacingCm: clampLineSpacingCm(data.get('editorLineSpacingCm'))
		});
		return { scope: 'editorappearance', saved: true };
	},
	toggleAssistant: async ({ request, locals }) => {
		const data = await request.formData();
		// The kill switch: checked means engaged, which turns the Assistant off.
		const enabled = data.get('killSwitch') !== 'on';
		const result = await saveAccountLlmConfig(db, locals.user!.id, { enabled });
		if (!result.ok) return fail(400, { scope: 'assistant-kill', message: result.reason });
		// A running index would only stop at its next request.
		if (!enabled) await cancelEmbeddingsJobs(locals.user!.id);
		return { scope: 'assistant-kill', saved: true };
	},
	saveAssistantIdentity: async ({ request, locals }) => {
		const data = await request.formData();
		const result = await saveAccountLlmConfig(db, locals.user!.id, {
			assistantName: data.has('assistantName') ? formText(data, 'assistantName') : undefined,
			persona: data.has('persona') ? normalisePersona(formText(data, 'persona')) : undefined
		});
		if (!result.ok) return fail(400, { scope: 'assistant-identity', message: result.reason });
		return { scope: 'assistant-identity', saved: true };
	},
	saveAssistantEndpoint: async ({ request, locals }) => {
		const refused = await saveEndpointForm(locals.user!.id, await request.formData());
		return refused ?? { scope: 'assistant-endpoint', saved: true };
	},
	saveAssistantModels: async ({ request, locals }) => {
		const data = await request.formData();
		const posted = (name: string) => (data.has(name) ? formText(data, name).trim() : undefined);
		for (const role of ASSISTANT_ROLES) {
			const extras = posted(`${role}-extraParams`);
			if (extras !== undefined && paramsField(extras) === 'invalid') {
				return fail(400, { scope: 'assistant-models', message: EXTRA_PARAMS_MESSAGE });
			}
		}
		// Each posted field is one the writer edited (see checkboxField). It is
		// laid over what is stored when the save is written, under the row lock,
		// so whatever another save wrote meanwhile stays. A blank field drops
		// the stored entry.
		const result = await saveAccountLlmConfig(db, locals.user!.id, {
			patch: (stored) => {
				const models: ModelMap = { ...stored.models };
				const tuning: TuningMap = {};
				for (const role of ASSISTANT_ROLES) {
					const pick = posted(role);
					if (pick) models[role] = pick;
					else if (pick !== undefined) delete models[role];
					const own = patchRoleTuning(stored.tuning[role], role, posted);
					if (Object.keys(own).length > 0) tuning[role] = own;
				}
				return { models, tuning };
			},
			// Picks made for another connection would go to this one. The 409
			// reloads the page data, so the form shows the one in use.
			...shownAssistantProfile(data)
		});
		if (!result.ok) {
			return fail(result.stale ? 409 : 400, {
				scope: 'assistant-models',
				message: result.reason
			});
		}
		return { scope: 'assistant-models', saved: true };
	},
	testAssistant: async ({ request, locals }) => {
		const refused = await saveEndpointForm(locals.user!.id, await request.formData(), true);
		if (refused) return refused;
		const result = await testAccountConnection(db, locals.user!.id);
		// The save landed even when the test failed, so the page counts it saved.
		if (!result.ok) {
			return fail(400, { scope: 'assistant-test', message: result.reason, landed: true });
		}
		return { scope: 'assistant-test', reply: result.reply };
	},
	saveEmbeddings: async ({ request, locals }) => {
		const saved = await saveEmbeddingsForm(locals.user!.id, await request.formData());
		if (!('notice' in saved)) return saved;
		return { scope: 'embeddings', saved: true, ...(saved.notice ? { message: saved.notice } : {}) };
	},
	testEmbeddings: async ({ request, locals }) => {
		const saved = await saveEmbeddingsForm(locals.user!.id, await request.formData());
		if (!('notice' in saved)) return saved;
		const result = await testEmbeddings(db, locals.user!.id);
		// Not a fail(): the save landed, and only a success reloads the page data.
		if (!result.ok) {
			return {
				scope: 'embeddings-test',
				message: saved.notice ? `${result.reason} ${saved.notice}` : result.reason
			};
		}
		return {
			scope: 'embeddings-test',
			dimensions: result.dimensions,
			...(saved.notice ? { message: saved.notice } : {})
		};
	},
	saveVoice: async ({ request, locals }) => {
		const refused = await saveVoiceForm(locals.user!.id, await request.formData());
		return refused ?? { scope: 'voice', saved: true };
	},
	// Lists the service's voices, which also shows whether the key works. A
	// server checked by trying it also reads a short sample (see probeSummary).
	testVoice: async ({ request, locals, cookies }) => {
		const data = await request.formData();
		const refused = await saveVoiceForm(locals.user!.id, data);
		if (refused) return refused;
		const result = await testVoiceConnection(db, locals.user!.id, {
			signal: request.signal,
			timeZone: requestTimeZone(cookies),
			// Tests the connection the form was saved for, not one switched to since.
			profileId: data.has('voiceShownProfile') ? formText(data, 'voiceShownProfile') : undefined
		});
		const voices = (result.voices ?? []).map((voice) => ({
			id: voice.id,
			name: voice.name,
			category: voice.category ?? ''
		}));
		// Not a fail(): the save landed, and only a success reloads the page data.
		// A failed sample still brings the voices the server listed.
		if (!result.ok) {
			return {
				scope: 'voice-test',
				message: result.reason,
				...(voices.length > 0 ? { found: voices } : {})
			};
		}
		return {
			scope: 'voice-test',
			voices,
			...(result.summary ? { summary: result.summary } : {})
		};
	},
	saveNotifications: async ({ request, locals }) => {
		const data = await request.formData();
		// Only the rows the form showed are written; a row the role does not
		// see keeps its stored value.
		const visible = notificationKindsFor(locals.user!.role);
		const matrix: NotificationMatrix = {
			...(await userPreferences(db, locals.user!.id)).notifications
		};
		for (const kind of visible) {
			matrix[kind] = {
				inApp: data.get(`inapp_${kind}`) === 'on',
				email: data.get(`email_${kind}`) === 'on'
			};
		}
		await savePreferences(db, locals.user!.id, { notifications: matrix });
		return { scope: 'notifyprefs', saved: true };
	},
	savePageSetup: async ({ request, locals }) => {
		const data = await request.formData();
		// Selects constrain the values; normalise drops anything else back to
		// the defaults rather than erroring.
		const setup = normalisePageSetup({
			pageSize: formText(data, 'pageSize'),
			margins: formText(data, 'margins'),
			font: formText(data, 'font'),
			fontCustom: formText(data, 'fontCustom'),
			fontSize: Number(data.get('fontSize')),
			paragraphStyle: formText(data, 'paragraphStyle'),
			lineSpacing: formText(data, 'lineSpacing'),
			lineSpacingCm: Number(data.get('lineSpacingCm')),
			textAlign: formText(data, 'textAlign'),
			gutter: formText(data, 'gutter'),
			sceneBreak: formText(data, 'sceneBreak'),
			pageNumbers: data.get('pageNumbers') === 'on',
			runningHeader: data.get('runningHeader') === 'on'
		});
		await saveUserPageSetup(db, locals.user!.id, setup);
		return { scope: 'pagesetup', saved: true };
	},
	saveAppearance: async ({ request, locals }) => {
		const data = await request.formData();
		const theme = formText(data, 'theme');
		const accent = formText(data, 'accent');
		const systemLightTheme = formText(data, 'systemLightTheme');
		const systemDarkTheme = formText(data, 'systemDarkTheme');
		if (!isTheme(theme)) return fail(400, { scope: 'appearance', message: 'Pick a theme.' });
		if (!isAccentColor(accent)) {
			return fail(400, { scope: 'appearance', message: 'Pick a valid accent colour.' });
		}
		await savePreferences(db, locals.user!.id, {
			theme,
			// The mapping fields only show for 'system'; ignore anything invalid so
			// the stored value falls back to the default in the normaliser.
			...(isConcreteTheme(systemLightTheme) ? { systemLightTheme } : {}),
			...(isConcreteTheme(systemDarkTheme) ? { systemDarkTheme } : {}),
			accent: normaliseAccent(accent)
		});
		return { scope: 'appearance', saved: true };
	},
	saveLibraryView: async ({ request, locals }) => {
		const view = (await request.formData()).get('libraryView');
		if (!(await saveLibraryView(db, locals.user!.id, view))) {
			return fail(400, { scope: 'library', message: 'Pick a library view.' });
		}
		return { scope: 'library', saved: true };
	},
	...securityActions,
	// The Invites section: generate a single-use code against the admin-set
	// allowance, or revoke one that has not been used.
	createInvite: async ({ locals }) => {
		const code = await createUserInvite(db, locals.user!.id);
		if (!code) {
			return fail(400, { scope: 'invites', message: 'You have no invites left.' });
		}
		return { scope: 'invites', saved: true };
	},
	deleteInvite: async ({ request, locals }) => {
		const inviteId = formText(await request.formData(), 'inviteId');
		if (!isUuid(inviteId) || !(await deleteUserInviteCode(db, locals.user!.id, inviteId))) {
			return fail(400, {
				scope: 'invites',
				message: 'Only your own unused invites can be revoked.'
			});
		}
		return { scope: 'invites', saved: true };
	}
};
