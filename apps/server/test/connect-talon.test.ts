import { describe, it, expect, inject } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testDb, freshWorkspace } from "./helpers.js";
import { connectTalon } from "../src/cli/connect-talon.js";

/** `connect-talon` in compose: Talon's config gets the dayline plugin run by bun from Talon's volume, and a backup. */
describe("connect-talon", () => {
  it("registers the shim with a fresh token, keeps other plugins, and backs the config up", async () => {
    const db = await testDb(); const ws = await freshWorkspace(db);
    const home = mkdtempSync(join(tmpdir(), "talon-home-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ plugins: [{ name: "other", command: "x" }, { name: "dayline", command: "old" }], openaiBackgroundTools: "lean" }));
    const env = { DATABASE_URL: inject("dbUrl") as string, DAYLINE_TALON_DATA: "/talon-data", DAYLINE_MODEL_BASE_URL: "https://models.example.test/v1" } as NodeJS.ProcessEnv;
    await connectTalon(home, "http://127.0.0.1:4400/mcp", env, ws);
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    expect(cfg.plugins.map((p: { name: string }) => p.name)).toEqual(["other", "dayline"]);
    const p = cfg.plugins[1];
    expect(p).toMatchObject({ command: "bun", args: ["/data/dayline-mcp.mjs"], env: { DAYLINE_MCP_URL: "http://127.0.0.1:4400/mcp" } });
    expect(p.env.DAYLINE_MCP_TOKEN).toMatch(/\S{20,}/);
    expect(cfg.openaiBackgroundTools).toEqual(["dayline-tools"]);
    expect(cfg.openaiBaseUrl).toBe("https://models.example.test/v1");
    // A token for a placeholder Talon connection, primary since the workspace had none.
    expect((await db.query("select c.is_primary from mcp_tokens t join runtime_connections c on c.workspace_id=t.workspace_id and c.id=t.connection_id where t.workspace_id=$1 and t.revoked_at is null", [ws])).rows).toEqual([{ is_primary: true }]);
    expect(readdirSync(home).filter((f) => f.startsWith("config.json.bak-"))).toHaveLength(1);
  });

  it("uses the Talon connection the server already made, as in compose", async () => {
    const db = await testDb(); const ws = await freshWorkspace(db);
    await db.query("insert into secrets(workspace_id,id,kind,ciphertext,nonce,key_version) values ($1,'sec_t',$2,$3,$3,1)", [ws, "talon", Buffer.alloc(1)]);
    await db.query("insert into runtime_connections(workspace_id,id,type,label,config,secret_ref,status) values ($1,'rtc_server','talon','Talon','{}','sec_t','connected')", [ws]);
    const home = mkdtempSync(join(tmpdir(), "talon-home-"));
    writeFileSync(join(home, "config.json"), "{}");
    await connectTalon(home, "http://127.0.0.1:4400/mcp", { DATABASE_URL: inject("dbUrl") as string } as NodeJS.ProcessEnv, ws);
    expect((await db.query("select connection_id from mcp_tokens where workspace_id=$1 and revoked_at is null", [ws])).rows).toEqual([{ connection_id: "rtc_server" }]);
    expect((await db.query("select count(*)::int as n from runtime_connections where workspace_id=$1", [ws])).rows[0].n).toBe(1);
  });
});
