-- The Assistant reads its picks per connection profile (#2415). Two picks
-- 0158 did not carry over: the tool profile, kept with the role models under
-- llm_config.byProfile, and the model picked for a single chat, which now
-- names the profile it was made under (assistant_chats.settings.profileId).
-- Both go to the profile the account points at, as 0158 did for the rest.
UPDATE "users" SET "llm_config" = "llm_config" || jsonb_build_object('byProfile',
	coalesce("llm_config"->'byProfile', '{}') || jsonb_build_object("assistant_profile_id"::text,
		coalesce("llm_config"->'byProfile'->("assistant_profile_id"::text), '{}')
			|| jsonb_build_object('toolProfile', "llm_config"->'toolProfile')))
WHERE "assistant_profile_id" IS NOT NULL AND "llm_config" ? 'toolProfile'
	AND coalesce(jsonb_typeof("llm_config"->'byProfile'), 'object') = 'object';--> statement-breakpoint
UPDATE "assistant_chats" c SET "settings" = c."settings" || jsonb_build_object('profileId', u."assistant_profile_id")
FROM "users" u
WHERE u."id" = c."user_id" AND u."assistant_profile_id" IS NOT NULL AND c."settings" ? 'model';
