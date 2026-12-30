import { WRITER_EMAIL } from './local-library.ts';

// What a library file holds (see library-file.ts): which rows of each table
// belong to a writer, and what is changed or emptied on the way out. Every
// table is in one of the two lists; library-file.test.ts fails for one that is
// not.

const OWNER = 'owner_id = :writer';
const USER = 'user_id = :writer';
const STORIES = 'select id from stories where owner_id = :writer';
const UNIVERSES = 'select id from universes where owner_id = :writer';
const SCENES = `select id from scenes where story_id in (${STORIES})`;
const THREADS = `select id from review_threads where story_id in (${STORIES})`;
const INVITATIONS = `select id from review_invitations where story_id in (${STORIES})`;
const IN_STORY = `story_id in (${STORIES})`;
// An Assistant chat hangs off a story or a universe.
const CHAT = `${USER} and (${IN_STORY} or universe_id in (${UNIVERSES}))`;
// Another account's id would point at nobody in the new library.
const ONLY_WRITER = (column: string) => `case when ${column} = :writer then ${column} end`;

export type LibraryTable = {
	name: string;
	/** The writer's rows. */
	where: string;
	/** Columns written as this SQL instead of as they are. */
	set?: Record<string, string>;
};

export const LIBRARY_TABLES: LibraryTable[] = [
	{
		name: 'users',
		where: 'id = :writer',
		set: {
			email: `'${WRITER_EMAIL}'`,
			pending_email: 'null',
			password_hash: 'null',
			// The public side of the account, and what an administrator decided.
			handle: 'null',
			profile_public: 'false',
			public_archive_enabled: 'false',
			invite_allowance: '0',
			role: `'user'`,
			plan_id: 'null',
			approved_at: 'coalesce(approved_at, now())',
			email_verified_at: 'coalesce(email_verified_at, now())',
			signup_note: 'null',
			suspended_at: 'null',
			deletion_scheduled_at: 'null',
			mcp_enabled: 'false',
			// Settings from before connection profiles kept their keys here.
			llm_config: `(llm_config - 'apiKeyEnc') #- '{embeddings,apiKeyEnc}'`,
			voice_config: `voice_config - 'apiKeyEnc'`
		}
	},
	// The keys are sealed with the server's own secret.
	{ name: 'connection_profiles', where: USER, set: { api_key_enc: 'null', key_server: 'null' } },
	{
		name: 'tags',
		// With the tags they were merged into, which readers see instead.
		where: `id in (with recursive used as (
				(select tag_id as id from story_tags where ${IN_STORY}
				union select fandom_id from universes where ${OWNER})
				union select merged.merged_into_id from tags merged join used on merged.id = used.id
			) select id from used)`,
		set: { removed_by: 'null' }
	},
	{ name: 'universes', where: OWNER },
	{ name: 'series', where: OWNER },
	{
		name: 'stories',
		where: OWNER,
		set: {
			// Published pages stay behind.
			visibility: `'private'`,
			browse_blocked_at: 'null',
			browse_blocked_reason: 'null',
			browse_blocked_by: 'null',
			browse_allowed_at: 'null',
			browse_allowed_by: 'null'
		}
	},
	{ name: 'story_tags', where: IN_STORY },
	{ name: 'slug_history', where: OWNER },
	{ name: 'chapters', where: IN_STORY },
	{ name: 'scenes', where: IN_STORY },
	{ name: 'scene_markers', where: OWNER },
	{ name: 'marker_remaps', where: `scene_id in (${SCENES})` },
	{ name: 'assets', where: OWNER, set: { storage_key: `'codex-assets/' || id` } },
	{ name: 'entity_categories', where: OWNER },
	{ name: 'characters', where: OWNER },
	{ name: 'places', where: OWNER },
	{ name: 'lore_entries', where: OWNER },
	{ name: 'character_story_notes', where: IN_STORY },
	{ name: 'character_book_arcs', where: IN_STORY },
	{ name: 'character_story_memberships', where: IN_STORY },
	{ name: 'place_story_notes', where: IN_STORY },
	{ name: 'place_story_memberships', where: IN_STORY },
	{ name: 'lore_story_notes', where: IN_STORY },
	{ name: 'entity_gallery_images', where: OWNER },
	{ name: 'entity_mentions', where: `source_type = 'scene' and source_id in (${SCENES})` },
	{ name: 'mention_pins', where: IN_STORY },
	// Those without a universe are built in, and every library has them.
	{ name: 'relation_types', where: `universe_id is null or universe_id in (${UNIVERSES})` },
	{ name: 'entity_relationships', where: OWNER },
	{ name: 'notes', where: OWNER },
	{ name: 'story_drafts', where: OWNER },
	{
		name: 'revisions',
		where: `entity_id in (${SCENES}
			union select id from chapters where ${IN_STORY}
			union select id from characters where ${OWNER}
			union select id from places where ${OWNER}
			union select id from lore_entries where ${OWNER}
			union select id from notes where ${OWNER})`
	},
	{ name: 'refused_edits', where: OWNER },
	{ name: 'activity_events', where: OWNER },
	{
		name: 'review_invitations',
		where: IN_STORY,
		// The links worked on the server only.
		set: {
			created_by: ':writer',
			token_hash: 'id::text',
			email: 'null',
			revoked_at: 'coalesce(revoked_at, now())'
		}
	},
	// Reviewers keep the name they gave, and nothing else about them.
	{
		name: 'reviewers',
		where: `invitation_id in (${INVITATIONS})`,
		set: { user_id: 'null', email: 'null' }
	},
	{
		name: 'review_threads',
		where: IN_STORY,
		set: { resolved_by_user_id: ONLY_WRITER('resolved_by_user_id') }
	},
	{
		name: 'review_comments',
		where: `thread_id in (${THREADS})`,
		set: { client_id: 'null', author_user_id: ONLY_WRITER('author_user_id') }
	},
	{
		name: 'review_suggestions',
		where: IN_STORY,
		set: {
			client_id: 'null',
			author_user_id: ONLY_WRITER('author_user_id'),
			decided_by_user_id: ONLY_WRITER('decided_by_user_id')
		}
	},
	{ name: 'entity_suggestions', where: OWNER, set: { client_id: 'null' } },
	{ name: 'entity_proposals', where: OWNER, set: { client_id: 'null' } },
	{ name: 'scene_split_proposals', where: OWNER, set: { client_id: 'null' } },
	{ name: 'scene_summary_proposals', where: OWNER, set: { client_id: 'null' } },
	{ name: 'assistant_drafts', where: `${USER} and ${IN_STORY}` },
	{ name: 'assistant_chats', where: CHAT },
	{ name: 'assistant_chat_messages', where: CHAT },
	{ name: 'assistant_chat_summaries', where: CHAT },
	{ name: 'assistant_usage', where: `${USER} and (story_id is null or ${IN_STORY})` },
	{ name: 'speech_usage', where: `${USER} and (scene_id is null or scene_id in (${SCENES}))` }
];

export const LEFT_OUT = [
	// How to sign in, and who else may.
	'sessions',
	'auth_tokens',
	'user_totp',
	'totp_recovery_codes',
	'webauthn_credentials',
	'user_identities',
	'oauth_clients',
	'oauth_grants',
	'oauth_codes',
	'api_tokens',
	'invite_codes',
	// Published pages, and files made for a download.
	'publications',
	'publication_assets',
	'publication_reports',
	'export_artifacts',
	'user_exports',
	// The server's own.
	'plans',
	'entitlements',
	'app_settings',
	'backup_runs',
	'pending_object_deletions',
	'notifications',
	// Between a server and the devices signed in to it.
	'sync_deletions',
	'sync_ops',
	// Work in progress, and what is made again when asked for: the index the
	// Assistant searches, and saved speech.
	'assistant_job_spend',
	'assistant_review_runs',
	'embedding_indexes',
	'scene_chunks',
	'scene_audio_chunks'
];
