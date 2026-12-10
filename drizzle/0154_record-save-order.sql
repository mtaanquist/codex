ALTER TABLE "characters" ADD COLUMN "save_source" text;--> statement-breakpoint
ALTER TABLE "characters" ADD COLUMN "save_seq" integer;--> statement-breakpoint
ALTER TABLE "lore_entries" ADD COLUMN "save_source" text;--> statement-breakpoint
ALTER TABLE "lore_entries" ADD COLUMN "save_seq" integer;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "save_source" text;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "save_seq" integer;--> statement-breakpoint
ALTER TABLE "places" ADD COLUMN "save_source" text;--> statement-breakpoint
ALTER TABLE "places" ADD COLUMN "save_seq" integer;