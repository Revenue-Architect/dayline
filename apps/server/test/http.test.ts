import { describe, it, expect, beforeAll } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testDb, freshWorkspace, inboxOps, TEST_SETUP_CODE } from "./helpers.js";
import { createApp } from "../src/http/app.js";
import { createAuth, ensureSetupCode, migrateAuth, SETUP_CODE_HEADER, type OwnerSetup } from "../src/core/auth.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { RealtimeHub } from "../src/core/realtime.js";
import { createMcpToken } from "../src/core/mcp-tokens.js";
import { loadConfig } from "../src/config.js";
import { createPlatform } from "../src/modules/index.js";
import type { CapabilityDescriptor, RuntimeAdapter } from "@dayline/contracts";
import type { RuntimeRegistry } from "../src/runtime/registry.js";
import type { Db } from "../src/db/pool.js";

let db: Db; let app: ReturnType<typeof createApp>; let inbox: InboxService; let auth: ReturnType<typeof createAuth>["auth"];
const cfg = loadConfig({ DATABASE_URL: "postgres://unused", DAYLINE_MASTER_KEY: randomBytes(32).toString("base64"), BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), DAYLINE_PUBLIC_URL: "http://127.0.0.1:4400" } as NodeJS.ProcessEnv);

beforeAll(async () => {
  db = await testDb();
  const a = createAuth(db, cfg, { code: TEST_SETUP_CODE }); auth = a.auth; await migrateAuth(a.options);
  inbox = new InboxService(db);
  app = createApp({ db, auth, inbox, hub: new RealtimeHub(), platform: createPlatform(db, inbox), version: "test", publicUrl: "http://127.0.0.1:4400" });
});

async function rpc(token: string | null, method: string, params: unknown, id = 1) {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { status: res.status, body: res.status === 200 ? await res.json() : await res.text() };
}
const init = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } };

describe("/mcp", () => {
  it("rejects missing or bad tokens", async () => {
    expect((await rpc(null, "initialize", init)).status).toBe(401);
    expect((await rpc("dlm_nope", "initialize", init)).status).toBe(401);
  });

  it("lists tools and publishes a card with a runtime token", async () => {
    const ws = await freshWorkspace(db);
    await db.query("insert into secrets(workspace_id,id,kind,ciphertext,nonce,key_version) values ($1,'sec_t','runtime',$2,$2,1)", [ws, Buffer.from([0])]);
    await db.query("insert into runtime_connections(workspace_id,id,type,label,config,secret_ref) values ($1,'rtc_t','talon','Talon','{}','sec_t')", [ws]);
    const { token } = await createMcpToken(db, { workspaceId: ws, actorType: "runtime", actorLabel: "talon", connectionId: "rtc_t", scopes: ["rw"] });
    const i = await rpc(token, "initialize", init);
    expect(i.status).toBe(200);
    expect(JSON.stringify(i.body)).toContain("Publish an Inbox card only when");
    const tools = await rpc(token, "tools/list", {}, 2);
    const names = (tools.body as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name).sort();
    expect(names).toEqual(["apps_list", "calendar_find_free_time", "calendar_get_event", "calendar_list_events", "calendar_load", "calendar_today", "crm_attention", "crm_company_create", "crm_company_update", "crm_deal_create", "crm_deal_update", "crm_delete", "crm_list", "crm_log_activity", "crm_match_emails", "crm_person_create", "crm_person_update", "crm_pipeline", "crm_restore", "crm_timeline", "dayline_ping", "finance_expense_create", "finance_expense_update", "finance_invoice_create", "finance_invoice_status", "finance_invoice_update", "finance_list", "finance_payment_record", "finance_summary", "inbox_get", "inbox_list", "inbox_publish", "inbox_update", "notes_create", "notes_delete", "notes_restore", "notes_update", "projects_copy_plan", "projects_create", "projects_delete", "projects_digest", "projects_list", "projects_milestone_add", "projects_milestone_update", "projects_phase_assign", "projects_plan", "projects_reschedule", "projects_restore", "projects_update", "tasks_create", "tasks_delete", "tasks_list", "tasks_restore", "tasks_update", "views_create", "views_get", "views_list", "views_pin", "views_update",
      "workspace_activity", "workspace_changes", "workspace_dates", "workspace_get_context", "workspace_guide", "workspace_hours_set", "workspace_link", "workspace_search", "workspace_unlink"]);
    const call = await rpc(token, "tools/call", { name: "inbox_publish", arguments: { dedupe_key: "meeting-prep:evt9", kind: "briefing", title: "Prep: Dana 1:1" } }, 3);
    const out = (call.body as { result: { structuredContent: { created: boolean; card_id: string } } }).result.structuredContent;
    expect(out.created).toBe(true);
    const bad = await rpc(token, "tools/call", { name: "inbox_publish", arguments: { dedupe_key: "BAD KEY", kind: "briefing", title: "x" } }, 4);
    expect(JSON.stringify(bad.body)).toMatch(/isError|VALIDATION|Invalid/);
    const card = await inbox.get(ws, { cardId: out.card_id });
    expect(card?.createdBy).toBe("agent:rtc_t/talon");
  });

  it("a secondary agent with read scope cannot publish", async () => {
    const ws = await freshWorkspace(db);
    const { token } = await createMcpToken(db, { workspaceId: ws, actorType: "external_client", actorLabel: "claude-desktop", scopes: ["read"] });
    const call = await rpc(token, "tools/call", { name: "inbox_publish", arguments: { dedupe_key: "x:1", kind: "report", title: "x" } }, 5);
    expect(JSON.stringify(call.body)).toContain("FORBIDDEN");
  });
});

describe("MCP Apps server (ADR-042)", () => {
  it("offers the ui://dayline/record widget on inbox_get and views_get, serves it with this token's operations, and its assets cross-origin", async () => {
    const dist = mkdtempSync(join(tmpdir(), "dayline-web-"));
    mkdirSync(join(dist, "widget", "assets"), { recursive: true });
    writeFileSync(join(dist, "index.html"), "<!doctype html><title>app</title>");
    writeFileSync(join(dist, "widget", "widget.html"), `<!doctype html><html><head><script type="module" crossorigin src="./assets/widget-1.js"></script><link rel="stylesheet" href="./assets/widget-1.css"></head><body><div id="root"></div></body></html>`);
    writeFileSync(join(dist, "widget", "assets", "widget-1.js"), "export {};");
    const web = createApp({ db, auth, inbox, hub: new RealtimeHub(), platform: createPlatform(db, inbox), version: "test", publicUrl: "https://dayline.example.ts.net", webDist: dist });
    const ws = await freshWorkspace(db);
    await db.query("insert into secrets(workspace_id,id,kind,ciphertext,nonce,key_version) values ($1,'sec_a','runtime',$2,$2,1)", [ws, Buffer.from([0])]);
    await db.query("insert into runtime_connections(workspace_id,id,type,label,config,secret_ref) values ($1,'rtc_a','talon','Talon','{}','sec_a')", [ws]);
    const { token } = await createMcpToken(db, { workspaceId: ws, actorType: "external_client", actorLabel: "claude", connectionId: "rtc_a", scopes: ["read"] });
    const call = async (method: string, params: unknown) => {
      const res = await web.request("/mcp", { method: "POST", headers: { host: "127.0.0.1:4400", "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      return (await res.json()) as { result: any };
    };
    const tools = (await call("tools/list", {})).result.tools as { name: string; _meta?: { ui?: { resourceUri?: string } } }[];
    expect(tools.find((t) => t.name === "inbox_get")?._meta?.ui?.resourceUri).toBe("ui://dayline/record");
    expect(tools.find((t) => t.name === "views_get")?._meta?.ui?.resourceUri).toBe("ui://dayline/record");
    expect(tools.find((t) => t.name === "tasks_list")?._meta).toBeUndefined();
    expect((await call("resources/list", {})).result.resources[0]).toMatchObject({ uri: "ui://dayline/record", mimeType: "text/html;profile=mcp-app" });
    const content = (await call("resources/read", { uri: "ui://dayline/record" })).result.contents[0];
    expect(content.mimeType).toBe("text/html;profile=mcp-app");
    expect(content._meta.ui.csp.resourceDomains).toEqual(["https://dayline.example.ts.net"]);
    // Asset URLs point at the public address; the boot data lists this read-only token's operations.
    expect(content.text).toContain(`src="https://dayline.example.ts.net/widget/assets/widget-1.js"`);
    expect(content.text).toContain(`href="https://dayline.example.ts.net/widget/assets/widget-1.css"`);
    const boot = JSON.parse(/window\.__DAYLINE__ = (.*);<\/script>/.exec(content.text)![1]!);
    expect(boot.ops).toContainEqual({ name: "tasks_list", effect: "read" });
    expect(boot.ops.find((o: { name: string }) => o.name === "tasks_create")).toBeUndefined();
    // The sandboxed widget loads its scripts in CORS mode.
    const asset = await web.request("/widget/assets/widget-1.js", { headers: { host: "dayline.example.ts.net" } });
    expect(asset.status).toBe(200);
    expect(asset.headers.get("access-control-allow-origin")).toBe("*");
    expect((await web.request("/assets/x.js", { headers: { host: "dayline.example.ts.net" } })).headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("MCP Apps host (ADR-042)", () => {
  it("adds a server (checked first), lists its widget tools, proxies calls, and serves the widget once behind a one-time frame with its own CSP", async () => {
    const { startDemoMcpApp } = await import("../scripts/demo-mcp-app.js");
    const { McpApps } = await import("../src/core/mcp-apps.js");
    const { SecretBox } = await import("../src/core/secrets.js");
    const demo = await startDemoMcpApp(46101, "demo-secret");
    try {
      const apps = new McpApps(db, new SecretBox(randomBytes(32).toString("base64")));
      const ws = await freshWorkspace(db);
      // A wrong token is said at once, not when a widget opens.
      await expect(apps.add(ws, "human:u1", { label: "Demo", url: "http://127.0.0.1:46101/mcp", token: "wrong" })).rejects.toThrow(/couldn't reach that MCP server/);
      const s = await apps.add(ws, "human:u1", { label: "Demo", url: "http://127.0.0.1:46101/mcp", token: "demo-secret" });
      expect(s).toMatchObject({ label: "Demo", hasToken: true });
      // The token is stored encrypted, never in the row.
      expect(JSON.stringify((await db.query("select * from mcp_app_servers where workspace_id=$1", [ws])).rows)).not.toContain("demo-secret");
      expect(await apps.tools(ws, "Demo")).toEqual([{ name: "count_tasks_widget", description: "Show a counter starting at n.", resourceUri: "ui://demo/counter" }]);
      expect(await apps.call(ws, s.id, "add_one", { n: 4 })).toMatchObject({ structuredContent: { count: 5 } });
      const { ticket } = await apps.frame(ws, "Demo", "ui://demo/counter");
      const f = apps.takeFrame(ticket)!;
      expect(f.html).toContain("Demo counter");
      expect(f.csp).toMatch(/default-src 'none'/);
      expect(f.csp).toMatch(/connect-src 'none'/);
      expect(f.csp).toMatch(/sandbox allow-scripts/);
      expect(apps.takeFrame(ticket)).toBeNull(); // once only
      await apps.remove(ws, s.id);
      expect(await apps.list(ws)).toEqual([]);
    } finally { demo.close(); }
  });
});

describe("first-run owner setup", () => {
  it("needs the logged setup code, makes the first person the workspace owner, then closes", async () => {
    await db.query("delete from users");
    expect(await (await app.request("/api/setup")).json()).toMatchObject({ needed: true, url: "http://127.0.0.1:4400" });
    const ws = await freshWorkspace(db);
    const s = createAuth(db, cfg, { code: "ABCD-EFGH-JKMN", workspaceId: ws });
    const signUp = (code: string | null, email: string) => s.auth.handler(new Request("http://127.0.0.1:4400/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:4400", ...(code ? { [SETUP_CODE_HEADER]: code } : {}) },
      body: JSON.stringify({ email, password: "correct-horse-battery", name: "Owner" }),
    }));
    const none = await signUp(null, "first@example.test");
    expect(none.status).toBe(403);
    expect(((await none.json()) as { code: string }).code).toBe("SETUP_CODE"); // the card tells this apart from an origin refusal
    expect((await signUp("ABCD-EFGH-JKMP", "first@example.test")).status).toBe(403);
    expect((await db.query("select 1 from users")).rowCount).toBe(0);
    expect((await signUp("abcd efgh jkmn", "first@example.test")).status).toBe(200); // as typed from a log
    const owner = await db.query("select m.role from memberships m join users u on u.id=m.user_id where u.email=$1 and m.workspace_id=$2", ["first@example.test", ws]);
    expect(owner.rows).toEqual([{ role: "owner" }]);
    expect(await (await app.request("/api/setup")).json()).toMatchObject({ needed: false, url: "http://127.0.0.1:4400" });
    expect((await signUp("ABCD-EFGH-JKMN", "second@example.test")).status).not.toBe(200); // one owner
  });
});

describe("first-run owner setup, edges", () => {
  it("lets only one of several parallel sign-ups through", async () => {
    await db.query("delete from users");
    const s = createAuth(db, cfg, { code: "ABCD-EFGH-JKMN" });
    const signUp = (email: string) => s.auth.handler(new Request("http://127.0.0.1:4400/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json", origin: "http://127.0.0.1:4400", [SETUP_CODE_HEADER]: "ABCD-EFGH-JKMN" },
      body: JSON.stringify({ email, password: "correct-horse-battery", name: "Owner" }),
    }));
    const r = await Promise.all(["a", "b", "c"].map((x) => signUp(`${x}@example.test`)));
    expect(r.filter((x) => x.status === 200)).toHaveLength(1);
    expect((await db.query("select 1 from users")).rowCount).toBe(1);
  });

  it("makes and prints a code when the install has no owner, whatever the log level, and drops it once one exists", async () => {
    await db.query("delete from users");
    const setup: OwnerSetup = { code: null };
    const out: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write;
    try {
      expect(await ensureSetupCode(db, setup, "http://127.0.0.1:4400")).toBe(true);
      const first = setup.code;
      expect(first).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      expect(await ensureSetupCode(db, setup, "http://127.0.0.1:4400")).toBe(true);
      expect(setup.code).toBe(first); // the same code until an owner exists
      expect(out).toEqual([`Dayline setup code: ${first} (open http://127.0.0.1:4400 to create the owner)\n`]);
    } finally { process.stdout.write = write; }
    const s = createAuth(db, cfg, setup);
    await s.auth.api.signUpEmail({ body: { email: "env@example.test", password: "correct-horse-battery", name: "Owner", timezone: "UTC" } });
    expect(await ensureSetupCode(db, setup, "http://127.0.0.1:4400")).toBe(false);
    expect(setup.code).toBeNull();
  });

  it("takes the workspace timezone from the owner's browser, and ignores one that isn't real", async () => {
    for (const [tz, want] of [["America/Toronto", "America/Toronto"], ["Not/AZone", "UTC"]] as const) {
      await db.query("delete from users");
      const ws = await freshWorkspace(db);
      await db.query("update workspaces set timezone='UTC' where id=$1", [ws]);
      const s = createAuth(db, cfg, { code: "ABCD-EFGH-JKMN", workspaceId: ws });
      const r = await s.auth.handler(new Request("http://127.0.0.1:4400/api/auth/sign-up/email", {
        method: "POST", headers: { "content-type": "application/json", origin: "http://127.0.0.1:4400", [SETUP_CODE_HEADER]: "ABCD-EFGH-JKMN" },
        body: JSON.stringify({ email: "tz@example.test", password: "correct-horse-battery", name: "Owner", timezone: tz }),
      }));
      expect(r.status).toBe(200);
      expect((await db.query("select timezone from workspaces where id=$1", [ws])).rows[0].timezone).toBe(want);
      expect((await db.query("select timezone from users where email='tz@example.test'")).rows[0].timezone).toBe(want === "UTC" ? null : want);
    }
  });

  it("treats empty owner variables as unset", () => {
    const c = loadConfig({ DATABASE_URL: "postgres://unused", DAYLINE_MASTER_KEY: randomBytes(32).toString("base64"), BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), DAYLINE_OWNER_EMAIL: "", DAYLINE_OWNER_PASSWORD: "" } as NodeJS.ProcessEnv);
    expect(c.DAYLINE_OWNER_EMAIL).toBeUndefined();
    expect(c.DAYLINE_OWNER_PASSWORD).toBeUndefined();
  });
});

describe("browser API", () => {
  it("requires a session and CSRF for mutations", async () => {
    expect((await app.request("/api/me")).status).toBe(401);
    const email = `owner-${Date.now()}@example.test`;
    await db.query("delete from users");
    const signUp = await app.request("/api/auth/sign-up/email", { method: "POST", headers: { "content-type": "application/json", origin: "http://127.0.0.1:4400", [SETUP_CODE_HEADER]: TEST_SETUP_CODE }, body: JSON.stringify({ email, password: "correct-horse-battery", name: "Owner" }) });
    expect(signUp.status).toBe(200);
    const cookie = signUp.headers.get("set-cookie")!.split(";")[0]!;
    const second = await app.request("/api/auth/sign-up/email", { method: "POST", headers: { "content-type": "application/json", origin: "http://127.0.0.1:4400", [SETUP_CODE_HEADER]: TEST_SETUP_CODE }, body: JSON.stringify({ email: "intruder@example.test", password: "correct-horse-battery", name: "X" }) });
    expect(second.status).not.toBe(200); // single owner
    const ws = await freshWorkspace(db);
    const uid = (await db.query("select id from users where email=$1", [email])).rows[0].id;
    await db.query("insert into memberships(workspace_id,user_id,role) values ($1,$2,'owner')", [ws, uid]);
    const me = await app.request("/api/me", { headers: { cookie } });
    expect(me.status).toBe(200);
    const csrfCookie = me.headers.get("set-cookie")!.split(";")[0]!;
    const csrf = csrfCookie.split("=")[1]!;
    const a = await inboxOps(db, inbox).publish({ workspaceId: ws, actor: "agent:test", role: "agent" }, { dedupe_key: "rep:9", kind: "report", title: "Weekly", priority: "normal", links: [], actions: [], reopen: false });
    const list = await app.request(`/api/w/${ws}/inbox`, { headers: { cookie } });
    expect(((await list.json()) as { cards: unknown[] }).cards).toHaveLength(1);
    const noCsrf = await app.request(`/api/w/${ws}/ops/inbox_act`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ card_id: a.card_id, action: "done", expected_version: 1, idempotency_key: "idem-http-1" }) });
    expect(noCsrf.status).toBe(403);
    const ok = await app.request(`/api/w/${ws}/ops/inbox_act`, { method: "POST", headers: { cookie: `${cookie}; ${csrfCookie}`, "x-csrf": csrf, "content-type": "application/json" }, body: JSON.stringify({ card_id: a.card_id, action: "done", expected_version: 1, idempotency_key: "idem-http-2" }) });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { card: { resolution: string } }).card.resolution).toBe("done");
    const other = await freshWorkspace(db);
    expect((await app.request(`/api/w/${other}/inbox`, { headers: { cookie } })).status).toBe(403);
  });

  it("filters GET /inbox by comma-separated kind and paginates with cursor (page size 50)", async () => {
    const email = `inbox-http-${Date.now()}@example.test`;
    await db.query("delete from users");
    const signUp = await app.request("/api/auth/sign-up/email", { method: "POST", headers: { "content-type": "application/json", origin: "http://127.0.0.1:4400", [SETUP_CODE_HEADER]: TEST_SETUP_CODE }, body: JSON.stringify({ email, password: "correct-horse-battery", name: "Owner" }) });
    const cookie = signUp.headers.get("set-cookie")!.split(";")[0]!;
    const ws = await freshWorkspace(db);
    const uid = (await db.query("select id from users where email=$1", [email])).rows[0].id;
    await db.query("insert into memberships(workspace_id,user_id,role) values ($1,$2,'owner')", [ws, uid]);

    const scope = { workspaceId: ws, actor: "agent:test", role: "agent" as const };
    const op = inboxOps(db, inbox);
    for (let i = 0; i < 52; i++) {
      await op.publish(scope, {
        dedupe_key: `bulk:${i}`,
        kind: i < 2 ? "alert" : "draft",
        title: `Card ${i}`,
        priority: "normal",
        links: [],
        actions: [],
        reopen: false,
      });
    }
    const filtered = await app.request(`/api/w/${ws}/inbox?view=all&kind=alert`, { headers: { cookie } });
    expect(filtered.status).toBe(200);
    const alertBody = (await filtered.json()) as { cards: { kind: string }[]; nextCursor: string | null };
    expect(alertBody.cards).toHaveLength(2);
    expect(alertBody.cards.every((c) => c.kind === "alert")).toBe(true);
    expect(alertBody.nextCursor).toBeNull();

    const badKind = await app.request(`/api/w/${ws}/inbox?view=all&kind=bogus`, { headers: { cookie } });
    expect(badKind.status).toBe(400);

    const p1Res = await app.request(`/api/w/${ws}/inbox?view=all&kind=alert,draft`, { headers: { cookie } });
    const p1 = (await p1Res.json()) as { cards: { id: string }[]; nextCursor: string | null };
    expect(p1.cards).toHaveLength(50);
    expect(p1.nextCursor).toBeTruthy();

    const p2Res = await app.request(`/api/w/${ws}/inbox?view=all&kind=alert,draft&cursor=${encodeURIComponent(p1.nextCursor!)}`, { headers: { cookie } });
    const p2 = (await p2Res.json()) as { cards: { id: string }[]; nextCursor: string | null };
    expect(p2.cards).toHaveLength(2);
    expect(p2.nextCursor).toBeNull();
    expect(new Set([...p1.cards, ...p2.cards].map((c) => c.id)).size).toBe(52);
  });

  it("POST /chat/sessions/:id/queue calls adapter.queue when declared and rejects when undeclared", async () => {
    const email = `queue-http-${Date.now()}@example.test`;
    await db.query("delete from users");
    const signUp = await app.request("/api/auth/sign-up/email", { method: "POST", headers: { "content-type": "application/json", origin: "http://127.0.0.1:4400", [SETUP_CODE_HEADER]: TEST_SETUP_CODE }, body: JSON.stringify({ email, password: "correct-horse-battery", name: "Owner" }) });
    const cookie = signUp.headers.get("set-cookie")!.split(";")[0]!;
    const ws = await freshWorkspace(db);
    const uid = (await db.query("select id from users where email=$1", [email])).rows[0].id;
    await db.query("insert into memberships(workspace_id,user_id,role) values ($1,$2,'owner')", [ws, uid]);
    const me = await app.request("/api/me", { headers: { cookie } });
    const csrfCookie = me.headers.get("set-cookie")!.split(";")[0]!;
    const csrf = csrfCookie.split("=")[1]!;
    const headers = { cookie: `${cookie}; ${csrfCookie}`, "x-csrf": csrf, "content-type": "application/json" };

    const queued: { id: string; text: string }[] = [];
    let caps: CapabilityDescriptor[] = [{ id: "chat.turn_control", version: 1, ops: ["interrupt", "queue.single_coalesced"] }];
    const adapter = {
      type: "talon",
      describe: async () => caps,
      queue: async (id: string, text: string) => { queued.push({ id, text }); },
    } as unknown as RuntimeAdapter;
    const runtimes = { get: (id: string) => (id === ws ? { adapter, health: { state: "up", latencyMs: 1, version: "1" } } : null) } as unknown as RuntimeRegistry;
    const rtApp = createApp({ db, auth, inbox, hub: new RealtimeHub(), platform: createPlatform(db, inbox), version: "test", publicUrl: "http://127.0.0.1:4400", runtimes });

    const ok = await rtApp.request(`/api/w/${ws}/chat/sessions/s1/queue`, { method: "POST", headers, body: JSON.stringify({ text: "Check Tuesday too" }) });
    expect(ok.status).toBe(200);
    expect(queued).toEqual([{ id: "s1", text: "Check Tuesday too" }]);

    const clear = await rtApp.request(`/api/w/${ws}/chat/sessions/s1/queue`, { method: "POST", headers, body: JSON.stringify({ text: "" }) });
    expect(clear.status).toBe(200);
    expect(queued.at(-1)).toEqual({ id: "s1", text: "" });

    caps = [{ id: "chat.turn_control", version: 1, ops: ["interrupt"] }];
    const rejected = await rtApp.request(`/api/w/${ws}/chat/sessions/s1/queue`, { method: "POST", headers, body: JSON.stringify({ text: "Nope" }) });
    expect(rejected.status).toBe(400);
    expect(((await rejected.json()) as { error: { code: string } }).error.code).toBe("VALIDATION");
    expect(queued).toHaveLength(2);
  });
});

describe("the public address", () => {
  it("sends a browser at another address to the https public address; loopback, the API and MCP are left alone", async () => {
    const https = createApp({ db, auth, inbox, hub: new RealtimeHub(), platform: createPlatform(db, inbox), version: "test", publicUrl: "https://dayline.example.ts.net" });
    const get = (path: string, host: string) => https.request(`http://${host}${path}`, { headers: { host } });
    const r = await get("/inbox?view=all", "dayline.lan:8080");
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("https://dayline.example.ts.net/inbox?view=all");
    expect((await get("/healthz", "dayline.lan:8080")).status).toBe(200);
    expect((await get("/api/me", "dayline.lan:8080")).status).not.toBe(302);
    expect((await get("/healthz", "127.0.0.1:4400")).status).toBe(200);
    expect((await get("/inbox", "127.0.0.1:4400")).status).not.toBe(302);
    expect((await get("/inbox", "dayline.example.ts.net")).status).not.toBe(302);
  });
  it("a reconnecting stream's hello carries no id, so a drop before the replay arrives can't skip it", async () => {
    // Codex audit 2026-11-29: hello carried the newest id ahead of the queued replay.
    const hub = new RealtimeHub();
    const sse = createApp({ db, auth, inbox, hub, platform: createPlatform(db, inbox), version: "test", publicUrl: "http://127.0.0.1:4400" });
    await db.query("delete from users");
    const signUp = await sse.request("/api/auth/sign-up/email", { method: "POST", headers: { "content-type": "application/json", origin: "http://127.0.0.1:4400", [SETUP_CODE_HEADER]: TEST_SETUP_CODE }, body: JSON.stringify({ email: `sse-${Date.now()}@example.test`, password: "correct-horse-battery", name: "Owner" }) });
    const cookie = signUp.headers.get("set-cookie")!.split(";")[0]!;
    const ws = await freshWorkspace(db);
    const uid = (await db.query("select id from users order by created_at desc limit 1")).rows[0].id;
    await db.query("insert into memberships(workspace_id,user_id,role) values ($1,$2,'owner')", [ws, uid]);
    const seen = hub.lastId;
    for (const ref of ["tasks:task:a", "tasks:task:b"]) hub.publish({ type: "entity.changed", workspaceId: ws, data: { module: "tasks", ref, verb: "tasks.task.updated" } } as never);
    const res = await sse.request("/api/stream", { headers: { cookie, "last-event-id": String(seen) } });
    const reader = res.body!.getReader();
    let text = "";
    while ((text.match(/\n\n/g) ?? []).length < 3) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    const frames = text.split("\n\n").filter(Boolean);
    expect(frames[0]).toContain("event: hello");
    expect(frames[0]).not.toMatch(/^id:/m);
    expect(frames.slice(1, 3).map((f) => /^id: (\d+)/m.exec(f)?.[1])).toEqual([String(seen + 1), String(seen + 2)]);
    // Signed out elsewhere (a changed password): the open stream ends by itself (Codex QA 2026-12-02).
    const live = await createApp({ db, auth, inbox, hub, platform: createPlatform(db, inbox), version: "test", publicUrl: "http://127.0.0.1:4400", streamBeatMs: 40 }).request("/api/stream", { headers: { cookie } });
    const r2 = live.body!.getReader();
    await r2.read();
    await db.query("delete from auth_session");
    const ended = (async () => { while (!(await r2.read()).done) { /* heartbeats */ } return "ended"; })();
    expect(await Promise.race([ended, new Promise((r) => setTimeout(() => r("still open"), 3000))])).toBe("ended");
  });
  it("a token for the Inbox alone can link, and can't change the person's working hours (Codex QA 2026-12-02)", async () => {
    const ws = await freshWorkspace(db);
    const { token } = await createMcpToken(db, { workspaceId: ws, actorType: "external_client", actorLabel: "cards", scopes: [], grants: ["inbox:write"] });
    await rpc(token, "initialize", init);
    const names = ((await rpc(token, "tools/list", {}, 2)).body as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(names).toContain("workspace_link");
    expect(names).not.toContain("workspace_hours_set");
  });
});
