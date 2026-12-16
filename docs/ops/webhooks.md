# Start a watch from a webhook

A watch can wake the agent when a sender posts an event, instead of checking on a timer. Nothing runs between events: no reads, no model calls.

## What Dayline accepts

Each watch has its own callback:

```
POST /api/watch-events/{workspace}/{watch}
Authorization: Bearer {watch token}
Content-Type: application/json

{ "id": "<unique delivery id>", "subject": "<the watch's subject>", "event": "<event name>" }
```

- `202 {"accepted":true}`: a new delivery. The watch queues one check and wakes the agent.
- `202 {"accepted":false}`: a repeat of an `id` already seen, a different subject, or a paused or stopped watch. Nothing happens.
- `401`: wrong token.

An event is a hint, not an instruction: the agent rereads the source before it acts, and anything outward still waits for your approval. A reply that arrives while a follow-up draft is open withdraws that draft.

## Make the watch

1. In **Agent → Watching**, add a watch and turn on **Start on webhook events**. Set its subject to the thing the event is about, for example the mail thread id.
2. Save, open the watch, and copy the callback URL, the token and the subject. The token is a secret: keep it in an environment variable, never in a file you commit.

The watch shows **Waiting for first webhook event** until the first delivery arrives, then **Webhook received** with the time.

## Make it reachable

The sender has to reach the callback over the internet. Choose one:

- A public HTTPS reverse proxy in front of Dayline.
- A tunnel (Cloudflare Tunnel, ngrok and similar).
- Tailscale Funnel, exposing only the relay path (for example `tailscale funnel --set-path /agentmail http://127.0.0.1:8787/agentmail`), never the whole app.

Most senders don't send Dayline's format, so put the relay below in between.

## Run the relay

`apps/server/scripts/webhook-relay.ts` checks the sender's signature, turns the event into Dayline's format and forwards it with the watch token. It keeps no state; Dayline does the deduplication.

Routes file (`relay-routes.json`); secrets are named, not stored:

```json
{
  "routes": [
    {
      "path": "/agentmail",
      "provider": "agentmail",
      "secretEnv": "AGENTMAIL_WEBHOOK_SECRET",
      "match": { "inboxId": "<your inbox id>" },
      "target": { "url": "<callback URL from Watching>", "tokenEnv": "DAYLINE_WATCH_TOKEN" },
      "subject": "thread_id"
    }
  ]
}
```

```
cd apps/server
AGENTMAIL_WEBHOOK_SECRET=whsec_... DAYLINE_WATCH_TOKEN=... npx tsx scripts/webhook-relay.ts --config relay-routes.json --port 8787
```

`subject` is either `thread_id` (use the sender's thread id) or a fixed string that matches the watch. `match` narrows forwarding to one inbox or thread. The relay answers `400` for a bad or stale signature (older than 5 minutes), `204` for events it does not forward, `404` for an unknown path and `502` when Dayline cannot be reached, so the sender retries.

## Worked example: AgentMail

1. Use an inbox meant for this, not your personal one.
2. Create a webhook in AgentMail for the event `message.received`, limited to that inbox, pointing at the public URL of the relay path. Copy its `whsec_` signing secret into `AGENTMAIL_WEBHOOK_SECRET`.
3. Make the Dayline watch with the thread id as its subject (or use a fixed subject in both places).
4. Send a test message into the thread from another address. A message the inbox sends to itself, or a reply it sends to its own message, raises no `message.received` webhook (seen 16 December 2026), so it can't serve as the test. The relay returns `{"accepted":true}` and the watch shows **Webhook received**.
5. Replay the same delivery from AgentMail's dashboard: the answer is `{"accepted":false}` and nothing new is queued.

## Remove it

Delete the webhook at the sender, stop the relay, close the tunnel or Funnel path, and stop or edit the watch. Stopping the watch makes its token useless.
