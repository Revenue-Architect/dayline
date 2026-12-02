import { streamSSE } from "hono/streaming";
import { memberWorkspaceIds } from "../../core/workspace.js";
import type { App, Ctx, Deps } from "../context.js";

/** Live updates (spec §4): one event stream for every workspace the person belongs to, with replay on reconnect. */
export function registerStream(app: App, d: Deps, requireUser: (c: Ctx, next: () => Promise<void>) => Promise<void>) {
  app.use("/api/stream", requireUser);
  app.get("/api/stream", async (c) => {
    const ws = await memberWorkspaceIds(d.db, c.get("userId"));
    const last = Number(c.req.header("last-event-id") ?? c.req.query("lastEventId") ?? NaN);
    return streamSSE(c, async (stream) => {
      const queue: { id: number; data: string; event: string }[] = [];
      let wake: (() => void) | null = null;
      const push = (id: number, ev: { type: string }) => { queue.push({ id, event: ev.type, data: JSON.stringify(ev) }); wake?.(); };
      if (Number.isFinite(last)) {
        const missed = d.hub.replay(ws, last);
        if (missed === null) for (const w0 of ws) push(d.hub.lastId, { type: "stream.reset", workspaceId: w0, data: {} } as never);
        else for (const m of missed) push(m.id, m.ev);
      }
      const unsub = d.hub.subscribe(ws, push);
      // The session is looked at again with each beat: signing out elsewhere, or a changed password, ends this stream too.
      // Only a look: an open tab must not keep a session alive past its time.
      let ended = false;
      const beat = setInterval(() => {
        void d.auth.api.getSession({ headers: c.req.raw.headers, query: { disableRefresh: true, disableCookieCache: true } }).then((s) => { if (!s) { ended = true; wake?.(); } }, () => undefined);
        queue.push({ id: d.hub.lastId, event: "heartbeat", data: JSON.stringify({ type: "heartbeat", at: new Date().toISOString() }) }); wake?.();
      }, d.streamBeatMs ?? 25_000);
      stream.onAbort(() => { unsub(); clearInterval(beat); wake?.(); });
      // A first connection starts its cursor at the newest event. A reconnect's hello carries no id: the replayed
      // events behind it move the cursor, so dropping before they arrive can't skip them (Codex audit 2026-11-29).
      const resuming = Number.isFinite(last);
      await stream.writeSSE({ ...(resuming ? {} : { id: String(d.hub.lastId) }), event: "hello", data: JSON.stringify({ type: "hello", workspaces: ws }) });
      try {
        while (!stream.aborted && !ended) {
          while (queue.length && !ended) { const m = queue.shift()!; await stream.writeSSE({ id: String(m.id), event: m.event, data: m.data }); }
          if (ended) break;
          await new Promise<void>((r) => { wake = r; });
          wake = null;
        }
      } finally { unsub(); clearInterval(beat); }
    });
  });
}
