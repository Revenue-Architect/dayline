import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { EventProgress, useNow } from "../components/EventProgress";
import { Link, Navigate, useNavigate, useSearch } from "@tanstack/react-router";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import type { CalendarListResult, Card, Task } from "@dayline/contracts";
import { Alert, Badge, EmptyState, SectionTitle, StatusDot, listCardClass } from "@dayline/ui";
import { useModules } from "../lib/modules";
import { TaskRow } from "../components/TaskRow";
import { api } from "../lib/api";
import { addDays, atLocal, dayLabel, daysBetween, isOverdue, localDate, timeRange } from "../lib/time";
import { useSession } from "../lib/session";
import { CardRowContent } from "../components/CardRow";
import { CardIcon } from "../components/CardIcon";
import { NewMenu } from "../components/NewMenu";
import { TodayStats } from "../components/TodayStats";
import { ViewBody, useViews } from "../components/ViewBody";
import { TodaysWork } from "../components/TodaysWork";
import { PREF, readPref, writePref } from "../lib/prefs";
import { useReadyInbox } from "../lib/agent-run";
import { ConnectAgent } from "../components/ConnectAgent";

export function TodayScreen() {
  const { ws, live } = useSession();
  const tick = useNow();
  const needs = useQuery({ queryKey: ["inbox", ws.id, "needs_me"], queryFn: () => api.inbox(ws.id, "needs_me") });
  const { ready, fresh } = useReadyInbox();
  const health = useQuery({ queryKey: ["health"], queryFn: api.health, refetchInterval: 30_000 });
  const runtime = useQuery({ queryKey: ["runtime", ws.id], queryFn: () => api.runtime(ws.id), refetchInterval: 30_000 });
  // Live updates connect a moment after the page opens: only a gap that lasts says "Reconnecting…".
  const [offlineLong, setOfflineLong] = useState(false);
  useEffect(() => { if (live) { setOfflineLong(false); return; } const t = setTimeout(() => setOfflineLong(true), 4000); return () => clearTimeout(t); }, [live]);
  const { on, loading } = useModules();
  // Undated work, as the plain list (subtasks under their parent).
  const tasks = useQuery({ queryKey: ["tasks", ws.id, "today"], enabled: on("tasks"), queryFn: () => api.op(ws.id, "tasks_list", { status: "open", limit: 50 }) });
  const calendarOn = on("calendar");
  const integrations = useQuery({ queryKey: ["integrations", ws.id], enabled: calendarOn, queryFn: () => api.integrations(ws.id) });
  const hasCalendar = calendarOn && (integrations.data?.accounts.length ?? 0) > 0;
  // The selected day (FR-TD-5): today unless the address names another (?day=YYYY-MM-DD), in the workspace's time zone.
  const search = useSearch({ from: "/" });
  const nav = useNavigate({ from: "/" });
  const today = localDate(ws.timezone);
  const day = search.day ?? today;
  const isToday = day === today;
  const offset = daysBetween(today, day);
  const goDay = (d: string) => void nav({ search: { day: d === today ? undefined : d }, replace: true });
  // Workspace local day: midnight to next midnight as ISO instants.
  const dayStart = atLocal(ws.timezone, offset, 0);
  const dayEnd = atLocal(ws.timezone, offset + 1, 0);
  const agenda = useQuery({
    queryKey: ["calendar", ws.id, dayStart, dayEnd],
    enabled: hasCalendar,
    queryFn: () => api.op(ws.id, "calendar_list_events", { from: dayStart, to: dayEnd }),
  });
  // Due today (in the workspace's timezone) or overdue first, then a few undated ones.
  const startMs = Date.parse(dayStart);
  const endMs = Date.parse(dayEnd);
  // Dated work and reminders are read by date window, so a dated subtask shows even when its parent is done
  // and a long list can't push it past the read's limit (Codex audit 2026-11-29).
  const dueQ = useQuery({
    queryKey: ["tasks", ws.id, "due", isToday ? null : dayStart, dayEnd],
    enabled: on("tasks"),
    queryFn: () => api.op(ws.id, "tasks_list", { status: "open", ...(isToday ? {} : { due_after: dayStart }), due_before: dayEnd, with_subtasks: true, limit: 100 }),
  });
  const remindQ = useQuery({
    queryKey: ["tasks", ws.id, "reminders", dayStart, dayEnd],
    enabled: on("tasks"),
    queryFn: () => api.op(ws.id, "tasks_list", { status: "open", reminder_after: dayStart, reminder_before: dayEnd, with_subtasks: true, limit: 100 }),
  });
  const open = tasks.data?.tasks ?? [];
  // A dated subtask is a row of its own; its parent's row also carries it, for progress (with_subtasks).
  const dated = (dueQ.data?.tasks ?? []).filter((t) => t.dueAt && Date.parse(t.dueAt) < endMs);
  const reminderTasks = (remindQ.data?.tasks ?? [])
    .filter((t) => {
      if (!t.reminderAt || t.status !== "open") return false;
      const ms = Date.parse(t.reminderAt);
      return ms >= startMs && ms < endMs;
    })
    .sort((a, b) => Date.parse(a.reminderAt!) - Date.parse(b.reminderAt!));
  const reminderIds = new Set(reminderTasks.map((t) => t.id));
  // Today: everything due today or overdue (never cut, so the overdue count and the list agree; QA Theo),
  // then undated ones up to six rows. Another day: what is due that day.
  const dueRows = dated.filter((t) => !reminderIds.has(t.id));
  const todayTasks = isToday
    ? [...dueRows, ...open.filter((t) => !reminderIds.has(t.id) && !t.dueAt).slice(0, Math.max(0, 6 - dueRows.length))]
    : dueRows.filter((t) => Date.parse(t.dueAt!) >= startMs);
  const top = (needs.data?.cards ?? []).slice(0, 3);
  // Today's work: one decision at a time, above the list (founder, 2026-11-30); the list is one tap away and remembered.
  const [asList, setAsList] = useState(() => readPref(PREF.todayView) === "list");
  const showList = (on: boolean) => { setAsList(on); writePref(PREF.todayView, on ? "list" : null); };
  // Once started, the deck stays to show its end ("All done") after the last card leaves "needs you".
  const [deckStarted, setDeckStarted] = useState(false);
  const needCards = needs.data?.cards ?? [];
  const readyAll = ready.data?.cards ?? [];
  if (isToday && !asList && (needCards.length > 0 || readyAll.length > 0) && !deckStarted && !needs.isLoading && !ready.isLoading) setDeckStarted(true);
  const deckOn = isToday && !asList && deckStarted;
  const readyCards = (ready.data?.cards ?? []).slice(0, 5);
  const cardsByEventRef = new Map<string, Card[]>();
  for (const c of [...(ready.data?.cards ?? []), ...(needs.data?.cards ?? [])]) {
    for (const l of c.links) {
      if (!("ref" in l) || !l.ref.startsWith("calendar:event:")) continue;
      const list = cardsByEventRef.get(l.ref) ?? [];
      if (!list.some((x) => x.id === c.id)) list.push(c);
      cardsByEventRef.set(l.ref, list);
    }
  }
  const events = agenda.data?.events ?? [];
  const unavailable = agenda.data?.unavailable ?? [];
  const inboxFailed = needs.isError || ready.isError;
  const tasksFailed = tasks.isError || dueQ.isError || remindQ.isError;
  const summaryReady = !loading && needs.isSuccess && ready.isSuccess
    && (!on("tasks") || (tasks.isSuccess && dueQ.isSuccess && remindQ.isSuccess))
    && (!calendarOn || integrations.isSuccess)
    && (!hasCalendar || (agenda.isSuccess && !unavailable.length));
  // A due task with a reminder appears in Reminders instead of Tasks. Count it only once.
  const overdue = dated.filter((t) => isOverdue(t.dueAt!, !!t.dueAllDay, ws.timezone, tick)).length;
  const due = dated.length - overdue;
  const reminders = reminderTasks.filter((t) => !t.dueAt || Date.parse(t.dueAt) >= endMs).length;
  // Assistant mode (FR-SH-7): with every optional module off, Chat is home.
  if (!loading && !on("tasks") && !on("notes") && !on("calendar")) return <Navigate to="/chat" search={{ c: undefined }} replace />;
  const problem = health.error || (health.data && !health.data.ok) ? "Dayline server unreachable"
    : health.data?.ok && !live && offlineLong ? "Reconnecting…"
    : runtime.data?.health?.state === "down" ? "Your agent isn't reachable" : null;
  const isAdmin = ws.role === "owner" || ws.role === "admin";
  return (
    <>
      <header className="page-head">
        <h1>{isToday ? "Today" : offset === 1 ? "Tomorrow" : offset === -1 ? "Yesterday" : new Intl.DateTimeFormat(undefined, { weekday: "long", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`))}</h1>
        <div className="new"><NewMenu /></div>
      </header>
      <div className="page-body">
        <div className="flex flex-col gap-3.5 sm:gap-[22px]">
          <WeekStrip day={day} today={today} tz={ws.timezone} onPick={goDay} hasCalendar={hasCalendar} />
          {isToday && inboxFailed && <Alert variant="error">Couldn't load the Inbox. It will try again.</Alert>}
          {calendarOn && integrations.isError && <Alert variant="error">Couldn't load your calendars.</Alert>}
          {isToday && summaryReady && <DaySummary meetings={hasCalendar ? events.filter((e) => !e.allDay && Date.parse(e.end) > tick).length : null}
            decisions={needCards.length} overdue={overdue} due={due} reminders={reminders} fresh={fresh} />}
          {deckOn && <TodaysWork cards={needCards} reading={readyAll} onList={() => showList(true)} hasAgenda={hasCalendar && events.length > 0} />}
          {isToday && problem !== "Dayline server unreachable" && <ConnectAgent />}
          {isToday && <TodayStats />}
          {hasCalendar && (
            <section aria-labelledby="agenda">
              <SectionTitle id="agenda">Agenda</SectionTitle>
              {agenda.error && <Alert variant="error" className="mb-2">Couldn't load your agenda. It will try again.</Alert>}
              {unavailable.length > 0 && (
                <div className="mb-2 flex flex-col gap-2">
                  {unavailable.map((u) => (
                    <Alert key={u.account} variant="warn">
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        {u.reason === "reauth_required"
                          ? <><Link to="/settings" className="font-semibold text-current underline underline-offset-2">Reconnect Google Calendar</Link>{" "}to see your agenda{u.email ? ` (${u.email})` : ""}.</>
                          : <>Google Calendar{u.email ? ` (${u.email})` : ""} didn't answer. It will try again.</>}
                      </span>
                    </Alert>
                  ))}
                </div>
              )}
              {agenda.isLoading ? null : events.length === 0 ? (
                unavailable.length === 0 && !agenda.error ? <EmptyState>Nothing on your calendar {isToday ? "today" : "this day"}.</EmptyState> : null
              ) : (
                <div className="flex flex-col">
                  {events.map((ev) => {
                    const linked = cardsByEventRef.get(ev.ref) ?? [];
                    const live = !ev.allDay && Date.parse(ev.start) <= tick && tick < Date.parse(ev.end);
                    return (
                      <div key={ev.id} className="grid min-w-0 grid-cols-[14px_1fr_auto] gap-x-3 rounded-[12px] px-3 py-2.5">
                        <span className="row-span-3 pt-[3px]"><EventProgress start={ev.start} end={ev.end} now={tick} /></span>
                        <Link to="/calendar" search={{ view: undefined, date: undefined, event: ev.id }} className="col-span-2 min-w-0 font-semibold tracking-[-0.01em] text-ink no-underline [overflow-wrap:anywhere] hover:underline">{ev.title}</Link>
                        <div className="col-start-2 col-end-4 min-w-0 text-[12.5px] text-ink-faint [overflow-wrap:anywhere]">
                          <span className={"tabular-nums " + (live ? "font-semibold text-brand-ink" : "text-ink-muted")}>{ev.allDay ? "All day" : timeRange(ev.start, ev.end, ws.timezone)}</span>
                          {ev.location ? ` · ${ev.location}` : ""}
                        </div>
                        {linked.length > 0 && (
                          <div className="col-start-2 col-end-4 mt-1 flex flex-col gap-1">
                            {linked.map((c) => (
                              <Link
                                key={c.id}
                                to="/inbox"
                                search={{ view: "all", card: c.id }}
                                className="inline-flex min-w-0 items-center gap-2 text-[13px] font-medium text-ink no-underline hover:underline"
                              >
                                <span className="shrink-0 text-ink-faint"><CardIcon kind={c.kind} /></span>
                                <span className="min-w-0 truncate">{c.title}</span>
                              </Link>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}
          {isToday && on("views") && <PinnedViews />}
          {/* Empty, it says nothing the day's line above hasn't: it stays only for someone who chose the list. */}
          {isToday && !deckOn && (asList || needs.isLoading || top.length > 0) && <section aria-labelledby="needs">
            <div className="flex items-baseline justify-between gap-3">
              <SectionTitle id="needs">Needs you</SectionTitle>
              {asList && (needCards.length > 0 || readyAll.length > 0) && <button type="button" className="tw-link" onClick={() => showList(false)}>One at a time</button>}
            </div>
            {needs.isSuccess && top.length === 0 && <EmptyState>You're clear.</EmptyState>}
            {top.length > 0 && (
              <div className="flex flex-col gap-2">
                {top.map((c) => (
                  <Link key={c.id} to="/inbox" search={{ view: "needs_me", card: c.id }} className={listCardClass()}>
                    <CardRowContent card={c} compact />
                  </Link>
                ))}
              </div>
            )}
          </section>}
          {on("tasks") && reminderTasks.length > 0 && (
            <section aria-labelledby="today-reminders">
              <SectionTitle id="today-reminders">Reminders</SectionTitle>
              <div className="flex flex-col gap-2">{reminderTasks.map((t) => <TaskRow key={t.id} task={t} />)}</div>
            </section>
          )}
          {on("tasks") && (tasksFailed || todayTasks.length > 0 || !dated.length) && (
            <section aria-labelledby="today-tasks">
              <SectionTitle id="today-tasks">Tasks</SectionTitle>
              {tasksFailed && <Alert variant="error">Couldn't load tasks. They will try again.</Alert>}
              {tasks.isSuccess && dueQ.isSuccess && remindQ.isSuccess && !todayTasks.length && <EmptyState>Nothing due {isToday ? "today" : "this day"}.</EmptyState>}
              {todayTasks.length > 0 && <div className="flex flex-col gap-2">{todayTasks.map((t) => <TaskRow key={t.id} task={t} />)}</div>}
            </section>
          )}
          {isToday && !deckOn && readyCards.length > 0 && (
            <section aria-labelledby="ready">
              <SectionTitle id="ready">Ready</SectionTitle>
              <div className="flex flex-col gap-2">
                {readyCards.map((c) => (
                  <Link key={c.id} to="/inbox" search={{ view: "ready", card: c.id }} className={listCardClass()}>
                    <CardRowContent card={c} compact />
                  </Link>
                ))}
              </div>
            </section>
          )}
          {/* Only a problem is worth a line: the server down, live updates gone a while, or the agent unreachable. */}
          <div className="flex items-center gap-2 text-[13px] text-ink-muted empty:hidden" aria-live="polite">
            {problem && <><StatusDot state="bad" />{problem === "Your agent isn't reachable" && isAdmin ? <Link to="/settings" className="text-current underline underline-offset-2">{problem}</Link> : problem}</>}
          </div>
        </div>
      </div>
    </>
  );
}

/**
 * The day in one line, with tinted counts (meetings left, decisions waiting, overdue tasks), so the page
 * answers "what's on" before any scanning. Only counts that are known and non-zero are named.
 */
function DaySummary({ meetings, decisions, overdue, due, reminders, fresh }: { meetings: number | null; decisions: number; overdue: number; due: number; reminders: number; fresh: number }) {
  const chip = (n: number, one: string, many: string, tone: string) => (
    <span className={"inline-flex items-center rounded-full py-px text-[13px] font-semibold tabular-nums " + tone}>{n} {n === 1 ? one : many}</span>
  );
  // The neutral count is plain bold text: a fill the same as the box only showed as a stray gap before its comma.
  const parts = [
    meetings ? chip(meetings, "meeting left", "meetings left", "text-ink") : null,
    decisions ? chip(decisions, "decision waiting", "decisions waiting", "px-2 bg-brand-wash text-brand-strong") : null,
    overdue ? chip(overdue, "overdue task", "overdue tasks", "px-2 bg-warn-wash text-warn") : null,
    due ? chip(due, "task due today", "tasks due today", "text-ink") : null,
    reminders ? chip(reminders, "reminder", "reminders", "text-ink") : null,
    // Results that came since this device last looked at Ready (ADR-060).
    fresh ? <Link to="/inbox" search={{ view: "ready", card: undefined }} className="rounded-full no-underline hover:underline">{chip(fresh, "new from your agent", "new from your agent", "px-2 bg-ok-wash text-ok-ink")}</Link> : null,
  ].filter(Boolean);
  return (
    <p className="m-0 rounded-[14px] bg-panel-sunk/60 px-3 py-2.5 text-[14px] leading-7 text-ink-muted" aria-live="polite">
      {parts.length === 0 ? "Nothing waiting on you today." : <>Today: {parts.map((p, i) => <span key={i}>{i > 0 && (i === parts.length - 1 ? " and " : ", ")}{p}</span>)}</>}
    </p>
  );
}

/** Dashboards pinned to Today (ADR-042), live: their queries run each time Today opens. */
function PinnedViews() {
  const pinned = useViews(true);
  const views = pinned.data?.views ?? [];
  if (pinned.error) return <Alert variant="error">Couldn't load your pinned dashboards. They'll try again.</Alert>;
  if (!views.length) return null;
  return (
    <section aria-labelledby="pinned-views" className="flex flex-col gap-3">
      <SectionTitle id="pinned-views">Dashboards</SectionTitle>
      {views.map((v) => (
        <article key={v.id} className={listCardClass({ className: "flex flex-col gap-2" })} aria-label={v.title}>
          <Link to="/views" search={{ view: v.id }} className="text-sm font-[650] text-ink no-underline hover:underline">{v.title}</Link>
          <ViewBody view={v} />
        </article>
      ))}
    </section>
  );
}

/**
 * The week around the selected day (FR-TD-5): Monday to Sunday, a dot on days with meetings or tasks due,
 * arrows for the week before and after, "Today", and a date field to jump anywhere. One calendar read and
 * one task read for the week (subtasks included, Codex audit 2026-11-29).
 */
function WeekStrip({ day, today, tz, onPick, hasCalendar }: { day: string; today: string; tz: string; onPick: (d: string) => void; hasCalendar: boolean }) {
  const { ws } = useSession();
  const { on } = useModules();
  const weekday = (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
  const monday = addDays(day, -weekday);
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const from = atLocal(tz, daysBetween(today, monday), 0);
  const to = atLocal(tz, daysBetween(today, monday) + 7, 0);
  const week = useQuery({
    queryKey: ["calendar", ws.id, "week", from, to],
    enabled: hasCalendar,
    queryFn: () => api.op(ws.id, "calendar_list_events", { from, to }),
  });
  const weekTasks = useQuery({
    queryKey: ["tasks", ws.id, "week", from, to],
    enabled: on("tasks"),
    queryFn: () => api.op(ws.id, "tasks_list", { status: "open", due_after: from, due_before: to, limit: 100 }),
  });
  const busy = new Set<string>();
  const dateOf = (iso: string) => localDate(tz, new Date(iso).getTime());
  // Every shown day an event overlaps: all-day events by their own calendar dates (end exclusive), timed ones in the workspace zone.
  for (const e of week.data?.events ?? []) {
    const first = e.allDay ? (e.startDate ?? dateOf(e.start)) : dateOf(e.start);
    const last = e.allDay ? (e.endDate && e.endDate > first ? addDays(e.endDate, -1) : first) : dateOf(new Date(Math.max(Date.parse(e.start), Date.parse(e.end) - 1)).toISOString());
    for (const d of days) if (d >= first && d <= last) busy.add(d);
  }
  for (const t of weekTasks.data?.tasks ?? []) if (t.dueAt && Date.parse(t.dueAt) < Date.parse(to)) busy.add(dateOf(t.dueAt));
  const jump = useRef<HTMLInputElement>(null);
  const fmt = (d: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(undefined, { ...o, timeZone: "UTC" }).format(new Date(`${d}T12:00:00Z`));
  return (
    <nav aria-label="Choose a day" className="flex flex-col gap-2">
      <div className="flex items-center gap-1.5">
        <button type="button" aria-label="Previous week" onClick={() => onPick(addDays(day, -7))} className="week-nav dl-hit"><ChevronLeft size={16} aria-hidden /></button>
        <div className="week-strip" role="list">
          {days.map((d) => {
            const sel = d === day; const now = d === today;
            return (
              <div key={d} role="listitem" className="contents"><button type="button" aria-current={sel ? "date" : undefined} aria-label={fmt(d, { weekday: "long", month: "long", day: "numeric" }) + (busy.has(d) ? ", something on" : "")}
                onClick={() => onPick(d)} className={"week-day" + (sel ? " is-selected" : "") + (now ? " is-today" : "")}>
                <span className="week-day-num">{fmt(d, { day: "numeric" })}</span>
                <span className="week-day-name">{fmt(d, { weekday: "short" })}</span>
                <span className={"week-day-dot" + (busy.has(d) ? " on" : "")} aria-hidden />
              </button></div>
            );
          })}
        </div>
        <button type="button" aria-label="Next week" onClick={() => onPick(addDays(day, 7))} className="week-nav dl-hit"><ChevronRight size={16} aria-hidden /></button>
        {/* The icon is the button for the keyboard; a tap lands on the native field laid over it, so every phone opens its own picker. */}
        <span className="week-jump">
          <button type="button" aria-label="Go to date" className="week-nav dl-hit" onClick={() => { try { jump.current?.showPicker(); } catch { /* the field is tapped directly where pickers can't be opened by script */ } }}><CalendarDays size={16} aria-hidden /></button>
          <input ref={jump} type="date" value={day} tabIndex={-1} aria-hidden onChange={(e) => { if (/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) onPick(e.target.value); }} />
        </span>
      </div>
      {day !== today && <button type="button" onClick={() => onPick(today)} className="week-today">Back to today</button>}
    </nav>
  );
}
