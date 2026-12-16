import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { WatchItem, WorkspacePendingResult } from "@dayline/contracts";
import { freshWorkspace, inboxOps, testDb } from "./helpers.js";
import type { Db } from "../src/db/pool.js";
import { Waker } from "../src/runtime/wake.js";
import type { RuntimeRegistry } from "../src/runtime/registry.js";
import { WatchChecks } from "../src/modules/workspace/checks.js";
import { watchReader } from "../src/modules/workspace/watch-read.js";
import type { McpApps } from "../src/core/mcp-apps.js";
import { registerWatchHooks } from "../src/http/routes/watch-hooks.js";
import type { Env, Deps } from "../src/http/context.js";
import { mapAgentMailEvent, startWebhookRelay, type RelayRoute } from "../scripts/webhook-relay.js";

const SECRET = "whsec_" + Buffer.from("synthetic-relay-test-secret").toString("base64");

function signed(body: unknown, id: string, at = Math.floor(Date.now() / 1000), secret = SECRET) {
  const raw = JSON.stringify(body);
  const sig = createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${id}.${at}.${raw}`).digest("base64");
  return { raw, headers: { "svix-id": id, "svix-timestamp": String(at), "svix-signature": "v1," + sig, "content-type": "application/json" } };
}

const received = (thread = "thd_42", inbox = "inbox_test") => ({
  type: "event", event_type: "message.received", event_id: "evt_1",
  message: { inbox_id: inbox, thread_id: thread, message_id: "msg_1", from: "Alex <alex@example.test>", extracted_text: "Thanks, looks good" },
});

let db: Db;
const closers: (() => Promise<void>)[] = [];
beforeAll(async () => { db = await testDb(); });
afterAll(async () => { for (const c of closers.reverse()) await c(); });

async function setup() {
  const ws = await freshWorkspace(db);
  const human = { workspaceId: ws, actor: "human:u", role: "owner" as const };
  const agent = { workspaceId: ws, actor: "agent:r/talon", role: "agent" as const };
  const op = inboxOps(db);
  const wake = vi.fn(async (_text: string) => ({ session: "watch-chat" }));
  const rt = { get: () => ({ health: { state: "up" }, adapter: { wake } }) } as unknown as RuntimeRegistry;
  const waker = new Waker(db, rt, 10);
  let now = Date.now() + 1000;
  const checks = new WatchChecks(db, op.svc, watchReader({ watchRead: vi.fn() } as unknown as McpApps, { read: vi.fn() }), (w) => waker.checks(w), () => now);
  op.svc.refreshWatch = checks.refresh.bind(checks);
  const run = op.platform.runner.run.bind(op.platform.runner);
  const tick = () => checks.sweep(ws);
  const { watch } = await run<{ watch: WatchItem }>(human, "watch_upsert", { source: "local", title: "Alex's proposal",
    config: { subject: "thd_42", condition: "Draft a follow-up if Alex has not replied", delivery: "webhook", deadline: new Date(Date.now() + 30_000).toISOString() } });

  const app = new Hono<Env>(), group = new Hono<Env>();
  group.use("*", async (c, next) => { c.set("scope", human); await next(); });
  const dayline = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise((ok) => dayline.once("listening", ok));
  const base = `http://127.0.0.1:${(dayline.address() as AddressInfo).port}`;
  registerWatchHooks(app, group, { db, publicUrl: base, watchHooks: { key: "synthetic", event: checks.event.bind(checks), flush: tick } } as unknown as Deps);
  app.route("/w", group);
  const hook = await (await app.request("/w/watches/" + watch.id + "/hook")).json() as { url: string; token: string; subject: string };

  const route: RelayRoute = { path: "/agentmail", provider: "agentmail", secretEnv: "RELAY_SECRET", match: { inboxId: "inbox_test" },
    target: { url: hook.url, tokenEnv: "RELAY_TOKEN" }, subject: "thread_id" };
  const relay = await startWebhookRelay({ routes: [route], port: 0, env: { RELAY_SECRET: SECRET, RELAY_TOKEN: hook.token } });
  closers.push(relay.close, () => new Promise<void>((ok) => dayline.close(() => ok())), async () => waker.stop());
  const post = (s: { raw: string; headers: Record<string, string> }, path = "/agentmail") =>
    fetch(relay.url + path, { method: "POST", headers: s.headers, body: s.raw });
  const webhook = async () => (await run<{ watches: WatchItem[] }>(human, "watch_list", {})).watches.find((w) => w.id === watch.id)?.webhook;
  const queued = async () => (await db.query("select count(*)::int as n from watch_work where workspace_id=$1 and reason='Webhook received'", [ws])).rows[0].n as number;
  const pending = async () => (await run<WorkspacePendingResult>(agent, "workspace_pending", {})).items;
  return { ws, op, run, agent, human, tick, wake, post, webhook, queued, pending, advance: (ms: number) => { now += ms; } };
}

describe("webhook relay (AgentMail)", () => {
  it("forwards one verified reply, dedupes the retry and rejects or ignores everything else", async () => {
    const { post, webhook, queued } = await setup();
    const tampered = signed(received(), "msg_bad");
    expect((await post({ ...tampered, raw: tampered.raw.replace("looks good", "send money") })).status).toBe(400);
    expect((await post(signed(received(), "msg_old", Math.floor(Date.now() / 1000) - 600))).status).toBe(400);
    expect((await post(signed({ ...received(), event_type: "message.sent" }, "msg_sent"))).status).toBe(204);
    expect((await post(signed(received("thd_42", "inbox_other"), "msg_other"))).status).toBe(204);
    expect((await post(signed(received(), "msg_x"), "/nowhere")).status).toBe(404);
    expect(await queued()).toBe(0);
    expect((await webhook())?.deliveries).toBe(0);

    const first = signed(received(), "msg_1");
    const ok = await post(first);
    expect(ok.status).toBe(202);
    expect(await ok.json()).toEqual({ accepted: true });
    expect(await queued()).toBe(1);
    const retry = await post(first);
    expect(retry.status).toBe(202);
    expect(await retry.json()).toEqual({ accepted: false });
    expect(await queued()).toBe(1);
    const hook = await webhook();
    expect(hook?.deliveries).toBeGreaterThanOrEqual(1);
    expect(hook?.firstReceivedAt).toBeTruthy();
  });

  it("a reply after the deadline draft retires the draft before it can be approved", async () => {
    const { op, run, agent, human, tick, wake, post, pending, advance, ws } = await setup();
    await tick(); advance(60_000); await tick();
    await vi.waitFor(() => expect(wake).toHaveBeenCalled());
    const work = (await pending())[0]!;
    const draft = await op.publish(agent, { kind: "draft", title: "Follow up with Alex", dedupe_key: "proposal:thd_42", watch_work_id: work.work_id, watch_revision: work.revision });
    await run(agent, "workspace_finish", { work_id: work.work_id, expected_revision: work.revision, outcome: "waiting", result_refs: ["inbox:card:" + draft.card_id] });
    expect(await (await post(signed(received(), "msg_reply"))).json()).toEqual({ accepted: true });
    const card = await op.svc.get(ws, { cardId: draft.card_id });
    expect(card?.state).toBe("resolved");
    expect(card?.resolution).toBe("dismissed");
    const dispatch = vi.fn(); op.svc.setDispatcher(dispatch);
    await expect(op.act(human, draft.card_id, { action: "approve", expected_version: draft.version, idempotency_key: "approve-late" })).rejects.toThrow();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("maps a thread id or a literal subject", () => {
    const base: RelayRoute = { path: "/a", provider: "agentmail", secretEnv: "S", target: { url: "http://x", tokenEnv: "T" }, subject: "thread_id" };
    const s = signed(received("thd_9"), "msg_9");
    expect(mapAgentMailEvent(base, SECRET, s.headers, s.raw)).toEqual({ kind: "forward", delivery: { id: "msg_9", subject: "thd_9", event: "message.received" } });
    expect(mapAgentMailEvent({ ...base, subject: "alex-proposal" }, SECRET, s.headers, s.raw)).toEqual({ kind: "forward", delivery: { id: "msg_9", subject: "alex-proposal", event: "message.received" } });
    expect(mapAgentMailEvent({ ...base, match: { threadId: "thd_other" } }, SECRET, s.headers, s.raw)).toEqual({ kind: "ignore" });
  });
});
