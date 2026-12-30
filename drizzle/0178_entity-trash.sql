ALTER TABLE "characters" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "lore_entries" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "places" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
-- An entry back from the trash is sent to the devices again (see sync-changes.ts).
DROP TRIGGER "sync_stamp" ON "characters";--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE OF "universe_id", "name", "aliases", "summary_md", "body_md", "details", "category_id", "auto_detect_mentions", "badge_color", "deleted_at" ON "characters" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
DROP TRIGGER "sync_stamp" ON "places";--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE OF "universe_id", "name", "aliases", "summary_md", "body_md", "details", "category_id", "auto_detect_mentions", "badge_color", "deleted_at" ON "places" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
DROP TRIGGER "sync_stamp" ON "lore_entries";--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE OF "universe_id", "title", "keywords", "summary_md", "body_md", "details", "category_id", "auto_detect_mentions", "badge_color", "deleted_at" ON "lore_entries" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();
