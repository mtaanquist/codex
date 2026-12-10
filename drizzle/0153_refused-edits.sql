CREATE TABLE "refused_edits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"body_md" text NOT NULL,
	"title" text,
	"fields" jsonb,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "refused_edits" ADD CONSTRAINT "refused_edits_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "refused_edits_item_idx" ON "refused_edits" USING btree ("entity_type","entity_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "refused_edits_owner_idx" ON "refused_edits" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "refused_edits_created_idx" ON "refused_edits" USING btree ("created_at");--> statement-breakpoint
-- Every table carries the trigger the unused-image sweep checks for (see 0112).
CREATE TRIGGER "clear_asset_marks" AFTER INSERT OR UPDATE ON "refused_edits" FOR EACH ROW EXECUTE FUNCTION "clear_asset_marks"();
