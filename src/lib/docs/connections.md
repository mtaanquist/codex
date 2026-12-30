# Connections

A connection holds the address and key of a service Codex uses for you. There are three kinds:

- **Assistant**: the model that chats, reviews, and drafts.
- **Embeddings**: the model behind [searching by meaning](/docs/search-by-meaning).
- **Narration**: the voices that [read your writing aloud](/docs/listening).

You can save several of each and switch between them. They are on your account page, under Connections.

## Adding a connection

1. Select "Add a connection" under the kind you want.
2. Pick the provider. For your own server, pick "Custom endpoint", or "OpenAI-compatible speech server" for a voice, and enter its base URL.
3. Enter the API key from the provider's website. Your own server may not need one.
4. Select "Add connection".

The first one of each kind is used straight away. To use another, pick it in the box under the list.

Your models, voices, and settings are saved for each connection, so they come back when you switch back.

## Models and prices

Open an Assistant connection and select "Discover models" to list what it offers. For each model you can set:

- **Prices**, per million tokens for the Assistant and embeddings, or per 1,000 characters for voices. Cost estimates and spend caps need them. Most providers do not report prices to Codex, so look them up on their website. Enter 0 for a free model of your own.
- **Context window**: how much text the model can take at once. Fill it in if you run the model yourself.
- **Can read images**: lets the Assistant see the pictures in your galleries.

## Testing and changing a connection

"Test connection" sends a short request to check that it works. Your provider may charge for it.

You can rename a connection, replace its key, or duplicate it. If you move it to another server, its key is removed, so enter that server's key.

If you change the Embeddings connection, your search index may need to be made again. You are asked first.

## Your keys

Keys are stored encrypted. They are never shown again, and are only sent to the server they belong to.

If a site limits which servers it can reach, it refuses other addresses. Ask the site's admin to allow yours.
