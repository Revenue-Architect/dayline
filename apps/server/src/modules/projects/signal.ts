import { Temporal } from "temporal-polyfill";
import type { ProjectHealth, ProjectSignal, ProjectStatus } from "@dayline/contracts";

/** A task as the signal reads it: its workspace due date, who it waits on, and its open blocker. */
export interface SignalTask { title: string; status: "open" | "done"; dueDate: string | null; waitingOn: string | null; blocker: string | null }
export interface SignalPhase { title: string; dueDate: string | null; done: boolean }

const daysBetween = (a: string, b: string) => Temporal.PlainDate.from(a).until(Temporal.PlainDate.from(b), { largestUnit: "days" }).days;
const days = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;

/**
 * How a project is going, worked out on read (spec 2026-12-01 §3.2, KaizenOS health.ts): dates compare as workspace
 * days, so something due today is never late; the worst level wins and every rule that fires adds its reason. When an
 * open task waits on someone, what would read off track from dates and tasks reads at risk, with "Waiting on" first.
 */
export function projectSignal(p: { status: ProjectStatus; health: ProjectHealth | null; targetDate: string | null; phases: SignalPhase[] }, tasks: SignalTask[] | null, today: string): ProjectSignal {
  if (p.status === "on_hold") return { level: "paused", reasons: ["On hold"] };
  if (p.status === "done" || p.status === "cancelled") return { level: "on_track", reasons: [] };
  const all = tasks ?? [];
  if (!all.length && !p.phases.length && !p.targetDate) return { level: "not_started", reasons: ["Not started"] };
  const open = all.filter((t) => t.status === "open");
  const off: string[] = [];
  const risk: string[] = [];
  if (p.targetDate && p.targetDate < today && p.status === "active") off.push(`Target date passed ${days(daysBetween(p.targetDate, today))} ago`);
  const current = p.phases.find((ph) => !ph.done);
  if (current?.dueDate && current.dueDate < today) off.push(`${current.title} is ${days(daysBetween(current.dueDate, today))} past its end`);
  const overdue = open.filter((t) => t.dueDate && t.dueDate < today).length;
  const share = open.length ? overdue / open.length : 0;
  if (open.length >= 3 && share > 0.4) off.push(`${overdue} of ${open.length} open tasks are overdue`);
  else if (open.length >= 2 && share > 0.15) risk.push(`${overdue} of ${open.length} open tasks are overdue`);
  if (p.targetDate) {
    const lastEnd = p.phases.filter((ph) => !ph.done && ph.dueDate).map((ph) => ph.dueDate!).sort().at(-1);
    if (lastEnd && lastEnd > p.targetDate) risk.push(`Plan runs ${days(daysBetween(p.targetDate, lastEnd))} past the target`);
    const left = daysBetween(today, p.targetDate);
    const done = all.filter((t) => t.status === "done").length;
    if (all.length && left >= 0 && left <= 14 && done / all.length < 0.7) {
      risk.push(`${left === 0 ? "Target is today" : `Target in ${days(left)}`}, ${Math.round((done * 100) / all.length)}% done`);
    }
  }
  const blocked = open.find((t) => t.blocker);
  if (blocked) risk.push(`Blocked: ${blocked.title} waits on ${blocked.blocker}`);
  const waiting = open.find((t) => t.waitingOn);
  // A person or the agent can still flag what the numbers cannot see.
  const marked = p.health === "off_track" ? "Marked off track" : p.health === "at_risk" ? "Marked at risk" : null;
  const offTrack = p.health === "off_track" || (off.length > 0 && !waiting);
  const reasons = [...off, ...risk, ...(marked ? [marked] : [])];
  if (!reasons.length) return { level: "on_track", reasons: [] };
  return { level: offTrack ? "off_track" : "at_risk", reasons: waiting ? [`Waiting on ${waiting.waitingOn}`, ...reasons] : reasons };
}
