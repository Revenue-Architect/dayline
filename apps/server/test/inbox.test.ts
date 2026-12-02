import { describe, it, expect, beforeAll, inject } from "vitest";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { testDb, freshWorkspace, inboxOps } from "./helpers.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { migrate } from "../src/db/migrate.js";
import { InboxPublishInput, type Card } from "@dayline/contracts";
import { createPool, type Db } from "../src/db/pool.js";

let db: Db;
beforeAll(async () => { db = await testDb(); });

const agent = (ws: string) => ({ workspaceId: ws, actor: "agent:rtc_test/talon", role: "agent" as const });
const human = (ws: string) => ({ workspaceId: ws, actor: "human:usr_test", role: "owner" as const });
const pub = (o: Partial<InboxPublishInput> & { dedupe_key: string }) => InboxPublishInput.parse({ kind: "briefing", title: "Prep: Acme Q4 review", ...o });

describe("migrations", () => {
  it("are idempotent", async () => { expect(await migrate(db)).toEqual([]); });

  it("0014 renames legacy card log rows in place and moves a card's web links onto the card, in order (entropy plan P1, P5)", async () => {
    await db.query("create database dayline_0014_test");
    const u = new URL(inject("dbUrl")); u.pathname = "/dayline_0014_test";
    const old = createPool(u.toString());
    const dir = await mkdtemp(join(tmpdir(), "dayline-0014-"));
    const src = fileURLToPath(new URL("../src/db/migrations/", import.meta.url));
    try {
      for (const f of (await readdir(src)).filter((f) => f < "0014")) await copyFile(join(src, f), join(dir, f));
      await migrate(old, { migrationsDir: dir });
      // Rows as the old Inbox wrote them: card.* verbs on bare ids, web links as web:url: edges, and a url on a real edge, which the card must not take over (it would escape the record's visibility).
      await old.query("insert into workspaces(id,name,timezone) values ('ws1','T','UTC')");
      await old.query("insert into cards(workspace_id,id,kind,state,dedupe_key,title,source,created_by) values ('ws1','crd1','draft','open','k:1','Reply','{}','agent:x')");
      await old.query(`insert into actions(workspace_id,id,actor,verb,subject) values ('ws1','a1','agent:x','card.publish','crd1'),
        ('ws1','a2','human:u','card.dismiss','crd1'), ('ws1','a3','agent:x','card.dismissed','crd1'), ('ws1','a4','human:u','tasks.task.created','tasks:task:t1')`);
      await old.query(`insert into entity_links(workspace_id,from_ref,to_ref,kind,meta,created_by,created_at) values
        ('ws1','inbox:card:crd1','web:url:https://b.example/2','related','{"title":null,"url":"https://b.example/2"}','agent:x',now()),
        ('ws1','inbox:card:crd1','web:url:https://a.example/1','source','{"title":"Thread","url":"https://a.example/1"}','agent:x',now() - interval '1 minute'),
        ('ws1','inbox:card:crd1','tasks:task:t1','about','{"title":"T","url":"https://c.example/3"}','agent:x',now() + interval '1 minute')`);
      const feed = (await old.query("select id, xid::text, seq::text, at from actions order by id")).rows;
      await copyFile(join(src, "0014_inbox_operations.sql"), join(dir, "0014_inbox_operations.sql"));
      expect(await migrate(old, { migrationsDir: dir })).toEqual(["0014_inbox_operations.sql"]);
      expect((await old.query("select id, verb, subject from actions order by id")).rows).toEqual([
        { id: "a1", verb: "inbox.card.publish", subject: "inbox:card:crd1" },
        { id: "a2", verb: "inbox.card.dismissed", subject: "inbox:card:crd1" },
        { id: "a3", verb: "inbox.card.dismissed", subject: "inbox:card:crd1" },
        { id: "a4", verb: "tasks.task.created", subject: "tasks:task:t1" },
      ]);
      expect((await old.query("select id, xid::text, seq::text, at from actions order by id")).rows).toEqual(feed);
      expect((await old.query("select web_links from cards where id='crd1'")).rows[0].web_links).toEqual([
        { url: "https://a.example/1", kind: "source", title: "Thread" },
        { url: "https://b.example/2", kind: "related" },
      ]);
      expect((await old.query("select to_ref, meta from entity_links")).rows).toEqual([{ to_ref: "tasks:task:t1", meta: { title: "T" } }]);
    } finally {
      await old.end();
      await db.query("drop database dayline_0014_test");
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("inbox_publish", () => {
  it("creates once, then updates in place by dedupe_key", async () => {
    const ws = await freshWorkspace(db); const { svc: inbox, ...op } = inboxOps(db);
    const a = await op.publish(agent(ws), pub({ dedupe_key: "meeting-prep:evt1" }));
    const b = await op.publish(agent(ws), pub({ dedupe_key: "meeting-prep:evt1", title: "Prep: Acme Q4 review (updated)" }));
    expect(a.created).toBe(true); expect(b.created).toBe(false); expect(b.card_id).toBe(a.card_id); expect(b.version).toBe(2);
    const { cards } = await inbox.list(ws, { view: "all" });
    expect(cards).toHaveLength(1); expect(cards[0]!.title).toContain("updated");
  });

  it("replays an idempotency key without a second write", async () => {
    const ws = await freshWorkspace(db); const { svc: inbox, ...op } = inboxOps(db);
    const input = pub({ dedupe_key: "meeting-prep:evt2", idempotency_key: "idem-0001-abc" });
    const a = await op.publish(agent(ws), input);
    const b = await op.publish(agent(ws), input);
    expect(b).toEqual(a);
    const acts = await db.query("select count(*)::int n from actions where workspace_id=$1 and verb like 'inbox.card.%'", [ws]);
    expect(acts.rows[0].n).toBe(1);
  });

  it("rejects a reused idempotency key with a different body", async () => {
    const ws = await freshWorkspace(db); const { svc: inbox, ...op } = inboxOps(db);
    await op.publish(agent(ws), pub({ dedupe_key: "x:1", idempotency_key: "idem-same-key" }));
    await expect(op.publish(agent(ws), pub({ dedupe_key: "x:2", idempotency_key: "idem-same-key" }))).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("concurrent publishes of one key create exactly one card", async () => {
    const ws = await freshWorkspace(db); const { svc: inbox, ...op } = inboxOps(db);
    await Promise.all(Array.from({ length: 6 }, () => op.publish(agent(ws), pub({ dedupe_key: "race:1" }))));
    const n = await db.query("select count(*)::int n from cards where workspace_id=$1", [ws]);
    expect(n.rows[0].n).toBe(1);
  });

  it("keeps a human's draft edits when the agent republishes", async () => {
    const ws = await freshWorkspace(db); const { svc: inbox, ...op } = inboxOps(db);
    const body = { format: "markdown" as const, content: "Draft reply", editable: { fields: [{ name: "body", label: "Email", type: "markdown" as const, value: "Hi Alex — agent text" }] } };
    const a = await op.publish(agent(ws), pub({ kind: "draft", dedupe_key: "followup:t1", body }));
    await op.editDraft(human(ws), a.card_id, { body: "Hi Alex — my edit" }, 1, "idem-edit-0001");
    await op.publish(agent(ws), pub({ kind: "draft", dedupe_key: "followup:t1", body: { ...body, editable: { fields: [{ ...body.editable.fields[0]!, value: "agent rewrite" }] } } }));
    const card = (await inbox.get(ws, { cardId: a.card_id }))!;
    expect(card.body!.editable!.fields[0]!.value).toBe("Hi Alex — my edit");
  });

  it("a republish with new choices offers those, and keeps the person's pick only while it is still one of them (Codex QA 2026-12-02)", async () => {
    const ws = await freshWorkspace(db); const { svc: inbox, ...op } = inboxOps(db);
    const card = (times: string[]) => pub({ kind: "approval", dedupe_key: "invite:lee", body: { format: "markdown", content: "", editable: { fields: [
      { name: "time", label: "Time", type: "choice" as const, value: times[0]!, options: times.map((t) => ({ value: t, label: t })) }, { name: "note", label: "Note", type: "text" as const, value: "See you" }] } } });
    const a = await op.publish(agent(ws), card(["9:00", "10:00"]));
    await op.editDraft(human(ws), a.card_id, { time: "10:00", note: "Bring the plan" }, 1, "idem-choices-01");
    const fields = async () => (await inbox.get(ws, { cardId: a.card_id }))!.body!.editable!.fields.map((f) => [f.value, f.options?.length]);
    await op.publish(agent(ws), card(["10:00", "11:00", "12:00"]));
    expect(await fields()).toEqual([["10:00", 3], ["Bring the plan", undefined]]);
    await op.editDraft(human(ws), a.card_id, { time: "10:00" }, 3, "idem-choices-02");
    await op.publish(agent(ws), card(["14:00", "15:00"]));
    expect(await fields()).toEqual([["14:00", 2], ["Bring the plan", undefined]]);
  });

  it("a pick-one field takes only its own options, and the approval carries the person's pick (Today's work, slice 3)", async () => {
    const ws = await freshWorkspace(db); let dispatched: Card | null = null;
    const { svc: inbox, ...op } = inboxOps(db, new InboxService(db, async (c) => { dispatched = c; }));
    const options = [{ value: "2026-12-01T15:00:00Z", label: "Tue 1 Dec, 10:00", at: "2026-12-01T15:00:00Z" }, { value: "2026-12-02T19:30:00Z", label: "Wed 2 Dec, 2:30 PM", at: "2026-12-02T19:30:00Z" }];
    const field = { name: "time", label: "Time", type: "choice" as const, value: options[0]!.value, options };
    expect(() => pub({ kind: "approval", dedupe_key: "invite:maya", body: { format: "markdown", content: "", editable: { fields: [{ ...field, value: "never" }] } } })).toThrow(/choice field/);
    const a = await op.publish(agent(ws), pub({
      kind: "approval", dedupe_key: "invite:maya", title: "Pick a time with Maya",
      body: { format: "markdown", content: "", editable: { fields: [field] } },
      on_approve: { session: "new", instruction: "Send Maya the invite at the picked time.", payload_fields: ["time"] },
    }));
    await expect(op.editDraft(human(ws), a.card_id, { time: "2026-12-09T15:00:00Z" }, 1, "idem-choice-bad")).rejects.toMatchObject({ code: "VALIDATION" });
    await op.editDraft(human(ws), a.card_id, { time: options[1]!.value }, 1, "idem-choice-ok");
    await op.act(human(ws), a.card_id, { action: "approve", expected_version: 2, idempotency_key: "idem-choice-approve" });
    expect((dispatched as Card | null)?.body?.editable?.fields[0]?.value).toBe(options[1]!.value);
    void inbox;
  });

  it("suppresses a repeat after dismissal unless reopen is set", async () => {
    const ws = await freshWorkspace(db); const { svc: inbox, ...op } = inboxOps(db);
    const a = await op.publish(agent(ws), pub({ kind: "followup", dedupe_key: "followup:t2" }));
    await op.act(human(ws), a.card_id, { action: "dismiss", expected_version: 1, idempotency_key: "idem-dismiss-1" });
    const again = await op.publish(agent(ws), pub({ kind: "followup", dedupe_key: "followup:t2" }));
    expect(again.suppressed).toBe(true);
    const re = await op.publish(agent(ws), pub({ kind: "followup", dedupe_key: "followup:t2", reopen: true }));
    expect(re.created).toBe(true);
  });
});

describe("approval flow (ADR-019)", () => {
  async function draftWithProposal(op: Omit<ReturnType<typeof inboxOps>, "svc" | "platform">, ws: string, key: string) {
    return op.publish(agent(ws), pub({
      kind: "draft", dedupe_key: key,
      body: { format: "markdown", content: "Reply", editable: { fields: [{ name: "body", label: "Email", type: "markdown", value: "Thanks, Alex" }] } },
      on_approve: { session: "new", instruction: "Send the approved email reply to Alex on thread t3.", payload_fields: ["body"] },
    }));
  }

  it("approve → executing with nonce; publish is refused; only resolve=done completes", async () => {
    const ws = await freshWorkspace(db); let dispatched: Card | null = null;
    const { svc: inbox, ...op } = inboxOps(db, new InboxService(db, async (c) => { dispatched = c; }));
    const a = await draftWithProposal(op, ws, "followup:t3");
    const exec = await op.act(human(ws), a.card_id, { action: "approve", expected_version: 1, idempotency_key: "idem-approve-1" });
    expect(exec.state).toBe("executing"); expect((dispatched as Card | null)?.id).toBe(a.card_id);
    const seen = (await inbox.get(ws, { cardId: a.card_id }))!;
    expect(seen.approval?.nonce).toMatch(/^[0-9a-f]{32}$/);
    await expect(op.publish(agent(ws), pub({ kind: "draft", dedupe_key: "followup:t3" }))).rejects.toMatchObject({ code: "CONFLICT_STATE" });
    await expect(op.update(agent(ws), { card_id: a.card_id, patch: { title: "x" } } as never)).rejects.toMatchObject({ code: "CONFLICT_STATE" });
    const done = await op.update(agent(ws), { card_id: a.card_id, resolve: "done", result: { summary: "sent", links: [] } });
    expect(done.state).toBe("resolved");
    const final = (await inbox.get(ws, { cardId: a.card_id }))!;
    expect(final.resolution).toBe("approved"); expect(final.executionOutcome).toBe("ok");
  });

  it("a double-clicked approve executes once, and a replay of it sends nothing", async () => {
    const ws = await freshWorkspace(db); let n = 0;
    const op = inboxOps(db, new InboxService(db, async () => { n++; }));
    const a = await draftWithProposal(op, ws, "followup:t4");
    const r = await Promise.allSettled([
      op.act(human(ws), a.card_id, { action: "approve", expected_version: 1, idempotency_key: "idem-dbl-click" }),
      op.act(human(ws), a.card_id, { action: "approve", expected_version: 1, idempotency_key: "idem-dbl-click" }),
    ]);
    expect(r.filter((x) => x.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    expect(n).toBe(1);
    // A retried request after the commit (a lost response) gets the same card back and dispatches nothing.
    expect((await op.act(human(ws), a.card_id, { action: "approve", expected_version: 1, idempotency_key: "idem-dbl-click" })).state).toBe("executing");
    expect(n).toBe(1);
  });

  it("only one claimer wins the execution claim", async () => {
    const ws = await freshWorkspace(db); const { svc: inbox, ...op } = inboxOps(db);
    const a = await draftWithProposal(op, ws, "followup:t5");
    await op.act(human(ws), a.card_id, { action: "approve", expected_version: 1, idempotency_key: "idem-claim-1" });
    const claims = await Promise.all([1, 2, 3].map(() => inbox.claimExecution(ws, a.card_id)));
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it("a stale version is refused", async () => {
    const ws = await freshWorkspace(db); const { svc: inbox, ...op } = inboxOps(db);
    const a = await draftWithProposal(op, ws, "followup:t6");
    await op.publish(agent(ws), pub({ kind: "draft", dedupe_key: "followup:t6", title: "changed" }));
    await expect(op.act(human(ws), a.card_id, { action: "approve", expected_version: 1, idempotency_key: "idem-stale-1" })).rejects.toMatchObject({ code: "CONFLICT_STATE" });
  });

  it("the sweep turns a stuck execution into outcome=unknown and retry needs confirmation", async () => {
    const ws = await freshWorkspace(db); const { svc: inbox, ...op } = inboxOps(db);
    const a = await draftWithProposal(op, ws, "followup:t7");
    await op.act(human(ws), a.card_id, { action: "approve", expected_version: 1, idempotency_key: "idem-stuck-1" });
    await db.query("update cards set approved_at = now() - interval '11 minutes' where id=$1", [a.card_id]);
    await inbox.sweep();
    const c = (await inbox.get(ws, { cardId: a.card_id }))!;
    expect(c.state).toBe("open"); expect(c.executionOutcome).toBe("unknown");
    await expect(op.act(human(ws), a.card_id, { action: "retry", expected_version: c.version, idempotency_key: "idem-retry-1" })).rejects.toMatchObject({ code: "VALIDATION" });
    const again = await op.act(human(ws), a.card_id, { action: "retry", expected_version: c.version, confirm_checked: true, idempotency_key: "idem-retry-2" });
    expect(again.state).toBe("executing");
  });
});

describe("card links (architecture §12.3)", () => {
  it("keeps web links on the card in the order given, replaced on republish, never in entity_links", async () => {
    const ws = await freshWorkspace(db); const { svc: inbox, ...op } = inboxOps(db);
    const thread = { url: "https://mail.example/t/2", kind: "source", title: "Thread" };
    const doc = { url: "https://docs.example/a", kind: "related" };
    // A repeated url and kind is kept once (QA review L1: the old entity_links key did the same).
    const a = await op.publish(agent(ws), pub({ dedupe_key: "links:1", links: [thread, doc, thread] }));
    expect((await inbox.get(ws, { cardId: a.card_id }))!.links).toEqual([thread, doc]);
    await op.publish(agent(ws), pub({ dedupe_key: "links:1", links: [doc] }));
    expect((await inbox.get(ws, { cardId: a.card_id }))!.links).toEqual([doc]);
    expect((await db.query("select count(*)::int n from entity_links where workspace_id=$1", [ws])).rows[0].n).toBe(0);
  });
});

describe("sweep", () => {
  it("wakes snoozed cards and expires old ones", async () => {
    const ws = await freshWorkspace(db); const { svc: inbox, ...op } = inboxOps(db);
    const a = await op.publish(agent(ws), pub({ kind: "report", dedupe_key: "rep:1" }));
    await op.act(human(ws), a.card_id, { action: "snooze", expected_version: 1, until: new Date(Date.now() + 60_000).toISOString(), idempotency_key: "idem-snooze-1" });
    await db.query("update cards set snoozed_until = now() - interval '1 second' where id=$1", [a.card_id]);
    const b = await op.publish(agent(ws), pub({ kind: "alert", dedupe_key: "al:1", expires_at: new Date(Date.now() + 60_000).toISOString() }));
    await db.query("update cards set expires_at = now() - interval '1 second' where id=$1", [b.card_id]);
    await inbox.sweep();
    expect((await inbox.get(ws, { cardId: a.card_id }))!.state).toBe("open");
    const exp = (await inbox.get(ws, { cardId: b.card_id }))!;
    expect(exp.state).toBe("resolved"); expect(exp.resolution).toBe("expired");
  });

  it("a report keeps when it was written through snooze and wake; a republish moves it (unslop follow-up, 2026-11-30)", async () => {
    const ws = await freshWorkspace(db); const { svc: inbox, ...op } = inboxOps(db);
    const a = await op.publish(agent(ws), pub({ kind: "report", dedupe_key: "rep:written" }));
    const ref = `inbox:card:${a.card_id}`;
    const hourAgo = (await db.query<{ at: string }>("update actions set at = now() - interval '1 hour' where workspace_id=$1 and subject=$2 returning at", [ws, ref])).rows[0]!.at;
    await op.act(human(ws), a.card_id, { action: "snooze", expected_version: 1, until: new Date(Date.now() + 60_000).toISOString(), idempotency_key: "idem-snooze-w" });
    await db.query("update cards set snoozed_until = now() - interval '1 second' where id=$1", [a.card_id]);
    await inbox.sweep();
    const woken = (await inbox.get(ws, { cardId: a.card_id }))!;
    expect(woken.state).toBe("open");
    expect(woken.writtenAt).toBe(hourAgo);
    await op.publish(agent(ws), pub({ kind: "report", dedupe_key: "rep:written", title: "Pipeline this week (new figures)" }));
    expect(Date.parse((await inbox.get(ws, { cardId: a.card_id }))!.writtenAt!)).toBeGreaterThan(Date.parse(hourAgo));
    // Other kinds carry no written time.
    const d = await op.publish(agent(ws), pub({ kind: "alert", dedupe_key: "al:written" }));
    expect((await inbox.get(ws, { cardId: d.card_id }))!.writtenAt).toBeNull();
  });
});

describe("list: kind filter and keyset pagination", () => {
  it("filters by one or more kinds", async () => {
    const ws = await freshWorkspace(db); const { svc: inbox, ...op } = inboxOps(db);
    await op.publish(agent(ws), pub({ kind: "draft", dedupe_key: "k:draft" }));
    await op.publish(agent(ws), pub({ kind: "alert", dedupe_key: "k:alert" }));
    await op.publish(agent(ws), pub({ kind: "report", dedupe_key: "k:report" }));
    const drafts = await inbox.list(ws, { view: "all", kinds: ["draft"] });
    expect(drafts.cards.map((c) => c.kind)).toEqual(["draft"]);
    const both = await inbox.list(ws, { view: "all", kinds: ["draft", "report"] });
    expect(both.cards.map((c) => c.kind).sort()).toEqual(["draft", "report"]);
  });

  it("paginates cleanly across ties in priority, due_at, and updated_at with no skips or repeats", async () => {
    const ws = await freshWorkspace(db); const { svc: inbox, ...op } = inboxOps(db);
    const dueEarly = "2026-12-01T10:00:00.000Z";
    const dueLate = "2026-12-02T10:00:00.000Z";
    const specs: Array<{ key: string; priority: "urgent" | "high" | "normal"; due_at?: string }> = [
      { key: "p:u1", priority: "urgent", due_at: dueEarly },
      { key: "p:u2", priority: "urgent", due_at: dueEarly }, // same priority + due_at + updated_at
      { key: "p:u3", priority: "urgent" },                   // same priority, null due_at
      { key: "p:h1", priority: "high", due_at: dueEarly },
      { key: "p:h2", priority: "high", due_at: dueEarly },   // tie on high + dueEarly
      { key: "p:h3", priority: "high", due_at: dueLate },
      { key: "p:h4", priority: "high" },                     // null due_at tie #1
      { key: "p:h5", priority: "high" },                     // null due_at tie #2
      { key: "p:n1", priority: "normal" },
    ];
    const ids: string[] = [];
    for (const s of specs) {
      const r = await op.publish(agent(ws), pub({ kind: "followup", dedupe_key: s.key, priority: s.priority, due_at: s.due_at }));
      ids.push(r.card_id);
    }
    // Force exact updated_at ties across several rows so the id tie-breaker is exercised.
    await db.query("update cards set updated_at = '2026-11-28T12:00:00.123456Z' where workspace_id=$1 and id = any($2::text[])", [ws, [ids[0], ids[1], ids[3], ids[4], ids[6], ids[7]]]);

    const full = await inbox.list(ws, { view: "all", limit: 50 });
    expect(full.nextCursor).toBeNull();
    expect(full.cards).toHaveLength(specs.length);

    const paged: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await inbox.list(ws, { view: "all", limit: 2, cursor });
      paged.push(...page.cards.map((c) => c.id));
      cursor = page.nextCursor ?? undefined;
      pages++;
    } while (cursor);

    expect(pages).toBe(5);
    expect(paged).toEqual(full.cards.map((c) => c.id));
    expect(new Set(paged).size).toBe(specs.length);
  });

  it("paginates archive view across resolved_at ties and rejects invalid cursors", async () => {
    const ws = await freshWorkspace(db); const { svc: inbox, ...op } = inboxOps(db);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await op.publish(agent(ws), pub({ kind: "report", dedupe_key: `arch:${i}` }));
      await op.act(human(ws), r.card_id, { action: "done", expected_version: 1, idempotency_key: `idem-arch-${i}` });
      ids.push(r.card_id);
    }
    await db.query("update cards set resolved_at = '2026-11-28T15:00:00.654321Z' where workspace_id=$1 and id = any($2::text[])", [ws, [ids[0], ids[1], ids[2]]]);

    const full = await inbox.list(ws, { view: "archive", limit: 50 });
    const paged: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await inbox.list(ws, { view: "archive", limit: 2, cursor });
      paged.push(...page.cards.map((c) => c.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);

    expect(paged).toEqual(full.cards.map((c) => c.id));
    await expect(inbox.list(ws, { view: "all", cursor: "not-valid-base64" })).rejects.toMatchObject({ code: "VALIDATION" });
    const livePage = await inbox.list(ws, { view: "archive", limit: 1 });
    await expect(inbox.list(ws, { view: "all", cursor: livePage.nextCursor! })).rejects.toMatchObject({ code: "VALIDATION" });
  });
});
