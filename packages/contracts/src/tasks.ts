import { z } from "zod";
import { EntityRef, ExpectedVersion, IdempotencyKey, LinkKind, RecordTag, type ModuleManifest } from "./core.js";

export const tasksManifest: ModuleManifest = {
  id: "tasks",
  title: "Tasks",
  summary: "To-dos with an optional due date. A task can be linked to the record it came from, such as a note or a card.",
  dependsOn: [],
  entities: [{ type: "tasks:task", title: "Task" }],
  events: ["tasks.task.created", "tasks.task.updated", "tasks.task.completed", "tasks.task.assigned", "tasks.task.deleted", "tasks.task.restored"],
  // A person giving a task to the agent always starts it (ADR-060).
  startOn: ["tasks.task.assigned"],
};

export const TaskStatus = z.enum(["open", "done", "cancelled"]);
/** Who a task belongs to: the person, or the agent (ADR-038). A task assigned to the agent is its persistent objective. */
export const TaskAssignee = z.enum(["person", "agent"]);
/** Task priority: 1 is highest, 3 is lowest. */
export const TaskPriority = z.number().int().min(1).max(3);
export const TaskTag = RecordTag;
/**
 * Where a task given to the agent stands (ADR-060), worked out from the assignment, the agent's runs and its writes:
 * - `waiting`: a person handed it over and no run has covered it yet;
 * - `held`: it is the agent's, and nothing is running or about to;
 * - `working`: a run that covers it is live;
 * - `paused`: the run ended, the task is open and the agent wrote to it;
 * - `stopped`: the run failed, or ended without touching it;
 * - `done`: the agent finished it, in `seconds`, with its report card when there is one.
 */
export interface TaskAgentState { state: "waiting" | "held" | "working" | "paused" | "stopped" | "done"; seconds: number | null; cardId: string | null }
export interface Task {
  id: string; ref: string; title: string; notes: string | null; dueAt: string | null;
  /** Due on a date with no time: dueAt is the start of that day in the workspace's time zone. */
  dueAllDay: boolean; status: z.infer<typeof TaskStatus>; assignee: z.infer<typeof TaskAssignee>;
  priority: 1 | 2 | 3 | null; tags: string[]; parentId: string | null; owner: string | null; externalRef: string | null; reminderAt: string | null; deletedAt: string | null;
  subtasks?: Task[];
  /** When the work is planned (a block on the calendar), separate from the deadline; with its length in minutes. */
  plannedAt: string | null; estimateMinutes: number | null;
  /** The time it took, set to the estimate on completion when nobody says otherwise. No timer. */
  actualMinutes: number | null;
  /** An RFC 5545 RRULE (e.g. FREQ=WEEKLY;BYDAY=MO): completing the task creates the next one. */
  recurrence: string | null;
  /** Who the task waits on; reminderAt is when to check back. */
  waitingOn: string | null;
  /** Tasks that must finish first, and whether any of them is still open. */
  blockedBy: { id: string; title: string; done: boolean }[]; blocked: boolean;
  /** Only for a person reading a task that is the agent's. */
  agent?: TaskAgentState;
  version: number; createdBy: string; createdAt: string; updatedAt: string; completedAt: string | null;
}
export const TaskCreateInput = z.object({
  title: z.string().min(1).max(300),
  notes: z.string().max(10_000).optional(),
  /** An instant, or a plain date (YYYY-MM-DD) for a due with no time: a plain date is all day. */
  due_at: z.union([z.string().datetime({ offset: true }), z.string().date()]).optional(),
  /** Due on due_at's date with no time (all day, in the workspace's time zone). Needs due_at. */
  due_all_day: z.boolean().optional(),
  assignee: TaskAssignee.optional(),
  priority: TaskPriority.nullable().optional(),
  tags: z.array(TaskTag).max(20).optional(),
  parent_id: z.string().min(1).max(64).nullable().optional(),
  external_ref: z.string().max(500).nullable().optional(),
  reminder_at: z.string().datetime({ offset: true }).nullable().optional(),
  /** When the work is planned: an instant, or null to take it off the calendar. Never moves due_at. */
  planned_at: z.string().datetime({ offset: true }).nullable().optional(),
  /** The planned block's length, 5 minutes to a day. */
  estimate_minutes: z.number().int().min(5).max(1440).nullable().optional(),
  actual_minutes: z.number().int().min(0).max(100_000).nullable().optional(),
  /** An RFC 5545 RRULE such as FREQ=WEEKLY;BYDAY=MO (no DTSTART); null stops the repeat. */
  recurrence: z.string().trim().max(300).regex(/^(RRULE:)?FREQ=/i, "an RRULE such as FREQ=WEEKLY;BYDAY=MO").nullable().optional(),
  /** Who the task waits on (a name); null clears it. */
  waiting_on: z.string().trim().min(1).max(120).nullable().optional(),
  links: z.array(z.object({ ref: EntityRef, kind: LinkKind.default("source") })).max(10).optional(),
  idempotency_key: IdempotencyKey.optional(),
});
export const TaskUpdateInput = z.object({
  task_id: z.string().min(1).max(64),
  expected_version: ExpectedVersion,
  title: z.string().min(1).max(300).optional(),
  notes: z.string().max(10_000).nullable().optional(),
  /** An instant, or a plain date (YYYY-MM-DD) for a due with no time: a plain date is all day. */
  due_at: z.union([z.string().datetime({ offset: true }), z.string().date()]).nullable().optional(),
  /** All day on the due date. A new due_at without it is a timed due; clearing due_at clears it. */
  due_all_day: z.boolean().optional(),
  status: TaskStatus.optional(),
  assignee: TaskAssignee.optional(),
  priority: TaskPriority.nullable().optional(),
  tags: z.array(TaskTag).max(20).optional(),
  parent_id: z.string().min(1).max(64).nullable().optional(),
  external_ref: z.string().max(500).nullable().optional(),
  reminder_at: z.string().datetime({ offset: true }).nullable().optional(),
  /** When the work is planned: an instant, or null to take it off the calendar. Never moves due_at. */
  planned_at: z.string().datetime({ offset: true }).nullable().optional(),
  /** The planned block's length, 5 minutes to a day. */
  estimate_minutes: z.number().int().min(5).max(1440).nullable().optional(),
  actual_minutes: z.number().int().min(0).max(100_000).nullable().optional(),
  /** An RFC 5545 RRULE such as FREQ=WEEKLY;BYDAY=MO (no DTSTART); null stops the repeat. */
  recurrence: z.string().trim().max(300).regex(/^(RRULE:)?FREQ=/i, "an RRULE such as FREQ=WEEKLY;BYDAY=MO").nullable().optional(),
  /** Who the task waits on (a name); null clears it. */
  waiting_on: z.string().trim().min(1).max(120).nullable().optional(),
  /** Tasks that must finish before this one, and ones that no longer need to. */
  blocked_by_add: z.array(z.string().min(1).max(64)).max(20).optional(),
  blocked_by_remove: z.array(z.string().min(1).max(64)).max(20).optional(),
  idempotency_key: IdempotencyKey.optional(),
});
export const TaskListInput = z.object({
  status: TaskStatus.optional(),
  assignee: TaskAssignee.optional(),
  due_before: z.string().datetime({ offset: true }).optional(),
  due_after: z.string().datetime({ offset: true }).optional(),
  reminder_after: z.string().datetime({ offset: true }).optional(),
  reminder_before: z.string().datetime({ offset: true }).optional(),
  /** Planned in a window (a block that starts at or after planned_after and before planned_before). */
  planned_after: z.string().datetime({ offset: true }).optional(),
  planned_before: z.string().datetime({ offset: true }).optional(),
  /** Open tasks with no planned time. */
  unplanned: z.boolean().optional(),
  /** Tasks waiting on someone. */
  waiting: z.boolean().optional(),
  /** Tasks with an open blocker. */
  blocked: z.boolean().optional(),
  /** Also nest each returned task's subtasks under it (a plain list always does). */
  with_subtasks: z.boolean().optional(),
  linked_to: EntityRef.optional(),
  tag: TaskTag.optional(),
  priority: TaskPriority.optional(),
  parent_id: z.string().min(1).max(64).optional(),
  include_cancelled: z.boolean().optional(),
  in_trash: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const TaskDeleteInput = z.object({
  task_id: z.string().min(1).max(64),
  expected_version: ExpectedVersion,
  idempotency_key: IdempotencyKey.optional(),
});
export const TaskRestoreInput = z.object({
  task_id: z.string().min(1).max(64),
  expected_version: ExpectedVersion,
  idempotency_key: IdempotencyKey.optional(),
});

/** Start the agent on a task it already has ("Try again", "Continue"). */
export const TaskStartAgentInput = z.object({ task_id: z.string().min(1).max(64), idempotency_key: IdempotencyKey.optional() });

/** Tasks' operations: wire input (what a caller sends) and result (C1). */
export interface TasksOps {
  tasks_create: { input: z.input<typeof TaskCreateInput>; output: { task: Task } };
  tasks_update: { input: z.input<typeof TaskUpdateInput>; output: { task: Task; next_task?: Task } };
  tasks_delete: { input: z.input<typeof TaskDeleteInput>; output: { task: Task } };
  tasks_restore: { input: z.input<typeof TaskRestoreInput>; output: { task: Task } };
  tasks_start_agent: { input: z.input<typeof TaskStartAgentInput>; output: { task: Task } };
  tasks_list: { input: z.input<typeof TaskListInput>; output: { tasks: Task[] } };
}
