-- The editor copies' saves a scene took (save-order.ts LandedSave), so a device copy asks whether its save landed.
ALTER TABLE "scenes" ADD COLUMN "landed_saves" jsonb DEFAULT '[]'::jsonb NOT NULL;