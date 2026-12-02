import type { PlanTaskMove, PlanTaskToCreate } from "@dayline/contracts";
import { api } from "./api";
import type { MadeTask } from "./created";
import { newKey } from "./key";

/**
 * The work projects_copy_plan and projects_reschedule hand back, applied through the Tasks operations (spec 2026-12-01
 * §3.2, D10; ADR-049): a module never writes another's records, so the caller does, with the idempotency key each item
 * carries, so a retry creates or moves nothing twice.
 */
export async function createPlanTasks(ws: string, project: { id: string; ref: string }, items: PlanTaskToCreate[]): Promise<MadeTask[]> {
  const made: MadeTask[] = [];
  const byPhase = new Map<string, string[]>();
  for (const t of items) {
    const r = await api.op(ws, "tasks_create", {
      title: t.title, ...(t.estimate_minutes ? { estimate_minutes: t.estimate_minutes } : {}), ...(t.due_at ? { due_at: t.due_at } : {}),
      links: [{ ref: project.ref, kind: "about" }], idempotency_key: t.idempotency_key,
    });
    made.push({ id: r.task.id, version: r.task.version });
    if (t.milestone_id) byPhase.set(t.milestone_id, [...(byPhase.get(t.milestone_id) ?? []), r.task.id]);
  }
  for (const [milestone_id, task_ids] of byPhase) await api.op(ws, "projects_phase_assign", { project_id: project.id, milestone_id, task_ids, idempotency_key: newKey() });
  return made;
}

/** Every move is tried; the ones that didn't go (a task changed meanwhile) come back, to be said by name. */
export async function moveTasks(ws: string, moves: PlanTaskMove[]): Promise<PlanTaskMove[]> {
  const left: PlanTaskMove[] = [];
  for (const m of moves) await api.op(ws, "tasks_update", { task_id: m.task_id, expected_version: m.version, due_at: m.due_at, idempotency_key: m.idempotency_key }).catch(() => left.push(m));
  return left;
}
