import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { Temporal } from "temporal-polyfill";
import { testDb, freshWorkspace, inboxOps, TEST_SETUP_CODE } from "./helpers.js";
import { createApp } from "../src/http/app.js";
import { createAuth, migrateAuth, SETUP_CODE_HEADER } from "../src/core/auth.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { CalendarService } from "../src/modules/calendar/service.js";
import { GoogleCalendar } from "../src/modules/calendar/google.js";
import { SecretBox } from "../src/core/secrets.js";
import { RealtimeHub } from "../src/core/realtime.js";
import { createMcpToken } from "../src/core/mcp-tokens.js";
import { loadConfig } from "../src/config.js";
import { createPlatform } from "../src/modules/index.js";
import type { Platform } from "../src/core/platform.js";
import { sweepTrash } from "../src/core/trash.js";
import { Waker } from "../src/runtime/wake.js";
import { newId } from "../src/core/ids.js";
import type { Change, Company, CrmPipelineResult, CrmTimelineItem, Deal, Person, Task } from "@dayline/contracts";
import type { Db } from "../src/db/pool.js";
import type { RuntimeRegistry } from "../src/runtime/registry.js";

/**
 * M9 CRM server tests (ADR-041): round-trips, versions, idempotency, money, closed_at,
 * company_name concurrency, unique email/domain savepoints, set-based derived fields,
 * timeline (with fake Google Calendar), pipeline, search, trash/purge, real Waker, replay, and toggles.
 */
const challenges = new Map<string, string>();
const calServer = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const url = new URL(req.url!, "http://x");
    const json = (s: number, j: unknown) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    if (url.pathname === "/token") {
      const f = new URLSearchParams(raw);
      if (f.get("grant_type") === "authorization_code") {
        const ch = challenges.get(f.get("code") ?? "");
        const got = createHash("sha256").update(f.get("code_verifier") ?? "").digest("base64url");
        if (!ch || ch !== got) return json(400, { error: "invalid_grant" });
        return json(200, { access_token: "at-crm-1", refresh_token: "rt-crm-1", expires_in: 3600, scope: "https://www.googleapis.com/auth/calendar.readonly", token_type: "Bearer" });
      }
    }
    if (!url.pathname.startsWith("/calendar/v3")) return json(404, {});
    if (req.headers.authorization !== "Bearer at-crm-1") return json(401, {});
    const p = url.pathname.slice("/calendar/v3".length);
    if (p === "/users/me/calendarList") return json(200, { items: [{ id: "owner@crm.example", summary: "owner@crm.example", primary: true }] });
    const m = /^\/calendars\/([^/]+)\/events\/(.+)$/.exec(p);
    if (m && m[2] === "ev_with_url") {
      return json(200, {
        id: "ev_with_url",
        summary: "Acme discovery call",
        htmlLink: "https://calendar.google.com/event?eid=ev_with_url",
        start: { dateTime: "2026-11-28T18:00:00Z" },
        end: { dateTime: "2026-11-28T19:00:00Z" },
      });
    }
    if (m && m[2] === "ev_no_url") {
      return json(200, {
        id: "ev_no_url",
        summary: "Internal prep",
        start: { dateTime: "2026-11-28T17:00:00Z" },
        end: { dateTime: "2026-11-28T17:30:00Z" },
      });
    }
    return json(200, { items: [] });
  });
});

let db: Db;
let app: ReturnType<typeof createApp>;
let inbox: InboxService;
let calendar: CalendarService;
let platform: Platform;
let auth: ReturnType<typeof createAuth>["auth"];
const events: { ws: string; module: string; verb: string; ref: string; actor: string }[] = [];
const cfg = loadConfig({
  DATABASE_URL: "postgres://unused",
  DAYLINE_MASTER_KEY: randomBytes(32).toString("base64"),
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  DAYLINE_PUBLIC_URL: "http://127.0.0.1:4400",
} as NodeJS.ProcessEnv);

beforeAll(async () => {
  await new Promise<void>((r) => calServer.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(calServer.address() as { port: number }).port}`;
  db = await testDb();
  const a = createAuth(db, cfg, { code: TEST_SETUP_CODE });
  auth = a.auth;
  await migrateAuth(a.options);
  inbox = new InboxService(db);
  const secrets = new SecretBox(cfg.DAYLINE_MASTER_KEY);
  calendar = new CalendarService(db, secrets, inbox, "https://dayline.example.ts.net", new GoogleCalendar({ authUrl: `${base}/auth`, tokenUrl: `${base}/token`, apiBase: `${base}/calendar/v3` }));
  platform = createPlatform(db, inbox, (ws, module, change, actor) => events.push({ ws, module, verb: change.verb, ref: change.ref, actor }), calendar);
  app = createApp({ db, auth, inbox, hub: new RealtimeHub(), platform, calendar, version: "test", publicUrl: "http://127.0.0.1:4400" });
});

afterAll(() => calServer.close());

async function rpc(token: string, method: string, params: unknown, id = 1, targetApp = app) {
  const res = await targetApp.request("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return (await res.json()) as { result: { tools?: { name: string }[]; structuredContent?: any; isError?: boolean; content?: { text: string }[] } };
}
const call = async (token: string, name: string, args: unknown, targetApp = app) => (await rpc(token, "tools/call", { name, arguments: args }, 1, targetApp)).result;
const tools = async (token: string, targetApp = app) => (await rpc(token, "tools/list", {}, 1, targetApp)).result.tools!.map((t) => t.name);

async function runtimeToken(ws: string, grants?: string[]) {
  await db.query("insert into secrets(workspace_id,id,kind,ciphertext,nonce,key_version) values ($1,'sec_t','runtime',$2,$2,1) on conflict do nothing", [ws, Buffer.from([0])]);
  await db.query("insert into runtime_connections(workspace_id,id,type,label,config,secret_ref) values ($1,'rtc_t','talon','Talon','{}','sec_t') on conflict do nothing", [ws]);
  const t = await createMcpToken(db, { workspaceId: ws, actorType: "runtime", actorLabel: "talon", connectionId: "rtc_t", scopes: ["rw"], grants: grants ?? null });
  return t.token;
}

const human = (ws: string) => ({ workspaceId: ws, actor: "human:usr_test", role: "owner" as const });

const setModule = (ws: string, id: string, enabled: boolean, wake = false) =>
  db.query(
    "insert into workspace_modules(workspace_id,module_id,enabled,config) values ($1,$2,$3,jsonb_build_object('wake',$4::boolean)) on conflict (workspace_id,module_id) do update set enabled=$3, config=jsonb_build_object('wake',$4::boolean)",
    [ws, id, enabled, wake],
  );

async function connectFakeCalendar(ws: string): Promise<string> {
  const uid = newId("usr");
  await db.query("insert into users(id,email) values ($1,$2)", [uid, `${uid}@crm.test`]);
  await db.query("insert into memberships(workspace_id,user_id,role) values ($1,$2,'owner')", [ws, uid]);
  await calendar.setClient(ws, { client_id: "client-crm-123.apps.googleusercontent.com", client_secret: "secret-crm-123456" });
  const { redirectUrl } = await calendar.start(ws, uid);
  const u = new URL(redirectUrl);
  const code = "code-" + randomBytes(4).toString("hex");
  challenges.set(code, u.searchParams.get("code_challenge")!);
  await calendar.finish(uid, u.searchParams.get("state")!, code);
  const [acc] = await calendar.accounts(ws);
  return acc!.id;
}

async function restOwnerHeaders(ws: string) {
  await db.query("delete from users");
  const email = `owner-crm-${Date.now()}-${randomBytes(3).toString("hex")}@example.test`;
  const signUp = await app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://127.0.0.1:4400", [SETUP_CODE_HEADER]: TEST_SETUP_CODE },
    body: JSON.stringify({ email, password: "correct-horse-battery", name: "Owner" }),
  });
  const cookie = signUp.headers.get("set-cookie")!.split(";")[0]!;
  const uid = (await db.query<{ id: string }>("select id from users where email=$1", [email])).rows[0]!.id;
  await db.query("insert into memberships(workspace_id,user_id,role) values ($1,$2,'owner')", [ws, uid]);
  const me = await app.request("/api/me", { headers: { cookie } });
  const csrfCookie = me.headers.get("set-cookie")!.split(";")[0]!;
  return { cookie: `${cookie}; ${csrfCookie}`, "x-csrf": csrfCookie.split("=")[1]!, "content-type": "application/json" };
}

describe("CRM round-trip, versions, idempotency, money and closed_at", () => {
  it("round-trips company, person and deal through REST and MCP with version checks and idempotent replays", async () => {
    const ws = await freshWorkspace(db);
    const headers = await restOwnerHeaders(ws);
    const token = await runtimeToken(ws);

    const toolList = await tools(token);
    expect(toolList).toEqual(expect.arrayContaining([
      "crm_company_create", "crm_company_update",
      "crm_person_create", "crm_person_update",
      "crm_deal_create", "crm_deal_update",
      "crm_list", "crm_timeline", "crm_pipeline",
      "crm_delete", "crm_restore",
    ]));

    // REST creates company, person and deal
    const cRes = await app.request(`/api/w/${ws}/ops/crm_company_create`, {
      method: "POST", headers, body: JSON.stringify({ name: "Acme Corp", domain: "acme.example", tags: ["vip", "vip"] }),
    });
    expect(cRes.status).toBe(200);
    const company = ((await cRes.json()) as { company: Company }).company;
    expect(company).toMatchObject({ name: "Acme Corp", domain: "acme.example", tags: ["vip"], version: 1, openDeals: 0, openValue: [] });

    const pRes = await app.request(`/api/w/${ws}/ops/crm_person_create`, {
      method: "POST", headers, body: JSON.stringify({ name: "Dana Patel", email: "dana@acme.example", job_title: "VP Sales", company_id: company.id }),
    });
    expect(pRes.status).toBe(200);
    const person = ((await pRes.json()) as { person: Person }).person;
    expect(person).toMatchObject({ name: "Dana Patel", email: "dana@acme.example", companyId: company.id, companyName: "Acme Corp", version: 1 });

    const dRes = await app.request(`/api/w/${ws}/ops/crm_deal_create`, {
      method: "POST", headers, body: JSON.stringify({ title: "Acme Renewal", stage: "proposal", amount: "12000", currency: "cad", company_id: company.id, person_id: person.id }),
    });
    expect(dRes.status).toBe(200);
    const deal = ((await dRes.json()) as { deal: Deal }).deal;
    expect(deal).toMatchObject({ title: "Acme Renewal", stage: "proposal", amount: "12000.00", amountValue: 12000, currency: "CAD", closedAt: null, version: 1 });

    // MCP reads and updates each type
    const ctxDeal = (await call(token, "workspace_get_context", { ref: deal.ref })).structuredContent;
    expect(ctxDeal).toMatchObject({ found: true, title: "Acme Renewal", summary: "Acme Corp · Proposal · 12,000.00 CAD" });

    const mcpUpdatedCompany = await call(token, "crm_company_update", {
      company_id: company.id, expected_version: 1, notes: "Key account", idempotency_key: "idem-cmp-upd-1",
    });
    expect(mcpUpdatedCompany.isError).toBeFalsy();
    expect(mcpUpdatedCompany.structuredContent.company).toMatchObject({ notes: "Key account", version: 2 });

    // Stale version conflict
    const stale = await call(token, "crm_company_update", { company_id: company.id, expected_version: 1, notes: "Stale" });
    expect(stale.isError).toBe(true);
    expect(stale.content![0]!.text).toMatch(/CONFLICT_STATE/);

    // Replay update with same idempotency_key returns original result and writes no second action
    const actionsBeforeReplay = (await db.query<{ n: number }>("select count(*)::int n from actions where workspace_id=$1", [ws])).rows[0]!.n;
    const replayUpd = await call(token, "crm_company_update", {
      company_id: company.id, expected_version: 1, notes: "Key account", idempotency_key: "idem-cmp-upd-1",
    });
    expect(replayUpd.isError).toBeFalsy();
    expect(replayUpd.structuredContent.company.version).toBe(2);
    const actionsAfterReplay = (await db.query<{ n: number }>("select count(*)::int n from actions where workspace_id=$1", [ws])).rows[0]!.n;
    expect(actionsAfterReplay).toBe(actionsBeforeReplay);

    // Replay delete and restore with idempotency_key write no second change
    const del1 = await call(token, "crm_delete", { ref: person.ref, expected_version: 1, idempotency_key: "idem-per-del-1" });
    expect(del1.isError).toBeFalsy();
    const actionsAfterDel = (await db.query<{ n: number }>("select count(*)::int n from actions where workspace_id=$1", [ws])).rows[0]!.n;
    const del2 = await call(token, "crm_delete", { ref: person.ref, expected_version: 1, idempotency_key: "idem-per-del-1" });
    expect(del2.isError).toBeFalsy();
    expect(del2.structuredContent.record.version).toBe(del1.structuredContent.record.version);
    expect((await db.query<{ n: number }>("select count(*)::int n from actions where workspace_id=$1", [ws])).rows[0]!.n).toBe(actionsAfterDel);

    const rest1 = await call(token, "crm_restore", { ref: person.ref, expected_version: del1.structuredContent.record.version, idempotency_key: "idem-per-res-1" });
    expect(rest1.isError).toBeFalsy();
    const actionsAfterRes = (await db.query<{ n: number }>("select count(*)::int n from actions where workspace_id=$1", [ws])).rows[0]!.n;
    const rest2 = await call(token, "crm_restore", { ref: person.ref, expected_version: del1.structuredContent.record.version, idempotency_key: "idem-per-res-1" });
    expect(rest2.isError).toBeFalsy();
    expect(rest2.structuredContent.record.version).toBe(rest1.structuredContent.record.version);
    expect((await db.query<{ n: number }>("select count(*)::int n from actions where workspace_id=$1", [ws])).rows[0]!.n).toBe(actionsAfterRes);
  });

  it("normalises currencies, rejects bad amounts/currencies, and maintains closed_at rules", async () => {
    const ws = await freshWorkspace(db);
    const token = await runtimeToken(ws);

    // Bad decimal precision and unpaired amount/currency refused on both REST and MCP
    const badDec = await call(token, "crm_deal_create", { title: "Bad", amount: "12.345", currency: "usd" });
    expect(badDec.isError).toBe(true);
    expect(badDec.content![0]!.text).toMatch(/VALIDATION/);

    // An amount without a currency is in USD (founder, 2026-11-30); a currency without an amount is refused.
    const noCur = await call(token, "crm_deal_create", { title: "No currency", amount: "100.00" });
    expect(noCur.isError).toBeFalsy();
    expect(noCur.structuredContent.deal as Deal).toMatchObject({ amount: "100.00", currency: "USD" });
    const badPair = await call(token, "crm_deal_create", { title: "No amount", currency: "usd" });
    expect(badPair.isError).toBe(true);

    // MCP currency normalisation + created in won sets closedAt
    const wonCreate = await call(token, "crm_deal_create", { title: "Instant Win", stage: "won", amount: "99.5", currency: "cad" });
    expect(wonCreate.isError).toBeFalsy();
    const d1 = wonCreate.structuredContent.deal as Deal;
    expect(d1).toMatchObject({ amount: "99.50", amountValue: 99.5, currency: "CAD", stage: "won" });
    expect(d1.closedAt).not.toBeNull();

    // Backdate closed_at so we can verify kept vs updated deterministically
    const past = "2026-01-15T12:00:00.000Z";
    await db.query("update crm_deals set closed_at=$3 where workspace_id=$1 and id=$2", [ws, d1.id, past]);

    // Edit keeping won keeps closed_at unchanged
    const kept = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_update", {
      deal_id: d1.id, expected_version: d1.version, notes: "Still won", stage: "won",
    })).deal;
    expect(Date.parse(kept.closedAt!)).toBe(Date.parse(past));

    // Moving won -> lost updates closed_at to now
    const toLost = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_update", {
      deal_id: d1.id, expected_version: kept.version, stage: "lost",
    })).deal;
    expect(toLost.stage).toBe("lost");
    expect(Date.parse(toLost.closedAt!)).toBeGreaterThan(Date.parse(past));

    // Reopening to non-terminal stage clears closed_at
    const reopened = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_update", {
      deal_id: d1.id, expected_version: toLost.version, stage: "negotiation",
    })).deal;
    expect(reopened.stage).toBe("negotiation");
    expect(reopened.closedAt).toBeNull();
  });
});

describe("company_name resolution and concurrency", () => {
  it("finds existing company, creates one emitting crm.company.created, refuses duplicates with candidates, and serialises parallel creates", async () => {
    const ws = await freshWorkspace(db);

    // Auto-creates a new company and emits crm.company.created
    const { person } = await platform.runner.run<{ person: Person }>(human(ws), "crm_person_create", {
      name: "Alex Rivera", company_name: "Northwind",
    });
    expect(person.companyName).toBe("Northwind");
    expect(person.companyId).not.toBeNull();
    const verbs = (await db.query<{ verb: string }>("select verb from actions where workspace_id=$1 order by seq", [ws])).rows.map((r) => r.verb);
    expect(verbs).toEqual(["crm.company.created", "crm.person.created"]);

    // Case-insensitive match reuses the existing company
    const { deal } = await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", {
      title: "Northwind Pilot", company_name: "northwind",
    });
    expect(deal.companyId).toBe(person.companyId);

    // Two companies with the same name -> CONFLICT_STATE with candidates (refs and domains)
    const c1 = (await platform.runner.run<{ company: Company }>(human(ws), "crm_company_create", { name: "Apex", domain: "apex.us" })).company;
    const c2 = (await platform.runner.run<{ company: Company }>(human(ws), "crm_company_create", { name: "apex", domain: "apex.eu" })).company;
    await expect(platform.runner.run(human(ws), "crm_deal_create", { title: "Apex Deal", company_name: "Apex" })).rejects.toMatchObject({
      code: "CONFLICT_STATE",
      details: {
        candidates: expect.arrayContaining([
          expect.objectContaining({ ref: c1.ref, domain: "apex.us" }),
          expect.objectContaining({ ref: c2.ref, domain: "apex.eu" }),
        ]),
      },
    });

    // Two parallel deal creates naming the same new company create exactly ONE company
    const [dA, dB] = await Promise.all([
      platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Parallel A", company_name: "Cobalt Labs" }),
      platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Parallel B", company_name: "cobalt labs" }),
    ]);
    expect(dA.deal.companyId).not.toBeNull();
    expect(dA.deal.companyId).toBe(dB.deal.companyId);
    const cobaltCount = (await db.query<{ n: number }>("select count(*)::int n from crm_companies where workspace_id=$1 and lower(name)='cobalt labs'", [ws])).rows[0]!.n;
    expect(cobaltCount).toBe(1);
  });
});

describe("unique email and domain conflicts (including concurrent 23505 savepoint path)", () => {
  it("rejects duplicate email/domain on create, update and restore with existing_ref, allows reusing trashed, and leaves conflicting restores in trash", async () => {
    const ws = await freshWorkspace(db);
    const p1 = (await platform.runner.run<{ person: Person }>(human(ws), "crm_person_create", { name: "Sam", email: "Sam@Acme.test" })).person;
    const p2 = (await platform.runner.run<{ person: Person }>(human(ws), "crm_person_create", { name: "Taylor", email: "taylor@acme.test" })).person;

    // Create conflict
    await expect(platform.runner.run(human(ws), "crm_person_create", { name: "Sam 2", email: "sam@acme.test" })).rejects.toMatchObject({
      code: "CONFLICT_STATE", details: { existing_ref: p1.ref },
    });
    // Update conflict
    await expect(platform.runner.run(human(ws), "crm_person_update", { person_id: p2.id, expected_version: p2.version, email: "SAM@acme.test" })).rejects.toMatchObject({
      code: "CONFLICT_STATE", details: { existing_ref: p1.ref },
    });

    // Trash p1 -> does not block creating a new live person with that email
    const delP1 = (await platform.runner.run<{ record: Person }>(human(ws), "crm_delete", { ref: p1.ref, expected_version: p1.version })).record;
    const p3 = (await platform.runner.run<{ person: Person }>(human(ws), "crm_person_create", { name: "Sam New", email: "sam@acme.test" })).person;
    expect(p3.id).not.toBe(p1.id);

    // Conflicting restore returns existing_ref and leaves p1 in trash
    await expect(platform.runner.run(human(ws), "crm_restore", { ref: p1.ref, expected_version: delP1.version })).rejects.toMatchObject({
      code: "CONFLICT_STATE", details: { existing_ref: p3.ref },
    });
    const stillTrashed = (await db.query<{ deleted_at: string | null }>("select deleted_at from crm_people where workspace_id=$1 and id=$2", [ws, p1.id])).rows[0]!;
    expect(stillTrashed.deleted_at).not.toBeNull();

    // Same for company domains
    const c1 = (await platform.runner.run<{ company: Company }>(human(ws), "crm_company_create", { name: "One", domain: "One.example" })).company;
    const c2 = (await platform.runner.run<{ company: Company }>(human(ws), "crm_company_create", { name: "Two", domain: "two.example" })).company;
    await expect(platform.runner.run(human(ws), "crm_company_create", { name: "One Dup", domain: "one.example" })).rejects.toMatchObject({
      code: "CONFLICT_STATE", details: { existing_ref: c1.ref },
    });
    await expect(platform.runner.run(human(ws), "crm_company_update", { company_id: c2.id, expected_version: c2.version, domain: "ONE.example" })).rejects.toMatchObject({
      code: "CONFLICT_STATE", details: { existing_ref: c1.ref },
    });
    const delC1 = (await platform.runner.run<{ record: Company }>(human(ws), "crm_delete", { ref: c1.ref, expected_version: c1.version })).record;
    const c3 = (await platform.runner.run<{ company: Company }>(human(ws), "crm_company_create", { name: "One Live", domain: "one.example" })).company;
    await expect(platform.runner.run(human(ws), "crm_restore", { ref: c1.ref, expected_version: delC1.version })).rejects.toMatchObject({
      code: "CONFLICT_STATE", details: { existing_ref: c3.ref },
    });
    expect((await db.query<{ deleted_at: string | null }>("select deleted_at from crm_companies where workspace_id=$1 and id=$2", [ws, c1.id])).rows[0]!.deleted_at).not.toBeNull();
  });

  it("handles a forced concurrent insert hitting the unique index via savepoint rollback and returns existing_ref", async () => {
    const ws = await freshWorkspace(db);

    // Person email race
    const txA = await db.connect();
    try {
      await txA.query("begin");
      await txA.query("insert into crm_people(workspace_id,id,name,email,created_by) values ($1,'per_winner','Winner','race@acme.test','human:usr_test')", [ws]);
      // Runner passes pre-check (txA not yet committed) and blocks on the unique index until txA commits.
      const racing = platform.runner.run(human(ws), "crm_person_create", { name: "Loser", email: "RACE@acme.test" });
      await new Promise((r) => setTimeout(r, 60));
      await txA.query("commit");
      await expect(racing).rejects.toMatchObject({ code: "CONFLICT_STATE", details: { existing_ref: "crm:person:per_winner" } });
    } finally {
      txA.release();
    }

    // Company domain race
    const txB = await db.connect();
    try {
      await txB.query("begin");
      await txB.query("insert into crm_companies(workspace_id,id,name,domain,created_by) values ($1,'cmp_winner','Winner Co','race.example','human:usr_test')", [ws]);
      const racing = platform.runner.run(human(ws), "crm_company_create", { name: "Loser Co", domain: "RACE.example" });
      await new Promise((r) => setTimeout(r, 60));
      await txB.query("commit");
      await expect(racing).rejects.toMatchObject({ code: "CONFLICT_STATE", details: { existing_ref: "crm:company:cmp_winner" } });
    } finally {
      txB.release();
    }
  });
});

describe("derived nextStep, lastActivityAt, stale_days and fixed query count", () => {
  it("computes nextStep by due_at nulls last then created_at, ignores done/cancelled/trashed, tracks lastActivityAt and filters stale_days", async () => {
    const ws = await freshWorkspace(db);
    const { deal } = await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Big Deal" });

    // Tasks: done (earliest due), cancelled (early due), trashed (early due), open no due, open later due, open earlier due
    const tDone = (await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", { title: "Done task", due_at: "2026-11-01T10:00:00Z", links: [{ ref: deal.ref, kind: "about" }] })).task;
    await platform.runner.run(human(ws), "tasks_update", { task_id: tDone.id, expected_version: tDone.version, status: "done" });

    const tCancelled = (await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", { title: "Cancelled", due_at: "2026-11-02T10:00:00Z", links: [{ ref: deal.ref, kind: "about" }] })).task;
    await platform.runner.run(human(ws), "tasks_update", { task_id: tCancelled.id, expected_version: tCancelled.version, status: "cancelled" });

    const tTrashed = (await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", { title: "Trashed", due_at: "2026-11-03T10:00:00Z", links: [{ ref: deal.ref, kind: "about" }] })).task;
    await platform.runner.run(human(ws), "tasks_delete", { task_id: tTrashed.id, expected_version: tTrashed.version });

    const tNoDue1 = (await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", { title: "No due first", links: [{ ref: deal.ref, kind: "about" }] })).task;
    const tLater = (await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", { title: "Later due", due_at: "2026-12-20T10:00:00Z", links: [{ ref: deal.ref, kind: "about" }] })).task;
    const tEarliest = (await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", { title: "Earliest due", due_at: "2026-12-05T10:00:00Z", links: [{ ref: deal.ref, kind: "about" }] })).task;

    // Earliest due wins
    const listed1 = await platform.runner.run<{ items: Deal[] }>(human(ws), "crm_list", { kind: "deal" });
    expect(listed1.items[0]!.nextStep).toMatchObject({ ref: tEarliest.ref, title: "Earliest due", version: 1 });
    // resolveRef matches crm_list
    const resolved = await platform.runner.run<{ record: Deal }>(human(ws), "workspace_get_context", { ref: deal.ref });
    expect(resolved.record.nextStep).toMatchObject({ ref: tEarliest.ref, title: "Earliest due" });

    // Completing earliest & later -> falls back to open task with null due_at (earliest created_at)
    await platform.runner.run(human(ws), "tasks_update", { task_id: tEarliest.id, expected_version: tEarliest.version, status: "done" });
    await platform.runner.run(human(ws), "tasks_update", { task_id: tLater.id, expected_version: tLater.version, status: "done" });
    const listed2 = await platform.runner.run<{ items: Deal[] }>(human(ws), "crm_list", { kind: "deal" });
    expect(listed2.items[0]!.nextStep).toMatchObject({ ref: tNoDue1.ref, title: "No due first", dueAt: null });

    // lastActivityAt follows links and stale_days filters accurately
    const { deal: staleDeal } = await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Stale Deal" });
    const { deal: activeByLink } = await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Active Via Link" });
    await db.query("update crm_deals set updated_at = now() - interval '20 days' where workspace_id=$1 and id = any($2::text[])", [ws, [staleDeal.id, activeByLink.id]]);
    const { note } = await platform.runner.run<{ note: { ref: string } }>(human(ws), "notes_create", { title: "Fresh note", body: "Touch" });
    await platform.runner.run(human(ws), "workspace_link", { from: note.ref, to: activeByLink.ref, kind: "about" });

    const allDeals = (await platform.runner.run<{ items: Deal[] }>(human(ws), "crm_list", { kind: "deal" })).items;
    const linkedRec = allDeals.find((d) => d.id === activeByLink.id)!;
    expect(Date.parse(linkedRec.lastActivityAt)).toBeGreaterThan(Date.parse(linkedRec.updatedAt));

    const staleOnly = (await platform.runner.run<{ items: Deal[] }>(human(ws), "crm_list", { kind: "deal", stale_days: 10 })).items;
    expect(staleOnly.map((d) => d.id)).toEqual([staleDeal.id]);
  });

  it("runs a fixed number of SQL queries for a list of 50 records, not one per row", async () => {
    const ws = await freshWorkspace(db);
    const { company } = await platform.runner.run<{ company: Company }>(human(ws), "crm_company_create", { name: "Scale Co" });
    for (let i = 0; i < 50; i++) {
      const { deal } = await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: `Deal ${i}`, company_id: company.id, amount: "100.00", currency: "USD" });
      if (i % 5 === 0) await platform.runner.run(human(ws), "tasks_create", { title: `Follow up ${i}`, links: [{ ref: deal.ref, kind: "about" }] });
    }

    const origQuery = db.query.bind(db);
    let count = 0;
    (db as unknown as { query: typeof db.query }).query = ((...args: unknown[]) => {
      count += 1;
      return (origQuery as (...a: unknown[]) => unknown)(...args);
    }) as typeof db.query;

    try {
      count = 0;
      const page5 = await platform.runner.run<{ items: Deal[] }>(human(ws), "crm_list", { kind: "deal", limit: 5 });
      expect(page5.items).toHaveLength(5);
      const q5 = count;

      count = 0;
      const page50 = await platform.runner.run<{ items: Deal[] }>(human(ws), "crm_list", { kind: "deal", limit: 50 });
      expect(page50.items).toHaveLength(50);
      const q50 = count;

      expect(q50).toBe(q5);
      // Days in stage and "referred by" are two more set-based reads (spec 2026-12-01 §3.1), still none per row.
      expect(q50).toBeLessThanOrEqual(8);
    } finally {
      (db as unknown as { query: typeof db.query }).query = origQuery;
    }
  });
});

describe("crm_timeline", () => {
  it("deduplicates targets with via, sorts newest first, resolves calendar events with/without url, includes company children, and hides disabled modules", async () => {
    const ws = await freshWorkspace(db);
    const accId = await connectFakeCalendar(ws);
    const token = await runtimeToken(ws);

    const company = (await platform.runner.run<{ company: Company }>(human(ws), "crm_company_create", { name: "Helios" })).company;
    const person = (await platform.runner.run<{ person: Person }>(human(ws), "crm_person_create", { name: "Maya", company_id: company.id })).person;
    const deal = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Helios Deal", company_id: company.id, person_id: person.id })).deal;

    // Note linked to BOTH person and deal -> must appear ONCE on company timeline with both in `via`
    const note = (await platform.runner.run<{ note: { id: string; ref: string } }>(human(ws), "notes_create", { title: "Discovery notes", body: "Met Maya" })).note;
    await platform.runner.run(human(ws), "workspace_link", { from: note.ref, to: person.ref, kind: "about" });
    await platform.runner.run(human(ws), "workspace_link", { from: note.ref, to: deal.ref, kind: "about" });

    // Task linked to deal with external_ref
    const task = (await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", {
      title: "Send deck", due_at: "2026-12-01T15:00:00Z", external_ref: "crm-next-step:test:1",
      links: [{ ref: deal.ref, kind: "about" }],
    })).task;

    // Card linked directly to company
    const pub = await call(token, "inbox_publish", {
      dedupe_key: "report:helios-1", kind: "report", title: "Helios summary",
      links: [{ ref: company.ref, kind: "about" }],
    });
    const cardRef = `inbox:card:${pub.structuredContent.card_id}`;

    // Two calendar events linked to deal: one with htmlLink, one with null url
    const evUrlRef = `calendar:event:google:${accId}:owner@crm.example:ev_with_url`;
    const evNoUrlRef = `calendar:event:google:${accId}:owner@crm.example:ev_no_url`;
    await platform.runner.run(human(ws), "workspace_link", { from: evUrlRef, to: deal.ref, kind: "about" });
    await platform.runner.run(human(ws), "workspace_link", { from: evNoUrlRef, to: deal.ref, kind: "about" });

    const tl = await platform.runner.run<{ ref: string; items: CrmTimelineItem[] }>(human(ws), "crm_timeline", { ref: company.ref });
    expect(tl.items).toHaveLength(5);
    // Newest first
    for (let i = 1; i < tl.items.length; i++) {
      expect(Date.parse(tl.items[i - 1]!.at)).toBeGreaterThanOrEqual(Date.parse(tl.items[i]!.at));
    }

    const noteItem = tl.items.find((i) => i.ref === note.ref)!;
    expect(noteItem.updatedAt).toBeTruthy();
    expect(noteItem.via.map((v) => v.ref).sort()).toEqual([deal.ref, person.ref].sort());

    const taskItem = tl.items.find((i) => i.ref === task.ref)!;
    expect(taskItem).toMatchObject({ status: "open", externalRef: "crm-next-step:test:1" });
    expect(taskItem.dueAt).toBeTruthy();

    const cardItem = tl.items.find((i) => i.ref === cardRef)!;
    expect(cardItem).toMatchObject({ state: "open" });
    expect(cardItem.updatedAt).toBeTruthy();

    const evWithUrl = tl.items.find((i) => i.ref === evUrlRef)!;
    expect(evWithUrl).toMatchObject({ start: "2026-11-28T18:00:00.000Z", url: "https://calendar.google.com/event?eid=ev_with_url" });
    expect("status" in evWithUrl).toBe(false);

    const evWithoutUrl = tl.items.find((i) => i.ref === evNoUrlRef)!;
    expect(evWithoutUrl).toMatchObject({ start: "2026-11-28T17:00:00.000Z" });
    expect("url" in evWithoutUrl).toBe(false);
    expect("status" in evWithoutUrl).toBe(false);

    // Turning off Notes removes notes from the timeline
    await setModule(ws, "notes", false);
    const tlNoNotes = await platform.runner.run<{ items: CrmTimelineItem[] }>(human(ws), "crm_timeline", { ref: company.ref });
    expect(tlNoNotes.items.find((i) => i.ref === note.ref)).toBeUndefined();
    expect(tlNoNotes.items).toHaveLength(4);
  });
});

describe("crm_pipeline", () => {
  it("groups mixed currencies, honours workspace timezone at month boundary, exceeds one crm_list page, and returns closingSoon", async () => {
    const ws = await freshWorkspace(db); // America/Toronto
    const tz = "America/Toronto";
    const today = Temporal.Now.plainDateISO(tz);
    const monthStart = today.with({ day: 1 }).toZonedDateTime({ timeZone: tz }).toInstant();
    const inMonthIso = monthStart.add({ minutes: 30 }).toString(); // 00:30 local on the 1st
    const prevMonthIso = monthStart.subtract({ minutes: 30 }).toString(); // 23:30 local on last day of previous month (already 1st in UTC!)

    const co = (await platform.runner.run<{ company: Company }>(human(ws), "crm_company_create", { name: "Atlas" })).company;

    // 55 open deals (more than crm_list's default 50): 52 leads @ 100.00 USD, 2 proposals @ 500.50 CAD, 1 negotiation @ 1000.00 EUR closing in 10 days
    for (let i = 0; i < 52; i++) {
      await platform.runner.run(human(ws), "crm_deal_create", { title: `Lead ${i}`, stage: "lead", amount: "100.00", currency: "USD" });
    }
    await platform.runner.run(human(ws), "crm_deal_create", { title: "Prop 1", stage: "proposal", amount: "500.50", currency: "CAD" });
    await platform.runner.run(human(ws), "crm_deal_create", { title: "Prop 2", stage: "proposal", amount: "500.50", currency: "CAD" });

    const closeSoonDate = today.add({ days: 10 }).toString();
    const closeFarDate = today.add({ days: 45 }).toString();
    const soonDeal = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", {
      title: "Closing Soon", stage: "negotiation", amount: "1000.00", currency: "EUR", expected_close: closeSoonDate, company_id: co.id,
    })).deal;
    await platform.runner.run(human(ws), "crm_deal_create", {
      title: "Closing Far", stage: "qualified", amount: "2000.00", currency: "USD", expected_close: closeFarDate,
    });
    const nextTask = (await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", {
      title: "Send final order form", links: [{ ref: soonDeal.ref, kind: "about" }],
    })).task;

    // Two won deals bracketing the workspace month boundary
    const wonIn = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Won This Month", stage: "won", amount: "2500.00", currency: "USD" })).deal;
    const wonPrev = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Won Last Month Local", stage: "won", amount: "9000.00", currency: "USD" })).deal;
    await db.query("update crm_deals set closed_at=$3 where workspace_id=$1 and id=$2", [ws, wonIn.id, inMonthIso]);
    await db.query("update crm_deals set closed_at=$3 where workspace_id=$1 and id=$2", [ws, wonPrev.id, prevMonthIso]);

    // Default crm_list returns 50, while crm_pipeline covers all 56 open deals
    const page = await platform.runner.run<{ items: Deal[] }>(human(ws), "crm_list", { kind: "deal" });
    expect(page.items).toHaveLength(50);

    const pipe = await platform.runner.run<CrmPipelineResult>(human(ws), "crm_pipeline", {});
    expect(pipe.timezone).toBe(tz);
    expect(pipe.stages).toMatchObject([
      { stage: "lead", count: 52, totals: [{ currency: "USD", amount: "5200.00", amountValue: 5200 }] },
      { stage: "qualified", count: 1, totals: [{ currency: "USD", amount: "2000.00", amountValue: 2000 }] },
      { stage: "proposal", count: 2, totals: [{ currency: "CAD", amount: "1001.00", amountValue: 1001 }] },
      { stage: "negotiation", count: 1, totals: [{ currency: "EUR", amount: "1000.00", amountValue: 1000 }] },
    ]);
    // One series per currency over the open stages (lead, qualified, proposal, negotiation), and open totals per currency.
    expect(pipe.series).toEqual([
      { currency: "CAD", values: [0, 0, 1001, 0] },
      { currency: "EUR", values: [0, 0, 0, 1000] },
      { currency: "USD", values: [5200, 2000, 0, 0] },
    ]);
    expect(pipe.openTotals).toEqual([
      { currency: "CAD", amount: "1001.00", amountValue: 1001 },
      { currency: "EUR", amount: "1000.00", amountValue: 1000 },
      { currency: "USD", amount: "7200.00", amountValue: 7200 },
    ]);
    expect(pipe.wonThisMonth).toMatchObject({
      count: 1,
      totals: [{ currency: "USD", amount: "2500.00", amountValue: 2500 }],
    });
    expect(pipe.noNextStepCount).toBe(55); // 56 open deals, 1 has a next step
    expect(pipe.closingSoon).toEqual([
      expect.objectContaining({
        id: soonDeal.id,
        companyName: "Atlas",
        amount: "1000.00",
        currency: "EUR",
        expectedClose: closeSoonDate,
        nextStep: expect.objectContaining({ ref: nextTask.ref, title: "Send final order form" }),
      }),
    ]);
  });
});

describe("search, trash, purge, feed hiding and module toggles", () => {
  it("searches all three types, shows trashed parents, purges >30d trash nulling FKs and removing links", async () => {
    const ws = await freshWorkspace(db);
    const token = await runtimeToken(ws);

    const co = (await platform.runner.run<{ company: Company }>(human(ws), "crm_company_create", { name: "Zephyr Corp", domain: "zephyr.io" })).company;
    const per = (await platform.runner.run<{ person: Person }>(human(ws), "crm_person_create", { name: "Zephyr Contact", email: "z@zephyr.io", company_id: co.id })).person;
    const deal = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Zephyr Enterprise", company_id: co.id, person_id: per.id })).deal;
    const note = (await platform.runner.run<{ note: { ref: string } }>(human(ws), "notes_create", { title: "Anchor", body: "x" })).note;
    await platform.runner.run(human(ws), "workspace_link", { from: note.ref, to: co.ref, kind: "about" });
    await platform.runner.run(human(ws), "workspace_link", { from: note.ref, to: per.ref, kind: "about" });

    const hits = (await call(token, "workspace_search", { query: "zephyr" })).structuredContent.results.map((r: { ref: string }) => r.ref).sort();
    expect(hits).toEqual([co.ref, deal.ref, per.ref].sort());

    // Trashing company & person keeps deal linked with "(in trash)" indicator
    await platform.runner.run(human(ws), "crm_delete", { ref: co.ref, expected_version: co.version });
    await platform.runner.run(human(ws), "crm_delete", { ref: per.ref, expected_version: per.version });
    const ctx = (await call(token, "workspace_get_context", { ref: deal.ref })).structuredContent;
    expect(ctx.summary).toContain("Zephyr Corp (in trash)");
    expect(ctx.record).toMatchObject({ companyId: co.id, companyDeleted: true, personId: per.id, personDeleted: true });

    // Young trashed deal stays; old trashed company + person get purged, nulling deal FKs and removing their links
    const youngDeal = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Young Trash" })).deal;
    await platform.runner.run(human(ws), "crm_delete", { ref: youngDeal.ref, expected_version: youngDeal.version });
    await db.query("update crm_companies set deleted_at = now() - interval '31 days' where workspace_id=$1 and id=$2", [ws, co.id]);
    await db.query("update crm_people set deleted_at = now() - interval '31 days' where workspace_id=$1 and id=$2", [ws, per.id]);
    await db.query("update crm_deals set deleted_at = now() - interval '5 days' where workspace_id=$1 and id=$2", [ws, youngDeal.id]);

    expect(await sweepTrash(db, platform.modules.find((m) => m.manifest.id === "crm")!.trash!)).toBeGreaterThanOrEqual(2);

    const dealAfter = (await db.query<{ company_id: string | null; person_id: string | null }>("select company_id, person_id from crm_deals where workspace_id=$1 and id=$2", [ws, deal.id])).rows[0]!;
    expect(dealAfter).toEqual({ company_id: null, person_id: null });
    expect((await db.query("select 1 from crm_deals where workspace_id=$1 and id=$2", [ws, youngDeal.id])).rows).toHaveLength(1);
    expect((await db.query("select 1 from entity_links where workspace_id=$1 and (to_ref=$2 or to_ref=$3)", [ws, co.ref, per.ref])).rows).toHaveLength(0);
  });

  it("hides a trashed person's crm.person.created from the change feed", async () => {
    const ws = await freshWorkspace(db);
    const token = await runtimeToken(ws);
    const live = (await platform.runner.run<{ person: Person }>(human(ws), "crm_person_create", { name: "Live Person" })).person;
    const trashed = (await platform.runner.run<{ person: Person }>(human(ws), "crm_person_create", { name: "Trashed Person" })).person;
    await platform.runner.run(human(ws), "crm_delete", { ref: trashed.ref, expected_version: trashed.version });

    const changes = (await call(token, "workspace_changes", {})).structuredContent.changes as Change[];
    expect(changes.map((c) => c.ref)).toEqual([live.ref]);
  });

  it("disabling CRM hides its tools and refuses calls; disabling Tasks clears nextStep and omits noNextStepCount", async () => {
    const ws = await freshWorkspace(db);
    const token = await runtimeToken(ws);
    const deal = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Toggle Deal" })).deal;
    await platform.runner.run(human(ws), "tasks_create", { title: "Follow up", links: [{ ref: deal.ref, kind: "about" }] });

    // With Tasks off: nextStep is null everywhere and crm_pipeline omits noNextStepCount
    await setModule(ws, "tasks", false);
    const listOff = await platform.runner.run<{ items: Deal[] }>(human(ws), "crm_list", { kind: "deal" });
    expect(listOff.items[0]!.nextStep).toBeNull();
    const ctxOff = (await call(token, "workspace_get_context", { ref: deal.ref })).structuredContent;
    expect(ctxOff.record.nextStep).toBeNull();
    const pipeOff = await platform.runner.run<CrmPipelineResult>(human(ws), "crm_pipeline", {});
    expect("noNextStepCount" in pipeOff).toBe(false);

    // With CRM off: tools hidden and operations refused with MODULE_DISABLED
    await setModule(ws, "crm", false);
    expect(await tools(token)).not.toContain("crm_list");
    const staleCall = await call(token, "crm_list", { kind: "deal" });
    expect(staleCall.isError).toBe(true);
    expect(staleCall.content![0]!.text).toMatch(/MODULE_DISABLED/);
    await expect(platform.runner.run(human(ws), "crm_pipeline", {})).rejects.toMatchObject({ code: "MODULE_DISABLED" });
  });
});

describe("wake through the real Waker and guide replay idempotency", () => {
  it("wakes once for a person's stage change and person create, never for the agent's own writes, and exposes the change in workspace_changes", async () => {
    const ws = await freshWorkspace(db);
    const woken: string[] = [];
    const runtimes = { get: () => ({ health: { state: "up" }, adapter: { wake: async (t: string) => { woken.push(t); } } }) } as unknown as RuntimeRegistry;
    const waker = new Waker(db, runtimes, 30);
    const localInbox = new InboxService(db);
    const localPlatform = createPlatform(db, localInbox, (w, module, change, actor) => {
      void waker.consider(w, module, change.verb, actor);
    });
    const localApp = createApp({ db, auth, inbox: localInbox, hub: new RealtimeHub(), platform: localPlatform, version: "test", publicUrl: "http://127.0.0.1:4400" });

    try {
      await setModule(ws, "crm", true, true);
      const token = await runtimeToken(ws);

      const { deal } = await localPlatform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Wake Deal", stage: "lead" });
      await new Promise((r) => setTimeout(r, 80));
      expect(woken).toHaveLength(0); // crm.deal.created is not in wakeOn

      // Person stage change -> exactly 1 wake
      const moved = (await localPlatform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_update", {
        deal_id: deal.id, expected_version: deal.version, stage: "proposal",
      })).deal;
      await new Promise((r) => setTimeout(r, 80));
      expect(woken).toHaveLength(1);

      // Agent stage change in a separate debounce window -> 0 wakes
      const agentMove = await call(token, "crm_deal_update", {
        deal_id: deal.id, expected_version: moved.version, stage: "negotiation",
      }, localApp);
      expect(agentMove.isError).toBeFalsy();
      await new Promise((r) => setTimeout(r, 80));
      expect(woken).toHaveLength(1);

      // Person creates a person in its own debounce window -> 1 wake
      await localPlatform.runner.run(human(ws), "crm_person_create", { name: "New Lead" });
      await new Promise((r) => setTimeout(r, 80));
      expect(woken).toHaveLength(2);

      // Fresh runtime token reads workspace_changes -> sees person's crm.deal.stage_changed with ref, actor and seq
      const freshToken = await runtimeToken(ws);
      const feed = (await call(freshToken, "workspace_changes", {}, localApp)).structuredContent as { changes: Change[] };
      const stageChange = feed.changes.find((c) => c.verb === "crm.deal.stage_changed" && c.ref === deal.ref);
      expect(stageChange).toMatchObject({ verb: "crm.deal.stage_changed", ref: deal.ref, actor: "human", title: "Wake Deal" });
      expect(typeof stageChange!.seq).toBe("number");
    } finally {
      waker.stop();
    }
  });

  it("replay: guide sequence is safe across partial runs, renames, concurrent runs, dismissed cards, and multiple stage moves", async () => {
    const ws = await freshWorkspace(db);
    const token = await runtimeToken(ws);

    /** Run the CRM guide's handler for one person-authored crm.deal.stage_changed row. */
    async function runGuideForStageChange(change: Change, opts?: { stopAfterTask?: boolean }) {
      const ctx = (await call(token, "workspace_get_context", { ref: change.ref })).structuredContent;
      if (!ctx.found) return;
      const deal = ctx.record as Deal;
      if (deal.stage === "won" || deal.stage === "lost") return;

      const dealId = change.ref.slice("crm:deal:".length);
      const marker = `crm-next-step:${dealId}:${change.seq}`;
      const tl = (await call(token, "crm_timeline", { ref: change.ref })).structuredContent as { items: CrmTimelineItem[] };
      let marked = tl.items.find((i) => i.type === "tasks:task" && i.externalRef === marker);

      // As the shipped guide says: a task only when no linked task has the marker AND the deal has no next step.
      if (!marked && !deal.nextStep) {
        // Task body built ONLY from the change row itself (ref, seq, title), never naming the stage.
        const created = await call(token, "tasks_create", {
          title: `Follow up on ${change.title ?? dealId}`,
          external_ref: marker,
          idempotency_key: marker,
          links: [{ ref: change.ref, kind: "about" }],
        });
        if (!created.isError) {
          marked = {
            ref: created.structuredContent.task.ref, type: "tasks:task",
            title: created.structuredContent.task.title, summary: null,
            at: created.structuredContent.task.updatedAt, via: [], externalRef: marker,
          };
        } else {
          // Concurrent overlapping call hit IDEMPOTENCY_IN_PROGRESS: re-read timeline after winner commits.
          const tl2 = (await call(token, "crm_timeline", { ref: change.ref })).structuredContent as { items: CrmTimelineItem[] };
          marked = tl2.items.find((i) => i.type === "tasks:task" && i.externalRef === marker);
        }
      }

      if (opts?.stopAfterTask || !marked) return;

      // As the shipped guide says: publish only when inbox_get finds no card for this change, whatever its state.
      const existing = await call(token, "inbox_get", { dedupe_key: marker });
      if (!existing.isError && existing.structuredContent) return;

      await call(token, "inbox_publish", {
        dedupe_key: marker,
        kind: "followup",
        title: `Next step: ${deal.title}`,
        summary: `Follow-up created for ${deal.title}.`,
        links: [{ ref: change.ref, kind: "about" }, { ref: marked.ref, kind: "about" }],
      });
    }

    // 1. Move deal -> read change -> run up to task commit (interrupted before card)
    const d1 = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Acme Pilot", stage: "lead" })).deal;
    const d1Moved = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_update", {
      deal_id: d1.id, expected_version: d1.version, stage: "proposal",
    })).deal;
    const feed1 = (await call(token, "workspace_changes", {})).structuredContent as { changes: Change[] };
    const change1 = feed1.changes.find((c) => c.verb === "crm.deal.stage_changed" && c.ref === d1.ref)!;
    const marker1 = `crm-next-step:${d1.id}:${change1.seq}`;

    await runGuideForStageChange(change1, { stopAfterTask: true });

    // Add another linked task with an earlier due_at so it becomes the deal's nextStep
    const urgent = (await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", {
      title: "Urgent earlier step", due_at: "2026-11-29T09:00:00Z", links: [{ ref: d1.ref, kind: "about" }],
    })).task;
    expect((await call(token, "workspace_get_context", { ref: d1.ref })).structuredContent.record.nextStep.ref).toBe(urgent.ref);

    // Re-run after task committed: finds marked task on timeline despite different nextStep, creates no second task, publishes card
    await runGuideForStageChange(change1);
    const markedTasks1 = (await db.query<{ id: string; version: number }>("select id, version from tasks where workspace_id=$1 and external_ref=$2", [ws, marker1])).rows;
    expect(markedTasks1).toHaveLength(1);
    const card1 = (await call(token, "inbox_get", { dedupe_key: marker1 })).structuredContent;
    expect(card1).toMatchObject({ state: "open", version: 1, title: "Next step: Acme Pilot" });

    // 2. Rename deal in between and re-run -> the existing card is left as it is; no new task or card
    const d1Renamed = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_update", {
      deal_id: d1.id, expected_version: d1Moved.version, title: "Acme Global Pilot",
    })).deal;
    await runGuideForStageChange(change1);
    const card1Updated = (await call(token, "inbox_get", { dedupe_key: marker1 })).structuredContent;
    expect(card1Updated.id).toBe(card1.id);
    expect(card1Updated.version).toBe(1);
    expect(card1Updated.title).toBe("Next step: Acme Pilot");
    expect((await db.query<{ n: number }>("select count(*)::int n from tasks where workspace_id=$1 and external_ref=$2", [ws, marker1])).rows[0]!.n).toBe(1);

    // 3. Dismiss card and complete its task, push resolved_at past suppression window -> re-read publishes nothing
    await inboxOps(db, inbox, platform).act(human(ws), card1.id, { action: "dismiss", expected_version: card1Updated.version, reason: "not_useful", idempotency_key: "idem-dismiss-1" });
    await platform.runner.run(human(ws), "tasks_update", { task_id: markedTasks1[0]!.id, expected_version: markedTasks1[0]!.version, status: "done" });
    await db.query("update cards set resolved_at = now() - interval '30 days' where workspace_id=$1 and id=$2", [ws, card1.id]);

    await runGuideForStageChange(change1);
    expect((await db.query<{ n: number }>("select count(*)::int n from cards where workspace_id=$1 and dedupe_key=$2", [ws, marker1])).rows[0]!.n).toBe(1);
    expect((await call(token, "inbox_get", { dedupe_key: marker1 })).structuredContent.state).toBe("resolved");

    // With no next step left, a new stage change on the same deal makes a new task and a new card
    await platform.runner.run(human(ws), "tasks_update", { task_id: urgent.id, expected_version: urgent.version, status: "done" });
    await platform.runner.run(human(ws), "crm_deal_update", {
      deal_id: d1.id, expected_version: d1Renamed.version, stage: "negotiation",
    });
    const feed2 = (await call(token, "workspace_changes", {})).structuredContent as { changes: Change[] };
    const change2 = feed2.changes.find((c) => c.verb === "crm.deal.stage_changed" && c.ref === d1.ref)!;
    const marker2 = `crm-next-step:${d1.id}:${change2.seq}`;
    expect(marker2).not.toBe(marker1);
    await runGuideForStageChange(change2);
    expect((await db.query<{ n: number }>("select count(*)::int n from tasks where workspace_id=$1 and external_ref=$2", [ws, marker2])).rows[0]!.n).toBe(1);
    expect((await call(token, "inbox_get", { dedupe_key: marker2 })).structuredContent.state).toBe("open");

    // 4. Two overlapping re-runs of one change make exactly ONE task
    const dOverlap = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Overlap Deal", stage: "lead" })).deal;
    await platform.runner.run(human(ws), "crm_deal_update", { deal_id: dOverlap.id, expected_version: dOverlap.version, stage: "qualified" });
    const feedOverlap = (await call(token, "workspace_changes", {})).structuredContent as { changes: Change[] };
    const changeOverlap = feedOverlap.changes.find((c) => c.verb === "crm.deal.stage_changed" && c.ref === dOverlap.ref)!;
    const markerOverlap = `crm-next-step:${dOverlap.id}:${changeOverlap.seq}`;
    await Promise.all([runGuideForStageChange(changeOverlap), runGuideForStageChange(changeOverlap)]);
    expect((await db.query<{ n: number }>("select count(*)::int n from tasks where workspace_id=$1 and external_ref=$2", [ws, markerOverlap])).rows[0]!.n).toBe(1);

    // 5. Two stage moves before the feed is read: the first makes the deal's next step, so the second adds nothing
    const dTwo = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Two Moves", stage: "lead" })).deal;
    const dTwoQ = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_update", { deal_id: dTwo.id, expected_version: dTwo.version, stage: "qualified" })).deal;
    await platform.runner.run(human(ws), "crm_deal_update", { deal_id: dTwo.id, expected_version: dTwoQ.version, stage: "proposal" });
    const feedTwo = (await call(token, "workspace_changes", {})).structuredContent as { changes: Change[] };
    const twoChanges = feedTwo.changes.filter((c) => c.verb === "crm.deal.stage_changed" && c.ref === dTwo.ref);
    expect(twoChanges).toHaveLength(2);
    for (const ch of twoChanges) await runGuideForStageChange(ch);
    const twoTasks = (await db.query<{ external_ref: string }>(
      "select external_ref from tasks where workspace_id=$1 and external_ref like $2",
      [ws, `crm-next-step:${dTwo.id}:%`],
    )).rows;
    expect(twoTasks).toHaveLength(1);
  });
});

describe("Codex branch review", () => {
  it("a token that may read CRM but not Tasks gets no next step (C1)", async () => {
    const ws = await freshWorkspace(db);
    const d = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Gated", stage: "lead" })).deal;
    await platform.runner.run(human(ws), "tasks_create", { title: "Private follow-up", links: [{ ref: d.ref, kind: "about" }] });
    const crmOnly = await runtimeToken(ws, ["crm:read"]);
    const list = (await call(crmOnly, "crm_list", { kind: "deal" })).structuredContent as { items: Deal[] };
    expect(list.items[0]!.nextStep).toBeNull();
    const pipe = (await call(crmOnly, "crm_pipeline", {})).structuredContent as CrmPipelineResult;
    expect(pipe.noNextStepCount).toBeUndefined();
    const full = await runtimeToken(ws);
    expect(((await call(full, "crm_list", { kind: "deal" })).structuredContent as { items: Deal[] }).items[0]!.nextStep?.title).toBe("Private follow-up");
    // The shared record read applies the same grant (the gap left open in round 1).
    const ctx = (await call(crmOnly, "workspace_get_context", { ref: d.ref })).structuredContent as { record: Deal };
    expect(ctx.record.nextStep).toBeNull();
    expect(((await call(full, "workspace_get_context", { ref: d.ref })).structuredContent as { record: Deal }).record.nextStep?.title).toBe("Private follow-up");
  });

  it("a write's response, and its replay, carry no next-step task data (round 2, C1)", async () => {
    const ws = await freshWorkspace(db);
    const d = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Replayed", stage: "lead" })).deal;
    await platform.runner.run(human(ws), "tasks_create", { title: "Linked step", links: [{ ref: d.ref, kind: "about" }] });
    const body = { deal_id: d.id, expected_version: d.version, notes: "x", idempotency_key: "replay-key-0001" };
    const first = await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_update", body);
    expect(first.deal.nextStep).toBeNull();
    const replay = await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_update", body);
    expect(replay.deal.version).toBe(first.deal.version);
    expect(replay.deal.nextStep).toBeNull();
  });

  it("a replay of a response cached before writes dropped nextStep returns none either (Codex C2)", async () => {
    const ws = await freshWorkspace(db);
    const d = (await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_create", { title: "Old cache", stage: "lead" })).deal;
    const body = { deal_id: d.id, expected_version: d.version, notes: "y", idempotency_key: "legacy-key-0001" };
    await platform.runner.run(human(ws), "crm_deal_update", body);
    // What the cache held before the change: the write's result with a task-derived next step.
    await db.query("update idempotency_keys set response = jsonb_set(response, '{deal,nextStep}', '{\"ref\":\"tasks:task:t1\",\"title\":\"Private\",\"dueAt\":null,\"version\":1}') where workspace_id=$1 and key=$2", [ws, "legacy-key-0001"]);
    const replay = await platform.runner.run<{ deal: Deal }>(human(ws), "crm_deal_update", body);
    expect(replay.deal.id).toBe(d.id);
    expect(replay.deal.nextStep).toBeNull();
  });

  it("open totals stay exact at the largest amounts (C5)", async () => {
    const ws = await freshWorkspace(db);
    // 37 copies: floating point gives 36999999999999.64 here; the exact sum is .63 (Codex review C5, round 2).
    for (let i = 0; i < 37; i++) await platform.runner.run(human(ws), "crm_deal_create", { title: `Big ${i}`, stage: "lead", amount: "999999999999.99", currency: "USD" });
    await platform.runner.run(human(ws), "crm_deal_create", { title: "Euro", stage: "won", amount: "10.00", currency: "eur" });
    const pipe = await platform.runner.run<CrmPipelineResult>(human(ws), "crm_pipeline", {});
    expect(pipe.openTotals[0]).toMatchObject({ currency: "USD", amount: "36999999999999.63" });
  });
});

describe("CRM depth (spec 2026-12-01 §3.1)", () => {
  const run = <T>(ws: string, name: string, input: unknown) => platform.runner.run<T>(human(ws), name, input);
  const deal = async (ws: string, input: Record<string, unknown>) => (await run<{ deal: Deal }>(ws, "crm_deal_create", input)).deal;
  const move = async (ws: string, d: Deal, input: Record<string, unknown>) => (await run<{ deal: Deal }>(ws, "crm_deal_update", { deal_id: d.id, expected_version: d.version, ...input })).deal;

  it("closing a deal as lost with a reason stores it; reopening clears it", async () => {
    const ws = await freshWorkspace(db);
    const d = await deal(ws, { title: "Acme renewal", stage: "proposal", amount: "12000" });
    const lost = await move(ws, d, { stage: "lost", close_reason: "price", close_note: "Went with a cheaper tool" });
    expect(lost).toMatchObject({ stage: "lost", closeReason: "price", closeNote: "Went with a cheaper tool" });
    expect((await run<{ items: Deal[] }>(ws, "crm_list", { kind: "deal", close_reason: "price" })).items.map((x) => x.id)).toEqual([d.id]);
    const reopened = await move(ws, lost, { stage: "negotiation" });
    expect(reopened).toMatchObject({ stage: "negotiation", closeReason: null, closeNote: null, closedAt: null });
  });

  it("two stage moves give the right days in stage, and the win rate is won over won plus lost", async () => {
    const ws = await freshWorkspace(db);
    const a = await deal(ws, { title: "A", stage: "lead", amount: "1000" });
    const b = await deal(ws, { title: "B", stage: "lead" });
    const c = await deal(ws, { title: "C", stage: "lead" });
    // A was a lead 9 days ago, entered qualified 5 days ago, then proposal 2 days ago.
    const a1 = await move(ws, a, { stage: "qualified" });
    const a2 = await move(ws, a1, { stage: "proposal" });
    await db.query("update crm_deal_stage_history set changed_at = now() - interval '9 days' where workspace_id=$1 and deal_id=$2 and to_stage='lead'", [ws, a.id]);
    await db.query("update crm_deal_stage_history set changed_at = now() - interval '5 days' where workspace_id=$1 and deal_id=$2 and to_stage='qualified'", [ws, a.id]);
    await db.query("update crm_deal_stage_history set changed_at = now() - interval '2 days' where workspace_id=$1 and deal_id=$2 and to_stage='proposal'", [ws, a.id]);
    const read = (await run<{ items: Deal[] }>(ws, "crm_list", { kind: "deal" })).items.find((x) => x.id === a.id)!;
    expect(read.daysInStage).toBe(2);
    expect(read.version).toBe(a2.version);
    await move(ws, b, { stage: "won", close_reason: "fit" });
    await move(ws, c, { stage: "lost" });
    const pipe = await run<CrmPipelineResult>(ws, "crm_pipeline", {});
    expect(pipe.winRate).toEqual({ won: 1, lost: 1, rate: 0.5, percent: 50 });
    expect(pipe.reasons.won).toEqual([{ reason: "fit", count: 1 }]);
    expect(pipe.stages.find((s) => s.stage === "proposal")).toMatchObject({ count: 1, avgDays: 2, weighted: [{ currency: "USD", amount: "700.00" }] });
  });

  it("logging the same meeting twice with the same key leaves one activity, and the person reads as active", async () => {
    const ws = await freshWorkspace(db);
    const person = (await run<{ person: Person }>(ws, "crm_person_create", { name: "Dana Reyes", email: "dana@acme.test" })).person;
    expect(person.engagement).toBe("none");
    const log = { about: person.ref, kind: "meeting", summary: "Walked through the renewal terms.", idempotency_key: `meeting:evt1:${person.id}` };
    await run(ws, "crm_log_activity", log);
    await run(ws, "crm_log_activity", log);
    const n = (await db.query<{ n: number }>("select count(*)::int as n from crm_activities where workspace_id=$1", [ws])).rows[0]!.n;
    expect(n).toBe(1);
    const read = (await run<{ items: Person[] }>(ws, "crm_list", { kind: "person" })).items[0]!;
    expect(read).toMatchObject({ engagement: "active", touches90d: 1 });
    expect((await run<{ items: CrmTimelineItem[] }>(ws, "crm_timeline", { ref: person.ref })).items[0]).toMatchObject({ type: "crm:activity", activityKind: "meeting", title: "Walked through the renewal terms." });
  });

  it("deleting a logged activity returns it, and logging it again puts it back at the same time (spec 2026-12-02 §1.5)", async () => {
    const ws = await freshWorkspace(db);
    const person = (await run<{ person: Person }>(ws, "crm_person_create", { name: "Raj Patel" })).person;
    const at = "2026-11-20T15:00:00.000Z";
    const logged = (await run<{ activity: { id: string } }>(ws, "crm_log_activity", { about: person.ref, kind: "call", summary: "Talked rollout.", occurred_at: at, direction: "out" })).activity;
    const gone = await run<{ removed: boolean; activity?: { about: string; kind: string; direction: string | null; occurredAt: string; summary: string } }>(ws, "crm_activity_delete", { activity_id: logged.id });
    expect(gone).toMatchObject({ removed: true, activity: { about: person.ref, kind: "call", direction: "out", occurredAt: at, summary: "Talked rollout." } });
    const a = gone.activity!;
    await run(ws, "crm_log_activity", { about: a.about, kind: a.kind, summary: a.summary, occurred_at: a.occurredAt, direction: a.direction });
    const items = (await run<{ items: CrmTimelineItem[] }>(ws, "crm_timeline", { ref: person.ref })).items.filter((i) => i.type === "crm:activity");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ activityKind: "call", title: "Talked rollout.", at });
  });

  it("an Undo of a move keeps days in stage, and an undone reopen keeps the close date and reason (Fable review)", async () => {
    const ws = await freshWorkspace(db);
    const d = await deal(ws, { title: "Acme", stage: "proposal" });
    await db.query("update crm_deal_stage_history set changed_at = now() - interval '40 days' where workspace_id=$1 and deal_id=$2", [ws, d.id]);
    const moved = await move(ws, d, { stage: "negotiation" });
    const back = await move(ws, moved, { stage: "proposal" });
    expect(back.daysInStage).toBe(40);
    const won = await move(ws, back, { stage: "won", close_reason: "fit" });
    await db.query("update crm_deals set closed_at = now() - interval '120 days' where workspace_id=$1 and id=$2", [ws, d.id]);
    // Won 120 days ago, after 40 days in proposal.
    await db.query("update crm_deal_stage_history set changed_at = now() - interval '160 days' where workspace_id=$1 and deal_id=$2 and to_stage='proposal'", [ws, d.id]);
    await db.query("update crm_deal_stage_history set changed_at = now() - interval '120 days' where workspace_id=$1 and deal_id=$2 and to_stage='won'", [ws, d.id]);
    const reopened = await move(ws, won, { stage: "lead" });
    const undone = await move(ws, reopened, { stage: "won", close_reason: "fit" });
    expect(Date.now() - Date.parse(undone.closedAt!)).toBeGreaterThan(119 * 86_400_000);
    expect(undone.closeReason).toBe("fit");
  });

  it("a logged call counts as a touch everywhere; a won deal's project counts while it isn't in the trash; weighted value rounds once (Codex QA 2026-12-02)", async () => {
    const ws = await freshWorkspace(db);
    const quiet = await deal(ws, { title: "Quiet", stage: "qualified", amount: "1024.10", currency: "USD" });
    await db.query("update crm_deals set updated_at = now() - interval '30 days' where workspace_id=$1", [ws]);
    const stale = async () => (await run<{ items: Deal[] }>(ws, "crm_list", { kind: "deal", stale_days: 14 })).items.map((d) => d.title);
    expect(await stale()).toEqual(["Quiet"]);
    await run(ws, "crm_log_activity", { about: quiet.ref, kind: "call", summary: "Talked" });
    expect(await stale()).toEqual([]);
    expect((await run<{ stale: unknown[] }>(ws, "crm_attention", {})).stale).toEqual([]);
    const pipe = await run<{ weightedTotals: { amount: string }[] }>(ws, "crm_pipeline", {});
    expect(pipe.weightedTotals.map((t) => t.amount)).toEqual(["358.44"]);
    const won = await deal(ws, { title: "Won one", stage: "won" });
    const p = (await run<{ project: { id: string; ref: string; version: number } }>(ws, "projects_create", { name: "Delivery" })).project;
    await run(ws, "workspace_link", { from: p.ref, to: won.ref, kind: "about" });
    const missing = async () => (await run<{ wonNoProject: { title: string }[] }>(ws, "crm_attention", {})).wonNoProject.map((x) => x.title);
    expect(await missing()).toEqual([]);
    await run(ws, "projects_delete", { project_id: p.id, expected_version: p.version });
    expect(await missing()).toEqual(["Won one"]);
  });

  it("crm_attention lists a deal whose next step is overdue and leaves out a trashed one", async () => {
    const ws = await freshWorkspace(db);
    const live = await deal(ws, { title: "Live deal", stage: "proposal" });
    const gone = await deal(ws, { title: "Trashed deal", stage: "proposal" });
    for (const d of [live, gone]) await run(ws, "tasks_create", { title: `Call about ${d.title}`, due_at: new Date(Date.now() - 2 * 86_400_000).toISOString(), links: [{ ref: d.ref, kind: "about" }] });
    await run(ws, "crm_delete", { ref: gone.ref, expected_version: gone.version });
    const att = await run<{ nextStepOverdue: { ref: string; reason: string }[]; noNextStep: unknown[] }>(ws, "crm_attention", {});
    expect(att.nextStepOverdue.map((r) => r.ref)).toEqual([live.ref]);
    expect(att.nextStepOverdue[0]!.reason).toContain("overdue");
    expect(att.noNextStep).toEqual([]);
  });
});
