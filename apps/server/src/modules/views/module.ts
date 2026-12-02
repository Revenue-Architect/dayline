import { mergeStatements } from "@openuidev/lang-core";
import { ViewCreateInput, ViewDeleteInput, ViewGetInput, ViewListInput, ViewPinInput, ViewUpdateInput, viewsManifest, type View } from "@dayline/contracts";
import type { Tx } from "../../db/pool.js";
import { AppError } from "../../core/errors.js";
import { sameVersion } from "../../core/records.js";
import { newId } from "../../core/ids.js";
import { programProblems, type OpEffect } from "../../core/genui.js";
import { defineOp, type ServerModule } from "../../core/operations.js";

interface Row { id: string; title: string; program: string; pinned: boolean; version: number; created_by: string; created_at: string; updated_at: string }
const toView = (r: Row): View => ({ id: r.id, ref: `views:view:${r.id}`, title: r.title, program: r.program, pinned: r.pinned, version: r.version, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at });

/** What a dashboard's program may name: set by the platform once the operation list exists. */
export interface ViewChecks { known: (op: string) => boolean; effect: OpEffect }

/**
 * Dashboards (ADR-042): a saved OpenUI program whose Query() calls read Dayline live, each time it opens,
 * as the person viewing it. No model call to view or refresh; the agent builds and edits it.
 */
export function viewsModule(checks: () => ViewChecks | null): ServerModule {
  const check = (program: string) => {
    const c = checks();
    const problems = programProblems(program, c?.known ?? null, c?.effect ?? null);
    if (problems.length) throw new AppError("VALIDATION", `program is not a valid Dayline dashboard. Fix these and try again:\n- ${problems.slice(0, 10).join("\n- ")}`, { problems });
  };
  const current = async (tx: Tx, workspaceId: string, id: string, version?: number, lock = true) => {
    const cur = (await tx.query<Row>(`select * from views where workspace_id=$1 and id=$2${lock ? " for update" : ""}`, [workspaceId, id])).rows[0];
    if (!cur) throw new AppError("NOT_FOUND", "dashboard not found");
    if (version !== undefined) sameVersion(cur, version, "dashboard");
    return cur;
  };
  return {
    manifest: viewsManifest,
    guide: "A dashboard is an OpenUI Lang program (read workspace_guide topic \"ui\" for the language) whose Query() calls read Dayline live every time it opens, as the person viewing it. Build one with views_create when the user asks for a dashboard, a tracker or a view they will come back to; use real Query() data, never made-up numbers. To change one, read it with views_get and send views_update with patch: only the statements that change (name = null removes one). Pin it (views_pin) only when the user asks.",
    operations: [
      defineOp({
        name: "views_list", module: "views", effect: "read", actors: ["human", "agent"], input: ViewListInput,
        tool: { description: "List dashboards (pinned first). pinned: true for only the pinned ones." },
        handler: async ({ tx, scope }, input) => {
          const r = await tx.query<Row>(
            `select * from views where workspace_id=$1 and ($2::boolean is null or pinned=$2)
              order by pinned desc, pin_order asc, updated_at desc limit $3`,
            [scope.workspaceId, input.pinned ?? null, input.limit],
          );
          return { result: { views: r.rows.map(toView) } };
        },
      }),
      defineOp({
        name: "views_get", module: "views", effect: "read", actors: ["human", "agent"], input: ViewGetInput,
        tool: { description: "Read one dashboard: its title, program and version." },
        handler: async ({ tx, scope }, input) => ({ result: { view: toView(await current(tx, scope.workspaceId, input.view_id, undefined, false)) } }),
      }),
      defineOp({
        name: "views_create", module: "views", effect: "write", actors: ["human", "agent"], input: ViewCreateInput,
        tool: { description: "Create a dashboard from an OpenUI Lang program with live Query() data." },
        handler: async ({ tx, scope }, input) => {
          check(input.program);
          const order = input.pinned ? ((await tx.query<{ n: number }>("select coalesce(max(pin_order),0)+1 as n from views where workspace_id=$1", [scope.workspaceId])).rows[0]?.n ?? 1) : 0;
          const r = await tx.query<Row>("insert into views(workspace_id,id,title,program,pinned,pin_order,created_by) values ($1,$2,$3,$4,$5,$6,$7) returning *",
            [scope.workspaceId, newId("viw"), input.title, input.program, !!input.pinned, order, scope.actor]);
          const view = toView(r.rows[0]!);
          return { result: { view }, changes: [{ verb: "views.view.created", ref: view.ref, title: view.title }] };
        },
      }),
      defineOp({
        name: "views_update", module: "views", effect: "write", actors: ["human", "agent"], input: ViewUpdateInput,
        tool: { description: "Change a dashboard: its title, the whole program, or patch (only the changed statements). Needs its current version." },
        handler: async ({ tx, scope }, input) => {
          const cur = await current(tx, scope.workspaceId, input.view_id, input.expected_version);
          const program = input.patch ? mergeStatements(cur.program, input.patch) : input.program ?? cur.program;
          // A patch that parses to nothing, or adds statements root never reaches, changes nothing: say so (Gemini QA M3e).
          if (input.patch && program === cur.program) throw new AppError("VALIDATION", "the patch changed nothing: check each line is `name = ...` and that new statements are reached from root");
          if (program !== cur.program) check(program);
          const r = await tx.query<Row>("update views set title=$3, program=$4, version=version+1, updated_at=now() where workspace_id=$1 and id=$2 returning *",
            [scope.workspaceId, cur.id, input.title ?? cur.title, program]);
          const view = toView(r.rows[0]!);
          return { result: { view }, changes: [{ verb: "views.view.updated", ref: view.ref, title: view.title, before: { version: cur.version }, after: { title: view.title, version: view.version } }] };
        },
      }),
      defineOp({
        name: "views_pin", module: "views", effect: "write", actors: ["human", "agent"], input: ViewPinInput,
        tool: { description: "Pin a dashboard to Today and the sidebar, or unpin it. Only when the user asks." },
        handler: async ({ tx, scope }, input) => {
          const cur = await current(tx, scope.workspaceId, input.view_id, input.expected_version);
          const order = input.pinned ? ((await tx.query<{ n: number }>("select coalesce(max(pin_order),0)+1 as n from views where workspace_id=$1", [scope.workspaceId])).rows[0]?.n ?? 1) : 0;
          const r = await tx.query<Row>("update views set pinned=$3, pin_order=$4, version=version+1, updated_at=now() where workspace_id=$1 and id=$2 returning *",
            [scope.workspaceId, cur.id, input.pinned, order]);
          const view = toView(r.rows[0]!);
          return { result: { view }, changes: [{ verb: "views.view.pinned", ref: view.ref, title: view.title, after: { pinned: view.pinned, version: view.version } }] };
        },
      }),
      defineOp({
        name: "views_delete", module: "views", effect: "write", actors: ["human"], input: ViewDeleteInput,
        handler: async ({ tx, scope }, input) => {
          const cur = await current(tx, scope.workspaceId, input.view_id, input.expected_version);
          await tx.query("delete from views where workspace_id=$1 and id=$2", [scope.workspaceId, cur.id]);
          await tx.query("delete from entity_links where workspace_id=$1 and (from_ref=$2 or to_ref=$2)", [scope.workspaceId, `views:view:${cur.id}`]);
          return { result: { ok: true }, changes: [{ verb: "views.view.deleted", ref: `views:view:${cur.id}`, title: cur.title }] };
        },
      }),
    ],
    resolveRef: async (db, workspaceId, type, id) => {
      if (type !== "view") return null;
      const r = (await db.query<Row>("select * from views where workspace_id=$1 and id=$2", [workspaceId, id])).rows[0];
      return r ? { ref: `views:view:${r.id}`, title: r.title, record: toView(r) } : null;
    },
    search: async (db, workspaceId, query, limit) => {
      const r = await db.query<Row>("select * from views where workspace_id=$1 and title ilike '%' || $2 || '%' order by updated_at desc limit $3", [workspaceId, query, limit]);
      return r.rows.map((v) => ({ ref: `views:view:${v.id}`, title: v.title, snippet: null, updatedAt: v.updated_at }));
    },
  };
}
