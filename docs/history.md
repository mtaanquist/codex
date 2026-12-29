# History

How shipped work was built: the reasoning, what was tried, and what was
deferred. These notes used to live in `TODO.md`; they moved here verbatim on
2026-10-29 (#630). `TODO.md` itself was retired on 2026-11-18: its open items and shipped
steps became GitHub issues grouped in milestones.

Newer notes go at the top of the matching section. Each note names its
version, date, branch or PR where it had one.

## Notes from the Open list

Desktop app (v6.0.0, 2026-12-29, #850, #1760 to #1768, #2975, PRs #2973,
#2974, #2976 to #2980, #2990, #2992). Electron starts the unchanged server and
worker on PGlite, for a library on the computer, or opens a hosted server. The
migrations and queries needed no change. PGlite has fsync off, so the app turns
it on and flushes itself, or a power cut would lose confirmed saves. Its own
socket package mixed up the messages of connections, so
`desktop/connections.js` speaks the protocol. There is one real session: a
query on the outer connection inside a transaction waits until the transaction
is dropped after a minute, which
`desktop/run-suite.js` would show. Moving away from a web instance (#2975,
Mads) needed a file of its own: the account export is for reading. The library
file is also the backup format, opens only into an empty library, and leaves
out passwords, keys and publications. Builds are unsigned for now (Mads), so
there is no automatic update, only a notice. The app is called Codex Writing,
since another app already installs as Codex. Four staging review rounds; what
they changed most: a page at 127.0.0.1 counts as online, or new text without a
network was kept apart from the library (#2982); and no quit from a window's
`closed` event, which hung on macOS with two windows (#2988). Left open: a
backup of a very large library holds up saves while it reads (#2986). Syncing
a local library with a server is a design only, `docs/design/desktop-sync.md`.

Staging review round 3 (v5.0.x, 2026-12-22, #2749). A landed answer with
nothing taken back (the writer typed on) now makes the copy the saver's base,
so the next save is not refused against the writer's own text; a held save
takes its bases after the hold; the status no longer says "until you open it"
while that note or entry is open here. Known limits, each a `shortcut:` in the
code, that at worst make a needless conflict copy and lose no words: the
outbox's open-editor re-check before its send record, both copies kept when a
page closes during the landed wait, a parked copy refused again when its
editor opens, `savedAt` as the "not written again" check, and a landed answer
without story notes for a story trashed mid-restore.

Staging review round 2 (v5.0.x, 2026-12-22, #2746). The landed take-back
put back the fields the page had read, which can be older than the save that
landed; the landed answer now carries the fields the server holds, and only
those go back, and only while the editor still shows what the restore put back
(an Assistant suggestion applied meanwhile is not an edit, so it was being
wiped). The outbox asks for open editors again right before each send, counts
a copy an editor took as handled; the restore drops the old copy only once
the landed answer is in, so its send record is not lost during the wait. The sync status says something went
only when copies left the device, not when they were parked.

Offline replay follow-ups (v5.0.x, 2026-12-22, #2743). Opening a note or
entry waited on the network (the landed check) before putting its device copy
back, and typing in that wait skipped the put-back; the copy now goes back at
once and its save waits for the answer, which takes the server's fields back
only if nothing was typed since. The outbox asks about the first send under
its source, since every send under it held the same copy: an earlier send
that landed before a later one was refused is no longer forgotten. A parked
conflict copy the editor resends unchanged adds no second conflict copy (the
server keeps the same words once); merged with what changed since, or typed
on, it is kept as its own, since those words are newer. Naming the first
copy to skip the second (`alreadyKept`) was tried in review and dropped: it
left newer words only on the device. Without Web Locks (plain HTTP), and when a page closes as the
outbox sends, note and entry copies behave as scene copies already do: one can
go twice, and the second is a matching conflict copy, nothing lost.

Offline notes and entries on reconnect (v5.0.x, 2026-12-22, #2690, #2698).
The outbox now sends note and entry copies as it sends scene text, through
their editors' saves on the copy's bases; held versions (Load newer version)
still wait for their editor, since sending one would undo the writer's
choice. The outbox drops a note or entry copy only after a confirmed save or
landed record: one changed elsewhere, refused or gone (a trashed universe
answers 404 too) is parked for its editor with a notice, since a notice's
words would leave out tags, details and category, and conflict copies are
pruned on the server. Notes
and entries gained `landed_saves` (migration 0169) of their fields' hash, and
the editor and the outbox ask it before sending a copy. The outbox's sends
were numbered under a fresh source each time, so a landed send whose answer
was lost could not be asked about; each copy now records the outbox's own
source and number (`sent`) before the send goes, and the device asks for
both the editor's last save and that send. Not the copy's own source: a page
back from the back/forward cache would see its newer saves as superseded.

Rollback target 4.4.1 (4.4.1 and v5.0.x, 2026-12-22, #2707, PRs #2737 and #2738). Going back from 5.x leaves
5.x's service worker in each browser, so a 4.4.1 patch on `staging/v4.4.x`
serves a `/service-worker.js` that deletes the caches and unregisters itself.
It leaves IndexedDB alone (Mads: unsent text stays, stuck but not lost) and
reloads no page. 4.4.x patches never ship migrations: the 5.x migrator compares
exact journal times, so a 4.4.x migration would make a later 5.x refuse that
database.

Unsent writing on the sign-in page (v5.0.x, 2026-12-22, #2703). An account
deleted on one device left its unsent text on its other devices for a sign-in
that never comes. Mads chose no endpoint saying whether an account exists (it
would leak that by id) and no timed wipe: the sign-in page counts what an
earlier sign-in left (any account, since the device cannot tell a deletion
from a session that ended) and offers Download, one Markdown file, or Discard,
sign-out's wipe. It only reads; signing in to the same account sends it as
before. On a browser marked as a shared computer the page does not offer a
download, as a convenience only (anyone can untick the box, and the words are
still in the browser's storage). Discard checks in the account's sync lock,
right before deleting, that the server does not have it signed in, that no
editor holds a lock, and, in the deleting transaction, that nothing waits but
what the writer confirmed; otherwise nothing goes.

Offline writing (v5.0.0, 2026-12-19, #2049, lanes #2050 to #2055, PRs #2663,
#2665, #2667, #2670, #2675, #2678, #2680, #2683). The browser route the roadmap named as the
alternative to a desktop local store; the desktop app (#850) moved to v6.0.0
to build on it. Decisions on #2049: every story is copied to the device with
no per-story step (the writers are not technical), so a "This is a shared
computer" box on sign-in turns it off and sign-out always wipes it, asking
first if anything written is still only on the device; no
passphrase encryption, since the key would live in the same profile; Write and
Review work offline, including new scenes and chapters with device-made ids,
and Plan is read only; no automatic merging, a conflict copy and a plain
dialog instead. What changed in review: the save check first refused any page
of an older build, which stopped every open editor at each deploy; it now
refuses only a different `SAVE_PROTOCOL`. The offline page first replayed the
outbox, synced down and reloaded itself (#2678); once the server answers it
now writes the editor's text to the device and opens the real page with a full
load, whose editor and layout send everything as on any page. A stuck op held up every
scene text behind it; scene keeps now go on their own, a scene text answered
without being taken waits alone, and the third answered send that did not take it
adds a notice while the item stays (sends with no connection do not count). Only the app's own JSON 400/413/422 counts as a refusal that
drops an op; a proxy's 4xx keeps everything. A copy left after its save landed
put older text back on open; only what it changed from its base is restored
now. Follow-ups (#2683): sign-out wiped note and entry copies without asking; it
now names every kind it would remove, and needs the server, since a wipe with
the session still standing left tabs signed in that kept nothing. Review edits
left on the device are sent on reconnect like scene text; note and entry
copies still wait for their editor, and the status counts them. A pending Web
Lock now counts as held, and a note or entry copy stays on the device after a
conflict. Staging review (#2689): a changes cursor now also names a random sync
epoch that a restore from a backup writes, so a device that synced before a
restore fills again; the new cursor form makes every device fill once after
the deploy. A scene trashed offline
whose text had not gone yet came back on a later replay (its scene.keep); the
applied trash now stays queued until that text is through. A copy left
with a save its page never heard back from guessed from History whether that
save landed, and an autosave merged into the copy's base made a landed copy a
needless conflict copy (#2692); the scene now keeps each editor copy's last
landed save (`landed_saves`, migration 0166) and the device asks exactly. Left open (#2672): plain HTTP has no Web Locks, so two tabs can send
one copy twice. Known limits: no entity mentions in the offline editor; a scene made
offline does not open on reconnect until the outbox has sent it; an accepted
suggestion changes the device text only after reconnect.

Flattened migrations (v5.0.0, 2026-12-19, #2528, #2674). Migrations 0000 to
0160 became one baseline, `drizzle/0160_baseline.sql`, from `pg_dump
--schema-only` of a database migrated by 4.4.0 (not drizzle-kit: functions,
triggers and extensions would be missed) plus the rows those migrations seeded
(relation types, the default plan, genres and warnings). It carries 0160's
journal time, so a 4.4.0 database skips it; the migrator refuses a database
whose last migration is older than the journal's first entry, which makes
4.4.0 a required stepping stone. `tests/integration/baseline.test.ts` pins a
digest of the catalog that matches the old migrations' result. The tests of
one-off data migrations (0068, 0080, 0083, 0094, 0125, 0127, 0158 to 0160)
went with them, as did the "Old database image upgrade" CI job: its musl
reindex (0131) now runs only on the way through 4.4.0. The old digest queue
drain went too; 4.4.0's worker empties those queues. CI's
`scripts/check-baseline.ts` (#2708) diffs `pg_dump --schema-only` and the
seeded rows of a database built from the baseline against one migrated by the
v4.4.0 tag's own `drizzle` folder.

Connection profiles (v4.4.0, 2026-12-15, #2412, lanes #2413 to #2418).
A writer's Assistant, embeddings and narration connections became saved
profiles, one type each, picked by pointer; the picks made under each are kept
by profile id, so a switch clears nothing. This retired the provider-switch
actions of #2002 (`switchAssistantConnection`, `switchEmbeddingsConnection`,
`switchVoiceConnection`), the counted `mayClear` list, the key box bound to the
shown connection (`keyBox`) and the base URL helpers in `saved-form`: a
profile's connection never changes under a use, and a base URL change on the
Connections page is its own confirmed step that drops the key when the server
changes. Embeddings went through several confirm designs in review (a
per-case prediction of which index goes out of date was wrong for switching
back); the shipped one asks one plain question on every Embeddings change and
lets the server's notice say whether the index is current. A Device voice
pick made while no narration connection was in use still applies under any
connection that has no pick of its own at that level, so a story kept free
stays free.

UI and lifecycle, staging review round 3 (2026-12-10, `fix/v4-3-x-r3-ui`).
Accepted edits in Account > Activity are grouped when the log is read (a
gaps-and-islands window over each item's events: an edit continues a run only
when the event before it on the item is an edit by the same source, 10
minutes earlier at most) rather than merged on write like renames: each
accept keeps its own event and commits with it, and no column is needed for
the count. Events store a source's name, not its id, so two reviewers with the
same name group together; accepted as rare. The revisions and refused edits
of notes and entries are now deleted after the item rows in the universe and
story purges and in a note delete. Those rows are not locked first, so a save
that holds one when the delete reaches it writes its History as it commits,
and only a statement after the delete sees it; deleting the revisions first
also deadlocked with a save that coalesces into its latest autosave row.
Locking the rows first, as scenes are, would also work; moving the deletes is
the smaller change. Restoring a revision and saving a checkpoint
now lock the item row in the transaction that writes, and answer not found
when it is gone, so neither leaves History for an item deleted meanwhile. The
checkpoint race test stalls the insert with a test-only trigger on an
advisory lock, since a checkpoint has no wait of its own to hold it at. Scenes are locked first in the story purge, so theirs did
not move. The review's note that the activity log's open check ignored a deleted
chapter or series was dropped: neither table has `deleted_at`. The gallery
keeps a failed upload, move or removal apart from a failing caption save and
shows both, and after a removal it moves focus to the next Remove button (or
the add button) and reads the removal out; a failed removal gives the button
focus back. Conflict banners now focus their primary button when one replaces
another, keep that hand-off when pausing disabled the focused button, and the
review editor's banner gets `paused`. A `.btn-sm.btn-tight` variant replaces
the guided pass's padding override.

Staging review round 3, Assistant fixes (2026-12-10,
`fix/v4-3-x-r3-assistant`, #2484 to #2488, #2508 to #2512). After an endpoint refuses a
round's images, the context guard now counts the conversation without them,
so a retried turn is no longer cut short for images it no longer sends. The
4,800-token image cap is now described as an upper bound on Claude only: a
preset model that prices images high (gpt-4o-mini, about 25,000 tokens for a
large image) is undercounted by the spend check. Counting every preset that
high would stop the context guard early on the models that bill less, and a
per-model table would go stale, so only the comment and the design doc
changed. An app's leave_pattern_note adds "Pattern note: " to a note that
does not open with the label, so the re-read after an accept and a retry
both find it. Recording how a note was opened would have needed a column and
a migration. A thread answer may stage edits for a newer question when an
earlier run staged edits for an older one and then failed; only a retry of
the same question is held back, and the earlier edits are still listed to be
named. The per-model table on Account, Assistant also lists models picked
only for one chat, and each "Can read images" box names its model.
Review follow-ups: a newer question's edit may not cover the words of an
edit still pending from an earlier question (`stagedForCommentIds` in the
tool scope), so two pending edits never fight over the same words. A round
that concluded only because a refused image did not fit drops the context
nudge and keeps its tools once the image is gone. The added label does not
count towards an app note's length limit. The chat picks listed are those
of live stories and universes, at most 50, and a provider switch now clears
them with the universe and story picks. A retried leave_pattern_note whose
label the Assistant wrote in the story's language now adds to the note it
opened, which must already hold linked edits, instead of opening a second
one (#2508). A retry in the same turn also extends a note whose first call
staged no edit (#2509). The refusal of an edit over an earlier question's
pending edit tells the model to have the writer decide that edit first
(#2510). The chip's effort row saves only the effort, so a stale tab no longer
puts back an old model (#2511). A provider switch still clears chat picks in
the trash too, and the help says so (#2512).

Staging review round 3, editor (2026-12-10, `fix/v4-3-x-r3-writer`,
#2481, #2482, #2483). A conflict choice in the entity editor replaced the
detail rows whenever the cleaned list differed from the rows on screen,
which a half-filled row always makes it do; `shownDetails` now leaves the
rows alone when they already save as the loaded ones, and keeps half-filled
rows after them otherwise. The editor carried the category only while the
universe had one, so the first category made elsewhere changed what its
saves compared; it now always carries it, through `savedCategory`, which
`entity-put` shares so client and server leave out lore's empty one alike.
`notSentReason` gained `'refused'` for an unretryable non-conflict error (a
400, or 413 over a length limit), with its own wording in the notice and
the leave question. `guardConflictLeaving` takes the holding state
(`'conflict'` or `'kept'`) and the autosave: the kept-only case has its own
question, and closing the tab then asks only while edits are unsaved.
Review follow-ups (#2501, #2502, #2503): when sending the edits before the
leave question settles the conflict, `leaveGuard`'s `prepare` answers null
and the navigation goes ahead without asking; the refused wording says to
change the edits before choosing again; and the entity editor's
beforeunload counts half-filled detail rows (`halfFilledDetails`), which no
save holds, as unsaved.

Save order for notes and entries (2026-12-10,
`fix/v4-3-x-record-save-order`, #2477). Since a record save is aborted on
the timeout and retried, the aborted request can still reach the server after
its retry; it then failed the fingerprint check and left a stray refused
version in History, or, when it matched (the writer had taken the text back
out), put the older text back. Notes, characters, places and lore entries now
carry the scenes' `save_source` and `save_seq` (migration 0154), the record
saver numbers its saves as the scene saver does, and `saveNote` and
`saveEntity` answer an older save from the same copy `superseded` before the
fingerprint check, through the same `supersededSave` helper. Restores and
other saves with no order leave the stored order alone, as on scenes.

Edits staged in an edit's discussion, and ordered gallery saves
(2026-12-10, `fix/v4-3-x-staged-cards-gallery-order`, #2437, #2478). Mads
decided edits the Assistant stages from the discussion under a standalone
edit show with that discussion as cards the writer can decide there. Pattern
notes show their edits through Work through this and the pass, which has no
place under a suggestion card, so this reuses the suggestion card: the
Comments panel lists each asked-for edit right after the card of the edit
whose discussion asked for it (found by the writer comment the answer
replied to, `askedIn` from `staged_for_comment_id`), indented under "Asked
for in the discussion above", and leaves it out of its own place, so each
shows once. It applies under an edit of a pattern note too (those edits also
join the note's pass), which keeps the rule simple. A first version drew the
cards inside the parent card's discussion; review moved them out, since the
card is a button and must not hold other buttons' cards, and one flat keyed
list keeps a half-typed reply when a card moves in or out. No migration.
Gallery caption saves now carry a saver name and number like scene saves,
and the PATCH runs them through the in-memory order guard of autosaved forms
(`saveInOrder`, in its own `gallery:` bucket so images and forms do not push
out each other's order), keyed per image, so a resend and the save it
repeats cannot land the older text last. It holds within one server process,
as it does for forms. A save older than one seen gets 409; one held too long
behind an earlier save gets 503, which the browser retries (a 409 would have
been taken as final and could lose the newest caption). Forms keep one
status for both: their page treats the empty answer as an error and sends
the change again. A failed older request is covered on the client by the
newer one for the same image, so a page back from the back-forward cache does
not show a save error.

Conflict handling, staging review round 2 (2026-12-10,
`fix/v4-3-x-r2-writer`, #2454-#2458). The scene editor now applies the
field-by-field rule notes and entries use: "Keep mine" keeps this window's
text only when it was changed here (`bodyEdited`, against the text the saver
last saved, line breaks compared as the editor shows them), so a stale tab
that only renamed no longer saves its old text over another window's new
words. "Put my edits back" on all three editors now puts back only the fields
changed here (`keptFields` against the version saved when the newer one was
loaded), the same rule as Keep mine, so the class of "Keep mine undoes the
other window" bugs is closed for both choices rather than for one field at a
time. The scene saver matches the record saver on 409s it cannot act on (no
stored version, or a body that does not parse, or the base moved while the
save was out): `RetryConflictError`, retried and reported as "try again"
rather than held with no notice or reported as offline. The record saver gets
the scene saver's timeout (`saveTimeoutMs`, moved to autosave.ts), so a
stalled connection no longer freezes the leave guard and Load newer version.
Entry suggestions cannot be accepted while the conflict notice shows (the
server would apply them to the other window's version); the scene and review
editors already gate accepts on a flush that fails during a conflict.
`holdsConflict` also counts edits held after Load newer version, matching the
conflict guard, so an unsent edit there asks once rather than twice.

The review of that branch found the edited test could be fooled by Load
newer version itself: it sends the edits first, and when they land (the
writer had undone the change that clashed, such as a title edit) the saved
base became the writer's own text, so the editor then showed the older text
the notice had reported and dropped theirs from the screen. Both savers now
settle the conflict when a save lands while it shows (nothing is loaded),
and tell edits against what was saved when the conflict came in
(`bodyEdited`, `titleEdited`, `RecordSaver.base`). An image still uploading
counts as a text edit for Keep mine (#2475). A second Load newer version
holds a field changed since that the held version left alone (`holdEdits`,
#2476). Save order for notes and entries (#2477) needs columns like the
scenes' `save_source` and `save_seq`, so it was filed rather than fixed here.

Staging review round 2, Assistant fixes (2026-12-10,
`fix/v4-3-x-r2-assistant`, #2459 to #2461). A review-thread reply found the
questions it answers by position (the writer's comments after the newest
Assistant comment), but an answer can land after a question asked while it
was being written. The questions are now the writer's comments no answer
covers, where an answer covers the comment it records (`answers_comment_id`)
and everything before it, so a retry after a failed run still sees the edits
that run staged. A Claude 400 whose error names an image now counts as a
refused image, so the turn goes on without the picture. The "Can read images"
marks are cleared with the typed prices when the provider or the endpoint's
host changes (a new `vision` kind in `CONNECTION_CLEARS`, asked about first).
An account page opened before the deploy does not know that kind, so on an
account with image marks its first provider or host switch is refused with a
409 ("saved somewhere else") until the page is reloaded. A Claude 400 counts
as a refused image only when it reads like one (could not process, too large,
media type, `image.source`), not when it merely lists `image` among the
content types it accepts.

Staging review round 2, UI and sign-in (2026-12-10, `fix/v4-3-x-r2-ui`,
#2464 to #2473). Activity event rows had lost the space before "In
<context>." (Svelte trims the start of an `{#if}` block); the sub line is now
one expression, with an e2e check and the page in the axe sweep. Gallery
captions moved to `gallery-text-save.ts`: every PATCH of a save starts in the
same tick, images whose regular save is still out are sent again by the
page-hide save, and an image is dropped from the owed set only when its PATCH
succeeds. `keepaliveFits` now claims from one budget shared by every save
queue's page-hide save in the same task (the entry's and the gallery's), past
which a body goes as a regular request. Resending an in-flight image whose
text is unchanged is harmless (same body); if it changed, the older request
can still land last and its text stay. A server-side order check would need a
new column, so that race is left documented. ConflictBanner hands focus to the banner that replaces it,
or to the editor text, when its button goes with it; it watches focus itself
so the editors did not change. Gallery move buttons lead with their visible
text. A press (Test connection) no longer marks its form as saving, so its own
answer is not hidden behind "Saving..." for minutes. The provider link lockout
email is limited to one per account and provider account an hour
(`oidc-link-locked:<userId>:<sub>`), the email says a new provider sign-in can
try again, and
the docs say five wrong answers end only that attempt. Export escapes a
backslash in gallery alt text. A gallery e2e covers upload, caption autosave,
reorder and removal (skipped without `ASSET_S3_BUCKET`).

Staging review round 1, UI fixes (2026-12-10, `fix/v4-3-x-r1-ui`, #2419 to
#2429, #2452). The entity page's indicator now takes the worse of the entry's
and the gallery's save states (`worstSaveStatus`), so a caption saved after a
failed entry save no longer shows "Saved". A first title on an untitled item
is not a rename. Its run is still stored, and `accountEvents` leaves out
renames whose previous title is empty, so the rest of the typing joins it
rather than logging a rename from a half-typed title. Once that run has sat
for a minute, the next title change closes it and starts a real rename from
the title the item had by then; a read-side filter alone hid such renames for
the whole ten-minute run. Gallery uploads shrink to 3.75 MB, the largest image
the Assistant is shown, rather than the 10 MB upload limit; a large lossless
PNG that no longer fits as a PNG now goes up as a WebP, and images uploaded
before this change between 3.75 and 10 MB stay held back from the model. The
gallery now loads with the plan page (`galleryOf`), not by a fetch after
render. Its list changes wait for each other (a move, an upload, a removal),
and removing an image whose caption save failed clears that failure. A review
card's pending jump is cancelled by a click on its buttons, skipped once the
card is gone, and not started by a click into a control such as the reply
field. Gallery move buttons name their image, keep focus on it and announce
the new place. Activity wording: chapter moves say "of N chapters", a merge
into an untitled scene says so, and moves among unfiled scenes give their
place.

Conflict handling, staging review round 1 (2026-12-10,
`fix/v4-3-x-r1-writer`, #2442-#2447, #2453). Leaving a scene held on a conflict asked
twice (the browser's "lose them" confirm and the app's "Leave your edits in
History?"); the story page now leaves an editor held on a conflict to its own
guard (`unsavedOnLeave`, `holdsConflict`). That guard first sends the edits
typed since the refusal (settle, held or not) and only says they stay in
History when the server has them; when they could not be sent it asks
whether to leave without them, so a failed teardown save cannot lose them
behind a reassuring prompt (#2442, after review). `settle()` goes round again while edits keep
arriving, so text typed while "Load newer version" sends the edits is sent
too, rather than kept only in the held copy and dropped by `discard()`; this
fixes all four editors in one place instead of blocking typing in each. The
record saver now retries a 409 with no stored version, and a refusal of a
save sent before the base moved (an accept or the writer's choice), instead
of failing unretryably with no notice; its rebase clears a notice the accept
itself caused, but only when the refusal reported the accepted version, so a
real conflict (story notes changed elsewhere) stays. These retryable refusals
get their own notice wording rather than the offline one. "Keep mine" in the
note and entry editors works field by field (`keptFields`): each field not
changed here keeps the stored value, so the other window's rename, aliases,
details or notes are not undone (#2453), and a name taken from the other
window does not offer the rename sweep. Help
names the cap of 20 refused versions per item. Where refused versions sit on
the History timeline is left as a question (#2448).

Provider link confirm hardening (2026-12-10, `fix/v4-3-x-r1-auth`, staging
review round 1). The confirm step's five-answer cap now holds under parallel
posts: each answer is counted on the `oidc_link` row before it is checked
(`claimLinkAttempt`, a conditional increment below the cap), the answer that
reaches the cap spends the row when wrong, and a right one spends it in
`confirmPendingLink` as before. A post that finds no answer left gets
`expired` once the link has ended (so a double-submitted right answer is not
told the answers ran out) and a 429 "wait a moment" while it is still live,
since an answer in flight may yet be given back; an answer whose check
throws is given back too. The code on that step now spends the
account's `totp:<user id>` budget like the code prompt; an answer refused by
that budget is given back to the row, so a locked-out budget cannot use up
the link. The step checks on every request that `OIDC_LINK_BY_EMAIL` is
still on and the pending link's issuer is still the configured one, and an
account whose email or factor changed while it was open gets its own message
(`link_changed`). The daily session sweep also deletes `auth_tokens` rows
used or expired over 30 days ago (`purgeAuthTokens`), the same grace as
revoked sessions; until now they were never deleted.

Staging review round 1, Assistant fixes (2026-12-10,
`fix/v4-3-x-r1-assistant`, #2430 to #2436). A turn now caps the base64 image
data it attaches at 20 MB as well as 20 images: every round resends every
image, so the running total is what the largest request carries, which keeps
it under Claude's 32 MB request limit. A 413 now retries the round without
images on every provider, Claude included. The image token estimate drops the 4,800
cap only on the custom provider, since a local vision model may not scale an
image down; the hosted presets keep it, as uncapped counting overstated their
images several times over. get_entity clips gallery descriptions to 200 characters and puts the
arc first, so an app's length cut cannot drop it. The pattern re-read is
skipped under an app's note that does not open with "Pattern note" (an app may
link edits to any note of its own); the Assistant's own notes are not checked,
as their label may be translated. The label is read in one place
(`isPatternNote`, `patternNoteName`) by the re-read, leave_pattern_note, the
pattern pass and the review page. A thread answer retry that starts at the spend cap announces
the edits an earlier attempt staged. Edits a thread answer staged at the
writer's request are flagged `askedFor` on the listed suggestion and queue with
the follow-ups, so the guided pass only moves forward. Dropped from the lane
notes: suggested-entry links use the universe id on purpose (routes accept it,
and an id link survives a rename), and countProposals is already scoped to the
universe on the Plan pages. Left for a decision: showing the edits a standalone
edit's discussion staged (#2437).


Stale note, entity and scene title saves refused (2026-12-10,
`fix/stale-saves`, #2264, #2260). Notes, characters, places and lore entries
now send fingerprints with each autosave, as scene bodies do (save-bases), and
the server refuses with 409 and the stored fields when the stored record is
none of them. The fingerprint is of a canonical text of the fields the save
writes (`record-fields.ts`), tidied the way the server stores them, so no
column or migration was needed and nothing else that stamps `updated_at` (pins,
badges, mention indexing) causes a false conflict. An entity's details,
category and story notes are in it only when the save carries them. Accepting
an Assistant suggestion changes the stored entry outside a save, so the editor
flushes first and then takes "last saved plus the suggestion" as its base.
The note and entity editors share `record-saver.ts` and a renamed
`ConflictBanner.svelte`: "Keep mine" overwrites with the stored version kept in
History (a checkpoint), and "Load newer version" holds the writer's fields in
the banner with "Put my edits back", so nothing typed is lost. Scene titles get
their own fingerprint list (`titleHashes`) beside the body's, and a save with
no title now leaves the stored one alone: the review centre stopped sending
the title it loaded, which could undo a rename. Separately, a well-formed
`?scene=` naming a trashed, deleted or other-story scene now redirects to the
resumed scene like a bare open.

Review round 1 of that branch: a refused save could still lose words (an
editor left with the notice showing sent its last save, which was refused and
dropped; a second "Load newer version" replaced the held edits with the newer
text). Now every refused save (notes, entities, scene bodies and titles) is
kept in History as a checkpoint, "Not saved: changed in another window", by
`recordRefusedEdit`, without touching the item. It sorts just before the newest
revision, recording the stored text first when History does not end on it,
since the word-count insights read each day's last revision as the item's
text. Refusals in a row update that one entry, and an identical one is not
added again. A note's or scene's title is not part of History, so a differing
title rides in the label. Entity snapshots gained optional `storyNotes`, kept
by these checkpoints and by the "Keep mine" one, and restored with them. The
editors ask before leaving (the open item switching included) while a
conflict or held edits show, send what was typed since before loading the
newer version, keep the first held version (`kept ??=`), and drop the waiting
edit instead of saving the loaded text (`autosave.discard`). The scene editor
got the same "Put my edits back". A scene save sends its title only when the
writer changed it, so a rename in another window does not block body saves.
The suggestion endpoint returns the entry before and after an accept, and the
editor rebases on it only when it had saved the "before". An accepted detail
suggestion with no label (only rows from before staging refused those) gets
"Detail", so the editor's next save keeps it.

Review round 2 of that branch: refused versions are now inserted, each its own
History entry at the time of the refusal, never updated in place, since a
refusal from another window could replace one that the banner said was kept
(an identical one is still not added twice). Insights and the activity log
skip them (`notRefusedRevision`), so they no longer need to sort before the
stored text. Restoring an entity entry with story notes first keeps the notes
it replaces as "Before restore". The review centre editor flushes before
loading the newer version, guards leaving, and can put the edits back. Scene
"Keep mine" takes the other window's title when this window did not change
it. Entity saves wait while a suggestion accept is on its way, so the editor
has rebased first.

Review round 3 of that branch: refused versions moved out of `revisions` into
their own table, `refused_edits` (migration 0153, with the `clear_asset_marks`
trigger), written in the refused save's transaction. In `revisions` they had
to be filtered out of insights and the activity log, and the skip-identical
check read them as the newest row, so a save that stored the same text as a
refused version was never recorded. Revisions now hold only stored text again
(the "Replaced from another window" and "Before restore" checkpoints stay);
the refused-checkpoint inserts, the "record the stored text first" step and
`notRefusedRevision` are gone. The History panel lists refused edits first
under "Not saved: changed in another window"; preview uses the same
`?revision=` link (`getHistoryEntry` falls back to the refused table), and
restore goes through the normal save with `overwrite`, so what it replaces is
kept as "Replaced from another window", then deletes the row. A repeated
refusal adds no row but moves the existing one's time to now. Rows go after
90 days in the daily `purgeReviewRuns` sweep, with their note, scene, story or
universe, and with the account (cascade). A scene's row keeps a title only
when the save changed it, so restoring one does not undo a rename. Entity
saves sent as the page hides no longer wait for a suggestion accept on its way.

Review round 4 of that branch: restoring a refused entity edit whose book is
in the trash is refused with a message and keeps the row (notes for a book
deleted for good are left out). Scene "Put my edits back" restores the title
only if it was edited in this window. While the conflict notice shows,
autosave is held (`held`), since each save would add another refused row;
"Load newer version" sends the waiting edits with `settle()`, which reports
whether they were saved or refused as a conflict, and on a network failure
keeps them waiting and says so instead of loading. Rows per item are capped at
20. A scene save that cleared the title is kept as '' (null means it sent
none). A trashed scene's restore says the scene is in the trash. The refused
entity preview fills in the stored details, category and relationships the
save did not carry. `saveEntity` returns not found if the row went before the
lock.

Flaky content-limit e2e, and "Saving..." on autosave forms (2026-12-10,
`fix/flaky-content-limit-e2e`, #2392). "A limit whose save fails during a
refresh with a new list is not sent again" waited for a "Saved." status, then
reloaded. After the failed limit save, the next save cleared the failure as
soon as it was sent, so the form's earlier "Saved." showed again before that
save answered; the reload then cut it off. The save itself always landed when
let finish, but a writer reading that "Saved." and reloading would lose it. So
an autosave form now shows "Saving..." from the moment a save is sent until
its answer is applied (`savingForms`, read by the first FormStatus in the
form), so neither an old "Saved." nor an old error shows meanwhile. A newer
save takes the mark over: an older save's refresh can land after a newer one's
answer, and holding "Saving..." through it hid the newer save's notice. The
admin page now runs `flushBeforeNavigate` too, so its autosave forms hold a link and ask before a reload or tab close while a save is
in flight; the other autosave pages already did. The tests now wait for the
save's own answer before reloading, and match "Saved." exactly, since a
'Saved.' text filter ignores case and matched "not saved.". Running
content-limits.spec.ts with --repeat-each across workers can still fail, since
parallel copies change the shared warning list; CI runs a file in one worker.

Changes and moves on the Activity page (2026-12-10,
`feat/activity-log-by-others`, #2227). Mads' decision: log changes made to the
writer's work by others (the Assistant, connected apps, reviewers whose
suggestions the writer accepts) and every delete, rename and move, keep them 90
days, owner only. Nothing already recorded the source of every such change
(revisions have none; suggestions and proposals do, but deletes, renames and
moves are not recorded anywhere), so this is one additive table,
`activity_events` (migration 0152), written by `recordActivityEvent` in the
transaction of each change. The Assistant and apps never write authored content
through the shared tools: every write tool only stages (a suggestion, a
proposal, a draft), and the MCP endpoint has no other write path. So the hook is
where a staged change is applied (`decideSuggestion`, `decideEntityProposal`,
`splitScene` with a proposer, `fillSceneFromDraft`, `addDraftAsScene`,
`decideEntitySuggestion`), not the dispatcher. An app's kept draft is named from
new `assistant_drafts.client_name` and `client_host` columns, with the draft's
note as the fallback for older rows. Chat split
proposals are told apart from the writer's own splits by the `before` passage
they send. Scene, note and entry titles autosave, so the writer's renames of one
item within ten minutes update one row, and typing the old title back removes
it. Characters, places and lore entries have no delete or move in Codex, so
only their renames are logged. Universes, series, merges, restores, deletes for
good (not the scheduled purge), series reorders and chapter roles that change
the shown label are logged too; a delete for good takes the owner's row first,
as the account purge does, since the event's insert shares it. A writer accepting their own suggestion is not
logged. Text inserted from an Assistant panel and then autosaved is the
writer's own save and is not attributed. The sweep rides the daily
`purge-review-runs` job. The page shows the events as their own list with its
own paging (`?events=N`) above the 30-day writing list, as Usage does per
source.


v4.3.x UI polish (2026-12-10, `feat/v4-3-x-ui-polish`, #2403, #2400, #2396,
#2404). Review cards: the words (comment, reply, quote, reason, diff) take a
text cursor and the card chrome keeps the pointer; a click that ends a text
selection inside a card no longer jumps to its passage (`endsSelectionIn` in
`#lib/review-ui`). Guided pass: Discuss joined the current step's action row,
and Skip is pushed to the far end with `margin-left: auto`; on a narrow pane
the row wraps and Skip stays at the right. Finished cards keep
Discuss on its own row, since they have no Skip. Assistant chat:
`suggest_entity` returns a `suggested` surface in the app, the gateway folds a
turn's suggestions into one `{ type: 'suggested', count, href }` frame, the
chat route stores it in the turn's meta (a type-only change to the jsonb, no
migration), and the panel shows a card with "Review suggestions"; the in-app
tool result now carries the link like the MCP one. Plan's left column shows a
"Suggestions" row with the waiting count (`countProposals`). Plan with no
entry open keeps the right pane: the Assistant and Notes stay on the board,
Reference and History stay entry-only, and the story Plan's Notes panel shows
story and universe notes in separate `NoteListCard`s, each with its own New
note, so a note's scope is the card it sits in (Mads's call on #2404).
Review round: the guided pass row dropped its button icons and tightened the
ghost buttons' padding, so `[Accept] [Edit] [Discuss] ... [Skip]` fits one
line in the default 312px pane; a review card waits 250ms after a click before
it jumps (`focusOnCardClick`), so a double-click that selects a word does not
jump; Plan counts suggestions for its own universe only; Write's Notes panel
keeps its scene-first layout rather than `NoteListCard` (see design-system.md).

Entity galleries (2026-12-10, `feat/entity-gallery`, #2401). Every
character, place and lore entry gets an ordered gallery of images, each with a
caption and an optional markdown description. One join table,
`entity_gallery_images` (migration 0151), keyed by the asset id, with the
entity polymorphic like revisions; the asset kind is `gallery`. Uploads go
through `createAsset`, which gained a `link` hook run in its transaction so the
gallery row lands with the asset row and the 50-image cap is checked under the
entity's row lock. Removing an image drops its row and leaves the image to the
unused image sweep, like a replaced badge; the sweep counts gallery references
on its own (it reads every uuid column), and the table has the
`clear_asset_marks` trigger. The universe purge deletes the rows before the
entities. The toolbox (the same for the Assistant and MCP) gained
`get_entity_image` and `search_entity_images`, and `get_entity` lists the
gallery. Whether the Assistant is shown the image is a per-model "Can read
images" switch in the account's Assistant settings (`modelVision`), since the
endpoint is the writer's own and no endpoint reports vision reliably; with it
off the tool result says why and carries the caption and description, which is
what a local text-only model gets. MCP results always carry the image as MCP
image content. Only PNG, JPEG, WebP and GIF up to 3.75 MB are sent (what both
Claude and OpenAI-style endpoints take); AVIF and anything larger fall back to
text, as does an image over 8000 px a side or one whose size cannot be read
from its header. The OpenAI-compatible adapter sends images as one user message
of image parts after the run of tool messages, since a tool message holds text
only; the Anthropic adapter puts them inside the tool_result. Some endpoints
(Mistral-style templates) refuse that user message, so a 400 or 422 on a round
with images retries it once without them. The context guard estimates an
image from its pixel size (up to 4,800 tokens, Claude's cost at a 2560 px long
edge), and a turn attaches at most 20 images rather than shrinking past
Claude's 2000 px rule for larger requests. Removed images keep counting
against storage until the sweep deletes them; crediting them at once would
need a reference scan on every remove, so the planning help says so instead.
Gallery captions and descriptions autosave through the same queue as the
entry body, with the page-hide flush and the leave-page warning. The export lists each
entry's gallery under a "Gallery" heading as markdown image links, so the zip
bundles the files. Codex imports only story archives, which never carry
universe-level entity files, so an exported gallery is not imported at all
(neither as a gallery nor as inline images); restoring galleries belongs with a
universe import, if one is built. Deferred too: a chat chip for an image,
galleries on public pages, and picking a gallery image as the badge.

OpenID Connect follow-ups (2026-12-10, `feat/oidc-follow-ups`, #2167, #2155).
RP-initiated logout behind `OIDC_PROVIDER_LOGOUT` (off by default): sessions
record the issuer they signed in through (`sessions.provider_issuer`,
migration 0150, nullable, so older sessions sign out at Codex only), and only
those go on to the provider's `end_session_endpoint` with `client_id` and
`post_logout_redirect_uri`. No `id_token_hint`: the callback drops the tokens,
and keeping ID tokens only for this was not worth a new stored secret; some
providers then ask the person to confirm. The sign-out form posts, and the
page policy's `form-action 'self'` stops some browsers following an off-site
redirect after a post, so `/logout` hands over to `/logout/provider`, a page
that navigates there, through a one-minute cookie holding the issuer, which
the page checks against the configured provider again. Back-channel logout is
unchanged. With `OIDC_LINK_BY_EMAIL` on, an admin or two-factor account that
matches now gets a confirm step (`/login/oidc/link`) instead of "sign in
another way, then connect". After review it asks for the password, and the
code as well with two-factor on, since the code alone plus a provider
account that vouches for the email was too little; accounts with no password
keep the old message. The pending link is a single-use `oidc_link` row in
`auth_tokens` named by a sealed cookie, with a lifetime cap of five wrong
answers counted in the row (so a replayed cookie cannot reset it, unlike the
in-memory rate limits), an email to the owner at the cap, and the factor
derived from the account on each request and again under the row lock. A
confirmed link emails the owner, with wording that says nothing else was
signed out. The identity checks now run before the exclusion, so a link that
cannot be made is never asked for. Recovery codes are not taken on this
step.

Thread answers stage the edits the writer asks for (2026-12-10,
`feat/review-reply-suggest-edit`, #2402). The review-reply run is offered
`suggest_edit` held by the existing `ToolScope` fields (the thread's whole
scene, at most 3 edits), so no new tool or machinery. The issue's suggested
answers to its eight design questions were taken as the defaults, since Mads
had not overridden them. The link to the thread reuses `pattern_thread_id`
rather than a new column: a note with linked edits already gets Work through
this, a pass edit's discussion links to the pass's note so its new edits join
the pass, and MCP's `patternNoteId` already takes any note of the app's own,
so parity needed only a wording change. The retry tie is a new column,
`staged_for_comment_id` (migration 0150), because the answered check only
covers a retry after a posted reply, not one after edits were staged and the
request then failed. The overlap rule against the pending edit under
discussion is checked at call time against the scene as it reads then, since a
slow model can run for minutes while the writer types. Deferred: the
discussion under a standalone edit has no note, so edits staged there are not
shown in that thread beyond the answer naming them. Review fixes: a retry
gathers edits staged for every writer comment since the last answer (a
question asked during the backoff no longer hides them); staged edits are
announced when the cap or an overlong answer ends the run; no edits when a
guest wrote last; the overlap refusal covers the note's other pending edits;
and accepting an asked-for edit skips the pattern re-read.


Assistant copy editing onto v4.3.0 (2026-12-09,
`chore/copyedit-into-v4.3`). `staging/assistant-copyedit` merged into
`staging/v4.3.0`. Its six unreleased migrations (0142 to 0147: style sheets,
reopened edits, answered comments, proposed replacements, withdrawn follow-ups,
revised-for-comment) were dropped and regenerated as one,
`0148_assistant-copyedit`, on top of v4.3.0's 0147 snapshot; v4.3.0's own 0142
to 0147 are unchanged. The review-reply job kind joined the shared `JOB_KINDS`
list, so the job status and running-jobs endpoints, the activity center and the
queue map take both `reply` and `narration`. `list_stories` gives each story's
series and its own style sheet.

Book series onto v4.3.0 (2026-12-09, `chore/book-series-into-v4.3.0`, #2358).
`staging/book-series` merged into `staging/v4.3.0`. Its two unreleased
migrations (book series and per-book arcs) were regenerated as one,
`0147_book-series`, on top of v4.3.0's 0146 snapshot, and gained
`series_owner_idx`, so an account purge's foreign-key check on `series.owner_id`
no longer scans the table. The account purge keeps the series branch's retry on
a foreign-key error with v4.3.0's saved speech audio step inside it.

Book series, review round 4 fixes (2026-12-09, `fix/series-review-4`).
Taking a story out of a series and deleting a series went through a Drizzle
`.update()`, whose `$onUpdate` bumped `stories.updated_at`, so a deleted
series put all its books at the top of Recent; both now keep the stamp, like
add and reorder, and a test covers all four. A book's in-app chat frame no
longer gives the series id (passing it to `search_passages` searches the
later books too); it tells the model to pass the story id as `beforeStoryId`.
`seriesId` still works for MCP and for a writer who asks for the whole
series; the MCP prompt already pointed at `beforeStoryId`. New tests:
`get_entity` with a per-book arc left from a story's old series (given out
of date while what it read is still canon, dropped once it read a later
book); the per-book arc insert as an entry in the lock-order harness, whose
"no two operations" check guards its lock order; and a hand-written case
that checks the end state when it runs before or after a universe or an
account purge (one after the other, so it does not guard the ordering). The
harness entry found a real deadlock: the insert's foreign-key checks locked
the character before the story, while the purges delete stories before
characters (worst case an aborted arc job that pg-boss retried).
`storeBookArc` now locks the story, then the character, before it inserts,
and is exported for the test. `deleteSeries` and `reorderSeries` updated
their books in scan order while a warning rename's limit move locks stories
in id order, so two books of one series could deadlock; both now lock them
in id order first. New harness entries (the series deleted after a
scan-order change, and the rename) failed before the fix: the delete in the
"no two operations" check, the reorder in the races. The owner index (#2358) waits for the
migration renumber.

Lows from staging review round 5 (2026-12-09,
`fix/copyedit-round5-lows` into `staging/assistant-copyedit`, #2384 to
#2389), the last findings of the staging review loop, kept small. The
pattern reread now sends `styleSheetOverrideLine` after the language rule,
like the apply stage, so a follow-up keeps a sheet spelling such as "grey" in
an en-US story. A mixed pass that includes fact queries and has open notes
gets one line saying a query may still go on a passage another open note
covers; listing open queries apart was the other option, but one line is
enough and leaves the queries-only narrowing (#2372) as it is. For an app,
`list_review_notes` and `get_review_note` count talk as waiting only under
the app's own edits: the Assistant's follow-up on an app's note now comes
back with `yours: false` and no thread, since the app cannot reply there. The
reply turn for a decided edit with no anchor (an accepted deletion, wording
rewritten since) is centred on the edit's position (`editExcerpt`); one that
cannot be placed at all says the passage is gone instead of quoting the scene's
opening. The reply box clears only once the reply is posted, shows the
refusal or a no-answer note under itself through `FormStatus` (not handed to
the page too), keeps typing added while the reply was on its way, holds the
button while sending, and has `maxlength` from `MAX_COMMENT_LENGTH`, now in
`review-shape.ts` so client and server share it. Putting back an accepted
edit in the guided pass asks first, through `ConfirmDialog`, when a follow-up
still waiting on it has wording the writer typed (`followUpWithDraft`); a
note on the card was the alternative, but a confirmation is what the design
system names for an irreversible step and it costs nothing when there is no
draft. Text typed in a follow-up's reply box is not covered by the prompt.
The PR review (#2391) had a posted reply keep only the text typed after it,
name "the pattern note" in the reread's override line, and drop the guess at
why a lost edit's passage is gone. CI found the reply box's live status
region gave the side panel a second `role="status"`, so the failure line is
now an alert that renders only when there is a failure.

Each pattern-note edit gets its own discussion thread, staging review round
4 (2026-12-09, `fix/edit-discussion-threads` into `staging/assistant-copyedit`,
#2365 to #2369). Three review rounds in a row found bugs from one pattern-note
thread holding several conversations (turn-taking, the "already answered"
check, reply targeting; last #2365, where an app could answer only one
per-edit question in its own note). Rather than scope each check to the edit,
a question about a pass edit now goes to that edit's own
`review_threads.suggestion_id` thread, the one a standalone suggestion already
gets (`ensureSuggestionThread`). The guided pass posts through
`replySuggestion` and reads that thread; the reply job reads the note's
opening comment through the edit's `pattern_thread_id`, so the model still
sees the note's reasoning. `review_comments.suggestion_id` and everything
that special-cased it went: addComment's edit check, the per-edit transcript
filter, the clear and scene-delete comment deletes, the MCP
`reply_in_thread` `suggestionId` argument and `aboutEditId`, the
`noteEditId` scope and the `suggestionId` on reply jobs (the job key is
`reply:<threadId>`). Since 0144 was unreleased, 0144 to 0147 were deleted
and regenerated in order from the schema, so the column is never created
and 0145 to 0147 came out byte-identical (all six were later folded into 0148); the end state matches the old one
minus the column. Clear review notes and scene delete needed no new rule: the
edit's thread is on the edit's scene, so it goes with the edit, and a reply
since the page loaded keeps both (#2324 in the new shape); the #2341 guard
for a note on a trashed scene was dropped because the note no longer holds
the edit's words. The lock-order test's new "discuss a pass edit" step found
that a suggestion thread's insert locked the story before the scene
(through its foreign keys), against a purge's scenes-then-story order; the
insert now takes KEY SHARE on the scene first (this also covered standalone
suggestions). Also: a second `reply_in_thread` in one in-app run is refused
under the thread lock (#2368), the failure notice's "wording changed" is read
from `revised_for_comment_id` so an earlier attempt's revision counts
(#2369), a reply job that ends on an error a retry would repeat settles with
its reason (#2367), the story mode strip says the Assistant is answering
in the review, linked there (#2366), and a reply that may revise a pending
edit gets the story's style sheet itself (`styleSheetLine`, chat wording),
closing the gap #2370 left for this lane. The PR review (#2382, #2383) also
had the guided pass hide Retract on an edit's opening question once someone
else has written there (deleteComment refuses it), cut the note's opening
comment in the reply turn at 1000 characters, and fixed the lock-order and
clearing paragraph of the design doc, which still described the old shape.

Lows from staging review round 4 (2026-12-09,
`fix/copyedit-round4-lows` into `staging/assistant-copyedit`, #2370 to
#2377). The pattern pass's apply stage sends the language rule but not the
style sheet, so one line (`styleSheetOverrideLine`) now says a style-sheet
spelling the pattern names beats the regional spelling; the same gap in the
review-reply turn is left to the lane reworking replies. A fact query label
the model put in bold or italics is read (`QUERY_OPENING` takes the markers
on both sides, paired or not, but a closing one only straight after the
label, so emphasis opening the text stays). A queries-only pass is
shown only the open queries as its earlier notes (any comment opening with
"Query", wider than the labels, so a loosely labelled one still counts;
`priorForPass`, applied
before the notes budget and again in the builder), so a pending typo edit no
longer keeps a query off that sentence; it is also no longer offered
`propose_scene_split` or `suggest_entity`. The running-job label says "fact
queries" like the checkbox. On the review page and in the guided pass, a
withdrawn follow-up is marked Withdrawn with a line saying why, and a
turned-down follow-up waiting on the edit it follows says to accept that edit
again (a new `followedNotAccepted` flag on the listed suggestion, computed
beside `reopenable` so the two cannot disagree); the MCP pass card no longer
counts a withdrawn one as decided. A guided pass open in another tab no
longer strands a reopened edit as Accepted: the pass remembers which of its
accepts the page data has shown decided (`landed`) and drops an edit from
`done` only when the data later shows it pending, so a reload still in flight
from before the accept cannot requeue it (`reconcilePassDone`). Left over:
when the reload after an accept fails, a reopen elsewhere before the next
good reload still shows as Accepted until the pass is restarted. Undo and
Reopen refusals on a review page card show on the card, not at the page top.
`list_review_notes` lists what was proposed for a rejected loose edit, never
the writer's wording, and flags a withdrawn one.

Lows from staging review round 3 (2026-12-09,
`fix/copyedit-round3-lows` into `staging/assistant-copyedit`, #2349 to
#2355). A check now drops first-person narration too when point-of-view
slips are left alone: a narrator who knows another character's thoughts is
such a slip, so the check would have been told both to flag it and to leave
it. The style sheet field lost its maxlength, which cut a long paste in
silence; the server already refuses an over-long sheet and the field keeps
the text, and the hint now counts the characters used, measured as the
server measures them. No new counter primitive was added; the count sits in
the field's hint. The review window mentions the cross-scene pass only above
scene level (a chapter of one scene still mentions it; the window does not
know the count). Staging a follow-up now takes KEY SHARE on the followed
edit before its insert takes the pattern note's foreign-key lock, the order
Clear review notes locks them in; the lock-order test gained a "stage a
follow-up" step, which found the cycle before the fix. A reopen now checks
for an overlapping waiting edit inside its transaction under the scene's
revision lock (the one staging, accepting and saving take), against the
body read under it. `get_review_note` marks a withdrawn follow-up with
`withdrawn: true` (the flag sits on `SuggestionView`, from
`listSuggestions`), and `list_review_notes` counts withdrawn follow-ups apart
from rejected ones. A reopen whose scene went to the trash while it waited
for the lock is refused.

Review-thread replies, staging review round 3 (2026-12-09,
`fix/copyedit-round3-replies` into `staging/assistant-copyedit`, #2345 to
#2348, #2361). The Assistant never answered a reply on its own standalone edit:
`checkReviewReplyTarget` wanted the thread's first comment to be the
Assistant's, but an edit's thread is created empty by the card's first
reply, so the writer's comment is first. The check now uses `isOwnThread`,
the same test `reply_in_thread` applies, so the two can no longer disagree;
the route test posts through the real `replySuggestion` action rather than
seeding an Assistant comment. A run that posted nothing (no reply and no
prose, or prose over the comment limit) completed normally and the card
said "Answered"; `answerReviewThread` now reports `nothing` and `too_long`
(with whether the edit's wording changed), and the worker settles those and
`missing` as failed with a reason, with a notice except for `missing` (the
thread, its scene or the story is gone or in the trash). Retrying too-long prose was considered
and dropped: the retry would ask the same model the same thing. The in-app
`update_suggestion` revises once per writer comment it answers, so a retry
after a revision and a transient error cannot reword the edit again; this
also stops a second revision in one run, which matches the rule an app
follows. A first version compared `revised_at` with the answered comment's
time, but review found (#2361) that it refused the next run when the writer
wrote again while an answer was still working and that answer then revised.
Migration 0148 adds `review_suggestions.revised_for_comment_id`, set by
`updateAssistantSuggestion` under the row lock, and only a revision for the
same comment is refused. It has no foreign key: a cleared comment leaves an
id that matches nothing. Not done: the help article's line on Assistant answers
does not yet say a failed answer shows why on its card (left to the lane
that owns `reviewing.md`).

Book series, review round 3 fixes (2026-12-08, `fix/series-review-3`). The
arc job wrote a per-book arc for every series book before the character's
last appearance, though a book only goes without the universe arc when that
arc reads a later book of its series; with sampling the universe arc can
stop short of the last appearance, so those extra per-book requests bought
nothing. Books now qualify only before the last book of the series the
universe arc request reads (`booksBeforeLastRead` over its sampled
`storyIds`), in the job, the Plan page and so the context alike. The rows
for books that no longer qualify are deleted only after the new universe arc
is stored: the context checks the stored universe arc's stories too, so a
run that failed or hit the cap in between left such a book with no arc. The
`search_passages` description no longer assumes a focus book (MCP has none),
and the MCP prompt frame tells clients to pass storyId and beforeStoryId for
a book. get_entity's storyId and beforeStoryId refuse a story the Assistant
is off for; the universe page's Add refuses a story trashed meanwhile; the
library finds series through the writer's universes, so
`series_universe_idx` serves it. Help wording for restore after a reorder
and for where the Series section is was corrected.

Book series, review round 2 fixes (2026-12-08, `fix/series-review-2`). The
story Details Series picker is gone: Details now shows the story's place read
only ("Book N of <series>", nothing when in no series) with a link to the
universe's Series section, where adding, removing and ordering happen. Three
review rounds running found a medium in the picker: first it saved on every
change (a closed select fires a change per arrow key, so A, B, A put the
story at the end of A), then it had no guard against a stale page, then the
fix (a Save series button posting the series it showed, 409 on a stale save)
let an unsaved pick snap back whenever another Details field autosaved and
reloaded the page data. One place to change series, with the guarded forms
the universe page already has, is simpler than keeping a second picker
correct beside an autosaving form.
`tests/integration/lock-order.test.ts` now seeds two series (the story and a
second story in one) and checks the series writes against every other
operation, with the move and the reorder among the racers and a check that
no two books share a place. In an in-app session on a book, `search_passages` with no series
arguments leaves out the later books (`canonFor`), as `get_entity` does; MCP
still searches the whole universe. `find_appearances` results carry the
series place. The standalone-stories universe holds no series: its Series
section and the Details field are hidden and the series module refuses it.

Book series, review round 1 fixes (2026-12-08, #2314). Adding a story to a
series is guarded against a stale list, the database enforces that a story's
series is in its own universe (one composite key; a second key made a series
delete depend on trigger order) and that a story in a series has a position,
`search_passages` results carry their series place, and the universe and
account purges lock before listing so a row written alongside them is purged
too.

Book series, export (2026-12-08, `feat/series-export-import`, #2285, #2290). Export
only: a universe export writes one markdown file per series (title and
description) under `series/`, and each story.md names its series, its reading
number and `series-file`, the series file's path relative to the universe
folder (a single-story export has no series file, so it leaves that out).
Story import ignores the series front matter by Mads's decision: a story
comes in outside any series, even when the universe has a series of that
name, and the writer adds it on the universe page.

Book series, writer UI (2026-12-08, `feat/series-writer-ui`, #2282, #2292).
The universe page's Series section creates, renames, describes and deletes
series and orders their stories with Move up and Move down buttons rather
than drag and drop, which keeps it keyboard and screen reader friendly with
no new dependency. Adding and removing a story post the series the page
showed, so a story moved in another tab is refused rather than moved twice.
The story Details page has a Series field, and the library groups a
universe's stories by series.

Book series, data model (2026-12-08, `feat/series-data-model`, #2281, #2288).
A `series` table inside one universe, with no slug (public URLs use the id)
and no trash (deleting a series leaves its stories in the universe). A
story's series is enforced by a composite key (series_id, universe_id), so a
story can only be in a series of its own universe. `position_in_series` is a
sort key with gaps allowed; the reading number is a story's rank among the
series' live stories, so trashing or restoring a story renumbers nothing.
Every series write takes its locks in one order, matching restoreStory and
the purges: the account row, the universe row (both shared), the series rows
in id order, then the story rows, so a move and a reorder take turns instead
of deadlocking.

Book series, per-book character arcs (2026-12-08, `feat/series-book-arcs`,
#2300). Mads chose per-book summaries for #2300; the Assistant-written text
that spans the universe is the character arc (the one-line entity summary is
the writer's own field), so the per-book text is an arc:
`character_book_arcs`, one row per character and book. The request is the
universe arc's with `canonFor` (everything but the later books of the book's
series, matching `universeSkeleton` and `IndexScope`). The arc job writes a
per-book arc for every live, read book that comes before the character's last
appearance in its series (`booksBeforeLastAppearance` over every story they
appear in, not only the sampled scenes, so sampling never skips a book, and a
book between two appearances counts; a request already answered in the run is
reused), per-book arcs before the universe arc so a retry skips
the current ones by hash, and deletes rows that no longer apply. The arc
choice moved from `buildScopeEntities` to `arcsInScope` so `get_entity`
(which now returns the arc, with an optional `storyId`) gives the same arc as
context; in an in-app story session the focus story decides. A declined,
cut-off or empty per-book reply skips that book (reported as `skippedBooks`)
rather than failing the job before the universe arc. A per-book arc
is used only where the universe arc is not given, so a row left over after a
series change never replaces an arc that is fine for the book. Every book's
request is built in memory from one read of the character's scenes
(`bookArcRequests`, `canonForBook`), so the Plan page does not scan once per
book. The Plan page's out-of-date mark also covers a missing, out-of-date or
left-over per-book arc, so a series change that leaves the universe arc current still asks for a
refresh. An out-of-date per-book arc is sent labelled, like the universe arc,
unless a story it read is muted or gone or is now a later book than the focus
(a reorder); then the book has no arc until a refresh. A story-scoped enrich
was checked and reads only the focus story, so it needed no change. No new UI:
the Plan page still shows the universe arc only.

Book series, Assistant lane (2026-12-08, `feat/series-assistant`, #2283).
One reading order (`storyReadingOrder`) for every universe-wide Assistant
read; with no series it is the old creation order, so no stored fingerprint
changed. Book N's context drops the later books of its series from the
backbone and drops an arc that read one; review related passages search with
`canonFor`. The read tools still reach later books (the writer may ask about
them on purpose); the frame and tool texts carry the rule, and
`search_passages` gained `seriesId` and `beforeStoryId`. `positionInSeries`
left `list_stories` for `series.number` (it was a raw sort key nothing set).
Deferred: a series context chip (#1172) and per-book arcs (since built, #2300).

Book series on public pages and Browse (2026-12-08, `feat/series-public`,
#2284). The series page (`/@handle/series/<id>`, no slug) is `publicShelf`
scoped to the series and ordered by `position_in_series`, so it shows exactly
the books the shelf shows (public, current edition, not taken down) and
numbers them among those alone; an unlisted, private or unpublished book leaves
no gap. The title and description are live, like a universe's name. A story
page gets "Book N of" and previous and next links only when the story is one of
those books, so an unlisted story names no series. Browse cards count the same
way in SQL (`SERIES_NUMBER` in `browse.ts`); a story removed from Browse still
counts, since it stays on the series page.
OpenDocument import (2026-12-08, `feat/odt-import`, #2279, review fixes
#2293-#2297). `.odt` goes through the same document path as Word and EPUB
(worker thread, zip guards, the 10 MB XML cap, Turndown, detectStructure). No
dependency was added: mammoth is Word-only, and the XML is read by a small
reader in `import-odt.ts` that refuses a document type declaration, decodes only
the five XML entities and character references, caps nesting at 256 and
namespace declarations at 2000 (each declaring element copies the scope), and
maps prefixes by namespace URI. Style resolution is memoised per style, since a
chain resolved per span was quadratic. Formatting is emitted as nested open
tags rather than per run, because LibreOffice splits text into many identical
automatic styles and sibling `<em>`/`<strong>` gave stray asterisks (the Word
path still has that, #2298). The review's real LibreOffice files drove the list
rules: a list item holding a heading (Word's numbered headings) is written
outside the list, and an item holding only a nested list continues the item
before it. Embedded objects keep only an `ObjectReplacements/` metafile, so
those are skipped and pictures are named by their sniffed type; the preview
counts what was left out. Footnotes are appended as a list, as mammoth does.
Not handled: flat `.fodt`, `text:c` space counts (a run of spaces becomes one),
italic switched off inside an italic paragraph, and a change of emphasis inside a
word with no space (markdown cannot say "**a*b****c*" cleanly).

Reopen and undo, staging review round 2 (2026-12-08,
`fix/copyedit-round2-reopen` into `staging/assistant-copyedit`, #2317 to
#2320, #2324, #2326, #2327). The follow-ups an undo rejected blocked a later
re-read and could be reopened on their own. Telling them apart needed a
marker. A first version read a null `decided_by_user_id` on a rejected
follow-up as withdrawn, avoiding a migration, but an implicit marker like
that misreads rows from other paths, older rows and future code that
rejects without a user, so migration 0148 adds an explicit
`review_suggestions.withdrawn_at`, stamped by the undo and cleared by any
later decision, and `withdrawnFollowUp` names the rule in one place. The
app's unique follow-up index learned the same rule in that migration. The
re-read's in-process memory was keyed by edit and wording, so an accept
after an undo and a reopen hit it; it now includes the landing revision.
Reopening the follow-ups with their edit was considered and dropped: they
build on wording that a reopened edit does not have until it is accepted
again. For the edit discussions lost on Clear review notes, deleting the
comments outright would have dropped words posted after the page loaded, so
an edit with such a comment stays, and only the comments of an edit that
goes are deleted with it; deleting a scene for good does the same, and the
trash needed nothing. The lock-order harness gained suggestion rows (made
only by the two operations' prepare steps, under fixed ids) and found the
undo and clear pair before the fix. Not done: a review page card for a
follow-up that can no longer be reopened says nothing about why; it simply
has no Reopen button. Review of the PR found three more (#2341 to #2343):
Clear review notes deleted the comments of an edit whose note sat on a
trashed scene, so it now keeps such an edit; and a comment on a pass edit
locked the note thread before its foreign key locked the edit, the reverse
of Clear review notes (a deadlock the harness reproduced once it had that
step), so the comment now locks the edit first, as deleting a scene for
good now locks its suggestions first.

Review replies, staging review round 2 (2026-12-08,
`fix/copyedit-round2-replies` into `staging/assistant-copyedit`, #2321,
#2322, #2323, #2325, #2337, #2338). The reply form skipped the request for a second
question while the first answer was in flight, because one busy flag covered
the whole job; it now sends every question (the server coalesces with 409)
and counts requests in flight, so "is replying..." stays until each has
settled, and the tracked jobs still cover answers asked for before a reload.
An e2e spec in `pattern-pass.spec.ts` covers it with stubbed job ids. The
question a run answers is now the owner's newest comment, not anyone's, and
whether a run answered is judged by `answers_comment_id`, not by the
thread-wide count of Assistant comments, which another edit's answer could
raise. A question that joins a waiting answer (409) no longer flashes an
"Already running" card: `startReviewReply` marks 409 quiet, and `launchJob`
still picks up the running job. The endpoint now runs a light check
(`checkReviewReplyTarget`: thread of this story, opened by the Assistant,
edit of this note, scene not in the trash) instead of
building the whole turn; `prepareReviewReply` runs the same check first, so
the rules live in one place. No component test layer was added: the repo has
none, so the client path is covered end to end.

Copy editing prompt fixes from staging review round 2 (2026-12-08,
`fix/copyedit-round2-prompts` into `staging/assistant-copyedit`, #2328 to
#2333, #2335). The style sheet no longer turns every dash lookalike into a hyphen:
a lone dash or a pair keeps what was typed, so an entry about en dashes
reaches the model with its en dash, and only a run of three or more (counting
invisible characters between them) is spaced out as hyphens, which keeps a
sheet from forging its fence. The wide dashes (two-em, three-em, double
hyphen) read as a rule alone, so the sheet always turns them into hyphens.
Dashed box-drawing lines now count as dash lookalikes, and the blank fillers
(Hangul fillers, the blank Braille pattern) as invisible characters, in both
the sheet and the notes. The habit notes keep the stricter rule (every
lookalike becomes a hyphen), since nothing in them needs the exact dash. A
queries-only first look is told to leave no notes when there is nothing to
query, in place of the invitation to praise a strong scene. A General notes
review no longer counts as overlapping a Fact queries review, which it does
not cover. A queries-only run leaves the reasons setting out of its settings
key, as its prompt states no reasons. The review window names fact queries
in its full copyedit summary when they are ticked, and the help says a
Fact-queries-only review skips the house style, habits and style sheet too.

Reopen and undo, staging review round 1 (2026-12-08,
`fix/copyedit-round1-reopen` into `staging/assistant-copyedit`, #2309, #2311).
Placing accepted edits from their landings cost one full comparison per
accept against the page's shared budget, so a page with many accepts in an
edited scene left pending edits and comments unchecked. Accepted edits now
have a mapper of their own (a fifth of the page's budget), and a landing is
mapped onto the scene's latest landing first and from there onto the current
text, so most accepts cost a small comparison and the scene one large one; a
direct comparison is the fallback, then the base revision when the page
compared it already. The shared mapper prepares pending edits first. Undo now
keeps the landing, which marks an edit as put back, so any such edit can be
reopened from its card (the alternative, a confirmation before Undo, was
dropped as less consistent with the pass). Migration 0148 adds
`review_suggestions.proposed_replacement`, the proposal kept while the
writer's own wording is in the text, so a reopen offers the proposal again. A
first version read this from the landing revision's history note instead,
avoiding the migration, but that made UI text into data. Reopening is
refused while another pending
edit overlaps the same span. Undo rejects pending follow-ups, and
`createSuggestion` checks under the scene lock that the followed edit is
still accepted and has no follow-up yet. `changeOverTyping` now lets typing
touch the change, as the server does, while the characters beside it are
unchanged. Wording from the review page's forms is turned to \n line breaks.
The refusal of rejects on a trashed scene stays, documented in
`assistant.md`. Deferred: pending follow-ups of an edit given new wording
stay as they are.

Discussing a pass edit with the Assistant (2026-12-08,
`feat/discuss-pass-edit` into `staging/assistant-copyedit`, #2275). Every
Assistant reply in a review thread now runs as a background job (decided by
Mads on the issue), so a slow local model no longer holds a web request open:
queue `assistant-reply`, grouped by writer, with its own per-queue
concurrency so a reply does not wait behind the writer's running review. It
is keyed per conversation (`reply:<threadId>:<suggestionId or note>`) under
pg-boss's `stately` policy (one job per state per key): the first review kept
one job per thread under `exclusive`, which turned away a question about
another edit, or a second question while the first was being answered, and
left it unanswered. Now a question written during an answer queues one
follow-up, and one written while that waits joins it. The route checks the thread and
edit first, so a refusal still reaches the page, then queues; the page
follows the job through the activity center and `job-status`, and reads the
threads again when a reply job of the story settles (also one resumed after a
reload), which leaves the pass's current step where it was. The job runs
under a job spend meter like the other Assistant jobs; a cap that stops it
after it revised the edit says the wording changed. Each answer records the
newest writer comment of its conversation the run read
(`review_comments.answers_comment_id`), and a run whose newest writer comment
is already answered posts nothing. That covers both a retry after an attempt
that answered and a follow-up queued for a question the running answer had
already read; the first try compared timestamps with the job's queue time,
which could answer the same question twice. It touches nothing but the thread and the
pending edit under discussion: `update_suggestion` already refuses a decided
edit under the row lock, and the seen stamp refuses an accept of wording the
writer never read. A pattern note is one thread with many edits, so
`review_comments.suggestion_id` (added with the marker above, both
nullable; `on delete set null`) says which edit a comment is about; the reply request may name one
(`suggestionId`, checked against the note), and the run then sees that edit,
its reason and status, the note, and only the comments about it. Over MCP,
`reply_in_thread` takes the same optional `suggestionId`, `get_review_note`
marks such comments `aboutEditId`, and a writer's comment about an edit in
its note counts as answering in that edit's discussion. In the pass,
**Discuss** opens a reply box under the current change or an earlier one
opened from the list; the conversation shows under the change, and on the
review page the note's card shows those comments marked "About one of the
edits". A finished reply is not a notification (it shows in the thread); one
that could not be written (an endpoint failure, the spend cap) is an
`assistant_reply` notice, a new kind so that muting replies from reviewers
does not hide it (the kind is a text enum, so no migration).

Copy editing fixes from staging review round 1 (2026-12-08,
`fix/copyedit-round1-prompts` into `staging/assistant-copyedit`, #2306,
#2307, #2308, #2310). A check's house-style line now drops the tense whose
slips the writer left alone, and third-limited narration when point-of-view
slips (head-hopping) are left alone, rather than telling the model both to
flag and to leave them; first person and other narration are still checked.
The style sheet line says it overrides the regional spelling for the words it lists (one clause, not a second line,
since the model is slow and local), so an en-US story with "grey, not gray"
no longer flags both. For release notes: `list_stories` no longer returns
`universeStyleSheet`; each story gives its own `styleSheet`, and the
universe's comes once from `list_universes`. The style sheet entry earlier
said the sheet reached every surface the preferences reach: pattern fixes,
the re-read and review-thread replies do not carry it, and that is now
documented rather than adding the sheet to three more prompts. `splitQuery`
takes only spaces and tabs after the label, so a list on the next line keeps
its first marker. The account web search hint and help now say a review with
Fact queries may search in any universe (#2274), and the queries-only MCP
tool set moved into the "one toolbox" exceptions list.

Reopening an accepted edit (2026-12-08, `feat/reopen-pass-edits` into
`staging/assistant-copyedit`, #2270). An accept now records where it landed:
`review_suggestions.applied_revision_id` (the `suggestion` revision it wrote,
`on delete set null`) and `applied_start` (the offset of the replacement in
that revision). The issue proposed only the revision id; the offset was added
because the accept's anchor cannot be worked out again from the revision
alone without guessing between repeats of the same words. `recordRevision`
returns the id of a revision it inserts for that. `reviseAcceptedSuggestion`
maps the span onto the scene with `placeSuggestion` (which holds it to exactly
the accepted words) under the accept's lock order, and also refuses when the
characters touching the span changed, since `placeSuggestion` accepts a span
that only starts or ends at the mapped edge ("swift" typed on to make
"swiftest" would otherwise have been undone to "quickest"). Undo makes the
edit rejected and clears the landing; new wording keeps it accepted and moves
the landing to the new revision, carrying the same `seen` stamp check as an
accept so a second change from a stale page is refused. Accepts from before
the migration stay closed (the issue's simpler option). The revision is
labelled "Put back the original" or "Changed wording" in scene history, a
line break a save turned from \r\n into \n still counts as the same edge, and
every decision (accept, reject, undo, reword, reopen) is refused on a scene in
the trash. The open editor takes the change through `applyAccepted`: with
nothing typed waiting it takes the server's text, and over unsaved typing it
makes the server's change only when the typing is apart from it
(`changeOverTyping`); otherwise the save check reports the difference. The
re-read and an app's follow-up place the edit from its landing too
(`placeAcceptedEdit`), so all three agree. Wording typed in Edit, or in Change
wording, is kept per edit while the writer works another change. The re-read memo is keyed by the
wording, so new wording is re-read once, and is skipped when a follow-up to
the edit already exists (the tool would refuse a second one). Mads also asked,
the same day, for earlier pass cards to open in place for reading without
reopening anything, and for a later card to become the current step when
picked (the step it replaces stays pending); both are in
`PatternPassCard.svelte`, which took the faded cards out of `PatternPass`, and
the pass card styles moved to `review.css` so both components share them.
Reopening a rejected edit and an Undo on accepted cards on the review page
were decided by Mads the same day. Not done: rewording outside pattern-note
edits (as for accepts), and reopening from the MCP guided-pass card, which
keeps decided edits read-only.

Fact queries in the review (2026-12-08, `feat/review-queries`, #2274). A copy
editor queries what the book's own lore cannot settle, so `queries` became a
fourth review category rather than more lines on lore: lore stays "does this
contradict your world", queries are "does this match the real world or the
published canon". It is opt-in and not part of the full copyedit
(`COPYEDIT_CATEGORIES`), so `/copyedit`, the whole-story button and the MCP
`copyedit` prompt send no extra lines to a slow local model. The source label
is a body prefix ("Query (real world):", "Query (canon):"), following the
"Pattern note (...):" precedent, rather than a column: it needs no migration,
survives export as plain text and reads the same over MCP; the review card
turns it into a pill. The canon line only appears in an established universe.
Web search was not given a new network path. Mads decided that a pass with
queries may use the existing provider search in any universe, so the scene
pass flags `factQueries` and `webSearchAllowed` drops only the
established-universe check for it; a mixed pass searches for all its
categories under the same opt-in rather than splitting queries into a request
of their own. A queries-only pass is offered no edit tools. A queries pass
keeps the world tiers but skips related passages, which only serve
continuity.

House style: numbers, dashes and ellipses (2026-12-08,
`feat/house-style-marks`, #2273). Three more `HOUSE_STYLE` choices, stored as
new keys in the existing jsonb object (no migration): numbers (spell out up to
one hundred, spell out in dialogue only, numerals), the dash for breaks and
interrupted speech (closed em dash, spaced en dash) and ellipses (three dots,
three spaced dots, one ellipsis character). Unset still means infer from the
prose. `houseStyleLine` states them like the others, so every prompt that
already carried the house style (review, copyedit, drafts, `/write`, pattern
fixes, review-thread replies, the chat frame, the MCP prompts and
`list_stories`) picks them up; the pattern survey looks for habits, not house
style, and still does not carry it. The option labels describe the marks in
words, since the source stays ASCII. With a number style set, the
copyedit's in-scene consistency line (#2272) defers to it. A free-text
"another mark" for interrupted speech, mentioned in the issue, was left out:
unset already means follow the prose.

Style sheet (#2271, 2026-12-08, `feat/style-sheet` into
`staging/assistant-copyedit`, migration 0148). A writer-authored list of word
decisions (spellings of names and coined terms, hyphenation and compounds,
capitalization, variant spellings), stored as markdown in `style_sheet` on
universes and stories and capped at 2,000 characters each (`MAX_STYLE_SHEET`),
so the two together stay about 1,000 tokens of each review request (Mads runs
a slow local model). It rides on
`PreferenceSetting` (`styleSheet`) rather than a separate read, so every
place that already passes the preferences (the review and copyedit passes
that read wording, the pattern survey, the MCP prompts that build on the same
builders, the chat's story frame, `list_stories` and `list_universes`) gets it
without new plumbing, and the review estimate counts it through
`reviewPreferenceText`. A story's sheet adds to the universe's (Mads decided,
2026-12-08, since a series shares coined terms): both texts go to the prompt,
the universe's first, with one line saying the story's entry wins where they
disagree. Parsing and merging entries was not attempted; a model reads two
short lists fine. The first version replaced the universe's sheet, as the
notes do. It joins the review run's settings key only
when set, so runs keyed before it keep their key. The pattern survey is told
that a term written against the sheet in several scenes counts as a pattern,
though the survey otherwise skips spelling; its report rule says so too. The editor is its own settings
section beside Assistant preferences, shown under the same condition, with
one autosaving textarea. Export writes `style-sheet` in story.md and
universe.md as one JSON-quoted line, and the story import reads it back.
Deferred: offering to add an entry when the writer accepts a consistency fix;
drafts and `/write` do not get the sheet yet.

Copyedit checks the review prompts did not name (2026-12-08,
`feat/copyedit-checks`, #2272). The exhaustive category lines in
`llm/prompts/review.ts` gained one short line each for the checks a fiction
copyedit expects: dialogue punctuation and consistency of hyphenation,
capitalization and number style (mechanics); unclear pronouns and speakers
folded into the existing pacing and clarity line, plus tense slips and
point-of-view slips (prose); physical continuity within a scene (lore). Tense
and point of view are checked against what the narration or scene has
established, so they run without a house-style tense or narration; the
house-style line still sharpens them when set; the point-of-view line is
dropped when the house style sets third person omniscient, which moves
between heads on purpose. Point-of-view slips, tense slips and dialogue
punctuation became habit switches beside the seven (new keys in the
existing jsonb object, so no migration); the form, export lines, the
leave-alone line and the MCP prompts pick them up from `HABIT_CHECKS` and
`HABIT_PHRASES`. Lines were kept short for slow local models. The pattern
survey's kinds were left alone: these are one-off slips rather than habits
that repeat, and the survey already excludes grammar. The sparing general
review was not given the new list either; it stays a few high-value notes.

v4.3.0 sync with 4.2.2 (2026-12-08, `chore/v4-3-sync-4-2-2`, #2248). Merging
main brought the new account sidebar, the Usage and Activity pages and the
search-index flow into the voice branch. Both sides had changed how the
account page asks before leaving unsaved changes: main kept a
`holdsLeaving` in AccountAssistant and reworded its same-path rule, while
the voice branch had moved it into one page-level `leaveGuard` (in
`#lib/saved-form.svelte`) over each section's `leaveState`. The page-level
guard was kept, since Voice relies on it and it already had the same-path
rule; only its comment changed now that the usage pages live on Usage.
For #2248, Voice is a `SettingsNavItem` under Workspace after Assistant,
with no "On this page" list (it is one form), and it gained the page head
the other sections have, with the help link in the lede instead of a group
heading that repeated it. The Usage page has a third source, Voice, read
from `speech_usage` (`recentSpeechUsage`) in characters, each row at the
cost stored on it; the cost phrase logic was pulled out of
`usageTotalPhrase` into `costTotalPhrase` so both share it. The Voice page
keeps its "this month so far" line under the spend cap, since the cap counts
the calendar month and Usage the last 30 days, and links to Usage for the
list, as Assistant does.

v4.3.0 follow-up (2026-12-06, `fix/v4-3-2134`, #2134). The "Start not
confirmed" card now looks for a running job of the same kind over the same
scope (`sameScope`), so a job running elsewhere no longer hides it. A
missing chapter means the whole story, so a story review and a chapter
review do not stand for each other, and the mode counts (a continuity check
is not a full review). Only a job over a universe, which the jobs list
gives without a story or chapter, matches a start naming a story in it.
Treating any missing id as a wildcard was tried first and dropped in
review. The second point of #2134 (the player keeping its first
service voice after a refused chunk) was checked and is not a bug:
`serverSpeechBackend` replaces its voice with the refreshed one on the 409
retry, which a unit test already covers.

v4.3.0 final low fixes (2026-12-06, `fix/v4-3-final-lows`, #2128 #2129
#2130 #2131 #2132). Listening now detaches the browser's cancel before the
usage is settled when the reply will be saved (`onAnswered`, as narration
does), so a cancel during the settle no longer loses a paid reply. A
narration whose story or chapter was deleted before the job started settles
as failed with the deleted reason instead of finishing empty, and one whose
scenes were all deleted while it ran says so rather than "narrated
already". Narration reads the key-free voice config before each chunk, so a
lower cap, a price change or a removed key applies at the next paragraph
rather than the next scene, and checks the scene is not in the trash before
each chunk and after its last one (a trashed scene saves without a
foreign-key failure). For the overlap between a post-expiry read and the
pg-boss retry, shortening the read was chosen over a lock: once the queue
ends the run (expiry, shutdown) a reply already arriving may take 45 seconds
more (`STOPPED_READ_MS`), under the queue's 60-second first retry delay,
which a test pins. A writer's Stop is not retried, so it keeps the full read
(applying the limit there too was tried first and dropped in review: it
lost slow replies already paid for). The
player model gained `lookupFailed`, so a failed voice lookup in a browser
with voices says so; a removed service voice leaves the voice list; and an
ok start reply that cannot be read picks up the job from the jobs list
rather than reporting a lost connection, and shows a "Start not confirmed"
card when no job of that kind is running.

v4.3.0 review round 4 fixes (2026-12-06, `fix/v4-3-review-r4`, #2123
#2124 #2125 #2126). Narration named the missing piece rather than asking
for a voice service when only the key or the base URL was missing (two
messages, told apart by the base URL now carried on the resolved settings).
For the spend cap, pricing rows saved with no price at the current price
was tried first and dropped in review: it charges characters read on an
earlier (perhaps free) service at the new service's price, so 500k
characters on a local server would fill a $20 ElevenLabs cap at once. The
rule kept is that the cap counts only spend made while a price was set, and
the account page and help now say so. Narration stopped or expired
mid-reply used to drop a reply already paid for: the job signal now aborts
the request only until the service answers (`speakChunk` calls
`onAnswered` before settling the usage, so a Stop during the settle does
not cut the paid body), and the reply is read whole under its own idle
timer and the shared 10-minute background deadline per chunk
(`DRAIN_DEADLINE_MS`), saved, and the run stops on its next check. A small
local reader was used rather than `keepWhole`, which only applies its
deadline after the listener cancels and has no failure callback to await.
Polish: a scene deleted before or during its turn leaves the progress
total instead of counting as done; POST refuses an empty scope and the
worker says "no text" rather than "narrated already" for a run whose
scope had none when it began (an `empty` flag, not the final count, which
also drops when every scene is deleted mid-run). In the player model, Next and Previous while paused now stay
paused at the new paragraph (Play starts it), `canStop` decides when Stop
is offered (also idle past paragraph 1 and failed), and a `noVoice` flag
covers a browser with no voices whose service lookup failed or found
nothing (the `serviceVoice` event says whether the lookup failed, so the
component holds no flag; Play does nothing and the player says why). The slow-save and
empty notes moved into a polite live region, and the listen e2e `settle()`
waits for the editor's save indicator instead of a fixed 500 ms.

v4.3.0 scene player state model (2026-12-06, `fix/v4-3-player-model`,
#2111 #2114, part of #2110). Three review rounds running found a medium bug
in the player's controls (#2088 Play reading unsaved text, #2100 Stop
ignored during the save wait, #2111 a voice switch rewinding to paragraph
1). Each came from control state spread over `ScenePlayer.svelte` (a
`saving` flag, a `presses` counter, a `closed` flag, an await in `play()`)
on top of the pure paragraph queue, so every fix patched one ordering and
left the next. The queue in `src/lib/speech-queue.ts` became the whole
player model instead: statuses loading, idle, saving, starting, playing,
paused, failed and closed, the position, the chosen voice family and a
turn, with every control and every answer (save landed, save slow, text
read in, paragraph ended or failed, service voice looked up) as an event,
and the side effects (unlock, flush the save, read the text in, speak,
pause, resume, cancel) as data the runner carries out. The component now
only dispatches and shows state. Rules picked: a service/device switch
while reading or paused stops at the current paragraph and the next Play
uses the new voice (simpler than continuing at once, which would need a
fresh save wait from a select change); a switch to a device voice during
the save wait starts at once, since a device voice needs no save; the save
wait no longer runs out after five seconds, it only shows a note, so a
paragraph is never asked for while the save holding it is in flight (the
first bullet of #2110). The unit suite is table-driven over event
sequences, with a "Stop wins from every status" table and an exhaustive
walk over every four-event sequence checking invariants (one speak per
step, speak only while playing and at the current turn). Also: a non-OK
`/api/speech` reply now throws in `loadPlayerVoice`, so a 500 or 401 during
the 409 refresh keeps the refusal instead of reading as "voice removed".
From the review of that PR: Play from stopped carries the paragraph count of
the editor's text, so Next and Previous work during the save wait even on the
first Play after opening (the count is checked again once the save lands); a
backend that throws turns into a paragraph failure; a device voice picked
while the service voice is being looked up is kept; and the event walk also
checks that the service voice reads nothing in before that turn's save
landed and that a mid-reading switch keeps the place.

v4.3.0 review round 3 fixes (2026-12-06, `fix/v4-3-review-r3`, #2112, #2113,
#2115 to #2118, part of #2110). A spend cap with no price now refuses in
`reserveSpeech` (listening answers 402 `no-price`, Test connection reads no
sample) and makes narration unavailable, instead of silently not applying;
changing service or server clears the price, so this is the case it guards.
Releasing the reservation of a listener who left before the reply headers was
weighed and not done: the request has reached the service by then, which may
bill it, so the row stays and the help says such a paragraph is not saved.
Narration marks a paragraph repeated within a scene as saved (it shares the
chunk hash and the per-scene unique index), so it is bought once, left out of
the estimate, and passes on its first reading's request id once; `made`
counts only inserts. A story or chapter deleted mid-run ends the run as
`deleted` with its own notice. An unexpected throw from the narrate service is
retried by pg-boss and the last try settles as failed with a generic reason
and a notice. Error bodies from the speech adapters are read through
`readErrorBody`, at most 8 KB, and the connection is closed after. The
listening abort listener is removed when the reply is refused as well as when
it is kept; a reply passed straight through still keeps it, because
cancelling the response body cannot close the connection while a read waits
on the service (an async iterator queues `return()` behind a pending
`next()`). Narrate stays focusable with `aria-disabled` while the estimate
reloads after a 412. `account-voice.spec` signs in as `voice-e2e@example.com`. Follow-up lows from the PR review: a throw after a Stop or an expiry takes the stopped path rather than reporting a failure; `readErrorBody` drops a character the byte limit cuts; the deleted check runs before each paragraph bought (`scopeIsLive`, one query), so a trashed story stops buying within a paragraph; and the Voice page warns under the cap while there is no price, and the switch prompt says the cap stays.

v4.3.0 review round 2 fixes (2026-12-06, `fix/v4-3-review-r2`, #2100 to
#2107). Play now waits for the save only on a start from idle, and a press
counter bumped by Stop, Next and Previous makes a Play that was waiting give
up; Stop is pressable during that wait, and a switch to a device voice during
it still plays. A chunk the listener leaves partway is no longer thrown away
once the service has started answering: listening links the request's abort
to the service connection only until the reply's headers arrive, and
`keepWhole` reads the rest in the background when the body is cancelled,
stopping (and closing the connection) past 32 MB or after the speech idle
timeout, so the spend row, already settled at the headers, matches audio that
is kept. With saving off, full or no bucket, a cancel still closes the
connection, since there is nothing to keep. Narration keeps the old
behaviour: its job signal ends the read. A spend cap of 0 is now a real cap.
`speechServer` moved to `src/lib/speech-server.ts` so the account form, the
account save, the scope voices and the hash share one same-server rule: a
new path on the same host is now another server for the account too, and
asks before clearing the key and voice. Narration that the queue ends on its
last attempt notifies the writer. `saveChunk` queues the object's key for the
deferred object sweep before writing it and takes it off after the row
lands, which closes the orphan-object gap without a new table. The upgrade
test now starts from v4.1.0 (139 migrations), and `speech_usage.scene_id`
got an index (migration 0145).

v4.3.0 review round 1 fixes (2026-12-06, `fix/v4-3-review-r1`, #2085 to
#2093). The account Voice form now carries a hidden `voiceName` field beside
the voice select: the select's `data-edits` names both fields, and an edit
with no control of its name was pruned as gone, which dropped the name and
showed the "no longer on this form" note at once. The voice list for the
universe and story pickers moved off `testVoiceConnection` (which reads a
billed sample on an OpenAI-compatible server) to `listServiceVoices`, which
shares its setup and error wording but only lists, and the route now wants
the `x-codex-speech` header. With no spend left on that path, it reads no
time zone. Play with a service voice waits for the editor's pending
autosave (at most five seconds, then it plays anyway and a changed
paragraph stops with the usual note), so the hash the browser sends matches
the saved scene; it never forces anything beyond the save that was already
due. Listening resolves the voice without the key first
(`resolveVoiceIdentity`) and decrypts it only on a saved-audio miss, then
checks the decrypted settings still give the same voice key. The chunk hash
now covers the normalised full base URL (`speechServer`), with the version
bumped to `speech-v3`; audio saved under v2 is no longer found and the
nightly sweep removes it once unused, which costs a writer one fresh read of
each paragraph. `speakChunk` frees the reservation when the stop came
before the request was sent. Narration treats a foreign-key failure on
saving a chunk as the scene being deleted and moves on. Test connection now
counts a sample the service took even when its audio was cut off, but an
abort while reading the sample still frees the reservation (the probe
throws and cannot say what was sent). The other job start endpoints return
the job's title as review and narration do, and the scene and chapter draft
flows use it. A second review pass added: the player is offered the service
voice whenever a service and address are set, key or not (a miss without a
key is the existing 400, worded for the missing key); `launchJob` bounds the
start request with `AbortSignal.timeout` and always answers `onJobId`, so a
prompt waiting on it can close; Test connection counts every sample sent when
the probe throws (through a new `onSent` hook on the probe request), unless
the failure shows nothing was read; the universe and story voice list asks a
server that needs no key; and the account specs scope their locators to the
Assistant's endpoint form.

v4.3.0 polish after narration (2026-12-06, `fix/v4-3-lows`, #2069 #2080
#2081). The Assistant's custom endpoint now explains an egress refusal the
way the voices do: `advisedHttpRequest` wraps the guarded transport and
rewrites an `EgressDeniedError` with `egressAdvice` for the refused URL, so
chat (streamed and buffered), test connection, model discovery and the
embeddings test all name the host and the admin setting; the chat and the
synchronous endpoints pass that message through instead of their generic
fallback. Only the production transport is wrapped, so a test seam's own
transport is untouched. The job status, list and stop endpoints moved
from `/api/assistant/` to `/api/jobs`, `/api/jobs/status` and
`/api/jobs/stop` without the old paths kept, since only the app's own pages
call them (no MCP tool, no documented API). The job kinds live once in
`src/lib/job-kinds.ts`. A tab-started job used to carry the page's label
("Narrating Chapter 2") until the jobs list renamed it to the list's title;
the review and narration start endpoints now return that title (read back
through `findRunningAssistantJobs`, so there is one naming rule) and
`launchJob` labels the card with it. The other job kinds still rename on the
next list read. Narration got a command palette entry for the open scene's
chapter and the story, through a shared `narrate-modal` state like find and
replace.

v4.3.0 narrate a chapter or a story ahead of time (2026-12-06, `feat/tts-narrate`,
#1758). One job per request iterating the scenes, not a parent fanning out
per-scene jobs: the saved chunks already make it resumable (a retry, an
expiry or a second run skips what was saved), the spend cap and the
saved-audio limit have to stop the whole run at once, and Stop and the
Background jobs list then deal with one job, as for the chapter draft. The
cap path was pulled out of listening into `speakChunk` (tts/speak.ts) so both
reserve, settle and free a request the same way. Progress is written to the
running job's own `output` row in `pgboss.job` rather than a new table, since
pg-boss replaces it on settling and the list already reads that table
directly (pinned by an integration test); no migration. The job also checks
the voice key and price the writer confirmed, as the search index does, so
the cost shown is the cost charged. The limit is checked before each chunk
so nothing is bought that cannot be saved. Deferred: an audiobook export,
narrating a universe, and a narrate action outside story settings and the
chapter menu (the command palette, say).

v4.3.0 a voice per universe and story (2026-12-06, `feat/tts-scope-voice`,
#1757). Stored as `{ voice }` in new `voice_config` columns on universes and
stories (migration 0144) rather than under `llm_config`, since voice is
independent of the Assistant and its mute. Resolution is a pure
`layerVoice` beside the reads (`tts/scope-voice.ts`), story over universe over
account like `layerModels`, but the whole voice wins rather than per field. A
service voice remembers its service id, so one left behind when the account
switches service is passed over to the next usable level (not straight to the
account, so a universe voice set after the switch still counts), and the
player shows why. The account's endpoint is stored with the voice and compared too (trailing
slash and case ignored, a missing one read as the preset's), so a voice id is
never sent to another server once the writer changes the base URL.
Picking the stale placeholder or "Type a voice ID" with no id yet saves
nothing (the action answers `saved: false`) rather than cancelling the
submit client-side, which would drop a queued resend. A scene whose voice
became a device voice while a service is connected gets a 409 from the chunk
endpoint, so the player reads `/api/speech` again. `GET /api/speech` takes
`?scene=` and the chunk endpoint resolves from the scene's story, so both
agree and the hash check stays the 409 contract. A device voice choice is a
name hint matched by name (then voiceURI) once the browser's list settles;
it overrides the player's remembered pick until the writer picks in the
player. The settings pickers list voices live through `GET /api/speech/voices`
(the account's Test connection, not a stored list), with a typed id as the
fallback; a voice kept from a service the account left shows as its own
placeholder option, so choosing the inherit option is a change that clears
it. Missing-key service voices fall back to the device voice with a
notice, which the account-level default did silently before. The saved-audio
sweep resolves each story's voice the same way (once per story), so audio
saved in a story's or universe's voice is kept while that voice is chosen.

v4.3.0 per-writer limit on saved audio (2026-12-06, `feat/tts-saved-audio-cap`,
#1756). One instance-wide figure in `app_settings` (`saved_audio_limit`, bytes),
set in Admin > Usage & storage beside the bucket it fills, with the plan
editor's MB field helpers (`megabytesValue`, `parseMegabytesField`). Empty
means no limit, matching "nobody has limits unless you set them" for
self-hosting; 0 means never save. It is not a plan entitlement: plans hold
image storage, and the issue asked for one default with a per-writer override
later, so folding it into quotas (#858) is left for then. The check is a plain
sum over `scene_audio_chunks.byte_size` before the chunk is made, with no lock:
the worst case is two chunks at once taking a writer one chunk past the limit,
which is cheaper than serializing saves. Over the limit the reply carries
`x-speech-not-saved: limit` and the player shows a note under the controls
without stopping; at 0 nothing is said, as with no bucket. So that a writer at
the limit is not stuck for good, the nightly sweep also deletes any chunk not
played for 90 days, even one still current: it is derived data and is made
again on the next listen. The player's note says so and that the admin can
raise the limit.

v4.3.0 saved speech audio (2026-12-06, `feat/tts-saved-chunks`, #1755). One
row per (scene, chunk hash) in `scene_audio_chunks` (migration 0143), the
object in the asset bucket under `<prefix>/speech/<uuid>`. Keyed per scene
rather than per writer: the same paragraph in two scenes is rare, and per scene
makes every purge a plain delete by scene id; within a scene a repeated
paragraph shares one row, so there is no chunk index column. The hash already
covers provider, server, voice, model and format, so those are not stored either, and neither is
a duration (not cheap to know for every format, and nothing reads it yet). On
a miss the provider's stream is passed through a TransformStream that buffers
it and hands the bytes over only from `flush`, which runs only when the
upstream ended normally: an `interrupted` error, an abort or a cancel never
reaches it, so a cut-off reply is never saved. The save (object, then row with
on-conflict-do-nothing, object removed again if the row does not land) runs
after the last byte is passed on, so the listener never waits for the bucket.
A hit still runs every check up to the 409 (access, voice, hash), then plays
from the bucket with the stored request id and no reservation; a row whose
object is gone (a restore) is dropped and the chunk made again, which is why
audio does not need the backup retention guarantee. Two exceptions keep the
row: a bucket that fails to answer (logged; the chunk is made and not saved,
so a bucket outage costs credits but never blocks listening), and a missing
object while a bucket migration is pending (the copy may not have reached it
yet; the chunk is made without saving rather than reading from the old
bucket, which is simpler and only costs during the migration). A stored
request id older than two hours is not passed on: it is unverified whether
ElevenLabs refuses an old one or ignores it. Unused chunks: sweeping on
save would put work on the autosave path, so the nightly unused-asset job
runs `sweepUnusedSpeechAudio` first: for every scene with a chunk not played
for 7 days, it cuts the scene's saved text in the writer's current voice and
deletes those of its old chunks whose hash is not among them, queuing their
objects in `pending_object_deletions`. The 7 days also cover a chunk saved for
text newer than the body the sweep read, and a writer trying another voice
for a few days. To avoid cutting every scene every night, only scenes saved
since one of their stale chunks was made (`scenes.updated_at` past the chunk's
`created_at`) or holding a chunk with another `voice_key` than the writer's
current one are cut; `voice_key` is the hash of an empty text in the voice,
so it changes with anything besides the text that the hash covers. A body
change that keeps `updated_at` is not seen. Each writer and each scene is
swept in its own try, so one failure does not stop the run. Purges: `dropSceneAudio` runs in `destroyScene` and
`deleteStoryWithin` (which story, universe and account purges all go through)
after the scene rows are locked; the account purge reads the queued audio
(and any row left) after its universe purges, so a chunk saved while it
waited is not missed, and removes those objects at once with its other keys. The scene
foreign key cascades too, as a net for a path that forgets. The deleted-object
sweep keeps a queued key a chunk row points at again, and the bucket migration
copies audio objects. The cost estimate does not exist yet; `savedChunkHashes`
is the helper #1758 will use to count only unsaved chunks. Voice per universe
or story (#1757) will need the sweep to cut each scene in that scene's voice.

v4.3.0 OpenAI-compatible speech adapter (2026-12-06,
`feat/tts-openai-compatible`, #1759). A second speech provider,
`openai-compatible` (`src/lib/server/tts/openai-speech.ts`), named for the
protocol rather than a vendor: POST `{base}/v1/audio/speech` with `model`,
`input`, `voice`, `response_format` and an optional `speed`, Bearer key only
when one is saved (an empty Authorization header makes some local servers
refuse). The base URL is taken with or without the trailing `/v1`, since
OpenAI-style clients disagree on it. No request ids and no reported count:
`requestId` is null and the characters billed are the input length, flagged
as not reported. The per-request limit is OpenAI's documented 4096
characters (`OPENAI_SPEECH_CHARACTER_LIMIT`). Voice discovery tries
`GET /v1/audio/voices` and reads the shapes found in the wild:
Kokoro-FastAPI's current `{voices: [{id, name}], default_voice}` and its
legacy `{voices: ["..."]}`, Speaches' `{voices: [{name, language, id}]}`,
plus `{data: [...]}` and a bare array; a 404/405/501, a web page or an odd
shape count as "no list", and a 401 is a refused key. Formats are the six the
protocol names, mapped to content types for a reply that says only
octet-stream; pcm is not offered in the settings because it has no header
and an audio element cannot play it. The provider interface gained an
optional `probe` for services checked by trying them: Test connection lists
the voices, then reads one two-sentence sample (the chosen voice, else the
server's default voice, else the first listed, else `alloy`) and reports
whether more than one piece arrived with no length up front (streams) or
the whole file came at once, and, when the chosen format is refused with a
plain 4xx, tries mp3 once to tell a missing format from another fault (two
samples at most). A failed sample still returns the voices found. Settings:
the preset table says which services take a base URL, need a key, type the
voice and fix the formats. The base URL is part of the connection, so it
changes only through `switchVoiceConnection` (renamed from
`switchVoiceProvider`), with the same shown-connection 409 and `mayClear`
check as the provider switch. Moving to another origin clears the key,
voice, model and format and price (unlike the Assistant, which keeps typed
prices across a port change: another port is often another server program
with other voice names); a first URL or a new path clears nothing; a URL
with a user name or password is refused. `onRealChange` and `urlParts` moved
from `AccountAssistant.svelte` into `#lib/saved-form.svelte` for the Voice
form's base URL box. An egress refusal is turned into advice by
`egressAdvice` (`llm/egress.ts`): the host, and which admin setting to
change for the policy in force. The Assistant still shows the guard's own
message; it could use the same helper. Through the listen path from #1754:
`speechCharacterLimit` and a new `speechContentType` cover the provider,
`serviceVoiceFor` checks `connected` rather than `hasKey` so a keyless
server plays, and the egress refusal uses `egressAdvice`. After review: the
idle timeout is five minutes for a server on a private or local network
(`endpointIsPrivate`) and 30 seconds otherwise, keyed on the address rather
than the provider, since a CPU-bound local server may send nothing until a
long paragraph is done; the chunk hash (`speech-v2`) now covers the provider
and the origin of its address on both sides, so saved audio (#1755) cannot
serve one server's voice for another's of the same name; the Test
connection sample is reserved and recorded as speech usage (no scene) and
skipped once the cap is reached; a voice list that fails for any reason but
the key or the connection is treated as no list; the streaming guess also
needs the audio to keep arriving after its first piece, and the page words
it as a guess; a base URL with a query or fragment is refused; and the
block-private advice warns that the allowlist must also hold every public
service writers use.

v4.3.0 listening in a service voice, streamed (2026-12-06, `feat/tts-stream`,
#1754). The endpoint is a GET per chunk
(`/api/scenes/[id]/speech/[chunk]?hash=&prev=`) and the server cuts the saved
scene itself with the shared text prep, so it only ever synthesizes stored
text; the browser's hash of the chunk it expects doubles as the check for
unsaved edits (409, which the player words as "not saved yet"). Forcing a save
before listening was the other option; the hash check was simpler, needs no
hook into the autosave, and never touches the document. Collaborators are not
a case here: scenes are owner-only (`ownedScene`), so the listener is always
the owner and uses their own key and cap. Spend got its own small table
(`speech_usage`, migration 0142) rather than a kind column on
`assistant_usage`, whose columns are all token-shaped. The cap is monthly, in
the writer's time zone from the `codex-tz` cookie as insights do, and the
check is a reservation: under a per-account advisory lock the month's cost is
summed and the request's row inserted before the request goes out, then
settled with the `character-cost` count (or removed when the service refuses
or is unreachable; a stop before the reply keeps it, since it may have been
billed). The integration test holds the race open with a slow insert trigger,
and fails with the lock taken out. On the client, fetch was chosen over
pointing the audio element at the URL, because an element's error says
nothing about why (cap, key, quota), and the messages had to be in plain
words; playback then goes through Media Source Extensions where the browser
supports the format (Chrome, Firefox, desktop Safari for MP3), else a Blob
once the chunk is in (iOS Safari). That MSE path is not covered by the e2e
test, which stubs playback and forces the Blob path. The next chunk is fetched
once the current one has fully arrived, so it carries the current one's
request id; a skip drops the fetched-ahead chunk and the continuity ids. The
speech queue gained an optional `prepare(paragraphs)` and a paragraph index on
`speak`, since one paragraph can be several server chunks. The egress idle
timeout for speech is 30 seconds. Not verified: the `request-id` and
`character-cost` headers on a live ElevenLabs reply (the docs were not
reachable from the sandbox). `character-cost` may count credits rather than
characters on Flash and Turbo (which bill fewer credits per character), so
the figure stored and priced as characters needs checking against a live
reply on each model. Review fixes in the same PR: a pause now holds a chunk
that arrives or follows while paused; a 409 re-reads the Voice settings and
retries once (a settings change in another tab otherwise read as "not
saved"); the chunk GET needs an `x-codex-speech` header against cross-site
navigation; only audio content types pass through; continuity ids are keyed
by chunk hash so they survive a new Play; the account page shows this month's
speech spend; Listen shows without the browser speech API when a service
voice is set up.

v4.3.0 Voice settings on the account (2026-12-06, `feat/tts-voice-settings`,
#1753). A new `users.voice_config` jsonb column (migration 0141, renumbered
after v4.2.0), beside `llm_config` rather than inside it, so the Assistant's switch
and its saves never touch it; it goes with the users row on account deletion
and no export reads it. One service per account: the provider id (null for
the device voice only), its endpoint (fixed by the preset for ElevenLabs, so
the OpenAI-compatible adapter can store a base URL there later), the key
encrypted with `crypto.ts`, the default voice (id and name; absent is the
device voice, whose choice stays on each device), model and format (absent is
the service default, and saving the default stores nothing so the page can
tell a choice from the default), price per 1,000 characters as typed, and a
spend cap. The cap is monthly: one figure per calendar month across all
listening (and later narration), enforced by #1754; it is kept apart from
Assistant spend. The form follows the Assistant
forms: the generic pieces (`savedForm`, `keyBox`, `changeConnection`,
`heldBy`, `onConnectionChange`, `statusOf`) moved out of
`AccountAssistant.svelte` unchanged into `#lib/saved-form.svelte`, and the
Voice form uses them. A change of service is its own action
(`switchVoiceProvider`) with the shown service and what the page counted as
cleared (key, voice, model and format, price; the cap stays). Test connection
saves the form first, then lists the voices, which fill the voice picker
until the next change of service. `resolveVoiceSettings` hands #1754 the
decrypted connection, voice, model, format, price and cap.

v4.3.0 text-to-speech, device voices (2026-12-06, `feat/tts-device-voice`,
#1750 #1751). The text prep reuses `markdownToPlainText` (the public renderer,
so the \center/\indent/\page plugins already strip their markers and images
already drop) after cutting `TODO:` lines with `findTodoLines`; mentions,
comments and selection marks are not in `body_md`, so there was nothing else
to strip. The chunk hash is SHA-256 over a stable JSON of the prepared text
and voice options, with a small pure implementation (`src/lib/sha256.ts`)
rather than `crypto.subtle`, which is missing on plain-http self-hosted
origins (the same reason `text-hash.ts` is pure); `cyrb53` was too short for a
cache key. The queue is a pure step function (state, event) -> (state,
effects) with a turn counter so a late end or `interrupted` error from a
cancelled utterance is ignored. Chunks were first packed greedily up to the
limit, but an edit early in a scene then shifted every later boundary and
changed every later hash, so each paragraph is now its own chunk (split only
when over the limit). The device backend speaks a paragraph as sentence pieces
of about 220 characters, since Chrome's online voices stop after about 15
seconds of one utterance without an end event; on Android, where pause() drops
the utterance, Pause cancels and Play restarts the paragraph. The player snapshots the paragraphs on each
start from idle; edits made while it reads are heard after Stop and Play.
Deferred on purpose: following along in the editor (the `boundary` event),
starting from the cursor, and the server backend.

v4.3.0 speech provider interface and ElevenLabs adapter (2026-12-06,
`feat/tts-provider`, #1752). Server only, under `src/lib/server/tts/`. The
interface follows the Assistant adapters: the connection (endpoint and key)
and the egress-guarded transport are arguments, so nothing reaches the network
around the guard and tests point the endpoint at a local fake server.
`synthesize` resolves once the reply has started, with the audio as a web
`ReadableStream`, the request id and the billed characters, read from the
`request-id` (or `x-request-id`) and `character-cost` reply headers (falling
back to the text length, flagged, when the count is missing). A connection
that drops partway errors the stream with an `interrupted` error rather than
ending it short, so a cut-off chunk can never be cached as whole; a stop the
caller asked for surfaces as its abort instead, so it is never retried as a
fault. Voices come from `/v2/voices`, paged, rather than `/v1/voices`, which
stops answering past 500 voices in a workspace. ElevenLabs answers an
exhausted quota with a 401, the same as a bad key, so the error code in the
body is read before the status. Continuity ids are not sent to Eleven v3,
which is not listed for request stitching. The ElevenLabs docs could not be
fetched from the build sandbox. The endpoints and fields come from the
official SDK package, but the SDK never names the success headers: the
`request-id` and `character-cost` names come from search results quoting the
docs and are unverified against a live reply, as are the per-model character
limits. Check them once a key is set up.

Settings layout milestone (2026-12-08, `staging/settings-layout`, milestone 27:
#2220, #2222-#2225, #2231, #2237 and review issues). The account sidebar's
"On this page" links now nest under the active item (`SettingsNavItem.svelte`),
collapsible, with the open or closed choice in localStorage and a pre-paint
attribute set in `app.html` so a closed list does not flash open; a sync from
storage on mount keeps the attribute and the runes state in step (a tab that
reopened the list left it hidden in another tab otherwise). The list is a
named group, not a second nav inside the sidebar. Sidebar groups are You,
Workspace (Appearance holds Display and Editor as sub-pages; sub-pages carry no
contents) and Administration with a Site admin link; the theme picker left the
signed-in user menu and stays on guest, reader and public bars. Help text sits
under its heading at full column width, and help for obvious controls was
dropped (rule added to design-system.md). The admin area became "Site admin"
with a "Site settings" section, and "instance" became "site" in user-facing
text; the URL `/admin/instance` stays for link stability.

The Activity page (#2225) is derived from the revisions table, no migration
(Mads chose it over an event table; an event log of other people's changes is
#2227). One row per item per local day, last revision of the day against the
previous saved day or the last revision before the 30-day window. An item's
first save on record shows "First saved, N words": counting from zero made a
typo fix in an imported scene read as thousands of words written. The query
runs per item through `revisions_timeline_idx`, with the baseline in a
materialized CTE so it is read once per item, not once per day. A zone Node
knows but Postgres does not falls back to UTC (error 22023 only).

The Usage page (#2224) lists one source per section with its own total and
paging. Embeddings use was already recorded (role `embeddings`, from
`embed()`) but was mixed into the Assistant list and priced from the
Assistant's price list; it is now apart and priced with the embeddings price.
Sources come from a loader map with a unit each, so narration (#2248, v4.3.0,
which waits for 4.2.2) adds a loader. Spend caps do not read the usage table.

A flaky notes e2e test (#2259) was a real bug: a title typed into a
server-rendered field before hydration updates the bound value but its input
event fired before the save handler existed, so nothing saved it. Editors now
schedule a save on mount when a bound field differs from what is stored
(#2261 for scene and entity fields). The prices e2e flake (#2237) was a test
racing the page's reload after a provider switch, which then cascaded through
a delete-all cleanup on retry.

Review and index staging, the review window's start-over choice and running
review warning (2026-12-08, `feat/review-start-over`, #2234, #2235). Both ride
on the estimate the window already asks for, so neither adds a request before
the confirm step. For #2234 the estimate runs `adoptCappedRun` with the scope
and settings keys the run would use and reports `carryOn: { read, total }`;
carrying on prices only the unread scenes (the estimate did not account for
them before, so its figure was high for a continuation). Toggling the box asks
for the estimate again with `startOver`. Carrying on also leaves out the
habit-survey units the stopped run finished; a part-way whole-book survey is
still priced in full. The choice is offered only when carrying on keeps
something (a scene read, or survey work), so a run capped during the
summaries does not show "0 of N scenes read"; the refreshed summaries live on
the scenes either way. The window drops a late estimate after Back, close or
reopen through one shared reset token. Starting over is a payload flag
(`startOver: true`, left out otherwise so existing callers carry on) and not
part of the singleton key, since a start-over and a carry-on of one scope are
the same review. Passing over the capped row was not enough on its own: a
start-over run that fails before its first save would leave the capped row
newest, and an older capped run sits behind an unfinished continuation, so
`dropCappedRuns` deletes every adoptable row over the scope, keeping the job's
own row for a retry. For #2235, pg-boss's singleton key already refused an
identical scope with a 409 (the window showed "could not be started"); the
warning now names it before starting and offers only Back. Overlap needs
pg-boss job data, so `findRunningAssistantJobs` now carries a review's
categories and pattern pass; `overlappingReviews` is pure. The general pass
counts as overlapping any copyedit, lore as overlapping a continuity check,
and a universe continuity check covers every story in its universe. The MCP
endpoint cannot start background reviews, so there was nothing to keep in
step there.

Review and index staging, lookups per review area (2026-12-08,
`feat/review-area-lookups`, #2219). The fixed `FOCUSED_PASS_BUDGET_PER_AREA`
of 64 became a per-account setting, `reviewAreaBudget` in `users.llm_config`
(16 to 100, default 64), normalised like the lookups per reply. It is written
only once the writer chooses a figure: the account form posts the box as
shown, so a save that posts the default while no figure is stored writes
nothing, and the default can still move. `focusedPassBudget` now takes it as
an argument from the run's resolved config. The gateway clamp is unchanged
(the larger of the request and the account limit, capped at 200, halved under
the minimal profile), so three areas at 100 ask for 300 and get 200. The
review cost estimate needed no change, since it never used the per-area
figure. The MCP endpoint runs no reviewer passes through the gateway budget,
so it has nothing to keep in step. At 100 a full review's first two passes
leave up to 300 notes for the third to carry (plus any older open notes), past
the 256 the 12,000-token unknown-window budget for carried notes was sized
for, so that budget now scales with the setting (`priorNotesBudget`): 12,000
tokens at the default, about 14,063 at 100.

Review and index staging, the Index button and status on the universe page
(2026-12-08, `feat/universe-index-button`, #2217). The universe's Details page
gets a Search index block for its owner while embeddings are ready (which
already needs the Assistant on): a `.pill` with the short state (Indexed,
Partly indexed, Out of date, Waiting for you, Not indexed, Index deleted, or
Indexing while a run goes), the account page's status sentence, and Index, Continue or Index
again. Nothing new on the server: the load calls `embeddingIndexStatus` with a
new optional `universeId` filter (and the settings the load already read, so
they are not read twice; only Details loads it), and the button goes through
`/api/assistant/embeddings-index`, so the estimate, the 50,000-token question
and the spend cap (enforced in the job) are the account page's. The account
page's flow moved into `SearchIndexFlow` (`#lib/search-index.svelte.ts`), its
status wording into `#lib/search-index.ts`, and the estimate question into
`SearchIndexAsk.svelte`, so both pages share them. The account page keeps its
own check that drops an estimate made under other saved settings, since only
that page can change them in place. A model-changed index reads Out of date
beside Index again. A started index with nothing done yet offers Index rather
than Continue, on both pages, and its sentence says so.
Delete index stays on the account page only. Universes have no Assistant mute
of their own (only stories do), so there is nothing extra to check there. No
Playwright test: none covers the universe page with embeddings set up, and
setting them up there is not cheap.

Review and index staging, review round 4 lows for the review passes and
related passages (2026-12-08, `fix/round4-review-lows`, #2205 #2206 #2207
#2208 #2209 #2210 #2214). The multi-pass resume stays as the owner chose. The
carried open notes (#2208) were first capped at a fixed 30 of each kind, but
that broke the resume: a full review that stopped after 192 notes showed the
next pass only 30 of them, so it staged the rest again. The cap is now by
size, and a review of the PR moved it off the world context budget, which is
6000 tokens on an unknown window and capped at 16000 on a large one, so it
still trimmed a 192-note pass there. The carried notes now have their own
budget, 15% of the model's whole window (`priorNotesBudget`). "No limit when
the window is unknown" was tried next and dropped, since the gateway has no
context guard without a window, so a third pass could send about 38k tokens of
notes to a small self-hosted model; an unknown window gets 12,000 tokens
instead. Past the budget every note goes in a shorter line first (each part
clipped shorter, the replacement kept so an insertion still reads), and only
then are the oldest dropped (`newestNotesWithin`). The 256 notes of a full
review's three passes are all listed, compact where needed, on an unknown
window or a large one; only small known windows drop notes. `openAssistantNotes`
now returns both kinds oldest first so "newest" means the same across them.
The scene-pass passage cache (#2207) keeps the database time just before each
lookup and looks again when a scene its passages came from was edited or
deleted since, rather than caching the query vector, which would have needed
a seam in `relatedPassages`. Scene passes and the estimate skip the lookup
when a quarter of the context budget cannot fit one passage (#2206). Titles
go through the same marker filter as passage text, and the patterns treat
zero-width characters as space (#2205). Dropping them from every line was
tried first and undone, since it changed Persian and Indic spelling and emoji
sequences. The index check and `relatedWhere` now
fail soft like the embeddings request (#2214); the retry wait in `embed()`
ends when the signal aborts and clears its timer, so the passage timeout
covers it. The cache check has a known narrow gap (a save that started before
the lookup and committed after it), noted rather than fixed: taking the stamp
from `now()` would not close it, and closing it would mean carrying each
chunk's `updated_at` through `pickRelated`. The stamp a
budget stop saves is now read before the pass, so no await sits between
counting a pass's notes and saving them (#2210). The general
review's 3 x L bound, the full-scan cost of `DISTINCT ON (scene_id)`, and the
help text on when an edit resets a scene's passes are documented. The review
tests note that the SQL exclusion before the candidate limit is covered in
`entity-enrich-related.test.ts`.

Automatic indexing, review round 4 lows (2026-12-08, `fix/round4-index-lows`,
#2211, #2212, #2213). Universes the total rule held back read "Not indexed",
the same as one the next sweep would start. `embeddingAutoIndexHeld` now holds
the sorted held ids instead of a hash (still no migration; an old hash string
is cleared at the next sweep), and `embeddingIndexStatus` returns `held`, so
the page says "Waiting for you: select Index". The key is also cleared for a
writer with no candidates left, so emptied universes stop reading as waiting.
A held
universe that grows past `EMBED_CONFIRM_TOKENS` still stays held until the set
changes: telling over from under needs the count the held set exists to skip,
and both cases wait for the writer's Index anyway, so it is documented rather
than fixed. `autoIndexHeldBack` used to read a missing index row (Delete index
after the worker's first check) as the writer taking over, and ran the job
until the route's cancel caught up; no row now stops it with a reason, after
one more read just before stopping in case the writer's Index put the row back
and joined the active job (a narrower window remains, noted in assistant.md). The
"With Index universes automatically on" subtitle shows only while embeddings
are ready. The inline `queueAutoIndex` after an import (up to two seconds on a
busy users row) is kept and noted, since the sweep is the backstop. The help
says indexes deleted before the setting existed are not remembered. The sweep
test for one failing universe now makes the estimate throw, which
`startAutoIndex` does not catch, so the sweep's own catch is what is tested.

Review and index staging, review round 3 (2026-12-08, `fix/round3-review`,
part of #2187). The owner kept the multi-pass resume and had it patched; a
single-pass redesign (closed PR #2203) was turned down, and only its smaller
pieces were borrowed. An edit after a budget stop still starts the count over,
but the fresh pass was no longer shown the notes the writer had rejected or
resolved from the stopped passes, so it could raise them again. The start of
the stop sequence is now kept on its own (`stopSequenceStart`, jsonb, no
migration), survives the reset, and the fresh pass gets the full budget with
the turned-down notes since that start (`turnedDownSince`); it is dropped once
a pass finishes without a stop, and rows saved before it fall back to the
reviewed-at stamp. A pass that failed after a stop used to clear the count, so
the continuation that retried the failed scene got a fresh 192-call pass and
two more; a failed scene now keeps its count and sequence start, and
`carryForward` keeps its reviewed-at stamp so the count still resets on an
edit. The turned-down list is capped at the newest 40 of each kind
(`TURNED_DOWN_CAP`). The cross-scene confirm rounds now count notes staged
before any error: the whole round loop, passage lookups included, records its
running count against the error (`keepNotesStagedBefore`), and the pattern fix
rounds count them on every error, saving before a cancel rethrows. The prompt
says "tool calls" rather than "lookups", and leaves out the "already strong"
invitation after a stop or when turned-down notes are listed. A pass the spend
cap interrupts, or one that fails, is still not counted toward the bound; the
design doc now says so, since each needs the writer to run the review again.

Automatic indexing gets its own setting (2026-12-08, `feat/auto-index-setting`,
part of #2185, the recommended redesign, awaiting the owner's answer). Three
review rounds kept finding medium defects in the upgrade handling, nearly all
from guessing what writers who set up embeddings before automatic indexing
wanted: the `embeddingAutoIndexSince` marker and the settle step
(`settleAutoIndexStart`, `auto-index-start.ts`) that put every unindexed
universe of a writer with index rows on the deleted list. Both are gone. In
their place is an explicit "Index universes automatically" check box on the
Embeddings form (`embeddings.autoIndex` in `users.llm_config`, no migration):
stored as on at the first save of embeddings settings, absent and so off for
settings saved before, and turning it on is the consent. Delete index still
records an opt-out per universe (`embeddingIndexDeleted`), since that is an
explicit choice; only the parts that existed for settling went. Two round 3
mediums are fixed under the new design. The writer's Index or Continue could
join a queued automatic job (same singleton key) that then failed as "grew too
large": the job now carries the `created_at` its claim wrote
(`autoClaimedAt`), Index moves `created_at`, and the worker
(`autoIndexHeldBack`) skips its checks once the row has moved. Cancelling the
queued job before queueing was the other option; it needs a query of
`pgboss.job` and still races a job that has just gone active. The sweep also
re-counted every scene body each five minutes for a writer whose small
universes together stayed over the total and who never acted; it now records a
fingerprint of the held set (`embeddingAutoIndexHeld`, written with `skip
locked`) and skips the count while the candidates are that set. The cost is
that text shrinking inside the set does not start anything until the set
changes. The worker also hands back a queued automatic job when the writer
turned the setting off before it ran. The account page subtitle and help now
state the total rule as applying to what is waiting at one time. After review,
the fingerprint is dropped once nothing is held back, so an old set cannot hold
back a later one, and queueing the writer's own index cancels a waiting
automatic job for that universe, which could otherwise carry an older price and
stop on it.

Related passages, low-severity fixes (2026-12-08, `fix/related-passages-lows`,
#2198, #2199, #2200). A bracketed marker anywhere in a passage line (the
opening or `[End of passage]`, however spaced), and the block's end line after
any quote, emphasis or zero-width prefix, now go in parentheses, and titles are collapsed to one line with double quotes turned
single, so a passage cannot close its own wrapper. This happens inside
`relatedPassageText`, which is also what `pickRelated` costs each passage
with, so the budget still matches what is sent. In `relatedPassages` only the
caller's own stop signal counts as an expected abort; an `AbortError` from
anywhere else is logged and calls `onFailure`, so a review run stops asking a
server that drops requests. A Suggest details test now fails if the SQL
exclusion before the 40-candidate limit is removed (the review path takes one
passage per scene, so it cannot show this), the resume test passes the real
`stoppedSince` option, and the review help says the searches are not in the
estimate.

Review and index staging, review round 2 (2026-12-08, `fix/round2-review`).
A pass after a budget stop was cut to one area's budget and told to carry on
even when the writer had rejected or resolved every note the stopped pass
left (deciding a note does not touch `updated_at`), so it could re-suggest
what had just been turned down. The carry-on wording now needs an open note
staged since the first pass of the sequence (older open notes do not count),
while the budget stays cut whenever the scene has a stopped pass, so the bound
holds. The pass is also shown the notes those passes staged that the writer
rejected or resolved (`turnedDownAssistantNotes`: rejected suggestions, and
resolved threads the Assistant opened, by their first comment). That first
pass's reviewed-at stamp is now kept for the whole sequence, so an edit made
while a later pass ran still starts the count over. Notes a scene pass staged
before any error the agent loop throws now count, not only before the spend
cap: `runAgent` keeps the running count against the error in a WeakMap
(`notesStagedBefore`, read once), replacing the `notes` field on
`SpendCapError`. The confirm and pattern fix rounds still count them only at
the cap, since any other error there fails the whole pass.

Review and index staging, review round 1 (2026-12-07, `fix/round1-review`).
The resumed passes from #2187 asked for the full scaled budget each time, so
a full-review scene could take 3 x 192 = 576 tool calls. A later pass on a
budget-stopped scene now asks for one area's 64 (`focusedPassBudget(...,
resumed)`). The gateway takes the larger of what a pass asks for and the
account limit L, so the worst case is max(192, L) + 2 x max(64, L), halved
under the minimal profile. The bound is per edit: a scene edited since its
stopped pass, including by accepting one of its suggestions, starts over. The
resumed prompt no longer says every open note came from the stopped pass
(earlier runs and the pattern pass add to it) and keeps the "leave no notes"
line. A retry of the same job now drops the count of a scene edited since
its stopped pass, as a continuation already did (`currentBudgetStops`). A
pattern fix round the cap stopped part-way leaves its scene unmarked, and the
continuation that asks again is now shown the edits already staged for that
pattern in that scene, and the ones the writer rejected
(`earlierPatternEdits`), so it neither stages them twice nor suggests a
turned-down edit again. The account help says focused reviews get room of their own.

Related passages in review passes (2026-12-07, `feat/review-related-passages`,
#2186). Of the issue's two options, the request-building one was taken: embed a
query and add the closest passages to the request. Offering `search_passages`
to the review rounds would leave it to the model whether to look, cost a round
trip per search inside the tool budget the passes already run out of, and do
nothing on endpoints without tools; the confirm rounds deliberately offer only
the two note tools. The query for a scene pass is the scene itself (title,
summary, opening), so the passages are what reads most like it elsewhere: the
same event told earlier, the same character described before. The query for a
confirm round is the suspected contradiction, which names exactly what to look
for. `relatedPassages` from Suggest details is reused as it is, with a
`feature` field only for its failure log. To keep spend bounded, a story run
caches each scene's passages across the up-to-three budget passes, and the
survey stage sends none. The cross-scene pass of a full review is the same
two-stage run, so its confirm rounds get passages too. The pattern pass was
left alone: it reads whole chapters or the whole book for habits of style, and
passages tuned to one scene would not help it. Review round 1: a story in the
owner's standalone universe searches only itself, since that universe gathers
unrelated one-off stories; spelling-only and prose-only passes send no passages
(they are told to stay inside their categories, and the block would be re-sent
on every tool round); the scene pass budget is a quarter of the context budget
and the confirm round's is what the scene bodies leave; each passage sits
between markers with a closing line restating the task; a stopped run no longer
logs a warning from the passage search. Review round 2 (`fix/round2-related`):
the embed had only the run's signal, so a stalled embeddings server could hold
each scene for the egress idle timeout; it now has `PASSAGE_EMBED_TIMEOUT_MS`,
and the first failure or timeout turns the lookups off for the rest of the run
(`RelatedRun.off`). `nearestChunks` dropped the excluded scenes only after its
limit of 40, so a long scene could fill every slot; the exclusion moved into
SQL, and a review takes one passage per scene and only current chunks. A stop
during the lookup was swallowed and the request still sent, so the pass now
checks the signal after it. The confirm round's leftover budget subtracts the
block framing and skips the embed when not even one passage fits, and the
estimate counts the passages.

Review note count at the spend cap (2026-12-07, `fix/review-spend-cap-count`,
#2190). A pass that the spend cap stopped part-way had its staged notes left
on the scene but out of the run's count. `SpendCapError` now carries `notes`,
set by the gateway's agent loop when a round is held at the cap. The scene
loop and the consistency confirm rounds in `scene-review.ts` and the pattern
pass's fix rounds add it to their counts.

Automatic first index (2026-12-07, `feat/auto-index-universe`, #2185). A
universe's first search index now starts on its own once the writer has
embeddings ready; there is no setting of its own (the decision on the issue's
open question). The decision lives in one function, `startAutoIndex`, asked by
the five-minute `reconcile-embeddings` sweep for every candidate
(`universesToAutoIndex`) and by `runImport` for the universe it just filled.
The sweep alone covers every case (first scene text, embeddings set up later,
an import); hooks in every scene write path were considered and dropped as more
places to keep right for a few minutes saved, and the import call stays only
because "import, then ask the Assistant" is the case the issue opened with.
The `embedding_indexes` row is the once-only marker: the row goes in before the
job is queued (and is taken out again if the queue refuses), so a stopped,
capped, cancelled or too-large index stays with the writer instead of being
started again every five minutes. Too large is the existing hand-back: a row
with no `completed_at` and no job, read as "Not finished" with Continue, which
asks with the estimate. The job is marked `auto` so the worker checks its size
again before running, since the manual path's estimate is something the writer
saw and the automatic one is not. Remembering a deleted index needed state that
did not exist; rather than a migration (staging/v4.3.0 holds 0141 to 0145), it
is a jsonb array of universe ids under `users.llm_config.embeddingIndexDeleted`,
which the Assistant and embeddings saves leave alone (both merge into the
column, and embeddings replace only their own key). Delete index writes the
mark before dropping the row, and the automatic start holds the users row `FOR
SHARE` while it checks the mark and adds the row, so the two cannot cross. A
model or server change does not start anything new: those universes keep their
"Indexed with another embeddings model or server" state and wait for the
writer, since a full re-embed is a cost they should see first.
Review round 1: CI ran out of Postgres connections, because `runImport` called
the automatic start through the app's own pool (a second pool per test file
that imports); it now passes its own connection, and the new test caps its
pg-boss pools. Writers who used Delete index on v4.1 or v4.2 had nothing
recorded, so their universes would have been indexed again on their own and
charged; the first sweep that meets a ready writer without
`embeddingAutoIndexSince` puts every universe of theirs with no index row on the
deleted list when they have any index row (they indexed by hand, so a missing
one may be a deletion), then sets the marker. This is one function,
`settleAutoIndexStart`, so it is easy to change if the rule should be different.
Also: each universe in the sweep is tried on its own; the cleanup after a
refused queue matches the claim's `created_at`, which Index now moves, so it
cannot take away a row the writer turned on; an `auto` job that grew too large
settles as failed with a reason pointing at Continue; a deleted index reads
"Index deleted" on the account page; and the deleted list drops universes that
no longer exist.
Review round 1 fixes (`fix/round1-index`): settling ran only from the sweep, so a new
writer who pressed Index before the first sweep had their other universes put
on the deleted list. `settleAutoIndexStart` moved to `auto-index-start.ts` and
now also runs inside Index's transaction before its row goes in. Settling on
the embeddings save that makes a writer ready was tried and dropped: Index, the
sweep and the import already settle before any index row can appear. Listing only universes created
before the marker was considered and dropped: settling happens once and sets
the marker to that moment, so it would change nothing. A settle that fails in
the sweep (it waits at most two seconds on the users row) now skips that
writer instead of stopping the sweep for everyone, and the sweep reads only the `enabled` and `embeddings` keys of each writer's
`llm_config`. The worker checks an `auto` job's `expect` before its size, so a
model change is not reported as "grew too large". Delete index cancels the
universe's jobs again after the rows go. A universe with nothing left to read
(passages kept from a story moved in) is now claimed and queued like any
other, rather than skipped without a row and met again every sweep. A separate
`waiting` state for a large universe was tried and dropped: guessed from the
numbers, it also caught stopped runs and handed-back upkeep. An unfinished
universe with nothing indexed now reads "Nothing indexed yet. Select Continue
to start.", and row text names no button while
embeddings are not ready.
Review round 2 fixes (`fix/round2-index`): Delete index now settles the writer
first, since a writer from before who deleted every index before being met
would otherwise settle with no rows and have every other universe indexed on
its own. The deleted state is worded neutrally ("Not indexed. It will not be
indexed on its own."), because settling also lists universes the writer never
deleted. The claim gives up after two seconds on a held users row, like the
settle. Asked of Mads: the 50,000-token question now also applies to the total.
When a writer's smaller candidates together would send more than
`EMBED_CONFIRM_TOKENS`, none of them start on their own (no row, no job) and each reads "Not indexed" until the
writer indexes enough of them; the rule is one function,
`autoIndexWithinTotal`, so it is easy to change. A single large universe
still gets the waiting row and is left out of the total, so one large book
the writer chose not to index cannot hold up the small ones (an earlier draft
that counted it kept every other universe from starting). The candidates are
found first, cheaply, and only theirs are counted, per writer model and server;
the round-robin and limit are applied in code. The story filter the index uses
(not trashed, universe not trashed, not muted) is one fragment,
`READABLE_STORY`.

Review tool budget (2026-12-07, `fix/review-tool-budget`, #2187). A focused
or full scene pass now asks for 64 tool calls per area it checks
(`focusedPassBudget`), so a full review gets 192, under the gateway's 200;
the minimal tool profile still halves it. A pass that stops on the tool
budget with notes staged no longer counts as done: the run reviews the scene
again straight away, and since a pass already reads the scene's open
Assistant notes as prior notes (`openAssistantNotes`), the staged ones are
not repeated; the later pass is also told the last one ran out of lookups
and to carry on with what it had not covered (`resumed` on
`buildReviewMessage`). The count of stopped passes per unfinished scene lives
in the run state (`budgetStops`, jsonb, no migration) and is carried forward
by `adoptCappedRun`, so a job retry or a continuation of a capped run picks
the scene up under the same bound; a continuation drops the count of a scene
edited since its stopped pass. Notes staged by a later pass that then hits
the spend cap part-way are left out of the reported count, as they already
were for a first pass: the gateway keeps the running count inside the agent
loop and a SpendCapError does not carry it, so fixing it would need a new
gateway hook. The bound is three passes in all
(`MAX_BUDGET_PASSES`); a pass that stopped without staging anything is not
repeated, since another would likely loop the same way. Either case is then
reported as stopped early as before. Retrying in the same run was chosen over
leaving the scene for a later continuation alone: a run that finished
cleanly is not resumable by design (a fresh review reviews every scene), so a
budget-stopped scene in it would never have been picked up. A per-scene
"carry on" for a single inline review was not built.

v4.2.x staging review, round 2 (2026-12-07, `fix/v4-2-x-round2`, #2176 to
#2179). The back-channel logout cutoff drops the 30-second tolerance round 1
added: it now ends sessions made up to the end of the second `iat` names, so
a provider that ends the old session when someone signs in again, and sends
the logout a few seconds later, no longer ends the new Codex session. The
cost is clock agreement in both directions, which SELF-HOSTING.md now says.
A set OIDC switch that is not an on or off word is logged once
(`oidc.config_switch_unrecognised`, with the variable, value and accepted
words); `envSwitch` stays pure and a small `switchFromEnv` does the logging.
jose checks an RSA key's length and an EC key's curve only while verifying,
throwing a TypeError that was read as `bad_signature`; a TypeError for a
public-key algorithm is now `unusable_key`, also when every kid-less key
tried fails that way. Unlike round 1's `unusable_key` from reading the key,
this one keeps the one throttled re-read of the list (`keyMayBeStale`), so a
key fixed under the same kid is picked up at once rather than after jose's
cache runs out. The logout cutoff compares with `lt` against the start of the
next second, since Postgres keeps microseconds. Smaller items: back-channel refusals log at `warn` once a
minute per kind and `info` after that, since anyone can post there; the
link-by-email notice says to set or change the password before
disconnecting (an account with no password cannot drop its last provider);
the restore drill and move steps say a restore can leave Admin > Backups
empty and backups off; the move's last dump runs in either service; two
wall-clock waits in parallel test files got longer limits rather than
moving to the serial project; new tests cover a database failure in the
logout route (thrown, token not remembered, a resend acts) and a password
reset link surviving a link by email.

v4.2.x staging review, round 1 (2026-12-07, `fix/v4-2-x-round1`, #2164,
#2169 to #2174). A back-channel logout now ends only the sessions made up to
the token's `iat` plus the 30-second clock tolerance (`revokeAllSessions`
takes a `createdBy`), so a token delivered late (a provider retrying, or
ending the old session when the person signs in again with `prompt=login`)
leaves the newer sign-in alone. The logout body is read with a running count
and refused past 64 KiB, so a chunked body with no Content-Length is no
longer read up to `BODY_SIZE_LIMIT`. Telling a failed key list read from a
key that cannot be used no longer compares a per-set fetch counter, which a
concurrent request's fetch could move: the key list `customFetch` now checks
the answer the way jose would (status 200, JSON, a key set) and throws a
`KeyListError` for any failure, and jose hands that same error to every call
waiting on the read, so the error alone says which it was. A key that cannot
be used (private, malformed, an unsupported curve) gets its own reason,
`unusable_key`, with a hint about key types, instead of `jwks_unavailable`
and "make the key list reachable"; it does not trigger the one-off re-read,
which is kept for `bad_signature`. Discovery also warns (`no_key_list`) when
the provider lists a public-key algorithm and its `jwks_uri` is missing or
plain http away from this machine. `OIDC_LINK_BY_EMAIL` and
`OIDC_VERIFY_ID_TOKEN_SIGNATURE` now share one parser, `envSwitch` (true, yes,
on, 1 and false, no, off, 0, any case; anything else is null), each falling
back to its safe default, so `OIDC_LINK_BY_EMAIL=1` or `TRUE` now turns
linking on where #2145 took only the exact `true`. Docs: the restore drill
runs the secret key prompt in a subshell, since Compose prefers a shell
variable over `.env` and a later `up -d` gave the app the old bucket's key;
SELF-HOSTING.md gains "Updating to 4.2.x" for the signature check (on by
default, refusing a public client with HS256 and Keycloak's realm-key HS256);
the move steps start the app alone first to fix Admin > Backups. Not done:
restart-free switching (the issue suggested saying no restart is needed, but
the switches are environment variables, which a container only picks up when
it is recreated).

v4.2.x back-channel logout (2026-12-07, `feat/oidc-backchannel-logout`,
#2142, #2163). The provider posts a logout token to
`/login/oidc/backchannel-logout` (OpenID Connect Back-Channel Logout 1.0).
The patch line takes no migrations, so there is no session-to-`sid` link:
the token is matched on (issuer, `sub`) in `user_identities` and every live
session of that account is revoked. Revoking outside apps and personal tokens
too (`endOtherAccess`) was considered and left out: a provider logout ends a
browser sign-in, and those credentials were never tied to it, so the logout
does what a sign-out does. A `sid`-only token gets 400, not a silent 200,
since the spec's 200 means the logout was done; registering
`backchannel_logout_session_required` makes no difference, as the `sid` is
ignored whenever a `sub` is present. The token's `typ` may be `logout+jwt`,
`JWT` or absent (section 2.6 does not require explicit typing, and an ID
token is kept out by the events and `nonce` checks); an explicit other type
is refused. `exp` is optional in older providers, so `iat` must be at most
five minutes old, and a `jti` already acted on within that window gets 200
with nothing done (a 400 at first, but a provider that lost the first 200 and
resent would then mark a done logout failed), from an in-memory map capped at
10,000 entries, remembered for the age plus twice the clock tolerance and a
minute (per process; a repeat on another
replica only signs the same account out again). A `jti` is remembered only
after the logout is done, so a provider can resend after a failure. No rate
limit: one would risk dropping real logouts, and the key list refetch is
bounded instead. That is #2163, from the #2160 review: jose keeps no failure
time and stops using its keys after ten minutes even when a refetch fails, so
while the key list was down every post would have made the app fetch it.
`keySet` now records the last failure and does not fetch again for 30
seconds, and while the list is down it verifies with the keys of the last
fetch that worked, for up to an hour after that fetch. Whether a call fetched
is read from jose itself: a counting `customFetch` for an attempt, and
`coolingDown` turning on for a fetch that worked, so a key that cannot be
imported from a fresh cache, or a cache hit, neither marks a failure nor
moves the hour. With several audiences the token must carry `azp` naming the
client, as an ID token must. The same review's other point:
the `alg_not_allowed` hint now says to set `OIDC_CLIENT_SECRET` only when it
is unset. RP-initiated logout (signing out of Codex also ending the provider
session) stays out of scope.

Provider sign-in linked to an existing account by verified email (2026-12-07,
`feat/oidc-link-by-email`, #2145, follow-up to #2043). Opt-in
`OIDC_LINK_BY_EMAIL=true` (only that exact value turns it on). The callback
tries it after `signInWithIdentity` finds no identity and before `provision`,
so linking ignores the signup mode (it makes no account).
`linkByVerifiedEmail` normalises the claim with `providerEmail` (trim,
lowercase, as sign-up stores it), needs `emailVerified === true` (already a
strict boolean from `finishOidcFlow`, including the userinfo fallback for the
same `sub`), refuses accounts that fail `gateAccount` before writing anything,
then asks `emailLinkExclusion` (admin role, confirmed TOTP), and reuses
`linkIdentity`, which already refuses a second identity at the same issuer and
settles races with the unique indexes. Anything skipped falls through to the
old path, so an excluded account sees the same "sign in another way, then
connect" message. The owner is emailed (`providerConnectedEmail`) only when
`effectiveSmtp` finds mail set up; a failed queue is logged and the sign-in
goes on. There is no security event table, so the record is the `oidc.linked`
log line with `"via":"email"`, plus `oidc.email_link_skipped` when an account
matched but was left alone. Deferred: excluding moderators too, and an admin
panel toggle (the provider is environment only). Passkeys do not count as
two-factor for the exclusion. Review hardening in the same PR: an admin's
approval or "confirm email" marks an address verified without proof, so an
account someone registered under another person's address could be handed that
person's provider identity. A link by email runs with the users row locked
and, in the same transaction, calls `endOtherAccess(tx, userId, null)`
(sessions, app grants, personal tokens, sign-in links), revokes `email_change`
tokens and clears `pending_email`. That does not take such an account back:
its password and passkeys keep working, and wiping them was rejected because
rightful members would lose them. The real control is the SELF-HOSTING.md
warning to approve or confirm only addresses known to be the person's (no
column was added, since 4.2.x takes no migrations). A claim with any non-ASCII
character is never matched (reason `non_ascii`), since lowercasing turns
U+212A into k. A callback that loses the race to a concurrent one for the same
identity looks the identity up again rather than falling through to sign-up.

v4.2.x ID token signatures checked (2026-12-07,
`feat/oidc-id-token-signatures`, #2136, follow-up to #2043). openid-client's
own check (`enableNonRepudiationChecks`) was backed out in #2095 because it
refuses tokens signed with the client secret (HS256) and fails outright on
trouble fetching the keys, so `finishOidcFlow` now calls `verifyProviderJwt`
(oidc.ts), built on `jose` (now a direct dependency, the same 6.3.0
openid-client pulls in). Public-key algorithms are checked against a
`createRemoteJWKSet` for the discovered `jwks_uri`, one per discovered
configuration in a WeakMap (jose caches ten minutes and refetches on an
unknown `kid`, at most every thirty seconds; five-second timeout, the same as
discovery). A plain-http `jwks_uri` is taken only when the issuer is itself
plain http on a loopback address. HS256/384/512 use the client secret, which
`discover` now also passes as client metadata so the configuration carries it
(the token endpoint still gets it by Basic auth). Only algorithms in
`id_token_signing_alg_values_supported` (RS256 when absent) are taken, never
`none`, and the logged alg is cut to 32 characters. Edge cases a real key
list throws up: a token with no `kid` against several fitting keys tries each,
skipping a key that fails for any reason other than a claim (jose checks
claims only after the signature holds), so a too-short RSA key before the
right one does not refuse the token; a token naming a `kid` the list does not
have is tried against the list's keys that carry no `kid`; and a signature
failure re-reads the list once when jose is not cooling down, for a provider
that replaced its one kid-less key or reused a `kid`. Refusals throw
`ProviderJwtError` with a `reason` (`bad_signature`, `jwks_unavailable`,
`alg_not_allowed`, `invalid_claims`), which `oidcErrorFields` logs as `code`,
with a `hint` naming the fix (set `OIDC_CLIENT_SECRET`, give the provider a
signing key, or the switch), on the existing `login.failed` and
`oidc.link_failed` lines; the person sees the usual "failed" text.

Review (MEDIUM) found the check would lock out two setups that worked before,
whose provider-made accounts have no password: a public client (no
`OIDC_CLIENT_SECRET`) whose provider signs with HS256, and Keycloak with HS256
ID tokens, which it signs with a realm HMAC key rather than the client secret
(answers on the Keycloak forum and mailing list say so). So
`OIDC_VERIFY_ID_TOKEN_SIGNATURE=false` turns the check off; it is on by
default and lives in `idTokenSignatureCheckOn` and its one caller, so it is
easy to drop. Discovery warns once (`oidc.id_token_uncheckable`) when the
provider lists only HS algorithms and no secret is set. The fake provider now
takes a key list (several keys, optional `kid`, RSA, P-256 and Ed25519) and
HS384/HS512, and the round trips cover each case above, including rotation
(the clock is moved past jose's thirty-second cooldown). openid-client already
checks the algorithm against the provider's list for ID tokens, so the list
check in the verifier matters mostly for the logout tokens #2142 will pass
through it. Serving the last good keys while the key list is down came with
#2163 (see the back-channel logout note above). jose refuses RSA keys under 2048
bits, so a provider with only such a key fails sign-in with `bad_signature`.

Restore from the environment's bucket (v4.2.x, `fix/restore-source-bucket`,
#2064). `scripts/restore-backup.ts` reads the same config as the backup job,
so panel settings win over `BACKUP_S3_*`; on a new server whose panel already
names its own bucket, there was no way to restore the old server's dumps
short of clearing the panel. A `--from-env` flag now skips the database and
reads only the environment, and the script always prints the bucket, endpoint
and prefix before listing. Argument parsing, the config choice and that line
live in `backups.ts` (`parseRestoreArgs`, `restoreBackupConfig`,
`describeBackupSource`) so they have tests; the script itself stays thin.
Review found (#2161) that `compose.yaml` gave `BACKUP_KEEP_*` to the worker
only, so `run-backup.ts` in the app container pruned with the 48-hour and
30-day defaults; the app now gets them too.

Timing tests run on their own (2026-12-07, `fix/parallel-test-timing`, #2158).
After #2149, tests that assert wall-clock time (mcp-endpoint, markers,
marker-remap, oidc-link, the import tests) and the pg_dump round trip in backups failed
under the load of four files at once. A second Vitest project, `serial`, runs
those files one at a time once the parallel group is done (`sequence.groupOrder`),
which adds about a minute. A new test that asserts a time limit goes in
`serialFiles` in vite.config.ts. The backup test also empties what earlier
files left in its worker's database, since it dumps and restores all of it.

CI test job sped up (2026-12-07, `ci/faster-quality-job`, #2148). The
"Lint, check, unit, build" job had grown to 15-19 minutes, 15 of them in
Vitest running one file at a time because every integration file shared one
test database. Each Vitest worker now gets its own database (the worker id is
appended to the name in `tests/integration/test-db.ts`), so files run in
parallel; creating them at once can hit Postgres refusing to copy a template
that another creation is copying, so that refusal is retried. Two test
queries that counted or cancelled backends by application name alone now also
match on the current database, so a parallel file cannot see another's. The
job is split into "Lint, check, build" and "Unit and integration tests", the
CI database runs without fsync, and Vitest's file durations are cached so the
slowest files start first. In lock-order, most of the time was spent seeding
each scenario, and most of that went on four mention rebuilds that each
reloaded the same universe context; they now share one. No test was removed:
the slow files cover lock ordering, writer text and MCP behaviour. Watch for:
a few mcp-endpoint tests assert wall-clock time (under 400 or 1000 ms), and
one went over with six workers locally; the default worker count passed every
run.

v4.2.0 sign-in racing a passkey removal or provider disconnect (2026-12-06,
`fix/oidc-signin-race`, #2109, part of #2043). A provider or passkey sign-in
that found its identity or credential before a removal committed could still
make its session just after the removal signed out every other one. Both now
make the session through `createSessionIfMethodRemains` (sign-in.ts): one
transaction that locks the users row (`lockedMethodRemains` in
sign-in-methods.ts, the same row and order as `lockSignInMethods`, so no new
deadlock), checks the identity (issuer, subject, user) or passkey (credential
id, user) is still there, and only then inserts the session. Refused, the
provider callback answers with the usual "failed" text and the passkey route
with "That passkey was not recognised.", logged as `login.failed` reason
`identity_removed` and `login.passkey_failed` reason `passkey_removed`. The
check takes the row FOR NO KEY UPDATE, which still waits behind the
removal's FOR UPDATE but not behind inserts that reference the users row. `continueSignIn` takes the identity as an optional
fifth argument for the provider path only (an overload, so password and link
callers are unchanged), and `createSession` now accepts a transaction.
Password, link and the two-factor step are unchanged: neither removal touches
them, and provider and passkey sign-in never defer to the two-factor step,
so no session can come from a removed method later. The test
(sign-in-removal-race.test.ts) holds only the users row lock on its own
connection, waits until the real callback or passkey route has found its
method and is blocked behind that lock (polled from a second connection,
since `pg_stat_activity` inside a transaction keeps its first snapshot), then
deletes the identity or passkey, commits, and checks no session exists; it builds a real P-256 passkey assertion. Both
cases failed before the change.

v4.2.0 OIDC staging review low findings (2026-12-06, `fix/oidc-lows`, #2082
#2083, part of #2043). openid-client 6 checks an ID token's signature only
with `enableNonRepudiationChecks`, which the earlier notes and comments
assumed it always did. Turning it on was tried and backed out in review: it
refuses ID tokens signed with the client secret (HS256, as Authentik without
a signing key and some Keycloak setups send) and fails outright on trouble
fetching the keys, a missing `kid` among several keys or a small RSA key, so
such a provider would stop signing anyone in, provider-only accounts
included. The ID token comes straight from the token endpoint over TLS, which
OpenID Connect Core 3.1.3.7 lets the code flow rely on instead, so the
signature stays unchecked and the comments now say so; the fake provider can
sign with HS256 and the client secret, and a test shows such a provider signs
in. Disconnecting a provider and removing a
passkey now end, in the removal's transaction, what a password change ends:
every other session, sign-in links, outside apps and personal tokens. That
moved into `endOtherAccess` (account.ts), which `setAccountPassword` and
`resetPassword` use too; disconnecting also deletes this browser's reauth
grant, so connecting again always asks for the password and the help articles
can say so in one sentence. A missing `auth_time` (required by OIDC when
`max_age` is sent) is told apart from a stale one: reason and code
`no_auth_time`, with text that sends the person to whoever runs the instance.
A failed provider confirmation now leaves its code in a one-time
`reauth_result` cookie (path `/account`) instead of `?reauth_error=`, so it
does not come back on a reload, and the success redirect lost its `?reauth=ok`,
which nothing read. ReauthField sends `reauthGrant=1` while it hides the
password for a grant, so a grant that ran out before the form was sent gets
"Your confirmation ran out" instead of a wrong-password answer; that and an
empty password spend no throttle slot. With a grant, Delete my account and
Turn off two-factor show a required "I understand" tick in place of the
password (the confirm dialog needs JavaScript), and `reconfirm` refuses a
grant-confirmed request without it. A password typed into a form that showed
the field (not in grant mode) is checked through the throttle even while a
grant is live, so a wrong one is refused and the tick cannot be skipped by
typing anything; the right one needs no tick. Provider emails are trimmed and
lowercased by `providerEmail`, and a blank ID token email falls back to
userinfo. A provider or passkey sign-in that had already found the identity
or credential when it was removed could still finish and create a session
just after `endOtherAccess` ran; that was closed later the same day (#2109,
see the note above). The stranded-account text is one constant in `#lib/reauth`.
The two optional items went in too (#2094): the admin user list shows a "No
password" pill (`hasPassword` from `listAllUsers`, the same test as
`isPasswordSet`), and the userinfo request gives up after two seconds.
openid-client takes a fetch per configuration, not per call, so
`userinfoTimeoutFetch` is set on the configuration after discovery and adds
`AbortSignal.timeout` only for a URL equal to the userinfo endpoint, combined
with the request's own signal; every other request keeps the five-second
configuration timeout.

v4.2.0 OIDC staging review round 1 fixes (2026-12-06, `fix/oidc-round1`,
#2074 #2075 #2076 #2077, part of #2043). The main one (#2075): a passkey
counted as a way in when disconnecting the provider, but the account actions
confirm only with a password or a fresh provider sign-in, so an account with
no password that disconnected its provider (or whose `OIDC_ISSUER` the admin
changed) kept every protected form disabled. `sign-in-methods.ts` now reads
identities with a `usable` flag (issuer is the configured one; it took
`isConfiguredIssuer` from oidc.ts to avoid a cycle, and callers pass the
settings in), `anotherMethodRemains` counts only usable identities, and
`identityRemoval` refuses the last usable identity of an account with no
password ("Set a password first") whatever passkeys it has. The row lock
stays. Security shows per identity whether it can go, and `ReauthPanel` shows
a notice pointing to "Forgot your password?" when an account has neither a
password nor a usable provider, instead of silently disabled forms; the
Connect button is disabled then too. Delete my account and Turn off two-factor
take the shared `confirmSubmit` danger dialog (plain forms, so they still post
without JavaScript); Sign out all other sessions was left as it is (#2076).
Connecting now sends `max_age=0` and the callback refuses a sign-in whose
`auth_time` is outside the round trip (new link code `stale`), and the linked
message names the provider email. `oidcSettings` is null with a logged
`oidc.config_invalid` (`app_secret`) when `APP_SECRET` is unset, since the
challenge cookie is sealed with it. With no `email` in the ID token the
callback asks userinfo (`fetchUserInfo` with the ID token's `sub`, checked
again by hand); a failed call is logged and read as no email rather than
failing the sign-in, which an existing account does not need. One helper,
`providerEmail` (address check, 254 character cap), cleans the email when an
identity is linked and when identities are listed, which covers the reset page
and Security. The fake provider gained a userinfo endpoint and a random key id
per start. Wording that assumed a password (two-factor off line, the admin
Reset 2FA dialog), the help articles, SELF-HOSTING, README, `.env.example` and
the design doc were brought in line, and the provider and passkey rows on
Security lost their inline styles for `.settings-actions.start` and
`.input.short`.

v4.2.0 OIDC lane 4, docs and end-to-end tests (2026-12-06,
`feat/oidc-docs-e2e`, #2047 #2065 #2070, part of #2043). The help article
`sign-in-provider` is the one place for what a writer does with a provider
(signing in, connect and disconnect, new accounts by sign-up mode, accounts
without a password, confirming changes through the provider); after lane 3
merged, its provider paragraphs in `security.md` moved there and Security keeps
pointers. Operator setup is in `docs/SELF-HOSTING.md` (variables, a generic
client checklist including that `email`, `email_verified` and `auth_time` must
be in the ID token since there is no userinfo call, a warning to use only a
provider whose `email_verified` can be trusted, how accounts are matched and
made, a Pocket ID walk-through), with a short version in the README and
`.env.example`; `compose.yaml` had not passed the `OIDC_*` variables to the
app, and now does. The fake provider from the integration tests gained a
browser sign-in form at `/authorize` (any subject and email, marked verified,
`auth_time` now) and a fixed-port option; `e2e/oidc-provider.ts` runs it as a
second Playwright web server on the preview port plus 200, with the preview
server's `OIDC_*` pointed at it. That configures a provider for every spec,
which adds the provider block to Security's contents list
(`settings-column.spec.ts`). Two journeys: connect, sign in, disconnect on a
seeded account; and a new account through the provider under the default
approval mode, approved in the database, which confirms with the provider and
sets its first password with no password typed, proving the reauth grant
survives the round trip. Open mode stays in the integration tests: the
sign-up mode is instance-wide and switching it would race `signup.spec.ts` and
`landing.spec.ts`. The Connect form applies only the result on success,
disables its button while a submit is in flight, and leaves with
`location.replace` like the reauth panel, so going back skips the page that
said it was leaving (a first version cleared the line on a back/forward cache
restore, which Playwright's Chromium never exercised). Also from review: the
reset page shows a provider identity's email only when it looks like an
address, one wording ("under Sign-in provider in Account > Security") on that
page and in the docs, the design doc's sign-in link wording, `REAUTH_LIMIT` in
the throttle tests, and a test that refusals of a password-less account spend
no throttle slots. The similar-stories e2e was order dependent (its tag on two
of three listed stories scores ln 3/2, under the minimum) and now publishes a
fourth story. Deferred: RP-initiated and back-channel logout, as in the design.

v4.2.0 OIDC lane 3, new accounts, password-optional accounts and provider
reauth (2026-12-06, `feat/oidc-accounts`, #2046 #2059, part of #2043).
Provisioning lives in `provisionIdentity` (oidc.ts) and follows the signup mode
the way `registerUser` does; the account and its identity go in one
transaction, and a unique violation is told apart by looking the identity up
afterwards: present means a concurrent callback made it (sign in to that one),
absent means the email is taken. Only an email the provider vouches for
(`email_verified === true`) makes an account. The first version also made one
for an unchecked email and sent the usual confirmation link, but review found
a pre-hijack: someone claims the victim's address at a provider that does not
check it, the account is made unconfirmed, and when the victim later confirms
it (or resets the password) the attacker still signs in through their provider
identity. The unchecked path is now refused (`email_unverified`) with a
message to confirm the address at the provider or sign up with a password and
connect later, and `.env.example` and the help say the provider must verify
email addresses. As defence in depth, the page after a password reset lists
the connected providers with a line to disconnect any the owner did not
connect (there is no reset-confirmation email to put it in). An email that
already has an account gets the lane 1 "sign in another way, then connect"
text, which tells someone the provider vouches owns that inbox that it has an
account; a password reset tells the inbox the same. The
sign-up form's limits moved into `signupAllowed` (signup.ts) so both paths
share one budget, and its admin notification text into `signupNotification`.
Invite-only and closed modes refuse before any email check, so they say
nothing about addresses. `users.password_hash` became nullable (migration
0140). `verifyPassword` takes a null hash, verifies the dummy hash for even
timing and answers false; the readers are `verifyCredentials`,
`verifyAccountPassword`, and `changePassword` / `requestEmailChange`, now thin
wrappers over `setAccountPassword` / `startEmailChange`, which check nothing
and are called by the account actions after the reauth gate. Admin create, the
seed script, export and the upgrade seed never read a null hash. Password
reset stays open to an account with no password: it is proven by the inbox,
and the emailed sign-in link already signs that account in on the same proof,
so refusing reset would protect nothing. Reauth: every former
`verifyAccountPassword` gate (thirteen, counting passkey registration, the
two outside-app gates and lane 2's connect and disconnect) now calls `checkReauth` (through `reconfirm` on the account page), which takes
a live grant cookie first and only then the password; the shared throttle
counts password attempts only, so using a grant spends no slots. An account
with no password and no grant gets "Confirm it is you with X first", and
`startReauth` with no provider connected says so. "Has a password" is one
helper, `isPasswordSet` (password.ts).
The account page's `startReauth` action starts a `reauth` round trip bound to
the user id with `prompt=login` and `max_age=0` and a return page (`/account`
sections only), and answers with the provider address for the page to open, as
lane 2's connect does, since `form-action 'self'` stops some browsers following
a redirect off-site after a form post (a first version used a GET link, which
the policy does not cover, but one pattern for both is simpler). Both check
the address is `https:` (or `http:` on a loopback host) before handing it to
the page (#2065 item 1);
the callback checks the challenge's account is the signed-in one, the identity
is connected to it, and `auth_time` falls inside the round trip (60 seconds of
clock difference), then sets `reauth_grant`: sealed, five minutes, bound to
the account and the session. It was `SameSite=Strict` at first, which review
caught: the callback is reached by a navigation from the provider's site, and
the redirect that follows stays cross-site, so the browser withheld the grant
and the panel never saw it. It is `Lax` now (the Origin check guards the
POSTs that spend it), with a unit test on the options; an end-to-end test
needs lane 4's fake provider in Playwright. A provider that ignores
`prompt=login` and returns an old `auth_time` is refused with a message that
says to sign out there and try again. Lane 1's polish (#2059): once a
discovery has failed, the login page starts the retry in the background
instead of waiting up to two seconds. Removing a way in (a passkey, or lane
2's disconnect) now goes through `lockSignInMethods` (sign-in-methods.ts),
which locks the users row, so two removals at once cannot leave an account
with no password, passkey or identity; a test removes the last passkey and the
identity at the same moment. A connect or re-confirmation callback that hits
the per-address limit goes back to the account page instead of the login page.
Deferred: invite-code entry on the provider path.

v4.2.0 OIDC lane 2, connect and disconnect a provider (2026-12-06,
`feat/oidc-connect`, #2045, part of #2043). Account > Security gains a Sign-in
provider block, shown while a provider is configured or an identity is still
connected, laid out like Passkeys. Connect is an enhanced form post to the
`connectOidc` action, which runs `confirmIdentity` (the password through the
shared reauth throttle, plus the authenticator code when two-factor is on, as
for personal access tokens): a provider sign-in skips the code, so a borrowed
session that knows the password must not be able to add one without it. The
action then starts the lane 1 flow with purpose `link` and the account id in
the sealed cookie and `prompt=login` (so a provider session left open on a
shared browser is not connected silently), and answers with the provider's
address, which the page opens: the page policy's `form-action 'self'` stops
Chromium following a redirect off-site after a form post, the same reason the
OAuth consent actions do it. The callback hands a `link` challenge to
`finishLink` before the sign-in path, which refuses unless the signed-in
account is the one in the challenge, and `linkIdentity` stores (issuer,
subject, email) or says `taken` (another account holds it; the text names
nobody) or `already_linked`; the unique indexes settle a race between the
checks and the insert. The callback leaves the result code in a one-minute
`oidc_link_result` cookie (path `/account`) and redirects to Security, which
reads and clears it, so a crafted link cannot show a result. Disconnect asks
for the password, like removing a passkey, and `unlinkIdentity` locks the
account row and refuses while neither a password hash nor a passkey would
remain, written that way so it holds once lane 3 makes `password_hash`
nullable. Events are `oidc.linked`, `oidc.unlinked` and `oidc.link_failed`,
with no codes or tokens. Deferred: passkey removal does not yet check for a
remaining method (only reachable once accounts can lack a password, lane 3),
and a callback over the per-address limit still lands on the login page in
link mode.

v4.2.0 OIDC lane 1, sign-in for connected accounts (2026-12-06,
`feat/oidc-signin`, #2044, part of #2043). `openid-client` v6 does the
protocol: discovery, the authorization URL, and the code exchange with its
checks (state, the RFC 9207 `iss` parameter when sent or promised, PKCE, the
ID token's issuer, audience, expiry and nonce; not its signature, which
needs `enableNonRepudiationChecks`, see the low findings note above).
Discovery is cached
in the process; a failure is logged and hides the button for a minute before
the next try, and the login page waits at most two seconds for a first answer.
The token request names `${ORIGIN}/login/oidc/callback` rather than the request
URL, so it matches the registered address behind a proxy. The issuer must be
HTTPS except on a loopback host. The challenge cookie is sealed with
`encryptSecret` (AES-GCM) rather than only signed, which keeps the PKCE
verifier out of view; it carries a purpose and a user id, and the callback
accepts only `signin` with no user for now, so the connect (lane 2) and reauth
(lane 3) flows add their branch there. Its path is `/login/oidc`, so the start
of a connect flow on the account page can still set it. Return-to rides on the
existing `return_to` cookie, which survives the round trip. The account gates
moved into `gateAccount` (auth.ts) and their messages into
`ACCOUNT_GATE_MESSAGES` (sign-in.ts), now shared by the password form, the
passkey endpoint and the callback; the per-address limit is the same
`login:ip:` budget as the password form. An unknown identity gets one message
whether or not its email belongs to an account here, so the callback is no
email oracle; provisioning (lane 3) will have to decide what it says when the
email is taken. `user_identities` cascades on account delete and has its
`clear_asset_marks` trigger (the unused-image sweep refuses to run without
one). Identities stay out of the account export, which holds authored content
only. Tests run against a small loopback provider
(`tests/integration/fake-oidc-provider.ts`, node:http and node:crypto) that
later lanes can reuse. Deferred to the other lanes: connecting and
disconnecting, provisioning, provider reauth, the help article.

v4.1.0 account page, Save buttons on the Assistant forms (2026-12-01,
`feat/account-assistant-save-buttons`, #2031 #2032 #2033). Identity, Endpoint,
Models per role (with Tune) and Embeddings saved on every change, and every
review round from round 8 to round 18 found another timing bug in that: queued
saves merged across a change of connection (#2031), a value refused with a 409
that looked saved but was never sent (#2032), edit marks given the wrong age on
a rebuild (#2033), and before those held values, resent edits and Tune windows
that waited on their own save. Each fix added state (edit marks with ages,
merged queued saves, `submitAndWait`, `data-drops-edits`, `data-saved-apart`,
rebuild counters, held boxes), and each added state was a new place for the
next race. The forms now save with a Save button instead, one save per form at
a time with the form waiting meanwhile, so there is no queue to merge and no
mark to age. A save still posts only the fields edited since the form last
loaded or saved (`#lib/edited-fields`) plus the shown connection, and the
server actions and their checks (the 409 for a shown connection that is no
longer stored, `mayClear`, the key's typed-for connection) are unchanged. A 409
builds the form again from what is stored and shows the server's message; any
other refusal, or no answer, keeps what was typed. The connection-change event
from round 17 stays, now dropping only unsaved edits of bound fields and saying
so in the form's status line (the #2033 notice). Tune's Done hands its fields to
the Models form as unsaved changes (hidden fields) and the role's line says
"(not saved)"; the window is no longer inside the form. A change of provider or
base URL is refused while those forms hold unsaved changes ("Save or discard
your changes first") rather than carrying them across, which also removed the
waits for saves and Test connection presses on their way and the "a change
just before was not saved" notice. Leaving the page with unsaved changes asks.
Decided: a Discard changes button beside Save, so "discard" in that message
names something on the page; Test connection and Test embeddings still save
the form's edits first, as their actions do. The Tune parsing moved to
`patchRoleTuning` in `#lib/assistant-tuning`, shared by the server and the
row summary. Removed from `#lib/autosave-form` as used only by these forms:
`data-edited-only` marks, `mergeEdited`, `forgetEdits`, `editedFields`,
`submitAndWait`, `pressHeld`, `savingKey`, `data-drops-edits`,
`data-saved-apart`. The other autosaving forms are unchanged. Not tried:
keeping autosave with a merge rule for queued saves (#2031's suggested fix),
since each such rule so far needed another the round after. From review: a
new embeddings model saved elsewhere now drops an unsaved embeddings price
(as autosave used to) unless the model was edited too, and says so; Models
per role prices and context windows are keyed by model id, so they have no
such gap. Enter in a text box saves its form through a hidden first submit
button, where it used to press Test connection, Discover models or Test
embeddings. The model filter hides options instead of removing them, since
removing an unsaved pick lost it and Save then cleared the stored one. The
unused `data-no-autosave` press path went from `#lib/autosave-form`.
Review round 19 (`fix/round19`, #2037): an unsaved role pick stays listed when
the stored pick it was listed for changes elsewhere (the reload left a select
with no matching option, which then posted nothing and said "Saved."), and a
select whose option goes all the same drops its edit with a note. An edit whose
control leaves the form (a model taken off every role, a field the provider
shown now lacks) goes with a note too, instead of silently. Enter in the model
filter no longer saves. A save with no answer says it "may not have been
saved", since it may have landed, and Discard after one reloads the page data
before building the form again. The usage list's Newer and Older links (only
the query changes) no longer ask about leaving. A save that leaves a price half
typed returns `unfinished`, and those price boxes stay marked unsaved. A custom
base URL turned down for unsaved changes goes back to the stored one, and the
note names the typed URL so the writer can enter it again. Tried first and
dropped in review: keeping the typed URL in the box and retrying it on the next
blur (`retryOnBlur`). The box then showed a connection that was not stored, so
a key pasted and saved meanwhile was stored under the old connection while the
screen showed the new one. Discard after a lost save keeps other forms' typed
text through its reload, as a change of connection does.

v4.1.0 account page, one "connection changed" event (2026-12-01,
`fix/round17`, #2026 #2027 #2028 #2030). #2004 kept a key typed for one
connection from being stored for another, and #2025 dropped the other edits only
on the form's own 409 and on a change of connection made on the page. Every
other way the page learns of a new stored connection (another form's save,
the reload after indexing, a change refused or left unanswered) rewrote the
shown connection the forms post while their unsaved edits stayed marked, so
a price typed for one host, whose save had failed, could be stored for
another once a later save went. The page now watches the stored Assistant
and embeddings connection in its data, and a change by any route is one
event (`rebuildForConnection`): every mark on the forms bound to that
connection goes but the key box's, the forms are built again from the
reloaded data with the `{#key}` counters, the key box keeps its text unless
it was typed for another connection (then it empties with the hint), and
focus goes back to the control it was on, by id, name or Tune role. This
replaced three paths: the `rebuildOnStale` submit wrapper, the `forgetStale`
step in `autosave-form` (a 409 now keeps marks like any refusal and the reload
it brings triggers the event), and `clearEdits` after a landed change (the
rebuild shows what the server cleared). A key typed for the old connection now
empties as soon as the reload shows the new one, rather than at the next
save's 409. An open Tune window is not rebuilt under the writer: it opens again
on the stored settings with a notice (unless its own save is on its way, which
answers for itself, and never while another save of the form is queued, so it
does not reopen on old data), and the table is rebuilt when it closes, with
focus back on that role's Tune button. Leaving the page with unsaved Tune
changes now asks, as Cancel does, instead of discarding them or saving them
through the retry of a failed save; the page asks the window before its autosave
flush. A price whose edit a new embeddings model drops (`data-drops-edits`) is
emptied too, rather than left on show beside "Saved.". A rebuild can still drop
an edit the writer made for the new connection in the moment before the reload
landed; the server would have refused it anyway, and the form shows the
stored values.

Review of that change narrowed it. Only the fields bound to a server lose
their edits (role picks, typed prices, extra settings; the embeddings model
and price); a spend cap, a context window or Use embeddings keeps what was
typed across the rebuild and goes with the next save, so the rebuild carries
every still-marked field, the key box among them, rather than the key box
alone; a mark made on the field itself now holds what the writer left there,
since a reload writes a checkbox or list back to the stored value. Focus is
found again by id, name or Tune role only: a first version
fell back to the control's place in the form, which landed on the wrong box
when the model filter came and went. A connection change during the Tune
save is now remembered, so a failed or refused save reopens the window
instead of offering a Done that would post nothing. A new embeddings model
saved elsewhere drops an unsaved price edit too, and a dropped price shows
the stored one (`data-stored`), so a model changed back keeps its price
(#2030). Leaving with Tune open goes on with a full page load when the
target is outside the app.
(Superseded by #2036: the Assistant forms save with a Save button; edit marks,
held values and `submitAndWait` went. See "v4.1.0 account page, Save buttons on
the Assistant forms".)

v4.1.0 account page, held values removed (2026-12-01,
`fix/account-held-values-round16`, #2020 #2021 #2022). #2018 made each edit
mark hold the value its field last posted and resend it once the field had
left the form, to keep a Tune edit whose save failed after the window closed
(#2019). Held values outlived the context they were typed in: a Tune value
the server refused was resent with every later Models save, and a value held
across a 409 or a change of provider was stored under the new connection. A
first fix narrowed them (held only after a save with no answer, tied to the
connection shown, dropped on a refusal), and review then found another case:
reopening Tune after a lost save posted the stored value shown with the held
mark, overwriting the lost edit, or another tab's value, while the form said
Saved. Each review round of held values had found a medium, so they went
instead: a mark whose field leaves the form is dropped, and the Tune window
keeps its fields on the form until they are saved. Done saves with
`submitAndWait`, which resolves with the answer of the save carrying the
window's fields (or of the save that replaced it in the queue), and the
window stays open with a refusal or "press Done again" until one lands;
Cancel and Escape ask before discarding. An unsaved price for a model no
longer picked goes with its row, which is acceptable since a price only
matters for a model in use. The Tune window also refuses extra settings that
are not an object or name a reserved key; the keys and messages moved to
`#lib/reserved-params` so the page checks the server's own list. Smaller
items: `data-edits` takes a JSON array (a model id can hold a space),
`data-drops-edits` drops an embeddings price on the model's change event, a
409 on the Models form puts the role picks back to the stored ones
(`forgetEdits`), a landed provider change always clears picks, prices and
extra settings, and a change waiting for a Test press, on its way or queued,
says so under the provider.

A second review of the rework found two gaps, both fixed with a general rule
rather than per-field patches. A mark now never outlives the control that
made it (a mark records its control), so a Tune edit cancelled and a window
opened again under the same names posts nothing stale; closing the window
also forgets its role's edits. And a 409 on any edited-only form now means
"make your change again": every mark but the key box's goes, and the page
builds the form's body again from the reloaded data (a `{#key}` block per
form, counted by `rebuildOnStale`), since Svelte writes a control only when
its stored value changes. The key box's text is read before the rebuild and
written back after, and `keyBox` then empties it if it was typed for another
connection. A first try put each control back to what it showed before the
writer reached it (`rendered`), and a third review found that record went
stale (a landed connection change, a box toggled from its label, a mark
dropped before its save landed), once putting a provider back over the
stored one; building the form again has no such record to keep. A 409 on
the Tune save opens the window again on the stored settings with the
server's message. `submitAndWait` skips the browser's checks of other
boxes, and a blur inside the Tune window no longer retries a failed save of
the form (`data-saved-apart`). (Superseded by #2026: the 409 rebuild and
`rebuildOnStale` went; a new stored connection, by any route, drops the
marks and rebuilds the forms. See "v4.1.0 account page, one "connection
changed" event".)
(Superseded by #2036: the Assistant forms save with a Save button; edit marks,
held values and `submitAndWait` went. See "v4.1.0 account page, Save buttons on
the Assistant forms".)

v4.1.0 review round 16, docs and import chapter count (2026-12-01,
`fix/docs-chapters-round16`, #2023). The import preview counted every chapter
in the file, a prologue and an empty chapter included, while the story card
counts only numbered chapters and hides a zero. The preview now counts with
`chapterNumbers` from `chapter-role.ts` (the plan is in memory, so the SQL
`numberedChapterCount` does not apply) and leaves the count out when it is
zero. The docs part rewrapped a long line in `design-system.md`, wrote the last
raw U+00A0 in a test as an escape, and marked two notes here superseded by
#2018.

v4.1.0 account page, edited fields (2026-12-01, `fix/account-edited-fields`,
#2013 #2014 #2015). The shown-value rule from round 14 inferred whether the
writer changed a field by comparing what a save posted with what the page
had shown, and the save queue rewrites what a queued save carries, so after a
lost reply a value put back (10, 50, then 10) still read as unchanged and
was left at 50 while the page said Saved. The Identity form and the Tune
window never had the rule at all. The page now records which fields the
writer edited instead: a form marked `data-edited-only` posts only the fields
with an `input` or `change` event since a save carrying them answered
success, plus its hidden fields, and the server writes exactly what is
posted. A mark stays after a failed, lost or timed-out answer, so the next
save sends the edit again; the fields are picked when the save is made, so a
queued save carries the edits made by then. It lives in `autosave-form.ts`
beside the save queue, which already knows each save's edit count and when
it answers, rather than in a wrapper in the page. Removed: the `<name>Shown`
and `shown-<name>` fields, `fieldChanged`, `checkboxChanged`, the
`shownValues` wrapper and its `carried` values. Tune's sliders and default
boxes name the number box they set (`data-edits`). The Models save used to
read the stored tuning, picks and prices outside the users-row lock and write
whole maps back; it now lays the posted fields over the stored maps under
the lock (`patch`).

An independent review then found two holes. A price pair whose halves
landed in different saves could never be finished or cleared, since each
save posted one half and the server kept the stored other: each box of a
pair now marks both (`data-edits` takes a list). And a Tune edit was lost
when its field left the form before a save carrying it landed (a failed
save, or a queued save replaced by a later one): each mark now holds the
value its field last posted and resends it, which also fixes #2019, and a
plain save that replaces a queued one carries the fields only the replaced
one had. A change of connection that lands now empties the fields it cleared,
with their edits, so nothing typed for the old connection is posted under
the new one. A Test connection whose test failed after its save landed says
so (`landed`), so its edits are not sent again. The embeddings rule that
dropped a price posted equal to the stored one with a new model went: a
posted price is always a typed one now.

Round 15's connection step items (#2015) stayed within the #2002 design. A
change of connection waits for a Test connection press on its way as well
as the saves, and for the reloads their answers bring, rather than marking
presses as superseded, which would have needed the queue to skip an answer
it still has to count. Discover models returns the connection it ran on and
the page drops a list for another one before it is shown. The server now
counts universe and story choices with `scopeChosenModels`, as the page
does, so a `models` key that holds nothing no longer refuses every switch. A
change has `try`/`finally` around it and a time limit on its reload, the
server writes nothing once its request is aborted, and the base URL boxes
wait while the forms settle, so a second change cannot slip in. On a 409 the
key box empties only when the key was typed for another connection than the
one the reload shows, so a switch refused because something else was saved
meanwhile keeps it, and the hint about a changed connection shows only then.
(Superseded by #2025: held values were removed, a mark goes when its control
leaves the form, and the Tune window stays open until its save lands. The
`clearEdits` step after a landed change went with #2026. See "v4.1.0 account
page, held values removed".)
(Superseded by #2036: the Assistant forms save with a Save button; edit marks,
held values and `submitAndWait` went. See "v4.1.0 account page, Save buttons on
the Assistant forms".)

v4.1.0 review round 15, embeddings and chapter counts (2026-12-01,
`fix/round15-embeddings-chapters`, #2016). Emptying the custom embeddings base
URL left a running index to stop at its next batch with a reason that named only
turning embeddings or the Assistant off. A save of the Embeddings form now
cancels the writer's index jobs whenever it leaves embeddings not ready (off, an
empty base URL, no model), as the kill switch already did, and the reply says
so; the stop reason names an incomplete setup too. Cancelling on every not-ready
save, rather than only on a ready-to-not-ready change, needs no reading of the
settings before the save, and a job could not run anyway. A move that also
leaves embeddings not ready gets the not-ready wording. The home card and the
book switcher hide a zero chapter count, as the public reader's byline does, and
the home count is now tested through the page's `load`. `assistant.md` gained
the server in `embed`'s result and the passage keep rule, what
`embedding_indexes` holds and when search by meaning and `search_passages` are
offered, and the switch action with its `mayClear` refusal in place of the old
typed-price rule.

v4.1.0 connection step, round 14 (2026-12-01,
`fix/account-connection-round14`, #2003 #2004 #2005 #2006 #2007 #2008, parts
of #2010). The key box keeps its text across a reload of the page data, so a
key typed under one connection could be posted with the shown fields of
another that a reload brought in meanwhile. Of the two fixes the issue
offered, recording the connection when the box is first typed into and
posting that one for any save that carries the key won over emptying the box
when the reloaded connection differs: the check then happens on the server
under the users-row lock, whatever order the reload, the effect and
`reloadKeepingTyped` putting the text back run in, and it also covers a
switch whose reply was lost. The record resets once the box is empty. A
change of connection now captures the shown provider and base URL before
its question and posts those (`changeConnection` takes them), has the save
time limit, and holds the Models form too. The provider switch also counts
universe and story model choices and account and role extra settings, so
those alone make it ask, and the reply names them, since the page does not
show them as gone. It waits for the forms' saves on their way through a
wrapper in the page (`shownValues`) that counts them, with `saveHeld` for
the queued ones, so nothing was added to `autosave-form.ts`. The embeddings base
URL check compares against `previousServer` (the server set before the box
was emptied) from `embeddingsView`, as the save does. Every Endpoint field
that rides every save now posts its shown value and is written only when it
differs, as the lookup limit already did; `webSearchShown` carries `on` or
`off` for that. A switch made right after a refused save says that save did
not land. Switching from a custom endpoint to a provider and back on the
same page puts the custom base URL back; the confirm-and-help alternative
would have left the writer retyping it.

An independent review of the branch then found that a switch could
still clear what another tab saved after the page loaded, since the confirm
counts only what this page knows. The switch now posts what it counted
(`mayClear`) and the server refuses it with a 409 under the row lock when it
would clear anything else; the reply names everything cleared, the key and
picks included. That review also extended the shown-value rule to the
Embeddings form (a stale model would also have read as a move and stopped the
other tab's indexing) and the Models form (`shown-<name>`, since a model id
can end in anything), and fixed a value put back while its first change was
saving (10, 50, then 10) being left at 50: when a save lands with another
queued behind it, the queued one gets the posted values as its shown values.
Discovered models go when the page shows another connection, a refused-save note
is told once, and a paste over the whole key box records the connection again.
(Superseded by #2018: the shown-value rule, the `shownValues` wrapper and the
`shown-<name>` fields went, and the page now posts only the fields the writer
edited; see "v4.1.0 account page, edited fields".)

v4.1.0 review round 14, chapter counts and docs (2026-12-01,
`fix/chapter-counts-docs-round14`, #2009, part of #2010). The book switcher
and the home page counted every chapter row, so a dedication, a prologue
and an empty chapter each added one, while the public reader's byline
counted only numbered chapters. Both counts now use
`numberedChapterCount` from `chapter-sql.ts`, which shares its rule (a
regular chapter with a live scene) with `chapterOrdinal`, so the total is
the last chapter's number. The docs part of #2010 fixed the `scene_chunks`
schema line, raw white space in a test (U+00A0, U+2003, U+3000) written as
escapes, and marked two older notes here as superseded.

v4.1.0 connection step (2026-12-01, `fix/v4.1-connection-step`, #1997
#1998 #1999 #2000 #2001). From review round 8 on, every round found another
race in which an autosave of the Endpoint or Embeddings form changed,
reverted or undid the provider or base URL, or carried a key, model, price
or extra settings across to another provider. Each fix (shown values, the
picked-providers list, `setEndpointBox`, the carried-value rules, more
409s) added state and the next round found a new hole, because the
provider and base URL rode along with every save of the form. They are now
their own step. The select and the custom base URL box have no `name` and
are not autosaved; a change posts only the new provider and base URL, with
the ones the page showed, to `?/switchAssistantConnection` or
`?/switchEmbeddingsConnection`, and the page data reloads after. The base
URL applies when its box loses focus (or on Enter), with the same confirm
as a provider switch when it would clear something; a button was the other
option, but leaving the box is how every other text field on the page
saves. Every other save of those forms (and of Models) posts the shown
connection and is refused with a 409 when the stored one differs, so a key
is only stored for the connection it was typed under; that 409 empties the
key box. While a change posts, the rest of the form sits in an `inert`
wrapper (`.settings-wait`) rather than a disabled fieldset: disabled fields
are left out of a post, and a retry-on-blur submit during the change would
then have cleared the spend fields. The server side lost `carried()`, the
picked lists and the shown model and price: a call that changes the
connection clears what belonged to the old one unless it sends a new value
for it (the route never sends one; test fixtures do). The shown-endpoint
check is now an exact match rather than by host, so a Models save after a
port change is refused too. The embeddings rule that drops an unchanged
price when the model changes stays, judged against the stored price. Not
done: the switch does not wait for the form's saves already in flight, so
the confirm's "saved key" check reads the page data as loaded.
(Superseded by #2018: a change of connection now waits for the form's saves
and Test connection presses on their way, and the reloads they bring; see
"v4.1.0 account page, edited fields".)

v4.1.0 review round 12, settings (2026-12-01, `fix/v4.1-review-12-settings`,
#1989 #1990 #1991 #1992, parts of #1993 and #1994). A 409 on the Endpoint
or Embeddings form now empties the key box (a small wrapper around
`savingKey` in `AccountAssistant.svelte`, nothing in `autosave-form.ts`):
the reload moves the select to the stored provider, and the key typed for
the one the form showed would otherwise be saved for it, and sent to its
server, by the next change (#1990). The cleared-key hint no longer asks for
the same key again (#1991). For #1989 the review suggested posting the last
switched-to provider as the shown one; that breaks when the queue merges a
switch's save with a later plain save, which would then post a shown
provider that was never stored. Instead each form posts the providers
picked on it since the page data last loaded, and the server does
not refuse when the stored provider is among them. `switchProvider` compares
against the last pick, so a flip back is a switch that empties the key box;
a flip back to the provider the page shows does not ask, since nothing of
that provider is left to lose. #1992 (a stale form picking the provider
another tab already switched to) is refused like #1982 rather than merged
field by field: the reload shows the provider the writer picked with its
own settings, and the Endpoint form had the same hole (an empty custom
base URL that also dropped the key). The Models form's base URL refusal now
names models as well as prices. `saveModelPricing` and `saveModelContext`
are marked test-only; moving them would touch fifteen test files.

v4.1.0 review round 12, embeddings (2026-12-01,
`fix/v4.1-review-12-embeddings`, parts of #1993 and #1994). A passage search
whose recheck before a retry finds the reading line full is now busy but
paid, so the MCP endpoint no longer refunds a call that already sent a
request. `search_passages` counts embed's unpaid reads: the first comes
before any request, and every later one is a recheck, which only follows a
sent request. That keeps `embed` free of any knowledge of the call gate. The
"settings changed during the search" answers (meaning search and the tool)
no longer say to search again, since the index belongs to the old model or
server; they point at indexing again instead.

v4.1.0 review round 11, settings (2026-12-01, `fix/v4.1-review-11-settings`,
#1978 #1980 #1982 #1983 #1984, parts of #1986). Every fix is on the server
and keyed on what the form showed, with nothing added to the autosave
queue. The Endpoint form now posts the provider it was shown for, and a save
that posts that provider back while another is stored gets a 409, which
reloads the page; before, a refused save after a switch reset the select to
the stale provider, and the next save switched back, clearing the key, the
picks and the prices (#1982). A switch away from the shown provider still
saves, so a save made before a switch reloaded goes through. The cost: a
switch to a preset and straight back before the reload is refused once, and
the page then shows the stored provider. `saveEmbeddingsConfig` has the same
rule, and now reads and writes under one `for('no key update')` lock, so a
key another tab saved meanwhile is kept (#1984). The Models form posts the
base URL it was shown with, and a save shown for another host is refused, as
that move cleared the typed prices the form would put back (#1978). Merging
a per-model patch under the lock was considered and dropped: the form's
price boxes still hold the old host's prices, so the patch would write them
back too. Discover models stores its two snapshots in one locked
transaction, only if the provider and the endpoint's origin are still the
ones it asked, and otherwise asks to discover again (#1983). For #1980 the
key box now says when a switch cleared a key the writer had typed; keeping
the key in the queued save would need more queue machinery.
`saveAccountLlmConfig` locks with `for('no key update')` rather than
`for('update')`, so a row that only references the user does not wait.

v4.1.0 review round 11, embeddings (2026-12-01, `fix/v4.1-review-11-embeddings`,
#1985, parts of #1986). `embed()` now always rechecks the model and server
before a later batch or a resend: without `opts.expect` it expects those of
its own first read. Meaning search, `search_passages` and Suggest details
pass none, so a switch to another server during a retry's backoff used to
resend the query (or an entry's summary) to the server the writer had just
left. The meaning route answers the stop with a 409 asking to search again,
the tool with `PASSAGES_MOVED`, and Suggest details leaves the passages out
without logging a failure. A price change part way through one long
`embed()` call still throws away the batches already paid for: indexing
only passes more than a batch for a single scene, so no scene is fully
covered when it stops and there is nothing to store; a comment says so
instead of returning partial vectors. Tests added for the second read's
`ready`, a story mute and an MCP disconnect during a retry's backoff, and
the index skipping a story muted then. The Embeddings and Search index
sections of `account.md` are rewrapped. The users row lock and the
design-system 409 wording from #1986 went in `fix/v4.1-review-11-settings`.

v4.1.0 review round 10, embeddings (2026-12-01, `fix/v4.1-review-10-embeddings`,
#1976, parts of #1977). `embed()` now runs the same check before a retry of
a failed request as before each later batch (kill switch, embeddings off,
story mute, expected model and server), so a change made during the backoff
stops the resend. It also checks `ready` on the second settings read, the one
it sends with. The full index's re-embed of a scene whose kept vectors
changed size now leaves out a story muted on the way, as `flush` does, rather
than ending the whole run as disabled; the rest of that story's group is
skipped too. The chapter draft notice now reads the chapter's name after the
run, so a number that moved when scenes were trashed meanwhile is current,
and the chapter review's job label names the chapter as the chapter draft's
does (`chapterInSentence`, "this chapter" for an untitled empty one). An e2e
now covers #1968 on the embeddings form: a custom, preset, custom flip while
a save is held keeps the typed base URL, and a key saved for the old server
stays with it. A key typed into the box and then left behind by a quick
provider switch is not saved, since the queued save is replaced by the
switch's, which empties the box (#1980). The test lock poll in
#1977 went in `fix/v4.1-review-10-autosave`.

v4.1.0 review round 10, autosave (2026-12-01, `fix/v4.1-review-10-autosave`,
#1973 #1974 #1975, part of #1977). The owed reload from round 9 was taken
out again. Paid on an error, it ran when the connection was gone, and kit
then fell back to its error page or a full page load, losing what the
writer had typed (#1974); paid on a refusal, it put the stored values back
over the failing form's checkboxes and selects, which Svelte does not keep
the way the typed-text guard does, so the retry saved the old values
(#1975). A refusal or an error now never reloads, except a `fail(409)`,
which says the page data is out of date; any other skipped reload waits for
the next success, which kit reloads on. #1966's case (a failed Test
connection after a provider switch) now costs one refused Models save, whose
409 reloads the page. Snapshotting the non-text controls around the reload
was considered and left out as more machinery for the queue. The Assistant
config save now reads the stored config under a row lock in its write's
transaction, and each field a save leaves out keeps what is stored then, so
a save from one form no longer writes back another form's fields as it read
them, including `enabled` after the kill switch (#1973). The partial-save
wrapper on the account page was removed: the forms call
`saveAccountLlmConfig` with only their own fields. The race tests hold
another transaction's update open and wait for the save to be blocked by
that backend's pid, failing if it never is.

v4.1.0 review round 9, autosave (2026-12-01, `fix/v4.1-review-9-autosave`,
#1964 #1966 #1967 #1968, parts of #1969 and #1970). Small changes, no new
machinery. An answer that skipped its reload because more saves were queued
now leaves the reload owed, and the last answer pays it even when it is a
refusal or an error (kit reloads only for a success), so a failed Test
connection after a provider switch no longer leaves the Models form on the
old provider (#1966). A `fail(409)` from an action also reloads, so a switch
made in another tab recovers. The Models form's provider check moved into
the config save, under a row lock in the same transaction as the write, so
a switch cannot commit between the check and the write (#1967); the test
holds the switch's uncommitted update open while the save runs. The
embeddings form also posts the base URL it was shown with, and a carried
price is dropped when the server or model differs from what the form
showed, not only from what is stored (#1964). A shown custom server with no
base URL counts as no server, as it does against the stored config. The
custom base URL box now takes what the writer left in it when they switch to
a preset, and shows that again on a switch back, instead of the stored URL
from page data that may not have reloaded yet (#1968); it follows the stored
URL again on the next reload (a writable `$derived`). On the server,
`waitFor` returns at once for a browser already gone, and dropping a busy
form from the order map was documented rather than guarded: it needs 50
newer forms of one user within a single save.

v4.1.0 review round 9, embeddings (2026-12-01, `fix/v4.1-review-9-embeddings`,
#1965, part of #1969 and #1970). `embed()` now reads the settings again before
every request after the first, not only for a run started from an estimate,
and stops with `EmbeddingsDisabledError` once the kill switch is engaged,
embeddings are off or the story was muted, before checking the expected model,
server and price. The requests already sent stay recorded. Engaging the kill
switch also cancels the writer's index jobs, as a move to another model or
server already did, so a waiting one does not start. The chapter draft panel
now names a chapter the way the worker's notice does, through one helper
(`chapterInSentence`): a title or role quoted, "Chapter N" bare, and "this
chapter" for an untitled chapter with no number. The response field is now
`chapterName` (already in that form) instead of `chapterTitle`.

v4.1.0 review round 8, autosave (2026-11-30, `fix/v4.1-review-8-autosave`,
#1956 #1957 #1958 #1959, part of #1961). This round took machinery out
rather than adding it. Presses (Test connection) no longer hold the server's
save order: the order field carries `.press`, a press still waits for the
saves before it, but the saves after it do not wait for its model call, which
the browser only sends after the press answered or was given up on. Giving
test calls a deadline was set aside, since it needs a signal through the
model and embeddings providers and a slow local model can need minutes. A
save now waits at most 25 seconds (below the browser's 30) for an earlier
one, and is dropped if the browser has gone by its turn, so a page's held
saves can no longer run minutes later over newer settings. The order map
keeps each user's forms and the users in last-used order, sweeps old entries
from the front, and caps forms per user and users in all (#1959). A body over
the size limit is left to kit's own 413. The embeddings form no longer
empties its model and price boxes on a provider switch: it posts the
provider, model and price it was shown with (hidden fields), and the server
clears a model or price equal to what was shown when the provider posted
differs. A failed switch leaves the boxes as they were (#1958), a save made
before the switch's reload is cleared again (#1951), and a model typed for
the new provider is kept, which is what set the hidden-field approach aside
last round. A switch also now clears a carried price on its own, so the
confirm's "clears the price" holds for a custom server with no base URL yet.
Writing the e2e test for #1958 showed that switching back to a stored custom
provider posted the old preset's URL as the custom base URL (the box had not
re-rendered yet); both provider pickers now set the box to what the new
provider shows before the save reads the form.
The Models form posts the provider it was shown for, and a save for a
provider the account has since left is refused with a message (#1956). A
failed Discover press is shown as its own failure through `applyAction`
under its button's `data-scope`, instead of marking the form not saved.

v4.1.0 review round 8, embeddings and loose ends (2026-11-30,
`fix/v4.1-review-8-embeddings`, #1960, part of #1961). Similar stories now
need the shared tags alone to score over 0.5; genres only rank the matches.
Requiring any shared tag let a tag on nearly every story, plus three genres,
pass the line. Capping the genre part was the other option, but it would
still let genres decide close calls on a weak tag. A full index started from
an estimate now checks the price before each 64-text batch of one `embed()`
call, not only at the start, and a batch whose reply arrived after only the
price changed is stored before the run stops, since its vectors are the run's
model and already paid for (a scene that would need embedding again is left
for the next run instead). Half a scene is still never stored, so the paid
batches of a long scene that stops between batches are dropped. The chapter
draft panel and the Background jobs card name a chapter with `chapterShown`,
so an untitled Prologue or chapter reads as the outline shows it; the field
keeps the name `chapterTitle`, as the pattern pass's does. The autosave items
of #1961 are in `fix/v4.1-review-8-autosave`.

v4.1.0 review round 7, autosave queue (2026-11-30,
`fix/v4.1-review-7-autosave`, #1946 #1948 #1949 #1950 #1951, part of #1953).
Each round 6 rule had grown its own edge cases, so this round removed rules
where it could. Discover models saves nothing, so it now skips the queue: its
button carries `data-no-autosave`, it is sent at once, and role picks no
longer wait up to five minutes behind it. Presses still queued (Test
connection) save the form, so one whose button is gone goes as a plain save.
The `afterPress` flag on queued saves is gone. In its place each form keeps
what its status line shows: a plain "Saved." from a save made before a
press's answer or a save's notice was shown does not replace it, a press
always shows its own answer (a second Test press no longer loses its answer),
and a save's notice replaced by an answer to something made before the notice
showed is added to that answer's message. A queued save is resent with the
form's `noValidate` set, since it passed the checks when it was made, so a
half-typed URL elsewhere no longer drops it silently; a resend that still does
not start marks the form not saved. The time limit moved out of
`autosaveSubmit` into `enhance` (`#lib/submit-time-limit`), which calls the
form's outermost result handler, so wrappers such as `savingKey` and
`AssistantPreferences` settle on a timeout and ignore a late answer. Each
save also posts an `autosave-order` field (a form id per page load and a
growing number); the server hook runs a form's saves one after another and
refuses one older than a save already seen, so a save given up on that still
arrives cannot store older text (#1946). This holds within one server
process. An embeddings provider switch now empties the model and price boxes
once its save has taken them, so a save made before the switch's reload does
not send them back (#1951); the server still clears them and says so. A
server-side alternative (a hidden field naming the provider the form was
drawn for) was set aside: it would also clear a model typed for the new
provider.

v4.1.0 review round 7, embeddings (2026-11-30, `fix/v4.1-review-7-embeddings`,
#1952 #1953). A full index the writer starts now carries the price of the
estimate in its job (`expect.price`, from `estimatedWith`), beside the model
and server. The run checks it at the start, `embed` checks it before each
request, and the check after each request reads it too, so a price changed or
cleared after the start stops the run (failed, "the embeddings price
changed") instead of running at the new price or unmetered. Upkeep and jobs
queued before this carry no price and are not checked on it. A 412 from the
index start no longer flashes a failed Background jobs card (`launchJob`
takes `quietStatuses`), and a start clears the earlier 412 note. A price
typed while the custom base URL is empty is kept for the first base URL
entered, like the key (`priceForNextServer` in the stored settings); a price
only carried into the empty box is still dropped on a move. The autosave
items of #1953 are in `fix/v4.1-review-7-autosave`.

v4.1.0 review round 6, embeddings (2026-11-30, `fix/v4.1-review-6-embeddings`,
#1942 #1943 #1944). Starting an index is now tied to the estimate the writer
saw: the estimate returns the model, server and price it was made with, the
start sends them back, and the route answers 412 when the settings differ
(not 409, which the page reads as a run already going). The page then reloads
and shows the new estimate, and an open question closes on its own once the
embeddings form saves another model, server or price. A provider switch now
counts as a server change even when no custom base URL was ever set, so a
price typed for an empty custom server does not carry over to OpenAI or
Voyage. While a custom base URL is empty, index status is judged against the
last server set (`indexServer` in the settings), so a finished index no
longer reads as made with another server. The "indexing has stopped" save
notice counts only full indexes and running jobs, not a story's upkeep that
was only waiting. The outline's chapter headings trim titles as
`chapterLabel` does. The white space class used to trim and test text in SQL
lives once in `src/lib/server/white-space.ts` (it was defined three times),
with a Postgres test beside the JavaScript sweep. The MCP endpoint's paid busy
answer (no refund, logged `busy`) has its own test. The autosave items of
#1944 are in `fix/v4.1-review-6-autosave`.

v4.1.0 review round 6, autosave queue (2026-11-30,
`fix/v4.1-review-6-autosave`, #1937 #1938 #1939 #1940 #1941). The round 5
queue collapsed every held submit into one, sent with what the form held when
it went. That swallowed a plain save into a held Discover models press (whose
action saves nothing), posted a field still being typed in (a half-typed
title renamed the story), and dropped a press's answer when a save followed
it. The queue is now a list per form in submit order. A plain save keeps the
`FormData` kit built when the writer made the change, and `autosaveSubmit`
puts it in place of the form's current fields when the save is finally sent
(it is re-sent through `requestSubmit`, so wrappers and enhance run as usual);
consecutive plain saves go as one, the newest. A press of a button with
`formaction` is queued on its own, never merged; a button without one posts
to the form's own action and counts as a plain save. A press does not mark
typed text as landed or clear a failed save, since its action may store
nothing. Every result is applied; only the data reload is skipped while more
is queued, and a plain save queued while a press was in flight reloads the
data without replacing the press's answer. A save that has not answered in
30 seconds (a press: 5 minutes, as Test and Discover wait on the model) is
aborted with kit's controller and settled as an error, since kit does not
call back for an aborted request. The aborted request can still reach the
server after the next save; that is accepted, as a request stalled for 30
seconds is rare and the next save carries every field again. `savingKey`
moved to `#lib/autosave-form` so it is unit-tested, and reads the key from
the posted fields after calling `autosaveSubmit`. The flaky e2e tests filled
or used controls before the page hydrated: the admin sign-in filled the form
straight after `page.goto` (hydration reset the email), and the kill switch,
a plain form post, reloads the page, where the role tuning test picked a
provider before the new page hydrated. Both now wait for hydration.

v4.1.0 review round 5, autosave order (2026-11-30,
`fix/v4.1-review-5-autosave`, #1928 #1932). Every autosaving form now sends
one save at a time: `autosaveSubmit` cancels a submit made while the form's
save is in flight and sends one save for all held submits once the server
answers, with what the form then holds, so two saves can no longer reach the
server out of order and keep the older text (the `landedAt` rule from #1907
would not put the newer text back). The save a held one follows skips its
reload, which would write its values over the newer ones before the held save
reads the form; a rename's redirect is still followed first, as the held
save's reload needs the new address. A submit made while a save's reload is
landing goes at once, since the server already has that save. A held save
counts as in flight for `flushBeforeNavigate`, and a held button press (Test
connection, Discover models) is sent with its button. Assistant preferences had its
own copy of this queue; it now uses the shared one (`saveHeld` tells a
wrapping submit function that its save is followed). The SQL chapter label
(`chapterShown`) now trims with the class JavaScript's `trim()` uses
(`JS_TRIM_CLASS`, checked in JavaScript against `trim()` for every BMP
character; round 6 shares it as `WHITE_SPACE_CLASS` and checks Postgres too) and
returns the trimmed title, so a title of only odd spaces reads as its place
everywhere.

v4.1.0 review round 5, embeddings (2026-11-30, `fix/v4.1-review-5-embeddings`,
#1927 #1929 #1930 #1931 #1933 #1934). An emptied custom base URL now stores
`lastServer`, the server set before it, and the price, `moved` and
`indexStale` are all judged against that rather than the empty value, so A to
empty to B reads as one move (price dropped, jobs cancelled, index stale) and
A to empty to A as no change. The price now follows the server's origin like
the key and the index, so another port drops a carried-over price too. A full
index job carries the model and server the writer started it on and passes
them as `expect`, so a job that starts after a move sends nothing.
`search_passages` gives `embed` a slot that runs `stillAllowed` on its unpaid
reads, and a read place that does not come free after the query was paid for
ends the MCP call as busy (an error, logged `busy`) without refunding the
budgets. `nearestChunks` now requires the server, and every consumer passes the
one `embed` returned. The palette aborts its meaning request on close, mode
switch and a new search, and the route does not log an aborted request as a
failure. Migration 0138 makes `scene_chunks.server` NOT NULL, first deleting
rows from before 0137 (derived data no search could match, and no release
stored any). A successful test connection shows a save notice with its success
line, and a save that stopped running index jobs says so.

v4.1.0 review round 4, embeddings settings (2026-11-30,
`fix/v4.1-review-4-settings`, #1917 #1918 #1919, part of #1923). A server
change no longer deletes anything. Round 3 guarded the delete with a confirm,
but the review found paths around it (Enter in the URL box submitting through
Test embeddings, an emptied URL, trashed universes, leaving the page), and a
lock-order deadlock with Delete index. Instead `scene_chunks.server` and
`embedding_indexes.server` (migration 0137, nullable) record the server
(`embeddingsServer`) beside the model, and every reader compares both, so a
server move reads exactly like a model change: "Indexed with another
embeddings model or server", not searched, Index again replaces the rows, and
going back makes it current with nothing sent. Rows from before 0137 have no
server and read as stale (the tables were new in this release). The key is
bound to the server it was saved for (`keyServer` in the settings JSON) rather
than cleared, so no URL change loses anything except a carried-over price,
which the Assistant's own endpoint already drops with a notice; the URL
confirm went, and the provider-switch confirm now names only the price and the
model name. An empty base URL keeps key and index; a key typed before any URL
goes to the first one entered. The sweep (`storiesBehindIndex`) reads the
writers' settings first and joins them as a recordset, since SQL cannot tell a
server from a URL the way `URL.origin` does. `embed` takes `expect` and
refuses to send once the model or server moved, story upkeep passes the stamp
it checked (`storyIndexStamp`), a save that moves either cancels the writer's
index jobs, and upkeep stopped by a move no longer reopens the universe. The
key boxes empty only for the save that carried the key, and only while they
still hold it.

v4.1.0 review round 4, MCP passage search (2026-11-30,
`fix/v4.1-review-4-mcp`, #1920 #1921 #1922 #1923 #1924). With 50 passage
searches allowed at once, every query a search makes now takes a reading
place, not only its two reads: the access and universe checks moved from
`callMcpTool` into the search's reads (via the dispatcher's `stillAllowed`),
and `embed` gained a `slot` option that wraps its settings reads and its usage
row, so `embed` itself was not split. Each of the search's reads checks access
again, since the request can take 30 seconds on top of any wait, and the last
also checks embeddings are still ready. A paid request's usage row waits for
its place as long as it takes (a new `patient` call on the gate) rather than
being dropped, and a full reading line after the query is paid for answers
"Too many calls at once" without refunding the budget. The alternative of
holding a reading place across the request was rejected: a slow endpoint would
hold the writer's other reads again. Smaller: the unreadable-key text now
reaches an app (the tool answers with it on both surfaces), meaning search
passes the request's signal with the 30 second deadline and no longer has a
spend cap branch it could not reach, and a chapter given to a prompt by id
reads "the chapter with id X". Test fixes: the upgrade seed's edition no
longer holds an empty chapter v4.0.0 could not have published, and the
autosave reload tests cover a save that lands while the writer types and a
validation failure. The upkeep `ModelChangedError` item of #1923 is fixed in
`fix/v4.1-review-4-settings`.

v4.1.0 review round 3, embeddings (2026-11-30, `fix/v4.1-review-3-embeddings`,
#1905 #1906 #1908 #1909 #1912 #1903). Passage search over MCP no longer holds
a process-wide place while it waits on the writer's endpoint: the passage gate
keeps one search per writer but allows 50 in the process, the search's two
database reads each take a reading place, and the embeddings request has a
30 second deadline (`PASSAGE_EMBED_TIMEOUT_MS`), since an app's call has no run
to stop it. A server change now asks first whenever an index exists, including
a custom URL moved to another origin (localhost to 127.0.0.1 counts), and the
save's reply says when it deleted the index or cleared a carried-over model
name. Index writes and the final "finished" record read the users row
`FOR SHARE` and compare model and server, so a save that lands between the
mid-run check and a write either drops the write or makes it fail with the
model-changed error; the settings save updates that row first, which orders
the two. The embeddings spend hold uses only the embeddings price (unpriced
holds only at a cap already reached), matching how it is recorded. Starting a
full index clears `completed_at`, so a re-index that stops reads "Not finished"
with Continue, which is what the stop reasons already said. Smaller: meaning
search answers an unreadable key with 409 and its own text, the tool error no
longer ends in "..", a stopped search throws an AbortError instead of the
endpoint's error, and the palette drops a meaning result that lands after the
switch back to words.

v4.1.0 review round 3, autosave and chapter labels (2026-11-30,
`fix/v4.1-review-3-autosave`, #1907 #1910 #1914 #1911 #1913 #1902).
`reloadKeepingTyped()` had treated text as saved once its save was sent, so
after a failed save the next reload from another form (the first since load
rewrites every `value={data.x}` field) wrote the old value back and the retry
then saved it. Each form now records the edit count of its newest save that
landed (success or redirect; a validation failure stored nothing), and only
text up to that count is left to the reload; unsent, in-flight and failed text
is put back. The e2e fails Goals' save, saves Details from the same page, and
checks what the retry posts. The two button forms on autosaving pages (token
create, publish tags) now run their `update()` through it too, passing the
form as `landed` on success so a reset form stays empty; wrapping it centrally
in `#lib/enhance` was left out, since it would wrap the autosave forms' own
reloads twice and import autosave-form into enhance, which imports it back.
The Assistant's story outline heads chapters by the app's numbering
(`Chapter 3 "Title"`, `Untitled chapter`), `list_scenes` carries each
chapter's id so two empty untitled chapters can be told apart (the prompts
take a label or an id), the guided pass card shows a chapter's shown name,
and the chapter draft notice says "your chapter" for an untitled chapter
with no live scenes left.

v4.1.0 remaining lows (2026-11-30, `fix/v4.1-lows-1`, #1892 #1893 #1881
#1885 #1896 #1898 #1899 #1900 #1901). Mads chose to number untitled chapters
without gaps everywhere: a regular chapter takes a number only while it holds a
live scene, so an empty one shows "Untitled chapter" in the outline, exports,
editions and the Assistant's chapter names, and `list_scenes` now carries each
chapter's shown label for the MCP prompts. The autosave bug (#1896) was a
Svelte 5 hydration quirk: `remove_input_defaults` clears the input's cached
value in a microtask after hydration, so the next `data` reload writes the
server value over anything typed since load (5.59.2 is unchanged).
`reloadKeepingTyped()` in `autosave-form.ts` records each field's typed value
and, around a save's `update()` or any other reload, puts back a field the
reload itself changed away from it, caret included, when the typing came after
that form's submit; reproduced in e2e with a delayed save and fast typing. A
field the page's code cleared before the reload is left alone.
Passages are now cut by content (a passage of at least half the limit also ends
after a paragraph whose hash picks it, one in four), so an edit near the start
of a scene re-embeds a handful of passages instead of every later one; on 200
dialogue paragraphs the worst case fell from 18 changed passages to 5.
Changing the embeddings server or provider drops the writer's index and its
model; a run that sees the model change mid-way stops without retrying.
Migration 0136 drops the asset-mark trigger from `scene_chunks`, which never
holds asset references. Passage search over MCP got its own call places and a
tighter per-minute budget, so a slow embeddings server does not hold a read
place. A job's spend meter is now built without decrypting the Assistant key,
an index that stops says why on its activity card, and an embeddings
endpoint's error text no longer reaches the chat model. The palette's switch
to meaning search has no test of its own: it only drops a pending text search.

v4.1.0 staging review, round 1, publishing (2026-11-27,
`fix/v4.1-review-1-publishing`, #1889, #1879, #1894). The reading page and
the moderator's edition view dropped their own "1. " prefix, so a chapter
shows only its label, as in print and exports. The Assistant's pattern pass,
Suggest details reads and the chapter draft notice now name an untitled
chapter by its type or number; the SQL form of `chapterLabel` moved from the
attachments to `chapter-sql.ts` for that. Similar stories now need a shared
free-form tag, since a story can keep more genres than it may pick after an
unmerge. EPUBCheck 5.4 reported RSC-011 for the toc landmark, so the nav
document is in the spine with `linear="no"`; the EPUB importer now skips the
nav document, or importing a Codex EPUB would bring the contents page in as a
chapter. Left open: editions number chapters after dropping empty ones, while
the outline and live exports count them, which needs a product decision
(settled in #1898, above).

Embeddings review round 1 (v4.1.0, 2026-11-27, `fix/v4.1-review-1-embeddings`,
#1886 #1887 #1888 #1890 #1891). Readiness, status and estimates now read a
key-free `embeddingsSettings`; only `embed()` and `testEmbeddings()` decrypt,
and an unreadable key becomes `EmbeddingsKeyError`, a failure a retry would
repeat. `embed()` retries only the request and records the meter and usage
once after it. Upkeep that fails in a way a retry would repeat (a 4xx other
than 429, a malformed reply, an unreadable key) hands the universe back like a
capped run, so the writer sees "Indexing stopped" with Continue; a busy or
unreachable server is left for the next sweep. Storing the failure's reason
for the account page was left out: it needs a column, and Test embeddings
already says what the endpoint answers. The sweep takes each writer's
longest-waiting story before anyone's second, oldest change first. The search
index list reloads whenever an embeddings job for a listed universe stops
being tracked, not only one started from the page. The flaky autosave e2e
filled the next field while the previous save's page update was still being
applied (kit reloads the data, then moves focus to the page and back); it now
waits for the save's "Saved." to be drawn again, the last step of the update.

Search by meaning (v4.1.0, 2026-11-27, `feat/embeddings-search`, #1787). There
is no separate universe search page: search is the command palette, so the
meaning search is a Words / Meaning switch there, shown only on a story or
universe page whose universe has a finished index on the current model. The
palette asks for that on open with a GET that sends nothing to a model, and
the paid search runs on Enter alone (Enter on results already shown for the
same text opens the highlighted scene instead). Results are one per scene, the
best of the 40 nearest passages, since a long scene can hold several of the
top passages and would crowd the list. No score cut-off: the nearest are shown
even when weak, because distances differ too much between models for a fixed
threshold. The link opens the scene without selecting the passage, which may
have changed since it was indexed.

Passage search tool (v4.1.0, 2026-11-27, `feat/embeddings-tool`, #1788).
`search_passages` is one entry in the shared registry with a new
`needsIndex` flag rather than a third surface exception: `toolSpecs` and
`mcpTools` leave it out unless the caller says the index can answer, so the
Assistant and an outside app see the same tool under the same rule. The
gateway asks per turn for the turn's universe; the MCP endpoint cannot, since
an app picks the universe per call, so it lists the tool when any of the
writer's universes has a current index and the handler refuses per universe.
A stale tool list or a model change mid-conversation therefore gets a plain
answer, not an error. The query embedding takes the run's meter through the
tool context, the only tool so far that sends a request of its own; a cap
hold surfaces as the tool's answer and the gateway's own cap check ends the
run at the next request. Not added: a hint in the assembled world context
about the tool (the description carries it), and similarity thresholds (the
model gets the score and judges).

Unnamed passages in Suggest details (v4.1.0, 2026-11-27,
`feat/embeddings-enrich`, #1786). The passages found by meaning are modelled
as `ExcerptScene` rows flagged `related` and appended after the scenes, so the
existing part splitter places them (the last part when they fit, otherwise
one more) and the existing per-part mute check covers them; no second
budgeting path. They are capped at a quarter of one part and 12 passages, so
a passage never displaces a scene that names the entity. They never count as
read scenes for the /enrich pass fingerprint, which stays the snippets
request: a passage is only part of a scene. The query is the entity's name,
aliases, summary and details; the entry body was left out to keep the query
about who the entity is. No distance cutoff: distances are not comparable
across models, so the nearest passages are taken and the prompt says they
may be about something else. An entity no scene names still reads nothing,
as before, rather than a read made only of guesses. Any failure of the query
(other than the spend cap, which stops the read as capped) leaves the
passages out instead of failing the read.

Search index for embeddings (v4.1.0, 2026-11-27, `feat/embeddings-index`,
#1785). Two tables, migration 0135: `embedding_indexes` (the writer's choice
to index a universe, and the model its last full index finished with) and
`scene_chunks` (the passages, hashed, with an unsized `vector` column through
a Drizzle `customType`). No vector index: HNSW and IVFFlat need a fixed size,
writers' models differ, and every query is scoped to one writer's universe, so
exact cosine distance is fast enough; a per-size partial index can come later
if a search over a whole instance is ever wanted. The passage text is stored
so the search features can show and send it without re-cutting a scene that
may have changed. Staleness compares each scene's `updated_at` (read as text,
so no microseconds are lost) with the one stored on its rows. The first full
index is the writer's to start, per universe, with an estimate; automatic
upkeep starts only once one finishes on the current model, so neither a
capped run nor a model change re-embeds a large universe unasked; for the
same reason a capped or very large upkeep run hands the universe back. Blank
is decided by one white-space class shared by the chunker and the SQL, so a
scene of no-break spaces is not stale for ever. Upkeep is
not shown in Background jobs, which would otherwise flicker while the writer
types. `vector` columns and the passage copies in `scene_chunks` are left out of
the unused-image sweep: a vector cannot hold an id, and the scene is the
reference for its own images. Deferred: notifying the writer when an index finishes
(the activity card and the account list say so), and indexing on the other
prose paths (split, merge, review accepts, replace) beyond the editor save,
which the sweep covers within five minutes.

v4.1.0, front and back matter (2026-11-27, `feat/chapter-roles`, #849). The
role is a nullable `chapters.role` column with a check on the allowed values
(migration 0134), rather than a scene kind: front and back matter are whole
sections of the book, and every export already works chapter by chapter. One
helper (`chapter-role.ts`) now makes every chapter label, replacing about
fifteen copies of the "Chapter N" fallback, and the Assistant's attachment
search does the same in SQL (the ordinal counts only chapters with no role).
Numbering is still by place in the list being shown: the live outline counts
empty chapters, a published edition (which drops them) does not, as before.
(Superseded by #1898: numbering is now without gaps everywhere, see "v4.1.0
remaining lows".)
In EPUB the vocabulary has no term for an author's note, so it is marked
`frontmatter` or `backmatter` by where it sits; front matter is the opening
run of dedication, foreword, acknowledgements and author's note, and the body
landmark points at the first section after it (a prologue is body). An
edition only stores `role` on a role chapter, so editions and their tests keep
their old shape. The AO3 import's "Chapter N: title" note names were left
alone: they number AO3's chapters, and import never guesses roles.

Embeddings model setting and adapter (v4.1.0, 2026-11-27,
`feat/embeddings-setting`, #1784). The embeddings model lives under an
`embeddings` key in `users.llm_config` rather than in new columns, so no
migration: the Assistant's saves merge at the top level and leave it alone,
and its own save replaces only that key. It has its own provider, endpoint
and key, since a writer on Claude has no embeddings endpoint to share, and
it obeys the Assistant's kill switch, which promises nothing reaches a model.
Presets are OpenAI and Voyage AI plus a custom endpoint; Voyage's
`/v1/embeddings` takes the OpenAI request body and answers in the same shape,
except that its usage has only `total_tokens`, which the adapter reads when
`prompt_tokens` is missing. That is from Voyage's API reference as known
when this was built; neither its docs nor a live call could be reached from
the build environment, so the first real Voyage key should confirm it. The adapter sends no `encoding_format` or
`dimensions`, which not every server accepts. Model discovery was left out:
`/v1/models` lists chat models too, so the writer types the name. A Test
connection is not logged, like the Assistant's. `isTransientFailure` moved
from the gateway to `retry.ts` so `embed()` can share it without importing
the gateway, whose tool registry a later passage search tool would import
`embed()` from.

Similar stories (v4.1.0, 2026-11-27, `feat/similar-stories`, #1444). One
query in `similarStories` (`src/lib/server/browse.ts`) over `story_tags`, since
there is no `publication_tags`: tags and genres are live on the story, which is
what the reading page already shows. Candidates reuse
`listedInBrowseCondition`, so moderation, opt-outs and the listing rules stay in
one place, and the book mapping moved into a shared `toBooks` used by Browse
too. The issue's log weight falls to zero for a tag on every listed story and is
small on a tiny instance, so the minimum is 0.5 with genres at 0.15 each (three
genres alone stay under it; superseded by #1960, where the shared tags alone
must pass 0.5 and genres only rank the matches). The remembered adult choice lives in localStorage,
so the server renders without adult work and the page refetches from a small
endpoint with `adult=show`; a confirmed adult story's page includes adult work
from the server. Browse's only cache is the on/off setting, so nothing here
needed invalidating. No per-edition cache: the query gathers every listed story
once per page load (for the count and to keep matches listed), and reads the
labels of only the stories that share one, through the `story_tags_tag` index.

v4.0.0 staging review, round 14 (2026-11-26, `staging/v4.0.0`, #1871).
The loop's last round: every area found only lows, after content limits had
turned up a medium in each of rounds 4 to 12. The lows were fixed before the
staging-to-main merge, as Mads asked: stale moderation undo actions now match
the takedown or block they were shown to the microsecond, the guided pass
card got its first tests (Playwright, loading the card in a frame with a fake
host), and estimate notes compare figures to the cent as they are shown.

v4.0.0 staging review, round 13 (2026-11-26, `staging/v4.0.0`, #1868,
#1869). The first round in which content limits turned up only lows. The one
medium was older than the branch: the review window called its estimate the
cost "to send" and then added the replies again, though the figure already
held them. Lows covered stale moderation actions (a Browse removal on a
report already closed, a reader thanked for a report that was not filed),
the guided pass card's refresh message, and help on the apply permission.
Two corrections to older entries here: the CI collation check (#1806) starts
from the previous release's last migration (0096 for 3.22), not from 0130;
and 0131 runs again after any pre-4.0 dump is restored, rebuilding indexes
again only on a database the old image created.

v4.0.0 staging review, round 12 (2026-11-26, `staging/v4.0.0`, #1865,
#1866). The content limits form skipped its warning-list check while a save's
own refresh ran, so a change made in that window could outlive a failed save
and go out under the new list. The `refreshing` early return is gone: the
check always runs, sparing only the save in flight and an outdated save whose
refresh is landing. The draft copy now shares the save's savepoint relock
(`lockUntilSettled`). Moderation, connected apps, usage help and self-hosting
had lows only. Mads chose to hide titles a moderator may not open.

v4.0.0 staging review, round 11 (2026-11-26, `staging/v4.0.0`, #1860 to
#1863). Content limits again: an outdated answer that came back after the
warning list moved left its change in place, so a queued save sent it with
the new list's fingerprint and the server took it. The outdated case is now
handled like a failure when the list moved. The total on the usage page no
longer says "at least": cached tokens and provider-wide read rates mean the
priced part is not a floor. Admin lists hide titles of editions a moderator
may not open (preview-only and trashed stories), the option recommended to
Mads; if he keeps the old behaviour this is a revert of one commit. The CI
upgrade check gained the duplicate-row case for 0131.

v4.0.0 staging review, round 10 (2026-11-26, `staging/v4.0.0`, #1857,
#1858). The medium was the round 9 change meeting renames: a story's choice
is written to the merged entries' keys, but the save locked only the posted
warning, so a rename of a merged entry slipped between. The save now
share-locks the merged entries too and rereads until the set is stable; a
racing save comes back outdated. Removed merged entries are carried apart
from the fold so a new choice still overwrites them, and a story save no
longer reads the universe at all. Skipping the list-change effect while a
save is in flight was rejected: a failed save could then resend an old pick
against the new list, so the effect keeps only what the save carries. Mads
chose to keep looping after ten rounds.

v4.0.0 staging review, round 9 (2026-11-26, `staging/v4.0.0`, #1854,
#1855). The medium was in renaming a warning: the slug was read outside the
transaction, so a double submit moved limits a second time and erased
"Write freely" keys. The rename now locks the tag row and the move only
touches rows that still have the old key. A story's choice now applies to
the entries merged into the warning it sees, so it can beat its universe
there, and removed merged entries stop counting. After a refused save, a
changed warning list drops the unsaved limit picks with a note rather than
saving them later against merges the writer never saw. A card accept that
waited rereads the grant's permissions.

v4.0.0 staging review, round 8 (2026-11-26, `staging/v4.0.0`, #1851,
#1852). The medium was the round 7 queue: a save refused as outdated cleared
its limits from the changed set, so the save queued behind it said "Saved."
and the limit went quietly back. A refused limit now stays marked until a
save stores it or the writer sees the notice. Undo of a merge keeps a story's
own "write" and does nothing for a removed survivor; it and rename lock rows
in id order. Moving `saving = false` after the refresh was tried on paper and
dropped: a pick during the refresh would then be queued behind a refresh that
writes the old value back, so picks made then are put back instead. The usage
total is a tested helper and says "about" when any count is an estimate.

v4.0.0 staging review, round 7 (2026-11-26, `staging/v4.0.0`, #1848,
#1849). The one medium was the content limits form again: after an outdated
save the select kept the unsaved value, so the selects are now rebuilt from
what is stored when the warning list changes, and the form saves one at a
time so a slower earlier save cannot land last. Undoing a merge narrows rows
that had "write" while a merged key said "avoid", but skips stories that only
inherit, so they keep following their universe. Leaving the page after a
refused save is not held; that is the shared autosave helper's rule for every
form, so it stayed. A takedown now records the newer edition the moderator
saw by id, and reports recheck that readers can still open the edition.

v4.0.0 staging review, round 6 (2026-11-26, `staging/v4.0.0`, #1845,
#1846). Every round had found another stale-page hole in content limits,
because the preferences form autosaved every limit select with any other
field. The form now posts only the limits the writer changed on the page,
with a fingerprint of the warning list it was built from (each live warning
and its merged slugs); the save recomputes it under the tag and row locks and
leaves limits alone on a mismatch. Merging a removed entry is refused. A
report's unlock is tied to the takedown that closed it by `taken_down_at`
equal to the report's `resolved_at` (same transaction), so takedowns and
restores from before 0130 and 0133 no longer unlock anything. 0131 now
rebuilds whenever the recorded collation version differs from the server's,
and keeps the old version when it had to skip a table. Playwright runs
locally with the preinstalled Chromium through a config that sets
`launchOptions.executablePath`; the export steps of the core flow need asset
storage and fail without it.

v4.0.0 staging review, round 5 (2026-11-26, `staging/v4.0.0`, #1840 to
#1843). The preferences form now shows each warning's limit folded within its
row, so a limit that came from a merged warning is visible and can be
changed: a different choice is stored and clears that row's keys for the
merged warnings, while an autosave of the shown value changes nothing (taking
the brief's "clear on save" literally would have let any autosave loosen a
merged avoid). Undoing a merge copies the survivor's avoid onto the unmerged
warning where it has none, so an undo only narrows. Takedowns get their own
date (`taken_down_at`, migration 0133; older rows fall back to `removed_at`
at read time rather than a backfill). A guided pass card accept is labelled
"Accepted in <app>" on the revision, so History tells it apart from one made
in Codex.

v4.0.0 staging review, round 4 (2026-11-26, `staging/v4.0.0`). Content
limits on a merged warning now fold at read time instead of being copied at
merge: each live warning takes the limits of every warning merged into it,
story over universe per slug, and avoid wins. Copying lost a save that landed
after the merge and could let a story's "write" on the survivor beat a
universe "avoid" on the merged-away one. Renames still move the keys, which
never widens a limit. Run keys record limits by tag id. Rolling back 4.0.0 is
now a copy of the database volume taken before the update, since a dump
restore leaves the reindexed job-queue indexes behind. The guided pass card
needs Leave suggestions as well as Apply, and spend is metered at the provider
a request went to. Kept as is: the card still works through a resolved note,
as the in-app pass does; 0131 skips tables owned by another role with only a
warning (bundled installs own every table); and pattern runs capped before
4.0.0 restart once after the upgrade, since their key now counts preferences
and style notes.

v4.0.0 staging review, round 3 (2026-11-26, `staging/v4.0.0`, #1828 to
#1833). A moderator now reads an edition only when it is the current edition
of a shared story, has an open report, or has a report closed by a takedown
that still holds; a takedown alone no longer unlocks a private edition, and
takedown refuses an edition the moderator may not read. Restore lifts the
whole takedown. Avoid wins on warning merges as on renames. An out-of-date
preferences form saves everything but content limits and says so, rather
than refusing (which lost typed notes). Review run keys record limits by
slug. Editions published before 4.0.0 never recorded description images in
`publication_assets`; no backfill, they load once the author republishes.

v4.0.0 staging review, round 2 (2026-11-26, `staging/v4.0.0`, #1823 to
#1826). Content limits are keyed by warning slug, so a warning rename now
moves them in the same transaction, never widening one. A preferences form
opened before a merge or rename posts a warning key that is no longer live;
such a save is refused with a reload message when it would clear or widen a
limit, rather than answering Saved and dropping the choice. Rollback after
4.0.0 restores the recorded backup key with the earlier Codex, then drops
the vector extension and reindexes. Migration 0131 was left untouched (its
comment about Postgres warning on a later collation change does not hold for
databases first made under musl; SELF-HOSTING says to keep the image tag
pinned instead).

v4.0.0 staging review, round 1 (2026-11-26, `staging/v4.0.0`, #1817 to
#1821 and the lane lows #1812, #1814, #1816). Five reviewers split by area
(database, moderation, preferences, spend, MCP card). The review run's
settings key now also covers feedback, reasons and content limits, each only
when set so a run keyed before keeps its key. An untick of "List in Browse"
is always saved, since delisting is always safe; only a tick waits for Browse
to be on. A warning merge now carries only "Keep it off the page" limits,
since carrying "Write freely" widens what the Assistant writes. Databases
created under musl keep no recorded collation version (`REFRESH COLLATION
VERSION` refuses to go from none to one); left as is, a superuser can record
it by hand. The notes fence still passes two-hyphen runs on purpose (#1816).

v4.0.0 lane follow-ups (2026-11-26, `staging/v4.0.0`, #1794, #1795, #1798,
#1799, #1806, #1807). The Browse setting cache stays (the root layout reads it on
every page), but the two places that act on it, the story settings save and
the admin page, now read it fresh, and the save only takes the box when the
form showed it (a hidden `browseBox` field), so neither a stale process nor a
stale page drops or clears an author's "List in Browse" choice. Pages elsewhere can still show or
hide Browse for up to a minute after a change; LISTEN/NOTIFY was not worth it
for that. A stream that dropped before `message_delta` now bills the
`web_search` calls it saw, marked estimated. The fandom count's subquery got a
partial index on `universes.fandom_id` (migration 0132). The card's lock-wait
test uses the default two-second lock timeout, like the staging dispatch test,
rather than threading test-only timeouts through `callMcpTool`. #1806 added
the "Old database image upgrade" CI job (`.github/scripts/collation-upgrade.sh`):
a volume migrated to 0130 under the old Alpine image is opened by the pgvector
image, where amcheck must find broken text indexes before migration 0131 and
none after. It checks the breakage first so the job cannot pass vacuously.

Moderation polish (v4.0.0 lane 4, 2026-11-26, `staging/v4.0.0`). #1539: the
admin form banners use `.status-banner.error` with `role="alert"` (and `.ok`
with `role="status"`) instead of inline colours, across the whole admin area
since the inline style was copied into every section; tag and list actions now
say what they did. #1538: Take down moved into the shared moderation actions,
so Published and Reports refuse an edition already down with the same words;
the confirm for a replaced edition says the newer one comes down too; Dismiss
asks first; removing a merged entry says its stories keep the survivor;
renaming or merging into a removed entry names it and says to restore it, and
the add box lists names that match removed entries apart; FandomSuggest reads
out its result count, including none; "Stay off Browse" has a Save button
without JavaScript. The `/admin?section=published` redirect was already gone.
#1791: the image route serves a moderator the images of an edition they may
read on its moderation page, with `no-store`. #1797: the overview count and
Published share `currentNotTakenDown()` (its own module, so the admin script
does not pull in publish.ts). #1800: `readable` checks the story owner as
`publicEdition` does. Tests for #1796 and the trash case.

Assistant preferences polish (v4.0.0 lane 6, 2026-11-26, `staging/v4.0.0`).
#1553: a story's settings show the universe's (or standalone default's) notes
read only below its own, and a `useUniverseNotes: "no"` key in the same JSON
stops them standing in for blank story notes; only the story's own key counts.
#1802: a content limit on a warning merged away now carries to the survivor
at merge time (in `mergeTag`, for stories and universes, without touching
`updated_at`) where the survivor has none: the merged warning's own limit, else the more
careful of the hidden ones merged into it earlier; old keys are not pruned, so an undone merge or a restored warning
keeps its limit, as tag rows do. The house style and content limit lines no
longer say "for this story" (an MCP prompt can name only a universe); the
continuity confirm stage and its MCP brief state the reasons choice; a
universe select keeps a stored value that equals the default instead of
showing blank and clearing it on the next autosave. #1566: the notes fence
drops invisible characters and treats dash lookalikes as hyphens before
spacing out runs (prompt only, stored notes unchanged). #1554: scene review
already read the settings once per run; the estimate now does too.
`checkBookFit` still reads its own (one call per page). #1568: the small
uppercase legend is the shared `.field-set`. #1803: the blank-choice label
moved to `inheritedLabel` with unit tests, plus tests for draft defaults, the
import round trip of the new keys and the empty-reply mark per length.

Assistant preference choices (2026-11-26, v4.0.0 lane 5, `staging/v4.0.0`).
#1778 to #1782, the rest of #1344, built as more keys in the existing
`assistant_preferences` JSON, so no migration: how much a default review
points out, reasons on suggested edits, one summary length for scene and
chapter summaries, arcs and recaps (Mads chose one switch over one per kind),
a default draft length, and a content limit per entry of the admin's content
warning list (Mads chose that list over a fixed one, so Browse and the
Assistant share it). Warning limits are stored by slug and named from the
live list at read time, so a removed or merged-away warning drops out rather
than being followed. The summary length is kept out of the fingerprint of
chapter summaries and arcs, as the language already was, so changing it marks
nothing out of date and starts no spend; summaries take the new length when
next written. Export lines now split at the last colon, since a warning slug
may contain one.

pgvector required (v4.0.0, 2026-11-26, `staging/v4.0.0`, #1783). Mads
chose to make pgvector required in the major release rather than optional, so
the embeddings work in v4.1.0 (#1784 to #1788) can rely on it. The shipped
database image moved from `postgres:18.6-alpine3.24` to
`pgvector/pgvector:0.8.7-pg18-trixie`, since pgvector publishes no Alpine
image. That switch is not just an image swap: Alpine's musl and Debian's glibc
sort text differently under `en_US.utf8`, and an existing volume opened by the
new image had out-of-order text indexes (checked with amcheck on a database
migrated to 0127 under the old image). Migration 0131 detects that case (the
database records no collation version while the server reports one, which is
what a musl-created database looks like under glibc) and, after creating the
extension, reindexes every table the role owns; databases created under glibc
skip it, unless their recorded collation version differs or they sort with C
over a real locale. `ALTER DATABASE ... REFRESH COLLATION VERSION` cannot run from a NULL
version, so the version stays unrecorded; the migration runs once anyway. The
migrator checks `pg_available_extensions` first so a server without pgvector
stops with directions instead of a bare Postgres error, and a refused
`CREATE EXTENSION` (pgvector is not a trusted extension) is reworded the same
way. Review found that a restore dropped `public` with the extension in it, so
a role that is not a superuser could never restore again; the restore now
empties `public` but keeps its extensions, and leaves out
`COMMENT ON EXTENSION`, which only the extension's owner may run. Building pgvector into
our own Alpine image was the alternative; it would have kept the sort order
but meant publishing and maintaining a database image.

Guided pass card in the AI client (v4.0.0, 2026-11-26, `staging/v4.0.0`,
#1362). An app with the new `apply` permission can show the guided pass over
one of its pattern notes as an MCP App: `open_guided_pass` returns the pass
and the client loads the card page (`ui://codex/guided-pass.html`, plain
HTML and script, no bundle: the MCP Apps message protocol is a handful of
postMessage calls, so the 540 KB `@modelcontextprotocol/ext-apps` bundle was
not worth adding). `decide_suggestion` is the card's Accept. `apply` is never
ticked for the writer, even when the app asks for it. The hard part is that
the client, not Codex, decides who calls a tool: `visibility: ["app"]` hides
the accept from a client's model, but a client that does not know MCP Apps
lists it to the model like any other tool. So the accept also needs a card
key for that edit and its wording, sent in the result's `_meta` (which clients pass to the card, not the
model) and the stamp of the wording shown. That narrows it; it cannot prove a
person pressed the button, which is why the permission is off by default and
the help says so. The in-app re-read after an accept is left to the app's
own model (it can stage a follow-up), and Skip stays in the card. The tools
are not in the Assistant registry, so the shared-toolbox exception is listed
in `assistant.md`.

Moderation actions (v4.0.0 lane 3, 2026-11-26, `staging/v4.0.0`). Restore
and Allow in Browse now record the moderator and time (#1531, migration 0130):
plain columns beside the existing `removed_by` and `browse_blocked_by`, keeping
only the latest restore or allow, rather than a moderation log table, since
nothing yet needs the full history. The Published page lists current editions
an account deletion hid, with a pill and the Take down button (#1529), and a
moderator can read an edition at `/admin/published/<id>`, linked from
Published and the report queue (#1530); an edition of a story made private or
trashed opens there only once taken down or reported, so withdrawn work stays
unread. Inline images there loaded only while the edition was public; lane 4 widened
the image route for moderators (#1791).
Route-level tests cover the moderation actions and both orders of a publish
racing a takedown (#1775), and design.md now names Remove from Browse in the
report queue (#1777).

Usage cost and spend (v4.0.0 lane 7, 2026-11-26, `staging/v4.0.0`). #1520:
each usage row stores the model's price as jsonb (migration 0129) when it is
recorded, and the account page prices from it, falling back to the current
list only for older rows; the 30-day sums group by price as well as model and
provider, so rows sent at different prices are priced apart. A price, not a
computed cost, so the cache rates stay in one place. #1555: Anthropic's search
fee ($10 per 1,000) is a constant in `assistant-cost.ts`, counted in every cost
and pinned on the stored price of a row that searched; the cap reserves it for
`WEB_SEARCH_MAX_USES` searches per searching request. #1560: the API has no
per-search result size limit and reports usage only when a request ends, so
the 10k allowance stays (Mads); each searching request logs
`assistant.usage.search` with its reported input against the room held, to
tune it from data. #1567: the over-cap note names the longest scene and says
"or sooner", the legacy queue cleanup moved to `src/worker/legacy-queues.ts`
with a test, and the continuity over-cap case has a test.

Browse performance (v4.0.0, 2026-11-26, `staging/v4.0.0`). The Browse
setting is cached in process for a minute like the asset storage settings, and
a save clears it (#1769). The admin sections already loaded published editions
only on their own page since bug round 5 (#1770). Migration 0128 adds the
partial index `publications_browse` on (published_at, id), both descending
with nulls first to match the ORDER BY, where the edition is current and not
taken down (#1771). EXPLAIN on 60,000 editions showed the index was ignored at
first: the `s.owner_id = p.owner_id` guard, as a join equality, made the
planner guess about 40 rows instead of 20,000, so it sorted everything. The
guard is now wrapped in coalesce, which keeps it but stops the misestimate, and
the page cursor compares published_at as a timestamp so the index serves later
pages too. The first page went from about 20 ms to about 1 ms there.

Bug round 5 (2026-11-25, `staging/bug-fixes-5`). The 17 open bug issues
(#1523 to #1571, less #1550, which shipped with #1572) were fixed in five
lanes, then reviewed by four fresh area reviewers per round (Browse and public
pages, moderation, tags, export and import with the Assistant) until a round
came back clean; every round's lows were fixed too, not just filed. Decisions
taken on the way: public pages and EPUBs load only Codex-uploaded images and
turn any other image into a link with its alt text (#1570, #1594), and the
writer's own story EPUB follows the same rule because EPUB 3 forbids remote
images; story tags split on commas but fandoms, aliases and keywords do not,
since list names contain commas (#1540, #1599); a remembered adult choice
applies when Browse loads, with links built from it and a `beforeNavigate`
guard so in-app navigation fetches the filtered page once (#1571, #1595), while
a full page load still costs one unfiltered render, as that needs a cookie to
avoid; warning ids are frozen on each edition so hiding a warning survives a
rename or merge, older editions keep matching by name (#1596, no backfill,
since guessing ids from names is what broke); a tag merge lands on the survivor
and takes the source's merged entries with it, and migration 0125 flattens old
chains, picking the oldest entry of a loop as survivor and pointing anything
more than 8 steps away straight at the survivor (#1524, #1597); a tag merged
into a removed tag is skipped and reported like a removed one (#1644). Account
deletion marks every edition when it is scheduled, so a cancelled deletion
keeps them down until the writer republishes (#1528, migration 0124). The
story export now carries chapter summaries, story settings (style notes,
Assistant notes, language, preferences) and description images (#1547, #1614,
#1644); an Assistant-written summary is marked `summary-by: assistant` so it
stays refreshable after import (#1643). On import, two notes that match one
entity are combined rather than one being dropped (#1615), and bodies keep a
first-line indent (#1616). Capped review runs are keyed on the settings their
prompts actually read (language, preferences, the native language only when
hinted, and style notes for wording passes; #1552, #1625, #1648); a run reads
those settings once and uses them for every scene, and a same-job retry whose
stored key no longer matches starts the run over, re-reviewing scenes the
first attempt did, since keeping either key would mix settings (#1658).
Later rounds moved document conversion (EPUB, DOCX, AO3) into a worker thread
with a 30 s limit, after a 5 MB flat chapter took 28 s of blocking Turndown time
(#1693, Mads's call to fix it in this round); before Turndown, nesting deeper
than 64 elements is refused and output is capped at 25 MB (#1685). The depth is measured on the tree Turndown's
parser (domino) builds, parsed once and handed to Turndown, after three review
rounds found markup a hand-written tokenizer scan read differently (#1724);
domino's parse is quadratic in depth, so it stops once 131 elements are open. Settings
autosave now posts Details by id so a field saved during a rename lands
(#1667), keeps the page on a failed save and holds navigation until a retry
succeeds (#1681, #1692), and an id address redirects to the slug (#1691).
That hold now covers a same-route `goto` such as the command palette (#1709)
and a Back or Forward press, which is replayed with `history.go` (#1710).
Autosave forms post to an absolute action built from kit's `page.url`
(`ownAction`), because during a held Back press the address bar already shows
the target and a relative `?/action` saved one story's settings into another
(#1721, reproduced end to end). Import limits closed in rounds 8 to 12: a
10 MB cap on the Word XML parts mammoth reads, found through relationships
on names normalised the way JSZip does (#1712, #1725, #1733), the embedded
style map dropped (#1736), AO3 detected before converting and capped per
chapter (#1714), self-closed non-void tags in EPUB bodies closed before
parsing so page-break markers no longer read as deep nesting (#1735), zip
entries kept on a null-prototype map (#1741), and the worker capped at no
more heap than Node's own default (#1742, #1743).
Lessons: two
review rounds found a server-blocking import (a backtracking trailing-space
regex, #1641, then quadratic note combining, #1661, fixed with the AO3 wrapper walk), both introduced by
earlier fixes in the same round, so any import change now gets a timing test
with a large input; and a migration added in a round can be edited in place
while unreleased (#1642) rather than stacking a second repair.

Settings text boxes render their stored text on the server (2026-11-25,
#1683, `staging/bug-fixes-5`). Svelte renders `<textarea defaultValue>` empty
on the server, so the boxes showed empty until the page loaded, and text typed
into one in that window replaced the stored text on its next save. They
now use `value` read once with `untrack`, keyed by the story or universe, so
the text is in the server HTML and a refresh after a save still cannot write
over newer typing. Inputs keep `defaultValue`, which Svelte does render.

Repairing the account-deletion flag on old editions (2026-11-25, #1630,
#1642, `staging/bug-fixes-5`). Migration 0124 added
`hidden_by_account_deletion` with no backfill, so 0127 sets it on the editions
an older deletion hid: every edition down without a takedown reason, and every
edition of an owner whose deletion is still pending (one taken down while or
before the deletion was pending carries a reason, so the first rule misses it).
A deletion cancelled before the upgrade left nothing behind to tell its
editions from ones a moderator took down, so a later restore of such an
edition puts it back up.

Assistant preferences gets its own settings item (2026-11-25, #1548,
`feat/assistant-preferences-item`). Story and universe Details had grown to
about 20 fields once the preferences form (#1344) joined them. A two-column
layout was mocked first: in two columns the fields stack, the preferences
column stays long, and the page got only about a quarter shorter, so Mads
picked a separate sidebar item instead, per the design-system rule for
independent groups. The item shows on the same condition the form did
(the Assistant set up, or connected apps on) and its page 404s otherwise.
Details now uses `FormStatus` for its save message on both pages, and the
component renders one h2 heading at both levels. On Mads's ask the same PR
moved Details (story and universe) and Assistant preferences to the autosave
pattern the other settings pages use (#1573): a choice saves at once, a text
field on blur, and a focused field is flushed before leaving the page. The
universe's known-setting picker writes a hidden field from script, which
fires no change event, so a pick or an unlink submits the form itself, and
its search box is left out of the autosave. A review of that change found
writer-trust gaps, now fixed with tests in `e2e/settings-autosave.spec.ts`:
kit's focus reset after every successful save took focus from the text field
the writer had moved on to (keepEditorFocus in `#lib/enhance` now hands it
back to inputs, textareas and selects, not only editors), and the reset's
blur fired a change that saved half a word (autosubmitForm now skips a text
field whose focus is being restored and saves it on its next real blur).
Text fields use `defaultValue`, so a refresh never writes over a field the
writer has typed in again. A rename's redirect is followed with
`goto(..., { reset: false, replace: true })`, so the next field keeps focus
and saves to the new address, and leaving by a link with an unsaved rename
saves the rename first and then goes on to the target at the new address
(also while the rename is still saving, which is the usual case for a mouse
click, since the link takes focus on mousedown). A field held back by a reset
saves once on its next blur, not once per held change, and number and date
fields are held back like text ones.

Staging review of the language setting and Assistant preferences, round 8
(2026-11-24, `fix/llm-staging-review-8`, into `staging/llm-issues`). Round 7's
over-cap warning looked only at the largest scene, but every reviewer request
may search, the continuity survey and the habits survey included, and a
whole-book habits request is far larger than any scene. The estimate now
takes the largest request of each part (scene, survey chunk, habits survey,
via the new `patternSurveyMessages`), counts it the way the gateway does
before sending (`ceilingPromptTokens`, UTF-8 bytes / 3, with the persona and
tool specs), and returns `overCapAt` for the first part in run order (habits,
scenes, continuity) whose request alone would pass the cap; the modal names
that part. The displayed token figure still uses chars/4. A text read now
stores the /enrich fingerprint only when the pass would read at least one
scene, so a whole-book read of an entity with no mentions no longer marks it
unchanged. Each legacy queue deletion has its own try/catch. Narration
"Other" is left out of the check-mode house-style line, since flagging text
that strays from "narration other than first or third person" flagged every
chapter of a story that alternates; writing and the chat keep it. User-facing
text says "Look for habits that repeat in the prose" instead of "pattern
pass" (the connected-app prompt keeps its "Pattern pass" title), and the
reviewing help links Connected apps to its own page.

Staging review of the language setting and Assistant preferences, round 7
(2026-11-24, `fix/llm-staging-review-7`, into `staging/llm-issues`). The
story chat's frame used the prose language rule ("Write in X"), so a writer
who typed in Danish about a British English story got English answers,
where before the setting the chat answered in the writer's language. The
frame now carries `chatLanguageRule`: prose, passages and suggested edits in
the story's language, answers in the language the writer uses. The notes
fence no longer cuts a hyphen run to one ("scene breaks are written as
---" read as "-"); it spaces each run out ("- - -"), keeping its length
with no two hyphens adjacent, so the "---" markers stay unforgeable. With
every pattern kind left alone, the survey's fallback line no longer gives
the left-alone habits as examples; it asks for any habit not listed to
leave alone (the unset prompt never reaches that line). The review estimate
returns `overCap` when web search is on and the cap's room for the largest
scene's first request (`capCeilingUsage`, now shared with the gateway) is
already over the cap, and the review modal says the run will stop at its
first scene until the cap is raised. The worker logs, rather than dies on,
a failure deleting the legacy queues. Connecting-apps help now says apps
see each story's language, preferences and notes, and the House style
group has a one-line hint.

Staging review of the language setting and Assistant preferences, round 6
(2026-11-24, `fix/llm-staging-review-6`, into `staging/llm-issues`). Round 5
hid the preference forms unless the Assistant tab was on, but connected apps
(a separate account switch) still get the preferences through the MCP prompts
and `list_stories`/`list_universes`, so a writer with only apps on could not
see settings that applied. The loads now pass `assistantPreferencesShown`
(`#lib/server/assistant-preferences`): the tab on, or external access on for
both the instance and the account. A save now changes only the keys the post
carries, merged in one jsonb statement (`||` then `-` the cleared keys), and
keeps the notes when their field is missing; a blank select still clears its
key. Saving no longer drops note lines that read as a framing line (which
also missed a marker with more text on its line), so the stored notes are
what the writer typed apart from line ends and null characters. Instead
`habitNotesLine`, the one place that fences the notes for review, the
pattern pass and the chat, cuts every run of three or more hyphens to one,
so nothing in them can match a marker in any case, spacing or position. The
MCP list tools still return the stored notes as data. A trashed scene's id reads as nothing set in `sceneLanguage` and
`workPreferences`. The round 4 note on the search bound was corrected to say
the code prices the whole bound at the cache-write rate.

Staging review of the language setting and Assistant preferences, round 5
(2026-11-24, `fix/llm-staging-review-5`, into `staging/llm-issues`). Merged
`main` (#1545, migrations 0115 to 0120) into the branch: staging's three
migrations were dropped and regenerated after main's, with the same additive
DDL, as `0121_assistant-usage-provider`, `0122_language-setting` and
`0123_assistant-preferences`; local databases that ran the old numbering need
a reset. The search loop's cache-write bound from round 3
(`searchingCacheWriteTokens`) assumed a token is written to the cache at most
once, but the cache markers sit on the system block and the last user block,
so every round resends the prefix and a missed lookup writes it again. The
whole multi-round input is priced at the write rate again: for a 20k prompt
and a 4k reply, 686k tokens written, where round 4 had 106k written plus 580k
plain. A job held at the cap now asks for a higher cap first (rather than
offering a plain rerun) when the held request alone could cost more than the
whole cap (`SpendMeter.hold(overCap)`, `spentFields().overCap`), since a rerun
would stop at it again; the help says so for a run that stopped before it
spent anything, too. The Assistant preferences forms are hidden where the
Assistant is not available, like its models section, and their hints say the
chat in a story uses the habits left alone and the notes. The chat's story
frame adds the narration-only clause for tense and narration that check mode
has. A lore-only review's pattern tool line no longer drops the habits left
alone from its examples. The notes' framing lines are matched ignoring case
and runs of whitespace. A review capped under the old scope key
`full:<story>` (written before v3.21.3) is no longer adopted after this
release, so running it again starts over and reviews its done scenes again.

Staging review of the language setting and Assistant preferences, round 4
(2026-11-24, `fix/llm-staging-review-4`, into `staging/llm-issues`). The
search loop's bound (`searchingPromptTokens`) counted each search's results
only in the rounds after it, which assumed one search per round; nothing
holds the model to that, and five searches run together in the first round
put all their results in all nine later rounds. It now counts every search
in every round after the first: for a 20k prompt and a 4k reply, 686k tokens
of input rather than 586k. (Round 4 priced that as 106k written plus 580k
plain; round 5 found a missed cache lookup writes the prefix again, and the
code now prices the whole 686k at the cache-write rate.) The 10k per-search ceiling assumes what dynamic filtering adds (the
filtering code and its output) stays within it, and the comment says so. A
review-thread reply that may revise its pending suggestion now carries the
language and the house style in write mode, and the unset-language fixture
holds the reply with and without a suggestion (generated from `origin/main`
in a worktree). The chat's story frame also carries the habits to leave
alone and the writer's notes, fenced as in review, so the chat gets what a
connected app gets from `list_stories`. On a story's preference form the
blank choice of a house style the universe leaves unset reads "Use the
universe's: Not set" (or "Use the standalone default: Not set"). The help
says what to set "Native language" to without the ambiguous "it". The
review modal's legend style and the preference form's differ (spacing and
weight), so they were left as two rules.

Staging review of the language setting and Assistant preferences, round 3
(2026-11-24, `fix/llm-staging-review-3`, into `staging/llm-issues`). The
spend cap's bound for a request that may search no longer prices the whole
multi-round input as cache writes: across the server loop a token is written
to the cache at most once, so only the final conversation (the prompt, five
searches at 10k tokens, and nine replies) is priced at the write rate, and
the rest of the ten rounds at the plain prompt rate, not the cache-read rate,
since a read is not guaranteed (`searchingCacheWriteTokens`). For a 20k
prompt and a 4k reply that is 106k written plus 480k plain, against 586k
written before (580k plain since round 4 counts every search in every later
round). Claude's per-search fee is still left out, as the help says.
The review estimate leaves searches out and now says so, with the cap's
extra room, when the gateway would search (`webSearchAllowed`, now
exported). A capped job that spent nothing tells the writer to raise the
cap before running it again (`capContinueAdvice`), since a rerun stops at
the same request. Round 2 had hidden a standalone story's inherited
preferences while the prompts still used the standalone universe's; the
form shows them again, worded as "Use the standalone default", the
standalone universe's settings page calls its form the defaults for all
standalone stories, and the language select uses the same wording. The
inherited choice now reads "Use the universe's: Past" rather than nesting
parentheses, and plain "Use the universe's" when the universe has not set
it. The details forms leave the stored language alone when a post lacks the
field. The MCP pattern brief and the pattern re-read (which stages a
follow-up edit) carry the house style in write mode. The unset-language
fixture gained the MCP `rewrite` and `continuity-review` prompts, generated
by running `buildMcpPrompt` in a worktree of `origin/main`.

Staging review of the language setting and Assistant preferences, round 2
(2026-11-24, `fix/llm-staging-review-2`, into `staging/llm-issues`). The
chat in a story now gets the story's language and house style (write mode),
as a connected app already did through `list_stories`: the help told writers
to move "British or American" out of style notes into Language, which took
the convention away from the chat. The lines sit in the story frame, but only
when the caller passes `writingRules` (only the chat does), since the
review, draft, `/write`, pattern and recap surfaces that share the frame
state them in their own task message, and a review needs the house style in
check mode, not write mode. No output whose staleness is its request hash
(arcs, chapter summaries, enrich) uses the frame, so no hash changed. With
nothing set the frame is byte-identical; the unset-language fixture now holds
it. In check mode a set tense or narration applies to the narration only, not
dialogue or quoted thoughts. `storyPreferences` in
`#lib/server/assistant-preferences` became `storyAssistantPreferences`, so it
no longer shares a name with the editor's `storyPreferences` (whose
arguments run the other way). A standalone story's preference form no longer
offers the universe's settings, and the unused `review` and `pattern` flags
on `HABIT_CHECKS` are gone. Help: the editor spell-check override applies
only with no story or universe language, the native-language hint names the
passes that use it, and the spend cap's web-search allowance is said to be
several times a request's size.

Staging review of the language setting and Assistant preferences, round 1
(2026-11-24, `fix/llm-staging-review-1`, into `staging/llm-issues`). A story
made from a saved draft now carries the language, preferences and notes, as
it already did the style notes and the mute. The story reads behind the
prompts use `storyIsLive()`, so a story in a trashed universe resolves to
nothing set, and the MCP prompts (`workLanguage`, `workPreferences`) also
treat a story with the Assistant muted as nothing set; the app's own surfaces
check the mute before they get that far, so they keep the plain read. MCP
ids are trimmed before the uuid check. The framing lines around the notes
moved to `#lib/assistant-preferences` and `normaliseNotes` drops any line
that reads as one, so a note cannot close the framing early; only a whole
line is dropped, not the phrase inside a sentence. The review estimate counts
the language lines per scene through `reviewLanguageText`, which a unit test
holds to what `buildReviewMessage` sends (the native hint only on an
exhaustive pass that reads the wording, not the sparing review). The profile
form's native language is only written when the form sends the field. The
preference form groups its selects in two fieldsets, with legends styled
like the review modal's option groups. The running-jobs e2e spec sends with
the app's own `reviewScopeKey`, so a keyless job left by an earlier run
cannot make the send return null.

Assistant preferences per story and universe, items 1 to 3 of #1344
(2026-11-24, `feat/assistant-preferences-1344`). Built on #1343's language
setting and in the shape Mads agreed on 2026-11-21: fixed choices plus one
capped free-text field, "Not set" keeping today's behaviour, no free-form
system prompt. Storage is one jsonb object of known keys per story and per
universe (`assistant_preferences`, not null, default `{}`) and an
`assistant_notes` text beside each (migration 0123, additive, no row
rewrite). Columns per key were the other option; twelve nullable columns on
two tables for settings that are always read together, and only ever by the
app, read worse than one validated object, and the object is what
`list_stories` hands back anyway. `#lib/assistant-preferences` holds the
lists, the normaliser (an unknown key or a value since dropped reads as not
set) and the form reader (which refuses an off-list value instead of quietly
clearing it). The story wins key by key, so a story can check filter verbs
again in a universe that leaves them alone; its notes replace the universe's
rather than adding to them, which is simpler to predict.

The habit switches are seven, not the issue's four plus four: the review's
filter verbs, epithets, dangling modifiers, close repetition and comma
splices, and the pattern survey's pet phrases and repeated sentence shapes,
with filter verbs and epithets shared by both. Spelling, grammar at large,
pacing and the lore checks stay fixed: no one leaves typos alone on purpose.
A habit left alone is taken out of the line that names it (the prose line is
now built from its parts, joined exactly as the old string read) and also
named in a "leave them alone" line, since a model still flags filter verbs
from habit when they are merely not listed. The sparing review and passes
with mechanics or prose carry the house style, that line and the notes; a
lore-only pass carries none of it, like the native-language hint. Drafts,
`/write` and the pattern fix stage get the house style only (the pattern
reread gained it in staging review round 3). The continuation is left out
(it copies the prose around it), and so is the summary family, so no summary
or arc fingerprint moves.

Every prompt builder was checked byte for byte against #1343's output with
nothing set, across every review category mix, both world sources, with and
without prior notes, and all the MCP prompts, besides the unit tests that
pin it. Review of the PR then had the pattern examples follow the switches,
the survey fall back to "any other habit" when every kind is left alone
(rather than refusing the run, since that still looks for something), the
notes fenced, CRLF counted as one character (the browser's own count, so a
note at the cap saves) with null characters dropped, a refused save show the
typed values again, and the estimate count the lines. The export does not
carry the preferences, the same as style notes
and the language; adding settings to the export is its own change. Items 4
to 8 (feedback amount, reasons on edits, summary lengths, draft length,
content limits) remain open on #1344.

Language and spelling convention per universe and story (2026-11-24,
`feat/language-setting-1343`, #1343). `universes.language` and
`stories.language` (the story's wins; null on both keeps inferring) and
`users.native_language`, all nullable text from migration 0122, no data
rewrite. The choices are one list in `$lib/writing-languages`, which already
fed the editor's spell-check language preference; it gained English
(Australia) and (Canada) and a prompt name per entry, and its labels moved
from native names ("Dansk") to English ones ("Danish") to match the rest of
the UI. That existing preference overlapped: rather than drop it, the story
page now sets the editor's `lang` from the story's effective language and
falls back to the preference, which is relabelled "Spell-check language", and
`lang` is set with spell-check off too. The prompt lines live in
`llm/prompts/language.ts`, each returning '' or the old wording when nothing
is set, so an unset story sends byte-identical prompts
(`unset-language.test.ts` checks them against a fixture taken from the
release before). Left on inferring on purpose: the chapter summary and the
character arc (each request is its fingerprint, so naming the language would
mark every stored one out of date when the setting changed, and both are
written from scene summaries that follow the setting), the chat summary (it
follows the conversation's language) and the continuity passes (they stage
no prose). The native-language hint compares primary subtags, so en-US is not
"interference" in en-GB, and with no story language set there is no hint at
all. A standalone story inherits the Standalone universe's language like any
other, since that universe has its own settings page. MCP prompts
stay pure builders; the server resolves the language for the connected
writer's own work (`workLanguage`) and passes it in, and `list_universes` and
`list_stories` return `language` and `languageName`. Export carries no
universe or story settings, so it was left alone. The free chat gets no
language line (not asked for; the frame could carry it later).

Suggest details stores the /enrich fingerprint (2026-11-24,
`fix/suggest-details-fingerprint-1371` on `staging/llm-issues`, #1371). A
Suggest details read stored nothing, so the next `/enrich` pass read the
entry again with nothing changed. Mads chose to keep the fingerprint rule
rather than document an exception, so the read now stores the pass's own
fingerprint (the universe-wide snippet request, taken before the read) and
`assistant_enriched_at`. Its request is a different one (full text, maybe one
story), so it stores only when it covered what the pass would send: no part
failed, the job was not stopped or capped, the summary was asked for (or is
closed), and every piece of every scene behind the pass's passages was in a part
whose reply came back whole (a long scene is split into pieces that share its
id, and a story muted mid-read drops the later ones without a failure). A story-scoped read of an entry also mentioned elsewhere
stores nothing. Staged suggestions the writer has not seen are no reason to
hold back: the pass stores its fingerprint right after staging too. A cut-off
reply stores no `unusableReplyMark`, since it says nothing about the pass's
shorter request and would make the pass report a cut-off it never sent.

The provider on usage rows (2026-11-24, `feat/usage-provider-1373` on
`staging/llm-issues`, #1373). `assistant_usage` gains a nullable `provider`
column (migration 0121), written by the gateway's `recordUsage` from the
resolved config, so the usage list prices each row's cache reads at the rate
of the provider it went to rather than the one saved now. Existing rows stay
null and fall back to the saved provider, as before. The thirty-day sums now
group by model and provider, so the total prices each provider apart. The
pricing moved into `usageRowCostUsd` in `$lib/assistant-cost.ts`. The price
itself still comes from the current price list, which a provider switch
clears, so an older row often still shows no cost; keeping per-row prices
was left out. The MCP endpoint sends no model requests of its own, so it
writes no usage rows.



Legacy Assistant queues removed (2026-11-24,
`chore/remove-legacy-queues-1041` on `staging/llm-issues`, #1041). The
`assistant-review` and `assistant-summaries` queues kept since #986 (v3.21.3)
are no longer drained or read: the worker and web no longer create them, the
job-state and running-jobs lookups read only the v2 queues, and the worker
deletes the two old queues at startup (a no-op once they are gone). With them
went the adoption of a capped run saved under the scope key from before
categories were part of it (`legacyReviewScopeKey`, `legacyJobCategories`):
v3.22.0 writes `full:<story>[:<chapter>]:<cats>`, so the upgrade fixture's
capped run now carries that key and the step adopts it under the current key
only. The #1113 test, which made adoption throw through the legacy job lookup,
now throws through a stored review time Postgres cannot read. An install
upgrading straight from before v3.21.3 loses any review or summary job still
queued on the old names, and a copyedit capped under the old key before
v3.21.3 starts over (re-reviewing its done scenes) rather than continuing; the
writer runs it again.

Web search in the spend cap (2026-11-24, `fix/web-search-cap-ceiling-1420`
on `staging/llm-issues`, #1420). Anthropic's docs say search results "count as
input tokens, both while Claude keeps searching within a turn and in later
conversation turns": the server-side loop samples again after each search,
over the prompt, the results so far and the text written so far. The old
allowance added five searches' results once, so a capped request with a long
prompt could cost many times what the check counted. The ceiling is now
`searchingPromptTokens`: the server loop runs up to 10 model rounds before it
pauses (a round can be a dynamic-filtering step or a search refused past
`max_uses`, so it is not one per search), so the prompt is counted ten times,
each search's results (10k tokens at most) in every round after it with all
five searches first, and the reply in every later round. (Staging review
round 4 counts all five searches in all nine later rounds instead, since
nothing holds the model to one search per round.) It is pessimistic on
purpose (cache reads would make the later rounds cheaper), so a review that
may search is held earlier near the cap.

Remaining Phase 10 features (2026-11-24, `staging/public-browse`, lanes
#1506 to #1512, review rounds #1513, #1514, #1516, #1521). Built in the order
#857, #1439, #1440, #856, #855, plus #1460 and #1510.

- Instance type (#1460): a setting with a short landing page for a public
  service.
- Moderators (#1439): a role between writer and admin with its own pages
  (reports, published editions, tag lists). Admins cannot be changed by it, and
  an admin cannot change their own role.
- Reports and takedowns (#1440): a report form on public reading pages and a
  queue. A takedown always carries a reason; account deletion hides editions
  with no reason, so those do not hold after a cancel and can still be taken
  down. Publish and takedown lock the stories row FOR UPDATE, so a publish that
  races a takedown either lands first and is taken down, or is refused. A
  takedown of a superseded edition also takes down the current one, since the
  text is mostly the same. Restore is refused while the author's deletion is
  pending.
- Labels (#857): genres, content warnings, tags and fandoms on stories. Genres
  and warnings are admin-editable lists seeded with suggestions (Mads did not
  want them in code). Merges keep the writer's own row and resolve to the
  survivor on read, so an unmerge or restore brings it back; a form save keeps
  rows the form cannot show (merged or removed). Limits let a story already
  over them keep what it has rather than dropping labels on the next save.
  Warnings are frozen by name on the edition at publish.
- Browse (#856): off by default; lists current, public, listed editions of
  authors who did not opt out, with filters, search and paging. Every load is
  rate limited per IP (pages 120/min, searches 30/min on top). Empty pages,
  searches, adult pages and unresolved filters are noindex; the canonical link
  uses merged survivor slugs. A free-form tag filter resolves only when a listed
  story carries it, so private tags are not revealed. Moderators can remove a
  story from Browse; the block is checked inside the visibility update so a
  save cannot relist it.
- Universe fandoms (#855): a universe links to a known setting from the fandom
  list, inherited by its stories.

Review: five fresh three-reviewer rounds (moderation, labels, Browse). The
fifth found only lows, filed as #1523 to #1543. #1444 (similar stories) was
left for later: it waits for tags to be in use.

New markers wait for the save (2026-11-23, `fix/marker-wait-for-save-1477`
on `staging/bug-fixes-4`, #1477). The rest of #1477 item 1 (a new marker cut
short or waiting when unsaved edits partly cancel out in one combined change)
is closed by no longer mapping new markers through unsaved edits at all. A
marker new to the editor (made in another window, or one's own read back while
typing) is placed only when `unsavedChanges().settledFrom(markersVersion)`
says the text on screen is the stored text its anchors count into: the last
save landed, nothing was typed since it was sent, and the fingerprints match
(the only edits left put back an uploading image the save cut). Otherwise it
is left out of the set. When the editor's own save lands with nothing typed
since (autosave `onSettled`), a waiting marker re-checks, and the page data is
read again when its fingerprint is older (once per pair of fingerprints, so a
text changed elsewhere does not refresh in a loop); the server maps markers the save
sent no anchors for through the save (`remapMarkerAnchors`), so the anchors
then fit as they are. A writer who keeps typing gets it at the next save that
lands while idle; a failed save or a conflict keeps it waiting until a save
lands (after Load newer version or Keep mine) or a reload. Mapping through
only the edits after the matching save was considered and left out: those are
still one combined change and can partly cancel out the same way. Removed:
`unsavedChanges().from()` and the older texts it kept, `waitingMarkers`, and
the undo path that put a waiting new marker on words undo brought back. So a
new marker that arrives while its words are deleted and unsaved is detached by
the save, and undo after that brings back the words without it; markers
already shown still come back with undo as before.

Copied upload placeholders and marker notices (2026-11-23,
`fix/editor-notices-1476-1479` on `staging/bug-fixes-4`, #1476, #1479). A
copy of an "Uploading" line the writer pasted elsewhere is not tracked, so it
was saved and never replaced. While its upload runs, any whole line that is
exactly that placeholder text is now cut from saves, and the copies are
removed when the upload finishes. Only whole lines count, so the same words
inside a longer line stay, and the removal is kept out of undo history: in the
landing's undo step, undo would bring the copies back after the upload is no
longer running, and they would then be saved.

The narrative that sat under `## Open` in `TODO.md`, newest first, as it was
written at the time.

Merging main's image upload rework into Phase 10 (2026-11-23,
`chore/phase-10-sync-main-2` on `staging/phase-10`). Main's undo-aware
placeholders (#1480) replaced the upload code that Phase 10 had moved into
`uploadImage`, so `uploadImage` now builds on main's flow: it shrinks the
image, posts it, and turns a refusal into main's `uploadFailure` message,
which now also passes on the reason for a 403 (an account limit, such as
the storage limit). The refused-image banner (`ImageUploadNotice`) is gone;
the message goes into main's lost-images notice instead. Clearing that
message once a later image is added (#1491) uses
main's second callback: the extension keeps the failure messages and hands
each to `onFound` when an image lands. Lost-image messages stay, since undo
can still bring their line back.

Phase 10 leftover lows (server) (2026-11-23, `fix/phase-10-lows-a` on
`staging/phase-10`). A story import took the account's quota lock at the
start of its transaction, so a create, restore or import in another tab
could wait out the whole import (#1489). It now writes everything first and
takes the lock at the end, with the story row already in, so the count
includes it; the row goes in under the column's placeholder slug and takes
the picked one after the lock, because a create holding the quota lock may be
waiting on that slug and the import would otherwise deadlock with it. The
retry after a clash only fires on `stories_owner_slug_idx` now (#1494). An
avatar, cover or badge upload read the image it replaced before the storage
transaction, so two at once could both count the same old image as freed
(#1490); `createAsset` now takes a slot (row and column), locks the account
and then that row, reads the current image, and sets the new one in the
same transaction. That also removes the window in which the sweep could
delete a badge image between upload and save (#1488); a publish whose image
link fails its foreign key gets a plain message instead of a 500 (its read
already locks the images, so this is a backstop, tested by a trigger that
deletes the image). `restoreStory` locks the account row and then the universe
row shared before the story row and the quota lock, so a universe trash in
flight is waited for (the account row first, because the account and
universe purges lock it first and then take universe and story in opposite
orders; the lock-order suite caught that).
A universe purge still holds the owner's account row for the whole cascade:
taking it later would bring back the deadlock with an account purge, so that
is documented instead. The sweep (#1492) reads a table at a time, each in its
own snapshot, instead of everything in one; the clear-on-write trigger makes
a reference missed by a move between tables harmless (marked once, cleared
next run). Its reads hold a shared advisory lock, which the migrator takes
exclusively after cancelling them, so a cancel that lands between statements
no longer lets a new read slip in front of the ALTER. The sweep job is not
retried, a failed run logs what it freed, and a chunk refused by a foreign
key is retried one image at a time, so only the referenced image is kept
(its mark cleared). The compose files give Postgres 1 GB of shared memory. The
plain `CREATE INDEX` in 0110 and 0111 is noted for upgraders rather than
rewritten. `slug_history.kind` gets a check constraint (migration 0114,
#1495).

Phase 10 leftover lows (UI, admin, docs) (2026-11-23,
`fix/phase-10-lows-b` on `staging/phase-10`). A restore refused at a count
limit now says that moving another universe or story to the trash makes
room, and that the item stays in the trash and is still deleted on its date
(#1485); the date itself is not in the message, since the trash list beside
the button already shows the days left and passing it would mean changing
the lifecycle modules. Image shrinking (#1491) now also works by bytes: an
image over the per-image limit is re-encoded at falling WebP quality, then
at 75, 50, 35 and 25 percent of its size, until one fits. A PNG is
re-encoded as a PNG unless the WebP at the same size is at most a fifth of
it, which keeps screenshots lossless and still turns photos saved as PNG
into WebP. The animation check walks a PNG's chunk headers over the file by
offset instead of reading the first 64 KB, so a large chunk before the image
data no longer makes a still PNG look animated. The cover and avatar forms
show "Uploading..." while the image shrinks, the badge shows it is busy,
and a later successful upload clears the editor's failed-upload notice. The
cover form and avatar form pass the account's own per-image limit; the
editor and badge upload use the 10 MB ceiling, since passing the plan limit
down to every editor was not worth it for a case the server still refuses
with a clear message. Admin > Usage & storage (#1493) pages the accounts 50
at a time with a search by email or name, and counts universes and stories
for the whole page in one grouped query (the same rules as
`liveCountsSql`, checked against `countLive` in a test). Recount images runs
200 accounts per request through `recountStorageBatch` in `plans.ts`; the
page posts the next batch itself and shows the running count. A worker job
was not used because adding a queue meant touching modules another branch
was changing, and batches from the page need no new state. A plan whose
largest image was set above 10 MB by SQL shows 10 MB (the size that
applies) with a note, so the form saves unchanged. Small corrections
(#1494): one shared "Image storage is not set up on this server." message
for every upload, download and form; the roadmap says a story's old slug is
kept only once the story has been published; the `slugAddress` comment
names where uuid-shaped slugs came from; the self-hosting image paragraph
has its backup sentence back in place. The MCP latency tests (#1496) allow
2 s for the other writer's save (the pool check still catches an emptied
pool) and 500 ms of event loop stall, against a full character diff that
holds the thread for over a minute.

Phase 10 leftover review fixes (2026-11-23, `fix/phase-10-leftover-mediums`
on `staging/phase-10`). An image used and dropped again between two nightly
sweeps kept its old unused mark (#1484). Round 9 left a save-time clear out
because markdown is written by about a dozen paths; a shared helper would
still rely on every new path calling it, and a stricter sweep cannot see a
use that came and went between two runs. Migration 0112 instead adds one
`clear_asset_marks` row trigger to every table but `assets`: it reads the new
row whole as text, the way the sweep reads columns, and nulls the mark of any
image id in it, so no path and no later column can miss it. A table created
later needs its own `CREATE TRIGGER`; the sweep refuses to delete while any
table lacks one, and a test fails. The gap left is a save committed during a
run's full read and undone before the next run, which can bring a deletion
forward by under a day. A story import picks its story id up front, and
when its write fails it deletes the images it stored only once that story
row is known to be absent (#1486): a commit whose reply was lost leaves the
story with its images and reports the import as done, and a failed check
leaves the images to the sweep. Deleting an account left the files the
sweep (or an earlier delete) had already queued in the bucket for the backup
window plus 30 days (#1487): migration 0113 adds a nullable
`pending_object_deletions.owner_id`, every queueing path fills it, and
`purgeAccount` drops that account's queue rows in its transaction and removes
the files with its other keys. `assets.unused_deleted` no longer logs the
original filename; the rest of the row is still enough to restore one.

Phase 10 staging review round 9 (2026-11-23, `fix/phase-10-review-9` on
`staging/phase-10`). An image used and dropped again between two nightly
sweeps keeps its old unused mark, so it can be deleted while an open tab's
undo still holds a link to it. Clearing the mark on save was considered and
left out: markdown is written by about a dozen separate paths (scenes,
notes, descriptions, entity text, bio, find and replace, Assistant and MCP
writes) with no shared save helper, so the help and design now say plainly
that only a daily check that sees the image in use restarts the countdown.
Migration 0111 indexes `assets.universe_id` (partial, non-null) for the
universe purge's unlink and `assets.owner_id`. The story import retries
once with a fresh slug when a concurrent create takes its pick, resetting
its counts and problems for the second attempt. Self-hosting docs describe
the nightly image sweep, plans, and a recount after upgrading; the publishing
help says a universe always keeps its old address after a rename.

Phase 10 staging review round 8 (2026-11-23, `fix/phase-10-review-8` on
`staging/phase-10`). The sweep's read before the delete bound the due id list
once per column it reads (about 400), so a large backlog sent hundreds of MB
of parameters and failed every night; the list is now bound once in a
`wanted` CTE every column's part reads, as the full read's `scope` does. Not
batched: each batch would read every column again. `purgeUniverse` locks the
owner's account row even when the universe has no images, so it takes rows
in the account purge's order; the lock-order suite gained that case.
`cancelLongReads` cancels in the statement that matches the application
name, so a pooled connection that moved on is not cancelled, and falls back
to one pid at a time (name re-checked in the cancel) when a refusal fails the
statement. Partial indexes on the three badge columns (migration 0110) speed
the foreign-key check on each sweep delete. The import preview leaves out the
per-image and storage warnings when image storage is not set up.
`reviveIfTrashed` re-reads the trash state under its row lock: a home another
request revived is returned as is (no second quota check), and one purged
meanwhile is replaced by a new standalone universe.

Phase 10 staging review round 7 (2026-11-23, `fix/phase-10-review-7` on
`staging/phase-10`). The sweep committed each delete chunk on its own but
logged `assets.unused_deleted` only after the last one, so a later chunk that
threw left committed deletions unlogged and so not restorable by hand. Each
chunk is now logged as it commits. A chunk whose DELETE hits a foreign key (a
badge or publish saved after the second read) rolls back, clears that chunk's
marks so its images start over rather than go early once the row is gone,
logs `assets.unused_delete_skipped`, and the run goes on. Clearing the whole
chunk delays up to 99 innocent images by a cycle in a rare race; finding the
one offender would need another full read. `cancelLongReads` skips backends
the migrator's role may not signal and catches a refusal per pid, since
`pg_cancel_backend` raises rather than returning false and would stop
startup. The upload shrink falls back to `requestSubmit()` when the pressed
button left the form, which lost the upload. `publicUniverseLink` uses
`storyIsLive()` and `authorNotSuspended()` like `publicShelf`. Help: the
nightly image clean-up for operators, imported pictures not shrunk, and the
swap text no longer says a later swap is always refused.

Phase 10 staging review round 6 (2026-11-23, `fix/phase-10-review-6` on
`staging/phase-10`). The sweep matched ids as text (`id::text = any(...)`),
which skips the primary key index, so each 100-image chunk scanned `users`
and `assets` while holding owners' rows; it now compares uuids. A sweep read
of up to hours holds a lock on every table it reads, so a deploy's ALTER
TABLE would queue behind it and the app's queries behind the ALTER. The long
reads now set `application_name` to `codex-unused-asset-sweep` for their
transaction, and `runMigrations`, when a migration is pending, cancels those
backends first and logs it; the run fails and the next night's retries. Each
read's limit is now the job's expiry / 2.5, so both reads fit in one run and
an expired job never overlaps a read still going. The import preview warns
when the bundled images do not fit in the storage left. `formatBytes`
rounds before picking the unit ("1 MB", not "1024 KB"). A legacy
uuid-shaped slug was linked as is and then looked up as an id, a dead link;
public story and universe links (`slugAddress`) use the id instead.

Phase 10 staging review round 5 (2026-11-23, `fix/phase-10-review-5` on
`staging/phase-10`). The unused-image sweep's whole-database reads ran under
the worker pool's five-minute statement limit, so on a large database they
were cancelled long before the job's six-hour expiry. They now run in their
own read-only transaction with `statement_timeout` raised to that expiry (a
plain read holds no lock a write waits on), and the recheck before deleting
reads once for every due image rather than once per 100-image chunk; the
short locked delete transactions are unchanged. The extra runs (one per
account after a story was deleted for good, one after the hourly purge) were
dropped: with the two-phase rule nothing is due right after a purge, so the
nightly run is enough. A failed run is logged (`assets.unused_sweep_failed`).
A universe purge now sets `unreferenced_since` to now over any earlier mark,
since that mark may be stale (it is cleared only when a run sees the image in
use) and would cut the 30 days short. A new standalone story that brings back
trashed standalone stories is refused with a message saying so. The unused
`deleteStory` (a hard delete with no trash check) is gone. The plan form posts
each size limit's stored bytes beside the rounded MB field, and a field left
as shown keeps the stored value. Restoring a story whose universe is in the
trash was checked and is not reachable (`ownedStoryRow` requires a live
universe), so its count was left alone.

Phase 10 staging review round 3 (2026-11-23, `fix/phase-10-review-3` on
`staging/phase-10`). The sweep's 30-day grace counted from upload, so an old
image taken out of a field with no history (a description, a bio) could be
deleted minutes later by a sweep any writer's "delete for good" queued, and an
undo or a retried save then linked a dead image. The sweep now deletes in two
phases: the first run that finds an image unused sets
`assets.unreferenced_since` (migration 0109), a run that finds it in use
clears it, and only an image marked for 30 days (and uploaded more than 30
days ago) goes. The sweep queued from the dashboard covers only that account
(a pg-boss singleton key per account, so it never takes the nightly run's
place). Its per-chunk recheck of every column used to run under the account
row locks, holding up that writer's uploads and profile saves for a full
scan; it now runs first, outside any lock, and the short locked transaction
only checks the rows are still there and still marked long enough. Replacing
an avatar, cover or badge passes `replaces` to `createAsset`, whose limit check
(not the counter) takes the old image's bytes off, so a writer at the limit
can swap; the counter reads above the limit until the sweep frees the old
image, and the next check sees that overage, so it is bounded by one image.
A credit for every marked image was considered and left out: unlinking and
relinking images would let usage grow past the limit a day at a time. A
universe purge frees images the way the sweep does (file kept 30 days longer,
row logged). The story settings take the reading link from `readingPageRef`,
so a takedown or suspension hides it; an unlisted reading page is noindex; the
plan form's "Make default" is its own form; and `saveWithSlug` locks the row
only when it is the caller's, so no history is recorded for another's row.

Phase 10 staging review round 2 (2026-11-23, `fix/phase-10-review-2` on
`staging/phase-10`). The 308 from an old public slug stays permanent for
search engines but carries `Cache-Control: no-cache`: a browser caches a
permanent redirect for good otherwise, and a rename back to the old slug then
loops. A universe purge deleted every image with its `universe_id`, though a
scene, edition or profile elsewhere can show one (and a `publication_assets`
row made the purge fail every hour). It now detaches the images
(`universe_id` null) with the rest of the universe, then deletes only those
past the 30-day grace that the full reference check (the same one the sweep
uses) finds unused; the rest wait for the sweep. Replacing or clearing a cover, avatar or badge no longer
deletes the old image either, and so no longer credits its bytes to the
upload that replaces it: checking references there would scan the whole
database on every avatar change, and the eager delete threw after the new
cover was saved when an edition held the old one. Writers near the limit now
wait for the sweep instead; the help says so. Purges lock the row and return
when it is no longer in the trash, and the scheduled purge checks the 30 days
again under the lock, so a restore that lands first wins. A story purge locks
the scenes before the story (row-locks.ts order); a universe purge locks the
account rows before the universe, in no key update so foreign-key checks on
it are not held up. Adding the account purge to the lock-order test showed
its FOR UPDATE on the account row against every insert's key share on it; it
now takes no key update, which still turns a cancellation or an upload away,
and reads the bucket keys under that lock. The sweep's recheck covers every
catalog column, limited to the held ids, rather than a hand-kept list that
had missed chapter summaries, story notes and more. A same-base rename keeps
its slug, and the shelf 404s for an unknown handle or a suspended author.

Freeing storage on story purge and for unused images (2026-11-23,
`feat/free-storage` on `staging/phase-10`, #1446). Before this only a
universe purge gave image bytes back, so a writer at the storage limit could
not get under it. Deleting an image a writer still uses is the failure that
matters, so "in use" is read as widely as possible: an image is kept while
its id appears anywhere in the database outside its own `assets` row, in any
uuid column or in the text of any other column that could hold it. The
columns come from `pg_catalog` on each run (information_schema hides columns
the role has no privilege on), and the run refuses to go on if scenes,
revisions or story covers are missing from the list; an explicit list of
reference sources was weighed and dropped, since one forgotten column would
mean lost images. `sweepUnusedAssets` (worker queue `sweep-unused-assets`,
03:00 UTC, policy `stately` with a six hour expiry so runs never pile up)
reads every such column once, in one statement and so one snapshot (a
reference moving between tables, a staged draft accepted into a scene, is
seen in one of them), and anti-joins the images older than the grace period.
For those it then takes, a hundred at a time, the owners' account rows and
the image rows with SKIP LOCKED, so a sign-in, a settings save or an upload
is never kept waiting (a skipped one waits for the next run), checks again
the columns writers type into or point at images from (scene, note and entry
bodies, descriptions, saved and staged drafts, and every uuid column named
for an asset), and deletes, giving the bytes back and queueing the objects
in the same transaction. The object store is never called on this path.

Review round 1 (independent review): the first version scanned the whole
database twice per 500 images, the second time holding up to 500 account
rows, and ran inside the story purge request. The grace period was 24 hours,
but an image can live only in an unsaved editor, a save still retrying or the
undo history of an open tab for longer than that, and autosaves a couple of
minutes apart share one history entry, so an image added and removed in one
sitting may be in no saved row. The grace is now 30 days. A freed image's
object is queued 30 days later than usual and the deleted row is logged
(`assets.unused_deleted`), so it can be put back by hand. Reviving a row
automatically (from the image route or a save) was weighed and left out: the
queue keeps only the key, so the owner, type and size would need a new
column, and a revived image would be charged to an account that may since
have filled its limit. The race window is not an instant: a link saved
after the full read into a column the recheck does not cover (a revision
written on its own, a chat transcript) is not seen. The recheck covers the
places a writer adds a link, and with a 30 day grace the image has been in
no row for a month. Badges and editions hold the asset row through a foreign
key, so a sweep skips an image one is being pointed at. `purgeStory` no
longer touches images; destroying a story from the trash queues a sweep, and
the hourly trash purge queues one after purging stories. The sweep a purge
queues frees every unused image past the grace, the story's and any other. Because history is never pruned, taking an
image out of a scene usually frees nothing while the scene exists; the help
says so.

Per-image size limit per plan (2026-11-23, `feat/image-size-limit` on
`staging/phase-10`, #1451). `max_image_bytes` joins the enforced keys in
`src/lib/quota.ts`, so `listPlans`, `savePlan` and `accountLimits` pick it up
with no new code, and it needs no migration (entitlements are key/value
rows). The fixed 10 MB cap moved from `assets.ts` (`MAX_ASSET_BYTES`) to
`MAX_IMAGE_BYTES` in `quota.ts`, since the admin form and the account page
both need it. It stays the hard ceiling: an upload over it is still refused
as invalid (400) with the old wording, before the plan is read, so a plan
value above it (only possible by editing the database) can never raise it.
Under the ceiling, an upload over the plan's value is `over_limit` (403)
with a message naming the size. The check is in `createAsset`, before the
object is stored, and reuses the limits read for the storage pre-check, so
an upload still reads the plan once outside the transaction. It does not
need to be re-checked under the account lock the way storage is: nothing
two uploads do at once changes the answer. The admin enters whole MB from 1
to 10 (blank is the ceiling; 0 would refuse every image, and the message
telling the writer to choose a smaller image could not be followed); a
higher value is refused with a message saying so rather than quietly
clamped, so the admin never saves something other than what they typed.
Review round 1 added the import preview line naming each bundled image the
limit will skip, and read the limit on the account page only for the
profile section. The avatar hint on the account page now names
the account's own limit. Stacked on #1450 (`feat/image-downscale`), since
both touch the same help article and history.

Large images shrink in the browser (2026-11-23, `feat/image-downscale` on
`staging/phase-10`, #1450). Images used to be stored exactly as uploaded. Now
`shrinkImage` (`src/lib/image-shrink.ts`) scales a still image longer than
2560 px down to that on its long edge and re-encodes it as WebP at quality
0.85, with `createImageBitmap(file, { imageOrientation: 'from-image' })` so a
phone photo comes out upright, and an `OffscreenCanvas` (a plain canvas where
there is none). It keeps the original whenever it cannot do better: the image
fits already, the copy is not smaller, the browser hands back another type
(Safari's canvas could not encode WebP until recently and falls back to PNG),
or decoding fails. Animation is detected from the first 64 KB rather than by
decoding: every GIF is skipped (counting GIF frames means walking the whole
file, and a large still GIF is rare), and so is a PNG with `acTL` before its
first `IDAT`, a WebP with the VP8X animation flag, and an AVIF branded
`avis`. A PNG whose first `IDAT` is past the 64 KB read is treated as
animated, so it goes up unchanged. The decision logic is unit-tested through
an injected codec; the canvas path itself runs only in a browser. The editor
and the badge picker post with fetch, so they call it directly; the cover and
avatar forms are plain form posts, so `shrinkImagesOnSubmit` holds the submit,
swaps the input's files through a `DataTransfer`, and submits again. Story
import sends the archive to the server, which extracts its images there; that
path is unchanged. No server dependency was added, and the server checks are
the same.

Public pages at /@handle/slug (2026-11-22, `feat/public-slug-pages` on
`staging/phase-10`, #854). The roadmap assumed `(owner_id, slug)` made
`/@handle/<slug>` collision-free, but stories and universes keep separate
unique indexes, so one account can hold a story and a universe both called
`ember-reach`. A flat address would need a precedence rule, and a later
rename on either side could quietly re-point a link someone shared, so the
story keeps the flat address the uuid links already used and the universe
takes `/@handle/universes/<slug>`. Two segments never meet one, so no
reserved words are needed. One `ref` matcher (an id or a valid slug, any
case) replaces `uuid` on these routes; a malformed address is still a router
404. `publicEdition` and the new `publicUniverse` take either form and scope
the lookup by the handle's owner (`stories.owner_id = publications.owner_id`,
`universes.owner_id` through `users.handle`). The shelf, the story menu and
the publish confirmation now hand out slug links. Review round 1 caught that
this made unlisted stories guessable from their titles, so a slug resolves
only a public story and an unlisted one keeps its id address
(`readingAddress`). It also caught that `src/params.ts` is loaded by Node
itself during the build, where `#lib/slug` has no extension to resolve: the
build failed in CI until it imported `./lib/slug.ts`. The matcher also
accepts slugs up to 100 characters, since the 0035 backfill could append a
suffix to a 60-character base.

Old slugs redirect (decided by Mads after round 1). A rename used to break a
shared slug link, and a later story could take the freed slug and inherit
it. `slug_history` (migration 0108) keeps each slug a rename moves off, per
account and kind, always for a universe and, for a story, once it has been
published; an unpublished story's rename has no public link to protect,
and reserving it would only push suffixes onto later drafts. Universes are
reserved regardless (review round 3): judging them by their stories'
publications failed once those stories were purged. `saveStoryDetails`
and the new `saveUniverseDetails` go through `saveWithSlug`, which locks the
row, compares the name it holds now (review round 3: a form that read an
older name could leave the slug behind), and on a rename takes a
per-account advisory lock, picks, saves and records (review round 2: two
renames at once used to retire a stale slug and lose the one in between). `uniqueSlug` counts history
as taken, except a story's own old slugs, so renaming back works. A restore
from the trash whose slug became another story's old slug picks a fresh one,
since coming back under it would re-point that story's links; it runs under
the same lock, so a rename cannot reserve the slug between the check and
the revive. Trashing still frees a story's current slug, unchanged. The public
loaders redirect with 308 (SvelteKit's permanent redirect) only when the
target is readable at its slug, which keeps an unlisted story's id out of
any redirect. Purge keeps the reservation with a null target (safer than
freeing it: an old link 404s rather than opening another work); the account
deletion cascade removes the rows. The private app routes do not redirect
old slugs, to keep this to the public promise. Both public pages now carry
`rel=canonical`. No redirect from the id
address to the slug one: the id is the address that survives a rename.

The universe page shows the name and the shelf's own query narrowed to that
universe, so takedowns, visibility, adult labels and noindex follow the
shelf exactly. It is a 404 while nothing in it is listed, so a guessed slug
never confirms a private universe's name, and the standalone universe never
gets one. No description: universes have no frozen copy, and public pages
show only frozen editions. Each story's kicker links its universe page when
there is one, since nothing else would lead a reader there.

While there: the public reads checked `stories.deleted_at` but not the
universe's, so a trashed universe's editions, covers, inline images and
reader downloads stayed public until the purge. They now use `storyIsLive()`
(`publicEdition`, `publicShelf`, `isPublicAsset`, `artifactForDownload`).

Plans, usage accounting and quota enforcement (2026-11-23, `feat/quotas` on
`staging/phase-10`, #858). Migration 0107 creates `plans` and
`entitlements` as `schema.md` had them, seeds a default plan with no
entitlement rows (no limits, so self-host is unchanged), clears any stray
`users.plan_id` and adds its foreign key, and backfills
`storage_used_bytes` from the asset rows in SQL, the way 0083 backfilled
stale marks; a worker job was weighed and dropped, since the sum is one
grouped update. Only `max_universes`, `max_stories` and `storage_bytes` are
enforced. Counts are of live rows, the idiomatic choice (a writer at the
limit expects the trash to make room), which means restoring is checked like
a create; restoring a universe counts the live stories it brings back. The
standalone-stories universe is a container, so it never counts. Every create
runs its check inside its own transaction under
`pg_advisory_xact_lock(hashtext('quota:<user>'))`, taken only when a limit
applies, so the default plan pays one small read and no lock. A refused
count throws `QuotaExceededError`, which rolls the create's transaction
back, and the routes turn it into a 403 form message; `newStoryFromDraft`
returns it as an `over_limit` failure, matching its other failures.
`untrash` now runs each slug attempt as a savepoint, so a restore can run in
the caller's transaction. Storage (`reserveStorage`) locks the account row,
reads its use and the limit under that lock, and adds the bytes only when
they fit, in the same transaction as the asset insert, after the object is
stored; a refused upload removes its object. A
pre-check before the bucket write keeps an obviously oversized file from
being sent at all. Deletes and universe purges subtract in the same
transaction. Trashing keeps the images counted until the purge. Review
round: the reserve now locks the account row and reads the limit under the
lock (so a plan change mid-upload is honoured), and every storage path takes
the account row before asset rows (`lockStorageOwners`), since a delete
racing the account purge could otherwise deadlock. A replacement cover,
avatar or badge is credited with the size of the image it replaces. A failed
import deletes the images it stored. Reviving a trashed standalone universe
for a new story checks room for its stories, and a second restore of the
same row finds it live instead of counting it. Deleting one story for good
still leaves its images (they belong to the universe); that is documented in
the help and left for a follow-up. The admin recount locks each account row before summing, so an
upload in flight is counted once. Admin got a Plans section (rename, limits,
make default, new plan) and an Accounts block under Usage & storage with the
plan picker per account, under the asset storage block, which was left
alone. Plan deletion and the `public_archive` entitlement were left out: the
per-account publishing switch already gates that. Staging review round 1
(`fix/phase-10-review-1`): reviving a trashed standalone universe took the
quota lock before the universe row, the reverse of `restoreUniverse`, and
the story creates (new story, new story from a draft, import) took the quota
lock before the insert's foreign-key check on the universe row. Lock order
is now the row, then the quota lock, then the slug lock: the revive locks
the row first and the creates key-share it first (`holdStoryQuota`). The
lock-order harness now runs on a plan with limits and knows the quota lock,
and it caught both. The account purge now locks the account row before
anything else, so an image delete or upload running at the same time can no
longer deadlock with it over the avatar. An import also deletes its stored
images on a failure anywhere after the first one, not only in the final
transaction. A suspended author's shelf, story and universe pages,
redirects, covers, images, avatar and reader downloads answer as not found
until the suspension is lifted (#1441).

Marker limits after the #1448 reviews (2026-11-23,
`fix/marker-limits-1477-1478` on `staging/bug-fixes-4`, #1478 and part of
#1477). The page data's markers now carry the fingerprint of the text their
anchors count into, read with the markers in one repeatable-read snapshot
(`readSceneMarkers`, `readStoryMarkers`), and `unsavedChanges().from()` maps
them only through the edits made after that text: the one a save is sending
(stored, not yet answered), the last one the editor heard was stored, or one
of the three before it. An unknown text (changed elsewhere) places no new
marker until a reload. This closes the race the third follow-up left open.
The unsaved edits now also keep each deletion that held stored words with
the stored offset of every character (a "grave"), and an insertion of exactly
that text at that place (undo, mostly) restores those offsets, so text undo
brings back inside a larger combined change counts as stored character by
character instead of all new. A new or waiting marker is placed from its
first stored character still there to its last, rather than by mapping its
ends, which could end it on words typed over its last ones. In the review
fuzz, new markers placed short or wrong fell from 170 to 12 in 3000 seeds;
what is left is keystrokes joined into one undo step whose put-back mixes
with other unsaved edits, since the step comes back in one insertion that
matches no single deletion. Joining graves for runs of deletions was tried
and cleared 1 of those, so it was left out. An undo record whose range a
change kept out of undo took entirely now takes the marker away instead of
leaving what mapping put on the redone words (the rare marker on other words;
none left in 10,000 seeds with deletions kept out of undo, which is all the
app makes). Ctrl+Z and redo now pass over steps that change no text (one
emptied by a change kept out of undo, or keystrokes that cancel out) and
undo the next one with them (`undoText` in `src/lib/editor.ts`).

Undo cleared when newer text loads (2026-11-23, `fix/review-6` on
`staging/bug-fixes-4`, part of #1448). Loading the other window's text (Load
newer version, or the automatic load after a refused marker) kept the change
out of undo, but CodeMirror carried the older undo steps across it, so Ctrl+Z
replayed the writer's old edits onto the newer words, garbled, and autosave
stored them. Every older step was taken on text that is no longer there, so
the history is now cleared: CodeMirror has no command for that, so the history
extension sits in a compartment and `showNewerText` (`src/lib/editor.ts`)
takes it out and puts it back. Marker undo records also need `keepsSome` now,
like `rebuiltMarkers`, so a change kept out of undo that replaced a marker's
words cannot land it on the new words, and a redo that drops a marker whose
words it leaves alone records its range so the following undo restores it. A
refused or failed image upload now says so in the lost-image notice instead of
just removing its placeholder.

Marker undo records through changes kept out of undo (2026-11-23,
`fix/marker-review-5` on `staging/bug-fixes-4`, review of #1467). CodeMirror's
history maps the effects it carries through a change kept out of undo
(`addToHistory: false`) as if they were counted in the text after the edit,
while the marker restore records count into the text before it, the one undo
brings back. A failed upload removing its placeholder then threw a RangeError
or put a marker back on the wrong words. Clamping in the effect's `map` was
not enough, since the right mapping needs the undo change itself, which `map`
does not see. Each history entry now carries one step (`src/lib/undo-steps.ts`)
holding its own undo change and the list of mappings it was handed; the ranges are mapped
when undo applies the step, over the undo change as it stood at each mapping,
as history maps its own changes. Joined keystrokes complicate this: an older
keystroke's step only knows its own part of the undo change, so every edit
now carries a step (empty ones are dropped when nothing joined them) and the
newest step supplies the mapping the older ones share. Telling a join apart
from a change kept out of undo relies on history passing a ChangeSet for the
join and a plain ChangeDesc otherwise; the tests cover both, so a CodeMirror
change there fails loudly. The image upload line-break records from #1468 had
the same fault (a RangeError when another upload failed after a placeholder's
line was deleted) and use the same steps. With that in place, loading the newer text after a
conflict is kept out of undo too, so Ctrl+Z can no longer bring back the older
text and autosave it over the other window's words. Separately, the unsaved
edits used to trim letters shared at the ends of a replacement, so "sat" typed
over as "sun" counted its "s" as the stored word and a new marker on "sat"
landed on "sun". Now only text put back exactly (a deletion and its undo,
noticed after each edit) counts as unchanged. The cost is that text put back
by undo inside a span later typed over in part counts as new, so a new marker
there can come out shorter or wait for the next save; that errs towards a
short marker rather than one on words the writer typed.

Image upload line breaks and lost-image notice (2026-11-23,
`fix/image-upload-review-5` on `staging/bug-fixes-4`, review of #1463). A
placeholder used to take whatever line break followed it, so a writer who
joined its line onto the next (Backspace on the blank line below, Delete at
its end) lost their own paragraph break on save, a failed upload, or a redo.
The inserted break is now tracked by position, and the newline after the
placeholder goes with it only while that break is still in the text. Mapping
cannot follow a break an undo or redo puts back, so `invertedEffects` stores
its position in the history; the effect counts only when that same
transaction inserted a newline there, because a joined undo step can carry it
while removing the placeholder and its break together. The "image was not
added" message moved out of `markError`, which every edit clears, into its own
notice that stays until dismissed.

Image uploads through undo and moved lines (2026-11-23,
`fix/image-upload-review-4` on `staging/bug-fixes-4`, review of #1463). The
#1463 fix stopped a finished upload from replacing text it did not insert by
dropping the upload once its placeholder changed, but everyday edits change it
(Enter at the end of its line, undo then redo of the paste, a moved line), so
the placeholder was saved and the image lost. The tracked placeholder is now
only the image text, without its line break, and each placeholder's text is
unique in its editor. An edit that breaks the tracking is followed by a
search for that exact text, accepted only when it appears exactly once, so an
upload still never touches anything but its own placeholder. A finished upload
keeps its result, so a placeholder that an undo brings back still turns into
the image. Undoing a landed image brings the placeholder back. The editor
then removes it outside undo history, so Ctrl+Z removes the image. This
works because the landing replaced the line break as well, so redo still
re-inserts the whole image line. Removing the placeholder inside the undo
transaction (a transaction filter) was rejected: the history's remaining
steps assume the document the undo alone produces, so the next undo would
delete the wrong text.

Undo brings back a marker whose words were deleted (2026-11-23,
`fix/marker-undo-reattach` on `staging/bug-fixes-2`, #1429). Since #1415 a
Write save detaches a marker whose words the writer deleted, and undo did not
bring it back: CodeMirror drops an emptied mark decoration and the marker
field is not part of the undo history. The editor now registers the marker
field with `invertedEffects`, so an edit that drops a marker stores its old
range in the undo step; undoing it adds the highlight back on the restored
words and the next autosave sends the anchor again. Chosen over having the
server re-place a detached marker when "its words reappear": the server keeps
no copy of a marker's words, and matching text would risk landing on another
copy of the same phrase. The editor's own history maps the range exactly.
Not covered: an undo after a reload, which has no history to undo from.
Review follow-up (`fix/marker-undo-partial`): recording only the edit that
emptied the marker restored a too-short range, because earlier keystrokes had
already shrunk the highlight (backspacing "sat" and undoing left the marker on
"s"), and partial deletes were never restored at all. Every edit that cuts
into a marker now records the range it had just before that edit, as
CodeMirror's own highlight example does, and the restore widens the marker to
the union of its current range and the recorded one, so the order in which a
joined undo step applies its effects does not matter and a marker is never
added twice.
Second follow-up (`fix/marker-undo-widen` on `staging/bug-fixes-3`, #1437):
the union could widen a marker. Within one joined undo step, what was left of
the highlight could map back to a position before the restored words (type
over the start of a marker, then delete from just before it into the typed
text), and the union took that edge. Redo had the same weakness the other
way: mapping through a joined step's composed change could stretch a cut
marker over words typed next to it, or keep a deleted marker alive over its
replacement text. CodeMirror's mapping through a composed change is not exact
at the change's edges, so the editor no longer relies on it for touched
markers. Every edit now records, for each marker it touches (overlaps or
borders), the exact range before the edit, and for each held marker already
gone, that it was gone; undo and redo set those markers to the recorded state
instead of merging. A joined step lists its effects earliest last, so the
state from before the whole step is applied last and wins. The "gone"
records are scoped to the marker set that made them, so a set rebuilt from
fresh server anchors (after marking or checking off) is not emptied by old
history. A seeded random test (1500 edit, undo and redo sequences on three
markers) checks that whenever undo or redo returns to text seen before, the
markers match what they were then.
Third follow-up (`fix/marker-rebuild-review-1` on `staging/bug-fixes-4`,
review of #1447 and #1448). Rebuilding the marker set before an autosave
(#1448) mapped the server's anchors through the combined unsaved edits for
every marker not highlighted, including one the editor held but whose words
the writer had deleted; the combined change can lose the step that removed
it, so it came back over the replacement text. Only markers new to the
editor are mapped now; a held one that is not shown comes back detached and
undo can still restore it. Recording "gone" only for markers the set had
shown (#1447) missed a marker that a rebuilt set loaded detached and undo
then restored, so redo left it on the redone text; a transaction that
restores a marker now also records it as gone for the reverse step. Making a
marker after a failed flush sent the selection's screen positions against
older server text; the selection is now followed through later edits and
mapped back through the unsaved ones, and words the server does not hold yet
are refused with a plain message. Not fixed: a page refresh can read the
server's anchors after an in-flight save commits but before the editor
learns it landed, so a new marker's anchors are mapped through those edits
twice. The page load reads the body and the markers in separate queries and
carries no save version, so telling the two cases apart needs the markers
read to return the version of the text they count into; since the first fix
above, only a marker new to the editor arriving mid-save is exposed.
Fourth follow-up (`fix/marker-rebuild-review-2` on `staging/bug-fixes-4`,
second review of #1448). The "gone" records were still scoped to the set
that wrote them, so a rebuild between undo and redo let redo leave a marker
on the replacement text. The scope dated from when a rebuild placed held
markers from server anchors; now that a rebuild keeps shown positions and
detaches held hidden markers, a record from an older set is still true, so
the scope is gone. The unsaved-edits record composed every edit into one
change, and a deletion followed by its undo composed into a replacement of
the span, collapsing a new marker inside it to an edge; it now keeps the
texts too and leaves out of each replacement what it puts back unchanged at
either end. Marking while the "changed in another window" notice is up is
refused, since the server holds text this editor never saw. A marker POST
now carries the fingerprint of the text its anchors count into and the
server refuses it (scene row locked while checking) when a later save landed
first; the editor tries once more. The page-load half (anchors read beside a
save that has landed but not answered) stays open for the reason above.
Fifth follow-up (`fix/marker-rebuild-review-3` on `staging/bug-fixes-4`,
third review of #1448). While an image uploads, its placeholder line is in
the editor text but not in what the save stores, and the unsaved-edits
record took the editor text as the stored one, so after the save positions
were off by the placeholder's length; a save now passes the ranges it leaves
out, and the edits since the save put them back in. A marker refused twice
by the server while this editor had nothing to save (the scene changed by
the review centre, find and replace, or another window) said "try again",
which could never work; the retry now saves the text on screen first, so a
change elsewhere comes up as the usual conflict notice. A marker that
reached the editor while its words were deleted and not saved had no undo
record, so undo brought the words back but not the highlight; it now waits,
followed through later edits and saves, and undo or redo that brings any of
its words back places it. Not fixed: a new marker placed through unsaved
edits that only partly cancel inside one combined change can still land on
fewer of its words than are there (net() trims only a replacement's
unchanged ends). A character diff per replacement clears it in the fuzz, but
in prose it would align single common letters, so it is left for a word
level approach if it matters.
Sixth follow-up (`fix/marker-review-4` on `staging/bug-fixes-4`, fourth
review of #1448). Saving the text on screen to surface a change elsewhere
was wrong for an idle editor: its text is the older one, the notice claimed
unsaved edits, and Keep mine would have put the old text over the newer
one. The marker refusal now carries the scene's text, and an editor with
nothing waiting to save (and no image uploading) shows it, replacing only
the part that differs so other highlights stay, and asks the writer to mark
again. A waiting marker, and a new one mapped through unsaved edits, is
placed only when at least one of its original characters is back; mapping
alone put it on new words typed where its words had been.

Markers a Write save does not mention (2026-11-22,
`fix/marker-remap-write-editor` on `staging/bug-fixes-2`, #1415). The Write
autosave sends anchors only for the markers its editor highlights, and the
save used to write those and leave every other marker's offsets alone. A
marker the `remap-markers` sweep placed after the editor loaded it detached
therefore stayed at its offsets while the writer typed above it, and ended
up on the wrong words. A save with anchors now also maps every anchored
marker it did not mention through the old-to-new comparison, as a save
without anchors does (so a resolved marker, or one made in another tab,
keeps up too, and one whose words were deleted is detached). Fixed on the
server rather than by having the editor send detached ids: it covers every
marker the editor does not track, and a stale tab needs no reload. Skipping
the sweep when the scene was saved after the row was made would not have
helped, since the sweep runs before the writer types. The editor still
shows such a marker without a highlight until the scene is opened again.

Review anchors on a body stored with \r\n (2026-11-22, `fix/review-marks-crlf`
on `staging/bug-fixes`, staging review round 2). Review anchors count
characters in the stored body, where \r\n is two: the guest review page
slices the raw text, the Assistant locates quotes in it, the anchor mapper
moves a CRLF base onto an LF current text with `lfOffset`, and accept slices
the stored body. All of that was consistent (integration tests confirm a
replacement and an insertion land right on a CRLF body). The odd one out was
the review centre's CodeMirror editor, which reads \r\n as one break: it
drew marks one character short per earlier break, and sent its selection
offsets as they were, so a suggestion made there on an unsaved CRLF scene
was stored at the wrong place and an accept would have rewritten the wrong
text. Both were already so on main. The editor now moves anchors across at
its boundary (`anchorsAsShown` in, `storedOffset` out, against the text the
server holds). As a guard for any offset mismatch, both suggest actions send
the selected passage as `original`, and createSuggestion refuses a range that
does not hold it, compared with plain newlines. Normalising to LF on the
server instead was left out: it would change every stored offset and the
mapper's CRLF path.

Review anchor limits (2026-11-22, `fix/review-anchor-limits` on
`staging/bug-fixes`, part of #1361). The support rule counted only a run's
length, so a 14-character chance run in a rewritten paragraph held an end
(property seed 38), while a run of 10 or 11 between two typos did not. A run
now also has to survive the equality fold of diff-match-patch's
cleanupSemantic (a run no longer than the edits on both sides of it is
folded, and the runs before it are looked at again). The fold is only a
mark: the diff and so every mapping stays as it was. With the fold, 12 alone
changed nothing over seeds 1 to 60 and 100 to 160 but take away seed 38's 4
results on unrelated text. An end lying in its own run then needs 10
characters (`CLOSE_SUPPORT`), which cut the clustered losses from 4.1% to
2.9% (5.1% to 3.7% at most a seed) and added no misplaced, grown or
stretched result. 8 was tried: it lost 1.9%, but put 4 results on unrelated
text (seeds 22 and 45, "Dunmore " in a rewritten sentence) and misplaced 66
clustered ones. Lowering the length for every use first let markers grow
over a typed word (+15). An end resting outside, the other end of such a
marker, points and `placeSuggestion` (`range(..., exact)`) therefore keep
12. The L1 test's first two cases now land where main's do instead of
detaching. Mads kept three limits as accepted (recorded on the issue): a
marker whose edge word or whole text was replaced follows the replacement
(identical text can come from a word typed beside a deleted one), the
identical copy beside an edited original takes the accept, and a sentence
moved past a lightly edited paragraph can stretch a range over it (the
single sentence pair splits the gap, so the paragraph is unmatched on both
sides). For the save budget he chose a background remap: a marker the save
cannot compare within `SAVE_DIFF_BUDGET` is detached as before, and a
`marker_remaps` row (migration 0104) keeps the old text and its anchor. The
worker's `remap-markers` sweep, every minute, maps it onto the scene's text
as it then stands under `BACKGROUND_DIFF_BUDGET` (edit distance 10,000),
outside any lock. It writes under the scene's row lock only if the text is
still the one it mapped onto (otherwise the row waits for the next sweep),
only to markers still detached and still in that scene, and deletes the row
in the same transaction. A marker given a new anchor, or detached again by a
later save, is dropped from older rows, so a stale base is never used. A
sweep rather than a job sent from the save: the row is only visible once the
save commits, and the save paths run inside transactions in modules the
worker also loads. The line and sentence passes stay unbudgeted (at most
about 0.8 s for a save at 2M here; 1.9 s was not reproduced).

MCP endpoint low findings, second pass (2026-11-22,
`fix/mcp-endpoint-lows-2` on `staging/bug-fixes`, #1360). A call turned
away before it did anything (a full reading or staging queue, or the
writer's budget when the app's own had room) now gives back the stamps it
took, through `refundSlidingRateLimit`; before, an app retrying into a busy
queue spent its minute without one call running. Staging "busy" is now an
error result like reading "busy". Client metadata documents that could not
be fetched, or did not qualify, are not fetched again for a minute
(`CLIENT_DOCUMENT_RETRY_MS`), kept in memory like the rate limits: an
unreachable host keeps the copy already checked, a disqualified document
lets nobody in. A minute keeps a fixed document usable at once while
capping a failing one at one fetch a minute; fetches of one address at once
share one request. Connected apps stays on the account page while the admin
switch is off for a writer with apps or tokens left, since turning access
back on would let them in again; it shows only the lists and their
Disconnect and Revoke buttons. Suggestion decisions are enhanced forms that
move focus to the next row (or the list heading) and announce the outcome
through `FormStatus live`. On Mads's decisions: the 30-day clean-up of
self-registered clients stays, and the consent page's unknown-client error
now tells the writer to remove and re-add the connector; a count chip beside
each universe in the library (`countProposals`, now one grouped count per
universe covering entries, splits and app drafts) links to Suggestions,
which lists app drafts too. No bell notification. The axe pass now leaves a
comment and a
suggested edit on its story: it found the margin markers focusable inside
the `aria-hidden` rail (now `tabindex="-1"`, the cards are the keyboard
path) and struck text at 3.6:1 under a comment; struck text is muted rather
than faint, and full strength where a comment's tint is laid over it.

Fingerprint low findings, wave 2 (2026-11-22, `fix/fingerprint-lows` on
`staging/bug-fixes`, part of #1322, after #1392). A cut-off enrich read and
an empty chapter summary stored nothing, so every pass paid for the same
request again. They now store `unusableReplyMark` in the fingerprint column:
a distinct `unusable:` hash of the request plus the role's model, tuning and
extra fields, so it never reads as a read, and a new limit or model is
worth another try. Storing the plain fingerprint was rejected: it would mark
an unread entry read. The 3.21.4 enrich fingerprint covered aliases and
details, so an entry edited after its read matched neither formula; the
entry's History snapshots supply the aliases and details it had, and a hash
match is proof, so no time heuristic was needed (coalesced autosaves can
lose the version, and then it is read once, as before). The pass now builds
only the fingerprint, with the entity type known and the stored input in
the same select. The arc check's first-mention query reads off a widened
`entity_mentions_target_idx` (target type, target, source, position;
0103): on 2,000 scenes and 50 arcs the median check went from about 250
to 200 ms locally, the rest being the 20,000 first-mention rows it joins and
moves. Sampling in SQL to move fewer rows was left out: any drift from
`sampleEvenly` would change every stored arc fingerprint. A universe-wide "Suggest details" checks each
part's stories before sending, since the gateway only checks a story's mute
on a story-scoped request; the whole-book review was already safe (each
call is story-scoped) and now has a test. The arc section names stories
with out-of-date scene summaries, so the writer runs Update summaries
before refreshing.

Cache read rates per provider (2026-11-22, `fix/cache-read-rates` on
`staging/bug-fixes`, #1372). Cached tokens on every provider but Claude were
metered at the full price, so an OpenAI or Gemini figure read high and a cap
stopped early. `cacheReadRate` is now keyed by the provider id: the preset
providers whose adapters report cached tokens get their published rate, the
dearest across their models so a figure still never reads low (OpenAI a half,
since gpt-4o caches at a half and newer models lower; Gemini a quarter;
DeepSeek 0.26, its earlier price ratio, though it now charges a tenth; with
`prompt_cache_hit_tokens` now read as the cached share where
`prompt_tokens_details` is absent). OpenRouter serves many upstreams, so
no one rate fits; its discovery reports `input_cache_read` per model, which is
carried as an optional `cacheRead` on the price itself and wins over any rate.
A custom endpoint and a typed price keep the full-rate fallback. The rates
were set from the providers' published price lists as known at the time; the
build environment could not reach them to re-check.

Guided pass lows, rest (2026-11-22, `fix/guided-pass-lows` on
`staging/bug-fixes`, #1317). An accepted deletion has nothing to mark, so its
anchor is null and `patternEdits` put it after the pending edits of its scene.
A zero-width anchor would have drawn empty marks, so the suggestion view now
carries a separate `position`: the anchor's start, or for a decided edit with
no text left (an accepted deletion, a rejected insertion) the mapped point
where it was. The pass sorts by that. A restarted pass counts only what is
left and says "N done earlier" under the count; following "Follows an earlier
change" puts a "Back to the current change" button on that card (Escape was
not used, as it already closes things on the review page).

MCP endpoint low findings (2026-11-22, `fix/mcp-low-findings` on
`staging/bug-fixes`, part of #1360). The side-column resize handle carried
the bare classes `left` and `right`, so the panes' own `.left` and `.right`
rules (later in theme.css, same specificity) gave it `display: flex`, a
background and a border, and beat the narrow-window rule that hides it; it
showed on Plan at 390 px. The modifiers are now `pane-resizer-left` and
`pane-resizer-right`. The guided pass lost focus after a successful accept
because the form's `update()` re-reads the page data after the step effect
had already focused the next card; the card (or the end of the pass) is
focused again when focus fell to the page. The return-to cookie is only set
for a request with `Sec-Fetch-Dest: document` (or none), and `?pass=` is
taken off the address with a shallow replace once read.

Spend cap counts the prompt high (2026-11-22, `fix/spend-cap-estimate-margin`,
#1331): the cap check counted the prompt at chars/4, which runs short on
non-English prose (a CJK character is about a token, not a quarter), so a
request just under the cap could be billed just over it. Every cap check now
counts the prompt with `ceilingTokens` (UTF-8 bytes / 3): a third above chars/4
for English and a token per CJK character, where a flat multiplier on chars/4
would have to be about 4x to cover CJK and would then overcount English badly.
The provider's own token counting was not used: only Claude has an endpoint
for it, and it would add a request before every send. `ceilingPromptTokens` in
the gateway is the one count; drafting's check and its up-front estimate use it
too, with the real persona message in place of the flat `PERSONA_TOKENS`. The
budgets (context assembly, the context guard) keep chars/4, since an
overcount there only trims context.

Spend cap held before every request (2026-11-22, `fix/assistant-retry-cap`,
#1331): the background jobs checked `capReached` (spend at or over the cap)
only between steps, and the gateway resent a failed attempt the endpoint had
billed, so a job could end well past its cap, and a pg-boss retry of the job
sent again from under it. The rule drafting already had now lives in the
gateway for every metered request: before each send (first, resend, resume,
tool round) it asks `SpendMeter.wouldPassCap` with the request's prompt
(chars/4, tool specs included, as a Claude cache write) and its reply at the
limit. A held request throws `SpendCapError` and marks the meter held, so
`capReached` is true from then on and every existing boundary check stops the
run there; each job maps the error to its own capped outcome instead of a
failure. A caller with its own `mayResend` hook (drafting) keeps its own
ceiling, which follows the cap in force at each request. A hold inside a
review's tool loop can stop a scene after some of its notes were staged; the
scene stays out of `completed`, so a continuation reads it again with those
notes as prior. The cap tests now report $1 a request as many cheap tokens,
so a request's own estimate stays a few cents. A request under a capped
meter drops the writer's reply-size and reply-count extra parameters, as a
bounded drafting request does, so the reply cannot outgrow the limit the
check counted. The capped notices share one phrase (`capStopPhrase`): the job
stopped before the next request could pass the cap, having spent about $X,
which stays true below the cap. Left open: the chars/4 estimate with no
safety factor.

Version from the release tag (2026-11-22, #1375): `package.json` had stayed at
3.20.0 through v3.22.0 because releases were tagged without the bump commit,
so the admin footer showed the wrong version. The image workflow now passes
the tag as the `APP_VERSION` build argument, the app reads it through
`appVersion()` (falling back to `package.json` for dev and from-source runs),
and the Release workflow no longer checks `package.json`. Considered and left
out: a workflow that opens and merges its own bump PR, which needs a bot
merging into `main` and waiting on CI. `package.json` was set to 3.22.0 once to
match the latest release; it is not bumped per release any more.

Small non-Assistant polish (2026-11-20, staging branch
`staging/non-assistant-polish`, lanes #1278 to #1284): six backlog issues.
`resolvePlanEntity` is one select with a left join per entity table instead
of up to three round trips (#860). Side columns: a double-tap resets a width on
touch, the pre-paint script takes only the chosen width from storage and
rebuilds the floor and cap, and the settings rail keeps following the left
width with no handle of its own, now tested (#1005). The sign-up form asks
"What are you working on?" under approval mode, stored in `users.signup_note`
(migration 0090) only for a request that waits, and shown in the admin
approval list (#853). Sign-in by emailed link at `/login/link` (#852): a
`sign_in` token kind (no migration; the kind column is text), 15 minutes,
single use, sent only to an account that could sign in with its password. It
replaces the password step only, so two-factor still follows; the shared
steps after the first factor moved to `continueSignIn`. Considered and left
out: letting a link confirm an unverified address, and skipping two-factor
the way a passkey does. A confirmed email change now revokes sign-in and
reset links mailed to the old address. The review toolbar (#851) brings bulk
accept and reject back as a list the author ticks, not a button: it loops the
existing `decideSuggestion`, so there is no second write path, each accept
gets its own history entry, and the open editor is saved first. One
transaction for the whole batch was considered and dropped: it would have
been a new lock path for the lock-order harness and a new place for stale
marks, for no gain a writer would see. Tooling (#1262): the stale-marks
coverage guard runs up to 8 further seeds while an action has yet to apply
(a separate random stream for the rare actions was tried first and only moved
the thin margin to other actions), and the lock-order harness holds the
revision lock of every scene and entity. The first staging review found
an older bug the toolbar would have made worse: the open editor applied an
accepted edit at its mark, which leaves out white space at the edges of the
range, while the server replaced the whole range, so an edit ending in a space
left a doubled space that the next save stored. `applyAccepted` now widens to
the stored range, and with nothing unsaved it takes the server's text when a
change cannot be made locally. The second review caught that fallback
putting one scene's text into another scene's editor (an accept from a guided
pass while a different scene is open), so the editor now ignores an accept
whose edits are not its own scene's. The third review narrowed it again: the
server's text is taken only when the accept was made on text this editor
saved, a card's accept saves the open editor first (as the pass and the dialog
do), and an insertion is not applied over unsaved typing, where its place
cannot be checked.

Codebase review round (2026-10-19, staging branch `staging/review-fixes`):
review agents covered correctness, security, tech debt and reliability, and
every finding was filed as an issue (#572 to #630), plus the Assistant retry
notice (#638). All of them are fixed on staging; the SvelteKit 3 upgrade (#613)
followed in the 2026-10-26 issue round. Partly done, with the rest left open on the issue: dependency
hygiene (#616, since done in the 2026-10-26 issue round: Node 26 runtime and
engines, drizzle-orm 0.45.4),
action error codes (#627, since done in the 2026-10-26 issue round), the hygiene sweep (#629, one fixed locale, large-file splits) and
the docs pass (#630, the TODO.md format proposal waits on the owner).
Follow-ups: the worker's purge schedules have no test, `resolvePlanEntity`
still queries the three entity tables in turn (#623), and end-to-end CI still
retries twice, which hides flaky tests (#621). Release notes for the
staging merge: the app port binds to 127.0.0.1 by default (`APP_BIND`); the
app and worker refuse to start without `ORIGIN`; restart the worker with or
before the app; worker logs are JSON events (`worker.started` replaces
"Worker started"); the worker container is capped at 2 GB by default
(`WORKER_MEM_LIMIT`); SimpleWebAuthn 14 needs one manual passkey check on a real
authenticator before release.

Assistant fixes and codebase review (v3.20.0, 2026-10-20, PR #716 and #646):
a provider switch now clears the old key and models and Test connection saves
before it tests (#649); each role suggests a model for Claude and hints at the
kind of model for other providers (#655); Claude context windows come from the
API (#683); the chat and world context budgets scale with the model window,
capped for cost (#685); older side panel turns are summarised on the utility
role instead of dropped (#686). Ships with the 2026-10-19 codebase review fixes.

Assistant settings, per-role tuning (2026-08-26, author-scoped, branch
`claude/llm-assistant-work-paths-puxtka`): the five tuning controls added with
the work below had been crammed into the role table's 280px column, where the
browser truncated their placeholder labels to "Te" and "Lo" and their
explanations sat six paragraphs below the boxes they described. Each role's row
now carries the model select, a summary of what the role is tuned to, and a
Tune button opening `RoleTuningModal`, where every control has a real label and
its own hint. Temperature and reply length gained a `.slider` primitive paired
with a number box (the slider steps in 0.05 and 128; the box still takes any
figure) and a "use the default" checkbox, because a range input cannot express
an unset value. The modal holds its changes and the page saves once on close,
whichever way it is closed, and only when something was actually touched; a
figure outside its bounds, or extra settings that are not JSON, hold the panel
open rather than closing over a value the save would discard. `$lib/assistant-tuning` now holds the roles, the
effort levels, the value bounds, and `RoleTuning` itself, so the settings page
and the server config stop spelling them separately (the page had a hand-copied
copy of the tuning shape, and the modal would have been a third).

Per-endpoint request settings (2026-08-24, issue #550 phase 1, branch
`claude/llm-assistant-work-paths-puxtka`): an `extraParams` JSON object on the
account config, and a second one per role laid over it, merged into every
OpenAI-compatible request body so a writer can send whatever their server
expects (an Unsloth or vLLM reasoning switch where the llama.cpp
`chat_template_kwargs` spelling does not fit, sampler settings Codex has no
field for) without Codex hardcoding each dialect. The fields the adapter owns
are refused on save and stripped on read. Plus a per-role reply length
(`maxTokens`), which overrides what the surface asks for, and content-part
answers read correctly now (a server running its own tools replies in parts,
which both parsers used to drop).

Phase 0 in the same branch: a new help article, `established-settings.md`, on
writing in a published world - mark the universe established, then put the
canon you actually want checked into lore, where it becomes the ordinary
continuity check on any endpoint. Phase 1b too: an account opt-in that attaches
Anthropic's `web_search` server tool, only on the Claude provider and only on
an established universe, capped at five searches a turn.

Phase 2 of #550, a Codex-side `search_web` tool against a search API Codex
holds a key for, is dropped rather than deferred (owner decision, 2026-08-24).
Telling the endpoint to search covers the use case: Anthropic's server tool
above, or a search switch pasted into `extraParams` on any OpenAI-compatible
endpoint that has one. Both keep the search on the provider's servers, leave
the only outbound destination the configured endpoint, and keep raw web
results out of the tool loop. Codex operating a search client would give up
all three, so it is not a "later" item.

Low-context LLM pass (2026-08-17, author-scoped): make the Assistant work
well against local OpenAI-compatible endpoints with 32-64K context windows,
and guard cost against usage-billed APIs. All 27 issues (#526-#552) on one
staging branch `claude/llm-low-context-optimization-2t2ccu`, squash-merged to
develop as a single PR. Highlights: stable review context hoisted out of the
per-scene loop for prompt-cache reuse; two-stage (survey/confirm) continuity
pass replacing the read-every-scene design; per-model context windows
(discovered and manual) driving get_scene caps and an agent-loop overflow
guard; finish_reason and reasoning-model handling, per-role temperature and
thinking suppression; tolerant quote matching and server-side note dedupe;
resumable review jobs with progress, per-scene failure reasons, and a
summaries-first phase; pre-flight token/cost estimate with a warning
threshold and a per-run spend cap; a utility role for summaries, extraction,
and recap; per-role model guidance in settings and help. Audited post-PR by
four independent review passes (state machine, LLM semantics, data layer,
conventions); the confirmed findings were fixed on the same branch, the
largest being job expiry against double execution, capped-run resume by
scope adoption, and keeping tools offered (tool_choice none) on concluding
rounds.

UX pass (2026-07-30, author-scoped after the design pass; steers taken up
front: book-cover library grid, Notes to the right rail only, invites as an
admin-set allowance of single-use codes, all designed in-repo). One branch per
item off develop; all seven merged the same day (#512-#518) and shipped as
v3.17.0:

- [x] Account auto-save (branch `feat/account-autosave`): the Profile and
      Assistant sections drop their save buttons and save on field exit or
      change, like the other four sections already did. One-shot actions
      (claim handle, enable publishing, test connection, discover models,
      everything in Security) keep their buttons. `autosubmitForm` learned to
      skip `data-no-autosave` controls (the model filter box), a discovery
      result now outlives the next action result, and removing a profile link
      saves itself. account.spec reworked for blur-driven saves with
      alternating values so repeated runs against a persistent database stay
      deterministic.
- [x] Import modal: a shared Modal primitive and drop-zone file picker; the
      two-step import (upload, preview collisions, confirm) moves into a
      modal opened from the library and the universe settings page, so
      importing no longer lands next to the danger zone.
- [x] Library covers: the landing page renders stories as 2:3 book covers
      (uploaded cover or the SVG fallback), themed with tokens; the library
      load learns cover_asset_id.
- [x] Notes to the right rail: Notes leaves the left mode strip (Write /
      Plan / Review remain); the right-rail Notes panel becomes the way in
      everywhere, including both Plan views (holding the open entity's
      notes), with an open-in-full link to the Notes page. Plus quick note
      capture: a floating jot affordance on a shortcut that saves to the
      story's notes without leaving the editor (backlog item folded in).
- [x] User invites: admins grant a per-user allowance; users generate
      single-use codes from a new account section; codes auto-approve the
      invited account. Additive migration, admin control, help article.
- [x] Pen name on publish (backlog item folded in): publishing or claiming a
      handle with no pen name set asks for one, display name as the offered
      default.
- [x] Public page preview (author request 2026-07-30): the owner can open
      their own `/@handle` page as a preview even while it is not public,
      marked as visible only to them.

Public surfaces (2026-07-30, branch `feat/design-public-pages`). The fourth and
last design-pass brief's result, ported: everything a signed-out visitor sees.
`src/lib/styles/public.css` is a new layer loaded last, and the `.landing-*`
block is deleted from `pages.css`. One public shell now covers the landing
page, sign-in, sign-up and every page an email link lands on: `.public-surface`
over `AppBar` with a fourth reduction (`shell="public"`: brand linking home,
theme and help, no path) and `ReaderFooter` with a public reduction, so
`AuthShell` is the card inside that shell rather than a frame of its own. The
landing page shows the workspace instead of describing it: a `.ws-*` figure
drawn from tokens, correct in all three themes, with a real three-way posture
tablist (Novelist, Worldbuilder, Game master) carrying the same keyboard
contract as `PanelStrip`, then four model statements in sentences and the
reading pages' footer. The owner's ratified amendments: sign-in keeps email and
password, the passkey button and forgot-password (no magic link); sign-up keeps
display name, email, password and the invite code with every existing mode and
sent state (no "what are you working on" field); and the open/closed switch is
now mode-aware through `signupOffered()` in the new `$lib/signup-mode.ts`,
which offers sign-up under approval and open but not under invite, where a
codeless visitor could not finish one. New help article
`src/lib/docs/selfhosting.md`, so every handbook link on these pages reaches an
article that exists. Deferred to the backlog: magic-link sign-in, the sign-up
work note, a public searchable library, an instance-role setting, and an
offline desktop app.

Secondary surfaces (2026-07-30, branch `feat/secondary-surfaces`). The third
design-pass brief's result, ported. The right pane is now one model: five
panels (Reference, Comments, Assistant, History, Notes) in one order with one
label each, hidden where they have no subject, decided in `$lib/panels.ts` and
rendered by one `PanelStrip.svelte` that is a real tablist (roving tabindex,
arrows, Home/End, `aria-controls`). One panel left means a `.panel-head` title
rather than a one-segment strip (Notes mode's fake History pill, guest review,
insights); no panel left closes the pane (Plan with nothing open). Review's
pane is Comments plus Assistant, with the Open/Done filter moved inside the
Comments panel. The Session tab is gone: its stats are the new "Writing
sessions" section of a universe's Insights, which became a workspace view
(mode strip with no mode current and a `.mode-note` saying why, its section
anchors as `.contents-nav`, the Assistant alone on the right). Write gained a
Notes panel over the existing `notes.scene_id`, with "New note on this scene".
The reading pages are rebuilt on tokens (`.reader-shell`, one footer, covers
as the story's own title in the serif, AA links underlined in the body
colour), and they follow the reader's system theme live until the reader
chooses. The library has one creation pattern: a New menu per collection
(`NewMenu.svelte`), no dashed add tiles in populated grids, no import text
links. Deleted: `SessionPanel.svelte`, `/api/universes/[id]/session`, and the
`.sess-*`/`.streak-*` CSS. Deferred: a Notes panel on Plan (a note attaches to
a scene, and there is no column for an entry, so it needs a migration), and
chapter-by-chapter reader pagination (the reading page still renders the whole
edition with an in-page contents list).

Navigation model (2026-07-30, branch `feat/navigation-model`, PR #507). The
second design-pass brief's result, ported. One `AppBar.svelte` over
`src/lib/styles/chrome.css` replaces the editor's `.topbar`, the pages'
`.page-shell .topbar` with its `.back-link`, the print page's one-off bar and
`.review-guest-bar`, in three shells (author, guest, reader). The two
contested decisions landed as the owner ratified them: a place in the path is
a menu, so the universe and story names open everything belonging to them
starting with "Go to the ...", with no gear anywhere in the chrome; and the
help modal is deleted, the `?` now navigating to the help pages, lighting up
while there and returning when pressed again. Paths are built in
`$lib/chrome.ts`; the theme tool cycles dark -> light -> warm through
`theme.ts` (`cycleTheme` replaces `flipTheme`, and the avatar menu walks the
same cycle); the mode strip is always four, with a rendered note where a mode
is unavailable. Every page that escaped a shell now has one: docs, print,
guest review, and the public reader. `/docs` became public, because the guest
and reader shells keep the help tool. Deleted with it: `HelpModal`, `TopBar`,
`PageTopBar`, `PaletteButton`, and the `.topbar`, `.crumbs`, `.back-link`,
`.breadcrumb`, `.save-status`, `.review-guest-bar` and `.universe-edit` CSS.
New kit card `docs/design-kit/appbar.html`. Deferred on purpose: the mock's
universe-overview restructure (the Plan page keeps its `PlanSidebar` entity
list, gaining only the bar, the four-mode strip and a small Insights link),
and full reader retheming, which is session 3.

Visual design pass (2026-07-29, branch `worktree-design-system-sheet`).
Groundwork for a whole-app cohesion pass with Claude Design: a components
sheet written from a full audit of `src/lib/styles/` and
`src/lib/components/` (`docs/design/design-system.md`, now
referenced from CLAUDE.md as required reading for page work), and four
session briefs for Claude Design
(`docs/design/design-pass-prompts.md`): landing page,
navigation and wayfinding, secondary-surface cohesion, and a primitive
consolidation sheet. The audit found the drift the briefs target: 20+
button skins, 9 menu systems, 3 modals, ~400 lines of dead CSS,
hard-coded colours bypassing tokens, and four pages outside any shell
(docs, print, guest review, public reader). Also on this branch: a
reconciliation pass over `design.md` against the shipped app (the AI
section rewritten for the shipped Assistant, continuous-view editing,
EPUB/PDF exports, the four sign-up modes, the flat shelf with links and
commissions, scene-mark preferences, plus a new "Beyond the writing
surface" section stating what review, insights, goals, notifications,
print, import, and admin are each for), the stale status header in
`assistant.md`, and three stale schema comments (`llm_config` twice,
`cover_asset_id`). Next: build the design kit preview bundle
(`docs/design-kit/`, one card per canonical primitive in all three
themes, DesignSync-ready), run the briefs in Claude Design, port the
results, then the code-side consolidation refactor the sheet's backlog
section lists.

Primitives consolidation (2026-07-29, branch
`feat/primitives-consolidation`). The fourth brief's result, ported.
New `src/lib/styles/primitives.css`, loaded last, owns the families that
had no single owner: the modal, the empty state, the chip remove
affordance, and the shared focus ring. `.btn` is now the complete family
(states plus `.btn-accept`), `.icon-btn` gains `.sm` and `.danger`,
`.seg` gains `.seg-count`, and `tokens.css` gains the seven-step type
ramp, `--danger-contrast`, and a per-theme `--select-caret`. Migrated
across the app: the `.rv-btn` family, `.rv-quick-btn`, `.rb-btn`,
`.mini-btn`, `.tool-btn`, `.send-btn` and `.pop-open` onto `.btn`/
`.icon-btn`; `.rtabs`, `.rv-filters`, `.rv-mtabs` and
`.revision-filter-chip` onto `.seg`; the three hand-rolled modals onto
one primitive; twelve empty-state spellings onto `.empty-state`. About
1,400 lines of CSS deleted, including the drift sheet's dead blocks
(`.ctx-menu`, `.settings-nav`, `.note-card`, `.icon-button`, `.kbd`).
Remaining from the sheet's backlog: the duplicated component blocks
(assistant chat, `.insp-*`, kanban), the residual bare `#fff`, and focus
reachability on the sidebar rows.

Dev environment automation (2026-07-28, branch
`feat/dev-env-automation`). Setting the project up on a fresh macOS
machine turned up three things CI never sees, all fixed here.
`npm run test:e2e` did not work as documented: the app reads
`process.env` directly, CI supplies `ASSET_S3_*` as job-level variables,
and nothing loaded `.env` locally, so asset storage looked unconfigured
and every export spec timed out waiting for a button that never
rendered. `playwright.config.ts` now loads `.env` with Node's built-in
`process.loadEnvFile` (no new dependency; shell variables still win, so
CI and one-off `DATABASE_URL` overrides are unaffected), and
`compose.dev.yaml` gained the MinIO the export and upload paths need.
Two specs hardcoded `Control+f`, `Control+k`, and `Control+End`, which
are Linux-only against CodeMirror's `Mod-` bindings, so they could never
pass on macOS; they use `ControlOrMeta+` now, like the rest of the
suite. `goals.spec.ts` was not idempotent against a persistent database
(it refilled the stored value, so no save fired and the "Saved." toast
never appeared), and now picks a value that differs from what is there.
Also added `npm run restore:prod-copy`, which restores an off-site
backup into a separate `codex_prod_copy` database and drops the
`asset-storage`, `smtp`, and `backup-storage` rows the dump carries;
left in place they point local work at the real buckets and relay, and
reading one without the source `APP_SECRET` throws rather than failing
soft, which breaks every page that resolves asset storage. Three
parallel-load flakes remain (`account`, `author-review`), unchanged by
this work and green when run serially; worth a look separately.

The capability review queue closed 2026-06-06 (items 1-5 all shipped;
see the follow-ups section below). Next up: the next-phase candidates
recorded in the roadmap from the 2026-06-06 capability review (Notes
tab ship-or-hide, goals and deadlines, TTRPG positioning, draft
comparison, front/back matter, a self-host walkthrough, write-path
rate limits, help docs coverage; scene split/merge shipped in
v2.34.0), then Phase 9 (AI) when the author calls it. SillyTavern and
lorebook import was removed from the roadmap outright (2026-06-07,
author's call: no expected use); Phase 9 is now just the LLM work.
Continuous backup (WAL/PITR) stays parked by the roadmap's own
criterion; the timeline view stays parked on the world-calendar
design.

Write/Review sidebar parity (planned 2026-06-17, design note
`docs/design/write-review-unification.md`): Write and Review
stay separate views (merging them was considered and rejected); the
goal is only to make the two left sidebars uniform. Today the Review
sidebar (`ReviewNav`) is a reduced reimplementation of `StoryOutline`
with no right-click menu, rename, create, drag, or trash. Plan: reuse
`StoryOutline` on the Review route and delete `ReviewNav`, leaning on
its relative form actions plus matching actions on the Review route
(thin wrappers over `scene-lifecycle`). Sequenced in the note:
(1, done) lift create into `scene-lifecycle`; (2) Review-route
management actions via a shared factory; (3) one outline component with
a capability surface (`onSelectScene`, `trailingMeta`, `header`,
`canManage`), guest read-only; (4) `use:enhance` so neither route does
a full reload. All five steps shipped on branch
`claude/blissful-lamport-oqul5f`. A local visual/e2e verification pass
(2026-06-17) ran the new `review-sidebar` e2e plus the Write backstop
and found two regressions from the full-reload to in-place-refresh
shift, both now fixed: the Review scene selection was a writable
`$derived` of `?scene` that `invalidateAll()` recomputed away, so saving
a comment or accepting an edit snapped the view off the in-page-selected
scene (now plain state forked from the URL, re-synced only on a real
`?scene` change); and `StoryOutline`'s `trashOpen` no longer reset
without a remount, so a reopened trash lingered (now collapses when the
list empties). Full e2e green except export/goals specs, which fail the
same way on the pre-change baseline here (environment, not this work).

A full-codebase review (2026-06-06, 7 finder passes, every candidate
adversarially verified) found 14 confirmed issues, filed as #182-#195
with severity labels and all fixed the same day across five PRs
(#196-#200), shipped as v2.31.0: the account purge FK blocker and the
suspension/deletion column split (migration 0041), token hygiene
(reset kills pending email changes, pending-only TOTP cancel,
confirm-on-POST email links), the guest reviewer email field, the
suggestion-accept row lock, export path dedup, entity save ordering,
shared mention contexts, the parallel editor load, and single sources
of truth for queue names, enums, and helpers.

A second full-codebase review (2026-06-07, same 7-finder + verify
method) found 18 issues, filed as #202-#218 with severity labels and
all fixed across five PRs (#219-#223): the import zip-bomb caps and the
stale image-paste position (#219); the scanner-consumable reviewer
opt-out, the unrevoked email-change token, and the accept revision left
outside its transaction (#220); the missing per-IP login limit and the
unset ADDRESS_HEADER behind the proxy (#221); the palette-search and
page-load query batching, entity-search indexes (migration 0042), the
cross-universe story-note leak, and the digest re-send on retry (#222);
and the cleanup pass - createCategory colour validation, dead
listPendingUsers, shared entity-save guards, a shared action-error
helper, and a single UUID_BODY fragment (#223). Shipped as v2.32.0.

A third full-codebase review (2026-06-11) filed 25 issues (#399-#423:
six bugs, the rest hardening and consolidation), all fixed the same
day across six PRs (#424, #427-#429, #431, #432) and shipped as
v3.4.3 (the bug fixes) and v3.4.4 (the hardening): the export-purge
leak, the merge-seam marker pin, readJson/isUuid/rate-limit sweeps,
three review.ts races (migration 0061), LLM tool gating and prompt
fencing, the shared autosave queue and dismiss action, the entity-save
and assistant-route consolidation, the dead-probe removal, the review
screen dedup, and the story page split (1840 to ~1020 lines).

Operator feedback batch (2026-06-07), three PRs: the admin shell
polish - a shared PageTopBar for the static pages (app icon and
palette everywhere, fixing the library page's missing Admin panel
menu item), ?section= URLs with admin palette entries, and the 60ch
text cap removed inside bordered admin cards (#253); the sign-up mode
setting - none / invite only / require approval (default) / open,
enforced in registerUser and reflected on the signup page, login link,
and landing CTA (#254); and backup and asset storage configurable in
the admin panel - app_settings rows with encrypted secrets seeded by
the env vars, test-connection probes, live backup rescheduling, and a
migrate-assets worker job that copies stored objects when asset
storage moves to a new bucket or host (#255). A follow-up replaced the
template favicon with the brand mark, tinted by the accent colour and
updated live with the appearance settings (#256). Shipped as v2.33.0.

Writing and planning feedback batch (2026-06-07), nine PRs plus a
hotfix: quick fixes - editor context menu over the whole pane,
"Colour group" naming for the character/place category field (it
drives the sidebar tints), the no-colour swatch, a New story form on
the plan board, and appears-in snippets that jump to the mention's
offset (#258); the entity details grid edited one cell at a time
(#260); browser-back returning to the editor spot via a page snapshot
(#261); aliases on places plus spellcheck=false on known mentions
(#262, migration 0046); a category flyout on the selection menu's lore
item (#263); plain-prose entity descriptions (#264); standalone
stories under a lazily created per-owner universe (#265, migration
0047); scene split at the cursor and sidebar merge (#266); and
per-paragraph alignment stored as \center / \right / \justify markers
rendered across editor, reading pages, print, EPUB, and PDF (#267).
The worker also learned to tolerate a fresh database when reading
backup settings at boot, a v2.33.0 boot race (#259). Shipped as
v2.34.0.

Two follow-ups the same day: three more page loads (story editor,
story plan, universe plan) stopped shadowing the layout's user shape,
which had been hiding the Admin panel menu item and the admin palette
entries on those pages (#269); and a manual admin approval now waives
a still-unconfirmed email - the operator's vouch outranks the emailed
link, vital without an SMTP relay - with a Confirm email action in the
accounts list for accounts already stuck behind it, which now read
"Email unconfirmed" instead of a misleading "Active" (#270). Invite
and open-mode sign-ups still confirm their email the normal way.
Shipped as v2.35.0.

Settings discoverability (2026-06-07): the editor's gear now opens the
settings of what is on screen (story settings when a story is open),
the story-title crumb links there too, and asset-backed features
(cover, edition downloads, avatar upload) hide entirely when no bucket
is configured, replaced by a single admin overview warning (#272).
Sections of the settings pages then became real pages: /admin/users,
/account/security, /stories/<slug>/settings/pagesetup,
/universes/<slug>/categories, with the default section resting on the
bare URL, unknown slugs 404ing, old ?section= admin links redirecting,
and the universe export download moved to /export/download out of the
section page's way (#273). The editor's In this scene list then split
by entity type, and the right rail learned to scroll when a reference
outgrows the pane (#274). Shipped as v2.35.1.

Next-phase batch in flight (built on develop 2026-06-07, not yet
released). Three things from the 2026-06-06 capability-review candidate
pool, plus two decisions:

- Duplicate scene: a row-menu "Duplicate scene" makes a full copy
  (title + "(copy)", body, status, summary, planning fields, and
  markers re-anchored) directly after the source - the building block
  for keeping a scene as a reusable template. duplicateScene in
  scene-split-merge.ts behind /api/stories/[id]/duplicate-scene; a
  "copy" icon added to the set. Integration + e2e cover it.
- Notes: the long-disabled Notes segment is now a real view at story
  and universe scope (migration 0048 adds the notes table with all four
  scope FKs; only universe + story notes are created from the UI,
  scene/chapter attachment reserved). Pinned/recent list, prose editor
  with autosave (/api/notes/[id]), pin/delete, and full History
  (preview + restore) reusing the revision machinery ('note' was
  already in the revisions enum; added the note branch to
  ownedEntityBody/restoreRevision and to both REVISABLE lists). Story
  view peeks universe notes under "From the universe". Cascade cleanup
  wired into deleteStoryWithin and purgeUniverseWithin (so account
  deletion is covered too); notes ride the story, universe, and account
  exports under notebook/ (import round-trip deferred). Help: a Notes
  section added to
  planning.md. Integration (9) + e2e cover CRUD, scoping, restore, and
  cascade.
- SillyTavern/lorebook import removed from the roadmap entirely
  (author's call: no expected use); Phase 9 is now just the LLM work.
- TTRPG positioning decided: keep it in the pitch but scoped to
  campaign prep and worldbuilding (campaign wiki, not VTT/maps/stat
  blocks); close the capability-review gap with docs, not features.
  See the roadmap candidate notes for both.

v2 wind-down, in flight (author away, autonomous; full release flow per
item, best-judgment on forks documented in PRs). Done: self-host
walkthrough (docs/SELF-HOSTING.md) and help docs coverage (account,
security, shortcuts articles) - shipped as v2.37.0; write-path rate
limits (per-user autosave + upload budgets, single-replica stance
documented) - shipped as v2.38.0; writing goals and deadlines
(account daily word goal + per-story target/deadline, surfaced on the
Session tab and Insights; migration 0049) - shipped as v2.39.0. That
clears the autonomous batch.
Held for the author (need a design steer): front/back matter and draft
comparison UI. Then the v2 -> v3 boundary (the held /code-review ultra
run).

GitHub-issue feedback batch (2026-06-08, author filed #285-#288 from
user feedback + design drift; autonomous, full release flow per item).

- [x] #286 bold-then-italic stripping the bold: toggleInlineMark no
      longer reads the inner star of a \*_ as an italic mark (italic only
      unwraps an isolated _); bold/italic compose either order. #285 inline
      create forms dismissable: visible Cancel on the dashboard forms,
      Esc-to-cancel on the add-relationship and universe-plan new-story
      forms. Both merged 2026-06-08 (#289), shipped as v2.39.1.
- [x] #287 (reframed by author): the whole-story view IS the editor and
      editing there is correct; the gap was discoverability (no toolbar read
      as read-only) plus the want for a true preview. Put the formatting
      toolbar into the whole-story view (acting on the focused scene, preview
      toggle in that bar, not the top bar - author's call), and added a
      read-only export preview (view=preview) through the shared
      renderMarkdown so it matches the export (markers gone; alignment, page
      breaks, scene-break text, paragraph style applied), plus a "Preview the
      story" palette command. Merged 2026-06-08 (#291), shipped as v2.40.0.
- [x] #288 entity read-only card in the right column (design-drift
      restoration of the prototype's EntityInspector): clicking an entity in
      the editor's "In this scene" list, or "Open full details" on a mention
      hover, replaces the right column with a read-only card (summary,
      description, typed relationships, details, open-in-plan link); related
      entries open in the same card with a Back stack. Owner-scoped GET
      /api/entities/[id]/card (getEntityCard in plan-data). Scoped to the
      editor right column (in the plan the entity is already open for
      editing). Merged 2026-06-08 (#293), shipped as v2.41.0. Batch complete.

GitHub-issue quick-wins batch (2026-06-08, branch
`fix/quick-wins-feedback`; four cleanly-scoped items pulled from the
open issues, the larger requests #301/#305/#306/#307/#309 deferred to
their own branches). Implemented and tested locally; PR and version on
merge.

- [x] #302 entity-category swatch showed a tall oval when no colour was
      set: the swatch's `class:empty` collided with the app-wide `.empty`
      helper (theme.css padding), stretching the 16px circle. Renamed the
      modifier to `no-colour`; an e2e assertion keeps the swatch square.
- [x] #303 a "Library" breadcrumb before the universe name in TopBar.
- [x] #304 admins could not enable publishing for themselves: added
      `enableOwnPublishing` (account server, admin-gated) with a self-serve
      button on the account public-page block, and unhid the admin-panel
      publishing toggle for admin and own rows. Integration test covers the
      gate.
- [x] #308 Preview button on the single-scene toolbar (`previewHref`
      threaded through SceneEditor), not just the whole-story view.

Editor legibility batch (2026-06-08, branch `feat/editor-legibility`;
the "editor legibility" group from the next-batch triage, author chose
WYSIWYG Enter and remembered toolbar toggles). Implemented and tested
locally; PR and version on merge.

- [x] #307 Enter = paragraph: a custom Enter (`editor-enter.ts`,
      Prec.high) inserts a blank-line paragraph break, Shift+Enter a soft
      newline, and a list/quote line still continues its markup; defers to
      the autocomplete popup when it is open. Applies to the prose
      (non-plain) editors in both editing modes. No auto-migration of
      existing single-newline prose - #306 helps fix it by eye.
- [x] #306 show non-printing characters: a toolbar toggle
      (`editor-nonprinting.ts`) showing spaces via the built-in highlighter
      plus a pilcrow at paragraph breaks and a return-arrow at soft wraps -
      the glyph that tells the two apart.
- [x] New (author request): a toolbar toggle to hide the command markers
      (\center, \right, \justify). `editor-alignment.ts` gained a
      hideMarkers mode that replaces the marker except on the line being
      edited, like rich mode does for `**`/`#`.
- Both toggles are remembered per user (`nonPrintingMarks`,
  `commandMarkers` in UserPreferences; a `POST /api/editor-view` persists
  them from the bar) and also live under Editor behaviour on the account
  page. Shared across every editor in a story via runtime compartments.

Entity badges batch (2026-06-08, branch `feat/entity-badges`; issue
#305, author chose per-entity scope and badges everywhere). Implemented
and tested locally; PR and version on merge.

- [x] #305 per-entity badge colour and image: `badgeColor` +
      `badgeAssetId` on characters/places/lore (migration 0050, additive),
      a `badge` asset kind. Resolution order image -> per-entity colour ->
      category colour -> name hash, in a shared `entity-badge.ts` helper and
      an `EntityBadge.svelte` used across the badge sites (plan sidebar,
      entity card, entity editor, mention hover, autocomplete, story right
      panel). The relationship-web graph and the insights heat tiles keep the
      category colour (graph/stats surfaces, not editing); related mini-dots
      keep the name hash for now.
- The menu lives on the entity editor's large badge: a colour palette (with
  Default to clear) plus, when assets are configured, Upload image; an
  image set offers Remove/Download. Colour PUTs and the image POST/DELETE
  go to `/api/entities/[id]/badge` (server `entity-badge.ts`, mirroring
  the avatar flow). No per-entity asset cleanup needed: entities only go
  on universe purge, which already sweeps assets by universeId.

Page setup: line spacing + binding gutter batch (2026-06-08, branch
`feat/page-setup-spacing-gutter`; the page-setup half of the #309
conversation, plus a print-binding gutter the writer asked for). The
deferred per-user paragraph styles are recorded in
`docs/design/paragraph-styles-309.md`; the gutter feasibility
spike (Chromium honours mirrored `@page :left/:right`, page numbers
coexist) in `docs/design/page-setup-gutters.md`.

- [x] Line spacing: a `lineSpacing` page-setup knob (single / normal /
      relaxed / double) replacing the hardcoded 1.6 across pageCss (PDF),
      the print route, the in-app preview, and the EPUB. Shown in the
      preview, which is now also dimensioned to the page's text-column
      width and print font so line length matches the export.
- [x] Binding gutter: a `gutter` knob (none / narrow / wide) adding inner
      margin on the spine edge, emitted as mirrored `@page :left/:right`
      via a shared `pageRuleCss`. The PDF moved off Chromium's uniform
      margin option to CSS-driven margins (`preferCSSPageSize`), which the
      spike confirmed coexists with the page-number/header layer. Print and
      PDF only; the continuous preview can't show the per-page alternation.
- Controls added to both page-setup forms (story override + account
  default); unit tests cover line-height, mirrored @page, and the
  preview content width; an e2e checks the preview reflects spacing.

Paragraph indent batch (2026-06-08, branch `feat/paragraph-indent`;
the resolved #309 - the writer only wanted Word/OpenOffice-style
increase/decrease indent, named styles dropped).

- [x] Per-paragraph block indent: a `\indent` / `\indentN` marker
      (`indent.ts`) at paragraph start, after any alignment marker, stepped
      0..6 by `setIndentChanges` (`editor-format.ts`) behind two toolbar
      buttons and Ctrl+] / Ctrl+[. `markdown.ts` (`codex_indent`) strips the
      marker and renders it as an inline `margin-left`, so it shows on every
      surface (editor, preview, print, PDF, EPUB) with no per-surface CSS.
- [x] Editor decoration `editor-indent.ts` shifts the lines and dims/hides
      the marker under the existing command-markers toggle (#306);
      `alignmentFor` became `commandMarkerExtensions` (alignment + indent).
      The #309 design note is marked resolved.

Author review mode batch (2026-06-08, branch `feat/author-review-mode`;
#301, plus two toolbar asks the author folded in).

- [x] #301 author self-review: the author opens their own story in review
      mode (`/stories/[id]/review`, linked from the settings Review section)
      and leaves their own comments and suggested edits with the same
      select-to-comment/suggest surface guests use; invited reviewers see the
      author's notes too. reviewSuggestions gained authorUserId (migration
      0051, reviewerId now nullable, mirroring reviewComments); createSuggestion
      and listSuggestions take/resolve the author-or-reviewer author, and
      reply/resolve/accept/reject stay author-only. The author can accept their
      own suggestion to apply it.
- [x] Toolbar overflow menu: the two view toggles moved into a "View options"
      ("...") popover in EditorToolbar, decluttering the main row.
- [x] Command markers inverted to match non-printing: default hidden, click to
      show (UserPreferences default flipped; the editor still reveals a marker
      on the line being edited). Closes the original feedback issues #301-#309.

- [x] 3. Markdown import (capability review, 2026-06-06; collision
      design agreed 2026-06-06). Imports our own story export ZIP into a
      chosen universe, always as a new story, from universe settings
      next to Export. Always two steps: upload, preview (counts plus
      every collision and its resolution), confirm. Collision rules as
      agreed: duplicate story titles allowed (slug auto-suffixes),
      chapters/scenes cannot collide, notes match entities by trimmed
      case-insensitive name + kind (match attaches and joins the story,
      no match creates a minimal entity, ambiguity skips with a flag),
      aliases never match, assets re-upload as new ids, re-import makes
      a sibling story. The exporter writes chapter.md so chapter titles
      round-trip. Out of scope: universe/account archive import, foreign
      markdown, import into existing stories. Merged 2026-06-06 (#178),
      shipped as v2.29.0.
- [x] 4. Export completeness (capability review, 2026-06-06). Story
      notes ride in the story, universe, and account exports as per-story
      notes/ folders; relationships as a relationships.md per universe;
      and the account export carries each story's review threads with
      comments, attribution, and anchored excerpts (author's call:
      review threads yes, revision history no - the current text is
      already exported). Frozen editions stay prose-only. Merged
      2026-06-06 (#174), shipped as v2.28.0.
- [x] 5. Notifications (capability review, 2026-06-06; scope agreed
      2026-06-06). The generic core as agreed: a notifications table
      (kind, payload, read/emailed state), a bell in every topbar with
      an unread badge and dropdown (click marks read and follows the
      link, mark-all-read), and a per-kind preference matrix on the
      account page (in-app and email toggles, both defaulting on).
      Events fan out per the matrix: in-app rows immediately, email
      through batched worker digests (10 min singleton window per
      recipient). Kinds: review activity on your stories, replies to
      your review comments (account reviewers), and new accounts
      awaiting approval (admins; replaces the operator email).
      Transactional email stays outside the matrix. Guest reviewers
      with an email get a reviewer digest with a signed opt-out link
      (/review-email-opt-out); reviewer notifications inform without
      navigating, since review links are stored hash-only and cannot be
      rebuilt into the email or bell. Shipped as v2.30.0.

Review redesign (2026-06-10, branch `feat/review-page-redesign`):
ported the Claude Design "Review mode" onto the editor's three-column
app shell so both the author review (`/stories/[id]/review`) and the
guest link (`/review/[token]`) read like the Write view - left
jump-list, centre read-and-review surface with author-coloured marks
and a margin rail, right thread panel. Reviewers are locked to review
mode (other pills disabled) and see entity mentions as click-to-open
quick cards only, never the full details (guest payload trimmed
server-side). Frontend rebuild only: every server action and the
schema unchanged. Shipped as v3.2.0 (#371, #372).

Review follow-up (2026-06-10, branch
`feat/review-responsive-and-bulk-actions`): the guest page collapses
to a tab bar (Scenes / Manuscript / Notes) under 820px so phone
reviewers get a single column again; "Accept all" applies every
pending edit in a scene at once (acceptAllInScene, owner-only); and an
author or reviewer can retract their own comment or pending suggestion
(deleteComment / deleteSuggestion, scoped to the actor - the opening
comment of a thread only goes when no one else has replied, so a
retraction never destroys others' words; clearing a reviewer's note is
still resolve/reject, not delete). Same branch also took the review
polish backlog: entity mentions in the review prose are keyboard
reachable (tab-focusable, Enter/Space opens the quick card) and the
card clamps to the viewport (flips above near the bottom edge); the
Write load now shares `reviewMentionData` instead of duplicating the
entity query (lore mentions gain their badge fields as a side
consistency fix); and the help doc covers clickable names. No schema
change. Integration + e2e (incl. a new review quick-card spec) + help
docs updated.

Review-build match + editable centre (2026-06-10, branch
`feat/review-build-match`): v3.2.0 was built from the standalone
`review.jsx` mock, not `review-build.html` (the full app booted into
review mode), so the shipped cards and panel drifted from the current
design. Reconciled the cards and panel to the build (header-corner
quick actions: open comment -> resolve, open suggestion -> accept +
reject; type pill only on decided/resolved cards; `.rv-quote` accent
quote; composer takes over the panel). Then made the author's review
centre the real editor: the manuscript is now editable in place
(CodeMirror), with comment highlights and tracked suggestions drawn as
decorations over the live text (inserts/replacements ride as
non-editable ghost widgets) - accept a suggestion, then keep building
on it. Guests stay on the read-only surface. The scene autosave omits
markers, and the scene PUT endpoint leaves stored marker anchors
untouched when the field is absent (so a review save never wipes a
scene's TODO markers). New `ReviewEditor.svelte` + `editor-review-marks`
StateField layer; `buildReviewMarks` unit-tested; review e2e updated for
the editor-based centre plus accept-then-edit-persists. No schema
change. Released as v3.3.0.

Review polish follow-up (2026-06-10, post-v3.3.0): four fixes from
testing v3.3.0. (1) The review left rail is now the Write outline tree
(chapters and scenes, read-only) with a per-scene review count in place
of the word count and a running total at the top, matching
`review-build.html`, instead of the flat jump-list it had shipped as;
the filter pills moved off the left (they live on the notes panel).
(2) The four-mode seg (Write/Plan/Notes/Review) no longer overflows the
rail (`.seg.full .seg-btn` shrinks and trims its padding). (3) Clicking
a whole-scene comment now scrolls to the top of the scene (it has no
anchor) in both the author editor and the guest surface. (4) The review
editor reuses the shared `EditorToolbar` (so it gains alignment, indent,
and the non-printing/command-marker view toggles); that toolbar is now
responsive - tools that do not fit collapse into a "More tools" overflow
menu that disappears entirely when everything fits. Author review load
now reads `storyPreferences` for the toggles. e2e: a `toolbar.ts` helper
reaches a tool inline-or-in-menu; split/indent/align/legibility specs
use it. No schema change.

Review polish follow-up 2 (2026-06-10, post-v3.3.1): six smaller fixes
from a second pass. (1) Outline scene/chapter names left-aligned (they
are buttons now, whose UA default is centred) and (2) their hover/active
background restored (the button reset was beating the shared rule by
source order). (3) Air below a comment body so the replies and reply box
do not crowd the text (`.rv-body` margin). (4) Accepting or resolving the
last open note in a scene no longer yanks the centre to the next active
scene: the shown scene is pinned once chosen, so the author stays on the
change to keep editing (root cause: `selectedSceneId` fell back to the
re-deciding `firstActive` while `chosenSceneId` was null). (5) Clicking a
resolved/decided note under the Done filter now shows a faint neutral
outline where it sat (new `rv-resolved` mark in `buildReviewMarks`, drawn
only under that filter, no strikethrough or before-text). (6) The notes
panel filter pills renamed: All -> Open, Resolved -> Done. Unit + e2e
coverage added for the scene-pin and the resolved marks. No schema change.

Assistant feedback batch (2026-06-10, branch `claude/dreamy-edison-faa9dp`;
first real use of the Assistant. Author decisions taken up front:
automatic review replies, discussion threads on suggestions, and all
three ride-along extras). Nine commits, each shippable:

- [x] Outline scene ids: the model could not read scenes beyond the open
      one (the rendered story outline carried no ids for get_scene - the
      author's "chapter two" test). Ids now ride the outline and
      nearby-scene lines, the system message mentions the scene tools on
      tool-capable turns only, and a list_scenes read tool covers the
      budget-dropped case.
- [x] Composer menu: "Catch me up" and "Update summaries" moved from the
      Assistant tab header into a menu next to the send button; the mute
      link keeps the header. "Clear conversation" joined later.
- [x] Assistant submenus: the sidebar row menu and the editor selection
      menu group assistant actions under an Assistant flyout (the lore
      category pattern). The selection menu gains "Ask the Assistant about
      this": the passage rides to the chat composer as a removable
      reference chip via a small intent bus (assistant.svelte.ts), carried
      as data on the user turn and folded into the model-bound message
      server-side (prompts/reference.ts).
- [x] Coauthor reference: the Write panel captures the selection or the
      text before the cursor as a removable chip and sends it with the
      brief, so "continue from here" lands in the right place.
- [x] Scene-split proposals: a propose_scene_split write tool stages a
      proposal (exact start text + rationale, validated by a shared pure
      locator) that the gateway forwards as a new `proposal` SSE frame;
      the chat panel renders a card with "Split here", and confirming
      re-locates the text server-side at that moment before the existing
      splitScene path. The scene row submenu gains "Suggest where to
      split" (a canned chat turn). Nothing changes without the confirm.
- [x] Review replies: suggestions gained a lazily created discussion
      thread (migration 0059, unique nullable suggestion_id on
      review_threads); pending suggestion cards take replies on both
      review pages, with reviewer notifications deduplicated across the
      suggestion author and thread commenters. Replying in a thread the
      Assistant opened triggers its answer automatically:
      POST /api/assistant/review-reply (owner-only, assistant-rooted
      threads only) runs a reviewer turn with scoped tools
      (reply_in_thread, update_suggestion) whose targets are fixed
      server-side; update_suggestion only revises the Assistant's own
      pending replacement, and prose without a tool call is staged as the
      reply. Guests can never trigger it. Delete-order fixes rode along
      (threads before suggestions in the cascades; retracting a
      suggestion takes only its own discussion).
- [x] Insert at cursor: completed chat replies offer "Insert at cursor"
      while a single scene editor is open.
- [x] Palette commands: Ask the Assistant, Catch me up, Update summaries,
      and Review this scene on the write page, gated like the other
      surfaces; the scene-review and summaries fetches moved to a shared
      assistant-actions client helper.
- [x] Persisted chat: assistant_chat_messages (migration 0060), one
      conversation per story per user; turns persist as they complete
      (references and proposals in meta), the page seeds the panel, Clear
      conversation deletes, conversations cap at a recent window, and the
      rows ride the story delete and account purge.

Lint, check, and the full unit + integration suite (890) pass locally
against Postgres; the account, selection-menu, review, and split e2e
specs pass against a substitute Chromium (the author-review spec is
flaky under it - drag selection corrupts text even at the base commit
there - so CI's real browser gates it). Live-model verification of the
new prompts is left for the author's endpoint.

Review accept race (2026-06-10, post-v3.4.0): chasing the author-review
spec flake exposed a real data-loss window, not just a test problem.
The review editor only learned of an accepted suggestion when the page
data reloaded, and its local-edits-win sync meant any autosave carrying
unsaved or in-flight typing in that window silently reverted the
accepted text. Fixed by folding the accepted change into the live
document the moment the server confirms it: decide/accept-all report
the applied ids, the cards and panel hand them to the editor before the
data refresh, and the editor applies each replacement at its live
anchor (the marks field maps anchors through typing; anchorOf now also
resolves insert ghosts) while dropping the decided marks in the same
transaction. The spec deflake (#390) and a new e2e that accepts and
types with no settling wait both ride the same branch history.

Split proposal follow-ups (2026-06-10, post-v3.4.0, from first real use):
(1) When the model proposed several splits of one scene, only the first
confirmed: the later passages had moved into the scene that split
created. locateSplitInStory follows the passage to whichever live scene
of the story holds it now (unique across scenes, then unique within);
the split endpoint re-targets through it. (2) The model passed the text
the first scene should end with, cutting before it: the tool parameter
renamed to newSceneStart with a worked example in the description (the
old name still lands for cached schemas), and the canned sidebar turn
asks for the new scene's opening words. (3) Seam whitespace was already
shed on both sides by splitScene; pinned with a test. (4) Proposal
cards now show a confirmed split as done with a Revert that merges the
two scenes back (merge-scenes), the decided state persisted on the
stored chat turn (confirmed on the meta proposal entry, no migration)
so it survives reloads.

Assistant presentation polish (author feedback, 2026-06-13), in
progress on `claude/trusting-thompson-vphxd3`: (1) the five "Review
scene for X" row-menu items collapse into one review modal that picks a
level (scene, chapter, story) and a set of categories, reachable from
the sidebar row menu, the command palette, the Review pane, and the
chat's `/review`. The review pipeline now carries a category set
(empty = sparing notes, all three = full) end to end - shared
`review-shape.ts` type, the prompt builder, both endpoints, the
`assistant-review` job, and the worker; review.ts focus enum retired.
(2) Queued reviews and the summary pass surface in a new client-side
activity center (Azure-portal style): a running card with a spinner
that polls `/api/assistant/job-status` to completion (queue functions
return the job id; `getAssistantJobState` reads pg-boss). Replaces the
browser alerts on review/summaries. (3) The clear-conversation confirm
is gone. (4) Chat slash commands: `/review`, `/clear`, `/catchup`,
`/summaries`, `/help`, with a `/` hint menu. Help docs (reviewing,
editor) updated. Unit + the review-focus integration test cover the
category wire; DB-backed run verified locally.

Front-end refactor pass (2026-06-17, four-cluster review on develop:
route pages, editor, review feature, shared components/lib), releasing as
v3.13.1 alongside the review-load-parallel bugfix.

Shipped (PRs #464-#472):

- Tier 1 (#464): `format.ts` helpers (pluralSuffix/formatNumber/
  compactCount, tested) replacing inline ternaries and toLocaleString;
  `$lib/api.ts` post()/Result lifted out of scene-actions; the two
  assistant-actions job launchers collapsed into launchJob; dead
  `review-segments.ts` deleted; ReviewAvatar uses roleLabel, EntityCard
  uses EntityBadge.
- Tier 2 component decompositions: EntityEditor -> EntityBadgePicker +
  EntityRelationships (#465); AssistantPanel -> assistant-stream
  (parseSseFrames) + assistant-slash + AssistantProposal (#467);
  SceneEditor -> CoauthorPanel + SelectionMenu (#468); the review reply
  machinery -> ReviewReplyForm (#469).
- Tier 3: paragraphMarkerPlugin shared by alignment/indent (#470);
  RailMarker + isWholeSceneNote in review-ui (#471); shared `.popover`/
  `.menu-item` design-system classes for the action dropdowns (#472,
  ViewMenu normalized - watch its look).
- Bugfix (#466): the author review page loads in one parallel wave.

Route pages decomposed into per-section components, each a thin shell
plus co-located `<X {data} {form} />` section components (forms post to
the page's actions, so the section the result lands in needs no
bookkeeping):

- Account (#473-#475): 2538 -> 268 lines, seven sections (Profile,
  Security, Assistant, Display, Editor, Notifications, Page setup) plus
  a shared FormStatus for the save-feedback line. CSS was already global.
- Admin (#477): 1423 -> 262 lines, eight sections plus a shared
  S3Fields component for the asset/backup connection form.
- Story settings (#478): 1177 -> 178 lines, ten sections; this page had
  scoped CSS, so each section's styles moved into its component (the
  page keeps only the visibility/nav rules); svelte-check confirms no
  orphaned selectors.

SettingsShell (#479): the page-shell / admin-shell / sidebar / main
scaffold that account/admin/settings/universe/insights each reimplemented
now lives in one `SettingsShell` component (topbar + sidebar snippets plus
the main content as children). With this the front-end review is fully
worked through.

Deferred (judged poor value/risk):

- An admin `.status-banner` error variant (the duplicated inline
  danger-banner style) - small, cosmetic, left for whenever admin styling
  is next touched.
- createProseEditor lifecycle helper: only ~8 shared lines per editor;
  routing every `view` access through an accessor is invasive churn in
  the sensitive SceneEditor/ReviewEditor.

Review page Assistant tab (2026-06-18, author's call after the refactor):
make the review page more coherent. (1) The notes panel filter row drops
to just Open and Done (Comments/Edits removed; the type union keeps them,
just no longer surfaced). (2) The right pane gains a Review | Assistant
toggle (author only, when the Assistant tab is enabled), reusing the Write
editor's `AssistantPanel` over the same `/api/assistant/chat` transcript;
the review load now also fetches `listChat` and the route gains
`muteAssistant`/`unmuteAssistant` actions. (3) The "Review with the
Assistant" launcher moves off the left sidebar into the Assistant tab (a
button above the chat, plus the existing `/review` command). Help doc
(reviewing) updated. Reuses already-tested server functions; check, lint,
unit, build green locally.

Universe-aware Assistant (planned 2026-06-23, design note
`docs/design/universe-aware-assistant-plan.md`, branch
`feat/universe-aware-assistant`). Five parts, A first as the foundation; B-E
depend on it. Part A (done): every Assistant layer carries a scope - a story
focus (`{ universeId, storyId, sceneId? }`) or the whole universe
(`{ universeId }`). The retrieval reach is always the universe, so the
per-story Assistant gains cross-story continuity, not just the new universe
surface. Layers: (1) `assistant_chat_messages` gains a nullable `universeId`
with a CHECK that exactly one of story/universe is set (migration 0065),
`chat-history` rekeyed on a `ChatScope`, universe purge cascade; (2)
context assembly branches on scope - a `universe-backbone` tier of the other
stories on the focus path, and a `universe-frame`/`outline`/entities/lore/notes
build on the universe path; (3) the read tools (`get_scene`, `list_scenes`,
`find_appearances`, `search_text`) reach across the universe, write tools
resolve the loaded scene's own story; (4) the gateway derives the universe
reach from the focus story or takes it explicitly; (5) `requireAssistantUniverse`

- scope-based SSE; (6) `searchAll` gains an optional universe filter; (7) the
  shared `AssistantPanel` takes a scope discriminator and both Plan pages get an
  Assistant pill (story Plan shares the Write thread; universe Plan is its own).
  Help doc (planning) updated. lint, check, unit + integration green locally;
  Playwright e2e not run in this environment. Part B (done, branch
  `feat/assistant-write-continuity`): the toolbar Write action now anchors on the
  immediately preceding scene's actual prose, not just its summary, so a draft into
  an empty or short scene continues the prior events and matches its voice. A
  `precedingSceneBody` source returns the previous scene by global position
  (skipping trashed scenes); `assembleContext` gains an opt-in `precedingProse`
  flag that renders a tail excerpt (capped at the recap excerpt length) in the
  scene-local tier; `/api/assistant/coauthor` sets the flag. Ordinary chat turns
  are unchanged. Help doc (editor) updated. lint, check, unit + integration green
  locally; e2e not run here. Parts C + E (done together, branch
  `feat/assistant-slash-commands`): the chat slash commands grow from the original
  five to the planned set, all reusing endpoints/tools that already exist.
  `assistant-slash.ts` gains a `scope` ('story' | 'both') and `args` flag per
  command, `slashArgs` (text after the command), `commandsForScope`, and two menu
  fixes: `slashQuery` returns null once a space is typed (the menu gets out of the
  way while typing arguments) and `matchSlash` filters by scope (the universe Plan
  panel shows only the cross-scope commands). New commands in `AssistantPanel`:
  `/write <brief>` and `/rewrite <how>` POST the buffered co-author endpoint (the
  latter sends the editor selection as a `selection` reference and its reply
  carries a "Replace selection" affordance, backed by new `getSelectionText`/
  `replaceSelection` exports on `SceneEditor`); `/copyedit` kicks the existing
  review flow (scene review when a scene is open, else a whole-story background
  review); `/who <name>` and `/find <query>` are templated tool-enabled chat sends
  that work in both scopes. Selecting an `args` command from the menu leaves
  "/name " in the composer to type into. Help doc (editor) lists the new commands
  and the universe-scope subset. lint, check, unit green locally; e2e not run here
  (the command flows are LLM-backed). Part D (done, branch
  `feat/assistant-continuity-review`): the cross-scene consistency pass runs on
  its own as `/continuity-review`, in both scopes. `scene-review.ts` gains a
  shared `runConsistencyPass` (story or universe scope drives the assembled
  context and the gateway's retrieval reach) and two entry points,
  `reviewStoryContinuity` (one consistency pass over a story's scenes, no
  per-scene copyedit passes) and `reviewUniverseContinuity` (one pass across every
  story in the universe, scenes grouped by story); both skip when fewer than two
  scenes are in scope. A `buildUniverseConsistencyMessage` prompt frames the task
  as cross-story. The background job path is reused: `queueAssistantReview` grows
  an optional `universeId` and a `mode` ('full' | 'continuity'), the review-job
  endpoint queues a continuity job for a story focus or the whole universe, and
  the worker branches on mode/scope, notifying with a continuity-specific message
  (universe notes point at the universe Plan page). Because the write tools
  resolve a scene's own owning story (Part A), a universe-wide contradiction
  stages its thread on the owning story's scene whichever surface launched it.
  Slash command `/continuity-review` is scope 'both'; `AssistantPanel` kicks the
  job through a new `startContinuityReview` action. Help doc (editor) updated.
  lint, check, unit + integration green locally (incl. a new continuity
  integration test covering the story-level single pass, the no-op under two
  scenes, the cross-story framing, and the owning-story thread attribution); e2e
  not run here.

## MCP endpoint, review round 6 (2026-11-22)

Part of #1175, branch `fix/mcp-review-6` on `staging/mcp-endpoint`. No
migration.

The round 5 budget counted `middle + edits^2` and gave up on the whole pair
past it, so any large edit (a name replaced everywhere, a tenth of the
paragraphs rewritten) lost every anchor: markers were saved as detached and
review cards said "changed" for text that was merely not compared. The first
round 6 commit replaced it with a levelled comparison (own Myers over token
ids, step caps, alike and near-identical line pairing, move detection, a
`slid` step, and `findWords` for markers on save). Review found that it
lost markers in a paragraph that was split or joined (H1), could store a
marker on the same words in another paragraph (H2), lost markers when many
short paragraphs changed (H3), could accept onto another copy of a short
line (M1, M2), and held the thread too long on a page of many threads (L1).
The second commit rebuilt `review-anchor.ts` on unique lines and sentences;
the eighth review of that found anchors stored on unrelated text, a moved
and respaced paragraph losing its anchors, and budgets that depended on
wall time. The third commit fixed those. The ninth review found that its
support rule's "12 of them inside the range" lost anchors through ordinary
edits inside a range when another edit sat in the same sentence (H1), and
that a range whose ends mapped through a moved sentence and the text before
it stretched over everything between (M1). The fourth commit fixed those.
The tenth review found that a marker with both ends resting outside it was
kept on a one-letter chance run of its own text (M1), that the asynchronous
`finish` on save reached only edit distance about 2,500 in its 3 s while
holding the scene's row (M3), and that resting an end outside when its own
character was still in a short run let a marker grow over a word typed
after it (L1). The fifth commit fixed those; its check found that the L1
fix detached markers main's marker rule places exactly right, and the
sixth commit narrowed it. What the code does now:

- Identity: every line, and every sentence not inside such a line, that is
  the same in both texts, stands once in each whole text and has at least
  16 visible characters maps to its copy wherever it now stands, in order
  or not. Sentence uniqueness is counted over the whole text, so a copy
  inside a paired line disqualifies it.
- Gaps: the paired lines in the same order in both (heaviest increasing
  subsequence), then the paired sentences in order inside each line gap,
  split the texts into gaps. What is left of a gap, with the moved units
  cut out of both sides, goes to `diffChars` as main calls it, after
  setting aside the shared start; the shared end is set aside only if the
  diff fails (setting it aside first picked the other reading of an
  insertion next to it). Lone insertions and deletions are slid so kept
  runs join (diff-match-patch's shift step, same cost): "the lantern" to
  "the old lantern" keeps "lantern" whole. Then each lone insertion or
  deletion is moved along the text it repeats to the best place to start
  and end (diff-match-patch's cleanupSemanticLossless: blank line, line
  break, sentence end, space), staying put unless another place scores
  higher; the shared start gives up its last letters only where that puts
  the edit at a line break, so it otherwise maps as on main. Without this a
  paragraph put in before one starting with the same letter ("Door ..."
  before "Dark ...", or a copy of the paragraph before) left the "D" in the
  shared start and a range on "Dark ..." stretched over the new paragraph
  (main does the same). A version that also refused shifts in the slide
  step that worsened the boundary was tried and dropped: it only moved
  ties into the support rule's count and lost slightly more.
- Support: an end mapped through a kept run of the diff counts only if the
  run has at least 12 characters; paired units, a gap's shared start or
  end, and the readings of a pure insertion or deletion count as they are.
  Otherwise the anchor is lost (null, not unchecked). The third commit also
  required 12 of the run's characters inside the range; the ninth review
  measured that losing 472 of 674 ranges with a typo inside and three
  other edits in the paragraph (main 8), so it was removed. A marker end
  whose own character is in no run at all may rest on the run just outside
  it (firm or 12 long); one whose character is in a run too short to count
  may do so only when what was typed between that outside run and its own
  run holds no white space (the edge word changed, not a word typed beside
  it). Both ends may rest outside only if some of the marker's own text is
  left in a run that would hold an end (so "hard" is not stored on "Mara"
  through their shared "ar"). The fourth commit rested an end in a short
  run whatever was typed, which let "always her through!" grow over
  "brisk" typed after it (main's marker rule, a point per end, keeps "hor
  through!"; this now detaches it). The fifth commit first took that back
  entirely, which detached markers main places exactly right: "of" to
  "long" and "only" to "slowly", where main's marker rule stores "long his
  face Esk" and "slowly quiet bridge on" (2 of the 40 markers in the
  restore case). The no-white-space condition keeps those, as main does,
  and keeps "brisk" out. A point needs a firm run or one of 12.
- Stretch: a range whose ends map through different runs is lost if a run
  starting in [from, to) in the current text starts outside the range in
  the base (a moved or deleted-and-retyped unit carried past it). Of the
  two rules the review offered, this one, because it names exactly what
  must not happen (text from outside the range inside the result) and
  leaves alone a range both of whose ends are in moved units that kept
  their order. A span starting exactly at `from` counts: a start resting
  on the run before it, or on the later reading, does not make it the
  start's own (seed 124 of the property test).
- N = 12, measured again after the H1 change with the property test's new
  rounds (below) over seeds 1 to 60 and 100 to 160. Results on text sharing
  nothing with their range: N = 10 gives 19 and 8 misplaced, 12 gives 4
  (seed 38: a rewritten paragraph keeps "almost through" and its last word,
  14 shared characters of which 7 lie inside the range, the case the
  in-range clause refused), 15 gives none; main gives 50,573 of about 3.7
  million. Ranges main places correctly that are lost: with edits spread
  over the scene 193 of 743,427 (0.03%); with clustered edits 4.1% (3.5%
  to 5.1% a seed) at 12 and 5.9% at 15. The spread-out rounds alone
  understated the cost: the 0.28% the third commit reported came from
  rounds where two edits rarely fall within 12 characters of each other.
  These are on the property test's generated prose, which has a small
  vocabulary and so more chance runs; on natural prose the review measured
  2.2 to 2.8% lost for an edit inside a range with two or three nearby
  (main lower), and 0.44% of comments and 0.39% of markers over all ranges
  in an edited paragraph (generated prose: 5 to 9% and about 4%), both
  measured on the fourth commit. For the edit at a range of 2 to 10 words with two or three more in its
  sentence or paragraph, ranges placed where they belong (ours, main): a
  typo inside 5,539 and 6,085 of 6,109, a word added inside 6,299 and
  6,668 of 6,683, a word removed inside 5,150 and 5,454 of 5,466; beside
  the range, ours places as many or more than main (a word added beside:
  6,013 and 5,426 of 6,042). Results holding 20 or more characters from
  outside their range: none in rounds without a move (main 127), none after
  a move (main 2,778), 42 after a sentence was deleted and typed again
  elsewhere (main 2,067), 34 of them where main's result for the same range
  is null or stays on the range (see known limits).
- Budgets in edit units of character diff, about D * D for edit distance D
  (measured 55 to 65 ns a unit past D = 400, plus about 3 ms per 40,000
  characters diffed), charged only for the diff, so the same texts give the
  same result however loaded the server is: `WRITER_DIFF_BUDGET` 1,000,000
  a pair (about 55 ms), 10,000,000 a mapper, floor 40,000;
  `APP_DIFF_BUDGET` 400,000, floor 4,000; `SAVE_DIFF_BUDGET` 6,250,000. No
  wall-clock bound is left.
- Pages call `mapper.prepare`, which yields with `setImmediate` between
  pairs.
- Markers on save: one synchronous comparison under `SAVE_DIFF_BUDGET`
  (edit distance 2,500) while the save holds the scene's row; a marker in a
  stretch past it is detached. The fourth commit had a 1,000,000 budget and
  then compared such a stretch again with `diffChars` in callback mode for
  up to 3 s. That mode waits about 1 ms per edit step, so in 3 s it reached
  only edit distance about 2,500: a rewritten paragraph of about 2,100
  characters before a marked sentence with a typo in it gave a 3 s save
  (900 to 1,600 characters: 1.5 to 2.2 s). Measured here on prose, the
  diff alone gives up at D = 2,500 in about 0.35 s; the whole comparison
  takes about 0.22 s for that case (keeps the marker), 0.29 s for 2,400
  characters (past the budget, detached), 0.4 to 0.5 s to give up on a
  120,000 or 500,000 character scene replaced outright, and up to about
  0.75 to 0.8 s at 2M. Only D squared is charged, so repetitive text can
  take longer for the same units (the review measured about 1.9 s at 2M).
  Main is slower in every one of these cases.
- `placeSuggestion` keeps the start-or-end rule (M2).
- Tests: a seeded property test against a ground-truth character map and
  main's mapper (`tests/main-anchor-oracle.ts`) asserts no misplaced range
  on unique text in any round (moves included), untouched unique lines and
  sentences always placed wherever they stand, nothing placed on unrelated
  text, no result stretched over 20 or more characters from outside it
  (after a move, none where main's result for the same range is not; after
  a sentence typed again, such cases listed and at most 8 a seed), and
  main's correct placements kept except those the support rule refuses
  (counted). Each round also has a clustered-edit case (an edit inside or
  beside a range and two or three more in its sentence or paragraph),
  where nothing is held out: what main places and this does not is counted
  as the support rule's (under 6% a seed) or as a tie, an equally short
  alignment main happened to share with the truth (under 0.05%; at most 48
  in a seed). A clustered result that takes in a word typed beyond the
  range's own text where main's does not is counted apart, as misplaced,
  and listed in the output (143 over the 121 seeds, at most 17 a seed,
  nearly all markers; bounded by the test). Most are a marker whose first
  or last word was deleted or replaced, with a word typed beside it
  ("Your snow bright, Mara, his" to "Your brisk bright, Mara,"). Seed 113's
  are an inner word deleted and a word typed just after the marker ("every
  carried or dark." to "every or idle dark.": the marker gives "every or
  idle", main null), and it can be more than one word ("every or pale
  idle"). Before the tenth review these went uncounted, as most have no
  true position. The narrowed L1 rule added 9 (134 before), all a first
  word replaced by a typed word sharing a letter, the same case as "of" to
  "long". None of this touches an accept. The
  rounds also delete a sentence and type it again elsewhere. Seeds 1 to 60
  and 100 to 160 pass except seed 38, on the unrelated-text check (above);
  CI runs seed 51.
- Known limits that stay: a copy of the original made right next to it can
  receive the accept when the original was edited (the text is identical;
  main refuses); the line and sentence passes are not budgeted, so one
  comparison at the 2M scene cap holds the thread for 100 to 230 ms, about
  300 ms (app budget) to 350 ms (writer budget) after the whole draft was
  replaced (a whole-draft replacement at 2M on save takes about 0.8 s in
  all); a paragraph whose only sentence changed, with every line around it
  rewritten, is not found; after a sentence is deleted and typed again
  elsewhere, with the paragraph between them lightly edited, a range or
  marker can stretch over that paragraph where main returns null
  (generated prose 16 results against main's 1,078, natural prose 7
  against 543, in the review's measurement; never an accept); a marker
  whose first or last word was deleted or replaced, or an inner word
  deleted, with a word (or two) typed beside it, can take in the typed
  text where main gives null (143 in the property test, above; never an
  accept); a marker whose word was replaced outright depends on what the
  two words share: "harbour" to "harvest" keeps it on "harvest" (the
  "har" joins the text before) and "slowly" to "quickly" on "quickly" (the
  "ly" joins the text after), as on main (the review saw the second
  detached on the fourth commit); "hard" to "Mara" detaches it (only a
  chance "ar" is shared), where main keeps it on "Mara"; a range with an
  edit inside it and others within a few letters
  of its ends is lost more often than on main (above). A whole-text conversion
  from CRLF to LF lost comments and suggestions on lines of ten characters
  or fewer (each such line sat in a kept run between two `\r` deletions, too
  short to count); since #1361 a base with `\r` is compared as `toLf(base)`
  when the current text has no `\r`, offsets moved across as `lfOffset`
  does. The reverse (LF base, CRLF current) is not handled: the editor
  never saves `\r`. Markers are mapped on LF text and were not affected.

## MCP endpoint, review round 5 (2026-11-22)

Part of #1175, branch `fix/mcp-review-5` on `staging/mcp-endpoint`. No
migration.

- Placing an edit in a scene that changed is a character diff on the
  server's one thread. A follow-up `suggest_edit` ran it with no limit (in
  `acceptedPatternEdit`, before the cheap checks and inside the staging
  transaction): 102 s on a 118k scene in review, 80 s here for the sibling
  case. `get_review_note` was bounded in edits but still paid the diff's
  fixed cost of tokenising the whole scene once per base revision (266 ms
  stall here for 30 edits on 30 revisions). Fixed in `review-anchor.ts`:
  the shared start and end are found by plain comparison (in 256-character
  slices, about 0.08 ms for 105k) and only the middle is diffed, and there
  is one mapper, `createAnchorMapper(budget)`, with a `DiffBudget` for the
  whole request: the longest middle a pair may have, the most edits one
  diff looks through (capped so its cost cannot pass what is left), and a
  total charged `middle + edits^2` per pair. `APP_DIFF_BUDGET` for apps,
  `WRITER_DIFF_BUDGET` for the writer's pages, the in-app Assistant, accept
  and bulk accept (one mapper for the batch), the marker remap on save and
  the export. Now 15 to 35 ms stall for the app cases; the writer's review
  page on the same rewrite takes about 230 ms and shows the suggestion as
  changed since (reject only; accept refuses it under the lock).
- Not exactly the old mapping: where several shortest alignments exist,
  diffing only the middle can pick another one than a diff of the whole
  texts (a property test showed it in about half of random small-alphabet
  cases). The unit tests hold the mapper to the whole-text diff exactly
  where the alignment is forced (removed and inserted characters from
  alphabets that cannot match), and elsewhere to keeping as many
  characters, landing next to the same character, and leaving the shared
  start alone. Surrogate pairs are never split.
- Spread-out small changes (a typo at each end of a long scene) still make
  the middle the whole scene, so each such pair costs the full tokenising;
  the budget caps how many a request does. A paragraph-level pass first
  would make those cheap too; left for later.
- `acceptedPatternEdit` no longer places the edit; `placeAcceptedEdit` does,
  after the own-note and follow-up-exists checks in `appEditLink`, and
  after the cheap checks in the re-read.
- The bounded fallback no longer places a range because its text stands
  once in the new scene: only the shared start or end.
- `slidingRateLimit` stamps with `performance.now()` and drops stamps later
  than now, so a clock set back cannot hold a key shut for an hour.
- A reading call that waited at the gate checks the credential and the
  instance switch again (the gate tells `work` whether it waited).
- The daily purge could deadlock with a code exchange (exchange locks the
  code, then the client through the grant's key; the delete locked the
  client, then the code through the cascade). It now skips clients with an
  unspent, unexpired code and locks the rest `for update skip locked`
  before deleting. A loop of twenty exchange-plus-purge rounds failed first.
- The return address is measured after cookie encoding (3800), and an
  older `return_to` cookie is deleted whenever a new target is refused, so
  a dropped oversized cookie cannot leave a stale one in place.
- `csrf.ts` leaves `/api/mcp` out (it reads no cookie), so a bodyless
  DELETE or POST with no Origin reaches the transport's 405 instead of a
  403. The stricter rule (no Content-Type counts as a form) stays for pages.

## MCP endpoint, review round 4: sign-in and app side (2026-11-21)

Part of #1175, branch `fix/mcp-review-4` on `staging/mcp-endpoint`. No
migration.

- Connecting from an app's other address ends the tokens that went to the
  first (round 3), but the exchange held the user row shared like any
  issuer, so it ran beside a refresh or another exchange: the refresh's new
  pair was issued after the exchange had looked and stayed live, two
  exchanges each missed the other's tokens, and an exchange and a refresh
  could wait on each other's token rows (a deadlock, a 500 at the token
  endpoint). `exchangeCode` now takes the exclusive user lock
  (`lockUserForRevocation`, then `accountUsable` without a lock, as
  `createPersonalToken` does). Three tests, thirty rounds each, that failed
  first: a refresh against the new-host exchange, two exchanges together,
  and all three at once.
- The consent page showed the app's name inside quotation marks in a
  sentence of Codex's own, so a name with a quotation mark in it could go
  on in Codex's voice. The name now stands in a box of its own under "It
  calls itself:", and `parseClientMetadata` takes quotation marks out of a
  name (apostrophes stay).
- "This app is already connected" no longer drops "Only allow this if you
  started it yourself" for an app on this computer, and says which
  connection ends when the request comes from the app's other address.
- A writer whose sign-in ended before they pressed Allow was sent to sign
  in and landed in the library, the app's request lost. The hook now
  remembers the consent page's address from the posted form's own fields
  (`returnToForForm`, the named OAuth fields only), so after signing in
  they are back at the same request, which the page checks again as it
  loads.
- A long host wraps in the Connected apps list (`.list-title`) and in
  "Return to ..." on the faulty-request page; the e2e reads where the text
  is drawn at 390 px, with a host that has nowhere to break.
- With the Assistant off for the account, the panel introduced any waiting
  draft as one "it wrote before". A draft row does not record who wrote it
  (an app's draft differs only in its note), so the line now covers both:
  "Drafts waiting for you, from the Assistant or from a connected app".
- Help: step 6 of connecting an app says what the page shows for an app on
  the writer's own computer.
- Not from this work: the right pane's resize handle is not hidden at narrow
  widths (computed `display: flex` at 390 px, though theme.css means to hide
  it at 960 px and below). `theme.css` and `PaneResizer.svelte` are the same
  as on main, so it is left for its own issue.

## MCP endpoint, review round 4: endpoint and tools (2026-11-21)

Part of #1175, branch `fix/mcp-review-4` on `staging/mcp-endpoint`. No
migration.

- A connection the database ended while it was checked out took the whole
  process down. When `transaction_timeout` passes, Postgres ends the session
  (FATAL 25P04); node-pg then emits `error` on the client, and a checked-out
  client had no listener (`pool.on('error')` covers idle clients only), so
  Node exited on the unhandled event. `createPool` now puts a listener on
  every client as it connects, which logs `db.client_error` and nothing
  more; the query in flight, or the next one on that client, fails as an
  ordinary error and the pool replaces the connection. The worker makes its
  pool with the same function, so it is covered. Other paths that end a
  session had the same exposure and are covered by the same listener: an
  administrator's `pg_terminate_backend`, a Postgres restart or failover
  while a client is checked out (every open transaction and every
  `pool.connect()` user: staging calls, the sign-in transactions, the
  worker's jobs), `idle_in_transaction_session_timeout` or
  `idle_session_timeout` should an operator set them, and a network drop.
  `statement_timeout` (30 s, set by the pool) only cancels the statement and
  never had it. Tests that failed first (`tests/integration/db-pool.test.ts`,
  and one in `mcp-endpoint.test.ts` that lets the timeout fire inside a
  staging call): an unhandled "terminating connection due to transaction
  timeout" and "Connection terminated unexpectedly" respectively.
- Read tools ran with no limit on how many at once, and `search_text` took
  seven connections for one call. With the production pool (ten connections,
  five seconds to get one), one writer's two apps spending a minute's
  reading in one burst on a universe of about 3 MB made another writer's
  longest save 2.2 s and ran the pool dry ("timeout exceeded when trying to
  connect"). Now: reading calls go through a gate in memory (two at once
  per writer, three in the process, twenty waiting for ten seconds at most,
  then "Too many calls at once. Try again."); `search_text` runs its queries
  one after another on this surface; `get_review_note` selects only the
  requested note's edits before placing them in the scene, where it used to
  place every suggestion of the story and filter after. The same tests now
  pass with the other writer's longest save under 0.7 s (the bound in the
  test), also while a 40-edit
  pattern note is staged and the writer saves the same scene.
- The staging queue became the same gate (`mcp/call-gate.ts` replaces
  `staging-queue.ts`), keyed on the writer alone: it was first come first
  served per writer and universe, so a writer with many universes could
  take every running place. A free place now goes to the writer who has
  waited longest for a turn, and a writer has one staging call running
  whatever the universe. The staging total went from three to two so that
  staging and reading together hold at most half the pool.
- The per-minute budgets for MCP calls and requests used the fixed-window
  limiter, which lets through twice the limit across a window boundary.
  `slidingRateLimit` (rate-limit.ts) keeps the times of the allowed calls
  and counts those of the last minute; the MCP keys use it, everything else
  keeps the fixed window.
- The check a staging call makes after its wait also asks whether access for
  outside apps is still on for the instance.
- `suggest_entity` over MCP answers "That name cannot be suggested." for a
  name that is taken, already waiting or was turned down, so an app cannot
  tell which; the in-app Assistant keeps the detailed answers.
- `get_review_note` ran a character diff of the scene as it was against the
  scene as it is, in the server's own thread, with no limit. For a 20 KB
  scene rewritten from top to bottom one diff took about nine seconds here
  (half a second when part of it was kept), during which the server answered
  nobody, and an app could ask many times a minute. Over MCP the diff is now
  stopped once the texts differ by more than 500 characters added and
  removed (jsdiff's `maxEditLength`; `REVIEW_NOTE_DIFF_MAX_EDITS`), which
  costs about 25 ms; the cost grows with the square of the limit (a second
  at 4000). Past the limit an edit is placed without a diff when it sits in
  the start or end the two texts share, or its text stands exactly once in
  the scene; otherwise the answer carries "The text has changed since; the
  edit may no longer apply." in place of the paragraph. The test that failed
  first: four calls on such a scene took 35 s; they now answer in under
  0.4 s with the server's thread never held for 0.1 s. The review page and
  the in-app Assistant are unchanged, and the review page's own diff cost
  is for a separate issue.

## MCP endpoint, review round 3: endpoint, tools and sign-in fixes (2026-11-21)

Part of #1175, branch `fix/mcp-review-3` on `staging/mcp-endpoint`. No
migration.

- The staging queue was keyed on client and universe, so a writer with
  several apps (or tokens) still had several staging transactions at once,
  each holding the lock a save of the scene waits on, and enough of them
  emptied the pool. The key is now writer and universe, for the queue and
  for the advisory lock inside, and three staging transactions at most run
  in the whole process (`MAX_STAGING_TRANSACTIONS`), the rest waiting in
  memory. The test that failed first: six apps of one writer staging two
  40-edit notes each on a large scene while `saveSceneBody` runs on it and a
  second writer saves; the writer's longest save was 3.0 s before, and is
  0.15 to 0.17 s now, the other writer's 25 to 71 ms, with three connections
  busy at most.
- A waiting call had no deadline. It gives up after 20 seconds with the same
  "try again" answer, and passes its turn on only when the calls ahead have
  finished, so the next never runs beside them. The transaction itself has
  `transaction_timeout` of 30 seconds (Postgres 17 and later; the project
  runs 18), so a call that hangs cannot hold its key or its locks for good.
- Checks made before the wait were not repeated after it: a queued call
  still staged after the app was disconnected or the universe trashed. The
  dispatcher asks the endpoint again inside the transaction
  (`external.stillAllowed`: token and grant live, account usable, universe
  still the writer's), and a no answers as for a universe that is not
  theirs.
- `subscriptions/listen` is refused (`maxSubscriptions: 0` on the SDK
  handler). Checked that `tools/list` and `tools/call` still answer for the
  2025 handshake and for the 2026-07-28 sessionless requests.
- A pattern note on a scene trashed mid-call kept the note and the edits
  staged before the trash. `createSuggestion` reads `deleted_at` under the
  scene revision lock and says the scene is gone; for an app the handler
  throws, which rolls the call's transaction back. For the Assistant in the
  app, which has no outer transaction, the edit is refused as before.
- The drafts ceiling counted drafts on trashed scenes and stories.
- Sign-in. An exchange that changes a grant's `redirect_host` revokes the
  grant's other tokens. `createPersonalToken` takes the exclusive user lock
  (six at once made five before). `lockUserForRevocation` is FOR NO KEY
  UPDATE, which still conflicts with the issuers' FOR SHARE but not with the
  FOR KEY SHARE of an insert that references the user; the race tests were
  rerun and a new test holds a key-share lock and checks a revoke does not
  wait. A refused Allow showed "This link does not work", because the form
  posts to the action's address, which no longer carries the request; the
  page shows the refusal first. The consent page says 'An app calling itself
  "Name"' and puts where the answer goes on its own line.
- The text for the suggest permission now lists everything it allows
  (entries, split proposals and drafts as well), on the consent page, the
  token form and in the help.
- App side. The draft link (`?scene=&draft=show`) on a narrow window showed
  the writing pane with the draft out of sight: taking the marker off the
  address is a navigation, and a navigation switches to the writing. That one
  keeps the pane. "Split here" is named "Split here: scene" so the name
  starts with the label. The review error banner sits on a solid surface, and
  a refusal in the guided pass is no longer handed to the page as well, so it
  is said once, in the card. The consent page, Connected apps and a
  universe's Suggestions are in the accessibility pass.
- Looked into, not changed: `e2e/author-review.spec.ts` "accepts several
  suggestions together" fails now and then with the word typed after the
  last accept missing after a reload, though the pill said saved. At three
  workers it failed 6 of 96 runs on this branch and 4 of 96 on main, so the
  branch is not the cause; the accept's success path in the client is the
  same on both. It looks like the same fault as the test above it in that
  file ("typing immediately after an accept"), which failed 2 of 24 on main.

## MCP endpoint, review round 2: app side fixes (2026-11-21)

Part of #1175, branch `fix/mcp-app-side-review-2` on `staging/mcp-endpoint`.
No migration.

- Turning access on. The form was a plain POST and its refusal (a wrong
  password or code) came back under "Apps with access", below the fold on a
  phone. The form is enhanced and keeps what was typed, the refusal has a
  scope of its own (`access`) and shows beside the button. The e2e checks it
  is in view at 390 px wide and at the default size.
- The guided pass after a refused accept. Focus goes to the step's card (the
  pressed button is disabled or replaced, which dropped it to the page). When
  the writer is in Edit and the suggestion was revised under them, the card
  shows "The suggestion now reads" with the new wording above their own,
  which is kept. The refusal line already has `role="alert"` from the sign-in
  branch.
- An authenticator code works once, so turning access on and then making a
  token with the same code is refused. The refusal, a hint under the token
  form's code field and the help article say to wait for the next code.
- Help: a password change disconnects the apps but leaves access on, so only
  the apps need connecting again. The article said to turn access on again.
- "Split here" on a proposal from an app. The shared locate follows a passage
  into a sibling scene, which is right for the Assistant's chain of splits in
  one chat. For a stored proposal the writer was shown one scene, so a
  passage that has moved to another gets the stale sentence and nothing is
  split.

## MCP endpoint, review round 2: endpoint and tools fixes (2026-11-21)

Part of #1175, branch `fix/mcp-tools-review-2` on `staging/mcp-endpoint`,
stacked on the sign-in branch because both add a migration (0101 there, 0102
here: one nullable column, `review_suggestions.revised_at`).

- The staging lock emptied the pool. Round 1 made an app's staging calls for
  one universe take a transaction advisory lock, which is right for the
  checks but means every waiting call sits on a pooled connection: 30 calls
  at once from one grant took all ten, and anything else the server did
  waited for a connection. The calls now queue in memory first
  (`mcp/staging-queue.ts`: a promise chain per key, a count of who is in
  line), so only the call whose turn it is has a connection. Eight may wait;
  a call past that is answered "Another call is still running. Try again."
  without waiting. The advisory lock stays inside the transaction as the
  database's own copy of the rule, and the transaction sets `lock_timeout` to
  two seconds, so if that lock (or any other, such as a row the writer's save
  holds) is not free the call gives up with the same answer. The timeout
  covers the whole transaction on purpose: an app should never wait long on
  the writer either. The test that failed first: 30 calls at once had all ten
  connections busy; now at most two (the call at work and the test's own
  query).
- How long a save can wait on an app. A staging call is one transaction, so
  the scene's revision lock (what a save of that scene waits on) is held from
  the call's first edit to its end. The outer transaction was kept: it is what
  the advisory lock lives in, and it makes a pattern note land whole or not at
  all. Measured instead: a 40-edit pattern note, the largest a call takes,
  held the lock for 0.34 to 0.45 s here; a single edit for a few
  milliseconds. A test asks for the lock over and over during a 40-edit call
  and fails if any wait passes two seconds. What was not done: shortening the
  per-edit work (each edit runs its ceiling check, repeat check and insert in
  turn) so the hold is shorter still. Worth doing if a pattern note ever
  grows past 40 edits.
- One revision for each writer reply. An app could revise its suggestion any
  number of times on one reply, and each revision refuses an accept of the
  earlier wording, so a looping app could keep an accept from landing.
  `revised_at` is set on every revision; an app's revision is refused when
  the writer's last comment is not newer than it.
- A ceiling on drafts: 20 undecided drafts from apps in a universe. The
  drafts table does not say who wrote a draft, so an app's draft is told by
  what it is: ready, with no job (the Assistant's always has one). Counted for
  the writer across apps, so two apps staging at the same moment can pass it
  by one; not worth a lock.
- `nameTaken` ran three queries at once on one transaction client, which the
  driver warns about. They run in turn.

## MCP endpoint, review round 2: sign-in fixes (2026-11-21)

Part of #1175, branch `fix/mcp-sign-in-review-2` on `staging/mcp-endpoint`.
Four lows, nothing above. Migration 0101 adds one nullable column.

- The consent page's code was a bare insert outside the user-row lock, so an
  Allow already in flight could leave a live code behind a password change, a
  reset or a Disconnect. `createAuthorizationCode` is now a transaction that
  holds the user row shared (through `accountUsable`), checks that the session
  that pressed Allow is still live (same user, not revoked, not expired), and
  only then inserts. It returns null when refused and the allow action answers
  403 with a sentence that says to sign in again. The session id is optional
  in the function so the token tests can still make a code without a browser
  session; the route always passes it.
- `revokeToken` (the revoke endpoint) ran outside the lock, so it could answer
  200 while an overlapping refresh left a live pair. It is now a transaction:
  read whose token it is, lock the user row for revocation, revoke the family.
- Lock order inside a family. Two issuers of one account both hold the user
  row shared, so a replayed code and a refresh (or two replays) could take
  token rows in opposite orders. Rather than order the row locks, every path
  that touches a family (`refreshTokens`, `revokeFamily`) first takes a
  transaction-scoped advisory lock on `oauth-family:<id>`, after the user lock
  and any code row and before any token row. One lock is easier to reason
  about than an ordering across three callers, and a family is one
  connection, so nothing useful is serialised away.
- Which host a grant shows. A self-registered client may list this computer
  and one remote host; it was listed and attributed as "localhost" even when
  the code went to the remote host. `oauth_grants.redirect_host` records the
  host of the redirect address the code went to (self-registered clients
  only; a client named by a metadata document is vouched for by where the
  document lives, so it stays null), and `listGrants` and `resolveBearer` use
  it before the client's stored host. Rows from before the column, and
  personal tokens, fall back. Connecting again from the other address updates
  it: the grant is one connection and shows where it was last made from.
- A personal token handed back at the revoke endpoint left its grant live, so
  it stayed in the list and counted toward the limit. `revokeToken` revokes
  the grant too when the token is a personal one.
- The guided pass, found by CI on this branch (`e2e/pattern-pass.spec.ts`,
  the first test). The refresh after a refused accept, added with the app
  side fixes, makes the "text changed" notice appear, so a stale edit showed
  that notice and the refusal line under it, both with the class
  `rv-anchor-lost`. The refusal line has a class of its own now
  (`pp-failure`, same look, `role="alert"`) and is not shown once the passage
  is gone: the notice already says it, and there is no Accept left. The test
  is unchanged.
- Tests. A deterministic one holds the user row shared and checks that
  `revokeToken` waits. The raced ones (revoke against refresh, a replayed code
  against a refresh and a revoke) passed before the fix as well, since the
  window is narrow; they are there as guards, not as reproductions. The test
  events for the consent page now carry a real session row.

## MCP endpoint, review round 1: app side fixes (2026-11-21)

Part of #1175, branch `fix/mcp-app-side-review` on `staging/mcp-endpoint`. No
migration of its own: the indexes this review asked for went into 0100 with
the tools batch.

- Review cards. The name, the host and the "App" chip shared one nowrap line
  that cut from the right, so a long name hid the two parts that say what
  wrote the note. The name and chip are now a flex line where only the name
  gives way (`.rv-who-line`), and the host is a line of its own that wraps
  (`.rv-who-host`). The views still carry one label ("Name (host)", from
  `clientDisplayName`); `appAuthorParts` in `review-ui.ts` takes it apart, so
  the server shape did not change. Avatar initials come from the name alone.
  The Suggestions list and the draft card put the label in wrapping text and
  needed nothing.
- An app's note, and its replies, render through `renderReplyMarkdown`, the
  renderer used for the Assistant: raw HTML escaped, images as their alt
  text, links limited to http, https and mailto. A suggested entry's
  description keeps its line breaks (it stays plain text).
- The personal token form is enhanced. A refusal keeps the name; a new token
  is scrolled into view, focused and selected.
- A split proposal that can no longer be placed tells the writer one
  sentence, whatever the locating code said (its wording is for the program
  that proposed).
- `decideEntityProposal` and `decideSplitProposal` take the universe of the
  page and filter on it in the query that finds the proposal. Before, the
  entity decision committed and was compared afterwards, and the split had no
  check.
- Suggestions uses `FormStatus`; the scene link in a split row is underlined
  in the body colour like the other prose links (`.list-title a`).
- Help: an app's notes show its address under its name, a personal token's
  show "personal token"; suggested edits, suggested entries, proposed splits
  and undecided drafts are not exported (review comment threads are, through
  `export-reviews.ts`, an app's included).
- Not done here, to be filed: focus and an announcement after each decision
  on the Suggestions page, disconnecting an app while the admin switch is
  off, and a sign elsewhere that something is waiting.

## MCP endpoint, review round 1: endpoint and tools fixes (2026-11-21)

Part of #1175, branch `fix/mcp-tools-review` on `staging/mcp-endpoint`,
migration 0100 (indexes only).

- Writer trust (H1). `update_suggestion` could change a pending edit's text
  at any moment, and Accept sent only the id, so the writer could apply text
  they never saw. The same held for the in-app Assistant's revise. Now every
  accept form sends `seen`, a SHA-256 of the replacement as the page showed it
  (`suggestionStamp`, carried on `SuggestionView.stamp`), and
  `decideSuggestion` reads the suggestion `for update` inside its transaction,
  after the scene row, compares, and applies the text it read there. It used
  to read the replacement before the transaction; a test that races an accept
  with a revision showed unseen text landing. A stamp was picked over a
  revised-at column because it needs no migration and is exact: a revision
  back to the same text is the same proposal. `textHash` was not used; it is
  not collision resistant and the other side is a program. The page actions
  refuse an accept without `seen`; the function takes it as optional for the
  callers that are not a page (tests, the bulk path passes a map). The only
  accept paths are the three forms on the review page (card, guided pass,
  "Decide together"); nothing in the editor or the chat accepts a suggestion.
  On a refusal the card and the list reload.
- Over MCP `update_suggestion` also needs the writer to have written last in
  the edit's discussion. Everywhere, a revision must change something and
  must not repeat another pending edit of the same author
  (`updateAssistantSuggestion`, now one transaction with the row locked).
- Errors (M1). The write cases of the dispatcher's switch were returned
  without `await`, so a throw skipped its catch and reached the caller: over
  MCP the SDK answered with the error's message, which for a query is the
  statement and its parameters. The same on main sent the throw up the in-app
  tool loop. All cases are awaited; a database error is never quoted, to the
  model or the app; `callMcpTool` has a catch of its own around everything
  after the rate limit; the log line carries the tool and the error code only;
  a null character in any string argument is refused before any query.
- Trashed scenes (M2). `reachableStory` and `isOwnNote` join the scene and
  require it live, so `reply_in_thread`, `update_suggestion`,
  `get_review_note` and a `suggest_edit` linked by `patternNoteId` or
  `followsSuggestionId` all miss on one.
- Whose thread (M3). `reply_in_thread` took any thread of the story. It now
  takes a note the app opened or the discussion under its own edit
  (`isOwnThread`). A thread the writer opened is refused too: the earlier
  test that replied in one was a convenience of the test, not a rule; an app
  has no tool that would tell it such a thread's id.
- Calls sent together (M4). The duplicate refusals and ceilings were check
  then insert. An app's staging calls now take
  `pg_advisory_xact_lock(hashtext('mcp-staging:<client>:<universe>'))` in the
  dispatcher and run inside that transaction. Universe and client was chosen
  over scene and client so one lock covers the scene tools and
  `suggest_entity` alike; at 30 staging calls a minute nothing is lost. The
  handlers that catch a unique violation insert inside a transaction of
  their own (a savepoint here), so the refusal does not abort the call.
  Unique indexes back the one-row rules for callers outside that lock (the
  Assistant and an app suggesting the same name). The follow-up index covers
  apps only: the Assistant's rows on main may already hold repeats, and its
  re-read runs one at a time. The turn check of `reply_in_thread` moved under
  `addComment`'s thread lock.
- `update_suggestion` gives "No suggestion with that id." for anything that
  is not the app's own pending suggestion (L2). `stageAppDraft` no longer
  discards a failed draft of the writer's on that scene (L3).
- The indexes on `client_id` and `scene_id` asked for in the app-side review
  (L4) are in the same migration.
- Not done here, to be filed: `get_review_note` re-anchoring the whole story
  per call, and blocked calls counting against the grant's rate bucket.

## MCP endpoint, review round 1: sign-in fixes (2026-11-21)

Part of #1175, branch `fix/mcp-sign-in-review` on `staging/mcp-endpoint`. No
migration.

- A self-registered client could list redirect URIs on several hosts, and the
  consent page named the first one, not the one the answer went to. A
  registration and a metadata document are now refused when their redirect
  URIs name more than one remote host. Loopback addresses may sit beside the
  one remote host, because desktop clients register both (a first cut refused
  that mix and was relaxed before merge). The consent page names the host of
  the redirect URI in use, which also covers rows registered before the rule:
  a loopback redirect shows the loopback name and "The app runs on this
  computer", never the remote host. A registered client that lists a loopback
  address is stored under it, so Connected apps does not show a remote host a
  local program merely listed.
- `client_name` loses format characters (`\p{Cf}`: bidi overrides, zero-width
  marks) as well as control characters.
- Turning the account switch on asks for the password and, with two-factor on,
  the code, through one `confirmIdentity` helper shared with `createToken`
  (same throttle). Turning it off asks for nothing. While off, the section
  shows a small form instead of the toggle.
- "Sign out other sessions" does not revoke grants or tokens. It is about
  browsers; an app is disconnected from its own list. Left as is on purpose.
- Revocation against issuing: `exchangeCode`, `refreshTokens` and
  `createPersonalToken` take the user row `for share` before anything else,
  and `revokeAllGrants` and `revokeGrant` take it `for update`. The issuers
  read the owner's id by hash without a lock first, then lock the user, then
  the code or token row, so the order is always user first and there is no
  cycle with a prior live grant. Tests race the two forty and twenty times.
- `revokeGrant` spends that user and client's unspent codes, so a consent
  given just before Disconnect cannot be exchanged after it.
- A faulty authorize request for a known client and redirect used to be
  answered by a redirect to the client with the error. It now shows "This
  request cannot be answered" with a "Return to <host>" link carrying the same
  error; the allow and deny actions answer 400 on such a request. The writer's
  own Deny still redirects.
- Suspending an account revokes its grants and tokens in the same transaction.
- Looked at and left: a DELETE to `/api/mcp` with no Origin and no content
  type is refused by the hook's cross-site form check with a plain 403 in
  production, before the route, where the transport would have said 405. The
  endpoint issues no session id, so a client following the spec has no reason
  to send one.
- Not done here, to be filed: a grace window for a refresh token used twice,
  a throttle and negative cache on metadata document fetches, and per-address
  limits for hosted clients.

## MCP endpoint, lane 9: documentation (2026-11-21)

Part of #1175, branch `docs/mcp-endpoint` on `staging/mcp-endpoint`. No code
beyond the help index entry.

- New help article `connecting-apps` ("Connecting an app"), written for
  someone who has never connected anything: what it is, the steps, what an
  app may do, where to find what it left, disconnecting, and what to do when
  it does not connect. The Connected apps section of `account` stays as the
  reference and links to it.
- `docs/SELF-HOSTING.md` has a "Connected apps (MCP)" section: claude.ai and
  Claude Desktop connect from Anthropic's servers, so the instance must be
  reachable over public HTTPS; `ORIGIN` must be the public URL; which paths a
  proxy must pass. The in-app self-hosting article says the same in plain
  words.
- `assistant.md`: the status header now says the toolbox is also served over
  MCP. The exception list was written lane by lane and is complete as of
  lane 7. The old note that the Assistant uses "no MCP" is in the Phase 9
  entry of this file, further down; it describes how the Assistant's own
  model gets its tools (in-process function calling), which is still true,
  so it stays as written.
- Not in this round, by decision: the pass card (MCP Apps), a
  `decide_suggestion` tool and the `apply` permission.
- Left for later, found while building: a count of waiting suggestions
  outside the universe's settings, and a notification when an app stages
  something.
- The help link in the top bar opens the new article while Connected apps is
  the open section of the account page.

## MCP endpoint, lane 8: personal access tokens (2026-11-21)

Part of #1175, branch `feat/mcp-personal-tokens` on `staging/mcp-endpoint`.
No migration: the two `kind` columns are plain text and gained a value each.

- A personal token is a grant on a client row of kind `personal`, with one
  `api_tokens` row of kind `personal`. The alternative was a token row with
  no grant and no client, carrying its own name and permissions. That would
  have needed new columns and a second path through everything keyed on the
  client: the `client_id` on review rows and proposals, the "only your own
  note" rules, the waiting-note ceilings, the rate limits and the log line.
  Giving the token a client row of its own made all of that apply unchanged,
  and `resolveBearer` only had to accept one more token kind.
- The OAuth side cannot reach a `personal` client: `findClient` returns only
  `dcr` rows for a non-URL id, the row has no redirect addresses, and a
  personal token is not a refresh token. `resolveBearer` also refuses a token
  whose kind and client kind disagree.
- Its host is the fixed text `personal token`, which no registered app can
  have as a host, so "Name (personal token)" cannot be imitated.
- Making one re-checks the password under the shared re-auth throttle, and
  the TOTP code when two-factor is on. The secret is in the action's answer
  only; the page data never holds it.
- Revocation needed no new code: `revokeGrant` (one token, owner-scoped) and
  `revokeAllGrants` (switch off, password change, reset, scheduled deletion)
  already cover grants and tokens of every kind.
- The clean-up revokes the grant of a personal token whose row has expired
  and been deleted, so it leaves the list; until then the list says Expired.
- Tests: the lifecycle and the account actions in `mcp-oauth.test.ts`; in
  `mcp-endpoint.test.ts` a table runs every tool with a personal token
  against another writer's universe and ids and the writer's own muted and
  trashed scenes.
- Also in this branch: the prompt wording fixes (the shared builders take the
  source of the world details; a review of an untitled scene names it by id;
  the rewrite prompt reads as a rewrite).

## MCP endpoint, lane 7: proposals and app drafts (2026-11-21)

Part of #1175, branch `feat/mcp-proposals` on `staging/mcp-endpoint`.
Migration `0099_mcp-proposals` (two new tables, nothing rewritten).

- `suggest_entity` on both surfaces, `propose_scene_split` now offered over
  MCP, and `stage_scene_draft` over MCP only. All three need `suggest`.
- New tables rather than a reuse of `entity_suggestions`: that table hangs a
  field suggestion (alias, detail, summary) off an entry that exists, with a
  target id and a job. A proposal for a new entry has no target, so it got its
  own table and its own list. The accept path inserts the row the same way
  the Plan sidebar's create does and queues the universe mention scan.
- The list lives in the universe's settings as a Suggestions section with a
  count in its link, built from the existing list primitives
  (`UniverseSuggestions.svelte`). The tool results give the app the link.
- The split store is used by apps only. Sharing it with the in-app card was
  considered and left: the card already confirms through the split endpoint
  with the text re-located at confirm time, and moving it would change a flow
  that works for no gain. Confirm from the store reuses `locateSplitInStory`
  and `splitScene`. The proposal is claimed before the split and put back if
  the split is refused, so two confirms cannot both split.
- App drafts needed no schema change. The row is an ordinary `ready`
  `assistant_drafts` row with the app's label in `note`, which the draft card
  already shows, and the unique index gives the one-undecided-draft rule. The
  writer's fill, add as new scene, and discard are untouched.
- The `write`, `draft` and `draft-chapter` prompts now end by staging with
  `stage_scene_draft` for a connection that may suggest.
- Deferred: a count of waiting suggestions outside the universe's settings
  (the Plan sidebar or the library), and a notification when an app stages
  something.

## MCP endpoint, lane 6: prompts (2026-11-21)

Part of #1175, branch `feat/mcp-prompts` on `staging/mcp-endpoint`. No
migration.

- Eleven MCP prompts, one per Assistant flow (`src/lib/server/mcp/prompts.ts`),
  registered on the per-request server next to the tools.
- One source for the instruction text. `review` and `copyedit` call
  `buildReviewMessage`; `write` and `rewrite` call `buildCoauthorMessage`;
  `draft` and `draft-chapter` call `buildSceneDraftMessage`; `catchup` calls
  `buildRecapMessage`. For the two staged passes the shared sentences in
  `prompts/review.ts` became constants, used both by the staged builders and
  by two new briefs for an agent that runs the pass itself. The `/who` and
  `/find` asks moved out of the chat panel into `assistant-slash.ts`. Unit
  tests assert each prompt contains its builder's output, so a change to the
  Assistant's instruction changes the prompt with it.
- Prompts do not read the database. The alternative was to look up the scene
  to put its title in the prompt and refuse a foreign id there; that would
  have added a second place where ownership is decided. A prompt for another
  writer's ids is the same text around those ids and nothing else (tested);
  the tools refuse the ids.
- The review prompt therefore says `Review the scene "this scene" (id: ...)`,
  the builder's wording for an untitled scene.
- Arguments are text. Ids must look like ids, free text is capped (the brief
  at the draft brief's cap), `focus` takes the review categories, `words` is
  clamped as the draft form clamps it. A bad argument is a protocol error
  that names it.
- Review and copyedit are per scene. A chapter or a story is the agent
  running the prompt scene by scene, where Codex would queue a background run.
- The pattern caps moved to `prompts/review.ts` (re-exported from
  `pattern-pass.ts`), so the prompts module does not import the gateway.

## MCP endpoint, lane 5: the guided pass and reading notes back (2026-11-21)

Part of #1175, branch `feat/mcp-guided-pass` on `staging/mcp-endpoint`. No
migration.

- Two read tools in the shared registry, `list_review_notes` and
  `get_review_note`, backed by `listOwnNotes` and `getOwnNote` in `review.ts`.
  "Own" is the caller: the Assistant in the app, the connected client over
  MCP (`writtenBy`). They are in the Assistant's default set, so it can check
  what became of an earlier note when asked.
- Replies are filtered to the writer's and the caller's own. A guest
  reviewer's comment in the same thread is not shown, and neither is another
  app's or (to an app) the Assistant's. The "writer wrote last" flag is worked
  out over the same filtered list, so a guest's aside after the writer's
  question does not hide the question.
- `get_review_note` takes a note id or an edit id, since a loose
  `suggest_edit` has a discussion too and no note to hang it on. An edit
  someone else linked to the note (the Assistant's follow-up on an app's
  note) is shown with `yours: false`.
- The edits come from `listSuggestions` for the story, filtered, so the
  anchors (and so "the paragraph as it now stands") are the review page's own.
  That reads every suggestion of the story for one note; the review page pays
  the same on each load, so it was not worth a second anchoring path.
- A note on a scene in the trash is not found; one in a muted or trashed
  story is not found either (the same `reachableStory` check as lane 4).
- `suggest_edit` over MCP: `patternNoteId` must be a note the app opened;
  `followsSuggestionId` must be an accepted edit in such a note, in the same
  scene, and the edit must fall inside `paragraphWindow(..., 1)` around where
  the accepted text now sits. One follow-up per accepted edit per app,
  counted whatever became of it, so a rejected follow-up is not retried in a
  loop. The window size is one constant (`FOLLOW_UP_NEIGHBOURS`) shared with
  the Assistant's re-read.
- The re-read (`pattern-reread.ts`) accepted only a note whose first Assistant
  comment existed; it now takes the thread's opening comment and requires the
  Assistant or an app to have written it. Its follow-up stays the Assistant's.
- `?pass=<note id>` on the story review page starts the pass once, when the
  page first loads, if the note is there and has pending edits. The parameter
  is left in the address, so a reload opens the pass again.
- Not done, on purpose: the in-app Assistant does not answer in an app's
  thread. The app answers for itself (it reads the writer's reply with
  `get_review_note`), so there is one voice per note. This replaces the line
  in the lane 4 notes that deferred it here.

## MCP endpoint, lane 4: staging tools and the app as author (2026-11-21)

Part of #1175, branch `feat/mcp-staging` on `staging/mcp-endpoint`,
migration 0098.

- A fourth review author. `review_comments` and `review_suggestions` gain
  `client_id` (set null when the client row goes), `client_name` and
  `client_host`. The name and host are copied at staging time and
  `client_host` being set is what marks the row as an app's, so attribution
  does not depend on the client row, which the worker prunes. One function
  (`clientAuthorName` in `review.ts`, over `clientDisplayName`) turns the two
  into the label.
- The Assistant's own-write rules were generalised to "a program's own
  writes" (`MachineAuthor`, `writtenBy`): the duplicate checks, the retried
  pattern note, and the revise-own-pending-suggestion rule each compare on
  `assistant = true` or on `client_id`. Two apps, or an app and the
  Assistant, never dedupe against or revise each other.
- Like the Assistant's, an app's notes cannot be retracted by anyone; the
  writer resolves, rejects or clears them.
- `reply_in_thread` and `update_suggestion` take the target id as an
  argument over MCP. The check (`reachableStory` in the dispatcher) requires
  the story to be the writer's, live, unmuted and in the named universe;
  anything else is "No thread with that id." or "No suggestion with that
  id.".
- Three guards against a looping client: the staging rate limit, the
  ceiling of 100 waiting notes per scene and app, and the rule that an app
  does not reply to its own latest reply. The last one was not in the issue;
  it is the cheapest way to stop a reply loop, which the ceiling does not
  count.
- `leave_comment` tells an app the new thread's id so it can reply there
  later. The in-app result is unchanged.
- The review UI shows an app's notes with an "App" role chip and plain-text
  bodies (the Assistant's are rendered as markdown; an app's are treated
  like a reviewer's).
- Deferred to lane 5: "Work through this" on an app's pattern note and the
  re-read after an accept. No notification is sent for an app's note.

## MCP endpoint, lane 3: the endpoint and the read tools (2026-11-21)

Part of #1175, branch `feat/mcp-endpoint` on `staging/mcp-endpoint`, no
migration.

- `/api/mcp` on `@modelcontextprotocol/server` 2.x, stateless, with the
  SDK's fallback for 2025-era clients left on. One handler for the process;
  the route resolves the bearer token and passes the connection in, and the
  SDK builds a server per request from it.
- The tools are the Assistant's own. `list_universes` and `list_stories`
  are in the shared registry marked `external`, never offered in the app and
  refused by the dispatcher there. `mcp/tools.ts` adds the required
  `universeId` argument and runs `ownsUniverse` on every call.
- "Not found" is uniform. Ids that are not uuids are a miss in the
  dispatcher instead of a query error, and a handler that throws now flags
  the outcome so the endpoint answers "The tool failed" and keeps the error
  text in the log, not in the reply to an outside app.
- `get_entity` and `find_appearances` now require the entity to be in the
  context's universe. The check is in the dispatcher, so the in-app
  Assistant gets it too; before, an id from another of the writer's own
  universes resolved.
- `get_scene` is capped at 120,000 characters over MCP (the in-app cap
  stays at 200,000), and any result at 140,000, because clients cut a
  result at about 150,000 characters.
- Origin: a request whose `Origin` is not this site's is refused. That
  rules out a browser-based client on another site until someone needs one;
  the place to allow it is the check in the route.
- Rate limits are in-memory like the others, so the single-replica note in
  SELF-HOSTING applies. Numbers are in `mcp/constants.ts`.
- Deferred: the staging tools and their author kind (lane 4), prompts,
  reading a long scene in parts.

## MCP endpoint, lane 2: the OAuth server (2026-11-21)

Part of #1175, branch `feat/mcp-oauth` on `staging/mcp-endpoint`, migration
0097. The authorization server an outside app signs a writer in through; the
MCP endpoint itself is the next lane.

- Both ways for a client to name itself are supported: self-registration
  (`/oauth/register`) and a metadata document at an https URL. The metadata
  advertises `client_id_metadata_document_supported` and the `none` token
  method, which is what makes a client that supports documents use one. A
  document is fetched through the egress guard (private addresses always
  blocked), capped in size and time, cached for a day, and a stale copy is
  kept when a re-fetch fails.
- Clients are public only. Redirect addresses are https, or http on
  localhost, 127.0.0.1 or [::1], where the port is ignored when matching.
  Custom URL schemes are refused; a desktop app is expected to use loopback.
- The app name is stored with the host Codex checked, and
  `clientDisplayName` in `src/lib/mcp-access.ts` is the one place that decides
  how the two are shown.
- Lifetimes and limits are in `src/lib/server/mcp/constants.ts`: code 1
  minute, access 1 hour, refresh 30 days sliding. A refresh token is replaced
  on each use and a second use of a spent one revokes its family, with no
  grace window. A replayed code revokes the tokens it bought.
- Permissions live on the grant, not the token. `apply` is in the stored
  vocabulary but not offered (`GRANTABLE_PERMISSIONS`), since nothing acts on
  it yet.
- Turning the account switch off revokes every grant instead of pausing
  them, so switching it back on never revives a connection the writer may
  have forgotten.
- SvelteKit's cross-site form check rejects a form post with no Origin
  before any hook runs and has no per-route exception, which would block the
  token endpoint. It is switched off (`csrf.trustedOrigins: ['*']`) and the
  same rule runs first thing in `hooks.server.ts` with `/oauth/token` and
  `/oauth/revoke` left out. Those paths, the register endpoint and the
  discovery documents skip the session cookie entirely.
- The page policy has `form-action 'self'`, which some browsers apply to a
  redirect that follows a form, so the consent actions return the address
  and the page navigates to it.
- The sign-in return is a short-lived cookie set by the hook when it sends a
  signed-out visitor to `/login`, accepted only for `/oauth/authorize`, and
  consumed by password, two-factor, passkey and emailed-link sign-in.
- Deferred: the MCP route and its Origin check (lane 3), any use of
  `suggest` (lane 4), and attribution of an app's suggestions, which has to
  survive the client row being pruned.

## Scene drafting, lows and known limits (2026-11-22)

The rest of #1334, branch `fix/drafting-limits` on `staging/bug-fixes`.

- Save order. The leave save goes out beside a save still on its way; when
  it puts the text back, both name the stored text and the older one could
  land last. A counter kept by the row alone does not help, since both saves
  were made from the same row version, so the order comes from the client:
  each editor copy names itself (a random id, not `crypto.randomUUID`, which
  plain-http installs lack) and numbers its saves. The row keeps the copy and
  number that saved last, also on a save that changes nothing, which is the
  case that matters. Another copy is still held to its fingerprints. On
  scenes the stamp of an unchanged save is written with raw SQL so
  `updated_at`, the prose clock summaries are compared against, stays put.
- A discarded scene of a chapter run now calls its request off. The run
  polls the row every five seconds while the request is out, rather than
  wiring the discard route to the job: the job may be on another worker,
  and the poll also catches a Stop already settled by a read.
- The chapter estimate shares one read of the settings and the stable
  context across its scenes. The run does not: it can take minutes, and the
  writer may change the world or the model meanwhile.
- "On screen" for the leave prompt now needs the card to intersect the
  viewport, so a refusal that arrives under focus mode or a narrow
  window's other tab is not taken as seen.
- Two product decisions from Mads. Ready drafts ride the account export as
  `waiting-drafts/<scene>.md` under each story folder (front matter names
  the scene by path, as notebook notes do), and the story import reads them
  back as ready drafts on their scenes, asked for the scene alone (no
  position or job). The story export leaves them out. And the scene's own
  card is hidden while a chapter run is writing its draft; the chapter card
  has the progress and Stop, so the scene card's "part of a chapter" note
  went.

## Scene drafting, review round 6 (2026-11-21)

Small fixes from the sixth review of #1168, branch
`fix/scene-draft-review-6` on `staging/scene-drafting`.

- A brief kept behind a draft was overwritten when the writer asked again
  without a reload: the form opened from the scene's defaults and the
  remembering effect stored those. The form now restores what was stored
  first.
- "The writer has seen the refusal" was inferred from a card being attached
  or from the stranded text being looked up. It is now set by the card
  while the changed or gone view is on screen and cleared when it is not
  (`conflictShown`), so the leave prompt is silent only then. A refused
  edit stays unsaved in the queue's eyes and is not sent again.
- Reply-size stripping skips `response_format` whole and knows a few more
  names. `hasWaitingDrafts` had no caller left and was removed.

## Scene drafting, review round 5 (2026-11-21)

Fixes from the fifth reviews of #1168, branch `fix/scene-draft-review-5` on
`staging/scene-drafting`. All of it is one situation seen from several
sides: a draft decided in another window while this one holds unsaved text.

- A refused save with no card on screen left the text held where nothing
  showed it. Held edits now know their scene, and a card that finds the
  scene's draft gone or replaced asks for text stranded there
  (`strandedDraftText`) and shows the "already kept or discarded" view with
  it. The edit is dropped when the writer closes that view, not when it is
  shown, so a pane switch in between does not lose it.
- With the card on screen, a refused save now reads the draft again and
  goes to the same view when it is no longer waiting. "Changed in another
  window" is left for a real text conflict. The server's refusal says which
  it was (decided, or never written), and "Reload the page" is gone, since
  reloading dropped the typing.
- Once a refusal has been shown, the edit is not sent again and the page
  does not ask before it is left.
- A clean copy follows a fresh read only when this window has never sent
  a save for the draft. Adopting whenever nothing is unanswered was tried
  on paper and dropped: a read sent before this window's last save landed
  can come back after it with older text, which round 3 had fixed.
- Drafts meter spend with no cap set (`meterUncapped`), so a cap set or
  raised mid-run is held against the real total; other jobs meter as
  before.

## Scene drafting, review round 4 (2026-11-21)

Fixes from the fourth reviews of #1168, branch `fix/scene-draft-review-4` on
`staging/scene-drafting`.

- Draft saves now use the scene save's rule instead of their own. Rounds 2
  and 3 had grown an md5 `base`, a `sent` text for the page-hide save, a
  list of versions saved over, and still called a lost answer followed by
  more typing a change in another window. The request now carries the
  hashes of every text sent and not answered plus the last acknowledged
  one, and Fill and Add take the same list. The scene saver was not reused
  as it stands: it is built around the scene PUT (title, markers, its own
  conflict body, the editor's callbacks). Its hash bookkeeping was lifted
  into `save-bases.ts` and both use it. A save is not skipped while a text
  is unanswered, which also covers undoing back to the old text.
- Not fixed, recorded in `assistant.md`: a page-hide save that puts the
  base text back and overtakes an older save lets the older one land last.
  The scene save has the same limit; telling them apart needs a counter,
  not a content hash.
- A draft decided in another window was a dead end on the card. The card
  now reads the draft again on a 404 or 409 and before showing a ready one,
  and closes with a plain line; unsaved text is shown read-only until the
  writer closes it, not thrown away.
- An empty length box made the whole stored form invalid (Svelte binds an
  empty number input as null), which dropped a half-typed brief. Fields are
  now read one at a time.
- The waiting list polled by re-running an effect on the list prop, which
  the page's own live refresh kept restarting before the wait ended, so it
  never fired. The effect now hangs off a derived boolean.
- Server: the discard of failed rows after the insert leaves the new rows
  alone (a job can fail before the request returns); `n`, `best_of` and
  nested reply limits are stripped on bounded requests; the capped note
  gives figures instead of "reached the cap at about $0.00"; a paused
  reply's resume asks `mayResend`.

## Scene drafting, review round 3 (2026-11-20)

Fixes from the third reviews of #1168, branch `fix/scene-draft-review-3` on
`staging/scene-drafting`.

- Asking again for a scene whose draft had a saved edit put the first-read
  text back: the card's cached copy was shown again and the clean edit
  adopted it. Three changes, any one of which closes it: the request only
  reveals a ready draft that is already in the box; the card's copy follows
  each save; and the edit state keeps the versions it has saved over and
  never adopts one of them (which also covers a slow read that lands after
  a save).
- A retried save whose first answer was lost was refused as changed
  elsewhere. Stored text equal to the text sent is success. For the save
  made as the page is left while another is still out, chaining was tried
  on paper and dropped: the page may be gone before the first answer, so
  the second would never be sent. It goes out at once and names the other
  save's text (`sent`); the server takes it over either. An md5 of that text
  would have been tidier, but the browser has no md5.
- The off-state tab lists the story's waiting drafts by scene, since the
  card only shows for the open scene. Pending and running drafts count, so
  the tab is there to stop one.
- Page-hide and leave-warning handling moved from the card into
  `draft-edits.ts`, registered once, so a released edit is covered. Clean
  released edits are freed after a minute, not at once, so a late read
  still meets the versions it must not take.
- The cap could be passed by a resend: the gateway sent a billed, failed
  attempt again without looking at the meter, and the job only stopped once
  spend was already at the cap. Drafts now ask before every send whether
  spend plus this request at its limit fits. It is a hook on the request
  (`mayResend`) and a check in the draft job, not a gateway-wide rule: other
  roles are unchanged and have the same gap, to be filed.
- Round 2 made "Longest reply" unable to raise a non-thinking draft's limit,
  which left the cut-off notes giving advice that did nothing. They are now
  worded by what set the limit, and the headroom grows with the length.
- A new request inserts its rows before it discards the failed ones it
  replaces, and only after the job is queued: scene row before draft row,
  the order a scene delete takes them, and the failure note survives a
  request that does not go through.
- `base` is required on the endpoint; the library functions still take it
  as optional for callers that hold the row themselves (tests).

## Scene drafting, review round 2 (2026-11-20)

Fixes from the second pair of reviews of #1168, branch
`fix/scene-draft-review-2` on `staging/scene-drafting`.

- The cap figure could still be lower than the limit sent: a non-thinking
  role with a "Longest reply" above the draft's need was sent that setting
  and counted at the words asked for. A draft request is now `boundedReply`:
  without thinking, the setting can lower the limit but not raise it, and
  the estimate counts the limit sent for every role ("up to", always). The
  flat persona figure and chars/4 counting in the prompt side were left.
- An empty reply was thrown and retried, paying three times for the same
  nothing. It is settled as failed with a note and the job ends; in a
  chapter run the run ends at that scene.
- A chapter scene was told it followed the run's previous draft even when
  that scene was not adjacent, or the draft was already kept (then the
  context held it twice). Carried only for the adjacent, undecided one. A
  scene trashed mid-run still breaks the chain, as before.
- Two windows on one draft: saves and the keeping choices send the md5 of
  the text last seen, compared in the statement that writes. Chosen over a
  version column to avoid a migration.
- Client: edits are held in module state by draft id, so a slow save from
  an unmounted card cannot be overtaken by the remount's read, and are
  flushed on pagehide (keepalive when the body fits, else the page asks
  before leaving). Brief forms moved from module state to `sessionStorage`.
  A start is ignored for 700 ms after the estimate shows; a fixed delay was
  chosen over a second confirm step to keep the form at two presses.
- The slash menu's ranked matcher is kept, but a one-letter query uses menu
  order as on main. Against main, the only first-row change comes from the
  new `/draft` commands and `/write` being relabelled.
- Deferred, to file: discarding the scene being written in a chapter run
  does not stop its request; the flat persona figure and chars/4 counting
  in the estimate.

## Scene drafting, review round 1 (2026-11-20)

Fixes from two reviews of #1168 steps 1 and 2, branch
`fix/scene-draft-review-1` on `staging/scene-drafting`.

- The estimate was lower than the charge when the Write role may think: the
  gateway raises the reply limit to the thinking default, and the estimate
  counted only the scene's words. `requestReplyLimit` in the gateway is now
  the one place the limit sent is worked out; the estimate calls it and
  counts the whole limit as an "up to" figure when the model may think.
- Main gained its own migration 0095 (#1324). Main was merged in, the
  branch's 0095 dropped and the table regenerated as 0096, with
  `chapter_id` now `ON DELETE SET NULL` and indexes on `job_id` and
  `chapter_id`. A run whose chapter is deleted carries on: the scenes are
  still in the story, and `position` (not `chapter_id`) marks a run's rows.
- A draft's row is written with a job id made up front, which the queue then
  uses, so there is no window where a queued job has a row without its id. A
  row whose job the queue has never seen is settled as failed after a
  minute's grace (`QUEUE_GRACE_MS`).
- Reading, editing and deciding a staged draft need only its owner. The
  panel shows the draft cards on a muted story, and the story page keeps the
  Assistant tab for an account with the Assistant off while drafts wait.
- Edits to a ready draft are saved to its row (PATCH, a moment after typing
  stops, on blur, and when the card goes away). A brief form left open is
  kept in module state by scene or chapter for the page's life; it is not
  stored, so a reload starts it fresh.
- The cards tell "no draft" from "could not read" and retry the latter,
  poll with the activity center's pacing (`pollPause`: slower after five
  minutes, paused in a hidden tab), keep keyboard focus between steps (one
  button for "Check the cost" and "Draft the scene", not disabled while it
  works) and return it to the chat box on close.
- A link (`draft=1`, `draftChapter=`) is acted on once and then taken off
  the address. A chapter link shows the drafts waiting instead of a form.
- `/draft` no longer runs `/write`: the matcher ranks the command named
  exactly, then names the query starts, then label words; `/write` is
  labelled "Write a passage". The drafting commands are not listed where a
  draft cannot be kept (Review, story Plan, an earlier version in Write).
- The cards share `.assist-card` rules in `primitives.css` with the split
  proposal, use `.field-hint` and `FormStatus`, and share the cost sentences
  with the review confirm step (`cost-notes.ts`, `DraftCostNote.svelte`).

Left as they are, to be filed: the estimate and the run each assemble the
context once per scene of a chapter, and the chapter brief lives only in the
job's data. Staged drafts are not in the account or story export.

## Chapter drafts (2026-11-20)

#1168 step 2, branch `feat/chapter-draft` on `staging/scene-drafting`, on top
of the scene drafts below. One job drafts the ticked scenes of a chapter in
order, each into its own `assistant_drafts` row, and each row is then an
ordinary scene draft: Fill, Add as a new scene, Discard, in that scene's card.
No migration: `chapter_id` and `position` were put on the table for this, and
the rows of a run share its `job_id`, so there is no run table.

Choices made while building:

- The command is `/draft-chapter`, not `/draft` with a mode. Write has no
  chapter focus (only a scene is ever open), so `/draft` could only have
  guessed. `/draft-chapter` drafts the chapter the open scene is in, and the
  chapter's menu names the chapter directly. With no scene open the command
  says to open one or use the chapter's menu.
- A chapter with no scenes is refused, with a message to add a scene for each
  part first. The run never creates scenes; a drafted scene only reaches the
  story through the two accept actions.
- The form has one brief for the chapter and a ticked list of scenes with a
  line each. A scene may leave its line empty when the chapter brief is
  given. One length and one point of view apply to every scene. Scenes with
  text start unticked (their draft could only be added as a new scene).
- A scene with an undecided draft is left out of the run and the estimate,
  and the card says how many were. When every ticked scene has one, the
  request is refused.
- Continuity: each request carries the closing 6000 characters of the scene
  drafted just before it, and the writer's line for the next scene in place
  of that scene's summary. After a scene that was skipped or gone, nothing is
  carried, so the next scene is not told to follow a draft two back.
- The run ends at a scene boundary on Stop, the spend cap, or the Assistant
  going off for the story or the account. Drafts already written stay ready
  and the rows not reached are discarded, so the scenes are free to be asked
  for again. A Stop in the middle of a request drops that scene whole.
- A scene deleted or trashed before its turn is left out and the run goes on.
- A failed request is retried with the job, and the retry reads the rows
  again, so it carries on from the scene that failed. When no retry follows,
  that row is marked failed with the reason (its scene's card offers Try
  again, as a single draft) and the rest are discarded.
- Discarding one scene's draft while the run is under way does not stop the
  job; the job passes over it. Stopping the whole run is the card's Stop.
- Progress is counted from the rows (settled out of asked for), so the
  job-status poll needs no store of its own.
- The notice links to the story with `draftChapter=<id>`, which opens the
  panel on the chapter's list of drafts.

Deferred: a length or point of view per scene, creating the chapter's scenes
from an outline, and accepting every drafted scene in one action.

Tests: `tests/integration/chapter-drafts.test.ts` (the gates, the summed
estimate and cap, cap stop and Stop at a boundary, mute and off mid-run, a
scene trashed or deleted mid-run, retry, per-scene accept and discard,
ownership), draft cases in the worker handler, running jobs and queue policy
tests, prompt unit tests, and `e2e/chapter-draft.spec.ts`.

## Scene drafts (2026-11-20)

#1168 step 1, branch `feat/scene-draft` on `staging/scene-drafting`. The
Assistant writes one whole scene from the writer's brief. Decided by the
owner beforehand: no setting for it, only ever started by the writer
(`/draft`, or "Draft this scene..." on the scene's menu), never over the
writer's text, and counted before it runs.

It is a background job on its own queue (`assistant-draft`) and not a
stream, because a scene on a local model takes minutes; the job shape is the
details read's (#1170). The text is staged in a new table, `assistant_drafts`
(migration 0096, renumbered in review round 1), and the scene is only written when the writer chooses in
the panel card (`AssistantDraft.svelte`). "Fill this scene" takes the scene's
row lock, refuses when the stored body has any prose, and saves through
`saveSceneBody`, so it is a revision. "Add as a new scene after this one"
reuses `lockStoryScene` and `makeRoomAfter` from the split code (now
exported). Lock order is scenes first, then the draft row.

Choices made while building, none of them settled by the issue:

- One undecided draft per writer and scene (a partial unique index). Asking
  again while one waits shows it instead.
- The reply limit is words times 1.4 plus 400 tokens, held to
  `MAX_REPLY_TOKENS` and half the context window. The app does not know a
  model's output limit, only its window. A "Longest reply" set for Write in
  its Tune window still wins in the gateway, as it does everywhere; the
  estimate tells the writer when that would stop the scene early rather
  than overriding their setting.
- A reply cut off at the limit is kept as a ready draft with a note. A stop
  discards the draft (the worker only notices a cancel at its heartbeat, so
  reading a draft whose job is gone settles the row: stopped ones are
  discarded, others marked failed).
- An estimate over the spend cap is a 409 from the request too, not only a
  disabled button.
- A scene that already has prose can still be drafted: the prompt is told to
  carry on from it, and only "Add as a new scene" is offered.
- The writer's edits to a ready draft live in the card until it is kept;
  they are not saved back to the row.
- Keeping or discarding a draft is not gated by the mute, so muting a story
  never strands a draft. Reading one and asking for one are gated.
- A new notification kind, `assistant_draft`. Its link, and the Background
  jobs row, open the scene with `draft=1`, which opens the panel on the draft.
- The neighbouring summaries the context reads can be stale (#1321); the two
  places this code reads a summary itself use `usableSceneSummary`.

Deferred: chapter drafts (step 2; `chapter_id` and `position` are on the
table for it), streaming the draft into the card as it is written, and a
replace action (ruled out).

Tests: unit for the prompt and the length maths; integration for the gates,
the cap, every accept path, ownership, stop and the handler; one Playwright
journey with the model-facing calls stubbed.

## Guided pass UI and edit reasons (2026-11-20)

#1295, #1296, #1297, #1298, #1304, #1306 on `staging/guided-pass-ui`, from
Mads's first use of the guided pass on a long note with a slow local model.

- The re-read status line above the step made the step jump; it now uses the
  corner activity card, one per re-read, dismissed when the pass stops.
- The pass shows every edit of the note as one list. The current card keeps
  its paragraph and buttons; the rest are faded with their outcome. Focus
  moves to the new step, because the pressed button leaves with the old card.
  The scroll and focus effect is keyed on the step (or, at the end, on whether
  it is still waiting), so a re-read finishing under a step being reworded
  does not take focus from the box.
- Follow-ups used to jump in as the next step, guarded by a `held` flag and a
  token so a late re-read could not pull the pass back. Mads found the jump
  back jarring, so follow-ups now join the back of the queue (sorted by
  `follows_suggestion_id` being set, then oldest first) and the guards are
  gone. The link to the original is stored on the suggestion so it survives
  a reload (Mads's call on #1297).
- #1306: accepting fast reached the end while re-reads ran. Re-reads are now
  counted per note outside the pass (a restarted pass still waits), and any
  answered re-read refreshes the page, even after a failure or Stop, since a
  timed-out one may already have staged its follow-up. Mads saw no error, so
  the likely cause was simply minutes-long queued re-reads.
- #1304: an optional `reason` on `suggest_edit` and pattern note edits, shown
  as "Why:". Mads: no reason for typos and punctuation; the prompts say so.
  Existing suggestions have none. It costs one sentence of output per edit.
- Migrations were first numbered 0091/0092 against main while #1294 also
  added 0091-0094. #1294 landed first, so they were regenerated as one 0095,
  because drizzle skips a migration whose `when` is older than the last
  applied one.
- Deferred lows in #1317 (clearing finished notes cuts a follow-up's link, the
  count after a restart, an accepted deletion's card moving, a way back from
  the link).

## Assistant staleness by fingerprint (2026-11-20)

#1197, branch `feat/assistant-staleness-by-hash`. Arcs, enrich reads and
chapter summaries were kept honest by marks: every save that could change
what one reads set its stored time fifty years back, inside the save's
transaction and under row locks on the entities. Each review round found a
write path that missed a mark or made a needless one, and the marks were the
reason for most of the lock-order rules.

- Now each result is stored with `requestHash` of the messages it was
  written from, and "out of date" is worked out on read and in the passes by
  building the request again and comparing. Design in `assistant.md`, "Out of
  date by fingerprint". Arcs and enrich already stored the hash (0082);
  chapters gained `summary_input` (0092).
- Removed: `markMentionsStale`, `markEntitiesStale`,
  `markChapterSummariesStale`, `markStale`, `STALE_MARK_BEFORE`, and their
  calls in scene save (title), trash and restore of scenes and stories,
  reorder, split, duplicate, merge, story rename, character rename, mute and
  unmute, draft add back, the mention reindex (with its `changedTargets`
  compare and the story share lock), and the summaries pass. The request
  builders moved to gateway-free modules (`arc-request.ts`,
  `chapter-summary-request.ts`, `request-hash.ts`) so the context builders
  can use them.
- Muting a story no longer clears every arc in the universe. An arc that
  read the muted story is out of date by its hash; its text stays and reads
  as current again on unmute.
- An out-of-date arc stays in the Assistant's context with a short label
  (written before later changes, may be out of date, the scenes are right
  where they differ). The first cut left it out, but any scene edit plus a
  summaries pass puts every arc of that scene's characters out of date, and
  after an upgrade none has a fingerprint, so the Assistant would lose each
  lead's history until the writer refreshed arcs one by one. `arcLine` in
  `context/assemble.ts` is the one place that decides; returning null there
  for an out-of-date arc goes back to leaving it out.
- Since mute no longer clears arcs, an out-of-date arc must not carry a
  muted story's text to the model. The first rule left out the arc of a
  character with a mention in a muted story; the staging review showed the
  mention goes while the arc stays (the scene is deleted or merged, the
  character is written out, the muted story is deleted for good), and the
  arc was then sent. Fixed on `fix/staging-review-1`: the arc job stores the
  stories it read in `characters.arc_summary_stories` (migration 0093), and
  an out-of-date arc is left out unless every one still exists and is still
  read. A story deleted for good counts whether or not it was muted, since
  the two cannot be told apart afterwards. Nothing is written on mute or on
  any other save.
- Arcs from before the column: the migration gives each every story of its
  universe, trashed ones too (more than it read, never less). Treating a
  missing list as unknown at read time was considered: the previous release
  cleared every arc of the universe on mute, so no arc held a muted story's
  text at upgrade, but nothing on the row would say which stories to watch
  afterwards (upgrade, mute B, delete B), so the only safe reading of
  "unknown" is to leave every such arc out, and the owner wants them sent
  labelled. The backfill writes only this derived column. A missing list is
  still read as "leave out".
  `ArcStoryMutedError` and the compare-and-set after the model call went
  with it: a job stores the hash of what it sent, so anything that changed
  meanwhile leaves the result out of date.
- Enrich: a read is sent again when its passages change, which now includes
  passages taken away (trash, mute; the old rule skipped these on purpose),
  or when the entry is renamed. What is recorded on the entry (aliases,
  details, whether a summary is asked for) is left out of the fingerprint:
  the review found that accepting a staged alias or detail bought another
  read of the same passages, once per accept. An accepted alias that finds
  new passages after the reindex is read once more, for the passages.
- Upgrades: nothing is sent automatically for arcs (one without a
  fingerprint shows as out of date until refreshed). Chapter summaries
  without one are rewritten once by the next summaries pass; adopting them
  as current was rejected because a change made after the upgrade would
  have been blessed. Enrich reads without one are adopted free when no
  mentioning scene changed since, otherwise sent.
- Scene summaries were left on their timestamp rule: they read only their
  own row and never used the marks.
- The invariant test became
  `tests/integration/assistant-staleness-invariant.test.ts`. The fake model
  replies with a hash of the request, so a stored arc or chapter summary
  names the request it was written from; after each action the test checks
  that what the app shows as out of date is exactly what changed, that the
  passes call the model for exactly those and a second pass for none, and
  that the action wrote no Assistant column. `character-arc.test.ts` also
  runs saves with a trigger that fails any write to `characters`, and a
  reindex with the mentioned characters locked.
- Staging review round 2 (`fix/staging-review-2`). An arc or chapter summary
  written from a scene's Assistant summary read as current after the scene
  was rewritten, until a summaries pass ran: the request builders read
  `scenes.summary_md` without asking whether it was current, and the removed
  marks used to cover this. Both now take a scene summary only while it is
  usable (`usableSceneSummary`); an arc falls back to the passage and a
  chapter leaves the scene out. The pass rewriting the scene summary changes
  the request again (a real change of input, unless the new summary is the
  same text, in which case both read as current again). The invariant test
  gained a check that does not go through the builders: from the prompts the
  fake model was sent, nothing written from a scene's summary may read as
  current once that scene's text or title has changed. Other readers of
  scene summaries in the context (outline lines, neighbours, `list_scenes`,
  attached outlines, the review survey) send a stale one as it is, as on
  main; left for an issue.
- Same round, upgrade from the release that actually shipped. 3.21.3 and
  3.21.4 already store enrich fingerprints, hashed with the entry's aliases
  and details, so the first pass after the upgrade would have sent every
  entry that has either. The pass now also tries the release's formula
  (`enrichInputAsOf3_21`) and keeps a matching read without a call. Not
  covered: an entry whose aliases or details were edited after its last read
  in the release matches neither formula and is read once more. Chapter
  summaries are kept by migration 0094 where the release counted them as
  current (see `assistant.md`); adopting at read time by the release's
  timestamp rule was rejected, because nothing moves that stamp any more and
  a change after the upgrade would have been blessed. The upgrade fixture
  now starts at 3.21.4 (91 migrations) with fingerprints checked against
  that tag's prompt builders; arcs that were current in the release are
  still current after the upgrade.
- Same round: an out-of-date arc is also left out while a story it read is
  in the trash, like every other Assistant read.
- Known and accepted:
  - A release that rewords a prompt puts every result of that kind out of
    date: the stored result was written from other instructions.
  - The upgrade costs one call per Assistant-written chapter summary that
    the release counted as out of date, or whose scenes had an out-of-date
    summary, on the first summaries pass.
  - The enrich pass runs a handful of queries per mentioned entry even when
    nothing changed, to build the request it compares.
  - A summary is not offered again after the writer clears theirs until the
    entry's passages change.
- `arcRequests` picks the first mention per character and scene in the
  database (`distinct on`), so a context build reads one row per scene, not
  per mention, and only for the characters that make the entity cap. A test
  pins the messages and fingerprint; it passes on the old query too.

## Assistant price and cache lows (2026-11-20)

#1274, lane `fix/assistant-price-lows` on `staging/assistant-remaining`: the
low findings from the quick wins staging review.

- The cache rates moved out of `spend.ts` into `$lib/assistant-cost.ts` so
  the account page can price with them; the meter, the estimate and the usage
  list now share one function.
- Usage rows store the cache shares (migration 0091, three nullable integer
  columns on `assistant_usage`, no backfill). A row without them prices at
  the plain rate as before, so old rows do not change.
- The review estimate prices a first read at the cache write rate on Claude.
  Pricing every estimated prompt token at that rate was considered and
  dropped: the agentic multiplier stands for rounds that resend cached text,
  and doubling those would put the figure far above any real run. Only the
  first request of each scene and the survey requests take the write rate;
  the resent rounds stay at the plain price, which is still above what a
  cache read bills. `estTokens` is unchanged.
- A half price pair no longer refuses the Models form: that pair is skipped
  (its stored entry untouched), the rest saves, and the reply carries a
  message naming the model. The box keeps what was typed.
- Typed prices are cleared when the provider or the endpoint host changes.
  The alternative was a hint beside the boxes; clearing was chosen because a
  stale price meters silently, while a missing one makes the cap say it was
  not applied. Typed context windows are still kept: a wrong window costs a
  failed request, not money, and a local server's window is the writer's own
  launch setting. The switch-provider prompt now says the prices go too.
- The streaming Claude path merges `message_delta`'s running input totals
  the way the buffered path does (shared `mergeDeltaUsage`).
- Still not verified against the live API (no key in the build
  environment): `cache_control.ttl: "1h"`, the `usage.cache_creation` split,
  and whether `message_delta` carries input totals on a web search turn.
  The first two match the published API reference.

Second staging review, branch `fix/staging-review-2-cost`: the tenth for cache
reads was applied to every endpoint, but OpenAI-compatible endpoints report
cached tokens too and charge anything from a tenth to the full price for
them, so a cap could stop late. `cacheReadRate` now gives the tenth to the
Claude provider only and the full price elsewhere. A flat half was
considered: it matches the dearest published discount known at the time, but
a custom endpoint can be any server, and no rate under the full price is safe
for all of them. Usage rows do not record their provider and no column was
added: the list prices with the saved provider, and a row from before a
provider switch seldom has a price left, since a switch drops both the
discovered and the typed prices. An endpoint save that drops typed prices now
says which, in the form's status line (and on a Test connection reply). The
half-price message skips a model the same save took off its last role. A
pattern whose scenes were all deleted or emptied during the survey is dropped
without a failure line. The out-of-date arc hint names "Refresh arc" only
when the button is shown.

## Find and replace across a chapter or story (2026-11-20)

#1302. The editor's Ctrl+F is CodeMirror's own search panel and only sees the
open scene, so changing a word through a book meant visiting every scene.
Decided with Mads: a row under the find panel that widens it to the chapter
or the whole story, plus the chapter row menu and a palette command; story
and chapter only, no universe scope (entity renames already sweep the
universe); no one-step undo of a whole batch, since each changed scene gets its
own History checkpoint.

The work is two calls on `/api/stories/[id]/find-replace`. GET lists every
match per scene in reading order, with a snippet and a fingerprint
(`textHash`) of the stored text it was found in. POST takes, per scene, the
fingerprint and the start offsets the writer kept, and each scene is its own
transaction under the row lock: the text is read again, a changed fingerprint
skips the scene (reported back, never replaced over), and only offsets that
are still matches are replaced. History gets the old text first (a no-op when
it already ends there; it covers scenes that never went through the editor)
and then a labelled checkpoint, the rename sweep's pattern. Marker anchors ride
through `replaceMatches`, which generalises the rename sweep's arithmetic to
matches of any length (a case-insensitive match can differ from the needle),
and the rename sweep now runs on it too. The page lands pending saves before
the search and the replace, then reloads and remounts the open editors so none
saves the old text back; another tab with unsaved typing gets the usual save
conflict. The preview stops listing at 1000 matches. The new write path is in
the stale-marks invariant test and the lock-order harness.

## Background jobs list (2026-11-20)

#1271. A slow local model can keep a review or a details read going for many
minutes, and the corner card was the only place a running job showed; once
dismissed, the job could not be found or stopped outside its own page.

- `BackgroundJobs.svelte` sits in the author bar before the notification
  bell. It is always there (Mads: other kinds of background jobs may join
  it later), showing a spinner with a count while `trackedJobs.list` is not
  empty and a plain icon with "Nothing is running." otherwise. It opens a
  dialog popover (same pattern as the bell) that lists
  each job's label, how long ago it started, its progress, and Open and Stop.
- It is labelled "Background jobs", not "Background work" as first shipped:
  that is the name of a model role on the Assistant settings, and the two
  read as the same thing.
- No new store or endpoint. The list is the activity center's own
  `trackedJobs`, which now carries the label, start time, result link and
  stop function. `/api/assistant/jobs` returns `startedAt` (the pg-boss
  `created_on`) so a job picked up after a reload shows its real age, not
  the time the tab loaded. Opening the list re-reads the running jobs, so
  one started in another tab shows without a reload.
- The corner cards stay: they mark the moment a job starts and finishes. The
  list is the lasting place while it runs.
- A job started in the open tab carries its card's label, which is worded
  for the page it was started on ("Reviewing your story"). Opening the list
  re-reads the running jobs and `labelJob` swaps in the titled label, so two
  stories' reviews can be told apart. A Stop that fails says so on the row
  (`stopError`), since the card that would have said it may be gone.
- Finished jobs are not listed. The notification bell is already the record
  of what finished, and a second history would have to be kept in step with
  it.
- Deferred: jobs that are not the Assistant's (exports, imports) are not in
  the list; they finish in seconds today.

## Models per universe and story (2026-11-20)

#1266. A universe and a story can each choose the Assistant's model per kind
of work; the most specific choice wins (story, universe, account).

- Storage: `universes.llm_config` (migration 0089, additive) holds `models`
  only. A story already stored `models` in `stories.llm_config` and the
  resolver already read them, but nothing could set them.
- `resolveLlmConfig` takes a story id as before, or `{ storyId, universeId }`.
  A story brings its own universe, so story callers did not change. The
  gateway passes the request's `universeId`, which until now was only the
  retrieval reach for tools; the enrichment calls and the character arc now
  send it so universe-wide work runs on the universe's models.
- A role's tuning (reply length, temperature, thinking) stays the account's
  even when a universe or story swaps the model. The chat's own model chip
  resets tuning on a swap; here it does not, because the usual reason to
  swap is a larger window for the same kind of work, and silently losing
  "thinking off" would be the bigger surprise. If a swapped model rejects a
  setting, the error says so and the writer can change it.
- The pickers list what the endpoint lists (`/api/assistant/models`, now
  with `?universeId=`), not the stored discovery snapshots: a local endpoint
  reports neither prices nor windows, so its snapshot is empty.
- An unpicked row says what it will run on, worked out the way the server
  does (`resolveRoleModel` over the levels above plus this level's other
  picks), so "Default: x" is the truth even when this level picks only a
  Rubber duck model.
- Prices, context windows and the spend cap stay on the account. A window
  for a model only a universe uses is set on the account page like any other.
- Review of the PR (nothing high; three medium, six low), fixed before
  merge. A provider switch now clears the picks on the user's universes and
  stories with the account's, since they name the old provider's models. The
  account page gives a context window and price boxes to models chosen only
  on a universe or story (`scopeChosenModels`). The pickers fetch the model
  list only when their section is open. Also: one owner-checked read per
  resolve instead of three queries (the mute is still read whoever owns the
  story, since it only subtracts); the composer's model menu names the
  universe; a pick does not bump the universe's `updatedAt`; tests pin arcs
  and `/enrich` to the universe's model.
- Not built: per-universe tuning, a per-universe mute, and showing on the
  account page which universes or stories override a role.

## Find more reads whole scenes (2026-11-20)

#1170. "Suggest details with the Assistant" sent at most 16 snippets of about
80 characters, so it never saw a nickname or description that did not use the
name. It now reads full scenes.

- Decisions on the issue's open questions (comment on #1170): scenes that
  mention the entity plus the scene before and after each is the default; the
  whole book is a separate choice, offered only from a story and only when it
  fits one request; the background universe pass keeps snippets, because full
  scenes for every entity cost millions of tokens on a novel; the model stays
  the utility model. Storage and resolution allow a per-story model
  (`stories.llm_config.models`), but no screen set it, and a universe had
  no setting at all; both shipped with #1266.
- Not built: batching several entities into one book request with a cache
  breakpoint (step 4 of the issue). It only pays off if the background pass
  reads the book, which it does not.
- The fallback for text that does not fit is by budget, not by chapter:
  scenes are packed into parts in reading order and a scene longer than a
  part is cut at paragraph breaks. Later parts are told what earlier ones
  found as "known", which is the carried list the issue asked for.
- `stageEntitySuggestions` stops at the first summary it sees, so merged
  proposals put the summary last, and a summary is only asked for (and only
  kept) from the last part. The first test run caught this: aliases found
  after a summary were dropped.
- A later part that fails does not lose the paid work before it: each
  part's finds are staged as it is read and the response says `partial`. A
  failure before anything is found is an error as before.
- The estimate measures the real request around the text (it builds the
  message with the entity's fields) and stands in each scene's length for its
  text, so nothing is loaded to count. A test holds it within a tenth of
  what is sent. The request count can be one short when a single scene is
  longer than a part, because the read cuts at paragraph breaks.
- The button never used the stored request hash (only the pass does), so
  nothing about marks or hashes changed here.
- Review of the PR (one medium, nine low). The medium: a read was one web
  request with no ceiling on parts, staged only at the end. It now makes at
  most 8 requests and refuses a longer text up front (the count says
  `tooLong` and the editor explains), and stages per part. The background
  spend cap still does not apply to the button, as for every inline surface;
  the count and the ceiling bound it instead. Lows fixed: a failed count no
  longer starts an unconfirmed read; at story scope the entity must belong
  to the story's universe; a cut-off later part passes its advice on; costs
  under a cent say so; tests now pin the mute and trash filters and the
  cut-off path.
- Moved to a background job before merge. Mads's local model takes minutes
  per reply, and a web request held that long gets dropped. The read is now
  an `assistant-enrich` job carrying `read` (one unfinished read per entity
  by singleton key), handled by `entityDetails` like a character arc:
  activity card, Stop, a notice at the end. That removed the 8-request
  ceiling and `tooLong` (the job has the spend cap and Stop instead) and put
  the read under the background spend cap. The editor waits on the job,
  then reloads the page data and adds the new rows; if the writer has left,
  the notice links back to the entry. The estimate stays a plain request.
  The job stores the entity's name for the card rather than looking it up
  across three tables. Not covered by a test: the route's queue call for
  the owner (the handler, the running-jobs list and the editor flow are).
- The whole-book choice shows after the first press on a page, because the
  count that says whether it fits comes back with that press. Counting on
  every entry open was the alternative and was not worth a query per click.

## Assistant quick wins (2026-11-20)

Staging branch `staging/assistant-quick-wins`.

- #1275 (lows from the staging review). Pattern pass: the note checks
  which of the pattern's scenes exist and have text when it is written, not
  when the attempt read its scenes, so its "Shows up in" list and "first 25"
  line leave out a scene deleted or emptied during the survey. The fix loop
  no longer cuts the list to 25 up front; it stops once 25 scenes have been
  asked about, so a scene skipped as deleted or empty gives its place to the
  next one and the note's count matches the scenes that get fixes. A skipped
  scene is not marked done: a continued run asks about it if it was restored
  in between, and skips it again (no request) if not. An emptied
  scene is skipped like a deleted one. Chat: `listChat` fills in the entry
  type of an entity attachment stored before #1185 by looking the id up in
  the three entity tables, so old chips get the right icon with no stored
  row rewritten; an entry that is gone keeps the person icon. Tests: the
  hostile Markdown cases run through `renderReplyBlocks` too, the chat route
  has checks for a forged `entityType` and for a cut and renamed entry, and
  `e2e/assistant-reply-blocks.spec.ts` covers a reply arriving in two parts
  and a notice replacing a longer reply. Left alone: a tab loaded before
  #1276 misreading a renamed entry in the attachments header. Only the
  server could fix it, by keeping the old header format and sending names
  in a second header for good, and a reload already clears it.
- #1031 (prices for Claude): the Anthropic models list reports no prices, so
  the meter had none and a cap on Claude never applied. Each model a role
  runs on now has a typed price pair on the account page, stored per token
  in `llmConfig.modelPricingManual` and laid over the discovered snapshot
  (the same split as `modelContextManual`), so it survives rediscovery. A
  built-in price table was considered and dropped: it would go stale and the
  meter must never guess. The boxes show for suggested models as well as
  picked ones, since a suggested model is what runs when nothing is picked.
  A half-filled pair holds its own autosave; the server refuses a half pair.
- #1031 (cache): the meter prices Claude cache writes at 1.25x (5 minutes)
  and 2x (1 hour) and reads at 0.1x. An account setting picks the cache
  lifetime; the default stays 5 minutes because 1 hour doubles the first
  send. Not verified against the live API: the `ttl: "1h"` marker and the
  `usage.cache_creation` split are built from the published API shapes.
  The usage list and the review estimate still count at the plain price.
- #1255: a bare `/who` or `/find` keeps the typed line; the "first 25" line
  on a pattern note counts live scenes only (`patternLiveScenes`, shared
  with the fix loop).
- #1207: each apply request of a pattern pass re-reads the scene, and a
  scene deleted since the run started is skipped with no request.
- #1185: a stored entity attachment carries its entry type, read on the
  server and never taken from the browser, so the chip shows the right icon.
  Attachments stored before this kept the person icon until #1275.
- #1003: asked for a frame throttle on the streaming reply. A throttle would
  not have fixed the lost selection, so the bubble renders one `{@html}` per
  top-level Markdown block (`renderReplyBlocks`) and finished blocks keep
  their DOM nodes. No timer.
- #1002: closed, not planned. No Assistant text reaches `teaser()`; every
  caller passes text a person typed.
- Staging review round 1: nothing above low. Fixed from it: the sent
  attachments header carries a name only when it differs from the one the
  browser sent (eight long non-ASCII names could pass a proxy's header
  limit, and an old tab misread the new format), a label cut no longer
  leaves half an emoji, the apply re-read is scoped to the story, the 1 hour
  help says "about twice", and three help passages no longer say a price
  must come from the endpoint. The rest is filed as issues.

## Tooling issues (2026-11-20)

Staging branch `staging/tooling-issues`, the open "tooling" issues after the
triage.

- Staging review round 1: nothing high. The medium was that accepting a
  suggestion and a new story from a draft never ran in the default eight
  seeds of the stale-mark test, so those paths were unchecked in CI. The
  rare list is longer, the actions pick inputs that apply, and a last test
  fails when any action never ran. Lows: the lock-order file had two lock
  targets nothing took (one dropped, the other now taken by a suggestion
  operation), the upgrade seed had a mention offset three characters short,
  two comments still said a restore always writes rows, and the one-clock
  rule matched client files under `src/routes` and missed `hooks.server.ts`.
- #1237: the transcript replay now says what it used to skip. When the endpoint
  reported no counts, no spend may be recorded (before, the check returned
  early), which pins the known gap that an OpenAI-style stream cut off before
  its closing usage frame goes uncounted; the adapter does not guess. The
  retry or fail label is only checked on the buffered path, because nothing
  retries a live stream, so the unused flag on the stream side was removed
  and the file header says so. The unused `# stream: buffered` header is gone.
- #859: the worker's fixed sweeps moved from inline `boss.schedule` calls into
  `src/worker/schedules.ts` (`WORKER_SCHEDULES`, `registerSchedules`), because
  `index.ts` runs at import and could not be tested. The test registers them
  on a real pg-boss and compares against a second written-out list on purpose,
  so a dropped sweep or a changed cron fails. The backup schedule stays in
  `index.ts` since it depends on saved settings.
- #1214: the stale-mark invariant test drives eleven more write paths: find
  and replace, restoring a scene or entity revision, accepting a review
  suggestion, saving a draft, restoring a scene from one, a new story from
  one, creating an entity from the story page, setting and clearing a mention
  pin, and accepting an alias suggestion. Actions that only apply in a rare
  state (restore, unmute, pin) get a second draw so the default eight seeds
  reach them; 24 seeds passed locally. It found one needless
  mark: restoring a revision whose text the scene already has rewrote the
  row, which marked the summary out of date and paid for the same summary
  again. `restoreRevision` now leaves such a scene alone.
- #1239: no selector can follow a variable into a later `.set()`, so the
  one-clock rule now refuses `const x = new Date()` outright in server code,
  and covers `src/routes/**/*server.ts`, `src/hooks.server.ts` and `src/worker/**` too. Nothing on main
  tripped it. A `new Date()` written where it is compared is still fine.
- #1235: the lock-order harness now counts advisory locks. A holder takes
  each one in turn (story-scenes, a scene's revision lock, draft-restore), and
  the ones an operation holds while it waits are read from `pg_locks`, so two
  operations under the same advisory lock are no longer treated as able to run
  together. Ten operations were added: delete a trashed scene for good, find
  and replace, restore a scene revision, accept a review suggestion, restore
  and add back a scene from a draft, new story from a draft, purge universe,
  save a place and a lore entry. That found one crossing: saving a character
  or place with a first story note held the entity row and then took the
  story (the note's foreign key), the opposite of a universe purge.
  `saveEntity` now takes the story key share first, the order `row-locks.ts`
  sets. It could not bite in practice (a purge only runs on a universe in the
  trash past its window), but the rule is now kept everywhere. The limits
  that stay (pairs only, rows inserted mid-run, story delete being the purge)
  are in the test header. The file takes about 3 minutes, up from 2.5.
- #1155: payload tests for the split route sit in `route-authz.test.ts`, which
  already calls the real handler. The editor half was not added: the position
  maths is covered by the `withoutRanges` tests, and what is left of
  `cursorOffset` is one line joining it to the selection.
- #861: CI retries once, not twice, and uses Playwright's github reporter, which
  lists tests that needed the retry as "flaky" on the run summary. Failing the
  run on any retry was the other option; it was left out because a load hiccup
  on an unrelated PR would then block a merge.
- #1238: the upgrade fixture seeds a second character (Tam) whose arc and read
  were out of date under the previous release's rule, so migration 0083's
  backfill is exercised: after the upgrade his arc is marked stale and enrich
  re-reads him and leaves Mara alone. The capped-review step no longer stubs
  the job lookup: `legacyJobCategories` moved out of the handler closure to an
  exported function, and the test reads a finished job from a real pg-boss on
  the legacy queue (and checks that other categories do not take the run
  over). Not done: normalising CRLF in `gatherStory`. The review pages read
  scenes through it and anchor suggestions by offset into the stored text, so
  changing the text there is not safe; the export keeps the stored bytes and
  the next save of the scene normalises them.

## Issue triage fixes (2026-11-20)

The 2026-11-19 triage closed 13 of 78 open issues as not planned or duplicate and ranked the bugs that were left. Fixes, in that order:

- **Chat box commands (#1219).** A typed line is a command only when its first word is one (`isSlashCommand`); anything else stays in the chat box with a hint, and a space in front of the "/" sends it as a message. The typed menu's highlight resets whenever the text changes. A failed model save goes back to the last choice the server stored, not to an earlier unsaved pick. The context picker finds an untitled chapter as "Chapter N". Not done: the whole-book price already reads "each time it is sent", which covers tool rounds well enough, and earlier attachments are still not resent (the note to the model now says so).
- **Review editor (#1173).** Text the review editor takes from the server no longer queues a save, so a second outside change inside the save delay cannot be refused and raise the conflict banner for a writer who typed nothing. After a merge or duplicate the editor remounts even when the reload fails, with a notice. The base-revision ordering point was left: it needs a comment to land in the same instant as an autosave commit, and History corrects itself on the next save.
- **Chat turns the panel and the server agree on (#1215, #1232, #994, #1183, #1180).** The `done` frame now goes out after the reply is stored, so "saved" in the panel means stored. A reply cut short with no text is stored (empty, with its note) and the panel shows a line in its place that is neither inserted nor sent back. A failure before the message is stored answers 500 with `x-chat-stored: 0`, and the panel puts the message back like a refused one; a send that got no answer at all says it may not have been sent. Deleting a new chat whose first send was stopped asks first. Attachment names come from the server's own read, and the model list takes the panel's story so a model set for that story is offered. Left as they are, with the reasons on the issues: a Stop in the instant between store and `done`, /write passages and the greeting riding as history until a reload, hiding non-chat models (endpoints do not say which are chat models), and a cache for the model list.
- **Composer polish and accessibility (#1212, #1181, #1189).** /context and /model, typed bare, only open a list, so they no longer wait for a reply in progress (with words after them they still wait, since the answer would be a message that takes the rest of the reply; /model still waits while a new chat's first reply is on its way, as the chip does). A list opened by a command returns focus to the chat box when it closes. The highlighted typed command is read out through a polite live region, since a textarea cannot be a combobox. The model menu's models are a labelled group, and its loading note is a status outside the menu. Left alone from #1212: the popup roles on the + and "/" buttons, the sent-message chip style, a model list cache, and the surrogate-pair cut.
- **Pattern pass loose ends (#1203, #1205, #1206).** The estimate counts the tool schemas from the specs the gateway offers instead of a fixed 700, leaves the pattern pass out when the endpoint cannot call tools (as the run does), and words the fix line as rounds. `leave_pattern_note` reads at most 40 edits a call, cuts a long kept list to the note's room, reports an edit with no original, and is refused on a turn scoped to one note. A resolved note takes no more edits, and the guided pass counts only edits on live scenes. #1208 (a book pass skips a habit an open chapter note names) was closed: the writer already has the note, and a second one would repeat it.
- **Smaller fixes.** A scene split proposal is located on the same line endings the split itself uses, so a scene saved with CRLF no longer refuses a valid split (#1165). Two user turns in a row (a stopped send followed by a new question) reach the model as one turn, since some endpoints refuse turns that do not alternate (#1233). A whole-book pattern pass that is continued resumes by the scenes it has surveyed, not by a count, so a chapter added in front is not skipped (#1202). The pattern re-read got a route test, and the help says it is one request outside the spend cap (#1204). A story's "edited" time on the library counts trashed scenes, so trashing the newest scene does not move the story back in time (#1148). The two-factor e2e waits for the full code and cancels a setup left pending by a failed attempt (#1211).
- **Staging review round 1.** A typed line that gives words to a command that takes none ("/new idea for chapter three", "/help me with this") is kept in the chat box with a hint and not run; before, the command ran and the line was gone. A re-read on a resolved pattern note is skipped before the request, and scenes deleted since the survey no longer take places in the 25-scene cut. Two e2e tests that passed without their change were rewritten to fail without it.
- **Closed without a change.** #1142 (a cancelled job's handler overlapping the writer's next job) cannot happen on one worker: pg-boss holds the writer's group slot until the handler settles. #1152 and #1208 were closed with the reasons on the issues.

## Upgrade-path test (2026-11-19)

Several findings were data or jobs left by the previous version, while the
suite starts from an empty, fully migrated database. #1196 added
`tests/integration/upgrade-path.test.ts`: a database of its own is migrated
only as far as the last release (`upgrade/previous-release.json`), seeded with
that release's row shapes in plain SQL (`upgrade/seed.sql`: CRLF bodies, a
writer's own summary, a capped review under the old scope key, arcs and reads
current at the time, a trashed universe), migrated to head, then
summarised, enriched, continued, exported, saved and restored. Nothing may be
lost or asked of the model again. Pending jobs on the legacy queues are not in
the fixture (the capped review's job lookup is stubbed, so only its stored
state is checked): pg-boss creates its own schema when the worker starts, outside the
migrations. The release flow in `CLAUDE.md` now refreshes the fixture.

## Stream transcripts (2026-11-19)

Stream handling and spend metering drew a finding nearly every review round,
each fixed with a test for that one case, so #1195 added recorded replies
under `src/lib/server/llm/providers/transcripts/` (one `.sse` file per case,
with `# key: value` lines for the expected outcome) and `transcripts.test.ts`,
which replays each through the live stream (and the buffered reply, where it
takes a stream: all Anthropic files, and OpenAI ones with a failed status)
whole, one byte at a time and in uneven chunks, and replays every reply cut
off at each event boundary. The rules are the same for every file: the outcome
and text match, chunking changes nothing, only failures a resend could fix are
retried on the buffered path, and billed usage is never below what the body
reported and is marked estimated exactly when the output count is a guess. It
found one gap: a live stream that dropped before its stop reason ended as a
finished reply (and was saved to the chat as one). It now ends with an error
in both adapters, as the Anthropic buffered path already did (OpenAI's
buffered call is one JSON body). The chat panel keeps the partial text of such
a reply on screen with a note that it was not saved. A chat or recap reply the
server did not store is left out of the turns the next question sends: an
error, a stream that closed without finishing or failed to save after it
finished, a writer's own Stop, and the panel's own hints (/write and /rewrite
passages, which are never stored, are still sent). Errors and hints, including
failed /write and /rewrite replies and the "not sent" notices, offer no
insert; text that arrived before a Stop or a break can still be inserted. A
slash command waits while a reply is on its way, as the composer already did
for chosen commands. Merging main brought the composer's refused and unreached
paths, which follow the same rules. An OpenAI-style error frame partway
through (OpenRouter sends one when its upstream drops) also ends in an error
now, where it used to finish the reply. The first review also found the OpenAI
stream dropping a last line sent without a newline (losing its text, finish
reason and usage); `no-final-newline.sse` covers it. The spend rule only bites
where the body reported counts: the OpenAI stream sends usage only in its last
chunk and does not estimate, so a cut-off OpenAI stream records no spend. A
new edge case is a new file.

## Lock order and race harness (2026-11-19)

Deadlocks and positions shared by two scenes were found one pair of
operations at a time (#1147, #1149, #1159, #1160), so #1192 added
`tests/integration/lock-order.test.ts`. It does not guess which pairs to race.
For every write operation and every row of a small seeded story, a holder locks
the row first, so the operation stops there, and the rows it already holds are
probed with `nowait` in each lock mode (the mode it waits for comes from its
tuple lock in `pg_locks`). Two stops that each wait for a row the other holds,
in conflicting modes, with nothing they both hold keeping them apart, are a
deadlock. The same stops then pause one operation while each structural
operation (split, restore, reorder, chapter create and delete, and so on) runs,
and check that both finish without a database error and no two scenes or
chapters share a position. The race half takes about two minutes; the stops
dedupe by held rows. Disabling a fix brings its finding back, which is how the
harness was checked.

The rule it enforces is in `src/lib/server/row-locks.ts`: a story's scenes,
then the story, then entities, then its chapters, each lowest id first, with
`for no key update` on rows that are only updated so foreign-key checks pass.
Reorder, chapter delete, scene create and both restores now lock the story's
scenes first; purge locks the story before its chapters; chapter create locks
the story row. #1140 (story rename against a character's first story note) did
not reproduce: the rename's update takes no key update on the story, which a
foreign-key check's key share does not wait for, since the slug's unique index
is partial and so not a key.

The first staging review found that a story with no scenes had no scene rows
to lock, so two scene creates read the same top position and a chapter delete
racing a create failed on the foreign key. `lockStoryScenes` now locks the
story row (`for no key update`) after the scenes, and a separate block of the
harness races both on a story with no scenes, since the seeded story always
has five. The second review found that a change waiting in
`lockStoryScenes` did not lock a scene the change before it inserted (a
`for update` select only sees rows that existed when it started), so a mention
rebuild of that scene could deadlock with it on the story row. An advisory
lock on the story now comes first, so the waiter's scene select starts after
the insert commits. Chapter move now reads the chapter list under its locks.
Both have tests in the same block.

## One clock (2026-11-19)

Several review findings came from comparing a stamp written with the app
server's clock (`new Date()`) against one written by Postgres (#1120, #1139,
#1143). #1194 made the database clock the only one for stored timestamps:
every `updated_at` `$onUpdate` now writes `clock_timestamp()` (no migration:
the hook is app-side, and inserts already used `defaultNow()`), the remaining
`new Date()` writes became `now()`, copies (duplicate, add back, new story from
a draft) stamp with `dbNow`, and the review continuation stamps `reviewedAt`
with `dbNowText` and compares it with `updated_at` in SQL at microsecond
precision. The reviewer email digest keeps its watermark as Postgres text for
the same reason: a JS Date dropped the microseconds, so a reply in the same
millisecond as the last digested one was never sent. An ESLint rule refuses
`new Date()` in `.set`, `.values`, `sql` templates and `$onUpdate` under
`src/lib/server`; a `new Date()` held in a variable first is not caught, so the
rule is in `design.md` too. #1143 also said a continued review counts a redone
scene's notes twice. It does not: a pass counts only the notes it adds, and the
earlier ones stay open, so the count is left as it was. Stamps read back into a
JS Date (the mention index's `loadedAt`, `dbNow`) still lose microseconds, but
only in the safe direction: a scene can be reindexed once more, never missed.

## Assistant composer (2026-11-19)

Mads asked for the Assistant panel to feel less cramped and to look more like
Claude Code's chat panel in VS Code, mostly the input bar. Issues #1171
(composer, command menu, model chip) and #1172 (adding context as chips), on
`staging/assistant-composer`.

- #1171. The header became the chat title plus two icon buttons (chat list,
  new chat); the old name row, the "Mute for this story" link and the "..."
  menu by the send button are gone, their actions moved into one command
  menu. The command list in `#lib/assistant-slash` gained a label and a
  group per entry so the menu, the typed `/command` matcher and `/help` read
  one list; every menu entry is also typable (`/history`, `/delete`, `/mute`,
  `/model` are new). The menu keeps focus in a text field and points at the
  highlighted row with aria-activedescendant, since the composer itself is
  the filter when "/" is typed; the button opens it with its own filter
  field. Mads chose a per-chat model setting over a per-story one, so it is
  stored on the chat row rather than in `stories.llm_config`; the panel sends
  it with every message and the chat endpoint saves it when it changed, so
  there is no separate settings endpoint. Only the chat role takes the
  setting: `/write` (co-author) and the recap (utility) keep their own
  models. The model list is fetched live from the endpoint when the menu
  opens, merged with the models already set for any role so an endpoint that
  cannot list models still offers something. The two menus are their own
  components (`AssistantCommandMenu`, `AssistantModelMenu`); the rest of the
  composer stayed in `AssistantPanel`, since splitting it further would only
  move its state into props.
- #1172. Attachments are their own list on a user turn next to the existing
  selection `reference`, rather than a generalised reference: the quote is
  text the browser holds, an attachment is an id the server reads, and the
  two fold differently. Mads chose to allow stories from other universes and
  to let the writer pick how much of a story goes in (outline, whole book,
  one chapter or scene). Only the newest turn carries its attachments in
  full: resending a whole book with every later message would multiply its
  cost, so earlier turns get a one-line note naming what was attached. The
  attachment budget is separate from the transcript budget and is applied
  after the transcript is fitted, so a large attachment cannot push the
  conversation out. Deferred: an "@" trigger in the composer (the + and
  `/context` cover it), and searching scene text in the picker (titles
  only for now).
- #1172 review. The picker's searches got their own rate bucket so typing
  cannot use up the chat's. The server answers with the keys of what it
  actually sent (`x-chat-attachments`, a trailing "!" when cut), and the
  panel's chips follow it, so a scene trashed after it was picked does not
  keep a chip and the live transcript matches the stored one (a mismatch
  would change the summary anchor). The attachment share dropped to 0.3 with
  a 4000-token fallback for an unknown window, and the fold wrapper is
  counted. A body cannot close its own `<attachment>` block, and the fold
  says the material is not instructions.
- Staging review round 1. A chat that picks a model without an effort level
  also drops the account's effort for that model (the provider rejects it).
  The attachment share has a 100k-token ceiling, since the message is resent
  on every tool round, and the picker prices and labels a book on what will
  actually be sent. A send without settings runs on the stored ones. Client:
  one composer popover at a time (a typed "/" waits), Tab leaves a popover
  rather than run a command, menu commands wait for a reply in progress,
  model sits ahead of mute so "/m" and Enter cannot mute, and the popover
  search fields share `.input.sm`. Filed as low: #1183, #1184, #1185.
- Staging review round 2. A command chosen from the button menu cleared the
  writer's draft (it shared the typed-command path, which clears the line);
  now only a typed command clears it, and a command that takes input goes in
  front of the draft. Tab in the chat box completes a command name and runs
  nothing (it had run Mute). A send the server refuses before storing it (a
  rate limit) comes off the transcript and goes back in the chat box with its
  context. A picked model starts from default tuning (output cap,
  temperature, extra parameters were set for the account's model), and
  `chatEffort` in `#lib/assistant-chat` is the one place the chip's effort is
  worked out. Only a settings object sent with a message is saved. Catch me
  up, `/write` and `/rewrite` keep their own roles' models; the help says so.
  Filed as low: #1188, #1189.
- Staging review round 3. A send that never reached the server (offline)
  now comes back to the chat box like a refused one, and a draft that did
  not go out is merged back with anything typed or added since rather than
  skipped. A typed command clears the line only once it is accepted, and a
  /write or /rewrite that cannot go ahead or fails puts the line back. Only
  a new chat sends its model choice with a message; a stored chat changes it
  through the chip's own save, so a stale tab cannot overwrite it. A new
  chat whose first turn fails to store is dropped again. Filed as low: #1212.
- Staging review round 4. A failed model save now puts the earlier model
  back on the chip (it had kept showing the new one while the chat ran on
  the old). Saves run one after another, and a message waits for a pending
  save so the picked model answers it. The chip is locked while a new chat's
  first message is in flight, since that message carries the choice. A
  starter suggestion no longer clears a typed draft. Filed as low: #1215.
- Staging review round 5. A catch-up that starts a new chat now saves the
  model picked on the chip to that chat (it had run on the default while the
  chip showed the pick). The command menu's group headings no longer share
  ids with options, so the highlighted row is announced. A send reads the
  draft after any pending model save, so text typed meanwhile is not wiped,
  and a /who or /find line that cannot go ahead goes back to the chat box.
  Filed as low: #1217.

## Stale-mark invariant test (2026-11-19)

Review rounds kept finding missed or needless Assistant out-of-date marks one
write path at a time, so #1193 added
`tests/integration/stale-marks-invariant.test.ts`: seeded random sequences of
writer actions (edits, paragraph swaps, renames, status, moves, trash and
restore, split, merge, duplicate, story rename, mute, chapter rename, move
and delete, entity edits) run through the real server functions, and after
each step the marks are compared with the request the Assistant would send.
`arcRequest` and `enrichRequest` were split out of the arc and enrich passes
so the test builds the same request the passes do.

Rules it holds: anything whose input changed is marked; a scene or chapter
summary whose input did not change is not (no fingerprint check, so a paid
call). For enrich only a passage not read before counts, since trash and
mute only take passages away and do not pay for a re-read; the entity's own
name, aliases and details are the writer's to edit and are left out too.
Needless arc and enrich marks cost no call (the fingerprint check) and are
only printed.

After each round of passes the marks are checked again, so a pass that
rewrites a scene summary without marking its chapter fails too. The fake
model's replies follow the prompt, and the test keeps the prompt behind each
reply, so a summary is judged against the input it was actually written
from (a copied summary maps to its source's prompt). A chapter whose scenes
came, went or moved may be marked even when its input comes out the same.
A duplicate keeps its source's summary under the title "X (copy)" (#1089), so
a title that differs only by "(copy)" is not owed a refresh.

What it found on main: renumbering chapters on a chapter move or delete bumped
every chapter's `updated_at`, so each summary read as out of date (#1200);
reordering scenes inside one chapter left its summary current (#1146). A
removal that shifts a full 16-passage enrich sample is reported, not failed
(#1201). Write paths not yet in the action list are #1214. Probes that
disabled one mark at a time (the summaries pass's chapter mark, a character
rename's arc mark, the trash and restore marks) each failed the test.

## November review (2026-11-18)

An independent review of every November change (5f3b182..HEAD) filed #1006
to #1017 and #987, fixed in severity order on `staging/november-review`
(#1018 to #1030). Three staging review rounds followed, each by three fresh
reviewers (drafts, review and export; LLM server and worker; Assistant
client), fixed in #1033, #1035 and #1037.

- Out-of-date marks: trash, merge, restore and unmute push `arc_summary_at`
  (and, for restore and unmute, `assistant_enriched_at`) back to a mark fifty
  years before `clock_timestamp()`, so each mark is distinct. `arcIsStale`
  treats anything before 2000 as a mark. The arc and enrich writes are a
  compare-and-set against the value read at the start, at millisecond
  precision, so a mark that lands during the model call survives. A fixed
  epoch mark was tried first; a second mark then equalled the first and was
  overwritten.
- Clearing review notes: notes are stamped with `clock_timestamp()` and the
  page's cutoff is compared in SQL to the microsecond. A two-second margin was
  tried and kept notes the writer had just seen. The cutoff goes back to the
  start of the oldest open transaction, so a note still being saved when the
  page loaded is kept.
- Assistant chats: the panel holds the next chat id, reuses it after a stopped
  first question (which the server may have stored), and rotates it after a
  recap that did not start its chat. The server reports `x-chat-created` and
  `x-chat-title` so the panel can adopt a chat at once.
- Cut-off arc and enrich replies raise `ReplyCutOffError`; the worker settles
  the job as failed for that attempt and notifies once instead of retrying.
- Left as a design note: `surfaceMaxTokens` raises small caps on thinking
  models, which can cost more than the cap suggests.

## Saved drafts (2026-11-16)

Draft names (#824, 2026-11-17): the name field is prefilled with the next
ordinal ("Second draft"), "Draft 13" past the twelfth, stepping past names in
use. Words over a bare number because writers say "second draft"; computed on
load from the existing labels, so there is no stored counter to keep in step
with renames and deletes.

Clear review notes (#823, 2026-11-17): Mads asked for a way to start a
fresh review round after saving a draft. Drafts never captured review
notes, so clearing them cannot touch a draft (a test pins that). The
dialog (`ClearReviewsModal`, opened from the foot of the Comments panel)
offers "Finished notes only" (resolved threads, decided suggestions and
their discussions) or "Everything", as Mads chose over a single delete-all.
`clearReviews` locks the story's suggestions, then its threads (the lock
`addComment` takes), so neither a first reply on a suggestion nor a reply
in a thread can land in something being deleted. Notes on scenes in the
deleted list stay with those scenes.

Compare drafts (#825, 2026-11-17): a Compare tab on the draft page,
against the working draft or another saved draft, always older to newer.
`compareDrafts` (pure, `src/lib/drafts.ts`) matches scenes by id, or by
the id a scene added back came from; drafts now record that as
`DraftScene.origin` (absent in older drafts, which then show such a scene
as removed and added). Matching runs in passes, exact id first, then
`origin`, then `root` (the first draft of a chain of add-backs, kept as
`scenes.metadata.firstDraftScene`), so a copy never takes the place of
the original, and the Story tab's per-scene state shares the same
`matchScenes`. Unchanged scenes are only counted, and a card's text is
drawn only when it is opened, so a long novel's page stays light. The working side reads only chapters and scenes
(`workingOutline`), not the worldbuilding. Prose only for now; comparing
worldbuilding and notes is left for when someone asks.

Low review items (#819 to #822), same PR: a cover change and a draft save
now meet on the story row (`for update` in `replaceCover`, `for share` in
`saveDraft`, which retries a serialization failure), so a draft cannot keep
an old cover that was just freed; deleting the last draft that shows an old
cover frees it. Draft relationships now carry `relationTypeId`, so "New story
from this draft" copies story-only relationships. The library table links to
Saved drafts under the title rather than carrying the cover menu, because its
sideways-scrolling card would clip a menu. A failed draft delete still
reports above the list: the row is gone by then.

Review round on PR #815: "Add back to working draft" made a fresh copy on
every click, since the copy has a new id. Matching by text was tried and
dropped (empty or repeated scene text matched the wrong scene); the copy now
records the saved scene's id in `scenes.metadata.fromDraftScene`, and an
advisory lock stops a double submit. The importer skips `drafts/` before
counting entries, so a story export with many drafts still imports, and says
the drafts were left out. The compare view moved into a shared `DiffView`
(`<ins>`/`<del>`), also used by `RevisionPreview`.

Saved drafts (#812, branch `feat/saved-drafts`): a user asked, through Mads,
for "editions" of a book they could always go back to, like a GitHub release,
with switching from the library cover and the editor. Decided in discussion on
the issue: private (not for the public page), a total freeze including the
worldbuilding (like a git tag), named "draft" in the UI, per-scene restore and
publishing a draft both in, and no limit on how many.

- Storage is one jsonb snapshot per draft (`story_drafts.content`, typed in
  `#lib/drafts`), read in a repeatable-read transaction. Not built on
  `revisions`: those have no thinning yet, but #599 proposed one, and a
  hard-deleted scene takes its revisions with it. The `publications` table was
  the other candidate and was not reused: it is tied to the admin gate, the
  handle, and one current row per story.
- A draft copies the universe's whole entity set, not only the story's
  members, because a story names entities it never declared. Scene, chapter,
  note and entity ids are kept so a scene can be compared with and restored
  onto the live one, and so notes and relationships still point at the right
  things inside the draft.
- Inline images are not pinned: nothing deletes an inline image today. The
  cover is the one image that can go (replacing it deletes the old file), so
  the cover replace now keeps a file that a saved draft still shows.
- The draft page wears the Page shell like print preview: it reads the work
  but has none of the workspace's panels. The worldbuilding tab lists the
  frozen entities with how often the draft names them (the same
  `detectMentions` rules as the editor) rather than underlining the prose.
- "Save as draft..." lives in story settings rather than a dialog in the
  editor, so leaving the editor flushes any pending save through the existing
  navigation guard before the snapshot is taken.
- Publishing a draft reuses the publish form (a "What to publish" select), so
  the pen name prompt and the edition label work unchanged; the edition
  records `source_draft_id`, set to null if the draft is deleted.
- Deferred: underlines and hover cards inside a saved draft's prose, and a
  side-by-side view of two saved drafts.

## Admin accounts list (2026-11-16)

#813 and #814, one PR. Every row action sat inline in one flex row that never
wrapped, so the table grew past its card and the right-aligned actions started
at a different spot per row. The account actions moved behind one "Actions"
menu per row (`AdminUserActions.svelte`), the invite allowance got its own
column, and the Role column folded into an Admin tag beside the name (a
Writer tag on every other row said nothing). Below a 640px card the table
stacks per account through a container query, since a scroll wrapper would
clip the menu. Last active is `greatest(max(sessions.last_seen_at),
users.last_login_at)`: the daily sweep deletes expired sessions, so the sign-in
time covers accounts idle for more than 30 days. No migration.

## Issue review round (2026-10-29)

Second open issue review (2026-10-29): seven open issues, each with a review
comment; the owner settled the decisions on the issues. Six lanes ran in order
on `staging/issue-review-2`, lane commits saying "Refs" for partial work so the
staging squash closes only finished issues. #769 (base path in server-built
links) was closed as not planned: no base path is configured or planned.

- #760: a Playwright trace showed the cause was not the retry collision the
  issue guessed. The scene's navigation data landed while the test was typing,
  the editor remounted, and keys were lost. The spec now runs as its own user
  with run-unique names and waits for the scene data before typing; the
  product-side race is #772.
- #744: `-ink` twins (`--danger-ink`, `--status-draft-ink`,
  `--status-revised-ink`) darkened in light and warm and plain in dark, and
  author text mixes `--auth` towards black by `--ink-share`. The owner's
  author colour is `--accent`. `contrast.test.ts` checks the pairs and scans
  src for raw text uses of the plain colours. Badge letters (#775) and the
  focused mark tint (#776) were split out.
- #766: the cookie route. The root layout sets `codex-tz` and refreshes once
  per page load; the server reads it (`requestTimeZone`) into
  `page.data.timeZone`, and the format helpers take it, so server HTML and the
  hydrated page agree. Rendering times only in the browser was rejected: it
  flashes empty timestamps.
- #731: setting rows are a container query on `.admin-main-inner`, so fields
  in modals and the admin invite row keep the stacked layout. Step 3 became
  `.contents-nav` "On this page" links rather than new sidebar items, hidden
  on narrow screens.
- #737: the review shell's narrow tab bar moved to `theme.css` as the shared
  `.pane-tabs` plus `data-mtab` pattern and the story editor uses it. `.app`
  got an explicit `minmax(0, 1fr)` column; without it the formatting toolbar
  widened the page at 720px. A review pass caught Assistant actions opening a
  hidden panel and focus dropping to the page on a pane switch; both fixed.
- #752 in two PRs. `refreshAll` keeps `page.state`, which nothing reads, so it
  is a straight swap. The `#lib` codemod was a regex over quoted specifiers,
  not `sv migrate`, to avoid reprinting `.svelte` files. TypeScript maps
  package.json `imports` without trying extensions, so `tsconfig.json` keeps
  a matching `paths` entry, and the worker loader adds extensions for `#lib`
  as Node does not.
- #772 was added mid-round. Clicking the open scene was harmless, not the
  cause the issue guessed; the loss was a switch to another scene, where the
  old editor stayed writable until the next scene's data landed. The page
  pauses typing (read-only, dimmed, no caret) while it leaves the scene. An
  independent review of staging then found the same gap around split, merge
  and the Assistant's split cards, no guard in the whole-story view, and a
  failed save turning the pre-navigation flush into an endless retry loop. All
  of these now go through one `pauseTypingWhile` plus `flushEditors` pair. A
  second review found the guard ignored a save already on its way (it read
  `dirty`, which clears when the request leaves; it now reads
  `hasUnsaved`), Duplicate did not flush, Back and Forward were re-issued as
  new history entries, and a hard stop on a failed save trapped a writer whose
  save could never succeed (a conflict, a 403). A failed save now asks
  whether to leave without the latest changes. A review loop followed (fix,
  merge to staging, fresh review). Round 1 found that read-only alone let
  dispatched edits through (a Tab continuation, a finished image upload,
  coauthor Insert); a transaction filter now drops them. Round 2 found that
  the pause was a flag, so overlapping actions unpaused each other (now a
  count); that a dropped upload or Insert lost its content (uploads now wait
  for the pause to end, and Insert keeps its draft); that a second click
  during the save was lost (the guard now goes to the last place clicked);
  and that the review shell's pane tabs dropped focus (it now shares
  `focusShownPane` with the story editor). Round 3 found that holding a
  finished upload until the pause ended lost it when the editor was torn
  down (it now lands with an annotation the pause filter lets through, and
  the flush takes a second pass for it), and that "Load newer version" on a
  paused editor kept the old text and then saved it over the newer one (the
  conflict buttons now wait for the pause). Split, merge and duplicate now
  refuse to start while another runs.
  Round 4 found only lows, filed as #794 to #802 and then fixed on staging:
  an image still uploading now counts as unsaved (leaving asks first),
  Back and Forward stay paused until the replayed move starts, a click
  during a split or merge is queued rather than dropped, scene-changing
  buttons are disabled while paused, the save timeout grows with the scene
  and up to 16 unsettled fingerprints are kept, "On this page" shares the
  sidebar with the route list and follows scrolling, pane tabs apply up to
  960px while Plan and Notes scroll sideways inside the body, and a
  timezone the server rejects is reported once per tab.
  Round 5 (after those fixes) found that a Back clicked during a split could
  land one step off (queued moves now replay by URL), that leaving during an
  upload stored its placeholder (the save now leaves pending uploads out and
  maps marker anchors past them), and that "On this page" used a fixed line
  that missed Insights' own scroller and the last groups on Security (the
  line now follows the scroller and the heading's scroll margin, and at the
  bottom the section jumped to wins). Leftover lows went into #805.
  The open follow-ups then shipped on staging too: entity badge letters sit
  on the palette colour mixed 65% towards black (#775); the focused review
  tint dropped to 12%, with hover and the focus pulse capped at 15%, the
  most author-coloured text keeps AA on in every theme (#776); and a split,
  merge or duplicate whose move is cut short by Back or Forward reloads the
  page data and remounts the editors, while a queued move keeps its data
  refresh (#805). Goto options such as replaceState are not visible to
  `beforeNavigate`, so a queued move cannot keep them.

Under parallel load a few e2e specs (notes, import-story, two-factor,
author-review) fail about once a run on staging as well; not chased this round.

## Issue review round (2026-10-26)

Open issue review (2026-10-26): all 20 open issues got a review and fix plan
comment, and the decisions were settled with the owner on each issue. Work ran
in five parallel lanes, each PR targeting `staging/issue-review`, then a final
thread for #735, #736 and #630. Decisions worth keeping: runtime `ORIGIN` stays
via the custom server entry (`server.js`) on SvelteKit 3; Node 26 landed before
the kit upgrade; three text tiers stay, with a warning when a custom accent
fails contrast; tooltips no longer open on focus; one axe spec covers the main
pages; coverless stories get a random palette colour (nullable
`stories.cover_color`); the Plan sidebar's new-category form became a "Manage
categories" link; "View: Edit" is only the accessible name; #731 shipped step 1
only (anchored, capped settings column with a wide variant for admin tables),
with setting rows and in-section navigation deferred; guest, reader and public
bars keep a small theme picker and focus mode drops its control. The story
workspace reflow was split out to #737 and is not scheduled. Follow-ups filed
along the way: #744, #752, #760, #766, #769.

## Phase 1 - Foundations

* [x] 1. Scaffold SvelteKit + TypeScript on adapter-node, with test harness
* [x] 2. Drizzle + node-postgres, users table, first migration
* [x] 3. Dockerfile, compose.yaml (app, worker stub, postgres, Caddy), compose.dev.yaml
* [x] 4. Run the stack in Docker end to end
* [x] 5. Sign-in: sessions, auth_tokens, password check, server hook guard
* [x] 6. Seed admin via SQL; verify sign-in and the approval gate

> v0.1 shipped at the end of Phase 1.

## Phase 2 - Core content

- [x] 7. universes, stories tables; CRUD pages
- [x] 8. Shell layout port from prototype (top bar, three columns, CSS tokens)
- [x] 9. Focus mode
- [x] 10. chapters, scenes; scene tree in left sidebar
- [x] 11. CodeMirror 6 editor, debounced autosave, Compartment wrapping
- [x] 12. Drag-to-reorder scenes
- [x] 12b. Continuous story view, read-only (pulled forward from Phase 6)

> v0.5 shipped at the end of Phase 2 (plus v0.2 along the way).

## Phase 3 - Worldbuilding

- [x] 13. Characters: schema, Plan view CRUD, story notes overlay, aliases
- [x] 14. Entity mentions index, worker rebuild, editor underlines, hover tooltips
- [x] 15. Find usages / appears-in panels
- [x] 16a. Places (v1.1): schema, Plan view, story notes, mention pipeline
- [x] 16b. Lore entries and entity categories (v1.2), incl. entity-colour groupings
- [x] 17. Universe editor (v1.3): universe-scoped Plan view, no "In this book" without a story, dashboard lists stories per universe and routes the universe name to the editor (Notes view still does not exist at any scope; it stays a disabled toggle)
- [x] 18. Entity relationships (v1.4): relation_types + entity_relationships schema (story_id and custom types modelled, no UI yet), 15 built-ins seeded by migration, editor section with typed picker + target select + notes, right-panel card, inverse labels on the target's page
- [x] 19. Outline tree (v1.5): outline_nodes schema, Outline group atop the story Plan sidebar (drag reorders siblings, buttons indent/outdent), node editor with notes and scene/chapter link, delete promotes children (placement and nesting interaction confirmed with the author; no designed screen existed)
- [x] 20. Declared story membership: membership tables, story Plan lists members-or-mentioned, create-in-story declares, "From the universe..." select adds existing entities, editor shows the standing with add/remove (ships with v1.6)
- [x] 21. Entity autocomplete (v1.6): completion source over names and aliases, popup and ghost-text modes in the reserved compartment, user preference (popup default) stored in users.preferences; the three-option select sits on the dashboard until Display settings arrives at step 32

> Phase 3 complete: v1.0 shipped after step 15 (gated on the full code
> review; findings fixed, leftovers in the backlog below), then v1.1
> through v1.6 in turn. Next is Phase 4 (history, polish, import/export),
> steps 22-27, releasing as v2.0. The author holds 3 free /code-review
> ultra runs, intended for phase boundaries.

## Phase 4 - History, polish, import/export

- [x] 22. Revisions and history (v1.7): polymorphic revisions table, insert on body-changing saves across all five types, checkpoints with labels, Reference/History tabs in the right column, preview banner with jsdiff changes toggle, restore-on-top, story and universe settings timelines
- [x] 23. TODO markers (v1.9): scene_markers schema, TODO: line detection shared by editor and panel, selection markers via Ctrl+Alt+M with anchors mapped through edits and persisted on autosave, To do card in the Reference tab with check-off
- [x] 23b. Editable continuous view (v1.10): the story view stitches one SceneEditor per scene (own autosave chain, mentions, autocomplete, markers), vertical arrows cross scene boundaries, and the continuousSceneMarks preference hides the scene marks for authors who treat scenes as atomic splits (both first-use feedback items)
- [x] 24. Scheduled off-site backups and restore (v1.8, cadence in v1.8.1): hourly pg_dump from the worker to any S3-compatible bucket with skip-if-unchanged and tiered retention (48h full, 30d daily), admin "Back up now" with visible run history, restore script drilled live against MinIO, now RustFS since #682 (took the slot SillyTavern vacated; pulled forward from step 33 because no disaster recovery means not production ready). WAL/PITR noted as a Phase 6 candidate.
- [x] 25. Assets and images (v1.11): S3-compatible storage as the only backend (author's call: a database restore keeps every asset link valid), separate bucket from backups, off until ASSET*S3*\* set with an optional minio compose profile, paste/drop image upload in the scene editors inserting markdown, story covers with a generated SVG default, app-served with nosniff
- [x] 26. Markdown, EPUB, and PDF export (v1.12): shared markdown-it renderer (raw HTML escaped), zip of front-mattered scene files with bundled rewritten assets, hand-rolled minimal EPUB3 over fflate (stale libs declined), print-optimised route for PDF via the browser dialog; Export section in story settings
- [x] 27. Public reading pages, self-host (v2.0 candidate): publications table, publish freezes editions (gated on admin-enabled archive + claimed handle), /@handle shelf and per-story reader (semantic HTML, adult confirmation + noindex, public covers), visibility private/unlisted/public, admin enable + takedown. RSS noted as easy follow-on.

> Step 24 was originally SillyTavern/lorebook import, dropped on 2026-06-04
> at the author's call; that now sits in the roadmap's Phase 6 candidates,
> and the schema already models for its return (imported_from,
> activation_mode). Step 25 resolved the asset-durability question by going S3-only.

> Phase 4 complete; shipped as v2.0. The /code-review ultra run before the
> tag found 10 issues (9 public-surface + 1 pre-existing story-delete
> cascade); all fixed and merged. Phase 6 candidates recorded along the
> way: stored export artifacts (GitHub-releases style) and SillyTavern
> import. Next is Phase 5 (account lifecycle and hosted launch), steps
> 28-35, releasing as v2.5.

## Phase 5 - Account lifecycle and hosted launch

Make the app safe to point strangers at. Releases as v2.5. Sequencing
agreed with the author on 2026-06-04: TOTP promoted forward from Phase 6
(step 32b); in-app /docs held to the end of the phase; the default editing
format preference deferred to Phase 6 (see the feedback backlog).

- [x] 27b. Harden the admin bootstrap CLI (v2.0.1). The seed:admin script already exists and runs in-container (docker compose exec app node scripts/seed-admin.ts <email> <password> <name>), creating a pre-verified pre-approved admin. Make it a true first-admin-only bootstrap: refuse with a clear message if any admin already exists (after that, admins are managed in-app), catch the duplicate-email case instead of dumping a stack trace, and read the password from a prompt or stdin rather than argv so it stays out of shell history. Document the one command for operators in the README. A prerequisite for the rest of Phase 5: there is no admin to approve sign-ups without it.
- [x] 28. Sign-up page (v2.1): /signup creates an unverified, unapproved user, issues an email_verify token, and enqueues the link; the page shows a neutral "check your email" even for a taken address (no enumeration). Login link added.
- [x] 29. Email verification flow (v2.1): /verify-email consumes the single-use token and sets email_verified_at; both gates already enforced by verifyCredentials. Pluggable email abstraction ($lib/server/email) sent from the worker via a send-email job, with a console transport by default and SMTP (nodemailer, SMTP_URL) for production.
- [x] 30. Password reset flow (v2.2): /forgot-password issues a 1h password_reset token and emails the link (neutral message, no enumeration); /reset-password consumes it, sets the new password, and revokes existing sessions. Length checked before the token is spent so a bad attempt does not burn the link.
- [x] 31. Admin approval UI (v2.3): /admin lists pending accounts (name, email, sign-up time, email-confirmed state) with approve/reject, admin-gated (404 to non-admins); approve sets approved_at, reject deletes the brand-new row and its tokens. Operator(s) emailed on each new sign-up.
- [x] 31c. SMTP relay configuration (v2.4.2): an Email relay section in the admin panel sets host/port/TLS/user/password/from and sends a test email. Effective config is the database row if set, else the SMTP\_\* environment seed (compose passes them through). The password is encrypted at rest (AES-256-GCM via a new crypto helper keyed from APP_SECRET, reusable later for LLM keys and TOTP); a blank password on save keeps the stored one. Settings live in a new app_settings key-value table (migration 0019). The worker sends via the effective config, falling back to the worker log when nothing is configured.
- [x] 31b. Site admin panel (v2.4.1): /admin is now a proper panel with all site administration gathered off the dashboard - Accounts (full list: approve/reject, enable/disable each user's publishing, suspend/unsuspend), Published editions (list + takedown), Backups (config, history, run now). Suspension adds a suspended_at column (migration 0018) and is enforced in verifyCredentials and validateSession (a live session drops on the next request). The dashboard is now purely the user's library. Admin-initiated account deletion is deferred to 32-danger (shared cascade).
- [x] 32. Account self-service. Shipped across releases:
  - [x] 32a (v2.4): /account page - change display name, change password (verifies current, revokes other sessions), review active sessions with revoke-one and sign-out-everywhere-else. Linked from the dashboard.
  - [x] 32-email (v2.4.5): change email with re-verification. /account takes a new address + password; the live email only swaps on confirming the link sent to the new address (/confirm-email-change), so a typo never locks anyone out. Additive pending_email column (migration 0021), email_change token kind.
  - [x] 32-danger. Danger zone, two parts (build export first - it is the "export first" safety net and is read-only):
    - [x] Export-everything (v2.4.3): /account/export downloads one zip of every universe (description), character/place/lore entry (front matter + summary + body), and full story (chapters/scenes), with referenced images and covers bundled and links rewritten. Reuses the step 26 exporter pieces. Story-scoped note overlays not yet included (noted).
    - [x] Delete-account (v2.4.4, GDPR with a 7-day regret period): self-service delete on /account re-confirms the password, then deactivates the account (suspended + sessions dropped) and takes down all public editions at once, sets deletion_scheduled_at +7d, and emails a cancellation link (/cancel-deletion) that reactivates if clicked in time. A worker job (hourly) purges accounts past the window: full hard cascade (shared deleteStoryWithin per story, then universe entities/categories/relationships, assets + S3 objects, sessions/tokens/user). Admin delete on /admin runs the same cascade immediately (never an admin or self). Migration 0020 adds deletion_scheduled_at; deletion_cancel token kind added. Editions stay down on cancel (republish to restore) - noted.
  - Note: handle claim and preferences already live on the dashboard; fold them into /account when the page is consolidated.
- [x] Design adaptation (author's design in scratch/app-design/new_admin/, handed over 2026-06-04). Redesign /admin and /account onto the new sidebar-shell design system; full scope agreed (avatar, pen name + social links, theme + accent colour, stubbed deferred sections). Build in slices, each its own release toward v2.5:
  - [x] D1. Design-system port: brought admin.css and pages.css into src/lib/styles (loaded globally after theme.css). Reconciled with the editor system: added the missing --radius-md token; scoped theme.css's unused entity-detail .field under .fields so the bare .field is free for forms; scoped the page-shell .topbar/.brand under .page-shell so the editor top bar is untouched; reused the editor's existing .seg/.toggle rather than duplicating them (kept the new .toggle-row, .toggle-xl). No visible surface yet (D2-D5 consume these); lint, check, unit tests, and build pass.
  - [x] D2. /admin rebuilt on the new sidebar shell. Overview (stat cards from instanceStats + a real "needs attention" list + health footer), Users & access (pending approvals + accounts table with role tags and row actions: approve/decline/publishing/suspend/delete, guarding admins and self), Published (editions + take-down, kept from the old page as its own nav item), Backups (configured state, run-now, run history), Email relay (SMTP form). AI / Usage / Audit are visible "soon" stubs. instanceStats() added to admin.ts with integration tests; all existing actions and the non-admin 404 gate unchanged.
  - [x] D3. /account rebuilt on the sectioned shell (Profile / Security / Display). Profile: display name + public-page block (claim handle write-once, bio, profile-public toggle), gated on publishing being enabled. Security: change email, change password, two-factor placeholder (32b), sessions, export, delete. Display: editor preferences (autocomplete, scene marks). Folded the handle claim and preferences in from the dashboard (now just the library + a pointer to /account); added saveProfile() and claimHandle() to account.ts with integration tests; surfaced handle/bio/profile-public. e2e account + core-flow specs updated and green. Theme/accent -> D5; pen name/social/avatar -> D4.
  - [x] D4. Profile new fields. Migration 0022 adds users.pen_name, links (jsonb {label,url}[]), commissions_open, commissions_md, avatar_asset_id (additive). saveIdentity (display name + pen name) replaces changeDisplayName; saveProfile extended with links/commissions; parseLinks (pure, unit-tested) normalises and caps the links array. Avatar reuses the S3 asset store: 'avatar' asset kind, setUserAvatar/clearUserAvatar (replace drops the old image), upload/remove actions on the account Profile section (gated on assets being configured, initials fallback). Public surfacing: publicProfile + isPublicAvatar in publish.ts, an author header (avatar, name/pen name, bio, links as http(s)-only anchors, commissions) on /@handle when the profile is public, and the avatar served publicly only while it is the current avatar of a public profile. Integration tests for saveIdentity/saveProfile, avatars, publicProfile/isPublicAvatar; e2e account spec updated (pen name + "Save changes"). Lint, check, unit/integration (204), build, and the account + core-flow e2e specs pass.
  - [x] D5. Theme + accent colour. Shared pure $lib/appearance.ts (Theme union, accent presets, isTheme/isAccentColor/normaliseAccent); userPreferences extended with theme ('system'|'light'|'dark', default system) and accent (hex, default #5b8cff), validated on read. Account Display gains an Appearance block (theme select + accent swatches + custom colour picker) with a live preview and a saveAppearance action. Applied app-wide via the existing data-theme attribute and a documentElement --accent override: $lib/appearance-apply.ts sets both and syncs the codex-theme/codex-accent localStorage keys the app.html pre-paint script reads (extended to apply the accent), and a new +layout.server.ts feeds the signed-in user's saved appearance into the root layout so a fresh device adopts it. Unit tests for the validators, integration tests for the preference defaults/round-trip/fallback, e2e covers selecting and applying a theme. Lint, check, unit/integration (211), build, and the account + core-flow e2e specs pass.
- [x] 32b. TOTP two-factor, in the /account Security section. TOTP itself (RFC 6238) is implemented on Node crypto in a pure totp.ts (base32, generate/verify with a 1-step drift window, otpauth URI, recovery code gen/hash); only qrcode is added as a dependency, for the QR. two-factor.ts orchestrates enrolment, verification, recovery codes, and a signed short-lived sign-in challenge; the secret is encrypted via crypto.ts (new HMAC signToken/verifyToken there back the challenge). Migration 0023 adds user_totp + totp_recovery_codes (additive); purgeAccount clears them. Account Security shows the real flow: Set up -> scan the QR or enter the key -> confirm a code -> recovery codes shown once; On state offers regenerate and turn-off. Sign-in branches after the password: with 2FA on, the login sets a challenge cookie and redirects to /login/totp (public path), which accepts a code or a recovery code and only then creates the session. Admin Users gains Reset 2FA for lockout recovery (surfaced via a twoFactorEnabled flag). Unit tests (RFC vectors, recovery codes), integration tests (enrol/verify/recovery/disable, challenge sign/verify), and an e2e enrolment journey. Lint, check, unit/integration (225), build, and the e2e suite pass. Passkeys stay in Phase 6.
- [x] 33. Operational essentials + cross-user isolation audit. Rate limiting: a small in-memory fixed-window limiter (rate-limit.ts, unit-tested) keyed by the targeted account (no trusted client IP behind the proxy), applied to login (per email), sign-up and password reset (per email, returning the same enumeration-safe response without mailing on the limit), and the two-factor challenge (per user, so the six-digit space cannot be brute forced). Structured logs: log.ts emits one JSON event per line; wired into auth events, rate-limit rejections, and a handleError hook for server faults. Health check: GET /healthz (public path) runs a select 1 and returns 200 ok or 503, for the proxy/orchestrator. Isolation audit: reviewed every owner-scoped route, action, endpoint, and data-access helper; found no gaps. Private content is gated consistently through ownedStory/ownedUniverse (owner_id) and transitive joins (scene/outline/marker -> story.owner_id; character/place/lore -> owner_id), with the autosave PUT and asset serving spot-verified; the property is already covered by stranger-denial assertions across ~15 integration test suites, so no new tests or fixes were needed. Public-by-design surfaces (the /@handle reader, public asset/avatar serving, auth pages) expose only published/public data. Lint, check, unit (229), build, and the affected e2e specs (incl. a new /healthz smoke check) pass.
- [x] 34 + 35. Dropped (2026-06-04): the hosted service is one shared instance (GitHub model), not a per-user fleet, so there is no control plane to provision and no central cross-instance reader/handle registry. Deploying the hosted service is just running the image; cross-user isolation is enforced by owner_id scoping and audited in step 33. See the design-doc update.
- [x] In-app help (/docs). Help articles are committed markdown under
      src/lib/docs/ (getting-started, editor, planning, publishing), bundled via
      import.meta.glob and rendered through the existing renderMarkdown; a small
      registry (docs.ts) sets order and index summaries while titles come from
      each file's heading. Routes /docs (index) and /docs/[topic] (404s unknown
      topics). A reusable "?" HelpLink component opens the relevant topic, placed
      on the editor (story sidebar), the Plan view (shared PlanSidebar), and
      publish (story settings); the library page links to the help index. No
      admin help (the admin panel does not need articles, per the author). Tone
      follows the CLAUDE.md writing rules. CLAUDE.md now reminds us to keep the
      docs in step when functionality changes. Unit test covers the registry and
      article lookup; e2e browses the index and opens an article. Lint, check,
      unit (232), build, and e2e pass.

> Phase 5 complete; shipped as v2.5.0 (2026-06-04). The held v2.5 review
> (ultrareview) found six issues - single-use TOTP/replay, password re-auth on
> 2FA disable/regenerate, one-shot enrolment confirm, an avatar-upload race, a
> reverting theme toggle, and a duplicate-link crash on /@handle - all fixed
> before the tag (migration 0024 adds user_totp.last_used_step). Post-v2.5 the
> roadmap's candidate pool was regrouped into themed phases 6-10 + future
> (2026-06-04); the entity quick details (jsonb) + full-fidelity history pair
> landed in Phase 7. One free /code-review ultra run remains.

## Phase 6 - Backend and access

Candidate pool, soft order (see the roadmap for detail). Started 2026-06-05.

- [x] Invite codes: invite_codes table (migration 0026), admin mints codes in Users & access (label, uses, expiry, copy-link), sign-up takes an optional code (or ?code= link) and a valid one sets approved_at immediately; email verification still applies. Redeem is a single guarded UPDATE; register-with-invite runs in one transaction so a duplicate email rolls the use back. Merged 2026-06-05 (#107).
- [x] Stored export artifacts: export_artifacts table (migration 0027), the worker generates markdown zip, EPUB, and PDF from the frozen edition on publish (export-artifacts queue) and keeps them in the asset bucket; PDF renders the shared print HTML through headless Chromium (puppeteer-core + chromium in the image). Settings shows the files with "Generate again" and a per-edition reader-downloads toggle (downloads_public); readers get EPUB/PDF on the public page, the markdown zip stays owner-only. Merged 2026-06-05 (#109).
- [x] Passkeys: webauthn_credentials as designed (migration 0028), crypto via @simplewebauthn/server, named credentials managed in account Security (add via browser ceremony, removal re-confirms the password), usernameless "Use a passkey instead" sign-in with the same account gates and rate limiting as the password path, skipping TOTP (a verified passkey is possession + local check). Challenges in signed purpose-bound cookies; needs APP_SECRET like 2FA. E2e runs the real ceremony against Chromium's virtual authenticator. Merged 2026-06-05 (#111).
- [x] Guest review (comments, then suggested edits)
  - [x] Stage 1 - invitations and threaded comments: review_invitations/reviewers/review_threads/review_comments (migration 0029), magic links with hashed tokens, guest identity via signed cookie (display name only, no account), read-only manuscript at /review/[token] with selection-anchored and whole-scene comments, diff-based re-anchoring (review-anchor.ts; lost anchors degrade to flagged whole-scene), author feedback page at /stories/[id]/review with reply/resolve/reopen, invitations managed in story settings, revoke keeps threads (deliberate deviation from the design line), purge anonymizes a deleted user's reviewer rows. Merged 2026-06-05.
  - [x] Stage 2 - suggested edits: review_suggestions (migration 0030), guests with a can_suggest link propose replacements on exact selections (insertions and deletions included), the author accepts or rejects one at a time on the feedback page; accept re-anchors against the current text (reanchorPoint for insertions), applies to body_md in a status-guarded transaction, records a 'suggestion' revision, and enqueues a mention rebuild; a rewritten passage can only be rejected. Merged 2026-06-05, shipped as v2.9.0.
        Continuous backup (WAL/PITR) is parked by design, only if hourly dumps
        ever bite; the cheap first step is tightening the dump cadence (see the
        roadmap note).

> Phase 6 complete (2026-06-05), shipped as v2.6.0 (invite codes + stored
> exports), v2.7.0 (passkeys), v2.8.0 (review comments), and v2.9.0 (suggested
> edits). WAL/PITR stays parked per the roadmap's own criterion. Next up when
> work resumes: Phase 7 (writing and planning).

## Phase 7 - Writing and planning

Agreed sequence (2026-06-05): the quick details + entity history pair first, then preference layering (prerequisite for the rich-editing choice and page setup), with the self-contained items (spell-check, settings styling, command palette, markdown affordances, mention disambiguation) slotting in between. Started 2026-06-05.

- [x] Entity quick details + full-fidelity entity history: details jsonb on characters/places/lore (migration 0031) edited as the design's Details grid and shown in the hover tooltip (first three), plus snapshot jsonb on revisions capturing name, aliases/keywords, summary, category, details, and the relationship set, so every change registers in History (relationship changes land on both linked timelines) and Restore returns the whole entity, skipping parts whose category/type/target was deleted since; pre-snapshot rows restore body-only. Details ride the account export front matter. Merged 2026-06-05 (#117).
- [x] Preference layering: stories.preferences jsonb (migration 0032), storyPreferences merges the user's preferences with per-story overrides at load time. Only the editor-behaviour keys (entityAutocomplete, continuousSceneMarks) are overridable; theme and accent stay account-wide. Story settings gains an Editor section where "Use my account setting" clears the override (jsonb key delete), so later account changes flow through. Merged 2026-06-05 (#121).
- [x] Rich editing mode + markdown affordances: markdown styles in place in every prose editor (HighlightStyle: bold bold, headings big, marks faint), formatting toolbar on the scene editor (H1-H3, bold, italic, quote, list; Ctrl+B/I everywhere) per the prototype, and an editingMode preference (markdown | rich, user-level with the per-story override) where rich is CodeMirror live-preview: syntax marks hide except on the lines being edited, fully formatted when unfocused, document stays markdown. Continuous-view editors follow the mode but carry no toolbar. Merged 2026-06-05 (#122).
- [x] Page setup for print/PDF: page_setup jsonb on users (account defaults) and stories (per-key overrides; migration 0033), parameterizing the one stylesheet behind the print route and the worker PDF. Page size incl. trims (5x8, 5.5x8.5, 6x9), margins, font + size, paragraph style, scene-break text, and PDF-only page numbers / running title via Chromium's header-footer layer (geometry rides the pdf options). A \page paragraph forces a break in print/PDF and is inert elsewhere. EPUB stays reflowable; paragraph style, scene-break text, and \page carry over. Account page gains a Page setup block, story settings a Page setup section with use-account-setting inherit per field (scene break gets a mode select since blank is itself a value). Verified against real Chromium (5x8 MediaBox, header/footer, mid-scene break). Merged 2026-06-05 (#124).
- [x] Spell-check: browser-native squiggles behind a spellCheck preference (default on) with a writingLanguage tag driving the dictionary; account-level with per-story overrides, an explicit follow-the-browser override distinct from inherit. Merged 2026-06-05 (#126).
- [x] Library and story-settings styling: the library becomes a designed page (topbar, universe cards, avatar menu); story settings adopts the admin-shell with anchor-nav sections (not tabs, so flows and deep links keep working). Merged 2026-06-05 (#128).
- [x] Command palette (Ctrl+K): owner-scoped fuzzy search over universes/stories/scenes/entities (aliases and keywords included) plus contextual commands (new scene/chapter, write/plan/settings/review, library/account/help), with a Search trigger in the top bars. Merged 2026-06-05 (#129).
- [x] Mention disambiguation: deterministic attribution for shared names (pin > story members > character > place > lore > primary name) with per-story pins picked from the hover tooltip (mention_pins, migration 0034); editor underlines and the worker index share the rules. Merged 2026-06-05 (#130).
- [x] Perf debts ride-along: tooltip reads the decoration set; applySceneOrder and updateMarkerAnchors are single batched UPDATEs. Merged 2026-06-05 (#127).

> Phase 7 complete (2026-06-05), shipped as v2.10.0 (quick details + entity
> history), v2.11.0 (preference layering + rich editing), v2.12.0 (page
> setup), and v2.13.0 (spell-check, library and settings styling, command
> palette, mention disambiguation, perf debts). Next up when work resumes:
> Phase 8 (overviews and visualization).

## Phase 8 - Overviews and visualization

Scope agreed 2026-06-05: the four data-ready items, releasing as v2.14.0
(heatmap + dashboard), v2.15.0 (scene board), v2.16.0 (relationship web).
The timeline waits for the world-calendar design and plotlines/arcs wait
for usage evidence, per the roadmap's own criteria. Started 2026-06-05.

- [x] Universe Insights view: a new view at universe scope (sidebar seg next
      to Plan, palette command) on the admin-shell, hosting the entity
      heatmap (mention counts per entity from the existing index, cold tiles
      and no-entry flags for the forgotten corners) and the progress
      dashboard (word totals, net words per day from scene revisions with
      timezone-correct day buckets, streaks, per-story status bars).
      Everything derived at read time; no new tables. Merged 2026-06-05
      (#132), shipped as v2.14.0.
- [x] Scene cards board: the story Plan's centre shows the scenes as
      cards in status lanes (outline/draft/revised/final) when nothing else
      is open; dragging a card (or its hover arrows, the keyboard path)
      changes scene status through an owner-guarded PATCH, the first UI for
      that column. Cards carry chapter, word count, and open-TODO count.
      Merged 2026-06-05 (#134), shipped as v2.15.0.
- [x] Relationship web view: force-directed graph of entity_relationships
      (d3-force simulation run synchronously to rest, own SVG rendering),
      category filter chips and a focus-on-entity select, hover labels,
      click-through to the plan; joins the Insights view. Merged 2026-06-05
      (#136), shipped as v2.16.0.
- [x] Editor selection menu (author request, 2026-06-05): select a phrase
      and right-click for quick formatting (bold/italic/quote/list) plus
      create-a-character/place/lore-entry named after the selection, in
      place with no navigation; mention underlines reconfigure at once and
      a right-click without a selection keeps the browser's own menu.
      Merged 2026-06-05 (#137), shipped as v2.16.0.

- [x] Public face (author request, 2026-06-05): a landing page at / for
      signed-out visitors (ported from the prototype's landing.html; the
      landing CSS was already in the D1 port) and every auth screen
      (login + TOTP step, signup, forgot/reset password, verify-email,
      confirm-email-change, cancel-deletion) restyled onto the design
      system via a shared AuthShell card; labels and actions unchanged so
      the auth e2e flows held. Shipped as v2.17.0.

- [x] Universe settings restyle + URL slugs (author requests, 2026-06-05):
      /universes/[id] joins the admin-shell (the last bare page), and
      universes + stories get per-account slugs (migration 0035, backfilled)
      so URLs read /universes/ardenfall; generated from the name at
      creation, fixed until edited in settings, ids resolve forever. All
      nav surfaces emit slugs; fixed three stale local copies of ownedStory
      the slug work surfaced. Shipped as v2.18.0 (#141, #142).

- [x] Slug edge fixes from the v2.18.0 self-review (2026-06-06): plan
      create-entity actions redirect back to the slug URL instead of the
      id; uniqueSlug suffixes a uuid-shaped base so the slug stays
      routable; create/rename slug races caught (unique violation returns
      the taken message or retries the suffix instead of a 500); slug
      validation shared between the two settings actions (slugChangeError);
      id-or-slug resolver coverage in the integration suite; palette refs
      renamed and the form status styles promoted to pages.css. The 0035
      backfill's lack of accent folding stays as-is (slugs are valid and
      editable; rewriting shipped rows would break links). Merged
      2026-06-06 (#144), shipped as v2.18.1.

> Phase 8 complete (2026-06-05), shipped as v2.14.0 (Insights: heatmap +
> progress dashboard), v2.15.0 (scene cards board), and v2.16.0
> (relationship web + editor selection menu). The timeline view stays
> parked on the world-calendar design, and plotlines/arcs on usage
> evidence, per the roadmap's own criteria. Next up when work resumes:
> Phase 9 (AI and interop) - or the timeline's calendar design talk,
> whichever the author wants first.

## Phase 9 - The Assistant (LLM)

Full design in `docs/design/assistant.md`. Building foundations
first, surfaces later; no bundled model, bring-your-own OpenAI-compatible
endpoint. Started 2026-06-09. Every step below through entity enrichment
merged as #324-#335 and shipped together as v3.0.0; later items carry their
own PR and version.

Nothing left open in Phase 9 (the last two items, #845 and #846, shipped
2026-11-18).

- [x] Staging review round 6 of staging/review-follow-ups: paused review
      editor and history order (2026-11-19). While a review-centre merge or
      duplicate had typing paused, the pause filter dropped an accepted
      suggestion and the outside-text sync, but the saver still rebased onto
      the stored text; a merge that then failed left the editor on the old
      text with a matching base, and the next keystroke silently undid the
      accept. Both dispatches carry the server's own text, so they are now
      marked landsWhilePaused, and the saver only rebases or adopts once the
      editor shows the text. Accept and Reject stay usable while paused.
      saveSceneBody re-checks deleted_at and a live story under the row
      lock, so a save queued behind a merge that trashed its scene gets the
      404 instead of writing into the trash and showing "saved". Revision
      rows are stamped with clock_timestamp() rather than the transaction
      start, so a split or merge checkpoint that waited on the scene lock
      sorts after the autosave it waited for, and a later autosave no longer
      coalesces over the pre-split text. Merge widens the markers of a blank
      first scene against the merged body instead of leaving them empty.
      After a duplicate the review centre picks the new scene once the
      refresh has loaded it, so the editor mounts once rather than briefly
      showing another scene. The Write page's SceneEditor has no such
      server-text path while paused (its Load newer is already refused).

- [x] Staging review round 5 of staging/review-follow-ups: split and
      merge history, CRLF anchors (2026-11-19). Split and merge recorded
      their new text as an autosave, which rolls into the latest autosave
      when it is under two minutes old, so typing and then splitting
      replaced the full pre-split text in History with the head alone. They
      now record checkpoints with a label ("Split into two scenes", "Split
      from the scene before", "Merged N scenes"), which always insert. The
      remaining paths that read a body stored with \r\n in stored offsets
      now go through toLf like split and merge: remapMarkerAnchors (the
      review save, restore, accepted suggestions, draft saves) diffs the
      newline texts, the prose sweep replaces in and stores the newline
      text, the TODO list slices quotes from it, and locateSplitInStory
      searches it and returns its fingerprint. Merge now clamps the
      target's markers to its trimmed text and widens any marker left empty
      by the trim to one character, as split does; split marks its
      chapter's summary out of date, as duplicate does. The lockStoryScenes
      comment no longer claims every scene insert takes that lock (#1160).
      The Assistant's split proposal still validates its passage against
      the stored text; the confirm normalises both, so only proposing a
      passage across a \r\n line break is refused.

- [x] Staging review round 5 of staging/review-follow-ups: review centre
      merge and duplicate save first (2026-11-19). The review centre sent
      a merge or duplicate straight away, so an edit still waiting to save
      (a debounce, or a retry after a dropped connection) was left out: the
      merge trashed the scene it read, and the retried save then got a 404,
      losing the words. It now follows the Write page: pause typing, land
      the review editor's pending save, refuse with the same message if it
      fails, then remount the editor on the stored text. The flush loop and
      the message moved to scene-actions.ts so both pages share them;
      ReviewEditor gained flushSave, isDirty and a paused prop to match
      SceneEditor.

- [x] Staging review round 4 of staging/review-follow-ups: merge markers
      on CRLF scenes (2026-11-19). mergeScenes worked out where each
      merged-in marker lands from the raw bodies, so a target stored with
      \r\n shifted every merged-in marker by one character per line break,
      and \r\n in a merged-in scene's leading blank space threw off the
      trim. It now runs every body through toLf first and stores the merged
      body with plain newlines, the same rule splitScene follows. On split,
      a marker covering only the seam's blank space moved to the new scene
      as an empty range, which createMarker refuses and the editor cannot
      show; it now takes the first character of the new scene.

- [x] Staging review round 3 of staging/review-follow-ups: CRLF splits
      and split locking (2026-11-19). The Codex archive import kept \r\n
      line breaks (and so missed front matter, whose first line read
      `---\r`); it now reads every text file through toLf
      (`src/lib/line-endings.ts`, shared with the document importer). A
      body already stored with \r\n could never be split from the editor:
      CodeMirror reads it with plain newlines, so the fingerprint never
      matched. splitScene now also accepts the fingerprint of the newline
      text and cuts that text, storing both halves with plain newlines;
      an offset placed in the stored text (the Assistant's locate) maps
      across with lfOffset. Marker anchors on such a body already count in
      the editor's newline text, since only the editor creates them, so
      they need no mapping. Split and duplicate now lock every scene row of
      the story, lowest id first like mergeScenes, then re-read the scene
      with inLiveStory: two splits in one story could hand out the same
      global_position (an UPDATE's snapshot misses a row the other split
      inserted), and locking in heap order could deadlock a merge. Rows of
      trashed scenes are locked too, since the shift moves them as well. A
      marker starting in the seam's blank space and running past the cut
      ended up inverted in the first half; one starting at or after the end
      of the trimmed first half now moves to the new scene with its text.

- [x] Staging review round 3, spend wording and help links
      (staging/review-follow-ups, 2026-11-19). Notices and the review modal
      said a run with estimated counts spent "up to" an amount, but only a
      failed attempt whose thinking was hidden is metered at its output cap;
      others count the characters that arrived, and a finished stream with
      no usage report is estimated the same way. spentPhrase now says
      "about $X (estimated)", matching the account page. The account help
      no longer says a failed request is counted at the most it could have
      cost, and names the details pass rather than `/enrich`. The capped
      review modal links to the account help.

- [x] Staging review round 2 of staging/review-follow-ups: split,
      duplicate and chapter marks (2026-11-19). Writer trust: splitScene
      read the body outside its transaction and wrote the head over the
      row with no lock, so an autosave landing in between was dropped from
      the live scene. It now locks the scene first and cuts the text read
      under the lock, refusing with a conflict when that text no longer
      matches the fingerprint of the text the offset was placed in (the
      editor sends it; the Assistant's passage path uses the text the locate
      read). duplicateScene locks its source the same way. Duplicating a
      scene into a chapter, and adding a draft scene back into one, now mark
      the chapter summary stale. trashScene marks the chapter the trash
      update returns rather than one read before the transaction. The scenes
      a split or duplicate shifts keep touched_at as well as updated_at
      (keepTimestamps, shared with deleteChapter).

- [x] Staging review round 2, Assistant help text, paused streams and stop
      lookup (staging/review-follow-ups, 2026-11-19). The account help said a
      capped run "never goes over"; the cap is checked between steps and web
      search fees are not counted, so the text now says the last step can take
      it a little over, and names /enrich and character arcs as capped too.
      The in-app hint is one line with a link to the help. A paused plain
      chat stream had become an error on this branch, discarding a reply the
      writer paid for; it now ends as done and keeps the text (resuming needs
      the raw blocks the stream does not carry). jobRunSignal returns a
      release, called through withJobRunSignal once the work returns, so the
      abort pg-boss sends on normal completion no longer triggers a job lookup.
      stopAssistantJob rejects a non-uuid id up front and compares id as a
      uuid, so the lookup can use the primary key.

- [x] Staging review round 1, jobs and billing (staging/review-follow-ups,
      2026-11-19). A refused arc settles as failed with a "declined" notice
      instead of being retried (and billed) by pg-boss; the review, summary,
      continuity and enrich jobs already counted a refusal as a failed item
      and did not throw. pg-boss aborts job.signal the same way for a Stop
      (a cancel the heartbeat notices), an expiry and a shutdown, so the
      worker now runs the Assistant's requests under a derived signal
      (jobRunSignal) that checks the job's state when it aborts and passes
      only a cancel on as a WriterStopError reason; the interactive routes
      wrap request.signal the same way. The Claude adapter skips the
      output-cap bound only for that reason, so an expired or shut-down
      attempt still counts at the cap before its retry carries the spend. A
      plain chat stream that is cut off now emits an estimated count
      (thinking deltas included) before rethrowing, so a stopped chat is
      logged as estimated rather than unreported. Because a stopped request
      can be under-counted, the account page reads "about" with the
      estimated-request count rather than "up to", and the help says so. The
      agent loop's pause counter resets with each round, as the paused text
      does. A job that finishes while Stop is in flight is no longer shown
      as stopped: the card waits for the stop's answer and shows stopped
      only when it was taken and the job did not end done.

- [x] Staging review round 1 of staging/review-follow-ups: scenes and
      summaries (2026-11-19). Writer trust: mergeScenes read the bodies
      outside its transaction, so an autosave landing before the write was
      replaced (only History kept it; this predates the staging branch). It
      now locks the scenes lowest id first and reads them under the lock.
      Migration 0084 was edited before shipping: touched_at is added
      nullable, its clock_timestamp() default set by a second ALTER, no
      backfill, so the scenes table is not rewritten; readers use
      coalesce(touched_at, updated_at). A scene summary write now marks its
      chapter summary stale in the same transaction (the in-memory
      touchedChapters set is gone), so a pass stopped before the chapter
      pass leaves the chapter due. A reorder bumps touched_at only for the
      scenes movedScenes names plus any that changed chapter, a chapter
      delete bumps none, and a scene moved to another chapter marks both
      chapters' summaries stale. markChapterSummariesStale, moveChapter and
      deleteChapter lock chapters order by id first. A reorder within a
      chapter still leaves its summary as it is.

- [x] Review runs, job spend and job stops (staging/review-follow-ups,
      2026-11-19; #1117, #1105, #1103, #1045, #1046, #1093, #1106, #1108,
      #1113). Each queued Assistant job's spend is kept in a new
      assistant_job_spend table keyed by its pg-boss id (written only when a
      cap is set, swept with the review runs), so a retry starts its meter
      from what earlier attempts spent. SpendMeter takes the seed and a
      serialised persist callback; the gateway and adapters are untouched.
      The arc job now meters too (a retry at the ceiling asks nothing and
      says so) and settles on EndpointReplyError instead of retrying it. A
      cap hit on the last scene with the cross-scene pass still to run marks
      the run capped, so a continuation runs only that pass. Adopting a
      capped run drops failed scenes, and scenes edited since their pass
      (per-scene reviewedAt stamps on the run state; rows saved before have
      none and keep the old behaviour), so both are reviewed again. A
      continuity continuation's note count starts at zero. A load or adopt
      error now fails the attempt (ReviewRunLoadError) and the worker leaves
      it to pg-boss to retry, telling the writer only on the last attempt.
      A coalesced 409 shows an "Already running" card and picks up the
      running job's card instead of a failure; the summaries 409 now says
      edits made after the pass starts need another update. For a hung job,
      a running card has a Stop button (POST /api/assistant/job-stop, which
      cancels the writer's own job and frees its key; the worker aborts at
      its next heartbeat). A shorter expiry or a no-progress check was not
      built; Stop covers the stuck case without guessing a timeout.

- [x] Staging review follow-ups: usage log and Claude adapter (#1116,
      #1127, #1123, #1102, #1104, #1125, #1074, #1083, #1085, #1094,
      2026-11-19). The spend meter keeps its output-cap bound for a failed
      thinking attempt, but the usage log no longer presents it as reported:
      `assistant_usage` gains an additive `estimated` flag (and a
      `web_search_requests` count), the account page marks those rows and the
      30-day total says how many it includes, and a cost or a capped run's
      notice that includes estimates reads "up to" instead of "about". A
      request the writer cancelled (aborted signal or AbortError) skips the
      bound, since no further attempt follows for it to protect. Plain
      streamed turns now write their row in a finally, so a caller that stops
      reading at done, an error or a cancel still logs it; a streamed error
      event carries an estimated count first. The "cap not applied" notice for
      missing counts says "for every request" and "could not be fully
      applied", since per-request metering still caps the rounds that did
      report. Web search fees are counted from server_tool_use but not priced:
      no per-search price is discoverable from the endpoint (Claude models
      have none either, #1031), so the help article says the fee is outside
      the cost and the cap. Adapter: SSE data lines join until the blank
      line; a stream with no or a generic content type is sniffed; broken
      tool input outside a max_tokens stop reaches the dispatcher as raw text
      (a bad-call result) instead of empty arguments; refusal and pause_turn
      get their own finish reasons. A refusal throws ReplyRefusedError (a
      failed scene or reply), a paused buffered turn is resumed up to twice
      by sending its blocks back, and a paused or refused plain stream ends
      as an error. The billing explanation lives in a new "Usage and cost"
      section of the account help article, linked from the Usage heading.

- [x] Review follow-ups: mention index and stale marks (2026-11-19).
      A mention rebuild now reads the scene body under the scene's row lock,
      in the transaction that writes the index, so a save landing between
      the read and the stamp can no longer leave old text stamped current,
      and a trashed scene restored meanwhile is indexed rather than stamped
      empty (#1073, #1128, #1112). The rebuild locks the scene before its
      mention rows, but the story purge deleted mentions before scenes, a
      real deadlock the two-connection test reproduced (the story itself was
      not the problem); the purge, and Delete forever on a scene, now lock
      the scene rows first, lowest id first (#1095). Passages are compared in
      reading order, so swapping two paragraphs that mention a character
      marks the arc, while text added above only shifts positions and does
      not (#1070, #1119). A reorder marks only what the scenes outside the
      longest run that kept its relative order mention, so moving one scene
      to the end marks one scene's characters, not the story's (#1087). A
      story rename marks its scenes' entities for arcs and enrich, a
      character rename marks its arc, and a scene rename now marks enrich
      too: passages are labelled with story and scene titles, and the
      request hash still skips an unchanged request. This reverses the
      earlier call that renames were not worth a paid re-read (#1069,
      #1096). Restoring a universe no longer marks the whole universe: the
      rebuild keeps marking while the universe is in the trash (nothing in
      it is read until the restore), so the restore has nothing left to
      mark; a trashed or muted story still skips marks and is marked on
      restore or unmute (#1107). The enrich request hash leaves out whether a
      summary is still wanted, so a read that staged a summary does not make
      the next unchanged read a paid call; entities hashed with a summary
      known get one re-read the next time they are marked (#1086). An entity
      deleted while an enrich pass runs is passed over instead of failing the
      pass (#1072).

- [x] Summaries and scene-change follow-ups (#1071, #1111, #1114, #1120,
      2026-11-19). A summary is now stamped with the updated_at it was built
      from (the guarded write already proves the row still has it), not a
      clock reading, so currency compares a column with a copy of itself;
      inserts set updated_at on the database clock and saves on the app
      clock, and either could be ahead. The title-only save moved to the app
      clock like every other update. The guarded write also checks the old
      stamp, so trashing, restoring or merging a scene marks its chapter's
      summary stale (stamp moved just behind updated_at, a new value each
      time) and a pass already writing from the old scenes does not save
      over the mark. Moves between chapters still leave the chapter summary
      as it is (scene-order.ts was in another lane; see #1100). The pass now
      stops at the first no-model or turned-off refusal and the notice says
      so, settled as failed like enrich, and a pass whose every write lost
      to an edit says that instead of "found nothing". New
      scenes.touched_at (clock_timestamp(), bumped by every Drizzle update
      through $onUpdate and by the reorder for the rows it moved) drives the
      library's edited time and the scene a story opens on, so a status
      change, move or restore counts as editing the story while updated_at
      stays the prose clock. clock_timestamp() so the scene a split or
      merge acted on reads later than the scenes it shifted in the same
      transaction. Migration 0084 adds it (see staging review round 1 for how it was
      reworked before shipping).

- [x] Staging review round 8 (#1122, 2026-11-18). The output-cap floor
      from round 6 also applied to a finished reply without an output count,
      so a compatible endpoint that omits it booked every thinking request at
      the cap. The floor now applies only to a failed attempt whose thinking
      streamed no text; otherwise the streamed characters are the estimate.
      Mid-stream timeout_error and rate_limit_error are retried as 504 and
      429, as their HTTP statuses were before the buffered path streamed.
      Summary stamps are written from the app clock again, the clock that
      sets updated_at, since the two are compared (#1120; the database's
      now() had made a same-millisecond edit read as summarised, which CI
      caught). The round's low findings went to #1123-#1125.

- [x] Staging review round 7 (#1118, 2026-11-18). Web search results are
      billed as input but only message_delta's running totals report them,
      so a reviewer stream that failed after searching was metered at its
      opening prompt size. Until message_delta arrives, the size of the
      result blocks is now estimated into the input side. An output count
      sent as a string by a compatible endpoint is read too. The round's low
      findings went to #1116, #1117, #1119 and #1120.

- [x] Staging review round 6 (#1110, 2026-11-18). The round-5 estimate
      counted streamed thinking, but current Claude models stream thinking
      with its text omitted and bill it in full, so a stream that failed
      mid-thought still metered about 1 output token. Once a thinking block
      opens, a failed stream is now metered at the request's output cap, the
      most it can cost; over-counting only stops a capped run early. A
      finished stream whose message_delta carried no output count uses the
      same estimate. The round's low findings went to #1111-#1114.

- [x] Staging review round 5 (#1098-#1101, 2026-11-18). Writer trust
      first. A Claude stream that failed partway was metered at
      message_start's output count (about 1), since the real API sends
      message_delta only at the end; the round-4 fixture had sent one before
      the error. Until a message_delta reports the count, the output is now
      estimated from the text, thinking and tool input streamed so far, with
      the same four-characters-per-token estimate the context budgets use
      (moved to `context/budgets.ts` so the adapter does not pull in the
      database modules) (#1098). A resumed review carried the earlier run's
      run-level messages (the summary cap, the unpriced cap) into its notice,
      and a same-job retry listed the unpriced cap twice; only scene failures
      carry over now, and each attempt raises its own run-level messages
      (#1099). Non-prose scene updates (the position shift of a split or
      duplicate, a status change, trash, merge's trash, restore, a chapter
      delete) no longer bump `updated_at` through `$onUpdate`, which had made
      the scenes' Assistant summaries look stale and re-billed them
      (`keepUpdatedAt` in `scene-access.ts`). Every consumer was checked: save
      conflicts use body hashes, the sweep's watermark only needs prose
      changes, and the story page's "last edited scene" is better for it. The
      one path that relied on the bump was restore: the trash deletes the
      mention rows, and the bump was what let the reconcile sweep rebuild
      them if the queued rebuild was lost. Restore now clears
      `mentions_indexed_at` instead (#1100). The mute path clears the arcs it
      locked by id rather than re-running the filter (#1101). The
      `DraftScene` comment now says what happens to summaries copied from
      drafts saved before the stamp was recorded (they stay the writer's
      own). Filed and left open: #1102-#1108; #1031 and #1080 gained notes.
- [x] Staging review round 4 (#1075, #1089-#1092, 2026-11-18). Writer
      trust first. A stream that failed partway (overload, server fault, a
      close before the stop reason) was billed but its tokens were dropped
      (#1075). The Claude adapter now fills usage in place as frames arrive
      and attaches what had been billed to the error it throws; the gateway
      logs a usage row for it and meters it before it retries or gives up,
      and the run's total includes it. Metering moved into the gateway: the
      meter rides on the request and `recordUsage` feeds it for every
      request, so the agent loop's earlier rounds are metered even when a
      later round throws. One behaviour change: a round the endpoint
      reported no counts for now marks the cap as not applied even when other
      rounds reported, where the old per-run sum hid it. A 0 input count on
      message_delta (some compatible endpoints) no longer overwrites the real
      one from message_start. Copies (duplicate scene, draft add-back, new
      story from a draft) stamp `summary_generated_at` with the copy's own
      `updated_at` when the source summary was current for its text, so the
      next pass does not pay to summarise the same text again; a stale one
      keeps its old stamp and is refreshed (#1089). Drafts now record
      `summaryCurrent` per scene and chapter; older drafts count as stale.
      Comparing the summarised text with the body was weighed and dropped:
      the timestamp test is the one the summary job itself uses
      (`summaryIsCurrent`, now shared). Draft chapters carry the stamp too,
      so a copied chapter summary stays the Assistant's (#1090). Muting a
      story locks the arc-bearing characters `order by id for update` before
      clearing them, the order `markStale` takes (#1091); no test, since a
      deadlock test would be timing-dependent. An enrich pass that stopped
      for no model, the Assistant off, failures in a row, or read nothing is
      settled as failed, and the enrich done label is now "Finished
      suggesting details for the entries in X" (#1092). Filed and left open:
      #1093-#1096; #1076 gained a note on checking running jobs before a send.
- [x] Staging review round 3 (#1078-#1082, 2026-11-18). Writer trust
      first. The #1064 rule (adopt only a capped newest row) lost progress
      when a continuation of a capped run threw or was cancelled: its own
      uncapped row is saved as soon as it starts and became the newest
      (#1078). A run that starts from a capped run's progress now records
      `carriedForward` on its state, and the newest row is adopted when it is
      capped, or carried forward and never finished (still part-way, or
      aborted); a newer run that finished cleanly still blocks adoption, and
      the legacy key follows the same rule. Marking the capped row as
      consumed was weighed and dropped: the continuation's row already holds
      the capped run's scenes plus its own. Migration 0083 (custom SQL)
      backfills the stale marks that the move from watermark staleness to
      marks dropped at upgrade (#1079), mirroring the old `arcIsStale` and
      `entitiesToEnrich` queries from `main` (live, unmuted story; the arc at
      millisecond precision as the old JavaScript compare was; enrich also
      skipping a trashed universe); 0082 was left as it was. Duplicate scene,
      draft add-back and new story from a draft now copy
      `summary_generated_at` with the summary, so a copied Assistant summary
      stays refreshable (#1080); drafts record it in their content from now
      on, and older drafts, which never stored it, still copy the summary as
      the writer's own. There is no writer edit path for scene summaries, so
      nothing else changes. `markStale` locks every target `order by id for
      update` (characters, places, lore) before it updates, so a mark by
      scene and a mark by entity cannot deadlock (#1081); the test holds the
      lowest id and checks the mark has not taken a higher one. The arc
      card's done label is now "Finished with the arc for X", true for every
      outcome (the notification says which); the enrich result counts
      entities passed over as unchanged, and the notice only says it could
      not read the entries when none were read or passed over (#1082). Filed
      and left open: #1083-#1087; the suggested fix for #1073 is on the issue.
- [x] Staging review round 2 (#1064-#1068, 2026-11-18). Writer trust
      first. `adoptCappedRun` took the newest capped row for a scope, so a
      capped run that a later run had finished was carried into a fresh
      review weeks later, which then skipped (and reported reviewed) scenes
      the writer had rewritten. It now looks only at the newest row for the
      scope and adopts it only if that row was capped (#1064). Clearing or
      flagging the adopted row was weighed and dropped: the newest-row rule
      covers it with no extra write. Copyedit keys gained their categories in
      #1062, which orphaned runs capped before the upgrade (#1065). The old
      rows do not record their categories, and adopting one for any
      categories would report scenes as checked for categories nobody
      checked, so the fallback reads the categories from the old job on the
      legacy queue (pg-boss keeps a completed job for seven days by default)
      and adopts only the newest legacy row, only if capped, only on a match.
      A forgotten job starts the run over. Remove it with the legacy queues
      (#1041). Reverses part of #1050: a stream `overloaded_error` or
      `api_error` is now thrown as `Endpoint returned 529` or `500`, so the
      gateway retries it exactly as it does that status (#1066). The earlier
      reasoning held that a job's retry would try again, but the review and
      summaries handlers catch everything, so nothing did, while a buffered
      529 had always been retried. Other stream errors and a 2xx that is not
      a reply stay final. An arc check whose compare-and-set loses to a mark
      now returns `changed` with its own notice instead of `unchanged` (the
      "up to date" notice) (#1067). `untrash` now marks what the row mentions
      in the same transaction as the revive, one transaction per slug attempt
      so a unique violation does not abort the retry; the three callers no
      longer mark separately (#1068). Filed and left open: #1069-#1076.
- [x] Review follow-ups on the enrich and arc marks (#1047, #1055-#1061,
      2026-11-18). Writer trust first. `rebuildSceneMentions` marked entities
      before stamping the scene, while saves (a title change), reorders, trash,
      merge and the summary job lock the scene row and then mark entities, so a
      rebuild and a save could deadlock and the killed autosave (or the
      un-retried keepalive save on tab close) lost the edit. The rebuild now
      stamps the scene first (`where deleted_at is null`, so a scene trashed
      since it was read is left as the trash left it), then the story, then
      entities: the order is scene, story, entity everywhere. A test holds the
      scene row in one connection, starts a rebuild, then marks the entity, as
      a save does. The summary job overwrote `summary_md` unconditionally and
      wrote back the `updated_at` it read before the model call, so a summary
      typed while the model ran was lost and an edit in that window had its
      `updated_at` rolled back (so the next run did not refresh it). The write
      is now raw SQL (no `$onUpdate`, and `updated_at` is never set) guarded
      by `updated_at` (as text, to the microsecond) and `summary_md` as read;
      a miss skips the scene for the next run. Chapters got the same guard.
      Cost: marks fire on any passage change, but enrich sends at most 16
      passages and arcs the first passage per scene without a summary, so
      many marks led to an identical request. Two fixes were weighed: making
      the mark consider only the passages that are sent, which would repeat
      the selection (per-story spread, even sampling, summaries) in the save
      path and still drift from it; and storing a hash of the exact request
      with the watermark. The hash was chosen: one comparison, exact by
      construction, and the marks stay simple. Additive migration
      `assistant_enriched_input` (characters, places, lore) and
      `arc_summary_input` (characters). The background pass skips the model
      and just clears the mark on a match (inline enrich always calls); an arc
      refresh does the same only when the arc is marked, returning
      `unchanged` with its own notice, so the writer can still ask for another
      take on a current arc. Not fixed: the "may be out of date" line still
      shows for such a mark until the writer refreshes. Reorders now compare
      rank among live scenes, not the stored `global_position`, so closing a
      trash gap marks nothing. `NoModelError` (a subclass of
      `AssistantDisabledError`, so callers that end on a refusal still do)
      gives the arc and enrich notices their own wording; the arc notices no
      longer name the button, which reads Write arc or Refresh arc. A generic
      arc failure now waits for the last attempt before notifying (#1047),
      like the muted-story case.
- [x] Staging review fixes for the streamed Claude replies and the
      exclusive queues (#1049-#1054, 2026-11-18). The buffered path now
      accepts a stream that ends after `message_delta` without
      `message_stop`, as `chatStream` already did. A mid-stream `error`
      event and a 2xx that is neither an event stream nor JSON throw
      `EndpointReplyError`, which `isTransientFailure` treats as final. The
      mid-stream case was considered for a longer backoff limited to
      `overloaded_error` and `api_error`, but overload outlasts any wait a
      request can sensibly hold, and the failed attempt already generated
      tokens; the review job's own retry or the writer tries again. Its
      partial usage is not recorded, like every other failed request. A
      stream cut off with no stop reason is still retried, as a transport
      drop. JSON with no content type is read as JSON (sniffed by a leading
      `{`). Review scope keys now carry the categories (see #986 below).
      Tests added for the streamed web search and citation blocks,
      `redacted_thinking`, cache usage merged across `message_start` and
      `message_delta`, and a job in pg-boss's `retry` state still holding
      its key on the exclusive queue.
- [x] Enrich and arc re-reads follow the passages, not `scenes.updated_at`;
      a rejected summary is never suggested again (#977, #992, 2026-11-18).
      The staleness checks compared `max(scenes.updated_at)` over mentioning
      scenes with the watermark, so a status change, reorder, or lifecycle
      update re-read every entity those scenes mention, while an accepted
      alias that linked older scenes went unread. `mentions_indexed_at` was
      considered and rejected: the reconcile sweep reindexes a scene whose
      `updated_at` moved (so a status change still moves it) and a rename
      reindexes the whole universe. Instead `rebuildSceneMentions` compares
      each entity's passages (the snippets enrich and arcs read) before and
      after, and marks only the entities whose passages changed, with the
      existing fifty-years-back mark (`markEntitiesStale`), only for scenes
      the Assistant reads (a live, unmuted story; restore and unmute already
      mark). The checks are
      now just "never read or marked", so there is no query against scenes
      and no migration. Edits outside a mention's snippet window no longer
      trigger a re-read, which is the intended precision. The summary job
      marks arcs for a scene whose summary it rewrites, since arcs read
      scene summaries, and a scene rename or a reorder that moves a scene
      marks arcs only. Scene titles do reach enrich (each passage is labelled
      `[story / scene title]` by `snippetLine`), and reading order picks which
      passages are sent when there are more than 16; neither tells the model
      anything new about the entity, so a rename or reorder is not worth a
      paid re-read, and the next passage change sends the new labels. Review follow-ups: restoring a universe (or reviving a trashed
      standalone one) now marks like a story restore; the rebuild reads
      whether the Assistant reaches the scene inside its transaction with a
      share lock on the story and universe rows, so an unmute or restore in
      flight cannot slip between the read and the mark; and the enrich and
      arc compare-and-set compare the watermark to the microsecond (carried
      as text), since a JS Date drops microseconds and marks are now
      frequent. Upgrade note: an entity or arc that was already
      behind by the old rule at deploy is not re-read until its passages
      change again. For #992, Mads chose "never again once rejected";
      `summaryClosed` in `entity-suggestions.ts` holds the rule, and
      `enrichEntity` uses it to stop asking the model for a summary.
- [x] De-duplicate Assistant review and summary jobs (#986, 2026-11-18).
      Both queues ran under pg-boss's default policy, where a `singletonKey`
      alone adds no unique index, so a repeat request queued (and paid for) a
      second run and the 409 branch never fired. A policy cannot change once a
      queue exists, so the jobs moved to new queues created `exclusive`
      (`assistant-review-v2`, `assistant-summaries-v2`); exclusive is "one
      queued, retrying or running job per key", where `singleton` would still
      allow many queued and `stately` one queued plus one running. The old
      queues keep a worker for one release so jobs queued before the upgrade
      drain, and the status and running-jobs lookups read both names; removal
      is #1041 (search `LEGACY_ASSISTANT_`). Handlers pass the job's own queue
      name to the retry-notice check so a drained job is looked up where it
      lives. The summaries send dropped its 30-second `singletonSeconds`
      window (the only thing deduping it before, and only within a slot) and
      now returns 'coalesced' like the others, so the endpoint answers 409
      instead of a 503. The app-side check-before-send alternative was
      rejected as racy. A copyedit's key includes its categories in
      canonical order (`full:<story>[:<chapter>]:<cats>`, `general` for the
      sparing pass), so a review for other categories is its own job rather
      than a 409, and a capped run is only adopted by a run checking the same
      categories (#1052). Release note (#1053, also on #1041): rolling back
      to a version before this strands jobs queued on the v2 queues, which
      the older worker does not read; and while a deploy has the new web up
      before the new worker, jobs sent to the v2 queues wait for the worker
      restart.
- [x] Enrich and arc failure notices (#988, #991, 2026-11-18). The enrich
      pass now stops after three failed reads in a row (`MAX_FAILURES_IN_A_ROW`)
      when entities remain, and on `AssistantDisabledError` at once, each with
      its own notice. A cut-off reply does not count toward the run and resets
      it, since the endpoint answered. A pass that read some entries counts
      the failed ones in its notice. The arc job settles as failed without a
      retry when the Assistant is off, like a cut-off; a story muted mid-write
      raises `ArcStoryMutedError`, still retried, with its own wording.
- [x] Claude's buffered replies stream under the hood (#967, 2026-11-18).
      The Anthropic adapter's `respond` (every agent loop round, so every
      Assistant review round) sent `stream: false`, so a long thinking reply
      wrote nothing until it was done and could outlast the 10 minute egress
      idle timeout. It now sends `stream: true` and `assembleMessage` rebuilds
      the message a buffered call returns (blocks by index, thinking with its
      signature, tool input from `input_json_delta`, the stop reason, usage
      from `message_start` merged with `message_delta`), then reuses the
      existing parsers, so the result, cut-off retry and spend accounting are
      unchanged. The SSE line splitting moved into `sseFrames`, shared with
      `chatStream`. An error event mid-stream throws `EndpointReplyError`,
      which the gateway does not retry (#1050); a stream that ends with no
      stop reason throws, and one that ends after `message_delta` without
      `message_stop` is returned whole (#1049). A 2xx body that is JSON, with
      or without a JSON content type, is still read as one, for an
      Anthropic-compatible proxy that ignores `stream`; any other non-stream
      body is an `EndpointReplyError` too (#1051). Not changed: the
      OpenAI-compatible adapter's `respond` buffers the same way, but its
      streams differ by server (tool-call deltas, usage frames), so it waits
      for a sign that local reasoning models actually hit the timeout.
- [x] Markdown in Assistant replies (#983, 2026-11-18). Models, Claude in
      particular, answer in Markdown, which the chat showed raw apart from a
      `**bold**` regex. Chosen approach, by surface: text that is only read
      (chat bubble, Assistant review notes and replies, character arcs) goes
      through `renderReplyMarkdown`, a second markdown-it instance with raw
      HTML off, images rendered as their alt text (a remote image would let a
      prompt injection make the browser fetch a URL carrying story text; the
      CSP has no `img-src`), and only http(s) and mailto links, opened in a
      new tab without a referrer. Text that becomes the writer's own gets
      prompt guidance instead (`prompts/format.ts`): coauthor, continuation
      and `suggest_edit` replacements ask for manuscript prose with italics
      only; summaries and enrich values ask for plain text. People's review
      comments still show as typed. A stripping backstop for short fields
      was left out until guidance proves not to be enough. Insert at cursor
      still copies the raw reply, since scene bodies are Markdown.
- [x] Staging review fixes for Phase 9 (2026-11-18). A fresh review of the
      whole staging diff found three things. The enrich queue is now created
      with pg-boss's `exclusive` policy: under the default policy a
      `singletonKey` does not stop a second job, so repeat `/enrich` or "Write
      arc" clicks each ran (and paid). A policy cannot change once a queue
      exists, which is why the older review and summaries queues are a
      separate issue. An arc is only stored if no story it read was muted
      while the model was writing (the job fails and its retry reads without
      that story), and muting plus clearing arcs is one transaction. A pending
      summary suggestion can no longer replace a summary the writer wrote
      after it was staged: the server refuses it, and the editor hides it
      while the summary field has text.

- [x] Muted stories stay out of universe-wide work (2026-11-18, #975). Mads
      decided a story mute should keep that book's prose from the model
      everywhere, not only hide the surfaces on it. One condition,
      `storyAssistantOn()` (`universe-scope.ts`: `llm_config` does not contain
      `enabled: false`), is added to every universe-wide read that feeds a
      model: `universeSkeleton` (the universe outline in context and
      `list_scenes`), the tools' `loadScene` (`get_scene` and the write tools),
      `search_text` (a new `assistant` option on `searchAll`), `find_appearances`
      and enrichment (a new `assistant` option on `entityAppearances`; the Plan
      page's "Appears in" list still shows every story), the enrichment
      candidate query, character arcs and their staleness, and the universe
      continuity pass. Muting a story also drops the stored arcs of the
      characters it mentions (`saveStoryLlmOverride`), since an arc written
      before the mute may retell it; an arc rewrite that finds no scenes left
      clears the old arc too.

- [x] Character arc summaries (2026-11-18, #846). Migration 0079 adds
      `characters.arc_summary_md` and `arc_summary_at` (additive; characters
      only, YAGNI for places and lore). `llm/arc-summary.ts`:
      `summariseCharacterArc` reads the live scenes in the character's universe
      that mention them, one per scene in reading order (story series position,
      then scene position), each as its `summary_md` or else the passage around
      the first mention, evenly sampled to 60 so a long arc keeps its opening and
      latest scene, and asks for at most five sentences (role `utility`, no
      tools). It writes the columns directly, stamping the database time the read
      started and keeping `updated_at`: generated metadata in its own column, the
      way scene summaries are, never the writer's summary. An empty reply throws
      and leaves the earlier arc. Stale (`arcIsStale`) when a mentioning scene's
      `updated_at` is after `arc_summary_at`; shown, never regenerated on view.
      The job shares the `assistant-enrich` queue (data carries `characterId`;
      singleton key `arc:<id>`; job kind `arc` in the activity center,
      job-status, and running-jobs) and notifies with the `assistant_enrich`
      kind, linking to the character. `POST /api/assistant/arc-job`; the
      "Arc across the stories" section in `EntityEditor` (characters, both Plan
      pages) waits on the job and refreshes the page data. Context assembly adds
      the arc to the character block ("Across the stories: ..."). Not in the
      export: it is regenerable Assistant output, not the writer's words, and
      nothing on the import side would read it back.

- [x] Background universe enrichment (2026-11-18, #845 part 2). The
      `assistant-enrich` queue (`ASSISTANT_ENRICH_QUEUE`), `queueAssistantEnrich`
      (singleton per universe, the shared Assistant send options), and the
      worker's `assistantEnrich` handler, which re-checks the owner and calls
      `enrichUniverse` (`llm/enrich.ts`). The pass picks the universe's
      characters, places, and lore that are mentioned in a live scene and either
      were never enriched or have a mentioning scene with `updated_at` after
      their new `assistant_enriched_at` (migration 0078, additive, one column per
      entity table). Each entity runs the same `enrichEntity` as the inline
      button at universe scope, metered against the account spend cap, and is
      marked with the database time its read started (preserving `updated_at`), so an edit
      during the pass is caught next time and a failed read is retried. Started
      by `/enrich` (scope both; a story focus runs over its universe) through
      `POST /api/assistant/enrich-job`; tracked as job kind `enrich` in the
      activity center, job-status, and running-jobs, and announced with a new
      `assistant_enrich` notification kind linking to the universe Plan.
      `decideEntitySuggestion` no longer queues the mention reindex itself (it
      returns the universe for the route to queue), so `entity-suggestions.ts`
      stays loadable by the worker, which cannot load `jobs.ts`.

- [x] Universe-scope entity enrichment (2026-11-18, #845 part 1). The
      enrich endpoint takes a `universeId` as well as a `storyId`, and the
      universe Plan entity editor now shows "Suggest details" and the pending
      suggestions (before, only the story Plan did). At universe scope the
      appearances are spread across stories (`spreadAppearances`: round-robin
      per story, returned in reading order) so the first story does not fill
      all 16 slots, and each passage is labelled with its story. The universe
      scope runs on the account settings (no story mute or model override to
      apply). `enrichEntity` reads the entity through `resolveOwnedEntity`
      rather than `getEntityCard`, which also loaded relationships it never
      used. Staging now drops what the writer rejected: an alias rejected in
      any case, and a detail rejected with the same label and value (a new
      value for that label can still come back). Summaries keep the old rule
      (only when none is set or pending).

Lookups per reply (2026-11-18, #990, PR #993): a universe chat question about
chapter lengths answered from part of a chapter because the per-reply tool-call
limit was a fixed 8 with no setting and no notice. The limit became an Account
field (default 20). It moved to a new stored key, `toolCallLimit`, written only
when the writer changes the box: the old `toolCallBudget` key had been written
on every save, so it only held the old default and could not tell a choice
from a default; a data migration was avoided because staging carries its own
migrations. Cut-short replies now carry a `stopped` frame and meta note. Review
found that hitting the limit exactly flagged every such reply as cut short, so
the loop now concludes only once the model asks for a call past the limit (at
the cost of one extra round in that case). Considered and left: a batched
`get_scene`, and dropping the minimal profile's halving (documented instead).

- [x] Step 1 - gateway plumbing (server-only, no surfaces). The
      `$lib/server/llm/` module: `config.ts` (account/story `llm_config`
      read/merge/decrypt + the pure `assistantGate` and save helpers, reusing
      `crypto.ts` and the `storyPreferences` null-clear pattern), `egress.ts`
      (the SSRF guard - pure `classifyAddress`, the block-private / allowlist /
      open policy in `app_settings`, and a connect-time-`lookup` pinned request
      that closes the DNS-rebinding window), `providers/` (the adapter seam +
      the OpenAI-compatible adapter: streaming SSE, buffered complete,
      test-connection probe), and `gateway.ts` (the one entry: config ->
      egress -> provider -> stream/complete, with context-assembly and the
      tool loop left as marked seams). No migration (the jsonb columns and
      `app_settings` already exist). Unit + integration tests across config
      merge/decrypt, the egress IP table and policy, the SSE parse, and the
      gateway gate + real egress denial. Lint, check, unit (305), the new
      integration specs, and build pass locally. Deferred to their own steps:
      the SSE `/api/assistant/*` endpoints, all UI (account/story/admin),
      context assembly, tools, the worker queues, the Assistant-reviewer
      attribution, and chat persistence.
- [x] Step 3 (pulled ahead of the chat surface - it is pure backend) -
      context assembly. `$lib/server/llm/context/`: `sources.ts` gathers the
      in-scope world (story/universe frame, the current scene + neighbouring
      scene summaries, the chapter/scene skeleton, members-or-mentioned
      entities with quick details/aliases/relationships/per-story notes via the
      existing `storyEntityLists` and `listEntityRelationships`, lore by the
      reserved `activation_mode` with keyword matching, and freeform
      story/universe notes); `assemble.ts` tiers and fits them to a token
      budget and renders a system message, returning the source refs for a
      later grounding step. The gathering is settled design; the budget and
      tier-drop order are kept deliberately simple and marked provisional, per
      the design's "needs a corpus" TODO. Owner-scoped through the story. Unit
      tests (the pure `loreMatches`, `estimateTokens`, `selectWithinBudget`) +
      integration (frame, scene-local, entity + per-story note, lore
      always/keyword/manual activation, notes, owner-scoping, budget drop).
      Not yet wired to a surface; the chat endpoint and co-author/review will
      call `assembleContext` + `buildSystemMessage`.
- [x] Assistant name + persona (author request - a bit of personality). A
      cosmetic `assistantName` and a fixed-set `persona` tone preset (balanced
      default, concise, professional, casual, encouraging) on the account
      `llm_config`, in a pure `prompts/persona.ts` (the spec's `prompts/` dir).
      Deliberately not a free-form system prompt - tone presets keep the
      Assistant a writing aid and do not reopen the role-play escape hatch the
      design closes. The gateway prepends a persona system message (name + tone,
      "stay in the helper role") to every turn, so the personality is consistent
      across surfaces; any surface-supplied context message follows it. Rides in
      the existing jsonb, no migration. Unit tests (presets, validators,
      `buildPersonaPrompt`) + integration (save/resolve/view round-trip,
      normalisation fallback, the gateway prepend). Frontend (a name field + a
      tone dropdown in the account Assistant section) deferred with the rest of
      the UI.
- [x] Tools and data retrieval (author request - "get it all ready for the
      front-end"). The agent layer: - Provider tool-calling: `providers/types.ts` gains tool specs, tool
      calls, and a `respond()` turn (replacing `complete`); `openai.ts`
      serialises a `tools` array + tool/assistant-tool-call/tool-result
      messages and parses `tool_calls`. - `tools/registry.ts` + `tools/dispatch.ts`: read tools (`get_scene`,
      `get_entity`, `find_appearances`, `search_text`) wrapping existing
      owner-scoped queries (`getEntityCard`, `entityAppearances`,
      `searchAll`), and write tools (`suggest_edit`, `leave_comment`) that
      _stage_ a review suggestion/comment and never touch authored content
      (the "writes are suggestions" invariant). Every handler is scoped to
      the context's story + user. - Gateway agent loop: `complete`/`stream` run a `respond` loop that
      dispatches tool calls, feeds results back, and repeats until the model
      answers or the account `toolCallBudget` is spent (then tools are
      withdrawn to force an answer). Tools are offered only with a story the
      user owns and an endpoint that can call them (`enableTools`). - Write-as-suggestion attribution: the Assistant is a third review author
      via an additive `assistant` boolean on `review_comments` /
      `review_suggestions` (migration 0052), not a synthetic reviewer row
      (which would need a fake invitation). The display name resolves live
      from the owner's assistant name, so a rename relabels past suggestions
      on the fly; `isAssistant` is exposed on the views for badging. The
      owner accepts/rejects an Assistant suggestion through the unchanged
      decide path. - Unit tests (SSE/tool-call parse, message serialisation) + integration
      (read-tool loop feeds results back; write tool stages a pending
      Assistant suggestion and changes nothing, shown under the assistant
      name and acceptable by the owner; the budget caps the loop; no tools
      without a story). Lint, check, unit (327), the LLM + review
      integration specs, and build pass. Deferred: structural write tools
      (create scene/entity preview-and-confirm), the worker review/enrich/
      summary jobs, and all UI.
- [x] Endpoint setup helpers (author request - non-tech-savvy setup). In
      `llm/models.ts`, both through the egress guard: model discovery
      (`discoverModels` / `listEndpointModels` over `GET /v1/models`, so the
      writer picks from a dropdown instead of typing a model name) and a test
      connection (`testAccountConnection` / `testEndpointConnection` sends a
      tiny prompt and returns the model's reply, the SMTP "send a test"
      analogue). Both work on the saved config or submitted values, and before
      the master toggle is on (mid-setup). `listModels` added to the provider
      interface + OpenAI adapter (de-duplicated, sorted ids). Note on tools:
      the model "discovers" Codex's tools inline per request (OpenAI
      function-calling), no MCP - tools run in-process and the endpoint only
      needs to pass the `tools` field through to a tool-capable model. Unit
      tests (listModels parse/path/auth) + integration (discovery and test
      happy paths via injected provider, missing endpoint/model, real egress
      denial). UI deferred.
- [x] Tool-capability detection (finishes the tools work). The probe now sends
      a one-shot forced-optional tool request and reports `supportsTools` from
      whether a tool call comes back (best-effort: any error or a plain answer
      reads as no tools), alongside `supportsStreaming`. `probeAccountEndpoint`
      / `probeEndpoint` in `llm/models.ts` expose it so the setup screen can
      show a "tools: supported / not" line next to the discovered models; the
      flags are meant to be saved onto the config, and the gateway already
      withholds tools when `supportsTools` is false. Unit tests (tool call
      detected / rejected) + integration (capabilities reported, egress
      denial). UI deferred.
- [x] Account Assistant settings UI (first surface; design handed over by the
      author as a standalone HTML mock). The Assistant section at
      `/account/assistant` on the account sidebar shell: a kill switch (the
      `enabled` master, read inverted - engaged means off - which dims the config
      while off), a privacy explainer card, Identity (name + tone preset from
      `PERSONAS`), Endpoint (base URL + API key, blank keeps the stored key, plus
      a Test connection button), and Models per role (a Discover models button
      fills per-role `<select>`s for all five `ASSISTANT_ROLES`). Wired through
      new form actions (`toggleAssistant`, `saveAssistantIdentity`,
      `saveAssistantEndpoint`, `saveAssistantModels`, `testAssistant`,
      `discoverAssistantModels`) over the existing `saveAccountLlmConfig` /
      `accountLlmView` / `testAccountConnection` / `discoverModels` helpers; the
      tone presets ride through `load` so the client never imports the
      server-only persona module. The design system CSS (killswitch, role-table,
      attn-list) was already ported. Account help article updated with an
      Assistant section; e2e covers the kill-switch / identity / endpoint
      journey (no-network path). Capability probing on this screen and the other
      surfaces (chat, inline, review, admin egress, per-story mute) stay
      deferred. Lint, check, unit (333), the LLM + account integration specs, and
      build pass locally; Playwright could not download a browser in the sandbox,
      so the e2e is unverified locally and left for CI.
- [x] Chat surface + layout gate + per-story mute (second surface; branch
      `feat/assistant-chat`). The gate finally renders something: a new
      `assistantLayout(db, userId, storyId)` (key-free: `tabEnabled`,
      `surfacesEnabled`, `muted`, display `name`) feeds the story editor's
      `load`, the way asset-backed features hide when no bucket is set, so the
      Assistant tab appears only when the account is configured and on. The tab
      is a fourth peer of Reference/History/Session (`AssistantPanel.svelte`,
      ported from the prototype's chat panel + CSS): an ephemeral, client-held
      transcript, grounded starter chips drawn from the story's cast, a composer,
      and a stop button. It streams from a new `POST /api/assistant/chat` SSE
      `+server.ts` that verifies ownership, assembles context
      (`assembleContext` + `buildSystemMessage`), runs `gateway.stream` with
      `role: 'chat'` + tools, forwards `token`/`done`/`error` frames, and threads
      the request `AbortSignal` for cancel. A per-user `assistantLimit` bounds
      open streams. The per-story mute lives on the tab ("Mute for this story" /
      "Turn on for this story", `muteAssistant`/`unmuteAssistant` actions over
      `saveStoryLlmOverride`); a muted story keeps the tab to un-mute. Editor
      help gained a "The Assistant" section. Integration test covers
      `assistantLayout` (unconfigured / on / muted / master-off); an e2e (in
      `account.spec.ts`, serialised with the kill-switch test) covers tab gating
      and the mute round-trip. Deferred: persisted conversations, reference-in-
      chat, the inline/review/admin surfaces. Lint, check, unit (333), and build
      pass locally; the DB-backed integration and Playwright specs need Postgres /
      a browser the sandbox lacks, so they are written but left for CI.
- [x] Admin egress panel (the SSRF control; branch
      `feat/assistant-egress-admin`). The admin "AI" section (a "soon" stub
      until now) becomes the egress policy form: a select over `block-private`
      (default, safe for shared instances) / `allowlist` / `open`, plus a hosts
      textarea (one per line) for the allowlist mode, wired through a `saveEgress`
      action over the existing `egressPolicy` / `saveEgressPolicy` helpers
      (`llm/egress.ts`). Plain-language labels, no admin help article needed
      (admin panel). The egress helpers are already unit- and integration-tested;
      the admin area 404s for the seeded regular-user e2e session, so no new e2e.
      Lint, check, and build pass locally.
- [x] Review surface, single-scene (third surface; branch
      `feat/assistant-review-scene`). The Assistant-as-reviewer path, inline for
      one scene. A new `prompts/review.ts` (`buildReviewMessage`, shipped-fixed)
      tells the model to review one scene and leave its notes through the staging
      tools, never the prose. `POST /api/assistant/review` (sceneId) verifies
      ownership, re-checks the gate, assembles context, runs `gateway.complete`
      with `role: 'reviewer'` + tools, and reports how many notes were staged by
      counting the Assistant's pending suggestions/comments before and after. The
      entry point is "Review this scene" on the left-sidebar scene menu (gated on
      `surfacesEnabled`); a non-blocking banner covers the wait, then it navigates
      to the existing author review screen where the Assistant's suggestions and
      comments already render with their badge. Editor help gained a review note.
      The staging mechanism (write tool stages an Assistant suggestion, owner-
      scoped, budget-capped) is already covered by the gateway integration test;
      a unit test covers the prompt builder. Deferred to the background-jobs PR:
      "Review this chapter", whole-story "Review this story" (the
      `assistant-review` worker job + completion notification), and the palette
      command. Lint, check, unit (335), and build pass locally.
- [x] Whole-story / chapter background review (branch
      `feat/assistant-review-jobs`). The `assistant-review` pg-boss queue fans the
      reviewer over every scene in scope. Shared `llm/scene-review.ts`
      (`reviewOneScene`, `countAssistantNotes`, `reviewStoryScenes`) backs both
      the inline endpoint (refactored onto it) and the worker job; the job loops
      scenes, catching per-scene errors so one unreachable turn does not abandon
      the rest, then notifies the owner (a new `assistant_review` notification
      kind) with the staged-note count and a link to the review page. Because the
      worker cannot import `notify.ts` (it pulls `$env` via jobs.ts), the
      notification row insert moved to a jobs-free `notify-core.ts`
      (`insertNotifications`) that both `notify.ts` and the worker share; the
      worker queues the digest through its own pg-boss handle. Entry points:
      "Review this story" in the story-settings Review section and "Review this
      chapter" on the editor's chapter menu, both gated on `surfacesEnabled` and
      posting to `POST /api/assistant/review-job` (`queueAssistantReview`, a
      singleton per story+chapter scope). The live OpenAI adapter path (streaming,
      tool-calling, model list) was verified against a real OpenAI-compatible
      endpoint. Deferred: the palette command, and `assistant-enrich` /
      `assistant-summaries` jobs. Lint, check, unit (335), and build pass locally;
      the worker job and notification fan-out need Postgres/the worker, so they
      are left for CI.
- [x] Inline continuation (first inline surface; branch
      `feat/assistant-continuation`). A CodeMirror ghost-text extension
      (`editor-continuation.ts`, its own keymap/StateField, distinct from the
      entity autocomplete): Ctrl/Cmd+J asks the Assistant to continue the prose at
      the cursor, the suggestion shows as grey ghost-text, Tab accepts, Esc / an
      edit / a caret move dismisses. `POST /api/assistant/continuation`
      (`buildContinuationMessage`, `role: 'continuation'`, no tools) returns the
      buffered continuation; the editor inserts it only on accept (a suggestion,
      never a silent write). Threaded through `SceneEditor` (`storyId` +
      `assistantContinuation` props) in both the single-scene and continuous
      views, gated on `surfacesEnabled`. Editor + shortcuts help updated. The live
      model produced a clean in-voice continuation through the real provider path.
      First-cut product choices (documented for the author to revisit):
      request-on-demand via a keybinding rather than auto-on-pause (cost), and
      buffered rather than token-streamed. Unit test covers the prompt builder;
      the extension/endpoint need a browser+model so they are left for CI/manual.
      Lint, check, unit (336), and build pass locally. Deferred: co-author (the
      side panel with insert/edit/reject), auto-on-pause, and streaming.
- [x] Co-author (second inline surface; branch `feat/assistant-coauthor`). A
      "Write with the Assistant" button on the editor toolbar opens a panel: the
      writer types a brief, the Assistant drafts a passage grounded in the
      assembled world + current scene, and the writer inserts it at the cursor,
      edits it in place first, or discards it (nothing is written until Insert).
      `POST /api/assistant/coauthor` (`buildCoauthorMessage`, `role: 'coauthor'`,
      no tools, context assembled) returns the buffered draft. UI lives in
      `SceneEditor` (owns the view for insert-at-cursor) with an `onCoauthor`
      trigger added to `EditorToolbar`; gated on `surfacesEnabled`, single-scene
      editor only. Verified live: a strong in-context passage through the real
      provider path. Unit test covers the prompt builder. Completes the inline
      surface. Deferred (own future work): streaming the draft, and the
      structural/enrichment tools, summary jobs, recap, and persisted chat the
      design lists as later.
- [x] Recap / "catch me up" (first background-enrichment surface, sequencing
      step 7; branch `feat/assistant-recap`). A "Catch me up" control at the top
      of the Assistant tab streams a recap of the story so far - every scene up
      to and including the open one - into the conversation as an assistant turn.
      `POST /api/assistant/recap` (SSE, `role: 'chat'`, no tools) assembles a
      dedicated recap context (`assembleRecapContext` + `scenesUpTo`): the world
      frame, the scenes in order (preferring each scene's summary, falling back to
      a body excerpt since summaries are sparse until summary maintenance lands),
      and the in-scope entities, fit newest-first to a provisional budget
      (`fitRecapScenes`). `buildRecapMessage` instructs a summary of what is there,
      not a continuation. The panel's SSE read was factored into a shared
      `streamInto` used by both chat and recap. Editor help gained a recap
      paragraph. Chosen sub-order rationale: scene/chapter summaries have no
      display UI yet, so summary maintenance is invisible until a consumer exists;
      recap is that consumer and is user-visible on its own, improving once
      summary maintenance lands. Unit tests cover the prompt and the budgeting;
      `assembleRecapContext` gained integration coverage (cut at the focus scene,
      whole-story fallback, body fallback) that needs Postgres, so it is left for
      CI. Lint, check, and unit pass locally. Next in step 7: `assistant-summaries`
      (summary maintenance), then entity enrichment + arc summaries.
- [x] Summary maintenance (`assistant-summaries`, sequencing step 7; branch
      `feat/assistant-summaries`). A background job that drafts and refreshes
      scene and chapter `summary_md` - the derived metadata recap and context
      assembly feed on. `summariseStory` (`llm/summaries.ts`) fills blank
      summaries, refreshes ones the Assistant generated when the body changed
      since, and never overwrites a summary the writer wrote by hand. Provenance +
      staleness via a new nullable `summary_generated_at` watermark on scenes and
      chapters (migration 0053, additive); the summary write preserves the row's
      `updated_at` so it neither registers as an edit nor looks stale next run, and
      chapter summaries refresh when their scenes were re-summarised this run.
      Triggered by "Update summaries" at the top of the Assistant tab ->
      `POST /api/assistant/summaries-job` -> `queueAssistantSummaries` (singleton
      per story); the worker calls the gateway directly (`role: 'chat'`, no tools,
      summaries are generated metadata not staged suggestions) and notifies on
      completion (new `assistant_summaries` notification kind). Editor help
      documents it. Unit tests cover the prompt builders and the `needsSummary`
      decision matrix; an integration test with a stub provider covers the DB
      behaviour (fill/skip-handwritten/refresh, `updated_at` preserved, chapter
      from scenes) - needs Postgres, left for CI. Lint, check, unit, and the worker
      import-resolution check pass locally. Next in step 7: entity enrichment +
      character arc summaries.
- [x] Entity enrichment (sequencing step 7, the deferred suggestion machinery;
      branch `feat/assistant-entity-enrichment`). The Assistant suggests new
      aliases, quick details, and a summary for an entity, staged as suggestions
      the writer accepts or rejects in the entity editor - the design's "lands as
      suggestions on the entity, not an overwrite". New `entity_suggestions` table
      (migration 0054, additive): polymorphic (entity_kind + entity_id), field
      alias|detail|summary, owner-scoped. `entity-suggestions.ts` stages (dedup
      against existing aliases/detail-labels/summary), lists pending, and decides:
      accept applies the one field across the three entity kinds (lore alias ->
      keywords) and records a 'suggestion' revision (so it shows in History and
      rolls back); an accepted alias requeues the universe mention index. Inline,
      sync generation: `enrichEntity` (`llm/enrich.ts`) reads where the entity
      appears (`entityAppearances`), asks for a JSON object (no gateway tools, so
      it works on any endpoint), and `parseEnrichResponse` pulls and validates the
      JSON defensively. `POST /api/assistant/enrich` (gated) returns staged
      suggestions; `POST /api/assistant/entity-suggestions/[id]` accepts/rejects
      (no gate - acting on an existing suggestion). UI: a "Suggest details with the
      Assistant" button + an accept/reject panel in `EntityEditor`, fed by the
      story plan load (gate + pending suggestions for the selected entity);
      accepting also applies to the open editor's state without a redundant save.
      Planning help documents it. Unit tests cover the prompt + the defensive JSON
      parse; an integration test (stub provider) covers stage/dedup, accept-applies
      per field, reject, owner-scoping, and enrichEntity end-to-end - needs
      Postgres, left for CI. Lint, check, and unit pass locally. Whole-universe
      background `assistant-enrich` and character arc summaries remain for later.
- [x] Provider presets + native Claude adapter + usage log (2026-06-12;
      PR #448, shipped as v3.8.0 with usage-log paging and per-provider
      help docs). First-class providers for the Assistant:
      `providers/presets.ts` (Claude, ChatGPT, Gemini, DeepSeek, OpenRouter -
      label, locked base URL, key hint, docs link) with a `provider`
      discriminator on the account config (jsonb-only, legacy configs normalise
      to 'custom'); a preset owns its endpoint server-side, and the Anthropic
      preset pins streaming/tools capable. `providers/anthropic.ts` is the
      native Messages API adapter behind the same Provider interface (system
      hoisting, tool_use/tool_result mapping with adjacent-tool-turn merge,
      typed SSE events), picked by `providerFor` in `gateway.ts` and
      `models.ts`. Model discovery returns `ModelInfo` (id + per-token pricing
      where reported - OpenRouter); the settings page gains a provider picker,
      a filter box over large model lists, prices per 1M tokens on the options,
      and a pricing snapshot saved at discovery. Usage log: `assistant_usage`
      (migration 0062, metadata only - role, model, token counts; never prompt
      text), recorded by the gateway around every provider request (the
      streamed usage frame is consumed server-side), shown on the account page
      with 30-day totals and estimated costs where prices are known. Help
      (account.md) and assistant.md updated. Unit tests cover both adapters,
      presets, and the Gemini base-URL quirk; integration covers preset save
      enforcement, real provider selection through the gateway, usage
      recording, and the pricing snapshot. Lint, check, and the full vitest
      suite (973) pass locally; Playwright could not run in this sandbox
      (browser download blocked), left for CI.
- [x] Genre and style notes on stories (2026-06-12; PR #450, shipped as
      v3.9.0 with the worker import fix, PR #451). A free-text "Genre and style" field on story
      settings (`stories.style_notes`, migration 0063) stating the genre and
      craft intent; `loadStoryScope` carries it and the assembled context
      frames it as the standard to judge the prose against, so Assistant
      reviews calibrate to the author's aim instead of a literary-fiction
      default. Alongside it, an "Established setting" toggle on universe
      settings (`universes.established_setting`, migration 0064) for stories
      set in published canons (Forgotten Realms, Azeroth): it switches the
      context preamble from "never invent beyond this material" to "you may
      draw on the setting's published canon, the writer's material overrides
      it", since the default grounding instruction actively forbids the canon
      knowledge that fan-fiction review needs. Help (reviewing.md) updated. The discovery half of the idea
      (genre tags and content tags on published editions, for a future
      instance-wide public library) was deliberately split off and parked in
      the roadmap under Phase 10; do not build the taxonomy before the
      discovery surface exists.
- [x] Per-role thinking and effort for the Claude provider (2026-06-12;
      PR #453, shipped as v3.10.0 with the codex-app/codex-worker image
      launchers, PR #454). A `tuning` map on the account llm_config
      (jsonb only) keyed by assistant role: a thinking toggle (sent as
      `thinking: {type: "adaptive"}`, omitted when off - an explicit "disabled"
      is rejected by models where thinking is always on) and an effort level
      (low/medium/high/xhigh/max, sent in `output_config`). Only the Anthropic
      adapter consumes it; the settings page shows the controls per role for
      the Claude provider only. Tool loops with thinking on echo the response's
      original content blocks verbatim (ChatMessage.raw, adapter-private),
      since the API requires thinking blocks unchanged ahead of their tool_use
      blocks. Partial saves keep the stored map; the models form save replaces
      it. Help (account.md) updated. A 1M-context toggle was considered and
      dropped: on current models the large window simply is the context window,
      no request field exists. Same branch: prompt caching for the Claude
      adapter - a cache_control marker on the system block (covers tools +
      persona + world context) and on the last user block (each round of a
      tool loop reuses everything sent so far); markers are unconditional
      since a too-short prefix is silently not cached, and assistant turns
      are never marked (replayed thinking blocks must stay unchanged). Usage
      rows count cache reads and writes into the prompt total, so estimates
      err high rather than low.

- [x] Review focuses and the full story review (2026-06-12; PR #457,
      shipped as v3.11.0 with the get_scene cap fix, PR #456). The scene Assistant submenu offers five passes:
      quick notes (the old sparing default), spelling/grammar, prose/style,
      entities/lore, and a full copyedit; the focused passes enumerate their
      categories and forbid filtering for importance, since a model told to
      be sparing finds the small errors and then declines to report them.
      The story-settings review now runs the full pass per scene and ends
      with a cross-scene consistency run (one request that reads every scene
      via get_scene and reports only issues that span scenes: name/timeline
      drift, idiom conventions, recurring tics). Exhaustive passes carry a
      server-set tool budget (64 per scene; 2n+24 for the consistency pass,
      gateway ceiling 200) since each note is one tool call and the account
      default of 8 starved them. Help (reviewing.md) updated.

## Capability review follow-ups (2026-06-06)

A general capability review (six survey passes over routes, design docs,
content lifecycle, sharing, ops, and help docs, contested claims verified
against the code) found five gaps that read as oversights rather than
deferrals. Agreed 2026-06-06: these close out the current phase; the
softer findings went to the roadmap as candidates for the next phase.

- [x] 1. Chapter management + scene delete. Chapters gained hover tools
      (inline rename, move up/down, delete; deleted chapters drop their
      scenes to a new "Unfiled scenes" list, author's call 2026-06-06), and
      scenes gained a trash (scenes.deleted_at, migration 0036): one click
      deletes into a "Deleted scenes" sidebar section with restore and a
      confirmed delete-forever that cascades markers, mentions, revisions,
      review threads, and outline links. Trashed scenes leave every live
      read (board, story view, exports, search, todos, insights, ordering,
      APIs) and the mention rebuilder clears trashed scenes so a queued
      rebuild cannot resurrect them. Merged 2026-06-06 (#147), shipped as
      v2.19.0.
- [x] 2. Find/replace + full-text prose search. The editor gained the
      @codemirror/search panel (Ctrl+F, find as you type, replace one or
      all) through the shared prose extension base, styled to the design
      system; the palette's search now also matches scene bodies and
      returns "In the text" results with a SQL-computed snippet, owner
      scoped and trash-aware, backed by pg_trgm and a trigram index over
      scenes.body_md (migration 0037). Merged 2026-06-06 (#151), shipped
      as v2.20.0.
      Items 3-5 (markdown import, export completeness, review notifications)
      are still open; they live in the Open section at the top of this file.

## Design alignment (author feedback, 2026-06-06)

Playing with the app surfaced two screens that had drifted from the
app-design prototype; both ported from the design files, shipping as
their own releases.

- [x] Library dashboard (dashboard.html): page header with totals and a
      New universe button, Recent row, universe sections with description
      and Edit universe, story cards with a derived status pill and
      chapters/words/edited meta, dashed new-story card per universe (new
      root createStory action). storyStatus/relativeTime helpers unit
      tested; new dashboard e2e spec. Standalones section skipped (every
      story has a universe by schema). Merged 2026-06-06 (#154), shipped
      as v2.21.0. The suite refactor it forced - one shared signed-in
      session instead of sixteen logins against a fifteen-per-window rate
      limit - landed first as #153.
- [x] Universe settings (universe.html): header eyebrow + title, Contents
      stat tiles, an Entity categories manager (first of its kind in the
      app, with guarded deletes), History with filters/day grouping/kind
      chips/checkpoint preview+restore (scenes joined the universe
      timeline), a universe markdown export (extracted from the account
      builder), Stories section moved to the dashboard, and the danger
      zone became a cascade soft-delete with a 30-day restore window
      (author's call): universes.deleted_at (migration 0038), a Deleted
      universes block on the library with restore/delete-forever, and an
      hourly worker purge sweep. The shared cascade fixed two account
      purge leaks (custom relation types, entity revisions). Lorebook
      JSON export stays in Phase 9. Merged 2026-06-06 (#156), shipped as
      v2.22.0.

- [x] Session pane + plan flow fixes (author feedback, 2026-06-06): the
      Insights segment navigated away while its siblings switch views in
      place, so it left the left pane; the right column gained a Session
      tab (story write, story plan, universe plan) with today's words
      (story-scoped on story screens), the week's writing days, the
      streak, and an "All insights" link - the prototype's Session panel
      on real data, fetched lazily through a new session endpoint. The
      story plan gained a pinned "Scene board" row to get the board back
      after opening an entity, and folded "In the universe" lists showing
      non-member characters and places. Merged 2026-06-06 (#160), shipped
      as v2.23.0.

## Click-through feedback (2026-06-06)

A stream-of-thought pass over the whole app; triaged into batches, each
shipping as its own PR.

- [x] Bugs: a reload inside the autosave debounce dropped a scene rename
      for good (pagehide keepalive flush + commit-on-blur, new e2e spec);
      the Reference pane stayed stale because the post-save refresh raced
      the worker's mention indexing (bounded watermark poll); chapter
      rows got pointer cursor + hover back; right-click menus keep the
      native arrow cursor; the dashboard topbar gained the brand mark.
      Merged 2026-06-06 (#162).
- [x] Quick wins: opening a story resumes the last-edited scene; palette
      gained a Focus mode toggle and "Read the whole story", and a text
      match jump selects the occurrence in the editor; "All insights"
      marks that it leaves the view; new universes seed a "Faction"
      category; slugs follow names (slug fields removed from universe and
      story settings, renames move the address). Merged 2026-06-06
      (#163). Both batches shipped as v2.24.0.
- [x] Editor design alignment: mention autocomplete popup per the
      prototype (coloured badges, kind labels, key-hint footer; shared
      names show once per entity); entity hover card per the prototype
      (badge + kind line with category, summary, detail chips, related
      chips from a one-pass relationship summary, "Open full details");
      the formatting toolbar became the prototype's full-width sticky
      bar at the pane top. The Obsidian-style live preview the feedback
      asked for already existed as the rich editing mode - it just was
      not the default, so the default flipped to rich (stored
      preferences stand). Merged 2026-06-06 (#165), shipped as v2.25.0.
- [x] Plan-page alignment: both plan pages keep the same
      Reference/History/Session pills with an empty-state hint; the
      universe plan's empty centre became a read-only story board by
      derived status with a pinned "Story board" row; "In the universe"
      lists start open, styled as real sections; the write page's
      sidebar header became the prototype's book switcher; the Outline
      view retired (migration 0039 drops outline_nodes + its revisions;
      module, routes, editor, docs all removed - scene status + the
      future Notes tab cover it); the admin shell rail widened to the
      editor's 264px so screens stop shifting (follow-up feedback).
      Merged 2026-06-06 (#167), shipped as v2.26.0.
- [x] Preferences and left-menu search: a "Writing streak" preference
      under Editor behaviour hides the Session tab's streak card (the
      session endpoint nulls the streak, so the panel needed no
      plumbing); filter fields top both left panes, built as instant
      list filters (not a second search) so they complement the palette.
      Merged 2026-06-06 (#169).
- [x] Rename propagation (follow-up feedback): renaming an entity now
      offers - once the rename settles, no dialog mid-autosave - to
      replace the old name across the universe's live scenes: whole-word
      and case-sensitive via mention detection's boundary rules, aliases
      untouched, marker anchors carried through the edit, a labelled
      checkpoint revision per changed scene, mention rebuilds queued.
      Merged 2026-06-06 (#170). Both shipped as v2.27.0.

## Feedback backlog

Pattern notes and pattern passes (#1131, #1132, #1136, #1137,
staging/pattern-passes, 2026-11-19). A pattern note is one Assistant review
thread whose edits carry `pattern_thread_id` (migration 0088, additive, `on
delete set null`), so a habit that repeats across scenes is one note with many
linked edits rather than a note per scene (#1131). The guided pass (#1132)
walks the note's pending edits in reading order; after each accept the
Assistant re-reads the changed paragraph and one either side and may stage one
follow-up there, which becomes the next step. The re-read returns the ids it
staged, since telling follow-ups apart by "not in the queue at the start"
also caught edits from a review still running and showed the follow-up one
step late. An accept first saves the open editor; typing inside the marked
words makes the accept refuse rather than overwrite it (`createSuggestion`
and `decideSuggestion` re-read the body under the revision lock). The
chapter pass (#1136) surveys each chapter once for up to 5 habits, then asks
for suggest_edit fixes one scene at a time, in at most 25 scenes per pattern
to bound cost; the scene reviews get the open notes so they do not repeat
them. The whole-book pass (#1137) sends the book in one request when it fits
in 80% of the context window after the reply allowance, else falls back to
chapter by chapter, carrying the top 20 known patterns forward. A retry of
the survey relies on the Anthropic adapter's existing cache on the last user
block rather than new caching. The pass is skipped when the endpoint cannot
call tools, and stops asking for a pattern's fixes once its note is resolved
or cleared mid-run. Three staging review rounds (#1187, #1191, and round 3)
fixed stale-range accepts, resume state, the spend cap and the step order;
the low findings left were filed as issues.

Several Assistant chats per story (#985, 2026-11-18): asked for alongside
#984, modelled on the session picker in Claude Code for VS Code. Each scope
(story or universe) and user had one transcript; now `assistant_chats` holds
any number, and turns and summaries carry a `chat_id`. The turns keep their
story_id / universe_id as well, so the scope-wide deletes and the split
proposal lookup did not change. Migration 0080 adds the column nullable,
backfills one chat per old conversation titled from its first user turn
(the same rule as `chatTitle`, in SQL; Mads approved the one-time rewrite),
drops summaries with no turns left, then sets NOT NULL; an integration test
seeds a database at 0079 and runs it through. A new chat is created by the
server on its first message rather than by the browser, so an abandoned "New
chat" leaves nothing behind and no client-chosen ids are trusted; the id comes
back as `x-chat-id`. Search is over titles in the browser, since one scope's
list is short. `/clear` became `/new` (the old name still works) because
clearing no longer deletes. Left out until asked: renaming chats, deleting
from the list itself, a cap on chats per scope.

Drag-to-resize side columns (#984, 2026-11-18): the follow-up #733 deferred,
asked for so long Assistant chats get more room. Mads chose one right-column
width for every tab rather than a wider one only while the Assistant is open.
`PaneResizer.svelte` overrides `--left-w` / `--right-w` on the root element, so
every reader of the tokens (including the settings shell) follows, and the
value is a CSS `clamp(floor, chosen, cap-vw)` so a width picked on a big screen
still fits a smaller one. localStorage holds that exact string and the app.html
pre-paint script applies it after a strict regex check, so there is no flash
and no way to inject other CSS. Per browser rather than per account: a width
that suits one screen rarely suits another. The handle lives inside the aside
(axe's region rule flags content outside landmarks) but is positioned against
the `.body`, which keeps it out of the pane's scroll and clip. Hidden under
960px, where panes are tabs or scroll sideways.

Running Assistant jobs after a reload (#963, 2026-11-18): the activity center
and the review modal only knew a job id they had started, so a reload lost
every running review. Options were discussed on the issue; Mads picked the
activity center restored on load plus a progress line on the story. `GET
/api/assistant/jobs` lists the writer's unsettled review and summary jobs
(a direct query on `pgboss.job` by `data.userId` and the created, retry and
active states, named from the writer's live stories and universes; pg-boss's
`findJobs` has no state filter and returns the oldest rows first, capped, so a
busy writer's running job could fall past the cap); the root layout resumes
`trackJob` for each. `trackJob` now keeps a `trackedJobs` list (job, scope,
latest progress) apart from the cards, so dismissing a card does not hide the
run, and `RunningJobsNote` under `ModeSwitcher` reads it. The 15-minute give-up
in `trackJob` went: a story review can run for hours, so polling slows to 15s
after five minutes instead, stops on a 401, 403 or 404 (signed out), and a run
the queue dropped (`stale`) now ends the card as stopped rather than spinning. Universe continuity passes show only as
a card; a universe-page line was left out until asked for. Follow-up (#970):
the layout re-checks the list when a tab comes back into view (at most every
10s, `watchRunningJobs`), so a job started in another open tab shows there too;
`trackJob`'s dedupe keeps a job already followed from getting a second card.

From the design pass click-throughs (2026-07-30):

- [x] Quick note capture while writing. Switching to the Notes tab (or
      mode) to jot something down is cumbersome and takes you away from the
      text. Wanted: a "quick note" affordance that floats over whatever you
      are doing - a small corner card or overlay, likely on a shortcut -
      that saves to the story's notes (attached to the open scene when
      there is one) without moving focus away from the editor for more
      than the jot itself. Design it in a later pass; not part of the
      Session 3 port. Shipped in v3.17.0 (#515).
- [x] Ask for a pen name when publishing. The reading pages name the
      author by pen name, falling back to the account's display name
      (Session 3 port). An author publishing pseudonymously whose display
      name is their real name would be named on the public page without
      realising. When a story is published (or a handle claimed) and the
      account has no pen name, ask for one - offering the display name as
      the default - so the fallback is always a choice the author made.
      Shipped in v3.17.0 (#517).

From first real use (2026-06-03):

- [x] Scene marks in the continuous view should be hideable: shipped with v1.10 (continuousSceneMarks preference)
- [x] Editable continuous view: shipped with v1.10 (roadmap step 23b)
- [x] Spell-check from a user language preference (Phase 7; browser-native first). Shipped 2026-06-05 (#126): spellCheck on by default + writingLanguage (BCP 47, blank follows the browser), account-level with per-story overrides.
- [x] Markdown affordances: the shared renderer shipped with v1.12 (exports + print); reading pages pick it up in step 27; in-editor styling and the prototype's toolbar shipped 2026-06-05 with the Phase 7 rich editing item.
- [x] Preference layering: user-level preferences with per-story overrides merged at render time (same pattern as llm_config); story-level column is an additive migration (Phase 7, prerequisite for the rich-editing choice below). Shipped 2026-06-05 with the Phase 7 item above.
- [x] Default editing format preference (Phase 7; reordered there on 2026-06-04). The editor is CodeMirror over raw markdown today; a writer should be able to choose a softer, Word-like editing surface rather than seeing markdown syntax. A rich/WYSIWYG editing mode behind a preference, settable at user level with a per-story override. Builds on the "markdown affordances" and "preference layering" items above; that is the foundation, this is the user-facing choice on top. Shipped 2026-06-05 with the Phase 7 rich editing item (CodeMirror live-preview, not a separate WYSIWYG editor).
- [x] Entity colours with meaning: shipped with v1.2 (characters/places join categories; badge takes the category colour)

From the pre-v1.0 code review (2026-06-03); the four fixable findings were fixed:

- [x] Page setup for print/PDF (Phase 7, alongside preference layering): page size incl. book trim sizes, margins, font and size, paragraph style (indent vs spaced), scene-break glyph, page numbers and running headers (puppeteer displayHeaderFooter; Chromium lacks @page margin boxes), and explicit in-chapter page breaks (a scene-level flag or markdown marker styled with break-before). All of it parameterizes the one stylesheet the print route and the worker PDF already share; EPUB stays reflowable by design. Known wall: mirrored facing pages (@page :left/:right) are unsupported in Chromium; real bookbinding output would need a different typesetter. (Broadened 2026-06-05 from the original page-breaks note.) Shipped 2026-06-05 with the Phase 7 page setup item.
- [x] Mention attribution is first-match when two entities share an identical name or alias; needs a dedupe/disambiguation design (mention-detect.ts) (Phase 7). Shipped 2026-06-05: deterministic order (pin > story members > character > place > lore > primary name > id) with per-story pins (mention_pins, migration 0034) picked from the hover tooltip; dotted underline marks ambiguity. (#130)
- [x] Hover tooltip re-runs full-document detection per hover; read from the existing decoration set instead (editor-mentions.ts). Fixed 2026-06-05 (#127).
- [x] applySceneOrder issues one UPDATE per scene; batch into a single statement when stories grow (scene-order.ts). Fixed 2026-06-05 (#127): one UPDATE over unnested arrays.
- [x] updateMarkerAnchors issues one UPDATE per anchor in a loop; batch it the same way (markers.ts). Fixed 2026-06-05 (#127).

From a pre-v2.0 self-review (2026-06-04); the cover IDOR and the duplicated media-types map were fixed:

- [x] The worker-indexed find-usages e2e assertion was timing-flaky on loaded CI runners. Widened the toPass window to 60s, then (v2.1) marked the journey test slow and switched to set-membership assertions, then gated test start on worker readiness (global-setup waits for the worker's "started" log before any test relies on the async index, and captures its output to a file). Recurred across the v2.0.1 and v2.1 release runs each time, so chased to the readiness race rather than re-running.
- [x] Worker job enqueue is best-effort and silently drops on failure (jobs.ts), so a dropped mention rebuild left the index stale until the next save. Fixed 2026-06-04: scenes gained a mentions_indexed_at watermark (migration 0025), set inside rebuildSceneMentions; a five-minute reconcile-mentions sweep in the worker re-indexes any scene whose body or whose universe's entities changed after the watermark, so a dropped rebuild self-heals within minutes regardless of cause. The fast-path enqueue stays for low latency.
- [x] Entity History is body-only: changing an alias or relationship records no revision, and Restore only returns the body (the alias save dedupes on the unchanged body; relationships save through their own endpoint). Author wants full-snapshot entity revisions, in Phase 7 alongside the jsonb quick details (the snapshot must capture them). Fixed 2026-06-05 with the Phase 7 quick details + history item (#117).
- [x] CI never ran the Docker image, so a broken worker import closure shipped silently (caught by hand at v1.6: src/lib was missing from the image since step 14). Fixed in v1.6.1 with a docker-smoke CI job that builds the image and boots compose with a worker check

Later phases tracked in the roadmap until they get close.
