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
    expect(subs.state("ws", "srv")).toBe("live");
    expect(server.stats()).toMatchObject({ sessions: 1, subscriptions: 1 });

    await server.update({ status: "replied" });
    await vi.waitFor(() => expect(h.updated).toHaveBeenCalledWith("ws", "srv", PROPOSAL_URI));
    await server.toolsChanged();
    await vi.waitFor(() => expect(h.toolsChanged).toHaveBeenCalledWith("ws", "srv"));
    expect(h.updated).toHaveBeenCalledTimes(1);

    await server.restart();
    await vi.waitFor(() => expect(h.degraded).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(subs.state("ws", "srv")).toBe("live"));
    expect(h.reconnected).toHaveBeenCalledTimes(1);
    expect(server.stats()).toMatchObject({ sessions: 1, subscriptions: 1 });

    await subs.sync("ws", new Map());
    expect(subs.state("ws", "srv")).toBeUndefined();
    await vi.waitFor(() => expect(server.stats().sessions).toBe(0));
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
