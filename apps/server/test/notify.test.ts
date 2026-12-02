import { describe, it, expect, beforeAll } from "vitest";
import { createECDH, randomBytes } from "node:crypto";
import { generateRequestDetails, type PushSubscription, type SendOptions } from "web-push";
import { testDb, freshWorkspace, inboxOps } from "./helpers.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { Notifier, reasonFor } from "../src/core/notify.js";
import { SecretBox } from "../src/core/secrets.js";
import { InboxPublishInput } from "@dayline/contracts";
import type { Db } from "../src/db/pool.js";

/**
 * Notifications derive from cards (ADR-034). Push services are HTTPS-only, so a recording transport
 * stands in for the network; the real encryption and VAPID signing are checked with web-push's own
 * request builder on the same subscription and keys.
 */
let db: Db; let inbox: InboxService; let notifier: Notifier; let op: ReturnType<typeof inboxOps>;
const received: { sub: PushSubscription; payload: string; o: SendOptions }[] = [];
let fail: number | null = null;
/** Endpoints that fail with this status, for partial-failure cases. */
const failing = new Map<string, number>();
const transport = async (sub: PushSubscription, payload: string, o: SendOptions) => {
  await new Promise((r) => setTimeout(r, 20)); // a real send takes time: lets concurrent callers overlap
  const code = failing.get(sub.endpoint) ?? fail;
  if (code) throw Object.assign(new Error("push service error"), { statusCode: code });
  received.push({ sub, payload, o });
};
const endpoint = (id: string) => `https://push.example.test/send/${id}`;

/** A browser-shaped subscription: a real P-256 public key and auth secret. */
const browserKeys = () => { const e = createECDH("prime256v1"); e.generateKeys(); return { p256dh: e.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") }; };

beforeAll(async () => {
  db = await testDb();
  inbox = new InboxService(db);
  notifier = new Notifier(db, new SecretBox(randomBytes(32).toString("base64")), "http://127.0.0.1:5173", transport);
  inbox.onChange((c) => void notifier.consider(c));
  op = inboxOps(db, inbox);
});

async function subscribe(ws: string, id: string) {
  const u = (await db.query<{ id: string }>("insert into users(id,email,name) values ($1,$2,'T') returning id", [`usr_${id}`, `${id}@example.test`])).rows[0]!.id;
  await db.query("insert into memberships(workspace_id,user_id,role) values ($1,$2,'owner')", [ws, u]);
  await db.query("insert into push_subscriptions(workspace_id,id,user_id,endpoint,keys) values ($1,$2,$3,$4,$5)", [ws, `psb_${id}`, u, endpoint(id), JSON.stringify(browserKeys())]);
}
const agent = (ws: string) => ({ workspaceId: ws, actor: "agent:rtc_t/talon", role: "agent" as const });
const settle = () => new Promise((r) => setTimeout(r, 150));

describe("notifications from cards", () => {
  it("decides by FR-NT-2 only: urgent decisions, due within 15 minutes, the agent unreachable", () => {
    const now = Date.parse("2026-11-27T12:00:00Z");
    const c = { state: "open", kind: "approval", priority: "urgent", dueAt: null, dedupeKey: "x:1", updatedAt: "2026-11-27T11:55:00Z" } as const;
    expect(reasonFor(c, now)).toBe("urgent_approval");
    expect(reasonFor({ ...c, priority: "normal" }, now)).toBeNull();
    expect(reasonFor({ ...c, kind: "report", priority: "normal", dueAt: "2026-11-27T12:10:00Z" }, now)).toBe("due_soon");
    expect(reasonFor({ ...c, priority: "normal", dueAt: "2026-11-27T13:00:00Z" }, now)).toBeNull();
    expect(reasonFor({ ...c, kind: "alert", priority: "normal", dedupeKey: "system:runtime-down" }, now)).toBe("connection_lost");
    expect(reasonFor({ ...c, state: "resolved" }, now)).toBeNull();
    // The result of a handed-over task (ADR-060): news for 15 minutes, then it only waits in the Inbox.
    const done = { ...c, kind: "report", priority: "normal", dedupeKey: "task-done:tsk_1" } as const;
    expect(reasonFor(done, now)).toBe("handover_done");
    expect(reasonFor({ ...done, updatedAt: "2026-11-27T11:30:00Z" }, now)).toBeNull();
  });

  it("pushes an urgent card once, encrypted and signed, tagged with the card; a republish does not push again", async () => {
    const ws = await freshWorkspace(db); await subscribe(ws, "a1");
    received.length = 0;
    const p = await op.publish(agent(ws), InboxPublishInput.parse({ dedupe_key: "approval:wire-1", kind: "approval", priority: "urgent", title: "Approve the wire", summary: "Needs you before 3pm" }));
    await settle();
    expect(received).toHaveLength(1);
    const sent = received[0]!;
    expect(JSON.parse(sent.payload)).toMatchObject({ title: "Approve the wire", body: "Needs you before 3pm", tag: p.card_id, url: `/inbox?view=all&card=${p.card_id}` });
    expect(JSON.parse(sent.payload).actions.map((x: { action: string }) => x.action)).toEqual(["open", "snooze"]); // never Approve (ADR-019)
    // What web-push would put on the wire for exactly this send: encrypted for the device, signed with the workspace key.
    const wire = generateRequestDetails(sent.sub, sent.payload, sent.o);
    expect(wire.headers["Content-Encoding"]).toBe("aes128gcm");
    expect(wire.headers.Authorization).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
    expect(wire.body.toString("utf8")).not.toContain("Approve the wire");
    expect((await db.query("select notified from cards where id=$1", [p.card_id])).rows[0].notified).toHaveProperty("urgent_approval");
    await op.publish(agent(ws), InboxPublishInput.parse({ dedupe_key: "approval:wire-1", kind: "approval", priority: "urgent", title: "Approve the wire", summary: "Now before 4pm" }));
    await settle();
    expect(received).toHaveLength(1);
    // A quiet card never pushes.
    await op.publish(agent(ws), InboxPublishInput.parse({ dedupe_key: "report:weekly", kind: "report", title: "Weekly summary" }));
    await settle();
    expect(received).toHaveLength(1);
  });

  it("a failed send is left for the sweep; a gone subscription is deleted", async () => {
    const ws = await freshWorkspace(db); await subscribe(ws, "b1");
    received.length = 0; fail = 500;
    const p = await op.publish(agent(ws), InboxPublishInput.parse({ dedupe_key: "approval:b-1", kind: "approval", priority: "urgent", title: "Approve B" }));
    await settle();
    expect((await db.query("select notified from cards where id=$1", [p.card_id])).rows[0].notified).toEqual({});
    expect((await notifier.pending()).map((x) => x.id)).toContain(p.card_id);
    fail = 410;
    await notifier.consider((await inbox.get(ws, { cardId: p.card_id }))!);
    expect((await db.query("select count(*)::int n from push_subscriptions where workspace_id=$1", [ws])).rows[0].n).toBe(0);
    fail = null;
  });

  it("sends once when a card change and the sweep consider the same card at the same moment (Neon review)", async () => {
    const ws = await freshWorkspace(db); await subscribe(ws, "c1");
    const p = await op.publish(agent(ws), InboxPublishInput.parse({ dedupe_key: "approval:c-1", kind: "approval", priority: "normal", title: "Approve C" }));
    await settle(); received.length = 0;
    await db.query("update cards set priority='urgent' where id=$1", [p.card_id]);
    const card = (await inbox.get(ws, { cardId: p.card_id }))!;
    await Promise.all([notifier.consider(card), notifier.consider(card), notifier.consider(card)]);
    expect(received).toHaveLength(1);
  });

  it("counts a send that reached one device as sent, so working devices aren't sent it again", async () => {
    const ws = await freshWorkspace(db); await subscribe(ws, "d1"); await subscribe(ws, "d2");
    failing.set(endpoint("d2"), 503); received.length = 0;
    const p = await op.publish(agent(ws), InboxPublishInput.parse({ dedupe_key: "approval:d-1", kind: "approval", priority: "urgent", title: "Approve D" }));
    await settle();
    expect(received.map((r) => r.sub.endpoint)).toEqual([endpoint("d1")]);
    expect((await notifier.pending()).map((x) => x.id)).not.toContain(p.card_id);
    failing.clear();
  });

  it("an urgent card that also falls due is sent for each reason once, and the second alerts again (renotify)", async () => {
    const ws = await freshWorkspace(db); await subscribe(ws, "e1");
    received.length = 0;
    const p = await op.publish(agent(ws), InboxPublishInput.parse({ dedupe_key: "approval:e-1", kind: "approval", priority: "urgent", title: "Approve E", due_at: new Date(Date.now() + 5 * 60_000).toISOString() }));
    await settle();
    const card = (await inbox.get(ws, { cardId: p.card_id }))!;
    await notifier.consider(card); await notifier.consider(card);
    expect(received.map((r) => JSON.parse(r.payload).renotify)).toEqual([false, true]);
    expect(Object.keys((await db.query("select notified from cards where id=$1", [p.card_id])).rows[0].notified).sort()).toEqual(["due_soon", "urgent_approval"]);
    expect((await notifier.pending()).map((x) => x.id)).not.toContain(p.card_id);
  });

  it("the agent-unreachable card notifies as connection lost, and the sweep doesn't keep picking it up", async () => {
    const ws = await freshWorkspace(db); await subscribe(ws, "f1");
    received.length = 0;
    const p = await op.publish({ workspaceId: ws, actor: "system", role: "agent" }, InboxPublishInput.parse({ dedupe_key: "system:runtime-down", reopen: true, kind: "alert", priority: "urgent", title: "Your agent is unreachable" }));
    await settle();
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0]!.payload).actions.map((a: { action: string }) => a.action)).toEqual(["open"]);
    expect((await notifier.pending()).map((x) => x.id)).not.toContain(p.card_id);
  });

  it("a claim left by a process that died mid-send is retried after 10 minutes, a fresh one is not", async () => {
    const ws = await freshWorkspace(db); await subscribe(ws, "g1");
    const p = await op.publish(agent(ws), InboxPublishInput.parse({ dedupe_key: "approval:g-1", kind: "report", title: "G", priority: "normal" }));
    await db.query("update cards set priority='urgent', kind='approval', notified=jsonb_build_object('urgent_approval', 'sending:' || (extract(epoch from now())::bigint - 30)) where id=$1", [p.card_id]);
    expect((await notifier.pending()).map((x) => x.id)).not.toContain(p.card_id);
    await db.query("update cards set notified=jsonb_build_object('urgent_approval', 'sending:' || (extract(epoch from now())::bigint - 900)) where id=$1", [p.card_id]);
    expect((await notifier.pending()).map((x) => x.id)).toContain(p.card_id);
    received.length = 0;
    await notifier.consider((await inbox.get(ws, { cardId: p.card_id }))!);
    expect(received).toHaveLength(1);
    expect((await db.query("select notified->>'urgent_approval' v from cards where id=$1", [p.card_id])).rows[0].v).not.toMatch(/^sending:/);
  });

  it("keeps one VAPID key pair per workspace, encrypted at rest", async () => {
    const ws = await freshWorkspace(db);
    const a = await notifier.keys(ws);
    const fresh = new Notifier(db, (notifier as unknown as { secrets: SecretBox }).secrets, "http://x");
    expect((await fresh.keys(ws)).publicKey).toBe(a.publicKey);
    const row = (await db.query<{ ciphertext: Buffer }>("select ciphertext from secrets where workspace_id=$1 and kind='vapid'", [ws])).rows[0]!;
    expect(row.ciphertext.toString("utf8")).not.toContain(a.privateKey);
  });
});
