import {
	type AnyPgColumn,
	bigint,
	boolean,
	check,
	customType,
	foreignKey,
	date,
	doublePrecision,
	index,
	inet,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	text,
	timestamp,
	unique,
	uniqueIndex,
	uuid
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { EntityDetail, EntitySnapshot, RefusedEntityFields } from '../../entity-snapshot.ts';
import type { DraftContent } from '../../drafts.ts';
import type { ChatAttachment, ChatModelSettings } from '../../assistant-chat.ts';
import type { TokenPrice } from '../../assistant-cost.ts';
import { randomCoverColor } from '../../entity-color.ts';
import { NOTIFICATION_KINDS, type NotificationPayload } from '../../notifications.ts';
import { SCENE_STATUSES } from '../../scene-status.ts';
import { CHAPTER_ROLES } from '../../chapter-role.ts';
import { ACTIVITY_ACTIONS, ACTIVITY_ACTORS, ACTIVITY_ITEM_KINDS } from '../../activity-log.ts';
import type { LandedSave } from '../../save-order.ts';
import type { NoteOriginKind } from '../../wire-types.ts';

// Case-insensitive text, used for the public handle. The citext extension is
// created in the first migration.
const citext = customType<{ data: string }>({
	dataType() {
		return 'citext';
	}
});

// A pgvector column with no fixed size: embeddings models differ in how many
// numbers a vector holds, and each row records its own (see sceneChunks).
// Vectors go to the driver in pgvector's text form, '[1,2,3]'.
const vector = customType<{ data: number[]; driverData: string }>({
	dataType() {
		return 'vector';
	},
	toDriver(value) {
		return JSON.stringify(value);
	},
	fromDriver(value) {
		return JSON.parse(value) as number[];
	}
});

// The transaction that last changed what a device's offline copy holds of the
// row, set by the sync_stamp trigger (see sync-changes.ts); null on rows not
// changed since the column was added.
const syncXid = () =>
	customType<{ data: string }>({
		dataType() {
			return 'xid8';
		}
	})('sync_xid');

export const users = pgTable(
	'users',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		email: text('email').unique().notNull(),
		// A new address awaiting confirmation; the live email only changes once the
		// emailed link is clicked, so a typo never locks anyone out.
		pendingEmail: text('pending_email'),
		displayName: text('display_name').notNull(),
		// Name to publish under when it differs from the display name; defaults to
		// the display name at render time when null.
		penName: text('pen_name'),
		// Public profile slug ('@handle'); null until a public profile is claimed.
		handle: citext('handle').unique(),
		// Short bio shown on the public profile shelf.
		bioMd: text('bio_md'),
		// External links for the public shelf: an ordered array of { label, url }.
		links: jsonb('links').notNull().default([]).$type<{ label: string; url: string }[]>(),
		// Whether the author is taking commissions, with an optional line saying
		// what they take on; both surface on the public shelf.
		commissionsOpen: boolean('commissions_open').notNull().default(false),
		commissionsMd: text('commissions_md'),
		// Account-level avatar image; references assets(id) (kind 'avatar'). Null
		// renders initials. Plain column, like stories.cover_asset_id.
		avatarAssetId: uuid('avatar_asset_id'),
		// Whether the '@handle' shelf is listed publicly.
		profilePublic: boolean('profile_public').notNull().default(false),
		// Admin grants this before a user may publish public pages.
		publicArchiveEnabled: boolean('public_archive_enabled').notNull().default(false),
		// Keeps all of this author's stories and their name off Browse, whatever
		// each story's own setting says.
		hiddenFromBrowse: boolean('hidden_from_browse').notNull().default(false),
		// How many invite codes the user may generate for friends; each code
		// admits one person. Counted against the codes they have created.
		inviteAllowance: integer('invite_allowance').notNull().default(0),
		// Null for an account made through an outside sign-in provider that has
		// not set a password; such an account cannot use password sign-in.
		passwordHash: text('password_hash'),
		role: text('role', { enum: ['admin', 'moderator', 'user'] }).notNull(),
		// The Assistant's BYO endpoint, key (encrypted at rest), and per-role
		// models; see #lib/server/llm/config.ts.
		llmConfig: jsonb('llm_config').notNull().default({}),
		// The writer's own speech service (provider, key encrypted at rest), default
		// voice, model, format, price and spend cap; see #lib/server/tts/settings.ts.
		// Separate from llm_config: the Assistant's switch does not cover it.
		voiceConfig: jsonb('voice_config').notNull().default({}),
		// Theme, content width, autocomplete mode, entity underline toggle, etc.
		preferences: jsonb('preferences').notNull().default({}),
		// The account's default print/PDF page setup; stories may override per
		// key through stories.page_setup.
		pageSetup: jsonb('page_setup').notNull().default({}),
		// The account's plan; null falls back to the default plan. See quotas.ts.
		planId: uuid('plan_id').references((): AnyPgColumn => plans.id),
		// Bytes of uploaded files the account owns (the sum of its assets'
		// byte_size), kept in step by createAsset and every asset delete, and
		// checked against the plan's storage_bytes. recountStorageUsed rebuilds it.
		storageUsedBytes: bigint('storage_used_bytes', { mode: 'number' }).notNull().default(0),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		// Null until the email-confirm link is clicked.
		emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
		// Null until admin approves.
		approvedAt: timestamp('approved_at', { withTimezone: true }),
		// What the person wrote under "What are you working on?" when asking for
		// an account that waits for approval. Shown to admins beside the request.
		signupNote: text('signup_note'),
		// Set when an admin suspends the account; blocks sign-in without deleting.
		suspendedAt: timestamp('suspended_at', { withTimezone: true }),
		// Set when the user schedules deletion; a worker purges after the grace
		// window. The account is suspended for the duration so it cannot be used.
		deletionScheduledAt: timestamp('deletion_scheduled_at', { withTimezone: true }),
		// Updated on successful sign-in; useful for stale-account cleanup.
		lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
		// The account's own switch for access by outside apps (the MCP endpoint
		// and its OAuth sign-in). Off until the writer turns it on; separate from
		// the Assistant toggle in llm_config.
		mcpEnabled: boolean('mcp_enabled').notNull().default(false),
		// The writer's native language, a tag from #lib/writing-languages; null
		// is not set. Copyedit and prose review look for slips carried over from
		// it when it differs from the story's language.
		nativeLanguage: text('native_language'),
		// The connection profile each use runs on (see connection-profiles.ts).
		// Each *_profile_type column is a constant, so the composite foreign key
		// only ever matches a profile of that type. Deleting the profile sets only
		// the id to null (written by hand in the 4.4.0 baseline, formerly
		// migration 0158; drizzle cannot say it).
		assistantProfileId: uuid('assistant_profile_id'),
		assistantProfileType: text('assistant_profile_type').notNull().default('assistant'),
		embeddingsProfileId: uuid('embeddings_profile_id'),
		embeddingsProfileType: text('embeddings_profile_type').notNull().default('embeddings'),
		narrationProfileId: uuid('narration_profile_id'),
		narrationProfileType: text('narration_profile_type').notNull().default('narration')
	},
	(table) => [
		foreignKey({
			name: 'users_assistant_profile_fk',
			columns: [table.assistantProfileId, table.assistantProfileType],
			foreignColumns: [connectionProfiles.id, connectionProfiles.type]
		}).onDelete('set null'),
		foreignKey({
			name: 'users_embeddings_profile_fk',
			columns: [table.embeddingsProfileId, table.embeddingsProfileType],
			foreignColumns: [connectionProfiles.id, connectionProfiles.type]
		}).onDelete('set null'),
		foreignKey({
			name: 'users_narration_profile_fk',
			columns: [table.narrationProfileId, table.narrationProfileType],
			foreignColumns: [connectionProfiles.id, connectionProfiles.type]
		}).onDelete('set null'),
		check('users_assistant_profile_type_check', sql`${table.assistantProfileType} = 'assistant'`),
		check(
			'users_embeddings_profile_type_check',
			sql`${table.embeddingsProfileType} = 'embeddings'`
		),
		check('users_narration_profile_type_check', sql`${table.narrationProfileType} = 'narration'`)
	]
);

// A saved connection to one model service for one job (type): the
// Assistant's chat, embeddings, or narration. Per writer; the key is
// encrypted with crypto.ts and never leaves the server. Shapes of models and
// settings are normalised per type in #lib/server/connection-profiles.ts.
export const connectionProfiles = pgTable(
	'connection_profiles',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		type: text('type', { enum: ['assistant', 'embeddings', 'narration'] }).notNull(),
		userId: uuid('user_id')
			.references((): AnyPgColumn => users.id, { onDelete: 'cascade' })
			.notNull(),
		name: text('name').notNull(),
		// A preset of the type's provider list, or its custom server.
		provider: text('provider').notNull(),
		// The base URL; empty for a custom server not set up yet.
		endpoint: text('endpoint').notNull().default(''),
		apiKeyEnc: text('api_key_enc'),
		// The server the key was saved for (see profileServer); the key is sent
		// only there.
		keyServer: text('key_server'),
		// Per model id: prices, context windows, "Can read images", dimensions.
		models: jsonb('models').notNull().default({}),
		// Per type: tested capabilities and the connection's own extras.
		settings: jsonb('settings').notNull().default({}),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		unique('connection_profiles_id_type').on(table.id, table.type),
		unique('connection_profiles_user_type_name').on(table.userId, table.type, table.name),
		check(
			'connection_profiles_type_check',
			sql`${table.type} in ('assistant', 'embeddings', 'narration')`
		)
	]
);

// A named bundle of entitlements. Every account is on one: its own plan_id,
// or the default plan when that is null. The seeded default plan has no
// entitlement rows, which means no limits.
export const plans = pgTable(
	'plans',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		key: text('key').unique().notNull(),
		name: text('name').notNull(),
		description: text('description'),
		isDefault: boolean('is_default').notNull().default(false),
		sortOrder: integer('sort_order').notNull().default(0),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		uniqueIndex('plans_one_default_idx')
			.on(table.isDefault)
			.where(sql`${table.isDefault}`)
	]
);

// One limit or capability of a plan. The value is a number, a boolean, or
// null for unlimited; a missing row also means unlimited. Only the keys in
// #lib/quota.ts are enforced.
export const entitlements = pgTable(
	'entitlements',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		planId: uuid('plan_id')
			.references(() => plans.id)
			.notNull(),
		key: text('key').notNull(),
		value: jsonb('value').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [unique('entitlements_plan_key').on(table.planId, table.key)]
);

// Server-side session rows so sessions can be listed and revoked; the cookie
// carries the session id.
export const sessions = pgTable(
	'sessions',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		// The cookie carries a random token; only its hash is stored, so a read-only
		// database exposure cannot be replayed as a live session. The id stays an
		// internal, non-secret key for listing and revoking sessions.
		tokenHash: text('token_hash').notNull().unique(),
		userId: uuid('user_id')
			.references(() => users.id)
			.notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
		expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
		// Set on sign-out or 'log out everywhere'.
		revokedAt: timestamp('revoked_at', { withTimezone: true }),
		userAgent: text('user_agent'),
		ip: inet('ip'),
		// The issuer of the OpenID Connect provider this session signed in
		// through, or null for any other sign-in. Signing out sends only these
		// sessions to the provider's sign-out page (OIDC_PROVIDER_LOGOUT).
		providerIssuer: text('provider_issuer'),
		// Set when a sign-out or account deletion its writer agreed to (leaving
		// the device data) ended this session: the session id the page named.
		// A later request still carrying this cookie (the answer was lost) is
		// told it in codex-signed-out (hooks.server.ts), as the answer would have.
		agreedEnd: text('agreed_end')
	},
	(table) => [index('sessions_user_idx').on(table.userId)]
);

export const universes = pgTable(
	'universes',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		syncXid: syncXid(),
		ownerId: uuid('owner_id')
			.references(() => users.id)
			.notNull(),
		name: text('name').notNull(),
		// URL slug, unique within the owner's account. Generated from the name
		// and regenerated on a rename, so a rename moves the URL and the old
		// slug link stops working. Routes accept the id too, so links by id
		// survive. The random default only backstops direct inserts; the app
		// always supplies a real slug.
		slug: text('slug')
			.notNull()
			.default(sql`substr(md5(random()::text), 1, 12)`),
		descriptionMd: text('description_md'),
		// True when the universe is an established published setting (Forgotten
		// Realms, Azeroth) rather than the author's invention. Flips the
		// Assistant's grounding: it may draw on its own knowledge of the
		// setting's canon, with the author's material overriding where they
		// differ.
		establishedSetting: boolean('established_setting').notNull().default(false),
		// The language and spelling convention its stories are written in, a
		// tag from #lib/writing-languages; null is not set, and the Assistant
		// then infers it from the text. A story's own language wins.
		language: text('language'),
		// The Assistant preferences its stories default to: house style and
		// the habit checks to leave alone, as known keys from
		// #lib/assistant-preferences (absent is not set). A story's own keys win.
		assistantPreferences: jsonb('assistant_preferences').notNull().default({}),
		// The writer's own notes for review and the pattern pass (habits to look
		// for or leave alone), markdown, capped at MAX_ASSISTANT_NOTES.
		assistantNotes: text('assistant_notes'),
		// The style sheet that applies to its stories: the writer's word
		// decisions (spellings of coined terms, hyphenation, capitalization),
		// markdown, capped at MAX_STYLE_SHEET. A story's own sheet adds to it;
		// the story's entry wins where they disagree.
		styleSheet: text('style_sheet'),
		// The known setting from the curated fandom list this universe is set in.
		// Every story in it carries the fandom on its public pages and in Browse.
		fandomId: uuid('fandom_id').references((): AnyPgColumn => tags.id, {
			onDelete: 'set null'
		}),
		// The Assistant models chosen for this universe, laid over the account's
		// and under a story's own: { models }. Normalised in
		// #lib/server/llm/config.ts.
		llmConfig: jsonb('llm_config').notNull().default({}),
		// The voice chosen to read this universe, laid over the account's
		// default and under a story's own: { voice }. Normalised in
		// #lib/server/tts/scope-voice.ts.
		voiceConfig: jsonb('voice_config').notNull().default({}),
		// The auto-created home for one-off stories outside any universe; at
		// most one per owner, made lazily the first time it is needed.
		standalone: boolean('standalone').notNull().default(false),
		// Soft delete: a deleted universe sits in the dashboard's trash for the
		// restore window, then the worker purges it for good. Null means live.
		deletedAt: timestamp('deleted_at', { withTimezone: true }),
		// Set when a name, alias, keyword, pin, or new entity changes what the
		// universe's scenes can mention; cleared once every live scene has been
		// reindexed past it. Null means no universe-wide reindex is pending. Entity
		// edits that touch no names leave it alone.
		mentionsChangedAt: timestamp('mentions_changed_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => sql`clock_timestamp()`)
	},
	(table) => [
		// Only live universes reserve a slug, so a name freed by the trash can be
		// reused at once. A restore that finds its slug taken picks a fresh one.
		uniqueIndex('universes_owner_slug_idx')
			.on(table.ownerId, table.slug)
			.where(sql`${table.deletedAt} is null`),
		uniqueIndex('universes_one_standalone_idx')
			.on(table.ownerId)
			.where(sql`${table.standalone}`),
		// The fandom moderation page counts each fandom's uses through it.
		index('universes_owner_sync_idx').on(table.ownerId, table.syncXid),
		index('universes_fandom_idx')
			.on(table.fandomId)
			.where(sql`${table.fandomId} is not null`)
	]
);

// A named, ordered group of stories in one universe (a trilogy, a spin-off
// run). A story belongs to at most one, through stories.series_id, and
// stories.position_in_series orders it there. Deleting a series leaves its
// stories in the universe, outside any series.
export const series = pgTable(
	'series',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		universeId: uuid('universe_id')
			.references(() => universes.id, { onDelete: 'cascade' })
			.notNull(),
		ownerId: uuid('owner_id')
			.references(() => users.id)
			.notNull(),
		title: text('title').notNull(),
		descriptionMd: text('description_md'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => sql`clock_timestamp()`)
	},
	(table) => [
		index('series_universe_idx').on(table.universeId),
		index('series_owner_idx').on(table.ownerId),
		// The target of stories' (series_id, universe_id) key.
		unique('series_id_universe_key').on(table.id, table.universeId)
	]
);

export const stories = pgTable(
	'stories',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		syncXid: syncXid(),
		universeId: uuid('universe_id')
			.references(() => universes.id)
			.notNull(),
		ownerId: uuid('owner_id')
			.references(() => users.id)
			.notNull(),
		title: text('title').notNull(),
		// URL slug, unique within the owner's account; same rules as
		// universes.slug.
		slug: text('slug')
			.notNull()
			.default(sql`substr(md5(random()::text), 1, 12)`),
		// Pen name shown on covers and public pages; defaults to the owner's
		// display name at render time when null.
		author: text('author'),
		brief: text('brief'),
		descriptionMd: text('description_md'),
		// A short statement of genre and craft intent ("epic fantasy serial,
		// omniscient narrator, formal prose"). Fed to the Assistant so its
		// feedback calibrates to what the prose is aiming at; never public.
		styleNotes: text('style_notes'),
		// The story's language and spelling convention, over the universe's;
		// null uses the universe's. See effectiveLanguage.
		language: text('language'),
		// The story's Assistant preferences, key by key over the universe's,
		// and its own notes, which replace the universe's when set. See
		// effectivePreferences.
		assistantPreferences: jsonb('assistant_preferences').notNull().default({}),
		assistantNotes: text('assistant_notes'),
		// The story's style sheet, which adds to the universe's; the story's
		// entry wins where they disagree.
		styleSheet: text('style_sheet'),
		// The series the story is in, always one of its own universe's (the
		// stories_series_universe_fk key below); null when it is in none. A
		// series is only deleted once its stories have left it.
		seriesId: uuid('series_id'),
		// The story's place in its series, a sort key (gaps allowed): the
		// reading number is its rank among the series' live stories. Null when
		// in no series.
		positionInSeries: integer('position_in_series'),
		visibility: text('visibility', { enum: ['private', 'unlisted', 'public'] })
			.notNull()
			.default('private'),
		// Author-flagged adult content; readers avoid it by default.
		isAdult: boolean('is_adult').notNull().default(false),
		// The author's choice to show the story on Browse. Only meaningful while
		// the story is public; leaving public clears it.
		listedInBrowse: boolean('listed_in_browse').notNull().default(false),
		// Set when a moderator removes the story from Browse; the author cannot
		// list it again until a moderator allows it. The reason is a report
		// reason key (#lib/report-reasons).
		browseBlockedAt: timestamp('browse_blocked_at', { withTimezone: true }),
		browseBlockedReason: text('browse_blocked_reason'),
		browseBlockedBy: uuid('browse_blocked_by').references((): AnyPgColumn => users.id, {
			onDelete: 'set null'
		}),
		// The last time a moderator allowed the story back into Browse, and who.
		// Kept when it is removed again, so the latest allow stays on record.
		browseAllowedAt: timestamp('browse_allowed_at', { withTimezone: true }),
		browseAllowedBy: uuid('browse_allowed_by').references((): AnyPgColumn => users.id, {
			onDelete: 'set null'
		}),
		// References assets(id); null renders a generated default cover on the
		// public shelf.
		coverAssetId: uuid('cover_asset_id'),
		// Palette token (var(--cat-...)) tinting the placeholder cover while
		// there is no artwork. Every insert picks one at random; rows from
		// before the column have null, and render a pick from their id.
		coverColor: text('cover_color').$defaultFn(randomCoverColor),
		// Per-story Assistant overrides (the mute, model choices); merged over
		// users.llm_config in #lib/server/llm/config.ts.
		llmConfig: jsonb('llm_config').notNull().default({}),
		// The voice chosen to read this story, laid over the universe's and the
		// account's: { voice }. See #lib/server/tts/scope-voice.ts.
		voiceConfig: jsonb('voice_config').notNull().default({}),
		// Per-story overrides of the owner's editor preferences; keys absent
		// here fall back to users.preferences at load time.
		preferences: jsonb('preferences').notNull().default({}),
		// Per-story overrides of the owner's print/PDF page setup; keys absent
		// here fall back to users.page_setup at render time.
		pageSetup: jsonb('page_setup').notNull().default({}),
		// Optional writing goals. A target length in words and a deadline date;
		// null means none. Progress shows on Insights.
		targetWords: integer('target_words'),
		deadline: date('deadline'),
		// Where the writer last was: the scene open in the editor and the caret
		// offset in its text, so the story reopens there. No foreign key: a
		// stale id (the scene trashed or deleted) is checked on read and falls
		// back to the scene edited last. Writing these leaves updated_at alone.
		lastSceneId: uuid('last_scene_id'),
		lastSceneOffset: integer('last_scene_offset'),
		// Set when the story is moved to the trash; the worker purges it once
		// the restore window passes. A trashed story frees its slug.
		deletedAt: timestamp('deleted_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => sql`clock_timestamp()`)
	},
	(table) => [
		// Live stories only, as with universes.
		uniqueIndex('stories_owner_slug_idx')
			.on(table.ownerId, table.slug)
			.where(sql`${table.deletedAt} is null`),
		index('stories_owner_sync_idx').on(table.ownerId, table.syncXid),
		index('stories_universe_idx').on(table.universeId),
		index('stories_series_idx').on(table.seriesId),
		// A story's series is one of its own universe's.
		foreignKey({
			name: 'stories_series_universe_fk',
			columns: [table.seriesId, table.universeId],
			foreignColumns: [series.id, series.universeId]
		}),
		check(
			'stories_series_position_check',
			sql`${table.seriesId} is null or ${table.positionInSeries} is not null`
		)
	]
);

// Free-form tags authors put on their stories, and the lists an admin or
// moderator curates for authors to pick from: fandoms (known settings),
// genres and content warnings. One row
// per (kind, slug); the name is shown as first typed. A merge only sets
// merged_into_id, so it can be undone, and reads follow it to the surviving
// tag. A removed tag is hidden everywhere and cannot be typed again.
export const tags = pgTable(
	'tags',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		kind: text('kind', { enum: ['tag', 'fandom', 'genre', 'warning'] }).notNull(),
		name: text('name').notNull(),
		slug: text('slug').notNull(),
		mergedIntoId: uuid('merged_into_id').references((): AnyPgColumn => tags.id, {
			onDelete: 'set null'
		}),
		removedAt: timestamp('removed_at', { withTimezone: true }),
		removedBy: uuid('removed_by').references(() => users.id, { onDelete: 'set null' }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [uniqueIndex('tags_kind_slug').on(table.kind, table.slug)]
);

// The tags, fandoms, genres and warnings on a story: the author's live
// choice. Only the warnings' names are frozen, onto each edition at publish.
export const storyTags = pgTable(
	'story_tags',
	{
		storyId: uuid('story_id')
			.references(() => stories.id, { onDelete: 'cascade' })
			.notNull(),
		tagId: uuid('tag_id')
			.references(() => tags.id, { onDelete: 'cascade' })
			.notNull()
	},
	(table) => [
		primaryKey({ columns: [table.storyId, table.tagId] }),
		index('story_tags_tag').on(table.tagId)
	]
);

// Slugs a story or universe has moved off by a rename: always for a
// universe, and for a story once it has been published. Two jobs: a public link made
// before the rename redirects to the current address, and no other story (or
// universe) of the account can take the old slug, so an old link never opens
// a different work. A purge keeps the reservation (the target goes null
// and the old link 404s); deleting the account removes the rows. Not authored
// content, so it stays out of exports.
export const slugHistory = pgTable(
	'slug_history',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		ownerId: uuid('owner_id')
			.references(() => users.id, { onDelete: 'cascade' })
			.notNull(),
		kind: text('kind', { enum: ['story', 'universe'] }).notNull(),
		slug: text('slug').notNull(),
		// The one the kind names; null once it has been purged.
		storyId: uuid('story_id').references(() => stories.id, { onDelete: 'set null' }),
		universeId: uuid('universe_id').references(() => universes.id, { onDelete: 'set null' }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		uniqueIndex('slug_history_owner_kind_slug_idx').on(table.ownerId, table.kind, table.slug),
		index('slug_history_story_idx').on(table.storyId),
		index('slug_history_universe_idx').on(table.universeId),
		check('slug_history_kind_check', sql`${table.kind} in ('story', 'universe')`)
	]
);

// Chapters are organisational only; prose lives on scenes.
export const chapters = pgTable(
	'chapters',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		syncXid: syncXid(),
		storyId: uuid('story_id')
			.references(() => stories.id)
			.notNull(),
		position: integer('position').notNull(),
		title: text('title'),
		// Front or back matter (a prologue, a dedication); null for a regular
		// chapter. See chapter-role.ts.
		role: text('role', { enum: CHAPTER_ROLES }),
		summaryMd: text('summary_md'),
		// When the Assistant last generated this summary. Null means it was never
		// auto-generated (so a non-null summary here is the writer's own and is never
		// overwritten). Unlike a scene's, it is not compared with updated_at.
		summaryGeneratedAt: timestamp('summary_generated_at', { withTimezone: true }),
		// The fingerprint of the request the Assistant's summary was written from
		// (see llm/chapter-summary-request.ts). The summary is out of date when
		// the request that would be sent now has a different one, or none is stored.
		// An import of a summary chapter.md marks "summary-by: assistant" stores
		// none, so it stays out of the context until a summaries pass rewrites it.
		summaryInput: text('summary_input'),
		metadata: jsonb('metadata').notNull().default({}),
		updatedAt: timestamp('updated_at', { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => sql`clock_timestamp()`)
	},
	(table) => [
		index('chapters_story_idx').on(table.storyId, table.syncXid),
		check(
			'chapters_role_check',
			sql.raw(`role in (${CHAPTER_ROLES.map((role) => `'${role}'`).join(', ')})`)
		)
	]
);

export const scenes = pgTable(
	'scenes',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		syncXid: syncXid(),
		storyId: uuid('story_id')
			.references(() => stories.id)
			.notNull(),
		// Nullable: orphan scenes are allowed before they have a chapter home.
		chapterId: uuid('chapter_id').references(() => chapters.id),
		// Null when orphan.
		positionInChapter: integer('position_in_chapter'),
		// Order across all scenes in the story; drives continuous-scroll views.
		globalPosition: integer('global_position').notNull(),
		title: text('title'),
		bodyMd: text('body_md').notNull().default(''),
		// References characters(id) and places(id) once those tables exist
		// (phase 3); plain columns until then, same pattern as users.plan_id.
		povCharacterId: uuid('pov_character_id'),
		locationId: uuid('location_id'),
		// Freeform, e.g. "Day 3 afternoon".
		storyTime: text('story_time'),
		// References characters.id once that table exists; GIN indexed.
		charactersPresent: uuid('characters_present').array(),
		status: text('status', { enum: SCENE_STATUSES }).notNull().default('draft'),
		// One line of what happens; shown in the sidebar and outline.
		summaryMd: text('summary_md'),
		// When the Assistant last generated summary_md. Null means the summary was
		// never auto-generated: a non-null summary with a null watermark is the
		// writer's own and the summary job never overwrites it. The job fills a
		// blank summary and refreshes one it generated when the body changed after
		// this watermark; the summary write preserves updated_at so it does not
		// look stale on the next run.
		summaryGeneratedAt: timestamp('summary_generated_at', { withTimezone: true }),
		// The summary request whose reply could not be kept (see unusableReplyMark),
		// so it is not paid for again until the text, model or limit changes.
		summaryUnusable: text('summary_unusable'),
		// Updated on save.
		wordCount: integer('word_count').notNull().default(0),
		metadata: jsonb('metadata').notNull().default({}),
		updatedAt: timestamp('updated_at', { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => sql`clock_timestamp()`),
		// When anything about the scene last changed, prose or not (a status, a
		// move, the trash). The story card's edited time and the scene a story
		// opens on read it; updated_at stays the prose clock the Assistant
		// compares against. clock_timestamp(), not now(), so a later statement
		// in the same transaction (the scene a split or merge acted on, after
		// the scenes it shifted) reads as the later change. Null on scenes last
		// changed before the column existed: read coalesce(touched_at, updated_at).
		touchedAt: timestamp('touched_at', { withTimezone: true })
			.default(sql`clock_timestamp()`)
			.$onUpdate(() => sql`clock_timestamp()`),
		// When the mention index was last rebuilt for this scene. Null means never.
		// The reconcile sweep re-indexes any scene whose body changed after this,
		// or whose universe's mentions_changed_at is later, so a dropped rebuild
		// job self-heals.
		mentionsIndexedAt: timestamp('mentions_indexed_at', { withTimezone: true }),
		// Soft delete: a deleted scene sits in the story's trash until restored
		// or deleted for good. Null means live; every live query filters on it.
		deletedAt: timestamp('deleted_at', { withTimezone: true }),
		// The scene a merge folded this one into, while it sits in the trash for
		// it: a save that arrives late waits there as a copy (scene-save.ts).
		// No foreign key: a target deleted for good just stops counting.
		mergedInto: uuid('merged_into'),
		// Fingerprints of the texts this scene has held since its last merge or
		// split, newest first and capped (scene-restructure.ts); null for a scene
		// never merged or split. A save built on none of them holds only part of it.
		textsSinceRestructure: jsonb('texts_since_restructure').$type<string[]>(),
		// The editor copy that saved last and its save's number (see save-order):
		// a later save from that copy that arrives after an earlier one is not
		// undone by it.
		saveSource: text('save_source'),
		saveSeq: integer('save_seq'),
		// The editor copies' saves the scene took, newest copy first (see
		// LandedSave), so a device copy can ask whether its save landed.
		landedSaves: jsonb('landed_saves').$type<LandedSave[]>().notNull().default([])
	},
	(table) => [
		// Trigram index for substring matches on prose; migration 0037
		// creates the pg_trgm extension it needs.
		index('scenes_body_trgm_idx').using('gin', table.bodyMd.op('gin_trgm_ops')),
		// Every story open, scene list, and mention sweep filters on story_id.
		index('scenes_story_idx').on(table.storyId, table.syncXid),
		index('scenes_chapter_idx').on(table.chapterId),
		// The reconcile sweep's per-scene half: only scenes behind their own
		// body, so the index stays small however many scenes the instance holds.
		index('scenes_mentions_stale_idx')
			.on(table.mentionsIndexedAt.asc().nullsFirst())
			.where(
				sql`${table.mentionsIndexedAt} is null or ${table.mentionsIndexedAt} < ${table.updatedAt}`
			)
	]
);

// Characters belong to the universe, not a story; per-story context layers on
// through character_story_notes.
export const characters = pgTable(
	'characters',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		syncXid: syncXid(),
		universeId: uuid('universe_id')
			.references(() => universes.id)
			.notNull(),
		ownerId: uuid('owner_id')
			.references(() => users.id)
			.notNull(),
		name: text('name').notNull(),
		// Nicknames and variants; used for mention detection.
		aliases: text('aliases').array().notNull().default([]),
		// One or two lines; shown in hover popovers.
		summaryMd: text('summary_md'),
		bodyMd: text('body_md').notNull().default(''),
		// Set false for common-word names ("Will", "Art").
		autoDetectMentions: boolean('auto_detect_mentions').notNull().default(true),
		// Optional grouping; the category's colour drives the badge.
		categoryId: uuid('category_id').references(() => entityCategories.id),
		// Per-entity badge override: a palette colour, or an uploaded image
		// (the image wins). Both fall back to the category colour, then a name
		// hash, so an entity is never without a badge.
		badgeColor: text('badge_color'),
		badgeAssetId: uuid('badge_asset_id').references(() => assets.id),
		// Freeform quick details ("Status", "Age"), shown as the Details grid
		// and in the hover popover. Order is the author's.
		details: jsonb('details').$type<EntityDetail[]>().notNull().default([]),
		metadata: jsonb('metadata').notNull().default({}),
		// When the background enrichment pass last read this entity.
		assistantEnrichedAt: timestamp('assistant_enriched_at', { withTimezone: true }),
		// A hash of the request that read sent (less what is recorded on the
		// entity). A later pass reads the entity again only when the request it
		// would send hashes differently.
		assistantEnrichedInput: text('assistant_enriched_input'),
		// The Assistant's summary of what happens to this character across the
		// universe's stories, and when it was written. Generated,
		// never written by the writer.
		arcSummaryMd: text('arc_summary_md'),
		arcSummaryAt: timestamp('arc_summary_at', { withTimezone: true }),
		// A hash of the request the arc was written from. The arc is out of date
		// when the request that would be sent now hashes differently.
		arcSummaryInput: text('arc_summary_input'),
		// The stories whose scenes the arc was written from. An out-of-date arc
		// is not given to the Assistant when one of them is muted or gone, since
		// it may retell that story. Plain ids, not references: a story deleted
		// for good must still be found missing.
		arcSummaryStories: uuid('arc_summary_stories').array(),
		// Original card data if imported (SillyTavern etc).
		importedFrom: jsonb('imported_from'),
		// The editor copy that saved last and its save's number (see save-order),
		// as on scenes.
		saveSource: text('save_source'),
		saveSeq: integer('save_seq'),
		// The editor copies' saves it took, as on scenes (see LandedSave).
		landedSaves: jsonb('landed_saves').$type<LandedSave[]>().notNull().default([]),
		// In the universe's trash since then; see entity-trash.ts. Null while live.
		deletedAt: timestamp('deleted_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => sql`clock_timestamp()`)
	},
	(table) => [
		// The palette search filters by owner and substring-matches the name.
		index('characters_owner_idx').on(table.ownerId, table.syncXid),
		index('characters_name_trgm_idx').using('gin', table.name.op('gin_trgm_ops')),
		index('characters_universe_idx').on(table.universeId),
		// For the foreign-key check on each image the unused image sweep deletes.
		index('characters_badge_asset_idx')
			.on(table.badgeAssetId)
			.where(sql`${table.badgeAssetId} is not null`)
	]
);

export const characterStoryNotes = pgTable(
	'character_story_notes',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		syncXid: syncXid(),
		characterId: uuid('character_id')
			.references(() => characters.id)
			.notNull(),
		storyId: uuid('story_id')
			.references(() => stories.id)
			.notNull(),
		notesMd: text('notes_md').notNull().default(''),
		metadata: jsonb('metadata').notNull().default({}),
		updatedAt: timestamp('updated_at', { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => sql`clock_timestamp()`)
	},
	(table) => [
		unique('character_story_notes_unique').on(table.characterId, table.storyId),
		index('character_story_notes_story_sync_idx').on(table.storyId, table.syncXid)
	]
);

// A character's arc as it stands at one book of a series: written, like
// characters.arc_summary_md, by the Assistant from the scenes the character
// appears in, but only from what is canon for that book (every story but the
// later books of its series). Kept only for a book whose universe arc reads a
// later book; in that book's context it stands in for the universe arc.
export const characterBookArcs = pgTable(
	'character_book_arcs',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		characterId: uuid('character_id')
			.references(() => characters.id, { onDelete: 'cascade' })
			.notNull(),
		storyId: uuid('story_id')
			.references(() => stories.id, { onDelete: 'cascade' })
			.notNull(),
		arcMd: text('arc_md').notNull(),
		writtenAt: timestamp('written_at', { withTimezone: true }).notNull().defaultNow(),
		// The fingerprint of the request it was written from, as for
		// characters.arc_summary_input.
		input: text('input').notNull(),
		// The stories it read, plain ids, as for characters.arc_summary_stories.
		storyIds: uuid('story_ids').array().notNull()
	},
	(table) => [
		unique('character_book_arcs_unique').on(table.characterId, table.storyId),
		index('character_book_arcs_story_idx').on(table.storyId)
	]
);

// User-defined groupings. Every lore entry belongs to one; characters and
// places may join one, which then drives their badge colour.
export const entityCategories = pgTable(
	'entity_categories',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		syncXid: syncXid(),
		universeId: uuid('universe_id')
			.references(() => universes.id)
			.notNull(),
		ownerId: uuid('owner_id')
			.references(() => users.id)
			.notNull(),
		// "Lore", "Magical spells", "Factions" etc. New universes seed one "Lore".
		name: text('name').notNull(),
		// Hex or design token; used for sidebar dots and mention underlines.
		color: text('color'),
		sortOrder: integer('sort_order').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [index('entity_categories_owner_sync_idx').on(table.ownerId, table.syncXid)]
);

export const loreEntries = pgTable(
	'lore_entries',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		syncXid: syncXid(),
		universeId: uuid('universe_id')
			.references(() => universes.id)
			.notNull(),
		ownerId: uuid('owner_id')
			.references(() => users.id)
			.notNull(),
		categoryId: uuid('category_id')
			.references(() => entityCategories.id)
			.notNull(),
		title: text('title').notNull(),
		// Per-entity badge override: a palette colour, or an uploaded image
		// (the image wins). Both fall back to the category colour.
		badgeColor: text('badge_color'),
		badgeAssetId: uuid('badge_asset_id').references(() => assets.id),
		summaryMd: text('summary_md'),
		bodyMd: text('body_md').notNull().default(''),
		// In-editor search, mention detection, and (eventually) LLM context
		// injection.
		keywords: text('keywords').array().notNull().default([]),
		// Reserved for future LLM context injection; inert in v1.
		activationMode: text('activation_mode', { enum: ['always', 'keyword', 'manual'] })
			.notNull()
			.default('keyword'),
		autoDetectMentions: boolean('auto_detect_mentions').notNull().default(true),
		// Freeform quick details ("Status", "Age"), shown as the Details grid
		// and in the hover popover. Order is the author's.
		details: jsonb('details').$type<EntityDetail[]>().notNull().default([]),
		metadata: jsonb('metadata').notNull().default({}),
		// When the background enrichment pass last read this entity.
		assistantEnrichedAt: timestamp('assistant_enriched_at', { withTimezone: true }),
		// A hash of the request that read sent (less what is recorded on the
		// entity). A later pass reads the entity again only when the request it
		// would send hashes differently.
		assistantEnrichedInput: text('assistant_enriched_input'),
		// The editor copy that saved last and its save's number (see save-order),
		// as on scenes.
		saveSource: text('save_source'),
		saveSeq: integer('save_seq'),
		// The editor copies' saves it took, as on scenes (see LandedSave).
		landedSaves: jsonb('landed_saves').$type<LandedSave[]>().notNull().default([]),
		// In the universe's trash since then; see entity-trash.ts. Null while live.
		deletedAt: timestamp('deleted_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => sql`clock_timestamp()`)
	},
	(table) => [
		// The palette search filters by owner and substring-matches the title.
		index('lore_entries_owner_idx').on(table.ownerId, table.syncXid),
		index('lore_entries_title_trgm_idx').using('gin', table.title.op('gin_trgm_ops')),
		index('lore_entries_universe_idx').on(table.universeId),
		// For the foreign-key check on each image the unused image sweep deletes.
		index('lore_entries_badge_asset_idx')
			.on(table.badgeAssetId)
			.where(sql`${table.badgeAssetId} is not null`)
	]
);

export const loreStoryNotes = pgTable(
	'lore_story_notes',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		syncXid: syncXid(),
		loreEntryId: uuid('lore_entry_id')
			.references(() => loreEntries.id)
			.notNull(),
		storyId: uuid('story_id')
			.references(() => stories.id)
			.notNull(),
		notesMd: text('notes_md').notNull().default(''),
		metadata: jsonb('metadata').notNull().default({}),
		updatedAt: timestamp('updated_at', { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => sql`clock_timestamp()`)
	},
	(table) => [
		unique('lore_story_notes_unique').on(table.loreEntryId, table.storyId),
		index('lore_story_notes_story_sync_idx').on(table.storyId, table.syncXid)
	]
);

export const places = pgTable(
	'places',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		syncXid: syncXid(),
		universeId: uuid('universe_id')
			.references(() => universes.id)
			.notNull(),
		ownerId: uuid('owner_id')
			.references(() => users.id)
			.notNull(),
		name: text('name').notNull(),
		// Nicknames and local names; the mention scan matches these too.
		aliases: text('aliases').array().notNull().default([]),
		// One or two lines; shown in hover popovers.
		summaryMd: text('summary_md'),
		bodyMd: text('body_md').notNull().default(''),
		// Set false for common-word names.
		autoDetectMentions: boolean('auto_detect_mentions').notNull().default(true),
		// Optional grouping; the category's colour drives the badge.
		categoryId: uuid('category_id').references(() => entityCategories.id),
		// Per-entity badge override: a palette colour, or an uploaded image
		// (the image wins). Both fall back to the category colour, then a name
		// hash.
		badgeColor: text('badge_color'),
		badgeAssetId: uuid('badge_asset_id').references(() => assets.id),
		// Freeform quick details ("Status", "Age"), shown as the Details grid
		// and in the hover popover. Order is the author's.
		details: jsonb('details').$type<EntityDetail[]>().notNull().default([]),
		metadata: jsonb('metadata').notNull().default({}),
		// When the background enrichment pass last read this entity.
		assistantEnrichedAt: timestamp('assistant_enriched_at', { withTimezone: true }),
		// A hash of the request that read sent (less what is recorded on the
		// entity). A later pass reads the entity again only when the request it
		// would send hashes differently.
		assistantEnrichedInput: text('assistant_enriched_input'),
		// The editor copy that saved last and its save's number (see save-order),
		// as on scenes.
		saveSource: text('save_source'),
		saveSeq: integer('save_seq'),
		// The editor copies' saves it took, as on scenes (see LandedSave).
		landedSaves: jsonb('landed_saves').$type<LandedSave[]>().notNull().default([]),
		// In the universe's trash since then; see entity-trash.ts. Null while live.
		deletedAt: timestamp('deleted_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => sql`clock_timestamp()`)
	},
	(table) => [
		// The palette search filters by owner and substring-matches the name.
		index('places_owner_idx').on(table.ownerId, table.syncXid),
		index('places_name_trgm_idx').using('gin', table.name.op('gin_trgm_ops')),
		index('places_universe_idx').on(table.universeId),
		// For the foreign-key check on each image the unused image sweep deletes.
		index('places_badge_asset_idx')
			.on(table.badgeAssetId)
			.where(sql`${table.badgeAssetId} is not null`)
	]
);

export const placeStoryNotes = pgTable(
	'place_story_notes',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		syncXid: syncXid(),
		placeId: uuid('place_id')
			.references(() => places.id)
			.notNull(),
		storyId: uuid('story_id')
			.references(() => stories.id)
			.notNull(),
		notesMd: text('notes_md').notNull().default(''),
		metadata: jsonb('metadata').notNull().default({}),
		updatedAt: timestamp('updated_at', { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => sql`clock_timestamp()`)
	},
	(table) => [
		unique('place_story_notes_unique').on(table.placeId, table.storyId),
		index('place_story_notes_story_sync_idx').on(table.storyId, table.syncXid)
	]
);

// The author's explicit pick when two entities share a name or alias: in
// this story, this exact text means that entity. Detection orders the rest
// deterministically; a pin overrides it.
export const mentionPins = pgTable(
	'mention_pins',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		storyId: uuid('story_id')
			.references(() => stories.id, { onDelete: 'cascade' })
			.notNull(),
		// The matched text, exactly as it appears in prose.
		name: text('name').notNull(),
		targetType: text('target_type', { enum: ['character', 'place', 'lore_entry'] }).notNull(),
		targetId: uuid('target_id').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [unique('mention_pins_story_name').on(table.storyId, table.name)]
);

// Derived index of entity occurrences in prose. Rebuilt by the worker when a
// source's body changes: delete the source's rows, insert fresh ones. The
// polymorphic source/target columns carry no FKs by design.
export const entityMentions = pgTable(
	'entity_mentions',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		// 'scene' now; outline nodes and notes join later.
		sourceType: text('source_type').notNull(),
		sourceId: uuid('source_id').notNull(),
		targetType: text('target_type', { enum: ['character', 'place', 'lore_entry'] }).notNull(),
		targetId: uuid('target_id').notNull(),
		// Character offset in the source's body_md.
		position: integer('position').notNull(),
		// Snippet for previews and find-usages.
		surroundingText: text('surrounding_text').notNull()
	},
	(table) => [
		// Ends with source and position so the first mention per (target,
		// source), which every arc check reads, comes off the index in order.
		index('entity_mentions_target_idx').on(
			table.targetType,
			table.targetId,
			table.sourceId,
			table.position
		),
		index('entity_mentions_source_idx').on(table.sourceType, table.sourceId)
	]
);

// Declared story membership: the explicit "this entity belongs to this
// story" signal, next to the derived one from mentions. Written when an
// entity is created while working in a story, or added to one by hand.
export const characterStoryMemberships = pgTable(
	'character_story_memberships',
	{
		characterId: uuid('character_id')
			.references(() => characters.id)
			.notNull(),
		storyId: uuid('story_id')
			.references(() => stories.id)
			.notNull(),
		declaredAt: timestamp('declared_at', { withTimezone: true }).notNull().defaultNow()
	},
	// The key leads with the character; the story index serves per-story lookups.
	(table) => [
		primaryKey({ columns: [table.characterId, table.storyId] }),
		index('character_story_memberships_story_idx').on(table.storyId)
	]
);

export const placeStoryMemberships = pgTable(
	'place_story_memberships',
	{
		placeId: uuid('place_id')
			.references(() => places.id)
			.notNull(),
		storyId: uuid('story_id')
			.references(() => stories.id)
			.notNull(),
		declaredAt: timestamp('declared_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		primaryKey({ columns: [table.placeId, table.storyId] }),
		index('place_story_memberships_story_idx').on(table.storyId)
	]
);

// The vocabulary of declared relations. A seed migration provides the
// built-in library (universe_id null); universes can add their own, the
// same way entity categories work. Labels are never free-form on a
// relationship row: pick a type, put prose in the notes.
export const relationTypes = pgTable(
	'relation_types',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		// Null for built-ins, set for user-added types.
		universeId: uuid('universe_id').references(() => universes.id),
		key: text('key').notNull(),
		// "parent of"
		forwardLabel: text('forward_label').notNull(),
		// "child of"; null when bidirectional.
		reverseLabel: text('reverse_label'),
		// True for symmetric relations (sibling, friend, rival): one row,
		// forward label shown on both ends.
		bidirectional: boolean('bidirectional').notNull().default(false),
		fromType: text('from_type', { enum: ['character', 'place', 'lore_entry'] }).notNull(),
		toType: text('to_type', { enum: ['character', 'place', 'lore_entry'] }).notNull(),
		// 'family' | 'social' | 'geography'; groups the picker.
		category: text('category'),
		sortOrder: integer('sort_order'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		// nulls-not-distinct so built-in keys (universe_id null) are unique too.
		unique('relation_types_universe_key').on(table.universeId, table.key).nullsNotDistinct()
	]
);

// User-declared relations between entities. Distinct from entity_mentions:
// relationships are entered, mentions are discovered. Directional relations
// store one row and render the reverse label on the target's page.
export const entityRelationships = pgTable(
	'entity_relationships',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		syncXid: syncXid(),
		universeId: uuid('universe_id')
			.references(() => universes.id)
			.notNull(),
		ownerId: uuid('owner_id')
			.references(() => users.id)
			.notNull(),
		fromType: text('from_type', { enum: ['character', 'place', 'lore_entry'] }).notNull(),
		fromId: uuid('from_id').notNull(),
		toType: text('to_type', { enum: ['character', 'place', 'lore_entry'] }).notNull(),
		toId: uuid('to_id').notNull(),
		relationTypeId: uuid('relation_type_id')
			.references(() => relationTypes.id)
			.notNull(),
		// Null = universe-wide. Reserved for story-scoped overrides; no UI yet.
		storyId: uuid('story_id').references(() => stories.id),
		notesMd: text('notes_md'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => sql`clock_timestamp()`)
	},
	(table) => [
		index('entity_relationships_from_idx').on(table.fromType, table.fromId),
		index('entity_relationships_to_idx').on(table.toType, table.toId),
		index('entity_relationships_scope_idx').on(table.universeId, table.storyId),
		index('entity_relationships_owner_sync_idx').on(table.ownerId, table.syncXid),
		// Backs the application duplicate check for universe-wide relationships,
		// so two concurrent identical requests cannot both insert. Partial on
		// story_id IS NULL: story-scoped overrides are unconstrained (no UI yet)
		// and the filter keeps NULL story ids from each comparing as distinct.
		uniqueIndex('entity_relationships_universe_unique')
			.on(table.relationTypeId, table.fromId, table.toId)
			.where(sql`${table.storyId} is null`)
	]
);

// Version history, polymorphic over everything with editable prose. A row
// per debounced save that changed the body (plus manual checkpoints), the
// newest first in the timeline. Snapshot-plus-diff compression is a later
// optimisation if the table grows large.
export const revisions = pgTable(
	'revisions',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		entityType: text('entity_type', {
			enum: ['scene', 'character', 'place', 'lore_entry', 'chapter', 'note']
		}).notNull(),
		entityId: uuid('entity_id').notNull(),
		bodyMd: text('body_md').notNull(),
		// Word count of body_md (src/lib/word-count.ts), stored at write time so
		// Insights never re-counts bodies. Null on rows from before the column
		// existed; readers fall back to counting the body.
		wordCount: integer('word_count'),
		// Structured fields captured alongside the body for character, place,
		// and lore revisions: name, aliases or keywords, summary, category,
		// details, and the relationship set. Null for scenes and outline nodes,
		// and for rows from before the column existed; those restore body-only.
		snapshot: jsonb('snapshot').$type<EntitySnapshot>(),
		// 'autosave' | 'checkpoint' | 'restore' | 'suggestion' | 'import'; machine category, not prose.
		reason: text('reason'),
		// Optional checkpoint name given by the user.
		label: text('label'),
		// When an autosave entry was first written; created_at moves with every
		// save rolled into it. Null on other entries, on a review's base
		// text, and on rows from before the column existed.
		startedAt: timestamp('started_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		index('revisions_timeline_idx').on(table.entityType, table.entityId, table.createdAt.desc())
	]
);

// The account activity log's events (#2227): a change to the writer's work
// made by someone else and accepted by the writer (the Assistant, a connected
// app, a reviewer), and every delete, rename and move of an item. Each row is
// written in the transaction of the change it records, so the two commit
// together. No prose is kept: the item's id and kind, its titles at the time,
// and who did it. item_id has no foreign key, as the item may be gone. Rows
// older than ACTIVITY_EVENT_DAYS are swept daily by the worker.
export const activityEvents = pgTable(
	'activity_events',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		ownerId: uuid('owner_id')
			.references(() => users.id, { onDelete: 'cascade' })
			.notNull(),
		actor: text('actor', { enum: ACTIVITY_ACTORS }).notNull(),
		// The app's or the reviewer's name at the time; null for the writer and
		// the Assistant.
		actorName: text('actor_name'),
		action: text('action', { enum: ACTIVITY_ACTIONS }).notNull(),
		itemKind: text('item_kind', { enum: ACTIVITY_ITEM_KINDS }).notNull(),
		itemId: uuid('item_id').notNull(),
		title: text('title'),
		// A rename's old title.
		previousTitle: text('previous_title'),
		// Where a move put the item (a chapter, a series).
		destination: text('destination'),
		// The story or universe the item was in.
		context: text('context'),
		createdAt: timestamp('created_at', { withTimezone: true })
			.notNull()
			.default(sql`clock_timestamp()`)
	},
	(table) => [index('activity_events_owner_idx').on(table.ownerId, table.createdAt.desc())]
);

// Edits a save refused because the item changed in another window or on
// another device (see refused-edits.ts). Kept apart from revisions, which
// hold only text the item really had, so the writer can still read and
// restore what they typed. Pruned past REFUSED_EDITS_PER_ITEM per item and
// after REFUSED_EDIT_DAYS, except a scene's conflict copies still waiting for
// a choice, capped at WAITING_COPIES_PER_SCENE (the oldest but the first settle into History).
export const refusedEdits = pgTable(
	'refused_edits',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		ownerId: uuid('owner_id')
			.references(() => users.id, { onDelete: 'cascade' })
			.notNull(),
		entityType: text('entity_type', {
			enum: ['scene', 'character', 'place', 'lore_entry', 'note']
		}).notNull(),
		entityId: uuid('entity_id').notNull(),
		bodyMd: text('body_md').notNull(),
		// A note's title as typed (null for none). A scene's when the save sent
		// one: null when it sent none, '' when it cleared the title. Null for
		// entities.
		title: text('title'),
		// An entity's other fields as typed (see RefusedEntityFields).
		fields: jsonb('fields').$type<RefusedEntityFields>(),
		// The editor copy and save number of a save into a scene in the trash
		// ('' and null for one without), so each copy keeps one row with its
		// latest text (scene-save.ts). Null for every other refused edit.
		saveSource: text('save_source'),
		saveSeq: integer('save_seq'),
		createdAt: timestamp('created_at', { withTimezone: true })
			.notNull()
			.default(sql`clock_timestamp()`),
		// When the writer chose between a scene's conflict copy and the stored
		// text. Null while it waits in the story's "Scenes with two versions" list.
		settledAt: timestamp('settled_at', { withTimezone: true }),
		// The writer kept the scene's text over this copy: the same text refused
		// again does not ask again.
		declined: boolean('declined').notNull().default(false),
		// The copy holds a scene's text from before it was merged or split, so
		// keeping it would replace the scene as it is now: it is only copied from.
		partial: boolean('partial').notNull().default(false)
	},
	(table) => [
		index('refused_edits_item_idx').on(table.entityType, table.entityId, table.createdAt.desc()),
		index('refused_edits_owner_idx').on(table.ownerId),
		index('refused_edits_created_idx').on(table.createdAt)
	]
);

// Freeform writer notes, scoped by whichever foreign key is populated: one
// with none belongs to the account alone; a
// note with only universeId set is universe-wide; one with storyId set is
// story-specific. chapterId and sceneId are reserved for finer attachment
// (not yet created from the UI). Distinct from the entity story-note
// overlays and from review comments. Revisions are recorded body-only under
// the 'note' entity type.
export const notes = pgTable(
	'notes',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		ownerId: uuid('owner_id')
			.references(() => users.id)
			.notNull(),
		universeId: uuid('universe_id').references(() => universes.id),
		storyId: uuid('story_id').references(() => stories.id),
		chapterId: uuid('chapter_id').references(() => chapters.id),
		sceneId: uuid('scene_id').references(() => scenes.id),
		// Where the note was made, apart from what it belongs to: a scene, a Plan entry, an
		// Assistant chat, or a page. No foreign key: the name outlives what it names.
		originKind: text('origin_kind').$type<NoteOriginKind>(),
		originId: uuid('origin_id'),
		originName: text('origin_name'),
		title: text('title'),
		bodyMd: text('body_md').notNull().default(''),
		pinned: boolean('pinned').notNull().default(false),
		// The editor copy that saved last and its save's number (see save-order),
		// as on scenes.
		saveSource: text('save_source'),
		saveSeq: integer('save_seq'),
		// The editor copies' saves it took, as on scenes (see LandedSave).
		landedSaves: jsonb('landed_saves').$type<LandedSave[]>().notNull().default([]),
		syncXid: syncXid(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => sql`clock_timestamp()`)
	},
	(table) => [
		index('notes_universe_idx').on(table.universeId),
		index('notes_story_idx').on(table.storyId),
		index('notes_scene_idx').on(table.sceneId),
		index('notes_origin_idx').on(table.originId),
		index('notes_owner_idx').on(table.ownerId, table.syncXid)
	]
);

// A saved draft: a private, named, frozen copy of a whole story at one
// moment, like a tag in a git repository. `content` holds everything as it
// stood (prose, outline, notes, and the universe's worldbuilding), so it
// never depends on live rows or on revisions surviving. Never updated after
// insert except for the label and note; see #lib/server/story-drafts.ts.
export const storyDrafts = pgTable(
	'story_drafts',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		storyId: uuid('story_id')
			.references(() => stories.id)
			.notNull(),
		ownerId: uuid('owner_id')
			.references(() => users.id)
			.notNull(),
		label: text('label').notNull(),
		noteMd: text('note_md'),
		content: jsonb('content').$type<DraftContent>().notNull(),
		wordCount: integer('word_count').notNull().default(0),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [index('story_drafts_story_idx').on(table.storyId, table.createdAt.desc())]
);

// A frozen, read-only edition of a story, served on the public reading
// pages. Snapshot, not live: in-progress drafts never appear, and the
// reader path reads only these rows.
export const publications = pgTable(
	'publications',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		storyId: uuid('story_id')
			.references(() => stories.id)
			.notNull(),
		ownerId: uuid('owner_id')
			.references(() => users.id)
			.notNull(),
		// Denormalised from users.handle for the reader path.
		handle: text('handle').notNull(),
		title: text('title').notNull(),
		author: text('author'),
		descriptionMd: text('description_md'),
		// Carried from stories.is_adult; the reader pages confirm before showing.
		isAdult: boolean('is_adult').notNull().default(false),
		// The names of the story's content warnings at publish, frozen like
		// is_adult so a later edit or rename does not change a published edition.
		contentWarnings: text('content_warnings')
			.array()
			.notNull()
			.default(sql`'{}'::text[]`),
		// The same warnings' tag ids, frozen beside the names so the Browse hide
		// filter still matches after a rename. Empty on editions from before ids
		// were frozen, which match by name instead.
		contentWarningIds: uuid('content_warning_ids')
			.array()
			.notNull()
			.default(sql`'{}'::uuid[]`),
		// Frozen chapters and scenes for this edition, as markdown.
		content: jsonb('content').notNull(),
		// Optional, e.g. 'Edition 2'.
		versionLabel: text('version_label'),
		// The saved draft this edition was published from; null when it was
		// published from the working draft. Kept null if the draft is deleted.
		sourceDraftId: uuid('source_draft_id').references(() => storyDrafts.id, {
			onDelete: 'set null'
		}),
		// Owner's choice: when true, readers can download the edition's EPUB and
		// PDF artifacts from the public story page.
		downloadsPublic: boolean('downloads_public').notNull().default(false),
		isCurrent: boolean('is_current').notNull().default(true),
		// The formats that failed to build on the last artifact run, with why, so
		// the owner can see (and an admin can fix) why a download is missing.
		// Cleared when a run produces them.
		artifactErrors: jsonb('artifact_errors')
			.$type<{ format: string; error: string }[]>()
			.notNull()
			.default([]),
		// Set by a takedown (an admin or a moderator); hides the edition without
		// deleting the source. removedBy is who took it down.
		removedAt: timestamp('removed_at', { withTimezone: true }),
		removedBy: uuid('removed_by').references(() => users.id, { onDelete: 'set null' }),
		// A key from REPORT_REASONS (#lib/report-reasons), shown to the author.
		removedReason: text('removed_reason'),
		// When the takedown happened. removed_at keeps the earlier date when an
		// account deletion hid the edition first. Null on a takedown made before
		// migration 0133, where removed_at is the date to show.
		takenDownAt: timestamp('taken_down_at', { withTimezone: true }),
		// Set on every edition of an author who schedules account deletion, so a
		// later restore of a takedown clears the reason but leaves the edition
		// down, as cancelling the deletion leaves the others.
		hiddenByAccountDeletion: boolean('hidden_by_account_deletion').notNull().default(false),
		// The last time a moderator restored this edition after a takedown, and
		// who. Kept through a later takedown, so the latest restore stays on record.
		restoredAt: timestamp('restored_at', { withTimezone: true }),
		restoredBy: uuid('restored_by').references(() => users.id, { onDelete: 'set null' }),
		publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		// At most one current edition per story; a concurrent re-publish that
		// would create a second hits this and rolls back.
		uniqueIndex('publications_one_current_per_story')
			.on(table.storyId)
			.where(sql`${table.isCurrent}`),
		// Browse: listed editions newest first, with the page cursor. Nulls first
		// to match the plain DESC of its ORDER BY; the WHERE matches the start
		// of the `listed` condition in #lib/server/browse.
		index('publications_browse')
			.on(table.publishedAt.desc().nullsFirst(), table.id.desc().nullsFirst())
			.where(sql`${table.isCurrent} and ${table.removedAt} is null`)
	]
);

// A reader's report about a published edition. Not authored content, so not
// exported; it goes with the edition. Neither the reporter's address nor an
// email is kept.
export const publicationReports = pgTable(
	'publication_reports',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		publicationId: uuid('publication_id')
			.references(() => publications.id, { onDelete: 'cascade' })
			.notNull(),
		// A key from REPORT_REASONS.
		reason: text('reason').notNull(),
		comment: text('comment'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		resolvedAt: timestamp('resolved_at', { withTimezone: true }),
		resolvedBy: uuid('resolved_by').references(() => users.id, { onDelete: 'set null' }),
		// 'taken_down', 'removed_from_browse' or 'dismissed'.
		resolution: text('resolution')
	},
	(table) => [
		index('publication_reports_open')
			.on(table.createdAt)
			.where(sql`${table.resolvedAt} is null`),
		index('publication_reports_publication').on(table.publicationId)
	]
);

// Assets a published edition references (inline images, plus the cover at
// publish time), captured when an edition is frozen. The reader serves an
// asset to anonymous visitors only when it appears here for a readable
// edition, so private prose's images cannot be fetched by guessing ids.
export const publicationAssets = pgTable(
	'publication_assets',
	{
		publicationId: uuid('publication_id')
			.references(() => publications.id)
			.notNull(),
		assetId: uuid('asset_id')
			.references(() => assets.id)
			.notNull()
	},
	(table) => [
		primaryKey({ columns: [table.publicationId, table.assetId] }),
		index('publication_assets_asset_idx').on(table.assetId)
	]
);

// Export files generated in the worker when an edition publishes (markdown
// zip, EPUB, PDF), stored in the asset bucket like release assets on a tag.
// Derived data: every row can be regenerated from the edition's frozen
// content, so rows simply replace on regeneration.
export const exportArtifacts = pgTable(
	'export_artifacts',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		publicationId: uuid('publication_id')
			.references(() => publications.id, { onDelete: 'cascade' })
			.notNull(),
		format: text('format', { enum: ['markdown', 'epub', 'pdf'] }).notNull(),
		// Key in the storage bucket; deterministic per publication and format so
		// regeneration overwrites in place.
		storageKey: text('storage_key').notNull(),
		filename: text('filename').notNull(),
		contentType: text('content_type').notNull(),
		byteSize: bigint('byte_size', { mode: 'number' }).notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [unique('export_artifacts_one_per_format').on(table.publicationId, table.format)]
);

// Uploaded files, stored in an S3-compatible bucket (separate from the
// backups bucket) and served through the app. The row is the source of
// truth for type and ownership; the object key is just the asset id under
// the configured prefix.
export const assets = pgTable(
	'assets',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		ownerId: uuid('owner_id')
			.references(() => users.id)
			.notNull(),
		// Scope; null for account-level images such as an avatar.
		universeId: uuid('universe_id').references(() => universes.id),
		// 'cover' | 'inline' | 'avatar' | ...
		kind: text('kind').notNull(),
		filename: text('filename').notNull(),
		contentType: text('content_type').notNull(),
		byteSize: bigint('byte_size', { mode: 'number' }).notNull(),
		// Key in the storage bucket.
		storageKey: text('storage_key').notNull(),
		width: integer('width'),
		height: integer('height'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		// When the unused-image sweep first found nothing using this image, or
		// null while something does. See unused-assets.ts.
		unreferencedSince: timestamp('unreferenced_since', { withTimezone: true })
	},
	// For the universe purge's unlink, the storage recount and account deletion.
	(table) => [
		index('assets_universe_idx')
			.on(table.universeId)
			.where(sql`${table.universeId} is not null`),
		index('assets_owner_idx').on(table.ownerId)
	]
);

// An entity's gallery: ordered images of a character, place or lore entry,
// each with a short caption and an optional longer description (markdown),
// which the Assistant and outside apps read in place of the image when they
// cannot see it. Private to the writer. The image id is the asset id. The
// entity is polymorphic (no foreign key), like revisions; the universe purge
// deletes the rows with the entities, and the images are left to the unused
// image sweep.
export const ENTITY_GALLERY_TYPES = ['character', 'place', 'lore_entry'] as const;
export const entityGalleryImages = pgTable(
	'entity_gallery_images',
	{
		assetId: uuid('asset_id')
			.primaryKey()
			.references(() => assets.id),
		ownerId: uuid('owner_id')
			.references(() => users.id)
			.notNull(),
		universeId: uuid('universe_id')
			.references(() => universes.id)
			.notNull(),
		entityType: text('entity_type', { enum: ENTITY_GALLERY_TYPES }).notNull(),
		entityId: uuid('entity_id').notNull(),
		position: integer('position').notNull(),
		caption: text('caption').notNull().default(''),
		descriptionMd: text('description_md').notNull().default(''),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		index('entity_gallery_images_entity_idx').on(table.entityId, table.position),
		index('entity_gallery_images_universe_idx').on(table.universeId)
	]
);

// Bucket objects whose rows are gone, waiting out the backup retention window
// before the worker removes them, so restoring an older database dump still
// finds every image it points at. See sweepDeletedObjects in assets.ts.
export const pendingObjectDeletions = pgTable('pending_object_deletions', {
	storageKey: text('storage_key').primaryKey(),
	deletedAt: timestamp('deleted_at', { withTimezone: true }).notNull().defaultNow(),
	// The account the file belonged to, so deleting that account removes it at
	// once. No foreign key: the row outlives the account otherwise. Null for
	// rows queued before migration 0113.
	ownerId: uuid('owner_id')
});

// A user-requested export (account, story, or universe; zip or EPUB), built by
// the worker and stored in the asset bucket so the heavy in-memory build never
// runs on the web request path. The owner downloads the finished file from
// /exports/[id]; old ones expire and are swept.
export const userExports = pgTable(
	'user_exports',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		ownerId: uuid('owner_id')
			.references(() => users.id, { onDelete: 'cascade' })
			.notNull(),
		// 'library' is the file the desktop app opens (see library-file.ts).
		scope: text('scope', { enum: ['account', 'story', 'universe', 'library'] }).notNull(),
		// The story or universe id; null for the whole account.
		targetId: uuid('target_id'),
		format: text('format', { enum: ['zip', 'epub'] }).notNull(),
		status: text('status', { enum: ['pending', 'ready', 'failed'] })
			.notNull()
			.default('pending'),
		// Set once the worker has built and stored the file.
		storageKey: text('storage_key'),
		filename: text('filename'),
		contentType: text('content_type'),
		byteSize: bigint('byte_size', { mode: 'number' }),
		error: text('error'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		expiresAt: timestamp('expires_at', { withTimezone: true })
	},
	(table) => [index('user_exports_owner_idx').on(table.ownerId, table.createdAt.desc())]
);

// A flagged spot in a scene to return to: a selection marked by hand, with
// a checkable state. Plain "TODO:" lines in prose are detected from the
// text instead and never get a row; deleting the line resolves them.
export const sceneMarkers = pgTable(
	'scene_markers',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		sceneId: uuid('scene_id')
			.references(() => scenes.id)
			.notNull(),
		ownerId: uuid('owner_id')
			.references(() => users.id)
			.notNull(),
		// 'note' and 'flag' are modelled for later; the UI creates 'todo'.
		kind: text('kind', { enum: ['todo', 'note', 'flag'] })
			.notNull()
			.default('todo'),
		// Character offsets into the scene body; the editor maps them through
		// edits and the autosave persists the moved positions.
		anchorStart: integer('anchor_start'),
		anchorEnd: integer('anchor_end'),
		// Optional note on the marker.
		bodyMd: text('body_md'),
		resolvedAt: timestamp('resolved_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => sql`clock_timestamp()`)
	},
	(table) => [index('scene_markers_scene_idx').on(table.sceneId)]
);

// Markers a save could not remap within its time budget (see
// remapMarkerAnchors). The save detaches them and leaves a row here: the text
// their anchors were made on and those anchors. The worker's sweep maps them
// onto the scene's text as it then stands and deletes the row.
export const markerRemaps = pgTable(
	'marker_remaps',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		sceneId: uuid('scene_id')
			.references(() => scenes.id, { onDelete: 'cascade' })
			.notNull(),
		// The body the anchors count into, with \r\n as one character.
		baseBody: text('base_body').notNull(),
		markers: jsonb('markers').notNull().$type<{ id: string; start: number; end: number }[]>(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [index('marker_remaps_scene_idx').on(table.sceneId)]
);

// One row per off-site backup attempt, success or failure, so the admin
// page can show whether backups are actually happening. The bucket holds
// the dumps; this table holds the evidence.
export const backupRuns = pgTable('backup_runs', {
	id: uuid('id').primaryKey().defaultRandom(),
	// 'scheduled' | 'manual'
	trigger: text('trigger', { enum: ['scheduled', 'manual'] }).notNull(),
	// 'skipped' means the dump matched the previous one, so nothing was
	// uploaded; the run is still recorded so the cadence stays visible.
	status: text('status', { enum: ['running', 'ok', 'skipped', 'failed'] }).notNull(),
	// Object key in the bucket, set on success.
	objectKey: text('object_key'),
	sizeBytes: bigint('size_bytes', { mode: 'number' }),
	// sha256 of the dump, for skipping uploads when nothing changed.
	contentHash: text('content_hash'),
	error: text('error'),
	startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
	finishedAt: timestamp('finished_at', { withTimezone: true })
});

// Single-use tokens for email verification and password reset. The raw token
// is emailed; only its hash is stored.
export const authTokens = pgTable('auth_tokens', {
	id: uuid('id').primaryKey().defaultRandom(),
	userId: uuid('user_id')
		.references(() => users.id)
		.notNull(),
	kind: text('kind', {
		enum: [
			'email_verify',
			'password_reset',
			'deletion_cancel',
			'email_change',
			'sign_in',
			// A provider sign-in waiting for the account's password (and code) to
			// connect it (see confirmPendingLink).
			'oidc_link'
		]
	}).notNull(),
	tokenHash: text('token_hash').notNull(),
	// Answers claimed against an oidc_link token, counted before each is
	// checked (one not checked is given back); it is spent when the answer that
	// reaches the cap is wrong.
	failedAttempts: integer('failed_attempts').notNull().default(0),
	expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
	consumedAt: timestamp('consumed_at', { withTimezone: true }),
	createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

// Admin-minted sign-up codes. A valid code at sign-up sets approved_at
// immediately, skipping the manual approval queue; email verification still
// applies. Stored in clear (unlike auth tokens) so the admin can read a code
// back out and share it again.
export const inviteCodes = pgTable('invite_codes', {
	id: uuid('id').primaryKey().defaultRandom(),
	code: text('code').unique().notNull(),
	// Free-form note on who or what the code is for.
	label: text('label'),
	// Cleared (not blocked) if the minting account is ever deleted, so a code
	// outlives its creator and the purge path stays simple.
	createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
	maxUses: integer('max_uses').notNull().default(1),
	usedCount: integer('used_count').notNull().default(0),
	// Null never expires.
	expiresAt: timestamp('expires_at', { withTimezone: true }),
	createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

// Instance-wide settings the admin manages from the panel (SMTP relay now).
// One row per setting key; the value is jsonb so each setting shapes its own.
// Any secret inside the value is stored encrypted (see crypto.ts).
export const appSettings = pgTable('app_settings', {
	key: text('key').primaryKey(),
	value: jsonb('value').notNull(),
	updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
});

// A user's TOTP authenticator enrolment, at most one per account. The secret is
// stored encrypted (see crypto.ts). The row exists from the moment setup begins;
// confirmed_at stays null until the first code is verified, so an abandoned
// setup never blocks sign-in. last_used_at backs replay protection.
export const userTotp = pgTable('user_totp', {
	userId: uuid('user_id')
		.primaryKey()
		.references(() => users.id),
	secret: text('secret').notNull(),
	confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
	lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
	// The highest TOTP step counter accepted so far; a code at or below it is a
	// replay and is refused. Backs single-use enforcement (RFC 6238 5.2).
	lastUsedStep: bigint('last_used_step', { mode: 'number' }),
	// A random nonce for the in-flight sign-in challenge: set when the password
	// step issues a challenge, cleared when the code is accepted, so a captured
	// challenge cookie cannot be replayed and a new password step invalidates
	// any earlier one.
	challenge: text('challenge'),
	// Wrong codes on the current challenge; it dies at
	// TOTP_CHALLENGE_ATTEMPT_LIMIT, so the password must be entered again.
	challengeFailures: integer('challenge_failures').notNull().default(0),
	// Wrong sign-in codes in the window that opened at failed_window_started_at
	// (a day long). The TOTP_LOCK_THRESHOLD-th locks code entry until
	// locked_until, a day after that miss.
	failedCodes: integer('failed_codes').notNull().default(0),
	lockedUntil: timestamp('locked_until', { withTimezone: true }),
	failedWindowStartedAt: timestamp('failed_window_started_at', { withTimezone: true }),
	// Whether the owner has been warned (TOTP_WARN_AT) in the current window.
	failedWindowWarned: boolean('failed_window_warned').notNull().default(false),
	createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

// One-time recovery codes for when the authenticator is unavailable. Only the
// hash is stored; used_at marks a code spent so it cannot be replayed.
export const totpRecoveryCodes = pgTable(
	'totp_recovery_codes',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		userId: uuid('user_id')
			.references(() => users.id)
			.notNull(),
		codeHash: text('code_hash').notNull(),
		usedAt: timestamp('used_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [index('totp_recovery_codes_user_idx').on(table.userId)]
);

// Guest review: an author invites someone to review one story by magic link.
// Only the token's hash is stored; the guest may be an existing user or not
// and is never forced to create an account. Access is scoped to the one
// story, comment (and later suggest) only.
export const reviewInvitations = pgTable(
	'review_invitations',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		storyId: uuid('story_id')
			.references(() => stories.id)
			.notNull(),
		createdBy: uuid('created_by')
			.references(() => users.id)
			.notNull(),
		tokenHash: text('token_hash').unique().notNull(),
		// Optional note of who the link was sent to; nothing is emailed by Codex.
		email: text('email'),
		// false = comments only. Suggestions arrive in a later step; the column
		// is here from the start so invitations need no migration then.
		canSuggest: boolean('can_suggest').notNull().default(true),
		expiresAt: timestamp('expires_at', { withTimezone: true }),
		// Revoking cuts access; existing threads stay, attributed.
		revokedAt: timestamp('revoked_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [index('review_invitations_story_idx').on(table.storyId)]
);

// Who is reviewing under an invitation: a signed-in user (user_id set) or a
// guest who gave only a display name. Identity sticks to the browser via a
// signed cookie, so comments stay attributed across visits.
export const reviewers = pgTable(
	'reviewers',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		invitationId: uuid('invitation_id')
			.references(() => reviewInvitations.id)
			.notNull(),
		userId: uuid('user_id').references(() => users.id),
		displayName: text('display_name').notNull(),
		email: text('email'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
		// Email digests for guest reviewers: the watermark the next digest
		// reads from, and the opt-out the email's unsubscribe link sets.
		lastNotifiedAt: timestamp('last_notified_at', { withTimezone: true }),
		emailOptOutAt: timestamp('email_opt_out_at', { withTimezone: true })
	},
	(table) => [
		index('reviewers_invitation_idx').on(table.invitationId),
		// One reviewer row per signed-in user per invitation; without this,
		// concurrent first requests could create two and split attribution.
		// Guests have a null userId and may hold many rows.
		uniqueIndex('reviewers_invitation_user_unique')
			.on(table.invitationId, table.userId)
			.where(sql`user_id is not null`)
	]
);

// A comment thread on a scene: anchored to a character range in body_md
// (null anchors mean a whole-scene comment), pinned to the revision the
// range was placed against so later edits can re-anchor or flag it.
export const reviewThreads = pgTable(
	'review_threads',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		syncXid: syncXid(),
		storyId: uuid('story_id')
			.references(() => stories.id)
			.notNull(),
		sceneId: uuid('scene_id')
			.references(() => scenes.id)
			.notNull(),
		anchorStart: integer('anchor_start'),
		anchorEnd: integer('anchor_end'),
		baseRevisionId: uuid('base_revision_id').references(() => revisions.id),
		// Set when the thread is a suggestion's discussion, created lazily on
		// the first reply to that suggestion (also an edit of a pattern note,
		// which the guided pass shows under the edit). Such threads render on
		// the suggestion's card and stay off the standalone comment lists.
		suggestionId: uuid('suggestion_id')
			.references(() => reviewSuggestions.id)
			.unique(),
		resolvedAt: timestamp('resolved_at', { withTimezone: true }),
		resolvedByUserId: uuid('resolved_by_user_id').references(() => users.id),
		createdAt: timestamp('created_at', { withTimezone: true })
			.notNull()
			.default(sql`clock_timestamp()`)
	},
	(table) => [
		index('review_threads_scene_idx').on(table.sceneId),
		index('review_threads_story_idx').on(table.storyId, table.syncXid),
		// Autosave looks threads up by base revision, and every revision delete
		// checks this foreign key.
		index('review_threads_base_revision_idx').on(table.baseRevisionId)
	]
);

// Messages in a thread. Exactly one of author_user_id / author_reviewer_id
// is set: the story's owner replies as a user, an invited guest as a reviewer.
export const reviewComments = pgTable(
	'review_comments',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		syncXid: syncXid(),
		threadId: uuid('thread_id')
			.references(() => reviewThreads.id)
			.notNull(),
		authorUserId: uuid('author_user_id').references(() => users.id),
		authorReviewerId: uuid('author_reviewer_id').references(() => reviewers.id),
		// The Assistant as a third author: both FK authors null, this true. The
		// display name is resolved live from the owner's assistant config, so a
		// rename relabels past comments on the fly.
		assistant: boolean('assistant').notNull().default(false),
		// An outside app as a fourth author (both FK authors null, assistant
		// false, client_host set). The name and host are copied when the note is
		// staged, so it still says who left it after the client row is pruned,
		// which sets client_id null.
		clientId: uuid('client_id').references((): AnyPgColumn => oauthClients.id, {
			onDelete: 'set null'
		}),
		clientName: text('client_name'),
		clientHost: text('client_host'),
		// On an Assistant answer posted by a background reply: the newest
		// writer comment of the thread that run read, so a later run
		// (a retry or a queued follow-up) does not answer it again. No foreign
		// key: it is only a marker, and comments go with their thread.
		answersCommentId: uuid('answers_comment_id'),
		bodyMd: text('body_md').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true })
			.notNull()
			.default(sql`clock_timestamp()`),
		updatedAt: timestamp('updated_at', { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => sql`clock_timestamp()`)
	},
	(table) => [
		index('review_comments_thread_idx').on(table.threadId, table.syncXid),
		// Every client delete checks this foreign key.
		index('review_comments_client_idx').on(table.clientId)
	]
);

// A proposed edit: replace [range_start, range_end) of the scene's body with
// the replacement text (equal offsets insert, an empty replacement deletes).
// Never applied directly: the author accepts or rejects one at a time, and
// accepting re-anchors the range against the current text first. Exactly one
// of author_user_id (the author reviewing their own story) / reviewer_id (a
// guest) is set, mirroring review_comments.
export const reviewSuggestions = pgTable(
	'review_suggestions',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		syncXid: syncXid(),
		storyId: uuid('story_id')
			.references(() => stories.id)
			.notNull(),
		sceneId: uuid('scene_id')
			.references(() => scenes.id)
			.notNull(),
		authorUserId: uuid('author_user_id').references(() => users.id),
		reviewerId: uuid('reviewer_id').references(() => reviewers.id),
		// The Assistant as a third author (both FK authors null, this true);
		// mirrors review_comments. The owner still accepts or rejects it.
		assistant: boolean('assistant').notNull().default(false),
		// An outside app as a fourth author (both FK authors null, assistant
		// false, client_host set). The name and host are copied when the note is
		// staged, so it still says who left it after the client row is pruned,
		// which sets client_id null.
		clientId: uuid('client_id').references((): AnyPgColumn => oauthClients.id, {
			onDelete: 'set null'
		}),
		clientName: text('client_name'),
		clientHost: text('client_host'),
		// The text the range was placed against.
		baseRevisionId: uuid('base_revision_id')
			.references(() => revisions.id)
			.notNull(),
		rangeStart: integer('range_start').notNull(),
		rangeEnd: integer('range_end').notNull(),
		replacement: text('replacement').notNull().default(''),
		// The Assistant's pattern note this edit is one instance of, so the
		// writer can work through the note's fixes in order. The note may sit on
		// another scene of the same story (a chapter-wide pattern). Deleting the
		// note leaves the edit standing on its own.
		patternThreadId: uuid('pattern_thread_id').references((): AnyPgColumn => reviewThreads.id, {
			onDelete: 'set null'
		}),
		// The accepted edit whose re-read staged this one as a follow-up, so the
		// guided pass can link the two after a reload. Deleting that edit leaves
		// this one standing on its own.
		followsSuggestionId: uuid('follows_suggestion_id').references(
			(): AnyPgColumn => reviewSuggestions.id,
			{ onDelete: 'set null' }
		),
		// The Assistant's short reason for the change, shown to the author. Null
		// for people's suggestions and for edits from before the column.
		reason: text('reason'),
		status: text('status', { enum: ['pending', 'accepted', 'rejected'] })
			.notNull()
			.default('pending'),
		decidedByUserId: uuid('decided_by_user_id').references(() => users.id),
		decidedAt: timestamp('decided_at', { withTimezone: true }),
		// When putting back the edit this one follows withdrew it, while it was
		// still waiting for the writer (see withdrawnFollowUp in review.ts).
		// Null for every other edit, and cleared by any later decision.
		withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
		// When its author last revised the replacement. An app gets one revision
		// for each thing the writer says in the edit's discussion.
		revisedAt: timestamp('revised_at', { withTimezone: true }),
		// The writer comment the Assistant's answer was replying to when it last
		// revised the replacement: one revision per question. No foreign key, so
		// clearing the comment leaves a stale id that matches nothing.
		revisedForCommentId: uuid('revised_for_comment_id'),
		// The writer comment the Assistant's thread answer was replying to when
		// it staged this edit, so a retry of that answer stages no more. No
		// foreign key, like revised_for_comment_id.
		stagedForCommentId: uuid('staged_for_comment_id'),
		// Where an accept landed: the revision it recorded, and the offset in
		// that revision's text where the replacement starts. Together they find
		// the accepted text again, so the writer can put back the original or
		// change the wording. Kept when the writer puts the original back (the
		// edit is then rejected), which marks it as one that can be reopened.
		// Null while pending, when rejected outright, and for accepts from
		// before these columns.
		appliedRevisionId: uuid('applied_revision_id').references(() => revisions.id, {
			onDelete: 'set null'
		}),
		appliedStart: integer('applied_start'),
		// The author's proposed wording while the writer's own is in its place
		// (an accept with other wording, or new wording after it), so reopening
		// the edit once it is put back offers the proposal again. Null while
		// the replacement is the proposal.
		proposedReplacement: text('proposed_replacement'),
		createdAt: timestamp('created_at', { withTimezone: true })
			.notNull()
			.default(sql`clock_timestamp()`)
	},
	(table) => [
		index('review_suggestions_scene_idx').on(table.sceneId),
		// Every revision delete checks this foreign key.
		index('review_suggestions_applied_revision_idx').on(table.appliedRevisionId),
		index('review_suggestions_story_idx').on(table.storyId, table.syncXid),
		index('review_suggestions_base_revision_idx').on(table.baseRevisionId),
		index('review_suggestions_pattern_thread_idx').on(table.patternThreadId),
		// Every suggestion delete checks this foreign key.
		index('review_suggestions_follows_idx').on(table.followsSuggestionId),
		// Every client delete checks this foreign key, and the ceiling on an
		// app's waiting notes counts by it.
		index('review_suggestions_client_idx').on(table.clientId),
		// An app stages one follow-up to an accepted edit, whatever the writer
		// makes of it. One that putting back the edit withdrew (withdrawn_at)
		// does not count,
		// so the edit reopened and accepted again can be followed up again. The
		// check before the insert cannot hold that for two calls sent together;
		// this does.
		uniqueIndex('review_suggestions_client_follow_up_idx')
			.on(table.followsSuggestionId, table.clientId)
			.where(
				sql`${table.followsSuggestionId} is not null and ${table.clientId} is not null and ${table.withdrawnAt} is null`
			)
	]
);

// Assistant-suggested enrichments for an entity (character/place/lore): a new
// alias, a quick detail, or a drafted summary. They stage here pending the
// writer's accept or reject in the entity editor; nothing changes the entity
// until accepted. Polymorphic across the three entity tables (kind + id), so no
// FK on entity_id; owner_id scopes accept/reject and cleanup. The value carries
// the alias text, the detail value, or the summary text by field; label is the
// detail label, set only for field = 'detail'.
//
// The suggest_entity_change tool stages here too, for the Assistant and for
// connected apps, and can correct what the entry already says.
export const entitySuggestions = pgTable(
	'entity_suggestions',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		ownerId: uuid('owner_id')
			.references(() => users.id)
			.notNull(),
		entityKind: text('entity_kind', { enum: ['character', 'place', 'lore'] }).notNull(),
		entityId: uuid('entity_id').notNull(),
		field: text('field', { enum: ['alias', 'detail', 'summary', 'description'] }).notNull(),
		label: text('label'),
		value: text('value').notNull(),
		// The words the value replaces: the detail's value, or a passage of the
		// summary or description. Null adds something new. Accepting changes
		// nothing unless the entry still holds them.
		replaces: text('replaces'),
		// Set only by suggest_entity_change: these are the rows listed in the
		// universe's Suggestions as well as on the entry.
		universeId: uuid('universe_id').references(() => universes.id, { onDelete: 'cascade' }),
		// Where in the text it was seen, in the suggester's words.
		seenIn: text('seen_in'),
		// The app that suggested it; both null for the Assistant.
		clientId: uuid('client_id').references(() => oauthClients.id, { onDelete: 'set null' }),
		fromName: text('from_name'),
		status: text('status', { enum: ['pending', 'accepted', 'rejected'] })
			.notNull()
			.default('pending'),
		decidedAt: timestamp('decided_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		index('entity_suggestions_entity_idx').on(table.entityKind, table.entityId, table.status),
		index('entity_suggestions_universe_idx').on(table.universeId, table.status),
		// Every client delete checks this foreign key.
		index('entity_suggestions_client_idx').on(table.clientId)
	]
);

// One Assistant chat. A writer keeps any number per scope: a story (the
// Write/Review/story-Plan surfaces) or a universe (universe Plan); the CHECK
// enforces the exclusive or. The title is taken from the first message. The
// panel lists a scope's chats newest first by updated_at, which each stored
// turn bumps. Deleted by the writer, the story or universe delete cascade, and
// account purge, together with its turns and summary.
export const assistantChats = pgTable(
	'assistant_chats',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		storyId: uuid('story_id').references(() => stories.id),
		universeId: uuid('universe_id').references(() => universes.id),
		userId: uuid('user_id')
			.references(() => users.id)
			.notNull(),
		title: text('title').notNull().default(''),
		// The model and effort the writer picked for this chat from the composer's
		// model chip; null runs on the story's or account's default.
		settings: jsonb('settings').$type<ChatModelSettings>(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		index('assistant_chats_story_idx').on(table.storyId, table.userId, table.updatedAt),
		index('assistant_chats_universe_idx').on(table.universeId, table.userId, table.updatedAt),
		check(
			'assistant_chats_scope_ck',
			sql`(${table.storyId} is null) <> (${table.universeId} is null)`
		)
	]
);

// The turns of an Assistant chat. A turn carries its chat and, redundantly,
// the chat's scope, so the scope-wide deletes (story, universe, account) and
// the split-proposal lookup stay single-table. meta carries what a turn pointed
// at (a passage reference on user turns, staged split proposals on assistant
// turns) so the panel can rebuild its cards. Capped per chat on append.
export const assistantChatMessages = pgTable(
	'assistant_chat_messages',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		chatId: uuid('chat_id')
			.references(() => assistantChats.id)
			.notNull(),
		storyId: uuid('story_id').references(() => stories.id),
		universeId: uuid('universe_id').references(() => universes.id),
		userId: uuid('user_id')
			.references(() => users.id)
			.notNull(),
		role: text('role', { enum: ['user', 'assistant'] }).notNull(),
		content: text('content').notNull(),
		meta: jsonb('meta').$type<AssistantChatMeta>(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		index('assistant_chat_messages_chat_idx').on(table.chatId, table.createdAt),
		index('assistant_chat_messages_conv_idx').on(table.storyId, table.userId, table.createdAt),
		index('assistant_chat_messages_universe_idx').on(
			table.universeId,
			table.userId,
			table.createdAt
		),
		check(
			'assistant_chat_messages_scope_ck',
			sql`(${table.storyId} is null) <> (${table.universeId} is null)`
		)
	]
);

// The running summary of the older turns of one chat, kept so the turns that
// no longer fit the transcript budget still reach the model in condensed form.
// covered_digest fingerprints the newest turn the summary covers, so the next
// request can find where the verbatim turns pick up. Deleted with its chat.
export const assistantChatSummaries = pgTable(
	'assistant_chat_summaries',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		chatId: uuid('chat_id')
			.references(() => assistantChats.id)
			.notNull(),
		storyId: uuid('story_id').references(() => stories.id),
		universeId: uuid('universe_id').references(() => universes.id),
		userId: uuid('user_id')
			.references(() => users.id)
			.notNull(),
		summary: text('summary').notNull(),
		coveredDigest: text('covered_digest').notNull(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		uniqueIndex('assistant_chat_summaries_chat_idx').on(table.chatId),
		index('assistant_chat_summaries_story_idx').on(table.storyId, table.userId),
		index('assistant_chat_summaries_universe_idx').on(table.universeId, table.userId),
		check(
			'assistant_chat_summaries_scope_ck',
			sql`(${table.storyId} is null) <> (${table.universeId} is null)`
		)
	]
);

// One row per request the gateway sent to the writer's LLM endpoint: which
// surface asked, which provider and model answered, and the token counts the
// endpoint reported (null when it reported none). Metadata only; the prompt text itself
// is never stored. Feeds the account Usage page.
export const assistantUsage = pgTable(
	'assistant_usage',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		userId: uuid('user_id')
			.references(() => users.id, { onDelete: 'cascade' })
			.notNull(),
		storyId: uuid('story_id').references(() => stories.id, { onDelete: 'set null' }),
		role: text('role').notNull(),
		model: text('model').notNull(),
		// The provider id the request went to (see PROVIDER_IDS), which sets the
		// rate its cached tokens are priced at. Null on every row from before it
		// was stored; such a row is priced with the account's current provider.
		provider: text('provider'),
		promptTokens: integer('prompt_tokens'),
		completionTokens: integer('completion_tokens'),
		// The cache shares of promptTokens, where the endpoint reported them (see
		// TokenUsage). Null on a request with none, and on every row from before
		// they were stored; such a row is priced at the plain prompt price.
		cachedPromptTokens: integer('cached_prompt_tokens'),
		cacheWriteTokens: integer('cache_write_tokens'),
		cacheWrite1hTokens: integer('cache_write_1h_tokens'),
		// True when the counts are Codex's own estimate (a stream that failed or
		// was cancelled before the endpoint reported them), not the endpoint's.
		estimated: boolean('estimated').notNull().default(false),
		// Server-side web searches the endpoint reported, billed per search.
		webSearchRequests: integer('web_search_requests'),
		// The model's price when the request was sent, so a later price change or
		// provider switch does not reprice it. Null when the model had no price,
		// and on every row from before it was stored; such a row is priced from
		// the account's current list.
		price: jsonb('price').$type<TokenPrice>(),
		// The connection profile the request went through; null on rows from
		// before profiles, and once that profile is deleted.
		profileId: uuid('profile_id').references(() => connectionProfiles.id, {
			onDelete: 'set null'
		}),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		index('assistant_usage_user_idx').on(table.userId, table.createdAt),
		// Every profile delete sets profile_id to null through its foreign key.
		index('assistant_usage_profile_idx').on(table.profileId)
	]
);

// One row per request sent to the writer's speech service (listening to a
// scene in a service voice). Written before the request goes out, as a
// reservation the monthly spend cap counts, and settled with the billed count
// once the service answers; an error reply removes it. Metadata only: the text
// read is never stored.
export const speechUsage = pgTable(
	'speech_usage',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		userId: uuid('user_id')
			.references(() => users.id, { onDelete: 'cascade' })
			.notNull(),
		sceneId: uuid('scene_id').references(() => scenes.id, { onDelete: 'set null' }),
		provider: text('provider').notNull(),
		model: text('model').notNull(),
		voiceId: text('voice_id').notNull(),
		characters: integer('characters').notNull(),
		// True until the service reported its own count: the count is the text
		// length sent.
		estimated: boolean('estimated').notNull().default(true),
		// The writer's price per 1,000 characters when the request was sent, and
		// the cost at it. Null when no price was set: the characters still count,
		// but nothing is priced.
		pricePer1kCharsUsd: doublePrecision('price_per_1k_chars_usd'),
		costUsd: doublePrecision('cost_usd'),
		requestId: text('request_id'),
		// See assistant_usage.profile_id.
		profileId: uuid('profile_id').references(() => connectionProfiles.id, {
			onDelete: 'set null'
		}),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		index('speech_usage_user_idx').on(table.userId, table.createdAt),
		// Every scene delete sets scene_id to null through this foreign key.
		index('speech_usage_scene_idx').on(table.sceneId),
		index('speech_usage_profile_idx').on(table.profileId)
	]
);

// Audio a speech service made for one chunk of a scene, saved in the asset
// bucket so listening again costs nothing (see tts/saved-audio.ts). Filed
// under the chunk hash, which covers the prepared text, voice, model and
// format; one row serves every place the same text appears in the scene.
// Derived data: not exported, and a restore that finds the object gone makes
// it again.
export const sceneAudioChunks = pgTable(
	'scene_audio_chunks',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		userId: uuid('user_id')
			.references(() => users.id, { onDelete: 'cascade' })
			.notNull(),
		// Purges queue the object before the scene goes; the cascade only
		// catches a path that forgot to.
		sceneId: uuid('scene_id')
			.references(() => scenes.id, { onDelete: 'cascade' })
			.notNull(),
		hash: text('hash').notNull(),
		// The voice the chunk was read in (voiceKey in tts/chunk-hash.ts), so the
		// unused-audio sweep finds chunks of a voice no longer used without
		// cutting every scene.
		voiceKey: text('voice_key').notNull(),
		storageKey: text('storage_key').notNull().unique(),
		contentType: text('content_type').notNull(),
		byteSize: integer('byte_size').notNull(),
		requestId: text('request_id'),
		characters: integer('characters').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		uniqueIndex('scene_audio_chunks_scene_hash_idx').on(table.sceneId, table.hash),
		index('scene_audio_chunks_user_idx').on(table.userId, table.lastUsedAt)
	]
);

// One degraded outcome in a review run: a scene whose pass threw, a scene the
// gateway had to cut short, or the summary phase falling over. The scene fields
// are unset for a failure that belongs to the run rather than a scene.
export type ReviewFailure = {
	sceneId?: string;
	sceneTitle?: string | null;
	message: string;
	// A continued run asks again, and reports it anew if it fails again.
	retried?: boolean;
};

// How far a background review has got, written as it advances so the modal can
// show progress and a retry after a worker restart can pick up where it left
// off. completed holds the scene ids already handled (reviewed or failed), so
// the retry skips them.
// One unit of the pattern pass (a chapter, or the whole book) as a run records
// it: whether the survey ran, and for each pattern it found, its note and the
// scenes whose fixes have been staged, so a resumed run neither re-sends the
// text nor stages a scene twice.
export type PatternUnitState = {
	key: string;
	surveyed: boolean;
	patterns: {
		name: string;
		description: string;
		sceneIds: string[];
		examples: string[];
		threadId?: string;
		noteBody?: string;
		// The scenes the note names, in reading order. Only these get fixes.
		// Absent in state saved before it was kept.
		listed?: string[];
		applied: string[];
	}[];
	// A survey that goes part by part (the whole book, chapter by chapter):
	// how many parts are done and what they found, so a stopped run resumes
	// from the next part rather than paying for the earlier ones again.
	partial?: {
		parts: number;
		// The scenes surveyed so far. Absent in state saved before it was kept.
		sceneIds?: string[];
		found: { name: string; description: string; sceneIds: string[]; examples: string[] }[];
	};
};

export type ReviewRunState = {
	phase: 'summaries' | 'patterns' | 'scenes' | 'consistency' | 'done';
	// The pattern pass's progress, unit by unit (see PatternUnitState).
	patterns?: PatternUnitState[];
	// What the run was over (mode and target, see reviewScopeKey), so a later
	// run over the same scope can carry on from a capped one.
	scope?: string;
	// A hash of the language and preferences the run read (see
	// reviewSettingsKey); a capped run is only continued under the same ones.
	// Absent on rows saved before it was recorded.
	settings?: string;
	total: number;
	completed: string[];
	currentSceneTitle?: string | null;
	reviewed: number;
	failed: number;
	notes: number;
	failures: ReviewFailure[];
	// Set when the run had to generate summaries before reviewing.
	summariesRefreshed?: boolean;
	// Set when the run was cancelled part-way rather than finishing.
	aborted?: boolean;
	// Set when the run stopped because it had spent the account's ceiling, with
	// what it had spent in USD. A retry of the same job resumes from here.
	capped?: boolean;
	spentUsd?: number;
	// Set when spentUsd includes estimated counts, so it is approximate.
	spentEstimated?: boolean;
	// Set when the request held back could alone cost more than the whole cap.
	overCap?: boolean;
	// Set when the run gave up after several scenes in a row failed. The next run
	// over the scope carries on from it, as from a capped one.
	stoppedFailing?: boolean;
	// Set when the run started from an earlier capped run's progress, so its
	// completed list includes that run's scenes (see adoptCappedRun).
	carriedForward?: boolean;
	// When each scene's pass read it (ISO time), and the scenes whose pass
	// failed. completed holds both kinds; a continuation reviews a failed scene,
	// or one edited since its pass, again. Absent on rows saved before these
	// were recorded.
	reviewedAt?: Record<string, string>;
	failedScenes?: string[];
	// How many passes each unfinished scene has had that stopped on the tool
	// budget. Such a scene stays out of completed and is reviewed again from its
	// staged notes, up to a bound (see MAX_BUDGET_PASSES in scene-review.ts). A
	// scene whose later pass failed keeps its count too, so the continuation
	// that reviews it again stays under the bound.
	budgetStops?: Record<string, number>;
	// When the first pass of a scene's run of stopped passes read it (ISO
	// time). Kept when an edit starts the count over, so the fresh pass is still
	// shown the notes from those passes the writer turned down; dropped once a
	// pass on the scene finishes without a stop. Absent on older rows, which
	// fall back to reviewedAt.
	stopSequenceStart?: Record<string, string>;
};

// The progress of one queued review, keyed by its pg-boss job id: what the
// status endpoint reads while the job runs, and what a retry of the same job
// reads to resume. Rows are disposable, so a purge that drops them only costs a
// repeated pass.
export const assistantReviewRuns = pgTable('assistant_review_runs', {
	jobId: text('job_id').primaryKey(),
	userId: uuid('user_id')
		.references(() => users.id, { onDelete: 'cascade' })
		.notNull(),
	state: jsonb('state').$type<ReviewRunState>().notNull(),
	updatedAt: timestamp('updated_at', { withTimezone: true })
		.notNull()
		.defaultNow()
		.$onUpdate(() => sql`clock_timestamp()`)
});

// What one queued Assistant job has spent so far, keyed by its pg-boss job id,
// so a retry of the same job (a worker that died, an expiry) carries on against
// the ceiling instead of starting at zero. Written only when a cap is set, and
// swept with the review run rows.
export const assistantJobSpend = pgTable('assistant_job_spend', {
	jobId: text('job_id').primaryKey(),
	userId: uuid('user_id')
		.references(() => users.id, { onDelete: 'cascade' })
		.notNull(),
	spentUsd: doublePrecision('spent_usd').notNull(),
	updatedAt: timestamp('updated_at', { withTimezone: true })
		.notNull()
		.defaultNow()
		.$onUpdate(() => sql`clock_timestamp()`)
});

export const ASSISTANT_DRAFT_STATUSES = [
	'pending',
	'running',
	'ready',
	'accepted',
	'discarded',
	'failed'
] as const;

// Who wrote a draft: the Assistant, or a connected app that staged it.
export const ASSISTANT_DRAFT_SOURCES = ['assistant', 'app'] as const;

// A scene the Assistant drafted from the writer's brief, staged until the writer keeps
// it (see scene-drafts.ts). The job moves status from pending to ready or failed; note
// says why it failed or that it stopped at the length limit. chapter_id and position
// place one of a chapter's drafts (sharing a job_id); a deleted chapter only clears
// chapter_id.
export const assistantDrafts = pgTable(
	'assistant_drafts',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		userId: uuid('user_id')
			.references(() => users.id, { onDelete: 'cascade' })
			.notNull(),
		storyId: uuid('story_id')
			.references(() => stories.id, { onDelete: 'cascade' })
			.notNull(),
		// Deleting a chapter keeps its scenes (they become unfiled), so it keeps
		// their drafts too: the draft then reads as one asked for its scene alone.
		chapterId: uuid('chapter_id').references(() => chapters.id, { onDelete: 'set null' }),
		sceneId: uuid('scene_id').references(() => scenes.id, { onDelete: 'cascade' }),
		position: integer('position'),
		brief: text('brief').notNull(),
		targetWords: integer('target_words').notNull(),
		pov: text('pov'),
		// Markdown, like any prose, so an accepted draft exports as written.
		textMd: text('text_md').notNull().default(''),
		status: text('status', { enum: ASSISTANT_DRAFT_STATUSES }).notNull().default('pending'),
		note: text('note'),
		// What the writer said about the whole chapter, on each draft of a
		// chapter run, so trying one scene again can start from it.
		chapterBrief: text('chapter_brief'),
		// The pg-boss job writing it, for the status poll and Stop. An imported
		// draft has none whoever wrote it, so this does not say who did: source
		// does.
		jobId: text('job_id'),
		source: text('source', { enum: ASSISTANT_DRAFT_SOURCES }).notNull().default('assistant'),
		// The app that staged a draft with source 'app': its name and host as
		// they were then, so the activity log can name it. Null for the
		// Assistant's drafts and for app drafts from before the columns.
		clientName: text('client_name'),
		clientHost: text('client_host'),
		// The panel copy that saved the writer's edits last, and its save's
		// number (see save-order).
		saveSource: text('save_source'),
		saveSeq: integer('save_seq'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true })
			.notNull()
			.defaultNow()
			.$onUpdate(() => sql`clock_timestamp()`)
	},
	(table) => [
		index('assistant_drafts_story_idx').on(table.storyId, table.userId),
		// For the status poll, which counts a job's drafts, and the chapter's list.
		index('assistant_drafts_job_idx').on(table.jobId),
		index('assistant_drafts_chapter_idx').on(table.chapterId),
		// One undecided draft per scene for a writer: a second request waits
		// until the first is kept or discarded.
		uniqueIndex('assistant_drafts_open_scene_idx')
			.on(table.userId, table.sceneId)
			.where(sql`${table.status} in ('pending', 'running', 'ready')`)
	]
);

// What rides beside a chat turn's text; mirrors the panel's card data. A
// confirmed split proposal records what it created, so the card stays
// decided across reloads and the revert knows which scenes to merge back.
export type AssistantChatMeta = {
	reference?: { sceneId: string; text: string };
	// What the writer attached to a user turn; see #lib/assistant-chat.
	attachments?: ChatAttachment[];
	proposals?: {
		sceneId: string;
		sceneTitle: string | null;
		before: string;
		rationale: string;
		confirmed?: { splitSceneId: string; newSceneId: string };
	}[];
	// Entries the turn suggested for the universe, and where they wait.
	suggested?: { count: number; href: string };
	// The reply was cut short by the tool-call limit or the context window.
	stopped?: 'context' | 'budget';
};

// In-app notifications behind the topbar bell. payload carries the display
// text and link target; in_app and email_wanted are stamped from the user's
// preference matrix at creation, and emailed_at when a digest sends it.
export const notifications = pgTable(
	'notifications',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		userId: uuid('user_id')
			.references(() => users.id)
			.notNull(),
		kind: text('kind', { enum: NOTIFICATION_KINDS }).notNull(),
		payload: jsonb('payload').$type<NotificationPayload>().notNull(),
		// Shown in the bell at all; false means the row only exists to feed
		// the email digest.
		inApp: boolean('in_app').notNull().default(true),
		readAt: timestamp('read_at', { withTimezone: true }),
		emailWanted: boolean('email_wanted').notNull().default(false),
		emailedAt: timestamp('emailed_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [index('notifications_user_idx').on(table.userId, table.createdAt.desc())]
);

// Registered passkeys (WebAuthn credentials), any number per account. The
// public key verifies sign-in assertions; sign_count backs clone detection.
// Sign-in is usernameless: the browser presents a discoverable credential and
// the row's user_id says whose it is.
export const webauthnCredentials = pgTable(
	'webauthn_credentials',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		userId: uuid('user_id')
			.references(() => users.id)
			.notNull(),
		// base64url of the raw credential id, as the authenticator reports it.
		credentialId: text('credential_id').unique().notNull(),
		publicKey: text('public_key').notNull(),
		signCount: bigint('sign_count', { mode: 'number' }).notNull().default(0),
		transports: text('transports').array(),
		// User label, e.g. 'phone' or 'security key'.
		name: text('name'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		lastUsedAt: timestamp('last_used_at', { withTimezone: true })
	},
	(table) => [index('webauthn_credentials_user_idx').on(table.userId)]
);

// An account at an outside OpenID Connect provider that may sign in to this
// one (see #lib/server/oidc). Keyed on the provider's issuer and its subject
// id, never on email: the email is only what the provider reported when the
// identity was connected, kept so the account page can name it. No tokens are
// stored.
export const userIdentities = pgTable(
	'user_identities',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		userId: uuid('user_id')
			.references(() => users.id, { onDelete: 'cascade' })
			.notNull(),
		issuer: text('issuer').notNull(),
		subject: text('subject').notNull(),
		email: text('email'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		lastUsedAt: timestamp('last_used_at', { withTimezone: true })
	},
	(table) => [
		uniqueIndex('user_identities_issuer_subject_idx').on(table.issuer, table.subject),
		// One identity per provider per account.
		uniqueIndex('user_identities_user_issuer_idx').on(table.userId, table.issuer)
	]
);

// ============ External access (OAuth for the MCP endpoint) ============
// See #lib/server/mcp. Every secret here (codes, tokens) is stored as a hash.

// An app that may ask a writer for access. 'dcr' rows come from dynamic client
// registration and carry a generated client_id; 'cimd' rows cache a client ID
// metadata document, and their client_id is the document's URL. All clients are
// public (no secret): PKCE is what binds a code to the app that asked for it.
// A 'personal' row stands for one personal access token: it carries the name
// the writer gave the token, so notes left with it are attributed and scoped
// the way an app's are. It has no redirect URIs and the OAuth routes never
// resolve it.
export const oauthClients = pgTable('oauth_clients', {
	id: uuid('id').primaryKey().defaultRandom(),
	clientId: text('client_id').notNull().unique(),
	kind: text('kind', { enum: ['dcr', 'cimd', 'personal'] }).notNull(),
	// What the app calls itself. Self-asserted, so it is always shown with host.
	clientName: text('client_name').notNull(),
	// The part of the client we can vouch for: the host of the client_id URL
	// for 'cimd', the host of the first redirect URI for 'dcr'.
	host: text('host').notNull(),
	redirectUris: text('redirect_uris').array().notNull(),
	createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	// When the metadata document was last fetched ('cimd' only).
	fetchedAt: timestamp('fetched_at', { withTimezone: true })
});

// A writer's standing permission for one client: the row the Account page
// lists and revokes. permissions holds 'read', 'suggest' and 'apply'; tokens
// carry none of their own, so changing or revoking the grant takes effect on
// the next request.
export const oauthGrants = pgTable(
	'oauth_grants',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		userId: uuid('user_id')
			.references(() => users.id, { onDelete: 'cascade' })
			.notNull(),
		clientId: uuid('client_id')
			.references(() => oauthClients.id, { onDelete: 'cascade' })
			.notNull(),
		permissions: text('permissions').array().notNull(),
		// For a self-registered client, the host of the redirect address the
		// last code went to: such a client may list this computer and one
		// remote host, and the grant is shown under the one that was used.
		// Null otherwise, and the client's own host stands.
		redirectHost: text('redirect_host'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
		revokedAt: timestamp('revoked_at', { withTimezone: true })
	},
	(table) => [
		// One live grant per writer and client; a revoked one stays as a record.
		uniqueIndex('oauth_grants_live_idx')
			.on(table.userId, table.clientId)
			.where(sql`${table.revokedAt} is null`),
		index('oauth_grants_client_idx').on(table.clientId)
	]
);

// A one-time authorization code, alive for about a minute between the consent
// page and the client's token request.
export const oauthCodes = pgTable(
	'oauth_codes',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		codeHash: text('code_hash').notNull().unique(),
		userId: uuid('user_id')
			.references(() => users.id, { onDelete: 'cascade' })
			.notNull(),
		clientId: uuid('client_id')
			.references(() => oauthClients.id, { onDelete: 'cascade' })
			.notNull(),
		permissions: text('permissions').array().notNull(),
		redirectUri: text('redirect_uri').notNull(),
		codeChallenge: text('code_challenge').notNull(),
		expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
		usedAt: timestamp('used_at', { withTimezone: true }),
		// The token family the code was exchanged for, so a replayed code can
		// take back what the first use issued.
		familyId: uuid('family_id'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [index('oauth_codes_expires_idx').on(table.expiresAt)]
);

// Bearer credentials for the MCP endpoint. Each resolves to exactly one user.
// An OAuth grant issues 'access' and 'refresh' rows; a refresh token is spent
// when it is exchanged (used_at) and replaced, and every token descended from
// one code shares a family_id, so presenting a spent refresh token revokes the
// whole family.
export const apiTokens = pgTable(
	'api_tokens',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		userId: uuid('user_id')
			.references(() => users.id, { onDelete: 'cascade' })
			.notNull(),
		grantId: uuid('grant_id').references(() => oauthGrants.id, { onDelete: 'cascade' }),
		// 'personal' is a personal access token: long-lived, no refresh token.
		kind: text('kind', { enum: ['access', 'refresh', 'personal'] }).notNull(),
		tokenHash: text('token_hash').notNull().unique(),
		familyId: uuid('family_id').notNull(),
		expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
		usedAt: timestamp('used_at', { withTimezone: true }),
		revokedAt: timestamp('revoked_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		index('api_tokens_user_idx').on(table.userId),
		index('api_tokens_grant_idx').on(table.grantId),
		index('api_tokens_family_idx').on(table.familyId),
		index('api_tokens_expires_idx').on(table.expiresAt)
	]
);

// A new entry the Assistant or a connected app thinks the universe is missing:
// a character, place or lore entry. Nothing is created until the writer
// accepts it in the universe's Suggestions; accepting creates the entry the
// way the app creates any other and records which one (entity_id). from_name
// is the app's label, copied when it was staged, so it reads the same after
// the client row is pruned; the Assistant's is resolved live and stores none.
export const entityProposals = pgTable(
	'entity_proposals',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		ownerId: uuid('owner_id')
			.references(() => users.id, { onDelete: 'cascade' })
			.notNull(),
		universeId: uuid('universe_id')
			.references(() => universes.id, { onDelete: 'cascade' })
			.notNull(),
		kind: text('kind', { enum: ['character', 'place', 'lore'] }).notNull(),
		name: text('name').notNull(),
		descriptionMd: text('description_md'),
		// Where in the text it was seen, in the suggester's words.
		seenIn: text('seen_in'),
		assistant: boolean('assistant').notNull().default(false),
		clientId: uuid('client_id').references(() => oauthClients.id, { onDelete: 'set null' }),
		fromName: text('from_name'),
		status: text('status', { enum: ['pending', 'accepted', 'dismissed'] })
			.notNull()
			.default('pending'),
		entityId: uuid('entity_id'),
		decidedAt: timestamp('decided_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		index('entity_proposals_universe_idx').on(table.universeId, table.status),
		// One waiting suggestion for a name in a universe, whoever sent it, even
		// when two arrive together.
		uniqueIndex('entity_proposals_pending_name_idx')
			.on(table.universeId, sql`lower(${table.name})`)
			.where(sql`${table.status} = 'pending'`),
		// Every client delete checks this foreign key.
		index('entity_proposals_client_idx').on(table.clientId)
	]
);

// A scene split a connected app proposed. An app has no chat to show a
// proposal card in, so the proposal is stored and the writer confirms or
// dismisses it in the universe's Suggestions. Confirming locates the passage
// again in the story as it then stands and runs the normal split.
export const sceneSplitProposals = pgTable(
	'scene_split_proposals',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		ownerId: uuid('owner_id')
			.references(() => users.id, { onDelete: 'cascade' })
			.notNull(),
		storyId: uuid('story_id')
			.references(() => stories.id, { onDelete: 'cascade' })
			.notNull(),
		sceneId: uuid('scene_id')
			.references(() => scenes.id, { onDelete: 'cascade' })
			.notNull(),
		// The exact words the new scene would open with.
		before: text('before').notNull(),
		rationale: text('rationale').notNull().default(''),
		clientId: uuid('client_id').references(() => oauthClients.id, { onDelete: 'set null' }),
		fromName: text('from_name'),
		status: text('status', { enum: ['pending', 'confirmed', 'dismissed'] })
			.notNull()
			.default('pending'),
		decidedAt: timestamp('decided_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		index('scene_split_proposals_story_idx').on(table.storyId, table.status),
		// One waiting proposal from an app for a split point of a scene, even
		// when two arrive together. The passage is hashed because it can be
		// longer than an index entry may be.
		uniqueIndex('scene_split_proposals_pending_idx')
			.on(table.sceneId, table.clientId, sql`md5(${table.before})`)
			.where(sql`${table.status} = 'pending'`),
		// Every scene delete and every client delete checks these foreign keys.
		index('scene_split_proposals_scene_idx').on(table.sceneId),
		index('scene_split_proposals_client_idx').on(table.clientId)
	]
);

// A new scene summary the Assistant or a connected app suggested, waiting in
// the universe's Suggestions for the writer to accept, edit or dismiss.
export const sceneSummaryProposals = pgTable(
	'scene_summary_proposals',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		ownerId: uuid('owner_id')
			.references(() => users.id, { onDelete: 'cascade' })
			.notNull(),
		sceneId: uuid('scene_id')
			.references(() => scenes.id, { onDelete: 'cascade' })
			.notNull(),
		summaryMd: text('summary_md').notNull(),
		// The scene's updated_at when it was suggested: the version of the text it
		// tells, and its summary_generated_at once accepted as it is.
		sceneUpdatedAt: timestamp('scene_updated_at', { withTimezone: true }).notNull(),
		// The app that suggested it; both null for the Assistant.
		clientId: uuid('client_id').references(() => oauthClients.id, { onDelete: 'set null' }),
		fromName: text('from_name'),
		status: text('status', { enum: ['pending', 'accepted', 'dismissed'] })
			.notNull()
			.default('pending'),
		decidedAt: timestamp('decided_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		index('scene_summary_proposals_owner_idx').on(table.ownerId, table.status),
		// Every scene delete and every client delete checks these foreign keys.
		index('scene_summary_proposals_scene_idx').on(table.sceneId),
		index('scene_summary_proposals_client_idx').on(table.clientId)
	]
);

// A universe the writer asked to index for search by meaning, with their own
// embeddings model. The index covers the writer's own stories in it. The first
// full index runs when the writer starts it; completedAt, model and server
// record the last one that finished, and while they match the writer's current
// embeddings model and server the worker keeps the index current as scenes
// change. A different model or server needs a full index again, which the
// writer starts; going back to the old one makes it current again.
export const embeddingIndexes = pgTable(
	'embedding_indexes',
	{
		userId: uuid('user_id')
			.references(() => users.id, { onDelete: 'cascade' })
			.notNull(),
		universeId: uuid('universe_id')
			.references(() => universes.id, { onDelete: 'cascade' })
			.notNull(),
		model: text('model'),
		// The server the model ran on (see embeddingsServer), since another
		// server may give other vectors under the same model name.
		server: text('server'),
		completedAt: timestamp('completed_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		primaryKey({ columns: [table.userId, table.universeId] }),
		// Every universe delete checks this foreign key.
		index('embedding_indexes_universe_idx').on(table.universeId)
	]
);

// The embedded passages of a scene (see llm/embeddings/chunks.ts). Derived
// data only: the scene's markdown stays the source, nothing here is exported,
// and the rows go with the scene. content is the passage as it was embedded;
// sceneUpdatedAt is the scene's updated_at when it was read, so a scene saved
// since is known to need indexing again. Searches are exact (no vector index):
// they always run inside one writer's universe or story, and vectors of
// different sizes cannot share one approximate index.
export const sceneChunks = pgTable(
	'scene_chunks',
	{
		sceneId: uuid('scene_id')
			.references(() => scenes.id, { onDelete: 'cascade' })
			.notNull(),
		chunkIndex: integer('chunk_index').notNull(),
		content: text('content').notNull(),
		// sha256 of content, hex.
		contentHash: text('content_hash').notNull(),
		// The model that made the vector, the server it ran on (see
		// embeddingsServer), and its size. Only vectors of the same model,
		// server and size can be compared.
		model: text('model').notNull(),
		server: text('server').notNull(),
		dimensions: integer('dimensions').notNull(),
		embedding: vector('embedding').notNull(),
		sceneUpdatedAt: timestamp('scene_updated_at', { withTimezone: true }).notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [primaryKey({ columns: [table.sceneId, table.chunkIndex] })]
);

// Rows deleted for good, so a device's offline copy drops them too (see
// sync-changes.ts). Written by the sync_deleted trigger on each table the copy
// holds. kind 'review' names a scene whose review notes lost a thread, comment
// or suggestion: its notes are sent again whole. No foreign key to the owner,
// so a delete takes no lock on the user's row; account deletion clears them.
export const syncDeletions = pgTable(
	'sync_deletions',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		ownerId: uuid('owner_id').notNull(),
		kind: text('kind').notNull(),
		rowId: uuid('row_id').notNull(),
		syncXid: syncXid()
			.notNull()
			.default(sql`pg_current_xact_id()`),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [index('sync_deletions_owner_idx').on(table.ownerId, table.syncXid)]
);

// A device's queued changes applied while it was offline, by the id the device
// gave each, so one sent again returns the answer it got the first time and is
// not applied twice (see sync-ops.ts). result is cleared after SYNC_KEEP_DAYS;
// the row stays, unless its story is deleted for good: no op on that story can
// apply again. No foreign key to the owner or the story, as above.
export const syncOps = pgTable(
	'sync_ops',
	{
		ownerId: uuid('owner_id').notNull(),
		opId: uuid('op_id').notNull(),
		// The story the op named, as the device sent it.
		storyId: uuid('story_id'),
		result: jsonb('result'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(table) => [
		primaryKey({ columns: [table.ownerId, table.opId] }),
		index('sync_ops_story_idx').on(table.storyId)
	]
);
