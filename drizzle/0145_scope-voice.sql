ALTER TABLE "stories" ADD COLUMN "voice_config" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "universes" ADD COLUMN "voice_config" jsonb DEFAULT '{}'::jsonb NOT NULL;