# Codex - design

A writing workspace for long-form creative work - novels, serials, campaigns, worldbuilding projects that grow across years. Runs in Docker, accessed through a browser. Two ways to use it: install it on a server you control, or sign up on the hosted service run by the project maintainer. Same code either way, same features, MIT-licensed. There is no feature-gated tier; the difference between the two paths is who handles backups, TLS, and updates.

Companion documents:
- `schema.md` - full Postgres schema.
- `roadmap.md` - phased build sequence.

---

## What Codex is

Codex sits between the formal tools that treat writing as a deliverable (Scrivener, Final Draft) and the prose editors that treat writing as a single document (markdown editors, Word). What it adds is structure: a **universe** that holds shared worldbuilding, **stories** that tell specific narratives within that universe, **chapters** and **scenes** that carry the prose, and **characters, places, and lore entries** - cross-referenced, searchable, visible alongside the writing surface without crowding it.

It is not a chat tool. It is not a role-play tool. It is not, principally, a publishing platform - though it exports what you need to take your work elsewhere. The shape is the same whether you self-host or use the hosted service: one shared instance with a number of accounts on it, each user's work scoped to them and private by default, and published pages reachable by anyone (the GitHub model). What differs between self-host and hosted is only who is responsible for the box it runs on, not the model.

## Who uses it

Three types of user shape the product, and in practice they overlap - most people using Codex will be some combination of all three at different moments.

**The novelist** writes long-form fiction, sometimes standalone, often series. They care about prose quality, consistent worldbuilding across books, finding every mention of a character to verify a detail, and recovering a draft from a week ago because the restructure didn't actually work. They protect their flow state and bristle at anything that interrupts it.

**The worldbuilder** may or may not be writing a specific story. What they're building is the world itself - its geography, its histories, its factions, its magic or its science. They want to hold their material in structured form and link it together. For them the stories (if any) are a way to explore the world; the world is the primary thing.

**The TTRPG designer or DM** is running a campaign, writing a setting book, or both. They share a lot with the worldbuilder and some with the novelist - session recaps, NPC journals, faction politics, encounter notes. They want to record canon without being forced into a novel-shaped "story" structure.

Codex does not ask you to pick a lane. It gives you primitives and lets you use them however fits. A novelist's *series bible* and a DM's *campaign setting* map cleanly onto the same concept - a universe with characters, places, and lore, and any number of story-shaped containers drawing from it.

## What it feels like to use

### Starting fresh

You land on your library. It shows the universes you've already created - "The shattered realms," "Tenfold moon" - each with its cluster of stories, plus any standalones. There is a dashed-border button at the top right: *New universe*. You click it, name it *The long cold*, add three sentences of description, and create your first story inside it. An empty scene is already waiting when you land in the writing view: status *outline*, position zero, untitled. You start typing.

### Drafting

Forty minutes in. The editor has underlined - in quiet category colours, dotted not solid - the names of characters and places you've introduced earlier. The first time you type "Hal" in this scene, a faded "den" appears after your cursor; Tab makes it "Halden." An hour later you decide to restructure the opening. Before you rewrite, you open the History tab in the right sidebar and add a manual checkpoint called "before restructure." You rewrite. Two hours after that, you realise the original was actually better. You open the History tab again, click the "before restructure" entry, see the earlier version in the centre column with a blue *Viewing a past revision* banner, and click *Restore*. Nothing is lost; your restructured attempt becomes a new revision in the timeline, still recoverable.

### Coming back

Three weeks later you open Codex. Your library's *Recent* strip shows *Book of ash* at the top - "edited 3 weeks ago." You click in. The scene you were working on is still open. The right sidebar panels you had pinned are still pinned. Your entity underlines are still there. You pick up without orientation.

### Stretching across books

A year later you start *The northern march*, book two in the same universe. You add it as a second story under *The shattered realms*. Alice, Halden, the treaty - all already exist; you don't re-describe them. But in this new book, Alice is seven years older and living somewhere else. You open her entity page; in the *In this book* section (story-scoped, visually distinct with a left accent) you write what's changed for her. Book one's notes are untouched.

### Just writing

The writing experience stands on its own. You sit down to write and the tool gives you a focused editor with your worldbuilding within arm's reach. Nothing appears unbidden: entity autocomplete is local and lookup-based, and the Assistant (the LLM layer, see "AI: the Assistant" below) is off by default, opt-in per account with a per-story mute. A user who keeps it off sees no AI UI anywhere. The ordering was deliberate: v1 shipped with no AI at all, the editor had to be good on its own merits first, and the prose corpus from real use became the calibration material for the assistance that arrived later.

### Turning over a universe

Years in, your universe has grown large enough that you want to share it. You open universe settings, go to Export, and download a markdown archive - a zip of plain markdown files, each with YAML front matter, organised into folders for characters, places, lore, and a subfolder per story. The archive opens cleanly in Obsidian. You hand it to a friend, who reads through it without needing to run Codex at all. Your words have never been trapped.

## Product structure

```
universe
  |-- story (one or more)
  |     `-- chapter (organisational container)
  |           `-- scene (atomic writing unit)
  `-- characters, places, lore entries (universe-scoped; surfaced per story by reference)
```

A few decisions this shape encodes:

**Universe, not "book" or "series.**" The container holds shared worldbuilding, and books or series are subsets of that. A single novel has a universe of its own, implicitly. A series has one universe with multiple stories. A TTRPG setting is a universe with no stories at all, or with an ongoing "campaign" story that accumulates session notes.

**Story, not "novel.**" Form-agnostic. Novels, novellas, serials, short stories, and campaigns all fit.

**Scene, not chapter, is the atomic writing unit.** Scenes own prose. Chapters are organisational. A scene has POV, location, time, status, word count, and an optional summary. Chapters are parents that can be reordered and summarised. This is Scrivener's instinct and it's correct - scenes are the unit of writing.

**Orphan scenes are allowed.** A scene's `chapter_id` is nullable, so you can draft before committing to chapter structure.

**Characters, places, and lore are universe-scoped, surfaced per story by reference.** Alice-at-32 and Alice-at-39 are the same character record, with per-book notes layered on top. Identity lives on the universe; context lives on the story. A story does not own its own entities: its Plan view shows the universe entities it declares as members or mentions in prose, and creating an entity while inside a story simply adds it to the universe and marks it a member of that story.

**Lore categories are user-defined.** Every universe starts with a single "Lore" category; users rename it, delete it, and add as many more as they need - "Factions," "Rituals," "Technologies," "Historical events." Characters and places stay first-class because they have behaviours (aliases, mention detection, POV assignment) the generic lore shape doesn't need.

## The writing surface

The editor exists at two scopes: **story** and **universe**. Both use the same three-column shell - structure on the left, working area in the centre, reference on the right - and the same underlying components. What differs is which views are available and what the components display.

**Inside a story**, the editor offers three views, selected by tabs at the top of the left sidebar:

- **Write** shows the manuscript tree (chapters and scenes) on the left, a markdown editor on the centre column rendered in Literata, and reference panels on the right (pinned entities, universe summary, category catalogues, mentions in this scene).
- **Plan** swaps the left sidebar for a list of the story's entities (the universe entities it uses, grouped by category) and the centre column for an entity editor with fields for summary, body, aliases, story-specific notes, and relationships. Right sidebar shows mentions and relations.
- **Notes** shows freeform notes grouped by pinned and recent, with the same prose-first editor in the centre. Notes can be scoped to the universe, the story, or a specific scene.

**Inside a universe**, the editor still shows all four modes, because the strip is the same four everywhere; **Plan** and **Notes** open at universe scope, while Write and Review resolve to the universe's story list, since both need a story open. One line under the strip says so. A universe doesn't contain prose directly; it contains the worldbuilding that stories draw on. The universe-level Plan is the same entity editor component as the story-level Plan, except it shows every entity in the universe (rather than the subset a story uses) and hides the *In this book* story-scoped section (there's no story context at this scope to define "in this book" against). The universe-level Notes is the same notes component, filtered to notes that aren't attached to any specific story.

This structure - universes as first-class editable surfaces, not just settings containers - is important for worldbuilders and TTRPG designers who may never write a prose "story" but need a full editor for characters, places, and lore. It's also important for novelists adding a character who'll cross multiple books: the natural home for such a character is the universe, not whichever book they happened to appear in first.

The left strip is routes and never changes shape; the right pane is panels about whatever the centre holds, so it changes with the mode. There are five panels, one order, one label each: **Reference** (what the prose or entry mentions), **Comments** (comments and suggestions on this text), **Assistant** (the text read against the story's settings), **History** (versions of what you are editing), and **Notes** (notes on this scene). A panel with no subject on a page is hidden rather than disabled or renamed, because a subject is not something a viewer can be granted; where one panel is left the pane wears that panel's title instead of a one-segment control, and where none is left the pane closes. The strip is a real tablist, so the panels are reachable by arrow keys and announced as tabs. The Assistant panel shows only when the account has the Assistant configured and enabled and the story has not muted it (see `assistant.md` and "AI: the Assistant" below). A command palette (Ctrl+K), which absorbs search and cross-view navigation into one surface, was added later in Phase 7; it is a shortcut to the navigation model, never a substitute for it, so anything reachable only from the palette is a bug. See `design-system.md` for the panel-by-page table and the primitives.

Every page, at either scope, wears one navigation bar: brand, then the path (Library / Universe / Story / Page), then the tools. A crumb opens that place's home, and a place in the path is a menu whose first item goes to the place itself and whose remaining items are that place's own things, settings included. There is no gear and no icon-only destination. Help is a page in that same chrome, reached from the question mark in the tools, which lights up while you are there and takes you back when pressed again; it never opens over the top of your work. See `design-system.md` for the full chrome contract.

### Where the working preferences went

An earlier sketch gave the right sidebar a fourth tab called *Session*: the preferences that change mid-sitting (entity autocomplete, entity underlines, theme, focus mode) plus the day's word count, the daily goal bar and the streak card. The surfaces pass removed it. "Session" named the sitting rather than anything in the pane, and the panel it sat in was not about the document the other panels were about. The working preferences live in the editor's own toolbar and view menu and on the account page; the numbers live in the **Writing sessions** section of a universe's Insights page, universe-scoped, where the rest of the counting already was. The word *Session* does not appear in the product; the chat surface is called **Assistant** everywhere, and the per-story mute lives with that panel.

### Entity mentions

The feature that ties planning and writing together. Each scene is scanned on debounced save for known entity names and aliases. Matches are stored in an index table and rendered live in the CodeMirror editor as dotted underlines in the entity's category colour. Hovering shows a short popover with the entity's summary; clicking opens it in the reference panel or jumps to its entry.

A per-entity `auto_detect_mentions` flag disables matching for common-word names ("Will," "Art," "Rose") where you don't want false positives. Aliases are first-class: Mrs. Fenwick and Alice are the same person, and both trigger the underline.

### Entity relationships

Where mentions are *implicit* links derived from prose, relationships are **explicit** links declared by the user. A character is the parent of another character; a character lives in a place; a place is part of a larger place. Relationships are the worldbuilding equivalent of mentions: they cross-reference entities, but the user enters them directly rather than the system discovering them.

Each relationship has a typed label from a defined set - *parent of, sibling of, rival of, lives in, rules, part of,* and so on - plus optional free-text notes. The relation types ship with sensible built-in defaults (family, social, geography) and can be extended per-universe; a universe about sworn-sword hierarchies or starship crews can add the types that fit it without the tool privileging any particular genre. Direction matters: *parent of* is asymmetric, rendered as "child of" on the target's page; *sibling of* is symmetric, rendered the same on both sides. The free-text label is never user-typed - it's always picked from the defined set, so relationships stay filterable, inverse-renderable, and graphable (the relationship web view shipped in v2.16.0).

Relationships can be scoped to a specific story, so a reconciliation in book two doesn't have to rewrite the universe-level rival relationship that's true across the broader canon. Story-scoped relationships supersede universe-wide ones on that story's pages.

The entity editor shows relationships as a dedicated section below the Description. The Reference panel in the right sidebar shows them alongside the mention-derived "Related" list - relationships in one group, mention co-occurrences in another, visually distinct so the user can tell which links are authored and which are discovered.

### Entity autocomplete

Building on the mention index, the editor also offers completion suggestions while you type. The behaviour is user-configurable through a three-option preference: **off**, **inline ghost-text**, or **popup menu**. Ghost-text is the recommended default for prose - the rest of "Halden" appears as faded text after your cursor when you type "Hal," and Tab accepts it. The popup is a dropdown showing multiple matches with arrow-key selection, more familiar to anyone coming from IDEs. Off disables the feature without affecting the underlines. The three options are exposed because writers genuinely disagree on the best shape, and CodeMirror's compartment-based configuration makes them cheap to switch between.

### History

Every debounced save produces a revision. Manual checkpoints can be added at any time with a short label. Revisions are polymorphic across every editable entity - scenes, chapters, characters, places, lore entries, notes - and surface at three scopes:

- **Per-item** via the History tab in the right sidebar: shows the timeline for whatever is currently open.
- **Per-story** via the History section of story settings: every revision in every scene, chapter, and story-scoped note, across time.
- **Per-universe** via the History section of universe settings: broadens the same lens to every change anywhere in the universe, including worldbuilding entities.

Every revision is kept indefinitely; consecutive autosaves within two minutes coalesce into one row. A selected revision can be previewed in the centre column (with a clear banner indicating preview mode) or restored, which, crucially, creates a new revision on top of the current one rather than overwriting it. Restoration is therefore reversible.

A diff view sits alongside the timeline. Any two revisions can be compared, and a previewed revision is shown as a diff against the current text by default, with insertions and deletions marked inline. It is the same diff component wherever changes need to be shown, including a reviewer's suggested edits (see the review feature in `schema.md`), so it is built once and reused.

### Saved drafts

A saved draft is a named copy of a whole story at one moment, the way a tag marks a commit in a git repository: "this is the first draft, and I always want to be able to go back to it". It is private, and separate from publishing (a published edition is for readers; a saved draft is for the writer). Shipped 2026-11-16 (#812).

- **A total freeze.** A draft keeps the chapters and scenes (text, summaries, status), the story's notes, and the universe's characters, places, and lore with their categories, details, relationships, and this story's notes on them. It is stored as one self-contained snapshot (`story_drafts.content`), not as references to revisions, so nothing that later happens to the live rows or to History can change or break it. Only its name and note can be edited; a writer can delete it outright.
- **Switching is reading.** Opening a saved draft shows it read-only, with a banner, on its own page; nothing on that page writes over the working draft. From a draft the writer can compare the whole story with the working draft or another saved draft (the Compare tab: scenes matched by id, or by `scenes.metadata.fromDraftScene` for one added back, older to newer), compare a scene with the working draft, restore one scene (the replaced text is kept in that scene's History first, so it can be undone), add back a scene deleted since, start a new story from the draft, or publish the draft. There is deliberately no whole-story restore over the working draft: "new story from this draft" is the safe way back.
- **Where it shows.** A drafts crumb after the story's title on Write and on the draft page, a "Drafts" menu on the story's library cover once it has a draft, and a Saved drafts section in story settings for saving, renaming, and deleting. Markdown exports of the story, its universe, and the account carry each draft in its own folder.

### Focus mode

Focus mode, chosen from the View menu on the editor's formatting bar, hides the navigation bar and both sidebars, using `visibility: hidden` on the sidebars rather than `display: none`, so the prose column stays anchored where it was instead of shifting to the new centre of a now-wider grid. The mode doesn't widen the prose - it removes the chrome around it. The content width setting controls how wide the prose column actually is, independently of focus.

### Continuous view

The Write view can also show the whole story as one continuous document: scenes flow together in story order, chapter titles act as section headings, and the sidebar becomes navigation, scrolling to whatever it names. The point is reading and revising a draft the way a reader will meet it. The flow is editable in place (shipped as step 23b): each scene is its own stitched editor autosaving separately, one formatting bar acts on whichever editor is focused, and the caret crosses scene boundaries with the arrow keys. A scene's editor mounts as it nears the visible part of the document (its text shows as plain lines until then), and every editor shares one compiled mention matcher, so a long novel does not open hundreds of editors at once. Whether scene marks render inside the flow is a preference, set at the account level with a per-story override and defaulting to shown; some authors treat scenes as atomic splits that should not interrupt the reading flow. The rendering is driven by `global_position`, so reordering scenes reorders the reading flow.

### Images

Codex is a markdown editor, so an image is just a markdown image. What Codex adds is storage: an image dropped or pasted into the editor is uploaded and kept as an asset, and the markdown points at a path Codex serves rather than at someone else's server. This keeps a universe self-contained, lets images show up in exports, and stops links from rotting. Pasting an external image URL still works when that is what you want; it simply is not stored. Public pages are stricter (#1570): the reading page, a profile bio and anything else a signed-out reader can open render author markdown with `renderPublicMarkdown`, which shows only images Codex serves (`/assets/<id>`) and turns any other image into a plain link labelled with its alt text, so a listed author cannot track readers through an image request. The EPUB build follows the same rule (`renderEpubMarkdown`, #1594): only the images bundled into the book load, and any other image becomes a link, since an edition's EPUB can be a public download. Shelf cards (Browse, the profile shelf, a universe page) show a story's description as plain text (`markdownToPlainText`), since the card is itself one link. Each story can also carry a cover image; in the library and on the public shelf a book without one gets a generated default cover built from its title on a colour the author can change, so the shelf never looks broken. Image files live on disk for self-host and in object storage for the hosted service; only their metadata is in the database. See `schema.md` for the `assets` table. Before an inline image, cover, avatar or badge upload (not the images bundled in a story import), the browser scales a still image longer than 2560 px on its long edge down to that size and re-encodes it as WebP (`src/lib/image-shrink.ts`), keeping the original when the copy is not smaller, when the browser cannot encode WebP, or when the file is a GIF or another animated image. The server accepts and checks uploads exactly as before, so this saves space and bandwidth but is not a limit.

### TODO markers

While drafting you can mark a spot to come back to. Selecting text and flagging it, or typing a line that begins `TODO:`, records a marker that shows as a highlight in the prose and as an entry in a per-story TODO list you can scan at a glance. A marker can carry a short note and be checked off when done. Because the plain-text form is just text, markers survive a markdown export; the structured form (see `schema.md`, `scene_markers`) adds the checkable list and the highlight.

### Listening

A writer can have the open scene read aloud (#1348). The first voice is the device's own, through the browser's speech API (#1751): it runs entirely in the browser, costs nothing, and needs no setup. The player sits under the editor's formatting bar (Listen), with play, pause, stop and previous/next paragraph, and reads the live text in the editor one paragraph at a time (each paragraph as a few short utterances cut at sentence ends, since Chrome's online voices go silent partway through a long one). The voice is a per-device choice kept in browser storage, since voice lists differ per machine, and voices the browser marks as not local (they send the text to the voice's provider) are listed apart and labelled. What is read comes from one pure module shared with the server (`src/lib/speech-text.ts`, #1750): it drops markdown syntax, images, paragraph command markers, `\page` and `TODO:` lines, splits paragraphs, makes one chunk per paragraph (cutting only a paragraph over a caller-given character limit, so an edit changes only its own paragraph's chunks; voice continuity across chunks is left to the provider's request ids), and fingerprints each chunk over the prepared text plus the service, the origin of its address, voice, model, settings and format (so the same voice name on two servers never shares audio), so a formatting-only edit keeps saved audio. The player's paragraph queue is separate from the voice (`src/lib/speech-queue.ts`), so a service voice through the server plugs in as a second backend (below).

Voice settings live on the account (Account > Voice, #1753), separate from the Assistant: one speech service connected with the writer's own key (no instance key): ElevenLabs, or any server speaking the OpenAI-compatible `/v1/audio/speech` protocol at a base URL the writer enters (#1759: OpenAI itself or a self-hosted server; the key is optional, the voice is typed with suggestions from `GET /v1/audio/voices` where the server has it, Test connection reads a short sample to show whether the server streams and takes the chosen format, requests carry at most 4096 characters, there are no request ids so each chunk is read on its own, characters are counted from the text sent and marked estimated, and a local server needs the admin egress setting to allow it, which the refusal names), the default voice (a service voice, or the device voice, whose pick stays per device), model and format (default `eleven_multilingual_v2` at `mp3_44100_64`), a writer-entered price per 1,000 characters and a monthly spend cap (one figure per calendar month across all listening), kept apart from Assistant spend. They are stored in `users.voice_config` (`src/lib/server/tts/settings.ts`); `resolveVoiceSettings` gives playback the decrypted connection.

Listening in a service voice (#1754): when the writer's default voice is a service voice, the player starts with it (a device voice can still be picked in the player). The browser cuts the live text into the same chunks the server would and asks for each by scene id, chunk index and chunk hash (`GET /api/scenes/[id]/speech/[chunk]?hash=&prev=`, refused without the player's `x-codex-speech: 1` header so a cross-site link cannot spend credits); the server cuts the saved scene itself and synthesizes only the chunk at that index when its hash matches, so it never reads out text the browser sends. A mismatch (unsaved edits, an edit after Play, a change of voice settings) is a 409. On a 409 the player reads `/api/speech` again and, when the voice settings changed (another tab), starts the paragraph again with them, once; otherwise it shows "not saved yet". No save is forced and nothing changes in the document. Continuity ids are kept by chunk hash, so a Play after a refusal carries on in the same voice. Only the scene's owner can listen, with their own key and spend. The server streams the provider's bytes straight through (and saves them, see below) with the provider's request id in a header, which the player sends back with the next chunk (up to three, shape-checked) for a continuous voice. The player plays the chunks in one audio element, through Media Source Extensions where the browser can play the format as it arrives, else once the chunk is in, fetches the next chunk while the current one plays, and aborts both on Stop, which closes the request to the service. Spend is per character at the writer's price with a monthly cap: before each request, this calendar month's cost (writer's time zone) plus the chunk's must fit under the cap, checked and reserved under a per-account lock so two tabs cannot both take the last of it (see `speech_usage` in `schema.md`). Without a price the characters are recorded and nothing is blocked. A reservation is kept (counted) when the service may have billed: a stop before it answered, an idle timeout after the request went out, or a 2xx that was not audio; it is freed on a refusal or a request that never arrived. The account Voice page shows this month's characters and cost. Where the browser has no speech API, Listen still shows when a service voice is set up. Provider refusals come back as plain-words messages by error kind, and a stream cut off partway stops the player at that paragraph. Speech requests use a 30-second idle timeout instead of the egress default of ten minutes (five minutes for a server on a private or local network, which may make speech slower than it plays and send nothing until a paragraph is done).

Saved audio (#1755): with an asset bucket set up, each chunk the service reads is saved once it has arrived whole (`scene_audio_chunks`, see `schema.md`; `src/lib/server/tts/saved-audio.ts`), and listening to it again plays it from the bucket with no request to the service and nothing spent, after the same access and hash checks. The stored request id is sent back as on a fresh chunk, so continuity holds, unless it is more than two hours old. A bucket that fails to answer, or a missing object while a bucket migration is pending, makes the chunk afresh without saving and keeps the row. A reply cut off partway, cancelled, or over 32 MB is never saved, and without a bucket nothing is saved. The nightly unused-asset job removes chunks not played for 7 days whose hash is no longer among the scene's chunks in the writer's current voice, model and format (an edited paragraph, a changed voice), queuing their objects for the deferred object sweep; nothing happens on save. Only scenes saved since a chunk was made, or holding a chunk in another voice (`voice_key`), are cut. Deleting a scene, story, universe or account for good takes its saved audio along. Saved audio is derived data: it is not in any export, and a restore that finds an object gone makes that chunk again rather than relying on the backup retention window. Cost estimates are to count only unsaved chunks (`savedChunkHashes`). The admin sets one limit on saved audio per writer (#1756; Admin > Usage & storage > Saved audio, in MB, stored in `app_settings` as `saved_audio_limit` in bytes; empty is no limit, 0 never saves). Before a chunk is made, the writer's saved bytes are summed; at or over the limit the chunk still streams but is not saved, and the reply carries `x-speech-not-saved: limit`, which the player turns into a note. Two chunks made at once can take a writer a little past the limit. The nightly sweep also deletes any chunk not played for 90 days, current or not, so a writer at the limit gets room back over time. A per-writer override, and folding this into plan quotas (#858), wait until needed.

A universe and a story can choose their own voice (#1757), laid over the account's default like Assistant models: story over universe over account (`src/lib/server/tts/scope-voice.ts`, stored as `{ voice }` in `universes.voice_config` and `stories.voice_config`). A choice is the device voice (optionally with a voice name, a hint the player looks for since voice lists differ per device; a device without it reads with its own voice and the player says so) or a voice on the account's speech service (voice id and name plus the service id and its address; never a key, model or format, which stay on the account). A service voice for another service or address than the account's (it changed or was removed) is passed over to the next level, the player says why, and the settings page shows it as a voice from a service no longer used, which the writer can clear. The voice is resolved per scene from its story and universe: `GET /api/speech?scene=` gives the player the service voice, or the device voice's name, and a notice; the chunk endpoint resolves the same way, so a chunk hash made for another voice is a 409 and a changed voice never reuses old audio. The pickers are a Voice section on the universe and story settings pages (autosave), listing the service's voices live through `GET /api/speech/voices`, with a typed voice id as a fallback.
