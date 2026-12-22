-- A scene's conflict copy waits in the story's "Scenes with two versions" list until
-- the writer chooses a version (#2051). Copies kept before this release were
-- already answered in the editor, so they start settled and stay in History.
ALTER TABLE "refused_edits" ADD COLUMN "settled_at" timestamp with time zone;--> statement-breakpoint
UPDATE "refused_edits" SET "settled_at" = "created_at";
