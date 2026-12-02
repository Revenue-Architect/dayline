import { z } from "zod";
import { ExpectedVersion, IdempotencyKey, LinkInput, RecordTag, type ModuleManifest } from "./core.js";

/**
 * Projects (ADR-043): a project with its status, dates and milestones. The work items are Tasks linked to
 * the project (ADR-029); progress is derived from them, never stored.
 */
export const projectsManifest: ModuleManifest = {
  id: "projects",
  title: "Projects",
  summary: "Projects with a status, dates and milestones; their work is tasks linked to them, so progress shows itself.",
  dependsOn: [],
  entities: [{ type: "projects:project", title: "Project" }],
  events: [
    "projects.project.created", "projects.project.updated", "projects.project.completed",
    "projects.project.deleted", "projects.project.restored", "projects.milestone.completed",
  ],
  wakeOn: ["projects.project.created", "projects.milestone.completed"],
};

export const ProjectStatus = z.enum(["planned", "active", "on_hold", "done", "cancelled"]);
export type ProjectStatus = z.infer<typeof ProjectStatus>;
export const ProjectHealth = z.enum(["on_track", "at_risk", "off_track"]);
export type ProjectHealth = z.infer<typeof ProjectHealth>;

/**
 * A phase of the plan (spec 2026-12-01 §3.2): with a start date it is a span, without one a checkpoint. Stored as a
 * milestone, so the names stay. `tasks` counts the open and done tasks placed in it (null when Tasks is not readable).
 */
export interface Milestone {
  id: string; title: string; dueDate: string | null; doneAt: string | null; position: number;
  startDate: string | null; billAmount: string | null; billCurrency: string | null;
  tasks: { open: number; done: number } | null;
}
export type SignalLevel = "on_track" | "at_risk" | "off_track" | "paused" | "not_started";
/** How a project is going, worked out on read from its dates and tasks, with the reasons (P2). */
export interface ProjectSignal { level: SignalLevel; reasons: string[] }
export interface Project {
  id: string; ref: string; name: string; status: ProjectStatus; health: ProjectHealth | null;
  startDate: string | null; targetDate: string | null; completedAt: string | null; summary: string | null; tags: string[];
  version: number; createdBy: string; createdAt: string; updatedAt: string; deletedAt: string | null;
  milestones: Milestone[];
  /** Linked tasks, when the reader may read Tasks; null otherwise. */
  progress: { open: number; done: number } | null;
  nextMilestone: Milestone | null;
  signal: ProjectSignal;
  /** The first open phase by position. */
  currentPhase: Milestone | null;
  /** The company it is for: a link of kind client. */
  client: { ref: string; title: string } | null;
  /** Planned hours from task estimates, done hours from completed tasks' actual time (null when Tasks is not readable). */
  hours: { planned: number; done: number } | null;
  /** The earliest open task. */
  nextTask: { ref: string; title: string; dueAt: string | null; dueAllDay: boolean } | null;
}

/** A task as the plan shows it: enough to draw it and to complete or move it. */
export interface PlanTask {
  id: string; ref: string; title: string; status: "open" | "done" | "cancelled"; dueAt: string | null; dueAllDay: boolean;
  estimateMinutes: number | null; actualMinutes: number | null; waitingOn: string | null; blocked: boolean; version: number;
  milestoneId: string | null; completedAt: string | null; plannedAt: string | null;
}
export interface ProjectPlan {
  project: Project;
  phases: { phase: Milestone; tasks: PlanTask[] }[];
  /** Tasks in no phase. */
  unphased: PlanTask[];
  /** Open tasks overdue or due in the next 7 days. */
  dueThisWeek: PlanTask[];
}
/** A task the caller creates (copy) or moves (reschedule) with the Tasks operations, with a ready idempotency key. */
export interface PlanTaskToCreate { title: string; estimate_minutes: number | null; milestone_id: string | null; due_at: string | null; idempotency_key: string }
export interface PlanTaskMove { task_id: string; version: number; title: string; from: string; due_at: string; idempotency_key: string }
export interface PhaseMove { milestone_id: string; title: string; from: { start: string | null; due: string | null }; to: { start: string | null; due: string | null } }

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD");

const ClientRef = z.string().regex(/^crm:company:[A-Za-z0-9_-]{1,64}$/, "a crm:company ref");
export const ProjectCreateInput = z.object({
  name: z.string().trim().min(1).max(200),
  /** The company it is for (a crm:company ref). */
  client_ref: ClientRef.optional(),
  /** Copy the plan of this past project: its phases now, its tasks returned as tasks_to_create. */
  copy_from: z.string().min(1).max(64).optional(),
  status: ProjectStatus.default("active"),
  health: ProjectHealth.nullable().optional(),
  start_date: IsoDate.nullable().optional(),
  target_date: IsoDate.nullable().optional(),
  summary: z.string().max(20_000).nullable().optional(),
  tags: z.array(RecordTag).max(20).optional(),
  milestones: z.array(z.object({ title: z.string().trim().min(1).max(200), start_date: IsoDate.nullable().optional(), due_date: IsoDate.nullable().optional() })).max(30).optional(),
  links: z.array(LinkInput).max(10).optional(),
  idempotency_key: IdempotencyKey.optional(),
});
export const ProjectUpdateInput = z.object({
  project_id: z.string().min(1).max(64),
  expected_version: ExpectedVersion,
  name: z.string().trim().min(1).max(200).optional(),
  status: ProjectStatus.optional(),
  health: ProjectHealth.nullable().optional(),
  start_date: IsoDate.nullable().optional(),
  target_date: IsoDate.nullable().optional(),
  summary: z.string().max(20_000).nullable().optional(),
  tags: z.array(RecordTag).max(20).optional(),
  /** The company it is for; null removes it. */
  client_ref: ClientRef.nullable().optional(),
  idempotency_key: IdempotencyKey.optional(),
});
export const ProjectListInput = z.object({
  status: ProjectStatus.optional(),
  signal: z.enum(["on_track", "at_risk", "off_track", "paused", "not_started"]).optional(),
  query: z.string().trim().max(200).optional(),
  in_trash: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const MilestoneAddInput = z.object({
  project_id: z.string().min(1).max(64),
  title: z.string().trim().min(1).max(200),
  due_date: IsoDate.nullable().optional(),
  start_date: IsoDate.nullable().optional(),
  /** An amount to bill when the phase completes; USD when no currency is given. */
  bill_amount: z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, "an amount such as 4000 or 4000.50").nullable().optional(),
  bill_currency: z.string().trim().regex(/^[A-Za-z]{3}$/).transform((s) => s.toUpperCase()).nullable().optional(),
  idempotency_key: IdempotencyKey.optional(),
});
export const MilestoneUpdateInput = z.object({
  milestone_id: z.string().min(1).max(64),
  title: z.string().trim().min(1).max(200).optional(),
  due_date: IsoDate.nullable().optional(),
  start_date: IsoDate.nullable().optional(),
  /** An amount to bill when the phase completes; USD when no currency is given. */
  bill_amount: z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, "an amount such as 4000 or 4000.50").nullable().optional(),
  bill_currency: z.string().trim().regex(/^[A-Za-z]{3}$/).transform((s) => s.toUpperCase()).nullable().optional(),
  done: z.boolean().optional(),
  position: z.number().int().min(0).max(1000).optional(),
  idempotency_key: IdempotencyKey.optional(),
});
export const MilestoneDeleteInput = z.object({ milestone_id: z.string().min(1).max(64), idempotency_key: IdempotencyKey.optional() });
/** Undo of a removal: the same phase, with the state it had and the tasks nobody has put elsewhere since. */
export const MilestoneRestoreInput = z.object({ project_id: z.string().min(1).max(64), milestone_id: z.string().min(1).max(64), idempotency_key: IdempotencyKey.optional() });
export const ProjectDeleteInput = z.object({ project_id: z.string().min(1).max(64), expected_version: ExpectedVersion, idempotency_key: IdempotencyKey.optional() });
/** Restoring takes what deleting does; its own name so each operation names its input. @alias */
export const ProjectRestoreInput = ProjectDeleteInput;
export const PhaseAssignInput = z.object({
  project_id: z.string().min(1).max(64),
  /** The phase to put the tasks in; null takes them out of any phase. */
  milestone_id: z.string().min(1).max(64).nullable(),
  task_ids: z.array(z.string().min(1).max(64)).min(1).max(100),
  idempotency_key: IdempotencyKey.optional(),
});
export const ProjectPlanInput = z.object({ project_id: z.string().min(1).max(64) });
export const CopyPlanInput = z.object({ source_project_id: z.string().min(1).max(64), target_project_id: z.string().min(1).max(64), idempotency_key: IdempotencyKey.optional() });
export const RescheduleInput = z.object({
  project_id: z.string().min(1).max(64),
  expected_version: ExpectedVersion,
  target_date: IsoDate,
  /** false: return the moves and change nothing. */
  apply: z.boolean(),
  idempotency_key: IdempotencyKey.optional(),
});
export const DigestInput = z.object({ project_id: z.string().min(1).max(64), since: z.string().datetime({ offset: true }).optional() });
/** projects_digest: what a weekly update to a client is made of (P12). */
export interface ProjectDigest {
  project: { ref: string; name: string; client: { ref: string; title: string } | null };
  since: string;
  done: { ref: string; title: string; completedAt: string }[];
  upcoming: { ref: string; title: string; when: string }[];
  waiting: { ref: string; title: string; waitingOn: string }[];
  nextPhase: { title: string; startDate: string | null; dueDate: string | null } | null;
}

/** Projects' operations: wire input and result (C1). A write's project carries no task data (`progress: null`). */
export interface ProjectsOps {
  projects_create: { input: z.input<typeof ProjectCreateInput>; output: { project: Project; tasks_to_create?: PlanTaskToCreate[] } };
  projects_update: { input: z.input<typeof ProjectUpdateInput>; output: { project: Project } };
  projects_list: { input: z.input<typeof ProjectListInput>; output: { items: Project[] } };
  projects_milestone_add: { input: z.input<typeof MilestoneAddInput>; output: { project: Project; milestone_id: string } };
  projects_milestone_update: { input: z.input<typeof MilestoneUpdateInput>; output: { project: Project; open_tasks?: number; next_milestone_id?: string | null } };
  projects_milestone_delete: { input: z.input<typeof MilestoneDeleteInput>; output: { project: Project } };
  projects_milestone_restore: { input: z.input<typeof MilestoneRestoreInput>; output: { project: Project } };
  projects_delete: { input: z.input<typeof ProjectDeleteInput>; output: { project: Project } };
  projects_restore: { input: z.input<typeof ProjectRestoreInput>; output: { project: Project } };
  projects_phase_assign: { input: z.input<typeof PhaseAssignInput>; output: { ok: true; moved: number } };
  projects_plan: { input: z.input<typeof ProjectPlanInput>; output: ProjectPlan };
  projects_copy_plan: { input: z.input<typeof CopyPlanInput>; output: { project: Project; tasks_to_create: PlanTaskToCreate[] } };
  projects_reschedule: { input: z.input<typeof RescheduleInput>; output: { project: Project; applied: boolean; phase_moves: PhaseMove[]; task_moves: PlanTaskMove[] } };
  projects_digest: { input: z.input<typeof DigestInput>; output: ProjectDigest };
}
