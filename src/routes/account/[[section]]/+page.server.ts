import { accountActivity } from '#lib/server/activity-log';
import { accountEvents } from '#lib/server/activity-events';
import { requestTimeZone } from '#lib/server/timezone';
import { error, fail, redirect, type ActionFailure, type Cookies } from '@sveltejs/kit';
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
	revokeOtherSessions,
	revokeOwnSession,
	saveIdentity,
	saveProfile,
	setAccountPassword,
	startEmailChange
} from '#lib/server/account';
import {
	effectiveAssetConfig,
	clearUserAvatar,
	s3AssetStore,
	setUserAvatar
} from '#lib/server/assets';
import { DELETION_GRACE_DAYS, scheduleAccountDeletion } from '#lib/server/account-deletion';
import { SESSION_COOKIE } from '#lib/server/auth';
import { users } from '#lib/server/db/schema';
import { cancelEmbeddingsJobs, queueEmail, queueUserExport } from '#lib/server/jobs';
import { listUserExports, markExportFailed, requestExport } from '#lib/server/user-exports';
import { exportLimit, uploadLimit } from '#lib/server/rate-limit';
import { saveLibraryView, savePreferences, userPreferences } from '#lib/server/preferences';
import { createUserInvite, deleteUserInviteCode, listUserInviteCodes } from '#lib/server/invites';
import {
	accountLlmView,
	chatChosenModels,
	scopeChosenModels,
	ASSISTANT_ROLES,
	type ExtraParams,
	type TuningMap,
	saveAccountLlmConfig,
	CACHE_TTLS,
	type CacheTtl,
	type ModelContextMap,
	type ModelVisionMap,
	type ModelPricing,
	type ModelMap,
	MAX_TOOL_BUDGET,
	DEFAULT_REVIEW_AREA_BUDGET,
	MAX_REVIEW_AREA_BUDGET,
	MIN_REVIEW_AREA_BUDGET,
	TOOL_PROFILES,
	type ToolProfile,
	CONNECTION_CLEARS
} from '#lib/server/llm/config';
import { CONNECTION_CLEAR_PHRASE } from '#lib/assistant-connection';
import { VOICE_CLEAR_PHRASE } from '#lib/voice-connection';
import { listPhrase } from '#lib/format';
import { discoverModels, testAccountConnection } from '#lib/server/llm/models';
import {
	embeddingsSettings,
	embeddingsView,
	saveEmbeddingsConfig,
	testEmbeddings
} from '#lib/server/llm/embeddings';
import {
	embeddingsMove,
	embeddingsPicks,
	embeddingsServer
} from '#lib/server/llm/embeddings/config';
import { embeddingIndexStatus } from '#lib/server/llm/embeddings/scene-index';
import {
	normaliseProviderId,
	PROVIDER_PRESETS,
	type ProviderId
} from '#lib/server/llm/providers/presets';
import { MODEL_GUIDE, ROLE_TIER, suggestedModel } from '#lib/server/llm/providers/model-guide';
import { patchRoleTuning, resolveRoleModel } from '#lib/assistant-tuning';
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
import {
	beginEnrollment,
	cancelPendingEnrollment,
	confirmEnrollment,
	disableTotp,
	pendingEnrollment,
	recoveryCodesRemaining,
	regenerateRecoveryCodes,
	totpStatus,
	verifyUserTotp
} from '#lib/server/two-factor';
import { listPasskeys, removePasskey } from '#lib/server/passkeys';
import {
	checkReauth,
	REAUTH_GRANT_COOKIE,
	REAUTH_GRANT_COOKIE_OPTIONS,
	reauthGrantExpiry,
	reauthRefusal,
	takeReauthError
} from '#lib/server/reauth';
import { MIN_PASSWORD } from '#lib/password';
import { NO_WAY_TO_CONFIRM } from '#lib/reauth';
import { logEvent } from '#lib/server/log';
import {
	accountProvider,
	accountReturnPath,
	authorizationUrlAllowed,
	hasIdentityFor,
	identityProviderName,
	isConfiguredIssuer,
	listIdentities,
	OIDC_CHALLENGE_COOKIE,
	OIDC_COOKIE_OPTIONS,
	oidcConfiguration,
	oidcLinkMessage,
	oidcRedirectUri,
	oidcSettings,
	startOidcFlow,
	takeOidcLinkResult,
	unlinkIdentity
} from '#lib/server/oidc';
import { identityRemoval, signInMethods } from '#lib/server/sign-in-methods';
import QRCode from 'qrcode';
import { formText } from '#lib/server/validation';
import { accountLimits } from '#lib/server/quotas';
import { imageLimit, MAX_IMAGE_BYTES } from '#lib/quota';
import {
	createPersonalToken,
	listGrants,
	listPersonalTokens,
	revokeGrant
} from '#lib/server/mcp/oauth';
import { PERSONAL_TOKEN_DEFAULT_DAYS, PERSONAL_TOKEN_EXPIRY_DAYS } from '#lib/server/mcp/constants';
import {
	mcpAccountEnabled,
	mcpInstanceEnabled,
	setMcpAccountEnabled
} from '#lib/server/mcp/settings';
import { ASSETS_OFF_MESSAGE } from '#lib/server/asset-storage-message';
import {
	saveVoiceSettings,
	testVoiceConnection,
	VOICE_CLEARS,
	voiceView
} from '#lib/server/tts/settings';
import { speechSpendThisMonth } from '#lib/server/tts/usage';
import { normaliseSpeechProviderId, SPEECH_PRESETS } from '#lib/server/tts/presets';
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

const NEEDS_PASSWORD_TO_DISCONNECT = 'Set a password first, then you can disconnect this.';

type ReauthEvent = {
	locals: App.Locals;
	cookies: Pick<Cookies, 'get'>;
};

// The sensitive actions ask who is there, so a bare session is not enough:
// the password (read from `field`), or a fresh sign-in with the outside
// provider, which leaves a grant cookie for a few minutes (see reauth.ts).
// Password attempts share one throttle across the actions, so a borrowed
// session cannot brute-force the password through them; passkey registration
// is gated the same way in its own API endpoint. Returns the failure to answer
// with, or null to go on.
// With `acknowledge`, a form sent in place of the password on a provider
// confirmation (reauthGrant, or no password typed) must also carry the "I
// understand" tick (see ReauthField): the confirm dialog that stands between
// one click and the action needs JavaScript. A typed password is checked as
// usual instead and needs no tick, so a form that shows the password field
// (the browser's clock may run out the grant before the server does) works.
async function reconfirm(
	event: ReauthEvent,
	data: FormData,
	scope: string,
	{ field = 'password', acknowledge = false }: { field?: string; acknowledge?: boolean } = {}
): Promise<ActionFailure<{ scope: string; message: string }> | null> {
	const userId = event.locals.user!.id;
	const outcome = await checkReauth(db, {
		userId,
		sessionId: event.locals.session!.id,
		cookies: event.cookies,
		password: formText(data, field),
		usedGrant: formText(data, 'reauthGrant') === '1'
	});
	if (outcome.status === 'ok') {
		// A grant only counts when no password was typed in its place (see
		// checkReauth), so a grant here always stands in for the password.
		if (acknowledge && outcome.via === 'grant' && formText(data, 'understood') !== 'on') {
			return fail(400, { scope, message: 'Tick "I understand" to go on.' });
		}
		return null;
	}
	const provider =
		outcome.status === 'needs_provider' || outcome.status === 'grant_expired'
			? await accountProvider(db, userId)
			: null;
	return fail(outcome.status === 'limited' ? 429 : 400, {
		scope,
		message: reauthRefusal(
			outcome,
			provider?.name ?? null,
			field === 'currentPassword'
				? 'That is not your current password.'
				: 'That password is not right.'
		)
	});
}

// Opening the account to outside programs (turning access on, making a
// personal access token) hands out a credential that outlives the session, so
// it asks who is there: the password or a fresh provider sign-in, and the
// authenticator code when two-factor is on. Returns the failure to answer
// with, or null to go on.
async function confirmIdentity(event: ReauthEvent, data: FormData, scope: string) {
	const userId = event.locals.user!.id;
	const refused = await reconfirm(event, data, scope);
	if (refused) return refused;
	if ((await totpStatus(db, userId)).status === 'on') {
		const code = formText(data, 'code').replace(/\s+/g, '');
		if (!(await verifyUserTotp(db, userId, code))) {
			return fail(400, {
				scope,
				message:
					'That code is not right. Enter the current code from your authenticator app. Each code works once, so if you have just used this one, wait for the next.'
			});
		}
	}
	return null;
}

export const load: PageServerLoad = async ({ locals, params, url, cookies }) => {
	// Profile rests on /account itself; the other sections have their own page.
	if (
		params.section !== undefined &&
		![
			'security',
			'display',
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
	const embeddingProfiles = await listProfiles(db, user.id, 'embeddings');
	const embeddingIndexes = (await embeddingIndexStatus(db, user.id)).filter(
		(index) => embeddings.ready || (index.state !== 'off' && index.state !== 'deleted')
	);
	const picks = await embeddingsPicks(db, user.id);
	// An index started or finished: a move of model or server leaves it out of
	// date or stops its run.
	const embeddingsIndexed = embeddingIndexes.some(
		(index) => index.state !== 'off' && index.state !== 'deleted'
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
		// Models chosen only on a universe or a story, which need a context
		// window and a price like the account's own.
		scopeModels: await scopeChosenModels(db, user.id),
		// Models picked only for one chat, which can be marked as able to read
		// images like any other.
		chatModels: await chatChosenModels(db, user.id),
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
		// The Embeddings profiles ('' for none) a switch to would move to another
		// model or server while an index exists: the server then marks it out of
		// date or stops its run, so the page asks first.
		embeddingsSwitchStales: embeddingsIndexed
			? [
					...(embeddings.model ? [''] : []),
					...embeddingProfiles
						.filter(
							(c) =>
								(picks[c.id] ?? '') !== embeddings.model ||
								embeddingsServer(c) !== embeddings.server
						)
						.map((c) => c.id)
				]
			: [],
		embeddingsIndexed,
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
async function saveEndpointForm(userId: string, data: FormData) {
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
		apiKey: formText(data, 'apiKey'),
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
		// This form never changes the connection (see switchAssistantConnection),
		// and saves nothing when it was shown for another one. The 409 reloads
		// the page data.
		...shownAssistantConnection(data)
	});
	if (!result.ok) {
		return fail(result.stale ? 409 : 400, { scope: 'assistant-endpoint', message: result.reason });
	}
	return null;
}

function shownAssistantConnection(data: FormData) {
	return {
		shownProvider: data.has('shownProvider')
			? normaliseProviderId(data.get('shownProvider'))
			: undefined,
		shownEndpoint: data.has('shownEndpoint') ? formText(data, 'shownEndpoint') : undefined
	};
}

// What a change of connection may clear: the comma list the page counted
// when it asked first (see SaveAccountInput.mayClear). Absent skips the check.
function mayClear<T extends string>(data: FormData, kinds: readonly T[]): T[] | undefined {
	if (!data.has('mayClear')) return undefined;
	return formText(data, 'mayClear')
		.split(',')
		.filter((kind): kind is T => (kinds as readonly string[]).includes(kind));
}

// Runs a change that may move what embeddings run on (the model, the
// profile in use, that profile's server), stops index runs under the old
// model or server, and says what it stopped or left out of date.
async function embeddingsChange<T extends { ok: boolean }>(
	userId: string,
	change: () => Promise<T>
): Promise<{ result: T; notice?: string }> {
	// shortcut: before and after are read outside the users row lock, so a save
	// landing in between can skew the notice (runs still stop on their own
	// check of model and server); read them under the change's lock if that matters.
	const before = await embeddingsSettings(db, userId);
	const result = await change();
	if (!result.ok) return { result };
	const after = await embeddingsSettings(db, userId);
	const move = await embeddingsMove(db, userId, before, after);
	// A run would only stop at its next request.
	const stopped =
		move.moved || (before.ready && !after.ready) ? await cancelEmbeddingsJobs(userId) : 0;
	const notices = [
		move.indexStale
			? 'Your search index was made with another model or server. Index your universes again to search them by meaning. That takes a while and, on a paid service, costs money.'
			: '',
		// Not ready says more than a move: the new model or server cannot run yet.
		stopped > 0 && after.ready
			? 'Indexing that was running has stopped. Index your universes again under Search index to use the new model or server.'
			: '',
		stopped > 0 && !after.ready
			? 'Indexing that was running has stopped, because embeddings are now turned off or not fully set up. To keep searching by meaning, finish the settings and index your universes again under Search index.'
			: ''
	].filter(Boolean);
	return { result, ...(notices.length > 0 ? { notice: notices.join(' ') } : {}) };
}

// Save the Embeddings form. Its Test submits the same form, so the test runs
// against what is on screen.
async function saveEmbeddingsForm(userId: string, data: FormData) {
	const { result, notice } = await embeddingsChange(userId, () =>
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

// The service the Voice form was shown with ('' for none), as on the
// Assistant forms.
function shownVoiceConnection(data: FormData) {
	return {
		shownProvider: data.has('voiceShownProvider')
			? formText(data, 'voiceShownProvider')
			: undefined,
		shownEndpoint: data.has('voiceShownEndpoint') ? formText(data, 'voiceShownEndpoint') : undefined
	};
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
	const price = usd('voicePrice');
	const cap = usd('voiceSpendCap');
	if (price === 'invalid' || cap === 'invalid') {
		return fail(400, { scope: 'voice', message: 'Enter an amount in dollars, or leave it blank.' });
	}
	const posted = (name: string) => (data.has(name) ? formText(data, name) : undefined);
	const result = await saveVoiceSettings(db, userId, {
		apiKey: formText(data, 'voiceApiKey'),
		voiceId: posted('voice'),
		voiceName: posted('voiceName'),
		model: posted('voiceModel'),
		format: posted('voiceFormat'),
		pricePer1kCharsUsd: price,
		spendCapUsd: cap,
		...shownVoiceConnection(data)
	});
	if (!result.ok) {
		return fail(result.stale ? 409 : 400, { scope: 'voice', message: result.reason });
	}
	return null;
}

// The Connections section reads whole profiles; the Assistant section the
// slim list for its Embeddings picker. Lanes 3-5 load it on their sections.
async function connectionsData(userId: string, section: string | undefined) {
	const views =
		section === 'connections' || section === 'assistant' ? await listProfiles(db, userId) : [];
	return {
		connections: views.map(({ id, type, name, inUse }) => ({ id, type, name, inUse })),
		connectionDetails: section === 'connections' ? views : []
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

// The per-model settings a Connections page Models form posts, for the
// models it lists (`model`, repeated), laid over what is stored. A model's
// entry from discovery stays; what the writer typed is replaced as posted.
function postedModels(
	type: ProfileType,
	data: FormData,
	stored: ProfileModels
): ProfileModels | string {
	// No prototype, so a model id such as __proto__ is just a key.
	const models: ProfileModels = Object.assign(Object.create(null), stored);
	for (const model of data.getAll('model').map(String)) {
		if (!model.trim()) continue;
		const entry = { ...models[model] };
		if (type === 'assistant') {
			const prompt = amountField(data, `price-in-${model}`);
			const completion = amountField(data, `price-out-${model}`);
			const context = amountField(data, `context-${model}`);
			if (prompt === 'invalid' || completion === 'invalid' || context === 'invalid') {
				return `Enter amounts for ${model} as numbers, or leave them empty.`;
			}
			if ((prompt === undefined) !== (completion === undefined)) {
				return `Enter both prices for ${model}, or leave both empty.`;
			}
			if (prompt === undefined || completion === undefined) delete entry.priceManual;
			else
				entry.priceManual = {
					prompt: prompt / TOKENS_PER_MILLION,
					completion: completion / TOKENS_PER_MILLION
				};
			if (context === undefined) delete entry.contextManual;
			else entry.contextManual = context;
			if (data.get(`vision-${model}`) === 'on') entry.vision = true;
			else delete entry.vision;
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
		const { result, notice } = await embeddingsChange(userId, () =>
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
		const { result, notice } = await embeddingsChange(userId, () =>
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
		return { scope: 'connection-name', saved: true };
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
		return { scope: 'connection-key', saved: true };
	},
	// Asked first on the page: the key goes when the server changes.
	moveConnection: async ({ request, locals }) => {
		const data = await request.formData();
		const userId = locals.user!.id;
		const { result, notice } = await embeddingsChange(userId, () =>
			updateProfile(db, userId, formText(data, 'id'), {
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
		return { scope: 'connection-url', saved: true, ...(message ? { message } : {}) };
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
		// Deleting the one in use switches embeddings to the replacement.
		// Its notice is not shown: the page leaves for the list, and the confirm
		// already said what goes out of date.
		const { result } = await embeddingsChange(userId, () =>
			deleteProfile(db, userId, formText(data, 'id'), replacement)
		);
		if (!result.ok) return fail(400, { scope: 'connection-delete', message: result.reason });
		return { scope: 'connection-delete', deleted: true };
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
		return { scope: 'connection-discover', listed: result.models.map((model) => model.id) };
	},
	saveConnectionModels: async ({ request, locals }) => {
		const data = await request.formData();
		const type = profileType(data);
		if (!PROFILE_TYPES.includes(type)) error(400, 'Bad request');
		let refused: string | null = null;
		const result = await updateProfile(db, locals.user!.id, formText(data, 'id'), {
			patch: (stored) => {
				if (stored.type !== type) {
					refused = 'The page was out of date. Try again.';
					return {};
				}
				const models = postedModels(type, data, stored.models);
				if (typeof models === 'string') {
					refused = models;
					return {};
				}
				return { models };
			}
		});
		const message = result.ok ? refused : result.reason;
		if (message) return fail(400, { scope: 'connection-models', message });
		return { scope: 'connection-models', saved: true };
	},
	requestExport: async ({ locals }) => {
		if (!exportLimit(locals.user!.id).allowed) {
			return fail(429, {
				scope: 'export',
				message: 'Too many exports just now. Try again shortly.'
			});
		}
		const result = await requestExport(db, locals.user!.id, { scope: 'account', format: 'zip' });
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
		const result = await setUserAvatar(db, s3AssetStore(config), config, locals.user!.id, {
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
	// A change of provider or base URL, on its own: nothing else on the form
	// rides with it. It applies only over the connection the page showed, and
	// clears what belonged to the old one (see saveAccountLlmConfig).
	switchAssistantConnection: async ({ request, locals }) => {
		const data = await request.formData();
		const result = await saveAccountLlmConfig(db, locals.user!.id, {
			provider: normaliseProviderId(data.get('provider')),
			endpoint: formText(data, 'endpoint'),
			...shownAssistantConnection(data),
			mayClear: mayClear(data, CONNECTION_CLEARS),
			signal: request.signal
		});
		if (!result.ok) {
			return fail(result.stale ? 409 : 400, {
				scope: 'assistant-endpoint',
				message: result.reason
			});
		}
		// The reply names everything the change cleared, some of which the page
		// does not show (choices on universes and stories, extra settings inside
		// a role's Tune window). Without the typed prices the spend cap cannot be
		// applied, so those are named by model.
		const notices: string[] = [];
		const choices = (result.cleared ?? []).flatMap((kind) =>
			kind === 'prices' ? [] : [CONNECTION_CLEAR_PHRASE[kind]]
		);
		if (choices.length > 0) {
			const phrase = listPhrase(choices);
			const verb = choices.length === 1 && result.cleared?.[0] === 'key' ? 'was' : 'were';
			notices.push(
				`${phrase[0].toUpperCase()}${phrase.slice(1)} ${verb} cleared because the provider or base URL changed.`
			);
		}
		const cleared = result.clearedPrices ?? [];
		if (cleared.length > 0) {
			notices.push(
				`The prices you typed for ${cleared.join(', ')} were cleared because the endpoint changed. Enter them again under Models, or your spend cap cannot be applied.`
			);
		}
		return {
			scope: 'assistant-endpoint',
			saved: true,
			...(notices.length > 0 ? { message: `Saved. ${notices.join(' ')}` } : {})
		};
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
		let models: ModelMap = {};
		let provider: ProviderId = 'custom';
		const unpriced: string[] = [];
		const result = await saveAccountLlmConfig(db, locals.user!.id, {
			patch: (stored) => {
				provider = stored.provider;
				models = { ...stored.models };
				const tuning: TuningMap = {};
				for (const role of ASSISTANT_ROLES) {
					const pick = posted(role);
					if (pick) models[role] = pick;
					else if (pick !== undefined) delete models[role];
					const own = patchRoleTuning(stored.tuning[role], role, posted);
					if (Object.keys(own).length > 0) tuning[role] = own;
				}
				// A context window per model (context-<model id>); a blank one drops
				// the writer's entry, so the discovered value applies again.
				const modelContextManual: ModelContextMap = { ...stored.modelContextManual };
				for (const field of data.keys()) {
					if (!field.startsWith('context-')) continue;
					const model = field.slice('context-'.length);
					const tokens = Number(posted(field));
					if (Number.isFinite(tokens) && tokens > 0) modelContextManual[model] = Math.floor(tokens);
					else delete modelContextManual[model];
				}
				// A pair of prices per model (price-in-<model id> and
				// price-out-<model id>), in dollars per million tokens; a half not
				// posted keeps what is stored. Both blank drops the writer's entry.
				// Half a price, or one that is not an amount, cannot cost a request:
				// that model's entry is left as it was, the rest of the form still
				// saves, and the reply says which model to finish.
				const modelPricingManual: ModelPricing = { ...stored.modelPricingManual };
				const priced = new Set(
					[...data.keys()].flatMap((field) => {
						const match = /^price-(?:in|out)-(.+)$/.exec(field);
						return match ? [match[1]] : [];
					})
				);
				for (const model of priced) {
					const was = stored.modelPricingManual?.[model];
					const half = (name: string, kept: number | undefined) => {
						const raw = posted(name);
						if (raw === undefined) return kept;
						if (!raw) return undefined;
						const value = Number(raw);
						return Number.isFinite(value) && value >= 0 ? value / TOKENS_PER_MILLION : null;
					};
					const prompt = half(`price-in-${model}`, was?.prompt);
					const completion = half(`price-out-${model}`, was?.completion);
					if (prompt === undefined && completion === undefined) delete modelPricingManual[model];
					else if (prompt == null || completion == null) unpriced.push(model);
					else modelPricingManual[model] = { prompt, completion };
				}
				// Whether a model can read images (vision-<model id>), a checkbox
				// posted only when edited: on marks it, empty unmarks it.
				const modelVision: ModelVisionMap = { ...stored.modelVision };
				for (const field of data.keys()) {
					if (!field.startsWith('vision-')) continue;
					const model = field.slice('vision-'.length);
					if (checkboxField(data, field)) modelVision[model] = true;
					else delete modelVision[model];
				}
				return { models, tuning, modelContextManual, modelPricingManual, modelVision };
			},
			// A provider switch that landed after the form was shown cleared the
			// picks, prices and context windows; this save would put the old
			// provider's back (#1956), or another host's prices (#1978). The 409
			// reloads the page data, so the form shows the new connection.
			...shownAssistantConnection(data)
		});
		if (!result.ok) {
			return fail(result.stale ? 409 : 400, {
				scope: 'assistant-models',
				message: result.reason
			});
		}
		// A model this save took off its last role has no price boxes after the
		// reload, so its unfinished pair is dropped without a word.
		const onForm = new Set([
			...ASSISTANT_ROLES.map((role) =>
				resolveRoleModel(models, role, suggestedModel(provider, role))
			),
			...(await scopeChosenModels(db, locals.user!.id)),
			...(await chatChosenModels(db, locals.user!.id))
		]);
		const unfinished = unpriced.filter((model) => onForm.has(model));
		if (unfinished.length > 0) {
			return {
				scope: 'assistant-models',
				saved: true,
				message: `Saved, except the price for ${unfinished.join(', ')}. Enter both prices as dollar amounts, or leave both empty.`,
				// The page keeps these models' price edits unsaved.
				unfinished
			};
		}
		return { scope: 'assistant-models', saved: true };
	},
	testAssistant: async ({ request, locals }) => {
		const refused = await saveEndpointForm(locals.user!.id, await request.formData());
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
	// A change of voice service or base URL, on its own, like
	// switchAssistantConnection.
	switchVoiceConnection: async ({ request, locals }) => {
		const data = await request.formData();
		const result = await saveVoiceSettings(db, locals.user!.id, {
			provider: normaliseSpeechProviderId(data.get('voiceProvider')),
			endpoint: data.has('voiceEndpoint') ? formText(data, 'voiceEndpoint') : undefined,
			...shownVoiceConnection(data),
			mayClear: mayClear(data, VOICE_CLEARS),
			signal: request.signal
		});
		if (!result.ok) {
			return fail(result.stale ? 409 : 400, { scope: 'voice', message: result.reason });
		}
		const cleared = (result.cleared ?? []).map((kind) => VOICE_CLEAR_PHRASE[kind]);
		const phrase = listPhrase(cleared);
		return {
			scope: 'voice',
			saved: true,
			...(cleared.length > 0
				? {
						message: `Saved. ${phrase[0].toUpperCase()}${phrase.slice(1)} ${cleared.length === 1 ? 'was' : 'were'} cleared because the service or its address changed.`
					}
				: {})
		};
	},
	// Lists the service's voices, which also shows whether the key works. A
	// server checked by trying it also reads a short sample (see probeSummary).
	testVoice: async ({ request, locals, cookies }) => {
		const refused = await saveVoiceForm(locals.user!.id, await request.formData());
		if (refused) return refused;
		const result = await testVoiceConnection(db, locals.user!.id, {
			signal: request.signal,
			timeZone: requestTimeZone(cookies)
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
	discoverAssistantModels: async ({ locals }) => {
		const result = await discoverModels(db, locals.user!.id);
		if (!result.ok) return fail(400, { scope: 'assistant-discover', message: result.reason });
		// The connection it ran on, so the page can drop a list that comes back
		// after a change of connection.
		return {
			scope: 'assistant-discover',
			models: result.models,
			connection: `${result.provider} ${result.endpoint}`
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
	startTotp: async ({ locals }) => {
		if (!secretsAvailable()) {
			return fail(503, {
				scope: 'totp',
				message: 'Two-factor authentication is not configured on this site.'
			});
		}
		const result = await beginEnrollment(db, locals.user!.id, locals.user!.email);
		if (!result.ok) return fail(400, { scope: 'totp', message: result.reason });
		// The load now sees a pending enrolment and renders the setup step.
		return { scope: 'totp', setupStarted: true };
	},
	confirmTotp: async ({ request, locals, cookies }) => {
		// Gated at the step that turns it on: a borrowed session that enrols its
		// own authenticator would lock the owner out, and a password reset does
		// not clear two-factor.
		const data = await request.formData();
		const refused = await reconfirm({ locals, cookies }, data, 'totp');
		if (refused) return refused;
		const result = await confirmEnrollment(db, locals.user!.id, formText(data, 'code'));
		if (!result.ok) return fail(400, { scope: 'totp', message: result.reason });
		return { scope: 'totp', recoveryCodes: result.recoveryCodes };
	},
	cancelTotp: async ({ locals }) => {
		// Server-side scoped to an unconfirmed setup: a confirmed enrolment
		// only comes off through the password-gated disable action.
		await cancelPendingEnrollment(db, locals.user!.id);
		return { scope: 'totp', cancelled: true };
	},
	disableTotp: async ({ request, locals, cookies }) => {
		const data = await request.formData();
		const refused = await reconfirm({ locals, cookies }, data, 'totp', { acknowledge: true });
		if (refused) return refused;
		await disableTotp(db, locals.user!.id);
		return { scope: 'totp', disabled: true };
	},
	regenerateRecovery: async ({ request, locals, cookies }) => {
		const data = await request.formData();
		const refused = await reconfirm({ locals, cookies }, data, 'totp');
		if (refused) return refused;
		const codes = await regenerateRecoveryCodes(db, locals.user!.id);
		if (!codes) return fail(400, { scope: 'totp', message: 'Two-factor authentication is off.' });
		return { scope: 'totp', recoveryCodes: codes };
	},
	removePasskey: async ({ request, locals, cookies }) => {
		const data = await request.formData();
		// Removing a sign-in credential is guarded by the password, the same as
		// turning two-factor off: a borrowed session must not weaken sign-in.
		const refused = await reconfirm({ locals, cookies }, data, 'passkeys');
		if (refused) return refused;
		const id = formText(data, 'passkeyId');
		const removed = isUuid(id)
			? await removePasskey(db, locals.user!.id, id, locals.session!.id)
			: 'not_found';
		if (removed === 'last_method') {
			return fail(400, {
				scope: 'passkeys',
				message:
					'This is your only way to sign in. Set a password or add another passkey before you remove it.'
			});
		}
		if (removed !== 'removed') {
			return fail(400, { scope: 'passkeys', message: 'That passkey could not be removed.' });
		}
		return { scope: 'passkeys', removed: true };
	},
	// Re-confirming with the outside provider in place of the password: starts
	// a round trip that asks for a fresh sign-in there, and comes back to the
	// account section it was started from.
	startReauth: async ({ request, locals, url, cookies }) => {
		const userId = locals.user!.id;
		const data = await request.formData();
		const back = accountReturnPath(formText(data, 'return')) ?? '/account/security';
		const provider = await accountProvider(db, userId);
		const name = provider?.name ?? 'The provider';
		if (!provider?.connected) {
			return fail(400, {
				scope: 'reauth',
				message: (await accountHasPassword(db, userId))
					? 'No sign-in provider is connected to this account. Use your password instead.'
					: NO_WAY_TO_CONFIRM
			});
		}
		const config = await oidcConfiguration();
		const unavailable = () =>
			fail(503, {
				scope: 'reauth',
				message: `${name} is not available right now. Try again later.`
			});
		if (!config) return unavailable();
		const { url: target, cookie } = await startOidcFlow(config, {
			purpose: 'reauth',
			userId,
			redirectUri: oidcRedirectUri(publicOrigin(url)),
			// Ask for the person to sign in again, not a provider session that
			// happens to be open in this browser.
			extraParameters: { prompt: 'login', max_age: '0' },
			returnTo: back
		});
		if (!authorizationUrlAllowed(target)) return unavailable();
		cookies.set(OIDC_CHALLENGE_COOKIE, cookie, OIDC_COOKIE_OPTIONS);
		// The page navigates there, as for connectOidc.
		return { scope: 'reauth', continueTo: target.href };
	},
	// Connecting a provider adds a way in that skips the authenticator code, so
	// it asks for the password (or a fresh confirmation with the provider), and
	// the code when two-factor is on, before sending the browser to the
	// provider.
	connectOidc: async ({ request, locals, url, cookies }) => {
		const userId = locals.user!.id;
		const data = await request.formData();
		const denied = await confirmIdentity({ locals, cookies }, data, 'oidc');
		if (denied) return denied;
		const settings = oidcSettings();
		const name = settings?.name ?? 'The provider';
		const config = await oidcConfiguration(settings);
		if (!config) {
			return fail(503, { scope: 'oidc', message: oidcLinkMessage('unavailable', name)!.text });
		}
		if (await hasIdentityFor(db, userId, config.serverMetadata().issuer)) {
			return fail(400, { scope: 'oidc', message: oidcLinkMessage('already_linked', name)!.text });
		}
		const { url: target, cookie } = await startOidcFlow(config, {
			purpose: 'link',
			userId,
			redirectUri: oidcRedirectUri(publicOrigin(url)),
			// A fresh sign-in at the provider, so a provider session someone else
			// left open on this browser is not connected without a word. The
			// callback checks the provider did ask (signedInDuringFlow).
			extraParameters: { prompt: 'login', max_age: '0' }
		});
		// The page sends the browser to this address, so it must be a web
		// address at the provider, not some other kind of link.
		if (!authorizationUrlAllowed(target)) {
			return fail(503, { scope: 'oidc', message: oidcLinkMessage('unavailable', name)!.text });
		}
		cookies.set(OIDC_CHALLENGE_COOKIE, cookie, OIDC_COOKIE_OPTIONS);
		// The page policy's form-action 'self' stops some browsers following a
		// redirect off-site after a form post, so the page navigates there.
		return { scope: 'oidc', continueTo: target.href };
	},
	disconnectOidc: async ({ request, locals, cookies }) => {
		const userId = locals.user!.id;
		const data = await request.formData();
		// Guarded like removing a passkey: a borrowed session must not change how
		// the account signs in.
		const refused = await reconfirm({ locals, cookies }, data, 'oidc');
		if (refused) return refused;
		const id = formText(data, 'identityId');
		const result = isUuid(id) ? await unlinkIdentity(db, userId, id, locals.session!.id) : null;
		if (!result?.ok) {
			return fail(400, {
				scope: 'oidc',
				message:
					result?.reason === 'needs_password'
						? NEEDS_PASSWORD_TO_DISCONNECT
						: result?.reason === 'last_method'
							? 'Set a password or add a passkey before you disconnect this, so you can still sign in.'
							: 'That could not be disconnected.'
			});
		}
		logEvent('info', 'oidc.unlinked', { userId, identityId: id, issuer: result.issuer });
		// A confirmation from the provider no longer counts once it is gone.
		cookies.delete(REAUTH_GRANT_COOKIE, { path: REAUTH_GRANT_COOKIE_OPTIONS.path });
		return { scope: 'oidc', disconnected: true };
	},
	changeEmail: async ({ request, locals, url, cookies }) => {
		const data = await request.formData();
		const refused = await reconfirm({ locals, cookies }, data, 'email');
		if (refused) return refused;
		const result = await startEmailChange(db, locals.user!.id, formText(data, 'newEmail'));
		if (!result.ok) return fail(400, { scope: 'email', message: result.reason });
		await queueEmail({ tokenId: result.tokenId, to: result.newEmail, origin: publicOrigin(url) });
		return { scope: 'email', sent: true };
	},
	// Changes the password, or sets a first one for an account made through
	// the outside provider (confirmed with a fresh sign-in there).
	changePassword: async ({ request, locals, cookies }) => {
		const data = await request.formData();
		const newPassword = formText(data, 'newPassword');
		if (newPassword.length < MIN_PASSWORD) {
			return fail(400, {
				scope: 'password',
				message: `Use a password of at least ${MIN_PASSWORD} characters.`
			});
		}
		const refused = await reconfirm({ locals, cookies }, data, 'password', {
			field: 'currentPassword'
		});
		if (refused) return refused;
		const result = await setAccountPassword(db, locals.user!.id, locals.session!.id, newPassword);
		if (!result.ok) return fail(400, { scope: 'password', message: result.reason });
		return { scope: 'password', saved: true };
	},
	// Revoking one session stays ungated on purpose, so a lost device can be
	// signed out quickly. Signing out all others is password-gated below.
	revokeSession: async ({ request, locals }) => {
		const data = await request.formData();
		const sessionId = formText(data, 'sessionId');
		if (sessionId === locals.session!.id) {
			return fail(400, { scope: 'sessions', message: 'Use sign out to end your current session.' });
		}
		await revokeOwnSession(db, locals.user!.id, sessionId);
		return { scope: 'sessions', saved: true };
	},
	revokeOthers: async ({ request, locals, cookies }) => {
		const data = await request.formData();
		const refused = await reconfirm({ locals, cookies }, data, 'sessions');
		if (refused) return refused;
		await revokeOtherSessions(db, locals.user!.id, locals.session!.id);
		return { scope: 'sessions', saved: true };
	},
	deleteAccount: async ({ request, locals, url, cookies }) => {
		const data = await request.formData();
		const refused = await reconfirm({ locals, cookies }, data, 'delete', { acknowledge: true });
		if (refused) return refused;
		const tokenId = await scheduleAccountDeletion(db, locals.user!.id);
		await queueEmail({ tokenId, to: locals.user!.email, origin: publicOrigin(url) });
		// The account is now deactivated; end the current session.
		cookies.delete(SESSION_COOKIE, { path: '/' });
		redirect(303, '/login');
	},
	// Connected apps: the account's own switch for outside apps, and
	// disconnecting one. Turning the switch off disconnects them all.
	setExternalAccess: async ({ request, locals, cookies }) => {
		if (!(await mcpInstanceEnabled(db))) error(404, 'Not found');
		const data = await request.formData();
		const enabled = formText(data, 'enabled') === 'on';
		const userId = locals.user!.id;
		// Turning it off asks for nothing. Turning it on is what lets an app
		// in, so a signed-in browser alone is not enough.
		if (enabled && !(await mcpAccountEnabled(db, userId))) {
			const refused = await confirmIdentity({ locals, cookies }, data, 'access');
			if (refused) return refused;
		}
		await setMcpAccountEnabled(db, userId, enabled);
		return { scope: 'apps', saved: true };
	},
	revokeApp: async ({ request, locals }) => {
		const grantId = formText(await request.formData(), 'grantId');
		if (!isUuid(grantId) || !(await revokeGrant(db, locals.user!.id, grantId))) {
			return fail(400, { scope: 'apps', message: 'That app is not connected any more.' });
		}
		return { scope: 'apps', saved: true };
	},
	// A personal access token, for a program of the writer's own. It acts as
	// the writer does through an app, so making one re-checks the password,
	// and the second factor when the account has one. The token is in this
	// one response and nowhere after it.
	createToken: async ({ request, locals, cookies }) => {
		if (!(await mcpInstanceEnabled(db))) error(404, 'Not found');
		const userId = locals.user!.id;
		const data = await request.formData();
		const refused = await confirmIdentity({ locals, cookies }, data, 'tokens');
		if (refused) return refused;
		const created = await createPersonalToken(db, {
			userId,
			name: formText(data, 'name'),
			permissions: data.getAll('permission').map(String),
			expiresInDays: Number(formText(data, 'expiresInDays'))
		});
		if (!created.ok) return fail(400, { scope: 'tokens', message: created.reason });
		return { scope: 'tokens', token: created.token, tokenId: created.id };
	},
	revokePersonalToken: async ({ request, locals }) => {
		const grantId = formText(await request.formData(), 'grantId');
		if (!isUuid(grantId) || !(await revokeGrant(db, locals.user!.id, grantId))) {
			return fail(400, { scope: 'tokens', message: 'That token is already revoked.' });
		}
		return { scope: 'tokens', saved: true };
	},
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
