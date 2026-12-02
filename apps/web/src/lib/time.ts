import { Temporal } from "temporal-polyfill";

export function relative(iso: string | null, now = Date.now()): string {
  if (!iso) return "";
  const d = Date.parse(iso) - now;
  const abs = Math.abs(d);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (abs < 60_000) return "now";
  if (abs < 3_600_000) return rtf.format(Math.round(d / 60_000), "minute");
  if (abs < 86_400_000) return rtf.format(Math.round(d / 3_600_000), "hour");
  return rtf.format(Math.round(d / 86_400_000), "day");
}

export function dayLabel(date: Date, tz: string): string {
  return new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric", timeZone: tz }).format(date);
}

/** Today's calendar date in `tz`, as YYYY-MM-DD. */
export function localDate(tz: string, now = Date.now()): string {
  const p = partsIn(tz, now);
  return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

/** Whole days from date `a` to date `b` (both YYYY-MM-DD). */
export function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = a.split("-").map(Number); const [by, bm, bd] = b.split("-").map(Number);
  return Math.round((Date.UTC(by!, bm! - 1, bd!) - Date.UTC(ay!, am! - 1, ad!)) / 86_400_000);
}

/** Date `d` (YYYY-MM-DD) moved by `n` days. */
export function addDays(d: string, n: number): string {
  const [y, m, day] = d.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, day! + n)).toISOString().slice(0, 10);
}

export function inHours(h: number, now = Date.now()): string { return new Date(now + h * 3_600_000).toISOString(); }

/** Wall-clock parts of instant `t` in `tz`. */
function partsIn(tz: string, t: number) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", weekday: "short" });
  const p = Object.fromEntries(f.formatToParts(t).map((x) => [x.type, x.value]));
  return { y: +p.year!, m: +p.month!, d: +p.day!, h: +p.hour! % 24, min: +p.minute!, s: +p.second!, weekday: p.weekday! };
}

/** The instant when it is `hour`:00 in `tz`, `days` calendar days after today there. */
export function atLocal(tz: string, days: number, hour: number, now = Date.now()): string {
  const today = partsIn(tz, now);
  const wall = Date.UTC(today.y, today.m - 1, today.d + days, hour);
  const offset = (t: number) => { const p = partsIn(tz, t); return Date.UTC(p.y, p.m - 1, p.d, p.h % 24, p.min, p.s) - Math.floor(t / 1000) * 1000; };
  let t = wall - offset(wall);
  t = wall - offset(t); // a DST change between the guess and the answer
  return new Date(t).toISOString();
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Format an ISO instant for an `<input type="datetime-local">` in the workspace's timezone (`tz`). */
export function toDatetimeLocal(iso: string | null | undefined, tz: string): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return "";
  const p = partsIn(tz, t);
  return `${String(p.y).padStart(4, "0")}-${pad2(p.m)}-${pad2(p.d)}T${pad2(p.h % 24)}:${pad2(p.min)}`;
}

/**
 * Convert an `<input type="datetime-local">` wall-clock value in `tz` back to a UTC ISO instant.
 * A time skipped by a DST jump moves forward (02:30 → 03:30) and a repeated one takes the first
 * occurrence, as calendars do. `previous` is the instant the field started from: when the field is
 * unchanged it is kept, so saving a task due at the second 01:30 of a fall-back night doesn't move it.
 */
export function fromDatetimeLocal(value: string, tz: string, previous?: string | null): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!m) return null;
  if (previous && toDatetimeLocal(previous, tz) === value.trim()) return new Date(previous).toISOString();
  try {
    const wall = Temporal.PlainDateTime.from({ year: +m[1]!, month: +m[2]!, day: +m[3]!, hour: +m[4]!, minute: +m[5]!, second: +(m[6] ?? 0) }, { overflow: "reject" });
    return new Date(wall.toZonedDateTime(tz, { disambiguation: "compatible" }).epochMilliseconds).toISOString();
  } catch {
    return null;
  }
}

/** The instant a workspace date (YYYY-MM-DD) starts in `tz`: how an all-day due is stored (plan 2026-11-29 D2). */
export function startOfDate(date: string, tz: string): string { return fromDatetimeLocal(`${date}T00:00`, tz)!; }

/** A due is overdue once its moment passes; an all-day due only once its whole workspace day has. */
export function isOverdue(dueAt: string, allDay: boolean, tz: string, now = Date.now()): boolean {
  return allDay ? localDate(tz, Date.parse(dueAt)) < localDate(tz, now) : Date.parse(dueAt) < now;
}

/**
 * "Due …" text: an all-day due names its day (today, tomorrow, Thu 3 Dec). A timed one due within the coming
 * week names its day and time ("tomorrow, 3:00 PM"; QA Vera, 2026-11-29); otherwise it is relative.
 */
export function dueText(dueAt: string, allDay: boolean, tz: string, now = Date.now()): string {
  const days = daysBetween(localDate(tz, now), localDate(tz, Date.parse(dueAt)));
  if (!allDay) {
    if (Date.parse(dueAt) < now || days > 6) return relative(dueAt, now);
    const time = new Intl.DateTimeFormat(undefined, { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(new Date(dueAt));
    const day = days <= 1 ? new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(days, "day") : new Intl.DateTimeFormat(undefined, { timeZone: tz, weekday: "short" }).format(new Date(dueAt));
    return `${day}, ${time}`;
  }
  if (days >= -1 && days <= 1) return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(days, "day");
  return new Intl.DateTimeFormat(undefined, { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(new Date(dueAt));
}

export interface SnoozePreset { id: string; label: string; until: string }

/** Snooze choices in the workspace's timezone; "This evening" only while it is still ahead. */
export function snoozePresets(tz: string, now = Date.now()): SnoozePreset[] {
  const local = partsIn(tz, now);
  const toMonday = ((7 - ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(local.weekday)) % 7) || 7;
  return [
    { id: "3h", label: "In 3 hours", until: inHours(3, now) },
    ...(local.h < 17 ? [{ id: "evening", label: "This evening", until: atLocal(tz, 0, 18, now) }] : []),
    { id: "tomorrow", label: "Tomorrow morning", until: atLocal(tz, 1, 8, now) },
    { id: "week", label: "Next week", until: atLocal(tz, toMonday, 8, now) },
  ];
}

/** An instant as a person reads it: "Mon 30 Nov, 9:14 AM" in the workspace's timezone. */
export function whenText(iso: string, tz: string): string {
  return new Intl.DateTimeFormat(undefined, { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
}

/** A calendar date (YYYY-MM-DD) in words: "31 Dec 2026". An ISO date is a storage format (unslop review, 2026-11-30). */
export function dateText(isoDate: string): string {
  return new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${isoDate.slice(0, 10)}T12:00:00Z`));
}

export function shortWhen(iso: string, tz: string): string {
  return new Intl.DateTimeFormat(undefined, { timeZone: tz, weekday: "short", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
}

export function timeRange(startIso: string, endIso: string, tz: string): string {
  const s = new Date(startIso), e = new Date(endIso);
  const fmt = new Intl.DateTimeFormat(undefined, { timeZone: tz, hour: "numeric", minute: "2-digit" });
  return e.getTime() > s.getTime() ? fmt.formatRange(s, e) : fmt.format(s);
}
