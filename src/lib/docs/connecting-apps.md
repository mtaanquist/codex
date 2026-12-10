# Connecting an app

If you already use an AI app, such as Claude, you can connect it to Codex. The app can then read your stories and your world, and leave suggestions and comments for you. You stay in charge: a connected app can never delete or publish your writing, and it only changes your text when you accept one of its suggestions, or, if you allow it, when you accept one on the app's own card. Unless you let it accept its suggestions in the app, everything it leaves waits for you to accept or turn down.

Connecting an app is separate from the Assistant inside Codex. You do not need to set up the Assistant to connect an app, and connecting an app does not change how the Assistant works.

## Before you start

You need two things:

- An app that can add a custom connector. Some apps call this a remote MCP server. Claude on the web and the Claude desktop app both can; check your app's settings if you are not sure.
- A Codex that the app can reach. If you sign in to Codex at a normal web address that starts with `https://`, you are set. If you run Codex only on your own computer, an app that runs on the internet cannot reach it; see "If the app cannot connect" below.

## Connect the app

1. In Codex, open the account menu at the top right and select Account settings, then Connected apps.
2. Under "Allow other apps to connect", type your password (or select "Confirm with" at the top of the page if you sign in with an outside provider), and the code from your authenticator app if you use two-factor authentication, then select "Turn on access for apps". Nothing can connect while this is off.
3. Select Copy next to "Address to give the app".
4. In your app, open its settings and find where connectors are added. Choose to add a custom connector, give it a name such as Codex, and paste the address. In Claude this is under Settings, then Connectors. The names of these menus differ between apps and change over time.
5. The app opens a Codex page in your browser. Sign in if you are asked to.
6. Check the name and the web address of the app shown on the page. For an app on your own computer, the page says that the app runs on this computer and shows no address. If you did not start this yourself, select "Do not allow".
7. Choose what the app may do, then select Allow.

The app is now connected. You are sent back to it, and it appears under "Apps with access" in Codex.

## What an app may do

You choose this on the page where you allow the app:

- **Read your writing.** Your universes, stories, scenes, characters, places and lore. This is always included. That includes the images in your entries' galleries, with their captions and descriptions; an app that can read images sees the pictures. The app also sees each story's language, its Assistant preferences and style sheet, your notes for the Assistant, and the series it is in with its book number. When the app works on a book of a series, it is told to treat the earlier books as what has already happened and to leave the later books out of it. A story where you have turned the Assistant off stays hidden from apps too, and so does anything in the trash. If a universe is indexed for search (see "Search index" in [Your account](/docs/account)), the app can also look there for passages by what they are about, in the whole universe, in one series, or only in the books of a series that come before a given book. Each such search sends the app's question to your own embeddings model, so it shows on the Usage page of your account and costs what your provider charges.
- **Leave suggestions and comments.** The app can add suggested edits and comments, suggest a character, place or lore entry your universe does not have yet, propose splitting a scene in two, and hand you a draft it wrote for a scene. Each of these waits for you to accept or turn down. Untick this if you want the app to read only.
- **Let you accept its suggestions in the app.** This is off unless you tick it, and you can tick it only while "Leave suggestions and comments" is ticked. The app can then show you a card where you work through the edits of one of its notes and accept them without opening Codex. See "Work through a note in the app" below.

No app can delete anything, publish a story, or see another person's writing. An edit only changes your text when it is accepted, in Codex or with Accept on the app's card. If you tick "Let you accept its suggestions in the app", the app itself must keep that button for you alone, so tick it only for an app you trust (see below). The same goes for a token with it ticked.

## Ask the app to do something

Talk to the app the way you normally do, and mention Codex. For example:

- "Read chapter two of my story in Codex and tell me where the pacing drags."
- "Copyedit the scene called The Quay in Codex and leave your edits there."
- "Who is Old Marit? Check my Codex."

Codex also gives the app a set of ready-made requests for the work the Assistant does: review, copyedit, continuity review, pattern pass, write, rewrite, draft, draft a chapter, catch me up, a character or place sheet, and search. Where they show up depends on the app; look for a list of prompts or commands from Codex. Pick one and fill in what it asks for. These requests follow the story's language and Assistant preferences, as the Assistant does in Codex. A draft request with no length uses the default draft length in the Assistant preferences, or 800 words when none is set. When the story is written in a language other than your native one (set on your account page), copyedit, pattern pass, and a review that checks spelling and grammar or prose also name your native language, so the app can look for slips a speaker of that language tends to make.

## Find what the app left

Unless you let the app accept its suggestions in the app, nothing it leaves changes your writing until you decide.

- **Suggested edits and comments** are in the story's Review. Accept or reject each one, and reply to a comment if you want to talk it over; the app can read your reply the next time you ask it to look. See [Inviting a reviewer](/docs/reviewing) for how Review works.
- **A note about a habit that repeats**, such as a pet phrase, comes with a link. Open the link to go through its edits one at a time.
- **Suggested characters, places and lore entries**, and **proposals to split a scene in two**, are in the universe's settings under Suggestions. See [Planning your world](/docs/planning).
- **A draft the app wrote for a scene** waits on that scene. Open the scene and select the Assistant tab on the right to read it, change it, and keep or discard it. A universe holds up to 20 drafts from apps at a time; keep or discard some to make room for more. See [Writing in the editor](/docs/editor).

Each of these shows the name of the app that left it. When an app has left a suggested entry, a proposed split or a draft, your library shows how many are waiting beside the universe's name. Select it to see them under Suggestions.

## Work through a note in the app

If you ticked "Let you accept its suggestions in the app", you can go through a note's edits without leaving the app. Ask the app to open the note, for example "Let me go through your note on my pet phrases here". The app shows a card with one edit at a time, inside its paragraph:

- **Accept** changes your text to the suggested wording.
- **Edit** lets you write your own wording, then accept that instead.
- **Skip** moves on and leaves the edit waiting in Codex.
- **Discuss** hands the edit back to the conversation, so you can talk it over with the app before you decide.
- **Open in Codex** opens the same note in Codex.

Accept and Edit on the card are meant for you alone. Codex relies on the app to keep those buttons away from its AI, and it cannot check that a person pressed them. An app that does not keep them away could accept its own edits, with any wording, so tick this only for an app you trust. An edit accepted on the card shows in the scene's History as "Suggestion accepted", with the app's name under it. A very long edit is shown cut short on the card and cannot be accepted there; open it in Codex to decide on it. To turn this off, select Disconnect next to the app under Account, Connected apps, then connect it again with the box unticked. Unticking it when you connect again without disconnecting first takes effect only once the app finishes connecting. For a personal token, delete the token and make a new one without it ticked. Not every app can show cards; if yours cannot, it gives you a link to the note in Codex instead.

## Disconnect an app

Open Account settings, then Connected apps. Under "Apps with access", select Disconnect next to the app. It stops working at once. What it already left stays for you to decide on.

To disconnect every app at once, turn off "Allow other apps to connect". To use an app again afterwards, turn access on again with your password, then connect the app again.

Changing or resetting your password also disconnects every app. Access stays on, so afterwards you only need to connect each app again.

If the person who runs your Codex has turned off access for apps, no app can connect or read anything. Connected apps still lists the apps and tokens you had, so you can disconnect them. If access is turned on again, the ones you leave work again.

## For a script or tool of your own

A tool that cannot open the Codex page to ask for access can use a personal access token instead. See "Personal access tokens" in [Your account](/docs/account).

## If the app cannot connect

- **"Connected apps" is missing from your account page, or says access is turned off.** The person who runs your Codex has turned this off. Ask them to turn it on.
- **The app says it cannot reach the address.** Apps that run on the internet, including Claude on the web and the Claude desktop app, connect from their own servers, not from your computer. They can only reach a Codex that has a public web address starting with `https://`. A Codex that you open at `localhost`, or at an address that only works at home, cannot be reached by them. If you run Codex yourself, see [Running Codex yourself](/docs/selfhosting).
- **The Codex page shows an error instead of asking you to allow the app.** Remove the connector in the app and add it again with the address copied from Connected apps. This also happens when you reconnect an app you disconnected more than a month ago: Codex has cleared away its record, and the app has to be added again. If the page says "This request cannot be answered", the app sent a request Codex could not use; select the link to return to the app, or go to your library if you did not start this yourself.
- **The app stopped working.** Check "Apps with access". If the app is not listed, it was disconnected, for example by a password change. Connect it again.
- **The app cannot see one of your stories.** Check that the Assistant is not turned off for that story, and that the story is not in the trash.
- **The app says there are too many calls.** Wait a minute and ask again. Codex limits how fast an app may work.
