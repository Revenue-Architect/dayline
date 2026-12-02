import { z } from "zod";
import { DaylineContextV1, MAX_CONTEXT_BYTES, hasOp } from "@dayline/contracts";
import { AppError } from "../../core/errors.js";
import { moduleEnabled } from "../../core/module-state.js";
import { runtimeOf, type App, type Deps } from "../context.js";

/** Chat with the workspace's agent runtime (spec §3): sessions, files, models, commands, search, turns. */
export function registerChat(w: App, d: Deps) {
  w.get("/chat/sessions", async (c) => c.json(await runtimeOf(d, c).adapter.listSessions({ search: c.req.query("q") ?? undefined })));
  w.post("/chat/sessions", async (c) => {
    const body = z.object({ title: z.string().max(120).optional() }).parse(await c.req.json().catch(() => ({})));
    return c.json({ session: await runtimeOf(d, c).adapter.createSession({ title: body.title }) }, 201);
  });
  w.patch("/chat/sessions/:id", async (c) => {
    const body = z.object({ title: z.string().min(1).max(120) }).parse(await c.req.json());
    await runtimeOf(d, c).adapter.renameSession(c.req.param("id"), body.title); return c.json({ ok: true });
  });
  w.delete("/chat/sessions/:id", async (c) => { await runtimeOf(d, c).adapter.deleteSession(c.req.param("id")); return c.json({ ok: true }); });
  w.get("/chat/sessions/:id/history", async (c) => c.json(await runtimeOf(d, c).adapter.getHistory(c.req.param("id"), { before: c.req.query("before") ?? undefined, limit: Number(c.req.query("limit") ?? 100) })));
  // ---- runtime parity (report §3.3): tier 1 from declared operations, tier 3 as pass-through
  w.post("/chat/uploads", async (c) => {
    let name = c.req.header("x-filename") ?? "upload";
    try { name = decodeURIComponent(name); } catch { /* keep it as sent */ }
    name = name.slice(0, 200);
    const mime = c.req.header("content-type") ?? "application/octet-stream";
    const data = new Uint8Array(await c.req.arrayBuffer());
    if (!data.byteLength) throw new AppError("VALIDATION", "the file is empty");
    const { ref } = await runtimeOf(d, c).adapter.upload(data, { name, mime });
    return c.json({ ref, name, mime, size: data.byteLength }, 201);
  });
  w.get("/chat/media", async (c) => {
    const res = await runtimeOf(d, c).adapter.fetchMedia(c.req.query("ref") ?? "");
    if (!res.ok) throw new AppError("NOT_FOUND", "file not found");
    // Files come from the agent's side, so they must never run on Dayline's origin: only plain raster images
    // display inline; everything else downloads. nosniff and a sandbox CSP either way (Neon review, finding 2).
    const type = (res.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim().toLowerCase();
    const inline = ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(type);
    return new Response(res.body, { headers: {
      "content-type": inline ? type : "application/octet-stream", "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'",
      "content-disposition": inline ? "inline" : "attachment", "cache-control": "private, max-age=300",
    } });
  });
  w.get("/chat/sessions/:id/model", async (c) => {
    const m = runtimeOf(d, c).adapter.models;
    if (!m) return c.json({ models: null, effort: null });
    const id = c.req.param("id");
    const [models, effort] = await Promise.all([m.list(id), m.effort(id).catch(() => null)]);
    return c.json({ models, effort });
  });
  w.post("/chat/sessions/:id/model", async (c) => {
    const body = z.object({ model: z.string().min(1).max(200).optional(), effort: z.string().min(1).max(40).optional() }).parse(await c.req.json());
    const m = runtimeOf(d, c).adapter.models;
    if (!m) throw new AppError("VALIDATION", "this runtime does not offer model choice");
    if (body.model) await m.set(c.req.param("id"), body.model);
    if (body.effort) await m.setEffort(c.req.param("id"), body.effort);
    return c.json({ ok: true });
  });
  w.get("/chat/commands", async (c) => c.json({ commands: (await runtimeOf(d, c).adapter.listCommands?.()) ?? [] }));
  w.get("/chat/search", async (c) => {
    const q = (c.req.query("q") ?? "").trim();
    if (!q) throw new AppError("VALIDATION", "q is required");
    return c.json({ results: (await runtimeOf(d, c).adapter.searchMessages?.(q)) ?? [] });
  });

  w.post("/chat/sessions/:id/turns", async (c) => {
    const body = z.object({
      text: z.string().max(20_000), context: DaylineContextV1.optional(), idempotency_key: z.string().min(8).max(200),
      attachments: z.array(z.object({ ref: z.string().min(1).max(1000), name: z.string().max(200), mime: z.string().max(200) })).max(10).optional(),
    }).refine((b) => b.text.trim().length > 0 || (b.attachments?.length ?? 0) > 0, "text or an attachment is required").parse(await c.req.json());
    // The selected record must be a registered entity type of an enabled module (PRD §9.1).
    const kind = body.context?.selected?.kind;
    if (kind) {
      const mod = d.platform.modules.find((m) => m.manifest.entities.some((e) => e.type === kind));
      if (!mod || !(await moduleEnabled(d.db, c.get("scope").workspaceId, mod.manifest))) throw new AppError("VALIDATION", `context.selected.kind ${kind} is not a record type of an enabled module`);
    }
    const ctx = body.context ? JSON.stringify(body.context) : undefined;
    if (ctx && Buffer.byteLength(ctx) > MAX_CONTEXT_BYTES) throw new AppError("VALIDATION", "context block exceeds 1 KB");
    const r = await runtimeOf(d, c).adapter.sendTurn({ runtimeSessionId: c.req.param("id"), text: body.text, context: ctx, attachments: body.attachments, origin: "user", submissionId: body.idempotency_key });
    return c.json(r, 202);
  });
  w.post("/chat/sessions/:id/interrupt", async (c) => { await runtimeOf(d, c).adapter.interrupt(c.req.param("id")); return c.json({ ok: true }); });
  w.post("/chat/sessions/:id/queue", async (c) => {
    const body = z.object({ text: z.string().max(20_000) }).parse(await c.req.json());
    const adapter = runtimeOf(d, c).adapter;
    const caps = await adapter.describe();
    if (!adapter.queue || !hasOp(caps, "chat.turn_control", "queue.single_coalesced")) {
      throw new AppError("VALIDATION", "this runtime does not support queuing follow-ups");
    }
    await adapter.queue(c.req.param("id"), body.text);
    return c.json({ ok: true });
  });
}
