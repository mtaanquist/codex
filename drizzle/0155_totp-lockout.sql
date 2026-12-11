ALTER TABLE "user_totp" ADD COLUMN "challenge_failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "user_totp" ADD COLUMN "failed_codes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "user_totp" ADD COLUMN "locked_until" timestamp with time zone;