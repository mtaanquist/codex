ALTER TABLE "notes" ADD COLUMN "origin_kind" text;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "origin_id" uuid;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "origin_name" text;--> statement-breakpoint
CREATE INDEX "notes_origin_idx" ON "notes" USING btree ("origin_id");