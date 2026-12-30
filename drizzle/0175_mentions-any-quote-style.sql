-- A name now matches whatever style of apostrophe or quote the text has, so the
-- scenes of a universe with such a name are indexed again by the worker's sweep.
UPDATE "universes" u SET "mentions_changed_at" = now()
WHERE EXISTS (SELECT 1 FROM "characters" e WHERE e."universe_id" = u."id" AND (e."name" ~ '[''"‘’‚‛′“”„‟″]' OR array_to_string(e."aliases", ' ') ~ '[''"‘’‚‛′“”„‟″]'))
	OR EXISTS (SELECT 1 FROM "places" e WHERE e."universe_id" = u."id" AND (e."name" ~ '[''"‘’‚‛′“”„‟″]' OR array_to_string(e."aliases", ' ') ~ '[''"‘’‚‛′“”„‟″]'))
	OR EXISTS (SELECT 1 FROM "lore_entries" e WHERE e."universe_id" = u."id" AND (e."title" ~ '[''"‘’‚‛′“”„‟″]' OR array_to_string(e."keywords", ' ') ~ '[''"‘’‚‛′“”„‟″]'));
