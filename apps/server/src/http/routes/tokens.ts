import { z } from "zod";
import { AppError } from "../../core/errors.js";
import { createMcpToken, listMcpTokens, revokeMcpToken } from "../../core/mcp-tokens.js";
import { primaryConnectionId } from "../../runtime/connections.js";
import { requireAdmin, type App, type Deps } from "../context.js";

/** Agent tokens for MCP (ADR-027): list, revoke, create. Owners and admins only. */
export function registerTokens(w: App, d: Deps) {
  w.get("/mcp-tokens", async (c) => {
    const scope = c.get("scope");
    requireAdmin(c, "only owners and admins can see agent tokens");
    return c.json({ tokens: await listMcpTokens(d.db, scope.workspaceId) });
  });
  w.delete("/mcp-tokens/:id", async (c) => {
    const scope = c.get("scope");
    requireAdmin(c, "only owners and admins can revoke agent tokens");
    if (!(await revokeMcpToken(d.db, scope.workspaceId, c.req.param("id")))) throw new AppError("NOT_FOUND", "token not found");
    return c.json({ ok: true });
  });
  w.post("/mcp-tokens", async (c) => {
    const scope = c.get("scope");
    requireAdmin(c, "only owners and admins can create agent tokens");
    const body = z.object({ label: z.string().min(1).max(60).regex(/^[a-z0-9._-]+$/i), actor_type: z.enum(["runtime", "external_client"]).default("external_client"), scopes: z.array(z.enum(["read", "publish", "rw"])).default(["rw"]),
      // Per-module grants (ADR-027): `tasks:write`, `notes:read`, `*:read`. When given, they replace the scopes.
      grants: z.array(z.string().regex(/^[a-z][a-z0-9_]*:(read|write)$|^\*:(read|write)$/)).min(1).max(50).optional() }).parse(await c.req.json());
    const known = new Set(d.platform.modules.map((m) => m.manifest.id));
    for (const g of body.grants ?? []) { const m = g.split(":")[0]!; if (m !== "*" && !known.has(m)) throw new AppError("VALIDATION", `unknown module in grant ${g}`); }
    const connectionId = body.actor_type === "runtime" ? await primaryConnectionId(d.db, scope.workspaceId) : null;
    const t = await createMcpToken(d.db, { workspaceId: scope.workspaceId, actorType: body.actor_type, actorLabel: body.label, connectionId, scopes: body.actor_type === "runtime" ? ["rw"] : body.scopes, grants: body.grants ?? null });
    return c.json({ token: t.token, token_id: t.id, mcp_url: `${d.publicUrl}/mcp` }, 201);
  });
}
