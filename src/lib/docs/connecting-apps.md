# Connecting an app

If you use an AI app such as Claude, you can let it read your stories and leave suggestions in Codex. You do not need to set up the Assistant for this.

An app can never delete or publish anything. What it suggests waits for you to accept it.

## Connect the app

The app has to support custom connectors, sometimes called remote MCP servers.

1. In Codex, open your account page, then Connected apps.
2. Under "Allow other apps to connect", enter your password and select "Turn on access for apps".
3. Select Copy next to "Address to give the app".
4. In the app's settings, add a custom connector and paste the address. In Claude, this is under Settings, then Connectors.
5. The app opens a page in Codex. Check that it names the right app, choose what it may do, and select Allow. If you did not start this yourself, select "Do not allow".

## What an app may do

- **Read your writing**: always included. Stories you have turned the Assistant off for are hidden from apps too, and so is everything in the trash.
- **Leave suggestions and comments**: suggested edits, comments, new entries, scene splits, and drafts.
- **Let you accept its suggestions in the app**: off unless you tick it. The app then shows a card where you can accept edits without opening Codex. Codex cannot check that it was you who pressed Accept, so only tick this for an app you trust.

## Ask it for something

Mention Codex when you ask, for example:

- "Read chapter two of my story in Codex and tell me where the pacing drags."
- "Copyedit the scene called The Quay in Codex and leave your edits there."

Codex also gives the app ready-made prompts, such as review, copyedit, and draft. Some apps show them in a list.

## Find what it left

- **Edits and comments** are in the story's Review.
- **New entries and scene splits** are under Suggestions in the universe's settings.
- **Drafts** are on their scene, in the Assistant tab on the right.

Each one shows the name of the app.

## Disconnect an app

On the Connected apps page, select Disconnect next to the app. Turning off "Allow other apps to connect" disconnects them all, and so does changing your password.

## Tokens for your own scripts

A script that cannot open the Codex page can use a personal access token.

1. Under "Personal access tokens", type a name, choose what it may do, and pick when it expires.
2. Enter your password and select "Create token".
3. Copy the token. It is shown only once.

Send it as a bearer token to the address on the page. Treat it like a password, and revoke it if someone else may have it.

## If it does not work

- **Connected apps is missing, or says access is turned off.** The site's admin has turned it off.
- **The app cannot reach the address.** Most apps, including Claude, connect over the internet. They need a Codex site with a public address that starts with `https://`.
- **Codex shows an error instead of asking you to allow the app.** Remove the connector in the app and add it again.
- **The app stopped working.** Check whether it is still under "Apps with access". If not, connect it again.
- **The app cannot see a story.** Check that the Assistant is not turned off for it, and that it is not in the trash.
