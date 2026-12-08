CREATE TABLE "scene_audio_chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"scene_id" uuid NOT NULL,
	"hash" text NOT NULL,
	"voice_key" text NOT NULL,
	"storage_key" text NOT NULL,
	"content_type" text NOT NULL,
	"byte_size" integer NOT NULL,
	"request_id" text,
	"characters" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scene_audio_chunks_storage_key_unique" UNIQUE("storage_key")
);
--> statement-breakpoint
ALTER TABLE "scene_audio_chunks" ADD CONSTRAINT "scene_audio_chunks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scene_audio_chunks" ADD CONSTRAINT "scene_audio_chunks_scene_id_scenes_id_fk" FOREIGN KEY ("scene_id") REFERENCES "public"."scenes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "scene_audio_chunks_scene_hash_idx" ON "scene_audio_chunks" USING btree ("scene_id","hash");--> statement-breakpoint
CREATE INDEX "scene_audio_chunks_user_idx" ON "scene_audio_chunks" USING btree ("user_id","last_used_at");--> statement-breakpoint
CREATE TRIGGER "clear_asset_marks" AFTER INSERT OR UPDATE ON "scene_audio_chunks" FOR EACH ROW EXECUTE FUNCTION "clear_asset_marks"();