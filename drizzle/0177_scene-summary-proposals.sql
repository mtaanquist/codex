CREATE TABLE "scene_summary_proposals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"scene_id" uuid NOT NULL,
	"summary_md" text NOT NULL,
	"scene_updated_at" timestamp with time zone NOT NULL,
	"client_id" uuid,
	"from_name" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "scene_summary_proposals" ADD CONSTRAINT "scene_summary_proposals_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scene_summary_proposals" ADD CONSTRAINT "scene_summary_proposals_scene_id_scenes_id_fk" FOREIGN KEY ("scene_id") REFERENCES "public"."scenes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scene_summary_proposals" ADD CONSTRAINT "scene_summary_proposals_client_id_oauth_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_clients"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "scene_summary_proposals_owner_idx" ON "scene_summary_proposals" USING btree ("owner_id","status");--> statement-breakpoint
CREATE INDEX "scene_summary_proposals_scene_idx" ON "scene_summary_proposals" USING btree ("scene_id");--> statement-breakpoint
CREATE INDEX "scene_summary_proposals_client_idx" ON "scene_summary_proposals" USING btree ("client_id");--> statement-breakpoint
-- The unused-image sweep reads every table, and stops while one lacks this.
CREATE TRIGGER "clear_asset_marks" AFTER INSERT OR UPDATE ON "scene_summary_proposals" FOR EACH ROW EXECUTE FUNCTION "clear_asset_marks"();
