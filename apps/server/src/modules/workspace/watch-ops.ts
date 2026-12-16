import { createHash } from "node:crypto";
import {
  WatchListInput,
  WatchSetStateInput,
  WatchSourcesInput,
  WatchUpsertInput,
  WorkspaceFinishInput,
  WorkspacePendingInput,
  type IntegrationsStatus,
  type WatchConfig,
  type WatchItem,
  type WatchSourceOption,
  type WatchState,
  type WatchWorkStatus,
  type WatchWorkSummary,
} from "@dayline/contracts";
import type { Db, Tx } from "../../db/pool.js";
import { AppError } from "../../core/errors.js";
import { newId } from "../../core/ids.js";
import { canonicalJson } from "../../core/idempotency.js";
import { moduleEnabled, watchSourceAllowed } from "../../core/module-state.js";
import { defineOp, type Operation, type ServerModule } from "../../core/operations.js";
import type { InboxService } from "../inbox/service.js";
import { digestAtReferenceDate, nextDigestAt, resolveDigestWallTime, resolveTimeZone } from "./digest-time.js";

/** Optional dependencies for source discovery (injectable so tests and hosts don't couple workspace to integrations). */
export interface WatchDeps {
  mcpApps?: { watchTools(ws:string,id:string): Promise<string[]>; subscription?(ws: string, id: string, uri: string): "live" | "fallback" | undefined };
  integrations?: { status: (ws: string) => Promise<IntegrationsStatus> };
  inbox?: InboxService;
}

interface WatchRow {
  id: string;
  watch_key: string;
  task_id: string | null;
  title: string;
  source: string;
  config: WatchConfig | Record<string, unknown>;
  snapshot?: Record<string, unknown> | null;
  state: WatchState;
  revision: number;
  next_check_at: string | null;
  last_checked_at: string | null;
  last_error: string | null;
  checks: number;
  requests: number;
  turns: number;
  created_at: string;
  updated_at: string;
}

interface WorkRow {
  id: string;
  watch_id: string;
  revision: number;
  status: WatchWorkStatus;
  reason: string;
  evidence: unknown;
  run_id: string | null;
  result: unknown;
  created_at: string;
  updated_at: string;
}

interface WebhookStatsRow {
  watch_id: string;
  deliveries: number;
  first_received_at: string | null;
  last_received_at: string | null;
}

const SOURCE_MODULE: Record<string, string> = {
  mcp: "apps",
  composio: "integrations",
};

const PENDING_INSTRUCTIONS = [
  "Review each running watch_work item using its work_id, watch_id, revision, and evidence.",
  "If task_id is set, read and record progress on that linked task before finishing.",
  "When done, call workspace_finish with the exact work_id and expected_revision (matching both watch and work revisions), plus outcome ('done' | 'waiting' | 'superseded' | 'no_action'), reason, result_refs, and next_check_at when waiting.",
  "When choosing reminder_at, deadline, or next_check_at for matching work, honour any stored scheduling directive and never move unrelated tasks.",
].join(" ");

function toWorkSummary(r: WorkRow | undefined): WatchWorkSummary | null {
  if (!r) return null;
  return {
    id: r.id,
    revision: r.revision,
    status: r.status,
    reason: r.reason,
    evidence: r.evidence,
    runId: r.run_id,
    result: r.result,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toWatchItem(r: WatchRow, work?: WorkRow, webhook?: WatchItem["webhook"]): WatchItem {
  return {
    id: r.id,
    watchKey: r.watch_key,
    taskId: r.task_id,
    title: r.title,
    source: r.source,
    config: r.config ?? {},
    state: r.state,
    revision: r.revision,
    nextCheckAt: r.next_check_at,
    lastCheckedAt: r.last_checked_at,
    lastError: r.last_error,
    checks: Number(r.checks ?? 0),
    requests: Number(r.requests ?? 0),
    turns: Number(r.turns ?? 0),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    work: toWorkSummary(work),
    ...(webhook ? { webhook } : {}),
  };
}

function deriveWatchKey(input: { task_id?: string | null; source: string; config: WatchConfig }): string {
  const parts = [
    input.task_id ?? "",
    input.source,
    input.config.accountId ?? input.config.serverId ?? "",
    input.config.subject.trim().toLowerCase(),
    input.config.condition.trim().toLowerCase(),
  ];
  return `wk_${createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 24)}`;
}

function computeNextCheckAt(source: string, config: WatchConfig): string | null {
  if (source === "local" && config.delivery === "webhook") return config.deadline ?? null;
  if (source === "local") {
    return config.deadline ?? new Date().toISOString();
  }
  if (source === "digest") {
    return config.deadline ?? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  }
  if ((source === "mcp" || source === "composio") && config.delivery === "webhook") {
    return new Date().toISOString();
  }
  if (config.mode === "deadline" && config.deadline) {
    return config.deadline;
  }
  return new Date().toISOString();
}

function normalizeConfig(source: string, config: WatchConfig): WatchConfig {
  const out: WatchConfig = { ...config };
  if (source === "digest") {
    out.intervalMinutes = 1440;
  }
  return out;
}

async function isSourceEnabled(db: Db | Tx, ws: string, source: string, all: () => ServerModule[]): Promise<boolean> {
  const modId = SOURCE_MODULE[source] ?? source;
  const mod = all().find((m) => m.manifest.id === modId);
  if (!mod) return true;
  return moduleEnabled(db, ws, mod.manifest);
}

async function latestWorkMap(q: Db | Tx, ws: string, watchIds: string[]): Promise<Map<string, WorkRow>> {
  const map = new Map<string, WorkRow>();
  if (!watchIds.length) return map;
  const res = await q.query<WorkRow>(
    `select distinct on (watch_id) id, watch_id, revision, status, reason, evidence, run_id, result, created_at, updated_at
       from watch_work
      where workspace_id = $1 and watch_id = any($2::text[])
      order by watch_id, revision desc, updated_at desc`,
    [ws, watchIds],
  );
  for (const r of res.rows) map.set(r.watch_id, r);
  return map;
}

async function webhookStatsMap(q: Db | Tx, ws: string, watchIds: string[]): Promise<Map<string, NonNullable<WatchItem["webhook"]>>> {
  const map = new Map<string, NonNullable<WatchItem["webhook"]>>();
  if (!watchIds.length) return map;
  const res = await q.query<WebhookStatsRow>(
    `select watch_id, count(*)::int as deliveries, min(received_at) as first_received_at, max(received_at) as last_received_at
       from watch_events
      where workspace_id = $1 and watch_id = any($2::text[])
      group by watch_id`,
    [ws, watchIds],
  );
  for (const r of res.rows) {
    map.set(r.watch_id, {
      deliveries: Number(r.deliveries ?? 0),
      firstReceivedAt: r.first_received_at ?? null,
      lastReceivedAt: r.last_received_at ?? null,
    });
  }
  return map;
}

async function invalidateOpenWork(tx: Tx, ws: string, watchId: string): Promise<void> {
  await tx.query(
    `update watch_work
        set status = 'superseded', updated_at = now()
      where workspace_id = $1 and watch_id = $2 and status in ('pending', 'running', 'attention')`,
    [ws, watchId],
  );
}

async function retireWatchCards(tx: Tx, ws: string, watchId: string, reason: string): Promise<string[]> {
  const retired = await tx.query<{ id: string }>(
    `update cards c
        set state = 'resolved',
            resolution = 'dismissed',
            resolved_at = now(),
            snoozed_until = null,
            dismiss_reason = $3,
            version = version + 1,
            updated_at = now()
       from watch_work p
      where c.workspace_id = $1
        and p.workspace_id = c.workspace_id
        and p.watch_id = $2
        and c.watch_work_id = p.id
        and c.state in ('open', 'snoozed')
        and coalesce(c.execution_outcome::text, '') not in ('unknown', 'error')
        and (c.kind in ('draft', 'approval', 'followup') or c.on_approve is not null)
     returning c.id`,
    [ws, watchId, reason],
  );
  return retired.rows.map((r) => r.id);
}

async function workspaceTimeZone(tx: Tx, ws: string): Promise<string | null> {
  return (await tx.query<{ timezone: string | null }>("select timezone from workspaces where id = $1", [ws])).rows[0]?.timezone ?? null;
}

export function watchOperations(db: Db, all: () => ServerModule[], deps?: WatchDeps): Operation<any, any>[] {
  return [
    defineOp({
      name: "watch_sources",
      module: "workspace",
      effect: "read",
      actors: ["human", "agent"],
      input: WatchSourcesInput,
      tool: {
        description: "List available watch sources (local, digest, MCP servers, Composio accounts), supported questions, required arguments, and timing modes.",
      },
      direct: async (scope, { source }) => {
        const sources: WatchSourceOption[] = [];
        const want = (s: string) => !source || source === s;

        if (want("local")) {
          sources.push({
            source: "local",
            label: "Local reminder / deadline",
            available: true,
            modes: ["deadline"],
            defaultIntervalMinutes: 60,
            questions: ["Check at a deadline or reminder time"],
            requiredArgs: ["subject", "condition", "deadline"],
          });
        }

        if (want("digest")) {
          sources.push({
            source: "digest",
            label: "Daily digest",
            available: true,
            modes: ["continuous"],
            defaultIntervalMinutes: 1440,
            questions: ["Daily summary of open commitments and watched activity"],
            requiredArgs: ["subject", "condition"],
          });
        }

        if (want("mcp") && (await isSourceEnabled(db, scope.workspaceId, "mcp", all))) {
          const servers = await db.query<{ id: string; label: string; url: string }>(
            "select id, label, url from mcp_app_servers where workspace_id = $1 order by created_at",
            [scope.workspaceId],
          );
          if (servers.rows.length) {
            for (const s of servers.rows) {
              sources.push({
                source: "mcp",
                label: `MCP · ${s.label}`,
                available: true,
                serverId: s.id,
                tools: await deps?.mcpApps?.watchTools(scope.workspaceId,s.id).catch(()=>[]),
                supportsResourceUri: true,
                modes: ["continuous", "deadline"],
                defaultIntervalMinutes: 15,
                questions: [
                  "Watch a thread for replies via bound tool ({thread, after})",
                  "Watch a structured resource via resourceUri and selected fields",
                ],
                requiredArgs: ["serverId", "subject", "condition"],
              });
            }
          } else {
            sources.push({
              source: "mcp",
              label: "MCP server",
              available: false,
              supportsResourceUri: true,
              modes: ["continuous", "deadline"],
              defaultIntervalMinutes: 15,
              questions: ["Watch a thread or resource on a connected MCP server"],
              requiredArgs: ["serverId", "subject", "condition"],
              onDemandReason: "No MCP servers connected in Settings.",
            });
          }
        }

        if (want("composio") && (await isSourceEnabled(db, scope.workspaceId, "composio", all))) {
          if (deps?.integrations) {
            const st: IntegrationsStatus = await deps.integrations.status(scope.workspaceId).catch(()=>({accounts:[],configured:false}));
            const active = st.accounts.filter((a) => a.status === "ACTIVE" && a.toolkit.toLowerCase() === "gmail");
            if (active.length) {
              for (const acc of active) {
                const isGmail = acc.toolkit.toLowerCase() === "gmail";
                sources.push({
                  source: "composio",
                  label: `Composio · ${acc.alias || acc.toolkit}`,
                  available: true,
                  accountId: acc.id,
                  toolkit: acc.toolkit,
                  tools: isGmail ? ["GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "GMAIL_FETCH_EMAILS"] : undefined,
                  modes: ["continuous", "deadline"],
                  defaultIntervalMinutes: 15,
                  questions: isGmail
                    ? ["Watch a Gmail thread for replies", "Watch Gmail messages matching a query"]
                    : [`Watch ${acc.toolkit} for changes`],
                  requiredArgs: ["accountId", "tool", "subject", "condition"],
                });
              }
            } else {
              sources.push({
                source: "composio",
                label: "Composio",
                available: false,
                modes: ["continuous", "deadline"],
                defaultIntervalMinutes: 15,
                questions: ["Watch connected Composio accounts (e.g. Gmail)"],
                requiredArgs: ["accountId", "tool", "subject", "condition"],
                onDemandReason: st.error ?? (st.configured ? "No active Composio accounts connected." : "Composio is not configured in Settings."),
              });
            }
          } else {
            sources.push({
              source: "composio",
              label: "Composio",
              available: false,
              modes: ["continuous", "deadline"],
              defaultIntervalMinutes: 15,
              questions: ["Watch connected Composio accounts (e.g. Gmail)"],
              requiredArgs: ["accountId", "tool", "subject", "condition"],
              onDemandReason: "Integrations discovery is not attached.",
            });
          }
        }

        return { sources };
      },
    }),

    defineOp({
      name: "watch_list",
      module: "workspace",
      effect: "read",
      actors: ["human", "agent"],
      input: WatchListInput,
      tool: {
        description: "List active, paused, and stopped watches with latest evidence, last check, next check, errors, and costs.",
      },
      direct: async (scope, { state, source, task_id }) => {
        const clauses = ["workspace_id = $1"];
        const params: unknown[] = [scope.workspaceId];
        if (state && state !== "all") {
          params.push(state);
          clauses.push(`state = $${params.length}`);
        }
        if (source) {
          params.push(source);
          clauses.push(`source = $${params.length}`);
        }
        if (task_id) {
          params.push(task_id);
          clauses.push(`task_id = $${params.length}`);
        }
        const res = await db.query<WatchRow>(
          `select id, watch_key, task_id, title, source, config, state, revision, next_check_at, last_checked_at, last_error, checks, requests, turns, created_at, updated_at
             from watches
            where ${clauses.join(" and ")}
            order by case state when 'active' then 0 when 'paused' then 1 else 2 end, updated_at desc`,
          params,
        );
        const visible: WatchRow[] = [];
        for (const r of res.rows) {
          if (await watchSourceAllowed(db, scope.workspaceId, r.source, r.task_id)) visible.push(r);
        }
        const ids = visible.map((r) => r.id);
        const webhookIds = visible
          .filter((r) => (r.config as Partial<WatchConfig> | null)?.delivery === "webhook")
          .map((r) => r.id);
        const [workByWatch, webhookByWatch] = await Promise.all([
          latestWorkMap(db, scope.workspaceId, ids),
          webhookStatsMap(db, scope.workspaceId, webhookIds),
        ]);
        return {
          watches: visible.map((r) => {
            const isWebhook = (r.config as Partial<WatchConfig> | null)?.delivery === "webhook";
            const webhook = isWebhook
              ? (webhookByWatch.get(r.id) ?? { deliveries: 0, firstReceivedAt: null, lastReceivedAt: null })
              : undefined;
            const item = toWatchItem(r, workByWatch.get(r.id), webhook);
            const c = r.config as Partial<WatchConfig> | null;
            const subscribable = r.source === "mcp" && c?.resourceUri && c.serverId && c.delivery !== "webhook" && c.mode !== "deadline";
            const sub = subscribable ? deps?.mcpApps?.subscription?.(scope.workspaceId, c.serverId!, c.resourceUri!) : undefined;
            return sub ? { ...item, subscription: sub } : item;
          }),
        };
      },
    }),

    defineOp({
      name: "watch_upsert",
      module: "workspace",
      effect: "write",
      actors: ["human", "agent"],
      input: WatchUpsertInput,
      tool: {
        description: "Create or update a watch responsibility. Matches repeated requests by id or watch_key (derived from task, source, account/server, subject, condition).",
      },
      handler: async ({ tx, scope }, input) => {
        if (!(await isSourceEnabled(tx, scope.workspaceId, input.source, all))) {
          throw new AppError("MODULE_DISABLED", `Source module for '${input.source}' is disabled`);
        }
        const config = normalizeConfig(input.source, input.config);
        if (input.source==="mcp" && (!config.serverId || !(config.tool || config.resourceUri && config.fields?.length))) {
          throw new AppError("VALIDATION","Select an MCP server and a thread tool or a resource with fields.");
        }
        if (input.source==="composio" && (!config.accountId || !["GMAIL_FETCH_MESSAGE_BY_THREAD_ID","GMAIL_FETCH_EMAILS"].includes(config.tool ?? ""))) {
          throw new AppError("VALIDATION","Select a Gmail account and a supported read.");
        }
        if (config.mode==="deadline" && !config.deadline && !["local","digest"].includes(input.source)) {
          throw new AppError("VALIDATION","Choose when to check.");
        }
        const watchKey = input.watch_key ?? deriveWatchKey({ task_id: input.task_id ?? null, source: input.source, config });

        await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [scope.workspaceId+"|watch|"+watchKey]);
        const existing = input.id
          ? (await tx.query<WatchRow>("select * from watches where workspace_id = $1 and id = $2 for update", [scope.workspaceId, input.id])).rows[0]
          : (await tx.query<WatchRow>("select * from watches where workspace_id = $1 and watch_key = $2 for update", [scope.workspaceId, watchKey])).rows[0];

        if (input.id && !existing) {
          throw new AppError("NOT_FOUND", `Watch ${input.id} not found`);
        }

        if (!existing) {
          const id = newId("wat");
          const nowMs = Date.now();
          let nextCheckAt = computeNextCheckAt(input.source, config);
          let initialSnapshot: Record<string, unknown> = {};
          if (input.source === "digest") {
            const tz = resolveTimeZone(config.timezone || (await workspaceTimeZone(tx, scope.workspaceId)));
            const wallTime = resolveDigestWallTime(undefined, tz, [config.deadline], nowMs);
            initialSnapshot = { wallTime };
            nextCheckAt = config.deadline ?? new Date(nextDigestAt(wallTime, tz, nowMs)).toISOString();
          }
          const inserted = (
            await tx.query<WatchRow>(
              `insert into watches(workspace_id, id, task_id, watch_key, title, source, config, snapshot, state, revision, next_check_at)
               values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, 'active', 1, $9)
               returning id, watch_key, task_id, title, source, config, state, revision, next_check_at, last_checked_at, last_error, checks, requests, turns, created_at, updated_at`,
              [scope.workspaceId, id, input.task_id ?? null, watchKey, input.title.trim(), input.source, JSON.stringify(config), JSON.stringify(initialSnapshot), nextCheckAt],
            )
          ).rows[0]!;
          const watch = toWatchItem(inserted);
          return {
            result: { watch, created: true },
            changes: [{ verb: "watch.created", ref: `workspace:watch:${inserted.id}`, title: inserted.title, after: { id: inserted.id, source: inserted.source, revision: inserted.revision } }],
          };
        }

        if (input.expected_revision !== undefined && existing.revision !== input.expected_revision) {
          throw new AppError("CONFLICT_STATE", `Watch revision mismatch: expected ${input.expected_revision}, got ${existing.revision}`);
        }

        const nextTitle = input.title.trim();
        const nextTaskId = input.task_id !== undefined ? input.task_id : existing.task_id;
        const meaningful =
          existing.title !== nextTitle ||
          existing.task_id !== nextTaskId ||
          existing.source !== input.source ||
          canonicalJson(existing.config ?? {}) !== canonicalJson(config);

        if (!meaningful) {
          const workByWatch = await latestWorkMap(tx, scope.workspaceId, [existing.id]);
          return { result: { watch: toWatchItem(existing, workByWatch.get(existing.id)), created: false } };
        }

        const nextRev = existing.revision + 1;
        const nowMs = Date.now();
        let nextCheckAt = computeNextCheckAt(input.source, config);
        let nextSnapshot: Record<string, unknown> = {};
        if (input.source === "digest") {
          const wsTz = await workspaceTimeZone(tx, scope.workspaceId);
          const prevCfg = (existing.config ?? {}) as Partial<WatchConfig>;
          const prevTz = resolveTimeZone(prevCfg.timezone || wsTz);
          const tz = resolveTimeZone(config.timezone || wsTz);
          const deadlineChanged = prevCfg.deadline !== config.deadline;
          if (existing.source !== "digest" || (deadlineChanged && config.deadline)) {
            const wallTime = resolveDigestWallTime(undefined, tz, [config.deadline], nowMs);
            nextSnapshot = { wallTime };
            nextCheckAt = config.deadline ?? new Date(nextDigestAt(wallTime, tz, nowMs)).toISOString();
          } else {
            const wallTime = resolveDigestWallTime(existing.snapshot?.wallTime, prevTz, [prevCfg.deadline, existing.next_check_at], nowMs);
            nextSnapshot = { wallTime };
            if (!existing.last_error && existing.next_check_at && Date.parse(existing.next_check_at) > nowMs) {
              const atRef = digestAtReferenceDate(wallTime, existing.next_check_at, prevTz, tz);
              nextCheckAt = new Date(atRef > nowMs ? atRef : nextDigestAt(wallTime, tz, nowMs)).toISOString();
            } else {
              nextCheckAt = new Date(nextDigestAt(wallTime, tz, nowMs)).toISOString();
            }
          }
        }
        await invalidateOpenWork(tx, scope.workspaceId, existing.id);
        const retiredIds = await retireWatchCards(tx, scope.workspaceId, existing.id, "Watch changed");

        const updated = (
          await tx.query<WatchRow>(
            `update watches
                set task_id = $3,
                    title = $4,
                    source = $5,
                    config = $6::jsonb,
                    snapshot = $7::jsonb,
                    last_checked_at = null,
                    last_error = null,
                    revision = $8,
                    next_check_at = $9,
                    lease_id = null,
                    lease_until = null,
                    updated_at = now()
              where workspace_id = $1 and id = $2
              returning id, watch_key, task_id, title, source, config, state, revision, next_check_at, last_checked_at, last_error, checks, requests, turns, created_at, updated_at`,
            [scope.workspaceId, existing.id, nextTaskId, nextTitle, input.source, JSON.stringify(config), JSON.stringify(nextSnapshot), nextRev, nextCheckAt],
          )
        ).rows[0]!;

        const workByWatch = await latestWorkMap(tx, scope.workspaceId, [updated.id]);
        return {
          result: { watch: toWatchItem(updated, workByWatch.get(updated.id)), created: false },
          changes: [{ verb: "watch.updated", ref: `workspace:watch:${updated.id}`, title: updated.title, before: { revision: existing.revision }, after: { revision: updated.revision } }],
          afterCommit: retiredIds.length && deps?.inbox ? async () => { for (const cid of retiredIds) await deps.inbox!.refreshCard(scope.workspaceId, cid); } : undefined,
        };
      },
    }),

    defineOp({
      name: "watch_set_state",
      module: "workspace",
      effect: "write",
      actors: ["human", "agent"],
      input: WatchSetStateInput,
      tool: {
        description: "Pause, resume, stop, or retry attention work on a watch. Requires expected_revision. Stopping or pausing withdraws the watch's open drafts and ignores later events, so don't stop a watch after publishing its follow-up draft.",
      },
      handler: async ({ tx, scope }, { id, expected_revision, action }) => {
        const cur = (
          await tx.query<WatchRow>(
            "select id, watch_key, task_id, title, source, config, snapshot, state, revision, next_check_at, last_checked_at, last_error, checks, requests, turns, created_at, updated_at from watches where workspace_id = $1 and id = $2 for update",
            [scope.workspaceId, id],
          )
        ).rows[0];
        if (!cur) throw new AppError("NOT_FOUND", `Watch ${id} not found`);

        const targetState: WatchState | null = action === "pause" ? "paused" : action === "resume" ? "active" : action === "stop" ? "stopped" : null;

        // Idempotent replay of the same state transition.
        if (targetState && cur.state === targetState && (cur.revision === expected_revision || cur.revision === expected_revision + 1)) {
          const workByWatch = await latestWorkMap(tx, scope.workspaceId, [cur.id]);
          return { result: { watch: toWatchItem(cur, workByWatch.get(cur.id)) } };
        }

        if (cur.revision !== expected_revision) {
          throw new AppError("CONFLICT_STATE", `Watch revision mismatch: expected ${expected_revision}, got ${cur.revision}`);
        }

        if (action === "retry") {
          const att = (
            await tx.query<WorkRow>(
              `select id, watch_id, revision, status, reason, evidence, run_id, result, created_at, updated_at
                 from watch_work
                where workspace_id = $1 and watch_id = $2 and status = 'attention' and revision=$3
                order by revision desc limit 1 for update`,
              [scope.workspaceId, cur.id, cur.revision],
            )
          ).rows[0];
          if (!att) throw new AppError("CONFLICT_STATE", "No attention work to retry for this watch");

          await tx.query(
            `update watch_work set status = 'pending', run_id = null, updated_at = now()
              where workspace_id = $1 and id = $2`,
            [scope.workspaceId, att.id],
          );
          const updated = (
            await tx.query<WatchRow>(
              `update watches set last_error = null, lease_id = null, lease_until = null, updated_at = now()
                where workspace_id = $1 and id = $2
                returning id, watch_key, task_id, title, source, config, state, revision, next_check_at, last_checked_at, last_error, checks, requests, turns, created_at, updated_at`,
              [scope.workspaceId, cur.id],
            )
          ).rows[0]!;
          const workByWatch = await latestWorkMap(tx, scope.workspaceId, [updated.id]);
          return {
            result: { watch: toWatchItem(updated, workByWatch.get(updated.id)) },
            changes: [{ verb: "watch.retried", ref: `workspace:watch:${updated.id}`, title: updated.title, after: { work_id: att.id, revision: att.revision } }],
          };
        }

        await invalidateOpenWork(tx, scope.workspaceId, cur.id);
        const retireReason = action === "pause" ? "Watch paused" : action === "stop" ? "Watch stopped" : "Watch changed";
        const retiredIds = await retireWatchCards(tx, scope.workspaceId, cur.id, retireReason);
        const nextRev = cur.revision + 1;
        let nextCheckAt = cur.next_check_at;
        let nextSnapshot: Record<string, unknown> = { ...(cur.snapshot ?? {}) };
        if (targetState === "active") {
          const curCfg = (cur.config ?? {}) as Partial<WatchConfig>;
          const nowMs = Date.now();
          if (cur.source === "digest") {
            const tz = resolveTimeZone(curCfg.timezone || (await workspaceTimeZone(tx, scope.workspaceId)));
            const wallTime = resolveDigestWallTime(nextSnapshot.wallTime, tz, [curCfg.deadline, cur.next_check_at], nowMs);
            nextSnapshot = { ...nextSnapshot, wallTime };
            if (!cur.last_error && cur.next_check_at && Date.parse(cur.next_check_at) > nowMs) {
              const atRef = digestAtReferenceDate(wallTime, cur.next_check_at, tz, tz);
              nextCheckAt = new Date(atRef > nowMs ? atRef : nextDigestAt(wallTime, tz, nowMs)).toISOString();
            } else {
              nextCheckAt = new Date(nextDigestAt(wallTime, tz, nowMs)).toISOString();
            }
          } else if (cur.source === "local") {
            if (curCfg.deadline) {
              nextCheckAt = nextSnapshot.deadline === curCfg.deadline ? null : curCfg.deadline;
            } else if (curCfg.delivery === "webhook") {
              nextCheckAt = null;
            } else {
              nextCheckAt = cur.last_checked_at ? null : new Date(nowMs).toISOString();
            }
          } else if (cur.source === "mcp" || cur.source === "composio") {
            nextCheckAt = new Date(nowMs).toISOString();
          } else if (curCfg.deadline && nextSnapshot.deadline === curCfg.deadline) {
            nextCheckAt = null;
          } else if (curCfg.deadline && Date.parse(curCfg.deadline) > nowMs) {
            nextCheckAt = curCfg.deadline;
          } else {
            nextCheckAt = new Date(nowMs).toISOString();
          }
        }
        const updated = (
          await tx.query<WatchRow>(
            `update watches
                set state = $3,
                    revision = $4,
                    lease_id = null,
                    lease_until = null,
                    next_check_at = $5,
                    snapshot = $6::jsonb,
                    last_error = case when $3 = 'active' then null else last_error end,
                    updated_at = now()
              where workspace_id = $1 and id = $2
              returning id, watch_key, task_id, title, source, config, state, revision, next_check_at, last_checked_at, last_error, checks, requests, turns, created_at, updated_at`,
            [scope.workspaceId, cur.id, targetState, nextRev, nextCheckAt, JSON.stringify(nextSnapshot)],
          )
        ).rows[0]!;
        const workByWatch = await latestWorkMap(tx, scope.workspaceId, [updated.id]);
        return {
          result: { watch: toWatchItem(updated, workByWatch.get(updated.id)) },
          changes: [{ verb: `watch.${action}`, ref: `workspace:watch:${updated.id}`, title: updated.title, before: { state: cur.state, revision: cur.revision }, after: { state: updated.state, revision: updated.revision } }],
          afterCommit: retiredIds.length && deps?.inbox ? async () => { for (const cid of retiredIds) await deps.inbox!.refreshCard(scope.workspaceId, cid); } : undefined,
        };
      },
    }),

    defineOp({
      name: "workspace_pending",
      module: "workspace",
      effect: "read",
      actors: ["agent"],
      input: WorkspacePendingInput,
      tool: {
        description: "Return currently running watch_work items with evidence, IDs, revisions, and linked task_id so the agent can act and call workspace_finish.",
      },
      direct: async (scope, { limit }) => {
        const res = await db.query<{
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
        }>(
          `select ww.id as work_id, ww.watch_id, ww.revision, w.revision as watch_revision,
                  w.title, w.source, w.task_id, ww.reason, ww.evidence, ww.run_id, w.next_check_at, ww.created_at
             from watch_work ww
             join watches w on w.workspace_id = ww.workspace_id and w.id = ww.watch_id
            where ww.workspace_id = $1 and ww.status = 'running' and ww.revision=w.revision and w.state = 'active'
            order by ww.created_at asc
            limit $2`,
          [scope.workspaceId, limit],
        );
        const items = [];
        for (const r of res.rows) {
          if (await watchSourceAllowed(db, scope.workspaceId, r.source, r.task_id)) {
            items.push(r);
          }
        }
        return { items, instructions: PENDING_INSTRUCTIONS };
      },
    }),

    defineOp({
      name: "workspace_finish",
      module: "workspace",
      effect: "write",
      actors: ["agent"],
      input: WorkspaceFinishInput,
      tool: {
        description: "Record the outcome of a running watch_work item. Validates both work and watch revisions and running state. Leave a waiting task open with outcome 'waiting' after publishing its follow-up draft; completing or cancelling the task withdraws open follow-up drafts.",
      },
      handler: async ({ tx, scope }, { work_id, expected_revision, outcome, reason, result_refs, next_check_at }) => {
        await tx.query("select id from watches where workspace_id=$1 and id=(select watch_id from watch_work where workspace_id=$1 and id=$2) for update", [scope.workspaceId,work_id]);
        const work = (
          await tx.query<WorkRow>(
            "select id, watch_id, revision, status, reason, evidence, run_id, result, created_at, updated_at from watch_work where workspace_id = $1 and id = $2 for update",
            [scope.workspaceId, work_id],
          )
        ).rows[0];
        if (!work) throw new AppError("NOT_FOUND", `watch_work ${work_id} not found`);
        if (work.status !== "running") {
          throw new AppError("CONFLICT_STATE", `watch_work ${work_id} is '${work.status}', expected 'running'`);
        }

        const watch = (
          await tx.query<WatchRow>(
            "select id, watch_key, task_id, title, source, config, state, revision, next_check_at, last_checked_at, last_error, checks, requests, turns, created_at, updated_at from watches where workspace_id = $1 and id = $2 for update",
            [scope.workspaceId, work.watch_id],
          )
        ).rows[0];
        if (!watch) throw new AppError("NOT_FOUND", `Watch ${work.watch_id} not found`);

        if (work.revision !== expected_revision || watch.revision !== expected_revision) {
          throw new AppError(
            "CONFLICT_STATE",
            `Revision mismatch: expected ${expected_revision}, work=${work.revision}, watch=${watch.revision}`,
          );
        }

        const resultPayload = {
          outcome,
          reason: reason ?? null,
          result_refs: result_refs ?? [],
          next_check_at: next_check_at ?? null,
        };

        await tx.query(
          "update watch_work set status = $3, result = $4::jsonb, updated_at = now() where workspace_id = $1 and id = $2",
          [scope.workspaceId, work.id, outcome, JSON.stringify(resultPayload)],
        );

        // A follow-up date supplied by the agent is a real deadline, even for event-only sources,
        // without displacing a digest's daily wall-time schedule or an earlier future poll.
        const cfg = (watch.config ?? {}) as Partial<WatchConfig>;
        const pollingExternal = (watch.source === "mcp" || watch.source === "composio") && cfg.delivery !== "webhook" && cfg.mode !== "deadline";
        const keepEarlierPoll =
          pollingExternal &&
          !!next_check_at &&
          !!watch.next_check_at &&
          Date.parse(watch.next_check_at) > Date.now() &&
          Date.parse(watch.next_check_at) < Date.parse(next_check_at);
        const applyDeadline = watch.source !== "digest" && !!next_check_at;
        const nextAt = watch.source === "digest"
          ? watch.next_check_at
          : keepEarlierPoll
            ? watch.next_check_at
            : (next_check_at ?? watch.next_check_at);
        await tx.query(
          `update watches
              set next_check_at = $3,
                  config=case when $4::text is null then config else config||jsonb_build_object('deadline',$4::text) end,
                  snapshot=case when $4::text is null then snapshot else snapshot-'deadline'-'replied' end,
                  updated_at = now()
            where workspace_id = $1 and id = $2`,
          [scope.workspaceId, watch.id, nextAt, applyDeadline ? next_check_at : null],
        );

        return {
          result: {
            ok: true as const,
            work_id: work.id,
            watch_id: watch.id,
            revision: work.revision,
            outcome,
            next_check_at: nextAt,
          },
          changes: [
            {
              verb: "watch.work.finished",
              ref: `workspace:watch:${watch.id}`,
              title: watch.title,
              after: { work_id: work.id, revision: work.revision, outcome, result_refs: result_refs ?? [] },
            },
          ],
        };
      },
    }),
  ];
}
