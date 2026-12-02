import { createContext, useContext, useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowDown, ArrowLeft, ArrowUp, Check, ChevronDown, FolderKanban, Pencil, Plus, RotateCcw, Trash2, TriangleAlert, X } from "lucide-react";
import type { Milestone, OpMap, PhaseMove, PlanTask, PlanTaskMove, Project, ProjectPlan, ProjectStatus, Task } from "@dayline/contracts";
import { StatusPill, type StatusRole } from "../components/StatusPill";
import { Alert, Button, DayGrid, EmptyState, Field, Input, PhaseTrack, SegmentedTabs, Textarea, cn, listCardClass, toast } from "@dayline/ui";
import { api, ApiError } from "../lib/api";
import { newKey } from "../lib/key";
import { addDays, dateText, dueText, localDate, relative } from "../lib/time";
import { createdToast, trashedToast } from "../lib/created";
import { NewMenu } from "../components/NewMenu";
import { ProjectTiles, phasesOf } from "../components/RecordWidgets";
import { ProjectTimeline } from "../components/ProjectTimeline";
import { useCompanies } from "../components/StagedCreate";
import { useSession } from "../lib/session";
import { useModules } from "../lib/modules";
import { useMedia } from "../lib/media";
import { contextOf, linkedOf } from "../lib/context";
import { moveTasks } from "../lib/plan-apply";
import { ConfirmButton } from "../components/ConfirmButton";
import { AgentRunLine } from "../components/AgentState";
import { LinkPicker } from "../components/LinkPicker";
import { LinkedRecords, ModuleOff } from "../components/LinkedRecords";
import { TaskRow } from "../components/TaskRow";
import { RecordActivityPanel, RecordAgentActions } from "../components/RecordAssist";

const STATUS: Record<ProjectStatus, string> = { planned: "Planned", active: "Active", on_hold: "On hold", done: "Done", cancelled: "Cancelled" };
/** Active is under way (info), done is done (ok); planned, on hold and cancelled are parked (spec 2026-11-30 §8). */
const STATUS_ROLE: Record<ProjectStatus, StatusRole> = { planned: "neutral", active: "info", on_hold: "neutral", done: "ok", cancelled: "neutral" };
/** The signal as a pill only when it is not on track (spec 2026-12-01 §3.2). */
const SIGNAL: Partial<Record<Project["signal"]["level"], { label: string; role: StatusRole }>> = {
  at_risk: { label: "At risk", role: "warn" }, off_track: { label: "Off track", role: "danger" }, paused: { label: "Paused", role: "neutral" },
};
const ORDER: ProjectStatus[] = ["active", "planned", "on_hold", "done", "cancelled"];
type MilestoneOp = "projects_milestone_add" | "projects_milestone_update" | "projects_milestone_delete";
type MilestoneBody = OpMap[MilestoneOp]["input"] extends infer I ? (I extends unknown ? Omit<I, "idempotency_key"> : never) : never;
type Preview = { target: string; version: number; phase_moves: PhaseMove[]; task_moves: PlanTaskMove[] };
const VIEW = "dayline.projects.view";
const readView = (): "list" | "timeline" => { try { return localStorage.getItem(VIEW) === "timeline" ? "timeline" : "list"; } catch { return "list"; } };

/** The project's tasks as full records, read once for the pane, so each row is the shared task row. */
const TasksById = createContext<Map<string, Task>>(new Map());

/** Projects (ADR-043, spec 2026-12-01 §3.2): a list by status or a timeline, and a project beside it with its plan. */
export function ProjectsScreen() {
  const { on, loading } = useModules();
  if (loading) return null;
  if (!on("projects")) return <ModuleOff title="Projects" />;
  return <ProjectsScreenPage />;
}

function ProjectsScreenPage() {
  const { ws } = useSession();
  const qc = useQueryClient();
  const search = useSearch({ from: "/projects" });
  const nav = useNavigate({ from: "/projects" });
  const phone = useMedia("(max-width: 767px)");
  const [inTrash, setInTrash] = useState(false);
  const [view, setView] = useState(readView);
  const list = useQuery({ queryKey: ["projects", ws.id, "list", inTrash], queryFn: () => api.op(ws.id, "projects_list", { in_trash: inTrash || undefined, limit: 100 }) });
  const restore = useMutation({
    mutationFn: (p: Project) => api.op(ws.id, "projects_restore", { project_id: p.id, expected_version: p.version, idempotency_key: newKey() }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["projects", ws.id] }),
  });
  const items = list.data?.items ?? [];
  const selected = search.project ?? null;
  const today = localDate(ws.timezone);
  // A shared axis can't be read on a phone: there the list's own tracks do the job.
  const timeline = view === "timeline" && !phone && !inTrash;
  const open = (id: string) => nav({ search: { project: id }, replace: true });
  return (
    <>
      <header className="page-head">
        <h1>{inTrash ? "Trash" : "Projects"}</h1>
        {!inTrash && !phone && (
          <div className="tools">
            <SegmentedTabs label="Projects view" idPrefix="proj-view" value={view} items={[{ value: "list", label: "List" }, { value: "timeline", label: "Timeline" }]}
              onChange={(v) => { setView(v); try { localStorage.setItem(VIEW, v); } catch { /* private window: this visit only */ } }} />
          </div>
        )}
        {!inTrash && <div className="new"><NewMenu start="project" /></div>}
      </header>
      <div className="page-body">
        <div className={cn("inbox", timeline && "is-wide")}>
          <div className={"list-col flex flex-col gap-3" + (selected ? " has-detail" : "")}>
            {restore.error && <Alert variant="error">Couldn't restore it: {(restore.error as Error).message}</Alert>}
            {inTrash && (
              <button type="button" onClick={() => setInTrash(false)} className="inline-flex min-h-9 items-center gap-1.5 self-start text-sm font-semibold text-ink-muted hover:text-ink"><ArrowLeft size={16} aria-hidden />Back to projects</button>
            )}
            {list.isError ? <Alert variant="error">Couldn't load projects: {(list.error as Error).message}</Alert> : !list.isLoading && items.length === 0 ? (
              inTrash ? <EmptyState>Trash is empty.</EmptyState> : <DayGrid><EmptyState>No projects yet. Start one with New project, or ask your agent to plan one.</EmptyState></DayGrid>
            ) : inTrash ? (
              items.map((p) => (
                <div key={p.id} className="flex items-center justify-between gap-3 rounded-[12px] bg-panel px-3 py-2.5">
                  <div className="min-w-0"><div className="font-medium text-ink-muted line-through">{p.name}</div>{p.deletedAt && <div className="text-xs text-ink-faint">Deleted {relative(p.deletedAt)}</div>}</div>
                  <Button size="sm" onClick={() => restore.mutate(p)} disabled={restore.isPending}><RotateCcw size={13} aria-hidden />Restore</Button>
                </div>
              ))
            ) : timeline ? (
              <ProjectTimeline projects={items} today={today} onOpen={open} />
            ) : (
              ORDER.map((st) => {
                const group = items.filter((p) => p.status === st);
                if (!group.length) return null;
                return (
                  <section key={st} aria-label={STATUS[st]} className="flex flex-col gap-2">
                    <h2 className="m-0 text-[12.5px] font-semibold text-ink-muted">{STATUS[st]} <span className="font-normal text-ink-faint">{group.length}</span></h2>
                    {group.map((p) => <ProjectRow key={p.id} p={p} today={today} selected={selected === p.id} onOpen={() => open(p.id)} />)}
                  </section>
                );
              })
            )}
            {!inTrash && <button type="button" onClick={() => setInTrash(true)} className="inline-flex min-h-9 items-center gap-1.5 self-start text-sm font-medium text-ink-muted hover:text-ink"><Trash2 size={14} aria-hidden />Trash</button>}
          </div>
          <div className={"detail-wrap" + (selected ? "" : " hidden-mobile")}>
            {selected && (
              <>
                <button type="button" className="back-narrow mb-2 min-h-11 items-center gap-1.5 text-sm font-semibold text-ink-muted" onClick={() => nav({ search: { project: undefined }, replace: true })}><ArrowLeft size={16} aria-hidden />Projects</button>
                <ProjectPane key={selected} id={selected} onClosed={() => nav({ search: { project: undefined }, replace: true })} />
              </>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

/** One project in the list: its name and target, its phase track, the signal when not on track, client and what is next. */
function ProjectRow({ p, today, selected, onOpen }: { p: Project; today: string; selected: boolean; onOpen: () => void }) {
  const { ws } = useSession();
  const track = phasesOf(p, today);
  const pill = SIGNAL[p.signal.level];
  const next = p.status === "done" || p.status === "cancelled" ? null : p.nextTask ? `Next: ${p.nextTask.title}${p.nextTask.dueAt ? ` · ${dueText(p.nextTask.dueAt, p.nextTask.dueAllDay, ws.timezone)}` : ""}` : p.currentPhase ? `Now: ${p.currentPhase.title}` : null;
  return (
    <button type="button" aria-current={selected || undefined} onClick={onOpen} className={cn(listCardClass({ selected }), "flex w-full flex-col gap-1.5 text-left")}>
      <span className="flex w-full items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-medium">{p.name}</span>
        {pill && <StatusPill role={pill.role}>{pill.label}</StatusPill>}
        {p.targetDate && <span className="shrink-0 text-xs tabular-nums text-ink-muted">{dateText(p.targetDate)}</span>}
      </span>
      {track && <PhaseTrack phases={track.phases} marks={p.targetDate ? [{ label: "Target", date: p.targetDate }] : []} today={today} className="w-full" />}
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-muted">
        {p.client && <span className="font-medium">{p.client.title}</span>}
        {pill && p.signal.reasons[0] && <span>{p.signal.reasons[0]}</span>}
        {next && <span className="truncate">{next}</span>}
      </span>
    </button>
  );
}

const BUCKETS = [["overdue", "Overdue"], ["week", "This week"], ["next", "Next week"], ["later", "Later"], ["none", "No date"]] as const;

function ProjectPane({ id, onClosed }: { id: string; onClosed: () => void }) {
  const { ws } = useSession();
  const { on } = useModules();
  const qc = useQueryClient();
  const ref = `projects:project:${id}`;
  const ctx = useQuery({ queryKey: ["projects", ws.id, "one", id], queryFn: () => contextOf(ws.id, "projects:project", id) });
  const planQ = useQuery({ queryKey: ["projects", ws.id, "plan", id], queryFn: () => api.op(ws.id, "projects_plan", { project_id: id }) });
  const tasksQ = useQuery({ queryKey: ["tasks", ws.id, "linked", ref], enabled: on("tasks"), queryFn: () => api.op(ws.id, "tasks_list", { linked_to: ref, include_cancelled: true, limit: 100 }) });
  const byId = new Map((tasksQ.data?.tasks ?? []).map((t) => [t.id, t]));
  const plan = planQ.data;
  const p = plan?.project;
  const invalidate = () => { qc.invalidateQueries({ queryKey: ["projects", ws.id] }); qc.invalidateQueries({ queryKey: ["tasks", ws.id] }); };
  const [editing, setEditing] = useState(false);
  const [byDate, setByDate] = useState(false);
  const [reorder, setReorder] = useState(false);
  // Reorder by keyboard (Fable review): the arrow pressed keeps focus once the plan is read again, and the move is said.
  const moved = useRef<{ id: string; dir: -1 | 1 } | null>(null);
  const [said, setSaid] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const op = (name: MilestoneOp) => useMutation({ mutationFn: (body: MilestoneBody) => api.op(ws.id, name, { ...body, idempotency_key: newKey() }), onSettled: invalidate });
  const addM = op("projects_milestone_add");
  const updM = op("projects_milestone_update");
  const delM = op("projects_milestone_delete");
  const remove = useMutation({ mutationFn: () => api.op(ws.id, "projects_delete", { project_id: id, expected_version: p!.version, idempotency_key: newKey() }), onSuccess: (res) => {
    qc.removeQueries({ queryKey: ["projects", ws.id, "plan", id] }); qc.removeQueries({ queryKey: ["projects", ws.id, "one", id] }); onClosed(); invalidate();
    trashedToast(`"${res.project.name}" moved to trash`, () => api.op(ws.id, "projects_restore", { project_id: id, expected_version: res.project.version, idempotency_key: newKey() }), invalidate);
  } });

  /** Remove a phase, with Undo: made again with its dates, amount and state, in its place, with its tasks back in it. */
  const removePhase = async (m: Milestone) => {
    if (!plan) return;
    const ids = (plan.phases.find((x) => x.phase.id === m.id)?.tasks ?? []).map((t) => t.id);
    const order = plan.phases.map((x) => x.phase.id);
    try { await delM.mutateAsync({ milestone_id: m.id }); } catch { return; } // its error shows on the page
    trashedToast(`"${m.title}" removed`, async () => {
      const r = await api.op(ws.id, "projects_milestone_add", { project_id: id, title: m.title, start_date: m.startDate, due_date: m.dueDate,
        ...(m.billAmount ? { bill_amount: m.billAmount, bill_currency: m.billCurrency } : {}), idempotency_key: newKey() });
      if (ids.length) await api.op(ws.id, "projects_phase_assign", { project_id: id, milestone_id: r.milestone_id, task_ids: ids, idempotency_key: newKey() });
      const at = order.indexOf(m.id);
      await api.op(ws.id, "projects_milestone_update", { milestone_id: r.milestone_id, ...(m.doneAt ? { done: true } : {}), ...(at >= 0 && at < order.length - 1 ? { position: at } : {}), idempotency_key: newKey() });
    }, invalidate);
  };

  /** Complete a phase; its open tasks go to the next one with Undo (P3: an offer kept as a move with Undo, never a gate). */
  const completePhase = async (m: Milestone) => {
    if (!plan) return;
    const openIds = (plan.phases.find((x) => x.phase.id === m.id)?.tasks ?? []).filter((t) => t.status === "open").map((t) => t.id);
    let r: OpMap["projects_milestone_update"]["output"];
    try { r = await api.op(ws.id, "projects_milestone_update", { milestone_id: m.id, done: true, idempotency_key: newKey() }); }
    catch (e) { toast.error(`Couldn't complete ${m.title}: ${(e as Error).message}`); invalidate(); return; }
    try {
      const next = r.next_milestone_id ? plan.phases.find((x) => x.phase.id === r.next_milestone_id)?.phase : null;
      if (next && openIds.length) {
        await api.op(ws.id, "projects_phase_assign", { project_id: id, milestone_id: next.id, task_ids: openIds, idempotency_key: newKey() });
        toast(`${openIds.length} open ${openIds.length === 1 ? "task" : "tasks"} moved to ${next.title}`, {
          duration: 5000,
          action: { label: "Undo", onClick: () => void api.op(ws.id, "projects_milestone_update", { milestone_id: m.id, done: false, idempotency_key: newKey() })
            .then(() => api.op(ws.id, "projects_phase_assign", { project_id: id, milestone_id: m.id, task_ids: openIds, idempotency_key: newKey() }))
            .then(invalidate).catch((e: Error) => toast.error(`Couldn't undo: ${e.message}`)) },
        });
      }
    } catch (e) { toast.error(`${m.title} is complete, but its open tasks didn't move: ${(e as Error).message}`); }
    invalidate();
  };
  useEffect(() => {
    const m = moved.current;
    if (!m || !plan || planQ.isFetching || updM.isPending) return;
    moved.current = null;
    const at = plan.phases.findIndex((x) => x.phase.id === m.id);
    if (at < 0) return;
    setSaid(`${plan.phases[at]!.phase.title} is phase ${at + 1} of ${plan.phases.length}`);
    const own = document.querySelector<HTMLButtonElement>(`[data-move="${m.id}:${m.dir}"]`);
    (own && !own.disabled ? own : document.querySelector<HTMLButtonElement>(`[data-move="${m.id}:${-m.dir}"]`))?.focus();
  }, [plan, planQ.isFetching, updM.isPending]);
  // The last open task of the current phase done: offer to complete the phase (P3).
  const before = useRef(new Map<string, { open: number; done: number }>());
  // A task ticked or changed here (TaskRow refreshes only the tasks queries): read the plan and the list again.
  const tasksAt = useRef(0);
  useEffect(() => {
    const at = tasksQ.dataUpdatedAt;
    if (tasksAt.current && at !== tasksAt.current) void qc.invalidateQueries({ queryKey: ["projects", ws.id] });
    tasksAt.current = at;
  }, [tasksQ.dataUpdatedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!plan) return;
    const cur = plan.project.currentPhase;
    for (const { phase, tasks } of plan.phases) {
      const open = tasks.filter((t) => t.status === "open").length, done = tasks.filter((t) => t.status === "done").length;
      const was = before.current.get(phase.id);
      if (phase.id === cur?.id && was && was.open > 0 && open === 0 && done > was.done) {
        toast(`${phase.title} is finished`, { duration: 8000, action: { label: "Complete phase", onClick: () => void completePhase(phase) } });
      }
      before.current.set(phase.id, { open, done });
    }
  }, [plan]); // eslint-disable-line react-hooks/exhaustive-deps

  if (planQ.isLoading) return <article className="detail" aria-busy="true" />;
  if (planQ.isError) return <article className="detail">{planQ.error instanceof ApiError && planQ.error.code === "NOT_FOUND" ? <EmptyState>This project isn't here any more. It may be in trash.</EmptyState> : <Alert variant="error">Couldn't load this project: {(planQ.error as Error).message}</Alert>}</article>;
  if (!p || !plan) return null;
  const err = addM.error ?? updM.error ?? delM.error ?? remove.error;
  const pill = SIGNAL[p.signal.level];
  const phases = plan.phases.map((x) => x.phase);
  return (
    <TasksById.Provider value={byId}>
    <article className="detail flex flex-col gap-5" aria-label={p.name}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 basis-56 items-center gap-2.5">
          <FolderKanban size={18} aria-hidden className="shrink-0 text-ink-muted" />
          <h2 className="m-0 min-w-0 text-[20px] font-bold tracking-[-0.02em] [overflow-wrap:anywhere]">{p.name}</h2>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <LinkPicker from={ref} modules={["tasks", "notes", "inbox", "calendar", "crm", "finance"]} exclude={new Set(linkedOf(ctx.data).map((l) => l.ref))} panelId={`project-link-${id}`} onLinked={invalidate} />
          <Button size="sm" onClick={() => setEditing((e) => !e)} aria-pressed={editing}><Pencil size={14} aria-hidden />Edit</Button>
          <ConfirmButton label="Delete" align="end" disabled={remove.isPending} question={`Move "${p.name}" to trash? Its tasks stay. You can restore it for 30 days.`} onConfirm={() => remove.mutate()} />
        </div>
      </div>
      <AgentRunLine refStr={ref} from="project" />
      {err && <Alert variant="error">{(err as Error).message}</Alert>}
      {!editing && <ProjectTiles p={p} tz={ws.timezone} />}
      {/* The reasons, as the signal gives them: the person and the agent read the same words (P2). */}
      {pill && p.signal.reasons.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label={`Why it is ${pill.label.toLowerCase()}`}>
          {p.signal.reasons.map((r) => <li key={r} className="flex items-start gap-2 text-sm"><TriangleAlert size={14} aria-hidden className={cn("mt-0.5 shrink-0", p.signal.level === "off_track" ? "text-danger-ink" : "text-warn")} />{r}</li>)}
        </ul>
      )}
      <RecordAgentActions refStr={ref} title={p.name} />
      {editing ? (
        <ProjectForm p={p} onDone={(moved) => { setEditing(false); if (moved) setPreview(moved); invalidate(); }} onCancel={() => setEditing(false)} />
      ) : (
        <dl className="m-0 grid grid-cols-[repeat(auto-fill,minmax(140px,1fr))] gap-x-4 gap-y-3">
          <Fact label="Status"><StatusPill role={STATUS_ROLE[p.status]}>{STATUS[p.status]}</StatusPill></Fact>
          {p.client && <Fact label="Client">{p.client.title}</Fact>}
          {p.startDate && <Fact label="Start">{dateText(p.startDate)}</Fact>}
          {p.targetDate && <Fact label="Target">{dateText(p.targetDate)}</Fact>}
        </dl>
      )}
      {preview && p.targetDate && <ReschedulePreview projectId={id} version={p.version} current={p.targetDate} preview={preview} onDone={() => { setPreview(null); invalidate(); }} />}
      {!editing && p.summary && <p className="m-0 whitespace-pre-wrap text-sm text-ink-muted">{p.summary}</p>}

      <section aria-label="Plan" className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="m-0 text-[12.5px] font-semibold text-ink-muted">Plan</h3>
          <div className="flex flex-wrap items-center gap-2">
            {/* Reorder swaps each phase's controls for Up and Down (spec 2026-12-02 §2b): a mouse, a finger and a keyboard alike. */}
            {!byDate && plan.phases.length >= 2 && <Button type="button" size="sm" variant="ghost" aria-pressed={reorder} onClick={() => setReorder((r) => !r)}>{reorder ? "Done" : "Reorder"}</Button>}
            {on("tasks") && <SegmentedTabs label="Group tasks" idPrefix={`plan-${id}`} value={byDate ? "date" : "phase"} items={[{ value: "phase", label: "By phase" }, { value: "date", label: "By date" }]} onChange={(v) => { setByDate(v === "date"); setReorder(false); }} />}
          </div>
        </div>
        {byDate ? <ByDate plan={plan} onChanged={invalidate} /> : (
          <>
            {reorder && <p className="sr-only" aria-live="polite">{said}</p>}
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {plan.phases.map(({ phase, tasks }, idx) => (
                <PhaseBlock key={phase.id} projectId={id} projectRef={ref} phase={phase} tasks={tasks} phases={phases} current={p.currentPhase?.id === phase.id}
                  move={reorder ? { first: idx === 0, last: idx === plan.phases.length - 1, go: (d) => {
                    if (updM.isPending || planQ.isFetching) return;
                    moved.current = { id: phase.id, dir: d };
                    updM.mutate({ milestone_id: phase.id, position: idx + d });
                  } } : undefined}
                  busy={updM.isPending || delM.isPending} onComplete={() => void completePhase(phase)} onReopen={() => updM.mutate({ milestone_id: phase.id, done: false })}
                  onRemove={() => void removePhase(phase)} onChanged={invalidate} />
              ))}
            </ul>
            {on("tasks") && plan.unphased.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-semibold text-ink-faint">{phases.length ? "In no phase" : "Tasks"}</span>
                {plan.unphased.map((t) => <PlanTaskRow key={t.id} t={t} projectId={id} phases={phases} onChanged={invalidate} />)}
              </div>
            )}
            <AddPhase onAdd={(title, start, due) => addM.mutate({ project_id: id, title, start_date: start || null, due_date: due || null })} busy={addM.isPending} />
          </>
        )}
        {on("tasks") && <AddTask projectId={id} projectRef={ref} phaseId={null} label="Add a task to this project" onAdded={invalidate} />}
      </section>
      <LinkedRecords linked={linkedOf(ctx.data)} hide={(r) => r.startsWith("tasks:task:")} />
      <RecordActivityPanel refStr={ref} />
    </article>
    </TasksById.Provider>
  );
}

/** One phase: complete it, see its dates and progress, and unfold it in place to its tasks. */
function PhaseBlock({ projectId, projectRef, phase, tasks, phases, current, busy, move, onComplete, onReopen, onRemove, onChanged }: {
  projectId: string; projectRef: string; phase: Milestone; tasks: PlanTask[]; phases: Milestone[]; current: boolean; busy: boolean;
  /** Reorder mode: Up and Down in place of the dates, count, chevron and Remove. */
  move?: { first: boolean; last: boolean; go: (d: -1 | 1) => void };
  onComplete: () => void; onReopen: () => void; onRemove: () => void; onChanged: () => void;
}) {
  const { on } = useModules();
  const [open, setOpen] = useState(current);
  const dates = phase.startDate && phase.dueDate ? `${dateText(phase.startDate)} – ${dateText(phase.dueDate)}` : phase.dueDate ? dateText(phase.dueDate) : null;
  const count = phase.tasks && phase.tasks.open + phase.tasks.done > 0 ? `${phase.tasks.done}/${phase.tasks.open + phase.tasks.done}` : null;
  return (
    <li className={cn("rounded-[12px]", open && on("tasks") && "bg-panel-sunk")}>
      <div className="group/phase flex items-center gap-2.5 rounded-[12px] px-1.5 py-1 hover:bg-panel-sunk">
        <button type="button" role="checkbox" aria-checked={!!phase.doneAt} aria-label={phase.doneAt ? `Reopen "${phase.title}"` : `Complete "${phase.title}"`} disabled={busy}
          onClick={() => (phase.doneAt ? onReopen() : onComplete())}
          className={cn("relative grid size-[18px] shrink-0 place-items-center rounded-full border transition-colors before:absolute before:-inset-3 before:content-['']", phase.doneAt ? "border-ink bg-ink text-on-primary" : "border-ink-faint bg-card text-transparent hover:border-ink-muted")}>
          <Check size={11} strokeWidth={3} aria-hidden />
        </button>
        {move ? (
          <>
            <span className={cn("min-w-0 flex-1 truncate text-sm font-medium", phase.doneAt && "text-ink-faint line-through")}>{phase.title}</span>
            <Button type="button" variant="ghost" size="icon-sm" className="size-8" data-move={`${phase.id}:-1`} aria-label={`Move "${phase.title}" up`} disabled={move.first} onClick={() => move.go(-1)}><ArrowUp size={15} aria-hidden /></Button>
            <Button type="button" variant="ghost" size="icon-sm" className="size-8" data-move={`${phase.id}:1`} aria-label={`Move "${phase.title}" down`} disabled={move.last} onClick={() => move.go(1)}><ArrowDown size={15} aria-hidden /></Button>
          </>
        ) : (<>
        <button type="button" aria-expanded={on("tasks") ? open : undefined} onClick={() => setOpen((o) => !o)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
          <span className={cn("min-w-0 flex-1 truncate text-sm font-medium", phase.doneAt && "text-ink-faint line-through")}>{phase.title}{current && <span className="sr-only"> (current phase)</span>}</span>
          {dates && <span className="shrink-0 text-xs tabular-nums text-ink-muted">{dates}</span>}
          {count && <span className="shrink-0 text-xs tabular-nums text-ink-faint" aria-label={`${phase.tasks!.done} of ${phase.tasks!.open + phase.tasks!.done} tasks done`}>{count}</span>}
          {on("tasks") && <ChevronDown size={14} aria-hidden className={cn("shrink-0 text-ink-faint transition-transform", !open && "-rotate-90")} />}
        </button>
        <ConfirmButton label={`Remove phase "${phase.title}"`} align="end" disabled={busy} confirmLabel="Remove"
          question={`Remove "${phase.title}"? ${phase.tasks && phase.tasks.open + phase.tasks.done ? "Its tasks stay in the project, in no phase." : "It has no tasks."}`}
          onConfirm={onRemove}
          triggerClassName="grid size-8 place-items-center rounded-full text-ink-faint hover:bg-panel-sunk hover:text-ink [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/phase:opacity-100 focus-visible:opacity-100 [@media(hover:hover)]:group-focus-within/phase:opacity-100"
          trigger={<X size={14} aria-hidden />} />
        </>)}
      </div>
      {open && !move && on("tasks") && (
        <div className="flex flex-col gap-1.5 px-1.5 pb-2 pt-1">
          {tasks.length === 0 && <span className="px-1 text-xs text-ink-faint">No tasks in this phase yet.</span>}
          {tasks.map((t) => <PlanTaskRow key={t.id} t={t} projectId={projectId} phases={phases} onChanged={onChanged} />)}
          <AddTask projectId={projectId} projectRef={projectRef} phaseId={phase.id} label={`Add a task to ${phase.title}`} onAdded={onChanged} />
        </div>
      )}
    </li>
  );
}

/** A task in the plan: the shared task row, and which phase it sits in. */
function PlanTaskRow({ t, projectId, phases, onChanged }: { t: PlanTask; projectId: string; phases: Milestone[]; onChanged: () => void }) {
  const { ws } = useSession();
  const task = useContext(TasksById).get(t.id);
  const move = useMutation({
    mutationFn: (milestone_id: string | null) => api.op(ws.id, "projects_phase_assign", { project_id: projectId, milestone_id, task_ids: [t.id], idempotency_key: newKey() }),
    onSettled: onChanged,
  });
  return (
    <div className="flex items-start gap-1.5">
      <div className="min-w-0 flex-1">{task ? <TaskRow task={task} boxed /> : <div className="px-3 py-2.5 text-sm">{t.title}</div>}</div>
      {phases.length > 0 && (
        <select aria-label={`Phase of ${t.title}`} value={t.milestoneId ?? ""} disabled={move.isPending} onChange={(e) => move.mutate(e.target.value || null)}
          className="mt-2 h-8 max-w-[9rem] shrink-0 rounded-full bg-transparent px-2 text-xs text-ink-muted hover:bg-panel-sunk">
          <option value="">No phase</option>
          {phases.map((m) => <option key={m.id} value={m.id}>{m.title}</option>)}
        </select>
      )}
    </div>
  );
}

/** Open tasks by when they are due (P7): overdue, this week, next week, later, no date; then how many are done. */
function ByDate({ plan, onChanged }: { plan: ProjectPlan; onChanged: () => void }) {
  const { ws } = useSession();
  const today = localDate(ws.timezone);
  const all = [...plan.phases.flatMap((x) => x.tasks), ...plan.unphased];
  const bucket = (t: PlanTask) => {
    if (!t.dueAt) return "none";
    const d = localDate(ws.timezone, Date.parse(t.dueAt));
    return d < today ? "overdue" : d <= addDays(today, 7) ? "week" : d <= addDays(today, 14) ? "next" : "later";
  };
  const open = all.filter((t) => t.status === "open");
  const done = all.filter((t) => t.status === "done").length;
  return (
    <div className="flex flex-col gap-3">
      {BUCKETS.map(([key, label]) => {
        const group = open.filter((t) => bucket(t) === key);
        if (!group.length) return null;
        return (
          <div key={key} className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold text-ink-faint">{label} <span className="font-normal tabular-nums">{group.length}</span></span>
            {group.map((t) => <PlanTaskRow key={t.id} t={t} projectId={plan.project.id} phases={plan.phases.map((x) => x.phase)} onChanged={onChanged} />)}
          </div>
        );
      })}
      {!open.length && <span className="text-sm text-ink-faint">No open tasks.</span>}
      {done > 0 && <span className="text-xs text-ink-faint">{done} done</span>}
    </div>
  );
}

function AddPhase({ onAdd, busy }: { onAdd: (title: string, start: string, due: string) => void; busy: boolean }) {
  const id = useId();
  const [title, setTitle] = useState(""), [start, setStart] = useState(""), [due, setDue] = useState("");
  const ok = !!title.trim() && (!start || !due || start <= due);
  return (
    <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (ok && !busy) { onAdd(title.trim(), start, due); setTitle(""); setStart(""); setDue(""); } }}>
      <Input aria-label="New phase" placeholder="Add a phase" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} className="h-9 min-w-0 flex-1 basis-40" />
      <Input id={`${id}-s`} aria-label="Phase starts" type="date" value={start} onChange={(e) => setStart(e.target.value)} className="h-9 w-[9.5rem]" />
      <Input id={`${id}-d`} aria-label="Phase ends" type="date" value={due} onChange={(e) => setDue(e.target.value)} className="h-9 w-[9.5rem]" />
      <Button type="submit" size="sm" className="h-9" disabled={!ok || busy}><Plus size={14} aria-hidden />Add</Button>
    </form>
  );
}

function AddTask({ projectId, projectRef, phaseId, label, onAdded }: { projectId: string; projectRef: string; phaseId: string | null; label: string; onAdded: () => void }) {
  const { ws } = useSession();
  const [title, setTitle] = useState("");
  const add = useMutation({
    mutationFn: async () => {
      const r = await api.op(ws.id, "tasks_create", { title: title.trim(), links: [{ ref: projectRef, kind: "about" }], idempotency_key: newKey() });
      if (phaseId) await api.op(ws.id, "projects_phase_assign", { project_id: projectId, milestone_id: phaseId, task_ids: [r.task.id], idempotency_key: newKey() });
      return r;
    },
    onSuccess: (r) => { setTitle(""); onAdded(); createdToast(ws.id, "Task added", { kind: "task", id: r.task.id, version: r.task.version }, onAdded); },
  });
  return (
    <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (title.trim() && !add.isPending) add.mutate(); }}>
      <Input aria-label={label} placeholder={label} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} className="h-9" />
      <Button type="submit" size="sm" className="h-9" disabled={!title.trim() || add.isPending}><Plus size={14} aria-hidden />Add</Button>
    </form>
  );
}

/**
 * The target moved: the plan's moves on the same card before anything else changes (P5), with "Move the plan" and
 * "Keep dates". Moving applies the phases on the server and the task moves through Tasks, each with its key.
 */
function ReschedulePreview({ projectId, version, current, preview, onDone }: { projectId: string; version: number; current: string; preview: Preview; onDone: () => void }) {
  const { ws } = useSession();
  // The project as it is now: a phase added meanwhile changes its version, and the server works the moves out again.
  const move = useMutation({
    mutationFn: async () => {
      const r = await api.op(ws.id, "projects_reschedule", { project_id: projectId, expected_version: version, target_date: preview.target, apply: true, idempotency_key: newKey() });
      // The target and phases moved; a task that changed meanwhile is said, and the card still closes (Fable review, 2).
      const left = await moveTasks(ws.id, r.task_moves);
      if (left.length) toast.error(`The plan moved, but ${left.length === 1 ? "one task" : `${left.length} tasks`} changed meanwhile and kept ${left.length === 1 ? "its date" : "their dates"}: ${left.map((m) => `${m.title} (was going to ${dateText(m.due_at.length > 10 ? localDate(ws.timezone, Date.parse(m.due_at)) : m.due_at)})`).join(", ")}`, { duration: 15_000 });
    },
    onSuccess: onDone,
  });
  const keep = useMutation({
    mutationFn: () => api.op(ws.id, "projects_update", { project_id: projectId, expected_version: version, target_date: preview.target, idempotency_key: newKey() }),
    onSuccess: onDone,
  });
  const n = preview.phase_moves.length, t = preview.task_moves.length;
  return (
    <section aria-label="Move the plan?" className="flex flex-col gap-2.5 rounded-[14px] bg-panel-sunk p-3.5">
      <span className="text-sm font-semibold">Move the target to {dateText(preview.target)}?</span>
      <span className="text-sm text-ink-muted">{[n ? `${n} ${n === 1 ? "phase" : "phases"}` : null, t ? `${t} ${t === 1 ? "task" : "tasks"}` : null].filter(Boolean).join(" and ")} would move with it, in proportion; nothing in the past moves. The target stays {dateText(current)} until you choose.</span>
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-xs text-ink-muted">
        {preview.phase_moves.slice(0, 6).map((m) => {
          const span = (s: string | null, d: string | null) => [s ? dateText(s) : null, d ? dateText(d) : null].filter(Boolean).join(" – ") || "no dates";
          return <li key={m.milestone_id}>{m.title}: {span(m.from.start, m.from.due)} → {span(m.to.start, m.to.due)}</li>;
        })}
      </ul>
      {(move.error ?? keep.error) && <Alert variant="error">{((move.error ?? keep.error) as Error).message}</Alert>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="primary" disabled={move.isPending || keep.isPending} onClick={() => move.mutate()}>Move target and plan</Button>
        <Button size="sm" variant="ghost" disabled={move.isPending || keep.isPending} onClick={() => keep.mutate()}>Move target only</Button>
        <Button size="sm" variant="ghost" disabled={move.isPending || keep.isPending} onClick={onDone}>Cancel</Button>
      </div>
    </section>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-0.5"><dt className="text-xs text-ink-faint">{label}</dt><dd className="m-0 min-w-0 text-sm">{children}</dd></div>;
}

/**
 * Edit a project. The health select is gone: the signal is worked out, and health stays only for the agent's flag
 * (spec §3.2). A new target with a plan to move opens the reschedule preview instead of changing dates silently.
 */
function ProjectForm({ p, onDone, onCancel }: { p: Project; onDone: (preview?: Preview) => void; onCancel: () => void }) {
  const { ws } = useSession();
  const companies = useCompanies();
  const [base] = useState(p.version);
  const [f, setF] = useState<{ name: string; status: ProjectStatus; start: string; target: string; summary: string; client: string }>({ name: p.name, status: p.status, start: p.startDate ?? "", target: p.targetDate ?? "", summary: p.summary ?? "", client: p.client?.title ?? "" });
  const save = useMutation({
    mutationFn: async (): Promise<Preview | undefined> => {
      const typed = f.client.trim();
      const client = typed ? companies.data?.find((c) => c.name.toLowerCase() === typed.toLowerCase()) : null;
      if (typed && companies.data && !client) throw new Error(`No company called "${typed}" in your CRM. Pick one from the list, or clear the field.`);
      const clientChange = client === undefined || (client?.ref ?? null) === (p.client?.ref ?? null) ? {} : { client_ref: client?.ref ?? null };
      const target = f.target || null;
      // A new target date on a plan that would move is asked about first; everything else saves now.
      const asks = !!target && !!p.targetDate && target !== p.targetDate;
      const r = await api.op(ws.id, "projects_update", {
        project_id: p.id, expected_version: base, name: f.name.trim(), status: f.status,
        start_date: f.start || null, ...(asks ? {} : { target_date: target }), summary: f.summary.trim() || null, ...clientChange,
        idempotency_key: newKey(),
      });
      if (!asks) return undefined;
      const pre = await api.op(ws.id, "projects_reschedule", { project_id: p.id, expected_version: r.project.version, target_date: target!, apply: false, idempotency_key: newKey() });
      if (pre.phase_moves.length || pre.task_moves.length) return { target: target!, version: r.project.version, phase_moves: pre.phase_moves, task_moves: pre.task_moves };
      await api.op(ws.id, "projects_update", { project_id: p.id, expected_version: r.project.version, target_date: target, idempotency_key: newKey() });
      return undefined;
    },
    onSuccess: (preview) => onDone(preview),
  });
  const conflict = save.error instanceof ApiError && save.error.code === "CONFLICT_STATE";
  const sel = "h-9 rounded-control border border-field-line bg-card px-2.5 text-sm";
  return (
    <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); if (!save.isPending) save.mutate(); }}>
      {save.error && <Alert variant={conflict ? "warn" : "error"}>{conflict ? "This project changed while you were editing. Cancel and open it again." : (save.error as Error).message}</Alert>}
      <Field label="Name" htmlFor="pf-name"><Input id="pf-name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required maxLength={200} /></Field>
      <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
        <Field label="Status" htmlFor="pf-status"><select id="pf-status" className={sel} value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as ProjectStatus })}>{ORDER.map((s) => <option key={s} value={s}>{STATUS[s]}</option>)}</select></Field>
        {companies.data && (
          <Field label="Client" htmlFor="pf-client">
            <Input id="pf-client" list="pf-client-list" value={f.client} placeholder="A company in your CRM" onChange={(e) => setF({ ...f, client: e.target.value })} maxLength={200} />
            <datalist id="pf-client-list">{companies.data.map((c) => <option key={c.id} value={c.name} />)}</datalist>
          </Field>
        )}
        <Field label="Start" htmlFor="pf-start"><Input id="pf-start" type="date" value={f.start} onChange={(e) => setF({ ...f, start: e.target.value })} /></Field>
        <Field label="Target" htmlFor="pf-target"><Input id="pf-target" type="date" value={f.target} onChange={(e) => setF({ ...f, target: e.target.value })} /></Field>
      </div>
      <Field label="Summary" htmlFor="pf-summary"><Textarea id="pf-summary" className="min-h-20" value={f.summary} onChange={(e) => setF({ ...f, summary: e.target.value })} /></Field>
      <div className="flex gap-2"><Button type="submit" variant="primary" disabled={save.isPending}>{save.isPending ? "Saving…" : "Save"}</Button><Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button></div>
    </form>
  );
}
