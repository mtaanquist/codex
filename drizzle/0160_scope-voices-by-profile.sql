-- The voice picked on a universe or a story is kept per Narration profile
-- (voice_config.byProfile.<profile id>.voice), like the Assistant's model
-- picks, so switching back to a profile restores its pick. Each existing pick
-- is copied under the profile its owner reads with now, or under 'none' for
-- an owner on the device voice. A Device voice pick goes under 'none' too, so
-- it keeps the story free under any connection without its own pick (#2417).
-- The old voice key stays in place, unread, for one release; a pick already
-- kept for that profile is left as it is.
UPDATE "universes" x SET "voice_config" = x."voice_config" || jsonb_build_object('byProfile',
	coalesce(x."voice_config"->'byProfile', '{}') || jsonb_build_object(CASE WHEN x."voice_config"->'voice'->>'kind' = 'device' THEN 'none' ELSE coalesce(u."narration_profile_id"::text, 'none') END,
		jsonb_build_object('voice', x."voice_config"->'voice')))
FROM "users" u
WHERE u."id" = x."owner_id" AND x."voice_config" ? 'voice'
	AND NOT coalesce(x."voice_config"->'byProfile', '{}') ? CASE WHEN x."voice_config"->'voice'->>'kind' = 'device' THEN 'none' ELSE coalesce(u."narration_profile_id"::text, 'none') END;--> statement-breakpoint
UPDATE "stories" x SET "voice_config" = x."voice_config" || jsonb_build_object('byProfile',
	coalesce(x."voice_config"->'byProfile', '{}') || jsonb_build_object(CASE WHEN x."voice_config"->'voice'->>'kind' = 'device' THEN 'none' ELSE coalesce(u."narration_profile_id"::text, 'none') END,
		jsonb_build_object('voice', x."voice_config"->'voice')))
FROM "users" u
WHERE u."id" = x."owner_id" AND x."voice_config" ? 'voice'
	AND NOT coalesce(x."voice_config"->'byProfile', '{}') ? CASE WHEN x."voice_config"->'voice'->>'kind' = 'device' THEN 'none' ELSE coalesce(u."narration_profile_id"::text, 'none') END;
