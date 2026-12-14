import { WorkspaceActivityInput, WorkspaceDatesInput, WorkspaceGuideInput, WorkspaceChangesInput, WorkspaceContextInput, WorkspaceLinkInput, WorkspaceSearchInput, WorkspaceUnlinkInput, type ModuleManifest, type RecordActivity, WorkingHours } from "@dayline/contracts";
import { withTx, type Db, type Tx } from "../../db/pool.js";
import { AppError } from "../../core/errors.js";
import { readChanges, parseCursor, formatCursor, START, type FeedCursor } from "../../core/feed.js";
import type { Links } from "../../core/links.js";
import { moduleEnabled } from "../../core/module-state.js";
import { defineOp, granted, type OperationRunner, type Readers, type ServerModule, type SearchHit } from "../../core/operations.js";
import { OPENUI_SPEC } from "@dayline/contracts";
import { HOUSE_RULES } from "../../core/house-rules.js";
import { watchOperations, type WatchDeps } from "./watch-ops.js";

const workspaceManifest: ModuleManifest = { id: "workspace", title: "Workspace", summary: "Finding, reading and linking records across every module.", dependsOn: [], core: true, entities: [], events: ["link.created", "link.deleted"] };

/**
 * Cross-module tools (architecture §D.7, §D.8): the guide, context, search, links and the change feed.
 * Five small tools instead of one tool per record type per module.
 */
export function workspaceModule(db: Db, all: () => ServerModule[], links: Links, runner: () => OperationRunner, readers: () => Readers, watchDeps?: WatchDeps): ServerModule {
  const enabledModules = async (ws: string) => {
    const out: ServerModule[] = [];
    for (const m of all()) if (m.manifest.id !== "workspace" && (await moduleEnabled(db, ws, m.manifest))) out.push(m);
    return out;
  };
  return {
    manifest: workspaceManifest,
    operations: [
      defineOp({
        name: "workspace_guide", module: "workspace", effect: "read", actors: ["agent"], input: WorkspaceGuideInput,
        tool: { description: "Start here: the house rules, and what each enabled Dayline module is for, with its tools. Call it once per session, and again if a tool says a module is off. topic \"ui\" returns OpenUI: tables, charts, metrics and buttons for a card body or, in a ```openui block, a chat reply. Read it before answering with a comparison, numbers or options." },
        direct: async (scope, { topic }) => {
          // The generated-UI language is only sent when asked for, to keep the everyday guide short (ADR-028, ADR-031).
          if (topic === "ui") return { topic: "ui", how_to: OPENUI_SPEC.prompt };
          const tools = scope.principal ? await runner().agentTools(scope.principal) : [];
          const mods = await enabledModules(scope.workspaceId);
          return {
            house_rules: HOUSE_RULES,
            modules: mods.map((m) => ({ id: m.manifest.id, title: m.manifest.title, summary: m.manifest.summary, guide: m.guide ?? null, tools: tools.filter((t) => t.mod === m).map((t) => t.op.name) })),
            workspace_tools: tools.filter((t) => t.mod.manifest.id === "workspace").map((t) => t.op.name),
          };
        },
      }),
      defineOp({
        name: "workspace_get_context", module: "workspace", effect: "read", actors: ["human", "agent"], input: WorkspaceContextInput,
        tool: { description: "Read any record by ref (<module>:<type>:<id>, e.g. the `selected` ref in a dayline_context block): its current state plus the records linked to it, one hop, with titles." },
        direct: async (scope, { ref }) => {
          const info = await links.resolve(db, scope.workspaceId, ref, scope.principal);
          if (!info) return { ref, found: false, note: "This record does not exist any more, or its module is turned off." };
          return { ref, found: true, title: info.title, summary: info.summary ?? null, record: info.record, linked: await links.neighbours(db, scope.workspaceId, ref, scope.principal) };
        },
      }),
      defineOp({
        // FR-AI-2: what happened to a record and what is waiting on it, from the action log and links. Read
        // through links.resolve first, so a token sees only records its grants allow.
        name: "workspace_activity", module: "workspace", effect: "read", actors: ["human", "agent"], input: WorkspaceActivityInput,
        tool: { description: "A record's recent activity by ref: who changed what and when (you, the person, Dayline), and the open Inbox cards about it." },
        direct: async (scope, { ref, limit }) => {
          const info = await links.resolve(db, scope.workspaceId, ref, scope.principal);
          if (!info) return { ref, found: false, actions: [], openCards: [] };
          const subjects = [ref];
          // Its own actions, plus links other records made to it (a project linking this deal), so a link shows on both sides.
          const acts = await db.query<{ verb: string; actor: string; title: string | null; at: string; subject: string; to_ref: string | null }>(
            `select verb, actor, coalesce(after->>'title', before->>'title') as title, at, subject, coalesce(after->>'to', before->>'to') as to_ref from actions
              where workspace_id = $1 and (subject = any($2::text[])
                 or (verb in ('link.created', 'link.deleted') and coalesce(after->>'to', before->>'to') = any($2::text[])))
              order by at desc limit $3`,
            [scope.workspaceId, subjects, limit]);
          // A link names the record on the other side, only when the reader may see it.
          const otherTitle = async (r: { verb: string; subject: string; to_ref: string | null }) => {
            if (!r.verb.startsWith("link.")) return null;
            const other = subjects.includes(r.subject) ? r.to_ref : r.subject;
            if (!other) return null;
            try { return (await links.resolve(db, scope.workspaceId, other, scope.principal))?.title ?? null; } catch { return null; }
          };
          // Cards linked either way (the card's own link, or one made from the record's Link item), each once.
          const cards = await db.query<{ id: string; title: string; kind: string; state: string; updated_at: string }>(
            `select c.id, c.title, c.kind, c.state, c.updated_at from cards c
              where c.workspace_id = $1 and c.state in ('open', 'snoozed', 'executing')
                and exists (select 1 from entity_links l where l.workspace_id = c.workspace_id
                              and ((l.to_ref = $2 and l.from_ref = 'inbox:card:' || c.id) or (l.from_ref = $2 and l.to_ref = 'inbox:card:' || c.id)))
              order by c.updated_at desc limit 10`,
            [scope.workspaceId, ref]);
          const kind = (a: string): RecordActivity["actions"][number]["actor"] => (a.startsWith("human:") ? "human" : a.startsWith("agent:") ? "agent" : a.startsWith("client:") ? "client" : "system");
          const inboxOk = !scope.principal || granted(scope.principal, "inbox", "read");
          return {
            ref, found: true,
            actions: await Promise.all(acts.rows.map(async (r) => ({ verb: r.verb, actor: kind(r.actor), title: r.verb.startsWith("link.") ? await otherTitle(r) : r.title, at: r.at }))),
            openCards: inboxOk ? cards.rows.map((c) => ({ ref: `inbox:card:${c.id}`, id: c.id, title: c.title, kind: c.kind, state: c.state, updatedAt: c.updated_at })) : [],
          };
        },
      }),
      defineOp({
        name: "workspace_search", module: "workspace", effect: "read", actors: ["human", "agent"], input: WorkspaceSearchInput,
        tool: { description: "Search every enabled module at once (cards, tasks, notes…). Returns refs and titles; read one with workspace_get_context." },
        direct: async (scope, { query, modules, limit }) => {
          const hits: (SearchHit & { module: string })[] = [];
          for (const m of await enabledModules(scope.workspaceId)) {
            if (!m.search || (modules && !modules.includes(m.manifest.id))) continue;
            if (scope.principal && !granted(scope.principal, m.manifest.id, "read")) continue;
            for (const h of await m.search(db, scope.workspaceId, query, limit)) hits.push({ ...h, module: m.manifest.id });
          }
          // Federated (ADR-030): each module ranks its own; merge by recency.
          hits.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          return { results: hits.slice(0, limit) };
        },
      }),
      defineOp({
        name: "workspace_link", module: "workspace", effect: "write", actors: ["human", "agent"], input: WorkspaceLinkInput,
        tool: { description: "Link two records, e.g. a task to the note it came from (kind \"source\"). Both must exist." },
        handler: async ({ tx, scope }, { from, to, kind }) => {
          const created = await links.add(tx, scope.workspaceId, from, to, kind, scope.actor, scope.principal);
          return { result: { ok: true, created }, changes: created ? [{ verb: "link.created", ref: from, after: { to, kind } }] : [] };
        },
      }),
      defineOp({
        name: "workspace_unlink", module: "workspace", effect: "write", actors: ["human", "agent"], input: WorkspaceUnlinkInput,
        tool: { description: "Remove a link between two records." },
        handler: async ({ tx, scope }, { from, to, kind }) => {
          const removed = await links.remove(tx, scope.workspaceId, from, to, kind, scope.principal);
          return { result: { ok: true, removed }, changes: removed ? [{ verb: "link.deleted", ref: from, before: { to, kind: kind ?? null } }] : [] };
        },
      }),
      defineOp({
        // Every module's dates in a window (a month grid's span at most): the calendar's dates layer (spec 2026-12-01 §3.3).
        name: "workspace_dates", module: "workspace", effect: "read", actors: ["human", "agent"], input: WorkspaceDatesInput,
        tool: { description: "Dates across modules between from and to (at most 62 days): tasks' deadlines, projects' targets and open milestones, open deals' expected close, sent invoices' due dates. Each has a ref to read with workspace_get_context." },
        direct: async (scope, { from, to }) => {
          const dates = await readers().dated(db, scope.workspaceId, from, to, scope.principal);
          dates.sort((a, b) => a.date.localeCompare(b.date));
          return { dates };
        },
      }),
      defineOp({
        // The window free time is found in and load is measured against; the session carries it to the web.
        name: "workspace_hours_set", module: "workspace", effect: "write", actors: ["human", "agent"], input: WorkingHours,
        tool: { description: "Set the person's working hours: days (ISO weekdays, 1 Monday to 7 Sunday) and start and end as HH:MM in the workspace's time zone. Free time and load are read against them." },
        handler: async ({ tx, scope }, input) => {
          const hours: WorkingHours = { days: [...new Set(input.days)].sort((a, b) => a - b), start: input.start, end: input.end };
          const cur = (await tx.query<{ working_hours: WorkingHours }>("select working_hours from workspaces where id=$1 for update", [scope.workspaceId])).rows[0];
          await tx.query("update workspaces set working_hours=$2 where id=$1", [scope.workspaceId, JSON.stringify(hours)]);
          return { result: { hours }, changes: [{ verb: "workspace.hours.set", ref: `workspace:hours:${scope.workspaceId}`, title: "Working hours", before: cur?.working_hours, after: hours }] };
        },
      }),
      defineOp({
        name: "workspace_changes", module: "workspace", effect: "read", actors: ["agent"], input: WorkspaceChangesInput,
        tool: { description: "What changed in the workspace since you last asked: verb, ref, title, who (human/agent) and when. Your own changes are left out. Each call moves your cursor forward; `since` re-reads without moving it. If open_agent_tasks > 0, call tasks_list(assignee: \"agent\", status: \"open\") even when changes is empty." },
        direct: async (scope, { since, limit }) => {
          const p = scope.principal;
          if (!p) throw new AppError("FORBIDDEN", "workspace_changes is for agent tokens");
          const on = new Map<string, boolean>();
          for (const m of all()) on.set(m.manifest.id, (await moduleEnabled(db, scope.workspaceId, m.manifest)) && granted(p, m.manifest.id, "read"));
          // Waiting work (open agent tasks), from modules that are on and readable with this token only.
          const pending = async (q: Db | Tx) => {
            const out: Record<string, number> = {};
            for (const m of all()) if (m.pending && on.get(m.manifest.id)) Object.assign(out, await m.pending(q, scope.workspaceId));
            return out;
          };
          const read = (q: Db | Tx, after: FeedCursor) =>
            readChanges(q, scope.workspaceId, { after, limit, exclude: scope.actor, enabled: (mod) => on.get(mod) ?? (mod === "link" || mod === "workspace"), trash: all().flatMap((m) => m.trash ?? []) });
          // A re-read from `since` leaves the stored cursor alone.
          if (since) {
            const { changes, cursor, scanned } = await read(db, parseCursor(since)!);
            return { changes, cursor: formatCursor(cursor), more: scanned === limit, ...(await pending(db)) };
          }
          // Otherwise read from the stored cursor and advance it, holding the token row so two parallel
          // calls never return the same page. The cursor only ever moves to a row actually read.
          return withTx(db, async (tx) => {
            const stored = (await tx.query<{ xid: string; seq: string }>("select feed_cursor_xid::text as xid, feed_cursor::text as seq from mcp_tokens where workspace_id=$1 and id=$2 for update", [p.workspaceId, p.tokenId])).rows[0];
            const { changes, cursor, scanned } = await read(tx, stored ? { xid: stored.xid, seq: Number(stored.seq) } : START);
            if (scanned) await tx.query("update mcp_tokens set feed_cursor_xid=$3::xid8, feed_cursor=$4 where workspace_id=$1 and id=$2", [p.workspaceId, p.tokenId, cursor.xid, cursor.seq]);
            return { changes, cursor: formatCursor(cursor), more: scanned === limit, ...(await pending(tx)) };
          });
        },
      }),
      ...watchOperations(db, all, watchDeps),
    ],
  };
}
