import { describe, it, expect, beforeAll } from "vitest";
import { randomBytes } from "node:crypto";
import { testDb, freshWorkspace } from "./helpers.js";
import { createApp } from "../src/http/app.js";
import { createAuth, migrateAuth } from "../src/core/auth.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { RealtimeHub } from "../src/core/realtime.js";
import { createMcpToken } from "../src/core/mcp-tokens.js";
import { loadConfig } from "../src/config.js";
import { createPlatform } from "../src/modules/index.js";
import type { Platform } from "../src/core/platform.js";
import { sweepTrash } from "../src/core/trash.js";
import type { FinanceSummary, Invoice, Project, RecordActivity, Task } from "@dayline/contracts";
import type { Db } from "../src/db/pool.js";

/**
 * Projects (ADR-043), Finance (ADR-044) and the record activity read (FR-AI-2): the module contract, exact
 * money, the invoice lifecycle, derived progress under the Tasks grant, trash and purge.
 */
let db: Db;
let app: ReturnType<typeof createApp>;
let platform: Platform;
const cfg = loadConfig({
  DATABASE_URL: "postgres://unused",
  DAYLINE_MASTER_KEY: randomBytes(32).toString("base64"),
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  DAYLINE_PUBLIC_URL: "http://127.0.0.1:4400",
} as NodeJS.ProcessEnv);

beforeAll(async () => {
  db = await testDb();
  const a = createAuth(db, cfg);
  await migrateAuth(a.options);
  const inbox = new InboxService(db);
  platform = createPlatform(db, inbox);
  app = createApp({ db, auth: a.auth, inbox, hub: new RealtimeHub(), platform, version: "test", publicUrl: "http://127.0.0.1:4400" });
});

async function call(token: string, name: string, args: unknown) {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return ((await res.json()) as { result: { structuredContent?: any; isError?: boolean } }).result;
}
async function runtimeToken(ws: string, grants?: string[]) {
  await db.query("insert into secrets(workspace_id,id,kind,ciphertext,nonce,key_version) values ($1,'sec_t','runtime',$2,$2,1) on conflict do nothing", [ws, Buffer.from([0])]);
  await db.query("insert into runtime_connections(workspace_id,id,type,label,config,secret_ref) values ($1,'rtc_t','talon','Talon','{}','sec_t') on conflict do nothing", [ws]);
  return (await createMcpToken(db, { workspaceId: ws, actorType: "runtime", actorLabel: "talon", connectionId: "rtc_t", scopes: ["rw"], grants: grants ?? null })).token;
}
const human = (ws: string) => ({ workspaceId: ws, actor: "human:usr_test", role: "owner" as const });
const run = <T>(ws: string, op: string, input: unknown) => platform.runner.run<T>(human(ws), op, input);

describe("projects", () => {
  it("creates a project with milestones, derives progress from linked tasks, completes milestones and the project", async () => {
    const ws = await freshWorkspace(db);
    const p = (await run<{ project: Project }>(ws, "projects_create", { name: "Website rebuild", target_date: "2026-12-20", milestones: [{ title: "Design" }, { title: "Build", due_date: "2026-12-10" }] })).project;
    expect(p.milestones.map((m) => m.title)).toEqual(["Design", "Build"]);
    expect(p.progress).toBeNull(); // write responses carry no task data
    const t1 = (await run<{ task: Task }>(ws, "tasks_create", { title: "Wireframes", links: [{ ref: p.ref, kind: "about" }] })).task;
    await run(ws, "tasks_create", { title: "CMS setup", links: [{ ref: p.ref, kind: "about" }] });
    await run(ws, "tasks_update", { task_id: t1.id, expected_version: t1.version, status: "done" });
    const listed = (await run<{ items: Project[] }>(ws, "projects_list", {})).items[0]!;
    expect(listed.progress).toEqual({ open: 1, done: 1 });
    expect(listed.nextMilestone?.title).toBe("Design");
    const done = (await run<{ project: Project }>(ws, "projects_milestone_update", { milestone_id: p.milestones[0]!.id, done: true })).project;
    expect(done.nextMilestone?.title).toBe("Build");
    const fin = (await run<{ project: Project }>(ws, "projects_update", { project_id: p.id, expected_version: done.version, status: "done" })).project;
    expect(fin.completedAt).not.toBeNull();
    const verbs = (await db.query<{ verb: string }>("select verb from actions where workspace_id=$1 and subject=$2 order by seq", [ws, p.ref])).rows.map((r) => r.verb);
    expect(verbs).toEqual(expect.arrayContaining(["projects.project.created", "projects.milestone.completed", "projects.project.completed"]));
  });

  it("a removed phase comes back as itself: its id, place, dates and when it was done, with the tasks nobody moved since (Codex QA 2026-12-02)", async () => {
    const ws = await freshWorkspace(db);
    const p = (await run<{ project: Project }>(ws, "projects_create", { name: "Launch", milestones: [{ title: "A" }, { title: "B", start_date: "2026-12-01", due_date: "2026-12-05" }, { title: "C" }] })).project;
    const [, b, c] = p.milestones;
    const made = async (title: string) => (await run<{ task: { id: string } }>(ws, "tasks_create", { title, links: [{ ref: p.ref, kind: "about" }] })).task.id;
    const t1 = await made("One"), t2 = await made("Two");
    await run(ws, "projects_phase_assign", { project_id: p.id, milestone_id: b!.id, task_ids: [t1, t2] });
    const before = (await run<{ project: Project }>(ws, "projects_milestone_update", { milestone_id: b!.id, done: true })).project.milestones[1]!;
    await run(ws, "projects_milestone_delete", { milestone_id: b!.id });
    await run(ws, "projects_phase_assign", { project_id: p.id, milestone_id: c!.id, task_ids: [t2] });
    const back = (await run<{ project: Project }>(ws, "projects_milestone_restore", { project_id: p.id, milestone_id: b!.id })).project;
    expect(back.milestones.map((m) => m.title)).toEqual(["A", "B", "C"]);
    expect(Date.parse(back.milestones[1]!.doneAt!)).toBe(Date.parse(before.doneAt!));
    expect(back.milestones[1]).toMatchObject({ id: b!.id, startDate: "2026-12-01", dueDate: "2026-12-05" });
    const plan = await run<{ phases: { phase: { id: string }; tasks: { id: string }[] }[] }>(ws, "projects_plan", { project_id: p.id });
    expect(plan.phases.map((x) => x.tasks.map((t) => t.id))).toEqual([[], [t1], [t2]]);
    const done = await db.query("select 1 from actions where workspace_id=$1 and verb='projects.milestone.completed'", [ws]);
    expect(done.rowCount).toBe(1);
  });

  it("moving a milestone renumbers its siblings, so none share a place (Codex C8)", async () => {
    const ws = await freshWorkspace(db);
    const p = (await run<{ project: Project }>(ws, "projects_create", { name: "Launch", milestones: [{ title: "A" }, { title: "B" }, { title: "C" }] })).project;
    const moved = (await run<{ project: Project }>(ws, "projects_milestone_update", { milestone_id: p.milestones[2]!.id, position: 0 })).project;
    expect(moved.milestones.map((m) => m.title)).toEqual(["C", "A", "B"]);
    expect(moved.milestones.map((m) => m.position)).toEqual([0, 1, 2]);
    expect(moved.nextMilestone?.title).toBe("C");
  });

  it("a token without Tasks read sees no progress; trash, restore and purge", async () => {
    const ws = await freshWorkspace(db);
    const p = (await run<{ project: Project }>(ws, "projects_create", { name: "Gated" })).project;
    await run(ws, "tasks_create", { title: "Private", links: [{ ref: p.ref, kind: "about" }] });
    const only = await runtimeToken(ws, ["projects:read"]);
    expect(((await call(only, "projects_list", {})).structuredContent as { items: Project[] }).items[0]!.progress).toBeNull();
    expect(((await call(only, "workspace_get_context", { ref: p.ref })).structuredContent as { record: Project }).record.progress).toBeNull();
    const del = (await run<{ project: Project }>(ws, "projects_delete", { project_id: p.id, expected_version: p.version })).project;
    expect((await run<{ items: Project[] }>(ws, "projects_list", {})).items).toHaveLength(0);
    expect((await run<{ items: Project[] }>(ws, "projects_list", { in_trash: true })).items).toHaveLength(1);
    await run(ws, "projects_restore", { project_id: p.id, expected_version: del.version });
    const again = (await run<{ items: Project[] }>(ws, "projects_list", {})).items[0]!;
    await run(ws, "projects_delete", { project_id: p.id, expected_version: again.version });
    await db.query("update projects set deleted_at = now() - interval '31 days' where workspace_id=$1 and id=$2", [ws, p.id]);
    expect(await sweepTrash(db, platform.modules.find((m) => m.manifest.id === "projects")!.trash!)).toBeGreaterThanOrEqual(1);
    expect((await db.query("select 1 from entity_links where workspace_id=$1 and (from_ref=$2 or to_ref=$2)", [ws, p.ref])).rowCount).toBe(0);
  });
});

describe("finance", () => {
  it("numbers invoices, totals exactly with tax, and moves draft → sent → paid with payments", async () => {
    const ws = await freshWorkspace(db);
    const a = (await run<{ invoice: Invoice }>(ws, "finance_invoice_create", { bill_to: "Acme Ltd", currency: "cad", tax_rate: "0.13", due_date: "2026-12-31",
      lines: [{ description: "Setup", unit_price: "2500.00" }, { description: "Hours", quantity: "3.5", unit_price: "120.10" }] })).invoice;
    // Left out, the currency is USD (founder, 2026-11-30); a code given is kept.
    const b = (await run<{ invoice: Invoice }>(ws, "finance_invoice_create", {})).invoice;
    expect([a.number, b.number]).toEqual(["INV-0001", "INV-0002"]);
    expect([a.currency, b.currency]).toEqual(["CAD", "USD"]);
    // 2500.00 + round(3.5 * 120.10, 2) = 2500.00 + 420.35 = 2920.35; tax 13% = 379.65; total 3300.00
    expect([a.subtotal.amount, a.tax.amount, a.total.amount, a.balance.amount]).toEqual(["2920.35", "379.65", "3300.00", "3300.00"]);
    const pay = await platform.runner.run(human(ws), "finance_payment_record", { invoice_id: a.id, amount: "100.00", paid_on: "2026-11-29" }).catch((e: unknown) => e as Error);
    expect(String((pay as Error).message)).toMatch(/mark the invoice sent/);
    const sent = (await run<{ invoice: Invoice }>(ws, "finance_invoice_status", { invoice_id: a.id, expected_version: a.version, action: "mark_sent" })).invoice;
    expect(sent.status).toBe("sent");
    expect(sent.issueDate).not.toBeNull();
    const edit = await platform.runner.run(human(ws), "finance_invoice_update", { invoice_id: a.id, expected_version: sent.version, lines: [] }).catch((e: unknown) => e as Error);
    expect(String((edit as Error).message)).toMatch(/only while the invoice is a draft/);
    const part = (await run<{ invoice: Invoice }>(ws, "finance_payment_record", { invoice_id: a.id, amount: "1300.00", paid_on: "2026-11-29" })).invoice;
    expect([part.status, part.paid.amount, part.balance.amount]).toEqual(["sent", "1300.00", "2000.00"]);
    const paid = (await run<{ invoice: Invoice }>(ws, "finance_payment_record", { invoice_id: a.id, amount: "2000.00", paid_on: "2026-11-29" })).invoice;
    expect(paid.status).toBe("paid");
    expect(paid.paidAt).not.toBeNull();
    // Voiding a payment reopens it.
    const reopened = (await run<{ invoice: Invoice }>(ws, "finance_payment_void", { payment_id: paid.payments[1]!.id, reason: "Recorded twice" })).invoice;
    expect(reopened.status).toBe("sent");
    const verbs = (await db.query<{ verb: string }>("select verb from actions where workspace_id=$1 and subject=$2", [ws, a.ref])).rows.map((r) => r.verb);
    expect(verbs).toEqual(expect.arrayContaining(["finance.invoice.created", "finance.invoice.sent", "finance.payment.recorded", "finance.invoice.paid"]));
    // Only drafts delete; a sent invoice voids.
    const delSent = await platform.runner.run(human(ws), "finance_invoice_delete", { invoice_id: a.id, expected_version: reopened.version }).catch((e: unknown) => e as Error);
    expect(String((delSent as Error).message)).toMatch(/only a draft can be deleted/);
    await run(ws, "finance_invoice_delete", { invoice_id: b.id, expected_version: b.version });
    expect((await run<{ items: Invoice[] }>(ws, "finance_list", { kind: "invoice" })).items.map((i) => i.number)).toEqual(["INV-0001"]);
  });

  it("refuses overpayment, voids a payment with its reason, and reopens only while a balance remains (KaizenOS lifecycle, Codex C3)", async () => {
    const ws = await freshWorkspace(db);
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: (await run<FinanceSummary>(ws, "finance_summary", {})).timezone }).format(new Date());
    let i = (await run<{ invoice: Invoice }>(ws, "finance_invoice_create", { currency: "USD", lines: [{ description: "Work", unit_price: "100.00" }] })).invoice;
    i = (await run<{ invoice: Invoice }>(ws, "finance_invoice_status", { invoice_id: i.id, expected_version: i.version, action: "mark_sent" })).invoice;
    await run(ws, "finance_payment_record", { invoice_id: i.id, amount: "40.00", paid_on: today });
    const over = await run(ws, "finance_payment_record", { invoice_id: i.id, amount: "60.01", paid_on: today }).catch((e: unknown) => e as Error);
    expect((over as Error).message).toMatch(/more than the 60.00 USD still owed/);
    i = (await run<{ invoice: Invoice }>(ws, "finance_payment_record", { invoice_id: i.id, amount: "60.00", paid_on: today })).invoice;
    expect(i.status).toBe("paid");
    const forty = i.payments.find((x) => x.amount === "40.00")!;
    i = (await run<{ invoice: Invoice }>(ws, "finance_payment_void", { payment_id: forty.id, reason: "Bounced" })).invoice;
    expect([i.status, i.paid.amount, i.balance.amount]).toEqual(["sent", "60.00", "40.00"]);
    expect(i.payments.find((x) => x.id === forty.id)).toMatchObject({ voidReason: "Bounced" });
    const again = await run(ws, "finance_payment_void", { payment_id: forty.id, reason: "Twice" }).catch((e: unknown) => e as Error);
    expect((again as Error).message).toMatch(/already void/);
    const voidInv = await run(ws, "finance_invoice_status", { invoice_id: i.id, expected_version: i.version, action: "void" }).catch((e: unknown) => e as Error);
    expect((voidInv as Error).message).toMatch(/void its payments first/);
    const sum = await run<FinanceSummary>(ws, "finance_summary", {});
    expect(sum.currencies.find((c) => c.currency === "USD")?.outstanding.amount).toBe("40.00");
    // A voided payment isn't money in this month either (E2E finding: the header kept it).
    expect(sum.currencies.find((c) => c.currency === "USD")?.paidThisMonth.amount).toBe("60.00");
  });

  it("a paid invoice that stays covered after a void stays paid (Codex L14: payments recorded before overpayment was refused)", async () => {
    const ws = await freshWorkspace(db);
    let i = (await run<{ invoice: Invoice }>(ws, "finance_invoice_create", { currency: "USD", lines: [{ description: "Work", unit_price: "100.00" }] })).invoice;
    i = (await run<{ invoice: Invoice }>(ws, "finance_invoice_status", { invoice_id: i.id, expected_version: i.version, action: "mark_sent" })).invoice;
    i = (await run<{ invoice: Invoice }>(ws, "finance_payment_record", { invoice_id: i.id, amount: "100.00", paid_on: "2026-11-01" })).invoice;
    // An extra payment as data from before migration 0012 could hold it.
    await db.query("insert into finance_payments(workspace_id,id,invoice_id,amount,paid_on,created_by) values ($1,'pay_legacy',$2,30.00,'2026-11-02','human:usr_test')", [ws, i.id]);
    const after = (await run<{ invoice: Invoice }>(ws, "finance_payment_void", { payment_id: "pay_legacy", reason: "Recorded twice" })).invoice;
    expect([after.status, after.balance.amount]).toEqual(["paid", "0.00"]);
    const first = after.payments.find((x) => x.id !== "pay_legacy")!;
    const reopened = (await run<{ invoice: Invoice }>(ws, "finance_payment_void", { payment_id: first.id, reason: "Bounced" })).invoice;
    expect([reopened.status, reopened.balance.amount]).toEqual(["sent", "100.00"]);
  });

  it("refuses to send an invoice for 0.00 (Codex L9; KaizenOS refuses a zero total too)", async () => {
    const ws = await freshWorkspace(db);
    const i = (await run<{ invoice: Invoice }>(ws, "finance_invoice_create", { currency: "USD", lines: [{ description: "Courtesy", unit_price: "0.00" }] })).invoice;
    const sent = await run(ws, "finance_invoice_status", { invoice_id: i.id, expected_version: i.version, action: "mark_sent" }).catch((e: unknown) => e as Error);
    expect((sent as Error).message).toMatch(/0.00 can't be sent/);
  });

  it("a card's links and link events never name a record the reader can't read (Codex L1, L2)", async () => {
    const ws = await freshWorkspace(db);
    const i = (await run<{ invoice: Invoice }>(ws, "finance_invoice_create", { bill_to: "Secret client", currency: "USD", lines: [{ description: "Work", unit_price: "10.00" }] })).invoice;
    const full = await runtimeToken(ws);
    const pub = (await call(full, "inbox_publish", { dedupe_key: "chase:1", kind: "followup", title: "Chase the invoice", links: [{ ref: i.ref, kind: "about", title: "INV-0001 · Secret client" }] })).structuredContent as { card_id: string };
    await run(ws, "workspace_link", { from: i.ref, to: `inbox:card:${pub.card_id}`, kind: "related" });
    await db.query("insert into secrets(workspace_id,id,kind,ciphertext,nonce,key_version) values ($1,'sec_i','runtime',$2,$2,1) on conflict do nothing", [ws, Buffer.from([0])]);
    const inboxOnly = (await createMcpToken(db, { workspaceId: ws, actorType: "runtime", actorLabel: "talon", connectionId: "rtc_t", scopes: ["rw"], grants: ["inbox:read"] })).token;
    const got = (await call(inboxOnly, "inbox_get", { card_id: pub.card_id })).structuredContent as { links: { ref: string }[] };
    expect(got.links.map((l) => l.ref)).not.toContain(i.ref);
    const ctx = (await call(inboxOnly, "workspace_get_context", { ref: `inbox:card:${pub.card_id}` })).structuredContent as { record: { links: { ref: string }[] }; linked: { ref: string }[] };
    expect(ctx.record.links.map((l) => l.ref)).not.toContain(i.ref);
    expect(ctx.linked.map((l) => l.ref)).not.toContain(i.ref);
    const feed = (await call(inboxOnly, "workspace_changes", {})).structuredContent as { changes: { ref: string }[] };
    expect(feed.changes.some((c) => c.ref.startsWith("finance:"))).toBe(false);
    // The full token still sees both.
    expect(((await call(full, "inbox_get", { card_id: pub.card_id })).structuredContent as { links: { ref: string }[] }).links.map((l) => l.ref)).toContain(i.ref);
  });

  it("each invoice carries its open actions from the shared lifecycle; a partly paid one can't be voided (Codex audit)", async () => {
    const ws = await freshWorkspace(db);
    let i = (await run<{ invoice: Invoice }>(ws, "finance_invoice_create", { currency: "USD" })).invoice;
    expect(i.actions).toEqual(["edit_details", "edit_lines"]); // no lines yet: not sendable; delete is the person's
    i = (await run<{ invoice: Invoice }>(ws, "finance_invoice_update", { invoice_id: i.id, expected_version: i.version, lines: [{ description: "Work", unit_price: "100.00" }] })).invoice;
    expect(i.actions).toContain("mark_sent");
    i = (await run<{ invoice: Invoice }>(ws, "finance_invoice_status", { invoice_id: i.id, expected_version: i.version, action: "mark_sent" })).invoice;
    expect(i.actions).toEqual(["edit_details", "record_payment", "void"]);
    i = (await run<{ invoice: Invoice }>(ws, "finance_payment_record", { invoice_id: i.id, amount: "40.00", paid_on: "2026-11-01" })).invoice;
    expect(i.actions).toEqual(["edit_details", "record_payment"]);
    const v = await run(ws, "finance_invoice_status", { invoice_id: i.id, expected_version: i.version, action: "void" }).catch((e: unknown) => e as Error);
    expect((v as Error).message).toMatch(/void its payments first/);
  });

  it("inbox_list returns exactly the states asked for (Codex audit: open also returned snoozed)", async () => {
    const ws = await freshWorkspace(db);
    const token = await runtimeToken(ws);
    const a = (await call(token, "inbox_publish", { dedupe_key: "s:a", kind: "followup", title: "Stays open" })).structuredContent as { card_id: string };
    const b = (await call(token, "inbox_publish", { dedupe_key: "s:b", kind: "followup", title: "Snoozed one" })).structuredContent as { card_id: string };
    await db.query("update cards set state='snoozed', snoozed_until=now() + interval '1 day' where workspace_id=$1 and id=$2", [ws, b.card_id]);
    const open = (await call(token, "inbox_list", { state: ["open"] })).structuredContent as { cards: { id: string }[] };
    expect(open.cards.map((c) => c.id)).toEqual([a.card_id]);
    const both = (await call(token, "inbox_list", { state: ["open", "snoozed"] })).structuredContent as { cards: { id: string }[] };
    expect(both.cards.map((c) => c.id).sort()).toEqual([a.card_id, b.card_id].sort());
  });

  it("summarises per currency, never across: outstanding, overdue, paid and expenses this month", async () => {
    const ws = await freshWorkspace(db);
    const today = (await db.query<{ d: string }>("select (now() at time zone 'America/Toronto')::date::text as d")).rows[0]!.d;
    const mk = async (currency: string, price: string, due: string) => {
      const i = (await run<{ invoice: Invoice }>(ws, "finance_invoice_create", { currency, due_date: due, lines: [{ description: "Work", unit_price: price }] })).invoice;
      return (await run<{ invoice: Invoice }>(ws, "finance_invoice_status", { invoice_id: i.id, expected_version: i.version, action: "mark_sent" })).invoice;
    };
    const late = await mk("USD", "1000.00", "2020-01-01");
    await mk("USD", "500.00", "2999-01-01");
    const eur = await mk("EUR", "200.00", "2999-01-01");
    await run(ws, "finance_payment_record", { invoice_id: eur.id, amount: "50.00", paid_on: today });
    await run(ws, "finance_expense_create", { description: "Laptop", category: "hardware", amount: "999.99", currency: "usd", incurred_on: today, billable: true });
    expect(late.overdue).toBe(true);
    const s = (await run<FinanceSummary>(ws, "finance_summary", {}));
    const usd = s.currencies.find((c) => c.currency === "USD")!;
    const e = s.currencies.find((c) => c.currency === "EUR")!;
    expect([usd.outstanding.amount, usd.overdue.amount, usd.expensesThisMonth.amount]).toEqual(["1500.00", "1000.00", "999.99"]);
    expect([e.outstanding.amount, e.paidThisMonth.amount]).toEqual(["150.00", "50.00"]);
    expect(s.overdueCount).toBe(1);
    expect([usd.overdueCount, e.overdueCount]).toEqual([1, 0]);
    expect((await run<{ items: Invoice[] }>(ws, "finance_list", { kind: "invoice", overdue: true })).items.map((i) => i.id)).toEqual([late.id]);
  });
});

describe("record activity (FR-AI-2)", () => {
  it("lists a record's actions and the open cards linked to it, under the reader's grants", async () => {
    const ws = await freshWorkspace(db);
    const t = (await run<{ task: Task }>(ws, "tasks_create", { title: "Send the quote" })).task;
    await run(ws, "tasks_update", { task_id: t.id, expected_version: t.version, notes: "with the discount" });
    const token = await runtimeToken(ws);
    await call(token, "inbox_publish", { dedupe_key: "quote:t1", kind: "followup", title: "Quote is waiting", links: [{ ref: t.ref, kind: "about" }] });
    const a = (await run<RecordActivity>(ws, "workspace_activity", { ref: t.ref }));
    expect(a.found).toBe(true);
    expect(a.actions.map((x) => x.verb)).toEqual(expect.arrayContaining(["tasks.task.created", "tasks.task.updated"]));
    expect(a.actions.every((x) => x.actor === "human")).toBe(true);
    expect(a.openCards.map((c) => c.title)).toEqual(["Quote is waiting"]);
    const notesOnly = await runtimeToken(ws, ["notes:read"]);
    expect(((await call(notesOnly, "workspace_activity", { ref: t.ref })).structuredContent as RecordActivity).found).toBe(false);
  });

  it("a link made from another record shows on both records' activity, named only for a reader who may see it (E2E finding)", async () => {
    const ws = await freshWorkspace(db);
    const d = (await run<{ deal: { ref: string } }>(ws, "crm_deal_create", { title: "Globex portal", stage: "lead" })).deal;
    await run(ws, "projects_create", { name: "Globex portal build", links: [{ ref: d.ref, kind: "related" }] });
    const a = await run<RecordActivity>(ws, "workspace_activity", { ref: d.ref });
    expect(a.actions.find((x) => x.verb === "link.created")?.title).toBe("Globex portal build");
    const proj = (await run<{ items: Project[] }>(ws, "projects_list", {})).items[0]!;
    const fromProject = await run<RecordActivity>(ws, "workspace_activity", { ref: proj.ref });
    expect(fromProject.actions.find((x) => x.verb === "link.created")?.title).toBe("Globex portal");
    const crmOnly = await runtimeToken(ws, ["crm:read"]);
    const seen = (await call(crmOnly, "workspace_activity", { ref: d.ref })).structuredContent as RecordActivity;
    expect(seen.actions.find((x) => x.verb === "link.created")?.title ?? null).toBeNull();
  });
});

describe("projects depth (spec 2026-12-01 §3.2)", () => {
  const owner = (ws: string) => ({ workspaceId: ws, actor: "human:usr_test", role: "owner" as const });
  const run = <T>(ws: string, name: string, input: unknown) => platform.runner.run<T>(owner(ws), name, input);
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toLocaleDateString("en-CA", { timeZone: "America/Toronto" });
  const plan = (ws: string, id: string) => run<{ project: Project; phases: { phase: { id: string; title: string; startDate: string | null; dueDate: string | null; doneAt: string | null } }[] }>(ws, "projects_plan", { project_id: id });

  it("the signal: past its target reads off track with that reason; with a waiting task, at risk with Waiting on first; empty reads not started", async () => {
    const ws = await freshWorkspace(db);
    const late = (await run<{ project: Project }>(ws, "projects_create", { name: "Late", target_date: day(-4) })).project;
    const t = (await run<{ task: Task }>(ws, "tasks_create", { title: "Draft the brief", links: [{ ref: late.ref, kind: "about" }] })).task;
    expect((await plan(ws, late.id)).project.signal).toEqual({ level: "off_track", reasons: ["Target date passed 4 days ago"] });
    await run(ws, "tasks_update", { task_id: t.id, expected_version: t.version, waiting_on: "Dana" });
    expect((await plan(ws, late.id)).project.signal).toEqual({ level: "at_risk", reasons: ["Waiting on Dana", "Target date passed 4 days ago"] });
    const empty = (await run<{ project: Project }>(ws, "projects_create", { name: "Empty" })).project;
    expect((await plan(ws, empty.id)).project.signal).toEqual({ level: "not_started", reasons: ["Not started"] });
  });

  it("projects_copy_plan moves phase dates by the start-date difference and returns each task once with a stable key", async () => {
    const ws = await freshWorkspace(db);
    const src = (await run<{ project: Project }>(ws, "projects_create", { name: "Acme site", status: "done", start_date: "2026-01-05",
      milestones: [{ title: "Design", start_date: "2026-01-05", due_date: "2026-01-16" }, { title: "Build", start_date: "2026-01-19", due_date: "2026-02-13" }] })).project;
    const task = (await run<{ task: Task }>(ws, "tasks_create", { title: "Wireframes", due_at: "2026-01-09", estimate_minutes: 240, links: [{ ref: src.ref, kind: "about" }] })).task;
    await run(ws, "projects_phase_assign", { project_id: src.id, milestone_id: src.milestones[0]!.id, task_ids: [task.id] });
    const dst = (await run<{ project: Project }>(ws, "projects_create", { name: "Globex site", start_date: "2026-03-02" })).project;
    const r = await run<{ project: Project; tasks_to_create: { title: string; milestone_id: string | null; due_at: string | null; estimate_minutes: number | null; idempotency_key: string }[] }>(
      ws, "projects_copy_plan", { source_project_id: src.id, target_project_id: dst.id });
    // 5 Jan → 2 Mar is 56 days: every date moves by 56 days.
    expect(r.project.milestones.map((m) => [m.title, m.startDate, m.dueDate])).toEqual([["Design", "2026-03-02", "2026-03-13"], ["Build", "2026-03-16", "2026-04-10"]]);
    expect(r.tasks_to_create).toEqual([{ title: "Wireframes", estimate_minutes: 240, milestone_id: r.project.milestones[0]!.id, due_at: "2026-03-06", idempotency_key: `copy-plan:${dst.id}:${task.id}` }]);
  });

  it("projects_reschedule with apply false changes nothing; with apply true it moves an open phase and leaves a finished one", async () => {
    const ws = await freshWorkspace(db);
    // Target 20 days out, moved to 40: an open phase ending in 10 days stretches to 20; a finished one stays.
    const p = (await run<{ project: Project }>(ws, "projects_create", { name: "Launch", target_date: day(20),
      milestones: [{ title: "Discovery", due_date: day(5) }, { title: "Build", due_date: day(10) }] })).project;
    const done = await run<{ project: Project }>(ws, "projects_milestone_update", { milestone_id: p.milestones[0]!.id, done: true });
    const preview = await run<{ applied: boolean; phase_moves: { title: string; to: { due: string | null } }[] }>(ws, "projects_reschedule", { project_id: p.id, expected_version: done.project.version, target_date: day(40), apply: false });
    expect(preview.applied).toBe(false);
    expect(preview.phase_moves).toMatchObject([{ title: "Build", to: { due: day(20) } }]);
    expect((await plan(ws, p.id)).project).toMatchObject({ targetDate: day(20), version: done.project.version });
    const applied = await run<{ project: Project }>(ws, "projects_reschedule", { project_id: p.id, expected_version: done.project.version, target_date: day(40), apply: true });
    expect(applied.project.targetDate).toBe(day(40));
    expect(applied.project.milestones.map((m) => [m.title, m.dueDate])).toEqual([["Discovery", day(5)], ["Build", day(20)]]);
    // A target moved into the past moves nothing (Fable review): no dates mirrored before today.
    const back = await run<{ phase_moves: unknown[] }>(ws, "projects_reschedule", { project_id: p.id, expected_version: applied.project.version, target_date: day(-5), apply: false });
    expect(back.phase_moves).toEqual([]);
  });
});
