/**
 * Connect Talon to Dayline: register Dayline's MCP shim in Talon's config.json with a fresh runtime
 * token (never printed), and list `dayline-tools` among the OpenAI backend's background tools (spec §8.4).
 * config.json is backed up first. Restart Talon afterwards so it loads the plugin. The self-host stack does
 * all of this by itself on first start (autoConnectTalon); the command is for reconnecting by hand.
 *   Compose:  docker compose exec dayline node --import tsx src/cli/connect-talon.ts
 *   Local:    tsx src/cli/connect-talon.ts <TALON_HOME> [mcpUrl]
 * In compose, Talon runs the shim in its own container, so the defaults follow DAYLINE_TALON_DATA:
 * `bun` runs the copy the entrypoint put at /data/dayline/dayline-mcp.mjs. WIRE_SHIM_COMMAND and WIRE_SHIM_PATH
 * override them; WIRE_OPENAI_BASE_URL (or DAYLINE_MODEL_BASE_URL) sets Talon's OpenAI-compatible endpoint.
 */
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createPool } from "../db/pool.js";
import { createMcpToken } from "../core/mcp-tokens.js";
import { log } from "../core/log.js";

/** Where Talon finds the shim in compose. In /data itself (before 2026-12-02), Talon's backups held all earlier backups. */
const COMPOSE_SHIM = "/data/dayline/dayline-mcp.mjs";
const OLD_COMPOSE_SHIM = "/data/dayline-mcp.mjs";

/** `workspaceId` defaults to the install's first workspace (one owner, one workspace). */
export async function connectTalon(home: string, mcpUrl: string, env: NodeJS.ProcessEnv = process.env, workspaceId?: string) {
  const cfgPath = join(home, "config.json");
  if (!existsSync(cfgPath)) throw new Error(`Talon hasn't written ${cfgPath} yet: start Talon, wait a minute, and run this again.`);
  const stamp = new Date().toISOString().replace(/[-:.]/g, "").slice(0, 18);
  copyFileSync(cfgPath, `${cfgPath}.bak-${stamp}-dayline`, constants.COPYFILE_EXCL);
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));

  const db = createPool(env.DATABASE_URL || `postgres://dayline:dayline@127.0.0.1:${env.DAYLINE_PG_PORT ?? "54329"}/dayline`);
  try {
    const ws = workspaceId ?? (await db.query<{ id: string }>("select id from workspaces order by created_at limit 1")).rows[0]?.id;
    if (!ws) throw new Error("Dayline has no workspace yet: start the server once first.");
    // The token belongs to the workspace's Talon connection: the one the server made from DAYLINE_TALON_HOME on
    // start, or a placeholder made here (primary only when the workspace has none).
    const existing = (await db.query<{ id: string }>("select id from runtime_connections where workspace_id=$1 and type='talon' order by is_primary desc, created_at limit 1", [ws])).rows[0]?.id;
    const connId = existing ?? "rtc_" + ws.slice(3);
    if (!existing) {
      await db.query("insert into secrets(workspace_id,id,kind,ciphertext,nonce,key_version) values ($1,$2,'placeholder',$3,$3,1) on conflict do nothing", [ws, "sec_placeholder_" + ws.slice(3, 11), Buffer.alloc(1)]);
      await db.query(`insert into runtime_connections(workspace_id,id,type,label,config,secret_ref,status,is_primary)
        values ($1,$2,'talon','Talon','{}',$3,'connecting', not exists (select 1 from runtime_connections where workspace_id=$1 and is_primary))`, [ws, connId, "sec_placeholder_" + ws.slice(3, 11)]);
    }
    const { token, id: tokenId } = await createMcpToken(db, { workspaceId: ws, actorType: "runtime", actorLabel: "talon", connectionId: connId, scopes: ["rw"] });

    const inCompose = !!env.DAYLINE_TALON_DATA;
    const shim = resolve(fileURLToPath(new URL("../../../../packages/mcp-stdio/bin.mjs", import.meta.url)));
    const plugins = (Array.isArray(cfg.plugins) ? cfg.plugins : []).filter((p: { name?: string }) => p.name !== "dayline");
    plugins.push({
      name: "dayline",
      command: env.WIRE_SHIM_COMMAND ?? (inCompose ? "bun" : process.execPath),
      args: [env.WIRE_SHIM_PATH ?? (inCompose ? COMPOSE_SHIM : shim)],
      env: { DAYLINE_MCP_URL: mcpUrl, DAYLINE_MCP_TOKEN: token },
    });
    cfg.plugins = plugins;
    // In compose Talon reads the endpoint from TALON_AGENTS_URL on every start; a copy here would outlive a later change.
    const baseUrl = env.WIRE_OPENAI_BASE_URL || (inCompose ? undefined : env.DAYLINE_MODEL_BASE_URL);
    if (baseUrl) cfg.openaiBaseUrl = baseUrl;
    else if (inCompose) delete cfg.openaiBaseUrl;
    // Talon's hourly heartbeat runs whether or not there is work (100-175K tokens a run on staging); Dayline wakes
    // the agent when something changes. It stays switchable on the Agent screen.
    if (cfg.heartbeat === undefined) cfg.heartbeat = false;
    // Scheduled jobs ("every weekday at 8") run in Talon's time zone, which is UTC until set: the workspace's, which the
    // owner's browser gives at setup. One the person set in Talon's own config stays.
    const tz = (await db.query<{ timezone: string }>("select timezone from workspaces where id=$1", [ws])).rows[0]?.timezone;
    if (tz && (cfg.timezone === undefined || cfg.timezone === (env.DAYLINE_TIMEZONE || "UTC"))) cfg.timezone = tz;
    const bg = cfg.openaiBackgroundTools;
    if (bg === undefined || bg === "lean") cfg.openaiBackgroundTools = ["dayline-tools"];
    else if (Array.isArray(bg) && !bg.includes("dayline-tools")) cfg.openaiBackgroundTools = [...bg, "dayline-tools"];
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    installIdentity(home);
    // Only once Talon's config holds the new token are the old ones revoked, so a failed write leaves Talon working.
    await db.query("update mcp_tokens set revoked_at=now() where workspace_id=$1 and connection_id=$2 and actor_label='talon' and revoked_at is null and id<>$3", [ws, connId, tokenId]);
    return { workspaceId: ws, configPath: cfgPath };
  } finally { await db.end(); }
}

/** Talon's own first-run identity asks the person who the agent is; until someone writes one, it gets Dayline's. */
const TALON_IDENTITY_SEED = "It's empty because you're new here.";
function installIdentity(home: string) {
  const src = fileURLToPath(new URL("../../../../deploy/talon/identity.md", import.meta.url));
  const dest = join(home, "workspace", "identity.md");
  if (!existsSync(src)) return;
  if (existsSync(dest) && !readFileSync(dest, "utf8").includes(TALON_IDENTITY_SEED)) return;
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

/**
 * The self-host stack connects Talon by itself (ADR-059): on start, when Talon's config has no `dayline`
 * plugin yet, register it and ask Talon to stop; its restart policy brings it back with the plugin and the
 * background tools loaded (a plugin reload alone leaves `openaiBackgroundTools` as it was at boot).
 * Dayline and Talon share a namespace held by the `net` service, so Talon's restart leaves Dayline's network intact.
 */
export async function autoConnectTalon(home: string, mcpUrl: string, workspaceId: string, env: NodeJS.ProcessEnv = process.env, timezone?: string) {
  const cfgPath = join(home, "config.json");
  if (!existsSync(cfgPath)) return "no-talon" as const;
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { plugins?: { name?: string; args?: string[] }[]; openaiBaseUrl?: string; timezone?: string };
  const connected = Array.isArray(cfg.plugins) && cfg.plugins.some((p) => p.name === "dayline");
  // Connected and Talon has started since (its pid file is newer than the last connect's backup): done. Otherwise
  // the restart didn't happen, or an older Dayline copied the endpoint into config.json, where it would outlive
  // clearing it in .env, or put the shim beside Talon's data, or
  // the owner's browser has said which time zone they are in since: fix what's needed and restart Talon again.
  const mtime = (f: string) => { try { return statSync(join(home, f)).mtimeMs; } catch { return 0; } };
  const lastConnect = Math.max(0, ...readdirSync(home).filter((f) => f.startsWith("config.json.bak-") && f.endsWith("-dayline")).map(mtime));
  const stale = !!env.DAYLINE_TALON_DATA && (!!cfg.openaiBaseUrl || !!cfg.plugins?.some((p) => p.name === "dayline" && p.args?.includes(OLD_COMPOSE_SHIM))
    || (!!timezone && cfg.timezone !== timezone && (cfg.timezone === undefined || cfg.timezone === (env.DAYLINE_TIMEZONE || "UTC"))));
  if (connected && !stale && mtime("talon.pid") > lastConnect) return "connected" as const;
  // Talon's gateway port is in its pid file and its bearer token in keys/ (talon src/cli/daemon-api.ts). Both
  // are read before the config changes, so a Talon that can't be restarted yet is retried on the next start.
  let port: number | undefined;
  for (let i = 0; i < 60 && !port; i++) {
    try { port = (JSON.parse(readFileSync(join(home, "talon.pid"), "utf8")) as { port?: number }).port; } catch { /* not written yet */ }
    if (!port) await new Promise((r) => setTimeout(r, 1000));
  }
  if (!port) throw new Error("Talon's gateway hasn't started");
  const token = readFileSync(join(home, "keys", "gateway-token"), "utf8").trim();
  if (!connected || stale) await connectTalon(home, mcpUrl, env, workspaceId);
  const res = await fetch(`http://127.0.0.1:${port}/shutdown`, {
    method: "POST", body: "{}", signal: AbortSignal.timeout(15_000),
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Talon's gateway answered ${res.status} to the restart`);
  log.info("talon connected; it restarts to load Dayline's tools");
  return "restarted" as const;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const home = process.argv[2] ?? process.env.DAYLINE_TALON_HOME;
  const mcpUrl = process.argv[3] ?? "http://127.0.0.1:4400/mcp";
  if (!home) { console.error("usage: connect-talon.ts <TALON_HOME> [mcpUrl] (or set DAYLINE_TALON_HOME)"); process.exit(1); }
  connectTalon(home, mcpUrl)
    .then((r) => console.log(`Talon is connected (${r.configPath}; a backup sits beside it). Restart Talon to load it: docker compose restart talon`))
    .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
