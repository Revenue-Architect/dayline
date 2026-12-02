import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Bot, X } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { Alert, Button, Field, Input, MenuItem, Morph, SegmentedTabs, Switch, Textarea, chipClass, cn } from "@dayline/ui";
import { api } from "../lib/api";
import { fromDatetimeLocal, shortWhen, startOfDate, toDatetimeLocal } from "../lib/time";
import { useSession } from "../lib/session";
import { useAgentOffline } from "./AgentState";

export interface TaskValues {
  title: string;
  notes: string;
  dueAt: string | null;
  /** Due on the date with no time (plan 2026-11-29 D2). */
  dueAllDay: boolean;
  reminderAt: string | null;
  priority: 1 | 2 | 3 | null;
  tags: string[];
  assignee: "person" | "agent";
  /** When the work is planned, and for how long (spec 2026-12-01 §3.0): separate from the due date. */
  plannedAt: string | null;
  estimateMinutes: number | null;
  /** An RRULE, or null for no repeat. */
  recurrence: string | null;
  waitingOn: string | null;
  /** Tasks this one now waits on, and ones it no longer does, against what the form opened with (an existing task only). */
  blockedByAdd?: string[];
  blockedByRemove?: string[];
}

export interface Blocker { id: string; title: string; done: boolean }

/** The repeats a person picks from; an agent's own rule shows as Custom and is kept as it is. */
const REPEATS = [
  { value: "", label: "Never" },
  { value: "FREQ=DAILY", label: "Daily" },
  { value: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", label: "Weekdays" },
  { value: "FREQ=WEEKLY", label: "Weekly" },
  { value: "FREQ=WEEKLY;INTERVAL=2", label: "Every 2 weeks" },
  { value: "FREQ=MONTHLY", label: "Monthly" },
  { value: "FREQ=YEARLY", label: "Yearly" },
] as const;
const WEEKDAY: Record<string, string> = { MO: "Monday", TU: "Tuesday", WE: "Wednesday", TH: "Thursday", FR: "Friday", SA: "Saturday", SU: "Sunday" };
/** A rule in words: the picker's own names, "Weekly on Monday" / "Every 2 weeks on Monday" for one day, else "Custom". */
export const repeatLabel = (rule: string | null) => {
  if (!rule) return "Never";
  const known = REPEATS.find((r) => r.value === rule)?.label;
  if (known) return known;
  const m = /^FREQ=WEEKLY(;INTERVAL=2)?;BYDAY=(MO|TU|WE|TH|FR|SA|SU)$/.exec(rule);
  return m ? `${m[1] ? "Every 2 weeks" : "Weekly"} on ${WEEKDAY[m[2]!]}` : "Custom";
};
const LENGTHS = [15, 30, 45, 60, 90, 120, 180, 240];
export const lengthLabel = (m: number) => (m < 60 ? `${m} min` : m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`);

/**
 * One quiet pill that unfolds its fields under the line when pressed (spec 2026-12-01 §3.0): its label alone while
 * empty, its value once set. One card, nothing stacks; pressing it again folds it.
 */
function QuietPill({ label, value, open, controls, onToggle }: { label: string; value: string | null; open: boolean; controls: string; onToggle: () => void }) {
  return (
    <button type="button" aria-expanded={open} aria-controls={open ? controls : undefined} onClick={onToggle}
      className={cn("inline-flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-full px-3 text-[13px] transition-colors",
        open ? "bg-ink text-on-primary" : value ? "bg-panel-sunk text-ink" : "bg-panel-sunk text-ink-muted hover:text-ink")}>
      <span className={cn("font-semibold", value && !open && "text-ink-muted")}>{label}</span>
      {value && <span className="min-w-0 truncate tabular-nums">{value}</span>}
    </button>
  );
}

/**
 * Room for the open card's Close button at the title's top right. The row keeps the same room, so a long title
 * wraps at the same words in both and the flying copies are the same pixels.
 */
export const TITLE_CLOSE_ROOM = <span aria-hidden className="float-right h-[30px] w-[28px]" />;

/**
 * The title as its own editable line: the text is drawn by a Morph piece in the row's type (it flies from the row's
 * title), and a transparent textarea over it takes the typing, so the field wraps exactly as the row does.
 * Enter saves the form, as the old single-line field did.
 */
function EditableTitle({ id, value, onChange }: { id: string; value: string; onChange: (v: string) => void }) {
  return (
    <div className="relative min-w-0 flex-1">
      {TITLE_CLOSE_ROOM}
      {/* Inline, as the row's piece is, so both have the same box and FluidKit flies them without scaling; normal white
          space as in the row (pre-wrap keeps the space at each break and widens the box). */}
      <div aria-hidden className={cn("font-medium [overflow-wrap:anywhere]", !value && "text-ink-faint")}>
        <Morph.Match name="title">{value || "Task title"}</Morph.Match>{"​"}
      </div>
      <textarea
        id={id} data-autofocus aria-label="Task" required maxLength={300} rows={1} value={value}
        onChange={(e) => onChange(e.target.value.replace(/\r?\n/g, " "))}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }}
        className="absolute inset-0 m-0 resize-none overflow-hidden rounded-[4px] border-0 bg-transparent p-0 font-medium text-transparent caret-ink outline-none [overflow-wrap:anywhere] focus:shadow-[0_2px_0_-0.5px_var(--dl-line-strong)]"
      />
    </div>
  );
}

const PRIORITY_ITEMS = [
  { value: "none", label: "None" },
  { value: "1", label: "P1" },
  { value: "2", label: "P2" },
  { value: "3", label: "P3" },
] as const;

/**
 * The task form, the same in the card a task grows into and in the "New" card: title, notes, priority,
 * tags, due and reminder times (in the workspace's timezone), and whether it's the agent's to do (ADR-038).
 * The caller saves; the form only collects. `heading` is the card's visible top line (the card's own label
 * names it for screen readers); a shared piece can fly into it (FluidKit Morph).
 */
/** The tasks this one waits on, as chips, and a search to add one (spec 2026-12-02 §2a). */
function BlockedBy({ taskId, value, onChange }: { taskId: string; value: Blocker[]; onChange: (v: Blocker[]) => void }) {
  const { ws } = useSession();
  const [q, setQ] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const term = q.trim();
  const hits = useQuery({
    queryKey: ["search", ws.id, "tasks", term],
    enabled: term.length >= 2,
    queryFn: () => api.op(ws.id, "workspace_search", { query: term, modules: ["tasks"], limit: 8 }),
  });
  const results = (hits.data?.results ?? [])
    .map((h) => ({ id: h.ref.split(":")[2] ?? "", title: h.title }))
    .filter((h) => h.id && h.id !== taskId && !value.some((b) => b.id === h.id)).slice(0, 6);
  return (
    <>
      {value.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {value.map((b) => (
            <span key={b.id} className={cn(chipClass(), "pr-1")}>
              <span className={cn(b.done && "text-ink-faint line-through")}>{b.title}</span>
              <button type="button" aria-label={`Remove blocker ${b.title}`} onClick={() => onChange(value.filter((x) => x.id !== b.id))}
                className="relative grid size-5 place-items-center rounded-full hover:bg-line before:absolute before:-inset-1.5 before:content-['']"><X size={11} aria-hidden /></button>
            </span>
          ))}
        </div>
      )}
      <Input aria-label="Find a task that blocks this" placeholder="Search tasks" value={q} onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") { e.preventDefault(); const r = results[0]; if (r) { onChange([...value, { id: r.id, title: r.title, done: false }]); setQ(""); } }
          if (e.key === "ArrowDown") { e.preventDefault(); list.current?.querySelector<HTMLElement>("button")?.focus(); }
        }} />
      {term.length >= 2 && hits.isSuccess && (results.length === 0
        ? <span className="text-xs text-ink-faint">No matching tasks.</span>
        : <div ref={list} className="flex flex-col" role="group" aria-label="Matching tasks"
            onKeyDown={(e) => {
              if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
              e.preventDefault();
              const all = [...(list.current?.querySelectorAll<HTMLElement>("button") ?? [])];
              const at = all.indexOf(document.activeElement as HTMLElement);
              (all[at + (e.key === "ArrowDown" ? 1 : -1)] ?? (e.key === "ArrowUp" ? list.current?.previousElementSibling as HTMLElement | null : null))?.focus();
            }}>
            {results.map((r) => <MenuItem key={r.id} onClick={() => { onChange([...value, { id: r.id, title: r.title, done: false }]); setQ(""); }}>{r.title}</MenuItem>)}
          </div>)}
      <span className="text-xs text-ink-muted">It can't start until these are done.</span>
    </>
  );
}

export function TaskForm({ heading, titleLead, initial, taskId, blockers, submitLabel, busy, error, onSubmit, onCancel, onDirtyChange }: {
  heading?: ReactNode;
  /** An existing task: the form offers Blocked by (spec 2026-12-02 §2a; a new task can't take blockers). */
  taskId?: string;
  blockers?: Blocker[];
  /**
   * An open task's header (founder, 2026-11-30, Q1): the row's own line, the check and then the title, which is
   * the editable field itself. Set in the row's type at the row's position, so nothing moves when the row grows
   * into the card. Without it the form has a heading and a Task field (a new task).
   */
  titleLead?: ReactNode;
  initial?: Partial<TaskValues>;
  submitLabel: string;
  busy?: boolean;
  error?: string | null;
  onSubmit: (v: TaskValues) => void;
  onCancel: () => void;
  /** Whether anything differs from what the form opened with (the caller asks before a link leaves it). */
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { ws } = useSession();
  const id = useId();
  const offline = useAgentOffline();
  const [title, setTitle] = useState(initial?.title ?? "");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [due, setDue] = useState(() => toDatetimeLocal(initial?.dueAt ?? null, ws.timezone));
  // All day: the Due field takes a date only. Switching back restores the time it had, else 09:00 (shown).
  const [allDay, setAllDay] = useState(!!initial?.dueAllDay);
  const [lastTime, setLastTime] = useState("09:00");
  const switchAllDay = (on: boolean) => {
    setAllDay(on);
    const date = due.slice(0, 10);
    if (on && due.length > 10) setLastTime(due.slice(11, 16));
    if (date) setDue(on ? `${date}T00:00` : `${date}T${lastTime}`);
  };
  const [reminder, setReminder] = useState(() => toDatetimeLocal(initial?.reminderAt ?? null, ws.timezone));
  const [priority, setPriority] = useState<1 | 2 | 3 | null>(initial?.priority ?? null);
  const [tags, setTags] = useState<string[]>(() => [...(initial?.tags ?? [])]);
  const [tagDraft, setTagDraft] = useState("");
  const [agent, setAgent] = useState(initial?.assignee === "agent");
  // Planned, Repeats and Waiting on: three quiet rows that unfold in place (spec 2026-12-01 §3.0).
  const [planned, setPlanned] = useState(() => toDatetimeLocal(initial?.plannedAt ?? null, ws.timezone));
  // A plan with no length is 30 minutes on the calendar; a save must not double it (Fable review, finding 8).
  const [estimate, setEstimate] = useState<number>(initial?.estimateMinutes ?? (initial?.plannedAt ? 30 : 60));
  const [rule, setRule] = useState(initial?.recurrence ?? "");
  const [waiting, setWaiting] = useState(initial?.waitingOn ?? "");
  const [unfolded, setUnfolded] = useState<"planned" | "repeats" | "waiting" | "blocked" | null>(null);
  const fold = (k: "planned" | "repeats" | "waiting" | "blocked") => setUnfolded((u) => (u === k ? null : k));
  const [blocked, setBlocked] = useState<Blocker[]>(() => [...(blockers ?? [])]);
  const openBlockers = blocked.filter((b) => !b.done);
  // What a save would send: All day means nothing without a due date, and blank notes are no notes.
  const draftTag = tagDraft.trim().slice(0, 40);
  const snapshot = () => JSON.stringify([title.trim(), notes.trim() ? notes : "", due ? [due, allDay] : null, reminder, priority, draftTag && !tags.includes(draftTag) ? [...tags, draftTag] : tags, agent,
    planned ? [planned, estimate] : null, rule, waiting.trim(), blocked.map((b) => b.id).sort()]);
  const opened = useRef<string | null>(null);
  opened.current ??= snapshot();
  const dirty = snapshot() !== opened.current;
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty]); // eslint-disable-line react-hooks/exhaustive-deps

  const addTag = (raw: string) => {
    const clean = raw.trim().slice(0, 40);
    if (!clean) return;
    if (tags.includes(clean)) { setTagDraft(""); return; }
    if (tags.length >= 20) return;
    setTags([...tags, clean]);
    setTagDraft("");
  };

  return (
    <form
      className="relative flex flex-col gap-3 p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!title.trim()) return;
        // A tag typed but not yet added with Enter still counts (Gemini QA M3e): phone keyboards rarely send Enter.
        const draft = tagDraft.trim().slice(0, 40);
        const allTags = draft && !tags.includes(draft) && tags.length < 20 ? [...tags, draft] : tags;
        onSubmit({
          title: title.trim(),
          notes,
          dueAt: allDay ? (due ? startOfDate(due.slice(0, 10), ws.timezone) : null) : fromDatetimeLocal(due, ws.timezone, initial?.dueAt),
          dueAllDay: allDay && !!due,
          reminderAt: fromDatetimeLocal(reminder, ws.timezone, initial?.reminderAt),
          priority,
          tags: allTags,
          assignee: agent ? "agent" : "person",
          plannedAt: fromDatetimeLocal(planned, ws.timezone, initial?.plannedAt),
          estimateMinutes: planned ? estimate : initial?.estimateMinutes ?? null,
          recurrence: rule || null,
          waitingOn: waiting.trim() || null,
          blockedByAdd: blocked.filter((b) => !(blockers ?? []).some((o) => o.id === b.id)).map((b) => b.id),
          blockedByRemove: (blockers ?? []).filter((o) => !blocked.some((b) => b.id === o.id)).map((o) => o.id),
        });
      }}
    >
      {titleLead !== undefined ? (
        <>
          {/* The row is px-3 py-2.5 inside a 1 px border and the card sits 6 px outside it, so 3 px and 1 px more
              than the form's own padding put the check and the title exactly where the row has them. */}
          <div className="ml-[3px] mr-[3px] mt-px flex items-start gap-3">
            {titleLead}
            <EditableTitle id={`${id}-title`} value={title} onChange={setTitle} />
          </div>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Close" onClick={onCancel} disabled={busy} className="absolute right-3.5 top-3.5"><X size={15} aria-hidden /></Button>
        </>
      ) : (
        <div className="form-head -mb-0.5 flex items-center justify-between gap-2">
          <div aria-hidden className="flex min-w-0 items-center gap-1.5 text-[17px] font-bold tracking-[-0.015em]">{heading}</div>
          <Button type="button" variant="ghost" size="icon" aria-label="Close" onClick={onCancel} disabled={busy}><X size={16} aria-hidden /></Button>
        </div>
      )}
      {error && <Alert variant="error">{error}</Alert>}
      {titleLead === undefined && (
        <Field label="Task" htmlFor={`${id}-title`}>
          <Input id={`${id}-title`} data-autofocus value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} required />
        </Field>
      )}
      <Field label="Notes" htmlFor={`${id}-notes`}>
        <Textarea id={`${id}-notes`} className="min-h-16 max-h-[60vh] [field-sizing:content]" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={10_000} />
      </Field>
      <div className="flex flex-col gap-1.5">
        <span className="text-[12.5px] font-semibold text-ink-muted">Priority</span>
        <SegmentedTabs
          label="Priority"
          idPrefix={`${id}-pri`}
          value={priority === null ? "none" : (String(priority) as "1" | "2" | "3")}
          onChange={(v) => setPriority(v === "none" ? null : (Number(v) as 1 | 2 | 3))}
          items={PRIORITY_ITEMS}
          className="self-start"
        />
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Field label="Due" htmlFor={`${id}-due`}>
            {allDay
              ? <Input id={`${id}-due`} type="date" value={due.slice(0, 10)} onChange={(e) => setDue(e.target.value ? `${e.target.value}T00:00` : "")} />
              : <Input id={`${id}-due`} type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} />}
          </Field>
          <label className="flex items-center gap-2 text-xs text-ink-muted">
            <Switch checked={allDay} onCheckedChange={switchAllDay} aria-label="All day" />
            All day
          </label>
        </div>
        <Field label="Reminder" htmlFor={`${id}-reminder`}>
          <Input id={`${id}-reminder`} type="datetime-local" value={reminder} onChange={(e) => setReminder(e.target.value)} />
        </Field>
      </div>
      {/* Planned, Repeats and Waiting on: one quiet line of pills, the pressed one unfolding under it in this card. */}
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap gap-1.5">
          <QuietPill label="Planned" value={planned ? `${shortWhen(fromDatetimeLocal(planned, ws.timezone)!, ws.timezone)} · ${lengthLabel(estimate)}` : null} open={unfolded === "planned"} controls={`${id}-fold`} onToggle={() => fold("planned")} />
          <QuietPill label="Repeats" value={rule ? repeatLabel(rule) : null} open={unfolded === "repeats"} controls={`${id}-fold`} onToggle={() => fold("repeats")} />
          <QuietPill label="Waiting on" value={waiting.trim() || null} open={unfolded === "waiting"} controls={`${id}-fold`} onToggle={() => fold("waiting")} />
          {taskId && <QuietPill label="Blocked by" value={openBlockers.length === 1 ? openBlockers[0]!.title : openBlockers.length > 1 ? `${openBlockers.length} tasks` : null} open={unfolded === "blocked"} controls={`${id}-fold`} onToggle={() => fold("blocked")} />}
        </div>
        {unfolded && (
          <div id={`${id}-fold`} className="flex flex-col gap-2">
            {unfolded === "planned" && (
              <>
                <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
                  <Input id={`${id}-planned`} aria-label="Planned for" type="datetime-local" value={planned} onChange={(e) => setPlanned(e.target.value)} />
                  <select aria-label="Length" value={estimate} onChange={(e) => setEstimate(Number(e.target.value))}
                    className="h-10 rounded-[10px] border border-line bg-card px-2 text-sm text-ink">
                    {[...new Set([...LENGTHS, estimate])].sort((a, b) => a - b).map((m) => <option key={m} value={m}>{lengthLabel(m)}</option>)}
                  </select>
                </div>
                {planned && <Button type="button" variant="ghost" size="sm" className="self-start" onClick={() => setPlanned("")}>Take off the calendar</Button>}
              </>
            )}
            {unfolded === "repeats" && (
              <>
                <select aria-label="Repeats" value={rule} onChange={(e) => setRule(e.target.value)}
                  className="h-10 rounded-[10px] border border-line bg-card px-2 text-sm text-ink">
                  {REPEATS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                  {rule && !REPEATS.some((r) => r.value === rule) && <option value={rule}>{repeatLabel(rule)}</option>}
                </select>
                {rule && <span className="text-xs text-ink-muted">Completing it adds the next one.</span>}
              </>
            )}
            {unfolded === "waiting" && (
              <>
                <Input id={`${id}-waiting`} aria-label="Waiting on" value={waiting} maxLength={120} placeholder="A name" onChange={(e) => setWaiting(e.target.value)} />
                <span className="text-xs text-ink-muted">The reminder is when to check back.</span>
              </>
            )}
            {unfolded === "blocked" && taskId && <BlockedBy taskId={taskId} value={blocked} onChange={setBlocked} />}
          </div>
        )}
      </div>
      <Field label="Tags" htmlFor={`${id}-tags`}>
        {tags.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {tags.map((t) => (
              <span key={t} className={cn(chipClass(), "pr-1")}>
                <span>{t}</span>
                <button
                  type="button"
                  aria-label={`Remove tag ${t}`}
                  onClick={() => setTags(tags.filter((x) => x !== t))}
                  className="relative grid size-4 place-items-center rounded-full text-ink-faint hover:bg-line hover:text-ink before:absolute before:-inset-2 before:content-['']"
                >
                  <X size={11} aria-hidden />
                </button>
              </span>
            ))}
          </div>
        )}
        <Input
          id={`${id}-tags`}
          value={tagDraft}
          onChange={(e) => setTagDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addTag(tagDraft); } }}
          enterKeyHint="done"
          maxLength={40}
          disabled={tags.length >= 20}
          placeholder={tags.length >= 20 ? "20 tags max" : "Type a tag and press Enter"}
        />
      </Field>
      <div className="flex flex-col gap-1">
        <label className="flex items-center gap-2 text-sm text-ink-muted">
          <Switch checked={agent} onCheckedChange={setAgent} aria-label="Give it to my agent" aria-describedby={agent ? `${id}-agent` : undefined} />
          Give it to my agent
        </label>
        {agent && <span id={`${id}-agent`} className="text-xs text-ink-muted">{offline ? "Your agent is offline. It starts when it's back." : "It starts right away and puts the result in your Inbox."}</span>}
      </div>
      <div className="flex items-center gap-2 pt-0.5">
        <Button type="submit" variant="primary" data-variant="primary" disabled={!title.trim() || busy}>{busy ? "Saving…" : agent && initial?.assignee !== "agent" ? <><Bot size={15} aria-hidden />Give to agent</> : submitLabel}</Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>Cancel</Button>
      </div>
    </form>
  );
}
