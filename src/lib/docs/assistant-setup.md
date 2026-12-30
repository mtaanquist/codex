# Setting up the Assistant

The Assistant needs an AI model to work with. You choose the provider and pay them directly, or run a model on your own computer. Your text is only sent to the service you choose, and only while the Assistant is on.

## Turn it on

1. On your account page, open Assistant. The switch at the top is a kill switch: turn it off to use the Assistant, and on to stop it.
2. Under Connection, add a connection. Pick a provider and paste your API key.
3. Unless you use Claude, open the connection under Connections and select "Discover models".
4. Back on the Assistant page, pick a model for each kind of work under "Models per role" and press Save.
5. Select "Test connection". You should see a reply.

### Where to get a key

- **Claude**: the Anthropic console. A Claude.ai subscription does not include one.
- **ChatGPT**: the OpenAI platform, under API keys. A ChatGPT subscription does not include one.
- **Gemini**: Google AI Studio.
- **DeepSeek**: the DeepSeek platform.
- **OpenRouter**: openrouter.ai. One key gives you models from many providers, which is an easy way to try them out.
- **Your own computer**: pick "Custom endpoint" and enter the server's address, such as `http://localhost:11434/v1` for Ollama. You usually need no key.

Most providers ask you to add credit before the key works.

## Choosing models

| Role            | What it does                 | What to pick                              |
| --------------- | ---------------------------- | ----------------------------------------- |
| Rubber duck     | Chat                         | A mid-sized model you like the writing of |
| Co-author       | Passages and drafts          | The same                                  |
| Continuation    | Suggestions as you type      | A small, fast model                       |
| Reviewer        | Reviews                      | The strongest model you can afford        |
| Background work | Summaries, details, and arcs | A small, fast model                       |

A suggestion for your provider shows under each role. A role without a model uses the one for Rubber duck. On Claude, each role has its own default until you pick a model for Rubber duck.

A universe or story can use other models: open its settings and select Assistant.

### Fine-tuning a role

Select Tune beside a role. The defaults suit most people.

- **Thinking** and **Effort**: more gives better reviews, but is slower and costs more. Turn thinking off for Continuation and Background work.
- **Temperature** (not on Claude): lower keeps closer to your text, which suits reviews.
- **Longest reply**: raise it if answers are cut off.

## Other settings

- **Tools offered**: pick "Fewer tools" for a small model, or one on your own computer.
- **Lookups per reply**: how many times the Assistant may look something up before it answers. Raise it if it says it ran out.
- **Lookups per review area**: the same for reviews. Raise it if scenes are listed as stopped early.
- **Let the assistant search the web**: Claude only. It costs extra. See [Writing in an established setting](/docs/established-settings).
- **Keep repeated text ready for**: Claude only. Choose 1 hour if you often pause for more than 5 minutes between messages.
- **Extra request settings**: only needed if your own server asks for them.

## What it costs

Your provider charges you for the text sent and received, counted in tokens. The Usage page on your account lists every request, with a cost if the model has a price. Set prices on the [connection](/docs/connections). The costs are estimates, and your provider's bill is what counts.

Two settings on the Assistant page help you keep costs down. Both need a price.

- **Spend cap per background run**: a review or other background job stops before it goes over this amount. Run it again to carry on. If it stopped before it did anything, raise the cap first.
- **Warn above**: asks you to confirm a review of a chapter or story that is likely to cost more than this. It only applies to the review window.

Web searches can take a run over the cap, and with a low cap they can stop a review before it starts. The cap does not cover the chat, `/rewrite`, `/catchup`, passages you ask for with "Write", or Ctrl+J.
