import { z } from "zod";
import { appsManifest } from "@dayline/contracts";
import { AppError } from "../../core/errors.js";
import { moduleEnabled } from "../../core/module-state.js";
import { requireAdmin, type App, type Ctx, type Deps } from "../context.js";
import { MANAGE_INTEGRATIONS } from "./integrations.js";

/**
 * MCP Apps host (ADR-042): servers a person added; their widgets, tool calls and frames.
 * Turning MCP Apps off in Settings stops every widget and call, not only the agent's apps_list (Gemini QA M3e).
 */
export function registerMcpApps(w: App, d: Deps) {
  const appsOf = async (c: Ctx) => {
    if (!d.mcpApps) throw new AppError("NOT_FOUND", "MCP Apps are not set up on this server");
    if (!(await moduleEnabled(d.db, c.get("scope").workspaceId, appsManifest))) throw new AppError("MODULE_DISABLED", "MCP Apps are turned off in this workspace", { module: "apps" });
    return d.mcpApps;
  };
  w.get("/mcp-apps", async (c) => c.json({ servers: await (await appsOf(c)).list(c.get("scope").workspaceId) }));
  w.post("/mcp-apps", async (c) => {
    requireAdmin(c, MANAGE_INTEGRATIONS);
    const body = z.object({ label: z.string(), url: z.string(), token: z.string().max(4000).optional() }).parse(await c.req.json());
    return c.json({ server: await (await appsOf(c)).add(c.get("scope").workspaceId, c.get("scope").actor, { ...body, token: body.token?.trim() || undefined }) });
  });
  w.delete("/mcp-apps/:id", async (c) => { requireAdmin(c, MANAGE_INTEGRATIONS); await (await appsOf(c)).remove(c.get("scope").workspaceId, c.req.param("id")); return c.json({ ok: true }); });
  w.get("/mcp-apps/:id/tools", async (c) => c.json({ tools: await (await appsOf(c)).tools(c.get("scope").workspaceId, c.req.param("id")) }));
  w.post("/mcp-apps/:id/call", async (c) => {
    const body = z.object({ name: z.string().min(1).max(200), arguments: z.record(z.string(), z.unknown()).default({}) }).parse(await c.req.json());
    return c.json(await (await appsOf(c)).call(c.get("scope").workspaceId, c.req.param("id"), body.name, body.arguments));
  });
  w.post("/mcp-apps/:id/frame", async (c) => {
    const body = z.object({ uri: z.string().max(500) }).parse(await c.req.json());
    const { ticket } = await (await appsOf(c)).frame(c.get("scope").workspaceId, c.req.param("id"), body.uri);
    return c.json({ src: `/mcp-frame/${ticket}` });
  });
}
