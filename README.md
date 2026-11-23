# n8n-nodes-mentio

[n8n](https://n8n.io) community nodes for [Mentio](https://mentio.dev), social listening for Reddit, X, LinkedIn, Hacker News, GitHub, YouTube, TikTok, app stores and more. Start a workflow when someone mentions you, triage mentions, track keywords, run one-off searches and read analytics.

[Installation](#installation) · [Credentials](#credentials) · [Nodes](#nodes) · [Example workflows](#example-workflows) · [Docs](https://docs.mentio.dev/integrations/n8n)

## Installation

In n8n, open **Settings > Community Nodes > Install** and enter `n8n-nodes-mentio`. See n8n's [community nodes guide](https://docs.n8n.io/integrations/community-nodes/installation/).

## Credentials

1. In the Mentio dashboard, open [API keys](https://app.mentio.dev/api-keys) and create a key. Pick **write** if you use the triggers or any create or update operation; **read** is enough for searching and analytics.
2. In n8n, create a **Mentio API** credential and paste the key (`mk_live_...`).
3. Leave **Base URL** at `https://api.mentio.dev`.

n8n tests the credential with `GET /v1/whoami`.

## Nodes

### Mentio Trigger (webhooks)

Starts a workflow the moment Mentio delivers an event.

| Trigger on | What it creates in Mentio | What you get |
| --- | --- | --- |
| New Mention | A webhook channel plus an instant alert rule with your filters (keywords, platforms, sentiments, intents, minimum relevance, or every match including noise) | The mention, as `GET /v1/mentions/{id}` returns it, plus `event` and `deliveryId` |
| Attention Item | A webhook channel subscribed to the attention events you pick (mention spike, negative sentiment spike, noisy keyword, failing channel or feed) | The event facts (`attentionId`, `keyword`, `window`, ...) |
| Account Event | A webhook channel subscribed to keyword and wallet events (capped, paused, resumed, wallet low) | The event facts |

- The channel and the rule are named `n8n: <workflow name>` and are removed when the workflow is deactivated.
- Every delivery is verified: the node checks `X-Mentions-Signature-V2` (HMAC-SHA256 of `<timestamp>.<raw body>` with the channel's secret, five minutes of tolerance) and answers 401 to anything else.
- The signing secret is stored in the workflow's static data (and so in a workflow export); deactivating and activating the workflow replaces it.
- Set **Output** to **Full Delivery** to receive the whole envelope (`id`, `event`, `createdAt`, `alert`, `data`).
- Mentio must be able to reach your n8n's webhook URL over HTTPS. If it cannot (n8n on a laptop or behind a firewall), use the polling trigger.

### Mentio Polling Trigger

Checks Mentio on n8n's schedule for new mentions (relevant only, or every match, with the same filters plus a saved view) or new attention items. Each mention is emitted once, when the classifier has scored it. Nothing that existed before the workflow was activated is emitted.

### Mentio (actions)

| Resource | Operations |
| --- | --- |
| Mention | Get, Get Many (search with filters, cursor pages, Return All), Update (status, labels, assignee, note) |
| Keyword | Create (it also reads the last 30 days once), Get Many, Update (rename, pause, kind, platforms, context, group) |
| Search | Start (one-off search of a term without a keyword, billed per scored result), Get, Get Results |
| Analytic | Get Summary (matched and relevant mentions, sentiment, buying intent, reach over a window) |

Creates send an `Idempotency-Key` derived from the execution, node and item, so n8n's **Retry On Fail** never creates a keyword or a search twice. The node is usable as an AI agent tool.

## Example workflows

- **Buying signals to Slack**: Mentio Trigger (New Mention, intents Buy Intent) > Slack (post `{{$json.post.url}}`) > Mentio (Mention > Update, status Done).
- **Negative spike pager**: Mentio Trigger (Attention Item, Negative Sentiment Spike) > PagerDuty or email.
- **Weekly report**: Schedule > Mentio (Analytic > Get Summary, Last 7 Days, Compare) > Google Sheets.
- **Competitor research**: Manual trigger > Mentio (Search > Start) > Wait 2 minutes > Mentio (Search > Get Results).

## Compatibility

Built with `@n8n/node-cli` on the community node API version 1, against n8n-workflow 2.x. No runtime dependencies.

## Development

```bash
npm ci
npm run lint
npm test
npm run build
npm run dev   # starts n8n with this package loaded
```

This repository is a read-only mirror of `packages/n8n-nodes-mentio` in the Mentio monorepo. A version bump in `package.json` there is tagged here and published to npm with provenance by `.github/workflows/publish.yml`.

## Resources

- [Mentio docs: n8n](https://docs.mentio.dev/integrations/n8n)
- [Mentio API reference](https://docs.mentio.dev/api)
- [Webhooks and signature verification](https://docs.mentio.dev/webhooks)

## License

MIT
