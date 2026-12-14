import { createHash } from "node:crypto";
import { Temporal } from "temporal-polyfill";
import type { CalendarEvent } from "@dayline/contracts";
import type { Db } from "../../db/pool.js";

/** Structural subset of CalendarService so workspace never imports the calendar module. */
export type CalendarList = {
  list(ws: string, from: string, to: string): Promise<{ events: CalendarEvent[]; unavailable: unknown[] }>;
};

interface ModuleRow {
  module_id: string;
  enabled: boolean;
  config: { wake?: boolean } | null;
}

interface WorkspaceRow {
  timezone: string | null;
  working_hours: { days?: number[]; start?: string; end?: string } | null;
}

interface WatchSpec {
  key: string;
  title: string;
  source: string;
  taskId?: string | null;
  subject: string;
  condition: string;
  deadline: string;
  nextCheckAt: Date;
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const STALLED_DEAL_MS = 14 * DAY_MS;

const watchId = (key: string) =>
  `wat_${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;

const dateStr = (v: string | Date): string =>
  v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);

const toMs = (v: string | Date): number =>
  v instanceof Date ? v.getTime() : Date.parse(v);

const isoStr = (v: string | Date): string =>
  v instanceof Date ? v.toISOString() : new Date(v).toISOString();

/** Deterministic UTC timestamp for a date-only deadline in the workspace timezone and working-hours start. */
function localDeadlineMs(date: string, timeZone: string, workStart: string): number {
  const [h = "09", m = "00"] = workStart.split(":");
  const tz = timeZone || "UTC";
  try {
    const plain = Temporal.PlainDate.from(date.slice(0, 10));
    const time = Temporal.PlainTime.from({ hour: Number(h), minute: Number(m) || 0 });
    return plain.toZonedDateTime({ timeZone: tz, plainTime: time }).epochMilliseconds;
  } catch {
    return Date.parse(`${date.slice(0, 10)}T${h.padStart(2, "0")}:${m.padStart(2, "0")}:00Z`);
  }
}

async function ensureWatch(db: Db, ws: string, spec: WatchSpec): Promise<void> {
  const config = {
    subject: spec.subject,
    condition: spec.condition,
    deadline: spec.deadline,
    mode: "deadline" as const,
  };
  await db.query(
    `insert into watches(workspace_id, id, task_id, watch_key, title, source, config, next_check_at)
     values($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
     on conflict (workspace_id, watch_key) do nothing`,
    [ws, watchId(spec.key), spec.taskId ?? null, spec.key, spec.title, spec.source, JSON.stringify(config), spec.nextCheckAt],
  );
}

/** Stop active watches matching a key prefix (optionally keeping one current key). Never touches paused/stopped watches. */
async function stopStale(db: Db, ws: string, source: string, keyPrefix: string, keepKey?: string): Promise<void> {
  await db.query(
    `with stopped as (
       update watches
       set state='stopped', revision=revision+1, lease_id=null, lease_until=null, next_check_at=null, updated_at=now()
       where workspace_id=$1 and source=$2 and state='active' and starts_with(watch_key,$3) and ($4::text is null or watch_key <> $4)
       returning id
     )
     update watch_work set status='superseded', updated_at=now()
     where workspace_id=$1 and watch_id in (select id from stopped) and status in ('pending','running','attention')`,
    [ws, source, keyPrefix, keepKey ?? null],
  );
}

/**
 * Local, low-cost proactive discovery across Calendar, CRM, Projects, Finance and Tasks.
 * Runs on enabled startup and every 15 minutes before WatchChecks.sweep.
 * Inserts time-driven watches with stable occurrence keys and stops obsolete active watches;
 * never inserts watch_work directly and never resets unchanged, paused or stopped watches.
 */
export async function discover(db: Db, ws: string, now: number, calendar?: CalendarList): Promise<void> {
  const [modRes, wsRes, migRes] = await Promise.all([
    db.query<ModuleRow>("select module_id, enabled, config from workspace_modules where workspace_id=$1", [ws]),
    db.query<WorkspaceRow>("select timezone, working_hours from workspaces where id=$1", [ws]),
    db.query<{ applied_at: Date }>("select applied_at from schema_migrations where name='0021_watches.sql'"),
  ]);

  const mods = new Map(modRes.rows.map((r) => [r.module_id, r]));
  const isEnabled = (id: string) => mods.get(id)?.enabled !== false;
  const isAutoStart = (id: string) => isEnabled(id) && !!mods.get(id)?.config?.wake;

  const tz = wsRes.rows[0]?.timezone ?? "UTC";
  const workStart = wsRes.rows[0]?.working_hours?.start ?? "09:00";
  const since = migRes.rows[0]?.applied_at ?? new Date(0);

  if (calendar && isEnabled("calendar")) {
    await discoverCalendar(db, ws, now, calendar, isEnabled("crm"));
  }
  if (isAutoStart("crm")) {
    await discoverCrm(db, ws, now, tz, workStart, since);
  }
  if (isAutoStart("projects")) {
    await discoverProjects(db, ws, now, tz, workStart, since, isEnabled("tasks"));
  }
  if (isAutoStart("finance")) {
    await discoverFinance(db, ws, now, tz, workStart, since);
  }
  if (isEnabled("tasks")) {
    await discoverTasks(db, ws, now, since);
  }
}

async function discoverCalendar(
  db: Db,
  ws: string,
  now: number,
  calendar: CalendarList,
  crmEnabled: boolean,
): Promise<void> {
  const from = new Date(now - 15 * 60_000).toISOString();
  const to = new Date(now + DAY_MS).toISOString();
  let listed: { events: CalendarEvent[]; unavailable: unknown[] };
  try {
    listed = await calendar.list(ws, from, to);
  } catch {
    return;
  }

  const activeRefs = new Set<string>();
  for (const ev of listed.events) {
    if (ev.free) continue;
    if (ev.attendees?.some((a) => a.self && a.response === "declined")) continue;
    const startMs = Date.parse(ev.start);
    if (!Number.isFinite(startMs) || startMs < now - 15 * 60_000) continue;
    activeRefs.add(ev.ref);

    // Only prepare a brief when the meeting has linked records or matches a CRM contact with open work.
    const linked = await db.query<{ n: number }>(
      `select count(*)::int as n from entity_links where workspace_id=$1 and (from_ref=$2 or to_ref=$2)`,
      [ws, ev.ref],
    );
    let hasContext = (linked.rows[0]?.n ?? 0) > 0;

    if (!hasContext && crmEnabled && ev.attendees?.length) {
      const emails = ev.attendees.filter((a) => !a.self && a.email).map((a) => a.email.toLowerCase());
      if (emails.length) {
        const crmHit = await db.query<{ n: number }>(
          `select count(*)::int as n from crm_people p
           where p.workspace_id=$1 and p.deleted_at is null and lower(p.email)=any($2::text[])
             and (exists (select 1 from crm_deals d where d.workspace_id=p.workspace_id and d.person_id=p.id and d.deleted_at is null and d.stage not in ('won','lost'))
               or exists (select 1 from entity_links l where l.workspace_id=p.workspace_id and (l.from_ref='crm:person:'||p.id or l.to_ref='crm:person:'||p.id)))`,
          [ws, emails],
        );
        hasContext = (crmHit.rows[0]?.n ?? 0) > 0;
      }
    }

    if (!hasContext) continue;

    const key = `cal:brief:${ev.id}:${ev.start}`;
    // Stop any previous active watch for this meeting if it was rescheduled to a new start time.
    await stopStale(db, ws, "calendar", `cal:brief:${ev.id}:`, key);
    const checkMs = Math.min(startMs, Math.max(now, startMs - HOUR_MS));
    await ensureWatch(db, ws, {
      key,
      title: `Meeting brief: ${ev.title}`,
      source: "calendar",
      subject: ev.ref,
      condition: "Prepare or refresh a linked meeting brief with open tasks, prior decisions and context",
      deadline: ev.start,
      nextCheckAt: new Date(checkMs),
    });
  }

  // Stop active watches for meetings in this window that were cancelled or declined (only when calendar is available).
  if (listed.unavailable.length === 0) {
    const existing = await db.query<{ id: string; watch_key: string; subject: string }>(
      `select id, watch_key, config->>'subject' as subject from watches
       where workspace_id=$1 and source='calendar' and state='active' and watch_key like 'cal:brief:%'
         and (config->>'deadline')::timestamptz between $2::timestamptz and $3::timestamptz`,
      [ws, from, to],
    );
    for (const row of existing.rows) {
      if (!activeRefs.has(row.subject)) {
        await db.query(
          `with stopped as (
             update watches set state='stopped', revision=revision+1, lease_id=null, lease_until=null, next_check_at=null, updated_at=now()
             where workspace_id=$1 and id=$2 and state='active'
             returning id
           )
           update watch_work set status='superseded', updated_at=now()
           where workspace_id=$1 and watch_id in (select id from stopped) and status in ('pending','running','attention')`,
          [ws, row.id],
        );
      }
    }
  }
}

async function discoverCrm(
  db: Db,
  ws: string,
  now: number,
  tz: string,
  workStart: string,
  since: Date,
): Promise<void> {
  // 1. Open deals with due/past expected_close or stalled with no recent activity.
  const deals = await db.query<{
    id: string;
    title: string;
    stage: string;
    expected_close: string | Date | null;
    updated_at: Date;
    last_activity: Date | null;
  }>(
    `select d.id, d.title, d.stage, d.expected_close, d.updated_at,
            (select max(a.occurred_at) from crm_activities a where a.workspace_id=d.workspace_id and a.deal_id=d.id) as last_activity
     from crm_deals d
     where d.workspace_id=$1 and d.deleted_at is null and d.stage not in ('won','lost')
       and d.updated_at >= $2`,
    [ws, since],
  );

  for (const d of deals.rows) {
    if (d.expected_close) {
      const closeDay = dateStr(d.expected_close);
      const deadlineMs = localDeadlineMs(closeDay, tz, workStart);
      if (deadlineMs <= now + DAY_MS) {
        const key = `crm:deal:close:${d.id}:${closeDay}`;
        await stopStale(db, ws, "crm", `crm:deal:close:${d.id}:`, key);
        await ensureWatch(db, ws, {
          key,
          title: `Deal closing: ${d.title}`,
          source: "crm",
          subject: `crm:deal:${d.id}`,
          condition: "Review deal timeline and prepare the next step before expected close",
          deadline: new Date(deadlineMs).toISOString(),
          nextCheckAt: new Date(Math.max(now, deadlineMs - DAY_MS)),
        });
      } else {
        await stopStale(db, ws, "crm", `crm:deal:close:${d.id}:`);
      }
    } else {
      await stopStale(db, ws, "crm", `crm:deal:close:${d.id}:`);
    }

    const lastTouchMs = Math.max(toMs(d.updated_at), d.last_activity ? toMs(d.last_activity) : 0);
    if (now - lastTouchMs >= STALLED_DEAL_MS) {
      const stamp = new Date(lastTouchMs).toISOString().slice(0, 10);
      const key = `crm:deal:stalled:${d.id}:${d.stage}:${stamp}`;
      await stopStale(db, ws, "crm", `crm:deal:stalled:${d.id}:`, key);
      await ensureWatch(db, ws, {
        key,
        title: `Stalled deal: ${d.title}`,
        source: "crm",
        subject: `crm:deal:${d.id}`,
        condition: "Deal has had no activity for 14 days; review timeline and propose next step",
        deadline: new Date(lastTouchMs + STALLED_DEAL_MS).toISOString(),
        nextCheckAt: new Date(now),
      });
    } else {
      await stopStale(db, ws, "crm", `crm:deal:stalled:${d.id}:`);
    }
  }

  // Stop active deal watches for deals that closed or were deleted.
  await db.query(
    `with stopped as (
       update watches w set state='stopped', revision=revision+1, lease_id=null, lease_until=null, next_check_at=null, updated_at=now()
       where w.workspace_id=$1 and w.source='crm' and w.state='active' and w.watch_key like 'crm:deal:%'
         and not exists (
           select 1 from crm_deals d where d.workspace_id=w.workspace_id
             and 'crm:deal:'||d.id = w.config->>'subject' and d.deleted_at is null and d.stage not in ('won','lost')
         )
       returning w.id
     )
     update watch_work set status='superseded', updated_at=now()
     where workspace_id=$1 and watch_id in (select id from stopped) and status in ('pending','running','attention')`,
    [ws],
  );

  // 2. Keep-in-touch follow-ups for CRM people.
  const people = await db.query<{
    id: string;
    name: string;
    keep_in_touch_days: number;
    updated_at: Date;
    last_activity: Date | null;
  }>(
    `select p.id, p.name, p.keep_in_touch_days, p.updated_at,
            (select max(a.occurred_at) from crm_activities a where a.workspace_id=p.workspace_id and a.person_id=p.id) as last_activity
     from crm_people p
     where p.workspace_id=$1 and p.deleted_at is null and p.keep_in_touch_days is not null
       and p.updated_at >= $2`,
    [ws, since],
  );

  for (const p of people.rows) {
    const lastMs = Math.max(toMs(p.updated_at), p.last_activity ? toMs(p.last_activity) : 0);
    const dueMs = lastMs + p.keep_in_touch_days * DAY_MS;
    if (dueMs <= now) {
      const stamp = new Date(lastMs).toISOString().slice(0, 10);
      const key = `crm:touch:${p.id}:${stamp}`;
      await stopStale(db, ws, "crm", `crm:touch:${p.id}:`, key);
      await ensureWatch(db, ws, {
        key,
        title: `Keep in touch: ${p.name}`,
        source: "crm",
        subject: `crm:person:${p.id}`,
        condition: `Keep-in-touch interval (${p.keep_in_touch_days}d) reached; prepare a check-in if useful`,
        deadline: new Date(dueMs).toISOString(),
        nextCheckAt: new Date(dueMs),
      });
    } else {
      await stopStale(db, ws, "crm", `crm:touch:${p.id}:`);
    }
  }

  // Stop active keep-in-touch watches if the person was deleted or keep_in_touch_days cleared.
  await db.query(
    `with stopped as (
       update watches w set state='stopped', revision=revision+1, lease_id=null, lease_until=null, next_check_at=null, updated_at=now()
       where w.workspace_id=$1 and w.source='crm' and w.state='active' and w.watch_key like 'crm:touch:%'
         and not exists (
           select 1 from crm_people p where p.workspace_id=w.workspace_id
             and 'crm:person:'||p.id = w.config->>'subject' and p.deleted_at is null and p.keep_in_touch_days is not null
         )
       returning w.id
     )
     update watch_work set status='superseded', updated_at=now()
     where workspace_id=$1 and watch_id in (select id from stopped) and status in ('pending','running','attention')`,
    [ws],
  );
}

async function discoverProjects(
  db: Db,
  ws: string,
  now: number,
  tz: string,
  workStart: string,
  since: Date,
  tasksEnabled: boolean,
): Promise<void> {
  // 1. Upcoming or overdue milestones on active/planned projects.
  const milestones = await db.query<{
    id: string;
    project_id: string;
    project_name: string;
    title: string;
    due_date: string | Date;
  }>(
    `select m.id, m.project_id, p.name as project_name, m.title, m.due_date
     from project_milestones m
     join projects p on p.workspace_id=m.workspace_id and p.id=m.project_id
     where m.workspace_id=$1 and m.done_at is null and m.due_date is not null
       and p.deleted_at is null and p.status in ('planned','active')
       and (m.updated_at >= $2 or p.updated_at >= $2)`,
    [ws, since],
  );

  for (const m of milestones.rows) {
    const dueDay = dateStr(m.due_date);
    const deadlineMs = localDeadlineMs(dueDay, tz, workStart);
    if (deadlineMs <= now + DAY_MS) {
      const key = `proj:milestone:${m.id}:${dueDay}`;
      await stopStale(db, ws, "projects", `proj:milestone:${m.id}:`, key);
      await ensureWatch(db, ws, {
        key,
        title: `Milestone due: ${m.project_name} — ${m.title}`,
        source: "projects",
        subject: `projects:project:${m.project_id}`,
        condition: "Review milestone progress, open phase tasks and delivery impact",
        deadline: new Date(deadlineMs).toISOString(),
        nextCheckAt: new Date(Math.max(now, deadlineMs - DAY_MS)),
      });
    } else {
      await stopStale(db, ws, "projects", `proj:milestone:${m.id}:`);
    }
  }

  // Stop active milestone watches when the milestone is done or the project is no longer active/planned.
  await db.query(
    `with stopped as (
       update watches w set state='stopped', revision=revision+1, lease_id=null, lease_until=null, next_check_at=null, updated_at=now()
       where w.workspace_id=$1 and w.source='projects' and w.state='active' and w.watch_key like 'proj:milestone:%'
         and not exists (
           select 1 from project_milestones m
           join projects p on p.workspace_id=m.workspace_id and p.id=m.project_id
           where m.workspace_id=w.workspace_id and w.watch_key like 'proj:milestone:'||m.id||':%'
             and m.done_at is null and m.due_date is not null and p.deleted_at is null and p.status in ('planned','active')
         )
       returning w.id
     )
     update watch_work set status='superseded', updated_at=now()
     where workspace_id=$1 and watch_id in (select id from stopped) and status in ('pending','running','attention')`,
    [ws],
  );

  if (!tasksEnabled) return;

  // 2. Delivery impact: open task in a phase whose due_at slips past the milestone due_date.
  const slips = await db.query<{
    project_id: string;
    project_name: string;
    milestone_id: string;
    milestone_title: string;
    milestone_due: string | Date;
    task_id: string;
    task_due: Date;
  }>(
    `select p.id as project_id, p.name as project_name, m.id as milestone_id, m.title as milestone_title,
            m.due_date as milestone_due, t.id as task_id, t.due_at as task_due
     from project_task_phases pt
     join project_milestones m on m.workspace_id=pt.workspace_id and m.id=pt.milestone_id
     join projects p on p.workspace_id=pt.workspace_id and p.id=pt.project_id
     join tasks t on t.workspace_id=pt.workspace_id and t.id=pt.task_id
     where pt.workspace_id=$1 and m.done_at is null and m.due_date is not null
       and p.deleted_at is null and p.status in ('planned','active')
       and t.status='open' and t.deleted_at is null and t.due_at is not null
       and (t.updated_at >= $2 or m.updated_at >= $2)`,
    [ws, since],
  );

  for (const s of slips.rows) {
    const mDueMs = localDeadlineMs(dateStr(s.milestone_due), tz, workStart);
    if (toMs(s.task_due) > mDueMs) {
      const key = `proj:slip:${s.milestone_id}:${s.task_id}:${dateStr(s.milestone_due)}:${isoStr(s.task_due)}`;
      await stopStale(db, ws, "projects", `proj:slip:${s.milestone_id}:${s.task_id}:`, key);
      await ensureWatch(db, ws, {
        key,
        title: `Delivery risk: ${s.project_name} — ${s.milestone_title}`,
        source: "projects",
        subject: `projects:project:${s.project_id}`,
        condition: "A linked phase task is due after its milestone; prepare a revised plan and note affected commitments",
        deadline: new Date(mDueMs).toISOString(),
        nextCheckAt: new Date(now),
      });
    } else {
      await stopStale(db, ws, "projects", `proj:slip:${s.milestone_id}:${s.task_id}:`);
    }
  }

  // Stop active delivery-slip watches when the task or milestone finishes, is removed, or stops slipping.
  await db.query(
    `with stopped as (
       update watches w set state='stopped', revision=revision+1, lease_id=null, lease_until=null, next_check_at=null, updated_at=now()
       where w.workspace_id=$1 and w.source='projects' and w.state='active' and w.watch_key like 'proj:slip:%'
         and not exists (
           select 1 from project_task_phases pt
           join project_milestones m on m.workspace_id=pt.workspace_id and m.id=pt.milestone_id
           join projects p on p.workspace_id=pt.workspace_id and p.id=pt.project_id
           join tasks t on t.workspace_id=pt.workspace_id and t.id=pt.task_id
           where pt.workspace_id=w.workspace_id and w.watch_key like 'proj:slip:'||m.id||':'||t.id||':%'
             and m.done_at is null and m.due_date is not null
             and p.deleted_at is null and p.status in ('planned','active')
             and t.status='open' and t.deleted_at is null and t.due_at is not null
         )
       returning w.id
     )
     update watch_work set status='superseded', updated_at=now()
     where workspace_id=$1 and watch_id in (select id from stopped) and status in ('pending','running','attention')`,
    [ws],
  );
}

async function discoverFinance(
  db: Db,
  ws: string,
  now: number,
  tz: string,
  workStart: string,
  since: Date,
): Promise<void> {
  const invoices = await db.query<{
    id: string;
    number: string;
    bill_to: string | null;
    due_date: string | Date;
  }>(
    `select id, number, bill_to, due_date from finance_invoices
     where workspace_id=$1 and status='sent' and due_date is not null and updated_at >= $2`,
    [ws, since],
  );

  for (const inv of invoices.rows) {
    const dueDay = dateStr(inv.due_date);
    const deadlineMs = localDeadlineMs(Temporal.PlainDate.from(dueDay).add({days:1}).toString(), tz, "00:00");
    if (deadlineMs <= now) {
      const key = `fin:overdue:${inv.id}:${dueDay}`;
      await stopStale(db, ws, "finance", `fin:overdue:${inv.id}:`, key);
      await ensureWatch(db, ws, {
        key,
        title: `Overdue invoice ${inv.number}${inv.bill_to ? ` (${inv.bill_to})` : ""}`,
        source: "finance",
        subject: `finance:invoice:${inv.id}`,
        condition: "Invoice is overdue; review payment history and linked client/project before preparing a follow-up",
        deadline: new Date(deadlineMs).toISOString(),
        nextCheckAt: new Date(deadlineMs),
      });
    } else {
      await stopStale(db, ws, "finance", `fin:overdue:${inv.id}:`);
    }
  }

  // Stop active overdue watches once the invoice is paid, voided, or no longer sent.
  await db.query(
    `with stopped as (
       update watches w set state='stopped', revision=revision+1, lease_id=null, lease_until=null, next_check_at=null, updated_at=now()
       where w.workspace_id=$1 and w.source='finance' and w.state='active' and w.watch_key like 'fin:overdue:%'
         and not exists (
           select 1 from finance_invoices i where i.workspace_id=w.workspace_id
             and 'finance:invoice:'||i.id = w.config->>'subject' and i.status='sent' and i.due_date is not null
         )
       returning w.id
     )
     update watch_work set status='superseded', updated_at=now()
     where workspace_id=$1 and watch_id in (select id from stopped) and status in ('pending','running','attention')`,
    [ws],
  );
}

async function discoverTasks(db: Db, ws: string, now: number, since: Date): Promise<void> {
  // 1. Human time-based next steps: open human-created tasks with due_at approaching/overdue and no reminder_at or explicit watch.
  const dueTasks = await db.query<{ id: string; title: string; due_at: Date }>(
    `select t.id, t.title, t.due_at from tasks t
     where t.workspace_id=$1 and t.status='open' and t.deleted_at is null
       and t.due_at is not null and t.reminder_at is null
       and t.created_by like 'human:%' and t.assignee='person' and t.updated_at >= $2
       and t.due_at <= $3
       and not exists(
         select 1 from watches x where x.workspace_id=t.workspace_id and x.task_id=t.id and x.state='active'
           and (x.source in ('mcp','composio') or (x.source='local' and (x.config->>'delivery' is distinct from 'webhook' or x.config ? 'deadline')))
       )`,
    [ws, since, new Date(now + DAY_MS)],
  );

  for (const t of dueTasks.rows) {
    const dueIso = isoStr(t.due_at);
    const key = `task:due:${t.id}:${dueIso}`;
    await stopStale(db, ws, "workspace", `task:due:${t.id}:`, key);
    await ensureWatch(db, ws, {
      key,
      title: `Due soon: ${t.title}`,
      source: "workspace",
      taskId: t.id,
      subject: `tasks:task:${t.id}`,
      condition: "Prepare the next concrete step for this approaching or overdue task",
      deadline: dueIso,
      nextCheckAt: new Date(Math.max(now, toMs(t.due_at) - DAY_MS)),
    });
  }

  // Stop active due-soon task watches if the task got a reminder, was reassigned, moved out of window, or gained an explicit watch.
  await db.query(
    `with stopped as (
       update watches w set state='stopped', revision=revision+1, lease_id=null, lease_until=null, next_check_at=null, updated_at=now()
       where w.workspace_id=$1 and w.source='workspace' and w.state='active' and w.watch_key like 'task:due:%'
         and (
           not exists (
             select 1 from tasks t where t.workspace_id=w.workspace_id and t.id=w.task_id
               and t.status='open' and t.deleted_at is null and t.assignee='person'
               and t.reminder_at is null and t.due_at is not null and t.due_at <= $2
               and t.due_at = (w.config->>'deadline')::timestamptz
           )
           or exists (
             select 1 from watches x where x.workspace_id=w.workspace_id and x.task_id=w.task_id and x.id<>w.id and x.state='active'
               and (x.source in ('mcp','composio') or (x.source='local' and (x.config->>'delivery' is distinct from 'webhook' or x.config ? 'deadline')))
           )
         )
       returning w.id
     )
     update watch_work set status='superseded', updated_at=now()
     where workspace_id=$1 and watch_id in (select id from stopped) and status in ('pending','running','attention')`,
    [ws, new Date(now + DAY_MS)],
  );

  // 2. Task dependencies putting a deadline at risk (blocker overdue or due after blocked task).
  const deps = await db.query<{
    blocked_id: string;
    blocked_title: string;
    blocked_due: Date | null;
    blocker_id: string;
    blocker_title: string;
    blocker_due: Date | null;
  }>(
    `select t.id as blocked_id, t.title as blocked_title, t.due_at as blocked_due,
            b.id as blocker_id, b.title as blocker_title, b.due_at as blocker_due
     from task_dependencies d
     join tasks t on t.workspace_id=d.workspace_id and t.id=d.blocked_id
     join tasks b on b.workspace_id=d.workspace_id and b.id=d.blocker_id
     where d.workspace_id=$1 and t.status='open' and t.deleted_at is null
       and b.status='open' and b.deleted_at is null
       and (t.updated_at >= $2 or b.updated_at >= $2)
       and ((b.due_at is not null and t.due_at is not null and b.due_at > t.due_at)
         or (b.due_at is not null and b.due_at <= $3))`,
    [ws, since, new Date(now)],
  );

  for (const dep of deps.rows) {
    const bDue = dep.blocker_due ? isoStr(dep.blocker_due) : "none";
    const tDue = dep.blocked_due ? isoStr(dep.blocked_due) : "none";
    const key = `task:dep:${dep.blocked_id}:${dep.blocker_id}:${bDue}:${tDue}`;
    await stopStale(db, ws, "workspace", `task:dep:${dep.blocked_id}:${dep.blocker_id}:`, key);
    const deadline = dep.blocked_due ? isoStr(dep.blocked_due) : new Date(now).toISOString();
    await ensureWatch(db, ws, {
      key,
      title: `Blocked task: ${dep.blocked_title}`,
      source: "workspace",
      taskId: dep.blocked_id,
      subject: `tasks:task:${dep.blocked_id}`,
      condition: `Blocker "${dep.blocker_title}" puts this task at risk; review impact and prepare next step`,
      deadline,
      nextCheckAt: new Date(now),
    });
  }

  // Stop active dependency watches once the blocker is completed, deleted, unlinked, or no longer at risk.
  await db.query(
    `with stopped as (
       update watches w set state='stopped', revision=revision+1, lease_id=null, lease_until=null, next_check_at=null, updated_at=now()
       where w.workspace_id=$1 and w.source='workspace' and w.state='active' and w.watch_key like 'task:dep:%'
         and not exists (
           select 1 from task_dependencies d
           join tasks t on t.workspace_id=d.workspace_id and t.id=d.blocked_id
           join tasks b on b.workspace_id=d.workspace_id and b.id=d.blocker_id
           where d.workspace_id=w.workspace_id and w.watch_key like 'task:dep:'||d.blocked_id||':'||d.blocker_id||':%'
             and t.status='open' and t.deleted_at is null
             and b.status='open' and b.deleted_at is null
             and b.due_at is not null and ((t.due_at is not null and b.due_at > t.due_at) or b.due_at <= $2)
         )
       returning w.id
     )
     update watch_work set status='superseded', updated_at=now()
     where workspace_id=$1 and watch_id in (select id from stopped) and status in ('pending','running','attention')`,
    [ws, new Date(now)],
  );
}
