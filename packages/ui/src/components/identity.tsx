import { Children, useEffect, useLayoutEffect, useRef, type CSSProperties, type ComponentProps, type ReactNode } from "react";
import { AlertCircle, Check } from "lucide-react";
import { cn } from "../lib/utils";

/**
 * The identity kit (spec docs/plans/2026-12-01-modules-depth-and-identity.md §4): the now line, the lead tile, the
 * ink ramp for anything in order, initials avatars, the day grid and rising digits. Styles in styles/identity.css.
 * No borders anywhere (design rule #1): the lead is a fill, order is ink strength, the now line marks a point in time.
 */

/** The present on an axis: a 2 px vermilion line at `at` percent of its positioned parent; `dot` adds the 6 px head. */
export function NowLine({ at, dot, className, style, ...props }: ComponentProps<"span"> & { at: number; dot?: boolean }) {
  return <span aria-hidden data-dot={dot || undefined} className={cn("dl-now-line", className)} style={{ left: `${Math.max(0, Math.min(100, at))}%`, ...style }} {...props} />;
}

/**
 * A row of stat tiles. With `lead`, the first tile is the page's one inverted tile (the frame's colour, 40 px
 * numerals) at 1.45 parts; on a narrow container it spans the row and the rest sit two to a row.
 */
export function StatStrip({ lead, className, children, ...props }: ComponentProps<"div"> & { lead?: boolean }) {
  const n = Children.toArray(children).filter(Boolean).length;
  return (
    <div data-widget="stats" className={cn("dl-stat-wrap", className)} {...props}>
      <div className="dl-stat-strip" data-lead={lead || undefined} data-alone={n === 1 || undefined} data-pair={n === 2 || undefined} style={{ "--n": Math.max(1, n - 1) } as CSSProperties}>{children}</div>
    </div>
  );
}

/** Ramp step (1 lightest … 4 full ink) for stage `i` of `n`: the last stage is always full ink. */
export const rampStep = (i: number, n: number) => Math.max(1, Math.min(4, 4 - (n - 1 - i)));

export interface StageBarStage { label: string; count: number; value?: number; detail?: string }
/**
 * Stages in order as one bar of rounded segments, light grey to full ink, sized by value when every stage that has
 * anything has a value, else by count. Each stage's name, count and detail are in text under it: the two lightest
 * steps are under 3:1, so the bar is never the only signal.
 */
export function StageBar({ stages, title, className }: { stages: StageBarStage[]; title?: string; className?: string }) {
  const live = stages.filter((s) => s.count > 0);
  const byValue = live.length > 0 && live.every((s) => (s.value ?? 0) > 0);
  const size = (s: StageBarStage) => (byValue ? s.value! : s.count);
  return (
    <div data-widget="stage-bar" className={cn("dl-stage-bar", className)}>
      {title && <span className="text-[12.5px] font-semibold text-ink-muted">{title}</span>}
      <div className="dl-stage-track" role="img" aria-label={stages.map((s) => `${s.label} ${s.count}${s.detail ? `, ${s.detail}` : ""}`).join("; ")}>
        {live.length === 0 ? <span className="dl-stage-seg is-empty" /> : stages.map((s, i) => s.count > 0 && (
          <span key={s.label} className="dl-stage-seg" data-step={rampStep(i, stages.length)} style={{ flexGrow: size(s), "--i": i } as CSSProperties} />
        ))}
      </div>
      <ul className="dl-stage-legend">
        {stages.map((s, i) => (
          <li key={s.label}>
            <span aria-hidden className="dl-stage-swatch" data-step={rampStep(i, stages.length)} />
            <span className="min-w-0">
              <span className="text-ink-muted">{s.label}</span> <span className="font-semibold tabular-nums text-ink">{s.count}</span>
              {s.detail && <span className="block truncate tabular-nums text-ink-faint">{s.detail}</span>}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** `quiet`: drawn on the track and named in its label for screen readers, with no text under it (a "Past target" stretch). */
export interface PhaseTrackPhase { label: string; state: "done" | "current" | "upcoming"; start?: string | null; end?: string | null; quiet?: boolean }
const dayNo = (d: string) => Math.round(Date.parse(`${d}T00:00:00Z`) / 86_400_000);
/**
 * Phases in order on an 8 px track: done in a mid grey, the current one in ink, later ones in the line grey.
 * Sized by their dates when every phase has both, else equal. Dated marks are 9 px ink diamonds; `today` draws the
 * now line when it falls on the track. Lateness is a glyph and text beside the track, never a red segment or edge.
 */
export function PhaseTrack({ phases, marks = [], today, late, className }: {
  phases: PhaseTrackPhase[]; marks?: { label: string; date: string }[]; today?: string; late?: string | null; className?: string;
}) {
  const dated = phases.length > 0 && phases.every((p) => p.start && p.end);
  const from = dated ? Math.min(...phases.map((p) => dayNo(p.start!))) : 0;
  const to = dated ? Math.max(...phases.map((p) => dayNo(p.end!))) : 0;
  // The phases sit one after another, sized by their length, so a day is placed inside its own phase; a day in a gap
  // between two is where they meet, never inside one that has ended.
  const len = (p: PhaseTrackPhase) => Math.max(1, dayNo(p.end!) - dayNo(p.start!));
  const total = dated ? phases.reduce((n, p) => n + len(p), 0) : 1;
  const at = (d: string) => {
    const day = dayNo(d);
    let before = 0;
    for (const p of phases) {
      if (day < dayNo(p.start!)) return (before / total) * 100;
      if (day <= dayNo(p.end!)) return ((before + Math.min(len(p), day - dayNo(p.start!))) / total) * 100;
      before += len(p);
    }
    return 100;
  };
  const now = dated && today && dayNo(today) >= from && dayNo(today) <= to ? at(today) : null;
  const current = phases.find((p) => p.state === "current");
  return (
    <div data-widget="phase-track" className={cn("dl-phase", className)}>
      <div className="dl-phase-track" role="img" aria-label={[phases.map((p) => `${p.label}: ${p.state}`).join("; "), ...(dated ? marks.map((m) => `${m.label} ${m.date}`) : [])].join(". ")}>
        {phases.map((p, i) => (
          <span key={i} className="dl-phase-seg" data-state={p.state} style={{ flexGrow: dated ? Math.max(1, dayNo(p.end!) - dayNo(p.start!)) : 1, "--i": i } as CSSProperties} />
        ))}
        {dated && marks.filter((m) => dayNo(m.date) >= from && dayNo(m.date) <= to).map((m) => (
          <span key={m.label + m.date} className="dl-phase-mark" style={{ left: `clamp(5px, ${at(m.date)}%, calc(100% - 5px))` }} title={m.label} />
        ))}
        {now !== null && <NowLine at={now} />}
      </div>
      <div className="dl-phase-labels" aria-hidden>
        {phases.map((p, i) => (
          <span key={i} data-state={p.state} style={{ flexGrow: dated ? Math.max(1, dayNo(p.end!) - dayNo(p.start!)) : 1 }}>{p.quiet ? null : p.label}</span>
        ))}
      </div>
      {late && <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-danger-ink"><AlertCircle size={13} aria-hidden />{late}</span>}
      {!late && current && phases.length > 1 && <span className="sr-only">Now in {current.label}</span>}
    </div>
  );
}

/**
 * Stages as pills on a soft track: done steps carry a check, the current step is filled with ink, later ones are
 * plain text. With `onChange`, pressing a step moves the record there. Scrolls sideways on a phone, current in view.
 */
export function StageStepper<T extends string>({ stages, value, onChange, label, disabled }: {
  stages: { value: T; label: string }[]; value: T; onChange?: (v: T) => void; label: string; disabled?: boolean;
}) {
  const track = useRef<HTMLOListElement>(null);
  const at = stages.findIndex((s) => s.value === value);
  useLayoutEffect(() => {
    const el = track.current, cur = el?.querySelector<HTMLElement>("[aria-current]");
    if (!el || !cur) return;
    el.style.paddingRight = "";
    if (el.scrollWidth <= el.clientWidth) return;
    // Rest on a step's left edge, never mid-word (spec 2026-12-02 §3d): the step before the current one whole when both
    // fit, else the current one. Near the end the track gets just enough room after its last step to scroll there
    // (Fable review: the end of the track clamped the scroll and cut "Qualified").
    const prev = (cur.closest("li")?.previousElementSibling as HTMLElement | null) ?? null;
    const want = Math.max(0, prev && cur.offsetLeft + cur.offsetWidth - prev.offsetLeft <= el.clientWidth - 8 ? prev.offsetLeft - 4 : cur.offsetLeft - 4);
    const max = el.scrollWidth - el.clientWidth;
    if (want > max) el.style.paddingRight = `${4 + want - max}px`;
    el.scrollLeft = want;
  }, [value]);
  return (
    <ol ref={track} className="dl-stepper" aria-label={label}>
      {stages.map((s, i) => {
        const state = i < at ? "done" : i === at ? "current" : "later";
        const inner = <>{state === "done" && <><Check size={12} strokeWidth={2.6} aria-hidden /><span className="sr-only">Done: </span></>}{s.label}</>;
        return (
          <li key={s.value}>
            {onChange
              ? <button type="button" className="dl-step" data-state={state} aria-current={state === "current" ? "step" : undefined} disabled={disabled} onClick={() => s.value !== value && onChange(s.value)}>{inner}</button>
              : <span className="dl-step" data-state={state} aria-current={state === "current" ? "step" : undefined}>{inner}</span>}
          </li>
        );
      })}
    </ol>
  );
}

/** Up to two initials on one of four tints chosen from the name, so a person keeps theirs everywhere. */
export function Avatar({ name, size = 28, className }: { name: string; size?: 20 | 28; className?: string }) {
  const words = name.trim().split(/\s+/).filter((w) => /\p{L}|\p{N}/u.test(w));
  const initials = (words.length > 1 ? words[0]![0]! + words[words.length - 1]![0]! : (words[0] ?? "?").slice(0, 2)).toUpperCase();
  let h = 0; for (const c of name) h = (h * 31 + c.codePointAt(0)!) >>> 0;
  return <span aria-hidden className={cn("dl-avatar", className)} data-size={size} data-tint={(h % 4) + 1}>{initials}</span>;
}

/** Faint lines 24 px apart with one now line at this time of day: the ground under an empty state. */
export function DayGrid({ children, className, now = true, ...props }: ComponentProps<"div"> & { now?: boolean }) {
  const d = new Date();
  const at = ((d.getHours() * 60 + d.getMinutes()) / 1440) * 100;
  return (
    <div className={cn("dl-day-grid", className)} {...props}>
      {now && <span aria-hidden className="dl-day-grid-now" style={{ top: `${Math.max(12, Math.min(88, at))}%` }} />}
      <div className="dl-day-grid-body">{children}</div>
    </div>
  );
}

/** Ids whose number has already risen this session: a page shows its rise once, then only on a change. */
const risen = new Set<string>();
/**
 * A number whose digits rise into place, 25 ms apart, when it first appears in a session (with an `id`) and whenever
 * it changes on screen; never on a refetch that returns the same value.
 */
export function DigitRise({ value, id, className }: { value: string; id?: string; className?: string }) {
  const prev = useRef<string | null>(null);
  const animated = useRef<string | null>(null);
  // A change (or a first sight with an id) starts a rise; a later re-render with the same value keeps it running.
  if (prev.current === null ? !!id && !risen.has(id) : prev.current !== value) animated.current = value;
  useEffect(() => { prev.current = value; if (id) risen.add(id); });
  if (animated.current !== value) return <span className={className}>{value}</span>;
  return (
    // The digits are hidden from assistive tech; ::before reads the whole value once (and stays out of copied text).
    <span key={value} className={cn("dl-rise", className)} data-value={value}>
      {[...value].map((ch, i) => <span key={i} aria-hidden style={{ "--i": i } as CSSProperties}>{ch}</span>)}
    </span>
  );
}

/** Children with a Stat-like look in the lead tile: for record tiles that are not `Stat` (a project's days left). */
export function LeadTile({ className, children, ...props }: ComponentProps<"div"> & { children: ReactNode }) {
  return <div className={cn("dl-lead dl-day-lines", className)} data-lead-tile {...props}>{children}</div>;
}
