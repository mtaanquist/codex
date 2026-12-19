ALTER TABLE "sync_ops" ADD COLUMN "story_id" uuid;--> statement-breakpoint
-- Op answers go with their story when it is deleted for good (story-delete.ts).
CREATE INDEX "sync_ops_story_idx" ON "sync_ops" USING btree ("story_id");--> statement-breakpoint
-- A renumber (applySceneOrder, renumberChapters) writes every scene or chapter
-- of a story, mostly with the values they already hold. Stamping those rows sent
-- every scene's text to every device again, so an update stamps only when a
-- column the copy holds really changed.
DROP TRIGGER "sync_stamp" ON "scenes";--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT ON "scenes" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_stamp_update" BEFORE UPDATE OF "story_id", "chapter_id", "position_in_chapter", "global_position", "title", "body_md", "status", "summary_md", "pov_character_id", "location_id", "story_time", "characters_present", "word_count", "deleted_at" ON "scenes" FOR EACH ROW
	WHEN ((OLD."story_id", OLD."chapter_id", OLD."position_in_chapter", OLD."global_position", OLD."title", OLD."body_md", OLD."status", OLD."summary_md", OLD."pov_character_id", OLD."location_id", OLD."story_time", OLD."characters_present", OLD."word_count", OLD."deleted_at") IS DISTINCT FROM (NEW."story_id", NEW."chapter_id", NEW."position_in_chapter", NEW."global_position", NEW."title", NEW."body_md", NEW."status", NEW."summary_md", NEW."pov_character_id", NEW."location_id", NEW."story_time", NEW."characters_present", NEW."word_count", NEW."deleted_at"))
	EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
DROP TRIGGER "sync_stamp" ON "chapters";--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT ON "chapters" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_stamp_update" BEFORE UPDATE OF "story_id", "position", "title", "role", "summary_md" ON "chapters" FOR EACH ROW
	WHEN ((OLD."story_id", OLD."position", OLD."title", OLD."role", OLD."summary_md") IS DISTINCT FROM (NEW."story_id", NEW."position", NEW."title", NEW."role", NEW."summary_md"))
	EXECUTE FUNCTION "sync_stamp"();
