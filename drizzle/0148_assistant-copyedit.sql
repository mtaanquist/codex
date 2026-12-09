DROP INDEX "review_suggestions_client_follow_up_idx";--> statement-breakpoint
ALTER TABLE "review_comments" ADD COLUMN "answers_comment_id" uuid;--> statement-breakpoint
ALTER TABLE "review_suggestions" ADD COLUMN "withdrawn_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "review_suggestions" ADD COLUMN "revised_for_comment_id" uuid;--> statement-breakpoint
ALTER TABLE "review_suggestions" ADD COLUMN "applied_revision_id" uuid;--> statement-breakpoint
ALTER TABLE "review_suggestions" ADD COLUMN "applied_start" integer;--> statement-breakpoint
ALTER TABLE "review_suggestions" ADD COLUMN "proposed_replacement" text;--> statement-breakpoint
ALTER TABLE "stories" ADD COLUMN "style_sheet" text;--> statement-breakpoint
ALTER TABLE "universes" ADD COLUMN "style_sheet" text;--> statement-breakpoint
ALTER TABLE "review_suggestions" ADD CONSTRAINT "review_suggestions_applied_revision_id_revisions_id_fk" FOREIGN KEY ("applied_revision_id") REFERENCES "public"."revisions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "review_suggestions_applied_revision_idx" ON "review_suggestions" USING btree ("applied_revision_id");--> statement-breakpoint
CREATE UNIQUE INDEX "review_suggestions_client_follow_up_idx" ON "review_suggestions" USING btree ("follows_suggestion_id","client_id") WHERE "review_suggestions"."follows_suggestion_id" is not null and "review_suggestions"."client_id" is not null and "review_suggestions"."withdrawn_at" is null;