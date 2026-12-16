import { TaskCreateInput, TaskDeleteInput, TaskListInput, TaskRestoreInput, TaskStartAgentInput, TaskUpdateInput, tasksManifest, type Task, type TaskAgentState } from "@dayline/contracts";
import { Temporal } from "temporal-polyfill";
import { RRuleTemporal } from "rrule-temporal";
import type { Db, Tx } from "../../db/pool.js";
import { AppError } from "../../core/errors.js";
import { inTrash, liveRecord, sameVersion } from "../../core/records.js";
import { newId } from "../../core/ids.js";
import type { Links } from "../../core/links.js";
import { defineOp, type OpChange, type OpScope, type ServerModule } from "../../core/operations.js";

interface Row {
  id: string; title: string; notes: string | null; due_at: string | null; due_all_day: boolean; status: "open" | "done" | "cancelled";
  assignee: "person" | "agent"; priority: 1 | 2 | 3 | null; tags: string[]; parent_id: string | null;
  owner: string | null; external_ref: string | null; reminder_at: string | null; deleted_at: string | null;
  planned_at: string | null; estimate_minutes: number | null; actual_minutes: number | null; recurrence_rule: string | null; waiting_on: string | null;
  version: number; created_by: string; created_at: string; updated_at: string; completed_at: string | null;
}

const toTask = (r: Row): Task => ({
  id: r.id, ref: `tasks:task:${r.id}`, title: r.title, notes: r.notes, dueAt: r.due_at, dueAllDay: r.due_all_day, status: r.status,
  assignee: r.assignee, priority: r.priority, tags: r.tags ?? [], parentId: r.parent_id, owner: r.owner,
  externalRef: r.external_ref, reminderAt: r.reminder_at, deletedAt: r.deleted_at,
  plannedAt: r.planned_at, estimateMinutes: r.estimate_minutes, actualMinutes: r.actual_minutes, recurrence: r.recurrence_rule, waitingOn: r.waiting_on,
  blockedBy: [], blocked: false,
  version: r.version, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at, completedAt: r.completed_at,
});

const dedupeTags = (tags?: string[]) => (tags ? [...new Set(tags)] : []);
const isPlainDate = (s: string | null | undefined): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);
/** A block with no estimate draws, and counts as busy, for 30 minutes. */
const BLOCK_MIN = 30;
const workspaceTz = async (q: Db | Tx, ws: string) => (await q.query<{ timezone: string }>("select timezone from workspaces where id=$1", [ws])).rows[0]?.timezone ?? "UTC";

/** A repeat rule as stored: no "RRULE:" prefix, upper case, and one rrule-temporal can read (spec 2026-12-01 §3.0, D20). */
function normaliseRule(raw: string): string {
  const rule = raw.trim().replace(/^RRULE:/i, "").toUpperCase();
  if (/(^|;)DTSTART/.test(rule)) throw new AppError("VALIDATION", "recurrence is the RRULE alone, without DTSTART");
  // Only the next task exists, so a count could never run out (Fable review, finding 5): a repeat ends with UNTIL.
  if (/(^|;)COUNT=/.test(rule)) throw new AppError("VALIDATION", "end a repeat with UNTIL (a date), not COUNT");
  try { new RRuleTemporal({ rruleString: rule, dtstart: Temporal.Now.zonedDateTimeISO("UTC"), temporal: Temporal as never }); }
  catch (e) { throw new AppError("VALIDATION", `recurrence is not a valid RRULE (${(e as Error).message})`); }
  return rule;
}

/**
 * The next occurrence of a repeating task (spec 2026-12-01 §3.0): the rule's first occurrence after the later of the
 * anchor and now, counted in the workspace's time zone (so 9:00 stays 9:00 across a clock change). The anchor is the
 * deadline; a task planned with no deadline repeats its plan (Fable review, finding 1); one with neither counts from
 * the start of today and gets an all-day due. A plan moves by the same wall-clock days and hours as the deadline
 * (finding 6). Null when the rule has ended.
 */
function nextOccurrence(rule: string, tz: string, t: { dueAt: string | null; dueAllDay: boolean; plannedAt: string | null }, now = Date.now()): { dueAt: string | null; allDay: boolean; plannedAt: string | null } | null {
  const zoned = (iso: string) => Temporal.Instant.from(new Date(iso).toISOString()).toZonedDateTimeISO(tz);
  const iso = (z: Temporal.ZonedDateTime) => new Date(z.epochMilliseconds).toISOString();
  const base = t.dueAt ?? t.plannedAt;
  const anchor = base ? zoned(base) : Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(tz).startOfDay();
  const r = new RRuleTemporal({ rruleString: rule, dtstart: anchor, tzid: tz, temporal: Temporal as never });
  const next = r.next(new Date(Math.max(anchor.epochMilliseconds, now))) as Temporal.ZonedDateTime | null;
  if (!next) return null;
  if (!t.dueAt && t.plannedAt) return { dueAt: null, allDay: false, plannedAt: iso(next) };
  const plannedAt = t.plannedAt ? iso(zoned(t.plannedAt).add(anchor.until(next, { largestUnit: "days" }))) : null;
  return { dueAt: iso(next), allDay: t.dueAllDay || !t.dueAt, plannedAt };
}

/** Fill each task's blockers: who must finish first, and whether any of them is still open. */
async function withBlockers(q: Db | Tx, ws: string, tasks: Task[]): Promise<Task[]> {
  const all = tasks.flatMap((t) => [t, ...(t.subtasks ?? [])]);
  if (!all.length) return tasks;
  const r = await q.query<{ blocked_id: string; id: string; title: string; status: string }>(
    `select d.blocked_id, t.id, t.title, t.status from task_dependencies d
       join tasks t on t.workspace_id=d.workspace_id and t.id=d.blocker_id and t.deleted_at is null
      where d.workspace_id=$1 and d.blocked_id = any($2::text[]) order by t.created_at`,
    [ws, all.map((t) => t.id)],
  );
  for (const t of all) {
    t.blockedBy = r.rows.filter((x) => x.blocked_id === t.id).map((x) => ({ id: x.id, title: x.title, done: x.status !== "open" }));
    t.blocked = t.blockedBy.some((b) => !b.done);
  }
  return tasks;
}

/**
 * Where each task that is the agent's stands (ADR-060). For a person only: the agent knows what it is doing. The last
 * assignment starts the clock; a run that covers the task after it, and the agent's own writes, say the rest.
 */
async function withAgent(q: Db | Tx, scope: { workspaceId: string; forPerson: boolean }, tasks: Task[]): Promise<Task[]> {
  const own = tasks.flatMap((t) => [t, ...(t.subtasks ?? [])]).filter((t) => t.assignee === "agent" && t.status !== "cancelled");
  if (!own.length || !scope.forPerson) return tasks;
  const r = await q.query<{ ref: string; by: string | null; done_by: string | null; seconds: string | null; run_status: string | null; run_live: boolean | null; wrote: boolean; card: string | null }>(
    `select x.ref, a.actor as by, d.actor as done_by, extract(epoch from d.at - a.at) as seconds, r.status as run_status, r.ended_at is null and r.id is not null as run_live,
            exists (select 1 from actions w where w.workspace_id=$1 and w.subject=x.ref and w.actor like 'agent:%' and w.at > coalesce(a.at, '-infinity')) as wrote,
            (select c.id from cards c where c.workspace_id=$1 and c.dedupe_key = 'task-done:' || substring(x.ref from 12) order by c.created_at desc limit 1) as card
       from unnest($2::text[]) as x(ref)
       left join lateral (select actor, at from actions where workspace_id=$1 and subject=x.ref and verb='tasks.task.assigned' order by at desc limit 1) a on true
       left join lateral (select actor, at from actions where workspace_id=$1 and subject=x.ref and verb='tasks.task.completed' order by at desc limit 1) d on true
       left join lateral (select id, status, ended_at from agent_runs where workspace_id=$1 and refs @> array[x.ref] and started_at >= coalesce(a.at, '-infinity') order by started_at desc limit 1) r on true`,
    [scope.workspaceId, own.map((t) => t.ref)]);
  const by = new Map(r.rows.map((x) => [x.ref, x]));
  for (const t of own) {
    const x = by.get(t.ref);
    if (!x) continue;
    let state: TaskAgentState["state"];
    if (t.status === "done") { if (!x.done_by?.startsWith("agent:")) continue; state = "done"; }
    else if (x.run_live) state = "working";
    else if (!x.run_status) state = x.by?.startsWith("human:") ? "waiting" : "held";
    else if (x.run_status === "error" || x.run_status === "interrupted") state = "stopped";
    else if (x.run_status !== "ok") state = "held"; // nobody saw how it ended, or it was handed over before runs were kept
    else state = x.wrote ? "paused" : "stopped";
    t.agent = { state, seconds: state === "done" && x.seconds !== null ? Math.max(0, Math.round(Number(x.seconds))) : null, cardId: state === "done" ? x.card : null };
  }
  return tasks;
}

/** Add and remove blockers of one task. A blocker that would close a loop is refused (integrity, spec §3.0). */
async function setBlockers(tx: Tx, ws: string, taskId: string, add: string[] = [], remove: string[] = []) {
  for (const b of new Set(add)) {
    if (b === taskId) throw new AppError("VALIDATION", "a task cannot block itself");
    const t = (await tx.query<{ deleted_at: string | null }>("select deleted_at from tasks where workspace_id=$1 and id=$2 for share", [ws, b])).rows[0];
    liveRecord(t, "blocking task");
    // Would taskId (directly or through others) already block b? Then b blocking taskId closes a loop.
    const loop = await tx.query(
      `with recursive down(id) as (
         select blocked_id from task_dependencies where workspace_id=$1 and blocker_id=$2
         union select d.blocked_id from task_dependencies d join down on d.blocker_id=down.id where d.workspace_id=$1)
       select 1 from down where id=$3 limit 1`,
      [ws, taskId, b],
    );
    if (loop.rowCount) throw new AppError("VALIDATION", "That would make a loop: the other task already waits on this one.");
    await tx.query("insert into task_dependencies(workspace_id,blocker_id,blocked_id) values ($1,$2,$3) on conflict do nothing", [ws, b, taskId]);
  }
  if (remove.length) await tx.query("delete from task_dependencies where workspace_id=$1 and blocked_id=$2 and blocker_id = any($3::text[])", [ws, taskId, remove]);
}

/** An all-day due is stored as the start of its date in the workspace's time zone (plan 2026-11-29 D2). */
async function startOfWorkspaceDay(tx: Tx, workspaceId: string, iso: string): Promise<string> {
  const tz = (await tx.query<{ timezone: string }>("select timezone from workspaces where id=$1", [workspaceId])).rows[0]?.timezone ?? "UTC";
  // A plain date (an agent's "2026-12-03") is that date in the workspace, not UTC midnight.
  const day = isPlainDate(iso) ? Temporal.PlainDate.from(iso) : Temporal.Instant.from(new Date(iso).toISOString()).toZonedDateTimeISO(tz).toPlainDate();
  return new Date(day.toZonedDateTime({ timeZone: tz }).epochMilliseconds).toISOString();
}

/** Subtasks are one level only, within the same workspace, and never self-parented. */
async function assertValidParent(tx: Tx, workspaceId: string, parentId: string, selfId?: string) {
  if (selfId && parentId === selfId) throw new AppError("VALIDATION", "a task cannot be its own parent");
  const parent = (await tx.query<{ id: string; parent_id: string | null; deleted_at: string | null }>(
    "select id, parent_id, deleted_at from tasks where workspace_id=$1 and id=$2 for share",
    [workspaceId, parentId],
  )).rows[0];
  liveRecord(parent, "parent task");
  if (parent.parent_id !== null) throw new AppError("VALIDATION", "a subtask cannot have subtasks");
  if (selfId) {
    const child = (await tx.query("select 1 from tasks where workspace_id=$1 and parent_id=$2 and deleted_at is null limit 1", [workspaceId, selfId])).rows[0];
    if (child) throw new AppError("VALIDATION", "a task with subtasks cannot become a subtask");
  }
}

/** Insert a task and its links inside the caller's transaction. Shared by tasks_create and the Inbox's "Track it". */
export async function insertTask(
  tx: Tx, scope: OpScope, links: Links,
  input: {
    title: string; notes?: string; due_at?: string; due_all_day?: boolean; assignee?: "person" | "agent";
    priority?: number | null; tags?: string[]; parent_id?: string | null;
    external_ref?: string | null; reminder_at?: string | null;
    planned_at?: string | null; estimate_minutes?: number | null; actual_minutes?: number | null; recurrence?: string | null; waiting_on?: string | null;
    links?: { ref: string; kind?: string }[];
    repeat_of?: string;
  },
): Promise<{ task: Task; changes: OpChange[] }> {
  const parentId = input.parent_id ?? null;
  if (parentId) await assertValidParent(tx, scope.workspaceId, parentId);
  const allDay = !!input.due_all_day || isPlainDate(input.due_at);
  if (allDay && !input.due_at) throw new AppError("VALIDATION", "an all-day task needs due_at (its date)");
  const dueAt = input.due_at && allDay ? await startOfWorkspaceDay(tx, scope.workspaceId, input.due_at) : input.due_at ?? null;
  const id = newId("tsk");
  const rule = input.recurrence ? normaliseRule(input.recurrence) : null;
  const r = await tx.query<Row>(
    `insert into tasks(workspace_id,id,title,notes,due_at,due_all_day,assignee,priority,tags,parent_id,external_ref,reminder_at,created_by,
                       planned_at,estimate_minutes,actual_minutes,recurrence_rule,waiting_on,repeat_of)
     values ($1,$2,$3,$4,$5,$13,$6,$7,$8,$9,$10,$11,$12,$14,$15,$16,$17,$18,$19) returning *`,
    [
      scope.workspaceId, id, input.title, input.notes ?? null, dueAt, input.assignee ?? "person",
      input.priority ?? null, dedupeTags(input.tags), parentId, input.external_ref ?? null, input.reminder_at ?? null, scope.actor, allDay,
      input.planned_at ?? null, input.estimate_minutes ?? null, input.actual_minutes ?? null, rule, input.waiting_on ?? null, input.repeat_of ?? null,
    ],
  );
  const task = toTask(r.rows[0]!);
  const changes: OpChange[] = [{ verb: "tasks.task.created", ref: task.ref, title: task.title }];
  if (task.assignee === "agent") changes.push({ verb: "tasks.task.assigned", ref: task.ref, title: task.title, after: { title: task.title, assignee: "agent" } });
  for (const l of input.links ?? []) if (await links.add(tx, scope.workspaceId, task.ref, l.ref, l.kind ?? "source", scope.actor, scope.principal)) changes.push({ verb: "link.created", ref: task.ref, after: { to: l.ref, kind: l.kind ?? "source" } });
  return { task, changes };
}

/** Tasks: the one shared action item (ADR-029). A commitment is a task linked to its source. */
export function tasksModule(links: Links): ServerModule {
  return {
    manifest: tasksManifest,
    trash: [{ type: "tasks:task", table: "tasks" }],
    guide: "Create a task for anything the user must do or has promised to do. Link it to the record it came from (links: [{ref, kind: \"source\"}]) so it shows up there. Use tasks_list before creating, to avoid duplicates. Complete a task with tasks_update(status: \"done\") or cancel it with status: \"cancelled\". A task with assignee \"agent\" is yours to do: do the work, save the result where it belongs (a note linked to the task), mark the task done, and publish one report card with dedupe_key task-done:<task id>, linked to the task and to what you made. The note is the deliverable: the card says in at most three short parts what you found and what is still open, and never repeats the note. If it needs more than one run, leave it open and note where you got to in the task's notes. Find yours with tasks_list(assignee: \"agent\", status: \"open\"); workspace_changes tells you how many are open (open_agent_tasks), even when nothing changed. A task has a deadline (due_at) and, separately, a planned time (planned_at, with estimate_minutes): plan work by setting planned_at; never move due_at to make room. Give a repeating task a recurrence rule (RRULE, for example FREQ=WEEKLY;BYDAY=MO); completing it creates the next one, so never create the series yourself. When a task cannot move until someone answers, set waiting_on to their name and reminder_at to when to check back. When choosing reminder_at or a follow-up deadline, honour any stored scheduling directive for matching work and never move unrelated tasks. A task waiting on someone (waiting_on set, even with assignee \"agent\") is not done when its follow-up draft is published: leave it open; it closes when the person sends the follow-up, says it is handled, or the reply arrives. Completing or cancelling a task withdraws its open follow-up drafts. When one task must finish before another, add it with blocked_by_add. Nudge: when a task that waits on someone reaches its reminder_at, publish one draft card with a short check-in to them, dedupe_key \"task-nudge:<task id>:<its reminder_at date, yyyy-mm-dd>\", so a task still waiting is nudged once per reminder. Sending stays an approval.",
    // An open agent task is waiting work, not an event: once its event has passed, nothing else would say so.
    pending: async (db, ws) => ({ open_agent_tasks: (await db.query<{ n: number }>("select count(*)::int as n from tasks where workspace_id=$1 and assignee='agent' and status='open' and deleted_at is null", [ws])).rows[0]?.n ?? 0 }),
    operations: [
      defineOp({
        name: "tasks_create", module: "tasks", effect: "write", actors: ["human", "agent"], input: TaskCreateInput,
        tool: { description: "Create a to-do (optional due_at: a date-time, or a plain date YYYY-MM-DD for all day; planned_at and estimate_minutes to put it on the calendar; recurrence as an RRULE; waiting_on; priority 1-3, tags, parent_id for one-level subtask, reminder_at, external_ref). Pass links to related records." },
        handler: async ({ tx, scope }, input) => {
          const { task, changes } = await insertTask(tx, scope, links, input);
          return { result: { task: (await withBlockers(tx, scope.workspaceId, [task]))[0]! }, changes };
        },
      }),
      defineOp({
        // A person's "Try again" or "Continue": the same handover again, so the same path starts it (ADR-060).
        name: "tasks_start_agent", module: "tasks", effect: "write", actors: ["human"], input: TaskStartAgentInput,
        handler: async ({ tx, scope }, input) => {
          const cur = (await tx.query<Row>("select * from tasks where workspace_id=$1 and id=$2 for share", [scope.workspaceId, input.task_id])).rows[0];
          liveRecord(cur, "task");
          if (cur.assignee !== "agent" || cur.status !== "open") throw new AppError("CONFLICT_STATE", "Only an open task that is your agent's can be started.");
          const task = (await withBlockers(tx, scope.workspaceId, [toTask(cur)]))[0]!;
          task.agent = { state: "waiting", seconds: null, cardId: null };
          return { result: { task }, changes: [{ verb: "tasks.task.assigned", ref: task.ref, title: task.title, after: { title: task.title, assignee: "agent" } }] };
        },
      }),
      defineOp({
        name: "tasks_update", module: "tasks", effect: "write", actors: ["human", "agent"], input: TaskUpdateInput,
        tool: { description: "Update a task's fields, due (a plain date YYYY-MM-DD or due_all_day: true is all day; a new date-time alone is timed), planned_at and estimate_minutes (its block on the calendar; never changes due_at), actual_minutes, recurrence (an RRULE; null stops it), waiting_on, blocked_by_add / blocked_by_remove (task ids), priority, tags, parent, reminder or status (\"open\", \"done\", \"cancelled\"). Completing a repeating task creates the next one (next_task). Needs its current version." },
        handler: async ({ tx, scope }, input) => {
          const cur = (await tx.query<Row>("select * from tasks where workspace_id=$1 and id=$2 for update", [scope.workspaceId, input.task_id])).rows[0];
          liveRecord(cur, "task");
          sameVersion(cur, input.expected_version, "task");
          const parentId = input.parent_id === undefined ? cur.parent_id : input.parent_id;
          if (parentId && parentId !== cur.parent_id) await assertValidParent(tx, scope.workspaceId, parentId, cur.id);
          const status = input.status ?? cur.status;
          const assignee = input.assignee ?? cur.assignee;
          // The schedule: an unrelated update keeps it; clearing due_at clears all-day; a new due_at without
          // due_all_day is timed (callers from before all-day keep working); an all-day due is the day's start.
          let dueAt = input.due_at === undefined ? cur.due_at : input.due_at;
          // A plain date has no time, so it is all day whatever else is sent (as on create).
          const allDay = dueAt === null ? false : isPlainDate(input.due_at) || (input.due_all_day ?? (input.due_at === undefined ? cur.due_all_day : false));
          if (input.due_all_day && dueAt === null) throw new AppError("VALIDATION", "an all-day task needs due_at (its date)");
          if (allDay && dueAt && (input.due_at !== undefined || !cur.due_all_day)) dueAt = await startOfWorkspaceDay(tx, scope.workspaceId, dueAt);
          const completing = status === "done" && cur.status !== "done";
          const plannedAt = input.planned_at === undefined ? cur.planned_at : input.planned_at;
          const estimate = input.estimate_minutes === undefined ? cur.estimate_minutes : input.estimate_minutes;
          // Completing a planned task records its estimate as the time it took, unless the caller says otherwise (P11).
          const actual = input.actual_minutes !== undefined ? input.actual_minutes
            : completing && cur.actual_minutes === null && plannedAt ? (estimate ?? BLOCK_MIN) : cur.actual_minutes;
          const rule = input.recurrence === undefined ? cur.recurrence_rule : input.recurrence === null ? null : normaliseRule(input.recurrence);
          await setBlockers(tx, scope.workspaceId, cur.id, input.blocked_by_add, input.blocked_by_remove);
          const r = await tx.query<Row>(
            `update tasks set title=$3, notes=$4, due_at=$5, due_all_day=$13, status=$6, assignee=$7, priority=$8, tags=$9, parent_id=$10, external_ref=$11, reminder_at=$12,
                planned_at=$14, estimate_minutes=$15, actual_minutes=$16, recurrence_rule=$17, waiting_on=$18,
                completed_at = case when $6='done' and status<>'done' then now() when $6<>'done' then null else completed_at end,
                version=version+1, updated_at=now() where workspace_id=$1 and id=$2 returning *`,
            [
              scope.workspaceId, cur.id, input.title ?? cur.title,
              input.notes === undefined ? cur.notes : input.notes,
              dueAt,
              status, assignee,
              input.priority === undefined ? cur.priority : input.priority,
              input.tags === undefined ? cur.tags : dedupeTags(input.tags),
              parentId,
              input.external_ref === undefined ? cur.external_ref : input.external_ref,
              input.reminder_at === undefined ? cur.reminder_at : input.reminder_at,
              allDay,
              plannedAt, estimate, actual, rule,
              input.waiting_on === undefined ? cur.waiting_on : input.waiting_on,
            ],
          );
          const task = (await withBlockers(tx, scope.workspaceId, [toTask(r.rows[0]!)]))[0]!;
          const verb = completing ? "tasks.task.completed" : "tasks.task.updated";
          const changes: OpChange[] = [{ verb, ref: task.ref, title: task.title, before: { status: cur.status, assignee: cur.assignee, version: cur.version, plannedAt: cur.planned_at, dueAt: cur.due_at }, after: { title: task.title, status, assignee, version: task.version, plannedAt: task.plannedAt, dueAt: task.dueAt } }];
          if (assignee === "agent" && cur.assignee !== "agent") changes.push({ verb: "tasks.task.assigned", ref: task.ref, title: task.title, after: { title: task.title, assignee } });
          // A repeating task ticked by mistake and unticked: the next one that completion made goes to trash if nobody has
          // touched it since; a later occurrence stays (Fable review).
          if (cur.status === "done" && status === "open" && cur.recurrence_rule && cur.completed_at) {
            const gone = await tx.query<Row>(
              `update tasks set deleted_at=now(), version=version+1, updated_at=now()
                where workspace_id=$1 and repeat_of=$2 and deleted_at is null and status='open' and version=1 returning *`,
              [scope.workspaceId, cur.id]);
            for (const g of gone.rows) { const n = toTask(g); changes.push({ verb: "tasks.task.deleted", ref: n.ref, title: n.title, before: { version: 1 }, after: { title: n.title, version: n.version, deletedAt: n.deletedAt } }); }
          }
          // Completing a repeating task creates the next one in this transaction (spec 2026-12-01 §3.0, D20). An
          // idempotent replay returns the stored result and never reaches here, so a retry makes no second one.
          let next_task: Task | undefined;
          const nextAt = completing && task.recurrence ? nextOccurrence(task.recurrence, await workspaceTz(tx, scope.workspaceId), task) : null;
          // Completed again while its next one is still there (it was edited, so the reopen kept it): the series doesn't fork (Fable review, finding 2).
          const exists = nextAt && (await tx.query("select 1 from tasks where workspace_id=$1 and repeat_of=$2 and deleted_at is null limit 1", [scope.workspaceId, task.id])).rowCount;
          if (nextAt && !exists) {
            const linked = await tx.query<{ from_ref: string; to_ref: string; kind: string }>(
              "select from_ref, to_ref, kind from entity_links where workspace_id=$1 and (from_ref=$2 or to_ref=$2) order by created_at", [scope.workspaceId, task.ref]);
            // Only records that are still there: a note in the trash must not stop the task from being ticked.
            const others = linked.rows.map((l) => ({ ref: l.from_ref === task.ref ? l.to_ref : l.from_ref, kind: l.kind }));
            const live = (await Promise.all(others.map((l) => links.resolve(tx, scope.workspaceId, l.ref, scope.principal)))).map(Boolean);
            const made = await insertTask(tx, scope, links, {
              title: task.title, notes: task.notes ?? undefined, due_at: nextAt.dueAt ?? undefined, due_all_day: nextAt.dueAt ? nextAt.allDay : undefined, assignee: task.assignee,
              priority: task.priority, tags: task.tags, parent_id: task.parentId, recurrence: task.recurrence,
              planned_at: nextAt.plannedAt, estimate_minutes: task.estimateMinutes,
              links: others.filter((_, i) => live[i]).slice(0, 10), repeat_of: task.id,
            });
            next_task = made.task;
            changes.push(...made.changes);
          }
          return { result: next_task ? { task, next_task } : { task }, changes };
        },
      }),
      defineOp({
        name: "tasks_delete", module: "tasks", effect: "write", actors: ["human", "agent"], input: TaskDeleteInput,
        tool: { description: "Move a task (and its subtasks) to trash for 30 days. Needs its current version." },
        handler: async ({ tx, scope }, input) => {
          const cur = (await tx.query<Row>("select * from tasks where workspace_id=$1 and id=$2 for update", [scope.workspaceId, input.task_id])).rows[0];
          liveRecord(cur, "task");
          sameVersion(cur, input.expected_version, "task");
          const r = await tx.query<Row>(
            "update tasks set deleted_at=now(), version=version+1, updated_at=now() where workspace_id=$1 and id=$2 returning *",
            [scope.workspaceId, cur.id],
          );
          const task = toTask(r.rows[0]!);
          const subs = await tx.query<Row>(
            "update tasks set deleted_at=$3, version=version+1, updated_at=now() where workspace_id=$1 and parent_id=$2 and deleted_at is null returning *",
            [scope.workspaceId, cur.id, task.deletedAt],
          );
          const changes: OpChange[] = [
            { verb: "tasks.task.deleted", ref: task.ref, title: task.title, before: { version: cur.version }, after: { title: task.title, version: task.version, deletedAt: task.deletedAt } },
            ...subs.rows.map((s) => {
              const sub = toTask(s);
              return { verb: "tasks.task.deleted", ref: sub.ref, title: sub.title, before: { version: sub.version - 1 }, after: { title: sub.title, version: sub.version, deletedAt: sub.deletedAt } };
            }),
          ];
          return { result: { task }, changes };
        },
      }),
      defineOp({
        name: "tasks_restore", module: "tasks", effect: "write", actors: ["human", "agent"], input: TaskRestoreInput,
        tool: { description: "Restore a trashed task (and subtasks deleted with it). Needs its current version." },
        handler: async ({ tx, scope }, input) => {
          const cur = (await tx.query<Row>("select * from tasks where workspace_id=$1 and id=$2 for update", [scope.workspaceId, input.task_id])).rows[0];
          if (!cur) throw new AppError("NOT_FOUND", "task not found");
          inTrash(cur, "task");
          sameVersion(cur, input.expected_version, "task");
          let parentId = cur.parent_id;
          if (parentId) {
            // The parent may be gone, trashed, or have become a subtask meanwhile: then it comes back top-level.
            const p = (await tx.query<{ deleted_at: string | null; parent_id: string | null }>("select deleted_at, parent_id from tasks where workspace_id=$1 and id=$2", [scope.workspaceId, parentId])).rows[0];
            if (!p || p.deleted_at || p.parent_id !== null) parentId = null;
          }
          const r = await tx.query<Row>(
            "update tasks set deleted_at=null, parent_id=$3, version=version+1, updated_at=now() where workspace_id=$1 and id=$2 returning *",
            [scope.workspaceId, cur.id, parentId],
          );
          const task = toTask(r.rows[0]!);
          const subs = await tx.query<Row>(
            "update tasks set deleted_at=null, version=version+1, updated_at=now() where workspace_id=$1 and parent_id=$2 and deleted_at=$3 returning *",
            [scope.workspaceId, cur.id, cur.deleted_at],
          );
          const changes: OpChange[] = [
            { verb: "tasks.task.restored", ref: task.ref, title: task.title, before: { version: cur.version }, after: { title: task.title, version: task.version } },
            ...subs.rows.map((s) => {
              const sub = toTask(s);
              return { verb: "tasks.task.restored", ref: sub.ref, title: sub.title, before: { version: sub.version - 1 }, after: { title: sub.title, version: sub.version } };
            }),
          ];
          return { result: { task }, changes };
        },
      }),
      defineOp({
        name: "tasks_list", module: "tasks", effect: "read", actors: ["human", "agent"], input: TaskListInput,
        tool: { description: "List tasks (open first, with subtasks). Filter by status, assignee (\"agent\" = yours), priority, tag, parent_id, due_after/due_before, reminder_after/reminder_before, linked_to, include_cancelled, or in_trash. A date filter returns subtasks as their own rows." },
        handler: async ({ tx, scope }, input) => {
          const inTrash = !!input.in_trash;
          const includeCancelled = !!input.include_cancelled || inTrash || input.status === "cancelled";
          // Subtasks nest under their parent in a plain list; a filtered list (yours, a tag, a priority, linked, due)
          // returns every matching task, subtasks too, so a subtask is never hidden by its parent (Gemini QA M3e).
          // A date window (Today, Calendar) is a filter too: a dated subtask shows even when its parent is done (Codex audit 2026-11-29).
          const filtered = !!(input.assignee || input.tag || input.priority || input.linked_to || input.due_before || input.due_after || input.reminder_after || input.reminder_before
            || input.planned_after || input.planned_before || input.unplanned || input.waiting || input.blocked);
          const topLevelOnly = !inTrash && !input.parent_id && !filtered;
          const orderBy = inTrash
            ? "t.deleted_at desc, t.created_at desc"
            : input.parent_id
              ? "case t.status when 'open' then 0 when 'done' then 1 else 2 end, t.priority asc nulls last, t.due_at asc nulls last, t.created_at asc"
              : "case t.status when 'open' then 0 when 'done' then 1 else 2 end, t.priority asc nulls last, t.due_at asc nulls last, t.created_at desc";
          const r = await tx.query<Row>(
            `select t.* from tasks t
              where t.workspace_id=$1
                and (${inTrash ? "t.deleted_at is not null" : "t.deleted_at is null"})
                and (${topLevelOnly ? "(($9::text is null and t.parent_id is null) or t.parent_id=$9)" : "($9::text is null or t.parent_id=$9)"})
                and ($2::text is null or t.status=$2)
                and ($3::boolean or t.status <> 'cancelled')
                and ($4::timestamptz is null or t.due_at <= $4)
                and ($11::timestamptz is null or t.due_at >= $11)
                and ($12::timestamptz is null or t.reminder_at >= $12)
                and ($13::timestamptz is null or t.reminder_at < $13)
                and ($5::text is null or t.assignee=$5)
                and ($6::text is null or t.tags @> array[$6]::text[])
                and ($7::smallint is null or t.priority=$7)
                and ($8::text is null or exists (select 1 from entity_links l where l.workspace_id=t.workspace_id
                      and ((l.from_ref='tasks:task:'||t.id and l.to_ref=$8) or (l.to_ref='tasks:task:'||t.id and l.from_ref=$8))))
                and ($14::timestamptz is null or t.planned_at >= $14)
                and ($15::timestamptz is null or t.planned_at < $15)
                and (not $16::boolean or (t.planned_at is null and t.status='open'))
                and (not $17::boolean or t.waiting_on is not null)
                and (not $18::boolean or exists (select 1 from task_dependencies d join tasks b on b.workspace_id=d.workspace_id and b.id=d.blocker_id
                      where d.workspace_id=t.workspace_id and d.blocked_id=t.id and b.status='open' and b.deleted_at is null))
              order by ${orderBy} limit $10`,
            [
              scope.workspaceId, input.status ?? null, includeCancelled, input.due_before ?? null,
              input.assignee ?? null, input.tag ?? null, input.priority ?? null, input.linked_to ?? null,
              input.parent_id ?? null, input.limit,
              input.due_after ?? null, input.reminder_after ?? null, input.reminder_before ?? null,
              input.planned_after ?? null, input.planned_before ?? null, !!input.unplanned, !!input.waiting, !!input.blocked,
            ],
          );
          const tasks = r.rows.map(toTask);
          if ((topLevelOnly || (input.with_subtasks && !inTrash)) && tasks.length > 0) {
            const subs = await tx.query<Row>(
              `select * from tasks
                where workspace_id=$1 and parent_id = any($2::text[]) and deleted_at is null
                  and ($3::boolean or status <> 'cancelled')
                order by case status when 'open' then 0 when 'done' then 1 else 2 end, priority asc nulls last, due_at asc nulls last, created_at asc`,
              [scope.workspaceId, tasks.map((t) => t.id), includeCancelled],
            );
            const byParent = new Map<string, Task[]>();
            for (const s of subs.rows) {
              const list = byParent.get(s.parent_id!) ?? [];
              list.push(toTask(s));
              byParent.set(s.parent_id!, list);
            }
            for (const t of tasks) t.subtasks = byParent.get(t.id) ?? [];
          }
          return { result: { tasks: await withAgent(tx, { workspaceId: scope.workspaceId, forPerson: scope.actor.startsWith("human:") }, await withBlockers(tx, scope.workspaceId, tasks)) } };
        },
      }),
    ],
    resolveRef: async (db: Db | Tx, ws, type, id, principal) => {
      if (type !== "task") return null;
      const r = (await db.query<Row>("select * from tasks where workspace_id=$1 and id=$2 and deleted_at is null", [ws, id])).rows[0];
      if (!r) return null;
      const t = (await withAgent(db, { workspaceId: ws, forPerson: !principal }, await withBlockers(db, ws, [toTask(r)])))[0]!;
      const label = t.status === "done" ? "Done" : t.status === "cancelled" ? "Cancelled" : "Open";
      return { ref: t.ref, title: t.title, summary: [label, t.dueAt ? `due ${t.dueAt}` : null].filter(Boolean).join(" · "), record: t };
    },
    // Planned blocks are busy time for free-time search and load (spec 2026-12-01 §3.3); open tasks only.
    busy: async (db, ws, from, to) => {
      const r = await db.query<{ id: string; title: string; planned_at: string; estimate_minutes: number | null }>(
        `select id, title, planned_at, estimate_minutes from tasks
          where workspace_id=$1 and deleted_at is null and status='open' and planned_at is not null
            and planned_at < $3 and planned_at + make_interval(mins => coalesce(estimate_minutes, ${BLOCK_MIN})) > $2
          order by planned_at`, [ws, from, to]);
      return r.rows.map((t) => ({ start: new Date(t.planned_at).toISOString(), end: new Date(Date.parse(t.planned_at) + (t.estimate_minutes ?? BLOCK_MIN) * 60_000).toISOString(), ref: `tasks:task:${t.id}`, title: t.title }));
    },
    dated: async (db, ws, from, to) => {
      const r = await db.query<{ id: string; title: string; due_at: string; planned: boolean }>(
        "select id, title, due_at, planned_at is not null as planned from tasks where workspace_id=$1 and deleted_at is null and status='open' and due_at >= $2 and due_at < $3 order by due_at limit 200", [ws, from, to]);
      return r.rows.map((t) => ({ ref: `tasks:task:${t.id}`, title: t.title, date: new Date(t.due_at).toISOString(), kind: "due", planned: t.planned }));
    },
    search: async (db, ws, q, limit) => {
      const r = await db.query<Row>(
        "select * from tasks where workspace_id=$1 and deleted_at is null and (title ilike $2 or notes ilike $2) order by case status when 'open' then 0 when 'done' then 1 else 2 end, updated_at desc limit $3",
        [ws, `%${q.replace(/[%_]/g, "\\$&")}%`, limit],
      );
      return r.rows.map((row) => ({ ref: `tasks:task:${row.id}`, title: row.title, snippet: row.notes?.slice(0, 160) ?? null, updatedAt: row.updated_at }));
    },
  };
}
