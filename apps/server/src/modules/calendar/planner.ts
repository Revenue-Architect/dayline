import { Temporal } from "temporal-polyfill";
import type { BusyBlock, CalendarEvent, DayLoad, FreeSlot, WorkingHours } from "@dayline/contracts";

/**
 * Free time and load (spec 2026-12-01 §3.3, Calendar-master's getFreeSlotsForDay): pure functions over busy blocks
 * and the workspace's working hours, all wall-clock work done in the workspace's IANA zone so a day with a clock
 * change has the right length.
 */
export const DEFAULT_HOURS: WorkingHours = { days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00" };
/** `within: "any"`: Calendar-master's wider window, every day. */
const ANY: WorkingHours = { days: [1, 2, 3, 4, 5, 6, 7], start: "06:00", end: "22:00" };
const QUARTER = 15 * 60_000;
const MIN = 60_000;

type Span = { start: number; end: number };

/** Meetings that hold time: timed, not shown as free, not declined. */
export function meetingBlocks(events: CalendarEvent[]): BusyBlock[] {
  return events
    .filter((e) => !e.allDay && !e.free && Date.parse(e.end) > Date.parse(e.start) && !e.attendees.some((a) => a.self && a.response === "declined"))
    .map((e) => ({ start: e.start, end: e.end, ref: e.ref, title: e.title }));
}

/** The local dates the instant range [from, to) touches. */
function datesIn(from: number, to: number, tz: string): Temporal.PlainDate[] {
  const out: Temporal.PlainDate[] = [];
  let d = Temporal.Instant.fromEpochMilliseconds(from).toZonedDateTimeISO(tz).toPlainDate();
  const last = Temporal.Instant.fromEpochMilliseconds(to - 1).toZonedDateTimeISO(tz).toPlainDate();
  while (Temporal.PlainDate.compare(d, last) <= 0) { out.push(d); d = d.add({ days: 1 }); }
  return out;
}

const at = (d: Temporal.PlainDate, hm: string, tz: string) => {
  const [h, m] = hm.split(":").map(Number);
  return d.toPlainDateTime({ hour: h!, minute: m! }).toZonedDateTime(tz, { disambiguation: "compatible" }).epochMilliseconds;
};

/** The working window of one local date, or null on a day off. */
function workWindow(d: Temporal.PlainDate, hours: WorkingHours, tz: string): Span | null {
  if (!hours.days.includes(d.dayOfWeek)) return null;
  return { start: at(d, hours.start, tz), end: at(d, hours.end, tz) };
}

const dayBounds = (d: Temporal.PlainDate, tz: string): Span => ({
  start: d.toZonedDateTime({ timeZone: tz }).epochMilliseconds,
  end: d.add({ days: 1 }).toZonedDateTime({ timeZone: tz }).epochMilliseconds,
});

/** Overlapping spans merged, earliest first. */
function merge(spans: Span[]): Span[] {
  const s = spans.filter((x) => x.end > x.start).sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  for (const x of s) {
    const last = out[out.length - 1];
    if (last && x.start <= last.end) last.end = Math.max(last.end, x.end);
    else out.push({ ...x });
  }
  return out;
}
const toSpans = (busy: BusyBlock[]): Span[] => busy.map((b) => ({ start: Date.parse(b.start), end: Date.parse(b.end) }));
const clip = (spans: Span[], w: Span) => spans.map((x) => ({ start: Math.max(x.start, w.start), end: Math.min(x.end, w.end) })).filter((x) => x.end > x.start);
const minutes = (spans: Span[]) => Math.round(spans.reduce((n, x) => n + (x.end - x.start), 0) / MIN);

/** The gaps in a window around merged busy spans. */
function gaps(w: Span, busy: Span[]): Span[] {
  const out: Span[] = [];
  let t = w.start;
  for (const b of clip(busy, w)) { if (b.start > t) out.push({ start: t, end: b.start }); t = Math.max(t, b.end); }
  if (w.end > t) out.push({ start: t, end: w.end });
  return out;
}

/**
 * Free slots of at least `duration` minutes in [from, to), inside working hours (or 6:00 to 22:00 for "any"). Each
 * slot is a whole gap, its start rounded up to the quarter hour (every real UTC offset is a whole quarter hour, so
 * rounding the instant rounds the wall clock).
 */
export function findFreeSlots(opts: { busy: BusyBlock[]; from: number; to: number; tz: string; hours: WorkingHours; within: "working_hours" | "any"; duration: number; limit: number }): FreeSlot[] {
  const hours = opts.within === "any" ? ANY : opts.hours;
  const busy = merge(toSpans(opts.busy));
  const out: FreeSlot[] = [];
  for (const d of datesIn(opts.from, opts.to, opts.tz)) {
    const w = workWindow(d, hours, opts.tz);
    if (!w) continue;
    const win = { start: Math.max(w.start, opts.from), end: Math.min(w.end, opts.to) };
    if (win.end <= win.start) continue;
    for (const g of gaps(win, busy)) {
      const start = Math.ceil(g.start / QUARTER) * QUARTER;
      if (g.end - start >= opts.duration * MIN) out.push({ start: new Date(start).toISOString(), end: new Date(g.end).toISOString() });
      if (out.length >= opts.limit) return out;
    }
  }
  return out;
}

/** Each local day's load in [from, to): meetings and planned work against the working day (spec §3.3). */
export function dayLoads(opts: { meetings: BusyBlock[]; planned: BusyBlock[]; dueUnplanned: { ref: string; title: string; date: string }[]; from: number; to: number; tz: string; hours: WorkingHours }): DayLoad[] {
  const meetings = merge(toSpans(opts.meetings));
  const planned = merge(toSpans(opts.planned));
  const all = merge([...meetings, ...planned]);
  return datesIn(opts.from, opts.to, opts.tz).map((d) => {
    const day = dayBounds(d, opts.tz);
    const w = workWindow(d, opts.hours, opts.tz);
    const workingMinutes = w ? Math.round((w.end - w.start) / MIN) : 0;
    const meetingMinutes = minutes(clip(meetings, day));
    const plannedMinutes = minutes(clip(planned, day));
    const freeMinutes = w ? minutes(gaps(w, all)) : 0;
    const date = d.toString();
    return {
      date, meetingMinutes, plannedMinutes, workingMinutes, freeMinutes,
      over: workingMinutes > 0 && meetingMinutes + plannedMinutes > workingMinutes,
      unplannedDue: opts.dueUnplanned.filter((x) => { const t = Date.parse(x.date); return t >= day.start && t < day.end; }).map(({ ref, title }) => ({ ref, title })),
    };
  });
}
