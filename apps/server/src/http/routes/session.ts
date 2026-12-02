import { getCookie, setCookie } from "hono/cookie";
import { randomBytes } from "node:crypto";
import { ensureSetupCode, trustedOrigins, userProfile } from "../../core/auth.js";
import { workspacesOf } from "../../core/workspace.js";
import type { App, Ctx, Deps } from "../context.js";

/** Who is signed in, their workspaces, and the CSRF token the web app sends back on writes. */
export function registerMe(app: App, d: Deps, requireUser: (c: Ctx, next: () => Promise<void>) => Promise<void>) {
  // Before sign-in: does this install still need its owner? (The web app then shows setup instead of sign-in.)
  // `url` and `origins`: where sign-in works (Better Auth refuses any other origin), so the card can send people there.
  app.get("/api/setup", async (c) => {
    const needed = d.setup ? await ensureSetupCode(d.db, d.setup, d.publicUrl) : (await d.db.query("select 1 from users limit 1")).rowCount === 0;
    return c.json({ needed, url: d.publicUrl, origins: trustedOrigins(d.publicUrl) });
  });
  app.use("/api/me", requireUser);
  app.get("/api/me", async (c) => {
    let csrf = getCookie(c, "dl_csrf");
    if (!csrf) { csrf = randomBytes(24).toString("base64url"); setCookie(c, "dl_csrf", csrf, { path: "/", sameSite: "Lax", httpOnly: false }); }
    const user = await userProfile(d.db, c.get("userId"));
    const workspaces = await workspacesOf(d.db, c.get("userId"));
    return c.json({ user, workspaces, csrf });
  });
}
