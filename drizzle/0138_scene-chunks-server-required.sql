-- Passages stored before 0137 have no server, so no search ever matches them.
-- They are derived from scene text and no release has stored any, so they are
-- dropped and made again by the next index.
DELETE FROM "scene_chunks" WHERE "server" IS NULL;--> statement-breakpoint
ALTER TABLE "scene_chunks" ALTER COLUMN "server" SET NOT NULL;
