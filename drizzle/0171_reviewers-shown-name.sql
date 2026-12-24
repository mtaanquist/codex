-- Accounts that joined a review before go by the name others see them by (#2772).
UPDATE "reviewers" SET "display_name" = coalesce(nullif(trim("users"."pen_name"), ''), "users"."display_name")
FROM "users"
WHERE "users"."id" = "reviewers"."user_id";
