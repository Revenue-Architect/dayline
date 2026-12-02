# Dayline: Architecture Document

| | |
|---|---|
| Status | Draft 4 (2026-11-27). Written by Claude; Gemini 4 Neon review + verification fixes applied. Revised 2026-11-27 for the architecture validation (`reviews/2026-11-27-architecture-validation.md`): every capability is a module on one operation path, the action log is the change feed, and there are three extension contracts (ADR-021, ADR-026 to ADR-030). Revised 2026-11-27 for the supplementary validation (`reviews/2026-11-27-supplementary-validation.md`, ADR-031 to ADR-039): Talon co-location, no job queue, the three parity tiers, the notification flow, generated UI, external AI clients and what survives a runtime change. Amended 2026-11-27 to match the build (Neon review, finding 15): the notification record, uploads, Markdown and the generated-UI library as built. |
| Scope | v0.1 → v1.0 |
| Decisions | Each numbered decision is recorded in `03-adr-log.md` (ADR-nnn). |

---

## 1. Architectural drivers

| Driver | Consequence |
|---|---|
| Runtimes must be pluggable, from Talon to Hermes and later ACP, OpenClaw and OpenAI-compatible endpoints | A runtime adapter boundary inside the server, with versioned capability descriptors (ADR-005) |
| The runtime owns execution, memory and scheduling | No agent loop or scheduler in Dayline (ADR-004). Agents deliver work through MCP (ADR-006). |
| Self-hosted by small businesses, maintained by one founder | One deployable plus Postgres, shipped as compose bundles (ADR-003, ADR-013) |
| Premium UX on every device | A React PWA first; native shells deferred (ADR-011) |
| Credentials never in the browser | The server is the only party that talks to runtimes and integrations (ADR-007) |
| Open source and sellable | Apache-2.0 for the whole repository (ADR-002, 2026-12-02). |
| A capability must be addable without touching adapters, MCP or HTTP code | Every capability is a module on one contract and one operation path (ADR-021, ADR-026, ADR-027) |

## 2. System context

```
   Owner / client / team member ─── browser or installed PWA (desktop, iOS, Android)
                                        │  HTTPS: REST + SSE (+ Web Push)
                                        ▼
                              ┌────────────────────┐        OAuth (read-only)
                              │   Dayline server   │──────► Google Calendar / Microsoft Graph
                              │   (one process)    │
                              │                    │──────► Optional outbound channel (ntfy or a webhook, later)
                              └─────────┬──────────┘
                     Postgres ◄─────────┤
                                        │ runtime protocol (server-side only)
                    ┌───────────────────┼────────────────────────────┐
                    ▼                   ▼                            ▼ (later)
            Talon daemon        Hermes gateway             ACP CLIs / OpenClaw / OpenAI-compatible
            (native bridge       (hermes-gateway-v1 WS
             HTTP + SSE)          + HTTP API)
                    │                   │
                    └──── calls Dayline /mcp (Streamable HTTP; Talon via stdio shim) ────┘
                                        │
                         runtime's own tools, models, memory, external MCP servers
```

## 3. Containers and deployment

| Container | Image | Notes |
|---|---|---|
| `dayline` | `ghcr.io/<org>/dayline:<semver>` | Node 24 LTS. Serves the API, SSE, `/mcp`, the static PWA and background workers. Runs as a non-root user. **No queue, no cache and no object store** (ADR-034): background work is the sweep loop and an in-process send after commit. The image carries a `pg_dump` at least as new as the server. |
| `postgres` | `postgres:17` | Named volume. Automatic snapshot before migrations. Pinned: the official Postgres 18 image changed its data directory (ADR-039). |
| `runtime` (optional) | Pinned Talon or Hermes image | Bundled mode only. Joined to an internal network; not exposed publicly. |
| `proxy` (optional) | Caddy | TLS and a public hostname for client deployments. Not needed in Tailscale-only setups. |

**Topologies**

1. **Founder (v0.1).** `dayline` + `postgres` on the PC beside Talon (Talon must be co-located, below), or on a home server only if Talon runs there. Connects to an existing Talon daemon. Reached over Tailscale.
2. **Client (v0.9).** `dayline` + `postgres` + `runtime` (Hermes, pinned) + `proxy` on the client's host or a VPS. Served at `https://dayline.<client-domain>`.
3. **Self-hoster (v1.0).** Either of the above. Bring your own runtime or use the bundled one.

One workspace maps to one primary runtime connection (ADR-012). Talon is single-user per daemon, so each Talon-backed workspace needs its own daemon. A runtime daemon or profile connects to at most one workspace (ADR-036).

**Talon must be co-located with Dayline** (ADR-013 amendment). The Talon adapter reads `native-bridge.json`, `talon.pid` and `keys/gateway-token` from `TALON_HOME` and calls loopback ports, and Talon accepts only stdio MCP servers, so the `@dayline/mcp-stdio` shim runs on the Talon host. In containers that means a read-only mount of `TALON_HOME` and host networking, or running Dayline natively beside Talon, as the founder does now. **Hermes has no such constraint** (HTTP MCP and network APIs only), so it is the recommended runtime for containerised client installs.

**A valid TLS origin is part of the install,** not an option. The service worker, PWA install and Web Push all need one. Use Tailscale Serve (it provides the certificate; a `*.ts.net` name appears in public Certificate Transparency logs) or Caddy for public hostnames.

## 4. Server internal structure (modular monolith)

```
apps/server
 ├─ http/            Hono app: REST routes, SSE hub, auth middleware, static PWA, /healthz. A route calls runOperation.
 ├─ mcp/             Streamable HTTP MCP server. The tool list is built per request from the enabled and granted modules; a call goes to runOperation.
 ├─ core/
 │   ├─ auth/        Better Auth wiring, sessions, MCP/API tokens (with per-module grants and a feed cursor)
 │   ├─ workspace/   workspaces, memberships, roles, settings
 │   ├─ secrets/     envelope encryption (AES-256-GCM) for runtime + integration creds
 │   ├─ operations/  runOperation: module enabled, grant, validate, one transaction (handler + action row), emit (ADR-027)
 │   ├─ modules/     the static module list, boot checks, per-workspace flags (workspace_modules)
 │   ├─ actions/     action log (also the change feed), idempotency store
 │   ├─ feed/        ordered reads of the action log, per-token cursors, the wake decision (ADR-015)
 │   ├─ links/       entity_links: type validation at write, clean-up when the feed reports a delete
 │   ├─ search/      merges each module's search query (federated, ADR-030)
 │   ├─ jobs/        sweep loop (advisory-locked, 60 s) + proposal dispatch + notification retry; no queue (ADR-034)
 │   ├─ realtime/    per-workspace SSE fan-out; event ids are feed positions
 │   └─ capabilities/ descriptor merge (adapter ∩ modules ∩ plan)
 ├─ runtime/
 │   ├─ contract.ts  RuntimeAdapter + CapabilityDescriptor types
 │   ├─ registry.ts  adapter factories by type
 │   ├─ supervisor/  one connection supervisor per runtime connection (connect, subscribe, backoff, health)
 │   └─ adapters/
 │       ├─ talon/   native bridge client (HTTP + SSE), pairing, MCP shim registration
 │       └─ hermes/  hermes-gateway-v1 WS client (vendored types), HTTP jobs API, MCP config
 ├─ integrations/
 │   ├─ google-calendar/
 │   └─ microsoft-graph/
 └─ modules/         first-party modules (build-time list; ADR-021, ADR-026). Inbox is an ordinary module, the first on the contract.
     ├─ inbox/       cards, lifecycle, dedupe, proposals → actions
     ├─ today/       snapshot composer
     ├─ chat/        session index + live turn relay (thin; runtime is source of truth)
     ├─ tasks/       minimal at v0.1 (M3b), full at v1.0
     ├─ notes/       minimal at v0.1 (M3b), full at v1.0
     ├─ calendar/    reads the calendar provider (M3c)
     ├─ recipes/     only if managed recipes are earned (M5, ADR-018 revised): install/enable via adapter automations capability. Until then a recipe is a skill file and a native schedule, installed by hand
     └─ notify/      the decide function (card, user), web push, quiet hours; an optional outbound channel later (ADR-034)
packages/
 ├─ contracts/  zod schemas: MCP tool I/O, card model, module manifests, context block, SSE event union, capability ids
 ├─ ui/         design tokens, Radix-based primitives, card renderers, UI slot types, and the generated-UI component library built over the primitives (ADR-031)
 ├─ mcp-stdio/  @dayline/mcp-stdio, the stdio → Streamable HTTP bridge for stdio-only runtimes (Talon) and desktop MCP clients
 └─ sdk/        (v2) public module and integration SDK derived from §12 contracts
recipes/<key>/  a skill file (Markdown) and its schedule notes plus fixtures; a runtime-agnostic RecipeSpec only if managed recipes are earned (M5, ADR-018)
apps/web        React + Vite PWA: shell/ (rail, drawer, slot hosts) and modules/<id>/ (routes and slot contributions)
```

**Modules** are defined in §12.1: a shared `manifest`, a `server` part and a `client` part, registered at build time in one static list. Every call, from a person (REST) or an agent (MCP), goes through `runOperation`, which checks that the module is enabled and that the caller is granted it (ADR-027). Inbox is the first module on this contract, not a special case. The tree above is the plan; the module contract as built, and the import directions `pnpm boundaries` enforces, are in §12.1 and ADR-049.

## 5. Runtime integration architecture

### 5.1 Contract

Each adapter implements `RuntimeAdapter`, defined in full in the backend spec. In outline:

- **`describe()`** returns `CapabilityDescriptor[]`: an id, version, supported operations and limits for each capability.
- **Lifecycle:** `connect()`, `health()`, `close()`.
- **Sessions:** `listSessions()`, `getHistory()`, `createSession()`, `renameSession()`, `deleteSession()`.
- **Turns:**
  - `sendTurn(sessionId, {text, attachments, context, origin})` returns a `turnId`.
  - `interrupt(turnId)` and `queue()`.
- **Event stream:** `subscribe(handler)` delivers normalised `RuntimeEvent`s (deltas, reasoning, tool, turn boundaries, approval requests, proactive messages, errors). Each event carries an adapter-assigned monotonic `seq` per session.
- **Approvals:** `respondApproval(requestId, decision)`.
- **Files:** `upload(stream, meta)` and `fetchMedia(ref)`.
- **Optional, per capability:**
  - `automations.*` (list/create/update/pause/run)
  - `goals.*`
  - `models.*`
  - `mcp.register(daylineMcp)` / `mcp.instructions()` / `mcp.reload()`. Reload is a best-effort refresh of the runtime's cached tool list after a module toggle, never the control (ADR-027).
  - `wake(text)`: one short, fixed turn through the runtime's own inbound path, offered when `triggers.inbound` is declared (§6.6).
  - `listCommands()`: the runtime's own slash commands, for the composer's `/` menu (tier 3, §5.6).

Adapters translate. They never hold business state beyond connection state and the cursor and mapping tables in Postgres.

### 5.2 Connection supervisor

There is one supervisor per runtime connection. It runs a single upstream subscription, so N browser clients do not create N upstream connections. It:

1. Connects with stored credentials and refreshes tokens or tickets.
2. Subscribes to the upstream event stream. On disconnect it backs off (1 s → 30 s with jitter) and, after reconnecting, reconciles with `getHistory` since the last cursor. This is where duplicates are suppressed.
3. Normalises events and publishes them to `core/realtime`, keyed by session.
4. Routes `approval.request` events to the inbox module, which creates or updates `approval` cards (dedupe key `approval:<runtime_request_id>`).
5. Routes unsolicited proactive messages (a background run that posts to a chat) to the chat index and marks the session unread. It does **not** turn them into cards, because only `inbox_publish` creates cards (ADR-008).
6. Reports health (state, latency, last event, last error) every 30 s.

### 5.3 Talon adapter: v0.1, founder

Mapping details come from Gemini Neon's source map, recorded in the backend spec.

- **Transport.** The native bridge, over HTTP on loopback or HTTPS with a pinned self-signed certificate: `/events` SSE plus REST routes.
  - **Co-located:** open mode, or `POST /auth/upgrade` to a `dayline-<ws>` device with `client` and `operator` scopes.
  - **Remote:** a `/pair` grant fetched as JSON, then bound immediately.
  - Tokens go in the bearer header only.
  - The bridge reports no daemon semver, so compatibility is keyed on bridge protocol and capabilities (backend spec §8.1).
- **Capabilities declared:** `chat.sessions@1`, `chat.history@1`, `chat.messaging@1`, `chat.streaming@1`, `chat.turn_control@1`, `files@1`, `models@1`, `heartbeat@1 {ops:[config.global]}`, `triggers.inbound@1 {ops:[wake.chat_message]}`, `mcp.registration@1 {ops:[stdio, background_visible]}`. Exact operations are in backend spec §7.1.
- **Not declared:** `approvals`, `automations.cron`, `goals`. The UI hides those screens, and recipes install through a manual checklist in v0.1.
- **MCP.** Talon accepts only stdio plugins. The wizard generates a plugin entry that runs Dayline's own `@dayline/mcp-stdio` shim, using environment URL and token, with no OAuth fallback. On `openai-agents` it applies the `openaiBackgroundTools` merge rule (backend spec §8.4) so heartbeat and cron runs can see Dayline. Talon's hub caches a server's tool list until a plugin reload, and its proxy forwards tools only, with no `instructions`. A newly enabled module's tools therefore reach a running Talon after a plugin reload (the bridge's `POST /plugins/toggle`, untested as a refresh path: OI-4), and the rules travel in tool descriptions and `workspace_guide` (ADR-028).
- **Proactive delivery.** This goes **only** through `inbox_publish`. Talon's background runs can't post to native `d_…` chats; it is a known bug (appendix risk T3).
- **Wake.** `wake()` is one fixed line to a dedicated chat through `POST /send`, the declared `triggers.inbound` operation `wake.chat_message`.
- **History.** There are no event sequence numbers, so after a reconnect the adapter reconciles through `GET /history`.
- **Context injection.** A fenced prefix on the user message, stripped on history reads. Sessions are titled explicitly so the prefix never reaches auto-titles.
  ````
  ```dayline_context {...}```
  ````
  The agent is told about it through a Talon skill that ships with the Dayline recipe pack.

### 5.4 Hermes adapter: v0.9, clients

- **Transport.** Two surfaces, both required:
  - **WebSocket** `/api/ws` (`hermes-gateway-v1`) for chat, streaming, approvals, goals and heartbeat. Each dial uses a single-use 30 s ticket from `POST /api/auth/ws-ticket`.
  - **Dashboard REST** `/api/*` for cron CRUD and runs, MCP CRUD, files and global model.

  Never use the `:8642` API-server sessions for chat; they are isolated from WS sessions. Types are vendored from `@hermes/shared`, with five canonical events typed by hand. On connect, call `client.capabilities({server_requests:true})`. Recover post-restart `unknown` admissions with `prompt.resolve_unknown`.
- **Capabilities declared:** all of the `chat.*@1` capabilities (with seq and lossless replay, steer and FIFO queue), `approvals@1` (approval and clarify), `files@1`, `models@1`, `automations.cron@1`, `goals@1` (per session), `heartbeat@1` (per session), `triggers.inbound@1`, and `mcp.registration@1`. Exact operations are in backend spec §7.1.
- **MCP.** Registered automatically through `POST /api/mcp/servers` (Streamable HTTP + bearer), tested, then `reload.mcp`. Hermes re-fetches a server's tools on `list_changed` and otherwise holds a session's tool set until `/reload-mcp`, `/new` or compaction, so enforcement stays at call time (ADR-027). Whether cron and heartbeat runs see the server by default is not settled: the documentation points to the job's `enabled_toolsets`, and the earlier source reading says it is included automatically (OI-5, settled in M5). Webhook routes need explicit `toolsets` to see it. A wake is a webhook route bound to a cron job.
- **Recipes.** Skills are installed through `POST /api/skills`, and cron jobs through `POST /api/cron/jobs` with `deliver: "local"`. `failure_deliver` isn't accepted on create and falls back to `deliver`. Without `local`, Hermes posts to the client's messaging home channel.
- **Context injection.** Uses `prompt.submit.api_text`, which is native and cache-safe. No plugin is needed (ADR-010).

### 5.5 Later adapters

These come after v1.0, in the founder's order.

1. **ACP.** The server spawns CLIs over stdio (`claude-agent-acp`, `codex-acp`, `gemini --experimental-acp`). This adapter has chat and approvals (permission requests), but no automations or proactive behaviour.
2. **OpenClaw.** `@openclaw/gateway-client`, pinned to `extended-stable`, using device pairing.
3. **OpenAI-compatible.** `/v1/responses` or chat completions, giving chat only.

### 5.6 Runtime feature parity: three tiers (ADR-033)

Both runtimes expose far more than chat: models, effort, skills, memory, config, schedules, slash commands. Dayline reaches them in three tiers and builds no screen for a feature the runtime's public API does not expose.

| Tier | For | Mechanism |
|---|---|---|
| 1. Normalised | What both runtimes expose publicly: sessions, history, streaming, tools, attachments, models, effort, skills list, memory read | Capability operations drive shared screens |
| 2. Runtime-specific, declared | Talon pulse and dream, Hermes Kanban, profiles | `extensions.<runtime>.*` with a `configSchema`, shown by one generic settings form. No per-runtime screen |
| 3. Pass-through | Everything else | The composer's `/` menu lists the runtime's commands (`listCommands`). For cron, goals and triggers, the person asks the agent |

- Behaviour is chosen from declared operations, never from the runtime's name. A missing capability hides its control.
- The Talon adapter's best-effort plugin reload through the daemon's loopback API (§5.3) is the one use of an unversioned internal, and it stays the only one.
- Parity on Talon is capped by its bridge. Features that need a client-grade API for cron, goals, triggers, subagents or approvals are upstream requests to Talon, not adapter work.

## 6. Key flows

### 6.1 Chat turn with screen context

1. The PWA calls `POST /api/w/:ws/chat/sessions/:id/turns` with `{text, attachments[], context, idempotency_key}`.
2. The server validates the context, which must be 1 KB or less, and resolves nothing yet. It writes an `actions` row (`turn.sent`) and calls `adapter.sendTurn` with an `idempotency_key`.
3. The supervisor receives the upstream events and pushes them to the realtime hub. The PWA's `GET /api/stream` SSE renders deltas, tool pills and the end of the turn.
4. If the agent needs details, it calls `workspace_get_context(ref)` over `/mcp`.

### 6.2 Proactive deliverable (recipe)

1. The runtime's own scheduler fires a recipe, for example meeting prep on a Hermes cron job or a Talon cron job.
2. The agent gathers data with its tools and Dayline's MCP (`calendar_list_events`, `calendar_today`).
3. If there is something worth showing, the agent calls `inbox_publish({dedupe_key: "meeting-prep:<event_id>", kind: "briefing", …})`. If not, it publishes nothing.
4. The server upserts the card in a single transaction (card + action log), emits `card.upserted` on realtime, and then decides whether to notify (§6.7). There is no push job and no queue.

### 6.3 Proposal approval

This is the pattern for every runtime. Full detail is in backend spec §6.2.

1. **Review.** The user reviews the payload and the agent's instruction (shown verbatim), then clicks Approve. The PWA runs the `inbox_act` operation (`POST /api/w/:ws/ops/inbox_act {card_id, action: "approve", expected_version, idempotency_key}`). Draft edits were already saved through `inbox_edit_draft`.
2. **Lock in one transaction.** The server reserves the idempotency key and locks the card (it must be `open` with `on_approve`). It then sets `approval_nonce`, `payload_sha256`, `state=executing` and `execution_outcome=pending`, and writes the action.
3. **Dispatch once.** Dispatch runs immediately, and again from the sweep after a crash. It sends only if `execution_started_at is null`, then records `execution_started_at` and `execution_turn_ref`. The turn begins with a `dayline_approval` block. Talon uses a new chat; Hermes uses `submission_id`.
4. **The agent verifies** with `inbox_get` (house rule 3), acts, and calls `inbox_update(done)`. Either that call or the turn ending `ok` resolves the card as approved. An error returns it to `open (error)`. Ten minutes with neither returns it to `open (outcome unknown)`, with a guarded Retry or Mark done.

### 6.4 Runtime-native approval (Hermes)

1. The upstream emits an approval request (pattern 1 event, or pattern 2 `srq-*`). The supervisor creates an `approval` card with `dedupe_key=approval:<req_id>`, storing `execution_generation`, the wire pattern and `allowed_choices`. Unsupported `srq-*` methods are answered `-32601` immediately.
2. If the user answers in chat or the Inbox, the server calls `adapter.respondApproval(req_id, decision)` exactly once, under a lock, and resolves the card.
3. If the upstream reports a timeout or a resolution elsewhere (for example in another client), the card is resolved with that reason.

### 6.5 Today load

1. `GET /api/w/:ws/today?date=` returns one snapshot built from four sources in parallel:
   - integrations (calendar, read-through cache with a 5-minute TTL)
   - the inbox (top 3 "needs me" cards plus briefings linked to events)
   - supervisor health
   - tasks (from v0.1, minimal)
2. A partial failure returns that section with `status: "degraded"` and the reason, never with an empty list presented as real.

### 6.6 Change feed and wake (ADR-015)

```
 person or agent ──► runOperation ──► one transaction: change + actions row ──► commit
                                                          │
                  ┌───────────────────────────────────────┼─────────────────────────────┐
                  ▼                                       ▼                             ▼
       SSE to browsers                    workspace_changes (MCP tool)           wake (optional)
       id = feed position;                rows after this token's cursor;        one short, fixed turn
       reconnect replays from             the agent's own writes are             through the runtime's own
       the table                          left out                               inbound path; never retried
```

- **The record** is the `actions` table, which every mutation already writes in its own transaction. It has an ordered sequence column and a guard so that a late-committing transaction is never skipped (spec §2).
- **Browsers** use the feed position as the SSE id. A reconnect replays from the table, so a server restart loses nothing and there is no in-memory replay buffer.
- **The agent pulls.** `workspace_changes` returns verb, record reference, title, actor kind and time for everything after the calling token's cursor, and moves the cursor forward. It carries no record data; the agent fetches what it needs. Any runtime with a heartbeat or a cron job and an MCP client can use it, with no runtime-specific code.
- **The wake is a latency optimisation, not delivery.** For verbs that have been switched on for waking (by the person in Settings, or by an installed recipe), and only when the author is not the agent that would be woken, the server asks the adapter for one wake. If the runtime is down, the wake is lost and the next heartbeat catches up from the cursor. A wake costs a full runtime turn, so the list stays short.
- **Time-based conditions** are runtime schedules that query the workspace (for example tasks due before now). Dayline emits no "overdue" events.

| What the brief asks of events | Met by |
|---|---|
| Durable event identifiers | The feed sequence and the action id |
| Origin tracking | The `actor` column |
| Deduplication | The cursor: an event is read once per consumer. Recipes keep their deterministic `dedupe_key` |
| Retries | Not needed for a pull; a failed read is repeated by the reader |
| Batching | One read returns everything since the cursor, and one wake covers any number of events |
| Correlation identifiers | The `correlation_id` column |
| Restart recovery | The cursor is stored on the token, and the table is the truth |
| No uncontrolled recursion | The agent's own writes are not returned to it and never wake it |

This replaces the events table, pg-boss dispatch, debounce windows, stale cut-off, dead-letter table and wake budgets that ADR-015 first described. Two different agents could still wake each other; that case is outside the MVP and is noted, not designed.

### 6.7 Notification flow (ADR-034)

The Inbox card is the only source of a notification. The runtime's own messaging channels are not used for card content, so nothing is announced twice.

```
 agent or system ──► inbox_publish / state change ──► card committed (the truth)
                                                         │
                                          decide(card, user) : notify? which reason?
                                          importance · quiet hours · already sent for this reason?
                                                         │ yes
                              ┌──────────────────────────┼─────────────────────────┐
                              ▼                          ▼                         ▼
                     Web Push, every               one optional outbound      record on the card:
                     subscribed device             channel per workspace      notified {reason: time}
                     tag = card id                 (ntfy or a webhook, later)
```

| Concern | How it is met | New infrastructure |
|---|---|---|
| Delivery with every client closed | Web Push from the server after the card commits, best effort | `web-push` and a service worker |
| Importance | FR-NT-2: urgent decisions, cards due within 15 minutes, connection lost for 30 minutes. Everything else is silent | None |
| Deduplication | `tag` = card id, so an update replaces the old notification. At most one send per card and reason, recorded in `cards.notified` as `{"<reason>": "<timestamp>"}`. The reason is claimed (`"sending"`) before the send, so two callers cannot both send. The send counts as done when it reached at least one device or there are none. Every applicable reason is considered. An escalation sets `renotify` | One JSON column |
| Failure | A `404` or `410` deletes the subscription. When every device failed, the claim is released and the 60 s sweep retries cards whose `notified` record has no entry for a reason that still holds. The card is durable, so a missed push is a delay | None: the sweep already runs |
| Quiet hours | Evaluated at send time, per user. Nothing is queued. When quiet hours end, the sweep sends one summary ("3 cards waiting") computed from Inbox state | A user setting (M6) |
| Actions | Open and Snooze 3 h. **No Approve for proposal cards** (ADR-019 needs the payload shown) | A service-worker click handler |
| Read state across devices | A card's state is already server-side and live. When the app gains focus it closes notifications whose cards are resolved | A few lines in the client |
| Runtime channels | House rule 6 in `workspace_guide` (spec §5.3): if you publish a card, do not also send its content to a messaging channel (Telegram, Teams, WhatsApp…). On Hermes, recipes use `deliver: "local"` | A line of guidance |

Per-workspace preferences arrive with the workspace switcher (ADR-036).

## 7. Data architecture (summary)

Full DDL is in the backend spec.

- **Tenancy:** `workspaces`, `users`, `memberships`. Every domain table has `workspace_id`, and every query carries its `workspace_id` (plain SQL, ADR-017: there is no repository layer; an operation's scope supplies the workspace).
- **Runtime:** `runtime_connections` (type, config, encrypted credentials, pinned version, status, `capability_snapshot`), `runtime_cursors`, `mcp_tokens` (with per-module `grants` and the token's feed cursor).
- **Inbox:** `cards` (partial unique index on `(workspace_id, dedupe_key)` where state is open, snoozed or executing; proposal-execution columns), `entity_links`. History is read from `actions`.
- **Audit and idempotency:** `actions` (append-only; it is also the change feed, with an ordered sequence) and `idempotency_keys`.
- **Integrations:** `integration_accounts` (provider + kind, encrypted tokens), `integration_cache` (generic), `workspace_modules` (module toggles).
- **Notifications:** `push_subscriptions`, and `cards.notified` (what was sent, per reason). `notification_channels` is dropped from the spec until the optional outbound channel is built (ADR-034).
- **Recipes:** none until managed recipes are earned (M5, ADR-018 revised). Then `recipes` (installed version and enabled state per runtime), a reference to a runtime job.
- **Chat:** `chat_sessions` (runtime session id, title, last activity, unread). Message bodies stay in the runtime and are never copied, except for a cached last-message preview.
- **Tasks and Notes (minimal at v0.1, full at v1.0):** `tasks`, and `notes` with a generated `tsvector` for federated search. Records are linked through `entity_links (from_ref, to_ref, kind)`.
- **Ownership of the overlaps.** Goals stay in the runtime; Dayline holds no goal record until a runtime-independent objective is requested. A task assigned to the agent is Dayline's persistent objective (ADR-038). Commitments are tasks with provenance (ADR-029). Schedules and automations belong to the runtime, and a recipe row in Dayline is a reference to a runtime job, never a schedule. Calendar events and other external records belong to the external service; Dayline reads them through a provider with a short cache and never copies or syncs them.
- **What survives a runtime change (ADR-039).** The owner decides what moves. Chat is never mirrored into Dayline (ADR-008).

  | Information | Owner | Survives a runtime change? | Survives backup and restore? |
  |---|---|---|---|
  | Cards, tasks, notes, links, the action log | Dayline | Yes | Yes |
  | Module toggles, grants, tokens | Dayline | Toggles and external tokens yes. The runtime token is re-issued | Yes |
  | Integration accounts (OAuth tokens) | Dayline, encrypted | Yes | Yes, only with the same `DAYLINE_MASTER_KEY` |
  | Conversations | Runtime | **No** | Not in Dayline's backup |
  | Memory, skills, schedules, goals | Runtime | **No** | Not in Dayline's backup |
  | Recipes (installed skills and schedules) | Runtime | No; reinstall | No |
  | Artifacts in chat | Runtime | No | No |
  | A card's link to its runtime session | Dayline holds the reference | The reference stays; the target is gone. The card keeps a session title snapshot | Yes |
  | An artifact linked to a card | Dayline, once FR-CH-10 ships | Yes (copied into Dayline) | Yes |

  A runtime change marks the old connection retired instead of deleting it, so old actor strings and session references still resolve.

## 8. Security architecture

| Concern | Control |
|---|---|
| Browser ↔ server | HTTPS. HTTP-only, SameSite=Lax session cookies. CSRF token on mutations. Strict CSP. |
| Server ↔ runtime | Credentials encrypted at rest. TLS with certificate pinning (Talon) or an internal Docker network. Bearer tokens in headers only. |
| Runtime → `/mcp` | One token per runtime connection, scoped to its workspace. Tools are filtered by role (`agent`), by enabled module and by the token's grants. Rate-limited at 60 requests/min by default. Every mutation is attributed to an actor. |
| Uploads | Passed straight to the runtime. Dayline keeps no copy and sets no cap of its own (Talon allows 512 MiB). Serving is made safe on the way out: `nosniff`, a sandbox CSP, and only PNG, JPEG, WebP and GIF shown inline (spec §3, `…/chat/media`). A buffer with a cap, an allowlist and a TTL is deferred (spec §8.5) |
| Outbound requests (SSRF) | Notification webhooks and support uploads go through an egress guard that blocks loopback, link-local (169.254/16, including metadata endpoints) and RFC1918 targets unless an owner allowlists them. Runtime base URLs are private by nature, are set only by owner or admin, and are exempt. |
| Untrusted content | Agent output rendered through a sanitised Markdown renderer (`react-markdown` 10.1.0: no raw HTML, and a remote image is never loaded, it shows `[image: alt]`; ADR-032) or the OpenUI renderer. Card bodies cannot contain scripts. External links show their domain. |
| Generated UI actions | A button in an OpenUI block names a Dayline operation and runs **as the person who clicked**, through `runOperation`. Module state, role, validation and the action log apply, so there is no new permission model. A disabled module's button shows as unavailable. The button's caption shows the module, the verb and the fields it changes ("Tasks: update · status done"), built from the operation name and its input, so the agent's label cannot misdescribe it. The server also refuses an `ActionButton` whose operation is not a Dayline operation name, and a `LinkButton` that is not `https`. The library has no component that sends or pays: outward actions exist only as `on_approve` on a proposal card (ADR-019, ADR-031) |
| External AI clients | Claude Code, Codex CLI, Gemini CLI and Cursor use the **same `/mcp` endpoint** as the primary agent, with their own `external_client` token. The chain is token, workspace, module, grant (already enforced). They cannot attach `on_approve`, and their writes do not wake the primary agent (ADR-037) |
| Outward actions | Approval patterns (PRD §8.3). Recipe house rules. On Hermes, native approvals and the MCP trust gate. |
| Prompt injection | Recipes treat calendar, mail and CRM text as data. Cards from recipes never auto-execute. Approve always shows the exact payload. |
| Secrets | Master key from the environment or a Docker secret. Rotation command. Never logged; a redaction filter covers known token patterns. |
| Modules and grants | Evaluated in `runOperation` for every caller, in the order below. A module toggle is authorization, not visibility (ADR-027). |
| Multi-tenant (future) | Workspace scoping is in every query from day one. Postgres row-level security can be added later without schema change. |

**Authorization order** (`runOperation`, every caller):
1. **Workspace:** a session's membership, or a token's workspace.
2. **Module:** enabled for that workspace.
3. **Grant:** people by role. Agents by the token's grants, one per module and effect (for example `tasks:write`, `notes:read`). The primary runtime's default is write on every enabled module, and a secondary agent gets what it is given. The tool list shows only granted tools.
4. **Operation rule:** human-only operations (approve, deny, retry; module toggles; tokens and grants; runtime and integration connections; purge, export, membership) never get a tool entry. Agent-only operations (publish a card) never get a route.
5. **Entity:** nothing in the MVP.

**Delivery path for the approval rule.** House rule 3 (ADR-019) cannot rely on MCP `instructions`, which neither Talon nor Hermes passes to the model. A short form sits in the `inbox_publish` tool description and the full text in `workspace_guide` (ADR-028). The recipe skill repeats it for background runs.

**One limit, stated plainly.** Chat turns and background runs use the same token, so Dayline cannot apply a different policy to unattended runs. Hermes has its own approval mode for cron runs; Talon has none.

## 9. Reliability design

- **One writer per card.** Upserts use `INSERT … ON CONFLICT (workspace_id, dedupe_key) WHERE state IN ('open','snoozed','executing') DO UPDATE … WHERE cards.state IN ('open','snoozed')`. No row returned means the card is executing, which is refused with `CONFLICT_STATE`.
- **Exactly-once outward execution** has three parts.
  - An idempotency key reserves the Approve action.
  - The card is **claimed atomically before sending**: `UPDATE … SET execution_started_at = now() WHERE state='executing' AND execution_started_at IS NULL RETURNING`, so only the claimer sends.
  - The turn carries a nonce-bound `dayline_approval` block, which the agent verifies (ADR-019).
- **Supervisor reconciliation** after reconnect, using cursors, and dedupe of normalised events by `(session, upstream_event_id|seq)`.
- **Live updates survive a restart.** SSE ids are positions in the change feed. A reconnecting browser replays from the `actions` table, and there is no in-memory replay buffer (ADR-015).
- **A module disabled while the agent uses it.** The transaction in flight completes. The next call returns `MODULE_DISABLED` with a message the model can act on (ADR-027).
- **Degraded states are explicit.** Integration and runtime failures appear as health items and a single alert card, never as silent empty data.
- **Background work.** An advisory-locked sweep loop runs every 60 s (snooze, expiry, archive, execution timeout, dispatch recovery, purges). The `pg_dump` snapshot runs in the container entrypoint before migrations. There is no job queue: the sweep also retries unsent notifications (§6.7), and pg-boss is removed from the plan (ADR-034).

## 10. Observability and operations

- **Logs:** pino JSON logs with a request id and a correlation id for turns and cards.
- **Metrics:** `/metrics` (Prometheus format, optional). Adapter metrics cover connect state, reconnects, turn latency, approval latency and event lag.
- **Health:** the System Health screen (FR-OP-1).
- **Diagnostics:** an export with redaction.
- **Releases:** a compatibility manifest is embedded per release (`{dayline: "0.9.0", runtimes: {talon: ["5.40.1"], hermes: ["0.23.4"]}}`). The CI contract suite runs against each pinned runtime image (delivery plan §4).

## 11. Risk register (architecture)

| # | Risk | Mitigation | Owner |
|---|---|---|---|
| R1 | Runtime protocol change breaks an adapter | Pinned versions, compatibility manifest, contract tests in CI, adapters isolated behind the contract | Adapter |
| R2 | Talon lacks approvals, so outward actions are ungated | Proposal pattern, house rules, founder-only (D-4); revisit when Talon adds hooks | Product |
| R3 | Hermes duplicate cron deliveries | Dedupe keys, idempotent upserts, recipes write `dedupe_key` deterministically | Inbox |
| R4 | Upstream SSE or WS drops | Supervisor backoff and reconciliation | Supervisor |
| R5 | Inbox noise | Recipe house rules, noise budget, digest batching, dismissal feedback | Recipes |
| R6 | Talon MCP needs a stdio shim | Dayline's own `@dayline/mcp-stdio`; `dayline_ping` from background runs in the wizard and contract tests | Talon adapter |
| R7 | Hermes gateway types are private | Vendor them per pinned version; regenerate on bump | Hermes adapter |
| R8 | Calendar OAuth friction | Bring-your-own app guides; client does setup; verification before any Cloud offer | Integrations |
| R9 | Solo maintainer | Small surface, strict non-goals, CI contract tests | Founder |
| R10 | Autonomy is unproven: judgement steps are the model following instructions, and the founder's earlier custom workflows failed | The 48-hour smoke test gates recipe work (ADR-035). A recipe is a skill and a native schedule until it passes | Founder |
| R11 | Web Push over a tailnet on the founder's Android is untested | A one-hour device check before the build (ADR-034, delivery plan §1c.4) | Notifications |

## 12. Extensibility: three contracts

The original brief asked for decoupled extension systems that never need changes to one another: adding a CRM module must not touch the Talon adapter, and adding Hermes must not touch the calendar. After the 2026-11-27 validation (ADR-021, revised) there are **three contracts**, each with its own registry and test suite. None imports another's internals; they meet only through `core` services and `packages/contracts`.

Agent extensions are not a fourth Dayline system. The runtime owns skills, MCP servers and tools. Dayline ships recipes as content (ADR-018) and shows management screens per declared capability. Presentation (navigation, Today sections, commands, record panels, reference chips) is part of the module contract, not a separate surface.

| System | Contract | Registry | v0.1–v1.0 status | Coupling rule |
|---|---|---|---|---|
| **1. Runtime adapters** | `RuntimeAdapter` + `CapabilityDescriptor[]` (spec §7) | `runtime/registry.ts`, one factory per adapter `type` string (open set, no DB enum). Core never names a runtime. | Talon (v0.1), Hermes (v0.9); ACP, OpenClaw and OpenAI-compatible after v1.0 | Adapters know nothing about modules. They emit normalised `RuntimeEvent`s and receive `TurnRequest`s. |
| **2. Application modules** | `ServerModule` and `ClientModule` over a shared manifest (§12.1) | `modules/index.ts`, a static, build-time array, mirrored by a list in the web app | Every capability is a module (ADR-026). Inbox, today, chat, tasks, notes and calendar in v0.1 (tasks and notes minimal until v1.0); notify (minimal) in v0.1 (M3d); a recipes module only if managed recipes are earned (M5); habits later. CRM, Projects, Finance and Knowledge are allowed on the same contract and are built when needed; none is scheduled. | Modules use only `core` services and declare `dependsOn` (module ids). They never import an adapter, `runtime/` or another module (ADR-049). Runtime capability requirements (`requires`) are not built. |
| **3. Integration providers** | `IntegrationProvider` (§12.2), with `CalendarProvider` as the first sub-contract | `integrations/index.ts`, registered by the module that uses the provider | Google Calendar (v0.1), Microsoft 365 (v0.9); HubSpot, Linear and Shopify read-only connectors later | A provider is always consumed through a module. Providers own their OAuth and caching. They expose normalised records and never write externally in v1 (ADR-014). |

### 12.1 Modules: manifest, server and client (build-time, first-party)

A module is a manifest in `packages/contracts`, a server part in `apps/server/src/modules/<id>` and, when it has pages, an entry in the web app's module registry (`apps/web/src/lib/module-registry.ts`) with a screen in `apps/web/src/screens/`. The manifest is data and is imported by both sides, which keeps them in step. The web build never pulls in server code.

```ts
// packages/contracts/src/tasks.ts: data and schemas, imported by server and web
export const tasksManifest: ModuleManifest = {
  id: 'tasks',
  title: 'Tasks',
  summary: 'To-dos with an optional due date. A task can be linked to any record.',  // read by people and by the agent
  dependsOn: [],          // other module ids that must be enabled
  entities: [{ type: 'tasks:task', title: 'Task' }],   // registered entity types for refs, links and context
  events: ['tasks.task.created', 'tasks.task.updated', 'tasks.task.completed'],   // change-feed verbs
  wakeOn: ['tasks.task.assigned'],          // optional: verbs a person can switch on to wake the agent
};
export interface TasksOps {                  // this module's slice of OpMap (ops.ts joins the slices)
  tasks_create: { input: z.input<typeof TaskCreateInput>; output: { task: Task } };   // wire input, result
  // …
}

// apps/server/src/modules/tasks/module.ts: Node only; one line in modules/index.ts registers it
export function tasksModule(links: Links): ServerModule {
  return {
    manifest: tasksManifest,
    guide: 'Create a task for anything the user must do or has promised. Link it to the record it came from.',
    trash: [{ type: 'tasks:task', table: 'tasks' }],   // soft-deleted records: the trash sweep and the feed read this
    operations: [
      defineOp({                             // checked by tsc against OpMap['tasks_create']
        name: 'tasks_create', module: 'tasks',   // the name starts with the module id; also the MCP tool name
        effect: 'write',                     // read | write
        actors: ['human', 'agent'],          // who may call it at all
        input: TaskCreateInput,              // Zod schema from packages/contracts
        tool: { description: 'Create a to-do. Pass links to the records it relates to.' },   // present = exposed over MCP
        handler: async (ctx, input) => { /* runs inside the transaction; returns { result, changes } */ },
      }),
      // …
    ],
    resolveRef, search, pending,             // optional contributions; also replay
  };
}

// apps/web/src/lib/module-registry.ts: browser only; imports no screen and no component
export const RECORDS = {
  tasks: { task: { noun: 'task', href: (id: string) => `/tasks?task=${q(id)}` } },   // a link per record type, and what the Assistant calls one
  // …
};
const SELECTED = { tasks: (s) => (s.task ? { kind: 'tasks:task', id: String(s.task) } : null), /* … */ };   // how the page's search names its record
export const PLACES: readonly Place[] = [   // the rail, in order
  { id: 'tasks', path: '/tasks', label: 'Tasks', icon: ListChecks, shown: (on) => on('tasks'), search: { task: undefined }, more: true },
  // …
];

// apps/web/src/main.tsx: binds the screen and checks its search params
createRoute({ getParentRoute: () => root, path: '/tasks', component: TasksScreen,
  validateSearch: (s) => ({ task: typeof s.task === 'string' ? s.task : undefined }) }),
```

Mandatory: `id`, `title`, `summary`, and `operations` (which may be empty). Everything else is optional, including `core` (an always-on module with no toggle, which the Inbox is) and `wakeOn` (change-feed verbs a person can switch on to wake the agent). There is no per-module `version` and no separate `toolPrefix`.

**`ServerModule` as built** (`core/operations.ts`): `manifest`; `operations`, each defined with `defineOp`, so its input schema, the input its handler receives and its result are checked against `OpMap` in contracts; `guide` (served by `workspace_guide`); `trash` (the record types it soft-deletes and their tables); `resolveRef` (a ref to its current record, filtered for an agent token's grants); `search`; `pending` (waiting work that `workspace_changes` reports, such as open agent tasks); and `replay` (applied to a stored write result before an idempotent replay returns it). An operation has a `handler`, which runs inside the operation's transaction and may return an `afterCommit` step (the Inbox's live update and dispatch), or `direct`, for a read that needs no transaction. A handler's change may name another module (`module`), when it writes there in the same transaction ("Track it" creates a task). Migrations are not per module: they are the one stream in `apps/server/src/db/migrations/`.

**The web side as built.** There is no `ClientModule` object and no slot types. The registry is the one list of modules on the web: the rail and the phone More menu (`components/Nav.tsx`), record links (`hrefOf`), the Assistant's "Looking at" context, new-record links and live refresh (`lib/live-sync.ts`) read it, and `tests/module-registry.spec.ts` checks that every route is a place and every link opens its record. A module's screen is a component in `screens/`; what it shows on Today is written in `screens/Today.tsx`; calls go through `api.op`, typed by `OpMap`.

**Layer directions** (ADR-049, enforced by `pnpm boundaries`): `@dayline/contracts` imports nothing of ours; `core/` imports only contracts and core; a module and `runtime/` import core and contracts, never each other (a module may use the Inbox service); `http/` and `mcp/` are transport and import neither `main.ts` nor `modules/index.ts`, the composition roots.

**Agent commands.** `{label, instruction}` on a record. One shared helper sends a turn with the record as context (ADR-010) and opens the Assistant. It is always an explicit action, since each command is a full runtime turn. Examples: task "Break this down", note "Extract follow-ups", card "Why this?". As built they are one table by entity type (`COMMANDS` in `components/RecordAssist.tsx`), shown on a record by `RecordAgentActions`, with no new backend (FR-AI-1).

**Generated UI components.** The library the agent writes against is the core set of 13 components (Stack, Heading, Text, Facts, Fact, Table, Tag, BarChart, Row, RecordLink, ActionButton, AskButton, LinkButton; `apps/web/src/genui/define.ts`) (a module cannot add components of its own yet: that contribution was not built). The library's `prompt()` output is returned by `workspace_guide` with `topic: "ui"`. A button action names a module operation, so a disabled module's components show as unavailable (ADR-031).

**`runOperation(scope, operation, input)`** is the one path for people and agents (ADR-027):

1. Is the operation's module enabled for this workspace? If not, `MODULE_DISABLED`.
2. May this kind of actor call it, and does its grant cover this module and effect? If not, `FORBIDDEN`.
3. Validate the input with the operation's schema.
4. A `direct` read then runs. Otherwise, in one transaction: reserve the idempotency key if one was sent (a replay returns the stored result), run the handler, append an `actions` row per change it reports (verb = the event name, subject = the record reference, actor), and complete the idempotency record.
5. After commit, emit to SSE and decide whether to wake the agent.

A REST route calls `runOperation` with a session scope. The MCP endpoint lists the operations that have a `tool` entry, among the enabled and granted modules, and calls `runOperation` with a token scope. Neither holds a rule of its own.

**Design choices:**
- **Static data plus code objects, nothing generated.** The manifest is a static object, and each side adds its code objects.
- **Shared Zod schemas** give REST validation and the MCP input and output schemas. They do not generate tools one-to-one from CRUD endpoints (tools are task-shaped, and the catalog stays small), and they do not generate UI.
- **Server and web stay in step** because both import the same manifest. The web filters its static list by `GET …/modules`, and the server's boot check (`checkModules` in `modules/index.ts`) refuses to start unless every manifest in `MANIFESTS` has a server module.
- **No existing plugin framework replaces the registry.** The registry is a typed array and a boot-time check.
- **Search is federated.** Each module contributes a query over its own generated `tsvector`, and core merges the results (ADR-030).

**Handler context (`ctx`)** gives a handler the transaction-bound client (`tx`), the scope (workspace, actor, role, and the agent token's principal when there is one) and the pool (`db`). Services a module needs (links, the Inbox, the calendar service) are handed to its factory in `modules/index.ts`. Record checks on a loaded row are in `core/records.ts`, and ids come from `core/ids.ts`.

Authorization, idempotency, the action row and the live update are not in `ctx`: `runOperation` does them once, for every module. Together these cover the brief's shared platform services: registry, navigation, routing, search, permissions, entity relationships, events, notifications, activity history, MCP registration, screen context and shared UI.

**Rules:**
- **Migrations.** One ordered stream of plain SQL files (ADR-017 amendment), named `NNNN_<module>_*.sql`. All bundled modules' migrations run at boot, whether the module is enabled or not. From v1.0 a CI schema linter enforces that every module table is named `<module>_*`, has `workspace_id`, and uses composite `(workspace_id, id)` foreign keys.
- **Tool names.** A tool name starts with its module id (`tasks_create`), and the boot check rejects duplicates. Core owns `dayline_` and `workspace_`.
- **Toggling.** A toggle is authorization, enforced in `runOperation` on every call, and data is kept (§12.4, ADR-027).
- **Dependencies.** A module never imports an adapter or another module's internals. It may refer to another module's records through entity refs and `resolveRef`, and it declares `dependsOn` for modules that must be on. Behaviour that must always happen across modules (if skipping it would corrupt data or break a promise to the user) is a deterministic handler in a service, or a small glue module that depends on both and reacts to the change feed. Judgement about what to prepare stays with the agent.
- **No dynamic third-party loading before v2.** These three files then become the public SDK (`packages/sdk`).
- **Framework choice.** Heavier module frameworks (Backstage-style plugin systems, Directus or Odoo-like app engines) were considered and rejected. A typed static registry gives the same separation with far less code and upkeep (ADR-021).

### 12.2 Integration providers

```ts
export interface IntegrationProvider {                      // minimal base, the same for every provider
  id: string; kind: 'calendar' | 'crm' | 'projects' | 'files' | string;
  auth: { type: 'oauth'; authorizeUrl(state, pkce): string; exchange(code, pkce): Promise<Tokens>; refresh(t): Promise<Tokens>; scopes: string[] }
      | { type: 'apikey'; validate(key: string): Promise<AccountInfo> };
  health(acct: Account): Promise<ProviderHealth>;
  webhook?: { subscribe(acct): Promise<void>; verify(req): boolean };       // Phase 2: push instead of polling
}
export interface CalendarProvider extends IntegrationProvider {             // kind: 'calendar'
  listEvents(window: { from: Date; to: Date }, acct: Account): Promise<CalendarEvent[]>;
  getEvent(id: string, acct: Account): Promise<CalendarEvent | null>;
}
export interface RecordProvider<TRecord> extends IntegrationProvider {      // CRM, projects, … (later)
  query(filter: Record<string, unknown>, cursor: string | null, acct: Account): Promise<Page<TRecord>>;
  get(id: string, acct: Account): Promise<TRecord | null>;
}
```

- `integration_accounts` stores `provider` and `kind` as registry-validated text.
- `integration_cache` is generic: providers choose their own cache keys.
- A provider can be added without schema changes.
- A provider is always consumed through a module: the `calendar` module reads from the Google provider. Dayline holds read credentials for what it renders, the runtime holds its own for writes, and there is one writer per external system (ADR-014).

### 12.3 Shared entities and cross-module relationships

The brief asks that modules not become silos.

- **Ownership.** Each module owns its tables. External records are referenced, never copied: `external_ref = <provider>:<account>:<id>`.
- **Links.** All relationships, cards included, go in one `entity_links (workspace_id, from_ref, to_ref, kind, meta)` table **from v0.1**. Refs are `<module>:<type>:<id>` strings.
  - **Integrity:** refs are validated at write time against registered entity types. `core/links` removes a record's links when the change feed reports its deletion, and a dangling ref renders as a "deleted item" tombstone chip.
  - **Permissions:** link resolution filters targets by the caller's role and by module visibility.
  - **Schema evolution:** refs are immutable. A renamed type registers an alias in the manifest.
- **Legacy note.** Earlier drafts had a separate `card_links` table; it is replaced by `entity_links`.
- **Deletion.** Deleting a record removes its links. Soft-deleted records keep them until they are purged.
- **URLs are not entity references.** A link to a web page is not a relationship between records. A card's web links are stored on the card, in `cards.web_links` (url, kind, title, in the order given); `entity_links` holds record-to-record relationships only. A card link names exactly one of a `ref` or a `url`.
- **Tasks.** One Tasks module is the action item for the workspace, attachable to any record through links (ADR-029). A CRM follow-up or a commitment is a task with provenance, not a separate entity. A domain gets its own work item only when its lifecycle differs (project issues with workflow states).
- **No graph database.**

### 12.4 Module lifecycle and toggling

| State | What happens | Mechanism |
|---|---|---|
| Bundled | The module is in the static list | Code |
| Validated | At boot: unique module ids and tool names, and `dependsOn` resolvable and acyclic. A failure stops the start | Boot check |
| Schema prepared | At boot: every bundled module's migrations run, enabled or not | The migration runner |
| Enabled (per workspace) | Flag on. The toggle is refused while a module it depends on is off (`core/module-state.ts`) | `workspace_modules` |
| Operational | Routes, tools, search, the Today section and feed events are live | Computed per request |
| Disabled | Flag off. The toggle is refused while an enabled module depends on it. A core module (the Inbox) has no toggle | `workspace_modules` |
| Upgraded | Ships with the application release; migrations at boot. No per-module version | Release |
| Removed | Not in the MVP. Later, an explicit purge command | None |

What disabling does, and how:

| Requirement | How it is met |
|---|---|
| Remove navigation | The web filters its static list by `GET …/modules` |
| Stop exposing agent tools | The tool list is built per request; nothing is cached server-side |
| Not operable through stale cached tools | Step 1 of `runOperation` refuses the call with `MODULE_DISABLED` and a message the model can act on. This is the control that matters, because both MVP runtimes cache tool lists |
| Stop event subscriptions | The feed and the wake decision skip a disabled module's events |
| Stop background operations | A disabled module's operations are refused, so nothing new is written. The trash sweep still empties its trash after 30 days, on or off, because that is the promise made when a record was deleted. Recipes tied to it are disabled through the adapter where it can manage automations; otherwise their tool calls fail with `MODULE_DISABLED` |
| Preserve data, re-enable without migration | Nothing is deleted or migrated. The flag goes back on, and the tables never left |
| Refresh the runtime's view | `adapter.mcp.reload?()` after a toggle, best effort. Talon: a plugin reload through the bridge (untested, OI-4). Hermes: `reload.mcp` |

