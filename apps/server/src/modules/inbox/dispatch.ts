import type { Card, RuntimeAdapter } from "@dayline/contracts";
import { log } from "../../core/log.js";
import type { InboxService, ProposalDispatcher } from "./service.js";

/** What dispatch needs from the runtime side (the RuntimeRegistry fits): a workspace's runtime, its health, and two adapter calls. */
export interface DispatchRuntimes {
  get(workspaceId: string): { health: { state: string }; adapter: Pick<RuntimeAdapter, "createSession" | "sendTurn"> } | null;
}

/** The turn an approved proposal sends (spec §6.2 step 3): the approval block, then the instruction. */
function approvalTurn(card: Card & { approval?: { nonce: string; payload_sha256: string; approved_by: string | null } }): string {
  const payload = Object.fromEntries((card.body?.editable?.fields ?? []).map((f) => [f.name, f.value]));
  const block = { card_id: card.id, dedupe_key: card.dedupeKey, approval_nonce: card.approval!.nonce, payload_sha256: card.approval!.payload_sha256, approved_by: card.approval!.approved_by, approved_at: card.approvedAt, payload };
  return "```dayline_approval\n" + JSON.stringify(block) + "\n```\n" + (card.onApprove?.instruction ?? "");
}

/**
 * Proposal dispatch (spec §6.2): claim atomically, then send once, in a fresh session (Talon has no
 * idempotent send, so a fresh session keeps the turn unambiguous). Never waits for completion: the
 * agent resolves the card with inbox_update, or the sweep marks the outcome unknown after 10 minutes.
 * With no reachable runtime the card stays unclaimed and the sweep tries again.
 */
export function proposalDispatcher(inbox: InboxService, runtimes: DispatchRuntimes | undefined): ProposalDispatcher {
  return async (card) => {
    const sup = runtimes?.get(card.workspaceId);
    if (!sup || sup.health.state === "down") return;
    const claimed = await inbox.claimExecution(card.workspaceId, card.id);
    if (!claimed) return; // someone else claimed it, or it left `executing`
    const full = await inbox.get(card.workspaceId, { cardId: card.id });
    if (!full?.approval) return;
    try {
      const session = await sup.adapter.createSession({ title: `Approved: ${card.title}`.slice(0, 120) });
      const r = await sup.adapter.sendTurn({ runtimeSessionId: session.id, text: approvalTurn(full), origin: "dayline_approval", submissionId: `${card.id}:${full.approval.nonce}` });
      await inbox.recordExecutionRef(card.workspaceId, card.id, r.turnRef ?? session.id);
      log.info("proposal dispatched", { cardId: card.id, session: session.id });
    } catch (e) {
      // Claimed but not sent: Talon can't re-send safely, so the 10-minute sweep makes it "check outcome" (spec §6.2).
      log.warn("proposal dispatch failed", { cardId: card.id, err: String(e) });
    }
  };
}
