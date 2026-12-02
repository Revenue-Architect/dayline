import { z } from "zod";
import { log } from "../../core/log.js";
import { changeModule, manifestOf, moduleList } from "../../core/module-state.js";
import { requireAdmin, type App, type Deps } from "../context.js";

/** Modules (ADR-026, ADR-027): what exists, what is on, and turning them on, off or to wake the agent. */
export function registerModules(w: App, d: Deps) {
  w.get("/modules", async (c) => c.json({ modules: await moduleList(d.db, c.get("scope").workspaceId) }));
  w.put("/modules/:id", async (c) => {
    const scope = c.get("scope");
    requireAdmin(c, "only owners and admins can change modules");
    const man = manifestOf(c.req.param("id"));
    const body = z.object({ enabled: z.boolean().optional(), wake: z.boolean().optional() }).parse(await c.req.json());
    const before = await changeModule(d.db, scope, man, body);
    d.hub.publish({ type: "modules.changed", workspaceId: scope.workspaceId, data: {} });
    // Best effort: let the runtime refresh its cached tool list. A stale list is still safe (runOperation refuses).
    if (body.enabled !== undefined && body.enabled !== before.enabled) void d.runtimes?.get(scope.workspaceId)?.adapter.mcp.reload?.().catch((e) => log.warn("runtime tool refresh failed", { err: String(e) }));
    return c.json({ modules: await moduleList(d.db, scope.workspaceId) });
  });
}
