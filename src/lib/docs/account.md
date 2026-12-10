# Your account

Open your account page from the avatar menu at the top right of any page. Under
You are Profile, Security, Connected apps, and Notifications, plus Invites once
an admin has given you invites. Under Workspace are Assistant, Voice, Appearance
(with its two pages, Display and Editor), Page setup, Activity, and Usage.
Connected apps is missing when the person who runs your Codex has turned it off.
If you run the site, an Administration group links to Site admin.

Most settings save on their own: a choice saves as soon as you make it, and a
text field saves when you leave it. The note says "Saving..." while a change
is on its way and "Saved." once it is stored. If a
save fails, for example because you lost your connection, a note says your
change was not saved; what you typed stays in the field, and leaving a field
again tries the save once more. If you follow a link while a change is still
saving, or has failed, the link waits for the save (trying it again if it
failed) and you stay on the page with your text if it does not go through. If
you close the tab or reload first, your browser asks you to confirm.

The Assistant and Voice sections are different: each part of them (Identity,
Endpoint, Models per role, Embeddings, Voice) has its own Save button. Make
your changes, then press Save, or press Enter in a text box. While it saves,
that part waits and the button says "Saving...". A "Saved." note confirms it.
Discard changes puts back what is saved. If you leave the page, or go to another section, with
changes you have not saved, you are asked first.

- If a save cannot be made, for example because a value is not something Codex
  can use, a note says why and what you typed stays, so fix it and press Save
  again.
- If there is no answer, for example because you lost your connection, a note
  says it may not have been saved. What you typed stays; press Save again. If
  you select Discard changes instead, the page shows what is saved now.
- Saving only sends the settings you changed, so a page left open in another
  tab never puts back an older setting you did not touch there. If you change
  the same setting in two tabs, the one saved last is kept.
- If the provider or base URL (or the voice service) was changed somewhere
  else (in another tab, for example), your save is not made. The page then shows the settings as they
  are saved now and says so; check them and make your change again. An API key
  you typed is emptied from its box, so enter it again if the new provider
  needs one. A key is only ever saved for the provider and base URL shown when
  you typed it.
- If the page learns of such a change some other way, for example when you
  save another part of the page, unsaved model picks, prices and extra
  settings (or, under Embeddings, the model and price) are put back to what is
  saved, and a note says so. Other changes you have not saved stay.
- If a setting you changed is no longer on the page, for example the price of
  a model that another tab took off every role, your change to it is dropped
  and a note says so.

On a large window, the sidebar lists the parts of Security, Assistant and
Usage under their menu item. Pick one to jump to it. Use the arrow next to the item
to hide or show the list; Codex remembers your choice in this browser.

## Profile

Set your display name and, if you like, a separate pen name to show on your
public pages. If you write in a language that is not the one you grew up
speaking, set "Native language" to the language you grew up speaking. For a story whose language is set to
another language, the Assistant then also looks for habits carried over from
your native language, such as idioms translated word for word, false friends,
or prepositions and word order from it. It does this when a review checks
"Spelling and grammar" or "Prose and style", or has "Look for habits that
repeat in the prose" ticked, but not otherwise in a review with only "General
notes" or "Entities and lore". Leave it on "Not
set" to skip this. The public-page block is where you claim a handle: a short name
that becomes your public address at `/@yourhandle`. You can claim a handle once,
so pick it with care. Add a short bio and, if you take requests, a note that
your commissions are open with the details. Turn on the public profile toggle to
show this page to visitors; leave it off to keep it hidden. Either way, "Open
your page" next to the page address shows you the page as visitors would see
it; while it is hidden, a note on top says only you can see it.

You can upload an avatar when image storage is set up on the site. Without
it, your initials stand in.

## Invites

When an admin has given your account invites, an Invites section appears in
the sidebar. Select "Generate an invite" to make a code, then "Copy link" to
get a sign-up link to send your friend. Each code admits one person, who can
sign in as soon as their email is confirmed. Revoke a code that has not been
used to take it back; that frees the invite so you can generate another.

The public page and avatar only appear to visitors once an admin has enabled
publishing for your account and your profile is set to public.

## Assistant

The Assistant is an optional writing helper that connects to a language-model
endpoint you choose and control. It is off until you turn it on, and it never
contacts a model on its own.

- **Kill switch**: the switch at the top turns the whole Assistant on or off. While
  it shows "Assistant off", nothing you write is ever sent to a model. Turn it off
  to use the Assistant; turn it back on to stop everything at once. The settings
  below are dimmed while the Assistant is off.
- **Identity**: give the Assistant a name and pick a style for how it writes back.
  The name shows wherever the Assistant appears.
- **Endpoint**: pick a provider from the list and paste an API key from that
  provider's website; the link under the picker takes you to the right page to
  create one. The base URL fills in by itself for these. Leave the key blank to
  keep the one already saved. Changing the provider clears the saved key, the
  models picked for each role, the models chosen for your universes and
  stories, the models picked for single chats (also in the trash), any prices you typed, the models you marked as able to read
  images, and any extra request settings (including
  those in a role's Tune window), and asks first when there is something to
  clear. Save or discard your other changes on Endpoint and Models per role
  first; the page asks you to. The rest of the section, and Models per role,
  wait until the change is done. Then paste the new provider's key, press
  Save, select Discover models, and pick again. For a custom endpoint, the new
  base URL is used once you leave the box (or press Enter). If the page asks
  you to save or discard other changes first, the box goes back to the saved
  address and the message shows the one you typed, so you can copy it and
  enter it again once you have saved or discarded. Any change of address clears
  its key, even only a new port or a switch between http and https; the prices
  you typed and the "Can read images" ticks are cleared only when the server's
  name changes. Either change
  asks first when there is something to clear. If you switch from a custom
  endpoint to a provider and back without leaving the page, the custom base
  URL you had is filled in again.
  Select Test connection to send a short message and see the model reply; it
  saves your changes first, and tests with the Rubber duck model.
  - **Claude (Anthropic)**: create a key in the Anthropic console. A Claude.ai
    subscription (Pro or Max) is not an API key; API use is billed separately
    through the console, where you add credit first.
  - **ChatGPT (OpenAI)**: create a key on the OpenAI platform under API keys.
    Add billing details or credit there before the key will answer.
  - **Gemini (Google)**: create a key in Google AI Studio with a Google
    account. A free tier is available, with stricter rate limits.
  - **DeepSeek**: create a key on the DeepSeek platform under API keys and top
    up credit there.
  - **OpenRouter**: one key gives access to models from many makers, including
    all of the above. Create a key on openrouter.ai and add credit; this is the
    easiest way to try different models without holding several accounts.
  - **Custom endpoint**: enter the base URL of any OpenAI-compatible endpoint
    yourself, such as a local Ollama server (for example
    `http://localhost:11434/v1`). Local endpoints usually need no key, and your
    text never leaves your machine.
- **Tools offered**: while it works, the Assistant can read scenes from your
  stories and hand back suggested edits and comments. Leave this on All tools for
  a large hosted model. Pick Fewer tools if your model is small or runs on your
  own machine: it is then offered only the three it needs most (read a scene,
  suggest an edit, leave a comment), and it stops sooner instead of retrying,
  which smaller models handle far more reliably.
- **Lookups per reply**: how many times the Assistant may look something up
  in your work (read a scene, check a character, run a search) before it has
  to answer. The default is 20. A question about a whole chapter needs one
  lookup per scene, so raise it if replies say they ran out of lookups. Lower
  it if your endpoint charges per request. It also applies to reviews, except
  that a review checking Spelling and grammar, Prose and style, or Entities
  and lore uses Lookups per review area instead when that gives it more. With
  Fewer tools picked, the Assistant gets half this number.
- **Lookups per review area**: how many lookups a review gets for each thing
  you tick to check (Spelling and grammar, Prose and style, Entities and
  lore). The default is 64, and you can pick from 16 to 100. A review that
  checks all three gets three times this number, up to 200. If a scene has more
  to note than that, the Assistant goes over it again with this number once
  per extra pass. A review uses Lookups per reply instead if that is higher.
  Raise it if reviews list scenes as stopped early; lower it if your endpoint
  charges per request. With Fewer tools picked, a review gets half.
- **Spend cap per background run**: the most one background review, summary
  update, pass suggesting details for the entries, or character arc may spend. Before
  each request to the model it works out what that request could cost with its
  reply at the longest allowed, and stops without sending it if that could take
  the run over the cap. It tells you how far it got and what it spent. If it
  stopped before it spent anything, or at a request that could cost more than
  the whole cap, raise the cap and then run it again: running it again as it is
  stops at the same place. A stopped summary update picks up where it left off when you run it
  again. To carry on with a review, either raise the cap and run it again, or run the same review again as it is: a run over the same
  scope (the same chapter, or the same whole story) skips the scenes the stopped
  run already read and starts from a fresh budget. Leave the box empty for no cap.
  This needs a price for the model, either one your endpoint publishes or one
  you typed in (see Prices, below); without a price the
  run says the cap could not be applied rather than stopping or ignoring it.
  See Usage and cost, under Usage below, for how requests are counted.
- **Warn above**: before a chapter or whole-story review starts, the review window
  shows what it will send and, where a price is known, what that costs. Above this
  figure it asks you to confirm again. Leave the box empty for the default of
  2.00.
- **Models per role**: pick which model handles each kind of help. Select Discover
  models to fill the lists from your endpoint, then choose one per role. The roles
  are Rubber duck (the side panel), Co-author (passages you can insert),
  Continuation (inline suggestions), Reviewer (suggested edits on a draft), and
  Background work (scene and chapter summaries, suggested entity details, the
  story recap, and the summary of a long conversation). Under each role's name is a suggested model for the provider you
  picked; see the list below. Roles with no model chosen fall back to the model
  you picked for Rubber duck. With Claude, a role uses its suggested model when
  neither it nor Rubber duck has one picked, so Test connection works as soon as
  the key is in. A universe or a story can choose its own models; see "Models for one universe or story" below. When the list is long, type part of a name in the filter box
  to narrow it; models you already picked always stay listed. If your endpoint
  publishes prices (OpenRouter does), each model shows what it costs per million
  tokens sent and received. Next to each role, Tune opens a window holding the
  rest of that role's settings, with the line beside the button saying what is
  set. Select Done to keep what you changed in the window, then press Save
  under Models per role to save it; until then the line beside the button
  ends in "(not saved)". If a box holds something that cannot be saved, such
  as extra settings that are not a JSON object, Done points at that box.
  Cancel, Escape, or a click outside asks before it discards your changes in
  the window.
- **Prices**: each model a role runs on gets two price boxes under
  the role list, next to its context window: dollars per million tokens sent
  (in) and received (out). Most providers, Claude and ChatGPT among them, do
  not report prices to Codex, so look them up on your provider's pricing page
  and type both in. Cost estimates, the review estimate, and the spend cap all
  need them. What you type is kept when you discover models again and is used
  instead of a price the endpoint reports. Leave both boxes empty to go back
  to what the endpoint reports. Check the boxes again when your provider
  changes its prices. If you fill only one of a model's two boxes, the rest of
  the form still saves and a message asks you to finish that price or empty
  both boxes. That price stays as you typed it, not saved yet. Press Save
  under Models per role to save prices, context windows and model picks. If
  you switch provider, or move a custom endpoint to another server, the prices
  you typed are cleared, so enter them again.
- **Can read images**: tick this beside a model that accepts pictures (most
  recent Claude, GPT and Gemini models do; many models you run yourself do
  not). The Assistant is then shown the images in your entries' galleries when
  it looks at one. With the box clear, it reads each image's caption and
  description instead. Some servers that run models themselves (Mistral
  models, for example) turn down a picture in the middle of a conversation; if
  that happens, the Assistant goes on with the caption and description. The
  list holds every model you use, also one picked only for a universe, a
  story or a single chat. If you
  switch provider, or move a custom endpoint to another server, these ticks
  are cleared, so tick them again for the new models.
- **Keep repeated text ready for** (Claude only): Claude charges much less for
  text it was sent a short while ago, such as your story notes going out again
  with each message. Normally it remembers that text for 5 minutes. Choose 1
  hour if you often pause longer than that between messages. With 1 hour, new
  text costs about twice the normal price the first time it is sent.
- **Context window**: how much text a model can take in one request, counted in
  tokens. Each model a role runs on gets a box under the role list.
  Discover models fills the number in when your endpoint reports one, and the
  number shows next to the model in the lists. Type your own number to override
  it; what you type is kept the next time you discover models. Empty the box to
  go back to the reported value. If you run the model yourself, enter the size
  you started the server with (llama.cpp calls this the context size), not the
  largest the model could handle: that setting is what actually applies.
  The window also sets how much the Assistant reads on each request: a bigger
  window lets Rubber duck keep more of your conversation, and lets Rubber duck
  and Co-author carry more of your world (characters, lore, notes) into each
  answer, up to a fixed limit that keeps the cost of a long conversation down.
  Without a number, they use a fixed default.
- **Thinking**: in a role's Tune window, a Thinking list with three settings. On asks the
  model to reason before it answers: noticeably better reviews and feedback, at
  the cost of more tokens and a slower reply. Off tells the endpoint to skip that
  step, which is what you want for Continuation, Co-author, and Background work,
  where waiting is worse than a slightly plainer answer. Default leaves your
  endpoint to do whatever it already does. On the Claude provider, Off does the
  same thing as Default: Claude models decide for themselves whether to think, so
  the setting only ever turns thinking on.
- **Temperature**: on any endpoint other than Claude, a role's Tune window has a
  temperature slider running from 0 to 2, with a box beside it for an exact
  figure. Lower keeps the model close to the most likely wording, which is what
  you want for the Reviewer (around 0.2) and for Background work, where the
  answer should stick to the text. Higher lets it wander, which can suit the
  Co-author. Tick "Use the endpoint default" to hand the setting back to your
  endpoint. The Claude API is driven by the thinking and effort settings instead,
  so no temperature slider shows there.
- **Longest reply**: the most a model may write in one go, counted in tokens, set
  in a role's Tune window with a slider and a box. Raise it for a role whose
  answers get cut off mid-sentence, or lower it to keep a model brief. The slider
  stops at the model's context window where that is known. Tick "Use the Codex
  default" to go back to the length Codex asks for, which suits most setups.
  Thinking counts toward this length, so the default is much larger for a role
  that may think: any role on the Claude provider, or one with Thinking on or
  an effort set. When Background work may think, its short tasks (summaries,
  character arcs, suggested details) also get the full default, so they can use
  more tokens. Set its Longest reply yourself to keep them smaller. If a review
  fails because a reply was cut off, raise the Reviewer's Longest reply or lower
  its effort. If a character arc or a pass of suggested details fails the same
  way, do the same for Background work.
- **Let the assistant search the web (Claude only)**: off unless you turn it on.
  With it on, Claude may look things up when it reviews your work or answers you
  in the side panel, in a universe you have marked as an established setting,
  to check your draft against a published world's canon. A review with Fact
  queries ticked may also search in any other universe, to check real-world
  facts. Inline suggestions, drafting, and the summaries the Background work
  role keeps never search; a chapter or whole-story review can. The search runs on Anthropic's servers,
  not yours, and the results come back as part of Claude's answer; Codex itself
  still only ever talks to the endpoint you configured. Anthropic bills you for
  the searches. See [writing in an established setting](/docs/established-settings)
  for what this helps with and what it does not.
- **Extra request settings**: some endpoints take settings Codex has no box for,
  and each server spells them its own way. The box under Endpoint holds JSON that
  is sent with every request, for example `{"top_p": 0.9}`. Each role's Tune
  window has a box of its own too, laid over the endpoint one, for when a single
  role needs something different, such as a switch that turns reasoning off for
  the Reviewer. Check
  your server's documentation for what it accepts, and leave both empty if you are
  not sure: nothing here is needed for a normal setup. Test connection sends what
  a Rubber duck request would send, so it checks the endpoint settings and that
  role's own together. Codex sets the model,
  messages, tools, reply length, and streaming itself, so those cannot be
  overridden. When a spend cap is set, background work and drafts also leave out
  any setting here that changes how long a reply can be or asks for several
  replies at once, so the cap holds. This does not show on the Claude provider, which is driven by the
  thinking and effort settings instead.
- **Effort (Claude only)**: with the Claude provider, a role's Tune window also
  has an effort list. Effort sets how hard the model works on each request, from low (fast and
  cheap) to max (thorough and expensive). Current Claude models always think a
  little, so effort is how you keep a role quick. Left on the Codex default,
  on a current Claude model, Continuation and Background work run at low, Rubber duck and Co-author at
  medium, and the Reviewer at high, which suits most writers. On older or
  unrecognised Claude models the list shows "Endpoint default" instead, and no
  effort is sent unless you pick one. Not every model
  accepts every level ("xhigh" needs a recent Opus model, and small models may
  reject effort entirely); if a request starts failing after a change here, clear
  the effort for that role.
- **Usage**: the requests the Assistant sends, and what they cost, are on the
  Usage page of your account. See Usage, below.

Your words are sent only to the endpoint you set here.

### Which model to pick for each role

The roles want different things, so a single model for all five is rarely the
best you can do. Continuation and Background work want speed above
all: Continuation runs while you type, and a suggestion that arrives after you
have written the next line is worthless, while Background work runs summaries,
entity details, and recaps in bulk. The Reviewer wants the strongest model you
can run, since it reads a whole draft and has to be right about what it quotes.
Rubber duck and Co-author sit in between: pick a model whose writing you enjoy.

What that means on each provider, for the fast roles, the in-between roles, and
the Reviewer in that order:

- **Claude**: Claude Haiku 5.5, Claude Sonnet 5.5, Claude Opus 5.5.
- **ChatGPT, Gemini, DeepSeek, and OpenRouter**: a small, fast, low-cost
  model for the fast roles (names often include mini, lite, or flash), a
  mid-sized general model that writes well for the in-between roles, and the
  most capable model you can afford for the Reviewer.
- **Your own machine**: Qwen3 30B A3B (a mixture-of-experts model) for the fast
  and in-between roles, and Qwen3 32B (a dense model) for the Reviewer.

Providers other than Claude rename their models often, so select Discover
models and pick the newest one of the kind described.

Turn thinking off for Continuation and Background work. For the Reviewer, set a
low temperature so it quotes your text faithfully instead of paraphrasing it;
thinking is worth turning on if you can afford the wait. On Claude, the Codex
default effort already does this for you, so there is nothing to change.

On your own machine, search for "MoE instruct GGUF" to find mixture-of-experts
models. They hold many parameters but use only a small slice of them per word,
so they answer far faster than their size suggests, as long as they fit in
memory. A dense model (search for "32B instruct GGUF") uses every parameter for
every word: slower than a mixture-of-experts model of the same size, but
steadier at close reading.

### Models for one universe or story

A universe or a story can use different models from your account. For example,
you can give one long story a model that takes more text at once.

1. Open the universe's settings, or the story's settings, and select
   "Assistant". The section shows once the Assistant is set up on your account
   page.
2. For each kind of work, choose a model, or leave the row on "Default". A
   "Default" row names the model it will use.
3. Your choice saves as soon as you make it.

The most specific choice is used: the story's, then the universe's, then your
account's. Work that covers a whole universe, such as a universe chat, `/enrich`
or a character arc, uses the universe's models. To go back, set the row to
"Default" again.

The other settings for a kind of work (reply length, temperature, thinking),
prices and context windows stay the ones on this page. A model you choose for a
universe or story gets its own "Context window" and "Prices" boxes above, so you
can fill them in when your endpoint does not report them. If you switch provider,
the choices on your universes and stories, and the models picked for single
chats, are cleared along with your account's, since they name the old provider's
models.

### Embeddings

An embeddings model turns a passage of your writing into a list of numbers that
stands for what it means, so passages about the same thing end up close together
even when they use different words. It is a separate model from the one that
writes replies, with its own provider and key, so you can use it with any
Assistant provider, Claude included. Embeddings are off until you turn them on.
They stay off while the Assistant's kill switch is on, and a story you turned
the Assistant off for is never sent.

1. Under Embeddings on the Assistant page, pick a provider. For OpenAI or Voyage
   AI, paste an API key from that provider; the link under the picker takes you
   to the right page. For a model on your own machine, pick Custom endpoint and
   enter the server's base URL. The new base URL is used once you leave the box.
   The rest of the form waits while the provider or base URL changes. Save or
   discard your other changes under Embeddings first.
2. Type the model's name exactly as your provider lists it.
3. Enter its price in dollars per million tokens, from your provider's pricing
   page, or 0 for a model on your own machine. The spend cap needs a price to
   count these requests.
4. Select Test embeddings. It saves what you typed, sends one short sentence,
   and tells you how many numbers each passage becomes.
5. Turn on "Use embeddings" and press Save.

"Index universes automatically", under "Use embeddings", lets Codex index your
universes without you selecting Index for each one (see Search index below).
It is on when you set up embeddings for the first time. If you set them up
before this setting was added, it starts off: turn it on and press Save to
use it.

Models that work well, as a place to start:

- **OpenAI**: `text-embedding-3-small`, cheap and good enough for most books.
- **Voyage AI**: `voyage-3.5`.
- **Ollama** (`http://localhost:11434/v1`): run `ollama pull nomic-embed-text`
  first, then use `nomic-embed-text`.
- **LM Studio** (`http://localhost:1234/v1`): download an embeddings model such
  as Nomic Embed Text v1.5 in LM Studio, load it, and use the name LM Studio
  shows for it.

Providers rename and replace their models, so check their own lists for a newer
one of the same kind. Each request shows under Embeddings on the Usage page
(see Usage, below). A saved key is only ever sent to the provider or server you
saved it for. If you change the provider, or move a custom endpoint to another
address, the key is not used there: enter that server's key if it needs one. Go
back and the saved key works again, unless you entered a new one meanwhile. The
same server under another address, such as `127.0.0.1` in place of `localhost`,
counts as another server. A new provider also clears the model name, and Codex
asks first. If a key you just typed is still in its box when you change the
provider or base URL, the question says the key is for the settings shown, not
for the new ones. Switching from Custom endpoint to a provider and back on the
same page fills in the custom base URL you had. Changing the provider or the
server clears the price you typed, and so does changing the model: enter the
new model's price after changing the model. If you clear the base URL box,
embeddings stop until you enter one again. Your key and your search index are
kept. OpenAI and Voyage AI need a saved key before embeddings run.

### Search index

Once embeddings are on, the Search index list under Embeddings shows each
universe you have stories in.

With "Index universes automatically" on, Codex indexes a universe on its own
once embeddings are on and fully set up, and the universe has scene text: right
after you import a story into it, and otherwise within about five minutes of
its first scene text, or of you turning the setting on for universes you
already have. It does this once per universe, and it shows in "Background
jobs" with Stop like any other indexing. It skips stories you turned the
Assistant off for and anything in the trash. With the setting off, nothing is
indexed until you select Index.

A universe large enough that indexing it would send more than about 50,000
tokens is not started on its own: it reads "Nothing indexed yet", and selecting
Index shows the estimate before anything is sent. The limit also applies to
the smaller universes waiting for their first index at one time: when together
they would send more than about 50,000 tokens, none of them starts on its own.
They read "Waiting for you": select Index next to each one you want. Codex looks at
them again once a universe joins or leaves that group, for example when another
universe gets its first scene text or you index one of them, and indexes the
rest on its own if they are then under that amount.

If you stop an automatic index, change your embeddings settings while it runs,
or turn the setting off before it starts, the universe reads "Not finished", or
"Nothing indexed yet" when it stopped before indexing any scene. Select Continue
(or Index, when nothing is indexed yet) to carry on. If you delete a universe's index, it reads "It will not be indexed
on its own": it is not indexed again until you select Index. An index you
deleted before "Index universes automatically" was added is not remembered
this way, so turning the setting on indexes that universe again. Delete its
index again afterwards if you do not want it.

To index a universe yourself, or to carry on one that stopped:

1. Select Index next to a universe. For a large one you first see how many
   scenes it covers, roughly how many tokens that sends, and the cost when you
   entered a price. Select Index to go ahead or Cancel to stop. If you change
   the embeddings model, server or price meanwhile, the question closes: select
   Index again to see the new estimate.
2. Indexing runs in the background. "Background jobs" in the top bar shows it,
   with Stop to end it early. If you change the embeddings model, server or
   price while it runs, it stops: select Continue to see the new estimate and
   index the rest.
3. When it finishes, the universe reads "Up to date". From then on, a scene you
   change is indexed again within a few minutes, and usually only the passages
   you changed are sent.

You can also index a universe from its own page. Open the universe's settings
and find Search index under Details. A label shows how the index stands:

- **Indexed**: the universe can be searched by meaning.
- **Indexing**: indexing is running now.
- **Partly indexed**: indexing stopped before it finished.
- **Out of date**: it was indexed with another embeddings model or server, so
  it cannot be searched until you index it again.
- **Waiting for you**: it was not indexed on its own because of its size.
- **Not indexed** or **Index deleted**: nothing is indexed.

A line under the label says how many scenes are done. Select Index, Continue
when it is partly done, or Index again when it is out of date. It works the
same as here: a large universe shows the estimate first, and indexing stops at
your spend cap for background work. Search index shows there only while the
Assistant and embeddings are on, and only when at least one of your stories in
the universe has the Assistant on.

Once a universe is up to date, you can search it by meaning: press Ctrl+K in
that universe or one of its stories and select **Meaning** next to the search
box. See [jumping around](/docs/getting-started#jumping-around).

Once a universe is up to date, "Suggest details with the Assistant" on an entry
there also reads passages that describe the entry without naming it. See
Planning for how that works.

The index covers your own stories in the universe. Scenes in the trash, and
stories you turned the Assistant off for, are left out. If indexing stops early,
at your spend cap for background work or because the endpoint failed, the list
shows how many scenes are done; select Continue to carry on from there. The same
happens when a change would send as much as a large first index, such as a long
story pasted or imported into the universe, or a find and replace that changes
many scenes, so you see the estimate first. A universe that reads "Up to date"
also stops this way when your embeddings endpoint refuses a change, for example
after your key was revoked: check your embeddings settings and select Test
embeddings, then select Continue. If your server is only busy or unreachable for
a while, the change is tried again a few minutes later. If you change your
embeddings model or server, each universe reads "Indexed with another embeddings
model or server" and is not searched until you select Index again, since
passages made with the old one cannot be searched with the new one. Changing the
model or the server also stops any indexing that is running, and the save
message says so. Changing the price stops indexing you started with Index or
Continue, as in step 2. Turning the Assistant off with the kill switch stops all
indexing at once. Any change that leaves embeddings without something they
need, such as turning them off or clearing the base URL, the model name, or a
key the provider needs, also stops indexing, and the save message says so.
Nothing is deleted when you change: go back to the old model and server and the
index is up to date again, as long as you did not start indexing that universe
with the new one. If indexing stops before the end, the universe reads "Not
finished": select Continue.
Delete index stops any indexing that is running and deletes what was indexed for
that universe. A universe you indexed stays in the list after you turn
embeddings off, so you can still delete its index. Indexing never changes your
writing, and the index is not part of an export: deleting a scene, story,
universe or your account deletes its index too.

While a universe reads "Up to date", the Assistant can look through it for
passages by what they are about, not only by the words in them. Ask it, for
example, "find the scenes where someone lies to protect a friend". Apps you
connected can do the same (see [Connecting an app](/docs/connecting-apps)). Each
search sends your question, not your writing, to your embeddings model, and
shows under Embeddings on the Usage page. The Assistant only offers
this in a universe that reads "Up to date".

## Voice

Codex can read your writing aloud. The Voice section sets up the voice it uses.
It does not depend on the Assistant: it works the same with the Assistant on or
off.

Your device's own voice needs no setup and costs nothing. To use voices from a
voice service instead, such as ones you made yourself on ElevenLabs, connect the
service with your own API key. The text you listen to is then sent to that
service, and the service charges you for it. You can also use a voice server
you run yourself (see below).

- **Voice service**: pick the service, or "None" to use only your device's
  voice. Switching to another service, or to None, clears the saved key, the
  default voice, the model and format, and the price, so you are asked first.
  The spend cap stays.
- **API key**: get one from the service (the link under the box goes to the
  right page) and paste it in. It is kept encrypted and is never shown again;
  the box says when a key is saved. Leave it blank to keep the saved key.
- **Test connection**: saves your changes, then asks the service for your
  voices. If it works, it says how many it found and lists them under Default
  voice. If not, it says what went wrong, for example that the key was not
  accepted.
- **Default voice**: the voice that reads your writing. Pick Device voice to
  use your device's own voice, or one of the voices Test connection found,
  including voices you cloned on the service. Which of your device's voices
  it uses is picked in the player on each device (see
  [Listening to a scene](/docs/editor)). With a service voice here, the player
  starts with it, and you can still pick a device voice there. A universe or a
  story can use another voice: pick it under Voice in the universe's or the
  story's settings.
- **Model** and **Audio format**: leave them empty for the defaults
  (eleven_multilingual_v2 and mp3_44100_64 on ElevenLabs). To use another,
  type its name as the service writes it, or pick one from the suggestions.
  Higher quality formats may need a paid plan with the service.
- **Price per 1,000 characters**: what your plan charges, in US dollars. Look
  it up on the service's pricing page. Every character counts, spaces and
  punctuation included. Leave it empty if you do not know it and have no
  spend cap. For a server that costs nothing, enter 0.
- **Monthly spend cap**: the most listening may cost in one calendar month,
  in US dollars. Before each paragraph is sent, Codex adds its cost to what
  listening has cost so far this month, and the player stops instead of going
  over. The month starts on the 1st in your own time zone. It needs a price:
  while a cap is set and the price is empty, nothing new is read in a service
  voice and narrating is not offered, until you enter a price or empty the
  cap; the page shows a warning under the cap while this is so. Switching to
  another service or server clears the price (the prompt says the cap stays),
  so enter the new one afterwards. The cap counts only what was read while a
  price was set: characters read with the price empty are counted but cost
  nothing toward it. A paragraph counts once it has been sent to the service,
  even if you stop before its audio arrives. It is separate from the Assistant's
  spend cap, and voice costs are not counted against the Assistant's. Leave it
  empty for no cap. With a price set, enter 0 to stop anything new being
  read in a service voice; paragraphs already saved still play. Under the cap, the page shows
  how many characters you have listened to this month and, with a price set,
  about what they cost. Each request to the service is listed under Voice on
  the Usage page (see Usage, below).

Where the server has file storage, each paragraph you listen to in a service
voice is saved, so listening to it again costs nothing (see
[Listening to a scene](/docs/editor)). The person who runs your Codex may set
a limit on how much saved audio each writer can have. Once you reach it,
listening still works, but new paragraphs are not saved and the player tells
you so. Saved audio you have not played for 90 days is cleared, which makes
room again, and the person who runs your Codex can raise the limit.

### Using your own voice server

Pick "OpenAI-compatible speech server" to use any server that takes the same
requests as OpenAI's speech service. That includes OpenAI itself and many voice
servers you can run on your own computer or network, such as Kokoro-FastAPI,
Speaches, LocalAI or openedai-speech. With a server on your own machine, your
writing never leaves it, and listening costs nothing.

- **Base URL**: the server's address, for example `http://localhost:8880/v1`
  for a server on the same machine as Codex, or `https://api.openai.com/v1` for
  OpenAI. Your server's own documentation gives its address and port. The
  address is used once you leave the box. Moving to another server (another
  address, port or path) clears the saved key, the default voice, the model and
  format, and the price, so you are asked first.
- **API key**: many servers you run yourself need none, so leave it blank.
  Enter one if your server asks for it. OpenAI always needs one.
- **Default voice**: type the voice's name as your server writes it. If the
  server can list its voices, Test connection fills in suggestions as you type.
  Leave it empty to use your device's voice.
- **Model**: leave it empty for `tts-1`, which most servers accept, or type
  the name your server gives.
- **Audio format**: mp3 works everywhere. Not every server takes every format.
- **Test connection**: saves your changes, asks the server for its voices,
  then has it read one short sample. It tells you how many voices it found (or
  that the server does not list them), whether the server sends audio while it
  is still making it or only once each paragraph is ready, and whether it takes
  the format you picked. The sample counts toward your monthly spend cap like
  any listening (on OpenAI it costs a fraction of a cent), and none is read
  once the cap is reached, or while a cap is set and the price is empty. The voice lists on universe and story settings
  only ask for the voices and never read a sample.

To read with a voice of your own, such as a cloned voice, create it with the
server's own tools first, then type its name under Default voice. Codex only
uses the name.

If Test connection says Codex is not allowed to connect to your server, the
server is on a private or local network, which Codex blocks unless the site
admin allows it. The message names the address to ask your site admin to
allow. If you run Codex yourself, see [Running Codex yourself](/docs/selfhosting).

## Display

Display is under Appearance in the sidebar. Under Theme and accent, choose a light, warm, or dark
theme, or follow your system, and pick an accent colour from the swatches or a
custom one. The warm theme is a softer, sunlit
version of the light one. When you follow your system, two extra choices let you
set which theme is used while your system is light and which is used while it is
dark. The change applies across the app right away.

Buttons and links use a darker shade of your accent so they stay readable. If
you pick a custom colour that is too light or too dark to read in some themes,
a note under the swatches says so and suggests a darker or lighter one.

Under Library, choose how the library page shows your stories: Covers shows each
story as a book cover, No covers shows the same cards without the cover, and
Table lists your stories in rows with their status, word count, chapters, and
when you last changed anything in them. The switch above the stories on the library page
changes the same setting.

## Editor

Editor is under Appearance in the sidebar. It sets how the writing area works,
as your personal defaults.

- **Writing appearance**: the font and line spacing of the writing area. Choose
  Custom for the font and type the name of a font installed on your device; if it
  is not found, the default writing font is used. Choose Custom for line spacing
  to set the line height in centimetres. This is separate from Page setup, so you
  can write in one font on screen and export in another.
- **Editor behaviour**: turn entity autocomplete on or off, show or hide the
  scene marks in the continuous view, show or hide the writing streak, and set
  spell-check and its language. A story or universe with a language set in its
  details uses that language instead. There is also a choice between the
  markdown editor and the softer rich editing surface.
- **Daily word goal**: a daily word target. A universe's Insights page shows how
  close you are to it. Leave it blank for no goal.

## Notifications

What reaches you, and where: the bell in the top bar, email, both, or neither,
for each kind of event. Emails arrive batched, so a busy hour sends one message.

## Connected apps

An AI app you already use can read your writing in Codex and leave suggestions
for you. It can never delete or publish your text. It only changes your text
when you accept one of its suggestions, or, if you allow it, when you accept
one on the app's own card. Nothing can connect until you turn this on. For a walk through connecting an app for the first
time, and what to do when it does not work, see
[Connecting an app](/docs/connecting-apps).

To connect an app:

1. Open Connected apps. Under "Allow other apps to connect", type your
   password, and the code from your authenticator app if you use two-factor
   authentication, then select "Turn on access for apps".
2. Copy the address shown under "Address to give the app".
3. In the app, add a custom connector (some apps call it a remote MCP server)
   and paste the address.
4. The app opens a Codex page. Sign in if asked, check the name and the web
   address of the app, choose what it may do, and select Allow. Select "Do not
   allow" if you did not start this yourself.

What you can allow:

- **Read your writing**: your universes, stories, scenes and entries. This is
  always included. A story where you have turned the Assistant off stays hidden
  from apps too.
- **Leave suggestions and comments**: suggested edits and comments that wait for
  you in Review, where you accept or reject each one. The app can also suggest
  a character, place or lore entry your universe does not have yet, propose
  splitting a scene in two, and hand you a draft it wrote for a scene. None of
  these changes your writing until you say so.
- **Let you accept its suggestions in the app**: off unless you tick it, and
  only with suggestions ticked. The app shows a card where you accept, reword or
  skip its edits without opening Codex. Codex cannot check that you pressed
  Accept, so an app that misuses this could change any of your text: tick it
  only for an app you trust. See
  [Work through a note in the app](/docs/connecting-apps#work-through-a-note-in-the-app).

Where to find what an app left:

- Suggested edits and comments are in the story's Review.
- Suggested entries and proposed scene splits are in the universe's settings,
  under Suggestions. Select Accept to add an entry or Dismiss to drop it, and
  "Split here" to split a scene or Dismiss to leave it whole. See
  [Planning your world](/docs/planning).
- A draft waits on its scene. Open the scene and select the Assistant tab on
  the right to read it, change it, and keep or discard it, the same way as a
  draft from the Assistant. The card says which app wrote it. A scene holds
  one waiting draft at a time, so an app cannot leave another until you have
  decided.

Suggested edits, suggested entries and proposed splits are not part of your
export. What you accepted or kept is, because it is then part of your writing.
Review comments and waiting drafts are in the export of your whole account (see
[Security](/docs/security)), but not in a story's own export. Importing a story
folder from that export brings its waiting drafts back, but not its review
comments.

A connected app is also given ready-made prompts for the work the Assistant
does in Codex: review, copyedit, continuity review, pattern pass, write,
rewrite, draft, draft a chapter, catch me up, a character or place sheet, and
search. Where an app shows them depends on the app; look for a list of prompts
or commands from Codex, pick one, and fill in what it asks for. You can also
ask the app in your own words.

"Apps with access" lists every connected app with what it may do and when it
was last used. Select Disconnect to stop one at once. Turning off "Allow other
apps to connect" disconnects them all, and so does changing or resetting your
password. Turning it off does not ask for your password; turning it on again
does. To use an app again afterwards, connect it again.

### Personal access tokens

Most apps connect by opening a Codex page where you allow them. A script or
tool of your own that cannot open that page can use a personal access token
instead. A token works like a password for the address under "Address to give
the app", so treat it like one.

To make a token:

1. Open Connected apps and make sure "Allow other apps to connect" is on. If
   it is off, turn it on with your password as described above.
2. Under "Personal access tokens", type a name for the tool that will use it.
   Suggestions and comments left with the token are shown under this name.
3. Leave "Leave suggestions and comments" ticked if the tool should be able to
   leave them, or untick it to let the tool read only. Tick "Let you accept its
   suggestions in the app" only if the tool can show you its notes to accept
   and you trust it: a tool with this ticked can accept its own edits itself, with any wording. It can
   be ticked only while "Leave suggestions and comments" is ticked. See
   [Connecting an app](/docs/connecting-apps).
4. Choose how long the token lasts. It stops working after that, and you make
   a new one.
5. Type your password, and the code from your authenticator app if you use
   two-factor authentication, then select "Create token". Each code works
   once. If you have just used one to turn access on, wait for the app to show
   the next.
6. Copy the token and store it somewhere safe. It is shown once and cannot be
   shown again.

In your tool, give the address as the server and send the token as a bearer
token.

The list shows each token with what it may do, when it expires and when it was
last used. Select Revoke to stop one at once. If you lose a token or think
someone else has it, revoke it and make a new one. Turning off "Allow other
apps to connect" revokes every token, and so does changing or resetting your
password.

## Page setup

How print and PDF output is typeset: page size, margins, font, paragraph style,
line spacing, default text alignment, and scene-break text. For the font, choose
Custom and type the name of a font installed on the reading device; if it is not
found, the default font is used. For line spacing, choose Custom to set the line
height in centimetres. The default text alignment applies to paragraphs that do
not carry their own alignment marker, and also shows while you write.

These are your defaults. Any single story can set its own and fall back to these
with a "use my account setting" option.

## Activity

Activity has two lists.

**Changes and moves** lists, newest first, what happened to your work in the
last 90 days besides your own typing:

- A change someone else made that you accepted: an edit from the Assistant, a
  connected app, or a reviewer; a draft from the Assistant or an app that you
  kept; an entry you added from a suggestion; a scene split you confirmed; or a
  suggestion from the Assistant you added to a character, place, or lore entry.
  The row names who made the change: the Assistant, the app, or the reviewer.
  Several edits from the same source to the same item, each within 10 minutes
  of the last, share one row that says how many you accepted.
- What you deleted, moved to the trash, restored from the trash, deleted for
  good, merged, renamed, or moved: scenes, chapters, notes, stories, series, and
  universes, and renames of characters, places, and lore entries. A rename shows
  the old name. A move shows where the item went: another chapter, its new
  place in a chapter, the story's list of chapters, or a series, or that a
  story left its series. Giving an untitled chapter a role, such as Prologue,
  shows as a rename. Giving an untitled scene or note its first title does not.
  A merged scene names the scene it was merged into.
  Renaming an item several times within a few minutes shows as one rename.

Each row shows the item's name as it was then, the story or universe it was in,
and when it happened. Select a name to open the item, if it is still there. The
list never holds any of your text, and only you can see it.

**Your writing** lists what you changed in the last 30 days, newest day first.
Each row is a scene, note, character, place, or lore entry whose word count
changed that day, with the story or universe it belongs to and how many words it
gained or lost over the day. The first time an item is saved, such as an
imported scene you edit for the first time, the row shows its word count
instead. Select a name to open it; its History tab has every saved version.
Scenes you moved to the trash, items you deleted, and items in a story or
universe you moved to the trash are left out. Days follow your device's time
zone. Saves a minute or two apart are kept as one version, so a save just before
midnight can count toward the next day. Splitting a scene shows as words removed
from it and a first save of the new scene, and merging shows as words added to
the scene you keep.

Each list has its own Newer and Older buttons.

## Usage

Usage lists every request Codex sends to your models and to your voice
service, with the tokens or characters each one counted. Only counts are kept;
the text itself is never stored. The page has one list for each kind of
request:

- **Assistant**: every request the Assistant sends to your endpoint, with what
  it was for (chat, a review, a summary, and so on), the model, and the tokens
  sent and received.
- **Embeddings**: every request sent to your embeddings model, to build or keep
  up a search index or to search by meaning. These show "Embeddings" and the
  tokens sent.
- **Voice**: every paragraph sent to your voice service to be read aloud,
  when you listen in a service voice or narrate a chapter or story. These show
  "Read aloud", the model and the characters sent. A row says "estimated" when
  the service did not report its own count. Saved audio you play again is not sent,
  so it is not listed. Reading with your device's voice sends nothing and is
  not listed either.

Each list starts with a total for the last 30 days. When a model has a price
(see Prices and Embeddings, under Assistant above), the total and each request
show an estimated cost too. A voice request is priced at the price per 1,000
characters set under Voice when it was read; one read with no price set shows
no cost. A list shows 50 requests at a time; use Older and
Newer to page through the rest.

### Usage and cost

- **Estimated rows**: with the Claude provider, when a request fails, or you
  stop it, before the endpoint reports its token counts, Codex estimates them
  from what had arrived. The same happens when a web search's results are not
  included in the counts the endpoint reports. Those rows say "estimated", and
  the 30-day total says how many it includes. A request you stopped can cost more than its estimate.
  With other providers, a stopped or failed chat reply shows "token counts
  not reported", and a failed background request is not listed.
- **Spend cap**: a request that fails partway is counted from what had
  arrived, or at its reply limit if its thinking was not shown, and the run's
  notice marks the amount as estimated. If the endpoint leaves out the
  token counts for any request, that request cannot be priced, and the run says
  the cap could not be fully applied.
- **Cached context**: most providers cache repeated context (your world
  details, earlier turns) and bill it far cheaper on reuse. With the Claude
  provider, text sent for the first time is billed a little higher so it can
  be reused. The cost in the list and the spend cap count reused text at the
  rate the provider publishes: a tenth of the price on Claude, about a quarter on
  Gemini and DeepSeek, and half on ChatGPT. Some models charge less than that, so
  the cost shown can run a little above what you were charged. With OpenRouter,
  reused text is counted at the price OpenRouter lists for the model, when
  you use the prices it reports. With a custom endpoint, or a price you typed
  yourself on OpenRouter, reused text is counted at the full price, so the
  cost shown can run well above what you were charged, and a spend cap can
  stop well before the figure you set. First-time text is counted at Claude's
  higher rate. Requests made before
  Codex kept those counts are priced with every token sent at the plain price.
  Reused text in each request is counted at the rate of the provider it was
  sent to (requests made before Codex kept the provider use your current
  provider's rate). Each request keeps the price its model had when it was
  sent, so a later price change or provider switch does not change its cost.
  Requests made before Codex kept the price, or sent while their model had
  no price, use your current price list, so after you switch provider they
  may show no cost or a different one.
  The estimate shown before a review counts each scene's first read, and the
  passes over the whole story, at the higher first-time rate.
- **Web searches**: with the Claude provider, the list shows how many web
  searches a request ran. The search results count as tokens like the rest of
  the request, and the spend cap allows for the most a request's searches could
  add before it sends one. That allowance is several times the size of the
  request itself, so with a low cap a review can stop before it reads its
  first scene; raise the cap or turn web search off if that happens. The
  estimate shown before a review leaves searches out, and says so when web
  search is on. Claude also charges a fee for each search on top of tokens
  (10 dollars per 1,000 searches). The cost shown includes it, and the spend
  cap sets aside the fee for the most searches a request can make. Part of
  the room it keeps is a set amount for each search's results, and a search
  can bring back more than that, so a run that searches can end over the
  cap.

## Limits on your account

The person who runs your Codex can set limits on how many universes and stories
your account can have, how much space your uploaded images can take, and how
large one image can be (never more than 10 MB). If you reach one, Codex tells
you which limit it is and does not make the new universe or story, restore it
from the trash, or store the image. To go past a limit,
ask the admin of your site to raise it.

Universes and stories in the trash do not count toward the limits, so moving
one to the trash makes room. Restoring it counts again. If restoring one would
take you past a limit, it stays in the trash and is still deleted for good when
its days run out, so move another one to the trash first or ask the admin to
raise the limit. Text never counts.

Before a picture uploads, Codex shrinks one wider or taller than 2560 pixels
to that size, so it takes less space. A picture over your per-image limit is
saved again at lower quality, and then at a smaller size, until it fits. A
PNG, such as a screenshot, stays a PNG unless a WebP copy would be much
smaller; other pictures are saved as WebP. Pictures that already fit, animated
pictures such as GIFs, and ones that come out no smaller upload as they are.
A picture that still does not fit is refused. This applies to pictures you upload: pictures in your text, covers,
avatars and badges. Pictures inside a story file you import are not shrunk, so
one over your per-image limit is skipped and the rest of the story imports.

Images count until they are deleted. Replacing your avatar, a badge or a
story's cover does not delete the old image straight away: it keeps counting
until nothing uses it and the daily check below deletes it. A saved draft or a
published edition that still shows the old image keeps it in use, so it keeps
counting for as long as that draft or edition does. You can still make the
swap when you are at your storage limit, so your usage can read above the
limit until the old image is deleted. The swap has to be a direct replace:
choose the new picture in place of the old one. Removing the old picture first
and then uploading a new one counts as a new upload, which has to fit under
the limit. Until the old image is deleted, it still counts, so a later upload
or swap goes through only if it fits under the limit with the old image
counted.

Images in your text, covers, avatars and badges are freed once nothing uses
them any more. Codex checks once a day. The first time it finds that no scene,
note, entry, profile, saved draft, published edition or saved version in a
history shows an image, it notes the date and keeps the image. If the image
is still unused 30 days later, it is deleted. If you use it again in the
meantime, even only for a moment before you take it out again, the countdown
is cancelled, and the 30 days start over the next time a daily check finds it
unused. An image is also always kept for 30 days after you add it, used or not. Taking an image
out of a scene usually does not free it, because the scene's history still
holds the older text with the image in it.

After you delete a story for good, the next daily check starts those 30 days
for the images only that story used, including its cover. An image another
story still shows is kept. Deleting a universe for good starts those 30 days at
once for every image in it. The daily check then deletes each one that is still
unused 30 days later and was added more than 30 days ago. An image a story in another
universe still shows is kept. Moving a story or universe to the trash is not
enough; its images are kept until the trash is emptied.

## Getting your work out

The Security section has two ways to take your work with you. Export prepares a
single zip of everything you own: every universe, story, scene, entity, note,
and uploaded image, gallery images included, all as markdown. It is built in
the background and appears ready to download a moment later (a bell
notification tells you when). Review comments are in the zip. Suggested edits
that are still waiting are not, nor are suggested entries, proposed scene
splits, drafts you have not kept, versions kept in History because they changed
in another window and were not saved, your activity log, or saved audio from
listening with a voice service. Delete removes your account and everything in
it. See [keeping your account secure](/docs/security) for both.
