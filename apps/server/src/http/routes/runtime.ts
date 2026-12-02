import { z } from "zod";
import { EntityRef, type ActivityEntry, type AgentRunInfo, type RuntimeAdapter } from "@dayline/contracts";
import { AppError } from "../../core/errors.js";
import { requireAdmin, runtimeOf, type App, type Deps } from "../context.js";
import { isAdmin } from "../../core/workspace.js";

/** The workspace's agent runtime (spec §3; Talon adapter §8): its state, connecting it, testing it, its profile. */
export function registerRuntime(w: App, d: Deps) {
  w.get("/runtime", async (c) => {
    const sup = d.runtimes?.get(c.get("scope").workspaceId);
    if (!sup) return c.json({ configured: false, canConnectLocal: !!d.runtimes?.hasLocal });
    return c.json({ configured: true, type: sup.adapter.type, health: sup.health, capabilities: await sup.adapter.describe(), connection: sup.adapter.connectionInfo?.() ?? null, canConnectLocal: !!d.runtimes?.hasLocal });
  });
  // Connection wizard (spec §3, §8.1): the Talon on this server, or one on another machine from its pairing link.
  w.post("/runtime/connect", async (c) => {
    const scope = c.get("scope");
    requireAdmin(c, "only owners and admins can connect the agent");
    if (!d.runtimes) throw new AppError("RUNTIME_UNAVAILABLE", "this server has no agent runtimes");
    const body = z.discriminatedUnion("mode", [
      z.object({ mode: z.literal("local") }),
      z.object({ mode: z.literal("pair"), link: z.string().min(1).max(2000) }),
      z.object({ mode: z.literal("manual"), url: z.string().url().max(500).refine((u) => /^https?:/.test(u), "the bridge address must be http(s)"), token: z.string().min(16).max(500), fingerprint: z.string().max(200).optional() }),
    ]).parse(await c.req.json());
    let sup;
    if (body.mode === "local") {
      if (!d.runtimes.hasLocal) throw new AppError("VALIDATION", "This server has no Talon of its own. Pair one from another machine instead.");
      sup = await d.runtimes.ensureTalon(scope.workspaceId);
    } else {
      sup = await d.runtimes.pairFrom(scope.workspaceId, body.mode === "pair" ? { link: body.link } : { url: body.url, token: body.token, fingerprint: body.fingerprint });
    }
    return c.json({ configured: true, type: sup.adapter.type, health: sup.health, connection: sup.adapter.connectionInfo?.() ?? null });
  });
  w.post("/runtime/test", async (c) => c.json({ health: await runtimeOf(d, c).refresh() }));
  w.get("/agent/profile", async (c) => {
    const a = runtimeOf(d, c).adapter;
    return c.json({ profile: a.profile ? await a.profile.get() : { type: a.type } });
  });

  // The Agent screen (docs/plans/2026-11-30-talon-skills-memory-activity-heartbeat.md): what the agent knows and does.
  const need = <K extends "skills" | "memory" | "heartbeat" | "activity">(a: RuntimeAdapter, k: K): NonNullable<RuntimeAdapter[K]> => {
    const m = a[k];
    if (!m) throw new AppError("RUNTIME_UNSUPPORTED", `This agent runtime has no ${k}`);
    return m as NonNullable<RuntimeAdapter[K]>;
  };
  const settle = <T>(p: Promise<T> | undefined) => (p ? p.then((v) => v, () => undefined) : Promise.resolve(undefined));

  /** What the agent is working on now, and what its last run for one record linked to it (ADR-060). */
  w.get("/agent/run", async (c) => {
    const scope = c.get("scope");
    const { ref } = z.object({ ref: EntityRef.optional() }).parse(c.req.query());
    const live = await d.db.query<{ refs: string[] }>("select refs from agent_runs where workspace_id=$1 and ended_at is null", [scope.workspaceId]);
    const row = ref ? (await d.db.query<{ ended_at: string; made: Record<string, string[]> }>(
      "select ended_at, made from agent_runs where workspace_id=$1 and refs @> array[$2::text] and ended_at is not null order by started_at desc limit 1", [scope.workspaceId, ref])).rows[0] : undefined;
    const made = row ? (await Promise.all((row.made[ref!] ?? []).map((x) => d.platform.links.resolve(d.db, scope.workspaceId, x).catch(() => null)))).flatMap((i) => (i ? [{ ref: i.ref, title: i.title }] : [])) : [];
    return c.json({ working: [...new Set(live.rows.flatMap((r) => r.refs))], last: row ? { endedAt: row.ended_at, made } : null } satisfies AgentRunInfo);
  });

  /** The overview in one read: each part that fails is left out, not an error for the whole (spec §3.1). */
  w.get("/agent/status", async (c) => {
    const sup = runtimeOf(d, c);
    const a = sup.adapter;
    const caps = await a.describe();
    // The log is owners' and admins' (as /agent/activity): a member's overview leaves its parts out.
    const canLog = isAdmin(c.get("scope").role) && caps.some((x) => x.id === "activity" && x.ops.includes("list"));
    const [profile, heartbeat, entries] = await Promise.all([
      settle(a.profile?.get()), settle(a.heartbeat?.get()), canLog ? settle(a.activity?.list({ limit: 1000 })) : Promise.resolve(undefined),
    ]);
    const runs = entries && a.activity ? a.activity.runs(entries, { since: startedAt(heartbeat?.uptimeMs) }) : [];
    return c.json({ profile: profile ?? { type: a.type }, health: sup.health, heartbeat: heartbeat ?? null, nextWake: heartbeat ? nextWake(heartbeat.enabled, heartbeat.intervalMinutes, entries ?? []) : null,
      running: runs.filter((r) => r.status === "running"), lastRun: runs.find((r) => r.status !== "running") ?? null,
      lastError: entries ? lastError(entries) : null, logRead: !!entries });
  });

  w.get("/agent/skills", async (c) => c.json({ skills: await need(runtimeOf(d, c).adapter, "skills").list() }));
  w.get("/agent/skills/:id", async (c) => {
    const s = need(runtimeOf(d, c).adapter, "skills");
    if (!s.get) throw new AppError("RUNTIME_UNSUPPORTED", "A skill's text is readable when Talon runs on this server");
    return c.json({ skill: await s.get(c.req.param("id")) });
  });
  w.post("/agent/skills/:id/toggle", async (c) => {
    requireAdmin(c, "only owners and admins can change the agent's skills");
    const { enabled } = z.object({ enabled: z.boolean() }).parse(await c.req.json());
    await need(runtimeOf(d, c).adapter, "skills").toggle(c.req.param("id"), enabled);
    return c.json({ ok: true });
  });

  w.get("/agent/memory", async (c) => {
    const q = z.object({ q: z.string().max(200).optional(), kind: z.string().max(40).optional(), limit: z.coerce.number().int().min(1).max(100).optional() }).parse(c.req.query());
    return c.json({ items: await need(runtimeOf(d, c).adapter, "memory").list({ q: q.q?.trim() || undefined, kind: q.kind || undefined, limit: q.limit }) });
  });
  w.get("/agent/memory/:id", async (c) => c.json(await need(runtimeOf(d, c).adapter, "memory").why(c.req.param("id"))));

  w.get("/agent/heartbeat", async (c) => c.json({ heartbeat: await need(runtimeOf(d, c).adapter, "heartbeat").get() }));
  w.patch("/agent/heartbeat", async (c) => {
    requireAdmin(c, "only owners and admins can change the agent's heartbeat");
    const body = z.object({ enabled: z.boolean().optional(), intervalMinutes: z.number().int().min(5).max(7 * 24 * 60).optional() }).parse(await c.req.json());
    return c.json({ heartbeat: await need(runtimeOf(d, c).adapter, "heartbeat").set(body) });
  });

  // Talon treats its log as operator-only ("command lines, paths and device output"): owners and admins here too.
  w.get("/agent/activity", async (c) => {
    requireAdmin(c, "only owners and admins can read the agent's log");
    const a = runtimeOf(d, c).adapter;
    const act = need(a, "activity");
    const [entries, heartbeat] = await Promise.all([act.list({ limit: 1000 }), settle(a.heartbeat?.get())]);
    return c.json({ runs: act.runs(entries, { since: startedAt(heartbeat?.uptimeMs) }), entries: entries.slice().reverse() });
  });
  w.get("/agent/activity/transcript", async (c) => {
    requireAdmin(c, "only owners and admins can read the agent's log");
    const act = need(runtimeOf(d, c).adapter, "activity");
    if (!act.transcript) throw new AppError("RUNTIME_UNSUPPORTED", "Run transcripts are readable when Talon runs on this server");
    return c.json({ text: await act.transcript(z.string().min(1).max(300).parse(c.req.query("ref"))) });
  });
}

/** When the runtime last started, from its uptime. */
const startedAt = (uptimeMs?: number) => (uptimeMs != null ? new Date(Date.now() - uptimeMs).toISOString() : undefined);

/** The newest error in the log: its sentence and time. */
function lastError(entries: ActivityEntry[]) {
  const e = entries.findLast((x) => x.level === "error");
  return e ? { at: e.at, text: e.text, source: e.source ?? null } : null;
}

/**
 * When the heartbeat wakes next, from the log (Talon keeps its own state off the bridge): the last run's end plus the
 * interval (Talon counts from completion), a back-off's end, or the time Talon stated on restart; "running" while one
 * is under way. Best effort; null when the log says nothing.
 */
export function nextWake(enabled: boolean, intervalMinutes: number, entries: ActivityEntry[]): { at: string | null; reason: "due" | "backoff" | "running" | "unknown" | "off" } {
  if (!enabled) return { at: null, reason: "off" };
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.source !== "heartbeat") continue;
    const backoff = /heartbeat\.backoff .*until=(\S+)/.exec(e.text);
    if (backoff && Date.parse(backoff[1]!) > Date.now()) return { at: new Date(Date.parse(backoff[1]!)).toISOString(), reason: "backoff" };
    const due = /next heartbeat due (\S+)/.exec(e.text);
    if (due) return { at: new Date(Date.parse(due[1]!)).toISOString(), reason: "due" };
    if (/^Heartbeat #\d+ (?:complete|failed)/.test(e.text)) return { at: new Date(Date.parse(e.at) + intervalMinutes * 60_000).toISOString(), reason: "due" };
    if (/^(?:Force-)?[Tt]riggering heartbeat #/.test(e.text)) return { at: null, reason: "running" };
  }
  return { at: null, reason: "unknown" };
}
