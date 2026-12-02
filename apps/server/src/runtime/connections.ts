import type { Db } from "../db/pool.js";

/** A workspace's one primary runtime connection id (v0.1: one per workspace, ADR-012). */
export const connectionIdOf = (workspaceId: string) => "rtc_" + workspaceId.slice(3);

/**
 * A placeholder connection: registered so a runtime token can be made before any runtime is paired
 * (Settings offers it), with a placeholder secret instead of a credential. Pairing or the local Talon
 * replaces that secret.
 */
const PLACEHOLDER_SECRET_PREFIX = "sec_placeholder_";
export const isPlaceholderSecret = (secretRef: string) => secretRef.startsWith(PLACEHOLDER_SECRET_PREFIX);

/** The primary connection's id, registering a placeholder one when there is none. Needs only the database. */
export async function primaryConnectionId(db: Db, workspaceId: string): Promise<string> {
  const rc = await db.query<{ id: string }>("select id from runtime_connections where workspace_id=$1 and is_primary", [workspaceId]);
  const existing = rc.rows[0]?.id;
  if (existing) return existing;
  // v0.1: no runtime adapter yet — register a placeholder primary connection so tokens are attributable.
  const sec = PLACEHOLDER_SECRET_PREFIX + workspaceId.slice(3, 11);
  await db.query("insert into secrets(workspace_id,id,kind,ciphertext,nonce,key_version) values ($1,$2,'placeholder',$3,$3,1) on conflict do nothing", [workspaceId, sec, Buffer.alloc(1)]);
  const id = connectionIdOf(workspaceId);
  await db.query("insert into runtime_connections(workspace_id,id,type,label,config,secret_ref,status) values ($1,$2,'talon','Talon (not connected)','{}',$3,'disconnected') on conflict do nothing", [workspaceId, id, sec]);
  return id;
}

/** The workspace's primary runtime connection as System Health shows it, or null. Needs only the database. */
export async function primaryConnectionStatus(db: Db, workspaceId: string) {
  const r = await db.query<{ type: string; label: string; status: string; compatibility: string; detected_version: string | null; bridge_protocol: number | null; last_error: string | null }>(
    "select type, label, status, compatibility, detected_version, bridge_protocol, last_error from runtime_connections where workspace_id=$1 and is_primary", [workspaceId]);
  return r.rows[0] ?? null;
}
