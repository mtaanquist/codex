-- The changes feed (sync-changes.ts) asks for an account's rows at or past a sync_xid.
DROP INDEX "chapters_story_idx";--> statement-breakpoint
DROP INDEX "characters_owner_idx";--> statement-breakpoint
DROP INDEX "lore_entries_owner_idx";--> statement-breakpoint
DROP INDEX "notes_owner_idx";--> statement-breakpoint
DROP INDEX "places_owner_idx";--> statement-breakpoint
DROP INDEX "review_comments_thread_idx";--> statement-breakpoint
DROP INDEX "review_suggestions_story_idx";--> statement-breakpoint
DROP INDEX "review_threads_story_idx";--> statement-breakpoint
DROP INDEX "scenes_story_idx";--> statement-breakpoint
CREATE INDEX "character_story_notes_story_sync_idx" ON "character_story_notes" USING btree ("story_id","sync_xid");--> statement-breakpoint
CREATE INDEX "entity_categories_owner_sync_idx" ON "entity_categories" USING btree ("owner_id","sync_xid");--> statement-breakpoint
CREATE INDEX "entity_relationships_owner_sync_idx" ON "entity_relationships" USING btree ("owner_id","sync_xid");--> statement-breakpoint
CREATE INDEX "lore_story_notes_story_sync_idx" ON "lore_story_notes" USING btree ("story_id","sync_xid");--> statement-breakpoint
CREATE INDEX "place_story_notes_story_sync_idx" ON "place_story_notes" USING btree ("story_id","sync_xid");--> statement-breakpoint
CREATE INDEX "stories_owner_sync_idx" ON "stories" USING btree ("owner_id","sync_xid");--> statement-breakpoint
CREATE INDEX "universes_owner_sync_idx" ON "universes" USING btree ("owner_id","sync_xid");--> statement-breakpoint
CREATE INDEX "chapters_story_idx" ON "chapters" USING btree ("story_id","sync_xid");--> statement-breakpoint
CREATE INDEX "characters_owner_idx" ON "characters" USING btree ("owner_id","sync_xid");--> statement-breakpoint
CREATE INDEX "lore_entries_owner_idx" ON "lore_entries" USING btree ("owner_id","sync_xid");--> statement-breakpoint
CREATE INDEX "notes_owner_idx" ON "notes" USING btree ("owner_id","sync_xid");--> statement-breakpoint
CREATE INDEX "places_owner_idx" ON "places" USING btree ("owner_id","sync_xid");--> statement-breakpoint
CREATE INDEX "review_comments_thread_idx" ON "review_comments" USING btree ("thread_id","sync_xid");--> statement-breakpoint
CREATE INDEX "review_suggestions_story_idx" ON "review_suggestions" USING btree ("story_id","sync_xid");--> statement-breakpoint
CREATE INDEX "review_threads_story_idx" ON "review_threads" USING btree ("story_id","sync_xid");--> statement-breakpoint
CREATE INDEX "scenes_story_idx" ON "scenes" USING btree ("story_id","sync_xid");