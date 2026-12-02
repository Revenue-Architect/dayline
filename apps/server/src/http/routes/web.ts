import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import type { App } from "../context.js";

/**
 * The web app's CSP (PRD §11: no inline scripts). Everything ships from this origin, the font included;
 * inline style attributes are allowed because the motion components set them.
 */
const WEB_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'";

/**
 * The web app, when this server is the whole product (the container image). Unknown paths get
 * index.html so the app's own routes load; the API, MCP and health routes registered before are never shadowed.
 */
export function registerWebApp(app: App, root: string) {
  const index = readFileSync(join(root, "index.html"), "utf8");
  // Set after the file is served (serveStatic's onFound runs too late to add headers). Hashed assets
  // never change; everything else (index.html, sw.js, the manifest) revalidates so a deploy reaches open apps.
  app.use("/*", async (c, next) => {
    await next();
    if (c.req.method !== "GET" || c.res.status !== 200) return;
    const hashed = c.req.path.startsWith("/assets/") || c.req.path.startsWith("/widget/assets/");
    c.res.headers.set("cache-control", hashed ? "public, max-age=31536000, immutable" : "no-cache");
    // The MCP Apps widget runs in another client's sandboxed iframe (an opaque origin): its module scripts,
    // styles and fonts are fetched in CORS mode (ADR-042).
    if (c.req.path.startsWith("/widget/assets/")) c.res.headers.set("access-control-allow-origin", "*");
    c.res.headers.set("x-content-type-options", "nosniff");
    c.res.headers.set("referrer-policy", "same-origin");
    if ((c.res.headers.get("content-type") ?? "").includes("text/html")) c.res.headers.set("content-security-policy", WEB_CSP);
  });
  app.use("/*", serveStatic({ root }));
  app.get("*", (c) => (c.req.path.startsWith("/api/") || c.req.path.startsWith("/mcp") ? c.notFound() : c.html(index, 200)));
}
