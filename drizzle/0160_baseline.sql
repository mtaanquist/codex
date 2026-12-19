-- The schema as migrations 0000 to 0160 (release 4.4.0) left it, from
-- pg_dump --schema-only, with the rows those migrations seeded. A database
-- already at 0160 skips this file (it carries 0160's journal time); one
-- migrated by a release older than 4.4.0 is refused by the migrator
-- (src/lib/server/db/migrate.ts). Never edit it: add a new migration.

CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA public;

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;

CREATE FUNCTION public.clear_asset_marks() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
	UPDATE "assets" SET "unreferenced_since" = NULL
	WHERE "unreferenced_since" IS NOT NULL
		AND "id" IN (
			SELECT lower(m[1])::uuid
			FROM regexp_matches(to_jsonb(NEW)::text, '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})', 'gi') AS m
		);
	RETURN NULL;
END
$$;

CREATE TABLE public.activity_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid NOT NULL,
    actor text NOT NULL,
    actor_name text,
    action text NOT NULL,
    item_kind text NOT NULL,
    item_id uuid NOT NULL,
    title text,
    previous_title text,
    destination text,
    context text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);

CREATE TABLE public.api_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    grant_id uuid,
    kind text NOT NULL,
    token_hash text NOT NULL,
    family_id uuid NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.app_settings (
    key text NOT NULL,
    value jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.assets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid NOT NULL,
    universe_id uuid,
    kind text NOT NULL,
    filename text NOT NULL,
    content_type text NOT NULL,
    byte_size bigint NOT NULL,
    storage_key text NOT NULL,
    width integer,
    height integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    unreferenced_since timestamp with time zone
);

CREATE TABLE public.assistant_chat_messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    story_id uuid,
    user_id uuid NOT NULL,
    role text NOT NULL,
    content text NOT NULL,
    meta jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    universe_id uuid,
    chat_id uuid NOT NULL,
    CONSTRAINT assistant_chat_messages_scope_ck CHECK (((story_id IS NULL) <> (universe_id IS NULL)))
);

CREATE TABLE public.assistant_chat_summaries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    story_id uuid,
    universe_id uuid,
    user_id uuid NOT NULL,
    summary text NOT NULL,
    covered_digest text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    chat_id uuid NOT NULL,
    CONSTRAINT assistant_chat_summaries_scope_ck CHECK (((story_id IS NULL) <> (universe_id IS NULL)))
);

CREATE TABLE public.assistant_chats (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    story_id uuid,
    universe_id uuid,
    user_id uuid NOT NULL,
    title text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    settings jsonb,
    CONSTRAINT assistant_chats_scope_ck CHECK (((story_id IS NULL) <> (universe_id IS NULL)))
);

CREATE TABLE public.assistant_drafts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    story_id uuid NOT NULL,
    chapter_id uuid,
    scene_id uuid,
    "position" integer,
    brief text NOT NULL,
    target_words integer NOT NULL,
    pov text,
    text_md text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    note text,
    job_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    chapter_brief text,
    save_source text,
    save_seq integer,
    source text DEFAULT 'assistant'::text NOT NULL,
    client_name text,
    client_host text
);

CREATE TABLE public.assistant_job_spend (
    job_id text NOT NULL,
    user_id uuid NOT NULL,
    spent_usd double precision NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.assistant_review_runs (
    job_id text NOT NULL,
    user_id uuid NOT NULL,
    state jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.assistant_usage (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    story_id uuid,
    role text NOT NULL,
    model text NOT NULL,
    prompt_tokens integer,
    completion_tokens integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    estimated boolean DEFAULT false NOT NULL,
    web_search_requests integer,
    cached_prompt_tokens integer,
    cache_write_tokens integer,
    cache_write_1h_tokens integer,
    provider text,
    price jsonb,
    profile_id uuid
);

CREATE TABLE public.auth_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    kind text NOT NULL,
    token_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    failed_attempts integer DEFAULT 0 NOT NULL
);

CREATE TABLE public.backup_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    trigger text NOT NULL,
    status text NOT NULL,
    object_key text,
    size_bytes bigint,
    error text,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    content_hash text
);

CREATE TABLE public.chapters (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    story_id uuid NOT NULL,
    "position" integer NOT NULL,
    title text,
    summary_md text,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    summary_generated_at timestamp with time zone,
    summary_input text,
    role text,
    CONSTRAINT chapters_role_check CHECK ((role = ANY (ARRAY['dedication'::text, 'foreword'::text, 'prologue'::text, 'epilogue'::text, 'afterword'::text, 'acknowledgements'::text, 'authors_note'::text])))
);

CREATE TABLE public.character_book_arcs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    character_id uuid NOT NULL,
    story_id uuid NOT NULL,
    arc_md text NOT NULL,
    written_at timestamp with time zone DEFAULT now() NOT NULL,
    input text NOT NULL,
    story_ids uuid[] NOT NULL
);

CREATE TABLE public.character_story_memberships (
    character_id uuid NOT NULL,
    story_id uuid NOT NULL,
    declared_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.character_story_notes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    character_id uuid NOT NULL,
    story_id uuid NOT NULL,
    notes_md text DEFAULT ''::text NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.characters (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    universe_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    name text NOT NULL,
    aliases text[] DEFAULT '{}'::text[] NOT NULL,
    summary_md text,
    body_md text DEFAULT ''::text NOT NULL,
    auto_detect_mentions boolean DEFAULT true NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    imported_from jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    category_id uuid,
    details jsonb DEFAULT '[]'::jsonb NOT NULL,
    badge_color text,
    badge_asset_id uuid,
    assistant_enriched_at timestamp with time zone,
    arc_summary_md text,
    arc_summary_at timestamp with time zone,
    assistant_enriched_input text,
    arc_summary_input text,
    arc_summary_stories uuid[],
    save_source text,
    save_seq integer
);

CREATE TABLE public.connection_profiles (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    type text NOT NULL,
    user_id uuid NOT NULL,
    name text NOT NULL,
    provider text NOT NULL,
    endpoint text DEFAULT ''::text NOT NULL,
    api_key_enc text,
    key_server text,
    models jsonb DEFAULT '{}'::jsonb NOT NULL,
    settings jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT connection_profiles_type_check CHECK ((type = ANY (ARRAY['assistant'::text, 'embeddings'::text, 'narration'::text])))
);

CREATE TABLE public.embedding_indexes (
    user_id uuid NOT NULL,
    universe_id uuid NOT NULL,
    model text,
    completed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    server text
);

CREATE TABLE public.entitlements (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    plan_id uuid NOT NULL,
    key text NOT NULL,
    value jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.entity_categories (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    universe_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    name text NOT NULL,
    color text,
    sort_order integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.entity_gallery_images (
    asset_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    universe_id uuid NOT NULL,
    entity_type text NOT NULL,
    entity_id uuid NOT NULL,
    "position" integer NOT NULL,
    caption text DEFAULT ''::text NOT NULL,
    description_md text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.entity_mentions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source_type text NOT NULL,
    source_id uuid NOT NULL,
    target_type text NOT NULL,
    target_id uuid NOT NULL,
    "position" integer NOT NULL,
    surrounding_text text NOT NULL
);

CREATE TABLE public.entity_proposals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid NOT NULL,
    universe_id uuid NOT NULL,
    kind text NOT NULL,
    name text NOT NULL,
    description_md text,
    seen_in text,
    assistant boolean DEFAULT false NOT NULL,
    client_id uuid,
    from_name text,
    status text DEFAULT 'pending'::text NOT NULL,
    entity_id uuid,
    decided_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.entity_relationships (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    universe_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    from_type text NOT NULL,
    from_id uuid NOT NULL,
    to_type text NOT NULL,
    to_id uuid NOT NULL,
    relation_type_id uuid NOT NULL,
    story_id uuid,
    notes_md text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.entity_suggestions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid NOT NULL,
    entity_kind text NOT NULL,
    entity_id uuid NOT NULL,
    field text NOT NULL,
    label text,
    value text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    decided_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.export_artifacts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    publication_id uuid NOT NULL,
    format text NOT NULL,
    storage_key text NOT NULL,
    filename text NOT NULL,
    content_type text NOT NULL,
    byte_size bigint NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.invite_codes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    code text NOT NULL,
    label text,
    created_by uuid,
    max_uses integer DEFAULT 1 NOT NULL,
    used_count integer DEFAULT 0 NOT NULL,
    expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.lore_entries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    universe_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    category_id uuid NOT NULL,
    title text NOT NULL,
    summary_md text,
    body_md text DEFAULT ''::text NOT NULL,
    keywords text[] DEFAULT '{}'::text[] NOT NULL,
    activation_mode text DEFAULT 'keyword'::text NOT NULL,
    auto_detect_mentions boolean DEFAULT true NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    details jsonb DEFAULT '[]'::jsonb NOT NULL,
    badge_color text,
    badge_asset_id uuid,
    assistant_enriched_at timestamp with time zone,
    assistant_enriched_input text,
    save_source text,
    save_seq integer
);

CREATE TABLE public.lore_story_notes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    lore_entry_id uuid NOT NULL,
    story_id uuid NOT NULL,
    notes_md text DEFAULT ''::text NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.marker_remaps (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    scene_id uuid NOT NULL,
    base_body text NOT NULL,
    markers jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.mention_pins (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    story_id uuid NOT NULL,
    name text NOT NULL,
    target_type text NOT NULL,
    target_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.notes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid NOT NULL,
    universe_id uuid,
    story_id uuid,
    chapter_id uuid,
    scene_id uuid,
    title text,
    body_md text DEFAULT ''::text NOT NULL,
    pinned boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    save_source text,
    save_seq integer
);

CREATE TABLE public.notifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    kind text NOT NULL,
    payload jsonb NOT NULL,
    in_app boolean DEFAULT true NOT NULL,
    read_at timestamp with time zone,
    email_wanted boolean DEFAULT false NOT NULL,
    emailed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.oauth_clients (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    client_id text NOT NULL,
    kind text NOT NULL,
    client_name text NOT NULL,
    host text NOT NULL,
    redirect_uris text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    fetched_at timestamp with time zone
);

CREATE TABLE public.oauth_codes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    code_hash text NOT NULL,
    user_id uuid NOT NULL,
    client_id uuid NOT NULL,
    permissions text[] NOT NULL,
    redirect_uri text NOT NULL,
    code_challenge text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    family_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.oauth_grants (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    client_id uuid NOT NULL,
    permissions text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    redirect_host text
);

CREATE TABLE public.pending_object_deletions (
    storage_key text NOT NULL,
    deleted_at timestamp with time zone DEFAULT now() NOT NULL,
    owner_id uuid
);

CREATE TABLE public.place_story_memberships (
    place_id uuid NOT NULL,
    story_id uuid NOT NULL,
    declared_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.place_story_notes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    place_id uuid NOT NULL,
    story_id uuid NOT NULL,
    notes_md text DEFAULT ''::text NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.places (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    universe_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    name text NOT NULL,
    summary_md text,
    body_md text DEFAULT ''::text NOT NULL,
    auto_detect_mentions boolean DEFAULT true NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    category_id uuid,
    details jsonb DEFAULT '[]'::jsonb NOT NULL,
    aliases text[] DEFAULT '{}'::text[] NOT NULL,
    badge_color text,
    badge_asset_id uuid,
    assistant_enriched_at timestamp with time zone,
    assistant_enriched_input text,
    save_source text,
    save_seq integer
);

CREATE TABLE public.plans (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    key text NOT NULL,
    name text NOT NULL,
    description text,
    is_default boolean DEFAULT false NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.publication_assets (
    publication_id uuid NOT NULL,
    asset_id uuid NOT NULL
);

CREATE TABLE public.publication_reports (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    publication_id uuid NOT NULL,
    reason text NOT NULL,
    comment text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone,
    resolved_by uuid,
    resolution text
);

CREATE TABLE public.publications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    story_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    handle text NOT NULL,
    title text NOT NULL,
    author text,
    description_md text,
    is_adult boolean DEFAULT false NOT NULL,
    content jsonb NOT NULL,
    version_label text,
    is_current boolean DEFAULT true NOT NULL,
    removed_at timestamp with time zone,
    published_at timestamp with time zone DEFAULT now() NOT NULL,
    downloads_public boolean DEFAULT false NOT NULL,
    artifact_errors jsonb DEFAULT '[]'::jsonb NOT NULL,
    source_draft_id uuid,
    removed_by uuid,
    removed_reason text,
    content_warnings text[] DEFAULT '{}'::text[] NOT NULL,
    hidden_by_account_deletion boolean DEFAULT false NOT NULL,
    content_warning_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    restored_at timestamp with time zone,
    restored_by uuid,
    taken_down_at timestamp with time zone
);

CREATE TABLE public.refused_edits (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid NOT NULL,
    entity_type text NOT NULL,
    entity_id uuid NOT NULL,
    body_md text NOT NULL,
    title text,
    fields jsonb,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    save_source text,
    save_seq integer
);

CREATE TABLE public.relation_types (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    universe_id uuid,
    key text NOT NULL,
    forward_label text NOT NULL,
    reverse_label text,
    bidirectional boolean DEFAULT false NOT NULL,
    from_type text NOT NULL,
    to_type text NOT NULL,
    category text,
    sort_order integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.review_comments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    thread_id uuid NOT NULL,
    author_user_id uuid,
    author_reviewer_id uuid,
    body_md text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    assistant boolean DEFAULT false NOT NULL,
    client_id uuid,
    client_name text,
    client_host text,
    answers_comment_id uuid
);

CREATE TABLE public.review_invitations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    story_id uuid NOT NULL,
    created_by uuid NOT NULL,
    token_hash text NOT NULL,
    email text,
    can_suggest boolean DEFAULT true NOT NULL,
    expires_at timestamp with time zone,
    revoked_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.review_suggestions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    story_id uuid NOT NULL,
    scene_id uuid NOT NULL,
    reviewer_id uuid,
    base_revision_id uuid NOT NULL,
    range_start integer NOT NULL,
    range_end integer NOT NULL,
    replacement text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    decided_by_user_id uuid,
    decided_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    author_user_id uuid,
    assistant boolean DEFAULT false NOT NULL,
    pattern_thread_id uuid,
    follows_suggestion_id uuid,
    reason text,
    client_id uuid,
    client_name text,
    client_host text,
    revised_at timestamp with time zone,
    withdrawn_at timestamp with time zone,
    revised_for_comment_id uuid,
    applied_revision_id uuid,
    applied_start integer,
    proposed_replacement text,
    staged_for_comment_id uuid
);

CREATE TABLE public.review_threads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    story_id uuid NOT NULL,
    scene_id uuid NOT NULL,
    anchor_start integer,
    anchor_end integer,
    base_revision_id uuid,
    resolved_at timestamp with time zone,
    resolved_by_user_id uuid,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    suggestion_id uuid
);

CREATE TABLE public.reviewers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    invitation_id uuid NOT NULL,
    user_id uuid,
    display_name text NOT NULL,
    email text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone,
    last_notified_at timestamp with time zone,
    email_opt_out_at timestamp with time zone
);

CREATE TABLE public.revisions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    entity_type text NOT NULL,
    entity_id uuid NOT NULL,
    body_md text NOT NULL,
    reason text,
    label text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    snapshot jsonb,
    word_count integer
);

CREATE TABLE public.scene_audio_chunks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    scene_id uuid NOT NULL,
    hash text NOT NULL,
    voice_key text NOT NULL,
    storage_key text NOT NULL,
    content_type text NOT NULL,
    byte_size integer NOT NULL,
    request_id text,
    characters integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.scene_chunks (
    scene_id uuid NOT NULL,
    chunk_index integer NOT NULL,
    content text NOT NULL,
    content_hash text NOT NULL,
    model text NOT NULL,
    dimensions integer NOT NULL,
    embedding public.vector NOT NULL,
    scene_updated_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    server text NOT NULL
);

CREATE TABLE public.scene_markers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    scene_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    kind text DEFAULT 'todo'::text NOT NULL,
    anchor_start integer,
    anchor_end integer,
    body_md text,
    resolved_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.scene_split_proposals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid NOT NULL,
    story_id uuid NOT NULL,
    scene_id uuid NOT NULL,
    before text NOT NULL,
    rationale text DEFAULT ''::text NOT NULL,
    client_id uuid,
    from_name text,
    status text DEFAULT 'pending'::text NOT NULL,
    decided_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.scenes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    story_id uuid NOT NULL,
    chapter_id uuid,
    position_in_chapter integer,
    global_position integer NOT NULL,
    title text,
    body_md text DEFAULT ''::text NOT NULL,
    pov_character_id uuid,
    location_id uuid,
    story_time text,
    characters_present uuid[],
    status text DEFAULT 'draft'::text NOT NULL,
    summary_md text,
    word_count integer DEFAULT 0 NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    mentions_indexed_at timestamp with time zone,
    deleted_at timestamp with time zone,
    summary_generated_at timestamp with time zone,
    touched_at timestamp with time zone DEFAULT clock_timestamp(),
    save_source text,
    save_seq integer
);

CREATE TABLE public.series (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    universe_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    title text NOT NULL,
    description_md text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    user_agent text,
    ip inet,
    token_hash text NOT NULL,
    provider_issuer text
);

CREATE TABLE public.slug_history (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid NOT NULL,
    kind text NOT NULL,
    slug text NOT NULL,
    story_id uuid,
    universe_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT slug_history_kind_check CHECK ((kind = ANY (ARRAY['story'::text, 'universe'::text])))
);

CREATE TABLE public.speech_usage (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    scene_id uuid,
    provider text NOT NULL,
    model text NOT NULL,
    voice_id text NOT NULL,
    characters integer NOT NULL,
    estimated boolean DEFAULT true NOT NULL,
    price_per_1k_chars_usd double precision,
    cost_usd double precision,
    request_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    profile_id uuid
);

CREATE TABLE public.stories (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    universe_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    title text NOT NULL,
    author text,
    brief text,
    description_md text,
    position_in_series integer,
    visibility text DEFAULT 'private'::text NOT NULL,
    is_adult boolean DEFAULT false NOT NULL,
    cover_asset_id uuid,
    llm_config jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    preferences jsonb DEFAULT '{}'::jsonb NOT NULL,
    page_setup jsonb DEFAULT '{}'::jsonb NOT NULL,
    slug text DEFAULT substr(md5((random())::text), 1, 12) NOT NULL,
    target_words integer,
    deadline date,
    style_notes text,
    deleted_at timestamp with time zone,
    cover_color text,
    listed_in_browse boolean DEFAULT false NOT NULL,
    browse_blocked_at timestamp with time zone,
    browse_blocked_reason text,
    browse_blocked_by uuid,
    language text,
    assistant_preferences jsonb DEFAULT '{}'::jsonb NOT NULL,
    assistant_notes text,
    browse_allowed_at timestamp with time zone,
    browse_allowed_by uuid,
    last_scene_id uuid,
    last_scene_offset integer,
    voice_config jsonb DEFAULT '{}'::jsonb NOT NULL,
    series_id uuid,
    style_sheet text,
    CONSTRAINT stories_series_position_check CHECK (((series_id IS NULL) OR (position_in_series IS NOT NULL)))
);

CREATE TABLE public.story_drafts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    story_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    label text NOT NULL,
    note_md text,
    content jsonb NOT NULL,
    word_count integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.story_tags (
    story_id uuid NOT NULL,
    tag_id uuid NOT NULL
);

CREATE TABLE public.tags (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    merged_into_id uuid,
    removed_at timestamp with time zone,
    removed_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.totp_recovery_codes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    code_hash text NOT NULL,
    used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.universes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid NOT NULL,
    name text NOT NULL,
    description_md text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    slug text DEFAULT substr(md5((random())::text), 1, 12) NOT NULL,
    deleted_at timestamp with time zone,
    standalone boolean DEFAULT false NOT NULL,
    established_setting boolean DEFAULT false NOT NULL,
    mentions_changed_at timestamp with time zone,
    llm_config jsonb DEFAULT '{}'::jsonb NOT NULL,
    fandom_id uuid,
    language text,
    assistant_preferences jsonb DEFAULT '{}'::jsonb NOT NULL,
    assistant_notes text,
    voice_config jsonb DEFAULT '{}'::jsonb NOT NULL,
    style_sheet text
);

CREATE TABLE public.user_exports (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid NOT NULL,
    scope text NOT NULL,
    target_id uuid,
    format text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    storage_key text,
    filename text,
    content_type text,
    byte_size bigint,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone
);

CREATE TABLE public.user_identities (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    issuer text NOT NULL,
    subject text NOT NULL,
    email text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone
);

CREATE TABLE public.user_totp (
    user_id uuid NOT NULL,
    secret text NOT NULL,
    confirmed_at timestamp with time zone,
    last_used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_step bigint,
    challenge text,
    challenge_failures integer DEFAULT 0 NOT NULL,
    failed_codes integer DEFAULT 0 NOT NULL,
    locked_until timestamp with time zone,
    failed_window_started_at timestamp with time zone,
    failed_window_warned boolean DEFAULT false NOT NULL
);

CREATE TABLE public.users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email text NOT NULL,
    display_name text NOT NULL,
    handle public.citext,
    bio_md text,
    profile_public boolean DEFAULT false NOT NULL,
    public_archive_enabled boolean DEFAULT false NOT NULL,
    password_hash text,
    role text NOT NULL,
    llm_config jsonb DEFAULT '{}'::jsonb NOT NULL,
    preferences jsonb DEFAULT '{}'::jsonb NOT NULL,
    plan_id uuid,
    storage_used_bytes bigint DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    email_verified_at timestamp with time zone,
    approved_at timestamp with time zone,
    last_login_at timestamp with time zone,
    suspended_at timestamp with time zone,
    deletion_scheduled_at timestamp with time zone,
    pending_email text,
    pen_name text,
    links jsonb DEFAULT '[]'::jsonb NOT NULL,
    commissions_open boolean DEFAULT false NOT NULL,
    commissions_md text,
    avatar_asset_id uuid,
    page_setup jsonb DEFAULT '{}'::jsonb NOT NULL,
    invite_allowance integer DEFAULT 0 NOT NULL,
    signup_note text,
    mcp_enabled boolean DEFAULT false NOT NULL,
    hidden_from_browse boolean DEFAULT false NOT NULL,
    native_language text,
    voice_config jsonb DEFAULT '{}'::jsonb NOT NULL,
    assistant_profile_id uuid,
    assistant_profile_type text DEFAULT 'assistant'::text NOT NULL,
    embeddings_profile_id uuid,
    embeddings_profile_type text DEFAULT 'embeddings'::text NOT NULL,
    narration_profile_id uuid,
    narration_profile_type text DEFAULT 'narration'::text NOT NULL,
    CONSTRAINT users_assistant_profile_type_check CHECK ((assistant_profile_type = 'assistant'::text)),
    CONSTRAINT users_embeddings_profile_type_check CHECK ((embeddings_profile_type = 'embeddings'::text)),
    CONSTRAINT users_narration_profile_type_check CHECK ((narration_profile_type = 'narration'::text))
);

CREATE TABLE public.webauthn_credentials (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    credential_id text NOT NULL,
    public_key text NOT NULL,
    sign_count bigint DEFAULT 0 NOT NULL,
    transports text[],
    name text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone
);

ALTER TABLE ONLY public.activity_events
    ADD CONSTRAINT activity_events_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.api_tokens
    ADD CONSTRAINT api_tokens_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.api_tokens
    ADD CONSTRAINT api_tokens_token_hash_unique UNIQUE (token_hash);

ALTER TABLE ONLY public.app_settings
    ADD CONSTRAINT app_settings_pkey PRIMARY KEY (key);

ALTER TABLE ONLY public.assets
    ADD CONSTRAINT assets_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.assistant_chat_messages
    ADD CONSTRAINT assistant_chat_messages_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.assistant_chat_summaries
    ADD CONSTRAINT assistant_chat_summaries_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.assistant_chats
    ADD CONSTRAINT assistant_chats_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.assistant_drafts
    ADD CONSTRAINT assistant_drafts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.assistant_job_spend
    ADD CONSTRAINT assistant_job_spend_pkey PRIMARY KEY (job_id);

ALTER TABLE ONLY public.assistant_review_runs
    ADD CONSTRAINT assistant_review_runs_pkey PRIMARY KEY (job_id);

ALTER TABLE ONLY public.assistant_usage
    ADD CONSTRAINT assistant_usage_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.auth_tokens
    ADD CONSTRAINT auth_tokens_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.backup_runs
    ADD CONSTRAINT backup_runs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.chapters
    ADD CONSTRAINT chapters_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.character_book_arcs
    ADD CONSTRAINT character_book_arcs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.character_book_arcs
    ADD CONSTRAINT character_book_arcs_unique UNIQUE (character_id, story_id);

ALTER TABLE ONLY public.character_story_memberships
    ADD CONSTRAINT character_story_memberships_character_id_story_id_pk PRIMARY KEY (character_id, story_id);

ALTER TABLE ONLY public.character_story_notes
    ADD CONSTRAINT character_story_notes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.character_story_notes
    ADD CONSTRAINT character_story_notes_unique UNIQUE (character_id, story_id);

ALTER TABLE ONLY public.characters
    ADD CONSTRAINT characters_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.connection_profiles
    ADD CONSTRAINT connection_profiles_id_type UNIQUE (id, type);

ALTER TABLE ONLY public.connection_profiles
    ADD CONSTRAINT connection_profiles_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.connection_profiles
    ADD CONSTRAINT connection_profiles_user_type_name UNIQUE (user_id, type, name);

ALTER TABLE ONLY public.embedding_indexes
    ADD CONSTRAINT embedding_indexes_user_id_universe_id_pk PRIMARY KEY (user_id, universe_id);

ALTER TABLE ONLY public.entitlements
    ADD CONSTRAINT entitlements_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.entitlements
    ADD CONSTRAINT entitlements_plan_key UNIQUE (plan_id, key);

ALTER TABLE ONLY public.entity_categories
    ADD CONSTRAINT entity_categories_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.entity_gallery_images
    ADD CONSTRAINT entity_gallery_images_pkey PRIMARY KEY (asset_id);

ALTER TABLE ONLY public.entity_mentions
    ADD CONSTRAINT entity_mentions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.entity_proposals
    ADD CONSTRAINT entity_proposals_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.entity_relationships
    ADD CONSTRAINT entity_relationships_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.entity_suggestions
    ADD CONSTRAINT entity_suggestions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.export_artifacts
    ADD CONSTRAINT export_artifacts_one_per_format UNIQUE (publication_id, format);

ALTER TABLE ONLY public.export_artifacts
    ADD CONSTRAINT export_artifacts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.invite_codes
    ADD CONSTRAINT invite_codes_code_unique UNIQUE (code);

ALTER TABLE ONLY public.invite_codes
    ADD CONSTRAINT invite_codes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.lore_entries
    ADD CONSTRAINT lore_entries_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.lore_story_notes
    ADD CONSTRAINT lore_story_notes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.lore_story_notes
    ADD CONSTRAINT lore_story_notes_unique UNIQUE (lore_entry_id, story_id);

ALTER TABLE ONLY public.marker_remaps
    ADD CONSTRAINT marker_remaps_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.mention_pins
    ADD CONSTRAINT mention_pins_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.mention_pins
    ADD CONSTRAINT mention_pins_story_name UNIQUE (story_id, name);

ALTER TABLE ONLY public.notes
    ADD CONSTRAINT notes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.notifications
    ADD CONSTRAINT notifications_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.oauth_clients
    ADD CONSTRAINT oauth_clients_client_id_unique UNIQUE (client_id);

ALTER TABLE ONLY public.oauth_clients
    ADD CONSTRAINT oauth_clients_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.oauth_codes
    ADD CONSTRAINT oauth_codes_code_hash_unique UNIQUE (code_hash);

ALTER TABLE ONLY public.oauth_codes
    ADD CONSTRAINT oauth_codes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.oauth_grants
    ADD CONSTRAINT oauth_grants_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.pending_object_deletions
    ADD CONSTRAINT pending_object_deletions_pkey PRIMARY KEY (storage_key);

ALTER TABLE ONLY public.place_story_memberships
    ADD CONSTRAINT place_story_memberships_place_id_story_id_pk PRIMARY KEY (place_id, story_id);

ALTER TABLE ONLY public.place_story_notes
    ADD CONSTRAINT place_story_notes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.place_story_notes
    ADD CONSTRAINT place_story_notes_unique UNIQUE (place_id, story_id);

ALTER TABLE ONLY public.places
    ADD CONSTRAINT places_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.plans
    ADD CONSTRAINT plans_key_unique UNIQUE (key);

ALTER TABLE ONLY public.plans
    ADD CONSTRAINT plans_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.publication_assets
    ADD CONSTRAINT publication_assets_publication_id_asset_id_pk PRIMARY KEY (publication_id, asset_id);

ALTER TABLE ONLY public.publication_reports
    ADD CONSTRAINT publication_reports_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.publications
    ADD CONSTRAINT publications_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.refused_edits
    ADD CONSTRAINT refused_edits_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.relation_types
    ADD CONSTRAINT relation_types_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.relation_types
    ADD CONSTRAINT relation_types_universe_key UNIQUE NULLS NOT DISTINCT (universe_id, key);

ALTER TABLE ONLY public.review_comments
    ADD CONSTRAINT review_comments_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.review_invitations
    ADD CONSTRAINT review_invitations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.review_invitations
    ADD CONSTRAINT review_invitations_token_hash_unique UNIQUE (token_hash);

ALTER TABLE ONLY public.review_suggestions
    ADD CONSTRAINT review_suggestions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.review_threads
    ADD CONSTRAINT review_threads_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.review_threads
    ADD CONSTRAINT review_threads_suggestion_id_unique UNIQUE (suggestion_id);

ALTER TABLE ONLY public.reviewers
    ADD CONSTRAINT reviewers_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.revisions
    ADD CONSTRAINT revisions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.scene_audio_chunks
    ADD CONSTRAINT scene_audio_chunks_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.scene_audio_chunks
    ADD CONSTRAINT scene_audio_chunks_storage_key_unique UNIQUE (storage_key);

ALTER TABLE ONLY public.scene_chunks
    ADD CONSTRAINT scene_chunks_scene_id_chunk_index_pk PRIMARY KEY (scene_id, chunk_index);

ALTER TABLE ONLY public.scene_markers
    ADD CONSTRAINT scene_markers_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.scene_split_proposals
    ADD CONSTRAINT scene_split_proposals_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.scenes
    ADD CONSTRAINT scenes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.series
    ADD CONSTRAINT series_id_universe_key UNIQUE (id, universe_id);

ALTER TABLE ONLY public.series
    ADD CONSTRAINT series_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_token_hash_unique UNIQUE (token_hash);

ALTER TABLE ONLY public.slug_history
    ADD CONSTRAINT slug_history_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.speech_usage
    ADD CONSTRAINT speech_usage_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.stories
    ADD CONSTRAINT stories_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.story_drafts
    ADD CONSTRAINT story_drafts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.story_tags
    ADD CONSTRAINT story_tags_story_id_tag_id_pk PRIMARY KEY (story_id, tag_id);

ALTER TABLE ONLY public.tags
    ADD CONSTRAINT tags_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.totp_recovery_codes
    ADD CONSTRAINT totp_recovery_codes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.universes
    ADD CONSTRAINT universes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.user_exports
    ADD CONSTRAINT user_exports_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.user_identities
    ADD CONSTRAINT user_identities_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.user_totp
    ADD CONSTRAINT user_totp_pkey PRIMARY KEY (user_id);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_email_unique UNIQUE (email);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_handle_unique UNIQUE (handle);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.webauthn_credentials
    ADD CONSTRAINT webauthn_credentials_credential_id_unique UNIQUE (credential_id);

ALTER TABLE ONLY public.webauthn_credentials
    ADD CONSTRAINT webauthn_credentials_pkey PRIMARY KEY (id);

CREATE INDEX activity_events_owner_idx ON public.activity_events USING btree (owner_id, created_at DESC NULLS LAST);

CREATE INDEX api_tokens_expires_idx ON public.api_tokens USING btree (expires_at);

CREATE INDEX api_tokens_family_idx ON public.api_tokens USING btree (family_id);

CREATE INDEX api_tokens_grant_idx ON public.api_tokens USING btree (grant_id);

CREATE INDEX api_tokens_user_idx ON public.api_tokens USING btree (user_id);

CREATE INDEX assets_owner_idx ON public.assets USING btree (owner_id);

CREATE INDEX assets_universe_idx ON public.assets USING btree (universe_id) WHERE (universe_id IS NOT NULL);

CREATE INDEX assistant_chat_messages_chat_idx ON public.assistant_chat_messages USING btree (chat_id, created_at);

CREATE INDEX assistant_chat_messages_conv_idx ON public.assistant_chat_messages USING btree (story_id, user_id, created_at);

CREATE INDEX assistant_chat_messages_universe_idx ON public.assistant_chat_messages USING btree (universe_id, user_id, created_at);

CREATE UNIQUE INDEX assistant_chat_summaries_chat_idx ON public.assistant_chat_summaries USING btree (chat_id);

CREATE INDEX assistant_chat_summaries_story_idx ON public.assistant_chat_summaries USING btree (story_id, user_id);

CREATE INDEX assistant_chat_summaries_universe_idx ON public.assistant_chat_summaries USING btree (universe_id, user_id);

CREATE INDEX assistant_chats_story_idx ON public.assistant_chats USING btree (story_id, user_id, updated_at);

CREATE INDEX assistant_chats_universe_idx ON public.assistant_chats USING btree (universe_id, user_id, updated_at);

CREATE INDEX assistant_drafts_chapter_idx ON public.assistant_drafts USING btree (chapter_id);

CREATE INDEX assistant_drafts_job_idx ON public.assistant_drafts USING btree (job_id);

CREATE UNIQUE INDEX assistant_drafts_open_scene_idx ON public.assistant_drafts USING btree (user_id, scene_id) WHERE (status = ANY (ARRAY['pending'::text, 'running'::text, 'ready'::text]));

CREATE INDEX assistant_drafts_story_idx ON public.assistant_drafts USING btree (story_id, user_id);

CREATE INDEX assistant_usage_profile_idx ON public.assistant_usage USING btree (profile_id);

CREATE INDEX assistant_usage_user_idx ON public.assistant_usage USING btree (user_id, created_at);

CREATE INDEX chapters_story_idx ON public.chapters USING btree (story_id);

CREATE INDEX character_book_arcs_story_idx ON public.character_book_arcs USING btree (story_id);

CREATE INDEX character_story_memberships_story_idx ON public.character_story_memberships USING btree (story_id);

CREATE INDEX characters_badge_asset_idx ON public.characters USING btree (badge_asset_id) WHERE (badge_asset_id IS NOT NULL);

CREATE INDEX characters_name_trgm_idx ON public.characters USING gin (name public.gin_trgm_ops);

CREATE INDEX characters_owner_idx ON public.characters USING btree (owner_id);

CREATE INDEX characters_universe_idx ON public.characters USING btree (universe_id);

CREATE INDEX embedding_indexes_universe_idx ON public.embedding_indexes USING btree (universe_id);

CREATE INDEX entity_gallery_images_entity_idx ON public.entity_gallery_images USING btree (entity_id, "position");

CREATE INDEX entity_gallery_images_universe_idx ON public.entity_gallery_images USING btree (universe_id);

CREATE INDEX entity_mentions_source_idx ON public.entity_mentions USING btree (source_type, source_id);

CREATE INDEX entity_mentions_target_idx ON public.entity_mentions USING btree (target_type, target_id, source_id, "position");

CREATE INDEX entity_proposals_client_idx ON public.entity_proposals USING btree (client_id);

CREATE UNIQUE INDEX entity_proposals_pending_name_idx ON public.entity_proposals USING btree (universe_id, lower(name)) WHERE (status = 'pending'::text);

CREATE INDEX entity_proposals_universe_idx ON public.entity_proposals USING btree (universe_id, status);

CREATE INDEX entity_relationships_from_idx ON public.entity_relationships USING btree (from_type, from_id);

CREATE INDEX entity_relationships_scope_idx ON public.entity_relationships USING btree (universe_id, story_id);

CREATE INDEX entity_relationships_to_idx ON public.entity_relationships USING btree (to_type, to_id);

CREATE UNIQUE INDEX entity_relationships_universe_unique ON public.entity_relationships USING btree (relation_type_id, from_id, to_id) WHERE (story_id IS NULL);

CREATE INDEX entity_suggestions_entity_idx ON public.entity_suggestions USING btree (entity_kind, entity_id, status);

CREATE INDEX lore_entries_badge_asset_idx ON public.lore_entries USING btree (badge_asset_id) WHERE (badge_asset_id IS NOT NULL);

CREATE INDEX lore_entries_owner_idx ON public.lore_entries USING btree (owner_id);

CREATE INDEX lore_entries_title_trgm_idx ON public.lore_entries USING gin (title public.gin_trgm_ops);

CREATE INDEX lore_entries_universe_idx ON public.lore_entries USING btree (universe_id);

CREATE INDEX marker_remaps_scene_idx ON public.marker_remaps USING btree (scene_id);

CREATE INDEX notes_owner_idx ON public.notes USING btree (owner_id);

CREATE INDEX notes_scene_idx ON public.notes USING btree (scene_id);

CREATE INDEX notes_story_idx ON public.notes USING btree (story_id);

CREATE INDEX notes_universe_idx ON public.notes USING btree (universe_id);

CREATE INDEX notifications_user_idx ON public.notifications USING btree (user_id, created_at DESC NULLS LAST);

CREATE INDEX oauth_codes_expires_idx ON public.oauth_codes USING btree (expires_at);

CREATE INDEX oauth_grants_client_idx ON public.oauth_grants USING btree (client_id);

CREATE UNIQUE INDEX oauth_grants_live_idx ON public.oauth_grants USING btree (user_id, client_id) WHERE (revoked_at IS NULL);

CREATE INDEX place_story_memberships_story_idx ON public.place_story_memberships USING btree (story_id);

CREATE INDEX places_badge_asset_idx ON public.places USING btree (badge_asset_id) WHERE (badge_asset_id IS NOT NULL);

CREATE INDEX places_name_trgm_idx ON public.places USING gin (name public.gin_trgm_ops);

CREATE INDEX places_owner_idx ON public.places USING btree (owner_id);

CREATE INDEX places_universe_idx ON public.places USING btree (universe_id);

CREATE UNIQUE INDEX plans_one_default_idx ON public.plans USING btree (is_default) WHERE is_default;

CREATE INDEX publication_assets_asset_idx ON public.publication_assets USING btree (asset_id);

CREATE INDEX publication_reports_open ON public.publication_reports USING btree (created_at) WHERE (resolved_at IS NULL);

CREATE INDEX publication_reports_publication ON public.publication_reports USING btree (publication_id);

CREATE INDEX publications_browse ON public.publications USING btree (published_at DESC, id DESC) WHERE (is_current AND (removed_at IS NULL));

CREATE UNIQUE INDEX publications_one_current_per_story ON public.publications USING btree (story_id) WHERE is_current;

CREATE INDEX refused_edits_created_idx ON public.refused_edits USING btree (created_at);

CREATE INDEX refused_edits_item_idx ON public.refused_edits USING btree (entity_type, entity_id, created_at DESC NULLS LAST);

CREATE INDEX refused_edits_owner_idx ON public.refused_edits USING btree (owner_id);

CREATE INDEX review_comments_client_idx ON public.review_comments USING btree (client_id);

CREATE INDEX review_comments_thread_idx ON public.review_comments USING btree (thread_id);

CREATE INDEX review_invitations_story_idx ON public.review_invitations USING btree (story_id);

CREATE INDEX review_suggestions_applied_revision_idx ON public.review_suggestions USING btree (applied_revision_id);

CREATE INDEX review_suggestions_base_revision_idx ON public.review_suggestions USING btree (base_revision_id);

CREATE UNIQUE INDEX review_suggestions_client_follow_up_idx ON public.review_suggestions USING btree (follows_suggestion_id, client_id) WHERE ((follows_suggestion_id IS NOT NULL) AND (client_id IS NOT NULL) AND (withdrawn_at IS NULL));

CREATE INDEX review_suggestions_client_idx ON public.review_suggestions USING btree (client_id);

CREATE INDEX review_suggestions_follows_idx ON public.review_suggestions USING btree (follows_suggestion_id);

CREATE INDEX review_suggestions_pattern_thread_idx ON public.review_suggestions USING btree (pattern_thread_id);

CREATE INDEX review_suggestions_scene_idx ON public.review_suggestions USING btree (scene_id);

CREATE INDEX review_suggestions_story_idx ON public.review_suggestions USING btree (story_id);

CREATE INDEX review_threads_base_revision_idx ON public.review_threads USING btree (base_revision_id);

CREATE INDEX review_threads_scene_idx ON public.review_threads USING btree (scene_id);

CREATE INDEX review_threads_story_idx ON public.review_threads USING btree (story_id);

CREATE INDEX reviewers_invitation_idx ON public.reviewers USING btree (invitation_id);

CREATE UNIQUE INDEX reviewers_invitation_user_unique ON public.reviewers USING btree (invitation_id, user_id) WHERE (user_id IS NOT NULL);

CREATE INDEX revisions_timeline_idx ON public.revisions USING btree (entity_type, entity_id, created_at DESC NULLS LAST);

CREATE UNIQUE INDEX scene_audio_chunks_scene_hash_idx ON public.scene_audio_chunks USING btree (scene_id, hash);

CREATE INDEX scene_audio_chunks_user_idx ON public.scene_audio_chunks USING btree (user_id, last_used_at);

CREATE INDEX scene_markers_scene_idx ON public.scene_markers USING btree (scene_id);

CREATE INDEX scene_split_proposals_client_idx ON public.scene_split_proposals USING btree (client_id);

CREATE UNIQUE INDEX scene_split_proposals_pending_idx ON public.scene_split_proposals USING btree (scene_id, client_id, md5(before)) WHERE (status = 'pending'::text);

CREATE INDEX scene_split_proposals_scene_idx ON public.scene_split_proposals USING btree (scene_id);

CREATE INDEX scene_split_proposals_story_idx ON public.scene_split_proposals USING btree (story_id, status);

CREATE INDEX scenes_body_trgm_idx ON public.scenes USING gin (body_md public.gin_trgm_ops);

CREATE INDEX scenes_chapter_idx ON public.scenes USING btree (chapter_id);

CREATE INDEX scenes_characters_present_gin ON public.scenes USING gin (characters_present);

CREATE INDEX scenes_mentions_stale_idx ON public.scenes USING btree (mentions_indexed_at NULLS FIRST) WHERE ((mentions_indexed_at IS NULL) OR (mentions_indexed_at < updated_at));

CREATE INDEX scenes_story_idx ON public.scenes USING btree (story_id);

CREATE INDEX series_owner_idx ON public.series USING btree (owner_id);

CREATE INDEX series_universe_idx ON public.series USING btree (universe_id);

CREATE INDEX sessions_user_idx ON public.sessions USING btree (user_id);

CREATE UNIQUE INDEX slug_history_owner_kind_slug_idx ON public.slug_history USING btree (owner_id, kind, slug);

CREATE INDEX slug_history_story_idx ON public.slug_history USING btree (story_id);

CREATE INDEX slug_history_universe_idx ON public.slug_history USING btree (universe_id);

CREATE INDEX speech_usage_profile_idx ON public.speech_usage USING btree (profile_id);

CREATE INDEX speech_usage_scene_idx ON public.speech_usage USING btree (scene_id);

CREATE INDEX speech_usage_user_idx ON public.speech_usage USING btree (user_id, created_at);

CREATE UNIQUE INDEX stories_owner_slug_idx ON public.stories USING btree (owner_id, slug) WHERE (deleted_at IS NULL);

CREATE INDEX stories_series_idx ON public.stories USING btree (series_id);

CREATE INDEX stories_universe_idx ON public.stories USING btree (universe_id);

CREATE INDEX story_drafts_story_idx ON public.story_drafts USING btree (story_id, created_at DESC NULLS LAST);

CREATE INDEX story_tags_tag ON public.story_tags USING btree (tag_id);

CREATE UNIQUE INDEX tags_kind_slug ON public.tags USING btree (kind, slug);

CREATE INDEX totp_recovery_codes_user_idx ON public.totp_recovery_codes USING btree (user_id);

CREATE INDEX universes_fandom_idx ON public.universes USING btree (fandom_id) WHERE (fandom_id IS NOT NULL);

CREATE UNIQUE INDEX universes_one_standalone_idx ON public.universes USING btree (owner_id) WHERE standalone;

CREATE UNIQUE INDEX universes_owner_slug_idx ON public.universes USING btree (owner_id, slug) WHERE (deleted_at IS NULL);

CREATE INDEX user_exports_owner_idx ON public.user_exports USING btree (owner_id, created_at DESC NULLS LAST);

CREATE UNIQUE INDEX user_identities_issuer_subject_idx ON public.user_identities USING btree (issuer, subject);

CREATE UNIQUE INDEX user_identities_user_issuer_idx ON public.user_identities USING btree (user_id, issuer);

CREATE INDEX webauthn_credentials_user_idx ON public.webauthn_credentials USING btree (user_id);

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.activity_events FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.api_tokens FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.app_settings FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.assistant_chat_messages FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.assistant_chat_summaries FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.assistant_chats FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.assistant_drafts FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.assistant_job_spend FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.assistant_review_runs FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.assistant_usage FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.auth_tokens FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.backup_runs FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.chapters FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.character_book_arcs FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.character_story_memberships FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.character_story_notes FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.characters FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.connection_profiles FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.embedding_indexes FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.entitlements FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.entity_categories FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.entity_gallery_images FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.entity_mentions FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.entity_proposals FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.entity_relationships FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.entity_suggestions FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.export_artifacts FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.invite_codes FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.lore_entries FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.lore_story_notes FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.marker_remaps FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.mention_pins FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.notes FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.notifications FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.oauth_clients FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.oauth_codes FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.oauth_grants FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.pending_object_deletions FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.place_story_memberships FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.place_story_notes FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.places FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.plans FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.publication_assets FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.publication_reports FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.publications FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.refused_edits FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.relation_types FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.review_comments FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.review_invitations FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.review_suggestions FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.review_threads FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.reviewers FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.revisions FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.scene_audio_chunks FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.scene_markers FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.scene_split_proposals FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.scenes FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.series FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.sessions FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.slug_history FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.speech_usage FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.stories FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.story_drafts FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.story_tags FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.tags FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.totp_recovery_codes FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.universes FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.user_exports FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.user_identities FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.user_totp FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.users FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

CREATE TRIGGER clear_asset_marks AFTER INSERT OR UPDATE ON public.webauthn_credentials FOR EACH ROW EXECUTE FUNCTION public.clear_asset_marks();

ALTER TABLE ONLY public.activity_events
    ADD CONSTRAINT activity_events_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.api_tokens
    ADD CONSTRAINT api_tokens_grant_id_oauth_grants_id_fk FOREIGN KEY (grant_id) REFERENCES public.oauth_grants(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.api_tokens
    ADD CONSTRAINT api_tokens_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.assets
    ADD CONSTRAINT assets_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.assets
    ADD CONSTRAINT assets_universe_id_universes_id_fk FOREIGN KEY (universe_id) REFERENCES public.universes(id);

ALTER TABLE ONLY public.assistant_chat_messages
    ADD CONSTRAINT assistant_chat_messages_chat_id_assistant_chats_id_fk FOREIGN KEY (chat_id) REFERENCES public.assistant_chats(id);

ALTER TABLE ONLY public.assistant_chat_messages
    ADD CONSTRAINT assistant_chat_messages_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id);

ALTER TABLE ONLY public.assistant_chat_messages
    ADD CONSTRAINT assistant_chat_messages_universe_id_universes_id_fk FOREIGN KEY (universe_id) REFERENCES public.universes(id);

ALTER TABLE ONLY public.assistant_chat_messages
    ADD CONSTRAINT assistant_chat_messages_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.assistant_chat_summaries
    ADD CONSTRAINT assistant_chat_summaries_chat_id_assistant_chats_id_fk FOREIGN KEY (chat_id) REFERENCES public.assistant_chats(id);

ALTER TABLE ONLY public.assistant_chat_summaries
    ADD CONSTRAINT assistant_chat_summaries_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id);

ALTER TABLE ONLY public.assistant_chat_summaries
    ADD CONSTRAINT assistant_chat_summaries_universe_id_universes_id_fk FOREIGN KEY (universe_id) REFERENCES public.universes(id);

ALTER TABLE ONLY public.assistant_chat_summaries
    ADD CONSTRAINT assistant_chat_summaries_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.assistant_chats
    ADD CONSTRAINT assistant_chats_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id);

ALTER TABLE ONLY public.assistant_chats
    ADD CONSTRAINT assistant_chats_universe_id_universes_id_fk FOREIGN KEY (universe_id) REFERENCES public.universes(id);

ALTER TABLE ONLY public.assistant_chats
    ADD CONSTRAINT assistant_chats_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.assistant_drafts
    ADD CONSTRAINT assistant_drafts_chapter_id_chapters_id_fk FOREIGN KEY (chapter_id) REFERENCES public.chapters(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.assistant_drafts
    ADD CONSTRAINT assistant_drafts_scene_id_scenes_id_fk FOREIGN KEY (scene_id) REFERENCES public.scenes(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.assistant_drafts
    ADD CONSTRAINT assistant_drafts_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.assistant_drafts
    ADD CONSTRAINT assistant_drafts_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.assistant_job_spend
    ADD CONSTRAINT assistant_job_spend_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.assistant_review_runs
    ADD CONSTRAINT assistant_review_runs_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.assistant_usage
    ADD CONSTRAINT assistant_usage_profile_id_connection_profiles_id_fk FOREIGN KEY (profile_id) REFERENCES public.connection_profiles(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.assistant_usage
    ADD CONSTRAINT assistant_usage_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.assistant_usage
    ADD CONSTRAINT assistant_usage_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.auth_tokens
    ADD CONSTRAINT auth_tokens_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.chapters
    ADD CONSTRAINT chapters_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id);

ALTER TABLE ONLY public.character_book_arcs
    ADD CONSTRAINT character_book_arcs_character_id_characters_id_fk FOREIGN KEY (character_id) REFERENCES public.characters(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.character_book_arcs
    ADD CONSTRAINT character_book_arcs_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.character_story_memberships
    ADD CONSTRAINT character_story_memberships_character_id_characters_id_fk FOREIGN KEY (character_id) REFERENCES public.characters(id);

ALTER TABLE ONLY public.character_story_memberships
    ADD CONSTRAINT character_story_memberships_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id);

ALTER TABLE ONLY public.character_story_notes
    ADD CONSTRAINT character_story_notes_character_id_characters_id_fk FOREIGN KEY (character_id) REFERENCES public.characters(id);

ALTER TABLE ONLY public.character_story_notes
    ADD CONSTRAINT character_story_notes_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id);

ALTER TABLE ONLY public.characters
    ADD CONSTRAINT characters_badge_asset_id_assets_id_fk FOREIGN KEY (badge_asset_id) REFERENCES public.assets(id);

ALTER TABLE ONLY public.characters
    ADD CONSTRAINT characters_category_id_entity_categories_id_fk FOREIGN KEY (category_id) REFERENCES public.entity_categories(id);

ALTER TABLE ONLY public.characters
    ADD CONSTRAINT characters_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.characters
    ADD CONSTRAINT characters_universe_id_universes_id_fk FOREIGN KEY (universe_id) REFERENCES public.universes(id);

ALTER TABLE ONLY public.connection_profiles
    ADD CONSTRAINT connection_profiles_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.embedding_indexes
    ADD CONSTRAINT embedding_indexes_universe_id_universes_id_fk FOREIGN KEY (universe_id) REFERENCES public.universes(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.embedding_indexes
    ADD CONSTRAINT embedding_indexes_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.entitlements
    ADD CONSTRAINT entitlements_plan_id_plans_id_fk FOREIGN KEY (plan_id) REFERENCES public.plans(id);

ALTER TABLE ONLY public.entity_categories
    ADD CONSTRAINT entity_categories_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.entity_categories
    ADD CONSTRAINT entity_categories_universe_id_universes_id_fk FOREIGN KEY (universe_id) REFERENCES public.universes(id);

ALTER TABLE ONLY public.entity_gallery_images
    ADD CONSTRAINT entity_gallery_images_asset_id_assets_id_fk FOREIGN KEY (asset_id) REFERENCES public.assets(id);

ALTER TABLE ONLY public.entity_gallery_images
    ADD CONSTRAINT entity_gallery_images_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.entity_gallery_images
    ADD CONSTRAINT entity_gallery_images_universe_id_universes_id_fk FOREIGN KEY (universe_id) REFERENCES public.universes(id);

ALTER TABLE ONLY public.entity_proposals
    ADD CONSTRAINT entity_proposals_client_id_oauth_clients_id_fk FOREIGN KEY (client_id) REFERENCES public.oauth_clients(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.entity_proposals
    ADD CONSTRAINT entity_proposals_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.entity_proposals
    ADD CONSTRAINT entity_proposals_universe_id_universes_id_fk FOREIGN KEY (universe_id) REFERENCES public.universes(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.entity_relationships
    ADD CONSTRAINT entity_relationships_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.entity_relationships
    ADD CONSTRAINT entity_relationships_relation_type_id_relation_types_id_fk FOREIGN KEY (relation_type_id) REFERENCES public.relation_types(id);

ALTER TABLE ONLY public.entity_relationships
    ADD CONSTRAINT entity_relationships_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id);

ALTER TABLE ONLY public.entity_relationships
    ADD CONSTRAINT entity_relationships_universe_id_universes_id_fk FOREIGN KEY (universe_id) REFERENCES public.universes(id);

ALTER TABLE ONLY public.entity_suggestions
    ADD CONSTRAINT entity_suggestions_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.export_artifacts
    ADD CONSTRAINT export_artifacts_publication_id_publications_id_fk FOREIGN KEY (publication_id) REFERENCES public.publications(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.invite_codes
    ADD CONSTRAINT invite_codes_created_by_users_id_fk FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.lore_entries
    ADD CONSTRAINT lore_entries_badge_asset_id_assets_id_fk FOREIGN KEY (badge_asset_id) REFERENCES public.assets(id);

ALTER TABLE ONLY public.lore_entries
    ADD CONSTRAINT lore_entries_category_id_entity_categories_id_fk FOREIGN KEY (category_id) REFERENCES public.entity_categories(id);

ALTER TABLE ONLY public.lore_entries
    ADD CONSTRAINT lore_entries_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.lore_entries
    ADD CONSTRAINT lore_entries_universe_id_universes_id_fk FOREIGN KEY (universe_id) REFERENCES public.universes(id);

ALTER TABLE ONLY public.lore_story_notes
    ADD CONSTRAINT lore_story_notes_lore_entry_id_lore_entries_id_fk FOREIGN KEY (lore_entry_id) REFERENCES public.lore_entries(id);

ALTER TABLE ONLY public.lore_story_notes
    ADD CONSTRAINT lore_story_notes_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id);

ALTER TABLE ONLY public.marker_remaps
    ADD CONSTRAINT marker_remaps_scene_id_scenes_id_fk FOREIGN KEY (scene_id) REFERENCES public.scenes(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.mention_pins
    ADD CONSTRAINT mention_pins_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.notes
    ADD CONSTRAINT notes_chapter_id_chapters_id_fk FOREIGN KEY (chapter_id) REFERENCES public.chapters(id);

ALTER TABLE ONLY public.notes
    ADD CONSTRAINT notes_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.notes
    ADD CONSTRAINT notes_scene_id_scenes_id_fk FOREIGN KEY (scene_id) REFERENCES public.scenes(id);

ALTER TABLE ONLY public.notes
    ADD CONSTRAINT notes_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id);

ALTER TABLE ONLY public.notes
    ADD CONSTRAINT notes_universe_id_universes_id_fk FOREIGN KEY (universe_id) REFERENCES public.universes(id);

ALTER TABLE ONLY public.notifications
    ADD CONSTRAINT notifications_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.oauth_codes
    ADD CONSTRAINT oauth_codes_client_id_oauth_clients_id_fk FOREIGN KEY (client_id) REFERENCES public.oauth_clients(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.oauth_codes
    ADD CONSTRAINT oauth_codes_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.oauth_grants
    ADD CONSTRAINT oauth_grants_client_id_oauth_clients_id_fk FOREIGN KEY (client_id) REFERENCES public.oauth_clients(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.oauth_grants
    ADD CONSTRAINT oauth_grants_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.place_story_memberships
    ADD CONSTRAINT place_story_memberships_place_id_places_id_fk FOREIGN KEY (place_id) REFERENCES public.places(id);

ALTER TABLE ONLY public.place_story_memberships
    ADD CONSTRAINT place_story_memberships_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id);

ALTER TABLE ONLY public.place_story_notes
    ADD CONSTRAINT place_story_notes_place_id_places_id_fk FOREIGN KEY (place_id) REFERENCES public.places(id);

ALTER TABLE ONLY public.place_story_notes
    ADD CONSTRAINT place_story_notes_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id);

ALTER TABLE ONLY public.places
    ADD CONSTRAINT places_badge_asset_id_assets_id_fk FOREIGN KEY (badge_asset_id) REFERENCES public.assets(id);

ALTER TABLE ONLY public.places
    ADD CONSTRAINT places_category_id_entity_categories_id_fk FOREIGN KEY (category_id) REFERENCES public.entity_categories(id);

ALTER TABLE ONLY public.places
    ADD CONSTRAINT places_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.places
    ADD CONSTRAINT places_universe_id_universes_id_fk FOREIGN KEY (universe_id) REFERENCES public.universes(id);

ALTER TABLE ONLY public.publication_assets
    ADD CONSTRAINT publication_assets_asset_id_assets_id_fk FOREIGN KEY (asset_id) REFERENCES public.assets(id);

ALTER TABLE ONLY public.publication_assets
    ADD CONSTRAINT publication_assets_publication_id_publications_id_fk FOREIGN KEY (publication_id) REFERENCES public.publications(id);

ALTER TABLE ONLY public.publication_reports
    ADD CONSTRAINT publication_reports_publication_id_publications_id_fk FOREIGN KEY (publication_id) REFERENCES public.publications(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.publication_reports
    ADD CONSTRAINT publication_reports_resolved_by_users_id_fk FOREIGN KEY (resolved_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.publications
    ADD CONSTRAINT publications_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.publications
    ADD CONSTRAINT publications_removed_by_users_id_fk FOREIGN KEY (removed_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.publications
    ADD CONSTRAINT publications_restored_by_users_id_fk FOREIGN KEY (restored_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.publications
    ADD CONSTRAINT publications_source_draft_id_story_drafts_id_fk FOREIGN KEY (source_draft_id) REFERENCES public.story_drafts(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.publications
    ADD CONSTRAINT publications_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id);

ALTER TABLE ONLY public.refused_edits
    ADD CONSTRAINT refused_edits_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.relation_types
    ADD CONSTRAINT relation_types_universe_id_universes_id_fk FOREIGN KEY (universe_id) REFERENCES public.universes(id);

ALTER TABLE ONLY public.review_comments
    ADD CONSTRAINT review_comments_author_reviewer_id_reviewers_id_fk FOREIGN KEY (author_reviewer_id) REFERENCES public.reviewers(id);

ALTER TABLE ONLY public.review_comments
    ADD CONSTRAINT review_comments_author_user_id_users_id_fk FOREIGN KEY (author_user_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.review_comments
    ADD CONSTRAINT review_comments_client_id_oauth_clients_id_fk FOREIGN KEY (client_id) REFERENCES public.oauth_clients(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.review_comments
    ADD CONSTRAINT review_comments_thread_id_review_threads_id_fk FOREIGN KEY (thread_id) REFERENCES public.review_threads(id);

ALTER TABLE ONLY public.review_invitations
    ADD CONSTRAINT review_invitations_created_by_users_id_fk FOREIGN KEY (created_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.review_invitations
    ADD CONSTRAINT review_invitations_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id);

ALTER TABLE ONLY public.review_suggestions
    ADD CONSTRAINT review_suggestions_applied_revision_id_revisions_id_fk FOREIGN KEY (applied_revision_id) REFERENCES public.revisions(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.review_suggestions
    ADD CONSTRAINT review_suggestions_author_user_id_users_id_fk FOREIGN KEY (author_user_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.review_suggestions
    ADD CONSTRAINT review_suggestions_base_revision_id_revisions_id_fk FOREIGN KEY (base_revision_id) REFERENCES public.revisions(id);

ALTER TABLE ONLY public.review_suggestions
    ADD CONSTRAINT review_suggestions_client_id_oauth_clients_id_fk FOREIGN KEY (client_id) REFERENCES public.oauth_clients(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.review_suggestions
    ADD CONSTRAINT review_suggestions_decided_by_user_id_users_id_fk FOREIGN KEY (decided_by_user_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.review_suggestions
    ADD CONSTRAINT review_suggestions_follows_suggestion_id_review_suggestions_id_ FOREIGN KEY (follows_suggestion_id) REFERENCES public.review_suggestions(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.review_suggestions
    ADD CONSTRAINT review_suggestions_pattern_thread_id_review_threads_id_fk FOREIGN KEY (pattern_thread_id) REFERENCES public.review_threads(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.review_suggestions
    ADD CONSTRAINT review_suggestions_reviewer_id_reviewers_id_fk FOREIGN KEY (reviewer_id) REFERENCES public.reviewers(id);

ALTER TABLE ONLY public.review_suggestions
    ADD CONSTRAINT review_suggestions_scene_id_scenes_id_fk FOREIGN KEY (scene_id) REFERENCES public.scenes(id);

ALTER TABLE ONLY public.review_suggestions
    ADD CONSTRAINT review_suggestions_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id);

ALTER TABLE ONLY public.review_threads
    ADD CONSTRAINT review_threads_base_revision_id_revisions_id_fk FOREIGN KEY (base_revision_id) REFERENCES public.revisions(id);

ALTER TABLE ONLY public.review_threads
    ADD CONSTRAINT review_threads_resolved_by_user_id_users_id_fk FOREIGN KEY (resolved_by_user_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.review_threads
    ADD CONSTRAINT review_threads_scene_id_scenes_id_fk FOREIGN KEY (scene_id) REFERENCES public.scenes(id);

ALTER TABLE ONLY public.review_threads
    ADD CONSTRAINT review_threads_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id);

ALTER TABLE ONLY public.review_threads
    ADD CONSTRAINT review_threads_suggestion_id_review_suggestions_id_fk FOREIGN KEY (suggestion_id) REFERENCES public.review_suggestions(id);

ALTER TABLE ONLY public.reviewers
    ADD CONSTRAINT reviewers_invitation_id_review_invitations_id_fk FOREIGN KEY (invitation_id) REFERENCES public.review_invitations(id);

ALTER TABLE ONLY public.reviewers
    ADD CONSTRAINT reviewers_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.scene_audio_chunks
    ADD CONSTRAINT scene_audio_chunks_scene_id_scenes_id_fk FOREIGN KEY (scene_id) REFERENCES public.scenes(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.scene_audio_chunks
    ADD CONSTRAINT scene_audio_chunks_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.scene_chunks
    ADD CONSTRAINT scene_chunks_scene_id_scenes_id_fk FOREIGN KEY (scene_id) REFERENCES public.scenes(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.scene_markers
    ADD CONSTRAINT scene_markers_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.scene_markers
    ADD CONSTRAINT scene_markers_scene_id_scenes_id_fk FOREIGN KEY (scene_id) REFERENCES public.scenes(id);

ALTER TABLE ONLY public.scene_split_proposals
    ADD CONSTRAINT scene_split_proposals_client_id_oauth_clients_id_fk FOREIGN KEY (client_id) REFERENCES public.oauth_clients(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.scene_split_proposals
    ADD CONSTRAINT scene_split_proposals_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.scene_split_proposals
    ADD CONSTRAINT scene_split_proposals_scene_id_scenes_id_fk FOREIGN KEY (scene_id) REFERENCES public.scenes(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.scene_split_proposals
    ADD CONSTRAINT scene_split_proposals_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.scenes
    ADD CONSTRAINT scenes_chapter_id_chapters_id_fk FOREIGN KEY (chapter_id) REFERENCES public.chapters(id);

ALTER TABLE ONLY public.scenes
    ADD CONSTRAINT scenes_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id);

ALTER TABLE ONLY public.series
    ADD CONSTRAINT series_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.series
    ADD CONSTRAINT series_universe_id_universes_id_fk FOREIGN KEY (universe_id) REFERENCES public.universes(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.slug_history
    ADD CONSTRAINT slug_history_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.slug_history
    ADD CONSTRAINT slug_history_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.slug_history
    ADD CONSTRAINT slug_history_universe_id_universes_id_fk FOREIGN KEY (universe_id) REFERENCES public.universes(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.speech_usage
    ADD CONSTRAINT speech_usage_profile_id_connection_profiles_id_fk FOREIGN KEY (profile_id) REFERENCES public.connection_profiles(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.speech_usage
    ADD CONSTRAINT speech_usage_scene_id_scenes_id_fk FOREIGN KEY (scene_id) REFERENCES public.scenes(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.speech_usage
    ADD CONSTRAINT speech_usage_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.stories
    ADD CONSTRAINT stories_browse_allowed_by_users_id_fk FOREIGN KEY (browse_allowed_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.stories
    ADD CONSTRAINT stories_browse_blocked_by_users_id_fk FOREIGN KEY (browse_blocked_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.stories
    ADD CONSTRAINT stories_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.stories
    ADD CONSTRAINT stories_series_universe_fk FOREIGN KEY (series_id, universe_id) REFERENCES public.series(id, universe_id);

ALTER TABLE ONLY public.stories
    ADD CONSTRAINT stories_universe_id_universes_id_fk FOREIGN KEY (universe_id) REFERENCES public.universes(id);

ALTER TABLE ONLY public.story_drafts
    ADD CONSTRAINT story_drafts_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.story_drafts
    ADD CONSTRAINT story_drafts_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id);

ALTER TABLE ONLY public.story_tags
    ADD CONSTRAINT story_tags_story_id_stories_id_fk FOREIGN KEY (story_id) REFERENCES public.stories(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.story_tags
    ADD CONSTRAINT story_tags_tag_id_tags_id_fk FOREIGN KEY (tag_id) REFERENCES public.tags(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.tags
    ADD CONSTRAINT tags_merged_into_id_tags_id_fk FOREIGN KEY (merged_into_id) REFERENCES public.tags(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.tags
    ADD CONSTRAINT tags_removed_by_users_id_fk FOREIGN KEY (removed_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.totp_recovery_codes
    ADD CONSTRAINT totp_recovery_codes_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.universes
    ADD CONSTRAINT universes_fandom_id_tags_id_fk FOREIGN KEY (fandom_id) REFERENCES public.tags(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.universes
    ADD CONSTRAINT universes_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.user_exports
    ADD CONSTRAINT user_exports_owner_id_users_id_fk FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.user_identities
    ADD CONSTRAINT user_identities_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.user_totp
    ADD CONSTRAINT user_totp_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_assistant_profile_fk FOREIGN KEY (assistant_profile_id, assistant_profile_type) REFERENCES public.connection_profiles(id, type) ON DELETE SET NULL (assistant_profile_id);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_embeddings_profile_fk FOREIGN KEY (embeddings_profile_id, embeddings_profile_type) REFERENCES public.connection_profiles(id, type) ON DELETE SET NULL (embeddings_profile_id);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_narration_profile_fk FOREIGN KEY (narration_profile_id, narration_profile_type) REFERENCES public.connection_profiles(id, type) ON DELETE SET NULL (narration_profile_id);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_plan_id_plans_id_fk FOREIGN KEY (plan_id) REFERENCES public.plans(id);

ALTER TABLE ONLY public.webauthn_credentials
    ADD CONSTRAINT webauthn_credentials_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id);

INSERT INTO "relation_types" ("universe_id", "key", "forward_label", "reverse_label", "bidirectional", "from_type", "to_type", "category", "sort_order") VALUES
(NULL, 'parent_of', 'parent of', 'child of', false, 'character', 'character', 'family', 0),
(NULL, 'sibling_of', 'sibling of', NULL, true, 'character', 'character', 'family', 1),
(NULL, 'spouse_of', 'spouse of', NULL, true, 'character', 'character', 'family', 2),
(NULL, 'friend_of', 'friend of', NULL, true, 'character', 'character', 'social', 3),
(NULL, 'rival_of', 'rival of', NULL, true, 'character', 'character', 'social', 4),
(NULL, 'enemy_of', 'enemy of', NULL, true, 'character', 'character', 'social', 5),
(NULL, 'ally_of', 'ally of', NULL, true, 'character', 'character', 'social', 6),
(NULL, 'mentor_of', 'mentor of', 'student of', false, 'character', 'character', 'social', 7),
(NULL, 'serves', 'serves', 'served by', false, 'character', 'character', 'social', 8),
(NULL, 'born_in', 'born in', 'birthplace of', false, 'character', 'place', 'geography', 9),
(NULL, 'raised_in', 'raised in', 'childhood home of', false, 'character', 'place', 'geography', 10),
(NULL, 'lives_in', 'lives in', 'home of', false, 'character', 'place', 'geography', 11),
(NULL, 'rules', 'rules', 'ruled by', false, 'character', 'place', 'geography', 12),
(NULL, 'exiled_from', 'exiled from', 'has exiled', false, 'character', 'place', 'geography', 13),
(NULL, 'part_of', 'part of', 'contains', false, 'place', 'place', 'geography', 14);

INSERT INTO "plans" ("key", "name", "is_default") VALUES ('default', 'Default', true);

INSERT INTO "tags" ("kind", "name", "slug") VALUES
	('genre', 'Fantasy', 'fantasy'),
	('genre', 'Science fiction', 'science-fiction'),
	('genre', 'Horror', 'horror'),
	('genre', 'Mystery', 'mystery'),
	('genre', 'Thriller', 'thriller'),
	('genre', 'Romance', 'romance'),
	('genre', 'Historical', 'historical'),
	('genre', 'Literary', 'literary'),
	('genre', 'Contemporary', 'contemporary'),
	('genre', 'Adventure', 'adventure'),
	('genre', 'Humour', 'humour'),
	('genre', 'Fan fiction', 'fan-fiction'),
	('genre', 'Poetry', 'poetry'),
	('genre', 'Campaign', 'campaign'),
	('warning', 'Graphic violence', 'graphic-violence'),
	('warning', 'Sexual content', 'sexual-content'),
	('warning', 'Death', 'death'),
	('warning', 'Self-harm', 'self-harm'),
	('warning', 'Abuse', 'abuse'),
	('warning', 'Substance use', 'substance-use'),
	('warning', 'Strong language', 'strong-language')
ON CONFLICT ("kind", "slug") DO NOTHING;
