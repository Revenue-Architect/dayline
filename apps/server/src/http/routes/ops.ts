import type { App, Deps } from "../context.js";

/** The one path for module operations from the web app (ADR-027): what a person may run, and running one. */
export function registerOps(w: App, d: Deps) {
  w.get("/ops", (c) => c.json({ operations: d.platform.runner.personOps() }));
  w.post("/ops/:name", async (c) => {
    const input = await c.req.json().catch(() => ({}));
    return c.json(await d.platform.runner.run(c.get("scope"), c.req.param("name"), input));
  });
}
