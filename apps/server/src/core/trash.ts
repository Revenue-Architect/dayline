import type { Db, Tx } from "../db/pool.js";
import { withTx } from "../db/pool.js";

/** A record type a module soft-deletes (`deleted_at`), and the table it lives in. Declared in code by the module, never from input. */
export interface TrashDecl { type: string; table: string }

/** Inside a transaction: delete the rows of one record type in the trash past retention, returning their workspace and ref. */
async function purgeTrashed(tx: Tx, decl: TrashDecl, retentionDays: number): Promise<{ workspace_id: string; ref: string }[]> {
  const r = await tx.query<{ workspace_id: string; id: string }>(
    `delete from ${decl.table} where deleted_at is not null and deleted_at < now() - make_interval(days => $1) returning workspace_id, id`,
    [retentionDays],
  );
  return r.rows.map((x) => ({ workspace_id: x.workspace_id, ref: `${decl.type}:${x.id}` }));
}

/** Inside a transaction: delete every entity_links row from or to these records. */
async function dropLinks(tx: Tx, purged: { workspace_id: string; ref: string }[]): Promise<void> {
  if (!purged.length) return;
  await tx.query(
    `delete from entity_links l
      using unnest($1::text[], $2::text[]) as d(workspace_id, ref)
      where l.workspace_id = d.workspace_id and (l.from_ref = d.ref or l.to_ref = d.ref)`,
    [purged.map((x) => x.workspace_id), purged.map((x) => x.ref)],
  );
}

/**
 * The trash sweep for one module (Decision 10): in one transaction, purge each declared record type in the
 * order declared, then their links in one statement. Returns how many records went.
 */
export async function sweepTrash(db: Db, trash: TrashDecl[], retentionDays = 30): Promise<number> {
  return withTx(db, async (tx) => {
    const purged: { workspace_id: string; ref: string }[] = [];
    // One push per row: spreading a large backlog into push() would exceed the engine's argument limit (Codex).
    for (const decl of trash) for (const row of await purgeTrashed(tx, decl, retentionDays)) purged.push(row);
    await dropLinks(tx, purged);
    return purged.length;
  });
}
