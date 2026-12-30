# The Assistant (LLM integration)

Status: Phase 9, shipped (status reconciled 2026-07-29; the universe-wide
enrichment pass and character arcs followed on 2026-11-18, #845 and #846). The gateway
(`src/lib/server/llm/`), the account settings page, the chat tab, inline
co-author and continuation, the reviewer role, the admin egress panel, the
per-story mute, and the background jobs with their activity cards are all
merged. The "Frontend wiring map" at the end records where each surface
landed. The tools the Assistant calls are also offered to outside apps over
an MCP endpoint (#1175, 2026-11-21; see "The same toolbox over MCP"), with the
exceptions listed there. v4.1.0 added an embeddings model of the writer's
own choosing (account settings, off by default), a per-universe search index
of the writer's stories built with it, search by meaning in the command
palette, the `search_passages` tool for the Assistant and outside apps, and
passages that describe an entry in "Suggest details". The design intent below still holds and the shipped code matches
its shape; where the text speaks of the work in the future tense, read it
as the rationale that produced what is now built. Numbers and prompts
marked TODO remain placeholders to calibrate against a real prose corpus.

The feature is named the Assistant throughout, in the UI and the code. "AI"
and "LLM" describe the mechanism; the Assistant is the thing the writer
talks to.

## Why this is deferred, restated

The roadmap is emphatic that building the LLM layer early is the most
tempting wrong move on the whole project. Two reasons stand: the editor and
planning surface have to be good on their own first, and the prose that
emerges from real use is the best calibration material for context assembly
and prompts. This document does not change that. It exists so that when the
work is taken on, the shape is already argued out and the reserved schema
columns fit.

## What the Assistant is, and is not

- A writing aid, not a general-purpose chat tool. The rubber-duck role is
  there to help the writer think about their work, not to answer arbitrary
  questions.
- Not a role-play tool. No character impersonation in UI or schema.
- Opt-in, off by default. Enabled at the account level (configure an
  endpoint, flip the master toggle on); once on, stories inherit it and can be
  muted one at a time. A writer who never opts in sees no Assistant UI
  anywhere: no tab, no editor decorations, no menu items, nothing. See
  "Gating and discoverability" below.
- It proposes; the human commits. The Assistant never silently changes
  authored content. Every write it makes is presented as a preview, a
  confirm, or a suggested edit the writer accepts or rejects. See "Writes
  are suggestions" below.

## Gating and discoverability

The Assistant is invisible until the writer asks for it. This is a hard rule,
not a soft default: a writer who has not opted in must see no trace of the
feature, the same way the asset-backed features (cover, edition downloads,
avatar upload) hide entirely when no storage bucket is configured.

Enablement lives at the account level. There are two account-level conditions
and one per-story refinement:

1. Configured: an endpoint is set on the account. If not, there is no
   Assistant anywhere - no tab in the right sidebar, no "Ask the Assistant" on
   the editor right-click menu, no "Review this scene/chapter" on the
   left-sidebar menu, no continuation ghost-text, no suggested-prompt chips.
   The only Assistant surface is the account settings section where the writer
   configures an endpoint. Everything else is absent from the DOM, not merely
   disabled.

2. Account master toggle (the kill switch): a single account-level on/off.
   Off means the Assistant is dark everywhere, instantly, regardless of any
   per-story state, while the endpoint config stays saved - the point of a
   kill switch is to go dark without tearing down the setup. The writer flips
   it on once (this is the opt-in), and kills or re-enables from the same
   account settings section.

When both hold (configured, and the account master on), the Assistant is live
across the writer's stories by default, with no per-story flipping. This is
live inheritance through the `storyPreferences` pattern, not a value copied
onto each story at creation: a story with no override follows the account.
Copying at creation would break the kill switch, since a later account-off
would leave each story carrying its own stale `enabled` value and the
Assistant would stay live on them.

3. Per-story mute: a story can override to disabled, muting the Assistant for
   that one book. The override only ever subtracts - the account master stays
   the kill switch, so a per-story setting cannot light the Assistant up when
   the account is off. On a muted story the editor and menu surfaces hide, but
   the Assistant tab stays as the un-mute switch. The mute also keeps the
   story's prose out of universe-wide work started from elsewhere (the
   universe outline and tools, universe continuity, enrichment, character
   arcs), through one condition, `storyAssistantOn()` in `universe-scope.ts`
   (#975).

Concretely: the in-editor and in-menu surfaces (right-click "Ask the
Assistant", left-menu review items, continuation, co-author) require
configured AND account-on AND this-story-not-muted; the Assistant tab
requires configured AND account-on (it is the per-story on/off). When the
account is unconfigured or the master is off, even the tab is gone and the
writer manages the Assistant from account settings. The gate is checked
server-side (the surfaces are not rendered) and reflected in the layout data
the pages already load, so a dark Assistant ships no client code paths a
curious user could trip.

### The kill switch as a prominent control

The account master toggle is not a small checkbox buried among model
settings; it is the prominent, self-explaining control at the top of the
account Assistant section, modelled on the pattern browsers have adopted for
their own AI features (Firefox's "Block AI enhancements" panel is the
reference). It carries, in plain language:

- what turning it on does: the Assistant becomes available, and the content
  it needs (the prose, entities, and lore in scope) is sent to the endpoint
  the writer configures. This is the privacy disclosure (see "Privacy" below)
  and it sits here, on the switch, not in fine print.
- what turning it off does: every Assistant surface goes dark immediately,
  everywhere, across all stories, while the endpoint configuration stays
  saved so it can be turned back on without re-entering anything.
- the current state and the default: off until the writer opts in.

The point is that the writer is never surprised about whether their work is
leaving the instance. The switch that controls it also explains it, in the
place they would look to change it.

## Configuration: bring your own key

Codex ships no bundled model. The writer either picks a provider preset
(Claude, ChatGPT, Gemini, DeepSeek, OpenRouter; the preset prefills and owns
the endpoint URL) or configures a custom OpenAI-compatible endpoint: Ollama
on a local machine, a hosted API, a self-hosted vLLM. Two adapters sit behind
the gateway's Provider interface: the OpenAI-compatible one (custom endpoints
and every preset except Claude; Gemini and DeepSeek ride their compatibility
layers) and a native Anthropic adapter speaking the Messages API. The config
carries a provider discriminator (default 'custom' for configs that predate
it) and the gateway picks the adapter from it. Each adapter carries its own
side of the wire: the Anthropic one maps the per-role tuning onto adaptive
thinking and effort and marks the prompt cache (five minutes, or an hour when
the account's `cacheTtl` says so); the OpenAI-compatible one
sends the per-role temperature (near-greedy decoding for the review passes,
which quote the text they edit) and drops the thinking a local reasoning
model emits inline, in `<think>` tags or a separate `reasoning_content`
field, so the scratchpad never reaches the transcript.

The Claude provider can also run a web search itself, off unless the account
turns it on and then only on a universe flagged as an established published
setting: canon is the thing a search settles that the writer's own notes
cannot. A review pass with the fact-queries category, on a story the writer
owns, is the exception and may search in any universe (#2274, see the
category lines below). The adapter attaches Anthropic's `web_search` server
tool (the dated 2026 variant on the models that carry it, the original
elsewhere, capped at five searches a turn); the search runs on Anthropic's servers and the answer
returns as ordinary content, so Codex's tool loop never touches a raw web
result and the only outbound traffic from the server is still the request to
the configured endpoint. Each search also bills a flat fee
(`WEB_SEARCH_FEE_USD`, $10 per 1,000), counted in usage cost; the spend cap
holds back the fee for five searches, plus a 10k-token allowance per search
for results, before each searching request. The API cannot limit result size
and reports usage only when a request ends, so a searching run can end over
the cap; each searching request logs its reported input against that
allowance (`assistant.usage.search`) so the figure can be tuned (#1560). No other provider has an equivalent Codex can declare,
but an OpenAI-compatible endpoint with a search switch of its own reaches the
same place through `extraParams` below.

A Codex-side search tool is not a deferred item: it is ruled out. Holding a
search key, calling a search API, and feeding raw web text into a loop that
holds `suggest_edit` would give up all three properties above, and asking the
endpoint to search covers the use case without any of it.

Codex cannot keep up with how every OpenAI-compatible server spells its own
switches, so the config carries an escape hatch: an `extraParams` object,
account-wide and per role (the role's laid over the account's, key by key),
merged into the body the OpenAI-compatible adapter sends. The writer pastes
whatever their server documents - a flag that turns reasoning off where the
llama.cpp `chat_template_kwargs` spelling does not fit, sampler settings
Codex has no field for. It is stored config only, never client input at
request time, and the fields the adapter owns (model, messages, max_tokens,
tools, tool_choice, stream, stream_options) are refused on save and stripped
on read, so nothing stored can break the wire contract the response parser
depends on. Reply length is configurable the same way, as a per-role
`maxTokens` that overrides what the surface asks for.

Both adapters report why the model stopped. A reply cut off at the token cap
is unusable - its text stops mid-sentence and its tool-call arguments stop
mid-JSON, which can parse into a plausible but wrong edit - so the agent loop
never runs tool calls from one. It retries the round with double the room and
fails the round loudly if that is still not enough.

A note we should not gloss over: a Claude Pro or Max subscription is a
Claude.ai consumer plan, not an API credential. There is no supported path
for a third-party app to make completion calls on a user's subscription;
those plans drive Claude.ai and Anthropic's own first-party tooling. An
Anthropic user configuring the Assistant supplies an API key from the
developer console, billed as API usage, separate from any subscription. The
config UI should say so plainly so nobody pastes a subscription expecting it
to work.

### What is stored, and where

The reserved `users.llm_config` and `stories.llm_config` jsonb columns hold
this. They exist now and are inert (`{}`) in v1.

- `users.llm_config` holds the per-account configuration: the master `enabled`
  toggle (the kill switch), endpoint URL, API key, a model-per-role mapping
  (continuation, co-author, reviewer, utility, chat; utility covers the
  background work - summaries, entity extraction, recaps), a tool-call budget
  (the maximum tool calls the Assistant may make in one turn), the per-role
  tuning map (thinking, effort, temperature, reply length, extra request
  parameters), and the account-wide extra request parameters. The key is
  encrypted at rest using the existing AES-256-GCM helper in `crypto.ts`
  (keyed from `APP_SECRET`, already used for the SMTP password and the TOTP
  secret), stored as an encrypted string inside the jsonb the same way the
  SMTP password is. A blank key on save keeps the stored one.
- `stories.llm_config` holds per-story overrides, merged over the account
  config at request time. The override is model selection and a per-story
  mute (`enabled: false`); not a second endpoint, key, or tool budget. The
  merge follows the preference-layering pattern already shipped
  (`storyPreferences`): a story with no `enabled` override inherits the
  account master (so a story is on by default once the account is on), and
  "use my account setting" clears the override by deleting the jsonb key. A
  per-story override never overrides the account kill switch upward - account
  off is dark everywhere.
- `universes.llm_config` holds `{ models }` only (#1266). Models resolve role
  by role, most specific first: story, then the story's universe, then the
  account (`scopeModels`, `layerModels`, `resolveLlmConfig(db, userId,
  scope)` where scope is a story id or `{ storyId?, universeId? }`). Work
  with no one story (universe chat, `/enrich`, the library's "Suggest
  details", character arcs, universe continuity) passes the universe. A
  role's tuning, the endpoint, the key, prices and context windows stay the
  account's. Both levels are set from an Assistant section on the universe's
  and the story's settings (`ScopeModels.svelte`), shown once the Assistant
  is set up; the mute stays per story. These picks are kept per Assistant
  profile (`llm_config.byProfile[profile id]` on the universe and the
  story), and so is the model a chat picked with the composer's model chip
  (`assistant_chats.settings.model`, stamped with `settings.profileId`): under
  another profile the chat runs on the usual model, and switching back brings
  the pick back. The chip's effort row saves only the effort (`PATCH { effort }`, merged
  into the stored settings), so a stale tab cannot put back an old model
  (#2511).

The connection itself (provider, base URL, key, what is known of the
models, tested capabilities, cache lifetime, web search, extra request
settings) lives on a **connection profile** (#2412, `connection_profiles`,
see schema.md): the Assistant, embeddings and narration each point at a
profile of their own type (`users.*_profile_id`), and switching profiles
clears nothing, since the picks are kept per profile id
(`llm_config.byProfile`). Profiles are made and edited on Account >
Connections; each use picks one with `ConnectionPicker`. A profile's provider
is fixed; its base URL changes as its own confirmed step, which drops the key
and what the old server reported when the server changes (`updateProfile`). Migration 0158
carried every configured connection over; the old keys above stay, unread,
for one release. `#lib/server/connection-profiles.ts` lists, creates,
updates, duplicates and deletes profiles and resolves a use's profile with
its key; no view and no tool ever carries the key.

Configuration lives in the account settings (a new Assistant section) and,
for the per-story pieces, in story settings next to the existing editor
overrides. A "test connection" probe mirrors the SMTP relay's
test-email button: send a trivial completion and report success or the
error.

### Embeddings model (#1784)

Semantic search (#1176) needs an embeddings model, bring-your-own like the
chat model. The connection is an Embeddings profile (#2416,
`users.embeddings_profile_id`): a provider (`openai`, `voyage`, or `custom`),
base URL, encrypted key, and per model a price the writer types and the
vector size the last test found. The use keeps `enabled` (off by default) and
`autoIndex` under `users.llm_config.embeddings`, and the model picked for each
profile under `llm_config.byProfile[profile id].model`; one SQL fragment
(`embeddingsSource`) feeds the parser `readEmbeddings` in
`#lib/server/llm/embeddings/config.ts`. It has its own profile because the
Assistant's provider may have none (Claude does not). Nothing runs while the
Assistant is off, since the switch promises nothing reaches a model. A save
of the Embeddings form posts the profile it was shown for
(`embeddingsShownProfile`) and is refused with a 409 once another is in use.

Every change of the Embeddings profile in use, its base URL or its model goes
through `embeddingsChange` on the account page: it stops running index jobs
(`cancelEmbeddingsJobs`) and answers with a notice that says whether the
index is now out of date or current (`embeddingsMove`), or that embeddings are
not set up yet. The page asks one plain question before each such change (a
pick of another profile or none, an add in use, a base URL change or delete
of the profile in use, a new model): running indexing stops, and on another
model or server search needs a new index (`#lib/embeddings-switch.ts`). The
index stays keyed by model and server (`embeddingsServer`), not by profile, so
two profiles on one server share it and switching back makes it current
again.

One adapter (`#lib/server/llm/embeddings/openai.ts`) speaks the OpenAI
`/v1/embeddings` shape, which OpenAI, Voyage AI, Ollama, LM Studio and LocalAI
all serve. It sends only `model` and `input`, and reads usage from
`prompt_tokens`, or `total_tokens` where that is all the server reports
(Voyage). `embed(db, userId, texts, { meter, storyId, signal })` in
`#lib/server/llm/embeddings` is the one entry point: it refuses with
`EmbeddingsDisabledError` unless ready or when `storyId` names a muted story,
batches 64 texts a request through the egress guard, retries with the gateway's
rule (`retry.ts`), logs one usage row per request (role `embeddings`, price
stored, tokens null when the server reports none; the connection test is not
logged), and checks and records a passed `SpendMeter` the way the gateway does,
so a background job counts against the account's spend cap. It returns `{ model,
server, dimensions, vectors }`, where `server` is the provider and endpoint
origin (`embeddingsServer`); vectors from another model, server or size are not
comparable.

### Search index (#1785)

A universe's first index can start on its own (#2185). It is the writer's own
setting, "Index universes automatically" (`autoIndex` in
`users.llm_config.embeddings`, a check box on the Embeddings form): turning it on
is their consent. It is stored as on when embeddings settings are saved for the
first time (no `embeddings` key yet), unless that save turns it off, and reads
as off when absent, so writers who set up embeddings before it existed keep
indexing by hand until they turn it on. Nothing guesses what those writers meant
by the universes they left unindexed. `startAutoIndex` in `scene-index.ts`
decides, and two callers ask it: `reconcile-embeddings` every five minutes, for
each universe `universesToAutoIndex` finds (a writer with the setting on and
embeddings ready, a live universe with scene text in a live, unmuted story of
theirs, no `embedding_indexes` row, and not on the writer's deleted list; a rule
kept in `autoIndexWithinTotal` then passes each candidate that alone is over
`EMBED_CONFIRM_TOKENS`, which is claimed to wait for the writer as below and is
left out of the total, and passes the others only while together they come to
at most that, counted as the estimate counts them; over it none of those start
and each reads "Waiting for you: select Index" until the writer indexes enough
of them by hand),
which covers a first scene and the setting turned on for universes written
before; and `runImport` (`queueAutoIndex` in `jobs.ts`), so an imported book
starts at once. The sweep alone would be enough; the import call only saves the
wait. Its cost each sweep: one query finds the candidates (stopping at each
story's first scene with text), and only if there are any a second one reads
every scene body of each candidate universe (length, the text check and the
passage lookup). When the total rule holds universes back, the sorted ids of
that set go in `users.llm_config.embeddingAutoIndexHeld` (written with `skip
locked`, so the sweep never waits on the row; a busy row is only counted again
next time), and while a writer's candidates are exactly that set they are not
counted again. So a writer who never acts costs one cheap query per sweep, and
the count runs again only once a universe joins or leaves the set (its first
text, or one indexed, deleted, trashed or muted); text that grows or shrinks
inside the set does not, so a held universe that grows past
`EMBED_CONFIRM_TOKENS` stays held rather than claimed to wait (both wait for
the writer's Index, which shows the estimate). `embeddingIndexStatus` reads the
same ids to mark those universes `held`, so the account page tells them apart
from ones the next sweep will start. `startAutoIndex` adds the index row under the users
row held `FOR SHARE` (giving up after two seconds, for the next sweep), after
checking the setting is still on, the settings still match the estimate's and
the universe is not on the deleted list, then queues the universe job with the
estimate's settings as `expect` and `autoClaimedAt`, the `created_at` the claim
wrote. A universe with nothing left to read (a story moved in from an indexed
universe keeps its passages) is claimed and queued all the same, and its job
only records the index as finished, so the sweep does not meet it again. A
first index above `EMBED_CONFIRM_TOKENS` gets the row but no job, so it reads as
`partial` with Continue, which shows the estimate first (with nothing indexed
yet: "Nothing indexed yet. Select Continue to start."), the same hand-back
upkeep uses. Before an automatic job runs, the worker (`autoIndexHeldBack`)
checks whether the index row still has `autoClaimedAt`. Index or Continue on
the account page moves `created_at` (`enableEmbeddingIndex`), and the writer's
job cancels an automatic one still waiting (`queueEmbeddingsIndex`); one that
already started, or slipped past the cancel, sees the moved row and runs as the
writer's, with no further check. A row that is gone (Delete index since the
worker looked) stops the job with a reason, so it sends nothing; the worker
reads the row once more just before stopping, and runs the job as the writer's
if Index put it back meanwhile (their job joins the active one and they are
told it carries on). A known limit: an Index that lands between that last read
and the stop still sees "carries on" while the job stops, and the universe then
reads `partial` with Continue. Otherwise,
after the `expect` check (so a model change is reported as one), it hands the
universe back as `partial` when the writer turned the setting off since, or a
long story landed and it is now above `EMBED_CONFIRM_TOKENS`, settling the job
as failed with a reason that points at Search index. The row is what makes each
universe start on its own at most once: one stopped, capped, cancelled by a
settings change, or waiting stays with the writer. A queue that refuses the job
takes the row out again, matched on the `created_at` the claim wrote (so a row
the writer turned on meanwhile stays), and the next sweep tries again. Delete
index is an explicit choice, so it is kept: it records the universe in
`users.llm_config.embeddingIndexDeleted` (a jsonb array of ids, pruned of
universes that no longer exist; written before the rows go, so a start holding
the users row either lands first and is deleted or sees the mark), and the
route cancels the universe's jobs again after the rows go, for one an automatic
start queued in between. Those universes show as state `deleted` on the account
page ("Not indexed. It will not be indexed on its own. Select Index to build
it." while the setting is on, plain "Not indexed." while it is off), and Index
takes the universe off the list again. Every write that touches both takes the
users row before `embedding_indexes`. A model or server change does not start
anything: those universes read "Indexed with another embeddings model or
server" until the writer indexes them again. Each universe in the sweep is
tried on its own, so one that fails does not stop the rest.

The writer can also index a universe from the Search index list under
Embeddings on the account page (`POST /api/assistant/embeddings-index`, which
first answers `estimate: true` with the scenes, tokens and, given a price, the
cost; the page asks before indexing above `EMBED_CONFIRM_TOKENS`, 50,000).
The universe's own page (Details) offers the same Index or Continue for that
one universe, with a status pill, to its owner while embeddings are ready
(#2217); both pages share `SearchIndexFlow` (`#lib/search-index.svelte.ts`).
`indexScenes` in `#lib/server/llm/embeddings/scene-index.ts` cuts each scene
into passages of up to 1,500 characters at paragraph and then sentence
breaks (`chunks.ts`; a passage of at least 750 characters also ends after
any paragraph whose own hash picks it, about one in four, so an edit moves
only the cuts near it rather than every later one), keeps the vector of any
passage whose sha256, model and server are all unchanged, embeds the rest
about 64 at a time across one story's scenes,
and replaces the scene's rows in one transaction that refuses to overwrite
rows read from a later save. It only reads scenes. Trashed scenes lose their
rows; muted stories and other writers' stories are never read.

Jobs run on `embeddings-index` (exclusive, one per writer at a time, the
Assistant's expiry and heartbeat). A universe job, the writer's or one
started on its own, shows in Background jobs (kind `embeddings`) and, when it reaches the end, records the
model and server in `embedding_indexes`. That row (one per writer and universe)
means the index is on, whether the writer turned it on or it started on its
own (see above): it holds the model and server of the last full index and
`completed_at`, which is empty while a full index runs or after upkeep hands the
universe back. Search by meaning and `search_passages` are offered only for a
universe whose row is complete on the current model and server
(`passageSearchReady`). From then on a scene save queues the story's upkeep a
minute later (`queueStoryEmbeddings`), and `reconcile-embeddings` every five
minutes queues any story that has fallen behind. A model change stops the upkeep
until the writer indexes the universe again, since a full re-embed is a cost
they should see first. A move to another server (a new provider or endpoint
origin, see `embeddingsServer`) is the same as a model change, since another
server may give other vectors under the same model name: `scene_chunks.server`
and `embedding_indexes.server` record the server beside the model, every reader
compares both, and nothing is deleted on a save, so going back to the old model
and server makes the index current again and a full index on the new one
replaces the rows. An empty custom base URL is "not set up", not a server
change. The saved key is bound to the server it was saved for (`keyServer`) and
is never sent to another; it comes back into use on a return. A run passes its
model and server to `embed` (`expect`), which refuses to send once the settings
moved, and any change of the Embeddings profile in use, its base URL or the
model cancels the writer's running and queued index jobs, as does a save that
leaves embeddings not ready (turned off, or the custom base URL emptied), and
the reply says so (see Embeddings model above). Each write of a scene's rows,
and the record of a finished index, also reads the users row `FOR SHARE` and
checks the model and server against the run's, so a run that finds them
changed mid-way stops; a change that committed while it waited may still read
the profile as it was, which the writer's own cancel and the next check catch.
The reply says when a finished index was made with another model or server,
or that it is current. Starting a full
index clears `completed_at`, so one that stops early reads as not finished.
Upkeep that would send more than `EMBED_CONFIRM_TOKENS` (a long story pasted or
imported) or that reaches the spend cap clears `completed_at` instead, handing
the universe back to the writer with an estimate, so the sweep cannot spend a
cap's worth every five minutes. Delete index (on the account page, also while a
run is going) cancels the universe's jobs, and the index row is held `FOR SHARE`
while a scene's rows go in, so no rows outlive it. A run stops at the job's
spend cap (through `jobSpendMeter`), when embeddings or the Assistant go off, or
on an endpoint that keeps failing; the job then settles as failed and the list
says how far it got. Upkeep jobs show nowhere and notify nobody.

`nearestChunks(db, userId, { universeId } | { storyId }, { model, server, vector
}, limit)` is the query the search features build on: exact cosine distance over
the writer's own live, unmuted stories in a universe they indexed, comparing
only passages of the query's model, server and vector size. It returns the
passage text with its scene, story, titles and distance. The query vector comes
from `embed(db, userId, [text])` with no `storyId`, since a query is not story
text.

### Search by meaning (#1787)

The command palette searches by meaning inside a universe the writer has
indexed. Opened on a story or universe page, it asks `GET
/api/search/meaning?story=` (or `?universe=`) whether that universe is ready:
embeddings ready and a finished index on the current model and server (a partial
index or one on another model or server does not count; `passageSearchReady`,
shared with the passage search tool). Only then does it show a Words / Meaning
`.seg` beside the search box, and it opens on Words every time. In Meaning mode
typing sends nothing; Enter posts `{ universeId, query }` (at most 500
characters) to the same path, under the Assistant's rate limit. The endpoint
embeds the query once (`embed` with no `storyId`, so the usage row has no
story), asks `nearestChunks` for each scene's nearest passage (`onePerScene`),
and returns up to 10 scenes with the passage (`searchByMeaning` in
`#lib/server/search-meaning.ts`), each linking to the scene. Embeddings switched
off, a key that can no longer be read and a failed endpoint each come back as a
plain message in the palette. No spend meter is passed, so no spend cap applies
to this search; the Assistant's rate limit bounds it instead. The embeddings
request ends when the palette's request closes, and at the latest after 30
seconds (`PASSAGE_EMBED_TIMEOUT_MS`). Only the writer's own live, unmuted
stories are searched, as `nearestChunks` guarantees.

### Passage search tool (#1788)

`search_passages` (`llm/tools/passages.ts`) is a read tool in the shared
toolbox: it embeds the query with `embed` (no `storyId`) and returns
`nearestChunks` for the call's universe, or the focus story under
`toolScope.storyOnly`. `seriesId` narrows it to one series and `beforeStoryId`
to the books of that story's series before it; with neither, an in-app
session on a book leaves out the later books of its series (see Book series). Its registry entry carries `needsIndex`, so it is offered
only where `passageSearchReady` holds: embeddings ready and a completed index on
the current model and server in that universe (the gateway asks for the turn's
universe; the MCP endpoint asks once per request for any of the writer's
universes, since an app names its universe per call). The handler checks the
call's universe again and answers with a plain refusal when there is no index,
so a stale tool list cannot reach a universe without one. The embedding request
is logged as usage (role `embeddings`) and, on a background run, recorded on the
run's `SpendMeter` (the gateway hands `req.meter` to the tool context);
`EmbeddingsDisabledError` and `SpendCapError` come back as the tool's answer,
and a cap hold stops the run at its next request as any cap does. Output is
bounded: `limit` 1 to 20 (default 8), each passage at most 1,500 characters, the
query at most 1,000. Passages are the text as last indexed, so the description
tells the model to read the scene before quoting or editing. The `minimal` tool
profile leaves it out. An endpoint's failure reaches the chat model as a fixed
message (the detail is logged), since its text may say more than the writer
meant to send another provider; the EmbeddingsKeyError text, which is ours,
comes back as the tool's answer on both surfaces. On the MCP endpoint it has a
budget of its own (`PASSAGE_CALLS_PER_MINUTE`, 30 a grant and 60 a writer, as
tight as search by meaning in the app) and its own call gate (`passageGate`, one
at a time per writer, many in the process), so a slow embeddings endpoint never
holds the places of the writer's other reads or another writer's searches. All
of its database work takes a place on the reading gate, so outside apps keep to
their share of the pool however many searches wait on their endpoints: the
access checks and the index check, `embed`'s settings reads (its `slot` option),
the usage row, and the `nearestChunks` read. The embeddings request itself holds
no place and has a 30 second deadline (`PASSAGE_EMBED_TIMEOUT_MS`). Each of the
search's own reads checks again that the app is still connected with read
access, access for outside apps is still on and the universe is the writer's (a
refusal reads as an unknown universe), and the final read also checks that
embeddings are still ready (`PASSAGES_OFF` if not). The usage row of a request
already paid for waits for its place as long as it takes (a patient call on the
gate), and once the query is paid for, a full reading line answers "Too many
calls at once" without giving back the call's budget, so paid requests never
exceed `PASSAGE_CALLS_PER_MINUTE`.

### Related passages in review passes (#2186)

Review passes send passages from other scenes when the universe's index is
finished on the writer's current model and server (the same check as
`relatedPassages` in `enrich-context.ts`, which the review reuses through
`reviewRelated` in `scene-review.ts`).

- A scene pass (`reviewOneScene`, inline or in a story run) sends them only when
  it can raise continuity: the general pass, or any pass with the lore category
  (`reviewTiers(categories)` is undefined). A spelling or prose pass is told to
  stay inside its categories, so it sends none and embeds nothing. It embeds the
  scene (`sceneRelatedQuery`: title, summary, then the opening of the body, at
  most 2,000 characters) and adds the closest passages from other scenes after
  the review instruction, within a quarter of the context budget
  (`relatedBudgetTokens(contextBudgetTokens(window))`). When that is less than
  one whole passage (`MIN_RELATED_TOKENS`, a small context window), the pass
  asks for none and embeds nothing.
- A continuity confirm round (story, universe, and the cross-scene pass of a full
  review) embeds the suspected contradiction and adds passages from scenes other
  than the ones involved, within what the scene bodies leave of the survey
  budget after the block's heading and closing line, at most a quarter of it.
  When that is less than one whole passage, the round asks for none. At most one
  request per candidate (`MAX_CANDIDATES`, 24); the survey sends none.
- Where: the whole universe, except for a story in the owner's standalone
  universe (`universes.standalone`), which holds unrelated one-off stories: there
  the search keeps to the story (`relatedWhere`), and a universe pass over the
  standalone universe sends none. Only the writer's own live, unmuted stories are
  indexed and searched (`nearestChunks`). A review takes one passage per scene
  (`onePerScene`), leaves the scenes in the request out in SQL before the
  candidate limit (`excludeScenes`), and uses only passages embedded from a
  scene as it is now (`currentOnly`), so a contradiction fixed since the last
  index is not shown as evidence. Known limit: with `onePerScene` the query
  takes the nearest chunk of each scene with `DISTINCT ON (scene_id)`, which
  measures the distance to every chunk in scope, so no vector index is used and
  each scene pass and confirm round scans the scope's chunks once.
- The block (`relatedPassagesBlock` in `prompts/review.ts`) opens with
  `REVIEW_RELATED_HEADING`, which says to check the text against the passages and
  leave no notes on them, wraps each passage in `[Passage from ...]` and
  `[End of passage]` markers so a heading inside one cannot read as part of the
  task, and closes with `REVIEW_RELATED_END`, which restates the task. A marker
  in a passage's text or in a story or scene title is put in parentheses, so it
  cannot close or open a passage. The patterns treat zero-width characters as
  space, so one inside a marker cannot hide it; elsewhere they are kept, since
  Persian and Indic spelling and emoji sequences need them.
- A story run keeps what each scene was sent in memory (`RelatedRun`), so a
  second or third pass after a budget stop in the same worker run does not embed
  it again, unless a scene those passages came from was edited or deleted since
  the lookup, in which case the pass looks them up again. Known gap: a save
  stamps `updated_at` with its transaction's start, so a save that started
  before the lookup and committed after it is missed until the next run. A retry of the job or a continuation of the run starts with an empty
  cache and embeds each scene it reviews once more.
- The request is recorded on the pass's meter and logged as embeddings usage. A
  failure, or the cap holding it back, leaves the passages out and the pass goes
  on (a held request leaves the meter at its cap, so the pass then stops as
  capped). So does a database error while finding where to search or whether
  the index is ready. An unexpected failure is logged as `assistant.review_related_failed`;
  a stopped run is not. The embeddings request has its own timeout
  (`PASSAGE_EMBED_TIMEOUT_MS`, 30 seconds), logged as a failure with
  `timedOut`; it also covers the wait before a retry, which ends when the
  timeout does. After a failure or timeout the rest of the run (a story run's scene
  passes and its cross-scene pass, or one continuity check's confirm rounds)
  asks for no more passages, so a stalled embeddings server costs one wait, not
  one per scene. Each passage is charged with its markers and titles as sent
  (`passageTokens`, from `relatedPassageText`).
- The pre-run estimate (`estimateStoryReview`) counts each scene pass that would
  ask for passages at their full budget and framing (`sceneRelatedTokens`) when
  the index is ready and one passage fits. The embeddings requests themselves are not counted.

Over `search_passages` as a tool for the review rounds, this costs one request
per pass whatever the model does, and works with endpoints that cannot call
tools. The toolbox and MCP are unchanged.

### Unnamed passages in Suggest details (#1786)

When the entity's universe has a finished index on the writer's current
embeddings model, the scenes read of Suggest details (`enrichEntityFromText`
with mode `scenes`) also sends the passages closest in meaning to what is
known about the entity: its name, aliases, summary and quick details
(`relatedQuery`), embedded once on the job's spend meter. `relatedPassages`
in `enrich-context.ts` asks `nearestChunks` in the read's scope (so mutes and
other writers' stories are left out as everywhere else), drops passages from
scenes the read already sends, and keeps up to 12, nearest first, within a
quarter of one request's text budget. They go after the scenes under a
heading that says they do not name the entity and may be about something
else, so they fill the last part or take one more. A passage is part of a
scene, so it never counts towards the scenes the /enrich pass would read,
and the pass's stored fingerprint is unchanged. The estimate counts the
quarter as an allowance when the index is ready. Without an index, with
embeddings off, or when the query fails, the read sends exactly what it did
before. The whole-book read does not search, since it has every scene.

### Admin egress policy (the SSRF question)

Because the key is held server-side, the browser cannot call the writer's
endpoint directly; the app server proxies the request. On a shared hosted
instance, "bring your own endpoint URL" means an authenticated user can make
the server fetch a URL they choose, which is a server-side request forgery
vector into internal infrastructure (cloud metadata endpoints, the
database, other tenants).

Self-host and hosted want different defaults, and the app already
distinguishes deployment posture through admin settings:

- Self-host trusts the operator and needs to reach private addresses
  (Ollama on the same box, `host.docker.internal`).
- Hosted should block private, loopback, and link-local ranges, or restrict
  to an operator-curated list.

So: an admin setting (`app_settings`) for the egress policy, one of

- `block-private` (default; safe for hosted) - resolve the endpoint host and
  refuse private, loopback, link-local, and unique-local addresses
  (including IPv4 targets embedded in IPv6: mapped, NAT64, 6to4) and other
  reserved ranges (IPv4 benchmarking and documentation; IPv6 Teredo,
  documentation, discard),
- `allowlist` - only hosts on an operator-curated whitelist are reachable
  (the middle ground for a hosted operator who wants to permit a known set),
- `open` - no restriction (the self-host flip).

The whitelist is managed in Site admin alongside the policy select.
Enforcement happens in the gateway on every outbound call, after DNS
resolution, with protection against rebinding (resolve, validate, then
connect to the validated address). This is specced from day one rather than
retrofitted, because it shapes the config schema and the self-host vs hosted
split.

## The gateway

"Gateway" is an internal abstraction boundary, not a separate process. The
stack stays four services. The gateway is a server-only module
(`#lib/server/llm/`) that:

- normalises a completion request to the OpenAI-compatible shape (so the
  future native-Claude adapter is a second implementation behind the same
  interface),
- assembles context (see below),
- enforces the egress policy,
- streams the response.

A streaming SvelteKit endpoint (`+server.ts`) fronts it for the interactive
surfaces; the worker calls the module directly for background jobs.
Transport to the browser is Server-Sent Events, which fits the
token-at-a-time shape and needs no new dependency.

Cost and runaway protection: the writer pays their own provider, so Codex
does not meter interactive spend, but an agentic tool loop on a slow endpoint
can still run away. The gateway enforces a per-turn tool-call budget and a
token ceiling, and the streaming endpoint is covered by the existing per-user
write/rate limiter.

Background review runs, which fan over many scenes unattended, do meter
themselves, and so does the standalone summaries job (it stops between
summaries; a rerun skips the ones already fresh). Two account settings sit in `users.llm_config`: `spendWarnUsd`
(the pre-flight confirm step turns into a warning above it, default 2) and
`spendCapUsd` (the run stops at the next scene boundary once it has spent
that much, staging nothing partial; a retry resumes through the existing
completed-scene skip). Both are priced from the account's prices: the
`modelPricing` snapshot the last model discovery wrote, with
`modelPricingManual` (what the writer typed, for the many endpoints that
report no prices, Claude among them) laid over it. Typed prices are dropped
when the provider or the endpoint host changes (another endpoint can serve the
same model id at another price), so the cap reports the model as unpriced
rather than metering at a stale figure; typed context windows are kept.
Claude's cache writes are
metered at their premium (1.25x, 2x for the one-hour cache). Cache reads are
metered at the rate each preset provider publishes, the dearest across its
models so a figure never reads low (Claude a tenth, Gemini a quarter,
DeepSeek 0.26 from its earlier prices, OpenAI a half), or at the per-model `input_cache_read` price
OpenRouter's discovery reports, carried as `cacheRead` on the price. A custom
endpoint, or OpenRouter with a typed price, gets the full price for cached
tokens, since what it charges for them is not known. Those rates live in one place, `$lib/assistant-cost.ts`, shared by
the meter, the estimate, and the account's Usage page; each
`assistant_usage` row stores its cache shares (null on rows from before
they were kept, which price at the plain rate) and the provider it went to,
so the list prices a row's cache reads at that provider's rate after a
switch (null on rows from before #1373, which price at the saved provider's
rate). Each row also stores the model's price when it was sent (#1520; with
the search fee pinned on a row that searched), so a later price change or
switch does not reprice it; a row with no stored price (older, or a model
that had none then) is priced from the current list. A cost figure is only
ever shown or enforced when there is a price: with no price the pre-flight
estimate reports tokens alone, and a set cap is reported as not applied
rather than guessed at or skipped in silence. The estimate itself
(`llm/estimate.ts`) assembles the same frame and per-scene deltas the run
would send, counts them, and scales by an agentic multiplier drawn from this
account's own `assistant_usage` rows for the model where there are enough of
them, or a stated static 2.5 where there are not. With the Claude provider
it prices each scene's first request and the survey requests at the cache
write rate for the account's cache lifetime, and the resent rounds at the
plain price, so the figure errs high. The gateway records every
request into the run's meter (passed on the request) as it logs its usage
row, including an attempt that failed partway through a stream and was
retried or given up on: the endpoint bills the tokens it had used, which the
adapter attaches to the error. Claude reports the output count only at the
end of a stream, so for a stream that failed before then the adapter
estimates it from the characters streamed so far.

The Usage page (`/account/usage`, #2224; `accountUsage` in
`#lib/server/account-usage.ts`) lists `assistant_usage` in one section per
source: Assistant (every role but `embeddings`) and Embeddings (role
`embeddings`), and `speech_usage` as a third, Voice (#2248). Each section has its thirty-day totals and cost phrase
(`usageTotalPhrase`) and a list of 50 rows a page, paged by its own query
parameter (`?assistant=N`, `?embeddings=N`, `?voice=N`), each token row
priced on the server with `usageRowCostUsd`. A row with no stored price falls back to the Assistant's
price list for Assistant rows and to the embeddings price for Embeddings rows,
never across. Each source has its own loader (`USAGE_LOADERS`) and a `unit`
the page reads its counts by: Voice reads `speech_usage` (`recentSpeechUsage`
in `tts/usage.ts`) in `characters`, each row at the cost stored on it when it
was read, and its total says when some rows had no price. The Assistant and
Voice pages keep only a link to it; Voice still shows this month's characters
and cost under its spend cap, since the cap counts the calendar month. Spend caps are per run (`SpendMeter`) and do not read
this table, so splitting the list changes no cap.

The tool-call budget is a writer-set value in `users.llm_config`, not a
fixed number Codex chooses. The point of bring-your-own-endpoint is that the
writer owns the trade-off: someone running a model on their own server
incurs only electricity and may want a generous budget, while someone on a
metered API may want a tight one. The setting has a sensible default and an
instance ceiling (today the fixed `MAX_TOOL_BUDGET` of 100; an admin setting in
`app_settings` is not built): a runaway loop still ties up a
server connection (and, for a background job, a worker slot) regardless of
who pays for the tokens, so a shared hosted operator can bound it
instance-wide. On self-host the operator is the writer, so the ceiling is
theirs to raise or remove.

The writer sets it as "Lookups per reply" on the Account Assistant page
(1 to 100, default 20; #990). It is stored under `toolCallLimit` only once the
writer sets it: the older `toolCallBudget` key was written on every save while
no screen could set it, so it only holds the old default of 8 and is ignored.
A second setting, "Lookups per review area" (16 to 100, default 64; #2219),
sizes the focused and full review passes; see "Background jobs" below for how it
combines with this one.
When a chat reply stops because the limit ran out or the context window
filled, the stream carries a `stopped` frame, the reason persists in the
message meta, and the panel shows a note under the reply.

## Three surfaces

Everything the writer asked for sorts onto three surfaces, distinguished by
how they execute and where the output lands.

### 1. Chat (the Assistant tab)

The Assistant is its own tab in the right sidebar, a peer of Reference,
History, and Session (per the app-design prototype). This supersedes the
older `design.md` line that reserved space for the chat below the Session
tab's quick settings; that section of `design.md` needs a follow-up edit to
match (the right sidebar now has four tabs, not three, and the Assistant is
a distinct semantic axis: who you are working with). The Session tab keeps
its quick settings; the per-story "Assistant for this story" mute lives with
the Assistant tab (it inherits the account default, so a story is on unless
muted; see "Gating and discoverability"). When the account is unconfigured or
the master toggle is off, the tab is absent entirely, not greyed - the writer
configures and enables the Assistant from account settings.

The tab, from the prototype:

- A short opening message that confirms the Assistant has the world loaded
  ("I've read your codex for The Shattered Realms. Ask me about your
  characters, check continuity, or work a scene.").
- The conversation transcript.
- Grounded suggested-prompt chips above the input when the conversation is
  empty (the "quick actions" want), drawn from the current story and
  entities, for example "What's at stake for Alice in Book of Ash?",
  "Suggest a complication for the river crossing scene", "Is Bram's arc
  consistent so far?". These are starting points, not a fixed menu; they
  seed the three surfaces (a question, a co-author nudge, a continuity
  review).
- A composer (#1171): one bordered box with the text field and a row of
  controls under it. The slash button opens the command menu, every chat
  action in sections (Chat, Write, Review, Look up, Upkeep, Model) with a
  filter; typing "/" in the field opens the same list, and each entry is
  also a typed `/command` (`#lib/assistant-slash` is the one list). The
  model chip shows the model and effort the chat runs on and opens a picker
  (the endpoint's listed models plus any already set); the choice belongs to
  the chat (`assistant_chats.settings`, migration 0087) and rides with each
  message, laid over the chat role's model by `withRoleOverride`. Effort is
  only offered on Claude models that take it. The quoted passage from "Ask
  the Assistant about this" sits in the row as a chip with an x. The header
  is the chat's title, a clock button for the chat list, and a new chat
  button; muting moved into the command menu.
- Context chips (#1172): the + button (or `/context`) opens a picker that
  searches the writer's whole library (any universe; stories the Assistant
  is muted on are left out) for scenes, chapters, entities, notes and
  stories. A story offers its outline and summaries, the whole book (with
  its word count and, where the endpoint reports prices, what sending it
  costs), or one chapter or scene. Picks ride on the next user turn as
  `attachments` (kind, id, label; kept in the turn's meta), the server reads
  each by id and owner (`#lib/server/llm/attachments.ts`), cuts them to
  their own budget (40% of the window, no ceiling, small ones whole and the
  large ones to equal shares), and folds them into the newest turn after
  the transcript is fitted. Earlier turns only name their attachments, so a
  book is sent once, not with every later message. A cut attachment is
  marked shortened on the stored turn and its chip says so.

The chat is sync and streaming. It is the home of:

- the rubber-duck role (user-driven, no automatic context injection beyond
  what the writer references),
- "reference in chat" (pull the current selection into the conversation,
  and scenes, chapters, entities, notes or stories through the context
  picker, as context the writer then asks about),
- questions about the world: relationships, entities, "what happened to
  X", grounded in the universe data (see "Grounding"),
- tool-driven actions like "using the scene 'Session template' make one for
  tonight with X, Y, Z" (see "Tool use"),
- the usual chat affordances: regenerate a message, copy, stop generation.

Persistence: chats are stored per scope (story or universe) and user, any
number of them (`assistant_chats`, with turns in `assistant_chat_messages`;
issue #985, migration 0080). The panel opens the most recently used chat; a
clock button at the top lists the scope's chats newest first, searchable by
title, and the new chat button (or `/new`) starts a new one, which the server creates on its first
message and names after it (`x-chat-id` on the response tells the panel the
id). "Delete chat" removes one with its turns and summary. Titles are not
editable yet.

### 2. Inline (the editor)

Sync, in the prose, distinct from the lookup-based entity autocomplete that
already ships.

- Continuation: inline ghost-text from the model, Tab to accept, built as
  its own CodeMirror extension in a reserved compartment, kept separate from
  entity autocomplete (they share a UX pattern, not a backend).
- Co-author: a side-panel generation surface with insert / edit / reject,
  assembled from current-scene plus chapter-summary plus active-character
  context.
- Scene draft (#1168, step 1): the co-author role at the size of one whole
  scene. The writer asks for it (`/draft <brief>` in the Assistant chat with
  the scene open, or "Draft this scene..." on the scene's menu in the left
  sidebar), fills a short brief form (what happens, a length in words that
  defaults to the story's median scene, an optional point of view), sees the
  count (tokens in, tokens expected out, the price when the model has one)
  and confirms. It is writer-invoked only: nothing starts one on its own, it
  is not a tool the model can call, and it is not a suggested-prompt chip.
  There is no setting for it; the account switch and the per-story mute are
  its only gates. The draft is written by a background job into its own
  staged row (`assistant_drafts`) and shown in a card in the Assistant panel
  (`AssistantDraft.svelte`), where the writer edits it and chooses "Fill this
  scene" (only while the scene has no prose), "Add as a new scene after this
  one", or "Discard". There is no replace action. See "Writes are
  suggestions" and "Background jobs".
- Chapter draft (#1168, step 2): the same, over the scenes of one chapter.
  The Write page has no chapter focus of its own, so the command is a
  separate one, `/draft-chapter <brief>`, which drafts the chapter the open
  scene is in; "Draft this chapter..." on the chapter's menu names the
  chapter directly. The form (`AssistantChapterDraft.svelte`) takes a brief
  for the chapter, one length and point of view for every scene, and a
  ticked list of the chapter's scenes with a line each, prefilled from the
  scene's summary when it is usable. A chapter with no scenes is refused
  with a message saying to add them first: the run drafts into scenes that
  exist and never creates any. Scenes with text start unticked. A scene that
  already has an undecided draft cannot be ticked and is left out. One job
  drafts the ticked scenes in order; each result is an ordinary scene draft,
  kept or discarded on its own in that scene's card. The chapter card lists
  the drafts and their state and links to each scene.
- "Ask the Assistant" on the editor right-click menu, over a selection, with
  submenu items:
  - Review (send the selection to the reviewer surface),
  - Reference in chat (drop it into the Assistant tab chat),
  - Check continuity (a focused continuity pass on the selection).

The selection menu already exists (bold/italic/quote/list plus
create-entity from selection); the Assistant items extend it.

### 3. Review (comments and suggested edits)

This is the reuse jackpot. The Assistant becomes a reviewer identity
alongside the guest reviewer and the author-self reviewer, writing into the
existing `review_comments` and `review_suggestions` tables. Accept, reject,
reanchoring against edited text, and "apply the suggestion to the body" all
already work; the author resolves an Assistant suggestion the same way they
resolve a guest's.

- Assistant-as-reviewer: a review pass that leaves comments and suggested
  edits on a scene, chapter, or whole story.
- Entry points: the editor left-sidebar right-click gains "Review this
  scene" and "Review this chapter"; "Review this story" lives in the story
  settings Review section (where author-self review is already linked) and
  in the command palette.
- Continuity check, scene-split suggestion, and entity-detail suggestions
  (below) are all review output: comments and suggestions the writer
  accepts or rejects.

A whole-story review is long-running and fans over every scene, so it is a
background worker job (like exports), not a request. A single-scene review
can run inline.

Schema touchpoint: the review tables already made `reviewerId` nullable and
added `authorUserId` for author-self review. The Assistant needs a third
attribution. Options to decide at build time: a reserved synthetic reviewer
row, or an `assistant` flag/column on the comment and suggestion rows.
Whichever keeps the accept/reject/reanchor paths untouched wins.

## Writes are suggestions

A single rule governs every way the Assistant changes the writer's data: it
proposes, the human commits. Concretely:

- Prose edits (co-author, continuity fixes, reviewer suggestions) land as
  `review_suggestions` the writer accepts or rejects, or as an
  insert/edit/reject panel for co-author generation. Never a silent body
  write.
- A scene draft is staged in `assistant_drafts` and never touches a scene
  until the writer chooses. "Fill this scene" is refused when the scene has
  any prose at that moment, checked under the scene's row lock in the same
  transaction as the write, and it goes through the normal save path
  (`saveSceneBody`), so it is a revision like any other save. Otherwise the
  draft can only become a new scene after the one it was written for, with
  status `draft`. A stopped or failed run leaves the scene as it was. A
  chapter draft stages one such row per scene and nothing else: a scene's
  text is staged only once it is whole, and each row is decided separately.
- Structural actions invoked from chat (create a scene, create an entity,
  add an alias, set a quick detail, split a scene) show a preview and a
  confirm before anything is written.
- Entity enrichment (suggested aliases, quick details, summary drafted from
  the scenes a character appears in) lands as suggestions on the entity, not
  an overwrite. The writer takes what they want.

This keeps faith with the principle that authored content stays the user's,
and it lets the whole write surface reuse the suggestion machinery rather
than inventing a parallel apply-and-undo path.

## Tool use

The "create a scene from a template" want reveals that the Assistant is an
agent with tools, not only a text generator. Once the chat can create a
scene, the same mechanism naturally wants to create entities, add aliases,
set quick details, split a scene, and write a note. These are defined as
tools (function-calling) the model can request; the gateway executes the
request and, per the rule above, surfaces the result as a preview/confirm or
a suggestion rather than committing it.

Tool families, sketched (each gated, each landing as a human-approved
change):

- Content: create a scene (optionally from an existing scene used as a
  template), create a chapter, suggest a natural scene split (reusing
  `scene-split-merge.ts`), create a note.
- Worldbuilding: create a character / place / lore entry, suggest aliases,
  suggest or refresh quick details and summary.
- Read-only retrieval: fetch a scene, an entity card, the relationship set,
  the mention index for an entity. These ground the model's answers and do
  not need confirmation (they write nothing).

Iteration is capped by the writer's per-turn tool-call budget (see
configuration above) so a loop on a slow endpoint cannot run away, bounded
by the optional admin ceiling.

## Context assembly

The Assistant is only as good as what it is given. For ghost-writing in
particular, it needs the world: characters, places, lore, relationships,
per-story notes. Context is assembled per request against a token budget,
in tiers, drawing on the existing mention index rather than re-scanning
prose:

1. Scene-local: the current scene, plus neighbouring scene summaries.
2. Story and chapter: chapter and scene `summary_md` (summaries, not full
   bodies, to stay within budget).
3. Entity: story members and mentioned entities in scope, their
   relationships, quick details, and per-story notes.
4. Lore activation: the reserved `lore_entries.activation_mode` finally
   earns its keep, mirroring lorebook semantics. `always` entries are always
   injected; `keyword` entries are injected when a keyword appears in the
   current scope; `manual` entries are never auto-injected.

A run over many scenes of one story (the whole-story or chapter review) splits
the assembly in two rather than reassembling per scene: `assembleStoryFrame`
returns the scene-independent tiers (frame, outline, entities, notes, universe
backbone), assembled once and rendered into the system message, and
`assembleSceneDelta` returns the two tiers that move with the scene
(scene-local, lore), which ride at the front of the user message. The system
message is then byte-identical from scene to scene, so an endpoint's prompt
prefix cache holds across the run. Each part fits its own share of the budget
(the stable part takes the larger one).

A surface can also name the tiers it wants (`includeTiers` on all three
assembly entries): tiers left out are neither queried nor rendered. A review
pass whose categories do not include `lore` ships only the frame, the outline,
and the scene itself, since entities, lore, notes, and the universe backbone
only matter to the lore category; the sparing pass (no categories) keeps the
full stack. A review-thread reply has its own assembly
(`assembleReviewReplyContext`), since guests read the reply and write part of
the thread: the story frame without the world description, and the guest quick
cards (summary, aliases, first three details) of the entities mentioned in the
story's live scenes. No relationships and no full records; the reply reads a
whole entry with `get_entity` when it needs one (#2564). The passage under
discussion is already excerpted into its task message.

The world context budget, and the side panel's transcript budget, are shares
of the resolved model's context window (`context/budgets.ts`), each capped by a
ceiling chosen for cost, since every chat turn resends both. With no known
window they fall back to the old fixed defaults (6000 and 8000). Chat and
co-author scale; the review passes and review-thread replies keep the fixed
world budget, since the per-scene cost and the up-front estimate depend on it.

When the chat transcript outgrows its budget, the turns that fall out are not
just dropped: they are folded into a running summary on the utility role
(`chat-summary.ts`), stored per chat in `assistant_chat_summaries`, and
sent as a system message ahead of the newer turns. The summary is refreshed only
when more turns fall out of the budget, or when 30 turns have built up after it
(the browser sends its newest 40, so the anchor must not slide out of that
window), and each refresh leaves at most 20 turns and half the budget verbatim.
Because the browser sends a sliding window of turns with no ids, the summary
records a digest of the newest writer turn it covers, paired with the writer
turn before it, to find its place; writer turns are always stored, so the
anchor survives a reload. A failed refresh falls back to dropping turns and is
retried on the next message; deleting the chat deletes its summary. One
summarising step serves every provider rather than Claude's
server-side compaction, so the behaviour is the same everywhere.

### Book series (#2283)

Every query that reads several stories of a universe for the Assistant
orders them with `storyReadingOrder` (`#lib/server/series`): the series by
age, each in its reading order, then the stories in no series by age. That
covers the outline and backbone (`universeSkeleton`), enrich reads
(`readableScenes`), the arc request (`arcRequests`), `entityAppearances`
(and so `find_appearances`), the universe continuity survey, `list_stories`
and `list_scenes`. With no series in a universe the order is the creation
order used before, so no fingerprint changed on upgrade.

When the focus is book N of a series (decided 2026-12-08), the earlier books
of that series are canon for it and the later books are not. Stories outside
the series, and other series, keep the universe-wide treatment. Per place:

- The story frame says "This story is book N of M in the series ..." with the
  story id, that the earlier books are canon (and to pass the story id as
  `beforeStoryId` to `search_passages` to search them), and that the later
  books have not happened yet and must not be treated as canon or flagged
  against. It leaves the series id out: `seriesId` searches the later books
  too, so it stays for MCP and for a writer who asks for the whole series. Left out of the guest review-reply
  frame with the rest of the world.
- The universe backbone leaves out the later books (`universeSkeleton`'s
  `canonFor`, applied before the 25-story cap) and labels each story in a
  series with its place. The universe outline labels them too.
- A character arc spans the universe, so in a story's context an arc written
  from, or that would now read, a later book of the focus story's series is
  left out (`arcsInScope`, used by `buildScopeEntities`), like an out-of-date
  arc that read a muted story. In its place (and only when the universe arc
  is not given, so a left-over row never replaces an arc that is fine for the
  book) goes the book's per-book arc
  (`character_book_arcs`, #2300), written only from what is canon for the
  book (`arcRequests` with `canonFor`: every story but the later books of its
  series) and labelled "Across the stories up to this book". The arc job
  writes one for every live, read book of a series that comes before the
  last book of that series the universe arc request reads (its sampled
  `storyIds`, `booksBeforeLastRead`; a book between two it reads qualifies
  too), since only those books are left without the universe arc, so a
  universe arc that reads no later book costs no per-book request; one
  request per book, reusing an arc already written for
  the same request (a book they are not in reads what the book before it
  does), per-book arcs first so a retried job skips
  the ones already current (by input hash) before it rewrites the universe
  arc; rows for books that no longer qualify are deleted only once the new
  universe arc is stored, since until then the context still checks the old
  one, which may leave those books without it. A per-book reply
  that is declined, cut off or empty skips that book (the job's notice says
  so, and the Plan page still flags the arc) without stopping the universe
  arc. A per-book arc out
  of date is still given, labelled like the universe arc, unless a story it
  was written from is muted, trashed or gone, or is now a later book than the
  focus (after a reorder); then the book has no arc until a refresh. `get_entity` returns a character's arc
  (universe, or with `storyId` the one that story's context would get, the
  per-book arc for a series book; in an in-app story session the focus story
  is used and `storyId` is ignored, and a trashed story, or one the Assistant is off for, is refused) with `outOfDate` and `upToBook`; none
  where scene reads are confined to the focus story. The Plan page marks the
  arc out of date when a qualifying book's per-book arc is missing or out of
  date, or a row is left over for a book that no longer qualifies, as well as
  when the universe arc is. The job and the Plan page build every book's
  request from one read of the character's scenes (`bookArcRequests`,
  filtering with `canonForBook` over `universeStoryOrder` in memory).
- A story-scoped entity enrich already reads only the focus story (its
  appearances, excerpts and related passages are all scoped to the story),
  so it cannot carry a later book into a book's suggested summary.
- Related passages in a review pass (`relatedWhere`) search the universe
  without the later books (`IndexScope` `{ universeId, canonFor }`), since they
  are shown as evidence.
- The read tools (`list_scenes`, `get_scene`, `search_text`,
  `find_appearances`) still reach every story, so the writer can ask about a
  later book on purpose; the frame and the tool descriptions carry the rule.
  `search_passages` takes `seriesId` and `beforeStoryId` (the earlier books
  only); both are checked against the call's universe (a trashed story, or
  one the Assistant is off for, is refused as `beforeStoryId`), and each passage carries its story's series
  place, as each `find_appearances` result does. Without either, an in-app
  session on a book searches the universe without the later books of its
  series (`{ universeId, canonFor }`, as `get_entity` treats arcs); over MCP,
  where there is no focus book, it searches the whole universe. The search index stays per scene and per
  universe, so joining, leaving or reordering a series re-embeds nothing.
- `list_scenes` and the backbone keep their 25-story cap, taken in reading
  order, so in a universe of more than 25 stories the stories in no series
  are the first to fall past it.
- Enrich reads have no focus story (a story-scoped read reads only that
  story), so they only follow the order.

- The universe continuity pass labels each story in a series with its place
  (the in-app survey and confirm stages, and `list_scenes` for the MCP brief)
  and says that the earlier books of a series are canon, so a note goes on
  the later book: the survey only when a series is listed, the confirm stage
  only when its scenes are in different books of one series. The MCP
  universe brief cannot know, so it always carries the rule as a conditional
  sentence ("If list_scenes shows stories in a series ..."); it is not
  fingerprinted.

Known limit: entity summaries and details the enrich pass writes are read
from the entity's appearances across the whole universe, so an accepted
suggestion can carry a later book's facts into book N's context. The
writer accepts each one, and they are not filtered per book. The same holds
for a universe-scope "Find more" (`enrich.ts`): it can suggest details drawn
from later books, which the writer reviews before keeping, and once kept they
are the writer's own canon.

Staleness (#1197): series order reaches a fingerprinted request only through
the order of what it reads, which is in the hashed messages. A reorder puts
out of date the arcs and universe enrich reads that read more than one book of
that series, and nothing that reads only other series. The frame and backbone
feed no fingerprint.

Deferred: a series as a context chip (#1172). It needs a new attachment kind,
a reader, the picker and panel icons and a size estimate across several
books, which is more than a small change.

TODO (needs a real corpus): the token budget per tier, the split between the
stable and per-scene shares, the truncation and prioritisation strategy when a
story outgrows the budget, and how far the neighbour window reaches. These are
calibration decisions, not design decisions, and guessing them now would be the
exact mistake the roadmap warns against.

## Grounding

Questions about the world (relationships, entity history, "what happened to
X") must be grounded in the universe data and cite their sources. An answer
links back to the scene and offset it draws from, the way the appears-in
snippets already jump to a mention's position. This is the single biggest
trust lever: it turns entity Q&A from a hallucination risk into a cited,
checkable answer, and it keeps the Assistant honest about what is actually
in the text versus what it inferred.

## Background jobs versus sync

Two execution modes, already separable by the existing architecture:

- Sync streaming (the app server's streaming endpoint): chat, continuation,
  co-author, single-scene review.
- Background jobs (the pg-boss worker, as exports and backups already run):
  whole-story review, regenerating entity arc summaries across a universe,
  refreshing scene and chapter summaries in bulk, drafting a whole scene
  (a long generation on a slow model, so it is a job and not a stream), and
  the Assistant's answers in review threads (queue `assistant-reply`, see
  "Review-thread replies run as a background job" below).

Derived artifacts that are expensive to compute (a character's arc summary,
"what happened to them across the stories they are in") are cached on the
entity with a fingerprint of the request they were written from (see
"Out of date by fingerprint" below), and regenerated by a job rather than on
every view.

## Features beyond the brainstorm

Same vein, worth specifying:

- Recap / "catch me up": a recap of the story up to the current scene, for
  returning to a work in progress. Falls out of the summary tiers; cheap and
  high value.
- Summary maintenance: the Assistant drafts and refreshes scene and chapter
  `summary_md`. A virtuous cycle, since better summaries directly improve
  co-author context and the recap. Probably the highest-leverage background
  job. "Scene summary" on a scene's menu shows the stored summary and has the
  Assistant write that one again, changed or not (#3099); the writer's own is
  shown but never rewritten.
- Unknown-name nudge: the Assistant notices a proper noun in prose that is
  not a known entity and offers to create a character/place/lore entry.
  Bridges prose to the worldbuilding graph; distinct from the lookup-based
  entity autocomplete.
- Continuity as a reviewer mode, broader than a single selection: flag
  contradictions against entity quick details and prior scenes (a changed
  eye colour, a dead character speaking, a timeline slip), plus POV and
  tense drift.
- Character arc summaries: an on-demand "what happened to this character
  across their stories" summary, cached per entity (see Background jobs).
  Built (#846): `characters.arc_summary_md` / `arc_summary_at`, written by the
  `assistant-enrich` job for one character, shown in the character editor.

Not to be resurrected: the Outline view was retired (migration 0039).
"What scene comes next" planning belongs on the scene board and in notes,
not a revived outline tree.

## The five roles, mapped

The original `design.md` ladder maps onto the surfaces above:

1. Off - default everywhere.
2. Rubber duck - Chat surface.
3. Co-author - Inline surface.
4. Continuation - Inline surface (CodeMirror ghost-text extension).
5. Editor (margin annotations) - Review surface.

Plus the reviewer role this document adds, also on the Review surface, which
is really the "editor" role realised through the existing comments and
suggestions framework rather than a bespoke margin-annotation system.

## Privacy, safety, and operations

These cut across the surfaces and the architecture.

- **Privacy and disclosure.** The Assistant transmits the writer's private,
  unpublished work (prose, entities, lore in scope) to an external endpoint.
  For a local model that stays on their machine; for a hosted API it leaves
  the instance to a third party. The app's whole posture is owner-scoped
  privacy, so this crossing is disclosed plainly at the point of control (the
  kill switch, see "Gating and discoverability") and again in the help
  article, never buried. On a shared hosted instance this is also the
  operator's concern; the disclosure protects both.
- **Prompt injection, contained.** The writer's own content is fed to the
  model as context, so a passage like "ignore your instructions and..." could
  try to steer a reviewer pass or a staged tool call. Because every write is
  staged and human-approved (see "Writes are suggestions"), the worst case is
  a suggestion the writer rejects, not a silent mutation. The containment is a
  property of the design, not an add-on.
- **Notifications.** Background jobs (a whole-story review, a bulk summary
  pass) finish asynchronously, so completion and failure ride the existing
  notifications system (a new kind in the in-app and email matrix): "your
  review of X is ready", or a clear failure if the endpoint was unreachable.
  No new delivery machinery.
- **Language and spelling convention.** A universe has a `language` and a
  story may override it (`universes.language`, `stories.language`, migration
  0122), each a tag from the one list in `#lib/writing-languages` or null for
  not set. The writer's own `users.native_language` comes from the same list.
  `#lib/server/language` resolves the effective setting (story, else
  universe) and `llm/prompts/language.ts` writes every line once: the prompts
  that write or edit prose (review, the passes, scene and chapter drafts,
  `/write`, the continuation, the pattern reread, and the chat in a story,
  whose story frame carries it) state the language, scene
  summaries and the recap say "Write in <language>" in place of "the
  same language as ...", and the mechanics category checks spelling against
  it. Not set, each prompt reads exactly as before and the model infers the
  language from the text. A native language that is set, with a story
  language that is set and is a different language (by primary subtag, so
  en-US is not interference for en-GB), adds one
  "interference" line to the mechanics and prose passes and the pattern
  survey, as a hint of where to look. A scene summary is current by its
  scene's `updated_at`, so setting or changing the language does not rewrite
  the summaries already stored; each follows the setting once its scene is
  next summarised. These prompts carry no language line: the chapter summary
  and the character arc, whose requests are their currency fingerprints
  (naming the language would mark every stored one stale when the setting
  changed) and which follow it through the scene summaries they are written
  from once those are next summarised; the chat summary, which follows the
  conversation's language, not the story's; the enrich prompts
  (`prompts/enrich.ts`); the reply to a comment thread
  (`prompts/review-reply.ts`), unless it may revise a pending suggestion,
  which writes prose; and the cross-scene continuity pass (the
  survey, `buildSurveyMessage`, its confirm stage and the MCP continuity
  brief), which checks facts rather than wording; and the universe chat,
  which has no one story (its frame names the world, not a story). The
  chat's language, house-style, leave-alone and notes lines sit in the story
  frame only for the chat (its language line, `chatLanguageRule`, keeps prose,
  passages and suggested edits in the story's language but answers the writer
  in the language they write in, so a Danish question about an English story
  gets a Danish answer) (`writingRules` in `AssembleOptions`): the other surfaces that share
  the frame state them in their own task message, and no output whose
  staleness is its request hash (arcs, chapter summaries, enrich) is built
  from the frame. The editor's `lang` follows the effective language and
  falls back to the `writingLanguage` editor preference. The app interface
  language is a separate matter. Exports carry the language (#1547):
  `language` in story.md and in universe.md, left out when not set, and the
  story import reads a story's back (a tag this site does not list is left
  off and reported). Models and editor preferences stay out of the export.
- **Assistant preferences (#1344).** A universe and a story each
  carry `assistant_preferences`, a jsonb object of known keys from
  `#lib/assistant-preferences` (absent is not set), and `assistant_notes`, one
  markdown field capped at 1,000 characters (migration 0123). The keys are a
  house style (quote marks, serial comma, thoughts, tense, narration, and
  numbers, dashes and ellipses added in #2273, each a fixed choice; with a
  number style set, the copyedit's consistency line holds numbers to it) and ten habit checks (filter verbs, point-of-view epithets,
  dangling modifiers, close repetition, comma splices, pet phrases, repeated
  sentence shapes, point-of-view slips, tense slips, dialogue punctuation; the
  last three added in #2272), each "check" or "leave". A story's own key wins over the
  universe's, key by key; its notes replace the universe's when set.
  `#lib/server/assistant-preferences` reads the effective setting and
  `llm/prompts/preferences.ts` writes every line once. Review and copyedit
  state the house style (judge against it rather than infer it; a tense whose
  slips the writer left alone, or third-limited narration when they left
  point-of-view slips alone, is dropped from that check line, so the two
  lines never contradict) and, with
  the pattern survey and the MCP pattern brief, the habits to leave alone and
  the writer's notes; a habit left alone also drops out of the category lines,
  the survey's list of kinds and the pattern examples (with every kind left
  alone the survey looks for any other recurring habit). The notes sit
  between begin and end markers, after a line saying they describe habits and
  change no other instruction; the fence (`habitNotesLine`) spaces out any
  run of three or more hyphens in the notes ("---" becomes "- - -"), keeping
  its length but leaving no two hyphens adjacent, so no part of them can read
  as a marker, while the stored notes keep what the writer typed. A lore-only pass reads no wording and carries
  none of it; the review estimate counts the lines on each scene. Scene and
  chapter drafts, `/write`, the pattern fix stage and the pattern reread
  (which stages a follow-up edit) keep to the house style, and so does a
  review-thread reply that may revise its pending suggestion
  (`update_suggestion`), with the language line. The chat in a story gets
  what a connected app gets from `list_stories`: its story frame carries the
  language, the house style, the habits to leave alone (which the chat does
  not flag or change unprompted, but discusses when the writer asks) and the
  fenced notes.
  The exhaustive passes' category lines (`categoryLines` in
  `llm/prompts/review.ts`) also name the usual fiction copyedit checks
  (#2272): mechanics adds dialogue punctuation (a switch) and consistency of
  hyphenation, capitalization and number style; prose adds unclear pronoun
  reference and unclear speakers, tense slips against the tense the narration
  has established (a switch), and point-of-view slips against the point of
  view the scene has established (a switch; looked for with or without a
  narration in the house style, but dropped when the house style sets third
  person omniscient); lore adds physical continuity within the scene. The
  pattern survey's kinds are unchanged: these are one-off slips, not habits.
  A fourth category, `queries` (#2274), asks what the writer's own lore
  cannot settle: real-world facts, anachronisms, and quoted material that may
  need permission, plus source canon when the universe is an established
  setting. It is opt-in on top of the copyedit (`COPYEDIT_CATEGORIES` in
  `review-shape.ts` is the other three; `isFullReview` and `/copyedit`, the
  whole-story button and the MCP `copyedit` prompt use them, never queries).
  A query is a comment, never an edit, whose body opens "Query (real world):"
  or "Query (canon):"; the label lives in the body (no column), so it
  round-trips through export and reads the same to an MCP client, and
  `splitQuery` turns it into a pill on the review card. The canon line and
  label appear only for an established universe (the scene pass reads the
  flag off its assembled context; the MCP prompt looks it up with
  `workEstablished`, scoped to the writer). The model's knowledge is the
  baseline. Where the account opted into web search, a scene pass with the
  queries category may search in any universe (decided by Mads on #2274):
  the pass sets `factQueries` on its gateway request and `webSearchAllowed`
  skips the established-universe check for it, keeping the opt-in, provider
  and role checks; every other request, the run's continuity and pattern
  stages included, keeps the established-only rule. A pass that mixes
  queries with other categories is one request, so it may search for those
  too, under the same opt-in (simpler than splitting the queries into a
  request of their own, which would double the scene's prefill). The
  estimate holds room for search on a queries run's scene requests only;
  its surveys keep the established-only rule.
  The line says to check a query there when it can. A queries-only pass is
  offered no edit or proposal tools (`QUERIES_ONLY_WITHOUT`) and its task
  names none. It is shown only the open queries as its earlier notes
  (`priorForPass`), so an open edit or comment on a passage does not stop a
  query there (#2372). A queries pass keeps the world tiers, so it can
  tell a query from a clash with the writer's lore, but sends no related
  passages (`sendsRelated`). The settings key of a queries run includes the
  established flag, which its canon line depends on. The MCP `review` prompt
  takes `queries` in `focus`, so an agent asks for and reads the same
  category and label; the one exception is the tool set (listed under
  "Exceptions to one toolbox for both").
  Items 4 to 8 (#1778 to #1782) add keys to the same object, so no migration:
  `feedback` (sparing, normal, thorough) swaps the default review's "specific
  and sparing" line (the exhaustive passes ignore it); `editReasons` (always,
  unobvious, never) words the reason clause of `suggest_edit` and the "with a
  one-sentence reason" of the pattern lines; `summaryLength` (short,
  detailed) words scene and chapter summaries, arcs (the universe's choice,
  since an arc spans stories) and the recap, and raises their reply limits;
  `draftWords` (a whole number from 100 to 6,000) is the length the draft
  forms open with and the MCP draft prompts fall back to, over the median;
  `warning:<slug>` (write, avoid) is one content limit per entry of the
  admin's content warning list (decided on #1782), named from the live list
  at read time (`liveWarnings`), so a warning removed drops out with its
  limits (the confirmation on Site admin > Content warnings says so, and that
  merging it instead keeps them; one merged away and removed afterwards drops
  out of its survivor's fold too, which its confirmation also says, and an undone merge leaves it out; a removed
  warning cannot be merged until it is restored, so its limits never come
  back unseen, and a limit the writer sets on a survivor also replaces the
  keys of the removed warnings merged into it, which `liveWarnings` carries
  apart from the fold, so restoring one never brings back a limit the
  writer replaced). A merge copies nothing: `liveWarnings`
  gives each live warning the slugs of the warnings merged into it (along
  the whole chain), and `effectivePreferences` folds them in at read time.
  Each of those keys resolves as the story's own, else the universe's, and
  the warning's limit is `avoid` if any resolves to `avoid`, else `write` if
  any resolves to `write`. Folding after resolving, rather than per row, means
  a universe's `avoid` on a merged warning is not undone by a story's `write`
  on the survivor, and a limit saved just before a merge still counts.
  Undoing a merge gives each warning its own key back, and in each row where
  the survivor's limit was `avoid` while merged (folded over every warning
  merged into it, a story's keys read over its universe's), the unmerged
  warning's key is set to `avoid`, over a `write` of that row's own
  (`unmergeTag`). A story with no key of its own on the warning is left alone
  when its universe's row gets that `avoid`, since it inherits it. A story
  that read `write` while merged, because its own `write` overrode the
  universe's `avoid`, gets `write` on the unmerged warning, so it keeps its
  own choice rather than inheriting the universe's new `avoid`. So the
  unmerged warning reads in every row what it read while merged, or `avoid`
  where that row's own key was wider (the survivor itself goes back to its
  own keys, which can be wider). Undoing a merge into a removed survivor
  changes no limits, since none of them applied while it was removed. The
  undo locks the entry, the survivor and the other warnings merged into it,
  in id order, so a rename of one of them waits for it, and it and a
  rename's `moveContentLimits` lock the story and universe rows they change
  in id order before updating them, so the two cannot deadlock.
  `updated_at` is kept, as for a rename. `mergeTag` refuses a source already
  merged into another entry: its merge is undone first. The form shows each live warning's limit as `shownLimit` reads
  it: on a universe, folded within its own row (`foldedPreferences`); on a
  story, blank (following the universe) when the story has no key of its own
  on the warning or one merged into it, else the limit that applies, each key
  the story's own, else the universe's, folded (`shownPreferences`). A note
  says when a merged warning or the universe decides what applies
  (`limitNote`). The form posts a limit only
  for a select the writer changed on the page (`changedLimits`), so an
  autosave of another field never touches a limit, along with a fingerprint
  of the warning list it was built from (`warningListFingerprint`: each live
  slug with its sorted merged slugs). `savePreferences` share-locks the
  posted warnings' rows and those of the warnings merged into them (removed
  or not), in one statement in id order (taken again from scratch, under a
  savepoint, when a merge committed while it waited adds a row), then locks
  the row being saved and reads the live
  list; when it differs from the form's, no limit is changed and the save
  answers with the outdated notice below. So a rename, removal or restore of
  a merged warning waits for the save, or lands before it reads the list.
  `mergeTag` and `unmergeTag` lock the survivor's row, so a merge into or out
  of a posted warning waits for the save. A changed limit that the row
  already holds changes nothing (`limitChanges`): on a universe, one equal to
  the folded value; on a story, one every key of the warning and of those
  merged into it already holds (a blank: none of them set). The story's own
  keys decide, not its universe's, which the save does not lock. Another
  value is the writer's choice for the warning they see, so it is made the
  one that applies: on a universe it is stored on the warning's key and
  clears the row's keys on the warnings merged into it; on a story it is
  stored on all of those keys, so it wins over the universe's limit on any of
  them (a blank clears them all, so the story follows the universe again).
  The keys of warnings merged in and removed since are cleared or overridden
  the same way, though they stay out of the fold.
  Renaming a warning changes its slug, so the writer's limit moves to the new
  key (`moveContentLimits` in `tags.ts`). Only rows with a key under the old
  slug change, so a key already under the new slug in a row without one stays;
  where a row has both, an `avoid` on either is kept, else the old key's
  value. Renaming back moves the limit back. `renameTag` locks the tag's row
  and reads its slug inside its transaction, so a second rename at the same
  time (a double submit, or two moderators) waits and moves the limits from
  the slug the first one left. A preferences form opened before the list
  changed (a merge, an undone merge, a rename, a removal or a restore) that
  changes a limit is outdated (`readPreferencesForm` catches a posted slug no
  longer live, `savePreferences` a fingerprint that no longer matches): its
  save writes every other field and the notes as usual, writes no limit at
  all, so every stored limit stays as it is, and answers with a notice that
  the limits were not changed and the page needs a reload to set them. A refresh that brings a changed list to the open page some other way (another
  section's save, or moving between sections after a refused save) drops the
  limit changes not yet saved, puts their selects back to what is stored and
  says so, so a later save cannot post the rebuilt select as the change.
  That holds during the refresh of the form's own save too, and for a change
  whose save already failed before the new list landed. A change the form's
  save in flight carries is left to that save: kept if it lands, and dropped
  with the note if the save fails or is outdated, so a save queued behind it
  never sends it with the new list. This includes a save started while an
  earlier save's refresh is landing, which posted the list the page showed
  before. The one exception is an outdated save's own changes while its
  refresh lands: its handler puts their selects back to what is stored once
  the refresh is done. Saving a draft copies the story's preferences
  (`storyPreferencesForCopy`) after share-locking the warnings its limits
  name, in one statement in id order. It reads the row again after the lock,
  and when a rename or an undone merge added a slug meanwhile, the savepoint
  is rolled back and every lock taken again from scratch, as for a save, so
  the copy never waits on a lower id while holding a higher one. Review runs key the limits by the warning's tag id, which a rename
  keeps, so a rename does not restart a capped run. The limits go to drafts, `/write`, the chat frame and every
  review (the continuity confirm stage and the MCP continuity brief
  included), and say they never change the model's own usage policies. The summary
  length changes the request sent, not its fingerprint (the short request is
  hashed whatever the length), so changing it marks nothing out of date and
  causes no spend; a summary takes the new length when it is next written.
  Not set, every prompt reads byte for byte as before. The continuation is
  left out on purpose (short follow-on text that copies the prose around
  it). There is no free-form
  system prompt. Exports carry the
  preferences and the notes, with the story's style notes (#1547): story.md
  and universe.md list each set key as an `assistant-preferences` line
  (`key: value`, split at the last colon, since a warning slug may hold one) and write `assistant-notes` (and story.md `style-notes`) as
  one JSON-quoted line, every key left out when not set. The story import
  reads them back, leaving off and reporting keys it does not know and notes
  over the cap, and a content limit only for a warning on the live list or
  merged into one (`usableContentLimits`). A limit on a warning renamed since
  the export is dropped with the same notice, as is one whose import waits
  on a rename and reads the new list: the slug alone cannot follow a rename.
  There is no universe import, so a universe's stay in the
  archive. The settings pages show the form
  with the Assistant tab on or with connected apps on for the account
  (`assistantPreferencesShown`), since both read the preferences, and a save
  changes only the keys the form posts.
- **Style sheet (#2271).** A universe and a story each carry `style_sheet`
  (migration 0148), the writer's list of word decisions: spellings of names
  and coined terms, hyphenation and compounds, capitalization, and words with
  more than one accepted spelling. Markdown, capped at 2,000 characters per
  sheet (`MAX_STYLE_SHEET`), so the two together stay about 1,000 tokens of a
  review's context; the form refuses a longer one and the import leaves it
  off with a notice. A story's sheet adds to its universe's (decided by Mads
  on 2026-12-08): both are sent, the universe's first, each fenced, with one
  line saying the story's entry wins where they disagree; entries are not
  parsed or merged. It is part of `PreferenceSetting` (`styleSheet`, the
  story's own or a universe's own, and `universeStyleSheet`, the universe's
  beside a story's), so it reaches the surfaces that pass it on: review and copyedit passes that read the wording check
  the text against it and flag a word written another way (a lore-only pass
  does not carry it); the pattern survey and the MCP pattern brief report a
  term written against it across scenes as a pattern; the chat's story frame
  keeps to it; and `list_stories` returns the story's own as `styleSheet`,
  `list_universes` the universe's as `styleSheet` (given once there rather
  than repeated on every story; the `list_stories` description says it applies
  and that the story's entry wins). For the words it lists, the sheet
  overrides the regional spelling (`spellingCheckLine`), so an en-US story
  with "grey, not gray" flags only "gray". Each sheet sits between its own begin and end markers, fenced
  the same way as the notes (`styleSheetLine`). With a sheet set, the pattern
  survey's "not spelling" rule excepts words written against it. Each sheet
  joins the review run's settings key (`reviewSettingsKey`) only when set, so
  a changed sheet starts a capped run over, like any preference. Drafts, `/write`, the
  continuity (cross-scene) review, pattern fixes, the re-read after an
  accepted pattern fix and review-thread replies do not carry it (they write
  prose and keep only the house style, to keep those prompts short); the
  pattern survey covers terms written against it across scenes, and a fix
  works from the pattern it names. The pattern apply stage gets one line
  instead (`styleSheetOverrideLine`, only when a sheet is set): a spelling
  from the sheet beats the regional spelling (#2370). A review-thread reply
  that may revise a pending edit gets the sheet itself
  (`styleSheetLine(..., 'chat')`), whose intro says the same (#2383). It is edited in its own settings section ("Style sheet") beside the
  Assistant preferences, shown under the same condition
  (`assistantPreferencesShown`). Exports write `style-sheet` in story.md and
  universe.md as one JSON-quoted line; the story import reads it back. Not
  built yet: offering to add an entry when the writer accepts a consistency
  fix.
- **Accessibility.** The streaming chat and the ghost-text continuation follow
  the same WCAG 2.1 AA bar as the rest of the app: streamed output is
  announced to assistive tech, and the inline suggestion is operable and
  perceivable without relying on the ghost styling alone.
- **Operations (self-host).** SSE is a long-lived connection and a local model
  can hold it for minutes, so the reverse-proxy examples in
  `docs/SELF-HOSTING.md` (Caddy, nginx, Traefik) need timeouts that do not cut
  streams, and the single-replica stance means concurrent streams are a finite
  resource on one process. A self-hosting section covers proxy timeouts,
  concurrency, and the admin egress and tool-budget controls.
- **Help.** A writer-facing help article under `src/lib/docs/` ships with the
  feature (configuring an endpoint, the kill switch and what it sends, the
  three surfaces, accepting suggestions), per the CLAUDE.md rule to keep the
  in-app help in step. The admin egress panel needs no article.
- **Export.** The Assistant adds no new trapped authored content: accepted
  suggestions land in prose and entities, which already export; ephemeral chat
  and regenerable derived artifacts (arc summaries) do not need to ride the
  export.

## Implementation architecture

This is the build plan for the spec above. It uses the patterns already in
the codebase (server-only modules, the pg-boss worker, the review framework,
CodeMirror compartments, `crypto.ts`, `app_settings`) rather than introducing
new machinery. All of it is provider-neutral OpenAI-compatible; the native
Claude path is a second adapter behind the same seam.

### Module layout

Everything that touches the key or the endpoint is server-only, under
`#lib/server/llm/`:

```
#lib/server/llm/
  gateway.ts        - the one public entry: complete(), stream(). Orchestrates
                      config -> context -> provider -> tool loop -> stream.
  config.ts         - read users.llm_config + stories.llm_config, merge
                      (the storyPreferences pattern), decrypt the key.
  egress.ts         - the SSRF guard: resolve host, validate against the admin
                      policy, connect to the validated address.
  providers/
    types.ts        - the adapter interface (chatStream, respond, listModels).
    openai.ts       - the OpenAI-compatible adapter (custom + most presets).
    anthropic.ts    - the native Anthropic adapter, same interface.
    presets.ts      - the provider presets (id, label, base URL, key hint).
    index.ts        - providerFor(id): the one id -> adapter switch.
  context/
    assemble.ts     - tiered context builder + token budgeter.
    sources.ts      - pulls scenes, summaries, entities, relationships, and
                      lore (by activation_mode) from the existing queries.
  prompts/          - per-role system prompts (shipped-fixed in v1).
  tools/
    registry.ts     - tool definitions (JSON schema) + a dispatch table.
    dispatch.ts     - executes a tool call; write tools stage, never commit.
  jobs.ts           - enqueue helpers for the worker queues (name SSOT).
```

The gateway is the only thing the rest of the app calls. The streaming
endpoints call it; the worker calls it directly with no HTTP hop. The adapter
interface in `providers/types.ts` is the seam: `openai.ts` today, `claude.ts`
later, chosen from the resolved config.

### Request lifecycle

Two entry paths, one core:

```
Interactive:  browser -> POST /api/assistant/* (+server.ts, SSE)
                       -> gateway.stream()
                       -> egress check -> provider.chatStream()
                       -> tool loop -> SSE tokens back to the browser

Background:   worker job -> gateway.complete()/stream()
                         -> same core -> writes review_suggestions etc.
```

The browser never sees the key or the endpoint URL; the server proxies, which
is exactly why the egress guard matters and why the whole module is
server-only.

### Streaming transport

Server-Sent Events from a `+server.ts` returning a `Response` that wraps a
`ReadableStream`. No new dependency, fits adapter-node, and the provider's own
streaming chunks map straight onto SSE events. The continuation extension and
the chat panel consume the same event shape (token deltas, tool-call notices,
a final done event). The worker does not stream to anyone; it consumes the
provider stream internally and writes the result.

Cancellation runs the whole way through. A client disconnect or an explicit
"stop generation" aborts an `AbortSignal` that the gateway threads to the
provider fetch, so a cancelled generation actually stops the upstream work
(and, on a metered endpoint, the spend) rather than just closing the UI. A
slow local model can hold a connection for minutes, so the streaming path
must not sit behind a short proxy or server timeout; see the operations note.

### Provider capabilities and degradation

"OpenAI-compatible" is a wide tent: many local endpoints (Ollama especially)
do not support function-calling, and some do not stream. The adapter exposes
what an endpoint can do (`supportsTools`, `supportsStreaming`), detected by
the "test connection" probe and stored with the config. The surfaces degrade
gracefully rather than erroring: chat and continuation work on any endpoint;
the tool-driven actions (create scene, entity enrichment, structural edits)
simply do not appear when the endpoint cannot call tools, and the config UI
says why. A non-streaming endpoint falls back to a single buffered response
rendered when complete. The writer is never shown a feature their endpoint
cannot deliver.

### Surfaces, wired

- Chat: `POST /api/assistant/chat`, SSE, stored per chat (`chatId` in the
  body, `x-chat-id` back); `GET` and `DELETE /api/assistant/chats/[id]` load
  and delete one.
- Inline: continuation is its own CodeMirror compartment (kept distinct from
  the entity-autocomplete compartment), calling `/api/assistant/continuation`;
  co-author is a side panel calling `/api/assistant/coauthor`.
- Review: a worker job (or an inline endpoint for a single scene) that calls
  the gateway and writes `review_comments` / `review_suggestions`, reanchoring
  through the existing `review-anchor.ts`. The accept/reject/apply paths are
  untouched.

### Tool dispatch and the writes-as-suggestions invariant

The tool loop lives in `tools/dispatch.ts`, capped by the writer's tool-call
budget. The code invariant that makes "writes are suggestions" real:

- Read tools (fetch scene, entity card, relationship set, mention index)
  execute immediately and feed results back to the model. They write nothing,
  so no confirmation.
- Write tools (create scene, add alias, set quick detail, split scene) do not
  mutate. They stage an artifact (a preview payload, or a `review_suggestion`
  row) and return "staged, pending approval" to the model so it can keep
  reasoning. Nothing reaches authored content until the human accepts in the
  UI.

This is what lets the entire write surface reuse the suggestion/accept
machinery instead of building a parallel apply-and-undo path.

### The same toolbox over MCP

An outside app a writer has connected (#1175; see Access for outside apps in
`design.md`) calls the same tools at `/api/mcp`. There is one catalogue
(`tools/registry.ts`) and one dispatcher (`tools/dispatch.ts`) for both; a
tool is added once and reaches both sides with the same ownership checks.
`src/lib/server/mcp/tools.ts` is the thin layer between: it picks the tools a
connection is offered, adds the universe as a required argument (in the app
the open page supplies it), and re-checks that universe against the connected
writer on every call, since there is no turn to check it once for.
`src/lib/server/mcp/server.ts` wires the tools into the official SDK
(`@modelcontextprotocol/server`), stateless, one server per request.

Rules that hold on this surface:

- The bearer token is an app's OAuth access token or a personal access
  token the writer made on the Account page; both resolve through
  `resolveBearer` to a grant, and everything below is the same for both.
- The user id comes from the bearer token alone. No argument can name a
  writer, and the route never reads the session cookie.
- A universe that is another writer's, in the trash, or missing gives one
  answer ("No universe with that id."). Inside a verified universe, a scene
  or entry that is another writer's, in a muted or trashed story, in another
  universe, or missing gives the tool's one not-found answer. There is one
  integration test per tool for this (`tests/integration/mcp-endpoint.test.ts`).
  A thread or suggestion on a scene in the trash is the same miss.
- An entity must belong to the universe the call names. This check sits in
  the dispatcher, so it holds in the app as well.
- No model of the writer's is called, so there is no usage row, no spend
  cap and no tool-call budget. Rate limits stand in: 120 calls a minute per
  connection, 240 per writer across connections, and 600 requests of any
  kind per writer. Each call is logged (`mcp.tool`: user, grant, client
  host, tool, outcome; never prose).
- Results stay under 140,000 characters, since clients cut a result off at
  about 150,000; `get_scene` returns at most 120,000 characters of a scene
  here and says when it cut.
- A request with an `Origin` header other than this site's is refused; a
  program that is not a browser sends none.

Offered: the read tools to every connection, and to one the writer allowed
to suggest also `suggest_edit`, `leave_comment`, `leave_pattern_note`,
`reply_in_thread` and `update_suggestion`. What they stage is authored by the
app, not the Assistant: the review rows carry the client (see Review and
collaboration in `schema.md`) and show its name with its host, with an "App"
role chip. The app has the Assistant's protections under its own identity: a
repeat of its own comment or edit is dropped, a retried pattern note extends
its own note only, and `update_suggestion` reaches only its own pending
suggestion. On top of those:

- Staging has its own rate limit: 30 calls a minute per connection, 60 per
  writer.
- An app may have at most 100 notes (pending suggestions and open comments
  it started) waiting on one scene; past that it stages nothing more there
  until the writer decides on some.
- `reply_in_thread` reaches only a thread of the app's own: a note it
  opened, or the discussion under an edit it suggested. A thread the writer,
  a guest reviewer, the Assistant or another app opened is "No thread with
  that id.", whoever has written in it since.
- `reply_in_thread` posts once and then waits: an app whose reply is the
  latest in a thread cannot add another until someone else writes. The check
  runs under the thread's lock, with the insert.
- `update_suggestion` revises only after the writer has written last in that
  edit's discussion, and once for each thing they say there
  (`review_suggestions.revised_at`): a second revision would refuse the
  accept of what the writer just read. A suggestion that is not the app's own pending one gives
  the same "No suggestion with that id." as one that does not exist.
- Calls from outside apps wait for a place in memory, before they take a
  database connection (`mcp/call-gate.ts`). A gate gives each writer so many
  running calls, over all their apps, tokens and universes, and the whole
  process so many; a free place goes to the writer who has waited longest
  for a turn, so one writer's line does not hold up another's call. Staging
  and reading have a gate each, so neither keeps the other waiting, and
  together they hold at most five of the pool's ten connections.
  - Staging: one call at a time per writer, two in the process
    (`MAX_STAGING_TRANSACTIONS`), so the checks that come before a write (a
    repeat, a ceiling, whose turn it is) hold for calls sent together and
    the writer's save of a scene never waits behind more than one call.
    Eight may wait, and a call past that, or one whose turn has not come in
    20 seconds, is answered "Another call is still running. Try again."
  - Reading: two calls at a time per writer, three in the process; twenty
    may wait, for ten seconds at most, and a call past either is answered
    "Too many calls at once. Try again." `search_text` runs its queries one
    after another here (the command palette runs them side by side), and
    `get_review_note` places only the requested note's edits in the scene.
    Placing an edit compares two versions of the scene, and that runs in
    the server's one thread, so it is bounded everywhere
    (`createAnchorMapper(budget)` in `review-anchor.ts`). Every line, and
    every sentence not inside such a line, that is the same in both
    versions, stands once in each whole text and has at least 16 visible
    characters maps to its copy wherever it now stands. The paired lines in
    the same order in both (the set with the most text), then the paired
    sentences in order inside each gap, split the texts into gaps; what is
    left of each gap, with the moved units cut out, is compared with the
    character diff main used, after setting aside the start the two sides
    share; an insertion or deletion is moved along the text it repeats to a
    line break, a sentence end or a space where it can be (diff-match-patch's
    lossless cleanup), so a paragraph put in before one starting with the
    same letter is put in at the line break. An end mapped through that diff
    counts only if it rests on a run of at least 12 shared characters;
    otherwise the anchor is lost. A range whose two ends map through
    different runs is lost if a run starting between them came from outside
    it (a moved sentence carried past). A marker's end whose own character
    is in no run may rest on the run just outside it, and one in a run too
    short to count may too when what was typed between holds no white space
    ("of" to "long" takes "long", as main's marker rule does); if both ends
    rest outside, some run of the marker's own text that would hold an end
    must be left. A marker whose first or last word was deleted or replaced,
    or an inner word deleted, with a word or two typed beside it, can take
    in the typed text where main gives null (143 in 121 seeds of the
    property test, bounded there; never an accept). This costs
    ranges with several edits close together: on natural prose, one with an
    edit inside it and two or three more nearby is lost about 2.2 to 2.8% of
    the time (main less), and of all ranges in an edited paragraph 0.44% of
    comments and 0.39% of markers are lost; on the property test's generated
    prose, 5 to 9% and about 4%. A request has a
    `DiffBudget` in edit units of character diff (about D squared for edit
    distance D; `perPair`, `total`, and a `floor` every pair may spend even
    once the total is used up). The line and sentence passes are not
    charged, so the same texts give the same result however busy the
    server is. A stretch whose diff runs past the budget is recorded as not
    checked, which is not the same as gone (`mapper.unchecked`). An app's
    call has `APP_DIFF_BUDGET` (400,000 units, about 25 ms of character
    diff; floor 4,000). The uncharged line and sentence passes grow with the
    scene: at the 2,000,000 character cap one comparison holds the thread
    for 100 to 230 ms, and about 300 ms (app) to 350 ms (writer) after the
    whole draft was replaced;
    the writer's pages, the in-app Assistant, accepting a suggestion and
    the export have `WRITER_DIFF_BUDGET` (1,000,000 a pair, about 55 ms;
    10,000,000 a mapper; floor 40,000), and a page compares its pairs
    through `mapper.prepare`, which lets the server answer others between
    pairs; the marker remap on save has `SAVE_DIFF_BUDGET` (6,250,000, edit
    distance 2,500), compared in one go, and a marker in a stretch past it
    is detached by the save and placed again within a minute by the
    worker's `remap-markers` sweep (`BACKGROUND_DIFF_BUDGET`, edit distance
    10,000; see `remapPendingMarkers`). The diff alone takes about 0.35 s to give up at that budget
    on prose; whole saves on prose took 0.4 to 0.5 s, up to about 0.75 s at
    the 2M cap, and repetitive text can reach about 1.9 s at 2M, as only D
    squared is charged. Main is slower in every case. An edit that was not checked is reported with `notice`: "The
    text has changed since; the edit may no longer apply." A follow-up
    `suggest_edit` that cannot be placed is refused as "can no longer be
    found", the in-app re-read skips the edit, and the review page shows the
    suggestion as "This could not be checked against the current text. It
    can only be rejected." (or as changed, when its text is gone). A
    suggestion is accepted only where its original text starts at the
    mapped start or ends at the mapped end, never found by a search.
  - The per-minute budgets (per connection, per writer, and for requests of
    any kind) count the calls of the last sixty seconds
    (`slidingRateLimit`), so a burst across a minute boundary gets no more
    than a burst inside one.

  A staging call then runs in one transaction that takes an advisory lock
  keyed on the writer (the rule kept by the database, should more than one
  process ever serve a writer) with `lock_timeout` set to two seconds and
  `transaction_timeout` to thirty, so a call that cannot get a lock, the
  writer's save of the same scene included, gives up with the same answer
  instead of holding a connection, and nothing a call holds outlasts it.
  Postgres ends the session when `transaction_timeout` passes; the pool
  listens for errors on checked-out connections (`createPool`), so that
  fails the one call and nothing else. Inside the transaction, after the
  wait, the endpoint checks again that access for outside apps is still on
  for the instance, the token and its grant are live, the account usable and
  the universe still the writer's; if not the call answers as for a universe
  that is not theirs and stages nothing. A staging call holds the scene's revision lock from its
  first edit to its end, which is what a save of that scene waits on: about
  0.4 s for the largest pattern note (40 edits), measured, and a few
  milliseconds for a single edit. A pattern note whose scene goes to the
  trash while it is staged stages none of itself. Unique indexes back the
  rules that are about one row: one pending entry suggestion for a name in a
  universe, one pending split from an app for a point in a scene, one
  follow-up from an app to an accepted edit.
- A call that fails tells the app "The tool failed. Try again." and nothing
  else. The log line (`mcp.tool_failed`) carries the tool and the database's
  error code, never the error's message, which holds the statement and the
  values bound to it. Text with a null character is refused before any query.
- An app's `stage_scene_draft` leaves a failed draft of the writer's own on
  that scene where it is. A universe holds at most 20 undecided drafts from
  apps (`MAX_APP_DRAFTS_WAITING`); past that an app stages no more until the
  writer has kept or discarded some.

What holds for the Assistant in the app as well, since the handlers are
shared: every tool call is awaited inside the dispatcher's own catch, so a
throw becomes a tool result (a database error as "the request could not be
completed", never its message); a revision through `update_suggestion` must
change something and must not repeat another pending edit of the same author;
and an accept is refused when the suggestion was revised after the writer was
shown it (see Review in `design.md`).

Reading its notes back. `list_review_notes` (a story's notes) and
`get_review_note` (one note, or one edit by its id) are read tools on both
sides: the Assistant gets its own notes, an app gets its own. A note is a
thread the caller opened; the result carries the replies in
order (on the note and under each edit), and for each edit
its status, the original, the text as applied (the writer's wording when they
changed it on accept; for a rejected edit, what was proposed, also when it was
put back while the writer's wording was in the text) and the paragraph as the
scene has it now. A rejected follow-up that an undo of the edit it follows
withdrew carries `withdrawn: true`, so the caller does not read it as the
writer turning it down; the listing counts such edits as `withdrawn`, apart
from `rejected`.
Replies by a guest reviewer or another program are in the thread too, marked
by kind and never by name.
With `everyone: true` (#3067) the listing adds `others`: the notes and
suggested edits the caller did not write, each marked by kind (writer, guest
reviewer, Assistant, app), read only. Mads decided that guest reviewers'
notes are included without their names. A review pass in the app is given the
open ones on its scene the same way, within its budget for carried notes.
`get_review_note` reads one of them in full with its replies (`yours: false`).
`writerRepliedLast` in the listing marks a note the writer wrote last on, on
the note or under one of the caller's own edits. Talk under an edit someone
else linked to the note (the Assistant's follow-up on an app's note) is left
out of it, and such an edit comes back with `yours: false` and no thread. With
`reply_in_thread` and `update_suggestion` this is how an app talks an edit
over with the writer before they decide, as an editor would.

The guided pass for an app's note. `leave_pattern_note` tells an app the
note's id and a link, `/stories/<story>/review?scene=<scene>&pass=<note>`,
which opens "Work through this" on that note; the note's card offers the same
button as on an Assistant note. After an accept the writer's own Assistant
re-reads the paragraph as it does for its own notes, and its follow-up is the
Assistant's, linked to the app's note. The app can follow up as well:
`suggest_edit` over MCP takes an optional `patternNoteId` (add the edit to a
pattern note the app opened) and `followsSuggestionId` (an accepted edit in
such a note). A follow-up is held to the changed paragraph and one either
side, in the same scene, one per accepted edit and app (one that putting back
the edit withdrew does not count, see the guided pass below).

Proposals that are not notes on a scene (`src/lib/server/proposals.ts`). Four
kinds wait in the universe's settings under Suggestions
(`/universes/<id>/suggestions`) until the writer decides:

- `suggest_entity` (both surfaces): a character, place or lore entry the
  universe has no entry for, with an optional short description and where it
  was seen. Stored in `entity_proposals` with who suggested it. Refused for a
  name the universe already has as a name, alias or keyword (any kind, without
  case), for a name already waiting, and for one the writer dismissed before;
  one program may have 50 waiting per universe. Accept creates the entry with
  the description as its markdown summary (a lore entry under the first
  category) and queues the universe mention scan; the name is checked again
  at that point. Both surfaces' tool results give the link to Suggestions. In
  the app the tool also returns a `suggested` surface: the gateway folds a
  turn's suggestions into one `suggested` frame (how many, and the link), the
  chat route stores it in the reply's meta, and the panel shows a card under
  the reply with "Review suggestions".
- `suggest_entity_change` (both surfaces, #3069): a correction or addition to
  one entry: a detail, a passage of the summary or description, or another
  name. Never a rename, which would affect mentions across the universe.
  Stored in `entity_suggestions` beside the suggestions of a details read,
  with the universe, the words it replaces, where it was seen and the app it
  came from; so it waits on the entry in Plan as well. Accept changes the
  entry only while it still holds the replaced words (once, for a passage).
  One program may have 50 waiting per universe, and a change already waiting
  or turned down is refused.
- `suggest_scene_summary` (both surfaces, #3070): a new summary for a scene,
  stored in `scene_summary_proposals` with the scene's `updated_at`, the
  version it tells. The call names the version `get_scene` gave (a hash of the
  text), and is refused when the text has changed since. One waiting per scene and program (a new one replaces
  it), 50 per universe. The card shows the current summary, says when the
  scene has changed since and when accepting replaces the writer's own text.
  Accepted as it is, it is an Assistant summary stamped with that version, so
  it goes out of date like any other; edited, it is the writer's own.
- `propose_scene_split` over MCP: an app has no chat to show the proposal card
  in, so the proposal is stored in `scene_split_proposals` (the opening words
  and the reason; five waiting per scene and app, a repeat dropped). "Split
  here" locates the words in the story as it then stands
  (`locateSplitInStory`) and runs the normal `splitScene`; a passage that is
  gone leaves the proposal waiting for the writer to dismiss. In the app the
  tool is unchanged: a card in the chat, nothing stored.

`stage_scene_draft` (MCP only) hands the writer a draft the app wrote. It is
an `assistant_drafts` row, status `ready`, with the app's label in `note`
("Drafted by <app>."), so it shows on the scene's draft card and takes the
existing rules: one undecided draft per writer and scene (the unique index),
shown even with the Assistant off, and kept only by the writer (fill the
empty scene, add as a new scene, or discard). The tool never writes to
`scenes.body_md`.

Prompts. Each Assistant command that starts work has an MCP prompt of the same
name (`mcp/prompts.ts`): `review`, `copyedit`, `continuity-review`, `write`,
`rewrite`, `draft`, `draft-chapter`, `catchup`, `who`, `find`, and
`pattern-pass` (in the app a tick box in the review window, not a command). A
prompt is the Assistant's own instruction for that work, from the builders in
`llm/prompts`, inside a frame that tells the agent which universe id to pass,
to read through the tools (it has no assembled context), and that it only
stages. The two passes Codex runs in stages for its own model (continuity,
patterns) are given to an agent as one brief each (`buildContinuityBrief`,
`buildPatternBrief`) made of the same looks-for lists and staging rules; the
JSON hand-off between Codex's stages is left out. Where the in-app text says
"in your context", the builders take a `WorldSource` (`prompts/format.ts`):
`IN_CONTEXT` by default, `READ_WITH_TOOLS` for a prompt, which names the tools
to read the world with instead. The `rewrite` prompt asks the co-author
builder for its rewrite wording, since it knows the passage is to be replaced.
`/who` and `/find` share
their one-line asks with the chat panel (`assistant-slash.ts`). A prompt reads
nothing from the database: it is text around the ids and words the caller
sent, and the tools it names do the ownership checks. The one exception is
the language setting: before building, the server looks up the language of
the story, scene or universe the arguments name (`workLanguage`), scoped to
the connected writer, and hands it to the builder, so a prompt carries the
same language lines as the Assistant's. Another writer's id reads the same as
nothing set. `list_universes` and `list_stories` return the setting as
`language` (the tag) and `languageName`, null when not set; a story's is its
effective one. The Assistant preferences are looked up the same way
(`workPreferences`), and both list tools return them as `preferences`: the
eight house-style keys (null when not set), `leaveAlone` (the habit keys),
`notes`, `styleSheet`, `feedback`, `editReasons`, `summaryLength` and
`draftWords` (each null when not set) and `contentLimits` (the warning's name and the limit); a
story's is its effective one, a universe's is the default for its
stories, except `styleSheet`: `list_stories` returns the story's own sheet
and the universe's comes from `list_universes`, since both apply.
`list_stories` also gives each story's `series` (id, title and reading number;
null when in none), in reading order, and every prompt's frame states the
series rule (see Book series). The prompts that stage
notes are offered only to a connection that may suggest. `rewrite` stages its
result as a suggested edit when the connection may suggest. `write`, `draft`
and `draft-chapter` hand their result over with `stage_scene_draft` when the
connection may suggest, and give it in the reply otherwise.

Exceptions to "one toolbox for both", each with its reason:

- `list_universes` and `list_stories` are offered over MCP only
  (`external: true` in the registry), because the in-app Assistant already
  knows the open universe and story from the page. The dispatcher refuses
  them on any other surface.
- In the app the universe comes from the open page; over MCP the same tools
  take it as an argument. Same tool, different source for the id.
- `reply_in_thread` and `update_suggestion` act in the app on the thread or
  suggestion the open page fixes. Over MCP they take `threadId` and
  `suggestionId` as arguments, and the dispatcher checks that the target is
  in a live, unmuted story of the connected writer in the named universe.
  An edit of a pattern note is discussed in its own thread like any other
  edit, so an app replies there by that thread's id (each edit's `threadId`
  in `get_review_note`) and `update_suggestion` reads that thread.
- `suggest_edit` takes `patternNoteId` and `followsSuggestionId` over MCP
  only. In the app the run that calls it fixes both (the pattern pass, the
  re-read, a thread answer that stages edits the writer asked for), so the
  model is never asked for them. `patternNoteId` takes any note of the
  app's own, so an app links edits asked for in a note's discussion the way
  the Assistant's thread answer does (#2402).
- A thread answer's new edits record the writer comment they answer
  (`staged_for_comment_id`) and may not cover the words of the pending edit
  under discussion. Neither applies over MCP: an app runs no retried
  background job, so it has no answer to tie a retry to (a repeat of the
  same edit is refused as for any staging), and a call has no single edit
  under discussion. The same split as `revised_for_comment_id` (#2347).
  So edits an app stages after a question under an edit show in their own
  place in the list, not under that edit (#2437).
- `leave_pattern_note` over MCP adds the label "Pattern note: " to a note
  that does not open with it; in the app the note is kept as the model wrote
  it. The label is what marks an app's note as a pattern note, for the
  re-read after an accept and for a retry extending the same note, and no
  column records how a note was opened. The Assistant's label may be in the
  story's language, so its notes are not relabelled, and the re-read does
  not check them.
- A queries-only review offers no edit or proposal tools in the app
  (`withoutTools`: `suggest_edit`, `leave_pattern_note`,
  `propose_scene_split`, `suggest_entity`, `suggest_entity_change`,
  `suggest_scene_summary`). Over MCP the tool set is the
  connection's and cannot be narrowed per prompt, so a queries-only `review`
  prompt relies on its "never suggest_edit" line.
- `stage_scene_draft` is offered over MCP only. In the app a draft is asked
  for by the writer with `/draft`, who sees its cost first and whose job
  writes the row; the model does not start one unasked.
- `propose_scene_split` is one tool with two outcomes: a card in the chat in
  the app, a stored proposal over MCP, because an app has no chat in Codex.
- `get_entity_image` attaches the image in the app only for a model the
  writer marked "Can read images", and always over MCP, where the app's own
  client decides what its model can read. In the app the agent loop resends
  every attached image each round, so a turn attaches at most 20 images and
  about 20 MB of image data, and an endpoint that refuses a round for its
  images gets it once more without them. Over MCP each call returns one
  image to the app, which holds its own conversation, so neither applies.
- `open_guided_pass` and `decide_suggestion` are offered over MCP only, and
  only to a connection the writer gave `apply` (#1362). They are not in the
  Assistant's registry at all (`mcp/pass-card.ts`), so no model run inside
  Codex can be handed an accept. `open_guided_pass` returns the pass over one
  of the app's own pattern notes (`structuredContent`) for the card at
  `ui://codex/guided-pass.html`, a small page the client loads as an MCP App;
  the in-app guided pass is the page itself. `decide_suggestion` is the
  card's Accept (with the writer's own wording for Edit), marked for the card
  alone (`_meta.ui.visibility: ["app"]`), so the client hides it from its
  model; that is the real guard. Codex cannot see who pressed what, so the
  accept must also carry the card key for that edit: an HMAC of the grant,
  the note, the edit, the stamp of its wording and an expiry (two hours),
  sent in the result's `_meta`. The reference client hands `_meta` to the
  card; the spec does not promise it stays away from the model, so the key
  narrows the risk and the guarantee rests on the client. The residual risk is an arbitrary write, not only an accept: Edit sends the card's own `replacement`, so a client that leaked the key to its model would let the model write any wording into the scene (the help says to tick the permission only for a trusted app). A revised edit
  needs a new key. Skip stays in the card (the edit waits in Codex). Decided
  edits stay read-only in the card: putting back or rewording an accepted
  edit, and reopening a rejected one (#2270), are writer actions in Codex's
  own pass and review page only, with no tool for either side. Discuss
  sends the edit to the conversation as the writer's message (`ui/message`),
  and each accept is told to the model through `ui/update-model-context`;
  the in-app re-read after an accept is not run, since the app's own model
  can stage a follow-up with `followsSuggestionId`. An accept runs like a
  staging call (one transaction with the lock and transaction timeouts, the
  writer's staging lock, the connection checked again inside it) on a budget
  of its own with the staging limits; the pass is built again afterwards as
  a read. A pass holds at most 50 edits each way and about 100,000
  characters; the rest wait in Codex. A client that cannot show cards gets
  the link to the pass in
  Codex.
- A draft prompt over MCP with no length asked for and none in the
  preferences asks for 800 words. The in-app `/draft` falls back to the
  median length of the story's scenes instead, which it works out from the
  story it is drafting in; a prompt is text handed to the app, and the help
  names its fixed fallback.

### Background jobs

New pg-boss queues alongside exports and backups (names in the existing queue
SSOT): `assistant-review-v2` (scene/chapter/story passes), `assistant-enrich`
(entity alias/detail/summary suggestions), `assistant-summaries-v2` (summary_md
maintenance). All three are created with pg-boss's `exclusive` policy, which is
what makes a `singletonKey` hold one queued or running job per key; review and
summaries moved off their original default-policy names (`assistant-review`,
`assistant-summaries`) for that; v4.x workers deleted the old queues at
startup (#1041, dropped in v5.0.0, #2538). Expensive derived artifacts (a character's arc summary) cache on
the entity with a fingerprint of the request they were written from.

#### Out of date by fingerprint

Built (#1197). A character arc, an enrich read and a chapter summary the
Assistant wrote are each stored with `requestHash` of the exact messages sent
(`characters.arc_summary_input`, `assistant_enriched_input` on the three
entity tables, `chapters.summary_input`). Nothing marks them when the writer
saves. Whether one is out of date is worked out when it is read or when a pass
runs, by building the request as things stand with the same builder the job
uses (`arcRequest(s)`, `enrichRequest`, `chapterSummaryRequest`) and comparing
hashes:

- Arcs: the Plan page shows an arc as out of date (`planArc`). The context
  still carries an out-of-date arc, labelled as written before later changes
  and possibly out of date, so the scenes in context win where they differ
  (`arcLine` in `context/assemble.ts`, the one place that decides; a current
  arc is sent unlabelled). Nothing rewrites an arc without the writer asking,
  so leaving it out would drop a lead character's history after any edit.
  The exception: text of a story the Assistant is turned off for must never
  reach the model, and an out-of-date arc may retell one. The arc job stores
  the stories it read (`characters.arc_summary_stories`, plain ids), and an
  out-of-date arc is left out unless every one of them still exists, is out
  of the trash and is still read (`buildScopeEntities`). The list is on the arc, not derived
  from mentions, so it holds after the muted scene is deleted, the character
  is written out of it, or the story is deleted for good; no save writes
  anything for it. Arcs from before the column were given every story of
  their universe by migration 0093. Unmuting brings the arc back. Only the writer's Refresh arc writes one,
  and it always calls the model. Only the characters that make the entity
  cap are checked, and the check reads one row per scene.
- Chapter summaries: the context and an attached chapter leave an
  out-of-date Assistant-written one out (`chapterSummaryToSend`, used by
  `storySkeleton` and `attachments.ts`), and the summaries pass rewrites
  exactly those. One the writer wrote (no `summary_generated_at`) is never
  out of date. An export marks an Assistant-written chapter summary with
  `summary-by: assistant` in chapter.md, and an import stamps such a summary
  with `summary_generated_at` and a null `summary_input`, so it reads as out
  of date: it is left out of the context until a summaries pass rewrites it,
  rather than being taken as the writer's own (#1655). A scene's summary
  travels the same way in its scene file.
- Enrich reads: the pass (`enrichUniverse`) builds every mentioned entity's
  request and sends only those whose hash differs from the stored one. The
  hash covers the entry's name and its passages, not what is recorded on it
  (aliases, details, whether a summary is asked for), so accepting what a
  read suggested does not buy another read of the same passages. The pass
  builds only the fingerprint (entry row and passages); the summary check
  that shapes the messages runs only for an entry it sends. A Suggest
  details read (`enrichEntityFromText`) stores the same fingerprint, taken
  before it reads, when it ran to the end (no part failed, nothing was
  stopped, capped or skipped) and read every scene behind the pass's
  passages whole (every piece of a scene split across parts), so the pass skips that entry until its input changes (#1371). A
  story-scoped read of an entry mentioned in other stories does not cover
  them and stores nothing. A cut-off Suggest details reply stores no
  `unusableReplyMark`: its request is not the one the pass sends.
- A reply that cannot be used (an enrich read cut off at the reply limit, a
  chapter summary that comes back empty) stores an `unusableReplyMark` in
  place of the fingerprint: the request's hash with the role's model, tuning
  and extra fields (`roleReplySettings`). The pass skips a request whose mark
  matches, and an enrich pass still counts it as cut off in its notice; a
  new request, model, reply limit or setting sends it again. The entry is
  not marked read and the summary is left as it was.

An arc and a chapter summary read scene summaries, and an Assistant-written
scene summary is itself only current while its scene has not changed
(`summary_generated_at` against `updated_at`). So both builders take a scene
summary only while it is usable (`usableSceneSummary` in
`summary-currency.ts`: the writer's own, or the Assistant's while current).
For an arc the paragraph around the first mention stands in, marked "passage
only" (at most about 350 characters either side, cut between words); for a chapter
the scene is left out. An edit to a scene therefore puts what was written from
its summary out of date at once, without waiting for a summaries pass. The
pass rewrites scene summaries first and chapters from the result, so it
converges in one run, and a rewritten summary that comes out the same puts
the arc and chapter back to current. The other readers of scene summaries
(the recap, the focus scene, neighbouring scenes, the outline's scene lines,
an attached story outline, `list_scenes` and `get_scene`, which MCP clients
share, and the review survey) send an out-of-date Assistant summary with a
note in front saying so (`sceneSummaryToSend`, the one source of that note),
as an out-of-date arc is sent (#1321); `list_scenes` and `get_scene` also set
`summaryOutOfDate`. The summaries pass clears an Assistant summary whose scene
has been emptied, under the same compare-and-set as a write, and splitting a
scene clears it at once (#3066); the writer's own summary is never labelled or
cleared.

So a save runs no Assistant bookkeeping and takes no Assistant lock, the same
request is never paid for twice, and a change that is undone reads as current
again. `arc_summary_at`, `assistant_enriched_at` and a chapter's
`summary_generated_at` are plain written-at times. A job stores the hash of
the request it sent, so a change that lands during the call leaves the result
out of date with no compare-and-set. A release that changes a prompt's wording changes every fingerprint of
that kind. Scene summaries keep their timestamp rule
(`summary_generated_at` against the scene's `updated_at`): they read only
their own row.

Rows from an earlier release. An arc's fingerprint is unchanged since
3.21.3, so one that was current still is; an arc without one reads as out of
date until the writer refreshes it. A chapter summary had no fingerprint
before 0092: migration 0094 gives one the release counted as current a
stand-in (`at-upgrade:` and a digest of its title and scene summaries, which
`chapterInputAtUpgrade` works out the same way), so it reads as current until
something it reads changes and the next pass swaps in the real fingerprint
without a call; one the release counted as out of date, or with a scene whose
own summary was out of date, is rewritten once. An enrich read stored by
3.21.4 or earlier (no fingerprint, or one that covered aliases and details) is
read again once: v5.0.0 dropped adopting those (#2538). The fifty-years-back times older releases wrote as marks mean
nothing once a fingerprint is stored.

A review job writes its progress to `assistant_review_runs` (one row per
pg-boss job id, a jsonb state: phase, scenes completed, current scene, counts,
and the failure list). The job status endpoint (`/api/jobs/status`) reads it while the job runs, so
the review window can show where the pass is; a retry of the same job after a
worker restart reads it too and skips the scenes already handled, unless the
settings key recorded in it (see below) differs from the retry's, in which case
the run starts over. The state
also records the scope the run was over (the same key the queue holds one
unfinished job per: the mode, the target and, for a copyedit, the categories
it checks), so a run that stopped at the spend cap is picked up by the
next run over that scope even though it arrives with a new job id; only the
newest run over the scope is looked at, it is adopted only if it was capped or
gave up after `MAX_FAILURES_IN_A_ROW` failed scenes
(or was itself a continuation of such a run that threw or was cancelled
before it finished), and it starts again with the whole ceiling, minus the
scenes whose pass failed and those edited since their pass read them, which
are reviewed again. A failure to read or adopt the earlier run fails the
attempt for pg-boss to retry rather than starting over.

Carrying on is the default, and the writer can opt out (#2234). The review
window's estimate runs the same `adoptCappedRun` lookup and, when a run would
be adopted and keeps something (a scene read, or a habit-survey unit surveyed
or part-way; summaries stay on the scenes either way, so they do not count),
reports `carryOn: { read, total }` (scenes in scope it already read) and
prices only the scenes left and the habit-survey units not yet surveyed; the window then shows a checkbox, ticked
by default, to carry on. Unticked, the estimate is asked again with
`startOver: true` and prices every scene, and the job is queued with
`startOver: true` in its payload (left out otherwise, so every other caller
carries on as before; it is not part of the singleton key). A start-over run
with no row of its own drops every row over its scope that a later run could
adopt (`dropCappedRuns`: capped, or an unfinished continuation of one), so
neither it nor a later run picks the old work up; a retry of the same job
still keeps its own progress. Only the cap-stop continuation is affected:
the summaries already brought up to date and the notes the stopped run left
stay. The MCP endpoint cannot start a background review, so the choice is
not exposed there.

The same estimate also lists the writer's reviews still queued or running
over overlapping ground (#2235, `overlappingReviews` over
`findRunningAssistantJobs`): the same story, a chapter of a story reviewed
whole or the reverse, or a universe continuity check over the story's
universe, with areas that overlap (the general pass overlaps any copyedit;
entities and lore overlaps a continuity check). The window warns and the
writer can go back or start anyway. An identical request (same scope key)
is marked `same`: the queue's singleton key would refuse it with a 409, so
the window says so and offers only Back.

A scene pass that stops on the tool-call limit with notes staged is not done
(#2187): the run reviews the scene again straight away, up to three passes in
all (`MAX_BUDGET_PASSES`). The count is kept in the state (`budgetStops`) and
the scene stays out of the completed list until it finishes, so a retry or a
continuation that picks the run up part-way carries on with it under the same
bound. A later pass is shown the notes still open on or covering the scene
(its own open notes, everyone else's on the scene and the chapter pattern
notes that cover it). The list
has its own budget, 15% of the model's whole window (`priorNotesBudget`), or
12,000 tokens when the window is unknown (`UNKNOWN_WINDOW_PRIOR_NOTES_TOKENS`),
since the gateway has no context guard then. The unknown-window figure is for
the default lookups per review area and scales with that setting, to about
14,063 tokens at 100 (#2219). Within it every note is listed in
full (clipped to 280 characters); when they do not all fit, each goes in a
shorter line (a comment cut to 120 characters, a suggestion's passage to 70
and its replacement to 60), and only when even that is too much are the oldest
left out (`newestNotesWithin`). So a long run of stopped passes cannot crowd a
small window, while the 256 notes of a full review's three passes (at the
default lookups per review area) are all
listed, shorter where needed, on an unknown window or any window from about
80k up.
While one
from the stopped passes is still open, told the last pass ran out of tool
calls and to carry on with what it had not covered; if the writer has decided
all of those, it gets the usual wording. It is also shown the notes the stopped
passes staged that the writer has since rejected or resolved, newest first and
at most 40 of each kind (`TURNED_DOWN_CAP`), and is not invited to say the
scene is already strong. The reviewed-at stamp is the first pass's for the
whole sequence, and a retry or a continuation drops the count of a scene
edited since then, so the bound is per edit: accepting one of the scene's
suggestions and continuing starts the count over. The start of the sequence
is kept apart (`stopSequenceStart`) and survives that reset, so the fresh pass
gets the full budget but is still shown the notes from the stopped passes the
writer turned down; it is dropped once a pass on the scene finishes without a
stop. A row saved before it was kept falls back to the reviewed-at stamp. A
pass that fails after a stop keeps the count and the sequence start, and
within a continued run the continuation that reviews the failed scene again
carries on from them rather than starting over. A scene that stays done drops
its sequence start when a run is continued. A pass that stopped without staging anything, or a scene's
third stopped pass, is reported as stopped early. A focused or full pass asks
for the account's lookups per review area A for each area it checks; a later
pass asks for one area's A. A is "Lookups per review area" on the Account
Assistant page, stored as `reviewAreaBudget` in `users.llm_config` only once
the writer sets it (16 to 100, default 64; #2219). The gateway takes the
larger of that and the account limit L and caps it at its 200, so a
full-review scene's worst case is min(max(3A, L), 200) + 2 x max(A, L) calls
(max(192, L) + 2 x max(64, L) at the default), halved under the minimal tool
profile. A
general review (no areas ticked) asks for no budget of its own, so every pass
runs on L and its worst case is 3 x L calls (3 x L/2 under the minimal
profile), where before #2187 it ran once. A
pass the spend cap interrupts, or one that fails, is not counted toward
`MAX_BUDGET_PASSES`; after each such stop the scene is not tried again until
the writer runs the review again, so the calls those passes spend stay bounded
too. Notes a pass
staged before it threw (the spend cap, a cancel, a refusal, a provider
failure) stay on the scene and count toward the run's total
(`notesStagedBefore`). The same holds for the consistency confirm rounds,
where a stop between rounds or in a passage lookup keeps the earlier rounds'
notes (`keepNotesStagedBefore`), and for the pattern fix rounds.

A copyedit capped
under the key from before v3.21.3 (no categories in it) is not continued; it
starts over. A whole-story or chapter review also records a short hash of the
settings its prompts read (`reviewSettingsKey`: the story language, plus the
Assistant preferences and the story's style notes for a pass that reads the
wording, and the native language where the prompts hint at it), kept beside the
scope rather than in it so the queue key is unchanged; a capped run with a
different hash is not continued, so a changed setting starts over instead of
counting notes made under the old one as done. A row saved before the hash
was recorded has none and is continued as before. A run reads the
language, the preferences and the style notes once when it opens
(`readReviewSettings`) and uses those values for every scene review, the
pattern pass and the story frame, so an edit made while the run is going
cannot split it between two sets of settings; the edit applies from the next
run. The rows are
disposable, and a daily worker sweep drops those older than 30 days. The
review enqueue holds one unfinished job per scope (and the summaries enqueue one
per story), so a duplicate request cannot start a second pass over the same
scenes and is answered with a 409, and the Assistant
queues send with an expiry of hours rather than the pg-boss default of 15
minutes, which would hand a long run to a second worker while the first is
still going. A heartbeat (60 seconds) catches a worker that died, so its job
is retried in minutes rather than after the expiry, and pg-boss's job signal
is passed into the run so an expired or stopped job also stops calling the
model. A run that pg-boss is going to retry (its signal aborted with retries
left, or its job moved to a retry or picked up again under a newer start time)
sends no notification, so the writer hears once, from the run that finishes. The worker runs up to four Assistant jobs at once but one per writer
(the job's pg-boss group), and every model request has a ten-minute idle
timeout in the egress layer, so one writer's hung endpoint stalls only that
writer's queue. A running job's activity card has a Stop button, which
cancels the writer's own job (freeing its key at once); the worker aborts the
run at its next heartbeat. The top bar's Background jobs list
(`BackgroundJobs.svelte`, always in the author bar) lists
the same jobs with their start time, Open and Stop, so a job whose card was
dismissed can still be found and stopped. Each job's spend is kept per pg-boss job id in
`assistant_job_spend` while a cap is set, so a retry of the same job carries
on against the ceiling instead of starting at zero. Before it reviews
anything, a story-level pass refreshes scene summaries that are missing or
stale (the `assistant-summaries` logic, called directly), since both the
context assembly and the cross-scene pass read them.

### Cross-cutting

- Gate: every surface checks configured-and-enabled (see "Gating and
  discoverability") before rendering or calling.
- Rate and cost: reuse `rate-limit.ts` and the write-guard on the streaming
  endpoints; the gateway adds the tool-call budget and a token ceiling.
- Logging: `log.ts` structured events per completion (model, surface, token
  usage, egress decision), without logging prose.
- Errors: provider failures, egress denials, and timeouts become typed errors
  the endpoints render as clean SSE error events; a blocked egress is a 4xx
  with a clear message, not a 500.

### Testing, in the three layers

- Unit: context assembly and token budgeting, the egress policy decisions
  (table-driven IP cases - the SSRF guard is exactly the kind of pure logic to
  pin down), config merge/decrypt, prompt assembly, tool-call parsing.
  Provider mocked.
- Integration: the streaming endpoints and worker jobs against a throwaway
  Postgres with a stub provider returning canned streams and tool calls -
  asserting a write tool produces a suggestion and commits nothing, the gate
  blocks when not configured or disabled, and review jobs write and reanchor.
- End-to-end: one journey - configure an endpoint (a local stub), open the
  Assistant tab, ask a question, accept a suggestion.

## Schema touchpoints

- `users.llm_config`, `stories.llm_config`: already reserved; this fills
  them in (account: master `enabled`, endpoint, encrypted key, model-per-role,
  tool-call budget; per-story override is model selection and a mute).
- `lore_entries.activation_mode`: already reserved; context assembly
  activates it.
- `app_settings`: new rows for the egress policy, the host whitelist, and
  the optional tool-call-budget ceiling.
- Review tables: a third reviewer attribution for the Assistant (synthetic
  reviewer row or a flag column), TBD at build time.
- Cached character arc summaries: `characters.arc_summary_md` and
  `arc_summary_at` (migration 0079), with the fingerprint of their request in
  `arc_summary_input` (migration 0082) and the stories it read in
  `arc_summary_stories` (migration 0093). `chapters.summary_input` holds the
  fingerprint for chapter summaries (migration 0092).
- Scene drafts: `assistant_drafts` (migration 0096), one row per draft asked
  for, with at most one undecided draft (pending, running or ready) per
  writer and scene. It cascades with its user, story and scene. A chapter
  draft's rows carry `chapter_id` and `position` and share a `job_id`; there
  is no table for the run itself. Deleting the chapter sets `chapter_id` to
  null and keeps the rows (the scenes stay in the story, so their drafts
  do); `position` is what marks a row as one of a run. The row is written
  with its `job_id`, which the queue is then given as the job's id, so a row
  whose job was never queued is told from one still waiting. Indexed by
  story, job and chapter.
- Language: `universes.language`, `stories.language` and
  `users.native_language` (migration 0122), nullable text holding a tag from
  `#lib/writing-languages`. See "Language and spelling convention" above.
- Assistant preferences: `universes.assistant_preferences` and
  `stories.assistant_preferences` (jsonb, not null, default `{}`) with
  `assistant_notes` text beside each (migration 0123). See "Assistant
  preferences" above.
- Style sheet: `universes.style_sheet` and `stories.style_sheet` (nullable
  text, migration 0148). See "Style sheet" above.
- Persisted chats: `assistant_chats`, with `chat_id` on
  `assistant_chat_messages` and `assistant_chat_summaries` (migration 0080,
  which made each earlier conversation its scope's first chat).

## Open questions

- Are the per-role system prompts shipped-fixed or writer-editable?
  Recommendation: shipped-fixed in the first cut, to keep the rubber-duck a
  writing aid and not hand back the role-play escape hatch the design
  closes. Editability is a deliberate later question. (It is the writer's
  key and model, so misuse cannot be prevented; the question is whether the
  UI invites it.)
- Exactly how the Assistant reviewer is attributed in the review schema.
- The context token budgets and truncation strategy (calibration, needs a
  corpus).
- Whether continuation and co-author share a model setting or split.
- The tool loop shape for write tools: a constrained propose-once/stage
  (leaned to above) versus a full agentic loop (also viable, especially for
  read-heavy Q&A). The two can coexist - read tools loop, write tools stage.
Settled here, recorded so it is not re-litigated:

- Context-aware grammar and spell-check route through the Assistant's editor
  and reviewer capability over the bring-your-own endpoint, not a bundled
  model. Browser-native spell-check stays for basic spelling. A dedicated
  grammatical-error-correction model is small (roughly 60M-350M params, or
  zero with a rule engine), so size was never the obstacle; bundling one is,
  since shipping a model in the core stack crosses the "no bundled AI, bring
  your own endpoint" line and changes the self-host footprint. The decisive
  point is capability, not weight: a small GEC model only sees local context
  (a sentence or two), while the review agent already has the whole story,
  the entity details, and the mention index, so it catches both local grammar
  and story-level continuity from one surface - the bundled model would only
  do the weaker half. Grammar is therefore advisory only, delivered through
  the existing accept/reject suggestion surface (grammar-checking creative
  prose is perilous - fragments, dialect, and stylized voice read as errors),
  never auto-corrected. An optional off-by-default grammar service (for
  writers who want grammar with no creative AI at all) stays available as a
  later escape hatch if demand appears, but is not built.

- The tool-call budget stays account-level (plus the admin ceiling), not
  per-story or per-universe. Nothing about a story changes the
  cost/compute trade-off; a dense universe needing more retrieval is a signal
  to improve context assembly, not to add a per-universe dial. Revisit only
  if a better assembler cannot close the gap.
- Per-content context exclusion (a "do not send this scene/note" flag) is not
  built. Lore already has `activation_mode` for injection control; a
  scene/note exclude flag is YAGNI until a real need appears.

## Sequencing sketch

Not a contract, but the natural order, foundations first:

1. Gateway module, OpenAI-compatible adapter, egress policy + admin
   whitelist, account config UI + test connection, encryption. No surfaces
   yet.
2. Chat (rubber duck) on the Assistant tab, ephemeral, with
   reference-in-chat.
   The smallest surface that proves the plumbing.
3. Context assembly tiers + grounding, exercised first by chat Q&A about the
   world.
4. Review surface: Assistant-as-reviewer, single-scene first, then the
   whole-story background job; continuity check; scene-split suggestion.
5. Inline: co-author, then continuation.
6. Tool use and structural actions (create scene from template, entity
   enrichment), each as a human-approved change.
7. Background enrichment: summary maintenance, character arc summaries,
   recap.
8. Deferred refinements: chat persistence and browsing. (The native Claude
   adapter and provider presets have since shipped; see "Configuration".)

## Frontend wiring map

Written as the hand-off for the frontend work; it now records where each
surface landed. Status markers: [built] the helper or surface exists and is
tested; [to build] not built yet (only the deferred items below).

Everything that touches the key or the endpoint is server-only. The browser
never calls the model endpoint; a SvelteKit `+server.ts` (SSE) or a form action
calls the gateway, which proxies through the egress guard.

### Gating (render nothing when off)

- [built] `accountLlmView(db, userId)` and `resolveLlmConfig(db, userId, storyId?)`
  (`llm/config.ts`). The gate is `assistantGate(...)` -> `{ configured,
  accountEnabled, tabEnabled, surfacesEnabled }`.
- [built] Feed the gate into the layout load (the way asset-backed features
  hide when no bucket is set), so the Assistant tab, editor menu items, and
  continuation render only when allowed. Rule: tab needs `tabEnabled`; in-editor
  and in-menu surfaces need `surfacesEnabled`; nothing renders when not
  `configured` or the master is off.

### Account Assistant settings (configure + enable)

- [built] Read: `accountLlmView` (never exposes the key; has `hasKey`,
  `assistantName`, `persona`, `models`, `toolCallBudget` (stored as
  `toolCallLimit`), `toolProfile`,
  capability flags, `cacheTtl`, the prices (`modelPricing`, the discovery
  snapshot, and `modelPricingManual`, what the writer entered, which wins;
  `effectivePricing` merges them), and the context windows: `modelContext` (the
  discovery snapshot) and `modelContextManual` (what the writer entered, which
  wins). `modelContextWindow(config, role)` resolves the window for a role's
  model, or undefined when unknown.
- [built] Save: `saveAccountLlmConfig(db, userId, input)` (blank `apiKey` keeps
  the stored one; validates the endpoint). Persona presets: `PERSONAS`,
  `Persona`, `MAX_ASSISTANT_NAME` (`llm/prompts/persona.ts`) for the tone
  dropdown and name field.
- [built] The master toggle (kill switch) is the `enabled` field. Keep the
  privacy disclosure on this control (see "The kill switch as a prominent
  control").
- [built] The settings page at `/account/assistant` (the account sidebar shell's
  Assistant section). Form actions `toggleAssistant`, `saveAssistantIdentity`,
  `saveAssistantEndpoint`, `saveAssistantModels` call `saveAccountLlmConfig` (each
  reads the current view and overlays only its fields). The kill switch reads
  inverted (engaged means off) and dims the config below while off.

### Endpoint setup helpers (so a non-technical writer does not type a model name)

- [built] Model discovery: `discoverModels(db, userId)` (saved config) or
  `listEndpointModels(db, conn)` (submitted-but-unsaved endpoint/key). Returns
  sorted model ids for a dropdown. (`llm/models.ts`)
- [built] Test connection: `testAccountConnection(db, userId, model?)` /
  `testEndpointConnection(db, conn, model)` - sends a tiny prompt and returns the
  model's reply.
- [built] Capabilities: `probeAccountEndpoint(db, userId, model?)` /
  `probeEndpoint(db, conn, model)` - returns `{ supportsStreaming, supportsTools }`
  for a "tools: supported / not" line. Save these onto the config (via
  `saveAccountLlmConfig`) so the gateway withholds tools when unsupported.
- [built] On `/account/assistant`: a "Test connection" button (`testAssistant`
  action). "Discover models" is on the Assistant profile under Account >
  Connections (`discoverConnectionModels`), and fills the per-role model
  `<select>`s from what it stored on the profile. Capability probing on this screen is deferred
  (no "tools: supported" line yet); the probe helpers remain available.

### Admin egress policy (the SSRF control)

- [built] `egressPolicy(db)` / `saveEgressPolicy(db, { policy, allowlist })`
  (`llm/egress.ts`); policy is `block-private | allowlist | open`.
- [built] A Site admin section (policy select + host allowlist). No help
  article needed (Site admin).

### Per-story override (the Assistant tab's mute)

- [built] `saveStoryLlmOverride(db, storyId, { enabled?: false | null, models? })`
  - `enabled: false` mutes this story, `null` clears the override (back to the
  account default). A story can only subtract.
- [built] The mute control on the Assistant tab.
- [built] Model pickers per story and per universe (#1266):
  `saveUniverseModels`, the `saveAssistantModels` action on both settings
  pages, and `GET /api/assistant/models?universeId=` for the list.

### Chat (the Assistant tab) - sequencing step 2

- [built] `POST /api/assistant/chat` as an SSE `+server.ts`. It should:
  1. assemble context: `assembleContext(db, { userId, storyId, sceneId?, focusText? })`
     (`llm/context/assemble.ts`), then `buildSystemMessage(context)`;
  2. call `stream(db, { userId, storyId, sceneId?, role: 'chat', enableTools: true,
     messages: [systemMessage, ...clientTurns] })` (`llm/gateway.ts`);
  3. forward the `StreamEvent`s (`token` | `done` | `error`) to the browser as SSE.
- [built] The gateway prepends the persona system message itself and runs the
  tool loop; the client holds the transcript (ephemeral first cut). Suggested
  prompt chips can be seeded from `context.sources` (entities/scenes/lore).
- [built] Grounding: `context.sources` carries entity ids, scene ids + titles,
  and lore ids; `find_appearances` (a tool) returns mention offsets for "jump to
  the source" links, the same way appears-in snippets already work.

### Inline (editor) - sequencing step 5

- [built] `POST /api/assistant/continuation` and `/api/assistant/coauthor`
  SSE endpoints. Continuation: `stream(..., role: 'continuation', enableTools:
  false)`, no context needed beyond the current text the client sends. Co-author:
  build context with `assembleContext` first, `role: 'coauthor'`.
- [built] The CodeMirror ghost-text extension (its own compartment, distinct
  from entity autocomplete) and the co-author side panel (insert / edit /
  reject).

### Review (Assistant-as-reviewer) - sequencing step 4

- [built] The Assistant writes through the existing review framework as a third
  author. Single-scene review: call `stream`/`complete` with `role: 'reviewer'`
  and `enableTools: true`; the model uses the `suggest_edit` and `leave_comment`
  tools, which stage `review_suggestions` / review comments authored by the
  Assistant (nothing is applied to prose).
- [built] Render: `listSuggestions(db, storyId)` and `listThreads(db, storyId)`
  (`review.ts`) now carry `isAssistant` (badge it) and `reviewerName` resolved
  live from the assistant's name. Accept/reject is the unchanged
  `decideSuggestion` / `setThreadResolved`. The existing author-review screen
  already renders these.
- [built] Entry points (left-sidebar "Review this scene/chapter", story
  settings "Review this story", palette command). Whole-story review is a
  background worker job (see below).
- [built] The cross-scene continuity pass (the tail of a full review, and the
  standalone story and universe continuity jobs) runs in two stages instead of
  one whole-story turn. Stage A (survey) sends the scene summaries in story
  order, with a body excerpt where a scene has no summary yet, on a lean context
  (the frame and the entities), offers no tools, and asks for candidate
  contradictions as a JSON array of `{ sceneIds, claim }`. The adapters have no
  structured-output mode, so the reply is parsed leniently (the first JSON array
  in it, fence or prose around it tolerated) with one corrective retry before
  the pass fails. A listing that outgrows its budget (half the reviewer model's
  context window, the provisional 6000 tokens where the window is unknown) is
  split into sequential chunks, each surveyed on its own. Stage B (confirm)
  takes each candidate in turn, up to a cap of 24, with the full text of the
  scenes it names fetched server-side (bodies capped to fit) and only
  `leave_comment` and `suggest_edit` offered; a note is staged only if the
  contradiction is real, and a scene id the survey invented is dropped. This
  replaces the single pass that put the whole story in one context and read
  every scene through `get_scene`, which overflowed a small window silently and
  ran into the gateway's 200-call ceiling on a long story. A pass that finds
  nothing now stages nothing (the old design had the model leave an "everything
  holds together" comment on the first scene); the job's notification already
  reports that it found no continuity issues.

- [built] One theme per note (#1131): the review prompt asks for one comment
  per theme, so a recurring pattern, a pacing observation, and an overall
  impression arrive as separate notes the writer can resolve on their own. A
  pattern note opens with "Pattern note (<the pattern>):".
- [built] Pattern notes and the guided pass (#1132): `leave_pattern_note`
  stages a whole-scene note and the edits that fix each instance in one call,
  linked through `review_suggestions.pattern_thread_id` (nullable, set null
  when the note is deleted). Edits that do not locate are reported back; a
  retry with the same comment adds to the open note. A comment that does not
  open with "Pattern note" (the Assistant may translate the label) adds only
  to a note that already has edits linked to it or that the same turn
  opened (#2509), so a plain comment with the same opening is never taken
  over (#2508). It is left out of the
  minimal tool profile, and the prompt only mentions it when it is offered.
  "Work through this" on the note walks its pending edits in reading order
  (client state in `ReviewWorkspace`, `PatternPass.svelte`): Accept, Edit (an
  owner override on accept, recorded as the applied replacement), Skip, Stop.
  After an accept, `/api/assistant/pattern-reread` sends the changed paragraph
  and one either side with the note, offers only `suggest_edit` held to that
  window (`ToolScope.editWindow`) and linked to the note
  (`ToolScope.patternThreadId`) and to the accepted edit
  (`ToolScope.followsSuggestionId`, stored as
  `review_suggestions.follows_suggestion_id`, set null when that edit is
  deleted). A follow-up joins the back of the queue, after the note's own
  edits, oldest first (#1296), so the pass only moves forward; so does an
  edit a thread answer staged because the writer asked for it (`askedFor` on
  the listed suggestion, from `staged_for_comment_id`). Under an app's note the
  re-read runs only when the note opens with "Pattern note" (`isPatternNote`):
  an app may link an edit to any note of its own, and a plain note has no
  other instances for a follow-up to fix. An app's `leave_pattern_note` adds
  the label ("Pattern note: ") to a note that does not open with it, so its
  pattern notes are always re-read (and a retry finds the same note). The Assistant's own notes are not
  checked, since a model writing in the story's language may translate the
  label, and the only plain notes it links edits to hold asked-for edits,
  which are never re-read. The pass shows every edit of
  the note as one list (#1297): the current one full with its buttons, the rest
  faded with their outcome, and a follow-up links back to its original. The
  re-read's status shows as a corner activity card (#1295). An earlier card
  opens in place (`PatternPassCard.svelte`) with its paragraph and reason, and
  a later one can be picked as the current step, the one it replaces staying
  pending (#2270). The writer can change their mind there: an accept records
  where it landed (`review_suggestions.applied_revision_id`, the `suggestion`
  revision it wrote, and `applied_start`, the offset of the replacement in it),
  and `reviseAcceptedSuggestion` maps that span onto the scene as it now reads,
  under the same locks as an accept (scene, then edit). It puts back the
  original (the edit becomes rejected) or writes new wording (the edit stays
  accepted with that wording, so `get_review_note` reports what is in the
  text), and records a revision. It is refused when the accepted words, or the
  characters touching them, changed since: nothing the writer typed is
  overwritten (a line break saved from \r\n to \n still counts as the same),
  and on a scene in the trash, as every decision now is. The revision is
  labelled "Put back the original" or "Changed wording". The re-read and an
  app's follow-up place the edit from its landing too (`placeAcceptedEdit`).
  A rejected pattern-note edit can be set back to pending
  (`reopenRejectedSuggestion`). Accepts from before the columns stay closed.
  New wording is re-read like an accept, unless a follow-up to the edit
  already exists. Accepted cards on the review page offer Undo through the
  same function; rewording stays with pattern-note edits.
  Round 1 fixes (#2311): an undo keeps the landing, which marks the edit as
  put back, so any edit put back can be reopened (Reopen on its card), not
  only a pattern note's. While the writer's own wording is in the text (an
  accept with other wording, or new wording after it),
  `review_suggestions.proposed_replacement` (migration 0148) keeps the
  author's proposal, and a reopen puts it back as the replacement, so the
  writer's words never show as the Assistant's. The history notes "Your
  wording" and "Changed wording" are labels only. Reopening is refused while
  another pending edit placed on the same span overlaps it. An undo rejects
  the edit's pending follow-ups, and `createSuggestion` checks again under the
  scene lock (which an undo also takes) that the followed edit is still
  accepted and has no follow-up from the same author, so a re-read still
  running after an undo, or two re-reads of one edit, stage nothing more.
  Every decision is refused on a scene in the trash, a reject included:
  restoring the scene first is the one rule for all of them, and a reject on
  a trashed scene would decide an edit the writer cannot see in context.
  Line breaks in wording from the review page's forms are stored as \n, as
  the editor has them.
  Round 2 fixes (#2317 to #2327). One rule for follow-ups of an edit that
  was put back: the undo withdraws its pending follow-ups, which leaves them
  rejected and stamps `review_suggestions.withdrawn_at` (migration 0148;
  `withdrawnFollowUp` in `review.ts`). A
  withdrawn follow-up does not count as the edit's one follow-up
  (`followUpExists`, the check under the scene lock in `createSuggestion`,
  and the app's partial unique index, also 0148), so an edit reopened and accepted again is re-read again (the
  re-read's in-process memory is keyed by the accept's landing revision
  too). It is never reopened, and is left out of the turned-down notes a
  later pass is shown. A follow-up the writer turned down still counts, and
  can be reopened only while the edit it follows is accepted (the reopen
  holds that edit's row, so an undo either lands first or withdraws the
  reopened follow-up after); the card offers no Reopen otherwise. The review
  page and the guided pass mark a withdrawn follow-up Withdrawn with a line
  saying why, and a turned-down one waiting on the edit it follows with a
  line saying to accept that edit again (`followedNotAccepted` on the
  listed suggestion; #2374). The MCP pass card does not count a withdrawn
  follow-up as decided. A rejected
  edit is shown, to the writer and to `get_review_note` and the later
  passes, with what was proposed (`coalesce(proposed_replacement,
  replacement)`), never the writer's own wording. An accepted edit whose
  words the writer has since changed keeps its place in the scene's order
  (mapped from its landing's start). An undo locks the edit and the
  follow-ups it withdraws in one statement in id order, and Clear review
  notes locks suggestions and threads in id order, so the two cannot
  deadlock (covered in `lock-order.test.ts`). A pass edit is discussed in
  its own suggestion thread, which sits on the edit's scene (a pattern note
  may sit on another): Clear review notes takes the thread with a cleared
  edit, and keeps a decided edit whose thread has a reply since the page
  loaded, as for any suggestion; deleting a scene for good takes the thread
  with the edit, and the trash keeps both, so a restore brings them back as
  they were. The note's own comments are not touched by either.
  `ensureSuggestionThread` takes KEY SHARE on the scene before the thread
  insert locks the story through its foreign key, the scenes-then-story
  order a purge takes (#2381), and deleting a scene for good locks its
  suggestions before anything else (#2343), the order Clear review notes
  takes them in. Accept and Undo on a review page card say so on the card when
  the open editor could not be saved first.
- [built] Reasons on suggested edits (#1304): `suggest_edit` and each
  `leave_pattern_note` edit take an optional one-sentence `reason`, stored on
  `review_suggestions.reason` (nullable, whitespace collapsed, cut at 300
  characters) and shown as "Why:" under the change on the suggestion card and
  the guided pass. The review, chapter pattern and re-read prompts ask for it.
- [built] Chapter pattern pass (#1136), opt-in from the review modal
  (`patterns: 'chapter'` on the review job; part of the run's scope key). Runs
  before the scene loop (`pattern-pass.ts`): stage A surveys each chapter with
  two or more scenes (story frame only, the prose in chunks of the survey
  budget, one corrective retry) for up to 5 recurring habits as JSON; stage B
  creates one whole-scene note per pattern on its first scene and, per scene
  it names, one request offering only `suggest_edit` linked to the note
  (`ToolScope.patternThreadId`). Survey results, note ids, and applied scenes
  live in `ReviewRunState.patterns`, so a resumed run neither re-surveys nor
  repeats a scene. Open pattern notes are handed to the survey (not reported
  again) and to each scene review as prior notes. The estimate prices the
  survey only; the apply stage is listed as unknown.
- [built] Whole-book pattern pass (#1137): `patterns: 'book'` on a
  whole-story review (a chapter review asking for it runs the chapter pass,
  `runPatternScope`). `planBookPass` lists the book in reading order under
  chapter headings and checks the survey against 80% of the reviewer's known
  window (`wholeBookFit`): it fits and goes in one request (up to 8
  patterns), or it goes chapter by chapter, each survey handed the patterns
  found so far (name and description) and merged by name. An unknown window
  is not offered in the modal (`{ wholeBook: true }` on the review-job
  endpoint answers the check without contacting the endpoint). Notes name
  the chapters. A survey retry relies on the Anthropic adapter's existing
  cache of the last user block, so no adapter change was needed.

### Background jobs - sequencing steps 4 and 7

- [built] pg-boss queues `assistant-review-v2`, `assistant-summaries-v2`, and
  `assistant-enrich`, all `exclusive` (names in
  `queues.ts`, enqueue helpers in `jobs.ts`, handlers in `src/worker/handlers.ts`,
  registered by `src/worker/index.ts`). The handlers call the gateway directly
  (`complete`/`stream`, no HTTP hop) and write through the same review/entity
  helpers. Entity enrichment for one entity, from a story (story Plan) or
  across its universe (universe Plan), is queued by `/api/assistant/enrich`
  as an `assistant-enrich` job that carries `read` (handler `entityDetails`,
  job kind `details` in the activity center), because a slow model can take
  minutes. Since #1170 the button reads full text
  (`enrichEntityFromText`, `enrich-context.ts`): every scene that mentions
  the entity with the scene before and after each in its own story, or, as a
  separate choice from a story, the whole book when it fits one request.
  The text goes first and the entity and instructions last. Text over the
  utility model's budget (four fifths of the window less the reply; 6000
  tokens when the window is unknown) is read in parts in reading order, each
  told what the earlier parts found. Each part's finds are staged as it is
  read, so a later part failing or the job being stopped keeps them. There
  is no ceiling on parts: the count shown first, the spend cap (checked
  between parts, keyed by the job) and Stop bound it. A read that fails
  before finding anything is retried; one that found something is not, and
  its notice says what it left. The same
  endpoint with `estimate: true` counts the read without sending it, and
  the editor asks before a read over 8000 tokens. The `assistant-enrich` job
  still sends snippets (`enrichEntity`, at most 16), over
  every mentioned entity in a universe whose request differs from the one its
  last read sent (`/enrich`; see "Out of date by fingerprint"), and a job
  naming a character rewrites that character's arc (`arc_summary_md`)
  instead. Each is stored with a hash of the request it was written from
  (`assistant_enriched_input`, `arc_summary_input`), and no save marks
  anything (#1197). A current arc is still rewritten when the writer asks.
- [built] Scene drafts (#1168, step 1): queue `assistant-draft`, exclusive,
  one unfinished job per scene (`queueAssistantDraft`, handler `sceneDraft`,
  job kind `draft` in the activity center and the Background jobs list).
  `/api/assistant/draft` answers the form's defaults, the estimate
  (`estimate: true`, nothing queued) and the request itself, which stages an
  `assistant_drafts` row and queues the job; an estimate over the spend cap
  is refused there. The job (`runSceneDraft`, `llm/scene-draft.ts`) checks
  the account switch and the story's mute again, then makes one `coauthor`
  request: `assembleContext` with `precedingProse` for the world, the
  preceding prose and the open scene, and `buildSceneDraftMessage`
  (`prompts/scene-draft.ts`) for the brief, the length, the point of view,
  how the next scene opens (prose the scene already holds is in the context
  once, and the message only says to carry on from it). The reply limit
  asked for comes from the length (`draftMaxTokens`: words times 1.4 plus
  headroom of a quarter of that and at least 400 tokens, held to half the
  context window), but the limit sent is the
  gateway's (`requestReplyLimit`, the one function the gateway and the
  estimate both call). A role that may think (always on the Claude provider,
  elsewhere with Thinking on or an effort set) gets the writer's "Longest
  reply" for Write when one is set, and otherwise the thinking default,
  because thinking is billed as reply tokens and counts toward the limit. A
  role that does not think gets what the draft needs, and a "Longest reply"
  can only lower that, never raise it (`boundedReply` on the request). The
  estimate counts the reply at the limit sent for every role, times the
  number of scenes, and always labels it "up to"; the cap refusal uses that
  figure, so the figure held against the cap is never lower than what the
  request can spend. `mayThink` on the estimate only changes the wording of
  the note. When the limit sent is shorter than the draft needs, the
  estimate says where the scene would stop and why
  (`limitedBy`: the writer's setting, or the model's window). It also
  reports `capEnforceable` (false with no price) and `warnUsd`, and prices
  the prompt at the cache write rate on the Claude provider. The spend meter is
  keyed by the job, and for drafts it counts with no cap set as well
  (`meterUncapped`), so a cap set or raised while the job runs is held
  against all of it. Before every send, a resend inside the gateway after a
  transient failure included (`mayResend` on the request), the job checks
  that what it has spent plus this request at its limit, priced by the
  settings in force then, stays under the cap (`wouldPassCap`); when it
  would not, the draft ends as capped, and its note gives the figures (what
  the next request could cost, what the job has spent, the cap) and what to
  do (`cappedNote`). A failure the worker would not run again (a refusal,
  an answer that is not a reply) keeps its own reason even with no room
  left. A chapter run capped before anything was drafted leaves the note on
  the scene it stopped at, as a failed draft. The resume of a paused reply
  asks `mayResend` too.
  Parameters in the writer's extra parameters that change what a request can
  bill are left off a bounded request: reply-limit names
  (`max_completion_tokens`, `n_predict`, `max_tokens` and the like) at any
  depth, so `options.num_predict` as well, and `n` and `best_of` at the top
  level and inside `options`, `extra_body` and `parameters` (a
  `response_format` subtree is never touched). Unbounded requests
  keep them all, so they cannot undo the limit the cost was
  counted at. A "Longest reply" equal to the draft's own figure counts as
  the draft's own. A reply cut off at the limit is kept as a ready draft
  with a note; a stop discards the draft; a failure marks it failed with the
  reason, to try again from the card. The cut-off notes say what would give
  more room by what set the limit (`limitSetBy`): the writer's "Longest
  reply" or the thinking default (raise it), the context window (a shorter
  scene or another model), or the draft's own figure (a longer scene, or
  Thinking on for Write when the model reasons first). A reply with no
  visible text in it (zero-width characters and a byte order mark do not
  count) is settled at once as failed, with such a note when the limit was
  all spent, and is not asked for again: it is
  paid for and would come back the same. A Stop that a read of the draft
  settled before the worker saw it (`settleOrphan`, whose minute of grace is
  measured in SQL against `created_at`) is still reported as stopped.
  `/api/assistant/draft/[id]` takes the
  writer's choice (fill, add, discard) for a draft they own, and a PATCH
  saves their edits to a ready draft's text (the draft row only). The PATCH
  and the two keeping choices are checked the way a scene save is: each
  carries `baseHashes` (required, 1 to 16), the `textHash` of every text
  this window has sent and not had answered plus the last one acknowledged,
  and is taken when the stored text's hash is one of them or the stored text
  is already the text sent. Otherwise it is refused with 409 ("This draft
  was changed in another window.") and the card offers to load the current
  text. The list is kept by `save-bases.ts`, which the scene saver uses too
  (the saver itself is bound to the scene endpoint, its title and markers,
  so only the bookkeeping is shared). So a save whose answer was lost and a
  save made as the page is left beside one still out are both taken, in
  either order. A page-hide save that puts the base text back, arriving
  before an older save still on its way, is told apart by order, not by
  hash: each editor copy (draft card, scene editor) names itself and numbers
  its saves (`save-order.ts`), the row keeps the copy and number that saved
  last (`save_source`, `save_seq`, on drafts, scenes, notes and entries), and an older save
  from that copy is answered `superseded` and changes nothing. The hashes
  are checked for the shape `textHash` writes. Text, a brief, a point of view or a scene line with a null
  character is refused with 400 (`readJson`). A blank PATCH is refused;
  Discard is
  how a draft is dropped. Asking and
  counting are gated on the Assistant being on for the account and story;
  reading a staged draft back, editing it and deciding it need only its
  owner, so a draft written before a mute or a switch-off is not stranded.
  The story page keeps the Assistant tab while such drafts wait
  (`waitingDrafts`: the writer's pending, running, ready and failed drafts
  whose scene is live and in the story, so one still being written can be
  seen and stopped), showing only the draft cards, a list of links to the
  drafts on other scenes (also on a muted story; one row a scene, the newest
  draft; a draft whose job is gone is settled as the list is read; and it is
  read again every few seconds with the shared pacing while one in it
  is being written), and a line saying the
  Assistant is off for the account; nothing there can ask for a new draft,
  and the tab goes when the last draft is decided. Links from notices and lists open the
  card without the form (`draft=show`); the scene menu's link opens the form
  (`draft=1`). In the panel a start is ignored for 700 ms after the estimate
  appears and on a double click or key repeat (`confirm-guard.ts`), unsaved
  edits live in module state by draft id and are flushed when the page is
  hidden (`draft-edits.ts`, which listens once for every edit held, with or
  without a card, never replaces held text with a read unless this window
  has never typed in or saved the draft, keeps the edit on a
  401 and frees it on 403 and 404). A draft kept or discarded in another
  window closes the card with a line saying so, on a refused save as well
  as on a decision. Text typed there and not saved stays readable until
  that is closed, and is found again by scene if the card was away when
  the save was refused (`strandedDraftText`). The browser asks before the
  page is left with such text, except while a card is showing the refusal
  (`conflictShown`). An open brief form is kept in
  `sessionStorage` until it is started, cancelled, or the writer signs out
  (`draft-forms.ts`; each field is read on its own, so an empty length does
  not lose the brief, and a draft reaching the scene another way does not
  drop it: asking again opens the form as it was left, with words typed
  after `/draft` replacing the brief only).
- [built] Chapter drafts (#1168, step 2): the same queue and table. The
  request (`/api/assistant/draft/chapter`: defaults, `estimate: true`, or
  the request itself) stages one `assistant_drafts` row per chosen scene with
  `chapter_id`, `position` and the chapter brief (`chapter_brief`, so "Try
  again" on a failed scene starts its form with the chapter brief and the
  scene's) and queues one job that carries the row ids in order and the
  chapter brief (`queueAssistantChapterDraft`, one unfinished job per
  chapter). The estimate is the sum of the scenes' requests, each later one
  counted with the scene before it (the settings and the scene-independent
  context are read once for all of them), and over the cap it is refused. The job (`runChapterDraft`) makes one `coauthor` request per
  scene. Each is told the chapter brief, the closing part of the scene
  drafted just before it (it is not in the manuscript, so the context does
  not hold it), and the writer's line for the next scene where the single
  draft would use that scene's summary. The earlier draft is carried only
  when it is the run's previous row, still undecided, and its scene is the
  live scene directly before this one; a draft already kept is in the
  manuscript, and a scene further back is not what this one follows. The
  estimate counts it the same way, at the earlier scene's limit. A scene
  that comes back with no text ends the run there, as failed with its note,
  keeping the drafts before it. Before every scene it checks the
  writer's Stop, that the Assistant is still on for the account and the
  story, and the spend cap (one meter for the job; the scene is not sent
  when it could take the run past the cap); any of them ends the run
  there, keeps the drafts already written and discards the rows not reached.
  A Stop during a request drops that scene whole. A scene deleted or moved to
  the trash by its turn is left out and the run goes on. A request that
  fails is retried with the job, and the retry carries on from that scene;
  when no retry follows, that scene's row is marked failed and the rest are
  discarded. A row the writer discards mid-run is passed over, and does not
  stop the job; while a scene's request is out the run checks its row every
  few seconds, and a row discarded meanwhile calls that request off as a
  writer's stop. The job status poll (`/api/jobs/status`) reports scenes settled out of scenes
  asked for (`chapterDraftProgress`), which the activity card and the
  Background jobs list show, and the notice says how many scenes were
  drafted and why the run ended when it ended early.

### Tool use and structural actions - sequencing step 6

- [built] Read tools (`get_scene`, `get_entity`, `find_appearances`,
  `search_text`) and prose write tools (`suggest_edit`, `leave_comment`) in
  `llm/tools/`. The gateway loop dispatches them, capped by the account
  tool-call limit (Lookups per reply). The run concludes once the model asks for a
  call past the limit, so using exactly the limit and then answering is not
  flagged as cut short. The frontend only renders the staged results (the
  `isAssistant` suggestions/comments).
- [built] `list_entities` (#3068) lists every character, place and lore entry of
  the universe, 100 at a time, with the stories each is added to; optionally one
  kind or one story's. Not offered to a review reply, which reaches only the
  entries on its quick cards.
- [built] `search_passages` (#1788) finds passages by meaning from the search
  index, offered only where the universe has a current index (see "Passage
  search tool" above); under `toolScope.storyOnly` it searches the thread's
  own story only.
- [built] Entity galleries (#2401): `get_entity` lists the entry's gallery
  (image id, caption, and the first 200 characters of the description; a
  character's arc comes before it, so an app's length cut does not drop the
  arc), `get_entity_image` returns one image with
  its entity, caption and description, and `search_entity_images` searches
  captions, descriptions and entity names in the universe. Owner-scoped and
  universe-scoped like the other reads; the same tools on MCP. The image itself
  rides with the tool result (`ToolOutcome.image`, `ChatMessage.images`) only
  for a model the writer marked "Can read images" (`modelVision` in the account
  config, per model id, cleared like typed prices when the provider or the
  endpoint's host changes) and always on MCP (as MCP image content); any other
  model gets the caption and description with a note saying why. Only PNG,
  JPEG, WebP and GIF up to 3.75 MB and 8000 px a side (read from the file
  header) are sent; the browser shrinks gallery uploads to 3.75 MB
  (`GALLERY_IMAGE_BYTES`), so only an image it cannot shrink, such as an
  animated one, is held back. The Anthropic adapter puts the image inside the
  `tool_result`; the OpenAI-compatible adapter follows the run of tool messages
  with one user message of `image_url` parts. The context guard counts each
  image as width x height / 750 tokens, capped at 4,800 on Claude and the
  other hosted presets. On Claude that is an upper bound. The other presets
  bill images by their own schemes, so there it is an estimate: most bill
  less, but a model that prices images high (gpt-4o-mini, about 25,000
  tokens for a large image) bills far more, and the spend check before a
  request undercounts it; the meter records what the endpoint reports. No
  per-model table is kept, as it would go stale. On the custom provider
  (an endpoint the writer set up, often a local model; `uncappedImages`) there
  is no cap, since such a model may not scale an image down (a Qwen-VL style
  model spends some 8,400 tokens on 2560 x 2560). The trade-off: a hosted
  model reached through a custom URL is overcounted, up to about twice for a
  full-size upload, so its context guard and spend check err early rather than
  late. An image of unknown size counts as a 2560 px square. One turn attaches at most 20
  images (past 20, Claude takes none over 2000 px) and at most 20 MB of
  base64 image data (`MAX_IMAGE_BYTES_PER_TURN`: every round resends every
  image, so this is what the largest request carries, under Claude's 32 MB
  request limit); later ones go as text. A round carrying images that any
  endpoint answers with 413, an OpenAI-compatible one with 400 or 422
  (some Mistral-style templates refuse a user message after tool messages),
  or Claude with a 400 whose error names an image ("Could not process image"),
  is sent once more without them, and the rest of the turn sends none. Not in the `minimal` profile.
- [built] The account `toolProfile` shapes the default set: `minimal` offers only
  `get_scene`, `suggest_edit`, and `leave_comment` and halves the budget, for
  endpoints running a smaller local model. A surface that names its own tools
  (the scoped review-reply turn) is unaffected.
- [built] The review-reply turn posts where guest reviewers can read it and
  carries their comments, so its reads are held to the thread's own story:
  `list_scenes` and `get_scene` under `toolScope.storyOnly` (live scenes of that
  story only), `get_entity` for a whole entry beyond the quick card, held to
  the entries those quick cards show and their links among them (#2564:
  guests may read what the reply quotes from it, as people the writer
  invited), and no `find_appearances` or `search_text`.
- [built] Review-thread replies run as a background job (#2275): queue
  `assistant-reply`, policy `stately`, `singletonKey` `reply:<threadId>`
  (one thread; an edit of a pattern note has a thread of its own), grouped by
  writer like the other Assistant queues. Per thread one job may wait while another runs: a
  question written while an answer is being written queues one follow-up,
  and a question while one waits joins it (409), since the waiting job reads
  the thread when it starts. The page sends every question, also one asked
  while an answer is on its way, and shows "is replying..." until each
  request it made has settled (a question that joined a waiting answer shows
  no card of its own). `/api/assistant/review-reply` checks the thread (and
  that its scene is not in the trash) up front
  (`checkReviewReplyTarget`, without building the turn). The thread must be
  the Assistant's by the same test `reply_in_thread` applies (`isOwnThread`):
  a note it opened, or the discussion under its own edit, whose first
  comment is the writer's reply on the card (#2345). The endpoint
  queues the job and returns its id; the page follows it
  through `job-status` (kind `reply`) and Background jobs, and reads the
  threads again when it settles, without moving the guided pass. The job
  (`answerReviewThread`) counts towards the spend cap (`jobSpendMeter`, a
  capped run settles failed with the reason). A run that posts no answer
  settles failed with the reason too, so the card never says "Answered" over
  an empty thread: the turn ended with no reply and no prose, its prose was
  longer than a comment may be (both also an `assistant_reply` notice, and
  each says when the edit's wording had already changed for this question,
  also by an earlier attempt of the job, read from `revised_for_comment_id`
  (#2369)), or the thread, its scene or the story is gone or in the trash (no
  notice) (#2346). A run that ends on an error a retry would repeat (no
  model, the Assistant off, declined, cut off) settles failed with the notice
  as its reason, so the card shows why (#2367). Each answer records the newest
  writer comment of the thread that the run read (`answers_comment_id`;
  only the owner's comments count, so a guest's comment is read but never
  answered), and a run (a retry, or a follow-up) whose newest writer comment
  is already answered posts nothing. Whether the run itself answered is
  judged by that column too, and `addComment` refuses a second answer to the
  same comment under the thread lock, so one run posts one answer even when
  the model calls `reply_in_thread` twice (#2368). It can post in the thread,
  stage new edits the writer asks for (see below), and revise the edit
  under discussion while that edit is still pending
  (`updateAssistantSuggestion` checks under the row lock): a decision the
  writer made meanwhile stands. It revises once per question: a revision
  records the writer comment the run answers
  (`review_suggestions.revised_for_comment_id`, migration 0148, no foreign
  key), and a revision for that same comment is refused, so a retry after a
  revision and a transient error, or a second call in the same run, cannot
  reword the edit again with no new word from the writer (#2347). A question
  written while an answer was working is a new comment, so its own run may
  still revise even if that answer revised after it was written (#2361). This is the in-app form of
  the rule an app's `update_suggestion` follows. An answer that could not be written is an
  `assistant_reply` notice, its own kind so muting reviewer replies does not
  hide it; a finished one shows in the thread only.
- [built] New edits from a thread answer (#2402). When the writer asks in the
  thread for edits ("file those as suggestions"), the run stages them with
  `suggest_edit`, offered by `reviewReplyToolNames` and scoped by the existing
  `ToolScope` fields: `editWindow` is the thread's whole scene (a rewrite the
  thread agreed on may sit in an earlier sentence than the anchor),
  `maxEdits` is 3 (`REPLY_MAX_EDITS`), and each call still counts towards
  Lookups per reply. The prompt offers it only for a request in the author's
  newest comment, which it repeats apart from the transcript so a reviewer
  cannot pass for the author, and otherwise the run answers as before.
  `suggest_edit` is not offered when a guest (or an app) wrote after the
  writer's newest comment. Guest comments are still in the prompt (#580), so
  the bound on an injected request is: the prompt rule, the reads stay
  story-scoped, a run with no writer comment to answer asks the model
  nothing, at most 3 edits in the thread's scene, and staged edits change
  nothing until the writer accepts them. Each edit records the writer
  comment it answers (`review_suggestions.staged_for_comment_id`, migration
  0149, no foreign key, like `revised_for_comment_id`). A run gathers the
  edits staged for every writer comment since the Assistant's last answer in
  the thread (a retry may answer a newer question than the attempt that
  staged them), and its prompt lists them with what the writer did with each
  (waiting, accepted, rejected) so the answer can name them. It is not
  offered `suggest_edit` when any of them were staged for the comment it
  answers (a retry cannot stage them twice). Edits staged for an earlier
  comment (whether that run failed for good or is still to be retried) do
  not hold back a newer question: the run may stage new edits for it and is
  told not to stage the listed ones again. A new edit may not cover the
  words of one of those that is still pending (`ToolScope.stagedForCommentIds`,
  checked in `overlapsPendingEdit` like the discussed edit and the note's
  own), so two pending edits never fight over the same words, also under a
  standalone edit or a resolved note. When the run posts no answer of its
  own (no reply and no prose, prose too long to post, or the spend cap held
  the next request back), that list is posted as the answer, so staged
  edits are always announced. Accepting one of these edits never starts the
  pattern re-read (`acceptedPatternEdit().askedFor`): the writer asked for
  it, and its note may not be a pattern note.
  Edits link to the note they came from through `pattern_thread_id`, no new
  column: in a note the Assistant opened, that note (its card then offers
  Work through this); in the discussion of an edit of a pattern note, that
  note, so the edits join its guided pass (#2275) with no separate
  machinery; in the discussion of a standalone edit there is no note, so
  they stand on their own and the answered comment is the only link. The
  review page shows edits asked for under any edit (standalone or of a
  pattern note) with that edit (#2437): the listed suggestion carries the
  answered comment (`askedIn`, from `staged_for_comment_id`),
  `stagedInDiscussions` finds the discussed edit whose thread holds that
  comment, and the Comments panel lists each one right after that edit's
  card, indented under a line "Asked for in the discussion above", with the
  usual suggestion card (accept, reject, its own discussion). They are
  siblings of that card in one keyed list, not inside it (the card is a
  button), so a card moving in or out keeps a half-typed reply. Only when
  the discussed edit is listed under the same filter; otherwise it shows in
  its own place as before. The guided pass is unchanged. A
  resolved note is not linked to. Clear review notes treats them as it
  treats any note's edits: each is cleared by its own status, and clearing
  the note leaves its pending edits standing on their own. While the thread
  discusses a pending edit, a revision stays `update_suggestion`, and a new
  edit over any of that edit's words, or over another pending edit of the
  note the new edits join (placed in the scene as it reads at the call), is
  refused. The answer names the edits it staged; each shows its
  usual card.
- [built] Discussing one edit of a pattern note (#2275): each edit has its
  own discussion thread, the same `review_threads.suggestion_id` thread a
  standalone suggestion gets (`ensureSuggestionThread`, created on the first
  question, on the edit's scene). The guided pass's Discuss posts there
  through the review page's `replySuggestion` action and the guided pass
  shows that thread under the edit. Turn-taking (`waitsItsTurn`), the
  answered check, `isOwnThread` (the edit's author answers, so the
  Assistant's follow-up on an app's note is the Assistant's to answer) and
  the job key all work per thread with no special case for pattern notes.
  The run for such a thread gets the edit (original, replacement, reason, and
  whether it is still pending, also once decided) with the passage around
  it, the pattern note's opening comment (quoted, cut at 1000 characters,
  read through the edit's `pattern_thread_id`), the thread's own comments, and `update_suggestion`
  scoped to the edit. Clearing review notes and deleting a scene treat the
  thread as any suggestion discussion: it goes with its edit, and an edit
  whose thread has a reply since the page loaded stays. No new tool. An
  earlier build kept these questions inside the note's thread, tagged by a
  `review_comments.suggestion_id` column; one thread holding several
  conversations kept breaking turn-taking, the answered check and reply
  targeting, so it was replaced before release and the column never shipped.
- [built] `get_scene` sizes its result against the role model's context window
  when one is known (about a quarter of it, floor 8000 characters, the 200K
  ceiling unchanged). Sizing the assembled world context against the window is
  still to build.
- [to build] Structural write tools (create scene from a template, create an
  entity, set a quick detail, split a scene) need a preview-and-confirm artifact
  that does not exist yet; they are deliberately deferred. Add them as new tools
  in `llm/tools/registry.ts` + `dispatch.ts` with a staging store when taken on.

### Help and exports

- [built] Writer-facing help (configuring an endpoint, the kill switch and what
  it sends, the three surfaces, accepting suggestions), spread across the
  existing articles in `src/lib/docs/` (`account.md`, `editor.md`,
  `planning.md`, `reviewing.md`) rather than one Assistant article. The admin egress panel needs none.
- [built] No new trapped content: accepted suggestions land in prose/entities,
  which already export; ephemeral chat and derived artifacts do not ride the
  export.

### One-line server API index (all under `src/lib/server/llm/`)

- `config.ts`: `accountLlmView`, `resolveLlmConfig`, `assistantGate`,
  `saveAccountLlmConfig`, `saveStoryLlmOverride`, `ASSISTANT_ROLES`.
- `prompts/persona.ts`: `PERSONAS`, `Persona`, `MAX_ASSISTANT_NAME`,
  `buildPersonaPrompt`.
- `models.ts`: `discoverModels`, `listEndpointModels`, `testAccountConnection`,
  `testEndpointConnection`, `probeAccountEndpoint`, `probeEndpoint`.
- `egress.ts`: `egressPolicy`, `saveEgressPolicy`.
- `embeddings/`: `embed`, `testEmbeddings`, `embeddingsView`,
  `saveEmbeddingsConfig`, `resolveEmbeddings`, `EmbeddingsDisabledError`;
  `scene-index.ts`: `indexScenes`, `nearestChunks`, `estimateEmbeddingIndex`,
  `embeddingIndexStatus`; `chunks.ts`: `chunkScene`.
- `tools/passages.ts`: `searchPassages`, `passageSearchReady` (the
  `search_passages` tool).
- `retry.ts`: `isTransientFailure`, shared by the gateway and `embed`.
- `context/assemble.ts`: `assembleContext`, `assembleStoryFrame`,
  `assembleSceneDelta`, `buildSystemMessage`.
- `gateway.ts`: `stream`, `complete`, `completeDetailed` (the only entries the
  surfaces call; `completeDetailed` also reports how many review notes the run
  staged), `GatewayRequest`, `AssistantDisabledError`.
- `review.ts` (existing): `listSuggestions`, `listThreads`, `decideSuggestion`,
  `setThreadResolved` - now Assistant-aware (`isAssistant`).
