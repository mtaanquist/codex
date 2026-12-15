-- The voice picked on a universe or a story is kept per Narration profile
-- (voice_config.byProfile.<profile id>.voice), like the Assistant's model
-- picks, so switching back to a profile restores its pick. Each existing pick
-- is copied under the profile its owner reads with now, or under 'none' for
-- an owner on the device voice. The old voice key stays in place, unread, for
-- one release; a pick already kept for that profile is left as it is.
UPDATE "universes" x SET "voice_config" = x."voice_config" || jsonb_build_object('byProfile',
	coalesce(x."voice_config"->'byProfile', '{}') || jsonb_build_object(coalesce(u."narration_profile_id"::text, 'none'),
		jsonb_build_object('voice', x."voice_config"->'voice')))
FROM "users" u
WHERE u."id" = x."owner_id" AND x."voice_config" ? 'voice'
	AND NOT coalesce(x."voice_config"->'byProfile', '{}') ? coalesce(u."narration_profile_id"::text, 'none');--> statement-breakpoint
UPDATE "stories" x SET "voice_config" = x."voice_config" || jsonb_build_object('byProfile',
	coalesce(x."voice_config"->'byProfile', '{}') || jsonb_build_object(coalesce(u."narration_profile_id"::text, 'none'),
		jsonb_build_object('voice', x."voice_config"->'voice')))
FROM "users" u
WHERE u."id" = x."owner_id" AND x."voice_config" ? 'voice'
	AND NOT coalesce(x."voice_config"->'byProfile', '{}') ? coalesce(u."narration_profile_id"::text, 'none');
