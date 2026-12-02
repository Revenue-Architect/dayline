import { migrationState } from "../../db/migrate.js";
import { primaryConnectionStatus } from "../../runtime/connections.js";
import type { App, Deps } from "../context.js";

/** Liveness and readiness, outside any session. */
export function registerProbes(app: App, d: Deps) {
  app.get("/healthz", (c) => c.json({ ok: true, version: d.version }));
  app.get("/readyz", async (c) => { await d.db.query("select 1"); return c.json({ ok: true }); });
}

/** System Health (FR-OP-1): what is running and whether it works, for the person who looks after it. */
export function registerSystemHealth(w: App, d: Deps) {
  w.get("/health", async (c) => {
    const ws = c.get("scope").workspaceId;
    const [migrations, rc] = await Promise.all([migrationState(d.db), primaryConnectionStatus(d.db, ws)]);
    const sup = d.runtimes?.get(ws);
    return c.json({ version: d.version, migrations, runtime: rc ? { ...rc, health: sup?.health ?? null } : null });
  });
}
