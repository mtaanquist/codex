ALTER TABLE "review_suggestions" ADD COLUMN "applied_revision_id" uuid;--> statement-breakpoint
ALTER TABLE "review_suggestions" ADD COLUMN "applied_start" integer;--> statement-breakpoint
ALTER TABLE "review_suggestions" ADD CONSTRAINT "review_suggestions_applied_revision_id_revisions_id_fk" FOREIGN KEY ("applied_revision_id") REFERENCES "public"."revisions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "review_suggestions_applied_revision_idx" ON "review_suggestions" USING btree ("applied_revision_id");