CREATE TABLE "sync_deletions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"row_id" uuid NOT NULL,
	"sync_xid" "xid8" DEFAULT pg_current_xact_id() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sync_ops" (
	"owner_id" uuid NOT NULL,
	"op_id" uuid NOT NULL,
	"result" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sync_ops_owner_id_op_id_pk" PRIMARY KEY("owner_id","op_id")
);
--> statement-breakpoint
ALTER TABLE "chapters" ADD COLUMN "sync_xid" "xid8";--> statement-breakpoint
ALTER TABLE "character_story_notes" ADD COLUMN "sync_xid" "xid8";--> statement-breakpoint
ALTER TABLE "characters" ADD COLUMN "sync_xid" "xid8";--> statement-breakpoint
ALTER TABLE "entity_categories" ADD COLUMN "sync_xid" "xid8";--> statement-breakpoint
ALTER TABLE "entity_relationships" ADD COLUMN "sync_xid" "xid8";--> statement-breakpoint
ALTER TABLE "lore_entries" ADD COLUMN "sync_xid" "xid8";--> statement-breakpoint
ALTER TABLE "lore_story_notes" ADD COLUMN "sync_xid" "xid8";--> statement-breakpoint
ALTER TABLE "place_story_notes" ADD COLUMN "sync_xid" "xid8";--> statement-breakpoint
ALTER TABLE "places" ADD COLUMN "sync_xid" "xid8";--> statement-breakpoint
ALTER TABLE "review_comments" ADD COLUMN "sync_xid" "xid8";--> statement-breakpoint
ALTER TABLE "review_suggestions" ADD COLUMN "sync_xid" "xid8";--> statement-breakpoint
ALTER TABLE "review_threads" ADD COLUMN "sync_xid" "xid8";--> statement-breakpoint
ALTER TABLE "scenes" ADD COLUMN "sync_xid" "xid8";--> statement-breakpoint
ALTER TABLE "stories" ADD COLUMN "sync_xid" "xid8";--> statement-breakpoint
ALTER TABLE "universes" ADD COLUMN "sync_xid" "xid8";--> statement-breakpoint
CREATE INDEX "sync_deletions_owner_idx" ON "sync_deletions" USING btree ("owner_id","sync_xid");--> statement-breakpoint
-- What a device's offline copy holds of a row is stamped with the transaction
-- that last changed it, so the changes endpoint finds what changed since the
-- device last asked by comparing with the xmin of a snapshot (sync-changes.ts).
-- Only the columns the copy holds stamp the row: the worker's bookkeeping (the
-- mention watermark, enrichment) leaves it alone. Review rows stamp on any change.
CREATE FUNCTION "sync_stamp"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	NEW.sync_xid := pg_current_xact_id();
	RETURN NEW;
END
$$;--> statement-breakpoint
-- A row deleted for good is recorded for its owner, so the copy drops it too.
-- TG_ARGV[0] is the kind the device knows it by; for 'review' the scene whose
-- notes changed is recorded instead of the row. A row whose story is already
-- gone records nothing: the story's own deletion covers it.
CREATE FUNCTION "sync_deleted"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	r jsonb := to_jsonb(OLD);
	owner uuid;
	target uuid := (r->>'id')::uuid;
BEGIN
	IF r ? 'owner_id' THEN
		owner := (r->>'owner_id')::uuid;
	ELSIF r ? 'story_id' THEN
		SELECT s.owner_id INTO owner FROM stories s WHERE s.id = (r->>'story_id')::uuid;
	ELSE
		SELECT s.owner_id INTO owner FROM review_threads t JOIN stories s ON s.id = t.story_id
		WHERE t.id = (r->>'thread_id')::uuid;
	END IF;
	IF TG_ARGV[0] = 'review' THEN
		target := coalesce(
			(r->>'scene_id')::uuid,
			(SELECT t.scene_id FROM review_threads t WHERE t.id = (r->>'thread_id')::uuid)
		);
	END IF;
	IF owner IS NOT NULL AND target IS NOT NULL THEN
		INSERT INTO sync_deletions (owner_id, kind, row_id) VALUES (owner, TG_ARGV[0], target);
	END IF;
	RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE OF "name", "slug", "language", "deleted_at" ON "universes" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_deleted" AFTER DELETE ON "universes" FOR EACH ROW EXECUTE FUNCTION "sync_deleted"('universe');--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE OF "universe_id", "title", "slug", "language", "series_id", "position_in_series", "deleted_at" ON "stories" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_deleted" AFTER DELETE ON "stories" FOR EACH ROW EXECUTE FUNCTION "sync_deleted"('story');--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE OF "story_id", "position", "title", "role", "summary_md" ON "chapters" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_deleted" AFTER DELETE ON "chapters" FOR EACH ROW EXECUTE FUNCTION "sync_deleted"('chapter');--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE OF "story_id", "chapter_id", "position_in_chapter", "global_position", "title", "body_md", "status", "summary_md", "pov_character_id", "location_id", "story_time", "characters_present", "word_count", "deleted_at" ON "scenes" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_deleted" AFTER DELETE ON "scenes" FOR EACH ROW EXECUTE FUNCTION "sync_deleted"('scene');--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE ON "review_threads" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_deleted" AFTER DELETE ON "review_threads" FOR EACH ROW EXECUTE FUNCTION "sync_deleted"('review');--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE ON "review_comments" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_deleted" AFTER DELETE ON "review_comments" FOR EACH ROW EXECUTE FUNCTION "sync_deleted"('review');--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE ON "review_suggestions" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_deleted" AFTER DELETE ON "review_suggestions" FOR EACH ROW EXECUTE FUNCTION "sync_deleted"('review');--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE OF "name", "color", "sort_order" ON "entity_categories" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_deleted" AFTER DELETE ON "entity_categories" FOR EACH ROW EXECUTE FUNCTION "sync_deleted"('category');--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE OF "universe_id", "name", "aliases", "summary_md", "body_md", "details", "category_id", "auto_detect_mentions", "badge_color" ON "characters" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_deleted" AFTER DELETE ON "characters" FOR EACH ROW EXECUTE FUNCTION "sync_deleted"('character');--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE OF "universe_id", "name", "aliases", "summary_md", "body_md", "details", "category_id", "auto_detect_mentions", "badge_color" ON "places" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_deleted" AFTER DELETE ON "places" FOR EACH ROW EXECUTE FUNCTION "sync_deleted"('place');--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE OF "universe_id", "title", "keywords", "summary_md", "body_md", "details", "category_id", "auto_detect_mentions", "badge_color" ON "lore_entries" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_deleted" AFTER DELETE ON "lore_entries" FOR EACH ROW EXECUTE FUNCTION "sync_deleted"('lore');--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE OF "notes_md" ON "character_story_notes" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_deleted" AFTER DELETE ON "character_story_notes" FOR EACH ROW EXECUTE FUNCTION "sync_deleted"('character_note');--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE OF "notes_md" ON "place_story_notes" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_deleted" AFTER DELETE ON "place_story_notes" FOR EACH ROW EXECUTE FUNCTION "sync_deleted"('place_note');--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE OF "notes_md" ON "lore_story_notes" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_deleted" AFTER DELETE ON "lore_story_notes" FOR EACH ROW EXECUTE FUNCTION "sync_deleted"('lore_note');--> statement-breakpoint
CREATE TRIGGER "sync_stamp" BEFORE INSERT OR UPDATE OF "relation_type_id", "from_type", "from_id", "to_type", "to_id", "story_id", "notes_md" ON "entity_relationships" FOR EACH ROW EXECUTE FUNCTION "sync_stamp"();--> statement-breakpoint
CREATE TRIGGER "sync_deleted" AFTER DELETE ON "entity_relationships" FOR EACH ROW EXECUTE FUNCTION "sync_deleted"('relationship');--> statement-breakpoint
-- Every table carries the trigger the unused-image sweep checks for (see 0112).
CREATE TRIGGER "clear_asset_marks" AFTER INSERT OR UPDATE ON "sync_deletions" FOR EACH ROW EXECUTE FUNCTION "clear_asset_marks"();--> statement-breakpoint
CREATE TRIGGER "clear_asset_marks" AFTER INSERT OR UPDATE ON "sync_ops" FOR EACH ROW EXECUTE FUNCTION "clear_asset_marks"();
