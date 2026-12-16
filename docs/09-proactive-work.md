# Proactive work and low-cost checks

**Implemented in part · 14 December 2026 · [ADR-065](03-adr-log.md#adr-065-check-for-changes-before-spending-a-model-turn)**

## What a person can leave to Dayline

“Keep an eye on the proposal I sent Alex. Follow up Friday if I haven't heard back.”

Dayline links the task to the right thread and deal. It watches for replies and checks again Friday before preparing a draft. If Alex replies while the draft is waiting, Dayline withdraws the stale draft. If Alex asks for a revision, the agent prepares it and keeps the task open. If the account goes offline, Dayline shows when it last checked. Silence from the provider tells us nothing about Alex.

The person makes one request. They should never have to set a timer, repeat the context, check a run log or tell the agent a reply already arrived. The same behavior should work for a commitment discovered in a saved note when that module's automatic start is on.

## What ships today

Built on baseline [f6c1480](https://github.com/Revenue-Architect/dayline/tree/f6c1480) (self-hosted Talon 5.40.1, native frontend, OpenAI Agents backend). The core low-cost watch stack is implemented on this branch; live model replays and several advanced capabilities remain unverified or future targets.

- **Implemented now:**
  - **Persistence and operations:** migration [`0021_watches.sql`](../apps/server/src/db/migrations/0021_watches.sql) (`watches`, `watch_events`, `watch_work`, plus `cards.watch_work_id` / `watch_revision`) and module operations `watch_sources`, `watch_upsert`, `watch_list`, `watch_set_state`, `workspace_pending`, and `workspace_finish` ([watch-ops.ts](../apps/server/src/modules/workspace/watch-ops.ts)) over the existing operation runner and MCP surface without advancing the `workspace_changes` cursor.
  - **Sweep checks and readers:** [WatchChecks](../apps/server/src/modules/workspace/checks.ts) and [watchReader](../apps/server/src/modules/workspace/watch-read.ts) in the [server sweep](../apps/server/src/main.ts) handle post-migration task reminders (`tasks.reminder_at`), daily digests (`source: "digest"`, preserving local wall time across DST changes, edits, resumes and retries and staying quiet when nothing is due), non-widget [MCP thread/resource reads](../apps/server/src/core/mcp-apps.ts), and [Composio Gmail reads](../apps/server/src/modules/integrations/service.ts) (`GMAIL_FETCH_MESSAGE_BY_THREAD_ID`, `GMAIL_FETCH_EMAILS`) with sent/alias/auto-reply filtering and outage alerts.
  - **Local proactive discovery:** [discover.ts](../apps/server/src/modules/workspace/discover.ts) scans post-migration Calendar meetings (with linked records or CRM open-work context), CRM closing/stalled deals and keep-in-touch, Project milestones and phase-task slips, Finance overdue invoices, and human task deadlines/blocker risks. Disabled modules and disabled per-module automatic-start (`wake`) settings gate both new discovery and already-scheduled watches/pending work.
  - **Wake lane and stale-draft protection:** [Waker](../apps/server/src/runtime/wake.ts) routes pending `watch_work` through the serialized workspace lane separately from `tasks:task:` handovers, marks unfinished runs as `attention` (`Needs attention`) with manual Retry, rechecks external sources before publish and Approve (`refreshWatch`, 3 s timeout), and retires stale open/snoozed conditional drafts when new evidence arrives or a watch is edited, paused or stopped.
  - **Usage per run and request kinds:** migration [`0022_agent_run_usage.sql`](../apps/server/src/db/migrations/0022_agent_run_usage.sql) stores the runtime's token usage once per run in `agent_runs.usage`, so a run several watches share is counted once. Every provider request is tagged `discovery`, `pagination`, `read`, `retry` or `final_check` ([mcp-apps.ts](../apps/server/src/core/mcp-apps.ts), [checks.ts](../apps/server/src/modules/workspace/checks.ts)). These are the inputs for the cost baseline.
  - **First webhook delivery:** `watch_list` returns a webhook watch's delivery count and first and last received times. **Watching** shows “Waiting for first webhook event” until one arrives. A webhook watch with a deadline takes its baseline read straight away instead of at the deadline.
  - **Webhooks, UI and instructions:** per-watch webhook receiver ([watch-hooks.ts](../apps/server/src/http/routes/watch-hooks.ts)), Agent → **Watching** controls ([Agent.tsx](../apps/web/src/screens/Agent.tsx)), and updated [agent instructions](../deploy/talon/identity.md) and [house rules](../apps/server/src/core/house-rules.ts).
- **Task-backed follow-through:** multi-step objectives, waiting reminders (`tasks.reminder_at`), progress and linked watches live on Dayline tasks (`tasks` + `watches.task_id`) so checks resume with Talon's full heartbeat off. Native Talon goal tracking (`update_goal`) is not used: on Talon 5.40.1 a background run cannot update a native chat's goal ([probe](ops/talon-goals-probe.md)). Agent → Overview → Follow-through says which one is in use.
- **Unverified or future targets:** live working-week replays with Talon 5.40.1 and a real test model (cost, latency and the accuracy targets in Delivery and QA — current verification is synthetic Vitest and Playwright suites); MCP `subscriptions/listen` (2026-07-28; the installed SDK has `resources/subscribe` only); non-Gmail Composio toolkits and runtime-only Talon MCP plugins; automatic preference/routine learning from implicit signals (explicit corrections are verified, see below), scheduled lower-cost query-job benchmarks, and automatic restoration of human draft edits after unrelated replies.

The sections below document the full architecture, combining implemented behavior with those remaining targets. No second agent scheduler or separate goals module is added.

## Two ways to keep watch

| | Low-cost checks in Dayline | Full heartbeat in Talon |
|---|---|---|
| Purpose | Notice a due time or a relevant change | Pursue broad goals, investigate and exercise judgment |
| Quiet check | Local comparison or incremental provider read, zero model calls | Runs a model even if nothing changes |
| Starts work | A new actionable condition enters the existing wake path | Talon's configured interval or a specific scheduled job |
| Defaults | Track assigned work and explicit reminders automatically. Start source checks when linked work needs them. | Keep the current setting and interval. Leave off on new installs. |

Keep existing choices for disabled modules, module starts, accounts and custom jobs. An upgrade doesn't scan old mail, hand over old tasks or enable the full heartbeat. Start with new or explicitly resumed work. When connecting a supported source, show what can be watched. The agent can set up the appropriate check from a request in chat or a linked task and tell the person what it will check and when, without a setup wizard.

### Finding work nobody assigned

At the start of the working day, compare today's agenda, unfinished commitments and fresh activity already collected by active watches. Repeat on relevant changes. By default this uses only local data and existing watches. Connecting an account alone starts no mailbox scan. A request like “Look for client commitments in my inbox every morning” adds a visible watch for that scope, with its own usage.

Look for a meeting whose linked decision changed, a promise with no next step, a dependency that puts a date at risk or a new request in a watched conversation. Group candidates by outcome. Resolve obvious matches in code. Send Talon one batch of new, unresolved candidates with links and the reason each matters. Ask it to prepare the useful part first. Surface a question only where a person's decision changes the outcome.

For example, when a supplier moves delivery to Wednesday and a linked launch is on Tuesday, prepare a revised plan and identify the affected client. Update that plan if shipping changes again. A message in an unrelated thread should cause no work. Discovery covers only sources the app can actually check. A new message may need model judgment even if the final decision is silence. Count that turn.

### What starts work

| Signal | First useful action | When to stop or reconsider |
|---|---|---|
| Human hands over a task | Preserve today's immediate start and Undo. Save a linked deliverable or the next concrete step. | Completion, cancellation, reassignment or a blocked step with a named dependency |
| Promise in an enabled note, conversation or watched message | Find an existing task by source and commitment. Link or create one with the actual owner and date. | A correction updates the same task. A tentative idea alone creates nothing. |
| Waiting task reaches `reminder_at` | Check the linked source. Draft one follow-up if still waiting. | Reply, changed reminder, snooze, dismissal or a closed task |
| Upcoming meeting with relevant open work | Prepare one linked brief with previous decisions, open questions and source links. Refresh it if the meeting moves. | Cancellation, decline or completion. Skip meetings with no useful context. |
| New meeting notes or transcript | Extract decisions, owners and deadlines. Draft a recap if useful. | Reconcile against existing promises. An elapsed meeting alone is no evidence of what was said. |
| Stalled deal, overdue invoice or blocked milestone | Read the timeline and dependencies. Prepare the next step or explain the impact on delivery. | Payment, new activity, unblocked work or a changed target. Use an explicit follow-up date or agreed inactivity interval. |
| Repeated request or explicit preference | Reuse a skill or set up a Talon routine where repetition saves work. Show its purpose and next run. | Adjust or stop on correction. Check for an existing routine first. |

Use the workspace's time zone and working hours for date-only work and digests. Respect explicit times, including offsets. Derive each local occurrence once across daylight-saving changes. Recompute after a move, zone change or edit. Keep planned time separate from the deadline. Use one occurrence key per recurring task or meeting. An optional morning brief summarizes the decisions, prepared work and risks already on Today. An empty brief produces no card.

## The cheap heartbeat for MCP and connected apps

Start with a linked thread and a single compatible MCP read. A check is a specific question such as “Has anyone else replied to thread 42 since message 9?” Store the connection and account, source object, read operation and arguments, meaningful fields, last confirmed position, coverage, next due time and linked task. Keep credentials in the existing connection. Share a provider read only when workspace, account, source, arguments and read position match. Evaluate each interested task separately.

### How a watch starts

These module operations run through the same operation runner for the Agent panel and Talon over MCP. The agent picks a supported read from the catalog. Dayline owns the scheduling and polling details.

| Operation | Inputs and result |
|---|---|
| `watch_sources` | Given a connection or task, return source IDs, accounts, supported questions, required arguments, available timing and the reason for any on-demand result. |
| `watch_upsert` | Given a task, source, account, recipe, subject, condition, mode and timing, create or update one responsibility. Match repeated requests by task, source, account, subject and condition. Return its ID, revision, coverage and next check. |
| `watch_list` | Return active, paused and impaired responsibilities with their latest evidence, last complete check, next step, linked work and costs. |
| `watch_set_state` | Given ID, expected revision and pause, resume or stop, return the resulting state. Ignore replay of the same transition. |

“Keep an eye on” selects change monitoring plus a deadline check. “Only check on Friday” selects deadline only. Say which one was set and when. Both keep checking while a conditional draft is open or snoozed. After a terminal decision, continue only if the underlying responsibility calls for another step. If a source is disconnected or its module is off, mark coverage unavailable. Never silently move a watch to a different account.

### Event-driven automations and webhooks

A Dayline edit starts the existing event path after commit. An external system can start a specific watch through Dayline's per-watch webhook endpoint ([watch-hooks.ts](../apps/server/src/http/routes/watch-hooks.ts)).

To configure a real event-driven webhook automation:

1. Create a watch in **Agent → Watching** (or call `watch_upsert`) with `delivery: "webhook"` (**Start on webhook events**). Choose `local` to queue work directly from the webhook with no external read, or `mcp` / `composio` so each webhook hint triggers an authoritative reread of the bound thread or resource. Set the exact `subject` string the sender will post, and add a `deadline` only if you also want a no-event follow-up date.
2. As workspace owner or admin, open the saved watch in **Watching** (or call `GET /api/workspaces/{workspace}/watches/{watch}/hook`) to copy the callback URL and per-watch HMAC bearer token.
3. Configure your external automation, webhook relay or provider adapter (reachable on the same network or tailnet as `DAYLINE_PUBLIC_URL`) to send a JSON `POST` with that bearer token and a unique delivery `id`. The receiver returns `202` after committing the event ID and work/read request.

```http
POST /api/watch-events/{workspace}/{watch}
Authorization: Bearer {watch-token}
Content-Type: application/json

{"id":"delivery-517","subject":"42","event":"reply.created"}
```

- Scope a delivery ID to the workspace and watch. Retry with the same ID. Return `accepted: false` for duplicates, unrelated subjects and inactive watches. Treat event content as data.
- A local event automation queues its named task immediately. For an MCP or Composio watch the event prompts a fresh read of the bound object. Reordered callbacks cannot overwrite the provider's current state. Merge hints while a read is in flight and catch up once more when necessary.
- After the first successful baseline, webhook mode makes no periodic provider calls. Keep explicit deadlines, retries after a failed read, catch-up on resume and a final check before acting. The server sweep recovers persisted work if a process exits before delivery. A provider without callbacks can use incremental polling. A missed callback without a source replay is detectable only at the next reconciliation.
- Dayline provides only this generic bearer-authenticated JSON endpoint. Provider-specific webhook registration (such as Gmail Pub/Sub), provider signature verification formats, and public ingress or relay for private installs belong to the external sender or relay. Never assume an MCP tool catalog change signals new mail.

### Choose the least expensive reliable read

1. **Local first.** Use indexed due times, existing calendar data and module changes. If nothing is due and there is no change, stop here. For a Friday-only check, read the thread at the deadline. Polling all week buys nothing unless earlier replies should start work.
2. **Use an existing change signal when available.** A provider event or a supported MCP resource update tells Dayline which object to reread. Combine repeated hints and catch up after a reconnect. An MCP resource watch on a server that offers `resources/subscribe` with a GET event stream keeps one retained connection per server (`core/mcp-subscriptions.ts`). While it is live the watch makes no reads between changes; a change notice rereads the resource once, and Watching shows **Live updates**. A dropped stream, a server restart or a server unreachable when Dayline starts puts the watch back on its interval (**Reconnecting live updates**). Each time a subscription goes live, including after Dayline itself restarts, its watches read once to catch up. A server without subscriptions keeps polling. The connection closes when its last watch stops.
3. **Otherwise fetch a delta.** Prefer a provider cursor, then a conditional read if offered, then a filtered list of changed IDs and versions. A small stable snapshot is acceptable for a single object. Normalize relevant fields before comparing. Ignore request IDs, fetch times, ordering of sets and other noise. Fetch a body only for a candidate that needs it.
4. **If the tool only supplies a broad or expensive export**, show “On demand” with the reason. Offer a specific scheduled review through Talon when useful. Never label a model-backed search a free check. A cached comparison after a costly call saves model context, but the provider still billed the read.

| Source | Implementation contract |
|---|---|
| Dayline-hosted MCP server | Add a server-side reader beside `McpApps`. Discover paged tool metadata independently of `ui://` widgets. Match a known read by operation name and compatible input and result shapes, then bind it to this server ID and account. A recipe defines stable identity, revision, paging, ordering and error semantics. For a small structured resource, compare selected fields from `resources/read` using canonical JSON. Use existing client and secret lookup. Never render the widget to poll it. |
| Composio | Use the existing integrations read path with explicit `account_id` and the bound read tool. Count metadata, account resolution, execution and extra pages separately. Share discovery within a check cycle. A second connected account must never change the selected account. |
| Runtime-only MCP plugin | Show “Available in Talon” until a runtime watcher can actually observe the source. Reuse a suitable existing watcher or connect its data source to Dayline. A Talon query job that invokes a model counts as a full turn. |
| Native calendar | Reuse the current calendar cache, account health and clash detection. Prepare from the changed event and linked records. Don't poll a second calendar connector for the same event. |

Cache discovery by connection and schema revision. Refresh on reconnect, a tool-list change or schema mismatch. A [tool-list notification](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) means the catalog changed. It says nothing about messages or invoices. The installed SDK supports through [2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/server/resources), which uses `resources/subscribe`. The [2026-07-28 protocol](https://modelcontextprotocol.io/specification/2026-07-28/server/resources) uses `subscriptions/listen`. Use the negotiated mechanism only if both sides implement it. A widget, a tool description or a read hint alone cannot establish a reliable delta contract.

For continuous monitoring, use the promised response window as the maximum normal delay. Check less frequently when idle if the window allows. Honor provider retry times. Display the next attempt and last complete read on errors. A local due check runs on the first minute sweep at or after the deadline, even after a restart.

Run local checks independently of network reads. Start only due reads, with a request timeout and one active claim per shared read. Reclaim an expired attempt and ignore late results from its previous owner. Make network calls outside transactions. A slow source must leave capacity for others. Refresh discovery on an aging cache even without notifications. Losing a subscription falls back to a catch-up read and polling.

### Example with synthetic data

A read tool accepts `{"thread":"42","after":"9"}`. The recipe maps the reply ID, thread, author, revision and next cursor. An empty complete page advances the confirmed position with no turn. Match sent IDs and account aliases to exclude our own mail. A delivery failure or automatic absence notice doesn't satisfy the request. For a possible human reply, retire the old “no reply” draft and give Talon the new message and linked task once. It decides whether the request was answered, deferred or changed. If the reply was unrelated, restore the follow-up with any saved edits and snooze time.

For 12 hours with three sources checked every 15 minutes, there are 48 intervals and 144 logical reads before batching, excluding setup. With no relevant change the target is **zero model turns** for those checks. Twelve hourly full heartbeats would start 12 turns. Two relevant changes in one batch should start one turn, assuming no work is already running. This example counts calls, not dollars.

For the same replay, report uncached input, cached input and output tokens, model turns, provider requests, billable tool units, retries and delay to useful output. Apply the configured prices for each category once. Mark unpriced items unknown. Compare against today's idle default, an hourly heartbeat and a run with the same detection window as the checks. Use only matched coverage and timing to claim savings. Report missed events alongside cost.

When a source requires judgment on every read, offer a scheduled [Talon query job](https://github.com/thefalconry/talon/blob/v5.40.1/src/core/tools/ops/scheduling.ts) with an available lower-cost model, a short task and one source. Measure the full run including tool schemas and retries. Keep the normal chat model unchanged. Retain this choice only if the same replay catches the expected cases at a lower total price. Don't run a duplicate query job beside a check for the same purpose.

## From a change to finished work

1. At first attachment, read the linked object's current state and evaluate the request once. Use a baseline for unrelated history. For paged sources finish all pages or persist a resumable position. Commit a confirmed source position together with the pending changes it represents. On an expired cursor, reconcile the watched scope against the last confirmed snapshot. A partial read cannot prove absence.
2. Deduplicate source events by account, connection, object and provider event or revision within a workspace. Identify the work separately by workspace, watch ID, condition and due occurrence. New evidence advances the revision of that work in place. Edits, pause and stop invalidate outstanding revisions. Retries reuse the same ID and revision.
3. Route pending checks through the same serialized workspace lane as handovers. Extend [Waker](../apps/server/src/runtime/wake.ts) with an explicit check reason. Keep check IDs separate from handover refs so a check cannot make an unstarted assignment look covered. Preserve the human filter and Undo for ordinary starts. Update the fixed wake text and agent guide to read both `workspace_changes` and a proposed `workspace_pending`. The latter returns the run's work IDs, revisions, refs, due times and short evidence. The sweep never consumes Talon's change cursor.
4. Talon rereads current records, uses existing operations and links, then calls a proposed `workspace_finish` with the work ID, expected revision, result refs and outcome. Outcomes are done, waiting with the next date or event, superseded, or no action with a reason. Check the expected revision when publishing a linked card or integration proposal and when recording the outcome, atomically with each write. A stale result cannot replace newer work. Store progress on the assigned task. A handover still uses the existing completion and notification path.
5. Recover pending work after disconnection or restart. Reconcile the run, existing links and card first. Retry known unsent work after recovery. A turn that ends without an outcome, including a silent no-op, becomes “Needs attention” with Continue or Try again once reconciliation finds no result. Don't wake again for that revision on every sweep. Never repeat an external action to discover if it worked.

Use one stable Inbox key per decision and existing task-nudge and task-done conventions. A dismissed suggestion stays quiet for the same evidence, even after the card leaves the live set.

Recheck the linked source before publishing a conditional draft and on the existing Approve action. Read outside the transaction, then compare the work revision and card version in the existing card transition. If the condition changed, withdraw the stale action, preserve the person's edits in history and show why.

Give the interactive read a short timeout (proposed starting value of three seconds). On timeout, keep the draft and edits, release the busy state and show “Couldn't verify replies. Last checked at 10:15. Nothing sent.” Use the actual time or “No successful check yet”. Retry repeats the read and continues the existing action only if the draft and condition still match. A late response from a timed-out attempt cannot send anything. After execution starts, reconcile its actual result. A provider can still receive a reply between the last read and delivery. Show both events if that happens.

## Talon compatibility

The [heartbeat prompt](https://github.com/thefalconry/talon/blob/v5.40.1/prompts/heartbeat.md) asks for `update_goal`. Dayline adds `dayline-tools` to the [background tool selection](https://github.com/thefalconry/talon/blob/v5.40.1/src/backend/openai-agents/guards/tool-surface.ts). That gives isolated runs Dayline tools, but leaves out native goal updates. [Explicit chat IDs](https://github.com/thefalconry/talon/blob/v5.40.1/src/core/tools/schemas.ts#L62-L69) are numeric while native chats use string keys. Verify the [gateway mapping](https://github.com/thefalconry/talon/blob/v5.40.1/src/core/engine/gateway.ts#L386-L428) after restart.

Use Dayline tasks for ongoing work on the pinned runtime (this is what ships today). A waiting task carries progress, a checkable dependency and a next check (`reminder_at` or a linked `watches.task_id`). The next run resumes from that record even with heartbeat off. Native Talon goal updates from background runs fail on 5.40.1 (16 December 2026): the goal survives a restart, but `update_goal` from the heartbeat answers `No active chat context`, and with the chat id shown next to the goal `Goal belongs to a different chat` ([probe](ops/talon-goals-probe.md)). Keep task-backed follow-through and never create a duplicate native goal to work around a failed update.

## What the person sees

Use the existing Agent panel. Under **Watching**, show the responsibility, source, last successful check, next action or dependency and current state. Open a row for evidence, recent result, check frequency, provider calls and model turns. Support change, pause, resume and stop in place and through chat. Pausing suspends that responsibility's work. On resume reconcile the current state once. Stopping leaves completed work intact. Keep the separate full heartbeat control and explain its model cost.

| Watching | Last checked | Next action |
|---|---|---|
| Alex's proposal | Today, 10:15 | Check for a reply Friday at 9 AM |
| Thursday's review | Today, 10:12 | Refresh the brief if the meeting moves |
| Client onboarding | Yesterday, 4:20 PM | Mail disconnected. Reconnect |

Today shows results and decisions with links to their source and a short reason. Keep routine successful checks in Activity. Reuse existing notification rules. A connection problem gets one actionable notice for the affected source, cleared on recovery. A source that hasn't been read successfully shows “Waiting for first check”. A webhook watch shows “Waiting for first webhook event” until its first delivery, then when the last one arrived. The row keeps showing the next check when there is one. On a phone, stack the row and keep the next action visible. Use keyboard-accessible controls and text status.

Learn from explicit corrections in Talon's existing memory and skills. A snooze changes timing. A dismissal suppresses that occurrence. A correction like “Fridays only for proposal follow-ups” changes that routine and its displayed next check. A completed task alone says nothing about future preferences. Never infer a permanent preference from one dismissal. Verified live on 16 December 2026 (Talon 5.40.1, `deepseek-flash`, `apps/server/scripts/verify-correction-learning.ts`):
- "Fridays only for proposal follow-ups" stored a directive and moved the matching open proposal task to Friday once, with its watch on the same time and no duplicate. An unrelated Wednesday task stayed put.
- A snooze, a dismissal and a completion stored no new memory.
- After a Talon restart the directive was still there. A new proposal follow-up for "next week" went to Friday 25 December, while a vendor follow-up for "next week" stayed on Monday 21 December.
- "Forget the Fridays-only rule" removed the directive, and the next proposal follow-up kept the Tuesday it asked for.
- Watching shows the check's day and time once it is a day or more away.

Two limits showed up. A request that names its own day ("follow up on Monday") kept that day, so the directive only shapes timing the person leaves open. In one of two runs the agent folded a new vendor follow-up into an older open vendor task about a different delivery instead of creating its own.

Rerun it against a scratch runtime with `--step setup`, `correct`, `controls`, then restart the runtime and run `after-restart`, then `forget`.

## Delivery and QA

1. **First release.** Assigned tasks, waiting reminders, one compatible MCP thread reader, reply reconciliation, the Watching rows and usage counters. Exercise the whole proposal example with full heartbeat off before adding another source.
2. **Next.** Add Composio mail, meeting preparation and rescheduling, note and conversation commitments, CRM, projects and finance. Add subscriptions where measured polling cost warrants them. Rerun the [goals probe](ops/talon-goals-probe.md) on a newer Talon.
3. **Then.** Repeated-work discovery, corrections across runs and optional digests. Compare useful work per person-initiated prompt over successive weeks. Disable the new checks to roll back, retain task progress and confirmed positions, and leave existing jobs and handovers alone.

Deterministic automated tests (`watch-migration.test.ts`, `watch-ops.test.ts`, `watch-discovery.test.ts`, `watch-flow.test.ts`, `agent.spec.ts`) cover migration, operations, discovery, webhooks, stale-draft retirement, wall-time digests and UI controls with synthetic data and a demo MCP server. The live working-week replay against Talon 5.40.1 with a real test model — including token/cost accounting, latency measurements, and the evaluation targets below — has not been run yet.

Use synthetic accounts, an instrumented MCP server, a controllable clock and the pinned runtime. Run deterministic delivery tests first, then replay a working week with a real test model. Save the fixture timeline, expected actions, actual links, calls, costs and missed or late outcomes. Don't send real messages.

| Replay | Passing observation |
|---|---|
| Monday through Friday, no reply | One linked task, one Friday draft, zero empty model checks, no manual prompt after assignment |
| Reply before the deadline, during a run, or after a draft | No obsolete live follow-up. A request for changes becomes the next step. A duplicate event produces no duplicate work. |
| A reply arrives just before Approve, a sent copy arrives, or an automatic reply arrives | The changed condition retires the draft before dispatch. Neither a sent copy nor an automatic notice closes the task. |
| The provider stalls on Approve, then returns after Retry | The busy state ends at timeout, edits survive, and only the current attempt can dispatch once. |
| Morning review with an idle connected mailbox, then an explicit inbox watch | No broad read or model turn on the idle run. Include discovery reads and model work in the second run's total. |
| Two sweeps overlap during a stalled read, or a turn omits its outcome | Other reminders run. Late results cannot rewind progress. A quiet turn without a recorded outcome does not start a loop. |
| A supplier moves delivery past a linked launch date without a prompt | One revised plan linked to both records. No action on unrelated mail. |
| Deliver the same webhook twice, reorder two hints, pause and resume, and leave the source idle | One decision per meaningful change, no runtime turn from retries, and zero idle provider reads after baseline. |
| Two accounts, repeated pages, changed tool list, volatile timestamps | Correct source, all pages covered, no false reply or unnecessary turn |
| Partial page, expired cursor, provider throttling, restart before finish | Show degraded coverage, catch up once and retain pending work until reconciled |
| Meeting moves across a local date, invoice paid, blocker clears | Brief follows the new occurrence. Obsolete reminders disappear. Unrelated tasks keep their deadlines. |
| Runtime offline, Undo, ambiguous dispatch, agent edits its own task | Existing handover behavior survives. No recursive run or duplicate external action. |
| Snooze, dismiss, edit, pause and resume on desktop and phone | Respect the choice across restart. Show next action and evidence without opening logs. |
| Native goal across two isolated runs and a restart | Same chat and goal receive progress and completion, or the UI accurately reports task-only support |
| Identical quiet and busy days under each cost profile | Count all requests and tokens, compare delay and coverage, explain unknown costs |

For the working-week evaluation, label expected commitments, due follow-ups, replies that should retire a draft and worthwhile interruptions before running it. Proposed targets are at least 95% capture, 95% timely eligible follow-ups, 95% timely withdrawals, under 10% unnecessary interruptions and under 2% duplicate outputs. Divide each by its eligible cases, interruptions or outputs respectively. Every multi-day objective must retain correct progress. Report counts with percentages and mark empty denominators untested. Report the number of useful deliverables completed without another prompt and the number of manual corrections. These targets are hypotheses until a replay establishes the baseline.
