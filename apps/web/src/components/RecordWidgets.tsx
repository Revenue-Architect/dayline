import { AlertCircle, Check, Circle, Minus, Send } from "lucide-react";
import type { Invoice, Project } from "@dayline/contracts";
import { PhaseTrack, StatStrip, cn, type PhaseTrackPhase } from "@dayline/ui";
import { dateText, daysBetween, localDate } from "../lib/time";
import { Meter, Ring, money } from "./Widgets";

/**
 * The tiles at the top of a project and of an invoice (founder, 2026-11-30: "much more visually appealing when a
 * new project is created with nice widgets"; spec §5–§6). Real fields only; a new, empty record says what to add.
 * Neutral tiles; colour only in the ring, the bars and the glyphs. A project leads with its days to target in the
 * page's one inverted tile; an invoice does not lead, because Finance's own strip already has the page's lead.
 */
const tile = "flex min-w-0 flex-col gap-1.5 rounded-[12px] bg-panel-sunk p-3.5";
const label = "text-[12.5px] font-semibold text-ink-muted";
const grid = "grid grid-cols-2 gap-2.5 @[560px]:grid-cols-[repeat(auto-fit,minmax(150px,1fr))] [container-type:inline-size]";

function days(n: number) { return `${n} ${n === 1 ? "day" : "days"}`; }

export function ProjectTiles({ p, tz }: { p: Project; tz: string }) {
  const total = p.progress ? p.progress.open + p.progress.done : 0;
  const today = localDate(tz);
  const finished = p.status === "done" || p.status === "cancelled";
  const left = p.targetDate ? daysBetween(today, p.targetDate) : null;
  const tasks = (
    <div className={cn(tile, "flex-row items-center gap-3")} key="tasks">
      {p.progress && <Ring label="Tasks done" value={p.progress.done} max={total} size={52} />}
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className={label}>Tasks</span>
        <span className="text-sm text-ink">{!p.progress ? "Tasks are off" : total ? `${p.progress.done} of ${total} done` : "No tasks yet"}</span>
      </span>
    </div>
  );
  // The lead tile (identity kit, spec 2026-12-01 §4.4): days to the target, with why under it.
  const target = left === null ? (
    <div className={tile} key="target"><span className={label}>Target</span><span className="text-sm text-ink-faint">Add a target date with Edit</span></div>
  ) : (
    <div className={tile} key="target">
      <span className={label}>{finished ? "Target" : left >= 0 ? "To target" : "Past target"}</span>
      <span className="dl-num text-ink">{finished ? (p.status === "done" ? "Done" : "Cancelled") : left === 0 ? "Today" : days(Math.abs(left))}</span>
      <span className="text-[12.5px] text-ink-muted">Target {dateText(p.targetDate!)}</span>
    </div>
  );
  // Hours planned from task estimates and done from finished tasks' time (P11); the current phase when there are none.
  const next = p.hours ? (
    <div className={tile} key="hours">
      <span className={label}>Hours</span>
      <Meter label="Done of planned" value={p.hours.done} max={Math.max(p.hours.planned, p.hours.done)} tone="neutral" />
    </div>
  ) : (
    <div className={tile} key="next">
      <span className={label}>Current phase</span>
      {p.currentPhase && p.status !== "done" && p.status !== "cancelled" ? <span className="text-sm font-medium text-ink [overflow-wrap:anywhere]">{p.currentPhase.title}{p.currentPhase.dueDate && <span className="block text-[12px] font-normal text-ink-faint">Ends {dateText(p.currentPhase.dueDate)}</span>}</span>
        : <span className="text-sm text-ink-faint">{p.status === "done" || p.status === "cancelled" ? (p.status === "done" ? "Done" : "Cancelled") : p.milestones.length ? "All phases done" : "Add the first phase below"}</span>}
    </div>
  );
  const track = phasesOf(p, today);
  return (
    <div className="flex flex-col gap-3" data-widget="project-tiles">
      <StatStrip lead={left !== null}>{left === null ? [tasks, target, next] : [target, tasks, next]}</StatStrip>
      {/* Lateness is said once, in the signal's reasons under the tiles (spec 2026-12-01 §3.2). */}
      {track && <PhaseTrack phases={track.phases} marks={p.targetDate ? [{ label: "Target", date: p.targetDate }] : []} today={today} />}
    </div>
  );
}

/**
 * A project's phases as a track (spec 2026-12-01 §3.2): each from its start date (or from where the one before it
 * ended) to its end, then to the target. Done phases are done; the first open one is current.
 */
export function phasesOf(p: Project, today: string): { phases: PhaseTrackPhase[]; late: string | null } | null {
  const ms = [...p.milestones].sort((a, b) => a.position - b.position);
  const all = p.status === "done";
  const phases: PhaseTrackPhase[] = [];
  let current = false, late: string | null = null;
  ms.forEach((m, i) => {
    const done = all || !!m.doneAt;
    const state = done ? "done" : current ? "upcoming" : "current";
    if (state === "current") {
      current = true;
      if (m.dueDate && m.dueDate < today && p.status !== "cancelled") late = `${m.title} was due ${dateText(m.dueDate)}`;
    }
    phases.push({ label: m.title, state, start: m.startDate ?? (i === 0 ? p.startDate : ms[i - 1]!.dueDate), end: m.dueDate });
  });
  const lastEnd = ms.length ? ms[ms.length - 1]!.dueDate : p.startDate;
  if (p.targetDate && (!ms.length || (lastEnd && lastEnd < p.targetDate))) {
    phases.push({ label: ms.length ? "To target" : "Start to target", state: all ? "done" : current ? "upcoming" : "current", start: lastEnd, end: p.targetDate });
  }
  // Still open past its target: the time since then, empty, up to today's line (visual QA: a full track read as done).
  if (p.targetDate && p.targetDate < today && p.status !== "done" && p.status !== "cancelled" && phases.length) {
    phases.push({ label: "Past target", state: "upcoming", start: p.targetDate, end: today, quiet: true });
  }
  return phases.length ? { phases, late } : null;
}

const STEPS = [{ key: "draft", label: "Draft", Icon: Circle }, { key: "sent", label: "Sent", Icon: Send }, { key: "paid", label: "Paid", Icon: Check }] as const;

export function InvoiceTiles({ i, tz }: { i: Invoice; tz: string }) {
  const at = i.status === "void" ? -1 : STEPS.findIndex((s) => s.key === i.status);
  const due = i.dueDate ? daysBetween(localDate(tz), i.dueDate) : null;
  return (
    <div className={grid} data-widget="invoice-tiles">
      <div className={tile}>
        <span className={label}>Total</span>
        <span className="text-[24px] font-bold leading-[1.15] tracking-[-0.02em] tabular-nums text-ink">{money(i.total.amount, i.currency)}</span>
        <span className="text-[12.5px] text-ink-faint">{i.lines.length === 0 ? "Add a line to set the total" : i.paid.amountValue > 0 ? `Balance ${money(i.balance.amount, i.currency)}` : `${i.lines.length} ${i.lines.length === 1 ? "line" : "lines"}`}</span>
      </div>
      <div className={tile}>
        <span className={label}>Status</span>
        {i.status === "void" ? <span className="inline-flex items-center gap-1.5 text-sm text-ink-muted"><Minus size={14} aria-hidden />Void</span> : (
          <ol className="m-0 flex list-none flex-wrap items-center gap-x-1.5 gap-y-1 p-0" aria-label={`Status: ${i.status}`}>
            {STEPS.map((s, k) => (
              <li key={s.key} className={cn("inline-flex items-center gap-1 text-[12.5px]", k <= at ? (s.key === "paid" ? "font-semibold text-ok-ink" : "font-semibold text-info") : "text-ink-faint")}>
                <s.Icon size={12} aria-hidden />{s.label}{k < STEPS.length - 1 && <span aria-hidden className={cn("mx-0.5 h-px w-3", k < at ? "bg-info" : "bg-line-strong")} />}
              </li>
            ))}
          </ol>
        )}
        {i.status !== "draft" && i.status !== "void" && <Meter label="Paid" value={i.paid.amountValue} max={i.total.amountValue} tone={i.status === "paid" ? "ok" : "info"} caption={`${money(i.paid.amount, i.currency)} of ${money(i.total.amount, i.currency)}`} />}
      </div>
      <div className={tile}>
        <span className={label}>Due</span>
        {due === null ? <span className="text-sm text-ink-faint">No due date</span>
          : i.overdue ? <span className="inline-flex items-center gap-1.5 text-sm font-medium text-danger-ink"><AlertCircle size={14} aria-hidden />{days(-due)} overdue</span>
          : <span className="text-sm font-medium text-ink">{i.status === "paid" ? "Paid" : due === 0 ? "Today" : due > 0 ? `In ${days(due)}` : `${days(-due)} ago`}</span>}
        {i.dueDate && <span className="text-[12px] tabular-nums text-ink-faint">{dateText(i.dueDate)}</span>}
      </div>
    </div>
  );
}
