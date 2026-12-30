# Searching by meaning

_This page only applies if you have turned on the Assistant. It is off until you [set it up](/docs/assistant-setup)._

Searching by meaning finds scenes by what happens in them, even if they do not use your words. For example, you can search for "someone lies to protect a friend".

It uses an embeddings model, which is separate from the model the Assistant chats with. Your scenes are sent to the service that runs it, which may charge for them.

## Set it up

1. On your account page, open Connections and add an Embeddings connection. Pick OpenAI or Voyage AI, or "Custom endpoint" for a model on your own computer. Set the model's price there, so your spend cap can count it.
2. Open Assistant, and pick the connection under Embeddings.
3. Type the model's name. These are good to start with:
   - **OpenAI**: `text-embedding-3-small`
   - **Voyage AI**: `voyage-3.5`
   - **Ollama**: `nomic-embed-text`
4. Select "Test embeddings".
5. Turn on "Use embeddings" and press Save.

## Index your universes

Codex has to read a universe once before you can search it. With "Index universes automatically" on, it does this by itself, without asking. For a large universe it waits for you, so you can see the cost first: select Index next to it under "Search index".

Later changes are indexed within a few minutes. Stories you have turned the Assistant off for are left out.

You also find the search index in the universe's settings, under Details. If it says:

- **Partly indexed**: it stopped early. Select Continue.
- **Out of date**: you changed to another model. Select "Index again".
- **Waiting for you**: it is large. Select Index to see the cost.

"Delete index" removes it. Your writing is not affected.

## Search

1. Press Ctrl+K in the universe or one of its stories.
2. Select **Meaning** next to the search box.
3. Describe the scene you are looking for and press Enter.

The Assistant and connected apps also use the index, for example to find a contradiction with an earlier scene.
