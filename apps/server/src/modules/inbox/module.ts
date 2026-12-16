import { InboxActInput, InboxEditDraftInput, InboxGetInput, InboxListInput, InboxPublishInput, InboxUpdateInput, inboxManifest, type Card } from "@dayline/contracts";
import { AppError } from "../../core/errors.js";
import { defineOp, type ServerModule } from "../../core/operations.js";
import type { Db } from "../../db/pool.js";
import type { Links } from "../../core/links.js";
import type { McpPrincipal } from "../../core/mcp-tokens.js";
import type { InboxService } from "./service.js";

/**
 * The Inbox as a module on the same contract as every other (ADR-026, ADR-027). Its writes are handlers on the one
 * operation path: the runner owns the transaction, the idempotency key and the log rows, and the service emits the
 * card after commit. A person's actions (approve, edit a draft, snooze…) are operations too, human only: never a
 * tool, and never run from generated UI (ADR-019, ADR-031).
 */
export function inboxModule(inbox: InboxService, db: Db, links: Links): ServerModule {
  /** A card as this reader may see it: links to records in modules that are off, or not granted, are left out. Web links stay. */
  const forReader = async <C extends { workspaceId: string; links: Card["links"] }>(card: C, agent?: McpPrincipal): Promise<C> => {
    const keep: Card["links"] = [];
    for (const l of card.links) if (!("ref" in l) || await links.visible(db, card.workspaceId, l.ref, agent)) keep.push(l);
    return { ...card, links: keep };
  };
  return {
    manifest: inboxManifest,
    guide: "Publish a card only for a decision the user must make or a finished deliverable; if nothing changed, publish nothing. Use a deterministic dedupe_key (<recipe>:<subject-id>) so a repeat updates the same card. Anything that sends, posts, writes to an outside system, deletes or pays goes on a card with on_approve; you act on it only when a turn starts with a dayline_approval block that matches inbox_get (see inbox_publish). A card body is Markdown by default; for key facts, a small table, a chart or buttons, use format \"openui\" and read workspace_guide({topic: \"ui\"}) first. Dayline draws each part of a Markdown body as its own block: start a part with a short bold label (\"**The read:** they already have this\"), use a numbered list for steps or questions, \"- **Budget:** $40,000\" lines for facts, and a table whose first column is When, in date order, for dates. Keep it to three or four short parts. Link the records a card is about or made (links) instead of naming them or their ids in the body: Dayline shows them by title. What the person must supply goes in body.missing, never in a paragraph, like this: {\"kind\": \"report\", \"dedupe_key\": \"task-done:tsk_1\", \"title\": \"Call prep for Orbit Cycles\", \"summary\": \"A one-page brief and three questions to open with.\", \"links\": [{\"ref\": \"notes:note:not_1\", \"kind\": \"produced\"}], \"body\": {\"format\": \"markdown\", \"content\": \"**The read:** they already sell through assistants, so pitch agents for their own team.\\n\\n**Open with**\\n\\n1. Who signs?\\n2. Which job first?\", \"missing\": [\"The contact's name and role\"]}}. A draft with editable fields keeps its content to a line or two on what it is for and what to check: the fields hold the text, so don't repeat it. When the person has to pick between a few things (a meeting time, a new slot for a clash, one of two offers), give them an editable field of type \"choice\" with 2 to 5 options instead of describing them in prose, and title the card as the action (\"Pick a time with Maya\", \"Fix Thursday's clash\"): Today shows it as one tap. Write titles and summaries for the person, not for yourself: absolute dates and times (\"Fri 4 Dec, 3:00 PM\"), never \"tonight\", \"tomorrow\" or \"in an hour\", since a card is read later than it is written; no ids, tool names, file paths or run details; a title that matches the state (\"ready to send\" only when nothing is missing). When something the person must supply is missing (an address, a sign-off, a figure), list it in body.missing, and republish without it once you have it. Dayline publishes its own \"calendar:clash:…\" alert when two of the person's events overlap; to propose fixes, publish again with that same dedupe_key, keeping its links and due_at, with a body whose editable field is a choice of new times and an on_approve that moves the meeting. A report or briefing is a snapshot, and Dayline shows the person when you wrote it. If its body reads live data with Query(), keep counts and amounts out of the title and summary: they stay as written while the body changes. When the figures change, publish again with the same dedupe_key. A snooze only changes timing, and a single snooze or dismissal is never a permanent rule.",
    operations: [
      defineOp({
        name: "inbox_publish", module: "inbox", effect: "write", actors: ["agent"], input: InboxPublishInput,
        tool: { description: "Create or update an Inbox card for the user (upsert by dedupe_key). Only for decisions or finished deliverables. Never send, post, write to outside systems, delete or pay yourself: put the action in on_approve; you may act only when a later turn starts with a dayline_approval block whose card_id, approval_nonce and payload_sha256 match inbox_get, and only on that exact payload." },
        prepare: (scope, input) => inbox.refreshWatch(scope.workspaceId, input.watch_work_id),
        handler: async ({ tx, scope }, input) => {
          if (input.on_approve && scope.principal?.actorType === "external_client") throw new AppError("FORBIDDEN", "secondary agents cannot attach on_approve");
          return inbox.publish(tx, scope, input);
        },
      }),
      defineOp({
        name: "inbox_update", module: "inbox", effect: "write", actors: ["agent"], input: InboxUpdateInput,
        tool: { description: "Patch or resolve a card. On an executing card only resolve=\"done\" with a result is accepted; call it after acting on an approved proposal." },
        handler: async ({ tx, scope }, input) => inbox.update(tx, scope, input),
      }),
      defineOp({
        name: "inbox_act", module: "inbox", effect: "write", actors: ["human"], generatedUi: false, input: InboxActInput,
        prepare: async (scope, input) => {
          if (input.action === "approve" || input.action === "retry") await inbox.refreshWatch(scope.workspaceId, undefined, input.card_id);
        },
        handler: async ({ tx, scope }, input) => inbox.act(tx, scope, input),
      }),
      defineOp({
        name: "inbox_edit_draft", module: "inbox", effect: "write", actors: ["human"], generatedUi: false, input: InboxEditDraftInput,
        handler: async ({ tx, scope }, input) => inbox.editDraft(tx, scope, input),
      }),
      defineOp({
        name: "inbox_get", module: "inbox", effect: "read", actors: ["agent"], input: InboxGetInput,
        tool: { description: "Read one card by card_id or dedupe_key. While executing it includes the approval nonce and payload_sha256 to verify." },
        direct: async (scope, { card_id, dedupe_key }) => {
          const card = await inbox.get(scope.workspaceId, card_id ? { cardId: card_id } : { dedupeKey: dedupe_key! });
          if (!card) throw new AppError("NOT_FOUND", "card not found");
          // Only the runtime acts on approvals (ADR-019); other clients don't need the nonce.
          if (scope.principal?.actorType !== "runtime") { const { approval: _hidden, ...rest } = card; return forReader(rest, scope.principal); }
          return forReader(card, scope.principal);
        },
      }),
      defineOp({
        name: "inbox_list", module: "inbox", effect: "read", actors: ["agent"],
        input: InboxListInput,
        tool: { description: "List recent cards with their resolution and dismissal reason, to learn what the user found useful. A single snooze or dismissal applies to that occurrence only and is never a permanent rule." },
        direct: async (scope, { state, kind, since, limit }) => {
          // Exactly the states asked for; finished cards order like the archive, live ones like the Inbox.
          const view = state?.length && state.every((s: string) => s === "resolved" || s === "archived") ? "archive" : "all";
          const { cards } = await inbox.list(scope.workspaceId, { view, kinds: kind, limit, since, states: state });
          return { cards: cards.map((c) => ({ id: c.id, kind: c.kind, state: c.state, resolution: c.resolution, dismiss_reason: c.dismissReason, title: c.title, dedupe_key: c.dedupeKey, updated_at: c.updatedAt })) };
        },
      }),
    ],
    resolveRef: async (_db, ws, type, id, principal) => {
      if (type !== "card") return null;
      const c = await inbox.get(ws, { cardId: id });
      if (!c) return null;
      const { approval: _hidden, ...card } = c as typeof c & { approval?: unknown };
      return { ref: `inbox:card:${c.id}`, title: c.title, summary: c.summary, record: await forReader(card, principal) };
    },
    search: async (db, ws, q, limit) => {
      const r = await db.query<{ id: string; title: string; summary: string | null; updated_at: string }>(
        "select id, title, summary, updated_at from cards where workspace_id=$1 and (title ilike $2 or summary ilike $2) order by updated_at desc limit $3",
        [ws, `%${q.replace(/[%_]/g, "\\$&")}%`, limit]);
      return r.rows.map((row) => ({ ref: `inbox:card:${row.id}`, title: row.title, snippet: row.summary, updatedAt: row.updated_at }));
    },
  };
}
