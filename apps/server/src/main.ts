import { discover } from "./modules/workspace/discover.js";
import { WatchChecks } from "./modules/workspace/checks.js";
import { watchReader } from "./modules/workspace/watch-read.js";
import { serve } from "@hono/node-server";
import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { migrate } from "./db/migrate.js";
import { startEmbedded } from "./db/embedded.js";
import { createAuth, migrateAuth, bootstrapOwner, ensureSetupCode, type OwnerSetup } from "./core/auth.js";
import { ensureWorkspace } from "./core/workspace.js";
import { InboxService } from "./modules/inbox/service.js";
import { RealtimeHub } from "./core/realtime.js";
import { createApp } from "./http/app.js";
import { log, setLogLevel } from "./core/log.js";
import { SecretBox } from "./core/secrets.js";
import { McpSubscriptions } from "./core/mcp-subscriptions.js";
import { McpApps } from "./core/mcp-apps.js";
import { IntegrationsService } from "./modules/integrations/service.js";
import type { Card } from "@dayline/contracts";
import { CalendarService } from "./modules/calendar/service.js";
import { RuntimeRegistry } from "./runtime/registry.js";
import { createPlatform } from "./modules/index.js";
import { sweepTrash } from "./core/trash.js";
import { proposalDispatcher } from "./modules/inbox/dispatch.js";
import { Waker } from "./runtime/wake.js";
import { Notifier } from "./core/notify.js";
import { RuntimeDownAlert } from "./modules/inbox/runtime-down.js";
import { autoConnectTalon } from "./cli/connect-talon.js";

export const VERSION = process.env.DAYLINE_VERSION || "0.1.0-dev";

async function main() {
  const cfg = loadConfig();
  setLogLevel(cfg.DAYLINE_LOG_LEVEL);
  let url = cfg.DATABASE_URL;
  let stopPg: (() => Promise<void>) | null = null;
  if (!url) { const e = await startEmbedded(cfg.DAYLINE_DATA_DIR, { port: cfg.DAYLINE_PG_PORT }); url = e.url; stopPg = e.stop; }
  const db = createPool(url);
  await migrate(db, { databaseUrl: url, backupDir: cfg.DAYLINE_BACKUP_DIR });
  const setup: OwnerSetup = { code: null };
  const { auth, options } = createAuth(db, cfg, setup);
  await migrateAuth(options);
  const workspaceId = await ensureWorkspace(db, cfg.DAYLINE_WORKSPACE_NAME, cfg.DAYLINE_TIMEZONE);
  setup.workspaceId = workspaceId;
  const hasOwner = !!(await bootstrapOwner(db, auth, cfg, workspaceId));

  const hub = new RealtimeHub();
  const inbox = new InboxService(db);
  inbox.onChange((card) => hub.publish({ type: "card.upserted", workspaceId: card.workspaceId, data: card }));

  const secrets = new SecretBox(cfg.DAYLINE_MASTER_KEY);
  const runtimes = new RuntimeRegistry(db, hub, secrets, { talonHome: cfg.DAYLINE_TALON_HOME, url: cfg.DAYLINE_TALON_URL });
  // Notifications derive from cards only (ADR-034): every committed card is considered once.
  const notifier = new Notifier(db, secrets, cfg.DAYLINE_PUBLIC_URL);
  inbox.onChange((card) => void notifier.consider(card).catch((e) => log.warn("notify failed", { err: String(e) })));
  // M3a: approved proposals go to the runtime (spec §6.2).
  // Integration calls Dayline runs itself (ADR-063); every other approved proposal goes to the runtime.
  const integrations = new IntegrationsService(db, secrets, inbox, cfg.DAYLINE_PUBLIC_URL);
  const toRuntime = proposalDispatcher(inbox, runtimes);
  // Not awaited: Approve answers at once, and the card updates live when the call ends.
  const dispatch = async (card: Card) => {
    if (!card.onApprove?.integration) return toRuntime(card);
    void integrations.execute(card).catch((e) => log.warn("integration dispatch failed", { cardId: card.id, err: String(e) }));
  };
  inbox.setDispatcher(dispatch);
  const calendar = new CalendarService(db, secrets, inbox, cfg.DAYLINE_PUBLIC_URL);
  const mcpApps = new McpApps(db, secrets);
  const waker = new Waker(db, runtimes, undefined, hub);
  await waker.closeStale();
  notifier.onFinished = (ws, task) => waker.announce(ws, task);
  runtimes.onTurnEnded = (ws, ref, status, usage) => {
    void inbox.turnEnded(ws, ref, status).catch((e) => log.warn("turn end settle failed", { err: String(e) }));
    waker.onTurn(ws, ref, "ended", status, usage);
  };
  runtimes.onTurnStarted = (ws, session) => waker.onTurn(ws, session, "started");
  runtimes.onStreamBack = (ws) => waker.onReconnect(ws);
  runtimes.onUp = (ws) => void waker.recover(ws).catch((e) => log.warn("handover recovery failed", { err: String(e) }));
  // Every module operation, after commit: tell the browsers, and maybe start the agent (architecture §D.8).
  // The Inbox's own `card.upserted` already refreshes the web, so its changes are not sent twice.
  const platform = createPlatform(db, inbox, (ws, module, change, actor) => {
    if (change.verb.startsWith("watch.") && change.verb !== "watch.work.finished") { checkDue(); syncSubscriptions(); }
    if (module === "apps") syncSubscriptions();
    if (actor.startsWith("human:") && ["tasks","projects","crm","finance","calendar"].includes(module)) scheduleDiscovery();
    if (module !== "inbox") hub.publish({ type: "entity.changed", workspaceId: ws, data: { module, ref: change.ref, verb: change.verb } });
    void waker.consider(ws, module, change.verb, actor, change.ref).catch((e) => log.warn("wake check failed", { err: String(e) }));
  }, calendar, mcpApps, integrations);
  const checks = new WatchChecks(db, inbox, watchReader(mcpApps, integrations), ws => waker.checks(ws), Date.now, platform.runner);
  inbox.refreshWatch = checks.refresh.bind(checks);
  // MCP resources that offer subscriptions are watched by change notice instead of polling (docs/09-proactive-work.md).
  const warnSub = (e: unknown) => log.warn("watch subscription update failed", { err: String(e) });
  const subscriptions = new McpSubscriptions((ws, id) => mcpApps.endpoint(ws, id), {
    updated: (ws, id, uri) => void checks.hint(ws, id, uri).catch(warnSub),
    degraded: (ws, id) => void checks.degraded(ws, id).catch(warnSub),
    reconnected: (ws, id) => void checks.hint(ws, id).catch(warnSub),
    toolsChanged: (ws, id) => mcpApps.invalidateCatalog(ws, id),
  });
  mcpApps.subscriptions = subscriptions;
  checks.live = (w) => !!w.config.resourceUri && subscriptions.covers(w.workspace_id, String(w.config.serverId), w.config.resourceUri);
  let syncing: Promise<void> = Promise.resolve();
  const syncSubscriptions = () => {
    syncing = syncing.then(async () => subscriptions.sync(workspaceId, await checks.subscribable(workspaceId))).catch(warnSub);
  };
  const flush = (ws: string) => checks.sweep(ws);
  const checkDue = () => void flush(workspaceId).catch(e => log.warn("watch sweep failed", { err: String(e) }));
  // A committed edit updates dependent dates promptly. The periodic pass also catches time passing and restarts.
  let discoveryTimer: NodeJS.Timeout | undefined;
  let discovering = false;
  function scheduleDiscovery(includeCalendar = false) {
    if (discoveryTimer && !includeCalendar) return;
    clearTimeout(discoveryTimer);
    discoveryTimer = setTimeout(() => {
      discoveryTimer = undefined;
      if (discovering) { scheduleDiscovery(includeCalendar); return; }
      discovering = true;
      void discover(db, workspaceId, Date.now(), includeCalendar ? calendar : undefined)
        .then(checkDue).catch(e => log.warn("watch discovery failed",{err:String(e)}))
        .finally(()=>{discovering=false;});
    }, 1000);
  }
  let ticks = 0;
  const sweep = setInterval(() => {
    checkDue();
    // Clashes on the calendar, every 15 minutes (the agenda's own 5-minute cache).
    if (ticks % 15 === 0) scheduleDiscovery(true);
    if (ticks++ % 15 === 0) void calendar.checkClashes(workspaceId).catch((e) => log.warn("clash check failed", { err: String(e) }));
    inbox.sweep().catch((e) => log.warn("sweep failed", { err: String(e) }));
    calendar.purgeStates().catch((e) => log.warn("oauth state purge failed", { err: String(e) }));
    for (const m of platform.modules) if (m.trash?.length) sweepTrash(db, m.trash).catch((e) => log.warn("trash purge failed", { module: m.manifest.id, err: String(e) }));
    inbox.unclaimedExecuting().then((cards) => Promise.all(cards.map(dispatch))).catch((e) => log.warn("dispatch retry failed", { err: String(e) }));
    // Reasons that become true with time (due soon), and sends that failed.
    notifier.pending().then(async (rows) => { for (const r of rows) { const c = await inbox.get(r.workspaceId, { cardId: r.id }); if (c) await notifier.consider(c); } }).catch((e) => log.warn("notify sweep failed", { err: String(e) }));
    const sup = runtimes.get(workspaceId);
    if (sup) void alert.check({ downSince: sup.downSince, type: sup.adapter.type }).catch((e) => log.warn("runtime card failed", { err: String(e) }));
  }, 60_000);

  const alert = new RuntimeDownAlert(inbox, platform.runner, workspaceId, cfg.DAYLINE_TIMEZONE);

  await runtimes.start(workspaceId); // a Talon paired in Settings, else the one on this server (spec §8.0, §8.1)
  scheduleDiscovery(true);
  syncSubscriptions();
  checkDue();
  const app = createApp({ watchHooks: { key: cfg.DAYLINE_MASTER_KEY, event: checks.event.bind(checks), flush }, db, auth, setup, inbox, hub, platform, version: VERSION, publicUrl: cfg.DAYLINE_PUBLIC_URL, runtimes, notifier, calendar, webDist: cfg.DAYLINE_WEB_DIST, mcpApps, integrations });
  const server = serve({ fetch: app.fetch, port: cfg.DAYLINE_PORT, hostname: cfg.DAYLINE_HOST });
  log.info("dayline listening", { url: `http://${cfg.DAYLINE_HOST}:${cfg.DAYLINE_PORT}`, workspaceId });
  // A fresh install: the browser asks for this code to create the owner (a new code on every start until then).
  // Printed once the server listens, so the page opens as soon as the code is there (Fable review).
  if (!hasOwner) await ensureSetupCode(db, setup, cfg.DAYLINE_PUBLIC_URL);
  // The self-host stack (deploy/selfhost): connect the bundled Talon on its first start, and keep trying each
  // minute while it isn't (a first boot under emulation can outlast the first try).
  if (process.env.DAYLINE_TALON_AUTOCONNECT === "1" && cfg.DAYLINE_TALON_HOME) {
    const home = cfg.DAYLINE_TALON_HOME;
    let trying = false, again = false;
    let retry: NodeJS.Timeout | undefined;
    const connect = () => {
      if (trying) { again = true; return; } // asked while one is under way: once more after it
      trying = true;
      db.query<{ timezone: string }>("select timezone from workspaces where id=$1", [workspaceId])
        .then((r) => autoConnectTalon(home, `http://127.0.0.1:${cfg.DAYLINE_PORT}/mcp`, workspaceId, process.env, r.rows[0]?.timezone))
        .then((r) => { if (r === "no-talon") retry ??= setInterval(connect, 60_000); else { clearInterval(retry); retry = undefined; } })
        .catch((e) => { retry ??= setInterval(connect, 60_000); log.warn("could not connect Talon yet; retrying", { err: e instanceof Error ? e.message : String(e) }); })
        .finally(() => { trying = false; if (again) { again = false; connect(); } });
    };
    connect();
    setup.onOwner = connect; // the owner's browser has just said which time zone they are in
  }

  const shutdown = async () => {
    clearInterval(sweep);
    clearTimeout(discoveryTimer);
    waker.stop();
    await subscriptions.closeAll().catch(() => {});
    await runtimes.stopAll().catch(() => {});
    server.close();
    await db.end().catch(() => {});
    if (stopPg) await stopPg().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
}

main().catch((e) => { log.error("startup failed", { err: e instanceof Error ? (e.stack ?? e.message) : JSON.stringify(e) ?? String(e) }); process.exit(1); });
