import { useEffect, useId, useMemo, useRef, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronRight, CircleAlert, Clock3, FileText, HeartPulse, Moon, Pin, RefreshCw, Search, Workflow } from "lucide-react";
import { Alert, Button, CopyButton, EmptyState, Input, SegmentedTabs, Skeleton, Switch, cn, toast } from "@dayline/ui";
import type { ActivityEntry, AgentRun, MemoryItem, SkillInfo } from "@dayline/contracts";
import { ApiError, api, can, type AgentStatus } from "../lib/api";
import { useSession } from "../lib/session";
import { relative } from "../lib/time";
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
      <div className="drawer-body agent-page" id="agent-panel" role="tabpanel" aria-labelledby={`agent-tab-${tab}`}>
        {rt.isLoading ? <Rows /> : !rt.data?.configured ? (
          <EmptyState action={<Link to="/settings" className="font-semibold">Connect one in Settings</Link>}>No agent connected.</EmptyState>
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
      <Fact label="Last error">
        {status.lastError ? (
          <button type="button" className="agent-link text-left" onClick={() => onTab("activity")}>
            <span className="line-clamp-2">{status.lastError.text}</span>
            <span className="text-ink-muted">{relative(status.lastError.at)}{status.lastError.source ? ` · ${status.lastError.source}` : ""}</span>
          </button>
        ) : <span className="text-ink-muted">{status.logRead ? "No errors in the recent log" : hidden}</span>}
      </Fact>
    </dl>
  );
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
        <span className="text-[12.5px] text-ink-faint">When this is on, your agent wakes by itself, checks its goals and posts what it finds to your Inbox.</span>
      </span>
    </Fact>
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
