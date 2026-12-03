import { withTx, type Db } from "../db/pool.js";
import { newId } from "./ids.js";

export interface WorkspaceScope { workspaceId: string; actor: string; role: "owner" | "admin" | "member" | "agent" }

/** Modules a new workspace starts with off (ADR-064). */
const OFF_AT_START = ["crm", "projects", "finance", "views", "apps"];

export async function ensureWorkspace(db: Db, name: string, timezone: string): Promise<string> {
  const r = await db.query<{ id: string }>("select id from workspaces order by created_at limit 1");
  if (r.rows[0]) return r.rows[0].id;
  const id = newId("ws");
  // A fresh install starts with the essentials (ADR-064): the business modules wait until someone turns them on.
  // One transaction, so a stop in between can't leave a workspace without its defaults.
  await withTx(db, async (tx) => {
    await tx.query("insert into workspaces(id,name,timezone) values ($1,$2,$3)", [id, name, timezone]);
    await tx.query("insert into workspace_modules(workspace_id,module_id,enabled) select $1, m, false from unnest($2::text[]) m on conflict do nothing", [id, OFF_AT_START]);
  });
  return id;
}

export async function membershipRole(db: Db, workspaceId: string, userId: string): Promise<WorkspaceScope["role"] | null> {
  const r = await db.query<{ role: WorkspaceScope["role"] }>("select role from memberships where workspace_id=$1 and user_id=$2", [workspaceId, userId]);
  return r.rows[0]?.role ?? null;
}

/** Owners and admins manage the workspace (modules, the agent, integrations, tokens); members use it. */
export const isAdmin = (role: string | null | undefined) => role === "owner" || role === "admin";

/** The workspaces a person belongs to, with their role, oldest first. */
export async function workspacesOf(db: Db, userId: string) {
  return (await db.query(`select w.id, w.name, w.timezone, w.working_hours as "workingHours", m.role from memberships m join workspaces w on w.id=m.workspace_id where m.user_id=$1 order by w.created_at`, [userId])).rows;
}

/** The ids of the workspaces a person belongs to. */
export async function memberWorkspaceIds(db: Db, userId: string): Promise<string[]> {
  return (await db.query<{ workspace_id: string }>("select workspace_id from memberships where user_id=$1", [userId])).rows.map((r) => r.workspace_id);
}
