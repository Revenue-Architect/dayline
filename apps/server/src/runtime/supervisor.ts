import type { HealthReport, RuntimeAdapter, RuntimeEvent } from "@dayline/contracts";
import type { Db } from "../db/pool.js";
import type { RealtimeHub } from "../core/realtime.js";
import { log } from "../core/log.js";

/**
 * One supervisor per runtime connection (architecture §5.2): a single upstream subscription,
 * normalised events fanned out to browsers, health every 30 s, status persisted.
 */
export class RuntimeSupervisor {
  private timer: NodeJS.Timeout | null = null;
  private last: HealthReport = { state: "down", latencyMs: null, version: null, lastError: "not connected yet" };
  private unsub: (() => void) | null = null;
  private connected = false;
  /** When the runtime was first seen down in a row, or null while it is up. Drives the "agent unreachable" card. */
  downSince: number | null = null;

  constructor(readonly workspaceId: string, readonly connectionId: string, readonly adapter: RuntimeAdapter, private db: Db, private hub: RealtimeHub,
    /** A turn ended: approved proposals sent in that session settle their outcome (spec §6.2 step 4). */
    private onTurnEnded?: (workspaceId: string, session: string, status: "ok" | "error" | "interrupted" | "unknown", usage?: Record<string, number>) => void,
    /** A turn started, the event stream came back (a live turn is replayed), the runtime became reachable (ADR-060). */
    private on: { turnStarted?: (workspaceId: string, session: string) => void; streamBack?: (workspaceId: string) => void; up?: (workspaceId: string) => void } = {}) {}

  get health() { return this.last; }

  async start() {
    this.unsub = this.adapter.subscribe((e) => this.onEvent(e));
    await this.tick();
    this.timer = setInterval(() => void this.tick(), 30_000);
  }

  /** Check now rather than at the next 30 s tick (Settings "Test connection"). */
  async refresh() { await this.tick(); return this.last; }

  async stop() { if (this.timer) clearInterval(this.timer); this.unsub?.(); await this.adapter.close(); }

  private async tick() {
    if (!this.connected) {
      try { const r = await this.adapter.connect(); this.connected = true; log.info("runtime connected", { type: this.adapter.type, version: r.detectedVersion }); }
      catch (e) { log.debug("runtime connect failed", { err: String(e) }); }
    }
    const before = this.last.state;
    this.last = await this.adapter.health();
    this.downSince = this.last.state === "down" ? (this.downSince ?? Date.now()) : null;
    await this.db.query("update runtime_connections set status=$3, last_error=$4, detected_version=coalesce($5, detected_version), capability_snapshot=coalesce(capability_snapshot, $6) where workspace_id=$1 and id=$2",
      [this.workspaceId, this.connectionId, this.last.state === "up" ? "connected" : this.last.state === "degraded" ? "degraded" : "disconnected", this.last.lastError ?? null, this.last.version, JSON.stringify(await this.adapter.describe())]).catch(() => {});
    this.hub.publish({ type: "runtime.status", workspaceId: this.workspaceId, data: { state: this.last.state, latencyMs: this.last.latencyMs, lastError: this.last.lastError } });
    if (before === "down" && this.last.state !== "down") this.on.up?.(this.workspaceId);
  }

  private onEvent(e: RuntimeEvent) {
    const ws = this.workspaceId;
    switch (e.t) {
      case "turn.started": this.hub.publish({ type: "turn.started", workspaceId: ws, data: { sessionId: e.session } }); this.on.turnStarted?.(ws, e.session); break;
      case "turn.delta": this.hub.publish({ type: "turn.delta", workspaceId: ws, data: { sessionId: e.session, text: e.text } }); break;
      case "turn.reasoning": this.hub.publish({ type: "turn.reasoning", workspaceId: ws, data: { sessionId: e.session, text: e.text } }); break;
      case "turn.tool": this.hub.publish({ type: "turn.tool", workspaceId: ws, data: { sessionId: e.session, phase: e.phase, toolId: e.toolId, name: e.name, input: e.input, output: e.output } }); break;
      case "turn.ended":
        this.hub.publish({ type: "turn.ended", workspaceId: ws, data: { sessionId: e.session, status: e.status, ...(e.error ? { error: e.error } : {}) } });
        this.onTurnEnded?.(ws, e.turn ?? e.session, e.status, e.usage);
        break;
      case "message": this.hub.publish({ type: "chat.message", workspaceId: ws, data: { sessionId: e.session, messageId: e.messageId, role: e.role, text: e.text } }); break;
      case "session.changed": this.hub.publish({ type: "session.updated", workspaceId: ws, data: { sessionId: e.session, title: e.title } }); break;
      case "connection": void this.tick(); break;
      case "replay.gap": this.hub.publish({ type: "stream.reset", workspaceId: ws, data: {} }); this.on.streamBack?.(ws); break; // browsers refetch open chats (spec §8.2)
    }
  }
}
