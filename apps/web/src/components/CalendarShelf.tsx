import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Draggable } from "@fullcalendar/react/interaction";
import { ChevronDown, GripVertical } from "lucide-react";
import type { Task } from "@dayline/contracts";
import { Button, cn, toast } from "@dayline/ui";
import { api } from "../lib/api";
import { newKey } from "../lib/key";
import { addDays, dueText, localDate, shortWhen, startOfDate } from "../lib/time";
import { useSession } from "../lib/session";
import { lengthLabel } from "./TaskForm";

/** A block with no estimate is 30 minutes (spec 2026-12-01 §3.0). */
export const blockMinutes = (t: Task) => t.estimateMinutes ?? 30;

/**
 * What is left to plan (spec 2026-12-01 §3.3): Slipped (planned before today, still open) and Unplanned (open, due in
 * the next 14 days or undated, with no block). A shared query, so the shelf and the phone's "N to plan" agree.
 */
export function useShelf() {
  const { ws } = useSession();
  return useQuery({
    queryKey: ["tasks", ws.id, "shelf"],
    queryFn: async () => {
      const today = startOfDate(localDate(ws.timezone), ws.timezone);
      const horizon = Date.parse(startOfDate(addDays(localDate(ws.timezone), 15), ws.timezone));
      const [slipped, unplanned] = await Promise.all([
        api.op(ws.id, "tasks_list", { status: "open", planned_before: today, limit: 50 }),
        api.op(ws.id, "tasks_list", { unplanned: true, limit: 100 }),
      ]);
      return {
        slipped: slipped.tasks,
        unplanned: unplanned.tasks.filter((t) => !t.dueAt || Date.parse(t.dueAt) < horizon),
      };
    },
    placeholderData: (prev) => prev,
  });
}

/**
 * Plan a task into the first free slot that fits it, from now (the phone's way, and the keyboard's: no drag needed).
 * Late in the day that is tomorrow's; the toast says when (visual QA 2026-12-01: "today only" failed after 5 pm).
 */
function usePlanNext() {
  const { ws } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (t: Task) => {
      const free = await api.op(ws.id, "calendar_find_free_time", { duration_minutes: blockMinutes(t), limit: 1 });
      // A calendar that can't be read may hold a meeting right there: say so and leave the task where it is.
      if (free.unavailable.length) throw new Error(free.unavailable.some((u) => u.reason === "reauth_required")
        ? "Google Calendar needs reconnecting (Settings), so your free time isn't known. You can still put the task on the grid yourself."
        : "Google Calendar didn't answer, so your free time isn't known. Try again, or put the task on the grid yourself.");
      const slot = free.slots[0];
      if (!slot) throw new Error(`No ${lengthLabel(blockMinutes(t))} free in your working hours in the next two weeks`);
      const r = await api.op(ws.id, "tasks_update", { task_id: t.id, expected_version: t.version, planned_at: slot.start, estimate_minutes: blockMinutes(t), idempotency_key: newKey() });
      return { at: slot.start, version: r.task.version };
    },
    onSuccess: (r, t) => toast(`${t.title} planned for ${shortWhen(r.at, ws.timezone)}`, { duration: 5000, action: { label: "Undo", onClick: () => void
      api.op(ws.id, "tasks_update", { task_id: t.id, expected_version: r.version, planned_at: t.plannedAt, estimate_minutes: t.estimateMinutes, idempotency_key: newKey() })
        .then(() => qc.invalidateQueries({ queryKey: ["tasks", ws.id] })).catch((e: Error) => toast.error(`Couldn't undo: ${e.message}`)) } }),
    onError: (e: Error) => toast.error(e.message),
    onSettled: () => qc.invalidateQueries({ queryKey: ["tasks", ws.id] }),
  });
}

function ShelfRow({ t, slipped, onPlan, busy }: { t: Task; slipped: boolean; onPlan: () => void; busy: boolean }) {
  const { ws } = useSession();
  const meta = slipped && t.plannedAt ? `Was ${shortWhen(t.plannedAt, ws.timezone)}` : t.dueAt ? `Due ${dueText(t.dueAt, t.dueAllDay, ws.timezone)}` : "No date";
  return (
    <li className="dl-shelf-item group flex items-center gap-1.5 rounded-[10px] bg-panel px-1.5 py-1.5" data-task-id={t.id} data-title={t.title} data-minutes={blockMinutes(t)}>
      <GripVertical size={14} aria-hidden className="dl-shelf-grip shrink-0 cursor-grab text-ink-faint" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-semibold">{t.title}</span>
        <span className="block truncate text-xs tabular-nums text-ink-muted">{meta} · {lengthLabel(blockMinutes(t))}</span>
      </span>
      <Button type="button" size="sm" variant="ghost" className="shrink-0" disabled={busy} onClick={onPlan} aria-label={`Plan "${t.title}" in the next free slot`} title="The next free slot in your working hours">Plan</Button>
    </li>
  );
}

/**
 * The shelf beside the grid (spec 2026-12-01 §3.3): rows drag onto the grid (FullCalendar's external Draggable; the
 * grid's `drop` writes the plan), and Plan puts one in the next free slot. On a phone it is a "N to plan"
 * button under the page head that unfolds the same list in place.
 */
export function CalendarShelf({ phone }: { phone: boolean }) {
  const shelf = useShelf();
  const plan = usePlanNext();
  const list = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  // Dragging needs a pointer and room; on a phone the Plan action does it.
  useEffect(() => {
    if (phone || !list.current) return;
    const d = new Draggable(list.current, {
      itemSelector: ".dl-shelf-item",
      eventData: (el) => ({ title: el.dataset.title ?? "", duration: { minutes: Number(el.dataset.minutes ?? 30) }, create: false }),
    });
    return () => d.destroy();
  }, [phone, (shelf.data?.slipped.length ?? 0) + (shelf.data?.unplanned.length ?? 0) > 0]); // eslint-disable-line react-hooks/exhaustive-deps
  const slipped = shelf.data?.slipped ?? [];
  const unplanned = shelf.data?.unplanned ?? [];
  const n = slipped.length + unplanned.length;
  const body = (
    <div ref={list} className="flex flex-col gap-3">
      {([["Slipped", slipped, true], ["Unplanned", unplanned, false]] as const).map(([label, items, isSlipped]) => items.length > 0 && (
        <section key={label} aria-label={label} className="flex flex-col gap-1">
          <h3 className="m-0 px-1.5 text-xs font-semibold text-ink-muted">{label} <span className="tabular-nums">{items.length}</span></h3>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {items.map((t) => <ShelfRow key={t.id} t={t} slipped={isSlipped} busy={plan.isPending} onPlan={() => plan.mutate(t)} />)}
          </ul>
        </section>
      ))}
    </div>
  );
  // Nothing to plan, no shelf: the grid keeps the width (a week at 1280 px is narrow enough).
  if (!n) return null;
  if (phone) {
    return (
      <div className="dl-shelf-phone mb-3">
        <Button type="button" variant="secondary" size="sm" aria-expanded={open} aria-controls="cal-shelf-list" onClick={() => setOpen((o) => !o)} className="gap-1.5">
          {n} to plan<ChevronDown size={14} aria-hidden className={cn("transition-transform", open && "rotate-180")} />
        </Button>
        {open && <div id="cal-shelf-list" className="mt-2">{body}</div>}
      </div>
    );
  }
  return (
    <aside className="dl-cal-shelf" aria-label="To plan">
      <h2 className="m-0 mb-2 px-1.5 text-[15px] font-bold tracking-[-0.01em]">To plan</h2>
      {body}
    </aside>
  );
}

/** When a dropped shelf row lands: the start, and the task the row is. */
export const droppedTask = (el: HTMLElement, tasks: Task[]) => tasks.find((t) => t.id === el.dataset.taskId) ?? null;
