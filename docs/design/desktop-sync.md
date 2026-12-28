# Syncing a local library with a server

Design only (#1768). Nothing here is built, and the desktop app does not need it: a library lives on one computer or on a server, and a library file (#2975) moves it from one to the other.

## The question

A writer has a library in the desktop app and an account on a Codex server, and wants the same writing in both: the desktop at home, the browser on a phone or another computer. One writer, several places, never two people at once.

Someone who only wants the desktop app to work without a connection does not need this. The app opened on a server already keeps writing through the offline layer of v5.0.0 (`design.md`, Offline writing).

## What any answer has to keep

- No text is lost or overwritten without the writer choosing. Two changed versions of a scene both survive.
- Only what the writer made travels: scenes, chapters, entries, notes, reviews, their History, images. Mentions, word counts, search data and summaries' staleness are worked out on each side.
- Keys, passwords, sessions and publications stay where they are.
- It works against a self-hosted server with what `compose.yaml` runs today.

## Options

**ElectricSQL.** Streams rows from Postgres to clients, PGlite included. It covers one direction only: writes go through an API of our own, which is the half with the conflicts. The server would need one more service and logical replication.

**PowerSync.** Streams from Postgres to SQLite on the client. The desktop library is Postgres, so the app would hold a second copy of everything in SQLite, or be rewritten on it. The server again needs one more service and logical replication, and the free self-hosted edition is source-available rather than open source.

**A library file now and then.** Built already (#2975), but it replaces a whole library. Merging two of them row by row is a sync without the record of what changed since the last time, so it could not tell a deleted scene from a new one.

**The sync Codex has.** `GET /api/sync/changes` already tells a device what changed since its last visit, deletions too, and `POST /api/sync/ops` with the normal scene save already takes a device's changes, each at most once, with a scene changed in two places kept as a conflict copy. Browsers use both today.

## Recommendation

Build on the sync Codex has, with the desktop library as one more device. Both services above would replace the half that works and leave the hard half to us.

How it would go:

1. **Connect.** From the library, sign in to a server in the browser and hand the app a token of its own, as a connected app gets one (the MCP endpoint's OAuth). It can be revoked on the server like any connected app.
2. **Start from one side.** The library is sent to an empty account, or an account is fetched into an empty library, as a library file. Both sides then hold rows with the same ids, which everything after relies on. Two libraries that both have work are not merged; the writer picks one to start from and imports stories from the other by hand.
3. **Down.** The worker asks the changes endpoint on a timer and writes the rows it gets, except a row that changed locally since it was last sent.
4. **Up.** The library records each change it has not sent, in the transaction that makes it, in the way the `sync_stamp` trigger already stamps rows. The worker sends them in order. Scene text goes with the fingerprint of the text the server last confirmed, so the existing check finds a scene changed in both.
5. **Conflicts.** The server keeps the refused text as a conflict copy, the writer chooses in "Changed elsewhere", and the choice syncs down like any change.

## What is missing today

- The changes endpoint sends what the offline copy shows, not every column. It has no History, saved drafts, entry galleries, images, arcs, series or settings.
- The ops cover chapters, scenes and reviews. Entries, notes, relationships, stories and universes have no op, and entries and notes have no conflict copies on the server.
- Both sides must be at the same schema. A desktop app and a server update at different times, so the endpoint needs a version, and an app that is ahead or behind has to wait and say so.
- History merges by row (every row has its own id), but "restore" and the pruning of old autosaves need a rule for rows that the other side already dropped.

That is most of the authored tables, each with its own rule. An honest guess is a milestone the size of v5.0.0, and the same kind of review effort, since every mistake is a lost text.

## Before building it

Ask whether the app on a server, with its offline writing, already does what the writer wants. It gives the same writing everywhere and no merge at all. What it lacks is full work without a connection: planning, entries, images and the Assistant with a model on the same computer. Widening the offline layer to those helps browsers too, and each step of it (an op for entries, an op for notes) is a step this design needs anyway.

So the order would be: more kinds in the ops and changes endpoints first, for browsers; the desktop library as a device second, if there is still a need.
