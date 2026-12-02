import type { InboxService } from "./service.js";
import type { OperationRunner } from "../../core/operations.js";
import { RUNTIME_DOWN_KEY } from "../../core/notify.js";

/** FR-NT-2: the agent unreachable for 30 minutes is a card (so it is in the Inbox, and notifies); back up, it resolves. */
export class RuntimeDownAlert {
  /** The outage already reported: dismissing its card must not bring a new one (and a push) every minute. */
  private alertedDownSince: number | null = null;

  constructor(
    private inbox: InboxService,
    /** Its card is written through the operation path, as Dayline itself (ADR-027). */
    private ops: OperationRunner,
    private workspaceId: string,
    private timeZone: string,
  ) {}

  async check(state: { downSince: number | null; type: string }, now = Date.now()): Promise<void> {
    const system = { workspaceId: this.workspaceId, actor: "system", role: "agent" as const };
    const live = await this.inbox.get(this.workspaceId, { dedupeKey: RUNTIME_DOWN_KEY });
    const open = live && (live.state === "open" || live.state === "snoozed");
    if (!state.downSince) this.alertedDownSince = null;
    if (state.downSince && now - state.downSince >= 30 * 60_000 && !open && this.alertedDownSince !== state.downSince) {
      this.alertedDownSince = state.downSince;
      const since = new Date(state.downSince).toLocaleTimeString("en-CA", { timeZone: this.timeZone, hour: "numeric", minute: "2-digit" });
      await this.ops.run(system, "inbox_publish", {
        dedupe_key: RUNTIME_DOWN_KEY,
        reopen: true,
        kind: "alert",
        priority: "urgent",
        title: "Your agent is unreachable",
        summary: `Dayline hasn't been able to reach your agent since ${since}. Background work is paused until it is back.`,
      });
    } else if (!state.downSince && open) {
      await this.ops.run(system, "inbox_update", {
        dedupe_key: RUNTIME_DOWN_KEY,
        resolve: "done",
        result: { summary: "Your agent is reachable again.", links: [] },
      });
    }
  }
}
