import { createHash } from "node:crypto";
import type { Tx } from "../db/pool.js";
import { AppError } from "./errors.js";

function requestHash(body: unknown): Buffer {
  return createHash("sha256").update(canonicalJson(body)).digest();
}

export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(o[k])).join(",") + "}";
}

/**
 * Reserve an idempotency key inside the caller's transaction (spec §6.1, Codex finding 8).
 * Returns the stored response for a completed replay, or null when the caller should execute.
 * The caller must call `completeIdempotency` in the same transaction.
 */
export async function reserveIdempotency(tx: Tx, workspaceId: string, actor: string, key: string, body: unknown): Promise<unknown | null> {
  const hash = requestHash(body);
  const ins = await tx.query(
    "insert into idempotency_keys(workspace_id,actor,key,request_hash,status) values ($1,$2,$3,$4,'in_progress') on conflict do nothing returning key",
    [workspaceId, actor, key, hash],
  );
  if (ins.rowCount === 1) return null;
  const r = await tx.query<{ request_hash: Buffer; status: string; response: unknown }>(
    "select request_hash, status, response from idempotency_keys where workspace_id=$1 and actor=$2 and key=$3 for update",
    [workspaceId, actor, key],
  );
  const row = r.rows[0];
  if (!row) return null;
  if (!row.request_hash.equals(hash)) throw new AppError("VALIDATION", "idempotency_key reused with a different request");
  if (row.status !== "completed") throw new AppError("IDEMPOTENCY_IN_PROGRESS", "the same request is still in progress", undefined, true);
  return row.response;
}

export async function completeIdempotency(tx: Tx, workspaceId: string, actor: string, key: string, response: unknown, statusCode = 200) {
  await tx.query(
    "update idempotency_keys set status='completed', status_code=$5, response=$4 where workspace_id=$1 and actor=$2 and key=$3",
    [workspaceId, actor, key, JSON.stringify(response), statusCode],
  );
}
