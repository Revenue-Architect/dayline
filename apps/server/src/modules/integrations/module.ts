import { IntegrationsFindToolsInput, IntegrationsListInput, IntegrationsProposeInput, IntegrationsReadInput, integrationsManifest } from "@dayline/contracts";
import { AppError } from "../../core/errors.js";
import { defineOp, type ServerModule } from "../../core/operations.js";
import type { InboxService } from "../inbox/service.js";
import type { IntegrationsService } from "./service.js";

/**
 * Integrations through Composio (ADR-063): one path for the app and the agent (ADR-027). Reads run at once;
 * a change is proposed as an approval card that Dayline runs itself once approved (ADR-019).
 */
export function integrationsModule(svc: () => IntegrationsService | null, inbox: InboxService): ServerModule {
  const of = () => { const s = svc(); if (!s) throw new AppError("INTEGRATION_UNAVAILABLE", "integrations are not set up on this server"); return s; };
  return {
    manifest: integrationsManifest,
    guide: "Outside apps the person connected (Gmail, Slack, Notion, GitHub and others) come through Composio. integrations_list says which are connected. integrations_find_tools({toolkit, query}) finds a tool and its input schema; a tool with reads: true runs at once with integrations_read. Anything else (send, post, create, update, delete) goes through integrations_propose: it puts an approval card in the person's Inbox with the exact values, and Dayline runs it when they approve. Never ask the person to paste credentials; if an app isn't connected, tell them to connect it in Settings → Integrations.",
    operations: [
      defineOp({
        name: "integrations_list", module: "integrations", effect: "read", actors: ["human", "agent"], input: IntegrationsListInput,
        tool: { description: "List the outside apps the person connected (toolkit, account id, status)." },
        direct: async (scope) => {
          const s = of();
          if (!(await s.configured(scope.workspaceId))) return { configured: false, accounts: [] };
          return { configured: true, accounts: await s.accounts(scope.workspaceId) };
        },
      }),
      defineOp({
        name: "integrations_find_tools", module: "integrations", effect: "read", actors: ["human", "agent"], input: IntegrationsFindToolsInput,
        tool: { description: "Find a connected app's tools by what you want to do. Returns each tool's slug, description, input schema and whether it only reads." },
        direct: async (scope, input) => ({ tools: await of().findTools(scope.workspaceId, input.toolkit, input.query) }),
      }),
      defineOp({
        name: "integrations_read", module: "integrations", effect: "read", actors: ["human", "agent"], input: IntegrationsReadInput,
        tool: { description: "Run a read-only tool of a connected app (reads: true in integrations_find_tools) and return its data. Tools that change anything are refused: use integrations_propose." },
        direct: async (scope, input) => of().read(scope.workspaceId, input.tool, input.arguments, input.account_id),
      }),
      defineOp({
        name: "integrations_propose", module: "integrations", effect: "write", actors: ["agent"], input: IntegrationsProposeInput,
        tool: { description: "Propose a tool call that changes something in a connected app (send an email, post a message, create an issue). It becomes an approval card with these exact arguments; the person can edit text fields, and Dayline runs it once they approve. Don't run it any other way." },
        prepare: (scope, input) => inbox.refreshWatch(scope.workspaceId, input.watch_work_id),
        handler: async ({ tx, scope }, input) => {
          if (scope.principal?.actorType === "external_client") throw new AppError("FORBIDDEN", "secondary agents cannot propose integration calls");
          const card = await of().proposal(tx, scope.workspaceId, input);
          const w = await inbox.publish(tx, scope, { ...card, watch_work_id: input.watch_work_id, watch_revision: input.watch_revision });
          return { result: { ok: true as const, card_id: w.result.card_id, status: w.result.suppressed ? "already_decided" as const : "awaiting_approval" as const }, changes: w.changes.map((c) => ({ ...c, module: "inbox" })), afterCommit: w.afterCommit };
        },
      }),
    ],
  };
}
