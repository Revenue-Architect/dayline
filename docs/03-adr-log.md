# Dayline: Architecture Decision Records

Each record gives a status, the context, the decision and its consequences. Statuses: **Accepted**, **Proposed** (waiting for founder sign-off), **Deferred**. Date: 2026-11-27.

Records marked "Amended 2026-11-27 to match the build" were checked against the code after the first build of M3d (Neon review, finding 15). Each says why the decision changed. The original text stays, marked, not deleted.

ADR-026 to ADR-030, and every record marked "Revised 2026-11-27" or "Amendment (2026-11-27, architecture validation)", come from the independent architecture validation (`reviews/2026-11-27-architecture-validation.md`, written against the founder's `reviews/2026-11-27-architecture-brief.md`) and the founder's decisions of that day. Superseded text is kept and marked, not deleted.

ADR-031 to ADR-039, and every record marked "Revised 2026-11-27 (supplementary validation)" or "Amendment (2026-11-27, supplementary validation)", come from the supplementary architecture validation (`reviews/2026-11-27-supplementary-validation.md`, §15 and §16, written against the founder's `reviews/2026-11-27-supplementary-brief.md`). The founder accepted all of its proposed changes on 2026-11-27 ("Apply all"). Records changed this way are ADR-003, ADR-004, ADR-011, ADR-012, ADR-013, ADR-015, ADR-016, ADR-017, ADR-018, ADR-021, ADR-022, ADR-028 and ADR-029.

---

### ADR-001: Dayline is a client and workspace, not an agent harness
- **Status:** Accepted
- **Context:**
  - Hermes, Talon and OpenClaw already provide reasoning, memory, scheduling, goals and tools.
  - The founder already removed custom proactive infrastructure because it was unreliable.
- **Decision:** Dayline implements no agent loop, memory engine, model router or agent scheduler. Agent work runs in the connected runtime.
- **Consequences:** Proactivity quality depends on the runtime. Dayline differentiates on triage UX, the Inbox model, the cross-runtime experience and packaging.

### ADR-002: Licence is Apache-2.0 everywhere, with DCO sign-off
- **Status:** Decided 2026-12-02 (founder): Apache-2.0 for the whole repository; contributions are signed off under the DCO, with no CLA. Applied in `LICENSE`, `NOTICE` and every `package.json`. Replaces the AGPL draft below (deferred 2026-11-27).
- **Why the change:** the first public audience is self-hosters installing from GitHub, so adoption counts most. Apache-2.0 needs no CLA and carries a patent grant. Giving up clone protection is accepted.
- **The superseded draft follows.**
- **Context:** The product must be open source, sellable and protected against closed SaaS clones. Precedents: Twenty and Plane use AGPL; Cal.com's repository now reads MIT; Sentry uses FSL, which is not OSI open source.
- **Decision:**
  - `apps/*` are AGPL-3.0, with an additional permission stating that runtimes, MCP servers and skills talking to Dayline over its APIs are not derivative works.
  - `packages/contracts`, `packages/ui` and `packages/sdk` are MIT.
  - Contributors sign a CLA from the first outside PR.
  - The free/paid boundary is published up front.
- **Alternative:** Apache-2.0 everywhere, for maximum adoption, giving up clone protection.
- **Consequences:** Commercial licences and paid tiers stay possible. Some enterprises will avoid AGPL. A lawyer should review the CLA.

### ADR-003: One TypeScript deployable plus PostgreSQL
- **Status:** Accepted
- **Decision:**
  - A Hono server on Node 24 LTS, serving the API, SSE, MCP, the PWA and jobs.
  - PostgreSQL 17 with Drizzle ORM and Zod validation. *(Revised 2026-11-27: plain SQL migrations and `pg` replace Drizzle ORM; see the ADR-017 amendment.)*
  - A pnpm monorepo.
- **Why:** One process to operate. Postgres gives the multi-user, concurrency, search and backup needs of a product without a second store.
- **Consequences:** No microservices. Background work runs in-process: an advisory-locked sweep loop in v0.1, plus pg-boss for push and escalation retries from v0.9. Horizontal scaling is not a v1 goal.
- **Revised 2026-11-27 (supplementary validation):** pg-boss is no longer planned (ADR-034). Background work stays the advisory-locked sweep loop plus an in-process send after commit. The deployment shape is two containers, Dayline and PostgreSQL, with no queue, cache or object store.

### ADR-004: The runtime owns scheduling; Dayline owns the triage ledger
- **Status:** Accepted
- **Decision:**
  - Recipes run on the runtime's scheduler (Talon cron and heartbeat, Hermes cron).
  - Dayline jobs cover Dayline's own work only: proposal execution, push fan-out, integration refresh, expiry and snooze sweeps.
  - ~~No transactional outbox or event bus in v1 (deferred to Phase 2, ADR-015).~~
  - **Revised 2026-11-27:** still no outbox, event bus or dispatcher with retries. The action log is now the change feed that the runtime reads by cursor, with an optional wake (ADR-015, revised). Time-based conditions stay in the runtime's schedules; Dayline emits no "overdue" events.
- **Revised 2026-11-27 (supplementary validation):** "push fan-out" above is an in-process send after the card commits, retried by the 60 s sweep, with no queue (ADR-034).
- **Consequences:** On runtimes without a scheduler (ACP CLIs), proactive recipes are unavailable unless the CLI runs behind Talon.

### ADR-005: Runtime adapter boundary with versioned capability descriptors
- **Status:** Accepted
- **Decision:** A `RuntimeAdapter` interface. Each capability is a descriptor:

  ```
  {id, version, ops[], limits?, extensions?}
  ```

  For example, `approvals@1 {ops:[list,respond]}`. The UI and modules check for specific operations rather than booleans. Runtime-specific features live under `extensions.<runtime>.*`.
- **Why:** Two runtimes are in the MVP (Talon and Hermes), with three more planned. Booleans hide real differences.
- **Consequences:** Every screen must define how it behaves when an operation is missing. The contract tests run per adapter.

### ADR-006: Agents deliver work only through Dayline's MCP server
- **Status:** Accepted
- **Decision:**
  - A Streamable HTTP `/mcp` endpoint inside the server, with a bearer token per runtime connection.
  - Cards are created only through `inbox_publish` / `inbox_update`. The exception is runtime-native approval events, which the adapter maps to cards.
  - Talon reaches `/mcp` through Dayline's own stdio shim, `@dayline/mcp-stdio` (MIT, built on the MCP SDK, no OAuth fallback). We chose it over `mcp-remote`, which needs `--allow-http`, has Windows header-quoting problems and falls back to interactive OAuth.
- **Why:** MCP is the one interface every target runtime speaks.
- **Consequences:** Recipe instructions must teach the agent the tools. Tool schemas are part of the public contract (`packages/contracts`) and are versioned.

### ADR-007: The server mediates every runtime and integration
- **Status:** Accepted
- **Decision:** The browser never connects to a runtime or integration directly. The server holds credentials (encrypted at rest) and relays events over its own SSE.
- **Consequences:** One upstream connection per runtime connection. The server can deduplicate, enforce roles and audit. It adds a small amount of latency (target ≤ 300 ms).

### ADR-008: Chat messages stay in the runtime; cards come only from publish or approvals
- **Status:** Accepted
- **Decision:**
  - Dayline indexes sessions (title, last activity, unread) and does not copy message bodies.
  - Proactive messages a runtime posts into a chat mark the session unread. They are **not** mirrored as cards.
- **Why:** This avoids two competing notification systems and keeps the Inbox at "actionable only".
- **Consequences:** Recipes must call `inbox_publish` to reach the Inbox. Offline chat history is limited to cached previews.

### ADR-009: Two approval patterns
- **Status:** Accepted
- **Decision:**
  1. Runtime-native approvals are mapped to cards when the adapter declares `approvals@1`.
  2. Proposal cards with `on_approve: runtime_turn` work on every runtime.

  Both render identically.
- **Consequences:** On Talon, gating depends on the agent following instructions. Client deployments use Hermes until Talon has native approval hooks (D-4).

### ADR-010: Screen context is a reference block, not data
- **Status:** Accepted
- **Decision:**
  - Each turn may carry `dayline_context` v1 (1 KB or less) identifying what is on screen.
  - The agent resolves details through MCP.
  - Injection uses native, cache-safe per-turn context where available. On Hermes that is `prompt.submit.api_text`: the model sees the context, history stores the clean text, and the prompt cache is untouched. Gemini Neon verified this in source. No companion plugin is needed.
  - Otherwise (Talon) it is a fenced prefix, stripped on history reads, with sessions titled explicitly.
- **Consequences:** No runtime fork and no extra plugin. Prompt caches stay intact on Hermes. Hermes turns that carry `api_text` cannot use `steer_queued` or `replace_queued`, which is acceptable.

### ADR-011: PWA first; native shells on demand
- **Status:** Accepted
- **Decision:** A React + Vite PWA covering desktop, iOS 16.4+ and Android. Tauri 2 for desktop only when tray or global hotkeys are requested. Capacitor only if app-store presence is needed. No Tauri on Android.
- **Why:** Tauri's official notifications are local-only. Tailscale issue #14095 (Android notifications over Tailscale) is open. Web Push works on Android Chrome and installed iOS PWAs.
- **Consequences:** Some native features, such as background sync, are unavailable. Urgent items also go to an escalation channel.
- **Revised 2026-11-27 (supplementary validation).** "PWA first" and "no Tauri on Android" stand, with stronger evidence. The clause "Capacitor only if app-store presence is needed" is **removed**. The original text above is kept.
  - Web Push is not implemented in WebView2 and is not supported in Android WebView. A native shell therefore cannot reuse it. A Tauri desktop shell needs its own event channel and native toasts, so it waits for a real request for a tray, autostart or a global shortcut.
  - Capacitor needs a Firebase project per user, or a project-run push relay, and documents `server.url` as not for production. A trusted web activity binds an APK to one domain, so each self-hosted origin needs its own signed APK. Neither fits a self-hosted product.
  - A store app is a later decision that requires a project-run push relay. That is a business decision, not an architecture one.
  - The PWA is the only route to push-when-closed with no vendor project and no second codebase. Web Push over a tailnet on the founder's Android is untested. A one-hour device check settles it before the build (delivery plan §1c.4).

### ADR-012: One primary runtime connection per workspace in v1
- **Status:** Accepted
- **Decision:** A workspace has one primary runtime. Multiple connections per workspace (for example a coding CLI next to Hermes) are deferred.
- **Consequences:** Simpler routing and UI. Talon is single-user per daemon, so one daemon per Talon workspace.
- **Amendment (2026-11-27, architecture validation):** A workspace boundary is a token boundary. A Dayline token limits which modules and tools reach which workspace. It cannot limit the runtime's memory, skills or schedules, which belong to the runtime (ADR-001). Hard separation between workspaces needs a separate runtime profile (a Hermes profile isolates memory, skills and cron) or a separate daemon (Talon is one daemon per tenant). The multi-workspace schema stays; its UI is deferred.
- **See also (2026-11-27, supplementary validation):** ADR-036 states the isolation rule and the switcher timing. This record stands: no multiple runtimes inside one workspace.

### ADR-013: Compose bundles with pinned runtimes, never forks
- **Status:** Accepted
- **Decision:**
  - Ship compose profiles: `dayline+pg`, `+talon`, `+hermes`, `+caddy`.
  - Runtimes are pinned by tag and listed in the compatibility manifest.
  - Dayline never patches runtime images. Integration happens through official configuration, APIs and skills only.
- **Consequences:** Upgrades are a Dayline release that bumps a pin after the contract tests pass.
- **Amendment (2026-11-27, architecture validation):** The release gates and soaks (delivery plan §3) run against an unpatched pinned runtime. The dogfood Talon carries a local patch (`chat_id` on the cron and trigger tools, `HANDOFF.md` §4), which conflicts with "never patches" and means a pass would not transfer to anyone else's install. Before the Talon gate runs, either the patch goes upstream first, or the gate runs on unpatched v5.40.1.
- **Amendment (2026-11-27, supplementary validation):** Talon must be **co-located** with Dayline. The Talon adapter reads `native-bridge.json`, `talon.pid` and `keys/gateway-token` from `TALON_HOME` and calls loopback ports. Talon accepts only stdio MCP servers, so the `@dayline/mcp-stdio` shim also runs on the Talon host. In containers this means a read-only mount of `TALON_HOME` and host networking, or running Dayline natively beside Talon as the founder does now. Hermes has no such constraint: it needs only HTTP MCP and network APIs, so it is the runtime to recommend for containerised client installs (PRD decision D-4). The 48-hour smoke test marks a scenario that needs the local patch "patched only" (ADR-035). The gates still run unpatched.

### ADR-014: Integrations are read-only in v1, owned by Dayline for display
- **Status:** Accepted
- **Decision:**
  - Google Calendar in v0.1 and Microsoft Graph calendar in v0.9 (founder, 2026-11-27), both read-only, behind one `IntegrationProvider`/`CalendarProvider`.
  - Bring-your-own OAuth app.
  - A read-through cache with a 5-minute TTL.
  - Writes happen through the runtime's own tools, gated by approval.
- **Consequences:** Two parties may hold Google credentials (Dayline for reading, the runtime for writing). That is acceptable with one writer.
- **Amended 2026-12-02 (ADR-063):** other integrations come through Composio, and Dayline runs their approved writes itself, so the runtime holds no credential for them.
- **Also:**
  - **External workflow engines** such as n8n connect to the **runtime** (through its MCP or webhooks), not to Dayline-owned connectors.
  - **Multiple calendars:** when the same meeting appears in two calendars, Today shows it once, grouped by start, end and normalised title, with both sources listed.

### ADR-015: Change feed and optional wake for module events (originally "Events and outbox for native modules")
- **Status:** Accepted in a minimal form (revised 2026-11-27). Originally Deferred (Phase 2). The dispatcher design this record first held is **not** adopted; it is kept below for history.
- **Context:**
  - The architecture brief (§8, §30 steps 7 and 8) needs a durable event path in the first proof.
  - Every mutation already writes an append-only `actions` row in its own transaction. A pull with a cursor gives deduplication, batching and restart recovery without a dispatcher.
- **Decision:**
  - **The action log is the change feed.** `actions` gets an ordered sequence column and a guard so a late-committing transaction is never skipped (spec §2). The verb is the module's event name, the subject is the record reference, and the actor says who did it. There is no events table and no second write path.
  - **Browsers** use the feed position as the SSE event id. A reconnect replays from the table, so a server restart loses nothing and the in-memory replay buffer goes away.
  - **The agent pulls.** `workspace_changes` returns verb, record reference, title, actor kind and time for everything after the calling token's cursor, and moves the cursor forward. It carries no record data; the agent fetches what it needs. The agent's own writes are left out. Any runtime with a heartbeat or a cron job and an MCP client can use it, with no runtime-specific code.
  - **The wake is optional, and is a latency optimisation, not delivery.** For verbs that have been switched on for waking (by the person in Settings, or by an installed recipe), and only when the author is not the agent that would be woken, the server asks the adapter for one short fixed turn through the runtime's own inbound path: Talon `POST /send` to a dedicated chat, Hermes a webhook route bound to a cron job, OpenClaw `/hooks/agent`. A wake is never retried. If the runtime is down, the wake is lost and the next heartbeat catches up from the cursor.
  - Time-based conditions (`overdue`) stay in the runtime's schedules, which query the workspace. Dayline emits no time events, and the 60 s sweep emits none.
- **Not adopted:** an `events` table, pg-boss dispatch, debounce windows, a stale cut-off, a dead-letter table and per-workspace wake budgets. Revisit only if push delivery with retries is shown to be necessary; pg-boss (transactional `send`) and graphile-worker are the candidates. pg-boss stays planned for Web Push and escalation only (ADR-017).
- **Amendment (2026-11-27, supplementary validation):** the sentence above no longer holds. pg-boss is removed from the plan (ADR-034), and notifications derive from card state with no queue. One wake verb is added, `tasks.task.assigned`, which fires when a task is assigned to the agent (ADR-038). It is opt-in like every wake verb, and the author rule is unchanged: only a change authored by someone other than the agent wakes it.
- **Consequences:**
  - A wake costs a full runtime turn (about 50K input tokens for a one-word turn on the test Talon, validation report §F.3), so the wake list stays short and opt-in.
  - Two different agents could wake each other. That case is outside the MVP and is noted, not designed. An agent's own writes never wake it.
  - Origin tracking is the `actor` column; deduplication, batching and restart recovery come from the stored per-token cursor (architecture §6.6). The record is authoritative; delivery to the runtime is best effort.
- **Original design, Deferred to Phase 2 (superseded 2026-11-27, kept for history):**
  - Domain events written in the same transaction to an `events` table and dispatched through pg-boss.
  - Dedupe, debounce and a stale cutoff.
  - An `origin=agent` loop guard.
  - Per-workspace wake budgets.
  - Dayline emits events; the runtime decides whether to act (webhook wake on Hermes, `POST /send` on Talon).
  - Per-entity sequence numbers preserve order.
  - Events inside the debounce window are batched into one summary payload.
  - While the runtime is down, events older than the stale TTL go to a dead-letter table and are not replayed, which avoids a wake storm on reconnect.
  - Time-based conditions (`task.overdue`) are emitted by the 60 s sweep as events only.
- **Amendment (2026-12-02, ADR-060):** a handover (a task given to the agent) always starts the agent. The per-module switch covers other changes only, and lives in Settings → Your agent.

### ADR-016: No direct LLM path in Dayline v1
- **Status:** Accepted
- **Decision:** No LiteLLM or model calls from Dayline. Small AI tasks, such as titles and parsing quick capture, go to the runtime as short turns. A later optional "utility model" setting can be added.
- **Consequences:** Some small features feel slower. All model configuration and cost stays in the runtime.
- **Amendment (2026-11-27, supplementary validation):** ADR-016 stands. Quick capture ("call Sam tomorrow 3pm") uses a **deterministic local parser first**. It creates the task directly with no model call. Text it cannot parse goes to the agent as an ordinary turn (FR-AI-3). The utility model stays deferred. Its trigger is measured latency or cost of small turns in the dogfood, and its shape would be one setting: an OpenAI-compatible base URL and key, called with one `fetch`, with no SDK and no router. Dayline never touches subscription credentials (PRD §3).
- **Amended 2026-11-29 (ADR-047):** the deterministic parser is built: chrono-node on the Tasks inline add and the palette, shown before creating, with the words kept as text when the person asks. The dedicated capture/share flow and its agent fallback remain planned.

### ADR-017: Stack choices
- **Status:** Accepted (versions checked on npm 2026-11-27); amended three times on 2026-11-27 (below)

| Layer | Choice | Version | Licence |
|---|---|---|---|
| Server framework | Hono | 4.13.x | MIT |
| Database access | `pg` with plain SQL migrations (was drizzle-orm 0.45.x, replaced 2026-11-27) | | MIT |
| Auth | better-auth | 1.7.x | MIT |
| ~~Jobs (v0.9+, Web Push and escalation only)~~ | ~~pg-boss~~ removed 2026-11-27 (ADR-034): no queue | ~~12.x~~ | |
| Push | web-push, pinned to 4.0.0 exactly (2026-11-27) | 4.0.x | MPL-2.0 |
| MCP | @modelcontextprotocol/sdk (speaks MCP 2025-11-25; v2 comes with the Hermes adapter) | 1.32.x | MIT |
| Router | @tanstack/react-router | 1.170.x | MIT |
| Chat components | none yet (was @assistant-ui/react 0.15.x; the chat screen is hand-built). ~~Streamdown 2.8.1~~ replaced by **`react-markdown` 10.1.0** (ADR-032, Amended 2026-11-27 to match the build) | 10.1.0 | MIT |
| Generative UI | none yet (was @openuidev/react-lang 1.2.x; plain text and typed card kinds carry v0.1). **`@openuidev/react-lang` 1.2.0 returns** with ADR-031, built in M3d (2026-11-27) | | MIT |
| PWA | ~~`vite-plugin-pwa` 2.0.0~~ not used: a hand-written `apps/web/public/sw.js` and `manifest.webmanifest` (ADR-034, Amended 2026-11-27 to match the build) | | |
| Dates | `temporal-polyfill` 1.0.8 (added 2026-11-27, M3c) | 1.0.8 | MIT |
| Talon MCP shim | `@dayline/mcp-stdio` (own package) | — | MIT |
| Other | React 19, Vite, TanStack Query, Tailwind 4, Radix, Motion | | |

- **Amendment (2026-11-27, M1 build):** v0.1 uses `pg` with typed repository functions and plain ordered SQL migrations generated from spec §2, instead of Drizzle ORM, because there are fewer moving parts for a small schema. Revisit when module tables grow. Local development and tests use `embedded-postgres` 17.12, a real Postgres with no Docker needed. On this PC the `docker` CLI points at a home server, so it is not used for development.
- **Amendment (2026-11-27, architecture validation):**
  - `@assistant-ui/react` and `@openuidev/react-lang` are removed from the stack until a need appears. The validation found neither among the web app's dependencies. A new ADR brings either back.
  - `@modelcontextprotocol/sdk` 1.32.x speaks MCP revision 2025-11-25, not 2026-07-28. Revision 2026-07-28 (no `initialize` handshake or sessions; the tool list may vary by the authorization presented) is implemented by the v2 packages. Stay on v1 until the Hermes adapter (M5), which can act on `list_changed`, then move to v2.
  - pg-boss is limited to Web Push and escalation delivery (v0.9). It is not used for events (ADR-015).
- **Amendment (2026-11-27, supplementary validation):**
  - **pg-boss is removed.** A card is durable, so a push is a latency optimisation. It is sent after commit, best effort, and retried by the 60 s sweep (ADR-034). pg-boss needs Node 22.12 or later and its own schema, and it comes back only if delivery failures are measured.
  - **Added:** `web-push` 4.0.0 pinned exactly (MPL-2.0, ESM-only, maintained again after a 34-month gap; fallback `@block65/webcrypto-web-push`, MIT); ~~`vite-plugin-pwa` 2.0.0 and Streamdown 2.8.1~~ (M3d; neither was used, Amended 2026-11-27 to match the build: `react-markdown` 10.1.0 and a hand-written service worker instead, ADR-032, ADR-034); `@openuidev/react-lang` 1.2.0 (M3d, ADR-031); `temporal-polyfill` 1.0.8 (M3c). `rrule` is rejected (maintenance mode); `rrule-temporal` 2.3.0 is the choice when native recurrence is needed. MinIO is rejected (archived).
  - **Adopt when first needed**, all headless and a fit for the design system: TanStack Table 9.3.1 with TanStack Virtual (audit view, M6), `cmdk` 1.1.1 through the shadcn Command component (command palette, M6), CodeMirror 6 then Tiptap 3 (editor upgrade, M8). Avoid BlockNote's `xl-*` packages (GPL-3.0 or commercial) and Tiptap's paid AI extension.
  - **Amended 2026-11-29 (ADR-047):** the editor upgrade is BlockNote 0.57.0 (MPL-2.0, built on Tiptap 3) over stored Markdown, not CodeMirror then Tiptap; `cmdk` is in use (the palette); chrono-node 2.10.3 parses quick-add dates. `rrule` stays rejected for `rrule-temporal` when recurrence is needed.
  - **MCP SDK v1 support window:** v1 receives fixes for at least six months after 2026-07-27. The move to v2 at M5 therefore has little slack.
  - **Postgres:** pin `postgres:17`. The official Postgres 18 image changed its data directory, and a volume mounted at the old path will not persist data (ADR-039).
- **Consequences:** web-push is MPL-2.0, a file-level copyleft that is compatible as an unmodified dependency. Pin exact versions in the lockfile.

### ADR-018: Proactive behaviour ships as recipe packs
- **Status:** Accepted
- **Decision:** Recipes are versioned packs per runtime:
  - a skill or instruction text with the house rules
  - schedule definitions
  - card kinds and a `dedupe_key` scheme
  - a test fixture

  Recipes are written once as a runtime-agnostic `RecipeSpec` (`recipes/<key>/`: spec, Markdown prompt, fixtures, optional per-runtime overrides). Each adapter's `recipes.install(spec)` packages it.
  They are installed through `automations.cron@1` where the runtime supports it (Hermes: `POST /api/skills` plus `POST /api/cron/jobs` with `deliver: "local"`), or by a guided manual checklist (Talon v0.1). A prerequisite probe for mail tools runs at install time.
- **Consequences:** Recipes are runtime-specific artifacts maintained alongside the adapters, and covered by the contract tests.
- **Revised 2026-11-27 (supplementary validation).** The original decision above is kept for history. Until M5 and a passed smoke test:
  - **A recipe is one skill or instruction file plus one native schedule, installed by hand.** There is no `RecipeSpec`, no `recipes.install(spec)` per adapter, no `recipes` table, no recipe manager (FR-RC-4) and no prerequisite probe (FR-RC-6).
  - **Why:** the `RecipeSpec` layer is custom proactive workflow infrastructure built ahead of evidence, with one runtime and zero proven recipes. It repeats the pattern the founder abandoned (ADR-001). Almost every judgement step (is this an opportunity, is this noise, is this a duplicate) is the model following instructions, and infrastructure cannot fix that.
  - **When it returns:** the second runtime exists (M5) and at least one recipe has passed the 48-hour smoke test (ADR-035). Managed recipes then ship at v0.9 if earned. FR-RC-4 and FR-RC-6 move to v0.9.
  - House rules still travel in every recipe skill (ADR-028).

### ADR-019: Proposal execution is nonce-bound, visible and fire-and-persist
- **Status:** Accepted (from Gemini Neon review B6/B7)
- **Decision:**
  - On Approve, the server sets a one-time `approval_nonce` and `payload_sha256 = sha256(canonical{instruction, payload})`, and locks the card as `executing`.
  - The Approve UI shows the agent-written instruction verbatim beside the payload.
  - Dispatch sends at most once (guard: `execution_started_at is null`) and never blocks waiting for completion.
  - A timeout yields `outcome=unknown`, with a guarded Retry, never a plain re-Approve.
  - MCP tools cannot change an executing card.
  - The agent must verify state, nonce and hash through `inbox_get` before any outward action (house rule 3).
- **Consequences:** Forged `dayline_approval` blocks in injected content are useless without a live executing card whose nonce matches. A duplicate send after a restart is prevented. Protection on Talon still depends on the agent following instructions (PRD §8.3).

### ADR-020: On Hermes, outward tools stay native-gated
- **Status:** Accepted (from Gemini Neon review M3)
- **Decision:**
  - In client profiles, mail-send and CRM-write tools stay behind Hermes's native approval.
  - A native approval that comes from an approved proposal's execution session is merged into the same card as a one-tap confirm step.
  - Auto-confirmation waits for Gate 0 evidence (OI-3).
- **Consequences:** Approving costs one extra tap, but runtime-level gating holds even if the agent is prompt-injected.

### ADR-021: Extension contracts, first-party only until v2 (originally "Four decoupled extension systems")
- **Status:** Accepted; revised 2026-11-27 (three contracts, not four)
- **Decision (revised 2026-11-27):**
  - There are **three** extension contracts: runtime adapters, application modules and integration providers. Each has its own contract and registry (architecture §12). None imports another's internals.
  - **Presentation** (navigation, Today sections, commands, record panels, reference chips) is part of the module contract, as typed slots built from `@dayline/ui` (ADR-025). It is not a separate surface.
  - **Agent extensions** (skills, MCP servers, tools) are owned by the runtime and need no Dayline registry. Dayline ships recipes as content (ADR-018) and shows management screens per declared capability.
  - All three are first-party and compiled in until v2.
  - **Refresh is best effort.** After a toggle the server calls `adapter.mcp.reload?()` as a courtesy; enforcement is at call time (ADR-027). The transport is stateless, so there is no server push (spec §5).
- **Original decision (kept for history):** The four extension systems are runtime adapters, application modules, integration providers and agent extensions (recipes plus the MCP surface). They have separate contracts and registries (architecture §12). All are first-party and compiled in until v2. Toggling a module makes the server call `adapter.mcp.reload?()` or the agent re-list its tools. The transport is stateless, so there is no server push (spec §5).
- **Why:** This covers the brief's extensibility goal without the cost of a plugin sandbox or marketplace. Heavier module frameworks (Backstage-style plugin hosts, Directus or Odoo-like app engines) were considered. A small typed static registry gives the same separation with far less code and upkeep.
- **Contract details** (architecture §12, spec §7):
  - Modules are split into `manifest`, `server` and `client`.
  - Runtime types, provider ids and entity kinds are open, registry-validated strings, with no DB enums.
  - Adapter-specific data travels as an opaque `adapterContext`.
  - Behaviour is chosen from capability operations, never from runtime names.
  - All links go through one `entity_links` table from v0.1.
  - Secondary agents get `mcp_tokens` with `actor_type='external_client'` and no runtime connection.
  - **Revised 2026-11-27:** a module's manifest carries `id`, `title`, `summary`, `dependsOn`, `requires`, `entities` and `events`. Its server part carries `operations` (which replace separate `routes` and `mcpTools`), `resolveRef`, `search`, `today`, `guide` and `migrations`. A tool name starts with the module id, so there is no separate `toolPrefix`, and there is no per-module `version`.
  - **Revised 2026-11-27 (supplementary validation):** a module's client part gains one slot type, `agentCommand {label, instruction}`, for AI commands on its records, and an optional list of generated-UI components that join the shared library (ADR-031, architecture §12.1). Agent commands, generated-UI components, notification reasons and export formats are each an optional entry in the module's manifest or client part. No area adds a second extension mechanism.
- **Consequences:** Adding a module or a provider never touches adapters, and the reverse holds too. Public SDKs come later, from the same contracts.

### ADR-022: Lessons from the reference-app notes
- **Status:** Accepted
- **Decision:** These ideas come from (internal notes) as concepts only:
  - the day note (v1.0)
  - day close as a recipe (v1.0)
  - undo for agent edits (v1.0)
  - one-click "connect other AI apps" (v1.0; *revised 2026-11-27: v0.1, M4, ADR-037*)
  - an agent usefulness view (v0.9)
  - an adaptive switchable right panel (v0.1)
  - `calendar_find_free_time` (v0.9)

  No a reference app code, text or assets are used.
- **Handling:** (internal notes) is an **internal research note**. It stays out of the public repository (ADR-023).

### ADR-023: Clean-room hygiene for reference apps
- **Status:** Accepted
- **Decision:**
  - Research notes about closed reference apps stay **internal**: the reference-app notes and anything derived from inspecting a commercial binary. They never ship in the public repository.
  - Requirements are written in Dayline's own words.
  - **The visual direction is the founder's decision:** black background, white card surfaces, vermilion accent, a calm look. It is a general style, kept as is.
  - Before the public release, a brand pass makes sure Dayline's **logo, icons, illustrations, wording and screen layouts are its own**, with no reference app's assets or pixel-level layouts reproduced.
- **Why:** Gemini Neon flagged that inspecting a commercial app's bundle and binary strings may conflict with its licence terms, and that publishing those notes creates avoidable legal risk.
- **Consequences:** The founder should check a reference app's licence terms, and keep the inventory private or delete it.

### ADR-024: UI primitives are morphlet-web, FluidKit and Watermelon UI
- **Status:** Accepted (founder, 2026-11-27)
- **Decision:**
  - **morphlet-web**, vendored from KaizenOS, is used for multi-state buttons and every surface that morphs out of a control (one card per surface).
  - **FluidKit** (`@fluidkit/react` 2.0.0, MIT) is the core motion primitive layer: springs, press, indicator, drag, lift, layout, glass.
  - **Watermelon UI** (MIT, via the shadcn registry) supplies components and blocks.
  - This brings in **Tailwind CSS 4** (already listed in ADR-017) and a shadcn `components.json`.
  - Emil Kowalski's design-engineering rules govern motion.

  The contract is `docs/08-ui-system.md`.
- **Consequences:**
  - The hand-written CSS is migrated gradually.
  - Upstream morphlet is React Native only, so Dayline maintains the web port, with local edits marked.
  - Every copied Watermelon component is recorded in `THIRD_PARTY_NOTICES.md`.

### ADR-025: One design-system package, `@dayline/ui`, fed by the shadcn registry
- **Status:** Accepted (founder asked for "a design system… all the primitives in one place and reusable", 2026-11-27)
- **Decision:**
  - `packages/ui` is the design system. Apps import every reusable primitive from `@dayline/ui` and its stylesheet from `@dayline/ui/styles.css`. App CSS keeps layout only (shell, rail, page frame, inbox grid, chat layout).
  - Tokens (`--dl-*`) stay the single source of truth. The Tailwind theme maps both Dayline names and the shadcn semantic names onto them, so registry components render in Dayline's look without per-component colour edits. Dayline's vermilion is `brand`; shadcn's `accent` stays the hover grey.
  - Registry components come in through the shadcn CLI (pinned in `packages/ui`) with Watermelon UI configured as the `@watermelon` namespace, land in `src/components/ui/`, and are owned and restyled in place.
  - Dayline-only primitives (SegmentedTabs, SwipeRow, MenuItem, Field, useGrowFrom, Toaster…) sit beside them; morphlet wrappers stay in `src/motion/`.
  - Toasts use **sonner** (MIT, Emil Kowalski), for the 5-second undo after a swipe (FR-IN-9).
  - A dev-only gallery (`apps/web/ui.html`) shows every primitive, and Playwright checks (`apps/web/tests/`) drive it.
- **Consequences:**
  - Tailwind's preflight is on; app CSS no longer resets the base.
  - The bundle grows with radix, motion and sonner (about 706 kB before code-splitting, up from 479 kB).
  - New UI work starts with: search `@dayline/ui`, then the registry, then build. The steps are in `packages/ui/README.md` and the `dayline-ui` project skill.

### ADR-026: Every capability is a module on one contract; native business modules are first-class
- **Status:** Accepted (founder, 2026-11-27: "it's all extensible modules that are first class if ever built or used")
- **Context:** The PRD non-goals and architecture §12 said CRM, Projects, Finance and Knowledge are never native and come only through integration providers. The architecture brief (§2, §12, §17, §23) describes them as optional native modules, and its central claim is that the module contract can host them without redesign.
- **Decision:**
  - Every capability is a module on the same contract (ADR-021, architecture §12.1): Inbox, Today, Chat, Tasks, Notes and Calendar, and any future CRM, Projects, Knowledge or Finance. A module has the same standing whether it ships now or later: the same operation path (ADR-027), agent tools, links, search, change feed, UI slots and toggle.
  - Native business modules are allowed by the architecture. There is no "never native" list and no second class of module. A module is built when it is needed or used, and a new module still needs PRD requirements (delivery plan §5).
  - A module's data can come from a native store, from an integration provider (ADR-014), or from both. That is a choice made per module, not a policy. Where a provider is the source, it stays read-only and the runtime writes (one writer per external system).
  - Nobody is forced into native modules: Assistant mode is every optional module off with Chat as home (FR-SH-7).
  - This supersedes the non-goal "No native Calendar server, CRM, Projects tool, Finance/accounting, or a separate Knowledge app" (PRD §3), the "never native" wording in architecture §12, and the "Decided-out" row for business modules in `06-brief-coverage.md`.
- **Consequences:**
  - Only wording changes now. No CRM, Projects, Finance or Knowledge module is in the v0.1 to v1.0 scope. Tasks and Notes are the first native modules (delivery plan M3b), and Calendar follows with the first provider (M3c).
  - A CRM follow-up or a commitment is a task with provenance (ADR-029), not a new record type. A module gets its own work item only when its lifecycle differs (project issues with workflow states).
  - Third-party in-process modules stay out until v2 (ADR-021). Modules are first-party.
  - Solo-maintainer load (architecture R9) is the practical limit on how many modules ship, not the contract.

### ADR-027: One operation path; a module toggle is authorization, checked on every call
- **Status:** Accepted (founder, 2026-11-27)
- **Context:**
  - The architecture said a module toggle "changes only visibility" and relied on the agent re-listing its tools. The transport is stateless, so the server cannot push a changed list (spec §5).
  - Both MVP runtimes keep stale tool lists by design. Talon caches a server's tool list until a plugin reload (source reading). Hermes freezes a session's tool set until `/reload-mcp`, `/new` or compaction (documentation). A disabled module's tools stay callable from a cached list.
- **Decision:**
  - `runOperation(scope, operation, input)` is the one path for people (REST) and agents (MCP). In order: (1) is the operation's module enabled for the workspace, else `MODULE_DISABLED`; (2) may this kind of actor call it, and does its grant cover this module and effect, else `FORBIDDEN`; (3) validate the input; (4) in one transaction, reserve the idempotency key, run the handler, append the `actions` row and complete the idempotency record; (5) after commit, emit to SSE and decide on a wake. A REST route and an MCP tool hold no rule of their own.
  - **A toggle is authorization.** A disabled module refuses every call with a message the model can act on. Its data is never touched, and re-enabling needs no migration. A transaction in flight when a toggle happens completes.
  - The tool list is built per request from the modules that are enabled and granted to the token. `adapter.mcp.reload?()` after a toggle is a best-effort courtesy, not the control.
  - Agent tokens carry grants per module and effect (`tasks:write`, `notes:read`). The primary runtime's default is write on every enabled module; a secondary agent gets what it is given.
  - Human-only operations (approve, deny, retry; module toggles; tokens and grants; runtime and integration connections; purge, export, membership) never get a tool entry. Agent-only operations (publish a card) never get a route.
  - Modules are checked at boot: module ids and tool names are unique, and `dependsOn` is resolvable and acyclic. A toggle is refused while an enabled module depends on the module being switched off.
- **Consequences:**
  - The Inbox moves onto this path as the first module (delivery plan M3b). `MODULE_DISABLED` is a new error code (spec §13).
  - Chat turns and background runs use the same token, so Dayline cannot apply a different policy to unattended runs. Hermes has its own approval mode for cron runs; Talon has none.
  - Approvals stay where they are (ADR-009, ADR-019, ADR-020).
- **Amended 2026-11-30 (founder, entropy plan P1 and P2): the Inbox is on this path, and where the path stops.**
  - The Inbox's writes are operations like every other module's. `inbox_publish` and `inbox_update` (agents) and `inbox_act` and `inbox_edit_draft` (people) run in the runner's transaction, which reserves the idempotency key and writes the log rows (`inbox.card.<verb>` on `inbox:card:<id>`). The card's live update, its notification and an approved action's dispatch run after commit, never on an idempotent replay. The REST routes `POST …/inbox/:id/actions` and `PATCH …/inbox/:id/draft` are gone; the Inbox's two reads stay REST.
  - **Settings writes stay on their REST routes:** module switches (`PUT …/modules/:id`), agent tokens and push subscriptions. *Why:* they do other jobs than a record write. A switch already logs its change and refreshes the runtime's tools; issuing a token needs owner or admin and returns a secret once; a push subscription belongs to one signed-in browser. As operations they would gain nothing from versioning or replay, and the operation contract would carry transport and credential concerns.

### ADR-028: Agent guidance travels in tool descriptions and a guide tool; MCP `instructions` is a bonus
- **Status:** Accepted (founder, 2026-11-27)
- **Context:** The house rules and per-module guidance were planned as the MCP server's `instructions` string (spec §5.3). Talon's MCP hub proxy declares tools only and forwards no `instructions` (source reading). Hermes stores them and never passes them to the model (an open upstream issue). On both MVP runtimes the model never sees them, and ADR-019's house rule 3 depends on the agent following it on Talon.
- **Decision:**
  - Rules the model must follow go where every runtime shows the model: in the **tool descriptions** where the rule applies (a short form of house rule 3 in the `inbox_publish` description, within the 400-character limit), and in a **`workspace_guide` tool** that returns the enabled modules, what each is for (its `summary`), its record types and its rules (its `guide`), and the house rules in full.
  - The server still sends `instructions` with the same rules, as a bonus. OpenClaw includes them, up to 2,000 characters.
  - Recipe skills (content installed into the runtime, ADR-018) repeat the rules for background runs.
- **Consequences:**
  - Rule 3 has a delivery path on Talon before the Dayline skill exists (M4). The skill still ships with the first recipe.
  - A newly enabled module is understood through `workspace_guide` and its tool descriptions, with no change to the runtime's system prompt.
  - The guide tool counts in the tool-schema budget (spec §5.2).
- **Amendment (2026-11-27, supplementary validation):** `workspace_guide` is also the channel for the generated-UI component list. The output of the OpenUI library's `prompt()` goes into it (ADR-031). A rule that keeps a notification and a card from duplicating each other goes there too: "if you publish a card, do not also send its content to a messaging channel" (ADR-034).

### ADR-029: One Tasks module is the shared action item; a commitment is a task with provenance
- **Status:** Accepted (founder, 2026-11-27)
- **Context:** Architecture §12.3 planned domain-specific task tables plus a unified read projection. CRMs converge on two layers instead: Odoo's activity beside its project task, HubSpot tasks with associations, Twenty's task with task targets (documentation).
- **Decision:**
  - The Tasks module is the action item for the whole workspace, attachable to any record through `entity_links`. A CRM follow-up, a commitment captured from a meeting note, and a commitment card's "Track it" are all tasks with their source linked.
  - A commitment starts as an Inbox `commitment` card. Approving it ("Track it") creates a task linked to the card's source.
  - A domain module gets its own work item only when its lifecycle differs from a task (for example project issues with workflow states). Otherwise its work items are tasks linked to its records.
  - Goals are not tasks and not a Dayline record. They stay in the runtime (FR-AG-7). A Dayline goals module waits for a request for objectives that are independent of the runtime.
  - This replaces the "unified read projection" in architecture §12.3.
- **Consequences:** One list on Today and one place to track what is owed. The agent uses the same `tasks_*` tools whatever created the task. FR-TK-1 and FR-RC-3 change (PRD §7).
- **Amendment (2026-11-27, supplementary validation):** a task gains a minimal `assignee`, `person` or `agent`, and "assigned to the agent" becomes one wake verb (ADR-038). This is the persistent-objective mechanism. It adds no goals module, and ADR-029's statement that goals stay in the runtime stands.

### ADR-030: Search is federated across modules for the MVP
- **Status:** Accepted (founder, 2026-11-27)
- **Decision:**
  - Each module contributes a query over its own generated `tsvector` column (PostgreSQL full-text search with a GIN index). Core merges the results with `UNION ALL` and a rank behind the `workspace_search` tool.
  - A disabled module is skipped by construction. Provider-backed records are searched through the provider's own search.
  - No unified `search_documents` table, no embeddings, and no `pg_trgm` until needed. `pg_trgm` comes in only if title typeahead requires it.
- **Why:** Federated search is always fresh, has nothing to index or backfill, and cannot drift from the records. A unified index adds an indexing path that can fall out of step.
- **Consequences:** Ranking across many modules may be uneven. Revisit a unified table when ranking is poor, or when external records must be searchable without calling the provider. Architecture §12.1 `search` is a query only; there is no `index` function.

### ADR-031: Generative UI is one declarative catalog format, delivered on cards
- **Status:** Accepted (founder, 2026-11-27: "Apply all"). Built in M3d, item 3 (founder's sequencing).
- **Context:**
  - FR-CH-8 named OpenUI as "could, v1.0". The ADR-017 amendment removed `@openuidev/react-lang` from the stack until a new ADR brought it back. This is that ADR.
  - Neither runtime gives Dayline a portable generated-UI path. Talon's bridge carries text deltas, reasoning and tool events. Hermes's generative UI lives in its Desktop plugin system, and neither runtime emits AG-UI. Talon's MCP hub proxies tools only, so a `ui://` resource never reaches a client (supplementary validation §1.2).
  - The founder has run A2UI 1.0, OpenUI dashboards and MCP Apps widgets as Hermes plugins. That shows models emit these formats reliably. It is not a source for code (ADR-023).
- **Decision:**
  - **One declarative format, OpenUI Lang** (`@openuidev/react-lang` 1.2.0, MIT), behind Dayline's own `body.format: "markdown" | "openui"`. The block is stored as text. Dayline's library is defined with `createLibrary` over `@dayline/ui` primitives, so every rendered component is the design system. A first set of about ten: ~~Stack, Heading, Text, KeyValue, Table, Badge, Chart (one basic chart), Field, Button and RecordChip~~ (13 components were built; see the amendment below).
  - **Delivery is a tool argument, not the chat stream.** The agent passes the block as a string argument of `inbox_publish`. That is the one path that is the same on every runtime. In chat, the same block inside a fenced code block renders with the same component.
  - **Validation at publish.** The server parses the block against the library and refuses unknown components with an error the model can correct, as `runOperation` already does for input. ~~If `@openuidev/lang-core` does not run in Node (unverified, OI-7), validation happens in the browser and a plain-text fallback renders.~~ It runs in Node (OI-7 is settled), so the server validates. The browser keeps a plain-text fallback for a block that renders nothing.
  - **Guidance:** the library's `prompt()` output goes into `workspace_guide` (ADR-028).
  - **Actions, three kinds only.** (1) A Dayline operation (`tasks_update`, `notes_create` and the like): the web app calls `POST /api/w/:ws/ops/:name` as the signed-in person, so module state, grants, validation and the action log apply (ADR-027). (2) Ask the agent: a chat turn with the card as context (ADR-010). (3) Open a link, on a user click only. No action calls a runtime tool directly, and none sends, writes outward or pays. Those stay proposal cards (ADR-019). Data bindings map only to read operations. On write actions the client shows the operation's own title from the manifest, not only the agent's label, so a label cannot lie about what the button does.
  - **A disabled module's button shows as unavailable.** There is no new permission model.
  - **`summary` stays mandatory text**, so every card has a text form for clients that cannot render a block, such as Claude Code.
- **Amended 2026-11-27 to match the build** (M3d item 3):
  - **The library has 13 components,** defined in `apps/web/src/genui/define.ts`: Stack, Heading, Text, Facts, Fact, Table, Tag, BarChart, Row, RecordLink, ActionButton, AskButton and LinkButton. They replace the planned KeyValue, Badge, Chart, Field, Button and RecordChip. *Why:* the names say what a card needs (facts, a tag, one bar chart, a record link), and a button comes in three kinds (an operation, a question to the agent, a link), so each is checked on its own. There is **no `Field` yet**, because no form needs one. It is added when one does.
  - **Validation is built, and it is stricter than planned.** At publish and at `inbox_update` the server refuses: an unknown component, an unresolved reference, a statement that is never used, a cut-off program, a missing root, an `ActionButton` whose operation is not a Dayline operation name, a `LinkButton` that is not `https`, and a card with no plain-text `summary`. *Why:* each is a failure a model makes, and a button's operation becomes a path segment of the ops route.
  - **An `ActionButton` caption shows what the button does,** not only the agent's label: the module title, the verb and the fields it will change, for example "Tasks: update · status done". *Why:* a manifest has a title per module, not per operation, and a caption built from the operation name and its input cannot be written by the agent. A disabled module's button shows as unavailable.
  - **Agent Markdown never loads a remote image.** It shows "(image not shown: alt)" instead (ADR-032; wording changed 2026-11-28).
- **Amended 2026-11-28 (conformance check): an `ActionButton` must name an operation a person can run.** Publishing or updating a card refuses an `ActionButton` whose operation does not exist, or exists only for agents (for example `inbox_publish`), with an error that names it. *Why:* the name was checked only by its shape, so a typo failed only when the person tapped the button. The check uses the registered operations (`InboxService.buttonOperations`, set by `createPlatform`).
- **Amended 2026-11-30 (entropy plan P2): which operations generated UI may run.** Any operation a person may run, except one marked `generatedUi: false`: today `inbox_act` (approve, deny, snooze, dismiss, done, retry, reopen) and `inbox_edit_draft`. One rule (`OperationRunner.personOps()`) feeds the web's catalog (`GET …/ops`) and the server's check of `ActionButton`, `Query` and `Mutation` at publish; the browser also refuses any run outside that catalog, including an `ActionButton` in a chat block. *Why:* approving or editing a proposal belongs in the Inbox, where the person sees the exact payload (ADR-019).
- **Amended 2026-11-28 (founder: a suggested action "shouldn't leave it as a message in the composer… auto send it to the agent as a prompt to work on asap"):**
  - **An `AskButton` sends its request at once.** Clicking it opens the Assistant and sends the request as the person's turn in the Assistant's own chat, with what they have open as context, exactly the "chat turn with the card as context" of action (2). The build had stopped at filling the composer for the person to send. The button then reads "Sent to your agent" and is disabled, so a second click cannot send it twice.
  - The send waits until the Assistant's conversation is known and no reply is streaming, so it never opens a second chat or talks over the agent. If it fails, the request is left in the composer with the error.
  - *Why this is safe:* the turn is only a request. Anything the agent then does outward (send, write, pay) still arrives as an approval card (ADR-019); Dayline operations stay `ActionButton`s run by the person. The component's guidance tells the agent to use `AskButton` for work it should start on.
  - Test: `apps/web/tests/app.spec.ts` "a generated card body renders… send the agent a request" checks one turn, in the Assistant's chat, with the card as context.
- **Amended 2026-11-28 (founder: "I need all openUI components and OpenUI dashboards (self hosted only) and the pinned dashboards, forms inside cards, more chart types, and MCP Apps"). This replaces the 13-component library and the deferrals above:**
  - **The library is OpenUI's own standard library,** `openuiLibrary` from `@openuidev/react-ui` (MIT): layout, text, charts, tables, forms and inputs, tabs, accordions, modals, images, callouts and the rest, so nothing OpenUI offers is rebuilt by hand. It is themed with Dayline's tokens through OpenUI's `ThemeProvider` (light and dark), and **extended** (`openuiLibrary.extend`) with Dayline's own pieces that have no OpenUI equivalent: `RecordLink`, and the three button kinds as **actions** (`ActionButton` → a Dayline operation run as the person, `AskButton` → a request to the agent, links → `@OpenUrl`). Chat blocks use the same library. The renderer and library load only when a block or dashboard is on screen (a lazy chunk), so the Inbox stays light. *Why:* the founder asked for every OpenUI component and no rebuilding from scratch; ADR-025's rule that reusable UI is the design system still holds for Dayline's own screens, and generated UI is themed to match it.
  - **Forms inside cards** use OpenUI's form components and `$state`. Submitting runs a Dayline operation through `Mutation` and `@Run`, as the person, with the same rules as an `ActionButton`: a person-runnable Dayline operation, shown with its module and verb, never an outward action (those stay proposal cards, ADR-019).
  - **Data:** `Query(op, args, defaults, refreshSeconds?)` runs a Dayline **read** operation as the viewer through the renderer's `toolProvider`, and `Mutation` a person-runnable write. The server refuses a block whose `Query` names a write, or whose `Mutation` names an operation a person cannot run. Results are scoped like any other call: workspace, module toggles and grants apply.
  - **Dashboards, self-hosted only,** in a new `views` module (ADR-042): a saved OpenUI program with live queries, created and edited by the agent (`views_create`, `views_update` with OpenUI's edit mode and `mergeStatements`) or by a person, opened on its own page, and **pinned** to Today and the rail. Nothing goes to OpenUI Cloud or its Gateway; no `THESYS_API_KEY`. Every open re-runs the queries, with no model call.
  - **MCP Apps (ADR-042):** Dayline is an MCP Apps **server** (its tools carry `ui://` widgets built from Dayline's own renderer, so Claude, ChatGPT and Hermes Desktop show Dayline cards and dashboards) and an MCP Apps **host** for widgets from MCP servers the person connects in Settings, in a sandboxed iframe. Agent-authored HTML is still refused: the host shows only `ui://` resources from servers a person added.
  - The earlier rejection of MCP Apps stands for **agent-authored** UI only. The "Deferred, with triggers" line above is superseded: the founder's request is the trigger.
- **Rejected:**
  - **MCP Apps for agent-authored UI.** It ships executable HTML and JavaScript in an iframe, which contradicts FR-CH-8's "no raw HTML" rule and does not use the design system. Two sandbox mistakes were found in 2026 in HTML-carrying paths (an A2UI sample, now fixed, and CopilotKit's MCP Apps renderer).
  - **AG-UI and CopilotKit** as a wire protocol or framework. No runtime emits AG-UI, and Dayline's `RuntimeEvent` union already has that role.
- **Named fallback:** A2UI 1.0 (Apache-2.0; its React renderer is 0.16 and its stability label is disputed). If OpenUI stalls, swap the renderer behind `body.format`.
- **Deferred, with triggers:** pinned dashboards (a saved block with read bindings, as a small `views` module) when a report card is worth keeping open; Dayline as an MCP Apps host or server when a runtime forwards `ui://` or an external client asks.
- **Consequences:**
  - One company maintains OpenUI. The boundary (`body.format`, Dayline's own library) limits the damage to one renderer.
  - A weak model emits broken blocks. Server validation with a correctable error and the plain-text fallback contain it, at the cost of one retry turn.
  - Accessibility and touch behaviour are Dayline's own, because every component is a `@dayline/ui` primitive. They are tested where the primitives are tested (the Playwright phone project).
  - A card with an OpenUI body is unreadable to another client except through its `summary`.
- **Amendment (2026-12-02, ADR-061):** Markdown bodies are cut into sections and drawn with Dayline's own forms. An OpenUI body is still the agent's own layout, and is left alone.

### ADR-032: Chat UI is built from copy-in components, not a client fork or a runtime library
- **Status:** Accepted (founder, 2026-11-27: "Apply all")
- **Context:** No open-source client speaks both Talon's bridge and a Hermes surface. Talos (the official Talon client) is Qt 6 and GPL-2.0. Hermes Desktop and the OpenClaw Control UI each serve one runtime. AionUi is the closest match but an Electron product with its own UX, no Inbox or Today, and no Talon. Dayline's own chat is 189 lines (supplementary validation §2).
- **Decision:**
  - **Do not fork a client.** Implement each protocol from the runtime's own types and fixtures (`talon/src/frontend/native/protocol.ts` and its fixtures), which carries no GPL consequence.
  - **Do not adopt a chat runtime library now.** `assistant-ui` is pre-1.0 (0.15.x) and brings a second state model. Revisit it only if branching, edit-and-regenerate or speech are asked for. CopilotKit stays rejected.
  - **Take individual copy-in components** through the shadcn registry flow of ADR-025: the shadcn AI patterns (Message, Prompt Input, Reasoning, Tool, Confirmation, Model Selector, Sources, Task, Queue), restyled like every other registry component. They are the successor to Vercel's `ai-elements`, which is deprecated at the end of November 2026.
  - ~~**Streamdown 2.8.1** (Apache-2.0) renders streamed Markdown, with `allowedImagePrefixes` set and data images off. Its defaults allow images from any origin, which its own documentation flags as an exfiltration channel. `react-markdown` (secure by default, no streaming repair) is the alternative.~~
  - **Amended 2026-11-27 to match the build:** Markdown is rendered with **`react-markdown` 10.1.0** (MIT), not Streamdown. *Why:* a smaller dependency that is secure by default (it never renders raw HTML), and this ADR already named it as the alternative. Agent Markdown **never loads a remote image**: an image is drawn as `[image: alt]`, so no URL in agent text can carry data out. Links open in a new tab with `rel="noopener noreferrer"`. If streamed Markdown needs repair for half-written syntax, that is added when it is seen (evidence before additions).
- **Consequences:** Copy-in components are owned code. That is already the model (ADR-025) and avoids a pre-1.0 dependency. They arrive in M3d with the model picker and the Markdown card bodies.

### ADR-033: Runtime feature parity comes in three tiers
- **Status:** Accepted (founder, 2026-11-27: "Apply all")
- **Context:** No cross-runtime management standard exists. ACP covers sessions, prompts, tool calls, permission requests and modes, and does not cover cron, goals, memory, skills, profiles or push. Talon exposes models, effort, skills, memory, config and slash commands on its bridge. Hermes exposes most of the same through a documented gateway and dashboard REST. Dayline at `HEAD` built none of the model, effort or upload routes (supplementary validation §3).
- **Decision:**

  | Tier | For | Mechanism |
  |---|---|---|
  | 1. Normalised | Features both runtimes expose publicly: sessions, history, streaming, tools, attachments, models, effort, skills list, memory read | `CapabilityDescriptor` operations drive shared screens (FR-RT-3) |
  | 2. Runtime-specific, declared | Settings with no cross-runtime shape: Talon pulse and dream, Hermes Kanban, profiles | `extensions.<runtime>.*` descriptors carrying a `configSchema`, rendered by **one generic settings form**. No per-runtime screen |
  | 3. Pass-through | Everything else | The composer's `/` menu lists the runtime's own commands (an optional adapter method `listCommands`; Talon `GET /commands`, Hermes `slash.exec`). For cron, goals and triggers, the person asks the agent, which is how both runtimes are used natively. Where a public list API exists, Dayline shows a read-only list |

  - Behaviour is chosen from declared operations, never from the runtime's name (ADR-021). A missing capability hides its control (FR-RT-3). **Dayline never shows a control that would need an internal API.** It exposes what the runtime's public client API exposes.
  - **No dependence on unversioned runtime internals.** The one existing exception is the Talon adapter's best-effort plugin reload through the daemon's loopback API (ADR-027). It should stay the only one.
  - On Talon, any client-grade API for cron, goals, triggers, subagents and approvals would need a runtime change. Dayline never patches a runtime (ADR-013), so these are upstream requests, not adapter work.
- **Build order:** tiers 1 and 3 on Talon first (attachments, model and effort picker, command menu, session search) in M3d. The generic form with the first setting that needs it (M6). Skills, MCP servers, automations, heartbeat and activity screens in M6, and goals, memory and connections views in M8, as planned.
- **Consequences:** Tier 3 costs one menu and gives parity for a long tail of features without a screen each, which keeps the ten FR-AG screens from becoming a maintenance surface per runtime. Build a screen only when the pass-through is shown to be too clumsy. Hermes ships a patch release every four to six days, so pinned versions and recorded fixtures absorb its churn.

### ADR-034: Notifications derive from Inbox cards
- **Status:** Accepted (founder, 2026-11-27: "Apply all"). Built in M3d, item 4, after a one-hour device check.
- **Context:**
  - Both runtimes can message the person when every client is closed (Talon through Telegram, WhatsApp, Discord and Teams; Hermes through about a dozen platforms including ntfy). Neither has native mobile push. If an agent publishes a card and also posts the same content to a messaging channel, the person is notified twice.
  - ADR-017 planned pg-boss for push fan-out and escalation. The reasoning that removed the event dispatcher (ADR-015) applies here: the card is durable, so a push is a latency optimisation, not delivery.
- **Decision:**
  - **The Inbox card is the only source.** One function `decide(card, user)` answers whether to notify and for which reason, from importance, quiet hours and whether a notification was already sent for that reason. It runs after the card commits and again from the 60 s sweep.
  - **Three reasons only (FR-NT-2):** an approval card marked `urgent`, a card due within 15 minutes, and a connection lost for 30 minutes. Everything else is silent.
  - **The record is on the card.** ~~`cards.notified` holds `{reason, at}`.~~ A notification is sent at most once per card and reason. The notification `tag` is the card id, so an update replaces the old notification. `renotify` is used only when a card escalates to urgent.
  - **Web Push, best effort**, with `web-push` 4.0.0 pinned exactly and VAPID keys, to every subscribed device. A `404` or `410` from the push service deletes the subscription. A failed send is retried by the sweep, for cards whose `notified` record is missing and whose reason still holds.
  - **No queue.** pg-boss is removed from the plan (this changes ADR-017). It returns only if delivery failures are measured. PostgreSQL stays the only store.
  - **Actions are Open and Snooze 3 h.** **There is no Approve button for proposal cards:** ADR-019 needs the person to see the exact payload and the agent's instruction. For a Hermes native approval (300 s, fails closed), Deny can be a button after M5, and Approve still opens the card.
  - **Read state is the card's state.** When the app gains focus, it closes notifications whose cards are resolved (`getNotifications()`), because Chrome allows no silent pushes.
  - **Quiet hours** are evaluated at send time, per user, and nothing is queued. When quiet hours end, the sweep sends one summary ("3 cards waiting") computed from Inbox state. This ships with the first client deployment (M6).
  - **Runtime messaging channels are not a second pipeline.** One house rule in `workspace_guide`: if you publish a card, do not also send its content to a messaging channel. On Hermes, recipes use `deliver: "local"` (ADR-018).
  - **Amended 2026-11-27 to match the build:**
    - **`cards.notified` is `{"<reason>": "<timestamp>"}`** (migration `0005_card_notified.sql`, `apps/server/src/core/notify.ts`). *Why:* a flat map lets one SQL test (`notified ? 'reason'`) both claim a reason and select the cards the sweep must retry. In order:
      1. Every applicable reason of a card is considered, one reason per pass, so a card that is urgent and also due soon is notified for each.
      2. The (card, reason) is **claimed** first, by writing `"sending"`. Of two callers at once (a card change and the sweep), only one wins the claim and sends.
      3. The send counts as **done** when it reached at least one device, or when there are no devices. The claim then becomes the timestamp.
      4. When **every device failed**, the claim is released, and the 60 s sweep retries.
      5. An **escalation sets `renotify`**: when the card was already notified for another reason, the new push alerts again (the same `tag` replaces the old one).
    - **VAPID keys are per workspace.** They are generated on first use and stored encrypted in `secrets` (kind `vapid`). There are no `DAYLINE_VAPID_*` environment variables (spec §12). *Why:* one less thing to set at install, and the keys are held with the other secrets.
    - **The PWA is hand-written:** `apps/web/public/sw.js` and `manifest.webmanifest`, not `vite-plugin-pwa`. *Why:* no build plugin is needed for one network-first worker (install, push, notification click, an offline shell), and a plugin would add a dependency and a generated file to maintain.
    - **The house rule as built** is rule 6 of six (`HOUSE_RULES` in `apps/server/src/modules/workspace/module.ts`, spec §5.3): "If you publish a card, do not also send its content to a messaging channel (Telegram, Teams, WhatsApp…): the card is the delivery, and Dayline notifies the person when it matters." It travels in `workspace_guide` with the other rules. *Why a rule and not a block:* Dayline cannot stop a runtime from messaging, and this ADR only needs the agent not to duplicate a card.
  - **Amended 2026-11-28 (conformance check): "urgent decision", not "urgent approval".** The first reason covers every decision kind the "Needs you" view holds, marked `urgent`: `approval`, `draft`, `commitment`, `followup` and `alert` (`DECISIONS` in `apps/server/src/core/notify.ts`; the view in `InboxService.list`). *Why:* an urgent draft reply or follow-up needs the person as much as an approval does, and a notification that skipped them would leave the urgent card silent. The reason key stays `urgent_approval`, so recorded `notified` maps keep working. FR-NT-2 and FR-IN-7 now say the same.
  - **One optional outbound channel**, ntfy or a generic webhook, is deferred until a push is missed in practice. FR-NT-3 shrinks from five named platforms to those two shapes. The unused `notification_channels` table leaves the spec until then.
  - **The install provides a valid TLS origin** (Tailscale Serve, or Caddy for public hostnames), because the service worker, PWA install and Web Push all require one.
- **Consequences:**
  - A missed push is a delay, not a loss, because the Inbox is the truth.
  - Push reliability depends on the browser vendor and device battery settings. A fully closed browser on Windows misses pushes, so document installing the PWA in Edge. Chrome rate-limits sites that push far more than they are used, and Dayline's volume is a few a day.
  - `web-push` is MPL-2.0 and had a long maintenance gap. `@block65/webcrypto-web-push` (MIT) is the fallback.
  - Two sources remain possible if a person also uses the runtime's messaging channels directly. That is their choice. The rule only stops the agent duplicating a card.
  - Per-workspace notification preferences arrive with the workspace switcher (ADR-036).
  - The founder's phone runs the device check first (delivery plan §1c.4). If push does not arrive or the tap fails, this item stops and the founder decides.
- **Amendment (2026-12-02, ADR-060):** a fifth reason, `handover_done`: the report on a task the person handed over. It is sent whatever the card's urgency, for 15 minutes after the card appears, and the service worker drops it on a device where Dayline is in front.

### ADR-035: Autonomy is proven before it is packaged

- **Amendment (2026-12-02, founder):** no test runs longer than 24 hours. The 48-hour smoke test below reruns its events with sped-up clocks (ADR-059).
- **Amendment (2026-11-29, founder):** "Talon should be able to set its own schedules without me telling it. It just needs to let me know if it did and not do it silently." The agent may create, change and remove its own cron jobs, triggers, goals and skills whenever they help, and announces each one: in its reply during a conversation, or as one low-priority `report` card (`dedupe_key "agent-setup:<kind>:<id>"`) from a background run. This is runtime behaviour taught in `deploy/talon/identity.md`, not a Dayline feature. Recipes that Dayline itself ships still wait for the smoke test's verdict. On an unpatched Talon, self-scheduling from a background run may not work (scenario S5).
- **Amendment (2026-11-28, founder):** "No multi day dogfood. No 10 days. Only few tests." After the 48-hour smoke test and M4, v0.1 is a few short founder tests, not a 10-day dogfood, and the 7-day Talon soak is dropped. The 48-hour smoke test stays the only multi-day Talon run. Recipes still ship only for behaviours that passed it.
- **Status:** Accepted (founder, 2026-11-27: "Apply all"). Runs first in M3d.
- **Context:**
  - The only autonomous behaviour shown live is one wake that led to three tasks and one card. The founder's earlier custom proactive workflows failed.
  - Both runtimes have real scheduling and recovery mechanics. Almost every judgement step (is this an opportunity, is this noise, is this a duplicate) is the model following instructions. Dayline cannot fix that with infrastructure.
  - ADR-018 planned three recipe packs, a `RecipeSpec` abstraction, per-adapter installers and a recipe manager. That is the pattern ADR-001's context describes, rebuilt.
  - Two cost facts: a one-word Talon turn costs about 50K input tokens, and one heartbeat run logged 1.7M. The event path (wake on a specific change) is far cheaper than a periodic sweep, so "poll the feed every hour" is the fallback, not the default.
- **Decision:**
  - **A 48-hour smoke test gates recipe work.** It uses one plain instruction file (under 60 lines), one native 6-hour schedule, one fixture MCP server, and one driver script that plays 24 person events over 48 hours against a synthetic workspace on the test Talon and its $5 key. It measures useful completed work, missed opportunities, noise, duplicates, latency, cost, maintenance burden and recovery. The protocol, scenarios S1 to S10 and the proposed thresholds are in delivery plan §1c.1 (full text: supplementary validation §5.9). The founder sets the final thresholds before the run.
  - **The result decides M4's scope:** pass builds the three recipes as plain skills and the full agent-assigned tasks; partial ships only the behaviours that passed; fail means no recipe work and a product that leans on the standalone client and on-demand work.
  - **Until M5 and a passed smoke test, a recipe is a skill file plus one native schedule** (ADR-018 revised).
  - **Record the model with every result.** Count interventions: that number is the maintenance burden. A scenario that needs the dogfood Talon's local patch (S5, self-scheduling from a background run) is marked "patched only", because the gates run unpatched (ADR-013).
  - The 7-day Talon soak and the 14-day Hermes soak stay, and report the same metrics per day.
- **Consequences:** Cost is a pass or fail metric, because autonomy that works but costs more than it saves fails the founder's north star. Results on a low-cost model may not transfer to a stronger one, and the reverse. The test builds no proactive infrastructure: its only new code is the driver and the fixture. A failed result is cheaper to learn now than after M4.

### ADR-036: The workspace is the isolation unit
- **Status:** Accepted (founder, 2026-11-27: "Apply all")
- **Context:** The schema already scopes everything by workspace, and `runtime_connections` has a unique index for one primary connection per workspace. The server uses the first workspace and the web app the first membership, so nothing can create or switch workspaces yet. Hermes profiles isolate config, memory, skills, cron and sessions, but not filesystem access, and the Kanban database is shared across profiles. Talon is one daemon per tenant.
- **Decision:**
  - Personal, business and employment are three workspaces, each with its own runtime connection: a Talon daemon each, or one Hermes with three profiles.
  - **One isolation rule:** a runtime daemon or profile is connected to at most one workspace. Two workspaces sharing one Talon would share its memory and chat list. Dayline warns at connect time.
  - **No multiple runtimes inside one workspace** (ADR-012 stands). It would force routing rules, per-agent memory questions and a mixed Inbox, which is the leakage the founder wants prevented.
  - **The switcher** ("new workspace", switching, and per-workspace connection setup replacing the single `DAYLINE_TALON_HOME` bootstrap) ships with multi-user in M6. It uses the same plumbing as memberships.
  - Until then, keep the discipline already in the code: no query without a workspace id, tokens bound to a workspace. Push subscriptions are per workspace, and notification preferences per workspace arrive with the switcher.
  - Cross-workspace views (a combined Today) and moving a record between workspaces wait for a request.
- **Consequences:** Each Talon workspace is another daemon to run and pay heartbeats for. Hermes profiles are lighter, which favours Hermes for anyone who wants three workspaces. A person signed in to several workspaces receives pushes from all of them until the preferences ship.

### ADR-037: External AI clients use the same MCP endpoint with their own tokens
- **Status:** Accepted (founder, 2026-11-27: "Apply all"). FR-AX-1 moves from v1.0 to v0.1 (M4).
- **Context:**
  - One `/mcp` endpoint already serves the primary agent and any other client. The difference is the token: `actor_type`, a label, grants per module and effect, a per-request tool list, hashed storage and revocation (all built, supplementary validation §9.3).
  - Claude Code, Codex CLI, Gemini CLI and Cursor accept a static bearer header. claude.ai custom connectors accept one but connect from Anthropic's cloud, so they need a public URL. ChatGPT developer mode needs OAuth.
  - The MCP specification makes authorization optional. If implemented, it is OAuth 2.1 with Protected Resource Metadata and Client ID Metadata Documents. Better Auth 1.7.28, which Dayline already runs, has `oauth-provider`, `mcp` and `api-key` plugins for those pieces (untested here).
- **Decision:**
  - **Ship FR-AX-1 at v0.1 (M4):** a "connect another AI app" form (choose the client, choose grants per module, get a generated command or JSON snippet), and a token list with last use and revoke in Settings. It is small, the founder already works with Claude Code and Codex daily, and it puts a second real agent on the grants system, which M3b proved with one.
  - **Tool annotations.** Emit `readOnlyHint` from each operation's `effect`, and an `outputSchema` from the same Zod schema. ChatGPT treats a tool without the hint as a write that needs confirmation. The server emitted neither at `HEAD`.
  - **Grants persist.** The caveat in the validation report, that the committed `createMcpToken` did not list `grants`, is **fixed in commit `3cc57b0`**: `createMcpToken` stores validated grants and `POST /mcp-tokens` accepts them.
  - **OAuth through Better Auth's plugins waits** for a client that requires it (ChatGPT) or a publicly exposed Dayline. Public exposure guidance (Tailscale Funnel, Cloudflare Tunnel) waits for the same trigger.
  - **A secondary agent cannot attach `on_approve`.** Approvals dispatch to the primary runtime. Only person-authored changes wake an agent, so two agents cannot wake each other. Agent-to-agent hand-off is pull-based (the other agent's writes appear in `workspace_changes`) until a real case appears.
  - The MCP SDK v2 move stays at M5 (ADR-017 amendment).
- **Consequences:** A static token in a config file is as safe as that file, which the docs say in one line. Grants and revocation limit the damage. Every external client adds its own tool-list overhead on its side. Two agents writing one record are kept apart by versions: the loser gets a conflict it can act on. Entity-level permissions wait for a client that must see some records of a module and not others.

### ADR-038: Agent-assigned tasks are Dayline's persistent objectives
- **Status:** Accepted (founder, 2026-11-27: "Apply all"). Subject to the smoke test result for the full feature (ADR-035).
- **Context:** The brief asks for agent-owned tasks and for the agent to advance persistent objectives. The machinery exists: tasks, links, the change feed, the wake and `workspace_changes`. Runtime goals live in the runtime (ADR-029), and Hermes's `/goal` is single-session with a 20-turn budget.
- **Decision:**
  - **A minimal `assignee` on a task:** `person` (the default) or `agent`. There are two values, as in the code (migration `0004_task_assignee.sql`). Named people wait for multi-user (M6). "Assigned to the agent" is one wake verb (`tasks.task.assigned`, opt-in per module like any other). The agent works the task, links the deliverable to it, and marks it done.
  - **A task assigned to the agent is the persistent objective in Dayline.** Runtime goals stay in the runtime. No goals module (ADR-029 stands).
  - **Sequencing.** Scenario S4 of the smoke test (ADR-035) is this feature. The minimal field and the verb are built first so S4 can run (delivery plan §1c.1). The rest of the feature ships in M4 only if S4 passes.
- **Consequences:** Agent-assigned tasks without a working autonomy loop are a list of ignored items, which is why the feature depends on the test. Each new wake verb is another reason to spend a turn (about 50K input tokens on Talon), so the list stays opt-in. The agent's own writes never wake it.
- **Amendment (2026-12-02, ADR-060):** a handover starts the agent at once, and the task shows where it is: starting, working, paused, stopped, or done with its result.

### ADR-039: What survives a runtime change
- **Status:** Accepted (founder, 2026-11-27: "Apply all")
- **Context:** The brief asks what moves when the runtime changes, and tells Dayline not to promise memory or conversation migration.
- **Decision:**

  | Information | Owner | Survives a runtime change? | Survives backup and restore? |
  |---|---|---|---|
  | Cards, tasks, notes, links, the action log | Dayline | Yes | Yes |
  | Module toggles, grants, tokens | Dayline | Toggles and external tokens yes. The runtime token is re-issued for the new connection | Yes |
  | Integration accounts (OAuth tokens) | Dayline, encrypted | Yes | Yes, **only with the same `DAYLINE_MASTER_KEY`** |
  | Conversations | Runtime | **No** | Not in Dayline's backup |
  | Memory, skills, schedules, goals | Runtime | **No** | Not in Dayline's backup |
  | Recipes (installed skills and schedules) | Runtime | No; reinstall | No |
  | Artifacts in chat | Runtime | No | No |
  | A card's link to its runtime session | Dayline holds the reference | The reference stays; the target is gone | Yes |

  - **Retired connections.** Changing the runtime marks the old connection retired instead of deleting it, so old actor strings and session references still resolve to "from Talon, no longer connected". Connect the new runtime, issue its token, reinstall recipes.
  - **Conversation references degrade well.** The session title is stored on the card at publish time (`source.session_title`), so a dead link still says what the conversation was.
  - **Card-linked artifacts are copied into Dayline** when FR-CH-10 ships: a file on the volume plus a metadata row. A card is a deliverable, and its attachment must outlive the runtime. Artifacts that only appear in chat stay runtime-owned.
  - **Chat is not mirrored into Dayline.** The unused `chat_sessions` table invites it, and it would create a second owner (ADR-008).
  - **Export and backup.** Export is JSON for everything, CSV for tasks, and notes as Markdown files with front matter, so notes are usable outside Dayline with no importer (FR-OP-7). A backup is a database dump plus a clear statement that the master key is backed up separately. Without the key, integration tokens and runtime credentials cannot be decrypted.
- **Consequences:**
  - A restore onto a different master key fails only when a secret is first used, so Dayline checks the key at boot against a stored test value and says so plainly.
  - After a restore to a new address, the OAuth redirect URI follows `DAYLINE_PUBLIC_URL`, so the Google client needs the new URI. One line in the restore docs.
  - `pg_dump` cannot dump a server newer than itself, so the image carries a client at least as new as the server (spec §10). Pin `postgres:17` and document the upgrade path before anyone bumps it.
  - Disabling a module keeps its data (shown live).

### ADR-040: Hermes (M5) and multi-user (M6) move to Later
- **Status:** Accepted (founder, 2026-11-28: "you skip m5 and m6 for later").
- **Decision:** M5 (the Hermes adapter and its release gate) and M6 (multi-user, roles, ops) leave the v1.0 path and join the Later list. M7 (v0.9 alpha) depends on Hermes, so it moves with them. The order is now M3d, then M3e (generative UI in full), M8 (fuller Tasks and Notes), M9 (CRM, ADR-041) and M4 (recipes, Talon gate, v0.1), then v1.0 on Talon.
- **Consequences:** v1.0 ships on Talon only, single-owner. Hermes-only items (native approvals, the 14-day Hermes soak, client deployments) wait. Nothing built is removed; the contracts for both stay in the spec.

### ADR-041: The first business module is CRM
- **Status:** Accepted (founder, 2026-11-28: business modules on the roadmap, "sooner the better").
- **Decision:** CRM is the first business module, as **M9**, right after M8; Projects comes next, then Finance. CRM goes first because the founder's own work and client deployments run on clients and deals, the Inbox and Today already carry follow-ups and meeting briefings, and Tasks and Notes already link to any record (ADR-029, ADR-030). Projects overlaps the Tasks module most, and Finance needs an accounting provider before it is useful.
- **Scope of M9 (native store first, ADR-026):** people, companies and deals (with stages), on the module contract: `crm_*` operations and agent tools, links to tasks, notes, cards and calendar events, federated search, the change feed and wake. A follow-up is a task linked to the person or deal, never a new record type (ADR-029). Screens: a CRM list and record page with its timeline (linked notes, tasks, cards, meetings), and the "+ New" menu gains Person and Deal. Generated UI uses it like any module (a pipeline dashboard is a `views` program over `crm_*` reads). An integration provider (HubSpot or another) is a later step, on its own trigger.
- **Consequences:** a third native module tests the contract's claim that a business module needs no redesign. Each later module (Projects, Finance) gets its own ADR when it starts.
- **Amended 2026-11-29 (built; plan `docs/plans/2026-11-28-m9-crm.md`, Codex plan review over five rounds, `docs/reviews/2026-11-28-codex-m9-plan.md`):**
  - Module `crm` with `crm:person`, `crm:company`, `crm:deal`; relations inside it are typed columns (`company_id`, `person_id`, `on delete set null`), everything else is `entity_links`.
  - Fixed stages `lead, qualified, proposal, negotiation, won, lost`; `closed_at` set entering `won`/`lost` (also on create), kept while terminal, cleared on reopening.
  - Money is `numeric(14,2)` plus an ISO currency, never summed across currencies; the API returns `amount` (exact string) and `amountValue` (number).
  - No duplicate email (people) or domain (companies) among live records: a colliding create, update or restore fails with `CONFLICT_STATE` and `existing_ref`. A company named on a person or deal is found or created under an advisory lock; several matches return `candidates`.
  - Next step (the earliest open linked task) and last activity are derived, not stored. The timeline lists linked records once each, newest first; a company's includes its people's and deals'.
  - `crm_pipeline` reads the whole pipeline in the workspace's time zone, with one series and one open total per currency; the Deals tab shows it live (the fixed program in `apps/web/src/lib/crm-pipeline.ts`) and saves it as a dashboard on request.
  - Wake on a person's `crm.deal.stage_changed` and `crm.person.created`; the agent's follow-up task carries `external_ref "crm-next-step:<deal>:<seq>"` and its card a per-change dedupe key, so re-reading a change creates nothing twice.
  - A record opens beside the list (the Inbox's list and detail), not as a card grown from its row: records open from links in cards, search and other records, and the timeline is long.
  - The change feed hides trashed CRM records' events, as for tasks and notes (`core/feed.ts`).

### ADR-042: Dashboards are a `views` module; MCP Apps both ways
- **Status:** Accepted (founder, 2026-11-28).
- **Decision:**
  - **`views` module.** A view is `{id, title, program (OpenUI Lang), pinned, pin_order, version, created_by}`. Operations `views_list`, `views_get`, `views_create`, `views_update` (whole program, or an edit-mode patch merged with `mergeStatements`), `views_pin`, `views_delete`, through `runOperation`, with events in the change feed. The server validates a program as it does a card body, plus the `Query`/`Mutation` rules in ADR-031. A view opens at `/views/:id`; pinned views show on Today and in the rail. A report card can be saved as a view.
  - **MCP Apps server.** Dayline's MCP endpoint offers `ui://dayline/...` resources (`text/html;profile=mcp-app`) for an Inbox card, a task list and a view, and its tools point to them in `_meta.ui`. Each widget is a page of Dayline's own built renderer, so it shows Dayline's components with Dayline data and the token's own grants. The widget calls Dayline tools through the host, never with a token of its own.
  - **MCP Apps host.** A person adds an MCP server (streamable HTTP, URL and token) in Settings. Dayline connects as its client, lists tools with `ui://` resources, and a card, chat block or view can show one (`McpApp`) in a sandboxed iframe: `sandbox="allow-scripts"` without `allow-same-origin`, a CSP from the resource's declared domains, and messages only through the MCP Apps bridge, with tool calls proxied by Dayline to that server only.
- **Amended 2026-11-28 to match the build** (Gemini QA of M3e):
  - A dashboard opens at `/views?view=<id>` (the app's search-param routing, like Notes and Tasks). Pinned dashboards show on Today; the rail has one Dashboards entry rather than one per pin.
  - The server side offers one widget, `ui://dayline/record`, on `inbox_get` and `views_get`. A task list is shown by a dashboard, not a widget of its own. The widget can run only the operations its token's tools include, so a dashboard that reads `notes_list` (person-only) shows that part as unavailable there.
  - The host side gives a widget tool calls to its own server and links only. It cannot send the agent a message.
  - The widget's frame address is a one-time, 60-second ticket without the session cookie; see `docs/reviews/2026-11-28-qa-gemini-m3e.md` for why.
  - `@modelcontextprotocol/ext-apps` 2.0.4 is used in the browser (the widget's `App` from its self-contained build, the host's `AppBridge` with `@modelcontextprotocol/client` and `core` 2.0.0); the server stays on SDK 1.32 and writes the `ui://` resource by hand.
- **Consequences:** MCP Apps' helper package (`@modelcontextprotocol/ext-apps` 2.0.4) needs MCP SDK v2, so it is adopted with the SDK v2 move; until then the server side follows the spec by hand on SDK 1.32.

### ADR-043: Projects is a business module; progress comes from linked tasks
- **Status:** Accepted (founder, 2026-11-29).
- **Decision:**
  - **`projects` module** on the module contract (ADR-026/027), migration 0011. A project is `{name, status (planned|active|on_hold|done|cancelled), health (on_track|at_risk|off_track|null), start_date, target_date, summary, tags, version}` with ordered **milestones** (`{title, due_date, done_at, position}`). Operations: `projects_create`, `projects_update`, `projects_list`, `projects_milestone_add`, `projects_milestone_update`, `projects_milestone_delete` (person only), `projects_delete`, `projects_restore`, with trash and a 30-day purge like tasks and notes.
  - **Work is tasks.** A project has no task table of its own: its work is top-level tasks linked to it (`entity_links`), as a CRM follow-up is (ADR-041). `progress {open, done}` and `nextMilestone` are derived set-based on read, never stored; with Tasks off, `progress` is null.
  - Anything else (notes, deals, invoices, cards) attaches by link. The project page shows its milestones, linked tasks, links, agent actions and activity, opening beside the list at `/projects?project=<id>`.
  - Wake on `projects.project.created` and `projects.milestone.completed`.
- **Consequences:** No Gantt, dependencies, resourcing or time tracking; those wait for real use. The skeleton (status, health, milestones, linked work) is a general one, with nothing specific to one business.
- **From KaizenOS** (`kaizenos-app/supabase/migrations`, read 2026-11-29): the shape is KaizenOS's project planning without its Kaizen parts. Kept: a status, a health reading, ordered milestones with a done state and a "next milestone" taken from the first open one by position (`20260722180000_project_planning_system.sql`), work as tasks attached to the project, and progress as done of all live tasks (`20260731090000_derive_project_brief.sql`). Left out: the fixed nine Kaizen phases and their template milestones, merchant and package fields, client-visible milestones, and the phase gates and read-only guards on finished projects (ADR-043 adds no guards without a real need).

- **Amended** 2026-12-01 by ADR-055: milestones with a start date are phases, tasks sit in phases, and a signal with reasons is worked out on read; stored health stays only as a flag.
### ADR-044: Finance is a business module for invoices, payments and expenses; Dayline sends nothing
- **Status:** Accepted (founder, 2026-11-29).
- **Decision:**
  - **`finance` module**, migration 0011. Tables `finance_invoices` (number `INV-0001` unique per workspace, assigned under an advisory lock; status draft|sent|paid|void; bill_to, issue and due dates, currency, tax rate as a fraction below 1), `finance_invoice_lines`, `finance_payments` and `finance_expenses` (category, vendor, amount, currency, date, billable, optional invoice).
  - **Money is exact.** Amounts are `numeric` with two decimals and every total (subtotal, tax, total, paid, balance) is computed in SQL from the same read; the API returns each amount as a decimal string plus a number for charts. "Overdue" is a sent, unpaid invoice past its due date in the workspace's time zone.
  - **Lifecycle:** lines, currency and tax change only on a draft. `mark_sent` needs at least one line and records that the person sent it (Dayline emails nothing; the agent may draft the email for approval). Payments are recorded only on a sent invoice and it turns paid when the balance reaches zero; removing a payment returns it to sent. A sent invoice can be voided. Only drafts can be deleted, and only by a person; deleting payments and expenses is person-only too.
  - `finance_summary` gives, per currency, the outstanding and overdue amounts, payments received and expenses this month, plus counts of drafts and overdue invoices.
  - Wake on `finance.invoice.paid`.
- **Consequences:** No tax engine, multi-rate lines, PDF, payment processing, bank feeds or accounting ledger. An invoice is a record of what was billed and paid; exporting to an accounting tool is a later integration.
- **Amended 2026-11-29: the payment rules follow KaizenOS's invoice lifecycle** (`20260804151715_invoice_lifecycle_financial_integrity.sql`, `20260804153340_invoice_permissions_hardening.sql`), migration 0012:
  - A payment above the balance still owed is refused, under the invoice's row lock.
  - A payment is never deleted: `finance_payment_void` (person only) marks it void with a reason; totals count live payments only, and the invoice's status follows what is still paid (a paid invoice goes back to sent while a balance remains).
  - A sent invoice can be voided only while no live payment is on it.
  - "Partly paid" is shown for a sent invoice with money in, derived from payments rather than stored, as KaizenOS derives Partially Paid.
  - Kept from KaizenOS as well: numbering under a transaction advisory lock (per workspace here), drafts as the only editable and deletable state, overdue computed from the due date rather than stored.
  - Left out: Kaizen's Issued state with its PDF snapshot and email delivery, Wise payment matching, the KZN- prefix, quotes and tranches. Discounts, aging buckets, expense markup and billing expenses onto an invoice are generic in KaizenOS but are features, not foundations; they wait for a real need.
### ADR-045: Calendar has its own page, built on FullCalendar v7
- **Status:** Accepted (founder, 2026-11-29). Inspired by a calendar app (meetings and tasks on one grid, Day/3 days/Week/Month, meetings connected to notes and tasks, join from the meeting).
- **Decision:**
  - `/calendar` shows the person's Google meetings and their dated open tasks on one grid, in the workspace's time zone. The views are Day, 3 days, Week and Month; a phone opens on 3 days.
  - A meeting opens beside the grid at `/calendar?event=<id>`. It shows its time, place, attendees and Join (the event's Meet or conference link), with Link item, its Linked list, "Prep me for this meeting" and its activity. `hrefOf` gives every `calendar:event` ref this page, so search, Today's agenda and every Linked list open it.
  - Google events stay read-only (ADR-016's read scope). A task can be dragged to a new time (`tasks_update due_at`), or completed from its checkbox.
  - **Foundation:** FullCalendar v7 (`@fullcalendar/react` 7.1.5, MIT standard plugins: timeGrid, dayGrid, interaction). It does named time zones natively through `temporal-polyfill`, takes custom view lengths, and renders events through our own components. Its Forma theme is restyled with Dayline's tokens, scoped to the calendar.
  - **Considered:** Schedule-X (drag and drop and drag-to-create are paid); vkurko's EventCalendar (free, but no React package and no named time zones).
  - Calendar search covers two weeks either side of today, so a recent meeting can be found and linked.
- **Consequences:** No event creation or editing in Google; it would need the write scope and an approval card per change (ADR-019).
- **Amended** 2026-12-01 by ADR-053: dragging a task now plans it (`planned_at`) instead of moving its deadline; Agenda joins the views; blocks are drawn, resized and planned from the shelf.
- **Amended 2026-11-29 (ADR-047):** an all-day task sits in the all-day row on its date. A drag stays within its kind: an all-day task moves to another day (`due_all_day` kept), a timed one to another time. Tasks are read for the visible range, from 30 minutes before it.

### ADR-046: A lifecycle is declared once when the UI, the server and the agent all need it
- **Status:** Accepted (founder, 2026-11-29), from the state-machine audit by Claude and Codex (`docs/reviews/2026-11-29-audit-copy-state.md`).
- **Decision:**
  - When a record's lifecycle decides what the UI shows, what the server allows and what the agent may do, it is declared once in `@dayline/contracts` as a function from the record's facts to each action's block reason (or null).
  - The server raises that reason, the UI shows only open actions (with the reason on hover where one is disabled), and the record carries its open `actions` for the agent.
  - The invoice is the first (`invoiceLifecycle`): it fixed the UI offering Void on a partly paid invoice.
  - Lifecycles with one owner stay where they are: tasks, deal stages, project status, card execution and the morph views. They got the fixes the audit proved instead.
- **Consequences:** A new rule changes one function, and the tests check the `actions` an invoice carries.

### ADR-047: Notes use a block editor over stored Markdown; tasks can be all-day; quick add reads dates
- **Status:** Accepted (founder, 2026-11-29). From the open-source foundation audit (`docs/reviews/2026-11-29-oss-foundation-audit.md`) and the plan Claude and Codex wrote together (`docs/plans/2026-11-29-notes-editor-and-quick-add.md`, decisions D1 to D9). The founder chose all-day tasks (D2) and explicit saving (D3).
- **Decision:**
  - **Notes editor: BlockNote 0.57.0** (`@blocknote/core`, `react`, `shadcn`; MPL-2.0, pinned exactly), behind one lazy component (`components/BlockEditor.tsx`).
    - **Markdown stays the stored form:** `notes.body`, search, MCP tools, import and export are unchanged. Block JSON is never stored.
    - **The editor offers only blocks Markdown can carry:** paragraph, headings 1–3, the three lists, quote, code, table and divider. It has no media, toggles, colours, underline or emoji, and the block menu offers Delete only.
    - **Fidelity check:** a note opens in the editor only when converting it to blocks and back gives the same Markdown syntax tree (`lib/markdown-fidelity.ts`). Markdown spelling the parser erases doesn't count. A note with an image, or one the editor would change, opens as before: drawn as Markdown, with "Edit as text".
    - **Opening never writes.** A rename sends no body, so stored Markdown stays byte for byte until the person edits the body.
    - **Saving stays explicit** (Save, Ctrl S), because a note save wakes the agent within 8 s. A newer version from the agent replaces a clean editor, and a dirty one keeps its draft through the conflict.
  - **All-day tasks:** `tasks.due_all_day` (migration `0013`). `due_at` holds the start of that day in the workspace's time zone.
    - An unrelated update keeps it, clearing `due_at` clears it, and a new `due_at` without the flag is timed, so callers from before keep working.
    - All-day tasks show their day with no time, become overdue only once the day is over, and sit in Calendar's all-day row.
    - TaskForm has an "All day" switch, used by every caller including CRM's next step.
  - **Quick add reads dates** with chrono-node 2.10.3 (MIT) on the Tasks inline add and the palette (`lib/quick-add.ts`). This implements ADR-016's deterministic local parser.
    - chrono takes only a numeric offset, so the reference is the workspace's offset at that moment. The date it reads is then placed in the workspace's IANA zone with Temporal, which is correct across DST.
    - The date shows before anything is created: a chip on the inline add, or the palette item, plus a "without a date" item. The person can keep the words as text.
    - Repeats ("every monday"), ranges and competing dates stay literal.
  - **Licences:** `THIRD_PARTY_NOTICES.md` lists the shipped dependencies (`pnpm licenses list --prod --json -r`). Nothing is GPL or AGPL, and no `@blocknote/xl-*` package is installed.
- **Consequences:**
  - The editor chunk is about 310 KB gzip and loads the first time a note opens. chrono adds 13 KB to the entry chunk.
  - The first save of a note opened in the editor normalises cosmetic Markdown (`*` bullets, padded tables), with the same meaning.
  - Deferred, each with its trigger in the audit: recurrence (`rrule-temporal`), manual task order, grids (TanStack Table), Gantt, Yjs co-editing, email templates and forms.
- **Amendment (2026-12-02, ADR-061):** a note the agent wrote opens to read, with Edit. A note the person wrote still opens in the editor.

### ADR-048: Dark mode is option A: a light frame around a dark workspace
- **Status:** Accepted (founder, 2026-11-29), from the mockup canvas (artboard "A · Inverted") and the plan Claude and Codex wrote together (`docs/plans/2026-11-29-dark-mode-inverted.md`). Codex review: `docs/reviews/2026-11-29-codex-dark-mode.md`.
- **Decision:**
  - **The look:** in Dark, the frame (app background, rail, top bar, closed search pill, phone glass bar) is a warm off-white (`#f1f1ee`) with ink text, and the workspace (panels, cards, the Assistant drawer and sheet, Search and More once open) is dark grey (`#17181a` panel, `#202124` card) with near-white text. Light mode is unchanged.
  - **Roles, not raw colours:** `tokens.css` holds both palettes (`:root` and `:root[data-theme="dark"]`). Frame and workspace each have their own tokens (`--dl-shell-*` vs `--dl-panel`/`--dl-ink`), and foregrounds on fills are roles (`--dl-primary-foreground`, `--dl-toast-*`, `--dl-alert-*-ink`, `--dl-switch-thumb-*`, `--dl-cal-*`, `--dl-fc-*`). Tailwind's `dark:` variant is scoped to the root attribute, because the phone bar's FluidKit glass sets its own `data-theme`.
  - **The choice is per browser:** System (default, follows the device live), Light or Dark, in Settings › Appearance (`localStorage["dayline.theme"]`). `public/theme-init.js` applies it before first paint (a same-origin classic script, because the CSP forbids inline scripts); `lib/theme.ts` owns every change after that. The service worker keeps `theme-init.js` with the offline shell.
  - **The switch is KaizenOS's circular reveal:** a View Transition whose new state grows as a circle from the press (620/1.15 ms, `cubic-bezier(0.22,1,0.36,1)`), with every other transition suppressed while the palette lands (`theme-switching`). A device change, reduced motion or a browser without View Transitions switches at once. A newer change while a reveal is pending wins.
  - **Content follows:** BlockNote (`theme` prop), OpenUI (`ThemeProvider` light and dark themes, its own chart palettes) and MCP Apps (`hostContext.theme` at start and `setHostContext` on a change). Dayline's own widget takes the host's theme and is light when the host sends none.
  - **The red stays in Dark (founder, 2026-11-29):** where Light's strongest fill is ink, Dark uses the vermilion rather than white (`--dl-primary-fill`: #181818 in Light, #ff5f4a in Dark). That covers primary buttons, generated-UI buttons, a checked switch, a meeting's live arc, and a single chart series, all with dark text on red at 5.36:1.
  - **Checked:** the contrast script runs both themes (98 pairs), and `tests/theme.spec.ts` covers first paint, System and overrides, the frame and workspace split, the editor, OpenUI, a hosted MCP App and the shipped widget.
- **Consequences:** a new colour is a role in both palettes, never a raw value in a component; the contrast script fails a pair that misses either theme.

### ADR-049: The conventions the entropy work settled are enforced by machine
- **Status:** Accepted (founder, 2026-11-29: implement the entropy spec). The spec is `docs/plans/2026-11-29-architecture-entropy-reduction.md`; its Codex review is `docs/reviews/2026-11-29-codex-entropy-spec.md`.
- **Decision:**
  - **Dependency directions** (spec §5.1): `@dayline/contracts` imports nothing of ours; server `core/` imports only contracts and core; `modules/*` and `runtime/` import core and contracts, never each other, `http/` or `mcp/`; `http/` and `mcp/` are transport and import no composition root (`main.ts`, `modules/index.ts`). The one named exception: a module may import the Inbox service (`modules/inbox/service.ts`). `.dependency-cruiser.cjs` holds the rules, including no import cycle (type-only imports count), and `pnpm boundaries` (part of `pnpm check`) fails any violation (the list of known ones the work started with is empty and gone).
  - **Contracts layout:** `packages/contracts/src/core.ts` holds the manifest type, `EntityRef`, `LinkKind`, `splitRef` and the field schemas shared only where bounds, optionality, defaults and messages are identical (`IdempotencyKey`, `ExpectedVersion`, `RecordTag`, `LinkInput`). Each module has one file with its manifest, inputs, records and operation slice. `registry.ts` holds `MANIFESTS`; `ops.ts` joins the slices into `OpMap` and holds `EntityRecordMap`.
  - **Soft-deleted records are declared by their module:** `ServerModule.trash` lists each record type and its table, in sweep order. `core/trash.ts` sweeps them (one transaction per module, links cleaned in one statement) and `core/feed.ts` generates its trash joins from them; core names no module table. A test pins the six declared types.
  - **Record checks and ids:** a module loads and locks its own row, then `core/records.ts` decides what a missing, trashed or stale row answers (`liveRecord`, `inTrash`, `sameVersion`). Every id comes from `newId` in `core/ids.ts`.
  - **Every operation is defined with `defineOp`** (`core/operations.ts`): the name must be an `OpMap` key, the input schema's wire type must equal `OpMap[name]["input"]`, the handler or `direct` gets the parsed input, and its result must be `OpMap[name]["output"]`. `tsc` (in `pnpm check`) enforces it.
  - **`http/` is transport only:** `http/routes/*.ts` are functions that register onto the app or the workspace group they are given, called from `app.ts` in order (middleware first, the web app's fallback last). Queries live with their table's owner (`core/`, `db/migrate.ts`, `runtime/connections.ts`). One `isAdmin(role)` in `core/workspace.ts`; each route keeps its own refusal message.
  - **Contract snapshots** (`apps/server/test/__snapshots__/contracts/`, `apps/server/test/contracts.test.ts`) pin the MCP initialize result and `tools/list` (with and without the widget), every route with and without the web app, the operation catalogue, the schema after both migrations, two feed edge cases and the member-facing admin errors. A refactor leaves them byte-identical. A change to one is a change of contract: it is made on purpose, with `vitest -u`, and the diff is reviewed as such.
  - **One source for commands:** root `pnpm check` (typechecks, contrast, boundaries), `pnpm test` (shim and server) and `pnpm test:ui` (Playwright). CI and the docs call them. `AGENTS.md` is canonical; `CLAUDE.md` imports it.
  - **Web: one screen-free module registry.** `apps/web/src/lib/module-registry.ts` imports no screen and no component. It holds each module's record links (`RECORDS`, with the noun the Assistant uses), how each page's search params name its selected record (`selectedOn`), the rail's places in order (label, icon, visibility, the search a link sets, More-menu and foot placement) and the link-refresh list (every module with record pages except `views`, pending P8). The rail and More menu (`components/Nav.tsx`), `hrefOf` (`genui/href.ts`, which parses with `splitRef`), the Assistant's context, new-record links and live refresh read it. `main.tsx` binds the screens and each route's `validateSearch`. `tests/module-registry.spec.ts` checks that every route is a place and that every link opens the record it names.
  - **Web: the Shell by responsibility.** `lib/live-sync.ts` (`useLiveSync`) owns the stream-to-cache rules, `lib/shell-layout.ts` (`useShellLayout`) the rail, the Assistant column or sheet, the narrow layout and focus, and `components/Nav.tsx` the rail. `main.tsx` keeps routing, session and composition. `lib/prefs.ts` names the browser preferences (`dayline.theme`, `dayline.rail`, `dayline.crm.pipeline`) and guards their reads and writes.
  - **Web: one stylesheet entry.** `src/styles.css` imports `styles/shell.css`, `inbox.css`, `chat.css`, `responsive.css`, `today.css` and `calendar.css` in that order, unlayered, so base rules stay ahead of their narrow, phone and reduced-motion overrides; the app and the gallery import the entry.
  - **Web: design-system data has one source.** The generated-UI chart colours are `packages/ui/src/chart-palette.json`, which `genui/Render.tsx` imports and `scripts/check-contrast.mjs` checks (each colour on the card it is drawn on, never below its ratio of 2026-11-29). `public/theme-init.js` is the one explained copy: `tests/first-paint.spec.ts` fails if its storage key or frame colours drift from `lib/prefs.ts`, `lib/theme.ts`, the tokens, `index.html` or the manifest.
  - **Web: operations are typed by name.** `api.op(ws, name, input)` takes an `OpMap` name, checks the wire input and returns that operation's result; there is no result type to write by hand. `lib/context.ts` reads a record by entity type (`contextOf`, narrowed through `EntityRecordMap`, its cast the only one) and `recordOf`, `linkedOf` narrow on `found`. Generated UI, which names operations at run time, uses its own `api.opByName` (string name, unknown input and result).
  - **Web: test fixtures are typed.** `apps/web/tsconfig.tests.json` (`pnpm --filter @dayline/web typecheck:tests`) checks `tests/`; the stubs answer operations through `opReply(route, name, result)`, typed by `OpMap`, so a fixture cannot drift from what the server returns. Error responses are fulfilled directly.
- **Consequences:**
  - Adding a server module touches: its contract file (manifest, inputs, records, `*Ops` slice) plus one line each in `registry.ts` and `ops.ts`; one folder under `apps/server/src/modules/` whose operations use `defineOp` and whose soft-deleted types are in `trash`; and one line in `modules/index.ts`. Core, the feed, the trash sweep, `http/` and `main.ts` do not change. The catalogue, tools-list and route snapshots change with it, on purpose.
  - Adding a module's page on the web touches: its `RECORDS` links and `selectedOn` reader, its place in `PLACES`, one screen under `screens/`, and one `createRoute` (component and `validateSearch`) in `main.tsx`. The rail, More menu, record links, Assistant context and live refresh follow from the registry, and the registry test fails if the route and the place disagree.
  - The decisions still open are spec §8 (P1 to P8).

### ADR-050: Create flows: one card that grows, nothing saved half-filled, Undo on every create; four widgets wait for data
- **Status:** Accepted (founder, 2026-11-30). Spec: `docs/plans/2026-11-30-create-flows-and-morph-polish.md` §11.
- **Decision:**
  - The page-head pill makes what the page shows ("+ New company" on CRM › Companies, and so on); only Today keeps the full menu.
  - New project and New invoice are one card in stages: name, then the same card reshaped to the details, then it folds and the record opens beside the list. Nothing is created until the details are saved.
  - Every create offers Undo for 5 seconds. Where a module has a trash, Undo moves the record there; a draft invoice or an expense is deleted, since Finance has no trash.
  - An open task's header is its editable title, in the row's own type, so the title does not move when the row opens.
  - Danger moves away from the vermilion accent, toward crimson. Status carries most colour; a module may tint its own glyph, never a border, bar or whole card.
  - **Not now:** the KaizenOS widgets for win rate, monthly invoicing, invoice ageing and company health. Dayline's server returns none of that data; each needs its own read operation first. Revisit when a module adds it.
- **Consequences:** a module that adds a create path gives it the pill label, the staged card where it has more than a name, and Undo. The four deferred widgets are not built on guessed or client-side data.

### ADR-051: Chat direction: chats organised by record or by folder, Hermes moves forward, voice and multi-agent later
- **Status:** Accepted (founder, 2026-11-30, answering `docs/plans/2026-11-30-chat-agent-frontend-gaps.md` §4).
- **Decision:**
  - **Organising chats:** both ways, as a lasting setting: a chat can belong to a record (project, deal, person) or sit in a free-form folder, and the person chooses how the chat list is grouped; the choice is kept.
  - **Hermes adapter moves forward** (amends ADR-040's "Later"): chat measured against Hermes Desktop is behind, and eight of the gaps close only on Hermes (inline approvals and clarify, steer and FIFO queue, sub-agents, branch and rewind, schedules, file downloads, profiles).
  - **Voice dictation through the browser's speech recognition: later.** Recorded, not built: audio would go to the browser vendor (Chrome and Edge only). Revisit with Hermes's transcribe endpoint as the alternative.
  - **One workspace, several agents (Chief and Kai): later**, after a separate brainstorm of multi-agent and bot set-ups; ADR-012 stands until then.
  - **First chat work:** fix the two defects (the transcript jumping to the bottom on every streamed word; Enter doing nothing in the Assistant while a reply runs), then a link for each chat, then reply actions. Talon's declared `skills`, `memory`, `activity` and `heartbeat` get screens, specced after a search for existing open-source tools (`docs/plans/2026-11-30-talon-skills-memory-activity-heartbeat.md`).
- **Consequences:** the chat list needs a grouping preference and a record or folder on a chat (the `chat_sessions` index is the place); the Hermes adapter's milestone comes before the remaining Talon-only chat polish.

### ADR-052: The identity kit: a now line, one lead tile per page, ink for order, pill buttons
- **Status:** Accepted (founder, 2026-12-01: Dayline "feels too boring and plain"; build phase 1). Spec: `docs/plans/2026-12-01-modules-depth-and-identity.md` §4 and §5 phase 1.
- **Decision:**
  - One 2 px vermilion now line (`--dl-now`) marks the present on anything with time on it, and is the only accent inside content.
  - At most one tile per page is filled with the frame's colour (`--dl-lead`), with 40 px numerals; it re-points the workspace roles inside it, so status text on it uses the other theme's inks.
  - Stages and phases are ordered by ink strength (`--dl-ramp-1` to `-4`), never hue, and always carry text labels (steps 1 and 2 are under 3:1).
  - Buttons, icon buttons and steps are pills; fields keep 10 px. Initials avatars, a day grid under empty lists and rising digits complete the kit.
  - Ideas only from the KaizenOS v2 console (stat strip with a featured lead, segmented stage bar, phase track, ink-not-hue, pills); not its navy v1 look, grey ground, floating rail or coloured phase borders.
- **Consequences:** the components live in `packages/ui/src/components/identity.tsx` and `styles/identity.css`, with a gallery entry; `StatStrip`, `StageBar` and `PhaseTrack` are in the generated-UI catalog (appended, so stored programs still parse). A project's phase track is drawn from its milestones until phases exist (phase 4). Every new pair is in `check-contrast.mjs`; `tests/theme.spec.ts` checks one lead tile in the frame's colour in each theme.

### ADR-053: Task planning and the Calendar planner: a planned time apart from the deadline, repeats, free time and load
- **Status:** Accepted (founder, 2026-12-01: build phase 2 of the modules-depth spec). Spec: `docs/plans/2026-12-01-modules-depth-and-identity.md` §3.0, §3.3 and §5 phase 2.
- **Decision:**
  - A task has a deadline (`due_at`) and, separately, a planned time with a length (`planned_at`, `estimate_minutes`). Moving or sizing a block on the calendar writes the plan, never the deadline; a block with no estimate is 30 minutes. Completing a planned task records its estimate as `actual_minutes` unless the caller sends one. No timer (D3).
  - A repeating task carries an RFC 5545 RRULE, read with `rrule-temporal` 2.3.0 (MIT) on `temporal-polyfill`. Completing it creates the next one in the same transaction (`next_task`), due at the rule's next occurrence after the later of the old due date and now, counted in the workspace's time zone; a planned time moves by the same amount, and links, tags, priority and the estimate carry over. Only the next occurrence exists (D20); an idempotent replay creates none.
  - `waiting_on` names who a task waits on (`reminder_at` is when to check back). `task_dependencies` holds blockers; a dependency that would close a loop is refused, and completing a blocked task is allowed (D6).
  - Modules answer two optional hooks, `busy` and `dated`, gathered by the composition root (`gatherReaders`, D11): Tasks gives planned blocks and deadlines, Projects targets and open milestones, CRM open deals' expected close, Finance sent invoices' due dates. Calendar reads its own Google events directly, so an unreadable account is reported rather than read as free.
  - New reads: `calendar_find_free_time` (quarter-hour starts, working hours or 6:00 to 22:00, 14 days at most), `calendar_load` (per day: meetings, planned, working and free minutes, over, unplanned due tasks) and a fuller `calendar_today` (load, free gaps, planned, slipped). `workspace_dates` and `workspace_hours_set` on the Workspace module; working hours live on `workspaces.working_hours` (Monday to Friday, 9:00 to 17:00) and travel in the session.
  - A planned block under a meeting raises the same `calendar:clash:<hash>` alert as two meetings do.
  - Web: the task form's Planned, Repeats and Waiting on rows unfold in place; task rows show planned, repeat, waiting and blocked glyphs. The calendar draws planned blocks at their length with a deadline flag, draws a block by dragging on empty time (a card with the title focused; Enter saves, "Meeting with someone" drafts the ask for the Assistant), resizes blocks, shades time outside working hours, shows each day's load ring in its heading, adds Agenda, keyboard keys (T, arrows, D, 3, W, M, A), Join on a meeting about to start, a Dates layer and the shelf (Slipped and Unplanned, dragged onto the grid, or Plan for today's first free slot; on a phone, "N to plan"). Quick add reads "2-3pm", "2pm 45m" and "every monday"; a single date is still a due date. Settings has a Working hours row.
- **Consequences:** migrations `0015_task_planning.sql` and `0016_working_hours.sql` (the spec numbered the second 0018; CRM and Projects take 0017 and 0018). Day-plan, full-day and meeting-request cards are phase 5. Not built: a dated item's own `busy` from Calendar (its events are read directly instead).

### ADR-054: CRM depth: why deals close, how long they sit, what was said, and one read of what needs a look
- **Status:** Accepted (founder, 2026-12-01: build phase 3 of the modules-depth spec). Spec: `docs/plans/2026-12-01-modules-depth-and-identity.md` §3.1 and §5 phase 3.
- **Decision:**
  - A deal keeps an optional close reason and note (never required, D6); a new close starts without the old reason and reopening clears it (K1). It has a short `source`, and "referred by" is a `referred_by` link to a person or company (K11; a new link kind).
  - Every stage change writes `crm_deal_stage_history` (K2); existing deals got one opening row, at `closed_at` for a closed deal. Days in stage, each stage's average and the stale reading come from it.
  - Calls, meetings, emails and notes are `crm_activities` (K7), logged with `crm_log_activity` (one on a deal is on the deal alone and counts for its person and company through it, so purging either from trash never takes a live deal's calls; the spec filled them in) and removed by a person with `crm_activity_delete`. They show on the timeline with their kind's glyph.
  - Engagement is active, cooling, quiet or none, read from logged activities only (K8: cooling is four or more touches in the 30 days before and at most half as many since). A company is a customer once it has won a deal and a prospect while one is open (K14). Keep in touch is per person, off by default (K9, D8).
  - `crm_pipeline` adds weighted totals at fixed stage odds (10, 35, 70, 85 %, `STAGE_PROBABILITY`), days per stage, a win rate and reasons over `period_days` (90). `crm_attention` returns everything that needs a look, ten of each: no next step, next step overdue, stale (14 days), close date passed, closed without a reason, won without a project, keep in touch due, people on an open deal gone cooling or quiet. `crm_match_emails` matches attendees to people or company domains. `crm_list` filters by engagement, keep-in-touch due, close reason and source.
  - Web: a List or Board switch on Deals (remembered per browser; the board needs 760 px and takes the full width, an opened deal shows in its place). The board drags cards between stage columns and onto Won and Lost wells with FluidKit `Drag` (D12), with Undo for 5 seconds (an Undo takes the history row back, so days in stage and a re-closed deal's close date and reason survive); a card dropped on Won or Lost becomes its own row of reason chips with Skip. The record has a stage stepper (the keyboard path; the edit form lost its stage select), days in stage, the reason as a neutral pill, facts that edit in place (expected close, source, role, email, phone, website), a Log button that grows into a form, engagement and last touch on people and companies, and a Keep in touch row. The pipeline strip leads with open value, then weighted value, won in 90 days with the win rate, and no next step. A new deal carries a removable "Follow up" step in 7 days (K16).
- **Consequences:** migration `0017_crm_depth.sql` (the spec numbered it 0016). The `StatStrip` example in the generated-UI catalog passed an empty tone, which the program check refuses; it now says `"neutral"`. The weekly review, close reason, keep in touch, new contact and start-the-project cards are phase 5; their two fixtures (G15, G16) are in `apps/server/test/fixtures/cards.ts`.

### ADR-055: Projects depth: phases, a signal with reasons, copying and rescheduling a plan
- **Status:** Accepted (founder, 2026-12-01: build phase 4 of the modules-depth spec). Spec: `docs/plans/2026-12-01-modules-depth-and-identity.md` §3.2 and §5 phase 4.
- **Decision:**
  - A milestone with a start date is a phase (a span); without one it is a checkpoint. One ordered list does both jobs (D4); tables and operations keep "milestone", the screen and the guide say "phase". A phase can carry an amount to bill (USD unless given). `project_task_phases` puts a project's tasks in its phases (`projects_phase_assign`).
  - The signal is worked out on read (P2, D5): paused, not started, off track, at risk or on track, every fired rule adding its reason, dates compared as workspace days. Off track: past target, the current phase past its end, over 40% of open tasks overdue (3 or more). At risk: the plan runs past the target, over 15% overdue (2 or more), the target within 14 days at under 70% done, an open task blocked. A task waiting on someone softens off track to at risk with "Waiting on …" first. Stored health stays only as a flag ("Marked off track") and leaves the forms.
  - A project has a client (a `client` link to a CRM company, a new link kind), hours (planned from estimates, done from finished tasks' actual time) and a next task.
  - New operations: `projects_plan` (the whole plan in one read), `projects_copy_plan` (phases moved by the start-date difference; tasks returned to create through Tasks with keys `copy-plan:<target>:<source task>`), `projects_reschedule` (KaizenOS's proportional stretch; `apply: false` previews; task moves returned with keys `reschedule:<project>:<date>:<task>` and each task's version), `projects_digest` (done, upcoming, waiting, next phase). Completing a phase returns its open tasks and the next phase. `projects_create` takes `client_ref` and `copy_from`; `projects_list` filters by signal.
  - Web: List or Timeline (SVG on one date axis with the now line; not on a phone, where each row's track is enough); rows with a phase track, the signal as a pill only when not on track, client and next task; the project page leads with days to target and the signal's first reason, then tasks and hours; the reasons as a list; phases that unfold to their tasks, By phase or By date; completing a phase moves its open tasks to the next with Undo, and finishing the current phase's last task offers "Complete phase"; a new target shows the reschedule preview with "Move the plan" and "Keep dates"; New project has "Start from" (up to three finished projects) and a client. `apps/web/src/lib/plan-apply.ts` applies copied and moved tasks.
- **Consequences:** migration `0018_project_phases.sql` (the spec numbered it 0017). Reading tasks for the signal follows the module's existing join on `tasks` (progress already did). The plan-offer, slipping, client-update, nudge and phase-invoice cards are phase 5.

### ADR-056: The agent's reviews: one card per recipe, at most once per key, never with nothing to act on
- **Status:** Accepted (founder, 2026-12-01: build phase 5 of the modules-depth spec). Spec: `docs/plans/2026-12-01-modules-depth-and-identity.md` §3.1–§3.3 recipe tables and §5 phase 5.
- **Decision:**
  - The recipes live in the module guides the agent reads (workspace_guide), each with its dedupe key: CRM weekly review `crm-review:<year>-w<week>`, close reason `crm-close-reason:<deal>`, keep in touch `crm-keep-in-touch:<person>:<yyyy-mm>`, new contact `crm-new-contact:<event>`, start the project `crm-won-project:<deal>`; projects plan offer `project-plan:<project>`, slipping `project-slip:<project>:<target>`, client update `project-update:<project>:<year>-w<week>`, phase invoice `project-phase-bill:<milestone>`; tasks nudge `task-nudge:<task>:<yyyy-mm-dd>`; calendar day plan `day-plan:<yyyy-mm-dd>`, full day `day-load:<yyyy-mm-dd>`, meeting request `meeting-request:<yyyy-mm-dd>:<title slug>`.
  - A house rule: a weekly or daily recipe publishes at most once per key, and not at all when it has nothing to act on; before publishing, the agent reads the key with inbox_get and publishes nothing if a card with it exists in any state, so a dismissed day plan or a kept date is not offered again.
  - Weeks are written lowercase (`2026-w49`) because dedupe keys are; the meeting request uses the date and a slug of the title instead of the spec's hash, because a model cannot compute a hash reliably.
  - Anything outward (a client update, a nudge, a keep-in-touch note, a meeting) stays a draft or approval; Dayline sends nothing (ADR-044).
- **Consequences:** `apps/server/test/fixtures/cards.ts` has one good card per recipe (G15–G27), graded by `checkCard` and parsed with `InboxPublishInput`, so a card the contract would refuse (a choice of seven reasons, a choice of one slot) fails the test; `apps/server/test/modules.test.ts` checks every key a guide names is a valid dedupe key. `docs/plans/2026-12-01-card-evals.md` §6.2 gains scenarios G (weekly review) and H (day plan) for layer 2, to run when that layer is built. Not built: drawing a card's proposed slots on the calendar grid (the spec's "could" F9). Whether the founder's agent runtime has a calendar tool that can create events is still unverified (spec §7); the guide says what to do without one.

### ADR-057: Before going public: Undo on every delete, blockers and phase order in reach, the keyboard resizes the page, no block under 90 px
- **Status:** Accepted (founder, 2026-12-02: "give its best product expertise decisions for all these"). Spec: `docs/plans/2026-12-02-pre-public-decisions.md`.
- **Decision:**
  - Every delete (CRM record, note, task, project) and every stage change ends in one toast with Undo (`trashedToast` in `apps/web/src/lib/created.ts`); the confirm card stays on deletes. Removing a logged activity is immediate, and Undo logs it again (`crm_activity_delete` returns what it removed; the entry put back has a new id). A pane closes when its record goes away; a link to a trashed record or note offers Restore.
  - The task form's Blocked by (existing tasks only) and a Reorder mode for phases (Up and Down, no drag) reach what the server already did. No separate estimate field: the estimate is the planned block's length (D3).
  - `interactive-widget=resizes-content`: Chrome on Android shrinks the page for the keyboard; the bottom bar steps aside while the keyboard is up (`data-keyboard` from `main.tsx`: a focused text field and a page shorter than it was), not merely while a field has focus, since Android's Back closes the keyboard and keeps focus.
  - The calendar draws no timed block under about 90 px: `eventMaxStack` follows the day column's measured width, the rest go behind "+N", which opens that day; titles break only between words.
  - Copy: the project lead tile says the target, the reasons list says why, once; the past-target stretch has no label under it; a company's open deals are said once, by its tile; the stage stepper keeps the previous step whole; the note title starts at the body's text edge.
- **Consequences:** a repeating task reopened takes back its untouched next copy (server). Tests: `crm.spec.ts` (list stage menu Undo; delete, activity removal and Restore), `app.spec.ts` (Blocked by; the keyboard guard on phone), `projects.spec.ts` (Reorder; Undo reopens a completed phase), `calendar.spec.ts` (one block and "+1" at 1280, two at 1920), `crm.test.ts` (activity delete returns it). Not verified on a device: the keyboard behaviour on the S25 (spec §4 steps 1 to 5); revert the one meta line if it misbehaves.

### ADR-058: A fresh install creates its owner in the browser, with a setup code from the server log
- **Status:** Accepted (founder, 2026-12-02: public release to GitHub self-hosters, one owner per install).
- **Context:** The owner could only come from `DAYLINE_OWNER_EMAIL` and `DAYLINE_OWNER_PASSWORD`, which compose required. A self-hoster expects to open the address and set up there. Without a guard, whoever reached a fresh install first would own it.
- **Decision:**
  - With no user yet, the server logs a setup code on every start (`Dayline setup code: ABCD-EFGH-JKMN (open …)`, printed to stdout whatever the log level once the server listens; 12 characters without 0, O, 1, I or L). `GET /api/setup` says whether the owner is still needed, and the sign-in card becomes "Set up Dayline".
  - A sign-up over HTTP needs the code in `x-dayline-setup-code`. Case, spaces and dashes don't matter, and it is compared in constant time. The server's own call from the env vars needs none.
  - The new owner joins the workspace as owner. Sign-up still closes once a user exists (FR-AC-1).
  - The env vars stay for scripted installs. They are optional, and an empty value counts as unset.
  - After the Fable review (2026-12-02): one sign-up at a time in the process (parallel sign-ups made several owners); the owner's browser timezone, if valid, becomes the workspace's; `/api/setup` returns where sign-in works (`url`, `origins`), so the card says so when opened at another address; a 429 reads as too many tries.
- **Consequences:** Tests: `http.test.ts` ("first-run owner setup": no code, a wrong code, the right code as typed, a second owner) and `setup.spec.ts` (the setup card, a wrong code, then the app; sign-in when an owner exists). The test sign-ups send `TEST_SETUP_CODE`.

### ADR-059: Going public as a 0.1 preview for self-hosters, with no test longer than 24 hours
- **Status:** Accepted (founder, 2026-12-02).
- **Decision:**
  - The first public release is a **0.1 preview** for self-hosters installing from GitHub, one owner per install. v1.0 keeps its PRD scope (Hermes, full Tasks and Notes, the contract suite).
  - It is published from a new repository made from a cleaned tree as a single first commit. This repository keeps the history, which holds staging addresses, client material and research that never ship (ADR-023).
  - Install path: `deploy/selfhost/` (compose with Dayline, Talon and PostgreSQL; the image `ghcr.io/<owner>/dayline`, published on a `v*` tag by `.github/workflows/release.yml`), the setup code (ADR-058), `src/cli/connect-talon.ts` to wire Talon, and `src/cli/reset-password.ts` when the owner is locked out (no email needed). Settings has Change password, which signs out the other sessions. `.github/workflows/install.yml` runs the quickstart end to end on a clean runner, building from the checkout (`deploy/selfhost/build.yml`). The release workflow runs only outside this repository, and `.dockerignore` keeps internal material out of every image.
  - **No test runs longer than 24 hours.** The 48-hour autonomy smoke test reruns its 24 events with sped-up clocks. The 14-day Hermes soak becomes a sped-up synthetic run with concurrent retries and restarts, under 24 hours. The 10 consecutive days of founder triage become one scripted day. Retention after 30 days leaves the release gates and is tracked as a business metric.
- **Consequences:** PRD §15 and delivery plan §1c.1 and M7 are updated. Email password reset waits for a request.
- **Amendment (2026-12-02, founder: "we're starting as a web app, packaged up including Talon"):**
  - The stack connects Talon by itself: on start, when Talon's config has no `dayline` plugin, Dayline registers it and asks Talon's gateway to stop, and Talon's restart policy brings it back with the plugin and background tools loaded. `connect-talon.ts` stays for reconnecting by hand.
  - Dayline and Talon both join a network namespace held by a `net` service that does nothing (`network_mode: service:net`), instead of Dayline joining Talon's, so a restart of either no longer cuts the other off. The web port is published on `net`. Auto-connect runs only where `DAYLINE_TALON_AUTOCONNECT=1` (the self-host stack).
  - The stack pulls Talon at the pinned version, so an install builds nothing. Talon publishes amd64 only, and under emulation on Linux arm64 its Bun runtime crashes (QEMU SIGSEGV, found by `.github/workflows/fresh-install.yml` on 2026-12-02). So `.github/workflows/talon-image.yml` builds upstream Talon unpatched for amd64 and arm64 as `ghcr.io/<owner>/dayline:talon-<version>`; its dependency stage runs on the full `node:24` image, whose build tools compile the one native module with no arm64 prebuild. The release runs in any public repository (the condition no longer names this one, which changes name), and can be run by hand with a version when a tag can't be pushed.
  - https for the installable web app: an optional `https` compose profile runs Caddy with a certificate for `DAYLINE_DOMAIN`.

### ADR-060: A handover always starts the agent, and the app shows the run
- **Status:** Accepted (founder, 2026-12-02: "we need more visibility into these various workflows"; yes to the phone push, to always starting, and to reading first).
- **Context:** "Give it to my agent" worked only when a second switch, in Settings, was on for Tasks. When it did run, nothing in the app said so: a task was done 44 seconds after it was handed over, and the person saw neither the start nor the result.
- **Decision:**
  - **A handover always starts the agent.** A module lists the verbs that count in `startOn` (`tasks.task.assigned`). There is no setting for it. `wakeOn` and its switch stay for other changes, written as what the person does ("I save a note") in Settings → Your agent, and off until asked for.
  - **Each run is kept** in `agent_runs`: the records it was for, when it started and ended, how it ended (`ok`, `error`, `interrupted`, or `unknown` when nobody saw) and what the agent linked to those records meanwhile. One run at a time per workspace, started 8 seconds after the first change, so an Undo in that time starts nothing. A turn's own events from the runtime open and close the run; nothing is guessed from a timer.
  - **A task says where it is,** from its last run: "With your agent · starting", "Your agent is working on it", "Your agent paused · Continue" (the run ended well, and the agent worked on the task and left it open), "Your agent stopped before finishing · Try again" (the run failed, or ended without touching the task), "Waiting for your agent to connect", "Done by your agent in 44 s · Open result". Continue and Try again are `tasks_start_agent`, which hands the task over again. Chat carries a small ring while the agent works on anything, and other records show one line while it works on them.
  - **The result is easy to find:** Ready counts what is new since the person last looked, a toast says it once with Open, Today has a chip, and their phone gets one notification (ADR-034).
  - A handover made while the agent can't be reached is kept, and starts when it is back. Tasks that were already the agent's before this change are not started by the upgrade; they offer Start.
- **Why a table and not action rows:** a run has several records and changes state. The action log is a record of what was done, one row per write, and stays that way.
- **Consequences:** every handover costs a run, as a chat message does. The push and the toast both follow the finish itself (the agent completed a task a person gave it, `core/handover.ts`), so a report written first waits up to a minute for it, and a task done again is told again. The push is always sent and silenced on the device, not held back because some tab is connected: a laptop left open would otherwise keep the phone quiet. Safari, iPhone and iPad must show every push they get, so there it always shows. Tests: `agent-runs.test.ts`, `notify.test.ts`, `modules.test.ts`, `handover.spec.ts`.

### ADR-061: What the agent writes is drawn in sections, and its notes open to read
- **Status:** Accepted (founder, 2026-12-02: "too much walls of text"; rounded cards instead of long rules).
- **Context:** Cards and notes the agent writes were one column of Markdown with rules between the parts. Asking the agent for a richer format would leave everything already written as it was, and every runtime would have to learn it.
- **Decision:**
  - A remark plugin (`apps/web/src/genui/sections.ts`) cuts a Markdown body at its headings, at paragraphs that open with a bold label, and at rules, and draws each part as a filled tile with no border. It works on the parsed text, with no model, so it covers every stored card and note. It keeps the words and their order: it only wraps. Two things are not drawn: a first heading that repeats the title, and the header row of a table drawn as a timeline.
  - Inside a tile, the shape follows the content: numbered lists are steps, short "Label: value" lines are a facts grid, and a table led by When, Date or Day is a timeline when every row is dated and in order. Any other table stays a table, and stacks on a phone. Two short tiles of about the same size sit side by side. A body with fewer than two parts stays plain.
  - A draft's To, Subject and text are one message tile with Copy, which copies the text alone.
  - Cards show linked records by title, and `body.missing` as "Needed from you", with a way to tell the agent.
  - A timeline has no now line: the line means the present on the person's own time, and an agent's table is a record of when it was written.
  - A note the agent wrote opens to read, with Edit. It turns into the editor in place.
  - The Inbox and Tasks guides tell the agent how bodies are drawn, with one worked example, and that the note is the deliverable and the card a short pointer to it. Two more writing rules grade cards: `needs-in-prose` and `long-result`.
- **Consequences:** an agent that writes plain paragraphs still gets plain paragraphs. Tests: `sections.spec.ts` (every word kept, in order), `handover.spec.ts`, `notes-editor.spec.ts`, `card-checks.test.ts`. Whether the new guide lines change what the agent writes is not measured yet.

### ADR-062: What a full review of the app since 2026-11-30 changed
- **Status:** Accepted (2026-12-02, after a four-part review of every change since the last one).
- **Rules it set, each with a test:**
  - **A repeating task's next one is found by `tasks.repeat_of`,** the occurrence whose completion made it, never by title and rule: two tasks can share both, and a next one can be renamed. A linked record in the trash is left out of the next one, so it never stops a tick.
  - **Undo takes everything the action made:** a deal's follow-up, a copied plan's tasks, the time a tick recorded, a removed phase with its dates, place and tasks.
  - **Ticking a task in its open card saves what was typed with it.**
  - **An approval shows every choice it carries,** in Today as in the Inbox; any open card with an `on_approve` is approved, not marked done, whatever its kind. A republish offers the agent's newest choices, and keeps a person's pick only while it is still one of them.
  - **A clash alert follows its clash:** when the overlap moves or returns the person is told again; while it stays the same, a card the agent filled in or the person put away is left alone.
  - **Free time is unknown while a connected calendar can't be read,** so Plan says so instead of booking.
  - **A live stream looks at its session again every 25 seconds,** so a changed password ends it on other devices. Working hours need `workspace:write` or `*:write`; linking stays open to any token that writes somewhere.
  - **The bundled Talon takes the workspace's time zone,** which the owner's browser gives at setup; one set by hand in Talon stays.
  - **In search, only the arrow keys and the pointer move the highlight.** Typing always leaves it on the first item, and a chat with that title comes before making anything new.
  - **A start is sent again only when no connection was made.** Anything that may have reached the agent is said on the task instead.
  - **A removed phase comes back as itself** (`projects_milestone_restore`, from the action log): its id and when it was done, so nothing counts it as finished twice, and tasks moved since stay where they are.
  - **Inbox shortcuts act only on a card that is on screen.**
- **Looked at and kept:** moving a deal back within 10 minutes is an Undo however it is done, so days in stage go on counting (CRM depth, 2026-12-01).

### ADR-063: External integrations come through Composio, and Dayline runs their approved writes
- **Status:** Accepted (founder, 2026-12-02: "Composio as the default"). Amends ADR-014.
- **Context:** Integrations must serve the app and the agent at once. Building each app's OAuth (ADR-014's bring-your-own client) asks every self-hoster to register an OAuth app per provider, and Gmail's scopes are restricted. The founder chose Composio over self-built providers plus vendors' remote MCP servers, accepting a hosted dependency and an API key per install.
- **Decision:**
  - **One module, `integrations`, on the one operation path (ADR-027).** `integrations_list`, `integrations_find_tools` and `integrations_read` serve people (REST, generated UI) and agents (MCP) alike. `integrations_propose` is for agents.
  - **The owner adds a Composio API key in Settings → Integrations** (checked before it is saved, stored in `secrets`). Apps are connected on Composio's hosted page through a Composio-managed auth config, so the owner registers no OAuth app. One owner per install, so the Composio user id is the workspace id; connected accounts are read from Composio, not copied.
  - **Reads run at once; everything else is a card.** `integrations_read` runs only tools Composio tags `readOnlyHint`. Any other tool goes through `integrations_propose`, which publishes a draft (or approval) card: string arguments become editable fields, the rest is listed in the body and fixed.
  - **Dayline runs an approved integration call itself.** The card's `on_approve.integration` holds the call; agents cannot set it through `inbox_publish` (the publish schema drops it). On approval the payload hash covers the call (ADR-019); dispatch claims the card once, runs the tool with the approved values, and resolves the card, or reopens it with outcome `error` for Retry. The gate no longer depends on the agent following instructions, and the agent never holds the credential.
  - **Google Calendar's own read-only provider stays** (ADR-014): Today and the Calendar page read it directly. Composio covers everything else, including writes to Google apps.
- **Consequences:** An install that wants integrations needs a Composio account and its API key, and the calls go through Composio's cloud. Without a key, the module says so and nothing else changes. Talon needs nothing new: it reaches the tools through Dayline's MCP endpoint.

### ADR-064: The app is cut down to its loop: the agent proposes, you decide

- **Date:** 2026-12-03. **Status:** Accepted (founder: "boil the UX down to its essence; no clutter, decorative illustrations or extra setup steps").
- **Decision:** every screen serves one loop: the agent's work arrives as a card, and the person decides. What doesn't serve it is removed or moved out of the way.
  - **A new workspace starts with the essentials.** CRM, Projects, Finance, Dashboards and MCP Apps start off on a fresh install (rows written when the workspace is created); Settings → Modules turns them on. Existing workspaces keep what they have. Amends ADR-026's "on until turned off" for new workspaces only.
  - **Connecting the agent is one button where it is missing.** Today, Chat and the Agent panel show "Connect your agent": with Talon on the same server it connects at once; otherwise it opens Settings to pair.
  - **Today keeps its page, its drawn objects and its widgets** (founder, 2026-12-03: the original Today stays, polished). The polish: the date jump is one calendar icon beside the week arrows, and "Back to today" shows only on another day; "Needs you" shows only when it has cards or the list was chosen; the "running" line shows only when something is wrong (the server, live updates gone more than a few seconds, or the agent unreachable); facts name up to three recipients; the clash drops its "Both on your calendar" filler; "See today's agenda" shows only when the agenda has events.
  - **No helper text where the control can speak.** Keyboard-hint badges, the kind filter menu, the rail's drag tooltip and explanatory paragraphs in Settings are gone. Shortcuts still work.
  - **Settings leads with what a person connects** (agent, apps, calendar, notifications). Apps and Google Calendar each start as one Connect button that opens its form. After pairing a remote Talon, the token it needs to post cards is one button in the same card. Tokens for other AI apps, MCP Apps and system health sit under Advanced, and the agent's connection facts under Details.
- **Consequences:** a fresh install opens to Today, Inbox, Calendar, Tasks, Notes and Chat. An agent can't use a module that is off until the owner turns it on.

### ADR-065: Check for changes before spending a model turn

- **Status:** Implemented in part, 2026-12-14. See [Proactive work and low-cost checks](09-proactive-work.md).
- **Context:** A reminder can come due without a write. Connected tools often support a cheap read, while a full heartbeat loads a model even on quiet days. Reading the change feed advances its cursor before the work is done.
- **Decision:** Extend the existing server sweep to check due records and selected external sources. Persist actionable changes through delivery and completion. Reuse the workspace's wake path. Talon keeps judgment, skills and recurring agent jobs (ADR-001, ADR-004). Dayline tasks remain the durable objective for multi-session follow-through (ADR-038).
- **Implemented:**
  - Migration `0021_watches.sql` (`watches`, `watch_events`, `watch_work`, plus `cards.watch_work_id` / `watch_revision`) and operations `watch_sources`, `watch_upsert`, `watch_list`, `watch_set_state`, `workspace_pending` and `workspace_finish` leaving the `workspace_changes` cursor untouched.
  - Server-sweep `WatchChecks` and `watchReader`: post-migration task reminders (`tasks.reminder_at`), daily digests (`source: "digest"`, preserving local wall time across DST, edits, resumes and retries and staying quiet when nothing is due), separate non-widget MCP thread/resource reads (`McpApps.watchRead`, extending ADR-042 without changing widget rendering), and Composio Gmail reads (`GMAIL_FETCH_MESSAGE_BY_THREAD_ID`, `GMAIL_FETCH_EMAILS`, keeping ADR-063).
  - Local proactive discovery (`discover.ts`) across Calendar, CRM, Projects, Finance and Tasks, respecting disabled modules and per-module `wake` settings for both new discovery and already-scheduled watches/pending work.
  - Waker check lane separate from ADR-060 handovers, `Needs attention` / Retry handling, interactive pre-publish and pre-approve source rechecks (`refreshWatch`), stale draft retirement on new evidence, edit, pause or stop, and the Agent → Watching UI.
- **Task-backed:** Ongoing objectives, waiting reminders, dependencies and progress live on Dayline tasks (`tasks` + `watches.task_id`) so follow-through works with Talon's full heartbeat off. Talon native goal tracking is not relied on.
- **Event-driven webhooks:** Owners/admins create a watch with `delivery: "webhook"` (Start on webhook events), read its per-watch URL and HMAC bearer token via `GET /api/workspaces/:ws/watches/:id/hook` (or Watching), and configure an external automation or relay to POST `{ id, subject, event }` to `POST /api/watch-events/:ws/:id`. Dayline deduplicates `id` and either queues a local watch immediately or triggers an authoritative reread for MCP/Composio watches (replacing interval polling while keeping deadlines and recovery). Provider webhook registration, signature translation and public ingress stay outside Dayline.
- **Unverified or deferred:** Live working-week replays against Talon 5.40.1 with a real test model (cost, latency and accuracy targets — verified so far only with synthetic server/UI tests), MCP `subscriptions/listen` (2026-07-28), non-Gmail Composio toolkits and runtime-only Talon MCP plugins, and automatic preference/routine learning or edit restoration after unrelated replies.
- **Since verified (16 December 2026):** a live wake and heartbeat on Talon 5.40.1 with a metered model ([cost baseline](ops/proactive-baseline.md)); a webhook relay for signed provider callbacks ([webhooks](ops/webhooks.md)); retained `resources/subscribe` connections for MCP resource watches, with polling fallback and one catch-up read after a reconnect; and that Talon 5.40.1 background runs cannot update a native chat's goal ([goals probe](ops/talon-goals-probe.md)), so follow-through stays on Dayline tasks and Agent → Overview says so.
- **Consequences:** Checks can incur provider calls even when the model stays idle. Show coverage, freshness and usage. Existing installs retain their settings. People can pause or stop watches independently of Talon's heartbeat.
