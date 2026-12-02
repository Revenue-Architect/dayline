import { z } from "zod";
import { AppError } from "../../core/errors.js";
import { deletePushSubscription, savePushSubscription } from "../../core/notify.js";
import type { App, Deps } from "../context.js";

/** Web Push (ADR-034): this device's subscription; notifications themselves come only from cards. */
export function registerPush(w: App, d: Deps) {
  w.get("/push/key", async (c) => {
    if (!d.notifier) throw new AppError("VALIDATION", "push is not set up on this server");
    return c.json({ publicKey: (await d.notifier.keys(c.get("scope").workspaceId)).publicKey });
  });
  w.post("/push/subscriptions", async (c) => {
    const body = z.object({ endpoint: z.string().url().max(2000), keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }) }).parse(await c.req.json());
    await savePushSubscription(d.db, c.get("scope").workspaceId, c.get("userId"), body, c.req.header("user-agent") ?? "");
    return c.json({ ok: true }, 201);
  });
  w.delete("/push/subscriptions", async (c) => {
    const body = z.object({ endpoint: z.string().max(2000) }).parse(await c.req.json());
    await deletePushSubscription(d.db, c.get("scope").workspaceId, c.get("userId"), body.endpoint);
    return c.json({ ok: true });
  });
  /** A test notification to this person's devices: the one-hour device check (delivery plan M3d item 4, step 0). */
  w.post("/push/test", async (c) => {
    if (!d.notifier) throw new AppError("VALIDATION", "push is not set up on this server");
    const r = await d.notifier.send(c.get("scope").workspaceId, { title: "Dayline test", body: "Notifications reach this device.", tag: "dayline-test", url: "/settings" }, c.get("userId"));
    return c.json(r);
  });
}
