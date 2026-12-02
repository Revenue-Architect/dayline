import type { ReactNode } from "react";
import { AlertCircle, ArrowRight, ArrowUpRight, Check, Clock, Minus, type LucideIcon } from "lucide-react";
import { DigitRise, StatStrip, cn } from "@dayline/ui";
import chartPalette from "@dayline/ui/chart-palette.json";
import { useTheme } from "../lib/theme";

/**
 * Dashboard widgets (founder, 2026-11-30: "take better widgets from KaizenOS", ideas only, ADR-023; spec
 * 2026-11-30 §7): Stat, Split, Attention, Meter and Ring. One set of components, used by Dayline's own screens
 * (Today, Finance, CRM) and by generated UI (genui/define.ts), so the agent's dashboards look the same.
 * Tiles are a neutral sunk fill with a 12 px radius: no border, no shadow, no accent edge (design rule #1).
 * Colour comes from the status roles (StatusPill's meanings) and, for categories, the chart series. A row of tiles
 * may lead with one inverted tile in the frame's colour, once per page (identity kit, spec 2026-12-01 §4.3).
 */
export type Tone = "ok" | "info" | "warn" | "danger" | "neutral";

const TEXT: Record<Tone, string> = { ok: "text-ok-ink", info: "text-info", warn: "text-warn", danger: "text-danger-ink", neutral: "text-ink-muted" };
const FILL: Record<Tone, string> = { ok: "bg-ok", info: "bg-info", warn: "bg-warn", danger: "bg-danger-ink", neutral: "bg-ink-faint" };
const STROKE: Record<Tone, string> = { ok: "stroke-ok", info: "stroke-info", warn: "stroke-warn", danger: "stroke-danger-ink", neutral: "stroke-ink-faint" };
const GLYPH: Record<Tone, LucideIcon> = { ok: Check, info: ArrowRight, warn: Clock, danger: AlertCircle, neutral: Minus };

/**
 * A money amount in its currency (never summed across currencies), else the value as given. Always `en-US`, so "$"
 * means USD for every viewer and another currency carries its code ("CA$"); a browser's own locale would draw USD as
 * "US$" in Canada (founder: USD for everything, 2026-11-30). A decimal string is formatted as is, never through a float.
 */
export function money(value: string | number, currency?: string | null): string {
  if (!currency) return typeof value === "number" ? value.toLocaleString() : value;
  try { return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(value as unknown as number); } catch { return `${value} ${currency}`; }
}

const tile = "rounded-[12px] bg-panel-sunk";

/** One number that matters: a label, the value, one line of context. Only the context and glyph take a status colour. */
export function Stat({ label, value, context, tone, currency, icon, href, onOpen }: {
  label: string; value: string | number; context?: ReactNode; tone?: Tone; currency?: string | null;
  /** A module's glyph (it takes the module tint through `data-mod`, docs/08-ui-system.md §1). */
  icon?: ReactNode;
  href?: string; onOpen?: (href: string) => void;
}) {
  const Glyph = tone && tone !== "neutral" ? GLYPH[tone] : null;
  const body = (
    <>
      <span className="flex min-h-6 items-center justify-between gap-2">
        <span className="text-[12.5px] font-semibold text-ink-muted">{label}</span>
        {icon ? <span className="grid size-6 shrink-0 place-items-center rounded-[8px] bg-card">{icon}</span>
          : Glyph && <span className={cn("grid size-6 shrink-0 place-items-center rounded-[8px] bg-card", TEXT[tone!])}><Glyph size={13} aria-hidden /></span>}
      </span>
      <DigitRise id={label} value={money(value, currency)} className="dl-num text-ink [overflow-wrap:anywhere]" />
      {context != null && context !== "" && <span className={cn("text-[12.5px]", tone ? TEXT[tone] : "text-ink-faint")}>{context}</span>}
    </>
  );
  const cls = cn(tile, "flex min-w-0 flex-col gap-1 p-3.5");
  return href
    ? <a href={href} data-widget="stat" className={cn(cls, "text-inherit no-underline transition-colors hover:bg-line")} onClick={onOpen ? (e) => { e.preventDefault(); onOpen(href); } : undefined}>{body}</a>
    : <div data-widget="stat" className={cls}>{body}</div>;
}

/**
 * Stats share a row: as many as fit at 150 px or more, two per row on a phone. With `lead`, the first is the page's
 * lead tile (inverted, 40 px numerals, 1.45 parts): give it the one number the page is about.
 */
export function Stats({ children, lead }: { children: ReactNode; lead?: boolean }) {
  return <StatStrip lead={lead}>{children}</StatStrip>;
}

export interface SplitPart { label: string; count: number; tone?: Tone }
/** One bar in parts and a legend. Parts that are states take the status colours; categories take the chart series. */
export function Split({ parts, title }: { parts: SplitPart[]; title?: string }) {
  const total = parts.reduce((s, p) => s + Math.max(0, p.count), 0);
  const byState = parts.some((p) => p.tone);
  const palette = useTheme().theme === "dark" ? chartPalette.dark : chartPalette.light;
  const series = (i: number) => ({ background: palette[i % palette.length] });
  return (
    <div data-widget="split" className="flex flex-col gap-2">
      {title && <span className="text-[12.5px] font-semibold text-ink-muted">{title}</span>}
      <div className="flex h-2.5 w-full gap-[3px] overflow-hidden rounded-full bg-line" role="img" aria-label={parts.map((p) => `${p.label} ${p.count}`).join(", ")}>
        {total > 0 && parts.filter((p) => p.count > 0).map((p, i) => (
          <span key={p.label} className={cn("h-full first:rounded-l-full last:rounded-r-full", byState && FILL[p.tone ?? "neutral"])} style={{ flexGrow: p.count, ...(byState ? {} : series(parts.indexOf(p))) }} />
        ))}
      </div>
      <ul className="m-0 flex list-none flex-wrap gap-x-3.5 gap-y-1 p-0 text-[12.5px]">
        {parts.map((p, i) => (
          <li key={p.label} className="inline-flex items-center gap-1.5 text-ink-muted">
            <span aria-hidden className={cn("size-2 rounded-full", byState && FILL[p.tone ?? "neutral"])} style={byState ? undefined : series(i)} />
            {p.label}<span className="tabular-nums text-ink">{p.count}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface AttentionItem { title: string; reason?: string; value?: string; tone?: Tone; href?: string | null }
/** A few rows that need a look: a status glyph, the record, why, and a value at the right. */
export function Attention({ items, empty, onOpen }: { items: AttentionItem[]; empty?: string; onOpen?: (href: string) => void }) {
  if (!items.length) return empty ? <p className="m-0 text-[12.5px] text-ink-faint">{empty}</p> : null;
  return (
    <ul data-widget="attention" className="m-0 flex list-none flex-col p-0">
      {items.slice(0, 5).map((it, i) => {
        const Glyph = GLYPH[it.tone ?? "info"];
        const title = it.href
          ? <a href={it.href} className="inline-flex items-center gap-1 font-medium text-ink no-underline hover:underline" onClick={onOpen ? (e) => { e.preventDefault(); onOpen(it.href!); } : undefined}>{it.title}<ArrowUpRight size={11} aria-hidden className="text-ink-faint" /></a>
          : <span className="font-medium text-ink">{it.title}</span>;
        return (
          <li key={i} className="flex items-start gap-2.5 border-t border-line py-2 first:border-t-0 first:pt-0.5">
            <Glyph size={14} aria-hidden className={cn("mt-[3px] shrink-0", TEXT[it.tone ?? "info"])} />
            <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-sm">
              <span className="flex min-w-0 flex-col">
                {title}
                {it.reason && <span className="text-[12.5px] text-ink-muted">{it.reason}</span>}
              </span>
              {it.value && <span className="shrink-0 tabular-nums text-ink">{it.value}</span>}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

const pctOf = (value: number, max: number) => (max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0);

/** Progress as a bar: label, a 6 px bar on the line colour, "400 of 1,200". */
export function Meter({ label, value, max, tone = "info", caption }: { label: string; value: number; max: number; tone?: Tone; caption?: string }) {
  const p = pctOf(value, max);
  return (
    <div data-widget="meter" className="flex flex-col gap-1.5">
      <span className="flex items-baseline justify-between gap-2 text-[12.5px]">
        <span className="font-semibold text-ink-muted">{label}</span>
        <span className="tabular-nums text-ink-muted">{caption ?? `${value.toLocaleString()} of ${max.toLocaleString()}`}</span>
      </span>
      <span className="h-1.5 w-full overflow-hidden rounded-full bg-line" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value}>
        <span className={cn("block h-full rounded-full", FILL[p >= 100 && tone === "info" ? "ok" : tone])} style={{ width: `${p}%` }} />
      </span>
    </div>
  );
}

/** Progress as a ring with the number inside, or a check once complete. */
export function Ring({ label, value, max, tone = "info", size = 64 }: { label: string; value: number; max: number; tone?: Tone; size?: number }) {
  const p = pctOf(value, max);
  const done = p >= 100;
  const r = (size - 7) / 2, c = 2 * Math.PI * r;
  const t: Tone = done && tone === "info" ? "ok" : tone;
  return (
    <span data-widget="ring" className="relative inline-grid shrink-0 place-items-center" style={{ width: size, height: size }} role="img" aria-label={`${label}: ${Math.round(p)}%`}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" aria-hidden>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={size > 30 ? 6 : 3} className="stroke-line" />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={size > 30 ? 6 : 3} strokeLinecap="round" className={STROKE[t]} strokeDasharray={`${(p / 100) * c} ${c}`} />
      </svg>
      <span className={cn("absolute font-bold tabular-nums", size > 30 ? "text-[15px]" : "text-[0px]", done && TEXT[t])}>
        {done ? <Check size={size > 30 ? 20 : 10} strokeWidth={3} aria-hidden /> : `${Math.round(p)}%`}
      </span>
    </span>
  );
}
