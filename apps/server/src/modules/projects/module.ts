import { newId } from "../../core/ids.js";
import { Temporal } from "temporal-polyfill";
import {
  CopyPlanInput, DigestInput, MilestoneAddInput, MilestoneDeleteInput, MilestoneRestoreInput, MilestoneUpdateInput, PhaseAssignInput, ProjectCreateInput, ProjectDeleteInput, ProjectListInput,
  ProjectPlanInput, ProjectRestoreInput, ProjectUpdateInput, RescheduleInput, projectsManifest, tasksManifest,
  type Milestone, type PhaseMove, type PlanTask, type PlanTaskMove, type PlanTaskToCreate, type Project, type ProjectHealth, type ProjectStatus,
} from "@dayline/contracts";
import type { Db, Tx } from "../../db/pool.js";
import { AppError } from "../../core/errors.js";
import { inTrash, liveRecord, sameVersion } from "../../core/records.js";
import type { Links } from "../../core/links.js";
import type { McpPrincipal } from "../../core/mcp-tokens.js";
import { defineOp, moduleReadable, type OpChange, type OpScope, type ServerModule } from "../../core/operations.js";
import { projectSignal } from "./signal.js";


interface Row {
  id: string; name: string; status: ProjectStatus; health: ProjectHealth | null; start_date: string | null; target_date: string | null;
  completed_at: string | null; summary: string | null; tags: string[]; version: number; created_by: string;
  created_at: string; updated_at: string; deleted_at: string | null;
}
interface MRow {
  id: string; project_id: string; title: string; due_date: string | null; done_at: string | null; position: number;
  start_date: string | null; bill_amount: string | null; bill_currency: string | null;
}
const COLS = "id, name, status, health, start_date::text as start_date, target_date::text as target_date, completed_at, summary, tags, version, created_by, created_at, updated_at, deleted_at";
const MCOLS = "id, project_id, title, due_date::text as due_date, done_at, position, start_date::text as start_date, bill_amount::text as bill_amount, bill_currency";
const toMilestone = (m: MRow, tasks: { open: number; done: number } | null): Milestone => ({
  id: m.id, title: m.title, dueDate: m.due_date, doneAt: m.done_at, position: m.position,
  startDate: m.start_date, billAmount: m.bill_amount, billCurrency: m.bill_currency ? m.bill_currency.trim() : null, tasks,
});
const ref = (id: string) => `projects:project:${id}`;
const workspaceTz = async (q: Db | Tx, ws: string) => (await q.query<{ timezone: string }>("select timezone from workspaces where id=$1", [ws])).rows[0]?.timezone ?? "UTC";
const localDay = (iso: string, tz: string) => Temporal.Instant.from(new Date(iso).toISOString()).toZonedDateTimeISO(tz).toPlainDate().toString();
const addDaysTo = (date: string, n: number) => Temporal.PlainDate.from(date).add({ days: n }).toString();
const daysFrom = (a: string, b: string) => Temporal.PlainDate.from(a).until(Temporal.PlainDate.from(b), { largestUnit: "days" }).days;

/** Each project's own tasks (top level, not cancelled), with the phase each sits in and its open blocker. */
async function projectTasks(q: Db | Tx, ws: string, ids: string[]): Promise<Map<string, (PlanTask & { blocker: string | null })[]>> {
  const map = new Map<string, (PlanTask & { blocker: string | null })[]>();
  if (!ids.length) return map;
  const r = await q.query<{
    pid: string; id: string; title: string; status: "open" | "done" | "cancelled"; due_at: string | null; due_all_day: boolean; estimate_minutes: number | null;
    actual_minutes: number | null; waiting_on: string | null; version: number; completed_at: string | null; planned_at: string | null; created_at: string;
    blocker: string | null; milestone_id: string | null;
  }>(
    `select l.pid, t.id, t.title, t.status, t.due_at, t.due_all_day, t.estimate_minutes, t.actual_minutes, t.waiting_on, t.version, t.completed_at, t.planned_at, t.created_at,
            (select b.title from task_dependencies d join tasks b on b.workspace_id=d.workspace_id and b.id=d.blocker_id
              where d.workspace_id=t.workspace_id and d.blocked_id=t.id and b.status='open' and b.deleted_at is null order by b.created_at limit 1) as blocker,
            ph.milestone_id
       from (select substring(from_ref from 18) as pid, to_ref as other from entity_links where workspace_id=$1 and from_ref = any($2::text[])
             union select substring(to_ref from 18), from_ref from entity_links where workspace_id=$1 and to_ref = any($2::text[])) l
       join tasks t on t.workspace_id=$1 and l.other like 'tasks:task:%' and t.id = substring(l.other from 12) and t.deleted_at is null and t.parent_id is null and t.status <> 'cancelled'
       left join project_task_phases ph on ph.workspace_id=$1 and ph.project_id=l.pid and ph.task_id=t.id
      order by t.due_at asc nulls last, t.created_at asc`,
    [ws, ids.map(ref)]);
  for (const x of r.rows) {
    const list = map.get(x.pid) ?? [];
    list.push({
      id: x.id, ref: `tasks:task:${x.id}`, title: x.title, status: x.status, dueAt: x.due_at ? new Date(x.due_at).toISOString() : null, dueAllDay: x.due_all_day,
      estimateMinutes: x.estimate_minutes, actualMinutes: x.actual_minutes, waitingOn: x.waiting_on, blocked: !!x.blocker, version: x.version,
      milestoneId: x.milestone_id, completedAt: x.completed_at ? new Date(x.completed_at).toISOString() : null, plannedAt: x.planned_at ? new Date(x.planned_at).toISOString() : null,
      blocker: x.blocker,
    });
    map.set(x.pid, list);
  }
  return map;
}

/**
 * Projects with their phases, tasks counted per phase, the worked-out signal, client, hours and next task: a fixed
 * number of set-based reads. Task data only when the reader may read Tasks.
 */
async function enrich(q: Db | Tx, ws: string, rows: Row[], tasksOn: boolean, links: Links, principal?: McpPrincipal): Promise<Project[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const ms = (await q.query<MRow>(`select ${MCOLS} from project_milestones where workspace_id=$1 and project_id = any($2::text[]) order by position, created_at`, [ws, ids])).rows;
  const tasks = tasksOn ? await projectTasks(q, ws, ids) : new Map();
  const tz = await workspaceTz(q, ws);
  const today = Temporal.Now.plainDateISO(tz).toString();
  const clients = (await q.query<{ from_ref: string; to_ref: string }>(
    "select from_ref, to_ref from entity_links where workspace_id=$1 and kind='client' and from_ref = any($2::text[]) order by created_at desc", [ws, ids.map(ref)])).rows;
  const firstClient = new Map<string, string>();
  for (const c of clients) if (!firstClient.has(c.from_ref)) firstClient.set(c.from_ref, c.to_ref);
  const companies = [...new Set(firstClient.values())];
  const resolved = new Map(await Promise.all(companies.map(async (to) => [to, await links.resolve(q as Db, ws, to, principal).catch(() => null)] as const)));
  const clientOf = new Map<string, { ref: string; title: string }>();
  for (const [from, to] of firstClient) { const info = resolved.get(to); if (info) clientOf.set(from, { ref: info.ref, title: info.title }); }
  return rows.map((r) => {
    const own = tasks.get(r.id) ?? [];
    const phases = ms.filter((m) => m.project_id === r.id).map((m) => toMilestone(m, tasksOn ? {
      open: own.filter((t: PlanTask) => t.milestoneId === m.id && t.status === "open").length,
      done: own.filter((t: PlanTask) => t.milestoneId === m.id && t.status === "done").length,
    } : null));
    const open = own.filter((t: PlanTask) => t.status === "open");
    const minutes = own.reduce((n: number, t: PlanTask) => n + (t.estimateMinutes ?? 0), 0);
    const spent = own.reduce((n: number, t: PlanTask) => n + (t.status === "done" ? t.actualMinutes ?? 0 : 0), 0);
    const next = open[0];
    const signal = projectSignal(
      { status: r.status, health: r.health, targetDate: r.target_date, phases: phases.map((m) => ({ title: m.title, dueDate: m.dueDate, done: !!m.doneAt })) },
      tasksOn ? own.map((t: PlanTask & { blocker: string | null }) => ({ title: t.title, status: t.status as "open" | "done", dueDate: t.dueAt ? localDay(t.dueAt, tz) : null, waitingOn: t.waitingOn, blocker: t.blocker })) : null,
      today);
    return {
      id: r.id, ref: ref(r.id), name: r.name, status: r.status, health: r.health,
      startDate: r.start_date, targetDate: r.target_date, completedAt: r.completed_at, summary: r.summary, tags: r.tags ?? [],
      version: r.version, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at, deletedAt: r.deleted_at,
      milestones: phases,
      progress: tasksOn ? { open: open.length, done: own.length - open.length } : null,
      nextMilestone: phases.find((m) => !m.doneAt) ?? null,
      signal,
      currentPhase: phases.find((m) => !m.doneAt) ?? null,
      client: clientOf.get(ref(r.id)) ?? null,
      hours: tasksOn && (minutes || spent) ? { planned: Math.round(minutes / 6) / 10, done: Math.round(spent / 6) / 10 } : null,
      nextTask: next ? { ref: next.ref, title: next.title, dueAt: next.dueAt, dueAllDay: next.dueAllDay } : null,
    };
  });
}

async function load(q: Db | Tx, ws: string, id: string, lock = false): Promise<Row | undefined> {
  return (await q.query<Row>(`select ${COLS} from projects where workspace_id=$1 and id=$2${lock ? " for update" : ""}`, [ws, id])).rows[0];
}

/** A write's stored response carries no task data (the idempotency replay lesson from CRM). */
const forWrite = (p: Project): Project => ({ ...p, progress: null, hours: null, nextTask: null, milestones: p.milestones.map((m) => ({ ...m, tasks: null })), currentPhase: p.currentPhase ? { ...p.currentPhase, tasks: null } : null, nextMilestone: p.nextMilestone ? { ...p.nextMilestone, tasks: null } : null });

const GUIDE = [
  "A project is a piece of work with a status (planned, active, on_hold, done, cancelled), optional health, dates and ordered phases.",
  "Its work items are tasks linked to it: tasks_create with links [{ref: the project's ref, kind: \"about\"}]. Never invent another kind of work item.",
  "Create a project only when the person asks for one or clearly starts one. Link the client company (crm), notes and cards to it with workspace_link; the company it is for is client_ref (a link of kind \"client\").",
  "A project's plan is its phases, in order; a phase with a start date is a span, one without is a checkpoint. Put a task in a phase with projects_phase_assign. Read a project with projects_plan; its signal says how it is going and why, worked out from dates and tasks: quote the reasons, never your own judgement. Set health only when you know something the plan does not show.",
  "Plan offer: when a person creates a project with no phases and no tasks, look for a finished project of the same kind and publish one approval card with dedupe_key \"project-plan:<project id>\" that names it and lists its phases with their new dates; on approve call projects_copy_plan, then create the tasks it returns with the idempotency keys given. With nothing to copy, offer a short plan of your own on the same card. Create nothing until asked.",
  "Slipping: when projects_plan shows the signal off_track, publish one alert with dedupe_key \"project-slip:<project id>:<target date>\": its reasons word for word, and a choice field to keep the date or move the target to a date you propose, with the projects_reschedule preview (apply false) under it; when the target has already passed the preview is empty, so say only the target moves. On approve, projects_reschedule with apply true, then apply its task_moves with tasks_update and the keys given.",
  "Client update: once a week, for an active project with a client and something in projects_digest, publish one draft with dedupe_key \"project-update:<project id>:<year>-w<two-digit week>\" in four parts: done, under way, waiting on you, next. Its recipients are the people at the client company. Sending stays an approval.",
  "Phase invoice: when a phase with a bill_amount completes and Finance is on, publish one approval card titled \"Draft the invoice for <phase>, <amount>?\" with dedupe_key \"project-phase-bill:<milestone id>\". On approve, finance_invoice_create as a draft linked to the project. Dayline sends nothing.",
  "When the target date changes, call projects_reschedule with apply false and offer the moves. When a phase completes with open tasks, move them to the next phase unless the person said to leave them. When woken for projects.milestone.completed and the next phase has no open tasks, mention it on one card with dedupe_key \"project-next:<project id>\".",
].join(" ");

/** The phases of one project, in order. */
const phasesOf = async (q: Db | Tx, ws: string, id: string) => (await q.query<MRow>(`select ${MCOLS} from project_milestones where workspace_id=$1 and project_id=$2 order by position, created_at`, [ws, id])).rows;

/** A timed due moved by whole days in the workspace's zone (its wall-clock time kept); an all-day due as a plain date. */
function moveDue(t: { dueAt: string; dueAllDay: boolean }, days: number, tz: string): string {
  if (t.dueAllDay) return addDaysTo(localDay(t.dueAt, tz), days);
  return new Date(Temporal.Instant.from(t.dueAt).toZonedDateTimeISO(tz).add({ days }).epochMilliseconds).toISOString();
}

export function projectsModule(db: Db, links: Links): ServerModule {
  const changesFor = (p: Project, verb: string, extra: Partial<OpChange> = {}): OpChange => ({ verb, ref: p.ref, title: p.name, ...extra });
  const tasksReadable = (q: Db | Tx, scope: OpScope) => moduleReadable(q, scope.workspaceId, tasksManifest, scope.principal);
  // A write's project has the signal its tasks give (Fable review, finding 7); forWrite still drops the task fields.
  const one = async (q: Db | Tx, scope: OpScope, id: string) => (await enrich(q, scope.workspaceId, [(await load(q, scope.workspaceId, id))!], await tasksReadable(q, scope), links, scope.principal))[0]!;

  /** The company a project is for: one link of kind client, replaced when it changes. */
  async function setClient(tx: Tx, scope: OpScope, id: string, client: string | null): Promise<OpChange[]> {
    const changes: OpChange[] = [];
    const cur = (await tx.query<{ to_ref: string }>("select to_ref from entity_links where workspace_id=$1 and from_ref=$2 and kind='client'", [scope.workspaceId, ref(id)])).rows;
    for (const c of cur) if (c.to_ref !== client && await links.remove(tx, scope.workspaceId, ref(id), c.to_ref, "client", scope.principal)) changes.push({ verb: "link.deleted", ref: ref(id), before: { to: c.to_ref, kind: "client" } });
    if (client && !cur.some((c) => c.to_ref === client) && await links.add(tx, scope.workspaceId, ref(id), client, "client", scope.actor, scope.principal)) changes.push({ verb: "link.created", ref: ref(id), after: { to: client, kind: "client" } });
    return changes;
  }

  /**
   * Copy a past project's plan (P4): its phases now, each date moved by the difference between the two start dates;
   * its tasks returned for the caller to create through Tasks, each with a stable idempotency key (D10, ADR-049).
   */
  async function copyPlan(tx: Tx, scope: OpScope, sourceId: string, targetId: string): Promise<PlanTaskToCreate[]> {
    const ws = scope.workspaceId;
    const src = await load(tx, ws, sourceId);
    liveRecord(src, "project to copy from");
    const dst = await load(tx, ws, targetId, true);
    liveRecord(dst, "project");
    if (src.id === dst.id) throw new AppError("VALIDATION", "a project cannot copy its own plan");
    const tz = await workspaceTz(tx, ws);
    const srcPhases = await phasesOf(tx, ws, src.id);
    const srcStart = src.start_date ?? srcPhases.flatMap((m) => [m.start_date, m.due_date]).filter((d): d is string => !!d).sort()[0] ?? localDay(src.created_at, tz);
    const shift = daysFrom(srcStart, dst.start_date ?? Temporal.Now.plainDateISO(tz).toString());
    const base = (await tx.query<{ n: number }>("select coalesce(max(position) + 1, 0)::int as n from project_milestones where workspace_id=$1 and project_id=$2", [ws, dst.id])).rows[0]!.n;
    const ids = new Map<string, string>();
    for (const [i, m] of srcPhases.entries()) {
      const id = newId("mls");
      ids.set(m.id, id);
      await tx.query("insert into project_milestones(workspace_id,id,project_id,title,start_date,due_date,bill_amount,bill_currency,position) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [ws, id, dst.id, m.title, m.start_date ? addDaysTo(m.start_date, shift) : null, m.due_date ? addDaysTo(m.due_date, shift) : null, m.bill_amount, m.bill_currency, base + i]);
    }
    await tx.query("update projects set version=version+1, updated_at=now() where workspace_id=$1 and id=$2", [ws, dst.id]);
    if (!(await tasksReadable(tx, scope))) return [];
    const srcTasks = (await projectTasks(tx, ws, [src.id])).get(src.id) ?? [];
    return srcTasks.map((t) => ({
      title: t.title, estimate_minutes: t.estimateMinutes, milestone_id: t.milestoneId ? ids.get(t.milestoneId) ?? null : null,
      due_at: t.dueAt ? moveDue({ dueAt: t.dueAt, dueAllDay: t.dueAllDay }, shift, tz) : null,
      idempotency_key: `copy-plan:${dst.id}:${t.id}`,
    }));
  }

  return {
    manifest: projectsManifest,
    // Its milestones go with a purged project (on delete cascade).
    trash: [{ type: "projects:project", table: "projects" }],
    guide: GUIDE,
    operations: [
      defineOp({
        name: "projects_create", module: "projects", effect: "write", actors: ["human", "agent"], input: ProjectCreateInput,
        tool: { description: "Create a project (name, status, dates, optional phases with start and due dates, client_ref: the crm:company it is for). copy_from: a past project's id to copy its plan; its tasks come back as tasks_to_create for you to create with tasks_create and the given idempotency keys." },
        handler: async ({ tx, scope }, input) => {
          const id = newId("prj");
          await tx.query(
            `insert into projects(workspace_id,id,name,status,health,start_date,target_date,completed_at,summary,tags,created_by)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
            [scope.workspaceId, id, input.name, input.status, input.health ?? null, input.start_date ?? null, input.target_date ?? null,
              input.status === "done" ? new Date().toISOString() : null, input.summary ?? null, [...new Set(input.tags ?? [])], scope.actor]);
          for (const [i, m] of (input.milestones ?? []).entries()) {
            await tx.query("insert into project_milestones(workspace_id,id,project_id,title,start_date,due_date,position) values ($1,$2,$3,$4,$5,$6,$7)",
              [scope.workspaceId, newId("mls"), id, m.title, m.start_date ?? null, m.due_date ?? null, i]);
          }
          const changes: OpChange[] = [{ verb: "projects.project.created", ref: ref(id), title: input.name }];
          for (const l of input.links ?? []) if (await links.add(tx, scope.workspaceId, ref(id), l.ref, l.kind ?? "related", scope.actor, scope.principal)) changes.push({ verb: "link.created", ref: ref(id), after: { to: l.ref, kind: l.kind } });
          if (input.client_ref) changes.push(...await setClient(tx, scope, id, input.client_ref));
          const tasks_to_create = input.copy_from ? await copyPlan(tx, scope, input.copy_from, id) : undefined;
          const p = await one(tx, scope, id);
          return { result: tasks_to_create ? { project: forWrite(p), tasks_to_create } : { project: forWrite(p) }, changes };
        },
      }),
      defineOp({
        name: "projects_update", module: "projects", effect: "write", actors: ["human", "agent"], input: ProjectUpdateInput,
        tool: { description: "Change a project's name, status, health, dates, summary, tags or client_ref (null removes it). To move the target date and its plan, use projects_reschedule. Needs its current version." },
        handler: async ({ tx, scope }, input) => {
          const cur = await load(tx, scope.workspaceId, input.project_id, true);
          liveRecord(cur, "project");
          sameVersion(cur, input.expected_version, "project");
          const status = input.status ?? cur.status;
          const completedAt = status === "done" ? (cur.status === "done" ? cur.completed_at : new Date().toISOString()) : null;
          await tx.query(
            `update projects set name=$3, status=$4, health=$5, start_date=$6, target_date=$7, completed_at=$8, summary=$9, tags=$10, version=version+1, updated_at=now()
              where workspace_id=$1 and id=$2`,
            [scope.workspaceId, cur.id, input.name ?? cur.name, status, input.health !== undefined ? input.health : cur.health,
              input.start_date !== undefined ? input.start_date : cur.start_date, input.target_date !== undefined ? input.target_date : cur.target_date,
              completedAt, input.summary !== undefined ? input.summary : cur.summary, input.tags ? [...new Set(input.tags)] : cur.tags]);
          const linkChanges = input.client_ref !== undefined ? await setClient(tx, scope, cur.id, input.client_ref) : [];
          const p = await one(tx, scope, cur.id);
          const changes = [changesFor(p, "projects.project.updated", { before: { version: cur.version, status: cur.status }, after: { version: p.version, status } }), ...linkChanges];
          if (status === "done" && cur.status !== "done") changes.push(changesFor(p, "projects.project.completed"));
          return { result: { project: forWrite(p) }, changes };
        },
      }),
      defineOp({
        name: "projects_list", module: "projects", effect: "read", actors: ["human", "agent"], input: ProjectListInput,
        tool: { description: "List projects with phases, progress, the signal (level and reasons), current phase, client, hours and next task. Filter by status, signal or query." },
        direct: async (scope, input) => {
          const q = input.query?.trim() || null;
          const r = await db.query<Row>(
            `select ${COLS} from projects where workspace_id=$1 and ${input.in_trash ? "deleted_at is not null" : "deleted_at is null"}
               and ($2::text is null or status = $2) and ($3::text is null or search @@ websearch_to_tsquery('simple', $3) or name ilike '%' || $3 || '%')
             order by ${input.in_trash ? "deleted_at desc" : input.status === "done" ? "completed_at desc nulls last, updated_at desc" : "case status when 'active' then 0 when 'planned' then 1 when 'on_hold' then 2 when 'done' then 3 else 4 end, coalesce(target_date, '9999-12-31'), updated_at desc"}
             limit $4`,
            [scope.workspaceId, input.status ?? null, q, input.signal ? 100 : input.limit]);
          const items = await enrich(db, scope.workspaceId, r.rows, await tasksReadable(db, scope), links, scope.principal);
          return { items: input.signal ? items.filter((p) => p.signal.level === input.signal).slice(0, input.limit) : items };
        },
      }),
      defineOp({
        name: "projects_plan", module: "projects", effect: "read", actors: ["human", "agent"], input: ProjectPlanInput,
        tool: { description: "One project's whole plan in one read: the project with its signal (level and reasons), client and hours; each phase with its tasks; tasks in no phase; and dueThisWeek (open tasks overdue or due in the next 7 days)." },
        direct: async (scope, input) => {
          const row = await load(db, scope.workspaceId, input.project_id);
          liveRecord(row, "project");
          const tasksOn = await tasksReadable(db, scope);
          const project = (await enrich(db, scope.workspaceId, [row], tasksOn, links, scope.principal))[0]!;
          const all = tasksOn ? ((await projectTasks(db, scope.workspaceId, [row.id])).get(row.id) ?? []).map(({ blocker: _b, ...t }) => t) : [];
          const tz = await workspaceTz(db, scope.workspaceId);
          const week = addDaysTo(Temporal.Now.plainDateISO(tz).toString(), 7);
          return {
            project,
            phases: project.milestones.map((phase) => ({ phase, tasks: all.filter((t) => t.milestoneId === phase.id) })),
            unphased: all.filter((t) => !t.milestoneId || !project.milestones.some((m) => m.id === t.milestoneId)),
            dueThisWeek: all.filter((t) => t.status === "open" && t.dueAt && localDay(t.dueAt, tz) <= week),
          };
        },
      }),
      defineOp({
        name: "projects_milestone_add", module: "projects", effect: "write", actors: ["human", "agent"], input: MilestoneAddInput,
        tool: { description: "Add a phase at the end of a project's plan: a title, a due date, and a start date to make it a span (without one it is a checkpoint); bill_amount (USD unless bill_currency) to bill when it completes." },
        handler: async ({ tx, scope }, input) => {
          const cur = await load(tx, scope.workspaceId, input.project_id, true);
          liveRecord(cur, "project");
          const pos = (await tx.query<{ n: number }>("select coalesce(max(position) + 1, 0)::int as n from project_milestones where workspace_id=$1 and project_id=$2", [scope.workspaceId, cur.id])).rows[0]!.n;
          const id = newId("mls");
          await tx.query("insert into project_milestones(workspace_id,id,project_id,title,due_date,start_date,bill_amount,bill_currency,position) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
            [scope.workspaceId, id, cur.id, input.title, input.due_date ?? null, input.start_date ?? null, input.bill_amount ?? null,
              input.bill_amount != null ? input.bill_currency ?? "USD" : null, pos]);
          await tx.query("update projects set version=version+1, updated_at=now() where workspace_id=$1 and id=$2", [scope.workspaceId, cur.id]);
          const p = await one(tx, scope, cur.id);
          return { result: { project: forWrite(p), milestone_id: id }, changes: [changesFor(p, "projects.project.updated", { after: { milestone: input.title } })] };
        },
      }),
      defineOp({
        name: "projects_milestone_update", module: "projects", effect: "write", actors: ["human", "agent"], input: MilestoneUpdateInput,
        tool: { description: "Rename, re-date (start_date, due_date), reorder, set the amount to bill, complete (done: true) or reopen (done: false) a phase. Completing returns open_tasks (still open in it) and next_milestone_id, to carry them forward with projects_phase_assign." },
        handler: async ({ tx, scope }, input) => {
          const owner = (await tx.query<{ project_id: string }>("select project_id from project_milestones where workspace_id=$1 and id=$2", [scope.workspaceId, input.milestone_id])).rows[0];
          if (!owner) throw new AppError("NOT_FOUND", "milestone not found");
          // The project first, then its milestone: the same order as reorder, so two writes never wait on each other.
          const cur = await load(tx, scope.workspaceId, owner.project_id, true);
          const m = (await tx.query<MRow>(`select ${MCOLS} from project_milestones where workspace_id=$1 and id=$2 for update`, [scope.workspaceId, input.milestone_id])).rows[0];
          if (!m) throw new AppError("NOT_FOUND", "milestone not found");
          liveRecord(cur, "project");
          const doneAt = input.done === undefined ? m.done_at : input.done ? (m.done_at ?? new Date().toISOString()) : null;
          const amount = input.bill_amount === undefined ? m.bill_amount : input.bill_amount;
          const currency = amount === null ? null : input.bill_currency ?? (m.bill_currency ? m.bill_currency.trim() : "USD");
          const start = input.start_date !== undefined ? input.start_date : m.start_date;
          const due = input.due_date !== undefined ? input.due_date : m.due_date;
          if (start && due && due < start) throw new AppError("VALIDATION", "a phase cannot end before it starts");
          await tx.query("update project_milestones set title=$3, due_date=$4, done_at=$5, start_date=$6, bill_amount=$7, bill_currency=$8, updated_at=now() where workspace_id=$1 and id=$2",
            [scope.workspaceId, m.id, input.title ?? m.title, due, doneAt, start, amount, currency]);
          if (input.position !== undefined) {
            // Move it within its siblings and renumber them all, under the project lock, so no two share a place.
            const ids = (await tx.query<{ id: string }>("select id from project_milestones where workspace_id=$1 and project_id=$2 and id<>$3 order by position, created_at, id",
              [scope.workspaceId, cur.id, m.id])).rows.map((r) => r.id);
            ids.splice(Math.min(Math.max(0, input.position), ids.length), 0, m.id);
            await tx.query("update project_milestones pm set position = o.pos - 1 from unnest($3::text[]) with ordinality as o(id, pos) where pm.workspace_id=$1 and pm.project_id=$2 and pm.id = o.id",
              [scope.workspaceId, cur.id, ids]);
          }
          await tx.query("update projects set version=version+1, updated_at=now() where workspace_id=$1 and id=$2", [scope.workspaceId, cur.id]);
          const p = await one(tx, scope, cur.id);
          const changes = [changesFor(p, "projects.project.updated", { after: { milestone: input.title ?? m.title } })];
          const completing = !!doneAt && !m.done_at;
          if (completing) changes.push(changesFor(p, "projects.milestone.completed", { after: { milestone: m.title } }));
          if (!completing) return { result: { project: forWrite(p) }, changes };
          // What is still open in it, and where it would go (P3): the caller offers to carry them forward.
          const open = (await tx.query<{ n: number }>(
            `select count(*)::int as n from project_task_phases ph join tasks t on t.workspace_id=ph.workspace_id and t.id=ph.task_id
              where ph.workspace_id=$1 and ph.milestone_id=$2 and t.status='open' and t.deleted_at is null
                and exists (select 1 from entity_links l where l.workspace_id=$1 and ((l.from_ref=$3 and l.to_ref='tasks:task:'||t.id) or (l.to_ref=$3 and l.from_ref='tasks:task:'||t.id)))`,
            [scope.workspaceId, m.id, ref(cur.id)])).rows[0]!.n;
          const nextId = p.milestones.find((x) => x.position > m.position && !x.doneAt)?.id ?? null;
          return { result: { project: forWrite(p), open_tasks: open, next_milestone_id: nextId }, changes };
        },
      }),
      defineOp({
        name: "projects_phase_assign", module: "projects", effect: "write", actors: ["human", "agent"], input: PhaseAssignInput,
        tool: { description: "Put a project's tasks in one of its phases (milestone_id), or take them out of any phase (milestone_id: null)." },
        handler: async ({ tx, scope }, input) => {
          const cur = await load(tx, scope.workspaceId, input.project_id, true);
          liveRecord(cur, "project");
          let title: string | null = null;
          if (input.milestone_id) {
            title = (await tx.query<{ title: string }>("select title from project_milestones where workspace_id=$1 and project_id=$2 and id=$3", [scope.workspaceId, cur.id, input.milestone_id])).rows[0]?.title ?? null;
            if (!title) throw new AppError("NOT_FOUND", "that phase is not in this project");
          }
          const ids = [...new Set(input.task_ids)];
          const live = (await tx.query<{ id: string }>("select id from tasks where workspace_id=$1 and id = any($2::text[]) and deleted_at is null", [scope.workspaceId, ids])).rows.map((r) => r.id);
          if (live.length !== ids.length) throw new AppError("NOT_FOUND", `task not found: ${ids.filter((i) => !live.includes(i)).join(", ")}`);
          await tx.query("delete from project_task_phases where workspace_id=$1 and project_id=$2 and task_id = any($3::text[])", [scope.workspaceId, cur.id, ids]);
          if (input.milestone_id) await tx.query(
            "insert into project_task_phases(workspace_id,project_id,task_id,milestone_id) select $1,$2,t,$4 from unnest($3::text[]) t", [scope.workspaceId, cur.id, ids, input.milestone_id]);
          return { result: { ok: true as const, moved: ids.length }, changes: [{ verb: "projects.project.updated", ref: ref(cur.id), title: cur.name, after: { phase: title, tasks: ids.length } }] };
        },
      }),
      defineOp({
        name: "projects_copy_plan", module: "projects", effect: "write", actors: ["human", "agent"], input: CopyPlanInput,
        tool: { description: "Copy a past project's plan into another project: its phases now, each date moved by the difference between the two start dates; its tasks come back as tasks_to_create (title, estimate, phase, due date moved the same way, idempotency_key). Create them with tasks_create (linked to the target project, kind \"about\") using those keys, then projects_phase_assign." },
        handler: async ({ tx, scope }, input) => {
          const tasks_to_create = await copyPlan(tx, scope, input.source_project_id, input.target_project_id);
          const p = await one(tx, scope, input.target_project_id);
          return { result: { project: forWrite(p), tasks_to_create }, changes: [changesFor(p, "projects.project.updated", { after: { copied_from: ref(input.source_project_id) } })] };
        },
      }),
      defineOp({
        name: "projects_reschedule", module: "projects", effect: "write", actors: ["human", "agent"], input: RescheduleInput,
        tool: { description: "Move a project's target date and stretch its plan to match (P5): new = today + (old − today) × (new target − today) ÷ (old target − today); nothing in the past moves, and nothing moves when the old target is missing or past. apply: false returns the moves and changes nothing; apply: true sets the target and moves unfinished phases, and returns task_moves for open tasks due after today to apply with tasks_update and the given idempotency keys." },
        handler: async ({ tx, scope }, input) => {
          const ws = scope.workspaceId;
          const cur = await load(tx, ws, input.project_id, true);
          liveRecord(cur, "project");
          sameVersion(cur, input.expected_version, "project");
          const tz = await workspaceTz(tx, ws);
          const today = Temporal.Now.plainDateISO(tz).toString();
          const oldT = cur.target_date, newT = input.target_date;
          const span = oldT && oldT > today && newT > today ? daysFrom(today, oldT) : 0;
          const stretch = (d: string | null) => (!d || !span || d <= today ? d : addDaysTo(today, Math.round((daysFrom(today, d) * daysFrom(today, newT)) / span)));
          const phase_moves: PhaseMove[] = [];
          for (const m of await phasesOf(tx, ws, cur.id)) {
            if (m.done_at) continue;
            const to = { start: stretch(m.start_date), due: stretch(m.due_date) };
            if (to.start !== m.start_date || to.due !== m.due_date) phase_moves.push({ milestone_id: m.id, title: m.title, from: { start: m.start_date, due: m.due_date }, to });
          }
          const tasks = (await projectTasks(tx, ws, [cur.id])).get(cur.id) ?? [];
          const task_moves: PlanTaskMove[] = [];
          for (const t of tasks) {
            if (t.status !== "open" || !t.dueAt) continue;
            const from = localDay(t.dueAt, tz);
            const to = stretch(from)!;
            if (to !== from) task_moves.push({ task_id: t.id, version: t.version, title: t.title, from: t.dueAt, due_at: moveDue({ dueAt: t.dueAt, dueAllDay: t.dueAllDay }, daysFrom(from, to), tz), idempotency_key: `reschedule:${cur.id}:${newT}:${t.id}:${t.version}` });
          }
          if (!input.apply) return { result: { project: forWrite(await one(tx, scope, cur.id)), applied: false, phase_moves, task_moves } };
          for (const mv of phase_moves) await tx.query("update project_milestones set start_date=$3, due_date=$4, updated_at=now() where workspace_id=$1 and id=$2", [ws, mv.milestone_id, mv.to.start, mv.to.due]);
          await tx.query("update projects set target_date=$3, version=version+1, updated_at=now() where workspace_id=$1 and id=$2", [ws, cur.id, newT]);
          const p = await one(tx, scope, cur.id);
          return { result: { project: forWrite(p), applied: true, phase_moves, task_moves }, changes: [changesFor(p, "projects.project.updated", { before: { version: cur.version, targetDate: oldT }, after: { version: p.version, targetDate: newT } })] };
        },
      }),
      defineOp({
        name: "projects_digest", module: "projects", effect: "read", actors: ["human", "agent"], input: DigestInput,
        tool: { description: "What a weekly update on a project is made of: tasks done since (default 7 days), tasks planned or due in the next 7 days, tasks waiting and on whom, and the next phase with its dates. Use it to draft a client update." },
        direct: async (scope, input) => {
          const row = await load(db, scope.workspaceId, input.project_id);
          liveRecord(row, "project");
          const tasksOn = await tasksReadable(db, scope);
          const p = (await enrich(db, scope.workspaceId, [row], tasksOn, links, scope.principal))[0]!;
          const all = tasksOn ? (await projectTasks(db, scope.workspaceId, [row.id])).get(row.id) ?? [] : [];
          const since = input.since ?? new Date(Date.now() - 7 * 86_400_000).toISOString();
          const horizon = Date.now() + 7 * 86_400_000;
          return {
            project: { ref: p.ref, name: p.name, client: p.client },
            since,
            done: all.filter((t) => t.status === "done" && t.completedAt && Date.parse(t.completedAt) >= Date.parse(since)).map((t) => ({ ref: t.ref, title: t.title, completedAt: t.completedAt! })),
            upcoming: all.filter((t) => t.status === "open").map((t) => ({ t, when: t.plannedAt ?? t.dueAt })).filter((x) => x.when && Date.parse(x.when) <= horizon)
              .map(({ t, when }) => ({ ref: t.ref, title: t.title, when: when! })),
            waiting: all.filter((t) => t.status === "open" && t.waitingOn).map((t) => ({ ref: t.ref, title: t.title, waitingOn: t.waitingOn! })),
            nextPhase: p.currentPhase ? { title: p.currentPhase.title, startDate: p.currentPhase.startDate, dueDate: p.currentPhase.dueDate } : null,
          };
        },
      }),
      defineOp({
        name: "projects_milestone_delete", module: "projects", effect: "write", actors: ["human"], input: MilestoneDeleteInput,
        handler: async ({ tx, scope }, input) => {
          const owner = (await tx.query<{ project_id: string }>("select project_id from project_milestones where workspace_id=$1 and id=$2", [scope.workspaceId, input.milestone_id])).rows[0];
          if (!owner) throw new AppError("NOT_FOUND", "milestone not found");
          await load(tx, scope.workspaceId, owner.project_id, true);
          const tasks = (await tx.query<{ task_id: string }>("select task_id from project_task_phases where workspace_id=$1 and milestone_id=$2", [scope.workspaceId, input.milestone_id])).rows.map((r) => r.task_id);
          const m = (await tx.query<MRow>(`delete from project_milestones where workspace_id=$1 and id=$2 returning ${MCOLS}`, [scope.workspaceId, input.milestone_id])).rows[0];
          if (!m) throw new AppError("NOT_FOUND", "milestone not found");
          await tx.query("update projects set version=version+1, updated_at=now() where workspace_id=$1 and id=$2", [scope.workspaceId, m.project_id]);
          const p = await one(tx, scope, m.project_id);
          return { result: { project: forWrite(p) }, changes: [changesFor(p, "projects.project.updated", { before: { milestone: m.title, removed: { ...m, tasks } } })] };
        },
      }),
      defineOp({
        name: "projects_milestone_restore", module: "projects", effect: "write", actors: ["human"], input: MilestoneRestoreInput,
        handler: async ({ tx, scope }, input) => {
          const cur = await load(tx, scope.workspaceId, input.project_id, true);
          liveRecord(cur, "project");
          // What the removal wrote in the action log, so it is the same phase again: its id, its dates and when it was done.
          const was = (await tx.query<{ removed: MRow & { tasks: string[] } }>(
            "select before->'removed' as removed from actions where workspace_id=$1 and subject=$2 and before->'removed'->>'id'=$3 order by at desc limit 1", [scope.workspaceId, ref(cur.id), input.milestone_id])).rows[0]?.removed;
          if (!was) throw new AppError("NOT_FOUND", "that phase was not removed from this project");
          const r = await tx.query(
            `insert into project_milestones(workspace_id,id,project_id,title,due_date,start_date,bill_amount,bill_currency,position,done_at)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict do nothing`,
            [scope.workspaceId, was.id, cur.id, was.title, was.due_date, was.start_date, was.bill_amount, was.bill_currency, was.position, was.done_at]);
          if (r.rowCount) await tx.query(
            `insert into project_task_phases(workspace_id,project_id,task_id,milestone_id)
             select $1,$2,t.id,$3 from tasks t where t.workspace_id=$1 and t.id = any($4::text[]) and t.deleted_at is null on conflict do nothing`, [scope.workspaceId, cur.id, was.id, was.tasks]);
          await tx.query("update projects set version=version+1, updated_at=now() where workspace_id=$1 and id=$2", [scope.workspaceId, cur.id]);
          const p = await one(tx, scope, cur.id);
          return { result: { project: forWrite(p) }, changes: [changesFor(p, "projects.project.updated", { after: { milestone: was.title } })] };
        },
      }),
      defineOp({
        name: "projects_delete", module: "projects", effect: "write", actors: ["human", "agent"], input: ProjectDeleteInput,
        tool: { description: "Move a project to trash for 30 days. Its linked tasks stay. Only when the person asks." },
        handler: async ({ tx, scope }, input) => {
          const cur = await load(tx, scope.workspaceId, input.project_id, true);
          liveRecord(cur, "project");
          sameVersion(cur, input.expected_version, "project");
          await tx.query("update projects set deleted_at=now(), version=version+1, updated_at=now() where workspace_id=$1 and id=$2", [scope.workspaceId, cur.id]);
          const p = await one(tx, scope, cur.id);
          return { result: { project: forWrite(p) }, changes: [changesFor(p, "projects.project.deleted", { before: { version: cur.version } })] };
        },
      }),
      defineOp({
        name: "projects_restore", module: "projects", effect: "write", actors: ["human", "agent"], input: ProjectRestoreInput,
        tool: { description: "Restore a project from trash. Needs its current version." },
        handler: async ({ tx, scope }, input) => {
          const cur = await load(tx, scope.workspaceId, input.project_id, true);
          if (!cur) throw new AppError("NOT_FOUND", "project not found");
          inTrash(cur, "project");
          sameVersion(cur, input.expected_version, "project");
          await tx.query("update projects set deleted_at=null, version=version+1, updated_at=now() where workspace_id=$1 and id=$2", [scope.workspaceId, cur.id]);
          const p = await one(tx, scope, cur.id);
          return { result: { project: forWrite(p) }, changes: [changesFor(p, "projects.project.restored", { before: { version: cur.version } })] };
        },
      }),
    ],
    // Targets and open milestones for the calendar's dates layer and workspace_dates (spec 2026-12-01 §3.3).
    dated: async (q, ws, from, to) => {
      const r = await q.query<{ ref: string; title: string; date: string; kind: string }>(
        `select 'projects:project:'||p.id as ref, p.name as title, to_char(p.target_date,'YYYY-MM-DD') as date, 'target' as kind from projects p
          where p.workspace_id=$1 and p.deleted_at is null and p.status in ('planned','active','on_hold') and p.target_date >= (select ($2::timestamptz at time zone w.timezone)::date from workspaces w where w.id=$1) and p.target_date < (select ($3::timestamptz at time zone w.timezone)::date from workspaces w where w.id=$1)
         union all
         select 'projects:project:'||p.id, p.name||': '||m.title, to_char(m.due_date,'YYYY-MM-DD'), 'milestone' from project_milestones m
           join projects p on p.workspace_id=m.workspace_id and p.id=m.project_id
          where m.workspace_id=$1 and p.deleted_at is null and m.done_at is null and p.status in ('planned','active','on_hold') and m.due_date >= (select ($2::timestamptz at time zone w.timezone)::date from workspaces w where w.id=$1) and m.due_date < (select ($3::timestamptz at time zone w.timezone)::date from workspaces w where w.id=$1)
         order by 3 limit 200`, [ws, from, to]);
      return r.rows;
    },
    resolveRef: async (q: Db | Tx, ws, type, id, principal) => {
      if (type !== "project") return null;
      const row = await load(q, ws, id);
      if (!row || row.deleted_at) return null;
      const p = (await enrich(q, ws, [row], await moduleReadable(q, ws, tasksManifest, principal), links, principal))[0]!;
      const done = p.milestones.filter((m) => m.doneAt).length;
      const summary = [p.status.replace("_", " "), p.signal.level === "at_risk" || p.signal.level === "off_track" ? `${p.signal.level.replace("_", " ")}: ${p.signal.reasons[0]}` : null,
        p.milestones.length ? `${done}/${p.milestones.length} phases` : null, p.targetDate ? `target ${p.targetDate}` : null].filter(Boolean).join(" · ");
      return { ref: p.ref, title: p.name, summary, record: p };
    },
    search: async (q, ws, query, limit) => {
      const r = await q.query<{ id: string; name: string; summary: string | null; updated_at: string }>(
        `select id, name, summary, updated_at from projects where workspace_id=$1 and deleted_at is null
           and (search @@ websearch_to_tsquery('simple', $2) or name ilike '%' || $2 || '%')
         order by ts_rank(search, websearch_to_tsquery('simple', $2)) desc, updated_at desc limit $3`, [ws, query, limit]);
      return r.rows.map((x) => ({ ref: `projects:project:${x.id}`, title: x.name, snippet: x.summary ? x.summary.slice(0, 160) : null, updatedAt: x.updated_at }));
    },
  };
}
