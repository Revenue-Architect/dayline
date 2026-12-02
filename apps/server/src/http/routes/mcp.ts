import { handleMcp } from "../../mcp/server.js";
import type { App, Deps } from "../context.js";

/** The agent interface (bearer token, no cookie), and the one-time frames of MCP Apps widgets. */
export function registerMcp(app: App, d: Deps, origin: string) {
  // An MCP Apps widget's page, once, by its one-time ticket (ADR-042): its own CSP, an opaque origin with scripts only.
  app.get("/mcp-frame/:ticket", (c) => {
    const f = d.mcpApps?.takeFrame(c.req.param("ticket"));
    if (!f) return c.text("This widget link has expired. Close and open it again.", 404);
    return c.body(f.html, 200, { "content-type": "text/html; charset=utf-8", "content-security-policy": f.csp, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  });

  app.all("/mcp", (c) => handleMcp(c.req.raw, d.db, d.platform.runner, d.webDist ? { origin, webDist: d.webDist } : undefined));
}
