import { createHash } from "node:crypto";
import { CardBody, type Card, type EditableField, type IntegrationAccount, type IntegrationCall, type IntegrationTool, type IntegrationToolkit, type IntegrationsStatus } from "@dayline/contracts";
import { z } from "zod";
import type { Db, Tx } from "../../db/pool.js";
import type { SecretBox } from "../../core/secrets.js";
import type { CountWatchRequest } from "../../core/mcp-apps.js";
import { AppError } from "../../core/errors.js";
import { canonicalJson } from "../../core/idempotency.js";
import { log } from "../../core/log.js";
import type { InboxService } from "../inbox/service.js";
import { COMPOSIO_URL, Composio, type ComposioAccount, type ComposioTool } from "./composio.js";

const KEY_KIND = "apikey.composio";
/** Editable fields a card holds (CardBody.editable.fields max). */
const MAX_FIELDS = 8;
const MAX_VALUE = 20_000;

const reads = (t: ComposioTool) => (t.tags ?? []).includes("readOnlyHint");
const toTool = (t: ComposioTool): IntegrationTool => ({ slug: t.slug, name: t.name, description: t.description, reads: reads(t), input_schema: t.input_parameters });
/** A connect that was started and never finished is not an account yet. */
const PENDING = new Set(["INITIALIZING", "INITIATED"]);
const toAccount = (a: ComposioAccount): IntegrationAccount => ({ id: a.id, toolkit: a.toolkit.slug, status: a.status, alias: a.alias, createdAt: a.created_at });
const humanize = (name: string) => { const s = name.replace(/[_-]+/g, " ").trim(); return (s.charAt(0).toUpperCase() + s.slice(1)).slice(0, 80) || name.slice(0, 80); };
/** Every fixed argument in full, in a code fence longer than any run of backticks inside, so nothing is hidden or forged. */
const fenced = (v: unknown) => { const j = JSON.stringify(v, null, 2); const run = Math.max(2, ...(j.match(/`+/g) ?? []).map((m) => m.length)); const f = "`".repeat(run + 1); return `${f}json\n${j}\n${f}`; };

/**
 * Integrations through Composio (ADR-063). The owner's API key is a workspace secret; accounts live at Composio
 * under the workspace id (one owner per install). Reads run at once, for people and the agent alike. A tool that
 * changes something becomes an approval card, and Dayline runs it itself once the person approves (ADR-019): the
 * agent never holds the credential, and the gate does not depend on the agent following instructions.
 */
export class IntegrationsService {
  constructor(private db: Db, private secrets: SecretBox, private inbox: InboxService, private publicUrl: string, private base = COMPOSIO_URL) {}

  private async keyRow(q: Db | Tx, ws: string) {
    return (await q.query<{ id: string }>("select id from secrets where workspace_id=$1 and kind=$2 order by created_at desc limit 1", [ws, KEY_KIND])).rows[0] ?? null;
  }

  /** `q`: the caller's transaction, when there is one, so a proposal never waits on a second pooled connection. */
  private async client(ws: string, q: Db | Tx = this.db): Promise<Composio> {
    const row = await this.keyRow(q, ws);
    if (!row) throw new AppError("INTEGRATION_UNAVAILABLE", "No Composio API key yet: the owner adds it in Settings → Integrations.");
    const { api_key } = await this.secrets.get<{ api_key: string }>(q, ws, row.id);
    return new Composio(api_key, this.base);
  }

  async configured(ws: string) { return !!(await this.keyRow(this.db, ws)); }

  /** Checked against Composio before it is saved, so a wrong key is said now. */
  async setKey(ws: string, apiKey: string) {
    await new Composio(apiKey, this.base).accounts(ws);
    const row = await this.keyRow(this.db, ws);
    if (row) await this.secrets.replace(this.db, ws, row.id, { api_key: apiKey });
    else await this.secrets.put(this.db, ws, KEY_KIND, { api_key: apiKey });
  }

  async removeKey(ws: string) { await this.db.query("delete from secrets where workspace_id=$1 and kind=$2", [ws, KEY_KIND]); }

  async accounts(ws: string): Promise<IntegrationAccount[]> {
    const mine = (await (await this.client(ws)).accounts(ws)).items.filter((a) => a.user_id === ws && !PENDING.has(a.status));
    // An expired account of an app that has since been reconnected is history, not something to act on.
    const live = new Set(mine.filter((a) => a.status === "ACTIVE").map((a) => a.toolkit.slug.toLowerCase()));
    return mine.filter((a) => a.status === "ACTIVE" || !live.has(a.toolkit.slug.toLowerCase())).map(toAccount);
  }

  /** Settings: whether a key is saved and what is connected; Composio being unreachable is said, not thrown. */
  async status(ws: string): Promise<IntegrationsStatus> {
    if (!(await this.configured(ws))) return { configured: false, accounts: [] };
    try { return { configured: true, accounts: await this.accounts(ws) }; }
    catch (e) { return { configured: true, accounts: [], error: e instanceof Error ? e.message : String(e) }; }
  }

  async toolkits(ws: string, search?: string): Promise<IntegrationToolkit[]> {
    const r = await (await this.client(ws)).toolkits(search?.trim() || undefined);
    // Only what Composio's managed auth (or no auth) can connect: Dayline never asks the owner for an app's own keys.
    return r.items.filter((t) => t.no_auth || (t.composio_managed_auth_schemes?.length ?? 0) > 0).map((t) => ({ slug: t.slug, name: t.name, description: t.meta?.description ?? null }));
  }

  /** Composio's hosted page signs the person in; it sends them back to Settings. No OAuth app to register. */
  async connect(ws: string, toolkit: string): Promise<{ redirectUrl: string }> {
    const c = await this.client(ws);
    const auth = await c.authConfig(toolkit);
    const r = await c.link(auth, ws, `${this.publicUrl.replace(/\/+$/, "")}/settings?integration=${encodeURIComponent(toolkit)}`);
    return { redirectUrl: r.redirect_url };
  }

  async disconnect(ws: string, accountId: string) {
    if (!(await this.accounts(ws)).some((a) => a.id === accountId)) throw new AppError("NOT_FOUND", "no such connected account");
    await (await this.client(ws)).deleteAccount(accountId);
  }

  async findTools(ws: string, toolkit: string, query?: string): Promise<IntegrationTool[]> {
    const c = await this.client(ws);
    return (await c.tools(toolkit.toLowerCase(), query?.trim() || undefined)).items.map(toTool);
  }

  /** The tool and the active account it runs on: the one asked for, or the only one of that toolkit. */
  private async target(ws: string, c: Composio, slug: string, accountId?: string, count?: CountWatchRequest) {
    count?.("discovery");
    const tool = await c.tool(slug.toUpperCase());
    const toolkit = tool.toolkit.slug.toLowerCase();
    count?.("discovery");
    const active = (await c.accounts(ws)).items.filter((a) => a.user_id === ws && a.status === "ACTIVE" && a.toolkit.slug.toLowerCase() === toolkit);
    if (accountId) {
      const a = active.find((x) => x.id === accountId);
      if (!a) throw new AppError("NOT_FOUND", `no active ${toolkit} account ${accountId}; call integrations_list`);
      return { tool, account: a };
    }
    if (!active.length) throw new AppError("INTEGRATION_AUTH", `${tool.toolkit.name ?? toolkit} isn't connected. Ask the person to connect it in Settings → Integrations.`, { toolkit });
    if (active.length > 1) throw new AppError("VALIDATION", `more than one ${toolkit} account is connected; pass account_id (one of ${active.map((a) => a.id).join(", ")})`);
    return { tool, account: active[0]! };
  }

  /** A tool Composio marks read-only, run now. Anything else is refused here: it goes through integrations_propose. */
  async read(ws: string, slug: string, args: Record<string, unknown>, accountId?: string, count?: CountWatchRequest): Promise<{ data: unknown }> {
    const c = await this.client(ws);
    const { tool, account } = await this.target(ws, c, slug, accountId, count);
    if (!reads(tool)) throw new AppError("FORBIDDEN", `${tool.slug} can change things in ${tool.toolkit.slug}; use integrations_propose so the person approves it first`);
    count?.(args.page_token ? "pagination" : "read");
    const r = await c.execute(tool.slug, ws, account.id, args);
    if (!r.successful) throw new AppError("VALIDATION", `${tool.slug} failed: ${r.error ?? "no reason given"}`);
    return { data: r.data };
  }

  /**
   * What an approval card for a tool call holds (ADR-063): its string arguments as editable fields the person can
   * change, the rest listed in the body and fixed in the call. The instruction says what Dayline will run.
   */
  async proposal(q: Db | Tx, ws: string, input: { tool: string; arguments: Record<string, unknown>; account_id?: string; title: string; summary?: string; dedupe_key?: string }) {
    const c = await this.client(ws, q);
    const { tool, account } = await this.target(ws, c, input.tool, input.account_id);
    const props = ((tool.input_parameters as { properties?: Record<string, { title?: string; type?: string }> } | null)?.properties) ?? {};
    const fields: z.input<typeof EditableField>[] = [];
    const fixed: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(input.arguments)) {
      if (typeof value === "string" && value.length <= MAX_VALUE && fields.length < MAX_FIELDS && (props[name]?.type ?? "string") === "string")
        fields.push({ name, label: (props[name]?.title?.trim() || humanize(name)).slice(0, 80), type: "text", value });
      else fixed[name] = value;
    }
    const app = tool.toolkit.name ?? tool.toolkit.slug;
    const integration: IntegrationCall = { provider: "composio", toolkit: tool.toolkit.slug, tool: tool.slug, tool_name: tool.name, account_id: account.id, arguments: fixed };
    // Which account acts is said by its own id, with the person's label when it has one (two Gmail accounts look alike).
    const content = `**Runs:** ${tool.name} in ${app}, account ${account.alias ? `“${account.alias}” ` : ""}\`${account.id}\`.` + (Object.keys(fixed).length ? `\n\n**Also sends**\n\n${fenced(fixed)}` : "");
    const key = input.dedupe_key ?? `integration:${tool.slug.toLowerCase()}:${createHash("sha256").update(canonicalJson({ account: account.id, args: input.arguments })).digest("hex").slice(0, 16)}`;
    // The card's own rules (content size, fields) apply as to any card: a call that can't be shown in full is refused.
    const body = CardBody.safeParse({ format: "markdown", content, ...(fields.length ? { editable: { fields } } : {}) });
    if (!body.success) throw new AppError("VALIDATION", `this call is too large to show on a card: ${z.prettifyError(body.error)}`);
    return {
      dedupe_key: key,
      kind: fields.length ? "draft" as const : "approval" as const,
      title: input.title,
      summary: input.summary,
      priority: "normal" as const,
      // An approved call can be proposed again (the same post tomorrow): a repeat is a new card, not suppressed.
      links: [], actions: [], reopen: true,
      body: body.data,
      on_approve: { session: "new" as const, instruction: `Dayline runs ${tool.name} in ${app} with these values.`, payload_fields: fields.map((f) => f.name), integration },
    };
  }

  /** Runs an approved integration card once (claimed first, like a runtime dispatch), then resolves or reopens it. */
  async execute(card: Card): Promise<void> {
    const call = card.onApprove?.integration;
    if (!call) return;
    const claimed = await this.inbox.claimExecution(card.workspaceId, card.id);
    if (!claimed) return;
    // Only the fields the card was built with, and never over a fixed argument (ADR-063).
    const allowed = new Set((claimed.onApprove?.payload_fields ?? []).filter((n) => !(n in call.arguments)));
    const payload = Object.fromEntries((claimed.body?.editable?.fields ?? []).filter((f) => allowed.has(f.name)).map((f) => [f.name, f.value]));
    try {
      const r = await (await this.client(card.workspaceId)).execute(call.tool, card.workspaceId, call.account_id, { ...call.arguments, ...payload });
      await this.inbox.finishExecution(card.workspaceId, card.id, r.successful ? { ok: true, summary: `${call.tool_name}: done.` } : { ok: false, error: r.error ?? "Composio reported a failure" });
    } catch (e) {
      log.warn("integration call failed", { cardId: card.id, tool: call.tool, err: String(e) });
      await this.inbox.finishExecution(card.workspaceId, card.id, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
}
