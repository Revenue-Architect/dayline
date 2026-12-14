import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { requireAdmin, type App, type Deps } from "../context.js";
import { log } from "../../core/log.js";

function token(key: string, ws: string, id: string) {
  return createHmac("sha256", key).update(JSON.stringify(["watch-hook/v1",ws,id])).digest("base64url");
}

const delivery = z.object({
  id: z.string().min(1).max(256),
  subject: z.string().min(1).max(200),
  event: z.string().min(1).max(200),
});

/** One provider callback per watch. An external event is a hint, never the action itself. */
export function registerWatchHooks(app: App, w: App, d: Deps) {
  const hooks = d.watchHooks;
  if (!hooks) return;
  w.get("/watches/:id/hook", async c => {
    requireAdmin(c, "Only an owner or admin can connect a webhook");
    const ws = c.get("scope").workspaceId, id = c.req.param("id");
    const r = await d.db.query("select config->>'subject' as subject from watches where workspace_id=$1 and id=$2", [ws,id]);
    if (!r.rowCount) return c.notFound();
    c.header("Cache-Control", "no-store");
    return c.json({ url:new URL("/api/watch-events/"+ws+"/"+id,d.publicUrl).href, token:token(hooks.key,ws,id), subject:r.rows[0].subject });
  });
  app.post("/api/watch-events/:ws/:id", async c => {
    const {ws,id} = c.req.param();
    const expected = Buffer.from("Bearer "+token(hooks.key,ws,id));
    const actual = Buffer.from(c.req.header("authorization") ?? "");
    if (expected.length !== actual.length || !timingSafeEqual(expected,actual)) return c.json({error:"Invalid webhook token"},401);
    const body = delivery.parse(await c.req.json().catch(() => null));
    const accepted = await hooks.event(ws,id,body.id,body.subject,body.event);
    if (accepted) void hooks.flush(ws).catch(e => log.warn("watch delivery pending", {err:String(e)}));
    return c.json({accepted},202);
  });
}
