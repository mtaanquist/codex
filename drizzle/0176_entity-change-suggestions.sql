ALTER TABLE "entity_suggestions" ADD COLUMN "replaces" text;--> statement-breakpoint
ALTER TABLE "entity_suggestions" ADD COLUMN "universe_id" uuid;--> statement-breakpoint
ALTER TABLE "entity_suggestions" ADD COLUMN "seen_in" text;--> statement-breakpoint
ALTER TABLE "entity_suggestions" ADD COLUMN "client_id" uuid;--> statement-breakpoint
ALTER TABLE "entity_suggestions" ADD COLUMN "from_name" text;--> statement-breakpoint
ALTER TABLE "entity_suggestions" ADD CONSTRAINT "entity_suggestions_universe_id_universes_id_fk" FOREIGN KEY ("universe_id") REFERENCES "public"."universes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entity_suggestions" ADD CONSTRAINT "entity_suggestions_client_id_oauth_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_clients"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "entity_suggestions_universe_idx" ON "entity_suggestions" USING btree ("universe_id","status");--> statement-breakpoint
CREATE INDEX "entity_suggestions_client_idx" ON "entity_suggestions" USING btree ("client_id");