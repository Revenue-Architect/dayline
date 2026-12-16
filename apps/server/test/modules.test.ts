import { readFileSync } from "node:fs";
import { describe, it, expect, beforeAll } from "vitest";
import { randomBytes } from "node:crypto";
import { testDb, freshWorkspace, inboxOps, TEST_SETUP_CODE } from "./helpers.js";
import { createApp } from "../src/http/app.js";
import { createAuth, migrateAuth, SETUP_CODE_HEADER } from "../src/core/auth.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { RealtimeHub } from "../src/core/realtime.js";
import { createMcpToken } from "../src/core/mcp-tokens.js";
import { loadConfig } from "../src/config.js";
import { createPlatform, checkModules } from "../src/modules/index.js";
import type { Platform } from "../src/core/platform.js";
import { sweepTrash } from "../src/core/trash.js";
import { proposalDispatcher } from "../src/modules/inbox/dispatch.js";
import { Waker } from "../src/runtime/wake.js";
import { InboxPublishInput, notesManifest, tasksManifest, type Note, type Task } from "@dayline/contracts";
import type { Db } from "../src/db/pool.js";
import type { RuntimeRegistry } from "../src/runtime/registry.js";

/**
 * The architecture proof (M3b; brief §30, validation report §F.2): the deterministic steps run here,
 * with no runtime. Step numbers refer to the twelve steps.
 */
let db: Db; let app: ReturnType<typeof createApp>; let inbox: InboxService; let platform: Platform; let auth: ReturnType<typeof createAuth>["auth"];
const events: { ws: string; module: string; verb: string; ref: string; actor: string }[] = [];
const cfg = loadConfig({ DATABASE_URL: "postgres://unused", DAYLINE_MASTER_KEY: randomBytes(32).toString("base64"), BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), DAYLINE_PUBLIC_URL: "http://127.0.0.1:4400" } as NodeJS.ProcessEnv);

beforeAll(async () => {
  db = await testDb();
  const a = createAuth(db, cfg, { code: TEST_SETUP_CODE }); auth = a.auth; await migrateAuth(a.options);
  inbox = new InboxService(db);
  platform = createPlatform(db, inbox, (ws, module, change, actor) => events.push({ ws, module, verb: change.verb, ref: change.ref, actor }));
  app = createApp({ db, auth, inbox, hub: new RealtimeHub(), platform, version: "test", publicUrl: "http://127.0.0.1:4400" });
});

async function rpc(token: string, method: string, params: unknown, id = 1) {
  const res = await app.request("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  return (await res.json()) as { result: { tools?: { name: string }[]; structuredContent?: any; isError?: boolean; content?: { text: string }[] } };
}
const call = async (token: string, name: string, args: unknown) => (await rpc(token, "tools/call", { name, arguments: args })).result;
const tools = async (token: string) => (await rpc(token, "tools/list", {})).result.tools!.map((t) => t.name);

async function runtimeToken(ws: string, grants?: string[]) {
  await db.query("insert into secrets(workspace_id,id,kind,ciphertext,nonce,key_version) values ($1,'sec_t','runtime',$2,$2,1) on conflict do nothing", [ws, Buffer.from([0])]);
  await db.query("insert into runtime_connections(workspace_id,id,type,label,config,secret_ref) values ($1,'rtc_t','talon','Talon','{}','sec_t') on conflict do nothing", [ws]);
  const t = await createMcpToken(db, { workspaceId: ws, actorType: "runtime", actorLabel: "talon", connectionId: "rtc_t", scopes: ["rw"], grants: grants ?? null });
  return t.token;
}
const human = (ws: string) => ({ workspaceId: ws, actor: "human:usr_test", role: "owner" as const });
const setModule = (ws: string, id: string, enabled: boolean, wake = false) =>
  db.query("insert into workspace_modules(workspace_id,module_id,enabled,config) values ($1,$2,$3,jsonb_build_object('wake',$4::boolean)) on conflict (workspace_id,module_id) do update set enabled=$3, config=jsonb_build_object('wake',$4::boolean)", [ws, id, enabled, wake]);

describe("module list", () => {
  it("passes its boot checks, and refuses a bad list", () => {
    expect(() => checkModules(platform.modules)).not.toThrow();
    const [tasks] = platform.modules.filter((m) => m.manifest.id === "tasks");
    expect(() => checkModules([...platform.modules, tasks!])).toThrow(/duplicate module id/);
    expect(() => checkModules([{ ...tasks!, manifest: { ...tasks!.manifest, id: "x", entities: [], dependsOn: ["nope"] }, operations: [] }, ...platform.modules])).toThrow(/unknown module/);
  });

  it("declares the six soft-deleted record types the trash sweep and the feed read, in sweep order", () => {
    expect(platform.modules.flatMap((m) => (m.trash ?? []).map((t) => `${t.type} ${t.table}`))).toEqual([
      "tasks:task tasks", "notes:note notes", "crm:deal crm_deals", "crm:person crm_people", "crm:company crm_companies", "projects:project projects",
    ]);
  });
});

describe("steps 3–5: an agent creates a task through the module's tools, and it shows up", () => {
  it("creates a task, logs it, and tells the browsers", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws);
    expect(await tools(token)).toEqual(expect.arrayContaining(["tasks_create", "tasks_update", "tasks_list"]));
    const out = await call(token, "tasks_create", { title: "Send Alex the updated SOW", due_at: "2026-12-03T20:00:00Z" });
    expect(out.isError).toBeFalsy();
    const task = out.structuredContent.task;
    expect(task.createdBy).toBe("agent:rtc_t/talon");
    // The person sees it through the same operation the UI uses.
    const listed = await platform.runner.run<{ tasks: { id: string }[] }>(human(ws), "tasks_list", {});
    expect(listed.tasks.map((t) => t.id)).toContain(task.id);
    const log = await db.query("select verb, subject, actor from actions where workspace_id=$1 and verb like 'tasks.%'", [ws]);
    expect(log.rows).toEqual([{ verb: "tasks.task.created", subject: `tasks:task:${task.id}`, actor: "agent:rtc_t/talon" }]);
    expect(events.find((e) => e.ws === ws)).toMatchObject({ module: "tasks", verb: "tasks.task.created", ref: `tasks:task:${task.id}` });
  });

  it("updates with optimistic versions, and completing is its own event", async () => {
    const ws = await freshWorkspace(db);
    const { task } = await platform.runner.run<{ task: { id: string; version: number } }>(human(ws), "tasks_create", { title: "File taxes" });
    await expect(platform.runner.run(human(ws), "tasks_update", { task_id: task.id, expected_version: 9, status: "done" })).rejects.toMatchObject({ code: "CONFLICT_STATE" });
    const done = await platform.runner.run<{ task: { status: string; completedAt: string | null } }>(human(ws), "tasks_update", { task_id: task.id, expected_version: 1, status: "done" });
    expect(done.task.status).toBe("done"); expect(done.task.completedAt).not.toBeNull();
    expect((await db.query("select verb from actions where workspace_id=$1 order by seq", [ws])).rows.map((r) => r.verb)).toEqual(["tasks.task.created", "tasks.task.completed"]);
  });

  it("a task given to the agent is the agent's objective: its own verb, its own filter (ADR-038)", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws);
    const { task } = await platform.runner.run<{ task: { id: string; assignee: string; version: number } }>(human(ws), "tasks_create", { title: "Research Northwind's renewal terms", assignee: "agent" });
    expect(task.assignee).toBe("agent");
    const mine = await platform.runner.run<{ task: { id: string; version: number } }>(human(ws), "tasks_create", { title: "Call the bank" });
    // Giving an existing task to the agent is the same verb; editing it again is not.
    const given = await platform.runner.run<{ task: { version: number } }>(human(ws), "tasks_update", { task_id: mine.task.id, expected_version: 1, assignee: "agent" });
    await platform.runner.run(human(ws), "tasks_update", { task_id: mine.task.id, expected_version: given.task.version, notes: "before Friday" });
    const verbs = (await db.query("select verb from actions where workspace_id=$1 order by seq", [ws])).rows.map((r) => r.verb);
    expect(verbs.filter((v) => v === "tasks.task.assigned")).toHaveLength(2);
    // The agent finds its work with one filter, and the guide tells it what to do with it.
    const ours = (await call(token, "tasks_list", { assignee: "agent", status: "open" })).structuredContent.tasks.map((x: { id: string }) => x.id).sort();
    expect(ours).toEqual([task.id, mine.task.id].sort());
    const guide = (await call(token, "workspace_guide", {})).structuredContent.modules.find((m: { id: string }) => m.id === "tasks").guide;
    expect(guide).toMatch(/assignee "agent" is yours/);
    expect(guide).toMatch(/waiting on someone \(waiting_on set.*not done when its follow-up draft is published: leave it open/);
    expect(guide).toMatch(/Completing or cancelling a task withdraws its open follow-up drafts\./);
  });

  it("replays an idempotency key without a second task", async () => {
    const ws = await freshWorkspace(db);
    const a = await platform.runner.run<{ task: { id: string } }>(human(ws), "tasks_create", { title: "Once", idempotency_key: "idem-task-0001" });
    const b = await platform.runner.run<{ task: { id: string } }>(human(ws), "tasks_create", { title: "Once", idempotency_key: "idem-task-0001" });
    expect(b.task.id).toBe(a.task.id);
    expect((await db.query("select count(*)::int n from tasks where workspace_id=$1", [ws])).rows[0].n).toBe(1);
  });
});

describe("step 10: a turned-off module is refused, whatever the agent has cached", () => {
  it("drops the tools from the list and refuses a stale call with a message the model can act on", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws);
    expect(await tools(token)).toContain("tasks_create"); // the agent caches this list
    await setModule(ws, "tasks", false);
    expect(await tools(token)).not.toContain("tasks_create");
    const stale = await call(token, "tasks_create", { title: "Should not exist" });
    expect(stale.isError).toBe(true);
    expect(stale.content![0]!.text).toMatch(/MODULE_DISABLED.*turned off/);
    expect((await db.query("select count(*)::int n from tasks where workspace_id=$1", [ws])).rows[0].n).toBe(0);
    // People are refused the same way, through the same path.
    await expect(platform.runner.run(human(ws), "tasks_list", {})).rejects.toMatchObject({ code: "MODULE_DISABLED" });
    // Data stays; turning it back on restores it with no migration.
    await setModule(ws, "tasks", true);
    expect(await tools(token)).toContain("tasks_create");
  });

  it("an agent sees and may use only the modules it is granted", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws, ["notes:read", "inbox:write"]);
    const names = await tools(token);
    expect(names).not.toContain("tasks_create"); expect(names).not.toContain("notes_create"); expect(names).toContain("inbox_publish");
    const r = await call(token, "tasks_create", { title: "no" });
    expect(r.content![0]!.text).toMatch(/FORBIDDEN/);
  });

  it("context and links follow the token's grants too (Codex review 3, finding 1)", async () => {
    const ws = await freshWorkspace(db);
    const { note } = await platform.runner.run<{ note: { ref: string } }>(human(ws), "notes_create", { title: "Private note", body: "secret" });
    const { task } = await platform.runner.run<{ task: { ref: string } }>(human(ws), "tasks_create", { title: "From the note", links: [{ ref: note.ref, kind: "source" }] });
    const tasksOnly = await runtimeToken(ws, ["tasks:write"]);
    // It cannot read a note, directly or as a linked neighbour.
    expect((await call(tasksOnly, "workspace_get_context", { ref: note.ref })).structuredContent).toMatchObject({ found: false });
    expect((await call(tasksOnly, "workspace_get_context", { ref: task.ref })).structuredContent.linked).toEqual([]);
    // It cannot link from a module it may not write, nor to a record it may not read.
    expect((await call(tasksOnly, "workspace_link", { from: note.ref, to: task.ref })).content![0]!.text).toMatch(/FORBIDDEN/);
    expect((await call(tasksOnly, "tasks_create", { title: "x", links: [{ ref: note.ref }] })).content![0]!.text).toMatch(/NOT_FOUND/);
    // A token that may read notes sees both.
    const both = await runtimeToken(ws, ["tasks:write", "notes:read"]);
    expect((await call(both, "workspace_get_context", { ref: task.ref })).structuredContent.linked.map((l: { ref: string }) => l.ref)).toEqual([note.ref]);
  });
});

describe("steps 6, 7 and 12 (deterministic half): links, context, search and the change feed", () => {
  it("a note's follow-up becomes a task linked to the note, and both sides see the link", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws);
    // A person saves meeting notes (step 7: a meaningful change lands in the feed).
    const { note } = await platform.runner.run<{ note: { id: string; ref: string } }>(human(ws), "notes_create", { title: "Acme kickoff", body: "We promised Dana the migration timeline by Friday." });
    // The agent reads what changed: the person's note, not its own writes.
    const feed1 = (await call(token, "workspace_changes", {})).structuredContent;
    expect(feed1.changes.map((c: { verb: string }) => c.verb)).toEqual(["notes.note.created"]);
    expect(feed1.changes[0]).toMatchObject({ ref: note.ref, title: "Acme kickoff", actor: "human" });
    // Step 6: context from the ref alone.
    const ctx = (await call(token, "workspace_get_context", { ref: note.ref })).structuredContent;
    expect(ctx).toMatchObject({ found: true, title: "Acme kickoff" });
    expect(ctx.record.body).toContain("Friday");
    // Step 12: a task in another module, linked to its source note.
    const t = (await call(token, "tasks_create", { title: "Send Dana the migration timeline", links: [{ ref: note.ref, kind: "source" }] })).structuredContent.task;
    const pub = await call(token, "inbox_publish", { dedupe_key: `notes-followups:${note.id}`, kind: "report", title: "1 follow-up from Acme kickoff", links: [{ ref: `tasks:task:${t.id}` }] });
    expect(pub.isError).toBeFalsy();
    const after = (await call(token, "workspace_get_context", { ref: note.ref })).structuredContent;
    expect(after.linked).toEqual([{ ref: `tasks:task:${t.id}`, kind: "source", direction: "in", title: "Send Dana the migration timeline" }]);
    const fromTask = await platform.runner.run<{ tasks: { id: string }[] }>(human(ws), "tasks_list", { linked_to: note.ref });
    expect(fromTask.tasks.map((x) => x.id)).toEqual([t.id]);
    // The agent's own writes never come back to it; the cursor moved on.
    expect((await call(token, "workspace_changes", {})).structuredContent.changes).toEqual([]);
    // A person's later edit does.
    await platform.runner.run(human(ws), "notes_update", { note_id: note.id, expected_version: 1, body: "We promised Dana the timeline by Friday, and a staging link." });
    expect((await call(token, "workspace_changes", {})).structuredContent.changes.map((c: { verb: string }) => c.verb)).toEqual(["notes.note.updated"]);
    // `since` re-reads from an earlier cursor.
    expect((await call(token, "workspace_changes", { since: "0:0" })).structuredContent.changes.length).toBeGreaterThanOrEqual(2);
  });

  it("a re-read never moves the stored cursor, and parallel reads never return the same page (finding 5)", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws);
    await platform.runner.run(human(ws), "notes_create", { title: "One" });
    // A cursor far ahead returns nothing and leaves the stored cursor alone.
    expect((await call(token, "workspace_changes", { since: "99999999:0" })).structuredContent.changes).toEqual([]);
    await platform.runner.run(human(ws), "notes_create", { title: "Two" });
    const [a, b] = await Promise.all([call(token, "workspace_changes", {}), call(token, "workspace_changes", {})]);
    const titles = [...a.structuredContent.changes, ...b.structuredContent.changes].map((c: { title: string }) => c.title).sort();
    expect(titles).toEqual(["One", "Two"]);
  });

  it("refuses links to unknown types or missing records", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws);
    const { note } = await platform.runner.run<{ note: { ref: string } }>(human(ws), "notes_create", { title: "N" });
    expect((await call(token, "workspace_link", { from: note.ref, to: "billing:invoice:i1" })).content![0]!.text).toMatch(/VALIDATION.*not a registered entity type/);
    expect((await call(token, "workspace_link", { from: note.ref, to: "tasks:task:tsk_missing" })).content![0]!.text).toMatch(/NOT_FOUND/);
  });

  it("searches every enabled module at once, and skips turned-off ones", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws);
    await platform.runner.run(human(ws), "notes_create", { title: "Northwind renewal", body: "Pricing for the renewal of Northwind." });
    await platform.runner.run(human(ws), "tasks_create", { title: "Call Northwind about renewal" });
    const hits = (await call(token, "workspace_search", { query: "northwind" })).structuredContent.results.map((r: { module: string }) => r.module).sort();
    expect(hits).toEqual(["notes", "tasks"]);
    await setModule(ws, "notes", false);
    expect((await call(token, "workspace_search", { query: "northwind" })).structuredContent.results.map((r: { module: string }) => r.module)).toEqual(["tasks"]);
  });

  it("the guide describes enabled modules and the house rules", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws);
    await setModule(ws, "notes", false);
    const g = (await call(token, "workspace_guide", {})).structuredContent;
    expect(g.modules.map((m: { id: string }) => m.id)).toEqual(["inbox", "tasks", "calendar", "views", "apps", "integrations", "crm", "projects", "finance"]);
    const rules = g.house_rules.join(" ");
    expect(rules).toMatch(/dayline_approval/);
    expect(rules).toMatch(/explicit scheduling correction.*runtime memory as a scoped directive.*tasks_update \(reminder_at\) or watch_upsert without creating duplicates/);
    expect(rules).toMatch(/future matching work only, leave unrelated work untouched, and change or forget the directive when asked/);
    expect(rules).toMatch(/snooze changes timing only, a single dismissal suppresses only that occurrence, and completing a task or card implies no lasting preference/);
    const inboxGuide = g.modules.find((m: { id: string }) => m.id === "inbox").guide;
    expect(inboxGuide).toMatch(/single snooze or dismissal is never a permanent rule/);
    const tasksGuide = g.modules.find((m: { id: string }) => m.id === "tasks").guide;
    expect(tasksGuide).toMatch(/honour any stored scheduling directive for matching work and never move unrelated tasks/);
  });
});

describe("generative UI on cards (ADR-031)", () => {
  it("accepts an OpenUI body built from Dayline's components, and refuses anything else with errors the model can fix", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws);
    // The language is served only when asked for, through the guide.
    const ui = (await call(token, "workspace_guide", { topic: "ui" })).structuredContent;
    expect(ui.how_to).toMatch(/ActionButton/);
    expect((await call(token, "workspace_guide", {})).structuredContent.house_rules).toBeDefined();
    const good = `root = Stack([h, f])
h = Heading("Acme renewal")
f = Facts([Fact("Due", "Friday"), Fact("Value", "$12k")])`;
    const ok = await call(token, "inbox_publish", { dedupe_key: "report:acme-1", kind: "report", title: "Acme renewal", summary: "Due Friday, $12k", body: { format: "openui", content: good } });
    expect(ok.isError).toBeFalsy();
    const card = await inbox.get(ws, { cardId: ok.structuredContent.card_id });
    expect(card!.body).toMatchObject({ format: "openui", content: good });
    // The dashboard widgets are in the catalog the server checks against (spec 2026-11-30 §7).
    const widgets = `root = Stack([s, sp, a, m, r])
s = Stats([Stat("Open value", "12000.00", "3 deals", "info", "USD"), Stat("Overdue", 2, "1,400.00", "danger")])
sp = Split([SplitPart("On track", 4, "ok"), SplitPart("At risk", 1, "warn")], "Projects by health")
a = Attention([AttentionItem("Acme renewal", "Closes 12 Dec", "12000.00", "info", "crm:deal:d1", "USD")], "Nothing to look at")
m = Meter("Paid", 400, 1200, "info")
r = Ring("Tasks done", 3, 4)`;
    const w = await call(token, "inbox_publish", { dedupe_key: "report:widgets-1", kind: "report", title: "Widgets", summary: "All five", body: { format: "openui", content: widgets } });
    expect(w.isError, w.content?.[0]?.text).toBeFalsy();
    // Raw HTML, unknown components and dangling references are refused, naming the problem.
    for (const bad of [`root = Stack([x])\nx = Script("alert(1)")`, `root = Stack([missing])`, `<div onclick="x()">hi</div>`]) {
      const r = await call(token, "inbox_publish", { dedupe_key: "report:acme-2", kind: "report", title: "Bad", body: { format: "openui", content: bad } });
      expect(r.isError).toBe(true);
      expect(r.content![0]!.text).toMatch(/VALIDATION.*not a valid Dayline OpenUI program/s);
    }
    expect((await db.query("select count(*)::int n from cards where workspace_id=$1 and dedupe_key='report:acme-2'", [ws])).rows[0].n).toBe(0);
  });

  it("refuses buttons that leave Dayline's operations, links that aren't https, cut-off or unused blocks, and a missing summary (Neon review)", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws);
    const head = `root = Stack([b])\n`;
    const cases: [string, string | undefined, RegExp][] = [
      [`${head}b = ActionButton("Mark done", "../inbox/crd_1/actions", {action: "approve", expected_version: 1})`, "s", /ActionButton in b: operation must be a Dayline operation name/],
      [`${head}b = ActionButton("Done", "tasks_updat", {task_id: "t1"})`, "s", /ActionButton in b: there is no operation named tasks_updat that a person can run/],
      [`${head}b = ActionButton("Publish", "inbox_publish", {kind: "report"})`, "s", /no operation named inbox_publish that a person can run/],
      // Approve and draft edits stay in the Inbox, where the person sees the payload (ADR-019, ADR-031).
      [`${head}b = ActionButton("Approve", "inbox_act", {card_id: "crd_1", action: "approve", expected_version: 1})`, "s", /no operation named inbox_act that a person can run/],
      [`${head}b = LinkButton("Open", "http://evil.test")`, "s", /LinkButton in b: url must be an https/],
      [`${head}b = LinkButton("Open", "data:text/html,<script>1</script>")`, "s", /url must be an https/],
      [`${head}b = TextContent("cut off`, "s", /cut off/],
      [`${head}b = TextContent("ok")\nx = TextContent("never used")`, "s", /x is never used/],
      [`${head}b = TextContent("ok")`, undefined, /needs a plain-text summary/],
      // Live data (ADR-031, 2026-11-28): a Query runs by itself, so it may only read.
      [`root = Stack([t])\nq = Query("tasks_delete", {task_id: "t1", expected_version: 1}, {})\nt = TextContent("x" + q.ok)`, "s", /Query in q: tasks_delete changes data; a Query may only read/],
      [`root = Stack([t])\nq = Query("tasks_lst", {}, {tasks: []})\nt = TextContent("" + @Count(q.tasks))`, "s", /Query in q: there is no operation named tasks_lst/],
      [`root = Stack([b])\nm = Mutation("inbox_publish", {kind: "report"})\nb = Button("Go", @Run(m))`, "s", /Mutation in m: there is no operation named inbox_publish that a person can run/],
    ];
    for (const [content, summary, why] of cases) {
      const r = await call(token, "inbox_publish", { dedupe_key: "report:bad-1", kind: "report", title: "Bad", summary, body: { format: "openui", content } });
      expect(r.isError, content).toBe(true);
      expect(r.content![0]!.text).toMatch(why);
    }
    // The same rules on update: a card can't be patched into an unsafe block afterwards.
    const ok = await call(token, "inbox_publish", { dedupe_key: "report:good-1", kind: "report", title: "Good", summary: "Fine" });
    const patched = await call(token, "inbox_update", { card_id: ok.structuredContent.card_id, patch: { body: { format: "openui", content: cases[0]![0] } } });
    expect(patched.isError).toBe(true);
    expect(patched.content![0]!.text).toMatch(/operation must be a Dayline operation name/);
  });
});

describe("generated UI in full (M3e: OpenUI's library, live data, dashboards)", () => {
  it("accepts OpenUI's standard components, charts and a form whose button runs a Dayline operation", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws);
    const program = `root = Stack([h, chart, pie, form])
h = CardHeader("Pipeline", "This week")
chart = LineChart(["Mon", "Tue", "Wed"], [Series("Deals", [2, 4, 3])], "natural")
pie = PieChart(["Won", "Lost"], [3, 1], "donut")
form = Form("t", Buttons([go]), [f])
f = FormControl("Title", Input("title", "New task", "text", {required: true}, $title))
add = Mutation("tasks_create", {title: $title})
go = Button("Add", @Run(add), "primary")`;
    const r = await call(token, "inbox_publish", { dedupe_key: "report:m3e-1", kind: "report", title: "Pipeline", summary: "3 open deals", body: { format: "openui", content: program } });
    expect(r.isError, r.content?.[0]?.text).toBeFalsy();
  });

  it("dashboards: created with live queries, patched by statement, pinned, listed pinned first, refused when unsafe", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws);
    const program = `root = Stack([h, n])
h = Heading("Open tasks")
q = Query("tasks_list", {status: "open", limit: 50}, {tasks: []})
n = TextContent("" + @Count(q.tasks), "large-heavy")`;
    const c1 = await call(token, "views_create", { title: "Open tasks", program });
    expect(c1.isError, c1.content?.[0]?.text).toBeFalsy();
    const created = c1.structuredContent.view;
    expect(created).toMatchObject({ title: "Open tasks", pinned: false, version: 1, ref: `views:view:${created.id}` });
    // A patch changes only the statements it names.
    const patched = (await call(token, "views_update", { view_id: created.id, expected_version: 1, patch: `h = Heading("Still open")` })).structuredContent.view;
    expect(patched.program).toContain(`Heading("Still open")`);
    expect(patched.program).toContain(`Query("tasks_list"`);
    expect(patched.version).toBe(2);
    // A stale version is a conflict, not a silent overwrite.
    expect((await call(token, "views_update", { view_id: created.id, expected_version: 1, title: "x" })).content![0]!.text).toMatch(/changed since you read it/);
    const other = (await call(token, "views_create", { title: "Other", program })).structuredContent.view;
    await call(token, "views_pin", { view_id: other.id, expected_version: 1, pinned: true });
    const list = (await call(token, "views_list", {})).structuredContent.views as { id: string; pinned: boolean }[];
    expect(list.map((v) => v.id)).toEqual([other.id, created.id]);
    expect((await call(token, "views_list", { pinned: true })).structuredContent.views).toHaveLength(1);
    // The same checks as a card body: a write in a Query is refused, and so is a patch that breaks the program.
    const bad = await call(token, "views_create", { title: "Bad", program: `root = Stack([t])\nq = Query("tasks_update", {task_id: "x"}, {})\nt = TextContent("" + q.ok)` });
    expect(bad.content![0]!.text).toMatch(/Query in q: tasks_update changes data/);
    expect((await call(token, "views_update", { view_id: created.id, expected_version: 2, patch: `n = Script("x")` })).isError).toBe(true);
    // The person can delete one; the agent can't.
    expect(await tools(token)).not.toContain("views_delete");
    await platform.runner.run(human(ws), "views_delete", { view_id: created.id, expected_version: 2 });
    expect((await call(token, "views_list", {})).structuredContent.views).toHaveLength(1);
    // Search finds it by title.
    expect((await call(token, "workspace_search", { query: "Other" })).structuredContent.results.map((h: { ref: string }) => h.ref)).toContain(`views:view:${other.id}`);
  });

  it("lists the operations a person can run, with whether each only reads", async () => {
    const ops = platform.runner.personOps();
    expect(ops.find((o) => o.name === "tasks_list")).toMatchObject({ effect: "read" });
    expect(ops.find((o) => o.name === "views_create")).toMatchObject({ effect: "write" });
    expect(ops.find((o) => o.name === "inbox_publish")).toBeUndefined();
    // A person's card actions are operations, but only for the Inbox itself: never generated UI, never an agent.
    expect(ops.filter((o) => o.name === "inbox_act" || o.name === "inbox_edit_draft")).toEqual([]);
    const ws = await freshWorkspace(db);
    const agent = { workspaceId: ws, actor: "agent:rtc_t/talon", role: "agent" as const };
    await expect(platform.runner.run(agent, "inbox_act", { card_id: "crd_x", action: "approve", expected_version: 1, idempotency_key: "idem-agent-approve" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(platform.runner.run(agent, "inbox_edit_draft", { card_id: "crd_x", fields: {}, expected_version: 1, idempotency_key: "idem-agent-edit" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("waiting work in workspace_changes (fix plan, finding 2)", () => {
  it("reports open agent tasks even when nothing changed, and only where Tasks is on and readable", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws);
    // The agent's own task is left out of its changes, but it is still waiting work.
    const mine = (await call(token, "tasks_create", { title: "Research X", assignee: "agent" })).structuredContent.task;
    let r = (await call(token, "workspace_changes", {})).structuredContent;
    expect(r.changes).toEqual([]);
    expect(r.open_agent_tasks).toBe(1);
    // A person's assignment arrives once as a change; afterwards it is still counted.
    const theirs = (await platform.runner.run(human(ws), "tasks_create", { title: "Write the brief", assignee: "agent" }) as { task: Task }).task;
    r = (await call(token, "workspace_changes", {})).structuredContent;
    expect(r.changes.length).toBeGreaterThan(0);
    expect(r.open_agent_tasks).toBe(2);
    r = (await call(token, "workspace_changes", {})).structuredContent;
    expect(r.changes).toEqual([]);
    expect(r.open_agent_tasks).toBe(2);
    // Done tasks are not waiting: a quiet run sees 0.
    await call(token, "tasks_update", { task_id: mine.id, expected_version: mine.version, status: "done" });
    await platform.runner.run(human(ws), "tasks_update", { task_id: theirs.id, expected_version: theirs.version, status: "done" });
    expect((await call(token, "workspace_changes", {})).structuredContent.open_agent_tasks).toBe(0);
    // Tasks off, or a token that can't read tasks: no count at all.
    await setModule(ws, "tasks", false);
    expect((await call(token, "workspace_changes", {})).structuredContent).not.toHaveProperty("open_agent_tasks");
    await setModule(ws, "tasks", true);
    const notesOnly = await createMcpToken(db, { workspaceId: ws, actorType: "external_client", actorLabel: "notes-only", connectionId: null, scopes: ["read"], grants: ["notes:read"] });
    expect((await call(notesOnly.token, "workspace_changes", {})).structuredContent).not.toHaveProperty("open_agent_tasks");
  });
});

describe("Gemini QA M3e fixes", () => {
  it("a views_update patch that changes nothing is refused, not counted as a new version", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws);
    const v = (await call(token, "views_create", { title: "V", program: 'root = Stack([h])\nh = Heading("A")' })).structuredContent.view;
    const r = await call(token, "views_update", { view_id: v.id, expected_version: 1, patch: 'x = Heading("never reached")' });
    expect(r.content![0]!.text).toMatch(/patch changed nothing/);
    expect((await call(token, "views_get", { view_id: v.id })).structuredContent.view.version).toBe(1);
  });

  it("filtered task lists include matching subtasks; a trashed subtask doesn't block reparenting", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws);
    const parent = (await platform.runner.run(human(ws), "tasks_create", { title: "P" }) as { task: Task }).task;
    const sub = (await platform.runner.run(human(ws), "tasks_create", { title: "S", parent_id: parent.id, assignee: "agent" }) as { task: Task }).task;
    expect((await call(token, "tasks_list", { assignee: "agent", status: "open" })).structuredContent.tasks.map((t: Task) => t.id)).toEqual([sub.id]);
    await platform.runner.run(human(ws), "tasks_delete", { task_id: sub.id, expected_version: sub.version });
    const other = (await platform.runner.run(human(ws), "tasks_create", { title: "Q" }) as { task: Task }).task;
    const moved = await platform.runner.run(human(ws), "tasks_update", { task_id: parent.id, expected_version: parent.version, parent_id: other.id }) as { task: Task };
    expect(moved.task.parentId).toBe(other.id);
  });

  it("a date window lists a dated subtask whose parent is done (Today, Calendar)", async () => {
    // Codex audit 2026-11-29: both screens read the parent-first list, so this subtask never showed.
    const ws = await freshWorkspace(db);
    const parent = (await platform.runner.run(human(ws), "tasks_create", { title: "P" }) as { task: Task }).task;
    const due = "2026-12-02T15:00:00.000Z";
    const sub = (await platform.runner.run(human(ws), "tasks_create", { title: "S", parent_id: parent.id, due_at: due, reminder_at: due }) as { task: Task }).task;
    await platform.runner.run(human(ws), "tasks_update", { task_id: parent.id, expected_version: parent.version, status: "done" });
    const list = async (input: Record<string, unknown>) => (await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", { status: "open", ...input })).tasks.map((t) => t.id);
    expect(await list({})).toEqual([]);
    expect(await list({ due_after: "2026-12-02T05:00:00Z", due_before: "2026-12-03T05:00:00Z" })).toEqual([sub.id]);
    expect(await list({ due_after: "2026-12-03T05:00:00Z", due_before: "2026-12-04T05:00:00Z" })).toEqual([]);
    expect(await list({ reminder_after: "2026-12-02T05:00:00Z", reminder_before: "2026-12-03T05:00:00Z" })).toEqual([sub.id]);
    expect(await list({ reminder_after: "2026-12-02T05:00:00Z", reminder_before: due })).toEqual([]);
    // A dated parent on Today keeps its subtasks when asked (Codex review of the fix).
    const dated = (await platform.runner.run(human(ws), "tasks_create", { title: "D", due_at: due }) as { task: Task }).task;
    const child = (await platform.runner.run(human(ws), "tasks_create", { title: "C", parent_id: dated.id }) as { task: Task }).task;
    const withSubs = (await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", { status: "open", due_before: "2026-12-03T05:00:00Z", with_subtasks: true })).tasks;
    expect(withSubs.find((t) => t.id === dated.id)?.subtasks?.map((s) => s.id)).toEqual([child.id]);
  });

  it("an all-day due is the start of its workspace day, survives unrelated updates, and a plain due_at is timed (plan D2)", async () => {
    const ws = await freshWorkspace(db); // America/Toronto
    const reminder = "2026-12-03T14:00:00.000Z";
    const run = async (op: string, input: Record<string, unknown>) => (await platform.runner.run(human(ws), op, input) as { task: Task }).task;
    // An agent sends any instant on Thursday 3 Dec (Toronto): stored as that day's 00:00 EST.
    let t = await run("tasks_create", { title: "Send the SOW", due_at: "2026-12-03T19:30:00Z", due_all_day: true, reminder_at: reminder });
    expect([t.dueAt, t.dueAllDay]).toEqual(["2026-12-03T05:00:00.000Z", true]);
    t = await run("tasks_update", { task_id: t.id, expected_version: t.version, status: "done" });
    expect([t.dueAt, t.dueAllDay, t.reminderAt]).toEqual(["2026-12-03T05:00:00.000Z", true, reminder]);
    // A caller from before all-day reschedules with a time: the due becomes timed.
    t = await run("tasks_update", { task_id: t.id, expected_version: t.version, due_at: "2026-12-04T15:00:00Z" });
    expect([t.dueAt, t.dueAllDay]).toEqual(["2026-12-04T15:00:00.000Z", false]);
    t = await run("tasks_update", { task_id: t.id, expected_version: t.version, due_all_day: true });
    expect([t.dueAt, t.dueAllDay]).toEqual(["2026-12-04T05:00:00.000Z", true]);
    t = await run("tasks_update", { task_id: t.id, expected_version: t.version, due_at: null });
    expect([t.dueAt, t.dueAllDay, t.reminderAt]).toEqual([null, false, reminder]);
    await expect(run("tasks_create", { title: "No date", due_all_day: true })).rejects.toMatchObject({ code: "VALIDATION" });
    // An agent's plain date is an all-day due on that workspace date, not UTC midnight (QA Theo, 2026-11-29).
    const plain = await run("tasks_create", { title: "Plain date", due_at: "2026-12-05" });
    expect([plain.dueAt, plain.dueAllDay]).toEqual(["2026-12-05T05:00:00.000Z", true]);
    const moved = await run("tasks_update", { task_id: plain.id, expected_version: plain.version, due_at: "2026-12-07", due_all_day: false });
    expect([moved.dueAt, moved.dueAllDay]).toEqual(["2026-12-07T05:00:00.000Z", true]);
  });
});

describe("change feed ordering", () => {
  it("never skips a row that a lower transaction commits after a higher one was read", async () => {
    const ws = await freshWorkspace(db);
    const { readChanges, START } = await import("../src/core/feed.js");
    const a = await db.connect(); const b = await db.connect();
    try {
      // A starts first (lower xid) but writes its row last (higher seq); B commits in between.
      await a.query("begin"); await a.query("select pg_current_xact_id()");
      await b.query("begin"); await b.query("select pg_current_xact_id()");
      await b.query("insert into actions(workspace_id,id,actor,verb,subject) values ($1,'act_b','human:x','notes.note.created','notes:note:b')", [ws]);
      await a.query("insert into actions(workspace_id,id,actor,verb,subject) values ($1,'act_a','human:x','notes.note.created','notes:note:a')", [ws]);
      await a.query("commit");
      // B is still open: A's row is final (its xid is older than every running one), B's is not visible yet.
      const first = await readChanges(db, ws, { after: START, limit: 50, trash: platform.modules.flatMap((m) => m.trash ?? []) });
      expect(first.changes.map((c) => c.ref)).toEqual(["notes:note:a"]);
      await b.query("commit");
      // B's row has a lower seq than A's; reading on from the (xid, seq) cursor still returns it.
      const second = await readChanges(db, ws, { after: first.cursor, limit: 50, trash: platform.modules.flatMap((m) => m.trash ?? []) });
      expect(second.changes.map((c) => c.ref)).toEqual(["notes:note:b"]);
    } finally { a.release(); b.release(); }
  });
});

describe("step 9 (M3a): an approved proposal reaches the runtime, once", () => {
  it("claims, sends the approval turn in a fresh session, and records the turn", async () => {
    const ws = await freshWorkspace(db);
    const sent: { session: string; text: string }[] = [];
    const adapter = { createSession: async (o: { title?: string }) => ({ id: `chat_${sent.length + 1}`, title: o.title ?? null, lastActivityAt: null }), sendTurn: async (t: { runtimeSessionId: string; text: string }) => { sent.push({ session: t.runtimeSessionId, text: t.text }); return { turnRef: null, accepted: true }; } };
    const runtimes = { get: () => ({ health: { state: "up" }, adapter }) } as unknown as RuntimeRegistry;
    const svc = new InboxService(db);
    const dispatch = proposalDispatcher(svc, runtimes);
    svc.setDispatcher(dispatch);
    const op = inboxOps(db, svc);
    const p = await op.publish({ workspaceId: ws, actor: "agent:rtc_t/talon", role: "agent" }, InboxPublishInput.parse({ dedupe_key: "followup:maya-1", kind: "draft", title: "Reply to Maya", on_approve: { instruction: "Send the reply as written." }, body: { format: "markdown", content: "c", editable: { fields: [{ name: "body", label: "Reply", type: "markdown", value: "Hi Maya" }] } } }));
    const approved = await op.act(human(ws), p.card_id, { action: "approve", expected_version: 1, idempotency_key: "idem-approve-1" });
    expect(approved.state).toBe("executing");
    await new Promise((r) => setTimeout(r, 50));
    expect(sent).toHaveLength(1);
    const card = await svc.get(ws, { cardId: p.card_id });
    expect(sent[0]!.text).toContain("```dayline_approval");
    expect(sent[0]!.text).toContain(card!.approval!.nonce);
    expect(sent[0]!.text).toContain(card!.approval!.payload_sha256);
    expect(sent[0]!.text).toContain("Hi Maya");
    expect(sent[0]!.text.trim().endsWith("Send the reply as written.")).toBe(true);
    expect((await db.query("select execution_turn_ref from cards where id=$1", [p.card_id])).rows[0].execution_turn_ref).toBe("chat_1");
    // A second dispatch (the sweep, a restart) cannot send it again.
    await dispatch(card!);
    expect(sent).toHaveLength(1);
    // The turn ends with no receipt: the card comes back for a check at once (spec 6.2 step 4), not after 10 minutes.
    await svc.turnEnded(ws, "chat_1", "ok");
    const back = (await svc.get(ws, { cardId: p.card_id }))!;
    expect(back).toMatchObject({ state: "open", executionOutcome: "unknown" });
    // It may already have run, so a plain Approve is refused (finding 2); Retry needs the confirmation.
    await expect(op.act(human(ws), p.card_id, { action: "approve", expected_version: back.version, idempotency_key: "idem-approve-again" })).rejects.toMatchObject({ code: "CONFLICT_STATE" });
    await expect(op.act(human(ws), p.card_id, { action: "retry", expected_version: back.version, idempotency_key: "idem-retry-nocheck" })).rejects.toMatchObject({ code: "VALIDATION" });
    const retried = await op.act(human(ws), p.card_id, { action: "retry", expected_version: back.version, confirm_checked: true, idempotency_key: "idem-retry-1" });
    expect(retried.state).toBe("executing");
    await new Promise((r) => setTimeout(r, 50));
    expect(sent).toHaveLength(2);
    // A failed turn is an error outcome, also settled through Retry or Mark done.
    await svc.turnEnded(ws, "chat_2", "error");
    expect((await svc.get(ws, { cardId: p.card_id }))!).toMatchObject({ state: "open", executionOutcome: "error" });
  });

  it("Track it on a commitment creates a task linked to the card, in the same step (ADR-029, finding 7)", async () => {
    const ws = await freshWorkspace(db);
    const agent = { workspaceId: ws, actor: "agent:rtc_t/talon", role: "agent" as const };
    const op = inboxOps(db, inbox, platform);
    const p = await op.publish(agent, InboxPublishInput.parse({ dedupe_key: "commitment:acme-1", kind: "commitment", title: "Send Acme the timeline", summary: "Promised in the kickoff." }));
    const tracked = await op.act(human(ws), p.card_id, { action: "approve", expected_version: 1, idempotency_key: "idem-track-1" });
    expect(tracked).toMatchObject({ state: "resolved", resolution: "approved" });
    const { tasks } = await platform.runner.run<{ tasks: { title: string; notes: string | null; createdBy: string }[] }>(human(ws), "tasks_list", { linked_to: `inbox:card:${p.card_id}` });
    expect(tasks).toEqual([expect.objectContaining({ title: "Send Acme the timeline", notes: "Promised in the kickoff.", createdBy: "human:usr_test" })]);
    expect(events.some((e) => e.ws === ws && e.module === "tasks" && e.verb === "tasks.task.created")).toBe(true);
    // One transaction: the approval and the task it created were written together.
    expect((await db.query("select count(distinct xid)::int n from actions where workspace_id=$1 and verb in ('inbox.card.approve','tasks.task.created')", [ws])).rows[0].n).toBe(1);
    // With Tasks off, tracking only resolves the card.
    await setModule(ws, "tasks", false);
    const q = await op.publish(agent, InboxPublishInput.parse({ dedupe_key: "commitment:acme-2", kind: "commitment", title: "Another" }));
    await op.act(human(ws), q.card_id, { action: "approve", expected_version: 1, idempotency_key: "idem-track-2" });
    expect((await db.query("select count(*)::int n from tasks where workspace_id=$1", [ws])).rows[0].n).toBe(1);
  });

  it("with no reachable runtime the card stays unclaimed for the sweep", async () => {
    const ws = await freshWorkspace(db);
    const svc = new InboxService(db);
    svc.setDispatcher(proposalDispatcher(svc, { get: () => null } as unknown as RuntimeRegistry));
    const op = inboxOps(db, svc);
    const p = await op.publish({ workspaceId: ws, actor: "agent:rtc_t/talon", role: "agent" }, InboxPublishInput.parse({ dedupe_key: "approval:x-1", kind: "approval", title: "Do X", on_approve: { instruction: "Do X." } }));
    await op.act(human(ws), p.card_id, { action: "approve", expected_version: 1, idempotency_key: "idem-approve-2" });
    expect((await db.query("select execution_started_at from cards where id=$1", [p.card_id])).rows[0].execution_started_at).toBeNull();
  });
});

describe("wake (optional, opt-in) and the live-update gap", () => {
  it("wakes the agent once for a person's note when switched on, never for the agent's own", async () => {
    const ws = await freshWorkspace(db);
    const woken: string[] = [];
    const runtimes = { get: () => ({ health: { state: "up" }, adapter: { wake: async (t: string) => { woken.push(t); } } }) } as unknown as RuntimeRegistry;
    const waker = new Waker(db, runtimes, 20);
    await waker.consider(ws, "notes", "notes.note.created", "human:usr_test");
    await new Promise((r) => setTimeout(r, 60));
    expect(woken).toHaveLength(0); // not switched on
    await setModule(ws, "notes", true, true);
    await waker.consider(ws, "notes", "notes.note.created", "agent:rtc_t/talon");
    await waker.consider(ws, "notes", "notes.note.created", "human:usr_test");
    await waker.consider(ws, "notes", "notes.note.updated", "human:usr_test"); // same window: one wake
    await new Promise((r) => setTimeout(r, 60));
    expect(woken).toHaveLength(1);
    expect(woken[0]).toContain("workspace_changes");
    // Two saves at the same moment still share one wake (finding 9).
    await Promise.all([waker.consider(ws, "notes", "notes.note.created", "human:usr_test"), waker.consider(ws, "notes", "notes.note.updated", "human:usr_test")]);
    await new Promise((r) => setTimeout(r, 60));
    expect(woken).toHaveLength(2);
    // A person giving a task to the agent always starts it: there is no setting for that (ADR-060).
    await waker.consider(ws, "tasks", "tasks.task.assigned", "human:usr_test");
    await new Promise((r) => setTimeout(r, 60));
    expect(woken).toHaveLength(3);
    // Turned off during the window: no wake.
    await waker.consider(ws, "notes", "notes.note.created", "human:usr_test");
    await setModule(ws, "notes", true, false);
    await new Promise((r) => setTimeout(r, 60));
    expect(woken).toHaveLength(3);
    waker.stop();
  });

  it("a browser that saw ids from before a restart is told to refetch", () => {
    const beat = { type: "heartbeat", workspaceId: "ws_x", data: { at: "now" } } as const;
    const before = new RealtimeHub(1_000);
    for (let i = 0; i < 5; i++) before.publish(beat);
    const seen = before.lastId;
    expect(before.replay(["ws_x"], seen)).toEqual([]); // same process, nothing new
    // The server restarts and issues as many events while the browser is away (Codex review 3, finding 4).
    const after = new RealtimeHub(2_000);
    for (let i = 0; i < 5; i++) after.publish(beat);
    expect(after.replay(["ws_x"], seen)).toBeNull(); // stream.reset: the browser refetches
    expect(after.replay(["ws_x"], 9_999_999)).toBeNull(); // an id this process never issued
    expect(after.replay(["ws_x"], after.lastId - 2)).toHaveLength(2);
    // Real starts are microseconds apart in time, so a later process always starts above an earlier one.
    expect(new RealtimeHub().lastId).toBeGreaterThan(seen);
  });
});

describe("browser API: modules", () => {
  it("lists modules, toggles one, and runs module operations through one route", async () => {
    await db.query("delete from users");
    const email = `owner-mod-${Date.now()}@example.test`;
    const signUp = await app.request("/api/auth/sign-up/email", { method: "POST", headers: { "content-type": "application/json", origin: "http://127.0.0.1:4400", [SETUP_CODE_HEADER]: TEST_SETUP_CODE }, body: JSON.stringify({ email, password: "correct-horse-battery", name: "Owner" }) });
    const cookie = signUp.headers.get("set-cookie")!.split(";")[0]!;
    const ws = await freshWorkspace(db);
    const uid = (await db.query("select id from users where email=$1", [email])).rows[0].id;
    await db.query("insert into memberships(workspace_id,user_id,role) values ($1,$2,'owner')", [ws, uid]);
    const me = await app.request("/api/me", { headers: { cookie } });
    const csrfCookie = me.headers.get("set-cookie")!.split(";")[0]!;
    const h = { cookie: `${cookie}; ${csrfCookie}`, "x-csrf": csrfCookie.split("=")[1]!, "content-type": "application/json" };
    const list = (await (await app.request(`/api/w/${ws}/modules`, { headers: { cookie } })).json()) as { modules: { id: string; enabled: boolean; core: boolean }[] };
    expect(list.modules.map((m) => `${m.id}:${m.enabled}`)).toEqual(["inbox:true", "tasks:true", "notes:true", "calendar:true", "views:true", "apps:true", "integrations:true", "crm:true", "projects:true", "finance:true"]);
    expect((await app.request(`/api/w/${ws}/modules/inbox`, { method: "PUT", headers: h, body: JSON.stringify({ enabled: false }) })).status).toBe(400);
    const off = await app.request(`/api/w/${ws}/modules/tasks`, { method: "PUT", headers: h, body: JSON.stringify({ enabled: false }) });
    expect(off.status).toBe(200);
    expect((await app.request(`/api/w/${ws}/ops/tasks_list`, { method: "POST", headers: h, body: "{}" })).status).toBe(403);
    const note = await app.request(`/api/w/${ws}/ops/notes_create`, { method: "POST", headers: h, body: JSON.stringify({ title: "From the UI" }) });
    expect(note.status).toBe(200);
    expect(((await note.json()) as { note: { createdBy: string } }).note.createdBy).toBe(`human:${uid}`);
    // Agent-only operations have no route for people.
    expect((await app.request(`/api/w/${ws}/ops/inbox_publish`, { method: "POST", headers: h, body: JSON.stringify({ dedupe_key: "x:1", kind: "report", title: "x" }) })).status).toBe(403);
    // A token can be issued with per-module grants (finding 6), and they are what it gets.
    await app.request(`/api/w/${ws}/modules/tasks`, { method: "PUT", headers: h, body: JSON.stringify({ enabled: true }) });
    expect((await app.request(`/api/w/${ws}/mcp-tokens`, { method: "POST", headers: h, body: JSON.stringify({ label: "bad", grants: ["billing:read"] }) })).status).toBe(400);
    const issued = await app.request(`/api/w/${ws}/mcp-tokens`, { method: "POST", headers: h, body: JSON.stringify({ label: "reader", grants: ["tasks:read"] }) });
    expect(issued.status).toBe(201);
    const scoped = (await issued.json()) as { token: string };
    const names = await tools(scoped.token);
    expect(names).toContain("tasks_list"); expect(names).not.toContain("tasks_create"); expect(names).not.toContain("inbox_publish");
  });
});

describe("M8 full Tasks and Notes (FR-TK-2, FR-NB-3)", () => {
  it("round-trips priority, tags, external_ref, reminder_at and filters by tag and priority", async () => {
    const ws = await freshWorkspace(db);
    const { task: created } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", {
      title: "Renew domain",
      priority: 1,
      tags: ["ops", "billing", "ops"],
      external_ref: "linear:OPS-42",
      reminder_at: "2026-12-05T14:00:00Z",
    });
    expect(created).toMatchObject({
      priority: 1,
      tags: ["ops", "billing"],
      parentId: null,
      owner: null,
      externalRef: "linear:OPS-42",
      deletedAt: null,
    });
    expect(Date.parse(created.reminderAt!)).toBe(Date.parse("2026-12-05T14:00:00Z"));

    const { task: other } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", {
      title: "Tidy desk",
      priority: 3,
      tags: ["home"],
    });
    const byTag = await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", { tag: "billing" });
    expect(byTag.tasks.map((t) => t.id)).toEqual([created.id]);
    const byPri = await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", { priority: 1 });
    expect(byPri.tasks.map((t) => t.id)).toEqual([created.id]);

    const { task: updated } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_update", {
      task_id: created.id,
      expected_version: created.version,
      priority: 2,
      tags: ["ops"],
      external_ref: null,
      reminder_at: null,
    });
    expect(updated).toMatchObject({ priority: 2, tags: ["ops"], externalRef: null, reminderAt: null });
    expect((await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", { priority: 3 })).tasks.map((t) => t.id)).toEqual([other.id]);
  });

  it("enforces one-level subtasks in the same workspace and returns them nested or by parent_id", async () => {
    const ws = await freshWorkspace(db);
    const otherWs = await freshWorkspace(db);
    const { task: parent } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", { title: "Launch site" });
    const { task: foreign } = await platform.runner.run<{ task: Task }>(human(otherWs), "tasks_create", { title: "Other workspace task" });
    // Cross-workspace parent is refused.
    await expect(platform.runner.run(human(ws), "tasks_create", { title: "Bad cross-ws", parent_id: foreign.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Valid subtask under parent.
    const { task: sub } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", { title: "Check DNS", parent_id: parent.id });
    expect(sub.parentId).toBe(parent.id);
    // A subtask cannot itself be a parent (one level only).
    await expect(platform.runner.run(human(ws), "tasks_create", { title: "Too deep", parent_id: sub.id })).rejects.toMatchObject({ code: "VALIDATION" });
    // A task cannot be its own parent.
    await expect(platform.runner.run(human(ws), "tasks_update", { task_id: parent.id, expected_version: parent.version, parent_id: parent.id })).rejects.toMatchObject({ code: "VALIDATION" });
    // A task that already has subtasks cannot become a subtask of another task.
    const { task: other } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", { title: "Another parent" });
    await expect(platform.runner.run(human(ws), "tasks_update", { task_id: parent.id, expected_version: parent.version, parent_id: other.id })).rejects.toMatchObject({ code: "VALIDATION" });
    // Updating an existing task to be a subtask of a subtask is refused.
    await expect(platform.runner.run(human(ws), "tasks_update", { task_id: other.id, expected_version: other.version, parent_id: sub.id })).rejects.toMatchObject({ code: "VALIDATION" });
    // Top-level listing includes subtasks nested under their parent (not duplicated at top level).
    const top = await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", {});
    expect(top.tasks.map((t) => t.id).sort()).toEqual([parent.id, other.id].sort());
    expect(top.tasks.find((t) => t.id === parent.id)!.subtasks!.map((s) => s.id)).toEqual([sub.id]);
    // Querying by parent_id returns the parent's subtasks directly.
    const byParent = await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", { parent_id: parent.id });
    expect(byParent.tasks.map((t) => t.id)).toEqual([sub.id]);
  });

  it("cancelling clears completedAt and hides tasks unless include_cancelled or status=cancelled", async () => {
    const ws = await freshWorkspace(db);
    const token = await runtimeToken(ws);
    const { task } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", { title: "Draft memo", assignee: "agent" });
    const { task: done } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_update", { task_id: task.id, expected_version: task.version, status: "done" });
    expect(done.completedAt).not.toBeNull();
    const { task: cancelled } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_update", { task_id: task.id, expected_version: done.version, status: "cancelled" });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.completedAt).toBeNull();

    // Default list and agent open-task view both omit cancelled tasks.
    expect((await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", {})).tasks).toEqual([]);
    expect((await call(token, "tasks_list", { assignee: "agent", status: "open" })).structuredContent.tasks).toEqual([]);
    // Explicit opt-ins include it.
    expect((await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", { include_cancelled: true })).tasks.map((t) => t.id)).toEqual([task.id]);
    expect((await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", { status: "cancelled" })).tasks.map((t) => t.id)).toEqual([task.id]);
  });

  it("soft-deletes and restores tasks (with subtasks) and notes, emits events without waking, and lists trash", async () => {
    const ws = await freshWorkspace(db);
    expect(tasksManifest.startOn).not.toContain("tasks.task.deleted");
    expect(tasksManifest.startOn).not.toContain("tasks.task.restored");
    expect(notesManifest.wakeOn).not.toContain("notes.note.deleted");
    expect(notesManifest.wakeOn).not.toContain("notes.note.restored");

    const { task: parent } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", { title: "Plan offsite" });
    const { task: subKeep } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", { title: "Book venue", parent_id: parent.id });
    const { task: subAlready } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", { title: "Old idea", parent_id: parent.id });
    // Delete one subtask earlier on its own.
    await platform.runner.run(human(ws), "tasks_delete", { task_id: subAlready.id, expected_version: subAlready.version });
    // Wrong version refused.
    await expect(platform.runner.run(human(ws), "tasks_delete", { task_id: parent.id, expected_version: 99 })).rejects.toMatchObject({ code: "CONFLICT_STATE" });
    // Deleting the parent soft-deletes its remaining active subtask too.
    const { task: deletedParent } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_delete", { task_id: parent.id, expected_version: parent.version });
    expect(deletedParent.deletedAt).not.toBeNull();
    expect((await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", {})).tasks).toEqual([]);
    const trash = await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", { in_trash: true });
    expect(trash.tasks.map((t) => t.id).sort()).toEqual([parent.id, subKeep.id, subAlready.id].sort());

    // Restoring the parent restores subKeep (deleted with it), while subAlready stays in trash.
    const { task: restoredParent } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_restore", { task_id: parent.id, expected_version: deletedParent.version });
    expect(restoredParent.deletedAt).toBeNull();
    const active = await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", {});
    expect(active.tasks.map((t) => t.id)).toEqual([parent.id]);
    expect(active.tasks[0]!.subtasks!.map((s) => s.id)).toEqual([subKeep.id]);
    expect((await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", { in_trash: true })).tasks.map((t) => t.id)).toEqual([subAlready.id]);

    // Notes delete, trash list, and restore; linked tasks stay untouched, and workspace_unlink removes a link.
    const { note } = await platform.runner.run<{ note: Note }>(human(ws), "notes_create", { title: "Scratchpad", body: "Temporary notes" });
    const { task: linkedTask } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", { title: "Follow up from scratchpad" });
    await platform.runner.run(human(ws), "workspace_link", { from: note.ref, to: linkedTask.ref, kind: "related" });
    expect((await platform.runner.run<{ linked: { ref: string }[] }>(human(ws), "workspace_get_context", { ref: note.ref })).linked.map((l) => l.ref)).toEqual([linkedTask.ref]);
    await platform.runner.run(human(ws), "workspace_unlink", { from: note.ref, to: linkedTask.ref, kind: "related" });
    expect((await platform.runner.run<{ linked: { ref: string }[] }>(human(ws), "workspace_get_context", { ref: note.ref })).linked).toEqual([]);
    // Re-link and verify deleting the note leaves the linked task untouched.
    await platform.runner.run(human(ws), "workspace_link", { from: note.ref, to: linkedTask.ref, kind: "related" });
    await expect(platform.runner.run(human(ws), "notes_delete", { note_id: note.id, expected_version: 5 })).rejects.toMatchObject({ code: "CONFLICT_STATE" });
    const { note: deletedNote } = await platform.runner.run<{ note: Note }>(human(ws), "notes_delete", { note_id: note.id, expected_version: note.version });
    expect(deletedNote.deletedAt).not.toBeNull();
    expect((await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", {})).tasks.map((t) => t.id)).toContain(linkedTask.id);
    expect((await platform.runner.run<{ notes: Note[] }>(human(ws), "notes_list", {})).notes).toEqual([]);
    expect((await platform.runner.run<{ notes: Note[] }>(human(ws), "notes_list", { in_trash: true })).notes.map((n) => n.id)).toEqual([note.id]);
    const { note: restoredNote } = await platform.runner.run<{ note: Note }>(human(ws), "notes_restore", { note_id: note.id, expected_version: deletedNote.version });
    expect(restoredNote.deletedAt).toBeNull();
    expect((await platform.runner.run<{ notes: Note[] }>(human(ws), "notes_list", {})).notes.map((n) => n.id)).toEqual([note.id]);

    const verbs = (await db.query("select verb from actions where workspace_id=$1 order by seq", [ws])).rows.map((r) => r.verb);
    expect(verbs).toEqual(expect.arrayContaining(["tasks.task.deleted", "tasks.task.restored", "notes.note.deleted", "notes.note.restored"]));
  });

  it("removes a link of any kind it was made with: a card's own kind is not one of the four (found typing the web's calls)", async () => {
    const ws = await freshWorkspace(db); const token = await runtimeToken(ws);
    const { note } = await platform.runner.run<{ note: Note }>(human(ws), "notes_create", { title: "Acme prep", body: "Agenda" });
    const pub = (await call(token, "inbox_publish", { dedupe_key: "briefing:acme", kind: "report", title: "Briefing for Acme", links: [{ ref: note.ref, kind: "briefing" }] })).structuredContent;
    const card = `inbox:card:${pub.card_id}`;
    const linked = async () => (await platform.runner.run<{ linked: { ref: string; kind: string; direction: string }[] }>(human(ws), "workspace_get_context", { ref: note.ref })).linked;
    expect(await linked()).toMatchObject([{ ref: card, kind: "briefing", direction: "in" }]);
    // An empty kind names links of that kind only, never every link between the two (Codex, final review).
    expect(await platform.runner.run(human(ws), "workspace_unlink", { from: card, to: note.ref, kind: "" })).toEqual({ ok: true, removed: false });
    expect(await platform.runner.run(human(ws), "workspace_unlink", { from: card, to: note.ref, kind: "briefing" })).toEqual({ ok: true, removed: true });
    expect(await linked()).toEqual([]);
  });

  it("leaves deleted records out of search, context, links, change feed, and agent open-task views", async () => {
    const ws = await freshWorkspace(db);
    const token = await runtimeToken(ws);
    const { note: liveNote } = await platform.runner.run<{ note: Note }>(human(ws), "notes_create", { title: "Zephyr live", body: "Zephyr architecture" });
    const { note: deadNote } = await platform.runner.run<{ note: Note }>(human(ws), "notes_create", { title: "Zephyr deleted", body: "Zephyr secret" });
    const { task: deadTask } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", {
      title: "Zephyr agent task",
      assignee: "agent",
      links: [{ ref: liveNote.ref, kind: "source" }],
    });
    await platform.runner.run(human(ws), "notes_delete", { note_id: deadNote.id, expected_version: deadNote.version });
    await platform.runner.run(human(ws), "tasks_delete", { task_id: deadTask.id, expected_version: deadTask.version });

    const hits = (await call(token, "workspace_search", { query: "zephyr" })).structuredContent.results.map((r: { ref: string }) => r.ref);
    expect(hits).toEqual([liveNote.ref]);
    expect((await call(token, "workspace_get_context", { ref: deadNote.ref })).structuredContent).toMatchObject({ found: false });
    expect((await call(token, "workspace_get_context", { ref: deadTask.ref })).structuredContent).toMatchObject({ found: false });
    expect((await call(token, "workspace_get_context", { ref: liveNote.ref })).structuredContent.linked).toEqual([]);
    expect((await call(token, "tasks_list", { assignee: "agent", status: "open" })).structuredContent.tasks).toEqual([]);

    const feedRefs = (await call(token, "workspace_changes", {})).structuredContent.changes.map((c: { ref: string }) => c.ref);
    expect(feedRefs).toEqual([liveNote.ref]);
  });

  it("purges tasks and notes deleted more than 30 days ago along with their entity_links, keeping younger ones", async () => {
    const ws = await freshWorkspace(db);
    const { note: keepNote } = await platform.runner.run<{ note: Note }>(human(ws), "notes_create", { title: "Active anchor", body: "Keep" });
    const { note: oldNote } = await platform.runner.run<{ note: Note }>(human(ws), "notes_create", { title: "Old trash note", body: "Purge me" });
    const { note: youngNote } = await platform.runner.run<{ note: Note }>(human(ws), "notes_create", { title: "Young trash note", body: "Keep me" });
    const { task: oldTask } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", { title: "Old trash task", links: [{ ref: keepNote.ref, kind: "source" }] });
    const { task: youngTask } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", { title: "Young trash task", links: [{ ref: keepNote.ref, kind: "source" }] });
    const { task: liveTask } = await platform.runner.run<{ task: Task }>(human(ws), "tasks_create", { title: "Live task", links: [{ ref: oldNote.ref, kind: "source" }] });

    await platform.runner.run(human(ws), "tasks_delete", { task_id: oldTask.id, expected_version: oldTask.version });
    await platform.runner.run(human(ws), "tasks_delete", { task_id: youngTask.id, expected_version: youngTask.version });
    await platform.runner.run(human(ws), "notes_delete", { note_id: oldNote.id, expected_version: oldNote.version });
    await platform.runner.run(human(ws), "notes_delete", { note_id: youngNote.id, expected_version: youngNote.version });

    await db.query("update tasks set deleted_at = now() - interval '31 days' where workspace_id=$1 and id=$2", [ws, oldTask.id]);
    await db.query("update tasks set deleted_at = now() - interval '10 days' where workspace_id=$1 and id=$2", [ws, youngTask.id]);
    await db.query("update notes set deleted_at = now() - interval '31 days' where workspace_id=$1 and id=$2", [ws, oldNote.id]);
    await db.query("update notes set deleted_at = now() - interval '10 days' where workspace_id=$1 and id=$2", [ws, youngNote.id]);

    expect(await sweepTrash(db, platform.modules.find((m) => m.manifest.id === "tasks")!.trash!)).toBeGreaterThanOrEqual(1);
    expect(await sweepTrash(db, platform.modules.find((m) => m.manifest.id === "notes")!.trash!)).toBeGreaterThanOrEqual(1);

    const remainingTasks = (await db.query<{ id: string }>("select id from tasks where workspace_id=$1", [ws])).rows.map((r) => r.id).sort();
    expect(remainingTasks).toEqual([youngTask.id, liveTask.id].sort());
    const remainingNotes = (await db.query<{ id: string }>("select id from notes where workspace_id=$1", [ws])).rows.map((r) => r.id).sort();
    expect(remainingNotes).toEqual([keepNote.id, youngNote.id].sort());

    const remainingLinks = (await db.query<{ from_ref: string; to_ref: string }>("select from_ref, to_ref from entity_links where workspace_id=$1", [ws])).rows;
    expect(remainingLinks).toEqual([{ from_ref: youngTask.ref, to_ref: keepNote.ref }]);
  });
});

describe("task planning (spec 2026-12-01 §3.0)", () => {
  const create = async (ws: string, input: Record<string, unknown>) => (await platform.runner.run(human(ws), "tasks_create", input) as { task: Task }).task;

  it("moving a planned block changes planned_at and leaves due_at alone", async () => {
    const ws = await freshWorkspace(db);
    const t = await create(ws, { title: "Write proposal", due_at: "2026-12-04T22:00:00.000Z", planned_at: "2026-12-03T14:00:00.000Z", estimate_minutes: 60 });
    const moved = (await platform.runner.run(human(ws), "tasks_update", { task_id: t.id, expected_version: t.version, planned_at: "2026-12-03T18:30:00.000Z", estimate_minutes: 90 }) as { task: Task }).task;
    expect(moved).toMatchObject({ plannedAt: "2026-12-03T18:30:00.000Z", estimateMinutes: 90, dueAt: "2026-12-04T22:00:00.000Z" });
  });

  it("completing a weekly task creates exactly one next task, due a week later, even when the completion is replayed", async () => {
    const ws = await freshWorkspace(db);
    const t = await create(ws, { title: "Send the weekly update", due_at: "2027-12-06T14:00:00.000Z", recurrence: "FREQ=WEEKLY;BYDAY=MO", planned_at: "2027-12-06T13:00:00.000Z", estimate_minutes: 30 });
    // The due date is in the future, so the next one is the following Monday, at the same wall-clock time.
    const done = { task_id: t.id, expected_version: t.version, status: "done", idempotency_key: "complete-weekly-1" } as const;
    const first = await platform.runner.run(human(ws), "tasks_update", done) as { task: Task; next_task?: Task };
    const replay = await platform.runner.run(human(ws), "tasks_update", done) as { task: Task; next_task?: Task };
    expect(first.next_task).toMatchObject({ title: "Send the weekly update", dueAt: "2027-12-13T14:00:00.000Z", plannedAt: "2027-12-13T13:00:00.000Z", recurrence: "FREQ=WEEKLY;BYDAY=MO", status: "open" });
    expect(first.task.actualMinutes).toBe(30);
    expect(replay.next_task?.id).toBe(first.next_task!.id);
    const open = (await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", { status: "open" })).tasks;
    expect(open.map((x) => x.title)).toEqual(["Send the weekly update"]);
  });

  it("a repeating task planned with no deadline repeats its plan; a reopen takes back the untouched next one, so the series never forks (Fable review, final QA)", async () => {
    const ws = await freshWorkspace(db);
    const t = await create(ws, { title: "Plan the week", planned_at: "2027-12-06T14:00:00.000Z", estimate_minutes: 45, recurrence: "FREQ=WEEKLY" });
    const first = await platform.runner.run(human(ws), "tasks_update", { task_id: t.id, expected_version: t.version, status: "done" }) as { task: Task; next_task?: Task };
    expect(first.next_task).toMatchObject({ dueAt: null, plannedAt: "2027-12-13T14:00:00.000Z", estimateMinutes: 45 });
    const reopened = (await platform.runner.run(human(ws), "tasks_update", { task_id: t.id, expected_version: first.task.version, status: "open" }) as { task: Task }).task;
    const openNow = (await platform.runner.run(human(ws), "tasks_list", { status: "open" }) as { tasks: Task[] }).tasks.filter((x) => x.title === "Plan the week");
    expect(openNow.map((x) => x.id)).toEqual([t.id]);
    const again = await platform.runner.run(human(ws), "tasks_update", { task_id: t.id, expected_version: reopened.version, status: "done" }) as { task: Task; next_task?: Task };
    expect(again.next_task).toMatchObject({ plannedAt: "2027-12-13T14:00:00.000Z", status: "open" });
    // A next one that was edited stays when the earlier one is reopened, and completing that again makes no second one.
    const edited = await platform.runner.run(human(ws), "tasks_update", { task_id: again.next_task!.id, expected_version: again.next_task!.version, notes: "Bring the numbers" }) as { task: Task };
    const reopen2 = (await platform.runner.run(human(ws), "tasks_update", { task_id: t.id, expected_version: again.task.version, status: "open" }) as { task: Task }).task;
    const third = await platform.runner.run(human(ws), "tasks_update", { task_id: t.id, expected_version: reopen2.version, status: "done" }) as { task: Task; next_task?: Task };
    expect(third.next_task).toBeUndefined();
    expect((await platform.runner.run(human(ws), "tasks_list", { status: "open" }) as { tasks: Task[] }).tasks.filter((x) => x.title === "Plan the week").map((x) => x.id)).toEqual([edited.task.id]);
    await expect(create(ws, { title: "Three times", recurrence: "FREQ=DAILY;COUNT=3" })).rejects.toThrow(/UNTIL/);
  });

  it("two repeating tasks with one title each keep their own series; a renamed next one isn't made twice; a trashed link doesn't stop a tick (Codex QA 2026-12-02)", async () => {
    const ws = await freshWorkspace(db);
    const finish = async (t: Task) => await platform.runner.run(human(ws), "tasks_update", { task_id: t.id, expected_version: t.version, status: "done" }) as { task: Task; next_task?: Task };
    const note = (await platform.runner.run(human(ws), "notes_create", { title: "Template" }) as { note: { id: string; ref: string; version: number } }).note;
    const mon = await create(ws, { title: "Send weekly report", due_at: "2027-12-06T14:00:00.000Z", recurrence: "FREQ=WEEKLY", links: [{ ref: note.ref, kind: "about" }] });
    await create(ws, { title: "Send weekly report", due_at: "2027-12-07T14:00:00.000Z", recurrence: "FREQ=WEEKLY" });
    await platform.runner.run(human(ws), "notes_delete", { note_id: note.id, expected_version: note.version });
    const first = await finish(mon);
    expect(first.next_task?.dueAt).toBe("2027-12-13T14:00:00.000Z");
    const renamed = (await platform.runner.run(human(ws), "tasks_update", { task_id: first.next_task!.id, expected_version: first.next_task!.version, title: "Send the report to Dana" }) as { task: Task }).task;
    const open = (await platform.runner.run(human(ws), "tasks_update", { task_id: mon.id, expected_version: first.task.version, status: "open" }) as { task: Task }).task;
    expect((await finish(open)).next_task).toBeUndefined();
    expect((await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", { status: "open" })).tasks.map((t) => t.title).sort()).toEqual([renamed.title, "Send weekly report"].sort());
  });

  it("the upgrade pairs a repeating task made before it with its next one, even renamed and reopened (migration 0020)", async () => {
    const ws = await freshWorkspace(db);
    const t = await create(ws, { title: "Weekly", due_at: "2027-12-06T14:00:00.000Z", recurrence: "FREQ=WEEKLY" });
    const done = await platform.runner.run(human(ws), "tasks_update", { task_id: t.id, expected_version: t.version, status: "done" }) as { task: Task; next_task?: Task };
    const next = (await platform.runner.run(human(ws), "tasks_update", { task_id: done.next_task!.id, expected_version: done.next_task!.version, title: "Weekly, for Dana" }) as { task: Task }).task;
    await platform.runner.run(human(ws), "tasks_update", { task_id: t.id, expected_version: done.task.version, status: "open" });
    await db.query("update tasks set repeat_of=null where workspace_id=$1", [ws]);
    const sql = readFileSync(new URL("../src/db/migrations/0020_task_repeat_of.sql", import.meta.url), "utf8");
    await db.query(sql.slice(sql.indexOf("update tasks n"), sql.indexOf("create index")));
    expect((await db.query("select id, repeat_of from tasks where workspace_id=$1 and repeat_of is not null", [ws])).rows).toEqual([{ id: next.id, repeat_of: t.id }]);
  });

  it("a task read by its link says what blocks it and where the agent is, as the list does (Codex QA 2026-12-02)", async () => {
    const ws = await freshWorkspace(db);
    const a = await create(ws, { title: "First" }); const b = await create(ws, { title: "Second", assignee: "agent" });
    await platform.runner.run(human(ws), "tasks_update", { task_id: b.id, expected_version: b.version, blocked_by_add: [a.id] });
    const rec = (await platform.runner.run<{ record: { record: Task } }>(human(ws), "workspace_get_context", { ref: b.ref }));
    expect(JSON.stringify(rec)).toContain('"title":"First"');
    expect(JSON.stringify(rec)).toContain('"state":"waiting"');
  });

  it("reopening an older occurrence leaves the series' current open task alone (Fable review)", async () => {
    const ws = await freshWorkspace(db);
    const t1 = await create(ws, { title: "Stand-up notes", due_at: "2027-12-06T14:00:00.000Z", recurrence: "FREQ=DAILY" });
    const a = await platform.runner.run(human(ws), "tasks_update", { task_id: t1.id, expected_version: t1.version, status: "done" }) as { task: Task; next_task?: Task };
    const t2 = a.next_task!;
    await new Promise((r) => setTimeout(r, 5));
    const b = await platform.runner.run(human(ws), "tasks_update", { task_id: t2.id, expected_version: t2.version, status: "done" }) as { task: Task; next_task?: Task };
    const t3 = b.next_task!;
    await platform.runner.run(human(ws), "tasks_update", { task_id: t1.id, expected_version: a.task.version, status: "open" });
    const open = (await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", { status: "open" })).tasks.map((x) => x.id).sort();
    expect(open).toEqual([t1.id, t3.id].sort());
  });

  it("a dependency that closes a loop is refused", async () => {
    const ws = await freshWorkspace(db);
    const a = await create(ws, { title: "A" }); const b = await create(ws, { title: "B" }); const c = await create(ws, { title: "C" });
    const upd = async (t: Task, add: string[]) => (await platform.runner.run(human(ws), "tasks_update", { task_id: t.id, expected_version: (await platform.runner.run<{ tasks: Task[] }>(human(ws), "tasks_list", {})).tasks.find((x) => x.id === t.id)!.version, blocked_by_add: add }) as { task: Task }).task;
    expect((await upd(b, [a.id])).blocked).toBe(true); // A blocks B
    await upd(c, [b.id]); // B blocks C
    await expect(upd(a, [c.id])).rejects.toThrow(/loop/); // C blocking A would close A → B → C → A
  });
});

describe("the agent's review recipes (spec 2026-12-01 §5 phase 5)", () => {
  it("every dedupe key a guide names is a valid key once its placeholders are filled", async () => {
    const { HOUSE_RULES } = await import("../src/core/house-rules.js");
    const { DedupeKey } = await import("@dayline/contracts");
    const text = [...HOUSE_RULES, ...platform.modules.map((m) => m.guide ?? "")].join("\n");
    // Each quoted key, as the guides write it: "recipe:<placeholder>:…".
    // Every quoted token with a colon before any space (so "Crm-review:…" or "crm_review:…" is checked too, not skipped),
    // and every key written bare after dedupe_key.
    const keys = [...text.matchAll(/"([A-Za-z0-9][^"\s:]*:[^"]*)"/g), ...text.matchAll(/dedupe_key ([A-Za-z0-9][^\s"<:]*:(?:<[^>]*>|[^\s",;)<])+)/g)].map((m) => m[1]!)
      .filter((k) => !/^https?:/.test(k));
    expect(keys.length).toBeGreaterThanOrEqual(15);
    const filled = keys.map((k) => [k, k.replace(/<[^>]*>/g, "x1-2").replace(/…/g, "x")] as const);
    expect(filled.filter(([, k]) => !DedupeKey.safeParse(k).success).map(([k]) => k)).toEqual([]);
  });
});
