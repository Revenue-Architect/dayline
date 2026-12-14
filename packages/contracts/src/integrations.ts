import { z } from "zod";
import type { ModuleManifest } from "./core.js";

/**
 * External integrations through Composio (ADR-063): the owner's Composio API key, the accounts they connect on
 * Composio's hosted page, and those accounts' tools for both the app and the agent. A tool that only reads runs
 * at once; anything else becomes an approval card that Dayline itself runs once it is approved.
 */
export const integrationsManifest: ModuleManifest = {
  id: "integrations",
  title: "Integrations",
  summary: "Gmail, Slack, Notion, GitHub and hundreds more through Composio: your agent reads them, and anything that changes them waits for your approval.",
  dependsOn: [],
  entities: [],
  events: ["integrations.account.connect", "integrations.account.disconnect"],
};

const Toolkit = z.string().min(1).max(80).regex(/^[a-z0-9_-]+$/i, "a toolkit slug, e.g. gmail");
const ToolSlug = z.string().min(1).max(160).regex(/^[A-Z0-9_]+$/i, "a tool slug, e.g. GMAIL_FETCH_EMAILS");
const AccountId = z.string().min(1).max(80).optional().describe("A connected account id from integrations_list, when more than one account of the toolkit is connected.");
const Args = z.record(z.string(), z.unknown()).default({});

export const IntegrationsListInput = z.object({});
export const IntegrationsFindToolsInput = z.object({
  toolkit: Toolkit,
  query: z.string().max(200).optional().describe("What you want to do, e.g. \"search emails\"; leave out to list the toolkit's main tools."),
});
export const IntegrationsReadInput = z.object({
  tool: ToolSlug,
  arguments: Args,
  account_id: AccountId,
});
export const IntegrationsProposeInput = z.object({
  watch_work_id: z.string().min(1).optional(),
  watch_revision: z.number().int().positive().optional(),
  tool: ToolSlug,
  arguments: Args,
  account_id: AccountId,
  title: z.string().min(1).max(80).describe("The card's title, as the action: \"Reply to Dana about the invoice\"."),
  summary: z.string().max(280).optional().describe("One or two lines on why, for the person."),
  dedupe_key: z.string().min(1).max(200).regex(/^[a-z0-9:_\-./]+$/, "lowercase a-z 0-9 : _ - . / only").optional(),
});

/** What an approved integration card runs (stored on the card's on_approve; never written by an agent directly). */
export const IntegrationCall = z.object({
  provider: z.literal("composio"),
  toolkit: z.string().max(80),
  tool: z.string().max(160),
  tool_name: z.string().max(200),
  account_id: z.string().max(80),
  /** Arguments the person can't edit on the card; editable fields are merged over them by name. */
  arguments: z.record(z.string(), z.unknown()),
});
export type IntegrationCall = z.infer<typeof IntegrationCall>;

/** A connected account, as Composio reports it. */
export interface IntegrationAccount { id: string; toolkit: string; status: string; alias: string | null; createdAt: string }
/** A toolkit the owner can connect. */
export interface IntegrationToolkit { slug: string; name: string; description: string | null }
/** A tool of a toolkit; `reads` is true only when Composio marks it read-only. */
export interface IntegrationTool { slug: string; name: string; description: string; reads: boolean; input_schema: unknown }
/** The integrations settings: whether a key is saved, and the connected accounts. */
export interface IntegrationsStatus { configured: boolean; accounts: IntegrationAccount[]; error?: string }

export const IntegrationKeyInput = z.object({ api_key: z.string().trim().min(8).max(400) });
export const IntegrationConnectInput = z.object({ toolkit: Toolkit });

/** Integrations' operations: wire input and result (C1). */
export interface IntegrationsOps {
  integrations_list: { input: z.input<typeof IntegrationsListInput>; output: { configured: boolean; accounts: IntegrationAccount[] } };
  integrations_find_tools: { input: z.input<typeof IntegrationsFindToolsInput>; output: { tools: IntegrationTool[] } };
  integrations_read: { input: z.input<typeof IntegrationsReadInput>; output: { data: unknown } };
  integrations_propose: { input: z.input<typeof IntegrationsProposeInput>; output: { ok: true; card_id: string; status: "awaiting_approval" | "already_decided" } };
}
