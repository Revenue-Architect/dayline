# Proactive work: cost baseline

What keeping watch costs, measured on 16 December 2026 with Talon 5.40.1 (native frontend, OpenAI Agents backend) and `deepseek-flash`. Prices are DeepSeek's published peak rates on that day: $0.30 per million input tokens, $0.006 per million cached input tokens, $1.20 per million output tokens. Off-peak is half.

## Results

| Week | Full heartbeat, hourly | Dayline watch, interval checks | Dayline watch, webhooks |
|---|---|---|---|
| Quiet (no reply) | 104 runs, about $1.91 | 1 run, about $0.02, 419 provider requests | 1 run, about $0.02, 6 provider requests |
| Busy (replies, retries, a late reply) | 104 runs, about $1.91 | 4 runs, about $0.09, 1,259 requests | 4 runs, about $0.09, 18 requests |

- **Nothing happening costs nothing.** With the heartbeat off, Talon and Dayline made no model calls carrying tokens over a 10-minute idle window. The only request was Talon listing models at start.
- **One heartbeat tick:** 13 model requests, about 29K uncached and 450K cached input tokens and 5.8K output tokens (about $0.018). The heartbeat runs around the clock, whatever is happening.
- **One Dayline wake (the Friday follow-up):** 11 model requests, about 49K uncached and 553K cached input tokens and 4.4K output tokens (about $0.023). It runs only when a watch has work.
- **Webhooks against interval checks:** the same number of model runs, but about 70 times fewer provider requests and faster reactions (at most 5 minutes late rather than 10).
- **MCP resource subscriptions:** on a server that offers them, a watch reads once when it starts and then only when the server says the resource changed: no reads over five quiet days, one read per change, and one catch-up read each time the subscription goes live, including after Dayline restarts (`apps/server/test/watch-mcp-subscriptions.test.ts`). The replay below covers thread reads, so it has no subscription column.
- `agent_runs.usage` matched the recorder's totals for the wake run exactly. Talon reports cached and uncached input together.

The weekly figures multiply the observed per-turn usage by the run counts from the simulated replay. The replay drives Dayline's real watch, wake and webhook code. Heartbeat request counts and outcomes depend on what the agent does each tick and are not simulated.

## Found during the run

The Alex follow-up fired on time. The agent published the draft and then marked its own waiting task done. That stopped the watch, and the stopped watch withdrew the draft 34 seconds later, so the person never saw it. The tasks guide now says a task waiting on someone stays open after its follow-up draft is published. Rerun with the change (a 10:40 follow-up for Jordan): the draft, the task and the watch all stayed open.

The heartbeat tick at 15:14 drafted the Alex follow-up again after Dayline had withdrawn it. A full heartbeat rereads everything and can bring back work that was already settled. That is one more reason Dayline leaves it off.

## Rerun it

You need a Dayline checkout, a Talon you can restart (use its own `TALON_HOME`, never one with real chats), and an OpenAI-compatible model endpoint with a test key.

1. Start the recorder in front of the endpoint, one log per phase:
   `npx tsx apps/server/scripts/model-recorder.ts --upstream <endpoint>/v1 --port 18901 --log wake.jsonl`
2. Start Talon with `TALON_HOME=<scratch dir>`, `TALON_FRONTEND=native`, `TALON_BACKEND=openai-agents`, `TALON_MODEL=<model>`, `TALON_AGENTS_URL=http://127.0.0.1:18901/v1` and `TALON_AGENTS_KEY=<test key>`.
3. Start Dayline on embedded PostgreSQL with `DAYLINE_TALON_HOME` set to the same scratch dir and `DAYLINE_TALON_AUTOCONNECT=1`, then restart Talon once so it loads Dayline's tools.
4. **Idle:** leave both running with the heartbeat off for 10 minutes.
5. **Wake:** ask in chat for a proposal follow-up a few minutes ahead, switch the recorder to a new log, and let the deadline fire.
6. **Heartbeat:** switch the recorder log again, turn the heartbeat on at 5 minutes in Agent → Overview, wait for two ticks, and turn it off.
7. Write a pricing file (`{ "model", "source", "date", "inputPerMTok", "cachedInputPerMTok", "outputPerMTok" }`) and run:
   `npx tsx apps/server/scripts/watch-baseline.ts --scenario quiet,busy --mode heartbeat,interval,webhook --pricing-json pricing.json --observed-heartbeat heartbeat.jsonl --heartbeat-turns 2 --observed-wake wake.jsonl --wake-turns 1 --out baseline.md`

## Full report


- **spendKind:** `simulated`
- **Window:** `2027-01-11T14:00:00.000Z` to `2027-01-15T22:00:00.000Z` (`America/Toronto`, Mon 09:00 to Fri 17:00)
- **Simulated per-turn token usage:** 1200 uncached input / 600 cached input / 250 output
- **Heartbeat interval:** every 60 min (24/7)
- **Pricing:** model `deepseek-flash` · source `DeepSeek API pricing, peak rate (https://api-docs.deepseek.com/quick_start/pricing/)` · date `2026-12-16` ($0.3/MTok input, $0.006/MTok cached, $1.2/MTok output)

### Results (`spendKind: "simulated"`)

| Scenario | Mode | spendKind | Model runs | Tokens (in / cached / out) | Provider requests | Cost | Event-to-wake latency | Missed follow-ups | Duplicate outputs | Outbound sends | Verdict |
|---|---|---|---:|---|---|---|---:|---:|---:|---:|---|
| quiet | heartbeat | simulated | 104 | 124800 / 62400 / 26000 | measured live only | $0.069014 | measured live only | measured live only | measured live only | measured live only | measured live only |
| quiet | interval | simulated | 1 | 1200 / 600 / 250 | 419 (disc:1 read:417 page:0 retry:0 final:1) | $0.000664 | mean 0m / max 0m | 0 | 0 | 0 | pass |
| quiet | webhook | simulated | 1 | 1200 / 600 / 250 | 6 (disc:1 read:4 page:0 retry:0 final:1) | $0.000664 | mean 0m / max 0m | 0 | 0 | 0 | pass |
| busy | heartbeat | simulated | 104 | 124800 / 62400 / 26000 | measured live only | $0.069014 | measured live only | measured live only | measured live only | measured live only | measured live only |
| busy | interval | simulated | 4 | 4800 / 2400 / 1000 | 1259 (disc:2 read:1249 page:1 retry:1 final:6) | $0.002654 | mean 5.25m / max 10m | 0 | 0 | 0 | pass |
| busy | webhook | simulated | 4 | 4800 / 2400 / 1000 | 18 (disc:2 read:9 page:1 retry:1 final:5) | $0.002654 | mean 1.25m / max 5m | 0 | 0 | 0 | pass |

### Results (`spendKind: "observed"`)

- **Method:** `observed per turn x simulated count` (observed per-turn model usage multiplied by simulated weekly run counts; separate from simulated token assumptions)
- **Note:** deepseek-flash via an OpenAI-compatible proxy, Talon 5.40.1 (native, openai-agents), Dayline b296e47, 16 December 2026
- **Phase `heartbeat`:** 2 turns, 26 model requests (0 with null usage), total tokens 58647 / 900608 / 11524, per-turn tokens 29323.5 / 450304 / 5762
- **Phase `wake`:** 1 turns, 11 model requests (0 with null usage), total tokens 49072 / 552960 / 4410, per-turn tokens 49072 / 552960 / 4410

| Scenario | Mode | spendKind | Model runs | Tokens (in / cached / out) | Provider requests | Cost | Event-to-wake latency | Missed follow-ups | Duplicate outputs | Outbound sends | Verdict |
|---|---|---|---:|---|---|---|---:|---:|---:|---:|---|
| quiet | heartbeat | observed | 104 | 3049644 / 46831616 / 599248 | measured live only | $1.914980 | measured live only | measured live only | measured live only | measured live only | measured live only |
| quiet | interval | observed | 1 | 49072 / 552960 / 4410 | 419 (disc:1 read:417 page:0 retry:0 final:1) | $0.023331 | mean 0m / max 0m | 0 | 0 | 0 | pass |
| quiet | webhook | observed | 1 | 49072 / 552960 / 4410 | 6 (disc:1 read:4 page:0 retry:0 final:1) | $0.023331 | mean 0m / max 0m | 0 | 0 | 0 | pass |
| busy | heartbeat | observed | 104 | 3049644 / 46831616 / 599248 | measured live only | $1.914980 | measured live only | measured live only | measured live only | measured live only | measured live only |
| busy | interval | observed | 4 | 196288 / 2211840 / 17640 | 1259 (disc:2 read:1249 page:1 retry:1 final:6) | $0.093325 | mean 5.25m / max 10m | 0 | 0 | 0 | pass |
| busy | webhook | observed | 4 | 196288 / 2211840 / 17640 | 18 (disc:2 read:9 page:1 retry:1 final:5) | $0.093325 | mean 1.25m / max 5m | 0 | 0 | 0 | pass |

### Fixture Timeline: `quiet` (digest `bc47c42974aeacc2`, `spendKind: "simulated"`)

| Local time (America/Toronto) | UTC | Thread | Kind | Event | Expects wake |
|---|---|---|---|---|---|
| Tue 2027-01-12 11:20 | 2027-01-12T16:20:00.000Z | 42 | message | Owner's own sent copy lands on thread 42 | no |
| Wed 2027-01-13 14:05 | 2027-01-13T19:05:00.000Z | 42 | message | Out-of-office auto-reply lands on thread 42 | no |
| Thu 2027-01-14 15:40 | 2027-01-14T20:40:00.000Z | 99 | message | Message lands on unrelated thread 99 | no |
| Fri 2027-01-15 09:00 | 2027-01-15T14:00:00.000Z | 42 | deadline | Friday 09:00 follow-up deadline with no human reply | yes |

### Fixture Timeline: `busy` (digest `4c24114026151612`, `spendKind: "simulated"`)

| Local time (America/Toronto) | UTC | Thread | Kind | Event | Expects wake |
|---|---|---|---|---|---|
| Tue 2027-01-12 09:35 | 2027-01-12T14:35:00.000Z | 42 | message | Owner's sent note lands on thread 42 | no |
| Tue 2027-01-12 16:20 | 2027-01-12T21:20:00.000Z | 43 | message | Automatic out-of-office reply lands on thread 43 | no |
| Wed 2027-01-13 10:07 | 2027-01-13T15:07:00.000Z | 42 | message | Alex replies on thread 42 asking for annual pricing revision | yes |
| Wed 2027-01-13 15:50 | 2027-01-13T20:50:00.000Z | 99 | message | Unrelated message lands on thread 99 | no |
| Thu 2027-01-14 11:10 | 2027-01-14T16:10:00.000Z | 44 | multipage_503 | Multi-page supplier shipment delay lands on thread 44 with one transient 503 | yes |
| Fri 2027-01-15 09:00 | 2027-01-15T14:00:00.000Z | 43 | deadline | Friday 09:00 follow-up deadline fires on thread 43 (thread 42 suppressed) | yes |
| Fri 2027-01-15 10:05 | 2027-01-15T15:05:00.000Z | 43 | message | Dana replies on thread 43 after follow-up draft but before approval | yes |
| Fri 2027-01-15 10:08 | 2027-01-15T15:08:00.000Z | 43 | approve_attempt | Human attempts to approve Friday follow-up draft on thread 43 | no |

