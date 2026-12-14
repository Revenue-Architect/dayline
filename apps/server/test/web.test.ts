import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testDb, freshWorkspace, inboxOps, TEST_SETUP_CODE } from "./helpers.js";
import { createApp } from "../src/http/app.js";
import { createAuth, migrateAuth, SETUP_CODE_HEADER } from "../src/core/auth.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { RealtimeHub } from "../src/core/realtime.js";
import { createMcpToken } from "../src/core/mcp-tokens.js";
import { loadConfig } from "../src/config.js";
import { createPlatform } from "../src/modules/index.js";
import { CardLink, InboxPublishInput } from "@dayline/contracts";
import type { Db } from "../src/db/pool.js";
import type { RuntimeRegistry } from "../src/runtime/registry.js";

/** The server as the whole product: the web app it serves, and the routes the Gemini QA found unguarded. */
let db: Db; let app: ReturnType<typeof createApp>; let inbox: InboxService; let ws: string; let h: Record<string, string>; let cookie: string;
const dist = mkdtempSync(join(tmpdir(), "dayline-web-"));
const cfg = loadConfig({ DATABASE_URL: "postgres://unused", DAYLINE_MASTER_KEY: randomBytes(32).toString("base64"), BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), DAYLINE_PUBLIC_URL: "http://127.0.0.1:4400" } as NodeJS.ProcessEnv);
/** A runtime whose media is whatever the test says: an agent could hand back HTML or SVG. */
const media: Record<string, { type: string; body: string }> = { page: { type: "text/html", body: "<script>alert(1)</script>" }, pic: { type: "image/png", body: "PNG" } };
const runtimes = { get: () => ({ health: { state: "up" }, adapter: { type: "talon", fetchMedia: async (ref: string) => new Response(media[ref]!.body, { headers: { "content-type": media[ref]!.type } }) } }) } as unknown as RuntimeRegistry;

beforeAll(async () => {
  mkdirSync(join(dist, "assets"));
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>Dayline</title><script type=module src=/assets/app.js></script>");
  writeFileSync(join(dist, "assets", "app.js"), "console.log(1)");
  db = await testDb();
  const a = createAuth(db, cfg, { code: TEST_SETUP_CODE }); await migrateAuth(a.options);
  inbox = new InboxService(db);
  app = createApp({ db, auth: a.auth, inbox, hub: new RealtimeHub(), platform: createPlatform(db, inbox), version: "test", publicUrl: "http://127.0.0.1:4400", runtimes, webDist: dist });
  await db.query("delete from users");
  const signUp = await app.request("/api/auth/sign-up/email", { method: "POST", headers: { "content-type": "application/json", origin: "http://127.0.0.1:4400", [SETUP_CODE_HEADER]: TEST_SETUP_CODE }, body: JSON.stringify({ email: `web-${Date.now()}@example.test`, password: "correct-horse-battery", name: "Owner" }) });
  cookie = signUp.headers.get("set-cookie")!.split(";")[0]!;
  ws = await freshWorkspace(db);
  const uid = (await db.query("select id from users order by created_at desc limit 1")).rows[0].id;
  await db.query("insert into memberships(workspace_id,user_id,role) values ($1,$2,'owner')", [ws, uid]);
  const me = await app.request("/api/me", { headers: { cookie } });
  const csrf = me.headers.get("set-cookie")!.split(";")[0]!;
  h = { cookie: `${cookie}; ${csrf}`, "x-csrf": csrf.split("=")[1]!, "content-type": "application/json" };
});
afterAll(() => rmSync(dist, { recursive: true, force: true }));

describe("the web app, served by the API server", () => {
  it("revalidates pages, caches hashed assets for good, and sets a strict CSP on HTML", async () => {
    const page = await app.request("/");
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-cache");
    expect(page.headers.get("content-security-policy")).toMatch(/script-src 'self'.*frame-ancestors 'none'/);
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    const asset = await app.request("/assets/app.js");
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    // The app's own routes load the app; the API never falls through to it.
    const route = await app.request("/inbox?card=x");
    expect(await route.text()).toContain("<title>Dayline</title>");
    expect(route.headers.get("content-security-policy")).toBeTruthy();
    expect((await app.request("/api/nope")).status).toBe(404);
  });

  it("uses the current build for deep links and doesn't cache HTML as a missing script", async () => {
    const updated = "<!doctype html><title>Dayline</title><script type=module src=/assets/new.js></script>";
    writeFileSync(join(dist, "index.html"), updated);
    for (const path of ["/", "/tasks", "/inbox?view=ready"]) {
      const page = await app.request(path);
      expect(await page.text()).toBe(updated);
      expect(page.headers.get("cache-control")).toBe("no-cache");
    }
    for (const path of ["/assets/old.js", "/widget/assets/old.js"]) {
      const missing = await app.request(path);
      expect(missing.status).toBe(404);
      expect(missing.headers.get("cache-control") ?? "").not.toContain("immutable");
    }
  });
});

describe("agent media", () => {
  it("never renders agent files on Dayline's origin: HTML downloads, images display, both sandboxed", async () => {
    const html = await app.request(`/api/w/${ws}/chat/media?ref=page`, { headers: { cookie } });
    expect(html.headers.get("content-type")).toBe("application/octet-stream");
    expect(html.headers.get("content-disposition")).toBe("attachment");
    expect(html.headers.get("content-security-policy")).toMatch(/sandbox/);
    const pic = await app.request(`/api/w/${ws}/chat/media?ref=pic`, { headers: { cookie } });
    expect(pic.headers.get("content-type")).toBe("image/png");
    expect(pic.headers.get("content-disposition")).toBe("inline");
    expect(pic.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("agent connections (FR-AC-4)", () => {
  it("lists tokens without their secret, and a revoked token stops working at once", async () => {
    const made = await app.request(`/api/w/${ws}/mcp-tokens`, { method: "POST", headers: h, body: JSON.stringify({ label: "claude-code", actor_type: "external_client", scopes: ["read"] }) });
    const { token, token_id } = (await made.json()) as { token: string; token_id: string };
    const list = (await (await app.request(`/api/w/${ws}/mcp-tokens`, { headers: { cookie } })).json()) as { tokens: { id: string; label: string }[] };
    expect(list.tokens.map((t) => t.label)).toContain("claude-code");
    expect(JSON.stringify(list)).not.toContain(token);
    const ping = () => app.request("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    expect((await ping()).status).toBe(200);
    expect((await app.request(`/api/w/${ws}/mcp-tokens/${token_id}`, { method: "DELETE", headers: h })).status).toBe(200);
    expect((await ping()).status).toBe(401);
    expect((await app.request(`/api/w/${ws}/mcp-tokens/${token_id}`, { method: "DELETE", headers: h })).status).toBe(404);
  });

  it("gives approval details only to the runtime's own token", async () => {
    const p = await inboxOps(db, inbox).publish({ workspaceId: ws, actor: "agent:rtc_t/talon", role: "agent" }, InboxPublishInput.parse({ dedupe_key: "approval:web-1", kind: "approval", title: "Send it", on_approve: { instruction: "Send." } }));
    await db.query("update cards set state='executing', approval_nonce=$2, payload_sha256=$2 where id=$1", [p.card_id, Buffer.alloc(16, 1)]);
    const { token } = await createMcpToken(db, { workspaceId: ws, actorType: "external_client", actorLabel: "reader", scopes: ["read"] });
    const r = await app.request("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "inbox_get", arguments: { card_id: p.card_id } } }) });
    const card = ((await r.json()) as { result: { structuredContent: Record<string, unknown> } }).result.structuredContent;
    expect(card.state).toBe("executing");
    expect(card.approval).toBeUndefined();
  });
});

describe("card links", () => {
  it("accept http(s) only, as a url or a web ref", () => {
    expect(CardLink.safeParse({ url: "https://example.com/a" }).success).toBe(true);
    expect(CardLink.safeParse({ url: "data:text/html,<b>x</b>" }).success).toBe(false);
    expect(CardLink.safeParse({ url: "file:///etc/passwd" }).success).toBe(false);
    expect(CardLink.safeParse({ ref: "web:url:javascript:alert(1)" }).success).toBe(false);
    expect(CardLink.safeParse({ ref: "tasks:task:tsk_1" }).success).toBe(true);
  });
});
