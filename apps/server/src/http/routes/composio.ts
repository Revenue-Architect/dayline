import { IntegrationConnectInput, IntegrationKeyInput, integrationsManifest } from "@dayline/contracts";
import { AppError } from "../../core/errors.js";
import { moduleEnabled } from "../../core/module-state.js";
import { requireAdmin, type App, type Ctx, type Deps } from "../context.js";
import { MANAGE_INTEGRATIONS } from "./integrations.js";

/**
 * Settings for integrations through Composio (ADR-063): the API key, the apps to connect, connected accounts.
 * The tools themselves run through the operation path (integrations_*), for people and agents alike.
 */
export function registerComposio(w: App, d: Deps) {
  const svc = async (c: Ctx) => {
    if (!d.integrations) throw new AppError("NOT_FOUND", "integrations are not set up on this server");
    if (!(await moduleEnabled(d.db, c.get("scope").workspaceId, integrationsManifest))) throw new AppError("MODULE_DISABLED", "Integrations are turned off in this workspace", { module: "integrations" });
    return d.integrations;
  };
  const ws = (c: Ctx) => c.get("scope").workspaceId;
  w.get("/composio", async (c) => c.json(await (await svc(c)).status(ws(c))));
  w.put("/composio/key", async (c) => {
    requireAdmin(c, MANAGE_INTEGRATIONS);
    const s = await svc(c);
    await s.setKey(ws(c), IntegrationKeyInput.parse(await c.req.json()).api_key);
    return c.json(await s.status(ws(c)));
  });
  w.delete("/composio/key", async (c) => { requireAdmin(c, MANAGE_INTEGRATIONS); const s = await svc(c); await s.removeKey(ws(c)); return c.json(await s.status(ws(c))); });
  w.get("/composio/toolkits", async (c) => c.json({ toolkits: await (await svc(c)).toolkits(ws(c), c.req.query("q")) }));
  w.post("/composio/connect", async (c) => {
    requireAdmin(c, MANAGE_INTEGRATIONS);
    return c.json(await (await svc(c)).connect(ws(c), IntegrationConnectInput.parse(await c.req.json()).toolkit));
  });
  w.delete("/composio/accounts/:id", async (c) => { requireAdmin(c, MANAGE_INTEGRATIONS); await (await svc(c)).disconnect(ws(c), c.req.param("id")); return c.json({ ok: true }); });
}
