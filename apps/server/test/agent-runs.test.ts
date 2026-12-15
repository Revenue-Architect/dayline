import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { InboxPublishInput, type RuntimeAdapter, type RuntimeEvent, type StreamEvent, type Task } from "@dayline/contracts";
import { freshWorkspace, inboxOps, testDb } from "./helpers.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { createPlatform } from "../src/modules/index.js";
import { RealtimeHub } from "../src/core/realtime.js";
import { Notifier } from "../src/core/notify.js";
import { SecretBox } from "../src/core/secrets.js";
import { AppError } from "../src/core/errors.js";
import { Waker } from "../src/runtime/wake.js";
import { RuntimeSupervisor } from "../src/runtime/supervisor.js";
import type { Platform } from "../src/core/platform.js";
import type { RuntimeRegistry } from "../src/runtime/registry.js";
import type { Db } from "../src/db/pool.js";

/** What the agent is doing for a person's changes (ADR-060), through the real Waker, operations and database. */
let db: Db;
beforeAll(async () => { db = await testDb(); });

const human = (ws: string) => ({ workspaceId: ws, actor: "human:usr_test", role: "owner" as const });
const agent = (ws: string) => ({ workspaceId: ws, actor: "agent:rtc_t/talon", role: "agent" as const });
const WINDOW = 250, GAP = 60; // a window long enough that the first read of a new task comes before it, on a busy machine too
const wait = (ms = 500) => new Promise((r) => setTimeout(r, ms));
const wakers: Waker[] = [];
afterEach(() => { for (const w of wakers.splice(0)) w.stop(); });

async function setup(o: { trackable?: boolean } = {}) {
  const ws = await freshWorkspace(db);
  const rt = { state: "up" as string, woken: 0, fail: null as Error | null, session: "chat-1", during: async () => {} };
  const runtimes = { get: () => ({ get health() { return { state: rt.state }; }, adapter: { wake: async () => { await rt.during(); if (rt.fail) throw rt.fail; rt.woken++; return o.trackable === false ? undefined : { session: rt.session }; } } }) } as unknown as RuntimeRegistry;
  const hub = new RealtimeHub();
  const seen: Extract<StreamEvent, { type: "agent.run" }>["data"][] = [];
  hub.subscribe([ws], (_id, ev) => { if (ev.type === "agent.run") seen.push(ev.data); });
  const waker = new Waker(db, runtimes, WINDOW, hub, GAP); wakers.push(waker);
  const inbox = new InboxService(db);
  const platform: Platform = createPlatform(db, inbox, (w, module, change, actor) => void waker.consider(w, module, change.verb, actor, change.ref));
  const run = <T>(who: ReturnType<typeof human> | ReturnType<typeof agent>, name: string, input: unknown) => platform.runner.run<T>(who, name, input);
  const give = async (title = "Prepare the call") => (await run<{ task: Task }>(human(ws), "tasks_create", { title, assignee: "agent" })).task;
  const stateOf = async (id: string) => (await run<{ tasks: Task[] }>(human(ws), "tasks_list", { assignee: "agent" })).tasks.find((t) => t.id === id)?.agent;
  return { ws, rt, waker, seen, run, give, stateOf, platform, op: inboxOps(db, inbox) };
}

describe("a task given to the agent", () => {
  it("starts it with no setting, says working while it runs, and done with the time and the card", async () => {
    const { ws, rt, waker, seen, run, give, stateOf, op } = await setup();
    const t = await give();
    expect(await stateOf(t.id)).toEqual({ state: "waiting", seconds: null, cardId: null });
    await wait();
    expect(rt.woken).toBe(1);
    expect(seen).toEqual([{ state: "working", refs: [t.ref], finished: [] }]);
    waker.onTurn(ws, "chat-1", "started");
    expect((await stateOf(t.id))!.state).toBe("working");
    await run(agent(ws), "tasks_update", { task_id: t.id, expected_version: t.version, status: "done" });
    const card = await op.publish(agent(ws), InboxPublishInput.parse({ dedupe_key: `task-done:${t.id}`, kind: "report", title: "Call prep" }));
    waker.onTurn(ws, "chat-1", "ended", "ok");
    await wait();
    expect(seen.at(-1)).toEqual({ state: "ended", refs: [t.ref], finished: [{ ref: t.ref, title: "Prepare the call", at: expect.any(String), cardId: card.card_id }] });
    const done = (await run<{ tasks: Task[] }>(human(ws), "tasks_list", { status: "done" })).tasks[0]!.agent!;
    expect(done).toMatchObject({ state: "done", cardId: card.card_id });
    expect(done.seconds).toBeGreaterThanOrEqual(0);
    // The agent reads its own tasks without it.
    expect((await run<{ tasks: Task[] }>(agent(ws), "tasks_list", { assignee: "agent" })).tasks[0]!.agent).toBeUndefined();
  });

  it("an Undo inside the window starts nothing", async () => {
    const { ws, rt, run, give } = await setup();
    const t = await give();
    await run(human(ws), "tasks_delete", { task_id: t.id, expected_version: t.version });
    await wait();
    expect(rt.woken).toBe(0);
  });

  it("stops when the run fails, and Try again starts it once more", async () => {
    const { ws, rt, waker, run, give, stateOf } = await setup();
    const t = await give();
    await wait();
    waker.onTurn(ws, "chat-1", "started");
    waker.onTurn(ws, "chat-1", "ended", "error");
    await expect.poll(async () => (await stateOf(t.id))!.state, { timeout: 2000 }).toBe("stopped");
    await run(human(ws), "tasks_start_agent", { task_id: t.id });
    expect((await stateOf(t.id))!.state).toBe("waiting");
    await wait();
    expect(rt.woken).toBe(2);
    await expect(run(agent(ws), "tasks_start_agent", { task_id: t.id })).rejects.toThrow();
  });

  it("pauses when the run ended and the agent left it open with a note, and stops when it never touched it", async () => {
    const { ws, waker, seen, run, give, stateOf } = await setup();
    const a = await give("Long research"); const b = await give("Forgotten");
    await wait();
    waker.onTurn(ws, "chat-1", "started");
    await run(agent(ws), "tasks_update", { task_id: a.id, expected_version: a.version, notes: "Got to part two." });
    waker.onTurn(ws, "chat-1", "ended", "ok");
    await expect.poll(() => seen.some((e) => e.state === "ended"), { timeout: 2000 }).toBe(true);
    expect((await stateOf(a.id))!.state).toBe("paused");
    expect((await stateOf(b.id))!.state).toBe("stopped");
  });

  it("a handover made while the agent is offline waits, and starts when it is back, once", async () => {
    const { ws, rt, waker, seen, give, stateOf } = await setup();
    rt.state = "down";
    const t = await give();
    await wait();
    expect(rt.woken).toBe(0);
    expect(seen).toEqual([{ state: "offline", refs: [t.ref], finished: [] }]);
    expect((await stateOf(t.id))!.state).toBe("waiting");
    rt.state = "up";
    await waker.recover(ws);
    await wait();
    expect(rt.woken).toBe(1);
    waker.onTurn(ws, "chat-1", "started"); waker.onTurn(ws, "chat-1", "ended", "ok");
    await expect.poll(() => seen.some((e) => e.state === "ended"), { timeout: 2000 }).toBe(true);
    await waker.recover(ws); // the run covered it: nothing more to start
    await wait();
    expect(rt.woken).toBe(1);
  });

  it("a refused start reads as stopped, not as working for ever", async () => {
    const { rt, give, stateOf } = await setup();
    rt.fail = new Error("refused");
    const t = await give();
    await wait();
    expect((await stateOf(t.id))!.state).toBe("stopped");
  });

  it("a start that never reached the agent is kept for when it is back; one that may have arrived is said, not sent twice", async () => {
    const { ws, rt, waker, seen, give, stateOf } = await setup();
    const unreachable = (code: string | null) => new AppError("RUNTIME_UNAVAILABLE", "Talon is not reachable", { cause: "TypeError: fetch failed", code }, true);
    rt.fail = unreachable("ECONNREFUSED");
    const t = await give();
    await expect.poll(() => seen.some((e) => e.state === "offline"), { timeout: 2500 }).toBe(true);
    expect((await stateOf(t.id))!.state).toBe("waiting");
    rt.fail = null; // back before any health check saw it gone: nothing calls `recover`
    await expect.poll(() => rt.woken, { timeout: 2500 }).toBe(1);
    waker.onTurn(ws, "chat-1", "started"); waker.onTurn(ws, "chat-1", "ended", "ok");
    await expect.poll(() => seen.some((e) => e.state === "ended"), { timeout: 2500 }).toBe(true);
    rt.fail = unreachable("ECONNRESET"); // it may have arrived before the connection dropped
    const late = await give("Late");
    await expect.poll(async () => (await stateOf(late.id))!.state, { timeout: 2500 }).toBe("stopped");
  });

  it("a stream that came back while the start was being sent doesn't hold up the next handover", async () => {
    const { ws, rt, waker, give, stateOf } = await setup();
    rt.during = async () => { rt.during = async () => {}; waker.onTurn(ws, "chat-1", "started"); waker.onReconnect(ws); }; // the turn came and went before the reply
    const t = await give();
    await wait();
    expect((await stateOf(t.id))!.state).toBe("held");
    await give("Next");
    await wait();
    expect(rt.woken).toBe(2);
  });

  it("the agent coming back as a handover starts doesn't start it twice", async () => {
    const { ws, rt, waker, give } = await setup();
    rt.during = async () => { rt.during = async () => {}; waker["lanes"].get(ws)!.refs.add(t.ref); }; // what `recover` adds when it reads before the run is written
    const t = await give();
    await wait();
    waker.onTurn(ws, "chat-1", "started"); waker.onTurn(ws, "chat-1", "ended", "ok"); // ended with the task still open
    await wait();
    expect(rt.woken).toBe(1);
  });

  it("deleted inside the window and restored after it, a handover still starts", async () => {
    const { ws, rt, run, give, stateOf } = await setup();
    const t = await give();
    const gone = (await run<{ task: Task }>(human(ws), "tasks_delete", { task_id: t.id, expected_version: t.version })).task;
    await wait();
    expect(rt.woken).toBe(0);
    await run(human(ws), "tasks_restore", { task_id: t.id, expected_version: gone.version });
    await wait();
    expect(rt.woken).toBe(1);
    expect((await stateOf(t.id))!.state).toBe("working");
  });

  it("a handover during a run waits for the next one, and an end from the turn before ours is not ours", async () => {
    const { ws, rt, waker, give, stateOf } = await setup();
    const a = await give("First");
    await wait();
    waker.onTurn(ws, "chat-1", "ended", "ok"); // the conversation was busy: this end is an earlier turn's
    waker.onTurn(ws, "other-chat", "started"); waker.onTurn(ws, "other-chat", "ended", "ok");
    await wait(30);
    expect((await stateOf(a.id))!.state).toBe("working");
    const b = await give("Second");
    await wait();
    expect(rt.woken).toBe(1);
    expect((await stateOf(b.id))!.state).toBe("waiting");
    waker.onTurn(ws, "chat-1", "started"); waker.onTurn(ws, "chat-1", "ended", "ok");
    await wait();
    expect(rt.woken).toBe(2);
    expect((await stateOf(b.id))!.state).toBe("working");
  });

  it("after the stream comes back a live run goes on when it is replayed, and is over when it isn't", async () => {
    const { ws, waker, give, stateOf } = await setup();
    const t = await give();
    await wait();
    waker.onTurn(ws, "chat-1", "started");
    waker.onReconnect(ws); waker.onTurn(ws, "chat-1", "started");
    await wait(GAP + 30);
    expect((await stateOf(t.id))!.state).toBe("working");
    waker.onReconnect(ws);
    await wait(GAP + 40);
    expect((await stateOf(t.id))!.state).toBe("held"); // nobody saw how it ended
  });

  it("a restart closes the run it can't follow; a task the agent gave itself isn't waiting on anyone", async () => {
    const { ws, waker, run, give, stateOf } = await setup();
    const t = await give();
    await wait();
    await waker.closeStale();
    expect((await stateOf(t.id))!.state).toBe("stopped");
    const own = (await run<{ task: Task }>(agent(ws), "tasks_create", { title: "My own", assignee: "agent" })).task;
    await wait();
    expect((await stateOf(own.id))!.state).toBe("held");
  });
});

describe("what a run made, and who hears about it", () => {
  it("a task opened again after its result was put away gets a new result card (Codex QA 2026-12-02)", async () => {
    const { ws, run, give, op } = await setup();
    const t = await give("Compare venues");
    const card = { dedupe_key: `task-done:${t.id}`, kind: "report", title: "Three venues" };
    const v1 = (await run<{ task: Task }>(agent(ws), "tasks_update", { task_id: t.id, expected_version: t.version, status: "done" })).task;
    const first = await op.publish(agent(ws), InboxPublishInput.parse(card));
    await op.act(human(ws), first.card_id, { action: "done", expected_version: 1, idempotency_key: "result-done-01" });
    expect((await op.publish(agent(ws), InboxPublishInput.parse(card))).suppressed).toBe(true); // the same finish, said twice
    const open = (await run<{ task: Task }>(human(ws), "tasks_update", { task_id: t.id, expected_version: v1.version, status: "open" })).task;
    await run(agent(ws), "tasks_update", { task_id: t.id, expected_version: open.version, status: "done" });
    const second = await op.publish(agent(ws), InboxPublishInput.parse(card));
    expect(second).toMatchObject({ created: true });
    expect((await run<{ tasks: Task[] }>(human(ws), "tasks_list", { status: "done" })).tasks[0]!.agent!.cardId).toBe(second.card_id);
  });

  it("keeps what the agent linked to a note during its run", async () => {
    const { ws, waker, seen, run } = await setup();
    await db.query("insert into workspace_modules(workspace_id,module_id,enabled,config) values ($1,'notes',true,'{\"wake\":true}')", [ws]);
    const note = (await run<{ note: { ref: string } }>(human(ws), "notes_create", { title: "Call", body: "Send the quote" })).note;
    await wait();
    waker.onTurn(ws, "chat-1", "started");
    const t = (await run<{ task: Task }>(agent(ws), "tasks_create", { title: "Send the quote", links: [{ ref: note.ref, kind: "source" }] })).task;
    waker.onTurn(ws, "chat-1", "ended", "ok");
    await expect.poll(() => seen.some((e) => e.state === "ended"), { timeout: 2000 }).toBe(true);
    const r = (await db.query<{ status: string; made: Record<string, string[]> }>("select status, made from agent_runs where workspace_id=$1", [ws])).rows;
    expect(r).toEqual([{ status: "ok", made: { [note.ref]: [t.ref] } }]);
  });

  it("persists per-run usage once on agent_runs even when two watches share a run, and leaves usage null when omitted", async () => {
    const { ws, rt, waker, seen, give } = await setup();
    await db.query(
      `insert into watches(workspace_id, id, watch_key, title, source, config, state, revision)
       values ($1, 'wat_u1', 'wk_u1', 'Watch one', 'local', '{"subject":"s1","condition":"c1"}'::jsonb, 'active', 1),
              ($1, 'wat_u2', 'wk_u2', 'Watch two', 'local', '{"subject":"s2","condition":"c2"}'::jsonb, 'active', 1)`,
      [ws],
    );
    await db.query(
      `insert into watch_work(workspace_id, id, watch_id, revision, reason, status)
       values ($1, 'wrk_u1', 'wat_u1', 1, 'due', 'pending'),
              ($1, 'wrk_u2', 'wat_u2', 1, 'due', 'pending')`,
      [ws],
    );

    await waker.checks(ws);
    await wait();
    expect(rt.woken).toBe(1);

    const usage = { inputTokens: 420, cachedInputTokens: 180, outputTokens: 95 };
    let emit!: (e: RuntimeEvent) => void;
    const adapter = {
      type: "talon",
      subscribe: (h: (e: RuntimeEvent) => void) => { emit = h; return () => {}; },
      connect: async () => ({ detectedVersion: "1" }),
      health: async () => ({ state: "up" as const, latencyMs: 1, version: "1" }),
      describe: async () => [],
      close: async () => {},
    } as unknown as RuntimeAdapter;
    const sup = new RuntimeSupervisor(
      ws,
      "rtc_1",
      adapter,
      db,
      new RealtimeHub(),
      (w, ref, status, u) => waker.onTurn(w, ref, "ended", status, u),
      { turnStarted: (w, s) => waker.onTurn(w, s, "started") },
    );
    await sup.start();
    try {
      emit({ t: "turn.started", session: "chat-1", turn: null });
      emit({ t: "turn.ended", session: "chat-1", turn: null, status: "ok", usage });
      await expect.poll(() => seen.filter((e) => e.state === "ended").length, { timeout: 2000 }).toBe(1);
    } finally {
      await sup.stop();
    }

    const sharedRuns = (
      await db.query<{ id: string; refs: string[]; status: string; usage: Record<string, number> | null }>(
        "select id, refs, status, usage from agent_runs where workspace_id=$1 order by started_at",
        [ws],
      )
    ).rows;
    expect(sharedRuns).toHaveLength(1);
    expect(sharedRuns[0]!.refs).toEqual(["workspace:check:wrk_u1", "workspace:check:wrk_u2"]);
    expect(sharedRuns[0]!.status).toBe("ok");
    expect(sharedRuns[0]!.usage).toEqual(usage);

    const watchTurns = (
      await db.query<{ id: string; turns: number }>("select id, turns from watches where workspace_id=$1 order by id", [ws])
    ).rows;
    expect(watchTurns).toEqual([
      { id: "wat_u1", turns: 1 },
      { id: "wat_u2", turns: 1 },
    ]);

    // Subsequent run where Talon omits usage settles cleanly with usage = null.
    await give("No usage reported");
    await wait();
    expect(rt.woken).toBe(2);
    waker.onTurn(ws, "chat-1", "started");
    waker.onTurn(ws, "chat-1", "ended", "ok");
    await expect.poll(() => seen.filter((e) => e.state === "ended").length, { timeout: 2000 }).toBe(2);

    const allRuns = (
      await db.query<{ status: string; usage: Record<string, number> | null }>(
        "select status, usage from agent_runs where workspace_id=$1 order by started_at",
        [ws],
      )
    ).rows;
    expect(allRuns).toEqual([
      { status: "ok", usage },
      { status: "ok", usage: null },
    ]);
  });

  it("pushes the result of a task the person handed over, once; not the agent's own task, nor an old report", async () => {
    const { ws, run, give } = await setup();
    const sent: { title: string; body: string; url: string; quietIfOpen?: boolean; actions: { action: string }[] }[] = [];
    const inbox = new InboxService(db);
    const notifier = new Notifier(db, new SecretBox(randomBytes(32).toString("base64")), "http://127.0.0.1:5173", async (_s, p) => { sent.push(JSON.parse(p)); });
    inbox.onChange((c) => void notifier.consider(c));
    const op = inboxOps(db, inbox);
    const u = (await db.query<{ id: string }>("insert into users(id,email,name) values ('usr_h','h@example.test','H') returning id")).rows[0]!.id;
    await db.query("insert into memberships(workspace_id,user_id,role) values ($1,$2,'owner')", [ws, u]);
    await db.query("insert into push_subscriptions(workspace_id,id,user_id,endpoint,keys) values ($1,'psb_h',$2,'https://push.example.test/h','{}')", [ws, u]);
    const said: string[] = [];
    notifier.onFinished = (_ws, f) => said.push(f.title);
    const t = await give("Compare venues");
    const card = await op.publish(agent(ws), InboxPublishInput.parse({ dedupe_key: `task-done:${t.id}`, kind: "report", title: "Three venues" }));
    await wait(150);
    expect(sent).toEqual([]); // the report is there, the task isn't done yet
    const done = (await run<{ task: Task }>(agent(ws), "tasks_update", { task_id: t.id, expected_version: t.version, status: "done" })).task;
    const sweep = async () => { for (const r of await notifier.pending()) if (r.workspaceId === ws) await notifier.consider((await inbox.get(ws, { cardId: r.id }))!); };
    await sweep(); await sweep();
    expect(sent).toEqual([expect.objectContaining({ title: "Your agent finished", body: "Compare venues", url: `/inbox?view=ready&card=${card.card_id}`, quietIfOpen: true, actions: [{ action: "open", title: "Open" }] })]);
    const finish = async (who: ReturnType<typeof human> | ReturnType<typeof agent>, x: Task) => {
      await run(who, "tasks_update", { task_id: x.id, expected_version: x.version, status: "done" });
      return (await op.publish(agent(ws), InboxPublishInput.parse({ dedupe_key: `task-done:${x.id}`, kind: "report", title: `About ${x.title}` }))).card_id;
    };
    await finish(agent(ws), (await run<{ task: Task }>(agent(ws), "tasks_create", { title: "My own", assignee: "agent" })).task);
    await finish(human(ws), await give("Ticked by the person"));
    await wait(150);
    await sweep();
    expect(sent).toHaveLength(1);
    expect((await notifier.pending()).map((x) => x.id)).not.toContain(card.card_id);
    // Opened and done again, with the same report updated: told again, once.
    const open = (await run<{ task: Task }>(human(ws), "tasks_update", { task_id: t.id, expected_version: done.version, status: "open" })).task;
    expect(await finish(agent(ws), open)).toBe(card.card_id);
    await wait(150);
    await sweep();
    expect(sent.map((x) => x.body)).toEqual(["Compare venues", "Compare venues"]);
    expect(said).toEqual(["Compare venues", "Compare venues"]);
  });
});
