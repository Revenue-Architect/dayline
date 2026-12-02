import { CalendarChoiceInput, OAuthClientInput } from "@dayline/contracts";
import { AppError } from "../../core/errors.js";
import { log } from "../../core/log.js";
import { requireAdmin, type App, type Deps } from "../context.js";

/** MCP Apps servers count as integrations: one refusal for both. */
export const MANAGE_INTEGRATIONS = "only owners and admins can manage integrations";

/**
 * Google sends the browser back here after consent (a top-level GET, so no CSRF header): the session says
 * who it is, the single-use state says which workspace. The person lands on Settings either way.
 */
export function registerOAuthCallback(app: App, d: Deps) {
  app.get("/api/oauth/google/callback", async (c) => {
    const back = (q: Record<string, string>) => c.redirect(`/settings?${new URLSearchParams(q)}`, 302);
    if (c.req.query("error")) return back({ calendar: "error", reason: c.req.query("error") === "access_denied" ? "You declined access on Google's page." : `Google answered: ${c.req.query("error")}` });
    const s = await d.auth.api.getSession({ headers: c.req.raw.headers });
    if (!s) return back({ calendar: "error", reason: "Sign in to Dayline first, then connect again." });
    const state = c.req.query("state") ?? "", code = c.req.query("code") ?? "";
    if (!state || !code || !d.calendar) return back({ calendar: "error", reason: "Google's reply was incomplete. Connect again." });
    try { await d.calendar.finish(s.user.id, state, code); return back({ calendar: "connected" }); }
    catch (e) { log.warn("google calendar connect failed", { err: String(e) }); return back({ calendar: "error", reason: e instanceof AppError ? e.message : "Connecting failed. Try again." }); }
  });
}

/** Integrations (M3c; spec §3, §11): the workspace's own Google client, then connect, choose calendars, disconnect. */
export function registerIntegrations(w: App, d: Deps) {
  const calendarOf = () => { if (!d.calendar) throw new AppError("INTEGRATION_UNAVAILABLE", "the calendar is not set up on this server"); return d.calendar; };
  const integrations = async (ws: string) => ({ client: await calendarOf().clientInfo(ws), accounts: await calendarOf().accounts(ws) });
  w.get("/integrations", async (c) => c.json(await integrations(c.get("scope").workspaceId)));
  w.put("/integrations/google/client", async (c) => {
    requireAdmin(c, MANAGE_INTEGRATIONS);
    const body = OAuthClientInput.parse(await c.req.json());
    await calendarOf().setClient(c.get("scope").workspaceId, body);
    return c.json(await integrations(c.get("scope").workspaceId));
  });
  w.post("/integrations/google/start", async (c) => { requireAdmin(c, MANAGE_INTEGRATIONS); return c.json(await calendarOf().start(c.get("scope").workspaceId, c.get("userId"))); });
  w.get("/integrations/:id/calendars", async (c) => c.json({ calendars: await calendarOf().availableCalendars(c.get("scope").workspaceId, c.req.param("id")) }));
  w.put("/integrations/:id/calendars", async (c) => {
    requireAdmin(c, MANAGE_INTEGRATIONS);
    const body = CalendarChoiceInput.parse(await c.req.json());
    return c.json({ account: await calendarOf().chooseCalendars(c.get("scope").workspaceId, c.req.param("id"), body.calendars) });
  });
  w.delete("/integrations/:id", async (c) => { requireAdmin(c, MANAGE_INTEGRATIONS); await calendarOf().disconnect(c.get("scope").workspaceId, c.req.param("id")); return c.json({ ok: true }); });
}
