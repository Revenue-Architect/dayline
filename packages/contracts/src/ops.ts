import type { Card, InboxOps } from "./inbox.js";
import type { Task, TasksOps } from "./tasks.js";
import type { Note, NotesOps } from "./notes.js";
import type { View, ViewsOps } from "./views.js";
import type { AppsOps } from "./apps.js";
import type { IntegrationsOps } from "./integrations.js";
import type { CalendarEventRead, CalendarOps } from "./calendar.js";
import type { Project, ProjectsOps } from "./projects.js";
import type { Expense, FinanceOps, Invoice } from "./finance.js";
import type { Company, CrmOps, Deal, Person } from "./crm.js";
import type { WorkspaceOps } from "./workspace.js";
import type { WatchOps } from "./watches.js";

/**
 * Every operation by name (C1): `input` is the wire input a caller sends (before defaults and transforms),
 * `output` the result it returns. Each module's contract file declares its own slice; this joins them.
 */
export interface OpMap extends InboxOps, TasksOps, NotesOps, ViewsOps, AppsOps, IntegrationsOps, CalendarOps, ProjectsOps, FinanceOps, CrmOps, WorkspaceOps, WatchOps {}
export type OpName = keyof OpMap;

/**
 * What `record` holds in workspace_get_context (and the context a ref resolves to), by entity type: each
 * module's own record as its resolveRef returns it. For narrowing on the caller's side; the server types
 * `record` as unknown.
 */
export interface EntityRecordMap {
  "inbox:card": Card;
  "tasks:task": Task;
  "notes:note": Note;
  "calendar:event": CalendarEventRead;
  "views:view": View;
  "crm:person": Person;
  "crm:company": Company;
  "crm:deal": Deal;
  "projects:project": Project;
  "finance:invoice": Invoice;
  "finance:expense": Expense;
}
