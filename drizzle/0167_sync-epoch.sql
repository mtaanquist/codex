-- A scene conflict copy the writer declined, one from before its scene was merged or split, the scene a merge folded one into, and the texts a scene held before its merges and splits (refused-edits.ts, scene-save.ts).
ALTER TABLE "refused_edits" ADD COLUMN "declined" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "refused_edits" ADD COLUMN "partial" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "scenes" ADD COLUMN "merged_into" uuid;--> statement-breakpoint
ALTER TABLE "scenes" ADD COLUMN "restructured_hashes" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
-- A fresh sync epoch each time the sync migrations apply (an update again after going back to 4.4.0 by restoring a dump into the same database): every device's cursor then starts a first fill, since the re-applied 0162 leaves sync_xid empty and no deletions were recorded (sync-changes.ts boundTo).
INSERT INTO "app_settings" ("key", "value") VALUES ('sync_epoch', to_jsonb(gen_random_uuid()::text))
ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updated_at" = now();
