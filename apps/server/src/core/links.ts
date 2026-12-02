import type { Db, Tx } from "../db/pool.js";
import { AppError } from "./errors.js";
import { granted, type RefInfo, type ServerModule } from "./operations.js";
import { moduleEnabled } from "./module-state.js";
import type { McpPrincipal } from "./mcp-tokens.js";
import { splitRef } from "@dayline/contracts";

export type ParsedRef = NonNullable<ReturnType<typeof splitRef>>;

export function parseRef(ref: string): ParsedRef {
  const p = splitRef(ref);
  if (!p) throw new AppError("VALIDATION", `"${ref}" is not a <module>:<type>:<id> reference`);
  return p;
}

/**
 * One link table across every module (architecture §12.3): typed keys inside a module, `entity_links`
 * between modules. Both ends are checked against the registered entity types of enabled modules, and
 * must exist, before a link is written. When an agent token is given (`p`), its grants apply too:
 * it reads only records of modules it may read, and links only from a module it may write.
 */
export class Links {
  constructor(private modules: () => ServerModule[]) {}

  private owner(ref: ParsedRef): ServerModule | null {
    return this.modules().find((m) => m.manifest.id === ref.module && m.manifest.entities.some((e) => e.type === `${ref.module}:${ref.type}`)) ?? null;
  }

  /**
   * Whether a reader may see that a ref exists at all: only when its module is known and on, and readable by the
   * agent token when one reads (Codex L1: a card's stored links named an invoice to an Inbox-only token, and after
   * Finance was turned off).
   */
  async visible(db: Db | Tx, workspaceId: string, ref: string, agent?: McpPrincipal): Promise<boolean> {
    let p: ParsedRef;
    try { p = parseRef(ref); } catch { return false; }
    const mod = this.owner(p);
    if (!mod || !(await moduleEnabled(db, workspaceId, mod.manifest))) return false;
    return !agent || granted(agent, mod.manifest.id, "read");
  }

  /** The current record behind a ref, or null when its module is unknown, off, or the record is gone. */
  async resolve(db: Db | Tx, workspaceId: string, ref: string, agent?: McpPrincipal): Promise<RefInfo | null> {
    const p = parseRef(ref);
    const mod = this.owner(p);
    if (!mod?.resolveRef || !(await moduleEnabled(db, workspaceId, mod.manifest))) return null;
    if (agent && !granted(agent, mod.manifest.id, "read")) return null;
    return mod.resolveRef(db as Db, workspaceId, p.type, p.id, agent);
  }

  async assertExists(db: Db | Tx, workspaceId: string, ref: string, agent?: McpPrincipal): Promise<RefInfo> {
    const p = parseRef(ref);
    if (!this.owner(p)) throw new AppError("VALIDATION", `${p.module}:${p.type} is not a registered entity type`);
    const info = await this.resolve(db, workspaceId, ref, agent);
    if (!info) throw new AppError("NOT_FOUND", `${ref} does not exist, or its module is turned off`);
    return info;
  }

  /** Write one link (idempotent). Returns true when it is new. */
  async add(tx: Tx, workspaceId: string, from: string, to: string, kind: string, actor: string, agent?: McpPrincipal): Promise<boolean> {
    if (from === to) throw new AppError("VALIDATION", "a record cannot be linked to itself");
    const fromModule = parseRef(from).module;
    if (agent && !granted(agent, fromModule, "write")) throw new AppError("FORBIDDEN", `this agent has no write grant for ${fromModule}`, { module: fromModule });
    await this.assertExists(tx, workspaceId, from, agent);
    await this.assertExists(tx, workspaceId, to, agent);
    const r = await tx.query("insert into entity_links(workspace_id,from_ref,to_ref,kind,created_by) values ($1,$2,$3,$4,$5) on conflict do nothing", [workspaceId, from, to, kind, actor]);
    return r.rowCount === 1;
  }

  /** Remove one link (or all link kinds between `from` and `to` when `kind` is omitted). Returns true when removed. */
  async remove(tx: Tx, workspaceId: string, from: string, to: string, kind?: string, agent?: McpPrincipal): Promise<boolean> {
    const fromModule = parseRef(from).module;
    if (agent && !granted(agent, fromModule, "write")) throw new AppError("FORBIDDEN", `this agent has no write grant for ${fromModule}`, { module: fromModule });
    // An empty kind is still a kind (a card may make one): only leaving `kind` out removes every kind.
    const r = kind !== undefined
      ? await tx.query("delete from entity_links where workspace_id=$1 and from_ref=$2 and to_ref=$3 and kind=$4", [workspaceId, from, to, kind])
      : await tx.query("delete from entity_links where workspace_id=$1 and from_ref=$2 and to_ref=$3", [workspaceId, from, to]);
    return (r.rowCount ?? 0) > 0;
  }

  /** Records one hop away, in both directions, with their current titles; links to records that are gone or off are left out. */
  async neighbours(db: Db, workspaceId: string, ref: string, agent?: McpPrincipal): Promise<{ ref: string; kind: string; direction: "out" | "in"; title: string }[]> {
    const r = await db.query<{ from_ref: string; to_ref: string; kind: string }>(
      "select from_ref, to_ref, kind from entity_links where workspace_id=$1 and (from_ref=$2 or to_ref=$2) order by created_at", [workspaceId, ref]);
    const out: { ref: string; kind: string; direction: "out" | "in"; title: string }[] = [];
    for (const row of r.rows) {
      const other = row.from_ref === ref ? row.to_ref : row.from_ref;
      let info: RefInfo | null = null;
      try { info = await this.resolve(db, workspaceId, other, agent); } catch { info = null; }
      if (info) out.push({ ref: other, kind: row.kind, direction: row.from_ref === ref ? "out" : "in", title: info.title });
    }
    return out;
  }
}
