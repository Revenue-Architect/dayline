import { createParser, type ASTNode } from "@openuidev/lang-core";
import { OPENUI_SPEC } from "@dayline/contracts";

/**
 * Checks a generated-UI program (an OpenUI card body, a chat block, a dashboard) against Dayline's library
 * (ADR-031, ADR-042): every component known, every reference resolved, nothing cut off, and every button,
 * Query and Mutation pointed at what it may name. The problems go back to the model to correct.
 */
const parser = createParser(OPENUI_SPEC.schema as never, OPENUI_SPEC.root);
/** What a person-runnable operation does, or null when there is no such operation a person can run. */
export type OpEffect = (op: string) => "read" | "write" | null;
/** Dayline operation names: the only thing an ActionButton may name (it becomes a path segment). */
const OP_NAME = /^[a-z]+_[a-z_]+$/;

/** Walk every component in the parsed tree; the parser does not apply string patterns, so button targets are checked here. */
function buttonProblems(node: unknown, known: ((op: string) => boolean) | null, out: string[] = []): string[] {
  if (Array.isArray(node)) { for (const n of node) buttonProblems(n, known, out); return out; }
  if (!node || typeof node !== "object") return out;
  const el = node as { type?: string; typeName?: string; props?: Record<string, unknown>; statementId?: string };
  if (el.type === "element" && el.typeName) {
    const at = el.statementId ? ` in ${el.statementId}` : "";
    if (el.typeName === "ActionButton") {
      const op = el.props?.operation;
      if (!(typeof op === "string" && OP_NAME.test(op))) out.push(`ActionButton${at}: operation must be a Dayline operation name such as tasks_update`);
      // A typo would only fail when the person taps it: name the operations a person can run instead (ADR-031).
      else if (known && !known(op)) out.push(`ActionButton${at}: there is no operation named ${op} that a person can run (see workspace_guide for the tool names)`);
    }
    if (el.typeName === "LinkButton") {
      let ok = false; try { const u = new URL(String(el.props?.url)); ok = u.protocol === "https:" && !!u.host; } catch { ok = false; }
      if (!ok) out.push(`LinkButton${at}: url must be an https:// address`);
    }
  }
  for (const v of Object.values(el.props ?? el)) if (v && typeof v === "object") buttonProblems(v, known, out);
  return out;
}

const literal = (n: ASTNode | null) => (n && n.k === "Str" ? n.v : null);

/**
 * A Query runs by itself every time the view opens, so it may only read; a Mutation runs on a click, so it
 * may change Dayline, never through an operation a person can't run. The tool name must be written out.
 */
function dataProblems(r: ReturnType<typeof parser.parse>, effect: OpEffect | null): string[] {
  if (!effect) return [];
  const out: string[] = [];
  for (const q of r.queryStatements) {
    const name = literal(q.toolAST);
    if (!name) { out.push(`Query in ${q.statementId}: the operation must be written as a string, e.g. Query("tasks_list", {...}, {...})`); continue; }
    const e = effect(name);
    if (!e) out.push(`Query in ${q.statementId}: there is no operation named ${name} that a person can run`);
    else if (e !== "read") out.push(`Query in ${q.statementId}: ${name} changes data; a Query may only read. Use Mutation with a Button and @Run`);
  }
  for (const m of r.mutationStatements) {
    const name = literal(m.toolAST);
    if (!name) { out.push(`Mutation in ${m.statementId}: the operation must be written as a string`); continue; }
    if (!effect(name)) out.push(`Mutation in ${m.statementId}: there is no operation named ${name} that a person can run`);
  }
  return out;
}

export function programProblems(program: string, known: ((op: string) => boolean) | null, effect: OpEffect | null): string[] {
  const r = parser.parse(program);
  const problems = [
    ...r.meta.errors.map((e) => `${e.code}${e.statementId ? ` in ${e.statementId}` : ""}${e.component ? ` (${e.component}${e.path})` : ""}: ${e.message}`),
    ...r.meta.unresolved.map((u) => `unresolved reference: ${u}`),
    ...r.meta.orphaned.map((o) => `${o} is never used: reference it from root, or remove it`),
    ...(r.meta.incomplete ? ["the program is cut off (an unclosed string or bracket)"] : []),
    ...buttonProblems(r.root, known),
    ...dataProblems(r, effect),
  ];
  if (!r.root) problems.unshift("no root: the program must start with root = Stack([...])");
  return problems;
}
