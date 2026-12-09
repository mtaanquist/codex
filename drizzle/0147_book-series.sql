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
CREATE TABLE "series" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"universe_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description_md" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "series_id_universe_key" UNIQUE("id","universe_id")
);
--> statement-breakpoint
ALTER TABLE "stories" ADD COLUMN "series_id" uuid;--> statement-breakpoint
ALTER TABLE "character_book_arcs" ADD CONSTRAINT "character_book_arcs_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "character_book_arcs" ADD CONSTRAINT "character_book_arcs_story_id_stories_id_fk" FOREIGN KEY ("story_id") REFERENCES "public"."stories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "series" ADD CONSTRAINT "series_universe_id_universes_id_fk" FOREIGN KEY ("universe_id") REFERENCES "public"."universes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "series" ADD CONSTRAINT "series_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "character_book_arcs_story_idx" ON "character_book_arcs" USING btree ("story_id");--> statement-breakpoint
CREATE INDEX "series_universe_idx" ON "series" USING btree ("universe_id");--> statement-breakpoint
CREATE INDEX "series_owner_idx" ON "series" USING btree ("owner_id");--> statement-breakpoint
ALTER TABLE "stories" ADD CONSTRAINT "stories_series_universe_fk" FOREIGN KEY ("series_id","universe_id") REFERENCES "public"."series"("id","universe_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "stories_series_idx" ON "stories" USING btree ("series_id");--> statement-breakpoint
ALTER TABLE "stories" ADD CONSTRAINT "stories_series_position_check" CHECK ("stories"."series_id" is null or "stories"."position_in_series" is not null);--> statement-breakpoint
-- Like every table: a write that stores an image id clears its unused mark (see unused-assets.ts).
CREATE TRIGGER "clear_asset_marks" AFTER INSERT OR UPDATE ON "character_book_arcs" FOR EACH ROW EXECUTE FUNCTION "clear_asset_marks"();--> statement-breakpoint
CREATE TRIGGER "clear_asset_marks" AFTER INSERT OR UPDATE ON "series" FOR EACH ROW EXECUTE FUNCTION "clear_asset_marks"();
