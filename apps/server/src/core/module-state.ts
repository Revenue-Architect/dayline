import { MANIFESTS, type ModuleInfo, type ModuleManifest } from "@dayline/contracts";
import type { Db, Tx } from "../db/pool.js";
import { withTx } from "../db/pool.js";
import { AppError } from "./errors.js";
import { recordAction } from "./actions.js";
import type { WorkspaceScope } from "./workspace.js";

/**
 * Which modules are on in a workspace, and the rules for turning them on and off and for waking the agent
 * (ADR-026, ADR-027, ADR-038). A core module is always on; any other is on until it is turned off.
 */
const isOn = (mod: ModuleManifest, stored: boolean | undefined) => (mod.core ? true : stored ?? true);

const WAKE_MODULES = MANIFESTS.filter((m) => m.wakeOn?.length).map((m) => m.id);
const WAKE_MODULE_SET = new Set(WAKE_MODULES);
const WAKE_MODULE_SQL = WAKE_MODULES.map((id) => `'${id}'`).join(",");

/**
 * SQL predicate on `watches` alias `w`: the watch's source module (and linked tasks module) is enabled,
 * and auto-discovered watches for `wakeOn` modules still have automatic start (`config.wake`) turned on.
 */
export const WATCH_ALLOWED_SQL = `not exists(select 1 from workspace_modules m where m.workspace_id=w.workspace_id and not m.enabled and
  (m.module_id=case w.source when 'mcp' then 'apps' when 'composio' then 'integrations' else w.source end
  or (w.task_id is not null and m.module_id='tasks')))
  and (w.source not in (${WAKE_MODULE_SQL})
  or exists(select 1 from workspace_modules m where m.workspace_id=w.workspace_id
    and m.module_id=w.source and m.enabled and coalesce((m.config->>'wake')::boolean, false)))`;

/** Mirrors WATCH_ALLOWED_SQL for read/listing checks outside a watch SQL query. */
export async function watchSourceAllowed(db: Db | Tx, workspaceId: string, source: string, taskId?: string | null): Promise<boolean> {
  const modId = source === "mcp" ? "apps" : source === "composio" ? "integrations" : source;
  const ids = taskId && modId !== "tasks" ? [modId, "tasks"] : [modId];
  const rows = new Map(
    (await db.query<{ module_id: string; enabled: boolean; config: { wake?: boolean } | null }>(
      "select module_id, enabled, config from workspace_modules where workspace_id=$1 and module_id=any($2::text[])",
      [workspaceId, ids],
    )).rows.map((r) => [r.module_id, r]),
  );
  if (taskId && rows.get("tasks")?.enabled === false) return false;
  const srcRow = rows.get(modId);
  if (srcRow?.enabled === false) return false;
  if (WAKE_MODULE_SET.has(modId)) return srcRow?.enabled === true && !!srcRow.config?.wake;
  return true;
}

/** Is a module on for this workspace? */
export async function moduleEnabled(db: Db | Tx, workspaceId: string, mod: ModuleManifest): Promise<boolean> {
  if (mod.core) return true;
  const r = await db.query<{ enabled: boolean }>("select enabled from workspace_modules where workspace_id=$1 and module_id=$2", [workspaceId, mod.id]);
  return isOn(mod, r.rows[0]?.enabled);
}

/** Every module the web shows, with whether it is on and whether its changes wake the agent. */
export async function moduleList(db: Db, workspaceId: string): Promise<ModuleInfo[]> {
  const rows = new Map((await db.query<{ module_id: string; enabled: boolean; config: { wake?: boolean } }>("select module_id, enabled, config from workspace_modules where workspace_id=$1", [workspaceId])).rows.map((r) => [r.module_id, r]));
  return MANIFESTS.map((m) => ({ id: m.id, title: m.title, summary: m.summary, core: !!m.core, dependsOn: m.dependsOn, wakeOn: m.wakeOn ?? [],
    enabled: isOn(m, rows.get(m.id)?.enabled), wake: !!rows.get(m.id)?.config?.wake }));
}

/** The manifest of a module the web shows, or NOT_FOUND. */
export function manifestOf(id: string): ModuleManifest {
  const man = MANIFESTS.find((m) => m.id === id);
  if (!man) throw new AppError("NOT_FOUND", "no such module");
  return man;
}

/**
 * Turn a module on or off, or its wake, after the dependency rules; logged as `module.changed`.
 * Returns the module as it was before.
 */
export async function changeModule(db: Db, scope: WorkspaceScope, man: ModuleManifest, body: { enabled?: boolean; wake?: boolean }): Promise<ModuleInfo> {
  const all = await moduleList(db, scope.workspaceId);
  if (body.enabled === false) {
    if (man.core) throw new AppError("VALIDATION", `${man.title} is part of Dayline's core and can't be turned off`);
    const needs = all.filter((m) => m.enabled && m.dependsOn.includes(man.id));
    if (needs.length) throw new AppError("CONFLICT_STATE", `turn off ${needs.map((m) => m.title).join(", ")} first: it depends on ${man.title}`);
  }
  if (body.enabled === true) {
    const off = man.dependsOn.filter((dep) => !all.find((m) => m.id === dep)?.enabled);
    if (off.length) throw new AppError("CONFLICT_STATE", `turn on ${off.join(", ")} first: ${man.title} depends on it`);
  }
  if (body.wake === true && !man.wakeOn?.length) throw new AppError("VALIDATION", `${man.title} has nothing to wake the agent for`);
  const before = all.find((m) => m.id === man.id)!;
  await withTx(db, async (tx) => {
    await tx.query(
      `insert into workspace_modules(workspace_id,module_id,enabled,config) values ($1,$2,$3,jsonb_build_object('wake',$4::boolean))
       on conflict (workspace_id,module_id) do update set enabled=$3, config=workspace_modules.config || jsonb_build_object('wake',$4::boolean)`,
      [scope.workspaceId, man.id, body.enabled ?? before.enabled, body.wake ?? before.wake]);
    await recordAction(tx, { workspaceId: scope.workspaceId, actor: scope.actor, verb: "module.changed", subject: `module:${man.id}`, before: { enabled: before.enabled, wake: before.wake }, after: { enabled: body.enabled ?? before.enabled, wake: body.wake ?? before.wake } });
  });
  return before;
}
