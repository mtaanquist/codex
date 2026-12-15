-- The voice picked on a universe or a story is kept per Narration profile
-- (voice_config.byProfile.<profile id>.voice), like the Assistant's model
-- picks, so switching back to a profile restores its pick. Each existing pick
-- moves under the profile its owner reads with now, or under 'none' for an
-- owner on the device voice.
UPDATE "universes" x SET "voice_config" = (x."voice_config" - 'voice') || jsonb_build_object('byProfile',
	coalesce(x."voice_config"->'byProfile', '{}') || jsonb_build_object(coalesce(u."narration_profile_id"::text, 'none'),
		jsonb_build_object('voice', x."voice_config"->'voice')))
FROM "users" u
WHERE u."id" = x."owner_id" AND x."voice_config" ? 'voice';--> statement-breakpoint
UPDATE "stories" x SET "voice_config" = (x."voice_config" - 'voice') || jsonb_build_object('byProfile',
	coalesce(x."voice_config"->'byProfile', '{}') || jsonb_build_object(coalesce(u."narration_profile_id"::text, 'none'),
		jsonb_build_object('voice', x."voice_config"->'voice')))
FROM "users" u
WHERE u."id" = x."owner_id" AND x."voice_config" ? 'voice';
