-- The search index's passages are copies of scene text, and the unused-image
-- sweep does not read them (the scene is the reference), so clearing marks on
-- every insert only ran each stored vector through the trigger's regex.
DROP TRIGGER IF EXISTS "clear_asset_marks" ON "scene_chunks";
