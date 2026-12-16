import { z } from "zod";

/**
 * Proactive work watches and pending work contracts (docs/09-proactive-work.md, ADR-065).
 */

export const WatchUserSource = z.enum(["local", "mcp", "composio", "digest"]);
export type WatchUserSource = z.infer<typeof WatchUserSource>;

export const WatchState = z.enum(["active", "paused", "stopped"]);
export type WatchState = z.infer<typeof WatchState>;

export const WatchMode = z.enum(["deadline", "continuous"]);
export type WatchMode = z.infer<typeof WatchMode>;

export const WatchWorkStatus = z.enum(["pending", "running", "attention", "done", "waiting", "superseded", "no_action"]);
export type WatchWorkStatus = z.infer<typeof WatchWorkStatus>;

export const WatchFinishOutcome = z.enum(["done", "waiting", "superseded", "no_action"]);
export type WatchFinishOutcome = z.infer<typeof WatchFinishOutcome>;

/** Flat camelCase config persisted in watches.config jsonb. */
export const WatchConfig = z.object({
  serverId: z.string().min(1).max(120).optional(),
  accountId: z.string().min(1).max(120).optional(),
  tool: z.string().min(1).max(120).optional(),
  resourceUri: z.string().min(1).max(500).optional(),
  subject: z.string().min(1).max(200),
  condition: z.string().min(1).max(500),
  delivery: z.enum(["auto", "webhook"]).optional().describe("Use webhook after configuring a provider callback. Auto uses scheduled reads."),
  mode: WatchMode.default("continuous"),
  deadline: z.string().datetime({ offset: true }).optional(),
  intervalMinutes: z.number().int().min(1).max(10_080).default(15),
  aliases: z.array(z.string().min(1).max(200)).max(20).optional(),
  fields: z.array(z.string().min(1).max(120)).max(30).optional(),
  arguments: z.record(z.string(), z.unknown()).optional(),
  timezone: z.string().min(1).max(80).optional(),
});
export type WatchConfig = z.infer<typeof WatchConfig>;

export interface WatchWorkSummary {
  id: string;
  revision: number;
  status: WatchWorkStatus;
  reason: string;
  evidence: unknown;
  runId: string | null;
  result: unknown;
  createdAt: string;
  updatedAt: string;
}

export interface WatchItem {
  id: string;
  watchKey: string;
  taskId: string | null;
  title: string;
  source: string;
  config: WatchConfig | Record<string, unknown>;
  state: WatchState;
  revision: number;
  nextCheckAt: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  checks: number;
  requests: number;
  turns: number;
  createdAt: string;
  updatedAt: string;
  work: WatchWorkSummary | null;
  webhook?: {
    deliveries: number;
    firstReceivedAt: string | null;
    lastReceivedAt: string | null;
  };
  /** An MCP resource watch on a server with subscriptions: "live" waits for change notices, "fallback" polls until reconnected. */
  subscription?: "live" | "fallback";
}

export interface WatchSourceOption {
  source: WatchUserSource;
  label: string;
  available: boolean;
  serverId?: string;
  accountId?: string;
  toolkit?: string;
  tools?: string[];
  supportsResourceUri?: boolean;
  modes: WatchMode[];
  defaultIntervalMinutes: number;
  questions: string[];
  requiredArgs: string[];
  onDemandReason?: string | null;
}

export const WatchSourcesInput = z.object({
  task_id: z.string().min(1).max(120).optional(),
  source: z.string().min(1).max(60).optional(),
});

export const WatchListInput = z.object({
  state: z.enum(["active", "paused", "stopped", "all"]).default("all"),
  source: z.string().min(1).max(60).optional(),
  task_id: z.string().min(1).max(120).optional(),
});

export const WatchUpsertInput = z.object({
  id: z.string().min(1).max(120).optional(),
  watch_key: z.string().min(1).max(200).optional(),
  task_id: z.string().min(1).max(120).nullable().optional(),
  title: z.string().min(1).max(200),
  source: WatchUserSource,
  config: WatchConfig,
  expected_revision: z.number().int().min(1).optional(),
});

export const WatchSetStateInput = z.object({
  id: z.string().min(1).max(120),
  expected_revision: z.number().int().min(1),
  action: z.enum(["pause", "resume", "stop", "retry"]),
});

export const WorkspacePendingInput = z.object({
  limit: z.number().int().min(1).max(50).default(20),
});

export const WorkspaceFinishInput = z.object({
  work_id: z.string().min(1).max(120),
  expected_revision: z.number().int().min(1),
  outcome: WatchFinishOutcome,
  reason: z.string().max(1000).optional(),
  result_refs: z.array(z.string().min(1).max(200)).max(20).optional(),
  next_check_at: z.string().datetime({ offset: true }).optional(),
});

export interface WorkspacePendingItem {
  work_id: string;
  watch_id: string;
  revision: number;
  watch_revision: number;
  title: string;
  source: string;
  task_id: string | null;
  reason: string;
  evidence: unknown;
  run_id: string | null;
  next_check_at: string | null;
  created_at: string;
}

export interface WorkspacePendingResult {
  items: WorkspacePendingItem[];
  instructions: string;
}

export interface WorkspaceFinishResult {
  ok: true;
  work_id: string;
  watch_id: string;
  revision: number;
  outcome: WatchFinishOutcome;
  next_check_at: string | null;
}

export interface WatchOps {
  watch_sources: { input: z.input<typeof WatchSourcesInput>; output: { sources: WatchSourceOption[] } };
  watch_list: { input: z.input<typeof WatchListInput>; output: { watches: WatchItem[] } };
  watch_upsert: { input: z.input<typeof WatchUpsertInput>; output: { watch: WatchItem; created: boolean } };
  watch_set_state: { input: z.input<typeof WatchSetStateInput>; output: { watch: WatchItem } };
  workspace_pending: { input: z.input<typeof WorkspacePendingInput>; output: WorkspacePendingResult };
  workspace_finish: { input: z.input<typeof WorkspaceFinishInput>; output: WorkspaceFinishResult };
}
