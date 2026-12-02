import { describe, it, expect, beforeAll, inject } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testDb, freshWorkspace, TEST_SETUP_CODE } from "./helpers.js";
import { createApp } from "../src/http/app.js";
import { createAuth, migrateAuth, SETUP_CODE_HEADER } from "../src/core/auth.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { RealtimeHub } from "../src/core/realtime.js";
import { createMcpToken } from "../src/core/mcp-tokens.js";
import { SecretBox } from "../src/core/secrets.js";
import { loadConfig } from "../src/config.js";
import { createPlatform } from "../src/modules/index.js";
import type { Platform } from "../src/core/platform.js";
import { CalendarService } from "../src/modules/calendar/service.js";
import { createPool, type Db } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";

/**
 * Contract snapshots (entropy spec B0.2): today's outside surface, pinned before the refactors.
 * The committed files under __snapshots__/contracts/ are the reference; a refactor must leave them byte-identical.
 * Generated ids, cursors and times are replaced by stable labels so the files are the same on every run.
 */
let db: Db; let inbox: InboxService; let platform: Platform; let auth: ReturnType<typeof createAuth>["auth"];
let plain: ReturnType<typeof createApp>; let web: ReturnType<typeof createApp>;
const cfg = loadConfig({ DATABASE_URL: "postgres://unused", DAYLINE_MASTER_KEY: randomBytes(32).toString("base64"), BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), DAYLINE_PUBLIC_URL: "http://127.0.0.1:4400" } as NodeJS.ProcessEnv);
const publicUrl = "http://127.0.0.1:4400";

beforeAll(async () => {
  db = await testDb();
  const a = createAuth(db, cfg, { code: TEST_SETUP_CODE }); auth = a.auth; await migrateAuth(a.options);
  inbox = new InboxService(db);
  platform = createPlatform(db, inbox);
  const calendar = new CalendarService(db, new SecretBox(randomBytes(32).toString("base64")), inbox, publicUrl);
  // The widget configuration needs only the built app's index.html at start; a minimal fixture stands in for apps/web/dist.
  const dist = mkdtempSync(join(tmpdir(), "dayline-contract-web-"));
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>app</title>");
  plain = createApp({ db, auth, inbox, hub: new RealtimeHub(), platform, version: "test", publicUrl, calendar });
  web = createApp({ db, auth, inbox, hub: new RealtimeHub(), platform, version: "test", publicUrl, calendar, webDist: dist });
});

const snap = (name: string, value: unknown) => expect(JSON.stringify(value, null, 2) + "\n").toMatchFileSnapshot(`./__snapshots__/contracts/${name}.json`);

/** Replaces generated ids (`<prefix>_<ulid>`) with `<prefix>#n` in order of first appearance, and ISO times with `<time>`. */
function normaliser() {
  const ids = new Map<string, string>(); const counts = new Map<string, number>();
  return (v: unknown) => JSON.parse(JSON.stringify(v)
    .replace(/\b([a-z]{2,4})_[0-9a-z]{26}\b/g, (m, p: string) => {
      if (!ids.has(m)) { const n = (counts.get(p) ?? 0) + 1; counts.set(p, n); ids.set(m, `${p}#${n}`); }
      return ids.get(m)!;
    })
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<time>"));
}

async function runtimeToken(ws: string) {
  await db.query("insert into secrets(workspace_id,id,kind,ciphertext,nonce,key_version) values ($1,'sec_t','runtime',$2,$2,1)", [ws, Buffer.from([0])]);
  await db.query("insert into runtime_connections(workspace_id,id,type,label,config,secret_ref) values ($1,'rtc_t','talon','Talon','{}','sec_t')", [ws]);
  return (await createMcpToken(db, { workspaceId: ws, actorType: "runtime", actorLabel: "talon", connectionId: "rtc_t", scopes: ["rw"] })).token;
}
async function rpc(app: ReturnType<typeof createApp>, token: string, method: string, params: unknown, id = 1) {
  const res = await app.request("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  expect(res.status).toBe(200);
  return (await res.json()) as { result: any };
}
const human = (ws: string) => ({ workspaceId: ws, actor: "human:usr_test", role: "owner" as const });

describe("B0.2a MCP surface", () => {
  for (const [label, app] of [["without-widget", () => plain], ["with-widget", () => web]] as const) {
    it(`initialize and tools/list, every module on, ${label}`, async () => {
      const ws = await freshWorkspace(db); const token = await runtimeToken(ws);
      await snap(`mcp-initialize.${label}`, (await rpc(app(), token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } })).result);
      await snap(`mcp-tools-list.${label}`, (await rpc(app(), token, "tools/list", {}, 2)).result);
    });
  }
});

describe("B0.2b REST routes", () => {
  it("method and path of every registered handler and middleware, in registration order", async () => {
    await snap("routes.without-webdist", plain.routes.map((r) => `${r.method} ${r.path}`));
    await snap("routes.with-webdist", web.routes.map((r) => `${r.method} ${r.path}`));
  });
});

describe("B0.2c operation catalogue", () => {
  it("name, module, effect, actors and tool, in module order", async () => {
    await snap("operations", platform.modules.flatMap((m) => m.operations.map((o) => ({ name: o.name, module: o.module, effect: o.effect, actors: o.actors, tool: !!o.tool }))));
  });
});

describe("B0.2d database schema", () => {
  it("a clean database after migrate and migrateAuth", async () => {
    const admin = await testDb();
    await admin.query("create database dayline_contract_schema");
    const u = new URL(inject("dbUrl")); u.pathname = "/dayline_contract_schema";
    const clean = createPool(u.toString());
    try {
      await migrate(clean);
      await migrateAuth(createAuth(clean, cfg).options);
      const sys = "n.nspname not in ('pg_catalog','information_schema') and n.nspname not like 'pg_toast%' and n.nspname not like 'pg_temp%'";
      const q = async (sql: string) => (await clean.query(sql)).rows;
      const tables = await q(`select n.nspname || '.' || c.relname as name, c.relkind as kind from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where ${sys} and c.relkind in ('r','p','v','m','f') order by 1`);
      const columns = await q(`select n.nspname || '.' || c.relname as tbl, a.attname as name, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull as not_null,
          pg_get_expr(d.adbin, d.adrelid) as expr, a.attidentity as identity, a.attgenerated as generated
        from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
        left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
        where ${sys} and c.relkind in ('r','p','v','m','f') and a.attnum > 0 and not a.attisdropped order by n.nspname, c.relname, a.attnum`);
      const enums = await q(`select n.nspname || '.' || t.typname as name, array_agg(e.enumlabel order by e.enumsortorder) as labels
        from pg_type t join pg_enum e on e.enumtypid = t.oid join pg_namespace n on n.oid = t.typnamespace where ${sys} group by 1 order by 1`);
      const constraints = await q(`select n.nspname || '.' || c.relname as tbl, con.conname as name, con.contype as type, pg_get_constraintdef(con.oid, true) as def,
          con.confdeltype as on_delete, con.confupdtype as on_update
        from pg_constraint con join pg_class c on c.oid = con.conrelid join pg_namespace n on n.oid = c.relnamespace where ${sys} order by 1, 2`);
      const indexes = await q(`select schemaname || '.' || tablename as tbl, indexname as name, indexdef as def from pg_indexes
        where schemaname not in ('pg_catalog','information_schema') order by 1, 2`);
      const fkAction: Record<string, string> = { a: "no action", r: "restrict", c: "cascade", n: "set null", d: "set default" };
      const byTable = <T extends { tbl: string }>(rows: T[], f: (r: T) => unknown) => {
        const out: Record<string, unknown[]> = {};
        for (const r of rows) (out[r.tbl] ??= []).push(f(r));
        return out;
      };
      await snap("schema", {
        tables: tables.map((t) => `${t.name} (${t.kind})`),
        enums: Object.fromEntries(enums.map((e) => [e.name, e.labels])),
        columns: byTable(columns, (c) => ({
          name: c.name, type: c.type, not_null: c.not_null,
          ...(c.generated ? { generated: c.generated === "s" ? "stored" : c.generated, expression: c.expr } : { default: c.expr }),
          ...(c.identity ? { identity: c.identity === "a" ? "always" : "by default" } : {}),
        })),
        constraints: byTable(constraints, (c) => ({ name: c.name, type: c.type, def: c.def, ...(c.type === "f" ? { on_delete: fkAction[c.on_delete], on_update: fkAction[c.on_update] } : {}) })),
        indexes: byTable(indexes, (i) => ({ name: i.name, def: i.def })),
      });
    } finally {
      await clean.end();
      await admin.query("drop database dayline_contract_schema");
    }
  });
});

describe("B0.2e change feed characterisation", () => {
  /** Cursors and feed seqs name a row of this workspace's action log by its position, so they read the same on every run. */
  async function feedLabels(ws: string) {
    const rows = (await db.query<{ xid: string; seq: string; verb: string; subject: string; actor: string }>(
      "select a.xid::text, a.seq::text, a.verb, a.subject, a.actor from actions a where a.workspace_id=$1 order by a.xid, a.seq", [ws])).rows;
    const cursor = (c: string) => (c === "0:0" ? "start" : `after row ${rows.findIndex((r) => `${r.xid}:${r.seq}` === c) + 1}`);
    const seq = (s: number) => `row ${rows.findIndex((r) => Number(r.seq) === s) + 1}`;
    const page = (p: { changes: { seq: number }[]; cursor: string }) => ({ ...p, cursor: cursor(p.cursor), changes: p.changes.map((ch) => ({ ...ch, seq: seq(ch.seq) })) });
    return { rows: rows.map((r, i) => ({ row: i + 1, verb: r.verb, subject: r.subject, actor: r.actor })), page };
  }

  it("a page whose raw rows are all hidden (deleted, the reader's own, a module turned off)", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws); const norm = normaliser();
    const changes = async (args: unknown) => (await rpc(plain, token, "tools/call", { name: "workspace_changes", arguments: args })).result.structuredContent;
    // Hidden because the record is in the trash.
    const { note } = await platform.runner.run<{ note: { id: string; version: number } }>(human(ws), "notes_create", { title: "Trashed note" });
    await platform.runner.run(human(ws), "notes_delete", { note_id: note.id, expected_version: note.version });
    // Hidden because the reader wrote it.
    expect((await rpc(plain, token, "tools/call", { name: "tasks_create", arguments: { title: "The agent's own task" } })).result.isError).toBeFalsy();
    // Hidden because its module is turned off after the write.
    await platform.runner.run(human(ws), "crm_person_create", { name: "Dana Off" });
    await db.query("insert into workspace_modules(workspace_id,module_id,enabled) values ($1,'crm',false)", [ws]);
    // The one visible row, after them.
    await platform.runner.run(human(ws), "notes_create", { title: "Visible note" });
    const f = await feedLabels(ws);
    const hidden = f.rows.length - 1;
    expect(f.rows.at(-1)!.verb).toBe("notes.note.created");
    const reread = await changes({ since: "0:0", limit: hidden });
    const first = await changes({ limit: hidden });
    const second = await changes({});
    await snap("feed-hidden-page", norm({ raw_rows: f.rows, limit: hidden, since_start_with_limit: f.page(reread), stored_cursor_first_page: f.page(first), stored_cursor_second_page: f.page(second) }));
  });

  it("the feed after a trashed record is physically purged", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws); const norm = normaliser();
    const changes = async (args: unknown) => (await rpc(plain, token, "tools/call", { name: "workspace_changes", arguments: args })).result.structuredContent;
    const { note } = await platform.runner.run<{ note: { id: string; version: number; ref: string } }>(human(ws), "notes_create", { title: "Purged note" });
    await platform.runner.run(human(ws), "notes_delete", { note_id: note.id, expected_version: note.version });
    const f = await feedLabels(ws);
    const beforeStored = await changes({});
    const beforeReread = await changes({ since: "0:0" });
    // What the trash sweep does to one record (sweepTrash): the row and its links, scoped to this workspace.
    await db.query("delete from notes where workspace_id=$1 and id=$2", [ws, note.id]);
    await db.query("delete from entity_links where workspace_id=$1 and (from_ref=$2 or to_ref=$2)", [ws, note.ref]);
    const afterStored = await changes({});
    const afterReread = await changes({ since: "0:0" });
    await snap("feed-after-purge", norm({ raw_rows: f.rows, before_purge: { stored_cursor: f.page(beforeStored), since_start: f.page(beforeReread) }, after_purge: { stored_cursor: f.page(afterStored), since_start: f.page(afterReread) } }));
  });
});

describe("B0.2f HTTP characterisation: owner-or-admin checks seen by a member", () => {
  async function member() {
    await db.query("delete from users");
    const signUp = await plain.request("/api/auth/sign-up/email", { method: "POST", headers: { "content-type": "application/json", origin: publicUrl, [SETUP_CODE_HEADER]: TEST_SETUP_CODE }, body: JSON.stringify({ email: `member-${Date.now()}@example.test`, password: "correct-horse-battery", name: "Member" }) });
    expect(signUp.status).toBe(200);
    const cookie = signUp.headers.get("set-cookie")!.split(";")[0]!;
    const ws = await freshWorkspace(db);
    const uid = (await db.query<{ id: string }>("select id from users order by created_at desc limit 1")).rows[0]!.id;
    await db.query("insert into memberships(workspace_id,user_id,role) values ($1,$2,'member')", [ws, uid]);
    const me = await plain.request("/api/me", { headers: { cookie } });
    const csrfCookie = me.headers.get("set-cookie")!.split(";")[0]!;
    return { ws, uid, cookie, headers: { cookie: `${cookie}; ${csrfCookie}`, "x-csrf": csrfCookie.split("=")[1]!, "content-type": "application/json" } };
  }

  it("the Google OAuth callback redirects a member to Settings, after taking the single-use state", async () => {
    const m = await member();
    for (const [label, app] of [["without-webdist", plain], ["with-webdist", web]] as const) {
      const state = `contract-state-${label}`;
      await db.query("insert into oauth_states(state,workspace_id,user_id,provider,pkce_verifier,expires_at) values ($1,$2,$3,'google','verifier', now() + interval '10 minutes')", [state, m.ws, m.uid]);
      const res = await app.request(`/api/oauth/google/callback?state=${state}&code=contract-code`, { headers: { cookie: m.cookie } });
      const left = (await db.query("select count(*)::int as n from oauth_states where state=$1", [state])).rows[0].n;
      await snap(`oauth-callback-member.${label}`, { status: res.status, location: res.headers.get("location"), state_rows_left: left });
    }
  });

  it("each owner-or-admin route answers a member with its own error", async () => {
    const m = await member();
    const routes: [string, string, unknown?][] = [
      ["PUT", "/modules/tasks", { enabled: false }],
      ["POST", "/mcp-apps", { label: "Demo", url: "http://127.0.0.1:1/mcp" }],
      ["DELETE", "/mcp-apps/mas_x"],
      ["POST", "/runtime/connect", { mode: "local" }],
      ["PUT", "/integrations/google/client", { client_id: "x", client_secret: "y" }],
      ["POST", "/integrations/google/start"],
      ["PUT", "/integrations/acc_x/calendars", { calendars: [] }],
      ["DELETE", "/integrations/acc_x"],
      ["GET", "/mcp-tokens"],
      ["DELETE", "/mcp-tokens/mct_x"],
      ["POST", "/mcp-tokens", { label: "x" }],
    ];
    for (const [label, app] of [["without-webdist", plain], ["with-webdist", web]] as const) {
      const out: Record<string, unknown> = {};
      for (const [method, path, body] of routes) {
        const res = await app.request(`/api/w/${m.ws}${path}`, { method, headers: m.headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
        out[`${method} /api/w/:ws${path}`] = { status: res.status, body: await res.json() };
      }
      await snap(`member-errors.${label}`, out);
    }
  });
});
