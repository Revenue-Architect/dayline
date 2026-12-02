import type { Tx } from "../db/pool.js";
import { newId } from "./ids.js";

/** Append-only action log (FR-IN-10). Secrets must be redacted by the caller before `before`/`after`. */
export async function recordAction(tx: Tx, a: {
  workspaceId: string; actor: string; verb: string; subject: string;
  before?: unknown; after?: unknown; runtimeTurnRef?: string | null; correlationId?: string | null;
}): Promise<string> {
  const id = newId("act");
  await tx.query(
    "insert into actions(workspace_id,id,actor,verb,subject,before,after,runtime_turn_ref,correlation_id) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [a.workspaceId, id, a.actor, a.verb, a.subject, a.before === undefined ? null : JSON.stringify(a.before), a.after === undefined ? null : JSON.stringify(a.after), a.runtimeTurnRef ?? null, a.correlationId ?? null],
  );
  return id;
}
