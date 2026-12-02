import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import FullCalendar, { type CalendarRef, type DateSelectInfo, type DatesSetInfo, type DayHeaderInfo, type DropInfo, type EventClickInfo, type EventDisplayInfo, type EventDropInfo, type EventInput, type EventResizeDoneInfo } from "@fullcalendar/react";
import timeGridPlugin from "@fullcalendar/react/timegrid";
import dayGridPlugin from "@fullcalendar/react/daygrid";
import listPlugin from "@fullcalendar/react/list";
import interactionPlugin from "@fullcalendar/react/interaction";
import formaTheme from "@fullcalendar/react/themes/forma";
import "@fullcalendar/react/skeleton.css";
import "@fullcalendar/react/themes/forma/theme.css";
import { ArrowLeft, ChevronLeft, ChevronRight, ExternalLink, Flag, MapPin, TriangleAlert, Video } from "lucide-react";
import type { CalendarEvent, CalendarListResult, DatedItem, DayLoad, Task } from "@dayline/contracts";
import { Alert, Button, EmptyState, Input, SegmentedTabs, buttonVariants, cn, toast } from "@dayline/ui";
import { api } from "../lib/api";
import { createdToast } from "../lib/created";
import { newKey } from "../lib/key";
import { addDays, fromDatetimeLocal, localDate, shortWhen, startOfDate, timeRange, toDatetimeLocal } from "../lib/time";
import { DEFAULT_HOURS, useSession } from "../lib/session";
import { useModules } from "../lib/modules";
import { contextOf, linkedOf, recordOf } from "../lib/context";
import { useMedia, useWidth } from "../lib/media";
import { draftForAgent } from "../lib/ask";
import { PLACES, recordLink } from "../lib/module-registry";
import { LinkPicker } from "../components/LinkPicker";
import { LinkedRecords, ModuleOff } from "../components/LinkedRecords";
import { RecordActivityPanel, RecordAgentActions } from "../components/RecordAssist";
import { EventProgress, useNow } from "../components/EventProgress";
import { CalendarShelf, blockMinutes, droppedTask, useShelf } from "../components/CalendarShelf";
import { lengthLabel } from "../components/TaskForm";
import { Ring } from "../components/Widgets";

export type CalendarView = "day" | "3day" | "week" | "month" | "agenda";
const VIEWS: { value: CalendarView; label: string }[] = [
  { value: "day", label: "Day" }, { value: "3day", label: "3 days" }, { value: "week", label: "Week" }, { value: "month", label: "Month" }, { value: "agenda", label: "Agenda" },
];
const FC_VIEW: Record<CalendarView, string> = { day: "timeGridDay", "3day": "timeGridThreeDay", week: "timeGridWeek", month: "dayGridMonth", agenda: "listWeek" };
/** Keyboard (C11): a view per key, ignored while a field has focus. */
const VIEW_KEYS: Record<string, CalendarView> = { d: "day", "3": "3day", w: "week", m: "month", a: "agenda" };
const DAY_MS = 86_400_000;
const MIN = 60_000;
const DATES_PREF = "dayline.calendar.dates";
const readPref = () => { try { return localStorage.getItem(DATES_PREF) === "1"; } catch { return false; } };
const writePref = (on: boolean) => { try { localStorage.setItem(DATES_PREF, on ? "1" : "0"); } catch { /* private window: per visit only */ } };

/** A drawn selection waiting for a title (ADR-050: nothing is saved until Enter). */
interface Draft { start: string; end: string; x: number; y: number }

/**
 * Calendar (ADR-045, spec 2026-12-01 §3.3): the person's meetings and their tasks on one grid, in the workspace's
 * time zone. Built on FullCalendar v7 (MIT standard). Google events are read-only. A task with a planned time is a
 * block of its length that moves and resizes (planned_at and estimate_minutes, never due_at); a task with only a
 * due date shows where it always has. The shelf beside the grid holds what is left to plan.
 */
export function CalendarScreen() {
  const { on, loading } = useModules();
  if (loading) return null;
  if (!on("calendar")) return <ModuleOff title="Calendar" />;
  return <CalendarPage />;
}

function CalendarPage() {
  const { ws } = useSession();
  const { on } = useModules();
  const qc = useQueryClient();
  const search = useSearch({ from: "/calendar" });
  const nav = useNavigate({ from: "/calendar" });
  // A phone shows three days where a desktop shows the week: seven columns are too narrow to read there
  // (founder, 2026-11-30). A link that asks for the week opens three days on a phone, and Week is not offered.
  const phone = useMedia("(max-width: 767px)");
  // A week beside the shelf leaves a heading about 95 px at 1280: the hours beside the ring need a wider screen.
  const roomy = useMedia("(min-width: 1500px)");
  const asked = search.view ?? "week";
  const view: CalendarView = phone && asked === "week" ? "3day" : asked;
  const views = phone ? VIEWS.filter((v) => v.value !== "week") : VIEWS;
  const cal = useRef<CalendarRef>(null);
  const now = useNow();
  const [range, setRange] = useState<{ start: string; end: string; title: string } | null>(null);
  const [datesOn, setDatesOn] = useState(readPref);
  const [draft, setDraft] = useState<Draft | null>(null);
  const hours = ws.workingHours ?? DEFAULT_HOURS;
  const api_ = () => cal.current?.getApi();
  // The time grids show each day's load; every view but Month draws blocks at their times (Agenda too; Fable review, finding 7).
  const timed = view !== "month" && view !== "agenda";
  // No timed block narrower than about 90 px: side by side only as many as the day column fits, the rest behind "+N",
  // as a phone already shows them (spec 2026-12-02 §5; 90, not 96, so a 1920 week beside the shelf keeps two: measured
  // 186 px columns). 56 px is the time axis.
  const [gridRef, gridWidth] = useWidth();
  const stackMax = Math.max(1, Math.floor((gridWidth - 56) / (view === "week" ? 7 : view === "3day" ? 3 : 1) / 90));
  const atTimes = view !== "month";

  // Google allows 14 days per read: a month is read in slices.
  const events = useQuery({
    queryKey: ["calendar", ws.id, "range", range?.start, range?.end],
    enabled: !!range,
    queryFn: async () => {
      const out: CalendarListResult = { events: [], unavailable: [], connected: false };
      for (let t = Date.parse(range!.start); t < Date.parse(range!.end); t += 14 * DAY_MS) {
        const r = await api.op(ws.id, "calendar_list_events", { from: new Date(t).toISOString(), to: new Date(Math.min(t + 14 * DAY_MS, Date.parse(range!.end))).toISOString() });
        // A meeting that spans two slices comes back twice: keep one.
        for (const e of r.events) if (!out.events.some((x) => x.id === e.id)) out.events.push(e);
        out.connected ||= r.connected;
        for (const u of r.unavailable) if (!out.unavailable.some((x) => x.account === u.account)) out.unavailable.push(u);
      }
      return out;
    },
  });
  // The visible range's tasks, subtasks included: those due in it (from one 30-minute block before it, so a block that
  // starts late the day before still shows; Codex audit 2026-11-29) and those planned in it (from a day before).
  const tasks = useQuery({
    queryKey: ["tasks", ws.id, "calendar", range?.start, range?.end],
    enabled: on("tasks") && !!range,
    queryFn: async () => {
      const [due, planned] = await Promise.all([
        api.op(ws.id, "tasks_list", { status: "open", due_after: new Date(Date.parse(range!.start) - 30 * MIN).toISOString(), due_before: range!.end, limit: 100 }),
        api.op(ws.id, "tasks_list", { status: "open", planned_after: new Date(Date.parse(range!.start) - DAY_MS).toISOString(), planned_before: range!.end, limit: 100 }),
      ]);
      const all = [...planned.tasks];
      for (const t of due.tasks) if (!all.some((x) => x.id === t.id)) all.push(t);
      return all;
    },
    placeholderData: (prev) => prev,
  });
  // Each day's load against the working day, on the time grids (at most 14 days).
  const load = useQuery({
    queryKey: ["calendar", ws.id, "load", range?.start, range?.end],
    enabled: !!range && timed && Date.parse(range.end) - Date.parse(range.start) <= 14 * DAY_MS,
    queryFn: () => api.op(ws.id, "calendar_load", { from: range!.start, to: range!.end }),
    placeholderData: (prev) => prev,
  });
  // The dates layer: other modules' dates as all-day chips (tasks are on the grid already).
  const dates = useQuery({
    queryKey: ["calendar", ws.id, "dates", range?.start, range?.end],
    enabled: datesOn && !!range && Date.parse(range.end) - Date.parse(range.start) <= 62 * DAY_MS,
    queryFn: () => api.op(ws.id, "workspace_dates", { from: range!.start, to: range!.end }),
  });
  const shelf = useShelf();
  const loadByDate = useMemo(() => new Map((load.data?.days ?? []).map((d) => [d.date, d])), [load.data]);

  const items = useMemo<EventInput[]>(() => {
    const evs: EventInput[] = (events.data?.events ?? []).map((e) => ({
      id: e.id, title: e.title, start: e.allDay && e.startDate ? e.startDate : e.start, end: e.allDay && e.endDate ? e.endDate : e.end, allDay: e.allDay,
      editable: false, color: "var(--dl-line-strong)", contrastColor: "var(--dl-ink)",
      className: search.event === e.id ? "dl-cal-meeting is-selected" : "dl-cal-meeting", extendedProps: { kind: "event", meeting: e },
    }));
    const ts: EventInput[] = [];
    for (const t of tasks.data ?? []) {
      const dueChip = (): EventInput => {
        const day = localDate(ws.timezone, Date.parse(t.dueAt!));
        return { id: `task:${t.id}`, title: t.title, start: day, end: addDays(day, 1), allDay: true, editable: !t.plannedAt, durationEditable: false,
          color: "var(--dl-panel-sunk)", contrastColor: "var(--dl-ink)", className: "dl-cal-task", extendedProps: { kind: "task", task: t } };
      };
      if (t.plannedAt && atTimes) {
        // The block is the work; a deadline shows as a flag in its corner (spec 2026-12-01 §3.3).
        ts.push({ id: `task:${t.id}`, title: t.title, start: t.plannedAt, end: new Date(Date.parse(t.plannedAt) + blockMinutes(t) * MIN).toISOString(),
          editable: true, durationEditable: true, color: "var(--dl-panel-sunk)", contrastColor: "var(--dl-ink)", className: "dl-cal-task is-planned", extendedProps: { kind: "task", task: t, planned: true } });
      } else if (t.dueAt && (t.dueAllDay || !atTimes)) {
        // In Month view a due date is one all-day chip, whether or not the task is also planned.
        ts.push(dueChip());
      } else if (t.dueAt) {
        // A timed due with no plan stays a 30-minute block where it always was; moving it plans it there.
        ts.push({ id: `task:${t.id}`, title: t.title, start: t.dueAt, end: new Date(Date.parse(t.dueAt) + 30 * MIN).toISOString(),
          editable: true, durationEditable: false, color: "var(--dl-panel-sunk)", contrastColor: "var(--dl-ink)", className: "dl-cal-task", extendedProps: { kind: "task", task: t } });
      } else if (t.plannedAt) {
        ts.push({ id: `task:${t.id}`, title: t.title, start: t.plannedAt, end: new Date(Date.parse(t.plannedAt) + blockMinutes(t) * MIN).toISOString(),
          editable: false, color: "var(--dl-panel-sunk)", contrastColor: "var(--dl-ink)", className: "dl-cal-task is-planned", extendedProps: { kind: "task", task: t, planned: true } });
      }
    }
    const ds: EventInput[] = datesOn ? (dates.data?.dates ?? []).filter((d) => d.module !== "tasks").map((d, i) => ({
      id: `date:${i}:${d.ref}`, title: d.title, allDay: true, editable: false,
      start: d.date.length === 10 ? d.date : localDate(ws.timezone, Date.parse(d.date)), end: addDays(d.date.length === 10 ? d.date : localDate(ws.timezone, Date.parse(d.date)), 1),
      color: "var(--dl-card)", contrastColor: "var(--dl-ink)", className: "dl-cal-date", extendedProps: { kind: "date", item: d },
    })) : [];
    return [...evs, ...ts, ...ds];
  }, [events.data, tasks.data, dates.data, datesOn, search.event, atTimes, ws.timezone]);

  // A day's load is made of its blocks, so it is read again with them.
  const invalidateTasks = () => { void qc.invalidateQueries({ queryKey: ["calendar", ws.id, "load"] }); return qc.invalidateQueries({ queryKey: ["tasks", ws.id] }); };
  const complete = useMutation({
    mutationFn: (t: Task) => api.op(ws.id, "tasks_update", { task_id: t.id, expected_version: t.version, status: "done", idempotency_key: newKey() }),
    onSettled: invalidateTasks,
  });
  const reschedule = useMutation({
    mutationFn: (v: { t: Task; at: string; allDay: boolean }) => api.op(ws.id, "tasks_update", { task_id: v.t.id, expected_version: v.t.version, due_at: v.at, due_all_day: v.allDay, idempotency_key: newKey() }),
    onSettled: invalidateTasks,
  });
  // Moving or sizing a block writes its plan and never its deadline; an Undo toast follows for 5 seconds (C12).
  const plan = useMutation({
    mutationFn: (v: { t: Task; at: string; minutes: number; verb: string }) =>
      api.op(ws.id, "tasks_update", { task_id: v.t.id, expected_version: v.t.version, planned_at: v.at, estimate_minutes: v.minutes, idempotency_key: newKey() }),
    onSuccess: (r, v) => {
      const before = { planned_at: v.t.plannedAt, estimate_minutes: v.t.estimateMinutes };
      toast(`${v.verb} ${v.t.title}`, {
        duration: 5000,
        action: {
          label: "Undo",
          onClick: () => void api.op(ws.id, "tasks_update", { task_id: r.task.id, expected_version: r.task.version, ...before, idempotency_key: newKey() })
            .then(invalidateTasks).catch((e: Error) => toast.error(`Couldn't undo: ${e.message}`)),
        },
      });
    },
    onSettled: invalidateTasks,
  });
  const create = useMutation({
    mutationFn: (v: { title: string; start: string; end: string }) => api.op(ws.id, "tasks_create", {
      title: v.title, planned_at: v.start, estimate_minutes: Math.min(1440, Math.max(5, Math.round((Date.parse(v.end) - Date.parse(v.start)) / MIN))), idempotency_key: newKey(),
    }),
    onSuccess: (r) => { setDraft(null); api_()?.unselect(); createdToast(ws.id, "Block added", { kind: "task", id: r.task.id, version: r.task.version }, invalidateTasks); },
    onSettled: invalidateTasks,
  });

  // The URL drives the mounted grid: initialView and initialDate only set it up once.
  useEffect(() => {
    const a = api_(); if (!a) return;
    if (a.view.type !== FC_VIEW[view]) a.changeView(FC_VIEW[view]);
  }, [view]);
  useEffect(() => {
    const a = api_(); if (!a || !search.date) return;
    const shown = localDate(ws.timezone, a.view.currentStart.getTime());
    if (shown !== search.date && (search.date < shown || search.date >= localDate(ws.timezone, a.view.currentEnd.getTime()))) a.gotoDate(search.date);
  }, [search.date]);
  // A deep link to a meeting shows the week it is in.
  const opened = useEventContext(search.event ?? null);
  const jumped = useRef<string | null>(null);
  useEffect(() => { if (!search.event) jumped.current = null; }, [search.event]);
  useEffect(() => {
    const ev = recordOf(opened.data);
    if (!ev || jumped.current === ev.id || !range) return;
    jumped.current = ev.id;
    if (Date.parse(ev.start) < Date.parse(range.start) || Date.parse(ev.start) >= Date.parse(range.end)) api_()?.gotoDate(ev.start);
  }, [opened.data, range]);

  const go = (patch: { view?: CalendarView; event?: string | undefined }) => nav({ search: (s) => ({ ...s, ...patch }), replace: true });
  const setView = (v: CalendarView) => { api_()?.changeView(FC_VIEW[v]); go({ view: v }); };
  // Keyboard (C11): T today, arrows previous and next, D 3 W M A for the views. No animation.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], [role='dialog'], [role='tablist']")) return;
      const key = e.key.toLowerCase();
      if (key === "t") api_()?.today();
      else if (e.key === "ArrowLeft") api_()?.prev();
      else if (e.key === "ArrowRight") api_()?.next();
      else if (VIEW_KEYS[key] && views.some((v) => v.value === VIEW_KEYS[key])) setView(VIEW_KEYS[key]!);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  const toggleDates = () => { const next = !datesOn; setDatesOn(next); writePref(next); };
  const err = events.error ?? tasks.error ?? complete.error ?? reschedule.error ?? plan.error;
  return (
    <>
      <header className={"page-head" + (search.event ? " has-detail" : "")}>
        <h1>{range?.title ?? "Calendar"}</h1>
        <div className="tools">
          <SegmentedTabs label="Calendar view" idPrefix="cal-view" panelId="cal-panel" value={view} items={views} onChange={setView} />
          <span className="inline-flex items-center gap-0.5 pointer-coarse:gap-3">
            <Button size="sm" variant="ghost" className="dl-hit" aria-pressed={datesOn} onClick={toggleDates}>Dates</Button>
            <Button size="sm" variant="ghost" className="dl-hit" onClick={() => api_()?.today()}>Today</Button>
            <Button size="icon-sm" variant="ghost" className="dl-hit [--hit-x:-6px]" aria-label="Previous" onClick={() => api_()?.prev()}><ChevronLeft size={16} aria-hidden /></Button>
            <Button size="icon-sm" variant="ghost" className="dl-hit [--hit-x:-6px]" aria-label="Next" onClick={() => api_()?.next()}><ChevronRight size={16} aria-hidden /></Button>
          </span>
        </div>
      </header>
      <div className="page-body" id="cal-panel" role="tabpanel" aria-labelledby={`cal-view-${view}`}>
        {err && <Alert variant="error" className="mb-3">{(err as Error).message}</Alert>}
        {(events.data?.unavailable ?? []).map((u) => (
          <Alert key={u.account} variant="warn" className="mb-3">
            {u.reason === "reauth_required"
              ? <><Link to="/settings" className="font-semibold text-current underline underline-offset-2">Reconnect Google Calendar</Link>{u.email ? ` (${u.email})` : ""}</>
              : <>Google Calendar{u.email ? ` (${u.email})` : ""} didn't answer. It will try again.</>}
          </Alert>
        ))}
        {events.data && !events.data.connected && (events.data.unavailable.length === 0) && (
          <Alert variant="note" className="mb-3"><Link to="/settings" className="font-semibold text-current underline underline-offset-2">Connect Google Calendar</Link></Alert>
        )}
        {phone && on("tasks") && !search.event && <CalendarShelf phone />}
        <div className="dl-cal-layout">
          <div ref={gridRef} className={cn("dl-calendar", search.event && "has-detail")}>
            <FullCalendar
              ref={cal}
              plugins={[formaTheme, timeGridPlugin, dayGridPlugin, listPlugin, interactionPlugin]}
              timeZone={ws.timezone}
              initialView={FC_VIEW[view]}
              initialDate={search.date}
              views={{ timeGridThreeDay: { type: "timeGrid", duration: { days: 3 } } }}
              headerToolbar={false}
              height="100%"
              firstDay={1}
              slotEventOverlap={false}
              nowIndicator
              // The now line (identity kit, spec 2026-12-01 §4.3): 2 px in the now colour with its dot (calendar.css).
              nowIndicatorLineClass="dl-now"
              nowIndicatorDotClass="dl-now-head"
              // Past meetings step back to 72% so the rest of the day reads first; an open task never does, so a
              // late one stands out (the calendar lists open tasks only).
              eventClass={(arg: EventDisplayInfo) => (arg.isMirror ? "dl-cal-mirror" : arg.isPast && !arg.event.extendedProps.task ? "is-past" : "")}
              scrollTime="08:00:00"
              // Half-hour rows, quarter-hour snapping; outside working hours is shaded (F4, F6).
              slotDuration="00:30:00"
              snapDuration="00:15:00"
              businessHours={{ daysOfWeek: hours.days.map((d) => d % 7), startTime: hours.start, endTime: hours.end }}
              nonBusinessHoursClass="dl-off-hours"
              // Calendar-master's hold times on touch (C13, F7).
              eventLongPressDelay={300}
              selectLongPressDelay={500}
              // Press a day heading to open that day (F8).
              navLinks
              navLinkDayClick={(date: Date) => { api_()?.changeView(FC_VIEW.day, date); go({ view: "day" }); }}
              dayMaxEvents
              // On a phone a day column is ~80 px: side-by-side events clip to fragments, so one shows per slot and
              // the rest sit behind "+N more" (Haiku QA Vera).
              eventMaxStack={timed ? stackMax : undefined}
              moreLinkClass="dl-cal-more"
              popoverFormat={{ weekday: "long", month: "short", day: "numeric" }}
              moreLinkClick={timed ? (arg: { date: Date }) => { api_()?.changeView(FC_VIEW.day, arg.date); go({ view: "day" }); } : "popover"}
              // A refused or failed drop snaps back quickly (animation sweep: 200ms, not the default 500ms).
              dragRevertDuration={200}
              // Drawing on empty time makes a block (F1); nothing is saved until the card's Enter.
              selectable={on("tasks")}
              selectMirror
              // A click is not a drag: it opens nothing; pressing in the card keeps the selection (Fable review, nits).
              selectMinDistance={5}
              unselectCancel=".dl-draw-card"
              selectAllow={(span: { allDay: boolean }) => !span.allDay}
              select={(info: DateSelectInfo) => {
                const r = (info.jsEvent?.target as Element | null)?.closest(".fc-timegrid-col")?.getBoundingClientRect();
                const x = info.jsEvent?.clientX ?? (r ? r.left + r.width / 2 : window.innerWidth / 2);
                const y = info.jsEvent?.clientY ?? (r ? r.top + 80 : window.innerHeight / 2);
                setDraft({ start: info.start.toISOString(), end: info.end.toISOString(), x, y });
              }}
              // Shelf rows drop onto the grid as a plan (F3).
              droppable={on("tasks")}
              drop={(info: DropInfo) => {
                const t = droppedTask(info.draggedEl, [...(shelf.data?.slipped ?? []), ...(shelf.data?.unplanned ?? [])]);
                if (!t) return;
                // A drop on a day (Month, or the all-day row) plans it at the start of the working day.
                const at = info.allDay ? fromDatetimeLocal(`${localDate(ws.timezone, info.date.getTime())}T${hours.start}`, ws.timezone)! : info.date.toISOString();
                plan.mutate({ t, at, minutes: blockMinutes(t), verb: "Planned" });
              }}
              events={items}
              datesSet={(info: DatesSetInfo) => {
                setRange({ start: info.start.toISOString(), end: info.end.toISOString(), title: info.view.title });
                setDraft(null);
                const date = localDate(ws.timezone, info.view.currentStart.getTime());
                if (date !== search.date) nav({ search: (s) => ({ ...s, date }), replace: true });
              }}
              dayHeaderContent={(arg: DayHeaderInfo) => timed ? <DayHead arg={arg} load={loadByDate.get(localDate(ws.timezone, arg.date.getTime()))} wide={!phone && (view !== "week" || roomy)} /> : arg.text}
              eventClick={(info: EventClickInfo) => {
                info.jsEvent.preventDefault();
                if ((info.jsEvent.target as Element | null)?.closest?.(".dl-cal-check, .dl-cal-join")) return;
                const kind = info.event.extendedProps.kind;
                if (kind === "task") void nav({ to: "/tasks", search: { task: (info.event.extendedProps.task as Task).id } });
                else if (kind === "date") { const href = hrefOf((info.event.extendedProps.item as DatedItem).ref); if (href) void nav({ href }); }
                else go({ event: info.event.id });
              }}
              // A task moves within its kind: all-day to another day, timed to another time (plan 2026-11-29 D2).
              eventAllow={(span: { allDay: boolean }, moving: { allDay: boolean } | null) => !moving || span.allDay === moving.allDay}
              eventDrop={(info: EventDropInfo) => {
                const t = info.event.extendedProps.task as Task | undefined;
                if (!t || !info.event.start) { info.revert(); return; }
                if (info.event.allDay) {
                  // A due chip moves its date, as it always has; a timed due (a chip in Month) keeps its time (finding 3).
                  const day = info.event.startStr.slice(0, 10);
                  const at = t.dueAllDay || !t.dueAt ? startOfDate(day, ws.timezone) : fromDatetimeLocal(`${day}T${toDatetimeLocal(t.dueAt, ws.timezone).slice(11, 16)}`, ws.timezone)!;
                  reschedule.mutate({ t, at, allDay: t.dueAllDay || !t.dueAt }, { onError: () => info.revert() });
                  return;
                }
                plan.mutate({ t, at: info.event.start.toISOString(), minutes: blockMinutes(t), verb: "Moved" }, { onError: () => info.revert() });
              }}
              eventResize={(info: EventResizeDoneInfo) => {
                const t = info.event.extendedProps.task as Task | undefined;
                if (!t || !info.event.start || !info.event.end) { info.revert(); return; }
                const minutes = Math.min(1440, Math.max(5, Math.round((info.event.end.getTime() - info.event.start.getTime()) / MIN)));
                plan.mutate({ t, at: info.event.start.toISOString(), minutes, verb: `${lengthLabel(minutes)} for` }, { onError: () => info.revert() });
              }}
              eventContent={(arg: EventDisplayInfo) => <CalendarItem arg={arg} now={now} onComplete={(t) => complete.mutate(t)} />}
            />
          </div>
          {search.event ? (
            <aside className="dl-cal-detail" aria-label="Meeting">
              <button type="button" className="dl-cal-back mb-2 min-h-11 items-center gap-1.5 text-sm font-semibold text-ink-muted" onClick={() => { go({ event: undefined }); requestAnimationFrame(() => document.querySelector<HTMLElement>(`#cal-view-${view}`)?.focus()); }}><ArrowLeft size={16} aria-hidden />Calendar</button>
              <EventPane id={search.event} />
            </aside>
          ) : !phone && on("tasks") && <CalendarShelf phone={false} />}
        </div>
      </div>
      {draft && (
        <DrawCard draft={draft} busy={create.isPending} error={create.error ? (create.error as Error).message : null}
          onCreate={(title) => create.mutate({ title, start: draft.start, end: draft.end })}
          onClose={() => { setDraft(null); api_()?.unselect(); }} />
      )}
    </>
  );
}


/** A record's page from its ref (the dates layer opens what a chip is about). */
function hrefOf(ref: string): string | null {
  const [module, type, ...rest] = ref.split(":");
  return recordLink(module!, type!)?.href(rest.join(":")) ?? null;
}

const hoursText = (m: number) => `${+(m / 60).toFixed(1)} h`;

/**
 * A day heading on the time grids: the day, and a small ring of planned work plus meetings against the working day,
 * with the hours beside it at desktop width (spec 2026-12-01 §3.3). An over day uses the warn role and its glyph.
 */
function DayHead({ arg, load, wide }: { arg: DayHeaderInfo; load?: DayLoad; wide: boolean }) {
  const used = load ? load.meetingMinutes + load.plannedMinutes : 0;
  return (
    <span className="dl-day-head">
      <span>{arg.text}</span>
      {load && load.workingMinutes > 0 && (
        <span className={cn("dl-day-load", load.over && "is-over")} title={`${hoursText(used)} of ${hoursText(load.workingMinutes)} planned or in meetings`}>
          {load.over ? <TriangleAlert size={12} aria-hidden /> : <Ring label="Day planned" value={used} max={load.workingMinutes} size={14} tone="neutral" />}
          {wide && <span className="tabular-nums">{hoursText(used)}</span>}
          <span className="sr-only">{load.over ? "Over: " : ""}{hoursText(used)} of {hoursText(load.workingMinutes)}</span>
        </span>
      )}
    </span>
  );
}

/** One tile: a task's check, a meeting's progress ring (and Join when it is about to start), the title and time. */
function CalendarItem({ arg, now, onComplete }: { arg: EventDisplayInfo; now: number; onComplete: (t: Task) => void }) {
  const { ws } = useSession();
  const t = arg.event.extendedProps.task as Task | undefined;
  const meeting = arg.event.extendedProps.meeting as CalendarEvent | undefined;
  const date = arg.event.extendedProps.item as DatedItem | undefined;
  // In a time grid the time goes under the title, so short meetings keep their name. Under 45 minutes there is room
  // for one line only: title and time side by side, so nothing spills out of the card (founder, 2026-11-30).
  const minutes = arg.event.start && arg.event.end ? (arg.event.end.getTime() - arg.event.start.getTime()) / MIN : 60;
  const stacked = arg.view.type.startsWith("timeGrid") && !arg.event.allDay && minutes >= 45;
  // Join from the grid (C15): a meeting with a link that starts within 10 minutes or is running.
  const joinable = meeting?.meetUrl && !meeting.allDay && Date.parse(meeting.start) - now <= 10 * MIN && Date.parse(meeting.end) > now;
  // A drawn selection, or a shelf row on its way in: its title and time only, no meeting glyph.
  if (arg.isMirror && !t && !meeting) return (
    <span className="dl-cal-item">
      {arg.event.title && <span className="dl-cal-title">{arg.event.title}</span>}
      {arg.timeText && <span className="dl-cal-time">{arg.timeText}</span>}
    </span>
  );
  if (date) {
    const place = PLACES.find((p) => p.id === date.module);
    const Icon = place?.icon;
    return (
      <span className="dl-cal-item" title={`${date.title} (${date.kind.replace("_", " ")})`}>
        {Icon && <Icon size={12} aria-hidden className="shrink-0" style={{ color: `var(--dl-mod-${date.module})` } as CSSProperties} />}
        <span className="dl-cal-title">{date.title}</span>
      </span>
    );
  }
  return (
    <span className={cn("dl-cal-item", stacked && "is-stacked", stacked && minutes >= 75 && "is-tall")} title={t?.dueAt && arg.event.extendedProps.planned ? `${arg.event.title} (due ${shortWhen(t.dueAt, ws.timezone)})` : arg.event.title}>
      {t ? (
        <button type="button" role="checkbox" aria-checked={false} aria-label={`Complete "${t.title}"`} className="dl-cal-check"
          onClick={(e) => { e.stopPropagation(); onComplete(t); }}
          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); onComplete(t); } }} />
      ) : arg.event.start ? <EventProgress start={arg.event.start.toISOString()} end={(arg.event.end ?? arg.event.start).toISOString()} now={now} /> : null}
      <span className="dl-cal-title">{arg.event.title}</span>
      {t?.dueAt && arg.event.extendedProps.planned && <Flag size={11} aria-hidden className="dl-cal-flag" />}
      {arg.timeText && !arg.event.allDay && <span className="dl-cal-time">{arg.timeText}</span>}
      {joinable && (
        <button type="button" className="dl-cal-join" aria-label={`Join ${meeting.title}`}
          onClick={(e) => { e.stopPropagation(); window.open(meeting.meetUrl!, "_blank", "noopener,noreferrer"); }}>
          <Video size={13} aria-hidden />
        </button>
      )}
    </span>
  );
}

/**
 * The card a drawn selection grows into (spec 2026-12-01 §3.3): the title focused and the times filled in. Enter
 * creates a task planned there; "Meeting with someone" opens the Assistant with the time in the question. Nothing is
 * saved until Enter (ADR-050).
 */
function DrawCard({ draft, busy, error, onCreate, onClose }: { draft: Draft; busy: boolean; error: string | null; onCreate: (title: string) => void; onClose: () => void }) {
  const { ws } = useSession();
  const [title, setTitle] = useState("");
  const when = timeRange(draft.start, draft.end, ws.timezone);
  const day = new Intl.DateTimeFormat(undefined, { timeZone: ws.timezone, weekday: "short", day: "numeric", month: "short" }).format(new Date(draft.start));
  const width = 300;
  const left = Math.max(12, Math.min(draft.x - width / 2, window.innerWidth - width - 12));
  const top = Math.max(12, Math.min(draft.y + 12, window.innerHeight - 200));
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <form role="dialog" aria-label="New block" className="dl-draw-card" style={{ left, top, width, transformOrigin: `${draft.x - left}px 0` }}
      onSubmit={(e) => { e.preventDefault(); if (title.trim() && !busy) onCreate(title.trim()); }}>
      <Input autoFocus aria-label="What is the time for" placeholder="What is the time for?" value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} />
      <span className="text-xs tabular-nums text-ink-muted">{day}, {when}</span>
      {error && <Alert variant="error">{error}</Alert>}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button type="submit" size="sm" variant="primary" disabled={!title.trim() || busy}>Add block</Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => { void draftForAgent(`Set up a meeting on ${day}, ${when} with `).catch(() => {}); onClose(); }}>Meeting with someone</Button>
        <Button type="button" size="sm" variant="ghost" className="ml-auto" onClick={onClose}>Cancel</Button>
      </div>
    </form>
  );
}

function useEventContext(id: string | null) {
  const { ws } = useSession();
  return useQuery({
    queryKey: ["calendar", ws.id, "event", id],
    enabled: !!id,
    queryFn: () => contextOf(ws.id, "calendar:event", `${id}`),
  });
}

/** One meeting: when and where, who, how to join, and everything linked to it. */
function EventPane({ id }: { id: string }) {
  const { ws } = useSession();
  const qc = useQueryClient();
  const ref = `calendar:event:${id}`;
  const ctx = useEventContext(id);
  const ev = recordOf(ctx.data);
  if (ctx.isLoading) return <article className="detail" aria-busy="true" />;
  if (ctx.isError) return <article className="detail"><Alert variant="error">{(ctx.error as Error).message}</Alert></article>;
  if (!ev) return <article className="detail"><EmptyState>This meeting isn't on your calendar any more.</EmptyState></article>;
  const people = ev.attendees.filter((a) => !a.self);
  // A meeting's description is written by someone else and arrives wrapped as untrusted text; shown as plain text only.
  const description = ev.description?.text ?? "";
  return (
    <article className="detail flex flex-col gap-4" aria-label={ev.title}>
      <div className="flex flex-col gap-1">
        <h2 ref={(h) => { if (h && h.closest(".dl-cal-layout")?.querySelector(".dl-calendar")?.getClientRects().length === 0) h.focus(); }} tabIndex={-1} className="m-0 text-[20px] font-bold tracking-[-0.02em] outline-none [overflow-wrap:anywhere]">{ev.title}</h2>
        <span className="text-sm tabular-nums text-ink-muted">{ev.allDay ? "All day" : timeRange(ev.start, ev.end, ws.timezone)}</span>
        {ev.location && <span className="inline-flex items-center gap-1.5 text-sm text-ink-muted [overflow-wrap:anywhere]"><MapPin size={14} aria-hidden className="shrink-0" />{ev.location}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {ev.meetUrl && <a href={ev.meetUrl} target="_blank" rel="noreferrer noopener" className={buttonVariants({ size: "sm", variant: "primary", className: "gap-1.5" })}><Video size={14} aria-hidden />Join</a>}
        <LinkPicker from={ref} modules={["tasks", "notes", "crm", "projects", "finance", "inbox"]} exclude={new Set(linkedOf(ctx.data).map((l) => l.ref))} panelId={`event-link-${id}`} onLinked={() => qc.invalidateQueries({ queryKey: ["calendar", ws.id, "event", id] })} />
        {ev.url && <a href={ev.url} target="_blank" rel="noreferrer noopener" aria-label="Open in Google Calendar" className={buttonVariants({ size: "icon-sm", variant: "ghost" })}><ExternalLink size={14} aria-hidden /></a>}
      </div>
      {people.length > 0 && (
        <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0" aria-label="Attendees">
          {people.map((a) => <li key={a.email} className="rounded-full bg-panel-sunk px-2.5 py-1 text-[12.5px] text-ink-muted" title={a.email}>{a.name ?? a.email}</li>)}
        </ul>
      )}
      <LinkedRecords linked={linkedOf(ctx.data)} />
      <RecordAgentActions refStr={ref} title={ev.title} />
      {description && <p className="m-0 max-h-48 overflow-auto whitespace-pre-wrap text-sm text-ink-muted [overflow-wrap:anywhere]">{description}</p>}
      <RecordActivityPanel refStr={ref} />
    </article>
  );
}
