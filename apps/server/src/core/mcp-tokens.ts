import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../db/pool.js";
import { newId } from "./ids.js";

export interface McpPrincipal { workspaceId: string; tokenId: string; actor: string; actorType: "runtime" | "external_client"; connectionId: string | null; scopes: string[]; grants?: string[] | null }

const hash = (t: string) => createHash("sha256").update(t).digest();

/** Create an MCP bearer token (`dlm_…`). The plaintext is returned once and never stored. */
export async function createMcpToken(db: Db, o: { workspaceId: string; actorType: "runtime" | "external_client"; actorLabel: string; connectionId?: string | null; scopes: string[]; grants?: string[] | null }) {
  const token = "dlm_" + randomBytes(24).toString("base64url");
  const id = newId("mct");
  await db.query(
    "insert into mcp_tokens(workspace_id,id,actor_type,actor_label,connection_id,token_hash,scopes,grants) values ($1,$2,$3,$4,$5,$6,$7,$8)",
    [o.workspaceId, id, o.actorType, o.actorLabel, o.connectionId ?? null, hash(token), o.scopes, o.grants ?? null],
  );
  return { id, token };
}

export async function resolveMcpToken(db: Db, token: string): Promise<McpPrincipal | null> {
  if (!token.startsWith("dlm_")) return null;
  const r = await db.query<{ workspace_id: string; id: string; actor_type: "runtime" | "external_client"; actor_label: string; connection_id: string | null; scopes: string[]; grants: string[] | null }>(
    "update mcp_tokens set last_used_at=now() where token_hash=$1 and revoked_at is null returning workspace_id,id,actor_type,actor_label,connection_id,scopes,grants",
    [hash(token)],
  );
  const row = r.rows[0];
  if (!row) return null;
  const actor = row.actor_type === "runtime" ? `agent:${row.connection_id ?? "runtime"}/${row.actor_label}` : `client:${row.actor_label}`;
  return { workspaceId: row.workspace_id, tokenId: row.id, actor, actorType: row.actor_type, connectionId: row.connection_id, scopes: row.scopes, grants: row.grants };
}

/** A workspace's live agent tokens, newest first (never the token itself). */
export async function listMcpTokens(db: Db, workspaceId: string) {
  const r = await db.query("select id, actor_type, actor_label, scopes, grants, created_at, last_used_at from mcp_tokens where workspace_id=$1 and revoked_at is null order by created_at desc", [workspaceId]);
  return r.rows.map((t) => ({ id: t.id, actorType: t.actor_type, label: t.actor_label, scopes: t.scopes, grants: t.grants, createdAt: t.created_at, lastUsedAt: t.last_used_at }));
}

/** Revoke a live token; false when there is no such live token. */
export async function revokeMcpToken(db: Db, workspaceId: string, id: string): Promise<boolean> {
  const r = await db.query("update mcp_tokens set revoked_at=now() where workspace_id=$1 and id=$2 and revoked_at is null", [workspaceId, id]);
  return r.rowCount === 1;
}
