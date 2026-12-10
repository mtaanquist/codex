CREATE TABLE "activity_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"actor" text NOT NULL,
	"actor_name" text,
	"action" text NOT NULL,
	"item_kind" text NOT NULL,
	"item_id" uuid NOT NULL,
	"title" text,
	"previous_title" text,
	"destination" text,
	"context" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "assistant_drafts" ADD COLUMN "client_name" text;--> statement-breakpoint
ALTER TABLE "assistant_drafts" ADD COLUMN "client_host" text;--> statement-breakpoint
ALTER TABLE "activity_events" ADD CONSTRAINT "activity_events_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activity_events_owner_idx" ON "activity_events" USING btree ("owner_id","created_at" DESC NULLS LAST);--> statement-breakpoint
-- Every table carries the trigger the unused-image sweep checks for (see 0112).
CREATE TRIGGER "clear_asset_marks" AFTER INSERT OR UPDATE ON "activity_events" FOR EACH ROW EXECUTE FUNCTION "clear_asset_marks"();
