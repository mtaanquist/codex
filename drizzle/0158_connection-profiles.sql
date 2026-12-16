CREATE TABLE "connection_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"type" text NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"endpoint" text DEFAULT '' NOT NULL,
	"api_key_enc" text,
	"key_server" text,
	"models" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connection_profiles_id_type" UNIQUE("id","type"),
	CONSTRAINT "connection_profiles_user_type_name" UNIQUE("user_id","type","name"),
	CONSTRAINT "connection_profiles_type_check" CHECK ("connection_profiles"."type" in ('assistant', 'embeddings', 'narration'))
);
--> statement-breakpoint
ALTER TABLE "assistant_usage" ADD COLUMN "profile_id" uuid;--> statement-breakpoint
ALTER TABLE "speech_usage" ADD COLUMN "profile_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "assistant_profile_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "assistant_profile_type" text DEFAULT 'assistant' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "embeddings_profile_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "embeddings_profile_type" text DEFAULT 'embeddings' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "narration_profile_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "narration_profile_type" text DEFAULT 'narration' NOT NULL;--> statement-breakpoint
ALTER TABLE "connection_profiles" ADD CONSTRAINT "connection_profiles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_usage" ADD CONSTRAINT "assistant_usage_profile_id_connection_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."connection_profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "speech_usage" ADD CONSTRAINT "speech_usage_profile_id_connection_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."connection_profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- Only the profile id is cleared when a profile goes; the type column is a
-- constant, so these three foreign keys are hand-written (drizzle cannot say it).
ALTER TABLE "users" ADD CONSTRAINT "users_assistant_profile_fk" FOREIGN KEY ("assistant_profile_id","assistant_profile_type") REFERENCES "public"."connection_profiles"("id","type") ON DELETE SET NULL ("assistant_profile_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_embeddings_profile_fk" FOREIGN KEY ("embeddings_profile_id","embeddings_profile_type") REFERENCES "public"."connection_profiles"("id","type") ON DELETE SET NULL ("embeddings_profile_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_narration_profile_fk" FOREIGN KEY ("narration_profile_id","narration_profile_type") REFERENCES "public"."connection_profiles"("id","type") ON DELETE SET NULL ("narration_profile_id") ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assistant_usage_profile_idx" ON "assistant_usage" USING btree ("profile_id");--> statement-breakpoint
CREATE INDEX "speech_usage_profile_idx" ON "speech_usage" USING btree ("profile_id");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_assistant_profile_type_check" CHECK ("users"."assistant_profile_type" = 'assistant');--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_embeddings_profile_type_check" CHECK ("users"."embeddings_profile_type" = 'embeddings');--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_narration_profile_type_check" CHECK ("users"."narration_profile_type" = 'narration');--> statement-breakpoint
CREATE TRIGGER "clear_asset_marks" AFTER INSERT OR UPDATE ON "connection_profiles" FOR EACH ROW EXECUTE FUNCTION "clear_asset_marks"();--> statement-breakpoint
-- One profile per connection a writer set up, named for its provider, with
-- its key (still encrypted), key server and what Codex knew of its models;
-- the use points at it. The picks made under it (role models and tuning, the
-- embeddings model, the voice) are kept by profile id beside the old keys.
-- The old keys stay where they are, unread, for one release. No merging.
-- A key_server left null belongs to the server stored with the profile.
WITH "made" AS (
	INSERT INTO "connection_profiles" ("type", "user_id", "name", "provider", "endpoint", "api_key_enc", "models", "settings")
	SELECT 'assistant', u."id",
		'Assistant - ' || CASE p."provider"
			WHEN 'anthropic' THEN 'Claude (Anthropic)'
			WHEN 'openai' THEN 'ChatGPT (OpenAI)'
			WHEN 'gemini' THEN 'Gemini (Google)'
			WHEN 'deepseek' THEN 'DeepSeek'
			WHEN 'openrouter' THEN 'OpenRouter'
			ELSE 'Custom endpoint' END,
		p."provider",
		coalesce(btrim(c->>'endpoint'), ''),
		nullif(c->>'apiKeyEnc', ''),
		coalesce((
			SELECT jsonb_object_agg(k, jsonb_strip_nulls(jsonb_build_object(
				'price', c->'modelPricing'->k,
				'priceManual', c->'modelPricingManual'->k,
				'context', c->'modelContext'->k,
				'contextManual', c->'modelContextManual'->k,
				'vision', c->'modelVision'->k)))
			FROM (
				SELECT DISTINCT k
				FROM unnest(ARRAY['modelPricing', 'modelPricingManual', 'modelContext', 'modelContextManual', 'modelVision']) f,
					jsonb_object_keys(CASE WHEN jsonb_typeof(c->f) = 'object' THEN c->f ELSE '{}' END) k
			) keys
		), '{}'),
		jsonb_strip_nulls(jsonb_build_object(
			'supportsStreaming', c->'supportsStreaming',
			'supportsTools', c->'supportsTools',
			'cacheTtl', c->'cacheTtl',
			'webSearch', c->'webSearch',
			'extraParams', c->'extraParams'))
	FROM "users" u
	CROSS JOIN LATERAL (SELECT u."llm_config" AS c) cfg
	CROSS JOIN LATERAL (SELECT CASE WHEN c->>'provider' IN ('anthropic', 'openai', 'gemini', 'deepseek', 'openrouter')
		THEN c->>'provider' ELSE 'custom' END AS "provider") p
	WHERE coalesce(btrim(c->>'endpoint'), '') <> '' OR coalesce(c->>'apiKeyEnc', '') <> ''
	RETURNING "id", "user_id"
)
UPDATE "users" u SET
	"assistant_profile_id" = m."id",
	"llm_config" = u."llm_config" || jsonb_build_object('byProfile',
		coalesce(u."llm_config"->'byProfile', '{}') || jsonb_build_object(m."id"::text,
			jsonb_strip_nulls(jsonb_build_object('models', u."llm_config"->'models', 'tuning', u."llm_config"->'tuning'))))
FROM "made" m WHERE u."id" = m."user_id";--> statement-breakpoint
WITH "made" AS (
	INSERT INTO "connection_profiles" ("type", "user_id", "name", "provider", "endpoint", "api_key_enc", "key_server", "models")
	SELECT 'embeddings', u."id",
		'Embeddings - ' || CASE p."provider" WHEN 'openai' THEN 'OpenAI' WHEN 'voyage' THEN 'Voyage AI' ELSE 'Custom endpoint' END,
		p."provider",
		coalesce(btrim(e->>'endpoint'), ''),
		nullif(e->>'apiKeyEnc', ''),
		nullif(e->>'keyServer', ''),
		CASE WHEN coalesce(btrim(e->>'model'), '') = '' THEN '{}'
			ELSE jsonb_build_object(btrim(e->>'model'), jsonb_strip_nulls(jsonb_build_object(
				-- With the base URL emptied, a price is kept only if it was typed for
				-- the next server; one for the last server set may not fit the next.
				'pricePerToken', CASE WHEN coalesce(e->>'lastServer', '') <> ''
					AND e->'priceForNextServer' IS DISTINCT FROM 'true'::jsonb THEN NULL
					ELSE e->'pricePerToken' END,
				'dimensions', e->'dimensions'))) END
	FROM "users" u
	CROSS JOIN LATERAL (SELECT u."llm_config"->'embeddings' AS e) cfg
	CROSS JOIN LATERAL (SELECT CASE WHEN e->>'provider' IN ('openai', 'voyage')
		THEN e->>'provider' ELSE 'custom' END AS "provider") p
	WHERE jsonb_typeof(e) = 'object'
		AND (coalesce(btrim(e->>'endpoint'), '') <> '' OR coalesce(e->>'apiKeyEnc', '') <> ''
			OR coalesce(e->>'lastServer', '') <> '')
	RETURNING "id", "user_id"
)
UPDATE "users" u SET
	"embeddings_profile_id" = m."id",
	"llm_config" = u."llm_config" || jsonb_build_object('byProfile',
		coalesce(u."llm_config"->'byProfile', '{}') || jsonb_build_object(m."id"::text,
			jsonb_strip_nulls(jsonb_build_object('model', nullif(btrim(u."llm_config"->'embeddings'->>'model'), '')))))
FROM "made" m WHERE u."id" = m."user_id";--> statement-breakpoint
WITH "made" AS (
	INSERT INTO "connection_profiles" ("type", "user_id", "name", "provider", "endpoint", "api_key_enc", "models")
	SELECT 'narration', u."id",
		'Voice - ' || CASE v->>'provider' WHEN 'elevenlabs' THEN 'ElevenLabs' ELSE 'OpenAI-compatible speech server' END,
		v->>'provider',
		coalesce(nullif(btrim(v->>'endpoint'), ''),
			CASE v->>'provider' WHEN 'elevenlabs' THEN 'https://api.elevenlabs.io' ELSE '' END),
		nullif(v->>'apiKeyEnc', ''),
		-- The price was the service's; it goes on the model it was read with.
		CASE WHEN jsonb_typeof(v->'pricePer1kCharsUsd') = 'number' THEN jsonb_build_object(
			coalesce(nullif(btrim(v->>'model'), ''),
				CASE v->>'provider' WHEN 'elevenlabs' THEN 'eleven_multilingual_v2' ELSE 'tts-1' END),
			jsonb_build_object('pricePer1kCharsUsd', v->'pricePer1kCharsUsd'))
			ELSE '{}' END
	FROM "users" u
	CROSS JOIN LATERAL (SELECT u."voice_config" AS v) cfg
	WHERE v->>'provider' IN ('elevenlabs', 'openai-compatible')
	RETURNING "id", "user_id"
)
UPDATE "users" u SET
	"narration_profile_id" = m."id",
	"voice_config" = u."voice_config" || jsonb_build_object('byProfile',
		coalesce(u."voice_config"->'byProfile', '{}') || jsonb_build_object(m."id"::text,
			jsonb_strip_nulls(jsonb_build_object(
				'voice', u."voice_config"->'voice',
				'model', nullif(btrim(u."voice_config"->>'model'), ''),
				'format', u."voice_config"->'format'))))
FROM "made" m WHERE u."id" = m."user_id";--> statement-breakpoint
-- The models picked on a writer's universes and stories, under the profile
-- they were picked for.
UPDATE "universes" x SET "llm_config" = x."llm_config" || jsonb_build_object('byProfile',
	coalesce(x."llm_config"->'byProfile', '{}') || jsonb_build_object(u."assistant_profile_id"::text,
		jsonb_build_object('models', x."llm_config"->'models')))
FROM "users" u
WHERE u."id" = x."owner_id" AND u."assistant_profile_id" IS NOT NULL AND x."llm_config" ? 'models';--> statement-breakpoint
UPDATE "stories" x SET "llm_config" = x."llm_config" || jsonb_build_object('byProfile',
	coalesce(x."llm_config"->'byProfile', '{}') || jsonb_build_object(u."assistant_profile_id"::text,
		jsonb_build_object('models', x."llm_config"->'models')))
FROM "users" u
WHERE u."id" = x."owner_id" AND u."assistant_profile_id" IS NOT NULL AND x."llm_config" ? 'models';
