CREATE TABLE "character_book_arcs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"character_id" uuid NOT NULL,
	"story_id" uuid NOT NULL,
	"arc_md" text NOT NULL,
	"written_at" timestamp with time zone DEFAULT now() NOT NULL,
	"input" text NOT NULL,
	"story_ids" uuid[] NOT NULL,
	CONSTRAINT "character_book_arcs_unique" UNIQUE("character_id","story_id")
);
--> statement-breakpoint
ALTER TABLE "character_book_arcs" ADD CONSTRAINT "character_book_arcs_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "character_book_arcs" ADD CONSTRAINT "character_book_arcs_story_id_stories_id_fk" FOREIGN KEY ("story_id") REFERENCES "public"."stories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "character_book_arcs_story_idx" ON "character_book_arcs" USING btree ("story_id");--> statement-breakpoint
-- Like every table: a write that stores an image id clears its unused mark (see unused-assets.ts).
CREATE TRIGGER "clear_asset_marks" AFTER INSERT OR UPDATE ON "character_book_arcs" FOR EACH ROW EXECUTE FUNCTION "clear_asset_marks"();
