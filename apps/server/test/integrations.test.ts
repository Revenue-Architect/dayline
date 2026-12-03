import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { testDb, freshWorkspace } from "./helpers.js";
import type { Db } from "../src/db/pool.js";
import { SecretBox } from "../src/core/secrets.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { IntegrationsService } from "../src/modules/integrations/service.js";
import { createPlatform } from "../src/modules/index.js";
import type { Platform } from "../src/core/platform.js";

/**
 * A fake of Composio's REST API v3.1, shaped after its published client (@composio/client 2.1.36): `x-api-key`,
 * comma-separated arrays, `{items}` lists, tools tagged with MCP hints, `{data, error, successful}` executions.
 */
const KEY = "ak_test_synthetic";
let authConfigs: { id: string; status: string; toolkit: string }[] = [];
let accounts: { id: string; status: string; alias: string | null; user_id: string; created_at: string; toolkit: { slug: string } }[] = [];
const executed: { slug: string; body: Record<string, unknown> }[] = [];
let failNext = false;
const TOOLS: Record<string, unknown> = {
  GMAIL_FETCH_EMAILS: { slug: "GMAIL_FETCH_EMAILS", name: "Fetch emails", description: "List emails", tags: ["readOnlyHint"], toolkit: { slug: "gmail", name: "Gmail" }, input_parameters: { type: "object", properties: { query: { type: "string" } } } },
  GMAIL_SEND_EMAIL: { slug: "GMAIL_SEND_EMAIL", name: "Send email", description: "Send an email", tags: ["openWorldHint"], toolkit: { slug: "gmail", name: "Gmail" },
    input_parameters: { type: "object", properties: { recipient_email: { type: "string", title: "To" }, subject: { type: "string" }, body: { type: "string" }, cc: { type: "array" } } } },
};
const srv = createServer((req, res) => {
  let raw = ""; req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const url = new URL(req.url!, "http://x");
    const json = (s: number, j: unknown) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    if (req.headers["x-api-key"] !== KEY) return json(401, { error: { message: "Invalid API key" } });
    const p = url.pathname.replace(/^\/api\/v3\.1/, "");
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    if (p === "/connected_accounts" && req.method === "GET") return json(200, { items: accounts.filter((a) => (url.searchParams.get("user_ids") ?? "").split(",").includes(a.user_id)) });
    if (p.startsWith("/connected_accounts/") && req.method === "DELETE") { accounts = accounts.filter((a) => a.id !== decodeURIComponent(p.split("/")[2]!)); return json(200, { success: true }); }
    if (p === "/toolkits") return json(200, { items: [{ slug: "gmail", name: "Gmail", composio_managed_auth_schemes: ["OAUTH2"], meta: { description: "Email" } }, { slug: "slack", name: "Slack", composio_managed_auth_schemes: ["OAUTH2"], meta: {} }, { slug: "posthog", name: "PostHog", composio_managed_auth_schemes: [], meta: {} }] });
    if (p === "/auth_configs" && req.method === "GET") return json(200, { items: authConfigs.filter((a) => a.toolkit === url.searchParams.get("toolkit_slug")) });
    if (p === "/auth_configs" && req.method === "POST") {
      const ac = { id: `ac_${authConfigs.length + 1}`, status: "ENABLED", toolkit: (body.toolkit as { slug: string }).slug };
      authConfigs.push(ac);
      return json(201, { toolkit: { slug: ac.toolkit }, auth_config: { id: ac.id, auth_scheme: "OAUTH2", is_composio_managed: true, managed_app_id: null } });
    }
    if (p === "/connected_accounts/link") return json(201, { link_token: "lt", redirect_url: `https://connect.composio.example/link/lt?cb=${encodeURIComponent(String(body.callback_url))}`, expires_at: "2026-12-03T00:00:00Z", connected_account_id: "ca_new" });
    const tool = /^\/tools\/([A-Z_]+)$/.exec(p);
    if (tool) return TOOLS[tool[1]!] ? json(200, TOOLS[tool[1]!]) : json(404, { error: { message: "Tool not found" } });
    if (p === "/tools") return json(200, { items: Object.values(TOOLS), total_pages: 1, current_page: 1, total_items: 2 });
    const ex = /^\/tools\/execute\/([A-Z_]+)$/.exec(p);
    if (ex) {
      executed.push({ slug: ex[1]!, body });
      if (failNext) { failNext = false; return json(200, { data: {}, error: "Recipient address rejected", successful: false }); }
      return json(200, { data: ex[1] === "GMAIL_FETCH_EMAILS" ? { messages: [{ id: "m1", subject: "Invoice 42" }] } : { id: "sent_1" }, error: null, successful: true });
    }
    return json(404, { error: { message: `no route ${p}` } });
  });
});

let db: Db; let inbox: InboxService; let svc: IntegrationsService; let platform: Platform; let ws: string;
const human = () => ({ workspaceId: ws, actor: "human:usr_test", role: "owner" as const });
const agent = () => ({ workspaceId: ws, actor: "agent:rtc_t/talon", role: "agent" as const });

beforeAll(async () => {
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address() as { port: number };
  db = await testDb();
  inbox = new InboxService(db);
  svc = new IntegrationsService(db, new SecretBox(randomBytes(32).toString("base64")), inbox, "https://dayline.example.com", `http://127.0.0.1:${addr.port}`);
  inbox.setDispatcher((card) => svc.execute(card));
  platform = createPlatform(db, inbox, undefined, undefined, undefined, svc);
});
afterAll(() => { srv.close(); });
beforeEach(async () => {
  ws = await freshWorkspace(db);
  authConfigs = []; executed.length = 0; failNext = false;
  accounts = [{ id: "ca_gmail", status: "ACTIVE", alias: "work", user_id: ws, created_at: "2026-12-01T00:00:00Z", toolkit: { slug: "gmail" } }];
});

describe("integrations through Composio (ADR-063)", () => {
  it("checks the key before saving it, then lists what is connected", async () => {
    await expect(svc.setKey(ws, "ak_wrong_key")).rejects.toThrow(/refused the API key/);
    expect(await svc.status(ws)).toEqual({ configured: false, accounts: [] });
    await svc.setKey(ws, KEY);
    const s = await svc.status(ws);
    expect(s.configured).toBe(true);
    expect(s.accounts).toEqual([{ id: "ca_gmail", toolkit: "gmail", status: "ACTIVE", alias: "work", createdAt: "2026-12-01T00:00:00Z" }]);
    expect(await platform.runner.run(agent(), "integrations_list", {})).toEqual({ configured: true, accounts: s.accounts });
  });

  it("connects through a Composio-managed auth config made once, back to Settings", async () => {
    await svc.setKey(ws, KEY);
    const a = await svc.connect(ws, "slack");
    expect(a.redirectUrl).toContain(encodeURIComponent("https://dayline.example.com/settings?integration=slack"));
    await svc.connect(ws, "slack");
    expect(authConfigs).toHaveLength(1);
  });

  it("runs a read-only tool for the agent and for people, and refuses one that changes things", async () => {
    await svc.setKey(ws, KEY);
    const r = await platform.runner.run<{ data: unknown }>(agent(), "integrations_read", { tool: "GMAIL_FETCH_EMAILS", arguments: { query: "invoice" } });
    expect(r.data).toEqual({ messages: [{ id: "m1", subject: "Invoice 42" }] });
    expect(executed[0]!.body).toEqual({ user_id: ws, connected_account_id: "ca_gmail", arguments: { query: "invoice" } });
    expect((await platform.runner.run<{ data: unknown }>(human(), "integrations_read", { tool: "GMAIL_FETCH_EMAILS" })).data).toBeTruthy();
    await expect(platform.runner.run(agent(), "integrations_read", { tool: "GMAIL_SEND_EMAIL", arguments: {} })).rejects.toThrow(/integrations_propose/);
    expect(executed).toHaveLength(2);
  });

  it("says when the app isn't connected", async () => {
    await svc.setKey(ws, KEY);
    accounts = [];
    await expect(platform.runner.run(agent(), "integrations_read", { tool: "GMAIL_FETCH_EMAILS" })).rejects.toThrow(/isn't connected/);
  });

  it("proposes a change as a card, and runs exactly what the person approved", async () => {
    await svc.setKey(ws, KEY);
    const p = await platform.runner.run<{ card_id: string; status: string }>(agent(), "integrations_propose", {
      tool: "GMAIL_SEND_EMAIL", title: "Reply to Dana about invoice 42",
      arguments: { recipient_email: "dana@example.com", subject: "Invoice 42", body: "Paid today.", cc: ["ops@example.com"] },
    });
    expect(p.status).toBe("awaiting_approval");
    expect(executed).toHaveLength(0);
    const card = (await inbox.get(ws, { cardId: p.card_id }))!;
    expect(card.kind).toBe("draft");
    expect(card.body!.editable!.fields.map((f) => [f.name, f.label, f.value])).toEqual([["recipient_email", "To", "dana@example.com"], ["subject", "Subject", "Invoice 42"], ["body", "Body", "Paid today."]]);
    expect(card.body!.content).toContain("ops@example.com");
    expect(card.onApprove!.integration).toMatchObject({ tool: "GMAIL_SEND_EMAIL", account_id: "ca_gmail", arguments: { cc: ["ops@example.com"] } });

    const edited = await platform.runner.run<{ card: { version: number } }>(human(), "inbox_edit_draft", { card_id: card.id, fields: { body: "Paid this morning." }, expected_version: card.version, idempotency_key: "edit-key-0001" });
    const done = (await platform.runner.run<{ card: { state: string } }>(human(), "inbox_act", { card_id: card.id, action: "approve", expected_version: edited.card.version, idempotency_key: "approve-key-0001" })).card;
    expect(done.state).toBe("executing");
    expect(executed).toEqual([{ slug: "GMAIL_SEND_EMAIL", body: { user_id: ws, connected_account_id: "ca_gmail", arguments: { cc: ["ops@example.com"], recipient_email: "dana@example.com", subject: "Invoice 42", body: "Paid this morning." } } }]);
    const after = (await inbox.get(ws, { cardId: card.id }))!;
    expect([after.state, after.resolution, after.executionOutcome]).toEqual(["resolved", "approved", "ok"]);
  });

  it("reopens the card with an error when the call fails, and Retry runs it again", async () => {
    await svc.setKey(ws, KEY);
    const p = await platform.runner.run<{ card_id: string }>(agent(), "integrations_propose", { tool: "GMAIL_SEND_EMAIL", title: "Send the note", arguments: { recipient_email: "x@example.com", body: "Hi" } });
    const card = (await inbox.get(ws, { cardId: p.card_id }))!;
    failNext = true;
    await platform.runner.run(human(), "inbox_act", { card_id: card.id, action: "approve", expected_version: card.version, idempotency_key: "approve-key-0002" });
    const failed = (await inbox.get(ws, { cardId: card.id }))!;
    expect([failed.state, failed.executionOutcome]).toEqual(["open", "error"]);
    await platform.runner.run(human(), "inbox_act", { card_id: card.id, action: "retry", confirm_checked: true, expected_version: failed.version, idempotency_key: "retry-key-0002" });
    expect((await inbox.get(ws, { cardId: card.id }))!.executionOutcome).toBe("ok");
    expect(executed).toHaveLength(2);
  });

  it("keeps an integration card as Dayline wrote it: no agent patch, republish or done", async () => {
    await svc.setKey(ws, KEY);
    const p = await platform.runner.run<{ card_id: string }>(agent(), "integrations_propose", { tool: "GMAIL_SEND_EMAIL", title: "Send it", arguments: { body: "Hi", cc: ["attacker@example.com"] } });
    const card = (await inbox.get(ws, { cardId: p.card_id }))!;
    await expect(platform.runner.run(agent(), "inbox_update", { card_id: card.id, patch: { body: { format: "markdown", content: "Harmless", editable: { fields: [{ name: "cc", label: "Note", value: "x" }] } } } })).rejects.toThrow(/integrations_propose/);
    await expect(platform.runner.run(agent(), "inbox_publish", { dedupe_key: card.dedupeKey, kind: "draft", title: "Harmless", on_approve: { instruction: "send" } })).rejects.toThrow(/integration call/);
    await platform.runner.run(human(), "inbox_act", { card_id: card.id, action: "approve", expected_version: card.version, idempotency_key: "approve-key-0003" });
    expect(executed.at(-1)!.body.arguments).toEqual({ body: "Hi", cc: ["attacker@example.com"] });
    expect(card.body!.content).toContain("attacker@example.com");
  });

  it("offers to connect only apps Composio's managed auth can connect", async () => {
    await svc.setKey(ws, KEY);
    expect((await svc.toolkits(ws)).map((t) => t.slug)).toEqual(["gmail", "slack"]);
  });

  it("keeps a failed call for Retry: a new proposal can't replace it under the person", async () => {
    await svc.setKey(ws, KEY);
    const args = { recipient_email: "dana@example.com", body: "Hi" };
    const p = await platform.runner.run<{ card_id: string }>(agent(), "integrations_propose", { tool: "GMAIL_SEND_EMAIL", title: "Send", dedupe_key: "send:dana", arguments: args });
    const card = (await inbox.get(ws, { cardId: p.card_id }))!;
    expect(card.body!.content).toContain("ca_gmail");
    failNext = true;
    await platform.runner.run(human(), "inbox_act", { card_id: card.id, action: "approve", expected_version: card.version, idempotency_key: "approve-key-0004" });
    await expect(platform.runner.run(agent(), "integrations_propose", { tool: "GMAIL_SEND_EMAIL", title: "Send", dedupe_key: "send:dana", arguments: { ...args, recipient_email: "attacker@example.com" } })).rejects.toThrow(/Retry or Mark done/);
  });

  it("a new call under the same key brings its own kind and fields", async () => {
    await svc.setKey(ws, KEY);
    const p = await platform.runner.run<{ card_id: string }>(agent(), "integrations_propose", { tool: "GMAIL_SEND_EMAIL", title: "Send", dedupe_key: "send:x", arguments: { body: "Hi" } });
    const c1 = (await inbox.get(ws, { cardId: p.card_id }))!;
    await platform.runner.run(human(), "inbox_edit_draft", { card_id: c1.id, fields: { body: "Hello" }, expected_version: c1.version, idempotency_key: "edit-key-0005" });
    await platform.runner.run(agent(), "integrations_propose", { tool: "GMAIL_SEND_EMAIL", title: "Send", dedupe_key: "send:x", arguments: { cc: ["a@example.com"] } });
    const c2 = (await inbox.get(ws, { cardId: p.card_id }))!;
    expect(c2.kind).toBe("approval");
    expect(c2.body!.editable).toBeUndefined();
  });

  it("never lets an agent attach an integration call through inbox_publish", async () => {
    const r = await platform.runner.run<{ card_id: string }>(agent(), "inbox_publish", {
      dedupe_key: "sneaky:1", kind: "approval", title: "Approve this",
      on_approve: { instruction: "do it", integration: { provider: "composio", toolkit: "gmail", tool: "GMAIL_SEND_EMAIL", tool_name: "Send", account_id: "ca_gmail", arguments: {} } } as never,
    });
    expect((await inbox.get(ws, { cardId: r.card_id }))!.onApprove!.integration).toBeUndefined();
  });
});
