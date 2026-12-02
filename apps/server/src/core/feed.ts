import type { Change } from "@dayline/contracts";
import type { Db, Tx } from "../db/pool.js";
import type { TrashDecl } from "./trash.js";

/** Which module a feed verb belongs to: `tasks.task.*` is the Tasks module's, `inbox.card.*` the Inbox's. */
const moduleOfVerb = (verb: string) => verb.split(".")[0] ?? "";
const actorKind = (a: string): Change["actor"] => (a.startsWith("human:") ? "human" : a.startsWith("agent:") ? "agent" : a.startsWith("client:") ? "client" : "system");

/** A position in the feed: the last row read, as (transaction id, sequence). Serialised as "xid:seq". */
export interface FeedCursor { xid: string; seq: number }
export const START: FeedCursor = { xid: "0", seq: 0 };
export const formatCursor = (c: FeedCursor) => `${c.xid}:${c.seq}`;
export function parseCursor(s: string): FeedCursor | null {
  const m = /^(\d{1,20}):(\d{1,20})$/.exec(s);
  return m ? { xid: m[1]!, seq: Number(m[2]) } : null;
}

/**
 * Read the change feed (architecture §D.8): the `actions` log after `after`, in (xid, seq) order.
 * Only rows from transactions older than the reader's snapshot xmin are returned: those are final,
 * and every row written later has a larger xid, so a reader never skips a row that commits late.
 * `exclude` drops the caller's own writes from the result (no reacting to itself) but still moves
 * the cursor past them. Disabled modules' rows are dropped the same way.
 */
export async function readChanges(db: Db | Tx, workspaceId: string, o: { after: FeedCursor; limit: number; exclude?: string; enabled?: (module: string) => boolean; trash: TrashDecl[] }): Promise<{ changes: Change[]; cursor: FeedCursor; scanned: number }> {
  // A row about a record in the trash is skipped: one join per soft-deleted record type the modules declare.
  const joins = o.trash.map((d, i) => `
       left join ${d.table} d${i} on d${i}.workspace_id = a.workspace_id and a.subject like '${d.type}:%' and d${i}.id = substring(a.subject from ${d.type.length + 2})`).join("");
  const deleted = o.trash.length ? o.trash.map((_, i) => `d${i}.deleted_at is not null`).join(" or ") : "false";
  const r = await db.query<{ xid: string; seq: string; verb: string; subject: string; actor: string; at: string; title: string | null; deleted: boolean }>(
    `select a.xid::text, a.seq::text, a.verb, a.subject, a.actor, a.at, coalesce(a.after->>'title', c.title) as title,
            (${deleted}) as deleted
       from actions a
       left join cards c on c.workspace_id = a.workspace_id and a.subject like 'inbox:card:%' and c.id = substring(a.subject from 12)${joins}
      where a.workspace_id = $1 and (a.xid, a.seq) > ($2::xid8, $3::bigint) and a.xid < pg_snapshot_xmin(pg_current_snapshot())
      order by a.xid, a.seq limit $4`,
    [workspaceId, o.after.xid, o.after.seq, o.limit]);
  let cursor = o.after;
  const changes: Change[] = [];
  for (const row of r.rows) {
    cursor = { xid: row.xid, seq: Number(row.seq) };
    if (row.deleted) continue;
    if (o.exclude && row.actor === o.exclude) continue;
    if (o.enabled && !o.enabled(moduleOfVerb(row.verb))) continue;
    // A link event names its source record: only for a reader of that module (Codex L2).
    if (o.enabled && row.verb.startsWith("link.") && !o.enabled(String(row.subject).split(":")[0]!)) continue;
    changes.push({ seq: cursor.seq, verb: row.verb, ref: row.subject, title: row.title, actor: actorKind(row.actor), at: row.at });
  }
  return { changes, cursor, scanned: r.rows.length };
}
