import type { z } from "zod";
import type { BusyBlock, DatedItem, ModuleManifest, OpMap, OpName } from "@dayline/contracts";
import type { Db, Tx } from "../db/pool.js";
import { withTx } from "../db/pool.js";
import { AppError } from "./errors.js";
import { recordAction } from "./actions.js";
import { completeIdempotency, reserveIdempotency } from "./idempotency.js";
import type { McpPrincipal } from "./mcp-tokens.js";
import type { WorkspaceScope } from "./workspace.js";
import type { TrashDecl } from "./trash.js";
import { moduleEnabled } from "./module-state.js";
import { log } from "./log.js";

/**
 * The one operation path for people and agents (ADR-027, architecture §D.5). A REST route and an MCP
 * tool both end up in `runOperation`; neither holds a rule of its own.
 */
export type Effect = "read" | "write";

export interface OpScope extends WorkspaceScope {
  /** Set when the caller is an agent token: its grants decide which modules it may use. */
  principal?: McpPrincipal;
}

/**
 * One change written by an operation: becomes an `actions` row (the change feed) and a live update. `module` is set
 * only for a change made in another module inside this operation's transaction ("Track it" creates a task).
 */
export interface OpChange { verb: string; ref: string; title?: string | null; before?: unknown; after?: unknown; module?: string }

interface OpContext { tx: Tx; scope: OpScope; db: Db }

export interface Operation<I = unknown, O = unknown> {
  /** snake_case with the module prefix; also the MCP tool name when `tool` is set. */
  name: string;
  module: string;
  effect: Effect;
  /** Who may call it at all. Human-only operations (approve, edit a draft) never get a `tool`. */
  actors: ("human" | "agent")[];
  /** false: a person runs it only from its own screen, never from generated UI (ADR-031). */
  generatedUi?: false;
  input: z.ZodType<I>;
  /** Present = exposed over MCP to agents with the grant. */
  tool?: { description: string };
  /**
   * Runs inside the operation's transaction; returns the result and the changes it made. `afterCommit` runs once the
   * write has committed (live updates, sending an approved action), never on an idempotent replay.
   */
  handler?: (ctx: OpContext, input: I) => Promise<{ result: O; changes?: OpChange[]; afterCommit?: () => void | Promise<void> }>;
  /** A read that needs no transaction of its own. */
  direct?: (scope: OpScope, input: I) => Promise<O>;
}

/** True only when A and B are each assignable to the other. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** `unknown` when a schema's wire input is the contract's; otherwise a type no schema has, so tsc names the mismatch. */
type InputMatches<S extends z.ZodType, N extends OpName> = Same<z.input<S>, OpMap[N]["input"]> extends true ? unknown : { "input schema differs from OpMap": OpMap[N]["input"] };

/**
 * An operation checked against its contract (C1): the name is an `OpMap` key, the input schema's wire type is
 * `OpMap[name]["input"]`, the handler or `direct` receives the parsed input, and what it returns is
 * `OpMap[name]["output"]`. The checked definition is then stored in the module's list like any other.
 */
export function defineOp<N extends OpName, S extends z.ZodType>(
  op: Omit<Operation<z.output<S>, OpMap[N]["output"]>, "name" | "input"> & { name: N; input: S & InputMatches<S, N> },
): Operation<any, any> {
  return op;
}

export interface RefInfo { ref: string; title: string; summary?: string | null; record: unknown }
export interface SearchHit { ref: string; title: string; snippet: string | null; updatedAt: string }

export interface ServerModule {
  manifest: ModuleManifest;
  operations: Operation<any, any>[];
  /** Record types this module soft-deletes, in sweep order: the trash sweep and the change feed read this, so core never names a module's tables. */
  trash?: TrashDecl[];
  /** How the agent should use this module; served by workspace_guide (MCP `instructions` don't reach the model on Talon or Hermes). */
  guide?: string;
  /** Resolve `<module>:<type>:<id>` to its current record, or null when it does not exist. */
  /** `principal` is the agent token reading, when it is one: a module filters what that token may not read (data from other modules). */
  resolveRef?: (db: Db, workspaceId: string, type: string, id: string, principal?: McpPrincipal) => Promise<RefInfo | null>;
  search?: (db: Db, workspaceId: string, query: string, limit: number) => Promise<SearchHit[]>;
  /** Work still waiting, as counts, reported by workspace_changes even when nothing changed (fix plan, finding 2). */
  pending?: (db: Db | Tx, workspaceId: string) => Promise<Record<string, number>>;
  /** Applied to a write's stored result before an idempotent replay returns it, so a cached response can't carry what a fresh one no longer would. */
  replay?: (result: unknown) => unknown;
  /**
   * Time this module holds as busy in [from, to) (spec 2026-12-01 §3.3, D11): Tasks answers with planned blocks.
   * Gathered by the composition root for free time and load, so Calendar never reads another module's tables.
   */
  busy?: (db: Db | Tx, workspaceId: string, from: string, to: string) => Promise<BusyBlock[]>;
  /** Dates this module holds in [from, to): deadlines, targets, expected closes. `principal` filters as resolveRef does. */
  dated?: (db: Db | Tx, workspaceId: string, from: string, to: string, principal?: McpPrincipal) => Promise<Omit<DatedItem, "module">[]>;
}

/** Busy time and dates gathered from every module that is on and that the reader may read (spec 2026-12-01 §3.3). */
export interface Readers {
  busy: (db: Db | Tx, workspaceId: string, from: string, to: string, principal?: McpPrincipal) => Promise<BusyBlock[]>;
  dated: (db: Db | Tx, workspaceId: string, from: string, to: string, principal?: McpPrincipal) => Promise<DatedItem[]>;
}
export function gatherReaders(all: () => ServerModule[]): Readers {
  const readable = async (db: Db | Tx, ws: string, principal: McpPrincipal | undefined, has: (m: ServerModule) => boolean) => {
    const out: ServerModule[] = [];
    for (const m of all()) if (has(m) && (await moduleReadable(db, ws, m.manifest, principal))) out.push(m);
    return out;
  };
  return {
    busy: async (db, ws, from, to, principal) => (await Promise.all((await readable(db, ws, principal, (m) => !!m.busy)).map((m) => m.busy!(db, ws, from, to)))).flat(),
    dated: async (db, ws, from, to, principal) => (await Promise.all((await readable(db, ws, principal, (m) => !!m.dated)).map(async (m) => (await m.dated!(db, ws, from, to, principal)).map((d) => ({ ...d, module: m.manifest.id }))))).flat(),
  };
}

/** Can this reader see a module's data at all: the module is on and, for an agent token, it may read it. */
export async function moduleReadable(db: Db | Tx, workspaceId: string, mod: ModuleManifest, principal?: McpPrincipal): Promise<boolean> {
  return (await moduleEnabled(db, workspaceId, mod)) && (!principal || granted(principal, mod.id, "read"));
}

/**
 * May this agent token use this module with this effect? An explicit grant list (`tasks:write`,
 * `notes:read`, `*:write`) wins; otherwise the token's scopes: `rw` → everything, `publish` → write to
 * the Inbox and read everything, `read` → read everything. Write implies read.
 */
export function granted(p: McpPrincipal, module: string, effect: Effect, op?: string): boolean {
  // The workspace tools (guide, search, context, changes, link) read across modules; each module's own
  // grant still filters what they return. Linking is a write, allowed to any token that may write somewhere; any other
  // workspace write (working hours) follows the grants like a module's.
  if (module === "workspace" && (effect === "read" || op === "workspace_link" || op === "workspace_unlink"))
    return effect === "read" || (p.grants?.length ? p.grants.some((g) => g.endsWith(":write")) : p.scopes.includes("rw") || p.scopes.includes("publish"));
  if (p.grants && p.grants.length) {
    const ok = (e: Effect) => p.grants!.includes(`${module}:${e}`) || p.grants!.includes(`*:${e}`);
    return effect === "read" ? ok("read") || ok("write") : ok("write");
  }
  const s = new Set(p.scopes);
  if (s.has("rw")) return true;
  if (effect === "read") return s.has("read") || s.has("publish");
  return s.has("publish") && module === "inbox";
}

export class OperationRunner {
  constructor(
    private db: Db,
    private modules: ServerModule[],
    /** After commit: live updates and the wake decision. */
    private onChange: (workspaceId: string, module: string, change: OpChange, actor: string) => void = () => {},
  ) {}

  /** The operations generated UI may run for a person, and whether each only reads: what it may Query or Mutate (ADR-031). */
  personOps(): { name: string; module: string; effect: Effect }[] {
    return this.modules.flatMap((m) => m.operations.filter((o) => o.actors.includes("human") && o.generatedUi !== false).map((o) => ({ name: o.name, module: m.manifest.id, effect: o.effect })));
  }

  op(name: string): { mod: ServerModule; op: Operation<any, any> } {
    for (const mod of this.modules) { const op = mod.operations.find((o) => o.name === name); if (op) return { mod, op }; }
    throw new AppError("NOT_FOUND", `no operation named ${name}`);
  }

  async run<O = unknown>(scope: OpScope, name: string, raw: unknown): Promise<O> {
    const { mod, op } = this.op(name);
    // 1. The module must be on. This is what makes a stale cached tool list harmless.
    if (!(await moduleEnabled(this.db, scope.workspaceId, mod.manifest)))
      throw new AppError("MODULE_DISABLED", scope.role === "agent"
        ? `The ${mod.manifest.title} module is turned off in this workspace. Do not retry; tell the user if they asked for it.`
        : `${mod.manifest.title} is turned off. You can turn it on in Settings.`, { module: mod.manifest.id });
    // 2. This kind of actor, with this grant.
    const kind = scope.role === "agent" ? "agent" : "human";
    if (!op.actors.includes(kind)) throw new AppError("FORBIDDEN", `${name} is not available to ${kind === "agent" ? "agents" : "people"}`);
    if (kind === "agent" && scope.principal && !granted(scope.principal, mod.manifest.id, op.effect, op.name))
      throw new AppError("FORBIDDEN", `this agent has no ${op.effect} grant for ${mod.manifest.title}`, { module: mod.manifest.id });
    // 3. Valid input.
    const input = op.input.parse(raw);
    if (op.direct) return (await op.direct(scope, input)) as O;
    if (!op.handler) throw new AppError("INTERNAL", `${name} has no handler`);
    // 4. One transaction: idempotency, the change, its log rows.
    const key = (input as { idempotency_key?: string }).idempotency_key;
    const out = await withTx(this.db, async (tx) => {
      if (key) {
        const replay = await reserveIdempotency(tx, scope.workspaceId, scope.actor, key, { op: name, input });
        if (replay) return { result: (mod.replay ? mod.replay(replay) : replay) as O, changes: [] as OpChange[], afterCommit: undefined };
      }
      const { result, changes = [], afterCommit } = await op.handler!({ tx, scope, db: this.db }, input);
      for (const c of changes) {
        await recordAction(tx, { workspaceId: scope.workspaceId, actor: scope.actor, verb: c.verb, subject: c.ref, before: c.before, after: c.after ?? (c.title ? { title: c.title } : undefined) });
      }
      if (key) await completeIdempotency(tx, scope.workspaceId, scope.actor, key, result);
      return { result: result as O, changes, afterCommit };
    });
    // 5. After commit. A failure here is logged; the write has committed and stays a success.
    for (const c of out.changes) this.onChange(scope.workspaceId, c.module ?? mod.manifest.id, c, scope.actor);
    if (out.afterCommit) await Promise.resolve().then(out.afterCommit).catch((e) => log.warn("after-commit step failed", { op: name, err: String(e) }));
    return out.result;
  }

  /** Operations an agent may see over MCP: tool-exposed, module on, grant present. Built per request. */
  async agentTools(principal: McpPrincipal): Promise<{ mod: ServerModule; op: Operation<any, any> }[]> {
    const out: { mod: ServerModule; op: Operation<any, any> }[] = [];
    for (const mod of this.modules) {
      if (!(await moduleEnabled(this.db, principal.workspaceId, mod.manifest))) continue;
      for (const op of mod.operations) if (op.tool && op.actors.includes("agent") && granted(principal, mod.manifest.id, op.effect, op.name)) out.push({ mod, op });
    }
    return out;
  }
}
