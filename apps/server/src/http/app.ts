import { Hono } from "hono";
import { z } from "zod";
import { AppError, zodMessage } from "../core/errors.js";
import { log } from "../core/log.js";
import { requireUser, requireWorkspace, type Deps, type Env } from "./context.js";
import { registerProbes, registerSystemHealth } from "./routes/system.js";
import { registerMcp } from "./routes/mcp.js";
import { registerMe } from "./routes/session.js";
import { registerIntegrations, registerOAuthCallback } from "./routes/integrations.js";
import { registerInbox } from "./routes/inbox.js";
import { registerModules } from "./routes/modules.js";
import { registerMcpApps } from "./routes/mcp-apps.js";
import { registerComposio } from "./routes/composio.js";
import { registerWatchHooks } from "./routes/watch-hooks.js";
import { registerOps } from "./routes/ops.js";
import { registerRuntime } from "./routes/runtime.js";
import { registerChat } from "./routes/chat.js";
import { registerPush } from "./routes/push.js";
import { registerTokens } from "./routes/tokens.js";
import { registerStream } from "./routes/stream.js";
import { registerWebApp } from "./routes/web.js";

/**
 * The HTTP app: transport only. Each `register*` adds its routes to the app or the workspace group in
 * place; the order below is the order requests meet them (middleware first, the web app's fallback last).
 */
export function createApp(d: Deps) {
  const app = new Hono<Env>();

  app.onError((err, c) => {
    if (err instanceof AppError) return c.json(err.toJSON(), err.status as 400);
    if (err instanceof z.ZodError) return c.json({ error: { code: "VALIDATION", message: zodMessage(err.issues) } }, 400);
    log.error("request failed", { path: c.req.path, err: String(err) });
    return c.json({ error: { code: "INTERNAL", message: "internal error" } }, 500);
  });

  // Sign-in works only at the public address (Better Auth trusts that origin, and an https session cookie is
  // Secure). A browser that opens the app at another address is sent there instead of failing to sign in.
  // Loopback (the runtime's MCP shim, health checks) and the API are never redirected.
  const pub = new URL(d.publicUrl);
  app.use("*", async (c, next) => {
    const host = (c.req.header("host") ?? "").toLowerCase();
    const p = c.req.path;
    if (pub.protocol === "https:" && c.req.method === "GET" && host && host !== pub.host && !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)
      && !p.startsWith("/api/") && !p.startsWith("/mcp") && p !== "/healthz" && p !== "/readyz") {
      // The origin plus the path, never URL-resolved: a path starting with // would name another host (Fable review, finding 3).
      return c.redirect(pub.origin + p + new URL(c.req.url).search, 302);
    }
    await next();
  });

  registerProbes(app, d);

  // Better Auth (sign-in, sign-out, session)
  app.on(["GET", "POST"], "/api/auth/*", (c) => d.auth.handler(c.req.raw));

  registerMcp(app, d, pub.origin);

  // ---- session + CSRF for the browser API
  const user = requireUser(d);
  registerMe(app, d, user);
  registerOAuthCallback(app, d);

  // ---- one workspace's API: every route below needs the session and membership of :ws.
  const w = new Hono<Env>();
  w.use("*", user, requireWorkspace(d));
  registerInbox(w, d);
  registerModules(w, d);
  registerMcpApps(w, d);
  registerOps(w, d);
  registerWatchHooks(app, w, d);
  registerRuntime(w, d);
  registerIntegrations(w, d);
  registerComposio(w, d);
  registerSystemHealth(w, d);
  registerChat(w, d);
  registerPush(w, d);
  registerTokens(w, d);
  // `.route()` copies the group's routes now: every one of them is registered above.
  app.route("/api/w/:ws", w);

  registerStream(app, d, user);
  if (d.webDist) registerWebApp(app, d.webDist);

  return app;
}
