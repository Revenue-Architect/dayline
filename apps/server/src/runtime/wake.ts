import { MANIFESTS, WAKE_PREFIX } from "@dayline/contracts";
import type { Db } from "../db/pool.js";
import type { RuntimeRegistry } from "./registry.js";
import { log } from "../core/log.js";

const WAKE_TEXT = WAKE_PREFIX + " Call workspace_changes, then act on each change as workspace_guide describes for its module. If nothing needs doing, do nothing and reply only: OK";

/**
 * The optional wake (architecture §D.8): a latency shortcut, never the delivery. Only a person's change
 * to a verb the module offers (`wakeOn`) and the person switched on in Settings wakes the agent; the
 * agent's own writes never do, so it cannot react to itself. Changes inside the window share one
 * wake. If the runtime is down the wake is dropped: the agent's next heartbeat reads the feed anyway.
 */
export class Waker {
  private timers = new Map<string, NodeJS.Timeout>();
  constructor(private db: Db, private runtimes: RuntimeRegistry | undefined, private windowMs = 8_000) {}

  async consider(workspaceId: string, module: string, verb: string, actor: string) {
    if (!actor.startsWith("human:") || this.timers.has(workspaceId)) return;
    const man = MANIFESTS.find((m) => m.id === module);
    if (!man?.wakeOn?.includes(verb)) return;
    if (!(await this.wakeOn(workspaceId, module))) return;
    // Checked again after the query: two saves that arrive together share one window.
    if (this.timers.has(workspaceId)) return;
    this.timers.set(workspaceId, setTimeout(() => { this.timers.delete(workspaceId); void this.fire(workspaceId, module); }, this.windowMs));
  }

  private async wakeOn(workspaceId: string, module: string) {
    const row = (await this.db.query<{ enabled: boolean; config: { wake?: boolean } }>("select enabled, config from workspace_modules where workspace_id=$1 and module_id=$2", [workspaceId, module])).rows[0];
    return !!row?.config?.wake && row.enabled !== false;
  }

  private async fire(workspaceId: string, module: string) {
    // The person may have turned the module or its wake off during the window.
    if (!(await this.wakeOn(workspaceId, module).catch(() => false))) return;
    const sup = this.runtimes?.get(workspaceId);
    if (!sup?.adapter.wake || sup.health.state === "down") { log.info("wake skipped: runtime not reachable", { workspaceId }); return; }
    await sup.adapter.wake(WAKE_TEXT).then(() => log.info("agent woken", { workspaceId }), (e) => log.warn("wake failed", { workspaceId, err: String(e) }));
  }

  stop() { for (const t of this.timers.values()) clearTimeout(t); this.timers.clear(); }
}
