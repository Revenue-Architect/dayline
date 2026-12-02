import { useWidth } from "../lib/media";
import type { Project } from "@dayline/contracts";
import { addDays, dateText } from "../lib/time";
import { cn } from "@dayline/ui";

const DAY = 86_400_000;
const dayNo = (d: string) => Math.round(Date.parse(`${d}T00:00:00Z`) / DAY);
const ROW = 40, HEAD = 26, NAME = 180;

/** An element's width as it changes: the axis is drawn at the pixels it has. */

/**
 * Every planned and active project on one date axis (spec 2026-12-01 §3.2, P6): a phase track per project (a span for
 * a phase with a start date, a diamond for a checkpoint), a diamond at each target, and the now line through all of
 * them. Ink strengths for state (done, current, later), never hue; the now line is the one accent. SVG from
 * projects_list, no Gantt library.
 */
export function ProjectTimeline({ projects, today, onOpen }: { projects: Project[]; today: string; onOpen: (id: string) => void }) {
  const [ref, width] = useWidth();
  const rows = projects.filter((p) => p.status === "active" || p.status === "planned");
  const dates = rows.flatMap((p) => [p.startDate, p.targetDate, ...p.milestones.flatMap((m) => [m.startDate, m.dueDate])]).filter((d): d is string => !!d);
  const from = Math.min(dayNo(addDays(today, -7)), ...dates.map(dayNo));
  const to = Math.max(dayNo(addDays(today, 21)), ...dates.map(dayNo)) + 1;
  const plot = Math.max(120, width - NAME - 8);
  const x = (d: string | number) => NAME + (((typeof d === "string" ? dayNo(d) : d) - from) / (to - from)) * plot;
  // A tick at the start of each month on the axis.
  const ticks: { at: number; label: string }[] = [];
  for (let n = from; n < to; n++) {
    const d = new Date(n * DAY).toISOString().slice(0, 10);
    if (d.endsWith("-01") || n === from) ticks.push({ at: n, label: new Intl.DateTimeFormat(undefined, { month: "short", timeZone: "UTC" }).format(new Date(n * DAY)) });
  }
  const height = HEAD + rows.length * ROW + 4;
  if (!rows.length) return <p className="m-0 text-sm text-ink-muted">No planned or active projects to draw.</p>;
  return (
    <div ref={ref} className="dl-timeline w-full" role="group" aria-label="Projects on a timeline">
      {width > 0 && (
        <svg width={width} height={height} className="block" role="img" aria-label={`Timeline of ${rows.length} projects, today ${dateText(today)}`}>
          {ticks.map((t) => (
            <g key={t.at}>
              <line x1={x(t.at)} x2={x(t.at)} y1={HEAD - 6} y2={height} className="stroke-line" strokeWidth={1} />
              <text x={x(t.at) + 4} y={14} className="fill-ink-faint text-[11px]">{t.label}</text>
            </g>
          ))}
          {rows.map((p, i) => {
            const y = HEAD + i * ROW + ROW / 2;
            const current = p.currentPhase?.id;
            return (
              <g key={p.id} className="cursor-pointer" onClick={() => onOpen(p.id)}>
                <rect x={0} y={y - ROW / 2} width={width} height={ROW} className="fill-transparent hover:fill-panel-sunk" />
                <text x={8} y={y + 4} className={cn("text-[13px] font-semibold", p.signal.level === "off_track" ? "fill-danger-ink" : "fill-ink")}>
                  {p.name.length > 22 ? `${p.name.slice(0, 21)}…` : p.name}
                </text>
                <line x1={NAME} x2={NAME + plot} y1={y} y2={y} className="stroke-line" strokeWidth={1} />
                {p.milestones.map((m, j) => {
                  const state = m.doneAt ? "done" : m.id === current ? "current" : "later";
                  const cls = state === "done" ? "fill-[var(--dl-ramp-3)]" : state === "current" ? "fill-ink" : "fill-[var(--dl-ramp-1)]";
                  const start = m.startDate ?? (j > 0 ? p.milestones[j - 1]!.dueDate : null);
                  if (m.startDate && m.dueDate) return <rect key={m.id} x={x(start!)} y={y - 5} width={Math.max(3, x(m.dueDate) - x(start!) + plot / (to - from))} height={10} rx={5} className={cls}><title>{`${m.title}: ${dateText(m.startDate)} to ${dateText(m.dueDate)}`}</title></rect>;
                  if (!m.dueDate) return null;
                  const cx = x(m.dueDate);
                  return <path key={m.id} d={`M${cx} ${y - 6} L${cx + 6} ${y} L${cx} ${y + 6} L${cx - 6} ${y} Z`} className={cls}><title>{`${m.title}: ${dateText(m.dueDate)}`}</title></path>;
                })}
                {/* No phases: the project's own span, start to target, as one bar. */}
                {!p.milestones.length && p.startDate && p.targetDate && <rect x={x(p.startDate)} y={y - 5} width={Math.max(3, x(p.targetDate) - x(p.startDate) + plot / (to - from))} height={10} rx={5} className={p.status === "done" ? "fill-[var(--dl-ramp-3)]" : "fill-ink"}><title>{`${p.name}: ${dateText(p.startDate)} to ${dateText(p.targetDate)}`}</title></rect>}
                {p.targetDate && (() => { const cx = x(p.targetDate); return <path d={`M${cx} ${y - 7} L${cx + 7} ${y} L${cx} ${y + 7} L${cx - 7} ${y} Z`} className="fill-card stroke-ink" strokeWidth={1.5}><title>{`Target: ${dateText(p.targetDate)}`}</title></path>; })()}
              </g>
            );
          })}
          <line x1={x(today) + plot / (to - from) / 2} x2={x(today) + plot / (to - from) / 2} y1={HEAD - 8} y2={height} stroke="var(--dl-now)" strokeWidth={2} aria-hidden />
        </svg>
      )}
      <ul className="sr-only m-0 flex list-none flex-col gap-1 p-0 focus-within:not-sr-only focus-within:mt-2">
        {rows.map((p) => <li key={p.id}><button type="button" onClick={() => onOpen(p.id)}>{p.name}{p.targetDate ? `, target ${dateText(p.targetDate)}` : ""}{p.signal.reasons[0] ? `. ${p.signal.reasons[0]}` : ""}</button></li>)}
      </ul>
    </div>
  );
}
