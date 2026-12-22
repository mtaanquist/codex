-- The session id a page named when its writer agreed to leave the device data, set on the session a sign-out or account deletion ended, so a request still carrying its cookie learns the agreement ended (hooks.server.ts).
ALTER TABLE "sessions" ADD COLUMN "agreed_end" text;
