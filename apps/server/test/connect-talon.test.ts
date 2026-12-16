import { describe, it, expect, inject } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testDb, freshWorkspace } from "./helpers.js";
import { autoConnectTalon, connectTalon } from "../src/cli/connect-talon.js";

/** `connect-talon` in compose: Talon's config gets the dayline plugin run by bun from Talon's volume, and a backup. */
describe("connect-talon", () => {
  it("registers the shim with a fresh token, keeps other plugins, and backs the config up", async () => {
    const db = await testDb(); const ws = await freshWorkspace(db);
    const home = mkdtempSync(join(tmpdir(), "talon-home-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ plugins: [{ name: "other", command: "x" }, { name: "dayline", command: "old" }], openaiBackgroundTools: "lean" }));
    const env = { DATABASE_URL: inject("dbUrl") as string, DAYLINE_TALON_DATA: "/talon-data", DAYLINE_MODEL_BASE_URL: "https://models.example.test/v1", DAYLINE_TIMEZONE: "Europe/Berlin" } as NodeJS.ProcessEnv;
    await connectTalon(home, "http://127.0.0.1:4400/mcp", env, ws);
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    expect(cfg.plugins.map((p: { name: string }) => p.name)).toEqual(["other", "dayline"]);
    const p = cfg.plugins[1];
    expect(p).toMatchObject({ command: "bun", args: ["/data/dayline/dayline-mcp.mjs"], env: { DAYLINE_MCP_URL: "http://127.0.0.1:4400/mcp" } });
    expect(p.env.DAYLINE_MCP_TOKEN).toMatch(/\S{20,}/);
    expect(cfg.openaiBackgroundTools).toEqual(["dayline-tools"]);
    // Compose hands Talon the endpoint as TALON_AGENTS_URL on every start; a copy in config.json would outlive a change.
    expect(cfg.openaiBaseUrl).toBeUndefined();
    expect(cfg.heartbeat).toBe(false);
    expect(cfg.timezone).toBe("America/Toronto"); // the workspace's, not the .env default
    // Talon's empty first-run identity becomes Dayline's.
    expect(readFileSync(join(home, "workspace", "identity.md"), "utf8")).toContain("You are the agent behind **Dayline**");
    // A token for a placeholder Talon connection, primary since the workspace had none.
    expect((await db.query("select c.is_primary from mcp_tokens t join runtime_connections c on c.workspace_id=t.workspace_id and c.id=t.connection_id where t.workspace_id=$1 and t.revoked_at is null", [ws])).rows).toEqual([{ is_primary: true }]);
    expect(readdirSync(home).filter((f) => f.startsWith("config.json.bak-"))).toHaveLength(1);
  });

  it("keeps a background tool choice the person made, adding Dayline's tools once", async () => {
    const env = { DATABASE_URL: inject("dbUrl") as string } as NodeJS.ProcessEnv;
    const db = await testDb(); const ws = await freshWorkspace(db);
    for (const [before, after] of [[["list_goals", "update_goal"], ["list_goals", "update_goal", "dayline-tools"]], [["dayline-tools", "x"], ["dayline-tools", "x"]], ["full", "full"]] as const) {
      const home = mkdtempSync(join(tmpdir(), "talon-home-"));
      writeFileSync(join(home, "config.json"), JSON.stringify({ openaiBackgroundTools: before }));
      await connectTalon(home, "http://127.0.0.1:4400/mcp", env, ws);
      await connectTalon(home, "http://127.0.0.1:4400/mcp", env, ws);
      expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).openaiBackgroundTools).toEqual(after);
    }
  });

  it("uses the Talon connection the server already made, as in compose", async () => {
    const db = await testDb(); const ws = await freshWorkspace(db);
    await db.query("insert into secrets(workspace_id,id,kind,ciphertext,nonce,key_version) values ($1,'sec_t',$2,$3,$3,1)", [ws, "talon", Buffer.alloc(1)]);
    await db.query("insert into runtime_connections(workspace_id,id,type,label,config,secret_ref,status) values ($1,'rtc_server','talon','Talon','{}','sec_t','connected')", [ws]);
    const home = mkdtempSync(join(tmpdir(), "talon-home-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ heartbeat: true }));
    mkdirSync(join(home, "workspace"));
    writeFileSync(join(home, "workspace", "identity.md"), "# Identity\n\nI am Juniper.\n");
    await connectTalon(home, "http://127.0.0.1:4400/mcp", { DATABASE_URL: inject("dbUrl") as string } as NodeJS.ProcessEnv, ws);
    expect((await db.query("select connection_id from mcp_tokens where workspace_id=$1 and revoked_at is null", [ws])).rows).toEqual([{ connection_id: "rtc_server" }]);
    expect((await db.query("select count(*)::int as n from runtime_connections where workspace_id=$1", [ws])).rows[0].n).toBe(1);
    // What the person chose stays: their heartbeat setting and the identity they wrote.
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).heartbeat).toBe(true);
    expect(readFileSync(join(home, "workspace", "identity.md"), "utf8")).toContain("Juniper");
  });

  it("connects a fresh Talon on start and asks it to restart, once", async () => {
    const db = await testDb(); const ws = await freshWorkspace(db);
    const calls: { url?: string; auth?: string }[] = [];
    const gw = createServer((req, res) => { calls.push({ url: req.url, auth: req.headers.authorization }); res.end("{\"ok\":true}"); });
    await new Promise<void>((r) => gw.listen(0, "127.0.0.1", r));
    try {
      const home = mkdtempSync(join(tmpdir(), "talon-home-"));
      mkdirSync(join(home, "keys"));
      writeFileSync(join(home, "keys", "gateway-token"), "gw-token\n");
      writeFileSync(join(home, "talon.pid"), JSON.stringify({ pid: 1, port: (gw.address() as AddressInfo).port }));
      writeFileSync(join(home, "config.json"), JSON.stringify({ model: "m" }));
      const env = { DATABASE_URL: inject("dbUrl") as string, DAYLINE_TALON_DATA: "/talon-data" } as NodeJS.ProcessEnv;
      expect(await autoConnectTalon(home, "http://127.0.0.1:4400/mcp", ws, env)).toBe("restarted");
      expect(calls).toEqual([{ url: "/shutdown", auth: "Bearer gw-token" }]);
      expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).plugins.map((p: { name: string }) => p.name)).toEqual(["dayline"]);
      // Until Talon has restarted, a retry asks again (without reconnecting); once it has, Talon is left alone.
      const tokens = JSON.parse(readFileSync(join(home, "config.json"), "utf8")).plugins[0].env.DAYLINE_MCP_TOKEN;
      expect(await autoConnectTalon(home, "http://127.0.0.1:4400/mcp", ws, env)).toBe("restarted");
      expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).plugins[0].env.DAYLINE_MCP_TOKEN).toBe(tokens);
      const later = new Date(Date.now() + 5_000);
      utimesSync(join(home, "talon.pid"), later, later);
      expect(await autoConnectTalon(home, "http://127.0.0.1:4400/mcp", ws, env)).toBe("connected");
      expect(calls).toHaveLength(2);
      // An endpoint an older Dayline copied into config.json is removed (compose passes it as TALON_AGENTS_URL).
      const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
      writeFileSync(join(home, "config.json"), JSON.stringify({ ...cfg, openaiBaseUrl: "https://old.example.test/v1" }));
      expect(await autoConnectTalon(home, "http://127.0.0.1:4400/mcp", ws, env)).toBe("restarted");
      expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).openaiBaseUrl).toBeUndefined();
      // A shim an older Dayline put beside Talon's data moves to its own folder: Talon's backups take the whole folder.
      const moved = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
      writeFileSync(join(home, "config.json"), JSON.stringify({ ...moved, plugins: [{ ...moved.plugins[0], args: ["/data/dayline-mcp.mjs"] }] }));
      const last = new Date(Date.now() + 60_000);
      utimesSync(join(home, "talon.pid"), last, last);
      expect(await autoConnectTalon(home, "http://127.0.0.1:4400/mcp", ws, env)).toBe("restarted");
      expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).plugins[0].args).toEqual(["/data/dayline/dayline-mcp.mjs"]);
      // The owner's browser said Toronto after the first connect: Talon's jobs follow (Codex QA 2026-12-02). One the person set stays.
      const at = (n: number) => { const d = new Date(Date.now() + n); utimesSync(join(home, "talon.pid"), d, d); };
      at(120_000);
      await db.query("update workspaces set timezone='America/Toronto' where id=$1", [ws]);
      const zone = () => JSON.parse(readFileSync(join(home, "config.json"), "utf8")).timezone;
      writeFileSync(join(home, "config.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(home, "config.json"), "utf8")), timezone: "UTC" }));
      expect(await autoConnectTalon(home, "http://127.0.0.1:4400/mcp", ws, env, "America/Toronto")).toBe("restarted");
      expect(zone()).toBe("America/Toronto");
      writeFileSync(join(home, "config.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(home, "config.json"), "utf8")), timezone: "Europe/Berlin" }));
      at(240_000);
      expect(await autoConnectTalon(home, "http://127.0.0.1:4400/mcp", ws, env, "America/Toronto")).toBe("connected");
      expect(await autoConnectTalon(join(home, "missing"), "http://127.0.0.1:4400/mcp", ws, env)).toBe("no-talon");
    } finally { gw.close(); }
  });
});
