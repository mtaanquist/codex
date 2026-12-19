-- Rows as the previous release (see previous-release.json) left them, in the
-- shapes that later versions have tripped over. Plain SQL against that
-- release's schema; refresh it with the release when a column it uses moves.

insert into users (id, email, display_name, password_hash, role) values
	('00000000-0000-4000-8000-0000000000a1', 'upgrade@example.com', 'Upgrader', 'x', 'user');

insert into universes (id, owner_id, name, deleted_at) values
	('00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000a1', 'Harbour', null),
	-- Trashed before the upgrade, restored after it.
	('00000000-0000-4000-8000-0000000000b2', '00000000-0000-4000-8000-0000000000a1', 'Old World', now() - interval '2 days');

insert into stories (id, universe_id, owner_id, title) values
	('00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000a1', 'The Long Tide'),
	('00000000-0000-4000-8000-0000000000c2', '00000000-0000-4000-8000-0000000000b2', '00000000-0000-4000-8000-0000000000a1', 'Before');

insert into chapters (id, story_id, position, title) values
	('00000000-0000-4000-8000-0000000000d1', '00000000-0000-4000-8000-0000000000c1', 1, 'Arrival');

-- Chapter summaries the Assistant wrote before this release stored a
-- fingerprint for them. Its upgrade (migration 0094) gave the ones that were
-- current a stand-in fingerprint of the chapter title and its scene summaries,
-- and left the out-of-date ones without one. Nets: current, still under its
-- stand-in. Storm: out of date.
insert into chapters (id, story_id, position, title, summary_md, summary_generated_at, summary_input, updated_at) values
	('00000000-0000-4000-8000-0000000000d2', '00000000-0000-4000-8000-0000000000c1', 2, 'Nets', 'The nets are mended.', now() - interval '2 days', 'at-upgrade:' || md5('Nets' || chr(31) || 'Nets dry on the wall.'), now() - interval '2 days'),
	('00000000-0000-4000-8000-0000000000d3', '00000000-0000-4000-8000-0000000000c1', 3, 'Storm', 'A storm is coming.', now() - interval '2 days' - interval '1 millisecond', null, now() - interval '2 days');

-- A: CRLF line endings, from an archive import before the import fix, with a
-- summary the Assistant wrote while the text was current. B: the writer's own
-- summary (no stamp). C: no summary yet. D: in the trashed universe. E and F:
-- the scenes of the two chapters with summaries.
insert into scenes (id, story_id, chapter_id, position_in_chapter, global_position, title, body_md, word_count, summary_md, summary_generated_at, updated_at, mentions_indexed_at) values
	('00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000d1', 1, 1, 'Quay', E'Mara reached the quay.\r\n\r\nThe tide was out.', 8, 'Mara arrives at low tide.', now() - interval '1 day', now() - interval '1 day', now() - interval '1 day'),
	('00000000-0000-4000-8000-0000000000e2', '00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000d1', 2, 2, 'Sale', 'Mara sold the boat to Tam.', 6, 'My own summary.', null, now() - interval '1 day', now() - interval '1 day'),
	('00000000-0000-4000-8000-0000000000e3', '00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000d1', 3, 3, 'Wait', 'Nobody came.', 2, null, null, now() - interval '1 day', now() - interval '1 day'),
	('00000000-0000-4000-8000-0000000000e4', '00000000-0000-4000-8000-0000000000c2', null, null, 1, 'Long ago', 'An older story.', 3, null, null, now() - interval '3 days', now() - interval '3 days'),
	('00000000-0000-4000-8000-0000000000e5', '00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000d2', 1, 4, 'Mending', 'The nets dried on the wall.', 6, 'Nets dry on the wall.', now() - interval '3 days', now() - interval '3 days', now() - interval '3 days'),
	('00000000-0000-4000-8000-0000000000e6', '00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000d3', 1, 5, 'The mole', 'The storm broke the mole.', 5, 'My storm summary.', null, now() - interval '3 days', now() - interval '3 days');

-- What the Assistant read, as this release stored it: the time of the read
-- with a fingerprint of the request, and a time fifty years back once
-- something the read drew on had changed. The fingerprints are of the requests
-- this release built from the rows in this file.
-- Mara: arc and read both current. Tam: both out of date. Each arc lists the
-- stories it read. The Quay: read by a release from before fingerprints and
-- carried over unread since; v5.0.0 reads it once (#2538).
insert into characters (id, universe_id, owner_id, name, aliases, details, body_md, arc_summary_md, arc_summary_at, arc_summary_input, arc_summary_stories, assistant_enriched_at, assistant_enriched_input) values
	('00000000-0000-4000-8000-0000000000f1', '00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000a1', 'Mara', '{"The Sailor"}', '[{"label":"Trade","value":"fishing"}]', 'A sailor.', 'Mara gives up the sea.', now() - interval '1 hour', 'c3ab852a2e2f47f1e103a4e98ccaa30dec3f43132e40cb695b5e5e52badd087c', '{00000000-0000-4000-8000-0000000000c1}', now() - interval '1 hour', '3fafdbf29be993589d7706b549af37251d8da0ee8a9a5db49e32fce9548611cb'),
	('00000000-0000-4000-8000-0000000000f2', '00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000a1', 'Tam', '{}', '[]', 'A buyer.', 'Tam wants a boat.', now() - interval '50 years', repeat('a', 64), '{00000000-0000-4000-8000-0000000000c1}', now() - interval '50 years', repeat('b', 64));

insert into places (id, universe_id, owner_id, name, assistant_enriched_at) values
	('00000000-0000-4000-8000-0000000000f3', '00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000a1', 'The Quay', now() - interval '1 hour');

insert into entity_mentions (source_type, source_id, target_type, target_id, position, surrounding_text) values
	('scene', '00000000-0000-4000-8000-0000000000e1', 'character', '00000000-0000-4000-8000-0000000000f1', 0, 'Mara reached the quay.'),
	('scene', '00000000-0000-4000-8000-0000000000e2', 'character', '00000000-0000-4000-8000-0000000000f1', 0, 'Mara sold the boat.'),
	('scene', '00000000-0000-4000-8000-0000000000e2', 'character', '00000000-0000-4000-8000-0000000000f2', 22, 'Mara sold the boat to Tam.'),
	('scene', '00000000-0000-4000-8000-0000000000e1', 'place', '00000000-0000-4000-8000-0000000000f3', 17, 'Mara reached the quay.');

-- A whole-story review of prose and mechanics that hit the spend cap after two scenes, not
-- continued since.
insert into assistant_review_runs (job_id, user_id, state) values
	('00000000-0000-4000-8000-0000000000aa', '00000000-0000-4000-8000-0000000000a1', '{"phase":"scenes","scope":"full:00000000-0000-4000-8000-0000000000c1:mechanics+prose","total":3,"completed":["00000000-0000-4000-8000-0000000000e1","00000000-0000-4000-8000-0000000000e2"],"reviewed":2,"failed":0,"notes":4,"failures":[],"capped":true,"spentUsd":0.5}');

-- Uploaded images, long past the unused image sweep's grace period and not
-- yet marked by it: a cover in a universe and an account avatar that nothing
-- shows, and an image only a published edition shows.
insert into assets (id, owner_id, universe_id, kind, filename, content_type, byte_size, storage_key, created_at) values
	(gen_random_uuid(), '00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000b1', 'cover', 'cover.png', 'image/png', 1000, 'codex-assets/upgrade-cover', now() - interval '90 days'),
	(gen_random_uuid(), '00000000-0000-4000-8000-0000000000a1', null, 'avatar', 'me.png', 'image/png', 2345, 'codex-assets/upgrade-avatar', now() - interval '90 days'),
	('00000000-0000-4000-8000-0000000000ab', '00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000b1', 'inline', 'chart.png', 'image/png', 500, 'codex-assets/upgrade-chart', now() - interval '90 days');

-- The account's storage use, as this release kept it on upload.
update users set storage_used_bytes = 3845 where id = '00000000-0000-4000-8000-0000000000a1';

-- A published edition of The Long Tide, public, that shows the chart. Its
-- two untitled chapters predate chapter roles (no role key); v4.0.0's publish
-- left empty chapters out (v4.1.0's does too), so both have scenes.
update users set handle = 'upgrader' where id = '00000000-0000-4000-8000-0000000000a1';
update stories set visibility = 'public' where id = '00000000-0000-4000-8000-0000000000c1';
insert into publications (id, story_id, owner_id, handle, title, content, published_at) values
	('00000000-0000-4000-8000-0000000000ac', '00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000a1', 'upgrader', 'The Long Tide', '{"chapters":[{"title":null,"scenes":[{"title":"Landfall","bodyMd":"They came ashore."}]},{"title":"","scenes":[{"title":"Inland","bodyMd":"The road climbed."}]}],"unfiled":[{"title":"Chart","bodyMd":"The chart: ![chart](/assets/00000000-0000-4000-8000-0000000000ab)"}]}', now() - interval '40 days');
insert into publication_assets (publication_id, asset_id) values
	('00000000-0000-4000-8000-0000000000ac', '00000000-0000-4000-8000-0000000000ab');

-- All three connections set up, as the release stored them: a connection
-- profile each, pointed at by its use, with the picks under the profile and
-- the pre-profile keys 4.3.x wrote still beside them. Keys under the test's
-- APP_SECRET.
insert into connection_profiles (id, type, user_id, name, provider, endpoint, api_key_enc, key_server, models, settings) values
	('00000000-0000-4000-8000-0000000000a2', 'assistant', '00000000-0000-4000-8000-0000000000a1', 'Assistant - Custom endpoint', 'custom', 'https://api.example.com/v1', '6DLtNyamFSHLP9PS:UJFUxmRb9fng3AnCTEAuvg==:oln6XNR1P1VLGQ==', null, '{"review-model":{"priceManual":{"prompt":0.000001,"completion":0.000002}}}', '{"extraParams":{"top_p":0.9}}'),
	('00000000-0000-4000-8000-0000000000a3', 'embeddings', '00000000-0000-4000-8000-0000000000a1', 'Embeddings - OpenAI', 'openai', 'https://api.openai.com/v1', '6DLtNyamFSHLP9PS:UJFUxmRb9fng3AnCTEAuvg==:oln6XNR1P1VLGQ==', 'openai', '{"text-embedding-3-small":{"pricePerToken":0.00000002}}', '{}'),
	('00000000-0000-4000-8000-0000000000a4', 'narration', '00000000-0000-4000-8000-0000000000a1', 'Voice - ElevenLabs', 'elevenlabs', 'https://api.elevenlabs.io', '6DLtNyamFSHLP9PS:UJFUxmRb9fng3AnCTEAuvg==:oln6XNR1P1VLGQ==', null, '{"eleven_turbo_v2":{"pricePer1kCharsUsd":0.3}}', '{}');
update users set
	assistant_profile_id = '00000000-0000-4000-8000-0000000000a2',
	embeddings_profile_id = '00000000-0000-4000-8000-0000000000a3',
	narration_profile_id = '00000000-0000-4000-8000-0000000000a4',
	llm_config = '{"enabled":true,"provider":"custom","endpoint":"https://api.example.com/v1","apiKeyEnc":"6DLtNyamFSHLP9PS:UJFUxmRb9fng3AnCTEAuvg==:oln6XNR1P1VLGQ==","models":{"reviewer":"review-model"},"tuning":{"reviewer":{"temperature":0.2}},"modelPricingManual":{"review-model":{"prompt":0.000001,"completion":0.000002}},"extraParams":{"top_p":0.9},"toolProfile":"minimal","embeddings":{"enabled":true,"provider":"openai","endpoint":"https://api.openai.com/v1","apiKeyEnc":"6DLtNyamFSHLP9PS:UJFUxmRb9fng3AnCTEAuvg==:oln6XNR1P1VLGQ==","keyServer":"openai","model":"text-embedding-3-small","pricePerToken":0.00000002},"byProfile":{"00000000-0000-4000-8000-0000000000a2":{"models":{"reviewer":"review-model"},"tuning":{"reviewer":{"temperature":0.2}},"toolProfile":"minimal"},"00000000-0000-4000-8000-0000000000a3":{"model":"text-embedding-3-small"}}}',
	voice_config = '{"provider":"elevenlabs","apiKeyEnc":"6DLtNyamFSHLP9PS:UJFUxmRb9fng3AnCTEAuvg==:oln6XNR1P1VLGQ==","voice":{"id":"v1","name":"Vera"},"model":"eleven_turbo_v2","format":"mp3_44100_128","pricePer1kCharsUsd":0.3,"byProfile":{"00000000-0000-4000-8000-0000000000a4":{"voice":{"id":"v1","name":"Vera"},"model":"eleven_turbo_v2","format":"mp3_44100_128"}}}'
where id = '00000000-0000-4000-8000-0000000000a1';

-- A co-author model picked on the Harbour universe and a continuation model
-- on The Long Tide, under the Assistant profile; a service voice picked on
-- Harbour, under the Narration profile; and a device voice picked for The
-- Long Tide, under 'none' for any connection.
update universes set
	llm_config = '{"models":{"coauthor":"harbour-model"},"byProfile":{"00000000-0000-4000-8000-0000000000a2":{"models":{"coauthor":"harbour-model"}}}}',
	voice_config = '{"voice":{"kind":"provider","provider":"elevenlabs","endpoint":"","id":"v2","name":"Harbour Voice"},"byProfile":{"00000000-0000-4000-8000-0000000000a4":{"voice":{"kind":"provider","provider":"elevenlabs","endpoint":"","id":"v2","name":"Harbour Voice"}}}}'
where id = '00000000-0000-4000-8000-0000000000b1';
update stories set
	llm_config = '{"models":{"continuation":"tide-model"},"byProfile":{"00000000-0000-4000-8000-0000000000a2":{"models":{"continuation":"tide-model"}}}}',
	voice_config = '{"voice":{"kind":"device","name":"Wren"},"byProfile":{"none":{"voice":{"kind":"device","name":"Wren"}}}}'
where id = '00000000-0000-4000-8000-0000000000c1';

-- A conflict copy of the Quay, kept when the writer had already answered it
-- in the editor.
insert into refused_edits (owner_id, entity_type, entity_id, body_md, created_at) values
	('00000000-0000-4000-8000-0000000000a1', 'scene', '00000000-0000-4000-8000-0000000000e1', 'Mara reached the quay. Again.', now() - interval '5 days');
