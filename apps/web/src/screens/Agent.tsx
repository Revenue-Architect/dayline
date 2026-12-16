import { useEffect, useId, useMemo, useRef, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, CircleAlert, Clock3, Eye, FileText, HeartPulse, Moon, Pause, Pin, Play, Plus, RefreshCw, RotateCcw, Search, Square, Workflow } from "lucide-react";
import { Alert, Button, CopyButton, EmptyState, Input, SegmentedTabs, Skeleton, Switch, cn, toast } from "@dayline/ui";
import type { ActivityEntry, AgentRun, MemoryItem, SkillInfo, WatchConfig, WatchItem, WatchMode, WatchUserSource } from "@dayline/contracts";
import { ApiError, api, can, type AgentStatus } from "../lib/api";
import { ConnectAgent } from "../components/ConnectAgent";
import { useSession } from "../lib/session";
import { relative, whenText } from "../lib/time";
import { draftForAgent } from "../lib/ask";
import { MarkdownText } from "../genui/Body";
import { StatusPill, type StatusRole } from "../components/StatusPill";

/**
 * The Agent panel (docs/plans/2026-11-30-talon-skills-memory-activity-heartbeat.md; moved into Chat as a panel,
 * docs/plans/2026-12-01-agent-panel-in-chat.md): what the agent is, what it knows, what it can do and what it did by
 * itself. It opens from Chat in the Assistant's own panel, and the URL names it (`/chat?agent=<tab>&item=<row>`).
 * Every control follows a declared operation (FR-RT-3), never the runtime's name. Plain rows, status only through
 * StatusPill roles, no boxed cards.
 */
const AGENT_TABS = ["overview", "skills", "memory", "activity"] as const;
export type AgentTab = (typeof AGENT_TABS)[number];
/** The Agent panel as the URL names it: `agent` (open, and which tab) and `item` (the open row). */
export function agentSearch(s: Record<string, unknown>): { agent?: AgentTab; item?: string } {
  const agent = AGENT_TABS.find((t) => t === s.agent);
  return { agent, item: agent && typeof s.item === "string" && s.item ? s.item : undefined };
}

const isAdminRole = (role: string) => role === "owner" || role === "admin";

/** The panel's tabs. The shell draws it, so it takes its tab and open row as props and uses no router hook. */
export function AgentPanel({ tab: want, item, onTab, onItem, onClose }: {
  tab: AgentTab; item: string | null;
  onTab: (t: AgentTab) => void; onItem: (id: string | null) => void; onClose: () => void;
}) {
  const { ws } = useSession();
  const rt = useQuery({ queryKey: ["runtime", ws.id], queryFn: () => api.runtime(ws.id), refetchInterval: 30_000 });
  const status = useQuery({ queryKey: ["agent-status", ws.id], queryFn: () => api.agentStatus(ws.id), enabled: !!rt.data?.configured, refetchInterval: 30_000 });
  const tabs = useMemo(() => {
    const t: { value: AgentTab; label: string }[] = [{ value: "overview", label: "Overview" }];
    if (can(rt.data, "skills", "list")) t.push({ value: "skills", label: "Skills" });
    if (can(rt.data, "memory", "list")) t.push({ value: "memory", label: "Memory" });
    // The log is owners' and admins' (the server refuses members), so a member has no Activity tab.
    if (can(rt.data, "activity", "list") && isAdminRole(ws.role)) t.push({ value: "activity", label: "Activity" });
    return t;
  }, [rt.data, ws.role]);
  const tab: AgentTab = tabs.some((t) => t.value === want) ? want : "overview";
  const name = status.data?.profile.name;

  return (
    <>
      <div className="drawer-head">
        <h2 className="m-0 min-w-0 truncate text-[length:inherit] font-[inherit]">{name && name !== "Talon" ? name : "Agent"}</h2>
        <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close agent">Close</Button>
      </div>
      {rt.data?.configured && tabs.length > 1 && (
        <div className="agent-tabs">
          <SegmentedTabs label="Agent" idPrefix="agent-tab" panelId="agent-panel" value={tab} items={tabs} onChange={onTab} className="flex w-full [&>[role=tab]]:flex-1 [&>[role=tab]]:px-0" />
        </div>
      )}
      <div className="drawer-body agent-page" id="agent-panel" {...(rt.data?.configured && tabs.length > 1 ? { role: "tabpanel", "aria-labelledby": `agent-tab-${tab}` } : { role: "region", "aria-label": "Agent" })}>
        {rt.isLoading ? <Rows /> : !rt.data?.configured ? (
          <ConnectAgent />
        ) : tab === "skills" ? <Skills open={item} setOpen={onItem} /> : tab === "memory" ? <Memory open={item} setOpen={onItem} /> : tab === "activity" ? <Activity open={item} setOpen={onItem} /> : (
          <Overview status={status.data} loading={status.isLoading} error={status.error as Error | null} onTab={onTab} />
        )}
      </div>
    </>
  );
}

/** The row open in a tab, kept in the URL (`?item=`) so the Assistant, search and cards can link to it (spec §3.0). */
interface OpenRow { open: string | null; setOpen: (id: string | null) => void }

function Rows({ n = 4 }: { n?: number }) {
  return <div className="flex flex-col gap-3" aria-hidden>{Array.from({ length: n }, (_, i) => <Skeleton key={i} className="h-11 w-full" />)}</div>;
}

const HEALTH: Record<string, { role: StatusRole; word: string }> = {
  up: { role: "ok", word: "Healthy" }, degraded: { role: "warn", word: "Degraded" }, down: { role: "danger", word: "Unreachable" },
};

function duration(ms: number) {
  const m = Math.round(ms / 60_000);
  if (m < 1) return `${Math.max(1, Math.round(ms / 1000))} s`;
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h${m % 60 ? ` ${m % 60} min` : ""}` : `${Math.round(h / 24)} days`;
}
const minutesWord = (n: number) => (n % 1440 === 0 ? (n === 1440 ? "day" : `${n / 1440} days`) : n % 60 === 0 ? (n === 60 ? "hour" : `${n / 60} hours`) : `${n} min`);
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** A row of the overview: a label and what the agent says about it. */
function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="agent-fact">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Overview({ status, loading, error, onTab }: { status?: AgentStatus; loading: boolean; error: Error | null; onTab: (t: AgentTab) => void }) {
  if (loading) return <Rows n={6} />;
  if (!status) return <Alert variant="error">Couldn't read your agent: {error?.message ?? "no answer"}</Alert>;
  const h = status.health ? HEALTH[status.health.state] : undefined;
  const p = status.profile;
  // Talon down: its reads come back empty, which is not the same as "nothing there" or "not allowed".
  const down = !!status.health && status.health.state !== "up";
  const hidden = down ? "Can't reach your agent" : "Only owners and admins see the agent's log";
  return (
    <>
    <dl className="agent-facts">
      <Fact label="Status">
        <span className="flex flex-wrap items-center gap-2">
          {h ? <StatusPill role={h.role}>{h.word}</StatusPill> : <StatusPill role="neutral">Not checked yet</StatusPill>}
          {status.heartbeat?.uptimeMs != null && <span className="text-ink-muted">Up {duration(status.heartbeat.uptimeMs)}</span>}
        </span>
      </Fact>
      {(p.model || p.backend) && <Fact label="Runs on">{[p.model, p.backend].filter(Boolean).join(" · ")}</Fact>}
      <Fact label="Running now">
        {status.running.length ? (
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {status.running.map((r) => <li key={r.id} className="flex items-center gap-2"><RunGlyph kind={r.kind} />{r.label} <span className="text-ink-muted">· since {clock(r.startedAt)}</span></li>)}
          </ul>
        ) : <span className="text-ink-muted">{status.logRead ? "Nothing in the background" : hidden}</span>}
      </Fact>
      {status.lastRun && (
        <Fact label="Last run">
          <button type="button" className="agent-link" onClick={() => onTab("activity")}>
            {status.lastRun.label} · {relative(status.lastRun.endedAt ?? status.lastRun.startedAt)}{status.lastRun.status === "failed" ? " · failed" : ""}
          </button>
        </Fact>
      )}
      <Heartbeat status={status} down={down} />
      <FollowThrough />
      <Fact label="Last error">
        {status.lastError ? (
          <button type="button" className="agent-link text-left" onClick={() => onTab("activity")}>
            <span className="line-clamp-2">{status.lastError.text}</span>
            <span className="text-ink-muted">{relative(status.lastError.at)}{status.lastError.source ? ` · ${status.lastError.source}` : ""}</span>
          </button>
        ) : <span className="text-ink-muted">{status.logRead ? "No errors in the recent log" : hidden}</span>}
      </Fact>
    </dl>
    <WatchingSection />
    </>
  );
}

/** Where ongoing work is kept: on Dayline tasks unless the runtime declares goals it can update from background runs. */
function FollowThrough() {
  const { ws } = useSession();
  const rt = useQuery({ queryKey: ["runtime", ws.id], queryFn: () => api.runtime(ws.id) });
  if (!rt.data) return null;
  return can(rt.data, "goals", "background_update")
    ? <Fact label="Follow-through">Native runtime goals</Fact>
    : <Fact label="Follow-through">
        <span className="flex flex-col gap-0.5">
          <span>Dayline tasks</span>
          <span className="text-ink-muted">Ongoing work is kept on tasks. This agent can't update its own goals from background runs.</span>
        </span>
      </Fact>;
}

const INTERVALS = [15, 30, 60, 120, 240, 480, 1440];

/** On a heartbeat the agent wakes by itself: on/off and how often, applied by the runtime at once (spec §3.4). */
type HeartbeatChange = { enabled?: boolean; intervalMinutes?: number };

function Heartbeat({ status, down }: { status: AgentStatus; down: boolean }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const rt = useQuery({ queryKey: ["runtime", ws.id], queryFn: () => api.runtime(ws.id) });
  // While the agent can't be reached its read comes back empty: the last values stay, disabled (spec §3.1).
  const last = useRef(status.heartbeat);
  if (status.heartbeat) last.current = status.heartbeat;
  const writable = can(rt.data, "heartbeat", "config.write") && isAdminRole(ws.role);
  const [other, setOther] = useState<string | null>(null);
  const set = useMutation({
    mutationFn: (b: HeartbeatChange) => api.setHeartbeat(ws.id, b),
    // Talon's reply is what it now runs (it ignores an out-of-range value), so the screen and the toast show the reply.
    onSuccess: (r) => qc.setQueryData<AgentStatus>(["agent-status", ws.id], (d) => d && { ...d, heartbeat: r.heartbeat }),
    onError: (e: Error) => toast.error(`Couldn't change the heartbeat: ${e.message}`),
    onSettled: () => qc.invalidateQueries({ queryKey: ["agent-status", ws.id] }),
  });
  const selectId = useId();
  const saved = status.heartbeat ?? last.current;
  if (!saved) return null;
  // The value asked for shows at once, not the old one until the save comes back.
  const hb = set.isPending && set.variables ? { ...saved, ...set.variables } : saved;
  const change = (b: HeartbeatChange, undo: HeartbeatChange) => set.mutate(b, {
    onSuccess: (r) => toast(r.heartbeat.enabled ? `Heartbeat every ${minutesWord(r.heartbeat.intervalMinutes)}` : "Heartbeat off", { duration: 5000, action: { label: "Undo", onClick: () => set.mutate(undo) } }),
  });
  const min = saved.minIntervalMinutes || 5;
  const setOtherValue = () => {
    const n = Math.round(Number(other));
    if (!Number.isFinite(n) || n < min) { toast.error(`At least ${min} minutes`); return; }
    setOther(null);
    if (n !== saved.intervalMinutes) change({ intervalMinutes: n }, { intervalMinutes: saved.intervalMinutes });
  };
  const wake = status.nextWake;
  const next = down ? "Can't reach your agent" : wake?.reason === "backoff" && wake.at ? `Paused after a failure until ${clock(wake.at)}`
    : wake?.reason === "running" ? "Running now"
    : wake?.at ? (Date.parse(wake.at) <= Date.now() ? "Due now" : `Next ${relative(wake.at)}`) : `Every ${minutesWord(hb.intervalMinutes)}`;
  const options = INTERVALS.includes(hb.intervalMinutes) ? INTERVALS : [...INTERVALS, hb.intervalMinutes].sort((a, b) => a - b);
  const off = set.isPending || down;
  return (
    <Fact label="Heartbeat">
      <span className="flex flex-col gap-2">
        <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {writable ? (
            <>
              <Switch aria-label="Heartbeat" checked={hb.enabled} disabled={off}
                onCheckedChange={(on) => change({ enabled: on }, { enabled: !on })} />
              <label htmlFor={selectId} className="sr-only">How often</label>
              {other === null ? (
                <select id={selectId} className="agent-select" value={hb.intervalMinutes} disabled={off || !hb.enabled}
                  onChange={(e) => {
                    if (e.target.value === "other") { setOther(String(hb.intervalMinutes)); return; }
                    change({ intervalMinutes: Number(e.target.value) }, { intervalMinutes: saved.intervalMinutes });
                  }}>
                  {options.map((n) => <option key={n} value={n}>Every {minutesWord(n)}</option>)}
                  <option value="other">Other…</option>
                </select>
              ) : (
                <form className="flex items-center gap-1.5" onSubmit={(e) => { e.preventDefault(); setOtherValue(); }}>
                  <Input id={selectId} type="number" inputMode="numeric" min={min} step={1} autoFocus value={other} onChange={(e) => setOther(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); setOther(null); } }} className="h-[34px] w-24 text-sm" aria-describedby={`${selectId}-unit`} />
                  <span id={`${selectId}-unit`} className="text-ink-muted">minutes</span>
                  <Button type="submit" size="sm">Set</Button>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setOther(null)}>Cancel</Button>
                </form>
              )}
            </>
          ) : <span>{hb.enabled ? `On · every ${minutesWord(hb.intervalMinutes)}` : "Off"}</span>}
          <span className="text-ink-muted">{hb.enabled || down ? next : ""}</span>
        </span>
        <span className="text-[12.5px] text-ink-faint">Each full heartbeat uses your model. Watching works with it off. Track ongoing goals as assigned tasks.</span>
      </span>
    </Fact>
  );
}

// ------------------------------------------------------------------------------------------- watching

const USER_SOURCES: WatchUserSource[] = ["local", "mcp", "composio", "digest"];
const isUserSource = (s: string): s is WatchUserSource => (USER_SOURCES as string[]).includes(s);

function watchStatusMeta(w: WatchItem): { role: StatusRole; label: string } {
  if (w.work?.status === "attention") return { role: "warn", label: "Needs attention" };
  if (w.lastError) return { role: "danger", label: "Error" };
  if (w.state === "paused") return { role: "neutral", label: "Paused" };
  if (w.state === "stopped") return { role: "neutral", label: "Stopped" };
  return { role: "ok", label: "Active" };
}

interface WatchFormState {
  webhook: boolean;
  fields: string;
  aliases: string;
  id?: string;
  expectedRevision?: number;
  title: string;
  source: WatchUserSource;
  serverId: string;
  accountId: string;
  tool: string;
  resourceUri: string;
  subject: string;
  condition: string;
  mode: WatchMode;
  deadline: string;
  intervalMinutes: string;
}

const emptyWatchForm = (): WatchFormState => ({
  title: "",
  webhook: false, fields: "", aliases: "",
  source: "local",
  serverId: "",
  accountId: "",
  tool: "",
  resourceUri: "",
  subject: "",
  condition: "",
  mode: "continuous",
  deadline: "",
  intervalMinutes: "15",
});

function formFromWatch(w: WatchItem): WatchFormState {
  const cfg = (w.config ?? {}) as Partial<WatchConfig>;
  return {
    id: w.id,
    expectedRevision: w.revision,
    webhook: cfg.delivery === "webhook", fields: cfg.fields?.join(", ") ?? "", aliases: cfg.aliases?.join(", ") ?? "",
    title: w.title,
    source: isUserSource(w.source) ? w.source : "local",
    serverId: cfg.serverId ?? "",
    accountId: cfg.accountId ?? "",
    tool: cfg.tool ?? "",
    resourceUri: cfg.resourceUri ?? "",
    subject: cfg.subject ?? "",
    condition: cfg.condition ?? "",
    mode: cfg.mode ?? "continuous",
    deadline: cfg.deadline ? localInput(cfg.deadline) : "",
    intervalMinutes: String(cfg.intervalMinutes ?? 15),
  };
}

function localInput(value: string) {
  const d = new Date(value);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0,16);
}

function nextCheckText(iso: string, tz: string, now = Date.now()): string {
  return Date.parse(iso) - now >= 24 * 3_600_000 ? whenText(iso, tz) : relative(iso, now);
}

function webhookStatusText(webhook?: WatchItem["webhook"]): string {
  const deliveries = webhook?.deliveries ?? 0;
  if (deliveries === 0) return "Waiting for first webhook event";
  return webhook?.lastReceivedAt ? `Webhook received ${relative(webhook.lastReceivedAt)}` : "Webhook received";
}

function HookDetails({ id, webhook }: { id: string; webhook?: WatchItem["webhook"] }) {
  const { ws } = useSession();
  const hook = useQuery({queryKey:["watch-hook", ws.id, id], queryFn:()=>api.watchHook(ws.id,id), staleTime: Infinity, gcTime:0, retry:false});
  const deliveries = webhook?.deliveries ?? 0;
  const copy = async (text:string) => {
    try { await navigator.clipboard.writeText(text); toast("Copied"); }
    catch { toast.error("Clipboard unavailable. Open Dayline over HTTPS."); }
  };
  return <div className="flex min-w-0 flex-col gap-2">
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <StatusPill role={deliveries > 0 ? "ok" : "info"}>
        {deliveries > 0 ? "Received" : "Waiting"}
      </StatusPill>
      <span className="text-ink">{webhookStatusText(webhook)}</span>
      {deliveries > 0 && (
        <span className="text-ink-muted">
          {deliveries === 1 ? "1 delivery" : `${deliveries} deliveries`}
        </span>
      )}
    </div>
    {hook.error ? (
      <Alert variant="error">{hook.error.message}</Alert>
    ) : !hook.data ? (
      <span>Loading callback…</span>
    ) : (
      <>
        <span>POST a unique event ID and this subject to the callback URL. Use the token as a bearer token.</span>
        <code className="break-all">{JSON.stringify({id:"event-1",subject:hook.data.subject,event:"changed"})}</code>
        <div className="flex flex-wrap gap-1">
          <Button size="sm" variant="secondary" onClick={()=>copy(hook.data.url)}>Copy URL</Button>
          <Button size="sm" variant="secondary" onClick={()=>copy(hook.data.token)}>Copy token</Button>
        </div>
      </>
    )}
  </div>;
}

function WatchingSection() {
  const { ws } = useSession();
  const qc = useQueryClient();
  const [scopeFilter, setScopeFilter] = useState<"all" | "active" | "paused" | "stopped">("all");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [form, setForm] = useState<WatchFormState | null>(null);

  const watchesQ = useQuery({
    queryKey: ["watches", ws.id, scopeFilter],
    queryFn: () => api.watchList(ws.id, { state: scopeFilter }),
    refetchInterval: 30_000,
  });
  const sourcesQ = useQuery({
    queryKey: ["watch-sources", ws.id, form?.source],
    queryFn: () => api.watchSources(ws.id, {source: form?.source}),
    enabled: form?.source === "mcp" || form?.source === "composio",
  });

  const setStateMut = useMutation({
    mutationFn: (input: { id: string; expected_revision: number; action: "pause" | "resume" | "stop" | "retry" }) =>
      api.watchSetState(ws.id, input),
    onSuccess: (_r, vars) => {
      const verb = vars.action === "pause" ? "Paused" : vars.action === "resume" ? "Resumed" : vars.action === "stop" ? "Stopped" : "Retrying";
      toast(verb);
      qc.invalidateQueries({ queryKey: ["watches", ws.id] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const upsertMut = useMutation({
    mutationFn: (f: WatchFormState) => {
      const interval = Math.max(1, Math.round(Number(f.intervalMinutes) || 15));
      const deadlineIso = f.deadline ? new Date(f.deadline).toISOString() : undefined;
      const list = (text:string) => text.split(",").map(s=>s.trim()).filter(Boolean);
      const original = watchesQ.data?.watches.find(w=>w.id===f.id);
      const config: WatchConfig = {
        ...(original?.source===f.source ? {arguments: original.config.arguments as WatchConfig["arguments"]} : {}),
        delivery: f.webhook ? "webhook" : "auto",
        ...(f.resourceUri ? {fields:list(f.fields)} : {}),
        ...(f.aliases ? {aliases:list(f.aliases)} : {}),
        subject: f.subject.trim(),
        condition: f.condition.trim(),
        mode: f.source === "local" ? "deadline" : f.mode,
        intervalMinutes: f.source === "digest" ? 1440 : interval,
        ...(deadlineIso ? { deadline: deadlineIso } : {}),
        ...(f.source === "mcp" && f.serverId ? { serverId: f.serverId } : {}),
        ...(f.source === "mcp" && f.tool ? { tool: f.tool.trim() } : {}),
        ...(f.source === "mcp" && f.resourceUri ? { resourceUri: f.resourceUri.trim() } : {}),
        ...(f.source === "composio" && f.accountId ? { accountId: f.accountId } : {}),
        ...(f.source === "composio" && f.tool ? { tool: f.tool.trim() } : {}),
      };
      return api.watchUpsert(ws.id, {
        ...(f.id ? { id: f.id, expected_revision: f.expectedRevision } : {}),
        title: f.title.trim(),
        source: f.source,
        config,
      });
    },
    onSuccess: (r) => {
      toast(r.created ? "Watch created" : "Watch updated");
      setForm(null);
      qc.invalidateQueries({ queryKey: ["watches", ws.id] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const watches = watchesQ.data?.watches ?? [];
  const sources = sourcesQ.data?.sources ?? [];

  return (
    <section aria-label="Watching" className="mt-6 flex flex-col gap-3 border-t border-line pt-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Eye className="h-4 w-4 text-ink-muted" aria-hidden />
          <h3 className="m-0 text-sm font-semibold text-ink">Watching</h3>
        </div>
        <Button size="sm" variant="secondary" onClick={() => setForm(form ? null : emptyWatchForm())}>
          <Plus className="mr-1 h-3.5 w-3.5" aria-hidden />
          {form ? "Close" : "New watch"}
        </Button>
      </div>

      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filter watches">
        {(["all", "active", "paused", "stopped"] as const).map((st) => (
          <button
            key={st}
            type="button"
            onClick={() => setScopeFilter(st)}
            aria-pressed={scopeFilter === st}
            className={cn(
              "rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
              scopeFilter === st ? "bg-ink text-panel" : "bg-well text-ink-muted hover:text-ink",
            )}
          >
            {st[0]!.toUpperCase() + st.slice(1)}
          </button>
        ))}
      </div>

      {form && (
        <form
          className="flex flex-col gap-2.5 rounded-xl bg-well p-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!form.title.trim() || !form.subject.trim() || !form.condition.trim()) {
              toast.error("Title, subject, and condition are required.");
              return;
            }
            upsertMut.mutate(form);
          }}
        >
          <div className="text-xs font-semibold text-ink">{form.id ? "Edit watch" : "New watch"}</div>
          <label className="flex flex-col gap-1 text-xs text-ink-muted">
            Source
            <select
              className="agent-select"
              value={form.source}
              onChange={(e) => {
                const src = e.target.value as WatchUserSource;
                const match = sources.find((s) => s.source === src && s.available);
                setForm({
                  ...form,
                  source: src,
                  webhook: false, resourceUri: "", fields:"", aliases:"",
                  serverId: match?.serverId ?? "",
                  accountId: match?.accountId ?? "",
                  tool: match?.tools?.[0] ?? "",
                  mode: src === "local" ? "deadline" : form.mode,
                  intervalMinutes: String(match?.defaultIntervalMinutes ?? (src === "digest" ? 1440 : 15)),
                });
              }}
            >
              <option value="local">Local reminder / deadline</option>
              <option value="digest">Daily digest</option>
              <option value="mcp">MCP server</option>
              <option value="composio">Composio (Gmail / app)</option>
            </select>
          </label>
          {sources.filter((s) => s.source === form.source && !s.available && s.onDemandReason).map((s, i) => (
            <div key={i} className="text-xs text-ink-faint">{s.onDemandReason}</div>
          ))}
          <datalist id="compatible-tools">{sources.filter(s=>s.serverId===form.serverId || s.accountId===form.accountId).flatMap(s=>s.tools ?? []).map(t=><option key={t} value={t}/>)}</datalist>
          {form.source === "mcp" && (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs text-ink-muted">
                MCP server
                <select
                  className="agent-select"
                  required
                  value={form.serverId}
                  onChange={(e) => setForm({ ...form, serverId: e.target.value })}
                >
                  <option value="">Select server…</option>
                  {sources.filter((s) => s.source === "mcp" && s.serverId).map((s) => (
                    <option key={s.serverId} value={s.serverId}>{s.label}</option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-xs text-ink-muted">
                Tool or resource URI
                <Input
                  list="compatible-tools" required
                  placeholder="tool name or resource://..."
                  value={form.resourceUri || form.tool}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v.includes("://")) setForm({ ...form, resourceUri: v, tool: "" });
                    else setForm({ ...form, tool: v, resourceUri: "" });
                  }}
                />
              </label>
            </div>
          )}
          {form.source === "composio" && (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs text-ink-muted">
                Account
                <select
                  className="agent-select"
                  required
                  value={form.accountId}
                  onChange={(e) => setForm({ ...form, accountId: e.target.value, tool: sources.find(s=>s.accountId===e.target.value)?.tools?.[0] ?? "" })}
                >
                  <option value="">Select account…</option>
                  {sources.filter((s) => s.source === "composio" && s.accountId).map((s) => (
                    <option key={s.accountId} value={s.accountId}>{s.label}</option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-xs text-ink-muted">
                Tool
                <Input
                  list="compatible-tools" required
                  placeholder="GMAIL_FETCH_MESSAGE_BY_THREAD_ID"
                  value={form.tool}
                  onChange={(e) => setForm({ ...form, tool: e.target.value })}
                />
              </label>
            </div>
          )}
          <label className="flex flex-col gap-1 text-xs text-ink-muted">
            Title
            <Input
              placeholder="Alex's proposal"
              value={form.title}
              onChange={(e) => setForm({ ...form, title: e.target.value })}
              required
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-ink-muted">
            Subject
            <Input
              placeholder="Proposal thread 42"
              value={form.subject}
              onChange={(e) => setForm({ ...form, subject: e.target.value })}
              required
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-ink-muted">
            Condition
            <Input
              placeholder="Follow up Friday if no reply"
              value={form.condition}
              onChange={(e) => setForm({ ...form, condition: e.target.value })}
              required
            />
          </label>
          {form.source === "mcp" && form.resourceUri && <label className="flex flex-col gap-1 text-xs text-ink-muted">
            Resource fields, separated by commas
            <Input required value={form.fields} onChange={e=>setForm({...form,fields:e.target.value})} />
          </label>}
          {(form.source==="mcp" || form.source==="composio") && !form.resourceUri && <label className="flex flex-col gap-1 text-xs text-ink-muted">
            Your sending addresses, separated by commas
            <Input value={form.aliases} onChange={e=>setForm({...form,aliases:e.target.value})} />
          </label>}
          {form.source !== "digest" && <label className="flex items-center gap-2 text-xs text-ink">
            <input type="checkbox" checked={form.webhook} onChange={e=>setForm({...form,webhook:e.target.checked,mode:"continuous"})} />
            Start on webhook events
          </label>}
          {form.webhook && <p className="m-0 text-xs text-ink-muted">After saving, open this watch to copy the callback URL and token. Checks start when a sender posts an event.</p>}
          <div className="flex flex-wrap gap-2 [&_input]:max-w-full [&_label]:min-w-0">
            {(form.source==="mcp" || form.source==="composio") && !form.webhook && <>
            <label className="flex flex-col gap-1 text-xs text-ink-muted">
              Mode
              <select
                className="agent-select"
                value={form.mode}

                onChange={(e) => setForm({ ...form, mode: e.target.value as WatchMode })}
              >
                <option value="continuous">Continuous</option>
                <option value="deadline">Deadline only</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs text-ink-muted">
              Interval (min)
              <Input
                type="number"
                min={1}
                disabled={form.mode === "deadline"}
                value={form.intervalMinutes}
                onChange={(e) => setForm({ ...form, intervalMinutes: e.target.value })}
              />
            </label>
            </>}
            <label className="flex flex-col gap-1 text-xs text-ink-muted">
              {form.source === "digest" ? "First brief" : "Deadline"}
              <Input
                type="datetime-local"
                required={form.mode === "deadline" && !form.webhook && form.source !== "local"}
                value={form.deadline}
                onChange={(e) => setForm({ ...form, deadline: e.target.value })}
              />
            </label>
          </div>
          <div className="flex items-center justify-end gap-2 pt-1">
            <Button type="button" size="sm" variant="ghost" onClick={() => setForm(null)}>Cancel</Button>
            <Button type="submit" size="sm" disabled={upsertMut.isPending}>
              {form.id ? "Save watch" : "Create watch"}
            </Button>
          </div>
        </form>
      )}

      {watchesQ.isLoading ? (
        <Rows n={2} />
      ) : watchesQ.isError ? (
        <Alert variant="error">Couldn't load watches: {(watchesQ.error as Error).message}</Alert>
      ) : !watches.length ? (
        <EmptyState>Nothing being watched yet. Add a watch to monitor replies, deadlines, or daily commitments.</EmptyState>
      ) : (
        <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
          {watches.map((w) => {
            const open = expandedId === w.id;
            const st = watchStatusMeta(w);
            const cfg = (w.config ?? {}) as Partial<WatchConfig>;
            const isWebhook = cfg.delivery === "webhook";
            const lastChecked = w.lastCheckedAt ? relative(w.lastCheckedAt) : "Waiting for first check";
            const nextText = w.state !== "active" ? "" : w.lastError
              ? w.lastError
              : w.subscription === "live"
                ? w.nextCheckAt && cfg.deadline ? `Live updates. Next check ${nextCheckText(w.nextCheckAt, ws.timezone)}` : "Live updates"
              : w.subscription === "fallback"
                ? w.nextCheckAt ? `Reconnecting live updates. Next check ${nextCheckText(w.nextCheckAt, ws.timezone)}` : "Reconnecting live updates"
              : w.nextCheckAt
                ? `Next check ${nextCheckText(w.nextCheckAt, ws.timezone)}`
                : isWebhook
                  ? webhookStatusText(w.webhook)
                  : cfg.condition ?? "";
            return (
              <li key={w.id} className="py-2.5">
                <button
                  type="button"
                  onClick={() => setExpandedId(open ? null : w.id)}
                  aria-expanded={open}
                  className="flex w-full min-w-0 flex-col gap-1 text-left sm:flex-row sm:items-center sm:justify-between"
                >
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 text-ink-muted transition-transform", open && "rotate-90")} aria-hidden />
                    <span className="truncate text-sm font-medium text-ink">{w.title}</span>
                    <StatusPill role={st.role}>{st.label}</StatusPill>
                    <span className="text-xs text-ink-faint">{w.source}</span>
                  </span>
                  <span className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-0.5 pl-5 text-xs text-ink-muted sm:pl-0">
                    <span>{lastChecked}</span>
                    {nextText && <span className="max-w-full truncate text-ink">{nextText}</span>}
                  </span>
                </button>

                {open && (
                  <div className="mt-2.5 flex flex-col gap-2.5 rounded-xl bg-well p-3 text-xs">
                    {cfg.condition && (
                      <div><span className="text-ink-muted">Condition: </span><span className="text-ink">{cfg.condition}</span></div>
                    )}
                    {cfg.subject && (
                      <div><span className="text-ink-muted">Subject: </span><span className="text-ink">{cfg.subject}</span></div>
                    )}
                    {cfg.deadline && (
                      <div><span className="text-ink-muted">Deadline </span><span className="text-ink">{whenText(cfg.deadline, ws.timezone)}</span></div>
                    )}
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-ink-muted">
                      <span>Checks: <strong className="text-ink">{w.checks}</strong></span>
                      <span>Requests: <strong className="text-ink">{w.requests}</strong></span>
                      <span>Turns: <strong className="text-ink">{w.turns}</strong></span>
                      {!isWebhook && cfg.mode !== "deadline" && cfg.intervalMinutes != null && <span>Every {minutesWord(cfg.intervalMinutes)}</span>}
                    </div>
                    {isWebhook && <HookDetails id={w.id} webhook={w.webhook} />}
                    {w.lastError && (
                      <div className="text-danger">Last error: {w.lastError}</div>
                    )}
                    {w.work && (
                      <div className="flex flex-col gap-1 border-t border-line pt-2">
                        <div className="text-ink-muted">
                          Latest work ({w.work.status}, rev {w.work.revision}): <span className="text-ink">{w.work.reason}</span>
                        </div>
                        {w.work.evidence != null && (
                          <pre className="m-0 max-h-28 overflow-auto rounded-lg bg-panel p-2 text-[11px] text-ink-muted">
                            {typeof w.work.evidence === "string" ? w.work.evidence : JSON.stringify(w.work.evidence, null, 2)}
                          </pre>
                        )}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      {w.work?.status === "attention" && (
                        <Button
                          size="sm"
                          disabled={setStateMut.isPending}
                          onClick={() => setStateMut.mutate({ id: w.id, expected_revision: w.revision, action: "retry" })}
                        >
                          <RotateCcw className="mr-1 h-3 w-3" aria-hidden />
                          Try again
                        </Button>
                      )}
                      {w.state === "active" && (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={setStateMut.isPending}
                          onClick={() => setStateMut.mutate({ id: w.id, expected_revision: w.revision, action: "pause" })}
                        >
                          <Pause className="mr-1 h-3 w-3" aria-hidden />
                          Pause
                        </Button>
                      )}
                      {(w.state === "paused" || w.state === "stopped") && (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={setStateMut.isPending}
                          onClick={() => setStateMut.mutate({ id: w.id, expected_revision: w.revision, action: "resume" })}
                        >
                          <Play className="mr-1 h-3 w-3" aria-hidden />
                          Resume
                        </Button>
                      )}
                      {w.state !== "stopped" && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={setStateMut.isPending}
                          onClick={() => setStateMut.mutate({ id: w.id, expected_revision: w.revision, action: "stop" })}
                        >
                          <Square className="mr-1 h-3 w-3" aria-hidden />
                          Stop
                        </Button>
                      )}
                      {isUserSource(w.source) && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setForm(formFromWatch(w))}
                        >
                          Edit
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

// --------------------------------------------------------------------------------------------- skills

function Skills({ open, setOpen }: OpenRow) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const rt = useQuery({ queryKey: ["runtime", ws.id], queryFn: () => api.runtime(ws.id) });
  const list = useQuery({ queryKey: ["agent-skills", ws.id], queryFn: () => api.agentSkills(ws.id) });
  const [filter, setFilter] = useState("");
  const canToggle = can(rt.data, "skills", "toggle") && isAdminRole(ws.role);
  const canRead = can(rt.data, "skills", "get");
  const toggle = useMutation({
    mutationFn: ({ id, on }: { id: string; on: boolean }) => api.toggleSkill(ws.id, id, on),
    // The switch moves at once (a read in flight can't flip it back); a refusal puts it back and says Talon's own sentence.
    onMutate: async ({ id, on }) => {
      await qc.cancelQueries({ queryKey: ["agent-skills", ws.id] });
      qc.setQueryData<{ skills: SkillInfo[] }>(["agent-skills", ws.id], (d) => d && { skills: d.skills.map((s) => (s.id === id ? { ...s, enabled: on } : s)) });
    },
    // Here, not on mutate(): every toggle gets its own Undo, not only the last of several quick ones.
    onSuccess: (_r, { id, on }) => toast(on ? `${id} on from the next message` : `${id} off from the next message`, { duration: 5000, action: { label: "Undo", onClick: () => toggle.mutate({ id, on: !on }) } }),
    onError: (e: Error) => toast.error(e.message),
    onSettled: () => qc.invalidateQueries({ queryKey: ["agent-skills", ws.id] }),
  });
  // On first: enabled first, then by name. The order is kept from then on, so a row doesn't jump away as its switch flips.
  const order = useRef<string[] | null>(null);
  if (list.data && !order.current) order.current = [...list.data.skills].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name)).map((s) => s.id);
  if (list.isLoading) return <Rows />;
  if (list.error) return <Alert variant="error">Couldn't read the skills: {(list.error as Error).message}</Alert>;
  const rank = (id: string) => { const i = order.current?.indexOf(id) ?? -1; return i < 0 ? Infinity : i; };
  const all = [...(list.data?.skills ?? [])].sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name));
  if (!all.length) return <EmptyState>No skills yet. Your agent saves one when it learns a repeatable job.</EmptyState>;
  const q = filter.trim().toLowerCase();
  const shown = q ? all.filter((s) => (s.name + " " + s.description).toLowerCase().includes(q)) : all;
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-[13px] text-ink-muted">{all.length} {all.length === 1 ? "skill" : "skills"}, {all.filter((s) => s.enabled).length} on</p>
      {all.length > 15 && <SearchBox value={filter} onChange={setFilter} label="Filter skills" />}
      {!canToggle && <p className="m-0 text-[13px] text-ink-faint">{isAdminRole(ws.role) ? "This connection can read the agent's settings but not change them." : "Only owners and admins can turn skills on or off."}</p>}
      <ul className="agent-list">
        {shown.map((s) => (
          <li key={s.id} className="agent-row">
            <div className="agent-row-main">
              <button type="button" className="agent-row-head" aria-expanded={canRead ? open === s.id : undefined} disabled={!canRead}
                onClick={() => setOpen(open === s.id ? null : s.id)}>
                {canRead && <ChevronRight size={14} aria-hidden className="agent-chevron" />}
                <span className="min-w-0">
                  <span className={cn("block font-semibold", !s.enabled && "text-ink-muted")}>{s.name}</span>
                  <span className="line-clamp-2 block text-[13px] text-ink-muted">{s.description}</span>
                </span>
              </button>
              {canToggle ? <Switch aria-label={`${s.name} on`} checked={s.enabled} onCheckedChange={(on) => toggle.mutate({ id: s.id, on })} /> : <span className="shrink-0 text-[12.5px] text-ink-faint">{s.enabled ? "On" : "Off"}</span>}
            </div>
            {open === s.id && <SkillText id={s.id} />}
          </li>
        ))}
      </ul>
      {!shown.length && <p className="m-0 text-sm text-ink-muted">No skill matches "{filter}".</p>}
      {!canRead && <p className="m-0 text-[12.5px] text-ink-faint">Skill text is readable when Talon runs on this server.</p>}
      <button type="button" className="agent-link self-start text-[13px]" onClick={() => void draftForAgent("Write a skill for ")}>Ask your agent to write a skill</button>
    </div>
  );
}

function SkillText({ id }: { id: string }) {
  const { ws } = useSession();
  const q = useQuery({ queryKey: ["agent-skill", ws.id, id], queryFn: () => api.agentSkill(ws.id, id) });
  return (
    <div className="agent-detail">
      {q.isLoading ? <Skeleton className="h-16 w-full" /> : q.error ? <p className="m-0 text-sm text-danger-ink">{(q.error as Error).message}</p> : (
        <>
          {q.data!.skill.body ? <div className="agent-md"><MarkdownText text={q.data!.skill.body} /></div> : <p className="m-0 text-sm text-ink-muted">This skill has no text.</p>}
          {q.data!.skill.files.length > 0 && (
            <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-ink-muted"><FileText size={13} aria-hidden />Bundled: {q.data!.skill.files.join(", ")}</p>
          )}
        </>
      )}
    </div>
  );
}

function SearchBox({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <div className="relative max-w-[420px]">
      <Search size={15} aria-hidden className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-faint" />
      <Input aria-label={label} placeholder={label} value={value} onChange={(e) => onChange(e.target.value)} className="h-9 pl-9 text-sm" />
    </div>
  );
}

// --------------------------------------------------------------------------------------------- memory

const KINDS = [
  { value: "", label: "Everything" }, { value: "directive", label: "Instructions" }, { value: "fact", label: "Facts" }, { value: "state", label: "State" },
  { value: "episode", label: "Episodes" }, { value: "relationship", label: "Relationships" }, { value: "reflection", label: "Reflections" },
];
/** Where a memory came from, in words (Talon's trust levels). */
const TRUST: Record<string, string> = { operator: "You told the agent", agent: "The agent concluded it", user_claim: "Someone said this about themselves", group_chat: "Overheard in a group chat" };
const OPS: Record<string, string> = { assert: "Added", supersede: "Replaced", drop: "Forgotten", merge: "Merged", pin: "Pinned", unpin: "Unpinned", replace_state: "Updated" };
const confidenceWord = (c?: number) => (c == null ? null : c >= 0.8 ? "high" : c >= 0.5 ? "medium" : "low");
const shortDate = (iso: string) => new Date(iso).toLocaleDateString([], { day: "numeric", month: "short" });

function Memory({ open, setOpen }: OpenRow) {
  const { ws } = useSession();
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [kind, setKind] = useState("");
  useEffect(() => { const t = setTimeout(() => setQ(text.trim()), 250); return () => clearTimeout(t); }, [text]);
  const list = useQuery({ queryKey: ["agent-memory", ws.id, q, kind], queryFn: () => api.agentMemory(ws.id, { q, kind }), placeholderData: keepPreviousData });
  const kindId = useId();
  const items = list.data?.items ?? [];
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-[200px] max-w-[420px] flex-1"><SearchBox value={text} onChange={setText} label="Search what your agent knows" /></div>
        <label htmlFor={kindId} className="sr-only">Kind</label>
        <select id={kindId} className="agent-select" value={kind} onChange={(e) => setKind(e.target.value)}>
          {KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
        </select>
      </div>
      <p className="m-0 text-[12.5px] text-ink-faint">Read-only: your agent keeps its own memory. To change something, ask it.</p>
      {list.isLoading ? <Rows /> : list.error ? <Alert variant="error">Couldn't read the memory: {(list.error as Error).message}</Alert> : !items.length ? (
        <EmptyState>{q ? `Nothing about "${q}".` : kind ? "Nothing of this kind yet." : "Your agent has not saved anything yet."}</EmptyState>
      ) : (
        <ul className={cn("agent-list", list.isFetching && "opacity-70")}>
          {items.map((m) => (
            <li key={m.id} className="agent-row">
              <button type="button" className="agent-row-head" aria-expanded={open === m.id} onClick={() => setOpen(open === m.id ? null : m.id)}>
                <ChevronRight size={14} aria-hidden className="agent-chevron" />
                <span className="min-w-0">
                  <span className="line-clamp-3 block">{m.text}</span>
                  <MemoryMeta m={m} />
                </span>
              </button>
              {open === m.id && <MemoryWhy item={m} />}
            </li>
          ))}
        </ul>
      )}
      {items.length >= 100 && <p className="m-0 text-[12.5px] text-ink-faint">Showing the first 100. Search to narrow.</p>}
    </div>
  );
}

function MemoryMeta({ m }: { m: MemoryItem }) {
  const bits = [m.subject, m.kind && (KINDS.find((k) => k.value === m.kind)?.label.replace(/s$/, "") ?? m.kind), m.lastSeenAt && `seen ${relative(m.lastSeenAt)}`].filter(Boolean);
  return (
    <span className="mt-0.5 flex items-center gap-1.5 text-[12.5px] text-ink-muted">
      {m.pinned && <Pin size={12} aria-label="Pinned" />}
      {bits.join(" · ")}
    </span>
  );
}

function MemoryWhy({ item }: { item: MemoryItem }) {
  const { ws } = useSession();
  const q = useQuery({ queryKey: ["agent-memory-why", ws.id, item.id], queryFn: () => api.agentMemoryWhy(ws.id, item.id) });
  const conf = confidenceWord(item.confidence);
  return (
    <div className="agent-detail">
      <dl className="agent-why">
        {item.trust && <><dt>Came from</dt><dd>{TRUST[item.trust] ?? item.trust}</dd></>}
        {conf && <><dt>Confidence</dt><dd>{conf[0]!.toUpperCase() + conf.slice(1)}</dd></>}
        {item.hits != null && <><dt>Used</dt><dd>{item.hits === 0 ? "Not yet" : item.hits === 1 ? "Once" : `${item.hits} times`}</dd></>}
        <dt>History</dt>
        <dd>
          {q.isLoading ? <Skeleton className="h-4 w-40" /> : q.error ? <span className="text-ink-muted">Couldn't read it</span> : (
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
              {q.data!.history.map((h, i) => <li key={i}>{OPS[h.op] ?? h.op} {h.at ? shortDate(h.at) : ""}{h.reason ? <span className="text-ink-muted">: {h.reason}</span> : null}</li>)}
            </ul>
          )}
        </dd>
      </dl>
      <button type="button" className="agent-link self-start text-[13px]"
        onClick={() => void draftForAgent(`Please forget or correct this memory: "${item.text}"`)}>Ask your agent to forget or correct this</button>
    </div>
  );
}

// --------------------------------------------------------------------------------------------- activity

function RunGlyph({ kind }: { kind: AgentRun["kind"] }) {
  const Icon = kind === "heartbeat" ? HeartPulse : kind === "dream" ? Moon : Workflow;
  return <Icon size={15} aria-hidden className="shrink-0 text-ink-muted" />;
}
const RUN_WORD: Record<AgentRun["kind"], string> = { heartbeat: "Heartbeat", cron: "Scheduled job", dream: "Memory" };

function Activity({ open, setOpen }: OpenRow) {
  const { ws } = useSession();
  const rt = useQuery({ queryKey: ["runtime", ws.id], queryFn: () => api.runtime(ws.id) });
  const q = useQuery({ queryKey: ["agent-activity", ws.id], queryFn: () => api.agentActivity(ws.id), refetchInterval: 30_000 });
  const [showLog, setShowLog] = useState(false);
  const canRead = can(rt.data, "activity", "transcript");
  if (q.isLoading) return <Rows />;
  if (q.error) return <Alert variant="error">{(q.error as ApiError).status === 403 ? "Only owners and admins can read the agent's log." : `Couldn't read the log: ${(q.error as Error).message}`}</Alert>;
  const runs = q.data!.runs;
  const days = new Map<string, AgentRun[]>();
  for (const r of runs) {
    const d = new Date(r.startedAt).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
    days.set(d, [...(days.get(d) ?? []), r]);
  }
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <p className="m-0 text-[12.5px] text-ink-faint">Background runs from your agent's recent log (best effort; the log below shows everything).</p>
        <Button size="sm" variant="ghost" onClick={() => void q.refetch()} disabled={q.isFetching} aria-label="Refresh"><RefreshCw size={14} aria-hidden className={q.isFetching ? "animate-spin" : ""} /></Button>
      </div>
      {!runs.length ? <EmptyState>No background runs in the recent log.</EmptyState> : [...days].map(([day, list]) => (
        <section key={day} className="flex flex-col gap-1.5" aria-label={day}>
          <h2 className="m-0 text-[12.5px] font-semibold text-ink-muted">{day}</h2>
          <ul className="agent-list">
            {list.map((r) => (
              <li key={r.id} className="agent-row">
                <div className="agent-row-main">
                  <button type="button" className="agent-row-head" aria-expanded={r.transcript && canRead ? open === r.id : undefined} disabled={!(r.transcript && canRead)}
                    onClick={() => setOpen(open === r.id ? null : r.id)}>
                    <RunGlyph kind={r.kind} />
                    <span className="min-w-0">
                      <span className="block"><span className="font-semibold">{r.label}</span>{r.kind === "cron" && <span className="text-ink-muted"> · {RUN_WORD.cron}</span>}</span>
                      <span className="block text-[12.5px] text-ink-muted">
                        {clock(r.startedAt)}{r.endedAt ? ` · ${duration(Date.parse(r.endedAt) - Date.parse(r.startedAt))}` : ""}{r.transcript && canRead ? " · transcript" : ""}
                      </span>
                      {r.error && <span className="mt-0.5 line-clamp-2 block text-[12.5px] text-danger-ink">{r.error}</span>}
                    </span>
                  </button>
                  {r.status === "failed" ? <StatusPill role="danger">Failed</StatusPill> : r.status === "running" ? <StatusPill role="info">Running</StatusPill> : null}
                </div>
                {open === r.id && r.transcript && <RunDetail run={r} />}
              </li>
            ))}
          </ul>
        </section>
      ))}
      <div className="flex flex-col gap-2">
        <button type="button" className="agent-link agent-disclosure self-start text-[13px] font-semibold" aria-expanded={showLog} onClick={() => setShowLog((v) => !v)}>
          <ChevronRight size={14} aria-hidden className="agent-chevron" />{showLog ? "Hide log" : "Show log"}
        </button>
        {showLog && <Log entries={q.data!.entries} />}
      </div>
    </div>
  );
}

/** A run in plain words first; Talon's own transcript (its prompt, tool calls) only on request (unslop review). */
function RunDetail({ run }: { run: AgentRun }) {
  const [full, setFull] = useState(false);
  return (
    <div className="agent-detail">
      <p className="m-0 text-[13px] text-ink-muted">
        {RUN_WORD[run.kind]} {run.status === "failed" ? "failed" : run.status === "running" ? "is running" : "finished"}
        {run.endedAt ? ` after ${duration(Date.parse(run.endedAt) - Date.parse(run.startedAt))}` : ""}{run.error ? `: ${run.error}` : "."}
      </p>
      <button type="button" className="agent-link agent-disclosure self-start text-[13px]" aria-expanded={full} onClick={() => setFull((v) => !v)}>
        <ChevronRight size={14} aria-hidden className="agent-chevron" />{full ? "Hide the full transcript" : "Show the full transcript"}
      </button>
      {full && <Transcript refId={run.transcript!} />}
    </div>
  );
}

function Transcript({ refId }: { refId: string }) {
  const { ws } = useSession();
  const q = useQuery({ queryKey: ["agent-transcript", ws.id, refId], queryFn: () => api.runTranscript(ws.id, refId) });
  return (
    <div className="agent-detail">
      {q.isLoading ? <Skeleton className="h-16 w-full" /> : q.error ? <p className="m-0 text-sm text-danger-ink">{(q.error as Error).message}</p> : <div className="agent-md"><MarkdownText text={q.data!.text} /></div>}
    </div>
  );
}

function Log({ entries }: { entries: ActivityEntry[] }) {
  const [all, setAll] = useState(false);
  const [source, setSource] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const sources = useMemo(() => [...new Set(entries.map((e) => e.source).filter((s): s is string => !!s))].sort(), [entries]);
  // The same line again and again (Talon repeats a warning on every check) is one row with a count, at its newest time.
  const shown = useMemo(() => {
    const rows = new Map<string, ActivityEntry & { count: number }>();
    for (const e of entries) {
      if (!((all || e.level === "warn" || e.level === "error") && (!source || e.source === source))) continue;
      const key = `${e.level} ${e.source ?? ""} ${e.text}`;
      const row = rows.get(key);
      if (row) row.count++; else rows.set(key, { ...e, count: 1 });
    }
    return [...rows.values()];
  }, [entries, all, source]);
  const srcId = useId();
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedTabs label="Log level" idPrefix="agent-log-level" value={all ? "all" : "problems"} items={[{ value: "problems", label: "Warnings and errors" }, { value: "all", label: "All" }]} onChange={(v) => setAll(v === "all")} />
        <label htmlFor={srcId} className="sr-only">Part of the agent</label>
        <select id={srcId} className="agent-select" value={source} onChange={(e) => setSource(e.target.value)}>
          <option value="">Every part</option>
          {sources.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </div>
      {!shown.length ? <p className="m-0 text-sm text-ink-muted">{all ? "The log is empty." : "No warnings or errors in the recent log."}</p> : (
        <ul className="agent-log">
          {shown.slice(0, 300).map((e) => (
            <li key={e.id}>
              <button type="button" className="agent-log-line" aria-expanded={open === e.id} onClick={() => setOpen(open === e.id ? null : e.id)}>
                <time dateTime={e.at} className="tabular-nums text-ink-faint">{clock(e.at)}</time>
                {e.level === "error" ? <CircleAlert size={13} aria-label="Error" className="mt-[3px] shrink-0 text-danger-ink" /> : e.level === "warn" ? <Clock3 size={13} aria-label="Warning" className="mt-[3px] shrink-0 text-warn" /> : <span className="w-[13px] shrink-0" />}
                <span className="min-w-0 [overflow-wrap:anywhere]">{e.source && <span className="text-ink-muted">{e.source} · </span>}{e.text}</span>
                {e.count > 1 && <span className="agent-log-count" aria-label={`${e.count} times`}>×{e.count}</span>}
              </button>
              {open === e.id && (
                <div className="agent-log-open">
                  {e.detail && <pre className="agent-pre">{e.detail}</pre>}
                  <CopyButton size="sm" variant="ghost" content={`${e.at} ${e.level}${e.source ? ` ${e.source}` : ""} ${e.text}${e.detail ? `\n${e.detail}` : ""}`} aria-label="Copy this line" />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {shown.length > 300 && <p className="m-0 text-[12.5px] text-ink-faint">Showing the newest 300 lines.</p>}
    </div>
  );
}
