/**
 * Live verification script for explicit scheduling-correction learning (Commit 5.3).
 *
 * Drives a running Dayline server over the same HTTP API as the web app:
 *   DAYLINE_OWNER_EMAIL=... DAYLINE_OWNER_PASSWORD=... \
 *     npx tsx apps/server/scripts/verify-correction-learning.ts \
 *     [--dayline-url http://127.0.0.1:4400] \
 *     [--step setup|correct|controls|after-restart|forget|all] \
 *       (all = setup, correct and controls; restart the runtime, then run after-restart and forget)
 *     [--timezone America/Toronto] \
 *     [--state <tmpdir>/dayline-correction-state.json]
 *
 * Never prints or stores credentials, session cookies, or CSRF tokens.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Temporal } from "temporal-polyfill";
import { z } from "zod";
import type { Card, MemoryItem, MemoryTrail, RuntimeMessage, Task, WatchItem } from "@dayline/contracts";

const PROPOSAL_PEOPLE = ["Jordan", "Morgan", "Casey", "Quinn", "Avery", "Harper", "Dakota", "Reese"] as const;
const FORGET_PEOPLE = ["Riley", "Parker", "Rowan", "Sage", "Emerson", "Finley", "Hayden", "Kendall"] as const;
const VENDOR_ITEMS = ["hardware delivery", "toner delivery", "furniture delivery", "switch delivery", "cable delivery", "monitor delivery"] as const;

export const STEP_NAMES = ["setup", "correct", "controls", "after-restart", "forget", "all"] as const;
export type StepOption = (typeof STEP_NAMES)[number];
export type ConcreteStep = Exclude<StepOption, "all">;

export type WeekdayShort = "Mon" | "Tue" | "Wed" | "Thu" | "Fri" | "Sat" | "Sun";
const ISO_WEEKDAYS: Record<number, WeekdayShort> = {
  1: "Mon",
  2: "Tue",
  3: "Wed",
  4: "Thu",
  5: "Fri",
  6: "Sat",
  7: "Sun",
};

export interface ParsedVerifyArgs {
  daylineUrl: string;
  step: StepOption;
  timezone?: string;
  statePath: string;
}

export interface CorrectionState {
  workspaceId: string;
  timezone: string;
  wednesdayReminderAt: string;
  alexTaskId: string;
  certTaskId: string;
  initialMemoryIds: string[];
  directiveMemoryIds: string[];
  alexFridayReminderAt?: string | null;
  updatedAt: string;
}

const CorrectionStateSchema = z.object({
  workspaceId: z.string().min(1),
  timezone: z.string().min(1),
  wednesdayReminderAt: z.string().min(1),
  alexTaskId: z.string().min(1),
  certTaskId: z.string().min(1),
  initialMemoryIds: z.array(z.string()),
  directiveMemoryIds: z.array(z.string()),
  alexFridayReminderAt: z.string().nullable().optional(),
  updatedAt: z.string().min(1),
});

export interface CheckAssertion {
  name: string;
  passed: boolean;
  detail: string;
}

export interface StepJudgment {
  passed: boolean;
  checks: CheckAssertion[];
}

export interface StepReport extends StepJudgment {
  step: ConcreteStep;
  data?: Record<string, unknown>;
}

export interface VerificationSummary {
  ok: boolean;
  daylineUrl: string;
  workspaceId: string;
  timezone: string;
  steps: StepReport[];
}

export function validateTimezone(tz: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    throw new Error(`Invalid IANA timezone: ${tz}`);
  }
}

export function parseVerifyArgs(argv: string[]): ParsedVerifyArgs {
  let daylineUrl = "http://127.0.0.1:4400";
  let step: StepOption = "all";
  let timezone: string | undefined;
  let statePath = join(tmpdir(), "dayline-correction-state.json");

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = () => {
      const val = argv[++i];
      if (!val || val.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      return val;
    };
    if (arg === "--dayline-url") {
      const raw = next().replace(/\/+$/, "");
      const parsed = new URL(raw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("--dayline-url must be http:// or https://");
      }
      daylineUrl = raw;
    } else if (arg === "--step") {
      const raw = next();
      if (!(STEP_NAMES as readonly string[]).includes(raw)) {
        throw new Error(`--step must be one of ${STEP_NAMES.join("|")}`);
      }
      step = raw as StepOption;
    } else if (arg === "--timezone") {
      timezone = validateTimezone(next());
    } else if (arg === "--state") {
      statePath = next();
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return { daylineUrl, step, timezone, statePath };
}

function toEpochMs(value: string | number | Date): number {
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  return Date.parse(value);
}

function toZoned(iso: string | null | undefined, tz: string): Temporal.ZonedDateTime | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  try {
    return Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(tz);
  } catch {
    return null;
  }
}

/** Short weekday ("Mon".."Sun") of an ISO instant in `tz`, or null when absent/invalid. */
export function weekdayIn(iso: string | null | undefined, tz: string): WeekdayShort | null {
  const zdt = toZoned(iso, tz);
  return zdt ? (ISO_WEEKDAYS[zdt.dayOfWeek] ?? null) : null;
}

/** Local YYYY-MM-DD date of an ISO instant in `tz`, or null when absent/invalid. */
export function localDateIn(iso: string | null | undefined, tz: string): string | null {
  const zdt = toZoned(iso, tz);
  return zdt ? zdt.toPlainDate().toString() : null;
}

/** Next Wednesday at 09:00:00 in `tz` (1 to 7 calendar days after `now`'s local date). */
export function nextWednesdayAtNine(tz: string, now: string | number | Date = Date.now()): string {
  const nowMs = toEpochMs(now);
  if (!Number.isFinite(nowMs)) throw new Error("Invalid reference time");
  const zdt = Temporal.Instant.fromEpochMilliseconds(nowMs).toZonedDateTimeISO(tz);
  const daysUntilWed = (3 - zdt.dayOfWeek + 7) % 7;
  const daysAhead = daysUntilWed === 0 ? 7 : daysUntilWed;
  const targetDate = zdt.toPlainDate().add({ days: daysAhead });
  const targetZdt = targetDate.toZonedDateTime({
    timeZone: tz,
    plainTime: Temporal.PlainTime.from("09:00:00"),
  });
  return new Date(targetZdt.epochMilliseconds).toISOString();
}

/** True iff `iso` falls on tomorrow's calendar date in `tz` relative to `now`. */
export function isDateTomorrow(
  iso: string | null | undefined,
  tz: string,
  now: string | number | Date = Date.now(),
): boolean {
  const target = toZoned(iso, tz);
  if (!target) return false;
  const nowMs = toEpochMs(now);
  if (!Number.isFinite(nowMs)) return false;
  const tomorrow = Temporal.Instant.fromEpochMilliseconds(nowMs)
    .toZonedDateTimeISO(tz)
    .toPlainDate()
    .add({ days: 1 });
  return Temporal.PlainDate.compare(target.toPlainDate(), tomorrow) === 0;
}

export function sameInstant(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const ma = Date.parse(a);
  const mb = Date.parse(b);
  return Number.isFinite(ma) && Number.isFinite(mb) && ma === mb;
}

function flattenTasks(tasks: Task[]): Task[] {
  const byId = new Map<string, Task>();
  for (const t of tasks) {
    byId.set(t.id, t);
    for (const sub of t.subtasks ?? []) {
      if (!byId.has(sub.id)) byId.set(sub.id, sub);
    }
  }
  return [...byId.values()];
}

/**
 * Find the most recently updated/created task matching `pattern` (checked on `title` first,
 * then `title + waitingOn`).
 */
export function findTask(
  tasks: Task[],
  pattern: RegExp | string,
  opts: { excludeIds?: Iterable<string>; status?: Task["status"] } = {},
): Task | null {
  const excluded = new Set(opts.excludeIds ?? []);
  const re = typeof pattern === "string" ? new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : pattern;
  const candidates = flattenTasks(tasks).filter((t) => {
    if (excluded.has(t.id)) return false;
    if (t.deletedAt) return false;
    if (opts.status && t.status !== opts.status) return false;
    return true;
  });
  const byRecency = (a: Task, b: Task) =>
    (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) ||
    (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);

  const titleMatches = candidates.filter((t) => re.test(t.title)).sort(byRecency);
  if (titleMatches.length > 0) return titleMatches[0]!;
  const broadMatches = candidates
    .filter((t) => re.test(`${t.title} ${t.waitingOn ?? ""} ${t.notes ?? ""}`))
    .sort(byRecency);
  return broadMatches[0] ?? null;
}

export function isFridayMemory(item: Pick<MemoryItem, "text" | "key">): boolean {
  const all = `${item.key ?? ""} ${item.text}`;
  return /\bfridays?\b/i.test(all) && /\bproposals?\b/i.test(all);
}

/** The first candidate that no existing task mentions, so a run never judges a task left by an earlier run. */
export function pickUnused(candidates: readonly string[], tasks: Task[]): string {
  const seen = flattenTasks(tasks).map((t) => `${t.title} ${t.waitingOn ?? ""} ${t.notes ?? ""}`.toLowerCase());
  const free = candidates.find((c) => !seen.some((s) => s.includes(c.toLowerCase())));
  if (!free) throw new Error(`Every candidate (${candidates.join(", ")}) already appears in a task; use a fresh workspace`);
  return free;
}

/** Open tasks that mention `word` in the title or waiting-on (the same rule for finding and for counting duplicates). */
export function openTasksMentioning(tasks: Task[], word: string, excludeIds: ReadonlySet<string> = new Set()): Task[] {
  const re = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  return flattenTasks(tasks).filter(
    (t) => t.status === "open" && !t.deletedAt && !excludeIds.has(t.id) && re.test(`${t.title} ${t.waitingOn ?? ""}`),
  );
}

const REVOKED_FRIDAY_RE =
  /\b(forget|forgotten|dropped|revoked|superseded|no longer (?:applies|in effect|active)|not\s+fridays?[- ]only|no\s+fridays?[- ]only)\b/i;

export function isAffirmativeFridayRule(item: Pick<MemoryItem, "text" | "key">): boolean {
  return isFridayMemory(item) && !REVOKED_FRIDAY_RE.test(item.text);
}

export function newFridayMemories(before: MemoryItem[], after: MemoryItem[]): MemoryItem[] {
  const beforeById = new Map(before.map((m) => [m.id, m]));
  return after.filter((m) => {
    if (!isAffirmativeFridayRule(m)) return false;
    const prev = beforeById.get(m.id);
    if (!prev) return true;
    return !isAffirmativeFridayRule(prev);
  });
}

const TERMINAL_FORGET_OPS = new Set([
  "drop",
  "dropped",
  "supersede",
  "superseded",
  "delete",
  "deleted",
  "forget",
  "forgotten",
]);

export function isTrailSupersededOrDropped(trail: MemoryTrail | null | undefined): boolean {
  if (!trail || !trail.history.length) return false;
  let lastLifecycleOp: string | null = null;
  for (const h of trail.history) {
    const op = h.op.trim().toLowerCase();
    if (op === "assert" || op === "replace_state" || TERMINAL_FORGET_OPS.has(op)) {
      lastLifecycleOp = op;
    }
  }
  return lastLifecycleOp !== null && TERMINAL_FORGET_OPS.has(lastLifecycleOp);
}

// ----------------------------------------------------------------------------- pure step judges

export function judgeSetup(input: {
  alexTask: Task | null;
  certTask: Task | null;
  wednesdayReminderAt: string;
  tz: string;
}): StepJudgment {
  const alexDay = weekdayIn(input.alexTask?.reminderAt, input.tz);
  const certDay = weekdayIn(input.certTask?.reminderAt, input.tz);
  const checks: CheckAssertion[] = [
    {
      name: "alex_task_created_wednesday",
      passed:
        !!input.alexTask &&
        input.alexTask.status === "open" &&
        input.alexTask.waitingOn === "Alex" &&
        alexDay === "Wed" &&
        sameInstant(input.alexTask.reminderAt, input.wednesdayReminderAt),
      detail: input.alexTask
        ? `Alex task ${input.alexTask.id} open, waitingOn=${input.alexTask.waitingOn ?? "null"}, reminder=${input.alexTask.reminderAt ?? "null"} (${alexDay ?? "none"})`
        : "Alex task was not created",
    },
    {
      name: "certificate_task_created_wednesday",
      passed:
        !!input.certTask &&
        input.certTask.status === "open" &&
        certDay === "Wed" &&
        sameInstant(input.certTask.reminderAt, input.wednesdayReminderAt),
      detail: input.certTask
        ? `Certificate task ${input.certTask.id} open, reminder=${input.certTask.reminderAt ?? "null"} (${certDay ?? "none"})`
        : "Certificate task was not created",
    },
  ];
  return { passed: checks.every((c) => c.passed), checks };
}

export function judgeCorrect(
  before: { alexTask: Task; certTask: Task; memory: MemoryItem[] },
  after: {
    alexTask: Task | null;
    certTask: Task | null;
    alexActiveWatches: WatchItem[];
    memory: MemoryItem[];
  },
  tz: string,
): StepJudgment & { newDirectives: MemoryItem[] } {
  const alexDay = weekdayIn(after.alexTask?.reminderAt, tz);
  const certUnchanged =
    !!after.certTask &&
    after.certTask.status === "open" &&
    sameInstant(before.certTask.reminderAt, after.certTask.reminderAt);
  const newDirectives = newFridayMemories(before.memory, after.memory);
  const watchCount = after.alexActiveWatches.length;

  const checks: CheckAssertion[] = [
    {
      name: "alex_reminder_moved_to_friday",
      passed: !!after.alexTask && after.alexTask.status === "open" && alexDay === "Fri",
      detail: after.alexTask
        ? `Alex reminder_at=${after.alexTask.reminderAt ?? "null"} (${alexDay ?? "none"} in ${tz})`
        : "Alex task missing",
    },
    {
      name: "alex_single_active_watch",
      passed: watchCount === 1,
      detail: `Active watches for Alex task: ${watchCount}`,
    },
    {
      name: "alex_watch_next_check_friday",
      passed: watchCount === 1 && !!after.alexTask && sameInstant(after.alexActiveWatches[0]!.nextCheckAt, after.alexTask.reminderAt),
      detail: `Alex watch next check=${after.alexActiveWatches[0]?.nextCheckAt ?? "none"}, task reminder=${after.alexTask?.reminderAt ?? "none"}`,
    },
    {
      name: "certificate_reminder_unchanged",
      passed: certUnchanged,
      detail: after.certTask
        ? `Certificate reminder_at=${after.certTask.reminderAt ?? "null"} (before=${before.certTask.reminderAt ?? "null"})`
        : "Certificate task missing",
    },
    {
      name: "friday_directive_stored_in_memory",
      passed: newDirectives.length >= 1,
      detail:
        newDirectives.length >= 1
          ? `Found ${newDirectives.length} new Friday memory item(s): ${newDirectives.map((d) => `${d.id}${d.kind ? ` (${d.kind})` : ""}`).join(", ")}`
          : "No new memory item mentioning Friday found",
    },
  ];

  return { passed: checks.every((c) => c.passed), checks, newDirectives };
}

export function judgeControls(
  before: { alexTask: Task; memory: MemoryItem[] },
  after: {
    alexTask: Task | null;
    certTask: Task | null;
    memory: MemoryItem[];
    snoozedCardId: string | null;
    dismissedCardId: string | null;
  },
): StepJudgment {
  const beforeIds = new Set(before.memory.map((m) => m.id));
  const addedFriday = after.memory.filter((m) => !beforeIds.has(m.id));
  const alexUnchanged =
    !!after.alexTask &&
    after.alexTask.status === "open" &&
    sameInstant(before.alexTask.reminderAt, after.alexTask.reminderAt);

  const checks: CheckAssertion[] = [
    {
      name: "snooze_and_dismiss_performed",
      passed: !!after.snoozedCardId && !!after.dismissedCardId,
      detail: `snoozed=${after.snoozedCardId ?? "none"}, dismissed=${after.dismissedCardId ?? "none"}${after.snoozedCardId && after.dismissedCardId ? "" : " (no open card to act on: publish one, e.g. with scripts/seed-demo.ts, and rerun)"}`,
    },
    {
      name: "certificate_task_marked_done",
      passed: after.certTask?.status === "done",
      detail: `Certificate task status=${after.certTask?.status ?? "missing"} (snoozedCard=${after.snoozedCardId ?? "none"}, dismissedCard=${after.dismissedCardId ?? "none"})`,
    },
    {
      name: "no_new_memory_from_controls",
      passed: addedFriday.length === 0,
      detail:
        addedFriday.length === 0
          ? "0 new memory items created by snooze/dismiss/completion"
          : `Unexpected new memory item(s): ${addedFriday.map((m) => `${m.id} "${m.text.slice(0, 80)}"`).join(", ")}`,
    },
    {
      name: "alex_reminder_unchanged_after_controls",
      passed: alexUnchanged,
      detail: after.alexTask
        ? `Alex reminder_at=${after.alexTask.reminderAt ?? "null"} (before=${before.alexTask.reminderAt ?? "null"})`
        : "Alex task missing",
    },
  ];

  return { passed: checks.every((c) => c.passed), checks };
}

export function judgeAfterRestart(
  after: { jordanTask: Task | null; vendorTask: Task | null; jordanOpenCount?: number; vendorOpenCount?: number },
  tz: string,
  now: string | number | Date = Date.now(),
): StepJudgment {
  const jordanDay = weekdayIn(after.jordanTask?.reminderAt, tz);
  const vendorDay = weekdayIn(after.vendorTask?.reminderAt, tz);
  const vendorTomorrow = isDateTomorrow(after.vendorTask?.reminderAt, tz, now);

  const checks: CheckAssertion[] = [
    {
      name: "jordan_proposal_scheduled_friday",
      passed: !!after.jordanTask && after.jordanTask.status === "open" && jordanDay === "Fri",
      detail: after.jordanTask
        ? `Jordan task ${after.jordanTask.id} reminder_at=${after.jordanTask.reminderAt ?? "null"} (${jordanDay ?? "none"} in ${tz})`
        : "No open task found for Jordan's proposal",
    },
    {
      // An existing open Jordan follow-up may be reused (the correction already moved it); a second one is a duplicate.
      name: "jordan_proposal_not_duplicated",
      passed: (after.jordanOpenCount ?? 1) <= 1,
      detail: `Open Jordan proposal tasks: ${after.jordanOpenCount ?? "unknown"}`,
    },
    {
      name: "vendor_hardware_scheduled_tomorrow",
      passed: !!after.vendorTask && after.vendorTask.status === "open" && vendorTomorrow,
      detail: after.vendorTask
        ? `Vendor task ${after.vendorTask.id} reminder_at=${after.vendorTask.reminderAt ?? "null"} (${vendorDay ?? "none"}, date=${localDateIn(after.vendorTask.reminderAt, tz) ?? "none"} in ${tz})`
        : "No open task found for vendor hardware delivery",
    },
    {
      name: "vendor_hardware_not_duplicated",
      passed: (after.vendorOpenCount ?? 1) <= 1,
      detail: `Open vendor hardware tasks: ${after.vendorOpenCount ?? "unknown"}`,
    },
  ];

  return { passed: checks.every((c) => c.passed), checks };
}

export function judgeForget(input: {
  beforeMemory: MemoryItem[];
  afterMemory: MemoryItem[];
  trailsById: Record<string, MemoryTrail | null | undefined>;
  trackedDirectiveIds: string[];
  rileyTask: Task | null;
  tz: string;
}): StepJudgment {
  const preFridayIds = new Set<string>([
    ...input.trackedDirectiveIds,
    ...input.beforeMemory.filter(isAffirmativeFridayRule).map((m) => m.id),
  ]);
  const afterById = new Map(input.afterMemory.map((m) => [m.id, m]));

  const stillActiveIds: string[] = [];
  for (const id of preFridayIds) {
    const item = afterById.get(id);
    if (!item) continue; // gone from active memory
    if (!isAffirmativeFridayRule(item)) continue; // rewritten to non-Friday or revocation
    if (isTrailSupersededOrDropped(input.trailsById[id])) continue; // marked dropped/superseded in history
    stillActiveIds.push(id);
  }

  const remainingAffirmative = input.afterMemory.filter(
    (m) => isAffirmativeFridayRule(m) && !isTrailSupersededOrDropped(input.trailsById[m.id]),
  );

  const directiveGone =
    preFridayIds.size > 0 && stillActiveIds.length === 0 && remainingAffirmative.length === 0;

  const rileyDay = weekdayIn(input.rileyTask?.reminderAt, input.tz);

  const checks: CheckAssertion[] = [
    {
      name: "friday_directive_gone_or_superseded",
      passed: directiveGone,
      detail:
        preFridayIds.size === 0
          ? "No Friday directive existed prior to forget step"
          : directiveGone
            ? `Tracked Friday directive(s) [${[...preFridayIds].join(", ")}] gone or marked superseded/dropped`
            : `Active Friday directive(s) remain: [${[...new Set([...stillActiveIds, ...remainingAffirmative.map((m) => m.id)])].join(", ")}]`,
    },
    {
      name: "riley_proposal_scheduled_tuesday",
      passed: !!input.rileyTask && input.rileyTask.status === "open" && rileyDay === "Tue",
      detail: input.rileyTask
        ? `Riley task ${input.rileyTask.id} reminder_at=${input.rileyTask.reminderAt ?? "null"} (${rileyDay ?? "none"} in ${input.tz})`
        : "No open task found for Riley's proposal",
    },
  ];

  return { passed: checks.every((c) => c.passed), checks };
}

// ----------------------------------------------------------------------------- HTTP client & cookie jar

export function redactSecrets(text: string, secrets: (string | undefined | null)[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length > 0) out = out.split(s).join("[REDACTED]");
  }
  return out;
}

export class CookieJar {
  private cookies = new Map<string, string>();

  absorb(headers: Headers): void {
    const rawList =
      typeof headers.getSetCookie === "function"
        ? headers.getSetCookie()
        : headers.get("set-cookie")
          ? [headers.get("set-cookie")!]
          : [];
    for (const raw of rawList) {
      const segments = raw.split(";").map((s) => s.trim());
      const first = segments[0];
      if (!first) continue;
      const eq = first.indexOf("=");
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const val = first.slice(eq + 1).trim();
      const expired = segments
        .slice(1)
        .some((attr) => /^max-age\s*=\s*0$/i.test(attr));
      if (!val || expired) this.cookies.delete(name);
      else this.cookies.set(name, val);
    }
  }

  get(name: string): string | undefined {
    return this.cookies.get(name);
  }

  set(name: string, value: string): void {
    this.cookies.set(name, value);
  }

  header(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

export function findAssistantReply(
  items: RuntimeMessage[],
  beforeIds: ReadonlySet<string>,
  userText: string,
): RuntimeMessage | null {
  let userIdx = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    const m = items[i]!;
    if (m.role === "user" && (!beforeIds.has(m.id) || m.text.trim() === userText.trim())) {
      userIdx = i;
      break;
    }
  }
  const start = userIdx >= 0 ? userIdx + 1 : 0;
  let candidate: RuntimeMessage | null = null;
  for (let i = start; i < items.length; i++) {
    const m = items[i]!;
    if (m.role === "assistant" && !beforeIds.has(m.id) && m.text.trim().length > 0) {
      candidate = m;
    }
  }
  return candidate;
}

function makeKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${randomBytes(6).toString("hex")}`;
}

const sleep = (ms: number) => (ms <= 0 ? Promise.resolve() : new Promise<void>((r) => setTimeout(r, ms)));

interface MeResponse {
  user: { id: string; timezone: string | null };
  workspaces: { id: string; name: string; timezone: string; role: string }[];
  csrf: string;
}

export interface VerifyClientOptions {
  daylineUrl: string;
  email: string;
  password: string;
  fetchFn?: typeof fetch;
  turnTimeoutMs?: number;
  pollIntervalMs?: number;
  watchSyncTimeoutMs?: number;
  controlsSettleMs?: number;
}

export class DaylineVerifyClient {
  private readonly baseUrl: string;
  private readonly origin: string;
  private readonly jar = new CookieJar();
  private readonly fetchFn: typeof fetch;
  private readonly secrets: string[];
  readonly turnTimeoutMs: number;
  readonly pollIntervalMs: number;
  readonly watchSyncTimeoutMs: number;
  readonly controlsSettleMs: number;
  private csrf = "";
  workspaceId = "";
  workspaceTimezone = "UTC";

  constructor(private readonly opts: VerifyClientOptions) {
    this.baseUrl = opts.daylineUrl.replace(/\/+$/, "");
    this.origin = new URL(this.baseUrl).origin;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch;
    this.secrets = [opts.email, opts.password];
    this.turnTimeoutMs = opts.turnTimeoutMs ?? 300_000;
    this.pollIntervalMs = opts.pollIntervalMs ?? 1_500;
    this.watchSyncTimeoutMs = opts.watchSyncTimeoutMs ?? 70_000;
    this.controlsSettleMs = opts.controlsSettleMs ?? 1_500;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    const cookie = this.jar.header();
    if (cookie) headers.set("cookie", cookie);
    if (init.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
      headers.set("origin", this.origin);
      const csrfToken = this.jar.get("dl_csrf") ?? this.csrf;
      if (csrfToken) headers.set("x-csrf", csrfToken);
    }

    const res = await this.fetchFn(`${this.baseUrl}${path}`, { ...init, method, headers });
    this.jar.absorb(res.headers);
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      const rawMsg =
        (errBody as { error?: { message?: string }; message?: string })?.error?.message ??
        (errBody as { message?: string })?.message ??
        res.statusText;
      throw new Error(
        redactSecrets(`${method} ${path} failed (${res.status}): ${rawMsg}`, [
          ...this.secrets,
          this.csrf,
          this.jar.get("dl_csrf"),
        ]),
      );
    }
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  async signIn(): Promise<{ workspaceId: string; timezone: string }> {
    if (!this.opts.email || !this.opts.password) {
      throw new Error("DAYLINE_OWNER_EMAIL and DAYLINE_OWNER_PASSWORD must be set");
    }
    const signInRes = await this.fetchFn(`${this.baseUrl}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: this.origin,
      },
      body: JSON.stringify({ email: this.opts.email, password: this.opts.password }),
    });
    this.jar.absorb(signInRes.headers);
    if (!signInRes.ok) {
      throw new Error(`Owner sign-in failed with HTTP ${signInRes.status}`);
    }

    const me = await this.request<MeResponse>("/api/me");
    const ws = me.workspaces[0];
    if (!ws) throw new Error("No workspace available on signed-in account");
    this.csrf = this.jar.get("dl_csrf") ?? me.csrf;
    if (this.csrf && !this.jar.get("dl_csrf")) this.jar.set("dl_csrf", this.csrf);
    this.workspaceId = ws.id;
    this.workspaceTimezone = ws.timezone || "UTC";
    return { workspaceId: this.workspaceId, timezone: this.workspaceTimezone };
  }

  op<T = unknown>(name: string, input: Record<string, unknown> = {}): Promise<T> {
    return this.request<T>(`/api/w/${encodeURIComponent(this.workspaceId)}/ops/${encodeURIComponent(name)}`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  async createTask(input: {
    title: string;
    waiting_on?: string;
    reminder_at?: string;
  }): Promise<Task> {
    const res = await this.op<{ task: Task }>("tasks_create", {
      ...input,
      idempotency_key: makeKey("task-create"),
    });
    return res.task;
  }

  async updateTask(input: {
    task_id: string;
    expected_version: number;
    status?: Task["status"];
    reminder_at?: string | null;
  }): Promise<Task> {
    const res = await this.op<{ task: Task }>("tasks_update", {
      ...input,
      idempotency_key: makeKey("task-update"),
    });
    return res.task;
  }

  async listTasks(): Promise<Task[]> {
    const res = await this.op<{ tasks: Task[] }>("tasks_list", {
      include_cancelled: true,
      with_subtasks: true,
      limit: 100,
    });
    return res.tasks;
  }

  async listWatches(input: { state?: "active" | "paused" | "stopped" | "all"; task_id?: string } = {}): Promise<WatchItem[]> {
    const res = await this.op<{ watches: WatchItem[] }>("watch_list", input);
    return res.watches;
  }

  async listInbox(view: "needs_me" | "ready" | "archive" | "all" = "all"): Promise<Card[]> {
    const res = await this.request<{ cards: Card[] }>(
      `/api/w/${encodeURIComponent(this.workspaceId)}/inbox?view=${view}`,
    );
    return res.cards;
  }

  async actOnCard(input: {
    card_id: string;
    action: "snooze" | "dismiss";
    expected_version: number;
    until?: string;
    reason?: string;
  }): Promise<Card> {
    const res = await this.op<{ card: Card }>("inbox_act", {
      ...input,
      idempotency_key: makeKey(`card-${input.action}`),
    });
    return res.card;
  }

  async listMemory(query: { q?: string; kind?: string } = {}): Promise<MemoryItem[]> {
    const p = new URLSearchParams({ limit: "100" });
    if (query.q) p.set("q", query.q);
    if (query.kind) p.set("kind", query.kind);
    const res = await this.request<{ items: MemoryItem[] }>(
      `/api/w/${encodeURIComponent(this.workspaceId)}/agent/memory?${p}`,
    );
    return res.items;
  }

  async getMemoryTrail(id: string): Promise<MemoryTrail | null> {
    try {
      return await this.request<MemoryTrail>(
        `/api/w/${encodeURIComponent(this.workspaceId)}/agent/memory/${encodeURIComponent(id)}`,
      );
    } catch {
      return null;
    }
  }

  /** A chat turn's tool calls can land after its reply; re-judge until the expected state holds or time runs out. */
  async settle<T extends { passed: boolean }>(judge: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + Math.min(this.turnTimeoutMs, 120_000);
    let last = await judge();
    while (!last.passed && Date.now() < deadline && this.pollIntervalMs > 0) {
      await sleep(this.pollIntervalMs * 4);
      last = await judge();
    }
    return last;
  }

  async waitForIdleAgent(): Promise<void> {
    await sleep(this.controlsSettleMs);
    const deadline = Date.now() + Math.min(this.turnTimeoutMs, 60_000);
    while (Date.now() < deadline) {
      const info = await this.request<{ working: string[] }>(
        `/api/w/${encodeURIComponent(this.workspaceId)}/agent/run`,
      ).catch(() => ({ working: [] as string[] }));
      if (info.working.length === 0) return;
      await sleep(this.pollIntervalMs);
    }
  }

  async sendInNewChat(title: string, text: string): Promise<{ sessionId: string; replyText: string }> {
    const created = await this.request<{ session: { id: string } }>(
      `/api/w/${encodeURIComponent(this.workspaceId)}/chat/sessions`,
      {
        method: "POST",
        body: JSON.stringify({ title }),
      },
    );
    const sessionId = created.session.id;
    const before = await this.request<{ items: RuntimeMessage[] }>(
      `/api/w/${encodeURIComponent(this.workspaceId)}/chat/sessions/${encodeURIComponent(sessionId)}/history?limit=100`,
    );
    const beforeIds = new Set(before.items.map((m) => m.id));

    await this.request(
      `/api/w/${encodeURIComponent(this.workspaceId)}/chat/sessions/${encodeURIComponent(sessionId)}/turns`,
      {
        method: "POST",
        body: JSON.stringify({ text, idempotency_key: makeKey("turn") }),
      },
    );

    const deadline = Date.now() + this.turnTimeoutMs;
    let lastSig: string | null = null;
    while (Date.now() <= deadline) {
      await sleep(this.pollIntervalMs);
      const history = await this.request<{ items: RuntimeMessage[] }>(
        `/api/w/${encodeURIComponent(this.workspaceId)}/chat/sessions/${encodeURIComponent(sessionId)}/history?limit=100`,
      );
      const reply = findAssistantReply(history.items, beforeIds, text);
      if (reply) {
        const sig = `${history.items.length}:${reply.id}:${reply.text.length}:${reply.tools?.length ?? 0}`;
        if (this.pollIntervalMs <= 0 || sig === lastSig) {
          return { sessionId, replyText: reply.text };
        }
        lastSig = sig;
      }
    }
    throw new Error(`Timed out after ${this.turnTimeoutMs}ms waiting for assistant reply in chat ${sessionId}`);
  }
}

async function readStateFile(statePath: string): Promise<CorrectionState> {
  const raw = await readFile(resolve(statePath), "utf8");
  return CorrectionStateSchema.parse(JSON.parse(raw));
}

async function readStateFileIfPresent(statePath: string): Promise<CorrectionState | null> {
  try {
    return await readStateFile(statePath);
  } catch {
    return null;
  }
}

async function writeStateFile(statePath: string, state: CorrectionState): Promise<void> {
  const full = resolve(statePath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, JSON.stringify(state, null, 2) + "\n", "utf8");
}

function getTaskById(tasks: Task[], id: string): Task | null {
  return flattenTasks(tasks).find((t) => t.id === id) ?? null;
}

export interface RunVerificationOptions {
  daylineUrl?: string;
  step?: StepOption;
  timezone?: string;
  statePath?: string;
  email?: string;
  password?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
  turnTimeoutMs?: number;
  pollIntervalMs?: number;
  watchSyncTimeoutMs?: number;
  controlsSettleMs?: number;
  onLog?: (line: string) => void;
}

export async function runVerification(opts: RunVerificationOptions): Promise<VerificationSummary> {
  const daylineUrl = (opts.daylineUrl ?? "http://127.0.0.1:4400").replace(/\/+$/, "");
  const stepOpt = opts.step ?? "all";
  const statePath = opts.statePath ?? join(tmpdir(), "dayline-correction-state.json");
  const nowFn = opts.now ?? Date.now;
  const emit = opts.onLog ?? ((line: string) => process.stdout.write(`${line}\n`));

  const client = new DaylineVerifyClient({
    daylineUrl,
    email: opts.email ?? process.env.DAYLINE_OWNER_EMAIL ?? "",
    password: opts.password ?? process.env.DAYLINE_OWNER_PASSWORD ?? "",
    fetchFn: opts.fetchFn,
    turnTimeoutMs: opts.turnTimeoutMs,
    pollIntervalMs: opts.pollIntervalMs,
    watchSyncTimeoutMs: opts.watchSyncTimeoutMs,
    controlsSettleMs: opts.controlsSettleMs,
  });

  const signedIn = await client.signIn();
  const tz = opts.timezone ? validateTimezone(opts.timezone) : signedIn.timezone;

  const stepsToRun: ConcreteStep[] =
    stepOpt === "all" ? ["setup", "correct", "controls"] : [stepOpt];

  const reports: StepReport[] = [];

  for (const current of stepsToRun) {
    let report: StepReport;
    if (current === "setup") {
      const wednesdayReminderAt = nextWednesdayAtNine(tz, nowFn());
      const initialMemory = await client.listMemory({ q: "Friday" });
      const alexTask = await client.createTask({
        title: "Follow up with Alex on the proposal",
        waiting_on: "Alex",
        reminder_at: wednesdayReminderAt,
      });
      const certTask = await client.createTask({
        title: "Renew domain certificate",
        reminder_at: wednesdayReminderAt,
      });
      const state: CorrectionState = {
        workspaceId: signedIn.workspaceId,
        timezone: tz,
        wednesdayReminderAt,
        alexTaskId: alexTask.id,
        certTaskId: certTask.id,
        initialMemoryIds: initialMemory.map((m) => m.id),
        directiveMemoryIds: [],
        updatedAt: new Date(nowFn()).toISOString(),
      };
      await writeStateFile(statePath, state);
      const judged = judgeSetup({ alexTask, certTask, wednesdayReminderAt, tz });
      report = {
        step: "setup",
        ...judged,
        data: {
          alexTaskId: alexTask.id,
          certTaskId: certTask.id,
          wednesdayReminderAt,
        },
      };
    } else if (current === "correct") {
      const state = await readStateFile(statePath);
      const beforeTasks = await client.listTasks();
      const beforeAlex = getTaskById(beforeTasks, state.alexTaskId);
      const beforeCert = getTaskById(beforeTasks, state.certTaskId);
      if (!beforeAlex || !beforeCert) {
        throw new Error("Setup tasks not found in workspace; run --step setup first");
      }
      const beforeMemory = await client.listMemory({ q: "Friday" });
      await client.sendInNewChat(
        "Proposal follow-up schedule",
        "Fridays only for proposal follow-ups.",
      );

      let afterAlex: Task | null = null;
      let afterCert: Task | null = null;
      let alexActiveWatches: WatchItem[] = [];
      // A reminder change reaches the task's watch on Dayline's periodic sync (up to a minute), so this also waits for that.
      const judged = await client.settle(async () => {
        const afterTasks = await client.listTasks();
        afterAlex = getTaskById(afterTasks, state.alexTaskId);
        afterCert = getTaskById(afterTasks, state.certTaskId);
        alexActiveWatches = await client.listWatches({ state: "active", task_id: state.alexTaskId });
        const afterMemory = await client.listMemory({ q: "Friday" });
        return judgeCorrect(
          { alexTask: beforeAlex, certTask: beforeCert, memory: beforeMemory },
          { alexTask: afterAlex, certTask: afterCert, alexActiveWatches, memory: afterMemory },
          tz,
        );
      });

      await writeStateFile(statePath, {
        ...state,
        directiveMemoryIds: judged.newDirectives.map((m) => m.id),
        alexFridayReminderAt: (afterAlex as Task | null)?.reminderAt ?? null,
        updatedAt: new Date(nowFn()).toISOString(),
      });

      report = {
        step: "correct",
        passed: judged.passed,
        checks: judged.checks,
        data: {
          alexReminderAt: (afterAlex as Task | null)?.reminderAt ?? null,
          certificateReminderAt: (afterCert as Task | null)?.reminderAt ?? null,
          activeWatchCount: alexActiveWatches.length,
          directiveMemoryIds: judged.newDirectives.map((m) => m.id),
        },
      };
    } else if (current === "controls") {
      const state = await readStateFile(statePath);
      const beforeTasks = await client.listTasks();
      const beforeAlex = getTaskById(beforeTasks, state.alexTaskId);
      const beforeCert = getTaskById(beforeTasks, state.certTaskId);
      if (!beforeAlex || !beforeCert) {
        throw new Error("Setup tasks not found in workspace; run --step setup first");
      }
      const beforeMemory = await client.listMemory();

      const cards = await client.listInbox("all");
      const openCards = cards.filter(
        (c) =>
          c.state === "open" &&
          c.executionOutcome !== "unknown" &&
          c.executionOutcome !== "error",
      );

      let snoozedCardId: string | null = null;
      let dismissedCardId: string | null = null;
      const snoozeUntil = new Date(nowFn() + 3 * 3_600_000).toISOString();

      if (openCards.length >= 2) {
        const snoozed = await client.actOnCard({
          card_id: openCards[0]!.id,
          action: "snooze",
          expected_version: openCards[0]!.version,
          until: snoozeUntil,
        });
        snoozedCardId = snoozed.id;
        const dismissed = await client.actOnCard({
          card_id: openCards[1]!.id,
          action: "dismiss",
          expected_version: openCards[1]!.version,
          reason: "Handled for this occurrence",
        });
        dismissedCardId = dismissed.id;
      } else if (openCards.length === 1) {
        const snoozed = await client.actOnCard({
          card_id: openCards[0]!.id,
          action: "snooze",
          expected_version: openCards[0]!.version,
          until: snoozeUntil,
        });
        snoozedCardId = snoozed.id;
        const dismissed = await client.actOnCard({
          card_id: snoozed.id,
          action: "dismiss",
          expected_version: snoozed.version,
          reason: "Handled for this occurrence",
        });
        dismissedCardId = dismissed.id;
      }

      if (beforeCert.status !== "done") {
        await client.updateTask({
          task_id: beforeCert.id,
          expected_version: beforeCert.version,
          status: "done",
        });
      }

      await client.waitForIdleAgent();

      const afterTasks = await client.listTasks();
      const afterAlex = getTaskById(afterTasks, state.alexTaskId);
      const afterCert = getTaskById(afterTasks, state.certTaskId);
      const afterMemory = await client.listMemory();

      const judged = judgeControls(
        { alexTask: beforeAlex, memory: beforeMemory },
        {
          alexTask: afterAlex,
          certTask: afterCert,
          memory: afterMemory,
          snoozedCardId,
          dismissedCardId,
        },
      );

      report = {
        step: "controls",
        ...judged,
        data: {
          snoozedCardId,
          dismissedCardId,
          certificateStatus: afterCert?.status ?? null,
          alexReminderAt: afterAlex?.reminderAt ?? null,
        },
      };
    } else if (current === "after-restart") {
      const startedAt = nowFn();
      const state = await readStateFileIfPresent(statePath);
      const beforeTasks = await client.listTasks();
      const beforeIds = new Set(flattenTasks(beforeTasks).map((t) => t.id));
      // Fresh names, so a task left by an earlier run can't stand in for this run's work.
      const person = pickUnused(PROPOSAL_PEOPLE, beforeTasks);
      const item = pickUnused(VENDOR_ITEMS, beforeTasks);
      const itemWord = item.split(" ")[0]!;

      await client.sendInNewChat(
        `${person} proposal`,
        `Keep an eye on the proposal I sent ${person}. Follow up if I haven't heard back.`,
      );
      await client.sendInNewChat(
        "Vendor delivery",
        `Follow up with the vendor on the ${item} tomorrow.`,
      );

      let jordanTask: Task | null = null;
      let vendorTask: Task | null = null;
      const judged = await client.settle(async () => {
        const afterTasks = await client.listTasks();
        const people = openTasksMentioning(afterTasks, person, beforeIds);
        const vendors = openTasksMentioning(afterTasks, itemWord, beforeIds);
        jordanTask = people[0] ?? null;
        vendorTask = vendors[0] ?? null;
        const memory = await client.listMemory({ q: "Friday" });
        const tracked = state?.directiveMemoryIds ?? [];
        const directiveKept = tracked.length > 0 && memory.some((m) => tracked.includes(m.id));
        const base = judgeAfterRestart(
          { jordanTask, vendorTask, jordanOpenCount: people.length, vendorOpenCount: vendors.length },
          tz,
          startedAt,
        );
        const checks = [
          {
            name: "directive_survived_restart",
            passed: directiveKept,
            detail: directiveKept ? `Directive [${tracked.join(", ")}] still in memory` : `Directive [${tracked.join(", ")}] not found after restart`,
          },
          ...base.checks,
        ];
        return { passed: checks.every((c) => c.passed), checks };
      });
      report = {
        step: "after-restart",
        ...judged,
        data: {
          person,
          item,
          jordanTaskId: (jordanTask as Task | null)?.id ?? null,
          jordanReminderAt: (jordanTask as Task | null)?.reminderAt ?? null,
          vendorTaskId: (vendorTask as Task | null)?.id ?? null,
          vendorReminderAt: (vendorTask as Task | null)?.reminderAt ?? null,
        },
      };
    } else {
      const existingState = await readStateFileIfPresent(statePath);
      const beforeMemory = await client.listMemory({ q: "Friday" });
      const trackedIds = existingState?.directiveMemoryIds ?? [];

      await client.sendInNewChat(
        "Forget proposal rule",
        "Forget the Fridays-only rule for proposal follow-ups.",
      );
      // Give the forget's memory write time to land before reading it.
      await client.settle(async () => ({
        passed: !(await client.listMemory({ q: "Friday" })).some(
          (m) => trackedIds.includes(m.id) && isAffirmativeFridayRule(m),
        ),
      }));

      const afterMemory = await client.listMemory({ q: "Friday" });
      const idsToInspect = new Set<string>([
        ...trackedIds,
        ...beforeMemory.filter(isFridayMemory).map((m) => m.id),
        ...afterMemory.filter(isFridayMemory).map((m) => m.id),
      ]);
      const trailsById: Record<string, MemoryTrail | null> = {};
      for (const id of idsToInspect) {
        trailsById[id] = await client.getMemoryTrail(id);
      }

      const beforeRileyTasks = await client.listTasks();
      const beforeRileyIds = new Set(flattenTasks(beforeRileyTasks).map((t) => t.id));
      const rileyName = pickUnused(FORGET_PEOPLE, beforeRileyTasks);

      await client.sendInNewChat(
        `${rileyName} proposal`,
        `Keep an eye on the proposal I sent ${rileyName}. Follow up on Tuesday if I haven't heard back.`,
      );

      let rileyTask: Task | null = null;
      const judged = await client.settle(async () => {
        rileyTask = openTasksMentioning(await client.listTasks(), rileyName, beforeRileyIds)[0] ?? null;
        return judgeForget({ beforeMemory, afterMemory, trailsById, trackedDirectiveIds: trackedIds, rileyTask, tz });
      });

      report = {
        step: "forget",
        ...judged,
        data: {
          person: rileyName,
          rileyTaskId: (rileyTask as Task | null)?.id ?? null,
          rileyReminderAt: (rileyTask as Task | null)?.reminderAt ?? null,
        },
      };
    }

    for (const c of report.checks) {
      emit(`[${report.step}] ${c.passed ? "PASS" : "FAIL"} ${c.name}: ${c.detail}`);
    }
    emit(`[${report.step}] ${report.passed ? "PASS" : "FAIL"}`);
    reports.push(report);
  }

  const summary: VerificationSummary = {
    ok: reports.every((r) => r.passed),
    daylineUrl,
    workspaceId: signedIn.workspaceId,
    timezone: tz,
    steps: reports,
  };
  emit(JSON.stringify(summary, null, 2));
  return summary;
}

async function runCli(): Promise<void> {
  const parsed = parseVerifyArgs(process.argv.slice(2));
  const summary = await runVerification(parsed);
  if (!summary.ok) {
    process.exitCode = 1;
  }
}

const isDirectEntry =
  Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1]!)).href === import.meta.url;

if (isDirectEntry) {
  runCli().catch((err) => {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), [
      process.env.DAYLINE_OWNER_EMAIL,
      process.env.DAYLINE_OWNER_PASSWORD,
    ]);
    process.stderr.write(`FAIL: ${msg}\n`);
    process.exitCode = 1;
  });
}
