CREATE TABLE "speech_usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"scene_id" uuid,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"voice_id" text NOT NULL,
	"characters" integer NOT NULL,
	"estimated" boolean DEFAULT true NOT NULL,
	"price_per_1k_chars_usd" double precision,
	"cost_usd" double precision,
	"request_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "speech_usage" ADD CONSTRAINT "speech_usage_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "speech_usage" ADD CONSTRAINT "speech_usage_scene_id_scenes_id_fk" FOREIGN KEY ("scene_id") REFERENCES "public"."scenes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "speech_usage_user_idx" ON "speech_usage" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE TRIGGER "clear_asset_marks" AFTER INSERT OR UPDATE ON "speech_usage" FOR EACH ROW EXECUTE FUNCTION "clear_asset_marks"();