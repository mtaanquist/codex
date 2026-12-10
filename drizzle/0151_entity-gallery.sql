CREATE TABLE "entity_gallery_images" (
	"asset_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"universe_id" uuid NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"caption" text DEFAULT '' NOT NULL,
	"description_md" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "entity_gallery_images" ADD CONSTRAINT "entity_gallery_images_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entity_gallery_images" ADD CONSTRAINT "entity_gallery_images_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entity_gallery_images" ADD CONSTRAINT "entity_gallery_images_universe_id_universes_id_fk" FOREIGN KEY ("universe_id") REFERENCES "public"."universes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "entity_gallery_images_entity_idx" ON "entity_gallery_images" USING btree ("entity_id","position");--> statement-breakpoint
CREATE INDEX "entity_gallery_images_universe_idx" ON "entity_gallery_images" USING btree ("universe_id");--> statement-breakpoint
-- Like every table: a write that stores an image id clears its unused mark (see unused-assets.ts).
CREATE TRIGGER "clear_asset_marks" AFTER INSERT OR UPDATE ON "entity_gallery_images" FOR EACH ROW EXECUTE FUNCTION "clear_asset_marks"();
