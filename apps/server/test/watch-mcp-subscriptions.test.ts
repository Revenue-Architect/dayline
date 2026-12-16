import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { WatchItem } from "@dayline/contracts";
import { freshWorkspace, inboxOps, testDb } from "./helpers.js";
import type { Db } from "../src/db/pool.js";
import { WatchChecks } from "../src/modules/workspace/checks.js";
import { watchReader } from "../src/modules/workspace/watch-read.js";
import { SecretBox } from "../src/core/secrets.js";
import { McpApps } from "../src/core/mcp-apps.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { createPlatform } from "../src/modules/index.js";
import { McpSubscriptions, type SubscriptionHooks } from "../src/core/mcp-subscriptions.js";
import { PROPOSAL_URI, startStatefulDemoMcpApp, type StatefulDemoMcpApp } from "../scripts/demo-mcp-app.js";

let db: Db;
const servers: StatefulDemoMcpApp[] = [];
beforeAll(async () => { db = await testDb(); });
afterAll(async () => { for (const s of servers) await s.close(); });

async function demo(subscribe = true) {
  const s = await startStatefulDemoMcpApp({ subscribe });
  servers.push(s);
  return s;
}

function hooks() {
  return { updated: vi.fn(), degraded: vi.fn(), reconnected: vi.fn(), toolsChanged: vi.fn() } satisfies SubscriptionHooks;
}

describe("stateful demo MCP server", () => {
  it("offers resource subscriptions and sends a change notice over the GET stream", async () => {
    const server = await demo();
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
    expect(client.getServerCapabilities()?.resources?.subscribe).toBe(true);
    const seen = vi.fn();
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, (n) => seen(n.params.uri));
    await client.subscribeResource({ uri: PROPOSAL_URI });
    await server.update({ status: "replied" });
    await vi.waitFor(() => expect(seen).toHaveBeenCalledWith(PROPOSAL_URI));
    await client.close();
  });
});

describe("McpSubscriptions", () => {
  it("leaves a server without subscriptions to polling and keeps no connection", async () => {
    const server = await demo(false);
    const h = hooks();
    const subs = new McpSubscriptions(async () => ({ url: server.url, token: null }), h);
    await subs.sync("ws", new Map([["srv", new Set([PROPOSAL_URI])]]));
    expect(subs.state("ws", "srv")).toBe("unsupported");
    await subs.closeAll();
  });

  it("passes change notices on, drops tool catalogs, falls back on a restart and reconciles once when back", async () => {
    const server = await demo();
    const h = hooks();
    const subs = new McpSubscriptions(async () => ({ url: server.url, token: null }), h, () => 50);
    await subs.sync("ws", new Map([["srv", new Set([PROPOSAL_URI])]]));
    expect(subs.covers("ws", "srv", PROPOSAL_URI)).toBe(true);
    expect(h.reconnected).toHaveBeenCalledTimes(1);
    expect(server.stats()).toMatchObject({ sessions: 1, subscriptions: 1 });

    await server.update({ status: "replied" });
    await vi.waitFor(() => expect(h.updated).toHaveBeenCalledWith("ws", "srv", PROPOSAL_URI));
    await server.toolsChanged();
    await vi.waitFor(() => expect(h.toolsChanged).toHaveBeenCalledWith("ws", "srv"));
    expect(h.updated).toHaveBeenCalledTimes(1);

    await server.restart();
    await vi.waitFor(() => expect(h.degraded).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(h.reconnected).toHaveBeenCalledTimes(2));
    expect(subs.state("ws", "srv")).toBe("live");
    expect(server.stats()).toMatchObject({ sessions: 1, subscriptions: 1 });

    await subs.sync("ws", new Map());
    expect(subs.state("ws", "srv")).toBeUndefined();
    await vi.waitFor(() => expect(server.stats().sessions).toBe(0));
  });
});

async function harness(server: StatefulDemoMcpApp, start = Date.now() + 1000) {
  const ws = await freshWorkspace(db);
  const human = { workspaceId: ws, actor: "human:u", role: "owner" as const };
  const apps = new McpApps(db, new SecretBox(Buffer.alloc(32, 1).toString("base64")));
  const svc = new InboxService(db);
  const op = inboxOps(db, svc, createPlatform(db, svc, undefined, undefined, apps));
  const source = await apps.add(ws, "human:test", { label: "Proposals", url: server.url });
  const clock = { now: start };
  const run = op.platform.runner.run.bind(op.platform.runner);
  /** One Dayline process: its own McpApps, checks and subscriptions on the shared database. */
  const boot = (url = server.url) => {
    const app = new McpApps(db, new SecretBox(Buffer.alloc(32, 1).toString("base64")));
    const checks = new WatchChecks(db, svc, watchReader(app, { read: vi.fn() } as never), async () => {}, () => clock.now);
    const subs = new McpSubscriptions(async (w, id) => ({ ...(await app.endpoint(w, id)), url }), {
      updated: (w, id, uri) => void checks.hint(w, id, uri),
      degraded: (w, id) => void checks.degraded(w, id),
      reconnected: (w, id) => void checks.hint(w, id),
      toolsChanged: (w, id) => app.invalidateCatalog(w, id),
    }, () => 50);
    app.subscriptions = subs;
    checks.live = (w) => !!w.config.resourceUri && subs.covers(w.workspace_id, String(w.config.serverId), w.config.resourceUri);
    return { app, checks, subs, sync: async () => subs.sync(ws, await checks.subscribable(ws)) };
  };
  const watch = async ({ title = "Proposal 42", ...config }: Record<string, unknown>) => (await run<{ watch: WatchItem }>(human, "watch_upsert", { source: "mcp", title,
    config: { serverId: source.id, subject: "42", condition: "Prepare a reply when it changes", ...config } })).watch;
  const row = async (id: string) => (await db.query("select next_check_at, checks from watches where workspace_id=$1 and id=$2", [ws, id])).rows[0];
  const work = async (id: string) => (await db.query("select count(*)::int as n from watch_work where workspace_id=$1 and watch_id=$2", [ws, id])).rows[0].n as number;
  return { ws, human, run, source, clock, boot, watch, row, work };
}

describe("subscriptions across restarts and mixed watches", () => {
  it("a thread watch on the same server keeps polling while a resource subscription is live", async () => {
    const server = await demo();
    const h = await harness(server);
    const p = h.boot();
    await h.watch({ resourceUri: PROPOSAL_URI, fields: ["status"] });
    const thread = await h.watch({ tool: "read_thread", subject: "43", title: "Thread 43" });
    await p.sync();
    await vi.waitFor(async () => expect(p.subs.covers(h.ws, h.source.id, PROPOSAL_URI)).toBe(true));
    await p.checks.sweep(h.ws).catch(() => {});
    expect((await h.row(thread.id)).next_check_at).not.toBeNull();
    await p.subs.closeAll();
  });

  it("after a Dayline restart a live watch reads once to catch up, and polls when the server is gone", async () => {
    const server = await demo();
    const h = await harness(server);
    const first = h.boot();
    const w = await h.watch({ resourceUri: PROPOSAL_URI, fields: ["status"] });
    await first.sync();
    await vi.waitFor(async () => expect(server.stats().reads).toBeGreaterThanOrEqual(1));
    await vi.waitFor(async () => expect((await h.row(w.id)).next_check_at).toBeNull());
    await first.subs.closeAll();

    // Changed while Dayline was down; the next process catches up with one read.
    await server.update({ status: "replied" });
    const reads = server.stats().reads;
    const second = h.boot();
    await second.sync();
    await vi.waitFor(async () => expect(await h.work(w.id)).toBe(1));
    expect(server.stats().reads).toBe(reads + 1);
    await second.subs.closeAll();

    // The server is unreachable at the next start: the watch goes back to its own interval.
    const third = h.boot("http://127.0.0.1:9/mcp");
    await third.sync();
    await vi.waitFor(async () => expect((await h.row(w.id)).next_check_at).not.toBeNull());
    await third.subs.closeAll();
  });
});

describe("a watch on a subscribed resource", () => {
  it("reads once, stays quiet without polling, and rereads only on a change notice", async () => {
    const server = await demo();
    const ws = await freshWorkspace(db);
    const human = { workspaceId: ws, actor: "human:u", role: "owner" as const };
    const apps = new McpApps(db, new SecretBox(Buffer.alloc(32, 1).toString("base64")));
    const svc = new InboxService(db);
    const op = inboxOps(db, svc, createPlatform(db, svc, undefined, undefined, apps));
    const source = await apps.add(ws, "human:test", { label: "Proposals", url: server.url });
    let now = Date.now() + 1000;
    const wake = vi.fn(async () => {});
    const checks = new WatchChecks(db, op.svc, watchReader(apps, { read: vi.fn() } as never), wake, () => now);
    const subs = new McpSubscriptions((w, id) => apps.endpoint(w, id), {
      updated: (w, id, uri) => void checks.hint(w, id, uri),
      degraded: (w, id) => void checks.degraded(w, id),
      reconnected: (w, id) => void checks.hint(w, id),
      toolsChanged: (w, id) => apps.invalidateCatalog(w, id),
    });
    apps.subscriptions = subs;
    checks.live = (w) => subs.state(w.workspace_id, String(w.config.serverId)) === "live";
    const run = op.platform.runner.run.bind(op.platform.runner);
    const { watch } = await run<{ watch: WatchItem }>(human, "watch_upsert", { source: "mcp", title: "Proposal 42",
      config: { serverId: source.id, resourceUri: PROPOSAL_URI, fields: ["status"], subject: "42", condition: "Prepare a reply when the status changes" } });
    await subs.sync(ws, await checks.subscribable(ws));
    expect(subs.state(ws, source.id)).toBe("live");
    const row = async () => (await db.query("select next_check_at, checks from watches where workspace_id=$1 and id=$2", [ws, watch.id])).rows[0];
    const work = async () => (await db.query("select count(*)::int as n from watch_work where workspace_id=$1 and watch_id=$2", [ws, watch.id])).rows[0].n as number;

    await vi.waitFor(() => expect(server.stats().reads).toBe(1));
    await checks.sweep(ws);
    expect(server.stats().reads).toBe(1);
    expect((await row()).next_check_at).toBeNull();
    for (let day = 0; day < 5; day++) { now += 24 * 3_600_000; await checks.sweep(ws); }
    expect(server.stats().reads).toBe(1);
    expect(await work()).toBe(0);

    const listed = (await run<{ watches: WatchItem[] }>(human, "watch_list", {})).watches.find((w) => w.id === watch.id);
    expect(listed?.subscription).toBe("live");

    await server.update({ status: "replied" });
    await vi.waitFor(async () => expect(await work()).toBe(1));
    expect(server.stats().reads).toBe(2);
    await server.update({ updatedAt: new Date().toISOString() });
    await vi.waitFor(() => expect(server.stats().reads).toBe(3));
    expect(await work()).toBe(1);

    const revision = (await run<{ watches: WatchItem[] }>(human, "watch_list", {})).watches.find((w) => w.id === watch.id)!.revision;
    await run(human, "watch_set_state", { id: watch.id, expected_revision: revision, action: "stop" });
    await subs.sync(ws, await checks.subscribable(ws));
    expect(subs.state(ws, source.id)).toBeUndefined();
    await vi.waitFor(() => expect(server.stats().sessions).toBe(0));
  });
});
