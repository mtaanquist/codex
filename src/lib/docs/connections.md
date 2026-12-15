# Connections

A connection is a saved link to one model service for one job: the Assistant's chat, embeddings for search by meaning, or narration for listening. Each has its own name, provider, base URL and key. You can keep as many as you like, and pick which one each job uses, so trying another service no longer means setting the old one up again when you come back.

Find them under Account settings, then Connections.

## Add a connection

1. Under Assistant, Embeddings or Narration, select Add a connection.
2. Pick the provider. For a server you run yourself, or any other service that speaks the OpenAI API, pick Custom endpoint (or OpenAI-compatible speech server) and enter its base URL.
3. Give it a name, or keep the one suggested.
4. Enter the API key. A server on your own machine often needs none.
5. Select Add connection.

Your first connection of a kind is used straight away. Later ones are only saved; pick one in the box under the list to use it instead.

## Test a connection

Open a connection and select Test connection. For the Assistant, type a model, or leave the box empty to try the suggested chat model; for embeddings, type the model. The test sends one short request, which your provider may charge for. An embeddings test also finds how many numbers each vector holds and keeps that with the model. A narration test only asks for the service's voices, so it costs nothing.

## Change a connection

- **Name**: type a new one and select Rename.
- **Key**: type the new key and select Save key. Codex never shows a saved key again.
- **Base URL**: only for a server you entered yourself. Codex asks first: a key is only ever sent to the server it was saved for, so moving to another server clears the key, and what the old server reported about its models (prices, context windows, vector sizes). The prices and other settings you typed are kept.
- **Provider**: fixed once the connection exists. Add a new connection for another provider.

To try a variant, select Duplicate. The copy keeps the key, as it is for the same server.

## Models

On an Assistant connection, select Discover models to fetch what the server offers, with the prices and context windows it reports. Add a model by its id to give it settings of your own:

- **Prices**: for the Assistant, in dollars per million tokens sent (in) and received (out); for embeddings, per million tokens sent; for narration, per 1,000 characters read. Cost estimates and spend caps need them. Enter 0 for a free model on your own machine.
- **Context window**: how much text a model takes in one request, in tokens. Leave it empty to use what the server reports.
- **Can read images**: tick it for a model that accepts pictures, and the Assistant is shown the images in your entries' galleries.

## Delete a connection

Open it and select Delete connection. One that is in use asks what to use instead first: another connection of the same kind, or none (for narration, the device voice).

## Safety

Keys are stored encrypted and never leave the server: not to your browser, and not to the Assistant or a connected app. If the site admin has limited which servers Codex may reach, a base URL outside those is refused when you save it.
