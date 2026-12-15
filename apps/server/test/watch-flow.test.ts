import { beforeAll, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { WatchItem, WorkspacePendingResult } from "@dayline/contracts";
import { freshWorkspace, inboxOps, testDb } from "./helpers.js";
import type { Db } from "../src/db/pool.js";
import { Waker } from "../src/runtime/wake.js";
import type { RuntimeRegistry } from "../src/runtime/registry.js";
import { WatchChecks } from "../src/modules/workspace/checks.js";
import { watchReader } from "../src/modules/workspace/watch-read.js";
import { SecretBox } from "../src/core/secrets.js";
import { startDemoMcpApp } from "../scripts/demo-mcp-app.js";
import { McpApps, type CountWatchRequest, type WatchRequestKind } from "../src/core/mcp-apps.js";
import { registerWatchHooks } from "../src/http/routes/watch-hooks.js";
import type { Env, Deps } from "../src/http/context.js";

let db: Db;
beforeAll(async () => { db = await testDb(); });

async function setup(source = "mcp", delivery = "webhook", deadline?: string) {
  const ws = await freshWorkspace(db);
  const human = { workspaceId: ws, actor: "human:u", role: "owner" as const };
  const agent = { workspaceId: ws, actor: "agent:r/talon", role: "agent" as const };
  const op = inboxOps(db);
  const wake = vi.fn(async (_text: string) => ({session:"watch-chat"}));
  const rt = { get: () => ({health:{ state:"up" }, adapter: {wake}}) } as unknown as RuntimeRegistry;
  const waker = new Waker(db,rt,10);
  const messages: Record<string,unknown>[] = [];
  const read = vi.fn(async (_ws, _server, _cfg, _args, count) => { count(); return { messages, cursor:"c" }; });
  let now = Date.now()+1000;
  const checks = new WatchChecks(db,op.svc,watchReader({watchRead:read} as unknown as McpApps, {read:vi.fn()}),w=>waker.checks(w),()=>now);
  op.svc.refreshWatch = checks.refresh.bind(checks);
  const run = op.platform.runner.run.bind(op.platform.runner);
  const {watch} = await run<{watch:WatchItem}>(human,"watch_upsert",{source,title:"Alex's proposal",
    config:{ serverId:"a",tool:"read_thread",subject:"42",condition:"Prepare the reply",aliases:["user@test"],delivery,deadline }});
  const event = (id:string) => checks.event(ws,watch.id,id,"42","reply");
  const pending = async () => (await run<WorkspacePendingResult>(agent,"workspace_pending",{})).items;
  return {ws, human,agent,op,run,waker,wake,messages,read,checks,watch,event,pending,
    advance:(ms:number)=> {now+=ms;}, tick:()=>checks.sweep(ws)};
}

describe("a watch without a full heartbeat",()=>{
  it("accepts a scoped callback once and runs an event automation without a provider read",async()=>{
    const {checks,watch,human,run,wake,tick,read,waker,pending}=await setup("local");
    const app=new Hono<Env>(), group=new Hono<Env>();
    group.use("*",async(c,next)=>{c.set("scope",human); await next();});
    registerWatchHooks(app,group,{db,publicUrl:"https://example.test",watchHooks:{key:"synthetic",event:checks.event.bind(checks),flush:tick}} as unknown as Deps);
    app.route("/w",group);
    const listWebhook = async () => (await run<{ watches: WatchItem[] }>(human, "watch_list", {})).watches.find((w) => w.id === watch.id)?.webhook;
    const hook = await (await app.request("/w/watches/"+watch.id+"/hook")).json() as {token:string;url:string};
    const send=(token:string,subject="42")=>app.request(hook.url,{method:"POST",headers:{authorization:"Bearer "+token},body:JSON.stringify({id:"a",event:"reply",subject})});
    await tick();
    expect(wake).not.toHaveBeenCalled();
    expect(await listWebhook()).toEqual({ deliveries: 0, firstReceivedAt: null, lastReceivedAt: null });
    expect((await send("other")).status).toBe(401);
    expect(await (await send(hook.token,"wrong")).json()).toEqual({accepted:false});
    expect(await listWebhook()).toEqual({ deliveries: 0, firstReceivedAt: null, lastReceivedAt: null });
    expect(await (await send(hook.token)).json()).toEqual({accepted:true});
    const afterFirst = await listWebhook();
    expect(afterFirst?.deliveries).toBe(1);
    expect(afterFirst?.firstReceivedAt).toBeTruthy();
    expect(afterFirst?.lastReceivedAt).toBe(afterFirst?.firstReceivedAt);
    expect(await (await send(hook.token)).json()).toEqual({accepted:false});
    expect(await listWebhook()).toEqual(afterFirst);
    await vi.waitFor(()=>expect(wake).toHaveBeenCalledTimes(1));
    expect((await pending())[0]?.reason).toBe("Webhook received");
    expect(read).not.toHaveBeenCalled();
    waker.stop();
  });

  it("external webhook watch with mode deadline runs baseline read immediately and makes 0 idle reads afterward", async () => {
    const ws = await freshWorkspace(db);
    const human = { workspaceId: ws, actor: "human:u", role: "owner" as const };
    const op = inboxOps(db);
    const wake = vi.fn(async (_text: string) => ({ session: "watch-chat" }));
    const rt = { get: () => ({ health: { state: "up" }, adapter: { wake } }) } as unknown as RuntimeRegistry;
    const waker = new Waker(db, rt, 10);
    const messages: Record<string, unknown>[] = [];
    const read = vi.fn(async (_ws, _server, _cfg, _args, count) => { count(); return { messages, cursor: "c" }; });
    let now = Date.now() + 1_000;
    const checks = new WatchChecks(db, op.svc, watchReader({ watchRead: read } as unknown as McpApps, { read: vi.fn() }), (w) => waker.checks(w), () => now);
    const run = op.platform.runner.run.bind(op.platform.runner);
    const deadline = new Date(now + 48 * 3_600_000).toISOString();
    const { watch } = await run<{ watch: WatchItem }>(human, "watch_upsert", {
      source: "mcp",
      title: "Deadline webhook thread",
      config: { serverId: "a", tool: "read_thread", subject: "42", condition: "Follow up if no reply", delivery: "webhook", mode: "deadline", deadline },
    });

    expect(Date.parse(watch.nextCheckAt!)).toBeLessThan(Date.parse(deadline));
    await checks.sweep(ws);
    expect(read).toHaveBeenCalledTimes(1);
    expect(wake).not.toHaveBeenCalled();

    // Advance hours before the deadline with no webhook events -> 0 idle reads.
    now += 3_600_000;
    await checks.sweep(ws);
    now += 12 * 3_600_000;
    await checks.sweep(ws);
    expect(read).toHaveBeenCalledTimes(1);
    expect(wake).not.toHaveBeenCalled();

    const beforeEvent = (await run<{ watches: WatchItem[] }>(human, "watch_list", {})).watches.find((w) => w.id === watch.id);
    expect(beforeEvent?.webhook).toEqual({ deliveries: 0, firstReceivedAt: null, lastReceivedAt: null });

    expect(await checks.event(ws, watch.id, "evt-1", "42", "reply")).toBe(true);
    expect(await checks.event(ws, watch.id, "evt-1", "42", "reply")).toBe(false);
    await checks.sweep(ws);
    expect(read).toHaveBeenCalledTimes(2);

    const afterEvent = (await run<{ watches: WatchItem[] }>(human, "watch_list", {})).watches.find((w) => w.id === watch.id);
    expect(afterEvent?.webhook?.deliveries).toBe(1);
    expect(afterEvent?.webhook?.firstReceivedAt).toBeTruthy();
    expect(afterEvent?.webhook?.lastReceivedAt).toBe(afterEvent?.webhook?.firstReceivedAt);
    waker.stop();
  });

  it("doesn't poll an event source, excludes sent and automated replies and ignores reordered hints",async()=>{
    const {tick,read,wake,advance,event,messages,waker,pending,ws}=await setup();
    await tick(); advance(3600000); await tick();
    expect(read).toHaveBeenCalledTimes(1);
    messages.push({id:"a",author:"Me <user@test>"},{id:"b",autoReply:true});
    await event("1"); await tick();
    expect(wake).not.toHaveBeenCalled();
    messages.push({id:"c",author:"Alex",text:"New requirements"});
    await event("3"); await tick();
    await vi.waitFor(()=>expect(wake).toHaveBeenCalledTimes(1));
    expect((await pending())[0]?.evidence).toMatchObject({change:[{id:"c"}]});
    waker.onTurn(ws,"watch-chat","started"); waker.onTurn(ws,"watch-chat","ended","ok");
    await vi.waitFor(async()=>expect(await pending()).toHaveLength(0));
    await event("2"); await tick();
    expect((await db.query("select status from watch_work where workspace_id=$1",[ws])).rows).toEqual([{status:"attention"}]);
    expect(wake).toHaveBeenCalledTimes(1);
    waker.stop();
  });

  it("a reply between publication and approval retires the draft with no dispatch",async()=>{
    const {op,tick,wake,advance,messages,waker,pending,agent,human,run,ws}=await setup("mcp","webhook",new Date(Date.now()+30000).toISOString());
    await tick(); advance(60000); await tick();
    await vi.waitFor(()=>expect(wake).toHaveBeenCalledTimes(1));
    const work=(await pending())[0]!;
    const draft=await op.publish(agent,{kind:"draft",title:"Send follow-up",dedupe_key:"proposal:42",watch_work_id:work.work_id,watch_revision:work.revision});
    await run(agent,"workspace_finish",{work_id:work.work_id,expected_revision:work.revision,outcome:"waiting",result_refs:["inbox:card:"+draft.card_id]});
    messages.push({id:"4",author:"Alex",text:"Please revise"});
    const dispatch=vi.fn(); op.svc.setDispatcher(dispatch);
    await expect(op.act(human,draft.card_id,{action:"approve",expected_version:draft.version,idempotency_key:"approve-12345"})).rejects.toThrow(/evidence/);
    expect(dispatch).not.toHaveBeenCalled();
    expect((await op.svc.get(ws,{cardId:draft.card_id}))?.state).toBe("resolved");
    expect((await db.query("select count(*)::int as n from watch_work where workspace_id=$1 and status='pending'",[ws])).rows[0].n).toBe(1);
    waker.stop();
  });
});

it("reads a non-widget tool over Streamable HTTP without opening an MCP widget",async()=>{
  const server = await startDemoMcpApp(0,"test");
  try {
    const ws = await freshWorkspace(db);
    const apps = new McpApps(db,new SecretBox(Buffer.alloc(32,1).toString("base64")));
    const port = (server.address() as {port:number}).port;
    const source = await apps.add(ws,"human:test",{label:"Thread",url:"http://127.0.0.1:"+port+"/mcp",token:"test"});
    const count = vi.fn();
    expect(await apps.watchRead(ws,source.id,{tool:"read_thread"},{thread:"42"},count)).toMatchObject({messages:[{threadId:"42"}]});
    expect(count).toHaveBeenCalledTimes(2);
    expect(count.mock.calls).toEqual([["discovery"], ["read"]]);
    await expect(apps.watchRead(ws,source.id,{tool:"add_one"},{},count)).rejects.toThrow("read-only");
  } finally { server.close(); }
});

it("one quiet working week costs no model turns, then a reminder queues once",async()=>{
  const {read, tick, advance, wake, waker, ws, op, human} = await setup();
  await tick();
  for(let day=0;day<5;day++){ advance(86400000); await tick(); }
  expect(read).toHaveBeenCalledTimes(1);
  expect(wake).not.toHaveBeenCalled();
  await op.platform.runner.run(human,"tasks_create",{title:"Follow up with Alex",waiting_on:"Alex",reminder_at:new Date(Date.now()+1000).toISOString()});
  await tick(); await tick();
  await vi.waitFor(()=>expect(wake).toHaveBeenCalledTimes(1));
  expect((await db.query("select count(*)::int n from watch_work where workspace_id=$1",[ws])).rows[0].n).toBe(1);
  waker.stop();
});

it("surfaces an outage once, keeps the last good cursor and catches up after recovery",async()=>{
  const {ws,op,read,messages,tick,event,waker,wake,watch,advance}=await setup();
  await tick();
  const checks = new WatchChecks(db,op.svc,watchReader({watchRead:read} as unknown as McpApps,{read:vi.fn()}),w=>waker.checks(w),()=>Date.now()+5000,op.platform.runner);
  read.mockRejectedValueOnce(new Error("offline"));
  await event("off"); await checks.sweep(ws);
  const state = (await db.query("select last_error,snapshot from watches where workspace_id=$1",[ws])).rows[0];
  expect(state.snapshot.cursor).toBe("c");
  expect(state.last_error).toBeTruthy();
  expect(wake).not.toHaveBeenCalled();
  const key="watch-connection:"+watch.id;
  expect((await op.svc.get(ws,{dedupeKey:key}))?.state).toBe("open");
  messages.push({id:"m10",author:"Alex"});
  advance(3600000);
  await event("back"); await checks.sweep(ws);
  expect((await db.query("select state from cards where workspace_id=$1 and dedupe_key=$2",[ws,key])).rows).toEqual([{state:"resolved"}]);
  await vi.waitFor(()=>expect(wake).toHaveBeenCalledTimes(1));
  waker.stop();
});

it("keeps a 9 AM brief through a spring clock change and stays quiet with nothing due",async()=>{
  const ws=await freshWorkspace(db), op=inboxOps(db);
  const human={workspaceId:ws,actor:"human:test",role:"owner" as const};
  const deadline="2027-03-13T14:00:00Z";
  await op.platform.runner.run(human,"watch_upsert",{source:"digest",title:"Morning",config:{subject:"Brief",condition:"Due work",deadline}});
  const checks=new WatchChecks(db,op.svc,vi.fn(),async()=>{},()=>Date.parse(deadline));
  await checks.sweep(ws);
  expect((await db.query("select next_check_at from watches where workspace_id=$1",[ws])).rows[0].next_check_at).toBe("2027-03-14T13:00:00.000Z");
  expect((await db.query("select id from watch_work where workspace_id=$1",[ws])).rows).toHaveLength(0);
});

it("preserves daily digest wall time across retries, edits, pause/resume, and wakes when tasks are due", async () => {
  const ws = await freshWorkspace(db);
  const op = inboxOps(db);
  const human = { workspaceId: ws, actor: "human:test", role: "owner" as const };
  const agent = { workspaceId: ws, actor: "agent:r/talon", role: "agent" as const };
  const run = op.platform.runner.run.bind(op.platform.runner);
  const deadline = "2027-03-13T14:00:00Z"; // 09:00 America/Toronto (EST)
  const { watch } = await run<{ watch: WatchItem }>(human, "watch_upsert", {
    source: "digest",
    title: "Morning",
    config: { subject: "Brief", condition: "Due work", deadline },
  });

  // Simulate a transient failure at 9:00 AM -> retries at 9:05 AM without losing wall time.
  let now = Date.parse(deadline);
  const origQuery = db.query.bind(db);
  const querySpy = vi.spyOn(db, "query");
  let failedOnce = false;
  querySpy.mockImplementation(((sql: unknown, params?: unknown[]) => {
    if (!failedOnce && typeof sql === "string" && sql.includes("from tasks where workspace_id=$1")) {
      failedOnce = true;
      return Promise.reject(new Error("transient db blip"));
    }
    return origQuery(sql as never, params as never);
  }) as typeof db.query);
  const checks = new WatchChecks(db, op.svc, vi.fn(), async () => {}, () => now);
  try {
    await checks.sweep(ws);
  } finally {
    querySpy.mockRestore();
  }
  const afterFail = (await db.query("select next_check_at, last_error, snapshot from watches where workspace_id=$1 and id=$2", [ws, watch.id])).rows[0];
  expect(afterFail.next_check_at).toBe("2027-03-13T14:05:00.000Z");
  expect(afterFail.last_error).toBeTruthy();
  expect(afterFail.snapshot.wallTime).toBe("09:00:00");

  // Retry succeeds at 9:05 AM with nothing due -> snaps back to 9:00 AM EDT after spring DST, still quiet.
  now = Date.parse("2027-03-13T14:05:00Z");
  await checks.sweep(ws);
  expect((await db.query("select next_check_at from watches where workspace_id=$1 and id=$2", [ws, watch.id])).rows[0].next_check_at).toBe("2027-03-14T13:00:00.000Z");
  expect((await db.query("select id from watch_work where workspace_id=$1", [ws])).rows).toHaveLength(0);

  // Meaningful edit (title change, same deadline) and pause/resume preserve 9:00 AM EDT schedule.
  const edited = await run<{ watch: WatchItem }>(human, "watch_upsert", {
    id: watch.id,
    expected_revision: 1,
    source: "digest",
    title: "Morning brief",
    config: { subject: "Brief", condition: "Due work", deadline },
  });
  expect(edited.watch.nextCheckAt).toBe("2027-03-14T13:00:00.000Z");
  const paused = await run<{ watch: WatchItem }>(human, "watch_set_state", { id: watch.id, expected_revision: edited.watch.revision, action: "pause" });
  const resumed = await run<{ watch: WatchItem }>(human, "watch_set_state", { id: watch.id, expected_revision: paused.watch.revision, action: "resume" });
  expect(resumed.watch.nextCheckAt).toBe("2027-03-14T13:00:00.000Z");

  // When a task is due on March 14, the 9:00 AM EDT digest queues "Daily briefing" and advances to March 15 9:00 AM EDT.
  await run(human, "tasks_create", { title: "Send invoice", due_at: "2027-03-14T16:00:00Z" });
  now = Date.parse("2027-03-14T13:00:00Z");
  await checks.sweep(ws);
  const workRows = (await db.query<{ id: string; revision: number; reason: string }>("select id, revision, reason from watch_work where workspace_id=$1", [ws])).rows;
  expect(workRows).toHaveLength(1);
  expect(workRows[0]!.reason).toBe("Daily briefing");
  expect((await db.query("select next_check_at from watches where workspace_id=$1 and id=$2", [ws, watch.id])).rows[0].next_check_at).toBe("2027-03-15T13:00:00.000Z");

  // Finishing digest work with next_check_at does not overwrite the daily 9:00 AM schedule.
  await db.query("update watch_work set status='running' where workspace_id=$1 and id=$2", [ws, workRows[0]!.id]);
  const fin = await run<{ next_check_at: string | null }>(agent, "workspace_finish", {
    work_id: workRows[0]!.id,
    expected_revision: workRows[0]!.revision,
    outcome: "waiting",
    next_check_at: "2027-03-14T19:00:00Z",
  });
  expect(fin.next_check_at).toBe("2027-03-15T13:00:00.000Z");
});

it("does not duplicate work across task reminders, rescheduled reminders, or resumed webhook watches", async () => {
  const ws = await freshWorkspace(db);
  const op = inboxOps(db);
  const human = { workspaceId: ws, actor: "human:test", role: "owner" as const };
  const agent = { workspaceId: ws, actor: "agent:r/talon", role: "agent" as const };
  const run = op.platform.runner.run.bind(op.platform.runner);
  let now = Date.parse("2027-04-01T14:00:00Z");
  const read = vi.fn(async (_ws, _server, _cfg, _args, count) => { count(); return { messages: [], cursor: "c1" }; });
  const checks = new WatchChecks(db, op.svc, watchReader({ watchRead: read } as unknown as McpApps, { read: vi.fn() }), async () => {}, () => now);

  // 1. Task reminder created first, then an MCP watch attaches to the same task -> reminder watch stops, no duplicate work.
  const t1 = (await run<{ task: { id: string } }>(human, "tasks_create", {
    title: "Follow up on quote",
    waiting_on: "Alex",
    reminder_at: "2027-04-02T14:00:00Z",
  })).task;
  await checks.sweep(ws);
  expect((await db.query("select id from watches where workspace_id=$1 and task_id=$2 and source='tasks' and state='active'", [ws, t1.id])).rowCount).toBe(1);
  await run(human, "watch_upsert", {
    task_id: t1.id,
    source: "mcp",
    title: "Quote thread",
    config: { serverId: "srv", tool: "read_thread", subject: "q1", condition: "Follow up", delivery: "webhook", deadline: "2027-04-02T14:00:00Z" },
  });
  await checks.sweep(ws); // baseline + stops redundant tasks reminder
  expect((await db.query("select id from watches where workspace_id=$1 and task_id=$2 and source='tasks' and state='active'", [ws, t1.id])).rowCount).toBe(0);
  now = Date.parse("2027-04-02T14:00:00Z");
  await checks.sweep(ws);
  expect((await db.query("select id from watch_work where workspace_id=$1", [ws])).rows).toHaveLength(1);

  // 2. Rescheduling a task reminder alongside workspace_finish(next_check_at) creates only one follow-up at the new time.
  const t2 = (await run<{ task: { id: string; version: number } }>(human, "tasks_create", {
    title: "Check contract",
    waiting_on: "Dana",
    reminder_at: "2027-04-02T14:00:00Z",
  })).task;
  await checks.sweep(ws);
  const remWork = (await db.query<{ id: string; watch_id: string; revision: number }>(
    `select p.id, p.watch_id, p.revision from watch_work p join watches w on w.workspace_id=p.workspace_id and w.id=p.watch_id
     where p.workspace_id=$1 and w.task_id=$2`,
    [ws, t2.id],
  )).rows;
  expect(remWork).toHaveLength(1);
  await db.query("update watch_work set status='running' where workspace_id=$1 and id=$2", [ws, remWork[0]!.id]);
  const t2Next = "2027-04-05T14:00:00Z";
  await run(agent, "tasks_update", { task_id: t2.id, expected_version: t2.version, reminder_at: t2Next });
  await run(agent, "workspace_finish", { work_id: remWork[0]!.id, expected_revision: remWork[0]!.revision, outcome: "waiting", next_check_at: t2Next });
  now = Date.parse(t2Next);
  await checks.sweep(ws);
  const remWorkAfter = (await db.query<{ id: string }>(
    `select p.id from watch_work p join watches w on w.workspace_id=p.workspace_id and w.id=p.watch_id
     where p.workspace_id=$1 and w.task_id=$2`,
    [ws, t2.id],
  )).rows;
  expect(remWorkAfter).toHaveLength(2); // 1 from T1 + 1 from T2 (not 2 at T2)

  // 3. Resuming a local webhook watch with an already-fired deadline does not re-fire duplicate work.
  const { watch: localHook } = await run<{ watch: WatchItem }>(human, "watch_upsert", {
    source: "local",
    title: "Deploy webhook",
    config: { subject: "deploy-1", condition: "Check deploy", delivery: "webhook", deadline: "2027-04-05T14:00:00Z" },
  });
  await checks.sweep(ws);
  const countBefore = (await db.query<{ n: number }>("select count(*)::int as n from watch_work where workspace_id=$1 and watch_id=$2", [ws, localHook.id])).rows[0]!.n;
  expect(countBefore).toBe(1);
  const revNow = (await db.query<{ revision: number }>("select revision from watches where workspace_id=$1 and id=$2", [ws, localHook.id])).rows[0]!.revision;
  const p = await run<{ watch: WatchItem }>(human, "watch_set_state", { id: localHook.id, expected_revision: revNow, action: "pause" });
  await run(human, "watch_set_state", { id: localHook.id, expected_revision: p.watch.revision, action: "resume" });
  await checks.sweep(ws);
  const countAfter = (await db.query<{ n: number }>("select count(*)::int as n from watch_work where workspace_id=$1 and watch_id=$2", [ws, localHook.id])).rows[0]!.n;
  expect(countAfter).toBe(1);
});

it("retires stale pending drafts immediately on pause and source edits, and allows replacement drafts", async () => {
  const { ws, human, agent, op, run, tick, wake, waker, pending, watch, event } = await setup("local", "webhook");
  const emitted: string[] = [];
  op.svc.onChange((card) => emitted.push(`${card.id}:${card.state}:${card.dismissReason ?? ""}`));

  // Event 1 -> publish conditional draft -> pause watch -> stale draft retires immediately with no dispatch.
  expect(await event("evt-1")).toBe(true);
  await tick();
  await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(1));
  const work1 = (await pending())[0]!;
  const draft1 = await op.publish(agent, {
    kind: "draft",
    title: "Send update",
    dedupe_key: "proposal:pause-test",
    watch_work_id: work1.work_id,
    watch_revision: work1.revision,
  });
  await run(agent, "workspace_finish", { work_id: work1.work_id, expected_revision: work1.revision, outcome: "waiting", result_refs: [`inbox:card:${draft1.card_id}`] });
  waker.onTurn(ws, "watch-chat", "started"); waker.onTurn(ws, "watch-chat", "ended", "ok");

  const paused = await run<{ watch: WatchItem }>(human, "watch_set_state", { id: watch.id, expected_revision: work1.revision, action: "pause" });
  const retiredOnPause = await op.svc.get(ws, { cardId: draft1.card_id });
  expect(retiredOnPause?.state).toBe("resolved");
  expect(retiredOnPause?.resolution).toBe("dismissed");
  expect(retiredOnPause?.dismissReason).toBe("Watch paused");
  expect(emitted).toContain(`${draft1.card_id}:resolved:Watch paused`);
  await expect(op.act(human, draft1.card_id, { action: "approve", expected_version: draft1.version, idempotency_key: "approve-paused" })).rejects.toThrow();

  // Resume -> event 2 -> publish replacement draft with SAME dedupe_key (not suppressed!) -> edit source/config -> retires immediately.
  const resumed = await run<{ watch: WatchItem }>(human, "watch_set_state", { id: watch.id, expected_revision: paused.watch.revision, action: "resume" });
  expect(await event("evt-2")).toBe(true);
  await tick();
  await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(2));
  const work2 = (await pending())[0]!;
  const draft2 = await op.publish(agent, {
    kind: "draft",
    title: "Send revised update",
    dedupe_key: "proposal:pause-test",
    watch_work_id: work2.work_id,
    watch_revision: work2.revision,
  });
  expect(draft2.suppressed).toBeUndefined();
  expect(draft2.created).toBe(true);
  await run(agent, "workspace_finish", { work_id: work2.work_id, expected_revision: work2.revision, outcome: "waiting", result_refs: [`inbox:card:${draft2.card_id}`] });
  waker.onTurn(ws, "watch-chat", "started"); waker.onTurn(ws, "watch-chat", "ended", "ok");

  await run(human, "watch_upsert", {
    id: watch.id,
    expected_revision: work2.revision,
    source: "local",
    title: "Alex's proposal (new subject)",
    config: { subject: "99", condition: "Prepare revised reply", delivery: "webhook" },
  });
  const retiredOnEdit = await op.svc.get(ws, { cardId: draft2.card_id });
  expect(retiredOnEdit?.state).toBe("resolved");
  expect(retiredOnEdit?.dismissReason).toBe("Watch changed");
  expect(emitted).toContain(`${draft2.card_id}:resolved:Watch changed`);
  expect(resumed.watch.state).toBe("active");
  waker.stop();
});

it("categorizes discovery, pagination, read, retry, and final_check requests in onRequest matching watches.requests", async () => {
  const ws = await freshWorkspace(db);
  const human = { workspaceId: ws, actor: "human:u", role: "owner" as const };
  const agent = { workspaceId: ws, actor: "agent:r/talon", role: "agent" as const };
  const op = inboxOps(db);
  const wake = vi.fn(async (_text: string) => ({ session: "watch-chat" }));
  const rt = { get: () => ({ health: { state: "up" }, adapter: { wake } }) } as unknown as RuntimeRegistry;
  const waker = new Waker(db, rt, 10);
  let now = Date.now() + 1_000;

  let mode: "baseline" | "fail" | "reply" | "steady" = "baseline";
  const watchRead = vi.fn(async (_ws: string, _server: string, _cfg: unknown, args: Record<string, unknown>, count: CountWatchRequest) => {
    if (mode === "baseline") {
      if (!args.page) {
        count("discovery");
        count("read");
        return { messages: [{ id: "m1", author: "Me <user@test>" }], nextPageToken: "p2" };
      }
      count(); // no tag passed -> watchReader categorizes follow-up page as pagination
      return { messages: [], cursor: "c1" };
    }
    if (mode === "fail") {
      count("read");
      throw new Error("temporary outage");
    }
    if (mode === "reply") {
      count(); // last_error is set on watch -> WatchChecks categorizes recovery read as retry
      return { messages: [{ id: "m2", author: "Alex", text: "Can we push to Friday?" }], cursor: "c2" };
    }
    count(); // interactive refreshWatch -> WatchChecks categorizes as final_check
    return { messages: [], cursor: "c2" };
  });

  const observed: WatchRequestKind[] = [];
  const checks = new WatchChecks(
    db,
    op.svc,
    watchReader({ watchRead } as unknown as McpApps, { read: vi.fn() }),
    (w) => waker.checks(w),
    () => now,
    op.platform.runner,
    (ev) => {
      expect(ev.workspaceId).toBe(ws);
      expect(ev.source).toBe("mcp");
      observed.push(ev.kind);
    },
  );
  op.svc.refreshWatch = checks.refresh.bind(checks);
  op.svc.setDispatcher(async () => {});
  const run = op.platform.runner.run.bind(op.platform.runner);

  const { watch } = await run<{ watch: WatchItem }>(human, "watch_upsert", {
    source: "mcp",
    title: "Categorized watch",
    config: { serverId: "srv", tool: "read_thread", subject: "42", condition: "Prepare reply", aliases: ["user@test"], delivery: "webhook" },
  });

  // 1. Baseline sweep: discovery + page 1 read + page 2 pagination.
  await checks.sweep(ws);
  expect(observed).toEqual(["discovery", "read", "pagination"]);

  // 2. Webhook triggers a failing read, then 5-minute scheduled retry succeeds with new reply.
  mode = "fail";
  expect(await checks.event(ws, watch.id, "evt-fail", "42", "reply")).toBe(true);
  await checks.sweep(ws);
  expect(observed).toEqual(["discovery", "read", "pagination", "read"]);

  mode = "reply";
  now += 5 * 60_000;
  await checks.sweep(ws);
  expect(observed).toEqual(["discovery", "read", "pagination", "read", "retry"]);
  await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(1));

  // 3. Conditional draft publish and human Approve each trigger interactive refreshWatch -> final_check.
  mode = "steady";
  const work = (await run<WorkspacePendingResult>(agent, "workspace_pending", {})).items[0]!;
  const draft = await op.publish(agent, {
    kind: "draft",
    title: "Reply to Alex",
    dedupe_key: "categorized:42",
    watch_work_id: work.work_id,
    watch_revision: work.revision,
    on_approve: { session: "new", instruction: "Send reply" },
  });
  expect(observed).toEqual(["discovery", "read", "pagination", "read", "retry", "final_check"]);

  await op.act(human, draft.card_id, { action: "approve", expected_version: draft.version, idempotency_key: "approve-cat-12345" });
  expect(observed).toEqual(["discovery", "read", "pagination", "read", "retry", "final_check", "final_check"]);

  const dbRequests = (await db.query<{ requests: number }>("select requests from watches where workspace_id=$1 and id=$2", [ws, watch.id])).rows[0]!.requests;
  expect(dbRequests).toBe(observed.length);
  waker.stop();
});
