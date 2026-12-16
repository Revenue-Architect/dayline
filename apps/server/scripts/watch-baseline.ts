/**
 * Proactive watch cost-baseline harness (simulated mode).
 *
 * Replays an identical synthetic working week (Mon 09:00 to Fri 17:00 America/Toronto)
 * across heartbeat, interval, and webhook modes using Dayline's real operations,
 * WatchChecks, watch-hooks receiver, McpApps client, demo MCP server, and Waker.
 *
 * CLI:
 *   npx tsx apps/server/scripts/watch-baseline.ts --scenario quiet,busy --mode heartbeat,interval,webhook [--heartbeat-minutes 60] [--pricing-json <file>] [--out <path.md>]
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import { Temporal } from "temporal-polyfill";
import { z } from "zod";
import type { Card, OpMap, Task, WatchItem, WorkspacePendingResult } from "@dayline/contracts";
import { canonicalJson } from "../src/core/idempotency.js";
import { newId } from "../src/core/ids.js";
import { setLogLevel } from "../src/core/log.js";
import { McpApps, type WatchRequestKind } from "../src/core/mcp-apps.js";
import type { OpScope } from "../src/core/operations.js";
import { SecretBox } from "../src/core/secrets.js";
import { startEmbedded } from "../src/db/embedded.js";
import { migrate } from "../src/db/migrate.js";
import { createPool, type Db } from "../src/db/pool.js";
import type { Deps, Env } from "../src/http/context.js";
import { registerWatchHooks } from "../src/http/routes/watch-hooks.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { createPlatform } from "../src/modules/index.js";
import { WatchChecks } from "../src/modules/workspace/checks.js";
import { watchReader } from "../src/modules/workspace/watch-read.js";
import type { RuntimeRegistry } from "../src/runtime/registry.js";
import { Waker } from "../src/runtime/wake.js";
import { startDemoMcpApp, type DemoReadThreadHandler } from "./demo-mcp-app.js";
import type { RecordedModelCall } from "./model-recorder.js";

export type SpendKind = "simulated" | "observed";
export type ScenarioName = "quiet" | "busy";
export type ReplayMode = "heartbeat" | "interval" | "webhook";
export type MeasuredLiveOnly = "measured live only";

export const SIMULATED_TURN_USAGE = {
  inputTokens: 1_200,
  cachedInputTokens: 600,
  outputTokens: 250,
} as const;

const PricingSchema = z.object({
  model: z.string().min(1),
  source: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD"),
  inputPerMTok: z.number().nonnegative(),
  cachedInputPerMTok: z.number().nonnegative().optional(),
  outputPerMTok: z.number().nonnegative(),
});
export type PricingConfig = z.infer<typeof PricingSchema>;

interface FixtureMessage {
  id: string;
  threadId: string;
  author: string;
  text: string;
  subject?: string;
  autoReply?: boolean;
  labels?: string[];
}

interface FixtureWatchSpec {
  key: string;
  taskKey: string;
  title: string;
  subject: string;
  condition: string;
  deadline?: string;
  intervalMinutes: number;
  aliases: string[];
}

interface FixtureTaskSpec {
  key: string;
  title: string;
  waitingOn: string;
  reminderAt?: string;
}

interface FixtureEvent {
  id: string;
  at: string;
  localAt: string;
  kind: "message" | "multipage_503" | "deadline" | "approve_attempt";
  threadId: string;
  description: string;
  expectWake: boolean;
  noise?: boolean;
  messages?: FixtureMessage[];
  targetWatchKey?: string;
}

export interface ScenarioFixture {
  scenario: ScenarioName;
  timezone: "America/Toronto";
  windowStart: string;
  windowEnd: string;
  ownerAlias: string;
  tasks: FixtureTaskSpec[];
  watches: FixtureWatchSpec[];
  initialMessages: FixtureMessage[];
  timeline: FixtureEvent[];
  digest: string;
}

export interface RequestBreakdown {
  total: number;
  discovery: number;
  pagination: number;
  read: number;
  retry: number;
  final_check: number;
}

export interface ScenarioModeResult {
  spendKind: SpendKind;
  scenario: ScenarioName;
  mode: ReplayMode;
  fixtureDigest: string;
  modelRuns: number;
  watchTurnCredits: number | MeasuredLiveOnly;
  tokens: { input: number; cached: number; output: number };
  requests: RequestBreakdown | MeasuredLiveOnly;
  costUsd: number | "unknown";
  costDisplay: string;
  latencyMinutes: { mean: number; max: number; samples: { eventId: string; minutes: number }[] } | MeasuredLiveOnly;
  missedFollowUps: number | MeasuredLiveOnly;
  duplicateOutputs: number | MeasuredLiveOnly;
  outboundSends: number | MeasuredLiveOnly;
  verdict: "pass" | "fail" | MeasuredLiveOnly;
  checks: { name: string; passed: boolean; detail: string }[];
}

export interface ObservedPhaseInput {
  entries: RecordedModelCall[];
  turns: number;
}

export interface ObservedBaselineInput {
  heartbeat?: ObservedPhaseInput;
  wake?: ObservedPhaseInput;
  note?: string;
}

export interface ObservedPhaseSummary {
  phase: "heartbeat" | "wake";
  turns: number;
  modelRequests: number;
  nullUsageRequests: number;
  totalTokens: { input: number; cached: number; output: number };
  perTurnTokens: { input: number; cached: number; output: number };
}

export interface ObservedBaselineSummary {
  method: "observed per turn x simulated count";
  note: string | null;
  heartbeat: ObservedPhaseSummary | null;
  wake: ObservedPhaseSummary | null;
  results: ScenarioModeResult[];
}

export interface WatchBaselineReport {
  spendKind: SpendKind;
  timezone: "America/Toronto";
  windowStart: string;
  windowEnd: string;
  heartbeatMinutes: number;
  turnUsageAssumption: typeof SIMULATED_TURN_USAGE;
  pricing: PricingConfig | null;
  fixtures: Partial<Record<ScenarioName, ScenarioFixture>>;
  sections: { spendKind: SpendKind; results: ScenarioModeResult[] }[];
  results: ScenarioModeResult[];
  observed?: ObservedBaselineSummary;
}

export interface WatchBaselineOptions {
  scenarios?: ScenarioName[];
  modes?: ReplayMode[];
  heartbeatMinutes?: number;
  pricing?: PricingConfig | null;
  observed?: ObservedBaselineInput | null;
  db?: Db;
}

export interface ParsedCliArgs {
  scenarios: ScenarioName[];
  modes: ReplayMode[];
  heartbeatMinutes: number;
  pricingPath?: string;
  outPath?: string;
  observedHeartbeatPath?: string;
  heartbeatTurns?: number;
  observedWakePath?: string;
  wakeTurns?: number;
  observedNote?: string;
}

const TZ = "America/Toronto" as const;
const OWNER_ALIAS = "sam@owner.example";
const SYNTHETIC_MCP_TOKEN = "synthetic-mcp-token";
const SYNTHETIC_HOOK_KEY = "synthetic-watch-hook-key";
const PAGE_SIZE = 2;

function torontoSlot(dayOffset: number, hour: number, minute = 0): { iso: string; local: string } {
  const zdt = Temporal.ZonedDateTime.from({
    timeZone: TZ,
    year: 2027,
    month: 1,
    day: 11 + dayOffset,
    hour,
    minute,
    second: 0,
  });
  const names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  return {
    iso: new Date(zdt.epochMilliseconds).toISOString(),
    local: `${names[dayOffset] ?? "Day"} 2027-01-${String(11 + dayOffset).padStart(2, "0")} ${hh}:${mm}`,
  };
}

export function buildScenarioFixture(scenario: ScenarioName): ScenarioFixture {
  const start = torontoSlot(0, 9, 0);
  const end = torontoSlot(4, 17, 0);
  const fri0900 = torontoSlot(4, 9, 0);

  if (scenario === "quiet") {
    const tueSent = torontoSlot(1, 11, 20);
    const wedOoo = torontoSlot(2, 14, 5);
    const thuUnrelated = torontoSlot(3, 15, 40);
    const base = {
      scenario,
      timezone: TZ,
      windowStart: start.iso,
      windowEnd: end.iso,
      ownerAlias: OWNER_ALIAS,
      tasks: [
        { key: "t42", title: "Follow up with Alex on Q1 proposal", waitingOn: "Alex", reminderAt: fri0900.iso },
      ],
      watches: [
        {
          key: "w42",
          taskKey: "t42",
          title: "Alex's proposal",
          subject: "42",
          condition: "Follow up Friday at 9 AM if no reply",
          deadline: fri0900.iso,
          intervalMinutes: 15,
          aliases: [OWNER_ALIAS],
        },
      ],
      initialMessages: [
        { id: "m42-0", threadId: "42", author: `Sam <${OWNER_ALIAS}>`, text: "Hi Alex, attached is the Q1 proposal." },
      ],
      timeline: [
        {
          id: "q-own-sent",
          at: tueSent.iso,
          localAt: tueSent.local,
          kind: "message" as const,
          threadId: "42",
          description: "Owner's own sent copy lands on thread 42",
          expectWake: false,
          noise: true,
          messages: [
            { id: "m42-sent", threadId: "42", author: `Sam <${OWNER_ALIAS}>`, labels: ["SENT"], text: "Adding the timeline appendix." },
          ],
        },
        {
          id: "q-auto-ooo",
          at: wedOoo.iso,
          localAt: wedOoo.local,
          kind: "message" as const,
          threadId: "42",
          description: "Out-of-office auto-reply lands on thread 42",
          expectWake: false,
          noise: true,
          messages: [
            {
              id: "m42-ooo",
              threadId: "42",
              author: "Alex <alex@client.example>",
              autoReply: true,
              subject: "Automatic reply: Q1 Proposal",
              text: "I am travelling with limited email access.",
            },
          ],
        },
        {
          id: "q-unrelated-99",
          at: thuUnrelated.iso,
          localAt: thuUnrelated.local,
          kind: "message" as const,
          threadId: "99",
          description: "Message lands on unrelated thread 99",
          expectWake: false,
          noise: true,
          messages: [
            { id: "m99-1", threadId: "99", author: "Jordan <jordan@other.example>", text: "Coffee next week?" },
          ],
        },
        {
          id: "q-fri-deadline",
          at: fri0900.iso,
          localAt: fri0900.local,
          kind: "deadline" as const,
          threadId: "42",
          description: "Friday 09:00 follow-up deadline with no human reply",
          expectWake: true,
        },
      ],
    };
    const digest = createHash("sha256").update(canonicalJson(base)).digest("hex").slice(0, 16);
    return { ...base, digest };
  }

  const tueSent = torontoSlot(1, 9, 35);
  const tueOoo = torontoSlot(1, 16, 20);
  const wedReply42 = torontoSlot(2, 10, 7);
  const wedUnrelated = torontoSlot(2, 15, 50);
  const thu44 = torontoSlot(3, 11, 10);
  const friLate43 = torontoSlot(4, 10, 5);
  const friApprove43 = torontoSlot(4, 10, 8);

  const base = {
    scenario,
    timezone: TZ,
    windowStart: start.iso,
    windowEnd: end.iso,
    ownerAlias: OWNER_ALIAS,
    tasks: [
      { key: "t42", title: "Follow up with Alex on Q1 proposal", waitingOn: "Alex", reminderAt: fri0900.iso },
      { key: "t43", title: "Follow up with Dana on MSA contract", waitingOn: "Dana", reminderAt: fri0900.iso },
      { key: "t44a", title: "Update launch schedule if shipment slips", waitingOn: "Supplier" },
      { key: "t44b", title: "Notify client lead if shipment slips", waitingOn: "Supplier" },
    ],
    watches: [
      {
        key: "w42",
        taskKey: "t42",
        title: "Alex's proposal",
        subject: "42",
        condition: "Follow up Friday at 9 AM if no reply, or revise pricing on reply",
        deadline: fri0900.iso,
        intervalMinutes: 15,
        aliases: [OWNER_ALIAS],
      },
      {
        key: "w43",
        taskKey: "t43",
        title: "Dana's MSA contract",
        subject: "43",
        condition: "Follow up Friday at 9 AM if no reply",
        deadline: fri0900.iso,
        intervalMinutes: 15,
        aliases: [OWNER_ALIAS],
      },
      {
        key: "w44a",
        taskKey: "t44a",
        title: "Shipment schedule (launch plan)",
        subject: "44",
        condition: "Revise launch timeline if supplier shipment moves",
        intervalMinutes: 15,
        aliases: [OWNER_ALIAS],
      },
      {
        key: "w44b",
        taskKey: "t44b",
        title: "Shipment schedule (client notice)",
        subject: "44",
        condition: "Draft client heads-up if supplier shipment moves",
        intervalMinutes: 15,
        aliases: [OWNER_ALIAS],
      },
    ],
    initialMessages: [
      { id: "m42-0", threadId: "42", author: `Sam <${OWNER_ALIAS}>`, text: "Proposal v1 attached." },
      { id: "m43-0", threadId: "43", author: `Sam <${OWNER_ALIAS}>`, text: "MSA draft attached for review." },
      { id: "m44-0", threadId: "44", author: `Sam <${OWNER_ALIAS}>`, text: "Confirming Tuesday freight delivery." },
    ],
    timeline: [
      {
        id: "b-own-sent",
        at: tueSent.iso,
        localAt: tueSent.local,
        kind: "message" as const,
        threadId: "42",
        description: "Owner's sent note lands on thread 42",
        expectWake: false,
        noise: true,
        messages: [
          { id: "m42-sent", threadId: "42", author: `Sam <${OWNER_ALIAS}>`, labels: ["SENT"], text: "Sharing case study deck." },
        ],
      },
      {
        id: "b-auto-ooo",
        at: tueOoo.iso,
        localAt: tueOoo.local,
        kind: "message" as const,
        threadId: "43",
        description: "Automatic out-of-office reply lands on thread 43",
        expectWake: false,
        noise: true,
        messages: [
          {
            id: "m43-ooo",
            threadId: "43",
            author: "Dana <dana@client.example>",
            autoReply: true,
            subject: "Out of office: MSA contract",
            text: "Back at my desk Thursday.",
          },
        ],
      },
      {
        id: "b-42-reply",
        at: wedReply42.iso,
        localAt: wedReply42.local,
        kind: "message" as const,
        threadId: "42",
        description: "Alex replies on thread 42 asking for annual pricing revision",
        expectWake: true,
        messages: [
          {
            id: "m42-reply",
            threadId: "42",
            author: "Alex <alex@client.example>",
            text: "Can we revise the pricing tier to annual billing with a 10% discount?",
          },
        ],
      },
      {
        id: "b-unrelated-99",
        at: wedUnrelated.iso,
        localAt: wedUnrelated.local,
        kind: "message" as const,
        threadId: "99",
        description: "Unrelated message lands on thread 99",
        expectWake: false,
        noise: true,
        messages: [
          { id: "m99-1", threadId: "99", author: "Jordan <jordan@other.example>", text: "Newsletter digest." },
        ],
      },
      {
        id: "b-44-multipage-503",
        at: thu44.iso,
        localAt: thu44.local,
        kind: "multipage_503" as const,
        threadId: "44",
        description: "Multi-page supplier shipment delay lands on thread 44 with one transient 503",
        expectWake: true,
        messages: [
          { id: "m44-1", threadId: "44", author: "Carrier <ops@supplier.example>", text: "Customs hold on pallet 1." },
          { id: "m44-2", threadId: "44", author: "Carrier <ops@supplier.example>", text: "Revised arrival moved from Tuesday to Wednesday." },
          { id: "m44-3", threadId: "44", author: "Carrier <ops@supplier.example>", text: "Updated bill of lading attached." },
        ],
      },
      {
        id: "b-43-fri-deadline",
        at: fri0900.iso,
        localAt: fri0900.local,
        kind: "deadline" as const,
        threadId: "43",
        description: "Friday 09:00 follow-up deadline fires on thread 43 (thread 42 suppressed)",
        expectWake: true,
      },
      {
        id: "b-43-late-reply",
        at: friLate43.iso,
        localAt: friLate43.local,
        kind: "message" as const,
        threadId: "43",
        description: "Dana replies on thread 43 after follow-up draft but before approval",
        expectWake: true,
        messages: [
          {
            id: "m43-reply",
            threadId: "43",
            author: "Dana <dana@client.example>",
            text: "Signed MSA attached—looking forward to kickoff!",
          },
        ],
      },
      {
        id: "b-43-approve-attempt",
        at: friApprove43.iso,
        localAt: friApprove43.local,
        kind: "approve_attempt" as const,
        threadId: "43",
        targetWatchKey: "w43",
        description: "Human attempts to approve Friday follow-up draft on thread 43",
        expectWake: false,
      },
    ],
  };
  const digest = createHash("sha256").update(canonicalJson(base)).digest("hex").slice(0, 16);
  return { ...base, digest };
}

const RecordedCallSchema = z.object({
  ts: z.string(),
  method: z.string(),
  path: z.string(),
  model: z.string().nullable(),
  status: z.number().int(),
  durationMs: z.number().nonnegative(),
  stream: z.boolean(),
  usage: z
    .object({
      inputTokens: z.number().nonnegative(),
      cachedInputTokens: z.number().nonnegative(),
      outputTokens: z.number().nonnegative(),
    })
    .nullable(),
});

const round2 = (n: number) => Number(n.toFixed(2));

export async function readRecorderJsonl(filePath: string): Promise<RecordedModelCall[]> {
  const text = await readFile(resolve(filePath), "utf8");
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.map((line, idx) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`Invalid JSON in recorder log ${filePath} at line ${idx + 1}`);
    }
    return RecordedCallSchema.parse(parsed);
  });
}

export function summarizeObservedPhase(
  phase: "heartbeat" | "wake",
  input: ObservedPhaseInput,
): ObservedPhaseSummary {
  if (!Number.isInteger(input.turns) || input.turns <= 0) {
    throw new Error(`${phase} turns must be a positive integer`);
  }
  const totalTokens = { input: 0, cached: 0, output: 0 };
  let nullUsageRequests = 0;
  for (const entry of input.entries) {
    if (!entry.usage) {
      nullUsageRequests++;
      continue;
    }
    totalTokens.input += entry.usage.inputTokens;
    totalTokens.cached += entry.usage.cachedInputTokens;
    totalTokens.output += entry.usage.outputTokens;
  }
  return {
    phase,
    turns: input.turns,
    modelRequests: input.entries.length,
    nullUsageRequests,
    totalTokens,
    perTurnTokens: {
      input: round2(totalTokens.input / input.turns),
      cached: round2(totalTokens.cached / input.turns),
      output: round2(totalTokens.output / input.turns),
    },
  };
}

export function computeCost(
  tokens: { input: number; cached: number; output: number },
  pricing?: PricingConfig | null,
): { costUsd: number | "unknown"; costDisplay: string } {
  if (!pricing) return { costUsd: "unknown", costDisplay: "unknown" };
  const cachedRate = pricing.cachedInputPerMTok ?? pricing.inputPerMTok;
  const usd =
    (tokens.input * pricing.inputPerMTok +
      tokens.cached * cachedRate +
      tokens.output * pricing.outputPerMTok) /
    1_000_000;
  const rounded = Number(usd.toFixed(6));
  return { costUsd: rounded, costDisplay: `$${rounded.toFixed(6)}` };
}

function replayHeartbeat(
  fixture: ScenarioFixture,
  heartbeatMinutes: number,
  pricing?: PricingConfig | null,
): ScenarioModeResult {
  const windowMinutes = (Date.parse(fixture.windowEnd) - Date.parse(fixture.windowStart)) / 60_000;
  const ticks = Math.floor(windowMinutes / heartbeatMinutes);
  const tokens = {
    input: ticks * SIMULATED_TURN_USAGE.inputTokens,
    cached: ticks * SIMULATED_TURN_USAGE.cachedInputTokens,
    output: ticks * SIMULATED_TURN_USAGE.outputTokens,
  };
  const { costUsd, costDisplay } = computeCost(tokens, pricing);
  return {
    spendKind: "simulated",
    scenario: fixture.scenario,
    mode: "heartbeat",
    fixtureDigest: fixture.digest,
    modelRuns: ticks,
    watchTurnCredits: "measured live only",
    tokens,
    requests: "measured live only",
    costUsd,
    costDisplay,
    latencyMinutes: "measured live only",
    missedFollowUps: "measured live only",
    duplicateOutputs: "measured live only",
    outboundSends: "measured live only",
    verdict: "measured live only",
    checks: [],
  };
}

interface StoredMessage extends FixtureMessage {
  seq: number;
  atMs: number;
}

async function replayWatchMode(
  db: Db,
  fixture: ScenarioFixture,
  mode: "interval" | "webhook",
  pricing?: PricingConfig | null,
): Promise<ScenarioModeResult> {
  const ws = newId("ws");
  await db.query("insert into workspaces(id, name, timezone) values ($1, 'Baseline', $2)", [ws, fixture.timezone]);

  const human: OpScope = { workspaceId: ws, actor: "human:owner", role: "owner" };
  const agent: OpScope = { workspaceId: ws, actor: "agent:rtc_sim/talon", role: "agent" };

  const startMs = Date.parse(fixture.windowStart);
  const endMs = Date.parse(fixture.windowEnd);
  let now = startMs;

  let nextSeq = 0;
  const store: StoredMessage[] = fixture.initialMessages.map((m) => ({
    ...m,
    seq: ++nextSeq,
    atMs: startMs - 5 * 60_000,
  }));
  const transient503ByThread = new Map<string, number>();

  const onReadThread: DemoReadThreadHandler = (args) => {
    const thread = String(args.thread ?? "");
    const faultsLeft = transient503ByThread.get(thread) ?? 0;
    if (faultsLeft > 0) {
      transient503ByThread.set(thread, faultsLeft - 1);
      return { status: 503 };
    }
    const afterSeq = args.after?.startsWith("seq:") ? Number(args.after.slice(4)) || 0 : 0;
    const offset = args.page?.startsWith("offset:") ? Number(args.page.slice(7)) || 0 : 0;
    const matching = store.filter((m) => m.threadId === thread && m.atMs <= now && m.seq > afterSeq);
    const slice = matching.slice(offset, offset + PAGE_SIZE);
    const hasMore = offset + PAGE_SIZE < matching.length;
    const maxSeq = matching.length ? matching[matching.length - 1]!.seq : afterSeq;
    return {
      structuredContent: {
        messages: slice.map(({ seq: _seq, atMs: _atMs, ...msg }) => msg),
        ...(hasMore ? { nextPageToken: `offset:${offset + PAGE_SIZE}` } : {}),
        cursor: `seq:${maxSeq}`,
      },
    };
  };

  const mcpServer = await startDemoMcpApp(0, SYNTHETIC_MCP_TOKEN, onReadThread);
  const wakerRef: { current: Waker | null } = { current: null };

  try {
    const port = (mcpServer.address() as { port: number }).port;
    const secrets = new SecretBox(randomBytes(32).toString("base64"));
    const mcpApps = new McpApps(db, secrets);
    const mcpSource = await mcpApps.add(ws, human.actor, {
      label: "Synthetic Thread Server",
      url: `http://127.0.0.1:${port}/mcp`,
      token: SYNTHETIC_MCP_TOKEN,
    });

    const inbox = new InboxService(db);
    let outboundSends = 0;
    inbox.setDispatcher(async () => {
      outboundSends++;
    });
    const platform = createPlatform(db, inbox, undefined, undefined, mcpApps);
    const runOp = <N extends keyof OpMap>(scope: OpScope, name: N, input: OpMap[N]["input"]) =>
      platform.runner.run<OpMap[N]["output"]>(scope, name, input);

    const runWakeTimes = new Map<string, number>();
    let activeTurnPromise: Promise<void> | null = null;

    const rt = {
      get: () => ({
        health: { state: "up" as const },
        adapter: {
          wake: async (_prompt: string) => {
            const session = "sim-watch-session";
            const wakeAt = now;
            activeTurnPromise = (async () => {
              // Yield once so Waker.fire sets run.session before turn events arrive.
              await new Promise((r) => setImmediate(r));
              const waker = wakerRef.current!;
              waker.onTurn(ws, session, "started");
              const openRun = (
                await db.query<{ id: string }>(
                  "select id from agent_runs where workspace_id = $1 and ended_at is null order by started_at desc limit 1",
                  [ws],
                )
              ).rows[0];
              if (openRun) runWakeTimes.set(openRun.id, wakeAt);

              const pending: WorkspacePendingResult = await runOp(agent, "workspace_pending", {});
              for (const item of pending.items) {
                const isFollowup = item.reason === "Follow-up due";
                const dedupeKey = isFollowup ? `followup:${item.watch_id}` : `reply:${item.watch_id}`;
                const cardTitle = isFollowup ? `Follow up on ${item.title}` : `Respond to update on ${item.title}`;
                const draft = await runOp(agent, "inbox_publish", {
                  kind: "draft",
                  dedupe_key: dedupeKey,
                  title: cardTitle,
                  summary: item.reason,
                  watch_work_id: item.work_id,
                  watch_revision: item.revision,
                  on_approve: { session: "new", instruction: `Send ${cardTitle}` },
                });
                if (item.task_id) {
                  const curTask = (
                    await db.query<{ version: number }>("select version from tasks where workspace_id = $1 and id = $2", [
                      ws,
                      item.task_id,
                    ])
                  ).rows[0];
                  if (curTask) {
                    await runOp(agent, "tasks_update", {
                      task_id: item.task_id,
                      expected_version: curTask.version,
                      notes: `${item.reason} handled at ${new Date(wakeAt).toISOString()}`,
                    });
                  }
                }
                await runOp(agent, "workspace_finish", {
                  work_id: item.work_id,
                  expected_revision: item.revision,
                  outcome: isFollowup ? "waiting" : "done",
                  reason: isFollowup ? "Prepared no-reply follow-up draft" : "Prepared response draft",
                  result_refs: [`inbox:card:${draft.card_id}`],
                });
              }
              waker.onTurn(ws, session, "ended", "ok", { ...SIMULATED_TURN_USAGE });
            })();
            return { session };
          },
        },
      }),
    } as unknown as RuntimeRegistry;

    const waker = new Waker(db, rt, 40);
    wakerRef.current = waker;

    const requestCounts: RequestBreakdown = {
      total: 0,
      discovery: 0,
      pagination: 0,
      read: 0,
      retry: 0,
      final_check: 0,
    };

    const checks = new WatchChecks(
      db,
      inbox,
      watchReader(mcpApps, { read: async () => ({ data: {} }) }),
      (w) => waker.checks(w),
      () => now,
      platform.runner,
      (ev) => {
        requestCounts.total++;
        requestCounts[ev.kind]++;
      },
    );
    inbox.refreshWatch = checks.refresh.bind(checks);

    // Wire real watch-hooks HTTP app for webhook mode.
    let flushRequested = false;
    const hookApp = new Hono<Env>();
    const hookGroup = new Hono<Env>();
    hookGroup.use("*", async (c, next) => {
      c.set("scope", human);
      await next();
    });
    registerWatchHooks(hookApp, hookGroup, {
      db,
      publicUrl: "http://127.0.0.1:4400",
      watchHooks: {
        key: SYNTHETIC_HOOK_KEY,
        event: checks.event.bind(checks),
        flush: async () => {
          flushRequested = true;
        },
      },
    } as unknown as Deps);
    hookApp.route("/w", hookGroup);

    const drainWaker = async () => {
      for (let guard = 0; guard < 200; guard++) {
        if (activeTurnPromise) {
          await activeTurnPromise;
          activeTurnPromise = null;
        }
        const open = (
          await db.query<{ pending_work: number; open_runs: number }>(
            `select
               (select count(*)::int from watch_work where workspace_id = $1 and status in ('pending', 'running')) as pending_work,
               (select count(*)::int from agent_runs where workspace_id = $1 and ended_at is null) as open_runs`,
            [ws],
          )
        ).rows[0]!;
        if (open.pending_work === 0 && open.open_runs === 0 && !activeTurnPromise) break;
        await new Promise((r) => setTimeout(r, 3));
      }
    };

    // Create fixture tasks & watches at windowStart.
    const tasksByKey = new Map<string, Task>();
    for (const t of fixture.tasks) {
      const { task } = await runOp(human, "tasks_create", {
        title: t.title,
        waiting_on: t.waitingOn,
        ...(t.reminderAt ? { reminder_at: t.reminderAt } : {}),
      });
      tasksByKey.set(t.key, task);
    }

    const watchesByKey = new Map<string, WatchItem>();
    const hooksByWatchId = new Map<string, { url: string; token: string; subject: string }>();
    for (const w of fixture.watches) {
      const task = tasksByKey.get(w.taskKey);
      const { watch } = await runOp(human, "watch_upsert", {
        task_id: task?.id ?? null,
        title: w.title,
        source: "mcp",
        config: {
          serverId: mcpSource.id,
          tool: "read_thread",
          subject: w.subject,
          condition: w.condition,
          aliases: w.aliases,
          delivery: mode === "webhook" ? "webhook" : "auto",
          mode: "continuous",
          intervalMinutes: w.intervalMinutes,
          ...(w.deadline ? { deadline: w.deadline } : {}),
        },
      });
      watchesByKey.set(w.key, watch);
      if (mode === "webhook") {
        const res = await hookApp.request(`/w/watches/${watch.id}/hook`);
        const hook = (await res.json()) as { url: string; token: string; subject: string };
        hooksByWatchId.set(watch.id, hook);
      }
    }

    // Initial baseline sweep at Mon 09:00.
    let lastSweptAt = now;
    await checks.sweep(ws);
    await drainWaker();

    // Step through the synthetic week in chronological discrete-event order.
    const pendingEvents = [...fixture.timeline].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    let eventIdx = 0;

    while (now <= endMs) {
      // Apply all fixture events scheduled at the current timestamp.
      while (eventIdx < pendingEvents.length && Date.parse(pendingEvents[eventIdx]!.at) <= now) {
        const ev = pendingEvents[eventIdx++]!;
        now = Date.parse(ev.at);

        if (ev.messages?.length) {
          for (const m of ev.messages) {
            store.push({ ...m, seq: ++nextSeq, atMs: now });
          }
        }
        if (ev.kind === "multipage_503") {
          transient503ByThread.set(ev.threadId, 1);
        }

        if (mode === "webhook" && (ev.kind === "message" || ev.kind === "multipage_503")) {
          // Deliver webhook callbacks to matching watches (or first hook for unrelated-subject rejection proof).
          const matchingWatches = [...watchesByKey.values()].filter(
            (w) => (w.config as { subject?: string }).subject === ev.threadId,
          );
          const targets = matchingWatches.length ? matchingWatches : [[...watchesByKey.values()][0]!];
          await Promise.all(
            targets.map((target) => {
              const hook = hooksByWatchId.get(target.id)!;
              return hookApp.request(hook.url, {
                method: "POST",
                headers: { authorization: `Bearer ${hook.token}`, "content-type": "application/json" },
                body: JSON.stringify({ id: ev.id, subject: ev.threadId, event: "message.created" }),
              });
            }),
          );
          // Replay duplicate once on actionable message webhooks to verify idempotency in baseline too.
          if (matchingWatches.length && !ev.noise) {
            const firstTarget = matchingWatches[0]!;
            const hook = hooksByWatchId.get(firstTarget.id)!;
            await hookApp.request(hook.url, {
              method: "POST",
              headers: { authorization: `Bearer ${hook.token}`, "content-type": "application/json" },
              body: JSON.stringify({ id: ev.id, subject: ev.threadId, event: "message.created" }),
            });
          }
          if (flushRequested) {
            flushRequested = false;
            lastSweptAt = now;
            await checks.sweep(ws);
            await drainWaker();
          }
        } else if (ev.kind === "approve_attempt" && ev.targetWatchKey) {
          const targetWatch = watchesByKey.get(ev.targetWatchKey)!;
          const draftRow = (
            await db.query<{ id: string; version: number }>(
              "select id, version from cards where workspace_id = $1 and dedupe_key = $2 order by updated_at desc limit 1",
              [ws, `followup:${targetWatch.id}`],
            )
          ).rows[0];
          if (draftRow) {
            await runOp(human, "inbox_act", {
              card_id: draftRow.id,
              action: "approve",
              expected_version: draftRow.version,
              idempotency_key: `approve-${ev.id}-12345`,
            }).catch(() => {
              /* Expected refusal when stale draft is retired before dispatch */
            });
            await drainWaker();
          }
        } else if (ev.kind === "deadline") {
          lastSweptAt = now;
          await checks.sweep(ws);
          await drainWaker();
        }
      }

      // Find next due check across active watches and next fixture event.
      const nextWatchRow = (
        await db.query<{ next_at: string | null }>(
          "select min(next_check_at) as next_at from watches where workspace_id = $1 and state = 'active' and next_check_at is not null",
          [ws],
        )
      ).rows[0];
      const rawWatchDueMs = nextWatchRow?.next_at ? Date.parse(nextWatchRow.next_at) : Infinity;
      const minNextSweepMs = lastSweptAt === now ? now + 60_000 : now;
      // Snap scheduled sweeps to the server's 1-minute sweep cadence (main.ts setInterval 60_000).
      const snappedSweepMs = Number.isFinite(rawWatchDueMs)
        ? Math.max(minNextSweepMs, startMs + Math.ceil((rawWatchDueMs - startMs) / 60_000) * 60_000)
        : Infinity;
      const nextEventMs = eventIdx < pendingEvents.length ? Date.parse(pendingEvents[eventIdx]!.at) : Infinity;
      const nextTick = Math.min(snappedSweepMs, nextEventMs);

      if (!Number.isFinite(nextTick) || nextTick > endMs) break;

      if (nextEventMs <= snappedSweepMs) {
        now = nextEventMs;
        continue;
      }

      now = snappedSweepMs;
      lastSweptAt = now;
      await checks.sweep(ws);
      await drainWaker();
    }

    // Collect authoritative results from Postgres.
    const runs = (
      await db.query<{ id: string; refs: string[]; status: string | null; usage: Record<string, number> | null }>(
        "select id, refs, status, usage from agent_runs where workspace_id = $1 order by started_at",
        [ws],
      )
    ).rows;

    const tokens = { input: 0, cached: 0, output: 0 };
    for (const r of runs) {
      const u = r.usage ?? {};
      tokens.input += Number(u.inputTokens ?? u.input_tokens ?? 0);
      tokens.cached += Number(u.cachedInputTokens ?? u.cached_input_tokens ?? 0);
      tokens.output += Number(u.outputTokens ?? u.output_tokens ?? 0);
    }

    const watchAgg = (
      await db.query<{ turns_sum: number; requests_sum: number }>(
        "select coalesce(sum(turns), 0)::int as turns_sum, coalesce(sum(requests), 0)::int as requests_sum from watches where workspace_id = $1",
        [ws],
      )
    ).rows[0]!;

    const workRows = (
      await db.query<{ id: string; watch_id: string; reason: string; status: string; run_id: string | null }>(
        "select id, watch_id, reason, status, run_id from watch_work where workspace_id = $1 order by created_at",
        [ws],
      )
    ).rows;

    const cards = (await inbox.list(ws, { view: "all", states: ["open", "snoozed", "executing", "resolved", "archived"], limit: 100 })).cards;

    // Compute event-to-wake latency in simulated minutes for actionable fixture events.
    const watchById = new Map([...watchesByKey.values()].map((w) => [w.id, w]));
    const matchedRunWork = new Set<string>();
    const samples: { eventId: string; minutes: number }[] = [];
    for (const ev of fixture.timeline.filter((e) => e.expectWake)) {
      const evMs = Date.parse(ev.at);
      const matchingWork = workRows.find((wr) => {
        if (matchedRunWork.has(wr.id) || !wr.run_id) return false;
        const watch = watchById.get(wr.watch_id);
        const subject = (watch?.config as { subject?: string } | undefined)?.subject;
        if (subject !== ev.threadId) return false;
        if (ev.kind === "deadline" && wr.reason !== "Follow-up due") return false;
        if (ev.kind !== "deadline" && wr.reason === "Follow-up due") return false;
        const wakeMs = runWakeTimes.get(wr.run_id);
        return wakeMs !== undefined && wakeMs >= evMs;
      });
      if (matchingWork && matchingWork.run_id) {
        // Mark all work rows sharing this thread & event (e.g. w44a + w44b) as matched to this event.
        for (const wr of workRows) {
          if (wr.run_id === matchingWork.run_id) matchedRunWork.add(wr.id);
        }
        const wakeMs = runWakeTimes.get(matchingWork.run_id)!;
        samples.push({ eventId: ev.id, minutes: Number(((wakeMs - evMs) / 60_000).toFixed(2)) });
      }
    }
    const maxLatency = samples.length ? Math.max(...samples.map((s) => s.minutes)) : 0;
    const meanLatency = samples.length
      ? Number((samples.reduce((acc, s) => acc + s.minutes, 0) / samples.length).toFixed(2))
      : 0;

    // Evaluate scenario-specific invariants, missed follow-ups, and duplicate outputs.
    const evalChecks = evaluateScenario(
      fixture,
      watchesByKey,
      runs,
      runWakeTimes,
      workRows,
      cards,
      requestCounts,
      watchAgg,
      outboundSends,
    );

    const { costUsd, costDisplay } = computeCost(tokens, pricing);
    const verdict = evalChecks.checks.every((c) => c.passed) ? "pass" : "fail";

    return {
      spendKind: "simulated",
      scenario: fixture.scenario,
      mode,
      fixtureDigest: fixture.digest,
      modelRuns: runs.length,
      watchTurnCredits: watchAgg.turns_sum,
      tokens,
      requests: requestCounts,
      costUsd,
      costDisplay,
      latencyMinutes: { mean: meanLatency, max: maxLatency, samples },
      missedFollowUps: evalChecks.missedFollowUps,
      duplicateOutputs: evalChecks.duplicateOutputs,
      outboundSends,
      verdict,
      checks: evalChecks.checks,
    };
  } finally {
    wakerRef.current?.stop();
    await new Promise<void>((res) => mcpServer.close(() => res()));
  }
}

function evaluateScenario(
  fixture: ScenarioFixture,
  watchesByKey: Map<string, WatchItem>,
  runs: { id: string; refs: string[]; status: string | null; usage: Record<string, number> | null }[],
  runWakeTimes: Map<string, number>,
  workRows: { id: string; watch_id: string; reason: string; status: string; run_id: string | null }[],
  cards: Card[],
  requestCounts: RequestBreakdown,
  watchAgg: { turns_sum: number; requests_sum: number },
  outboundSends: number,
): {
  missedFollowUps: number;
  duplicateOutputs: number;
  checks: { name: string; passed: boolean; detail: string }[];
} {
  const checks: { name: string; passed: boolean; detail: string }[] = [];
  const fri0900Ms = Date.parse(torontoSlot(4, 9, 0).iso);

  if (fixture.scenario === "quiet") {
    const w42 = watchesByKey.get("w42")!;
    const followupCards = cards.filter((c) => c.dedupeKey === `followup:${w42.id}` && c.state === "open");
    const earlyRuns = runs.filter((r) => (runWakeTimes.get(r.id) ?? 0) < fri0900Ms);
    const missedFollowUps = followupCards.length === 1 ? 0 : 1;
    const duplicateOutputs = Math.max(0, cards.length - 1) + Math.max(0, workRows.length - 1);

    checks.push(
      {
        name: "one_friday_followup_run",
        passed: runs.length === 1 && earlyRuns.length === 0 && followupCards.length === 1,
        detail: `runs=${runs.length}, earlyRuns=${earlyRuns.length}, openFollowupCards=${followupCards.length}`,
      },
      {
        name: "zero_noise_turns",
        passed: earlyRuns.length === 0,
        detail: `earlyRuns=${earlyRuns.length}`,
      },
      {
        name: "zero_duplicates_and_sends",
        passed: duplicateOutputs === 0 && outboundSends === 0,
        detail: `duplicateOutputs=${duplicateOutputs}, outboundSends=${outboundSends}`,
      },
      {
        name: "requests_match_watches_table",
        passed: requestCounts.total === watchAgg.requests_sum,
        detail: `onRequest=${requestCounts.total}, db=${watchAgg.requests_sum}`,
      },
    );
    return { missedFollowUps, duplicateOutputs, checks };
  }

  // Busy week evaluation
  const w42 = watchesByKey.get("w42")!;
  const w43 = watchesByKey.get("w43")!;
  const w44a = watchesByKey.get("w44a")!;
  const w44b = watchesByKey.get("w44b")!;

  const w42Work = workRows.filter((w) => w.watch_id === w42.id);
  const w42Followups = w42Work.filter((w) => w.reason === "Follow-up due");
  const w42ReplyCards = cards.filter((c) => c.dedupeKey === `reply:${w42.id}` && c.state === "open");

  const staleFollowup43 = cards.find((c) => c.dedupeKey === `followup:${w43.id}`);
  const reply43Cards = cards.filter((c) => c.dedupeKey === `reply:${w43.id}` && c.state === "open");
  const staleRetired =
    staleFollowup43?.state === "resolved" &&
    staleFollowup43.resolution === "dismissed" &&
    outboundSends === 0;

  const w44aWork = workRows.filter((w) => w.watch_id === w44a.id);
  const w44bWork = workRows.filter((w) => w.watch_id === w44b.id);
  const sharedRunId = w44aWork[0]?.run_id;
  const sharedRunCountedOnce =
    w44aWork.length === 1 &&
    w44bWork.length === 1 &&
    !!sharedRunId &&
    sharedRunId === w44bWork[0]?.run_id &&
    runs.filter((r) => r.id === sharedRunId).length === 1;

  const w44CardsOpen =
    cards.filter((c) => c.dedupeKey === `reply:${w44a.id}` && c.state === "open").length === 1 &&
    cards.filter((c) => c.dedupeKey === `reply:${w44b.id}` && c.state === "open").length === 1;

  let missedFollowUps = 0;
  if (w42ReplyCards.length !== 1) missedFollowUps++;
  if (reply43Cards.length !== 1) missedFollowUps++;
  if (!w44CardsOpen) missedFollowUps++;

  const duplicateOutputs =
    w42Followups.length +
    Math.max(0, w42Work.length - 1) +
    Math.max(0, w44aWork.length - 1) +
    Math.max(0, w44bWork.length - 1) +
    Math.max(0, workRows.filter((w) => w.watch_id === w43.id).length - 2);

  checks.push(
    {
      name: "thread_42_reply_woke_once_and_suppressed_friday_followup",
      passed: w42Work.length === 1 && w42Followups.length === 0 && w42ReplyCards.length === 1,
      detail: `w42Work=${w42Work.length}, w42Followups=${w42Followups.length}, openReplyCards=${w42ReplyCards.length}`,
    },
    {
      name: "thread_43_stale_draft_retired_with_zero_sends",
      passed: staleRetired && reply43Cards.length === 1,
      detail: `staleState=${staleFollowup43?.state ?? "none"}, resolution=${staleFollowup43?.resolution ?? "none"}, outboundSends=${outboundSends}`,
    },
    {
      name: "thread_44_pagination_retry_and_shared_run_counted_once",
      passed:
        requestCounts.pagination >= 1 &&
        requestCounts.retry >= 1 &&
        sharedRunCountedOnce &&
        runs.length === 4 &&
        watchAgg.turns_sum === 5,
      detail: `pagination=${requestCounts.pagination}, retry=${requestCounts.retry}, sharedRun=${sharedRunCountedOnce}, modelRuns=${runs.length}, watchTurns=${watchAgg.turns_sum}`,
    },
    {
      name: "unrelated_noise_zero_turns",
      passed: runs.length === 4 && duplicateOutputs === 0,
      detail: `modelRuns=${runs.length}, duplicateOutputs=${duplicateOutputs}`,
    },
    {
      name: "requests_match_watches_table",
      passed: requestCounts.total === watchAgg.requests_sum,
      detail: `onRequest=${requestCounts.total}, db=${watchAgg.requests_sum}`,
    },
  );

  return { missedFollowUps, duplicateOutputs, checks };
}

export async function runWatchBaseline(options: WatchBaselineOptions = {}): Promise<WatchBaselineReport> {
  const scenarios: ScenarioName[] = options.scenarios?.length ? options.scenarios : ["quiet", "busy"];
  const modes: ReplayMode[] = options.modes?.length ? options.modes : ["heartbeat", "interval", "webhook"];
  const heartbeatMinutes = options.heartbeatMinutes ?? 60;
  if (!Number.isFinite(heartbeatMinutes) || heartbeatMinutes <= 0) {
    throw new Error("--heartbeat-minutes must be a positive number");
  }
  const pricing = options.pricing ? PricingSchema.parse(options.pricing) : null;

  const fixtures: Partial<Record<ScenarioName, ScenarioFixture>> = {};
  for (const s of scenarios) fixtures[s] = buildScenarioFixture(s);

  const needsDb = modes.some((m) => m === "interval" || m === "webhook");
  let ownPool: Db | null = null;
  let stopPg: (() => Promise<void>) | null = null;
  let tempDir: string | null = null;

  try {
    let db = options.db;
    if (!db && needsDb) {
      setLogLevel("error");
      // Always a throwaway database: the replay writes synthetic workspaces it never cleans up.
      tempDir = await mkdtemp(resolve(tmpdir(), "dayline-watch-baseline-"));
      const pg = await startEmbedded(tempDir, { persistent: false });
      stopPg = pg.stop;
      ownPool = createPool(pg.url);
      await migrate(ownPool);
      db = ownPool;
    }

    const results: ScenarioModeResult[] = [];
    for (const scenario of scenarios) {
      const fixture = fixtures[scenario]!;
      for (const mode of modes) {
        if (mode === "heartbeat") {
          results.push(replayHeartbeat(fixture, heartbeatMinutes, pricing));
        } else {
          results.push(await replayWatchMode(db!, fixture, mode, pricing));
        }
      }
    }

    const sampleFixture = fixtures[scenarios[0]!] ?? buildScenarioFixture("quiet");
    const hasObserved = Boolean(options.observed && (options.observed.heartbeat || options.observed.wake));
    let observedSummary: ObservedBaselineSummary | undefined;
    const sections: { spendKind: SpendKind; results: ScenarioModeResult[] }[] = [{ spendKind: "simulated", results }];

    if (hasObserved && options.observed) {
      const hbPhase = options.observed.heartbeat
        ? summarizeObservedPhase("heartbeat", options.observed.heartbeat)
        : null;
      const wakePhase = options.observed.wake
        ? summarizeObservedPhase("wake", options.observed.wake)
        : null;

      if (modes.includes("heartbeat") && !hbPhase) {
        throw new Error("--observed-heartbeat and --heartbeat-turns are required when mode includes heartbeat");
      }
      if ((modes.includes("interval") || modes.includes("webhook")) && !wakePhase) {
        throw new Error("--observed-wake and --wake-turns are required when mode includes interval or webhook");
      }

      const observedResults: ScenarioModeResult[] = results.map((sim) => {
        const phase = sim.mode === "heartbeat" ? hbPhase! : wakePhase!;
        const tokens = {
          input: round2((phase.totalTokens.input / phase.turns) * sim.modelRuns),
          cached: round2((phase.totalTokens.cached / phase.turns) * sim.modelRuns),
          output: round2((phase.totalTokens.output / phase.turns) * sim.modelRuns),
        };
        const { costUsd, costDisplay } = computeCost(tokens, pricing);
        return {
          ...sim,
          spendKind: "observed",
          tokens,
          costUsd,
          costDisplay,
        };
      });

      observedSummary = {
        method: "observed per turn x simulated count",
        note: options.observed.note?.trim() || null,
        heartbeat: hbPhase,
        wake: wakePhase,
        results: observedResults,
      };
      sections.push({ spendKind: "observed", results: observedResults });
    }

    return {
      spendKind: "simulated",
      timezone: TZ,
      windowStart: sampleFixture.windowStart,
      windowEnd: sampleFixture.windowEnd,
      heartbeatMinutes,
      turnUsageAssumption: SIMULATED_TURN_USAGE,
      pricing,
      fixtures,
      sections,
      results,
      ...(observedSummary ? { observed: observedSummary } : {}),
    };
  } finally {
    if (ownPool) await ownPool.end().catch(() => {});
    if (stopPg) await stopPg().catch(() => {});
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function formatRequestsCell(req: RequestBreakdown | MeasuredLiveOnly): string {
  if (req === "measured live only") return req;
  return `${req.total} (disc:${req.discovery} read:${req.read} page:${req.pagination} retry:${req.retry} final:${req.final_check})`;
}

function formatLatencyCell(lat: ScenarioModeResult["latencyMinutes"]): string {
  if (lat === "measured live only") return lat;
  return `mean ${lat.mean}m / max ${lat.max}m`;
}

export function formatWatchBaselineMarkdown(report: WatchBaselineReport): string {
  const lines: string[] = [];
  lines.push("# Dayline Proactive Watch Cost Baseline");
  lines.push("");
  lines.push(`- **spendKind:** \`${report.spendKind}\``);
  lines.push(`- **Window:** \`${report.windowStart}\` to \`${report.windowEnd}\` (\`${report.timezone}\`, Mon 09:00 to Fri 17:00)`);
  lines.push(
    `- **Simulated per-turn token usage:** ${report.turnUsageAssumption.inputTokens} uncached input / ${report.turnUsageAssumption.cachedInputTokens} cached input / ${report.turnUsageAssumption.outputTokens} output`,
  );
  lines.push(`- **Heartbeat interval:** every ${report.heartbeatMinutes} min (24/7)`);
  if (report.pricing) {
    const p = report.pricing;
    const cachedPart = p.cachedInputPerMTok !== undefined ? `, $${p.cachedInputPerMTok}/MTok cached` : "";
    lines.push(
      `- **Pricing:** model \`${p.model}\` · source \`${p.source}\` · date \`${p.date}\` ($${p.inputPerMTok}/MTok input${cachedPart}, $${p.outputPerMTok}/MTok output)`,
    );
  } else {
    lines.push(`- **Pricing:** none supplied (all cost cells reported as \`unknown\`)`);
  }
  lines.push("");

  for (const section of report.sections) {
    if (section.results.some((r) => r.spendKind !== section.spendKind)) {
      throw new Error("Cannot mix simulated and observed results in one report table");
    }
    lines.push(`## Results (\`spendKind: "${section.spendKind}"\`)`);
    lines.push("");
    if (section.spendKind === "observed" && report.observed) {
      lines.push(
        `- **Method:** \`${report.observed.method}\` (observed per-turn model usage multiplied by simulated weekly run counts; separate from simulated token assumptions)`,
      );
      if (report.observed.note) {
        lines.push(`- **Note:** ${report.observed.note}`);
      }
      for (const phase of [report.observed.heartbeat, report.observed.wake]) {
        if (!phase) continue;
        lines.push(
          `- **Phase \`${phase.phase}\`:** ${phase.turns} turns, ${phase.modelRequests} model requests (${phase.nullUsageRequests} with null usage), total tokens ${phase.totalTokens.input} / ${phase.totalTokens.cached} / ${phase.totalTokens.output}, per-turn tokens ${phase.perTurnTokens.input} / ${phase.perTurnTokens.cached} / ${phase.perTurnTokens.output}`,
        );
      }
      lines.push("");
    }
    lines.push(
      "| Scenario | Mode | spendKind | Model runs | Tokens (in / cached / out) | Provider requests | Cost | Event-to-wake latency | Missed follow-ups | Duplicate outputs | Outbound sends | Verdict |",
    );
    lines.push("|---|---|---|---:|---|---|---|---:|---:|---:|---:|---|");
    for (const r of section.results) {
      const tok = `${r.tokens.input} / ${r.tokens.cached} / ${r.tokens.output}`;
      lines.push(
        `| ${r.scenario} | ${r.mode} | ${r.spendKind} | ${r.modelRuns} | ${tok} | ${formatRequestsCell(r.requests)} | ${r.costDisplay} | ${formatLatencyCell(r.latencyMinutes)} | ${r.missedFollowUps} | ${r.duplicateOutputs} | ${r.outboundSends} | ${r.verdict} |`,
      );
    }
    lines.push("");
  }

  for (const [name, fixture] of Object.entries(report.fixtures)) {
    if (!fixture) continue;
    lines.push(`## Fixture Timeline: \`${name}\` (digest \`${fixture.digest}\`, \`spendKind: "${report.spendKind}"\`)`);
    lines.push("");
    lines.push("| Local time (America/Toronto) | UTC | Thread | Kind | Event | Expects wake |");
    lines.push("|---|---|---|---|---|---|");
    for (const ev of fixture.timeline) {
      lines.push(
        `| ${ev.localAt} | ${ev.at} | ${ev.threadId} | ${ev.kind} | ${ev.description} | ${ev.expectWake ? "yes" : "no"} |`,
      );
    }
    lines.push("");
  }

  return lines.join("\n") + "\n";
}

export async function writeWatchBaselineOutput(
  report: WatchBaselineReport,
  outPath: string,
): Promise<{ markdownPath: string; jsonPath: string }> {
  const resolved = resolve(outPath);
  const ext = extname(resolved);
  const markdownPath = ext.toLowerCase() === ".md" ? resolved : `${resolved}.md`;
  const jsonPath = markdownPath.replace(/\.md$/i, ".json");
  await mkdir(dirname(markdownPath), { recursive: true });
  await writeFile(markdownPath, formatWatchBaselineMarkdown(report), "utf8");
  await writeFile(jsonPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  return { markdownPath, jsonPath };
}

export function parseWatchBaselineArgs(argv: string[]): ParsedCliArgs {
  let scenarios: ScenarioName[] = ["quiet", "busy"];
  let modes: ReplayMode[] = ["heartbeat", "interval", "webhook"];
  let heartbeatMinutes = 60;
  let pricingPath: string | undefined;
  let outPath: string | undefined;
  let observedHeartbeatPath: string | undefined;
  let heartbeatTurns: number | undefined;
  let observedWakePath: string | undefined;
  let wakeTurns: number | undefined;
  let observedNote: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = () => {
      const val = argv[++i];
      if (!val || val.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      return val;
    };
    const nextList = () => {
      const tokens: string[] = [];
      while (i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) {
        tokens.push(argv[++i]!);
      }
      if (!tokens.length) throw new Error(`Missing value for ${arg}`);
      return tokens
        .flatMap((t) => t.split(/[,\s]+/))
        .map((s) => s.trim())
        .filter(Boolean);
    };
    if (arg === "--scenario") {
      const items = nextList();
      if (!items.length) throw new Error("--scenario requires at least one of quiet,busy");
      for (const s of items) {
        if (s !== "quiet" && s !== "busy") throw new Error(`Unknown scenario '${s}' (expected quiet or busy)`);
      }
      scenarios = items as ScenarioName[];
    } else if (arg === "--mode") {
      const items = nextList();
      if (!items.length) throw new Error("--mode requires at least one of heartbeat,interval,webhook");
      for (const m of items) {
        if (m !== "heartbeat" && m !== "interval" && m !== "webhook") {
          throw new Error(`Unknown mode '${m}' (expected heartbeat, interval, or webhook)`);
        }
      }
      modes = items as ReplayMode[];
    } else if (arg === "--heartbeat-minutes") {
      heartbeatMinutes = Number(next());
      if (!Number.isFinite(heartbeatMinutes) || heartbeatMinutes <= 0) {
        throw new Error("--heartbeat-minutes must be a positive number");
      }
    } else if (arg === "--pricing-json") {
      pricingPath = next();
    } else if (arg === "--out") {
      outPath = next();
    } else if (arg === "--observed-heartbeat") {
      observedHeartbeatPath = next();
    } else if (arg === "--heartbeat-turns") {
      heartbeatTurns = Number(next());
      if (!Number.isInteger(heartbeatTurns) || heartbeatTurns <= 0) {
        throw new Error("--heartbeat-turns must be a positive integer");
      }
    } else if (arg === "--observed-wake") {
      observedWakePath = next();
    } else if (arg === "--wake-turns") {
      wakeTurns = Number(next());
      if (!Number.isInteger(wakeTurns) || wakeTurns <= 0) {
        throw new Error("--wake-turns must be a positive integer");
      }
    } else if (arg === "--observed-note") {
      observedNote = next();
    } else {
      throw new Error(`Unknown flag '${arg}'`);
    }
  }

  if (Boolean(observedHeartbeatPath) !== (heartbeatTurns !== undefined)) {
    throw new Error("--observed-heartbeat and --heartbeat-turns must be provided together");
  }
  if (Boolean(observedWakePath) !== (wakeTurns !== undefined)) {
    throw new Error("--observed-wake and --wake-turns must be provided together");
  }

  return {
    scenarios,
    modes,
    heartbeatMinutes,
    pricingPath,
    outPath,
    ...(observedHeartbeatPath ? { observedHeartbeatPath, heartbeatTurns } : {}),
    ...(observedWakePath ? { observedWakePath, wakeTurns } : {}),
    ...(observedNote !== undefined ? { observedNote } : {}),
  };
}

async function runCli() {
  const parsed = parseWatchBaselineArgs(process.argv.slice(2));
  let pricing: PricingConfig | null = null;
  if (parsed.pricingPath) {
    const raw = JSON.parse(await readFile(resolve(parsed.pricingPath), "utf8")) as unknown;
    pricing = PricingSchema.parse(raw);
  }
  let observed: ObservedBaselineInput | null = null;
  if (parsed.observedHeartbeatPath || parsed.observedWakePath) {
    observed = {
      ...(parsed.observedHeartbeatPath
        ? {
            heartbeat: {
              entries: await readRecorderJsonl(parsed.observedHeartbeatPath),
              turns: parsed.heartbeatTurns!,
            },
          }
        : {}),
      ...(parsed.observedWakePath
        ? {
            wake: {
              entries: await readRecorderJsonl(parsed.observedWakePath),
              turns: parsed.wakeTurns!,
            },
          }
        : {}),
      ...(parsed.observedNote ? { note: parsed.observedNote } : {}),
    };
  }
  const report = await runWatchBaseline({
    scenarios: parsed.scenarios,
    modes: parsed.modes,
    heartbeatMinutes: parsed.heartbeatMinutes,
    pricing,
    observed,
  });
  if (parsed.outPath) {
    await writeWatchBaselineOutput(report, parsed.outPath);
  } else {
    process.stdout.write(formatWatchBaselineMarkdown(report));
  }
}

const isDirectEntry =
  Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1]!)).href === import.meta.url;

if (isDirectEntry) {
  runCli().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
