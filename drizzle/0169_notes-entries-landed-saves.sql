-- The editor copies' saves a note or entry took (save-order.ts LandedSave), as on scenes (0166).
ALTER TABLE "characters" ADD COLUMN "landed_saves" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "lore_entries" ADD COLUMN "landed_saves" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "landed_saves" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "places" ADD COLUMN "landed_saves" jsonb DEFAULT '[]'::jsonb NOT NULL;