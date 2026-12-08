ALTER TABLE "review_comments" ADD COLUMN "suggestion_id" uuid;--> statement-breakpoint
ALTER TABLE "review_comments" ADD COLUMN "answers_comment_id" uuid;--> statement-breakpoint
ALTER TABLE "review_comments" ADD CONSTRAINT "review_comments_suggestion_id_review_suggestions_id_fk" FOREIGN KEY ("suggestion_id") REFERENCES "public"."review_suggestions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "review_comments_suggestion_idx" ON "review_comments" USING btree ("suggestion_id");