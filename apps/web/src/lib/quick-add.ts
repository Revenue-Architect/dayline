import * as chrono from "chrono-node/en";
import { Temporal } from "temporal-polyfill";

export interface QuickAdd {
  /** The title with the date phrase taken out. */
  title: string;
  /** The due instant; for an all-day due, the start of that date in the workspace's time zone. Null when the text plans a block instead. */
  dueAt: string | null;
  allDay: boolean;
  /** A time range ("2-3pm") or a time with a length ("2pm 45m") plans a block (spec 2026-12-01 §3.3); the deadline stays unset. */
  plannedAt?: string;
  estimateMinutes?: number;
  /** "every monday" and the like: the repeat rule, with the first occurrence as the due date. */
  recurrence?: string;
  /** The phrase that was read as the date, where it was in the text. */
  match: { index: number; text: string };
}

// A casual time of day ("tonight", "this evening") keeps its time even though chrono marks the hour as implied.
const CASUAL_TIME = /^casualReference\/(tonight|evening|morning|afternoon|noon|midnight|night)$/;
const CONNECTOR = /\s+(by|on|at|for|in|due|before)\s*$/i;
// "in 2 hours", "in an hour and 30 minutes": elapsed time, added to the instant (chrono adds it with the
// browser's local clock, which slips an hour across that zone's DST change; Codex review 2026-11-29).
const DURATION = /(\d+(?:\.\d+)?|an?|one)\s*(hours?|hrs?|h|minutes?|mins?|m)\b/gi;
function elapsedMs(text: string): number {
  let ms = 0;
  for (const [, n, unit] of text.matchAll(DURATION)) ms += (/^\d/.test(n!) ? Number(n) : 1) * (/^h/i.test(unit!) ? 3_600_000 : 60_000);
  return ms;
}
/** A length right after a time: "2pm 45m", "9am 1.5h". */
const LENGTH = /^\s*(\d+(?:\.\d+)?)\s*(h|hrs?|hours?|m|mins?|minutes?)\b/i;

const DAYS: Record<string, string> = { mon: "MO", tue: "TU", wed: "WE", thu: "TH", fri: "FR", sat: "SA", sun: "SU" };
/** "every monday", "every other friday", "every weekday", "each month". */
const REPEAT = /\b(every|each)\s+(other\s+)?(day|weekday|week|month|year|(mon|tue|wed|thu|fri|sat|sun)[a-z]*?)s?\b/i;
function repeatRule(m: RegExpExecArray): { rule: string; day: string | null } | null {
  const unit = m[3]!.toLowerCase();
  const every = m[2] ? ";INTERVAL=2" : "";
  const day = m[4] ? DAYS[m[4].toLowerCase()] : undefined;
  if (day) return { rule: `FREQ=WEEKLY${every};BYDAY=${day}`, day: m[3]! };
  if (m[4]) return null;
  const rule = { day: "FREQ=DAILY", weekday: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", week: "FREQ=WEEKLY", month: "FREQ=MONTHLY", year: "FREQ=YEARLY" }[unit];
  return rule ? { rule: rule + (unit === "weekday" ? "" : every), day: null } : null;
}

const instantOf = (date: Temporal.PlainDate, hour: number, minute: number, tz: string) =>
  new Date(date.toPlainDateTime({ hour, minute }).toZonedDateTime(tz, { disambiguation: "compatible" }).epochMilliseconds).toISOString();
const plainOf = (c: chrono.ParsedResult["start"]) => Temporal.PlainDate.from({ year: c.get("year")!, month: c.get("month")!, day: c.get("day")! });
const tidy = (s: string) => s.replace(/\s{2,}/g, " ").trim();

/**
 * A due date (or a planned block, or a repeat) read out of a quick-add title (plan 2026-11-29 D9, spec 2026-12-01
 * §3.3), or null to keep the text as typed. chrono-node takes only a numeric offset as its reference zone, so the
 * reference is the workspace's offset at `now`, and the date it reads is then placed in the workspace's IANA zone
 * (DST-correct, Temporal "compatible"). A single date or time is a due date, as before; "2-3pm" or "2pm 45m" plans a
 * block; "every monday" sets the weekly rule with Monday as the first due date. Kept literal: a date range, two
 * competing dates, or a phrase that is the whole title.
 */
export function parseQuickAdd(text: string, tz: string, now = Date.now(), keep?: string | null): QuickAdd | null {
  const rep = keep && REPEAT.exec(text)?.[0] === keep ? null : REPEAT.exec(text);
  if (rep) {
    const r = repeatRule(rep);
    if (!r) return null;
    // The day name stays for chrono to read the first occurrence; the rest of the phrase leaves the title.
    const rest = tidy(text.slice(0, rep.index) + " " + (r.day ?? "") + " " + text.slice(rep.index + rep[0].length));
    const first = parseQuickAdd(rest, tz, now, keep);
    // A planned block doesn't repeat here, and "tomorrow 2pm every Thursday" names two days: both stay text.
    if (first?.plannedAt || (r.day && !first)) return null;
    const title = first ? first.title : tidy(text.slice(0, rep.index).replace(CONNECTOR, "") + " " + text.slice(rep.index + rep[0].length));
    if (!title) return null;
    let due = first?.dueAt ? Temporal.Instant.from(first.dueAt).toZonedDateTimeISO(tz) : Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(tz).startOfDay();
    // "every weekday" said on a Saturday starts on Monday.
    if (rep[3]!.toLowerCase() === "weekday") while (due.dayOfWeek > 5) due = due.add({ days: 1 });
    return { title, recurrence: r.rule, match: { index: rep.index, text: rep[0] }, dueAt: new Date(due.epochMilliseconds).toISOString(), allDay: first ? first.allDay : true };
  }

  const offset = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(tz).offsetNanoseconds / 60e9;
  // `keep`: a phrase the person kept as text; it stays in the title and doesn't compete with another date.
  // chrono reads a bare length ("45m") as a time of its own; right after another date it is that one's length.
  const results = chrono.parse(text, { instant: new Date(now), timezone: offset }, { forwardDate: true })
    .filter((x, i, all) => x.text !== keep && !(i > 0 && LENGTH.test(x.text) && LENGTH.exec(x.text)![0].length === x.text.length));
  if (results.length !== 1) return null;
  const r = results[0]!;
  // A repeat this doesn't read ("each week on Friday") stays text.
  if (/\b(every|each)\b/i.test(text.slice(0, r.index))) return null;
  const tags = [...r.tags()];
  const timed = r.start.isCertain("hour") || tags.some((t) => CASUAL_TIME.test(t));
  const relative = tags.includes("result/relativeDateAndTime");
  // A length right after a time ("2pm 45m") is taken out of the title with it.
  const after = text.slice(r.index + r.text.length);
  const len = timed && !relative && !r.end ? LENGTH.exec(after) : null;
  const phrase = r.text + (len ? len[0] : "");
  const title = tidy(text.slice(0, r.index).replace(CONNECTOR, "") + " " + text.slice(r.index + phrase.length));
  if (!title) return null;
  const match = { index: r.index, text: phrase };
  const at = (iso: string, allDay: boolean): QuickAdd => ({ title, dueAt: iso, allDay, match });

  // A range of times on one day plans that block; a range of dates stays text.
  if (r.end) {
    if (!r.start.isCertain("hour") || !r.end.isCertain("hour")) return null;
    let start = instantOf(plainOf(r.start), r.start.get("hour")!, r.start.get("minute") ?? 0, tz);
    const end = instantOf(plainOf(r.end), r.end.get("hour")!, r.end.get("minute") ?? 0, tz);
    const minutes = Math.round((Date.parse(end) - Date.parse(start)) / 60_000);
    // "2-3pm PST" names its own zone (chrono may put it on either end): an exact instant already.
    if (r.start.isCertain("timezoneOffset")) start = r.start.date().toISOString();
    else if (r.end.isCertain("timezoneOffset")) start = new Date(r.end.date().getTime() - minutes * 60_000).toISOString();
    if (minutes < 5 || minutes > 1440) return null;
    return { title, dueAt: null, allDay: false, plannedAt: start, estimateMinutes: minutes, match };
  }
  // "in 2 hours" is elapsed time, and "3pm EST" names its own zone: both are exact instants already.
  const elapsed = relative ? elapsedMs(r.text) : 0;
  if (elapsed > 0) return at(new Date(now + elapsed).toISOString(), false);
  if (relative || (timed && r.start.isCertain("timezoneOffset"))) return at(r.start.date().toISOString(), false);
  const date = plainOf(r.start);
  if (!timed) return at(new Date(date.toZonedDateTime({ timeZone: tz }).epochMilliseconds).toISOString(), true);
  const iso = instantOf(date, r.start.get("hour") ?? 0, r.start.get("minute") ?? 0, tz);
  if (len) {
    const minutes = Math.round(Number(len[1]) * (/^h/i.test(len[2]!) ? 60 : 1));
    if (minutes >= 5 && minutes <= 1440) return { title, dueAt: null, allDay: false, plannedAt: iso, estimateMinutes: minutes, match };
  }
  return at(iso, false);
}

/** How a parsed due or block reads in a preview: "Mon 30 Nov, 3:00 pm", "Thu 3 Dec" for all day, "Tue 1 Dec, 2:00 pm · 1 h" planned. */
export function quickAddLabel(q: QuickAdd, tz: string): string {
  const when = q.plannedAt ?? q.dueAt;
  if (!when) return "";
  const d = new Date(when);
  const day = new Intl.DateTimeFormat(undefined, { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(d);
  const text = q.allDay ? day : `${day}, ${new Intl.DateTimeFormat(undefined, { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(d)}`;
  const length = q.estimateMinutes ? ` · ${q.estimateMinutes < 60 ? `${q.estimateMinutes} min` : `${+(q.estimateMinutes / 60).toFixed(2)} h`}` : "";
  return text + length;
}

/** The chip's words: what will be set, as the person reads it. */
export function quickAddChip(q: QuickAdd, tz: string): string {
  return `${q.plannedAt ? "Planned" : "Due"} ${quickAddLabel(q, tz)}${q.recurrence ? ", repeats" : ""}`;
}

/** What tasks_create gets for a parsed title. */
export function quickAddFields(q: QuickAdd) {
  return {
    title: q.title,
    ...(q.dueAt ? { due_at: q.dueAt, due_all_day: q.allDay } : {}),
    ...(q.plannedAt ? { planned_at: q.plannedAt, estimate_minutes: q.estimateMinutes } : {}),
    ...(q.recurrence ? { recurrence: q.recurrence } : {}),
  };
}
