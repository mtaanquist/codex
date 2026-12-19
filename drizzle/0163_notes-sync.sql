ALTER TABLE "notes" ADD COLUMN "sync_xid" "xid8";--> statement-breakpoint
-- Notes join the offline copy (sync-changes.ts, as in 0162).
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE OF "universe_id", "story_id", "chapter_id", "scene_id", "title", "body_md", "pinned" ON "notes" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_deleted" AFTER DELETE ON "notes" FOR EACH ROW EXECUTE FUNCTION "sync_deleted"('note');
