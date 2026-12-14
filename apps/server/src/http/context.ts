import type { Context, Hono } from "hono";
import { getCookie } from "hono/cookie";
import { timingSafeEqual } from "node:crypto";
import type { RuntimeRegistry } from "../runtime/registry.js";
import type { Db } from "../db/pool.js";
import type { Auth, OwnerSetup } from "../core/auth.js";
import { AppError } from "../core/errors.js";
import { isAdmin, membershipRole, type WorkspaceScope } from "../core/workspace.js";
import type { InboxService } from "../modules/inbox/service.js";
import type { RealtimeHub } from "../core/realtime.js";
import type { Platform } from "../core/platform.js";
import type { Notifier } from "../core/notify.js";
import type { CalendarService } from "../modules/calendar/service.js";
import type { McpApps } from "../core/mcp-apps.js";
import type { IntegrationsService } from "../modules/integrations/service.js";

/** What the HTTP app is built from. The optional parts are the services a server may run without. */
export interface Deps { watchHooks?: { key: string; event(ws:string,id:string,eventId:string,subject:string,event:string):Promise<boolean>; flush(ws:string):Promise<void> }; db: Db; auth: Auth; setup?: OwnerSetup; inbox: InboxService; hub: RealtimeHub; platform: Platform; version: string; publicUrl: string; runtimes?: RuntimeRegistry; webDist?: string; notifier?: Notifier; calendar?: CalendarService; mcpApps?: McpApps; integrations?: IntegrationsService; /** How often a live stream beats and looks at its session again; 25 s. */ streamBeatMs?: number }
type Vars = { userId: string; scope: WorkspaceScope };
export type Env = { Variables: Vars };
export type App = Hono<Env>;
export type Ctx = Context<Env>;

/** Session, and CSRF for anything but a read. */
export const requireUser = (d: Deps) => async (c: Ctx, next: () => Promise<void>) => {
  const s = await d.auth.api.getSession({ headers: c.req.raw.headers });
  if (!s) throw new AppError("UNAUTHENTICATED", "sign in first");
  c.set("userId", s.user.id);
  if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
    const cookie = getCookie(c, "dl_csrf") ?? "";
    const header = c.req.header("x-csrf") ?? "";
    if (!cookie || cookie.length !== header.length || !timingSafeEqual(Buffer.from(cookie), Buffer.from(header))) throw new AppError("FORBIDDEN", "missing or wrong CSRF token");
  }
  await next();
};

/** Membership of the `:ws` workspace; sets the request's scope. */
export const requireWorkspace = (d: Deps) => async (c: Ctx, next: () => Promise<void>) => {
  const ws = c.req.param("ws")!;
  const role = await membershipRole(d.db, ws, c.get("userId"));
  if (!role) throw new AppError("FORBIDDEN", "not a member of this workspace");
  c.set("scope", { workspaceId: ws, actor: `human:${c.get("userId")}`, role });
  await next();
};

/** Owners and admins only; each route says what was refused. */
export const requireAdmin = (c: Ctx, message: string) => { if (!isAdmin(c.get("scope").role)) throw new AppError("FORBIDDEN", message); };

/** The workspace's agent runtime, or RUNTIME_UNAVAILABLE. */
export const runtimeOf = (d: Deps, c: Ctx) => {
  const sup = d.runtimes?.get(c.get("scope").workspaceId);
  if (!sup) throw new AppError("RUNTIME_UNAVAILABLE", "no agent runtime is configured for this workspace");
  return sup;
};
