import { beforeAll, describe, expect, it, vi } from "vitest";
import type { CalendarEvent } from "@dayline/contracts";
import { freshWorkspace, inboxOps, testDb } from "./helpers.js";
import type { Db } from "../src/db/pool.js";
import { discover, type CalendarList } from "../src/modules/workspace/discover.js";
import { WatchChecks } from "../src/modules/workspace/checks.js";
import { Waker } from "../src/runtime/wake.js";
import type { RuntimeRegistry } from "../src/runtime/registry.js";

let db: Db;
beforeAll(async () => {
  db = await testDb();
});

async function enableAutoStart(ws: string, modules: string[]) {
  for (const mod of modules) {
    await db.query(
      `insert into workspace_modules(workspace_id, module_id, enabled, config)
       values($1, $2, true, '{"wake":true}'::jsonb)
       on conflict (workspace_id, module_id) do update set enabled=true, config='{"wake":true}'::jsonb`,
      [ws, mod],
    );
  }
}

function makeEvent(overrides: Partial<CalendarEvent> & { id: string; start: string; end: string }): CalendarEvent {
  return {
    ref: `calendar:event:${overrides.id}`,
    provider: "google",
    calendarId: "primary",
    title: "Client review",
    allDay: false,
    free: false,
    organizer: null,
    location: null,
    url: null,
    description: null,
    attendees: [{ email: "owner@example.test", name: "Owner", self: true, response: "accepted" }],
    ...overrides,
  };
}

describe("proactive watch discovery", () => {
  it("discovers upcoming meetings with linked context, skips unrelated ones, and handles reschedule & cancellation", async () => {
    const ws = await freshWorkspace(db);
    const now = Date.now() + 60_000;
    const start1 = new Date(now + 30 * 60_000).toISOString();
    const end1 = new Date(now + 90 * 60_000).toISOString();
    const start2 = new Date(now + 3 * 60 * 60_000).toISOString();
    const end2 = new Date(now + 4 * 60 * 60_000).toISOString();

    const linkedEv = makeEvent({ id: "google:acc:primary:evt1", start: start1, end: end1, title: "Launch sync" });
    const unlinkedEv = makeEvent({ id: "google:acc:primary:evt2", start: start1, end: end1, title: "Coffee" });

    await db.query(
      `insert into tasks(workspace_id, id, title, created_by) values($1, 'tsk_m1', 'Prep launch agenda', 'human:u')`,
      [ws],
    );
    await db.query(
      `insert into entity_links(workspace_id, from_ref, to_ref, kind, created_by)
       values($1, 'tasks:task:tsk_m1', $2, 'related', 'human:u')`,
      [ws, linkedEv.ref],
    );

    let events: CalendarEvent[] = [linkedEv, unlinkedEv];
    const cal: CalendarList = { list: async () => ({ events, unavailable: [] }) };

    await discover(db, ws, now, cal);

    const rows1 = (await db.query<{ watch_key: string; source: string; state: string; config: Record<string, unknown> }>(
      "select watch_key, source, state, config from watches where workspace_id=$1 order by created_at",
      [ws],
    )).rows;
    expect(rows1).toHaveLength(1);
    expect(rows1[0]).toMatchObject({
      watch_key: `cal:brief:${linkedEv.id}:${start1}`,
      source: "calendar",
      state: "active",
      config: { subject: linkedEv.ref, deadline: start1, mode: "deadline" },
    });

    // Sweep turns the due calendar watch into watch_work and clears next_check_at.
    const op = inboxOps(db);
    const wake = vi.fn(async () => {});
    const checks = new WatchChecks(db, op.svc, async () => ({ snapshot: {} }), wake, () => now);
    await checks.sweep(ws);
    expect(wake).toHaveBeenCalledWith(ws);
    const workCount = (await db.query<{ n: number }>("select count(*)::int as n from watch_work where workspace_id=$1", [ws])).rows[0]!.n;
    expect(workCount).toBe(1);

    // Repeating discover with unchanged event does NOT reset next_check_at or duplicate watches.
    const afterSweep = (await db.query<{ next_check_at: string | null }>("select next_check_at from watches where workspace_id=$1", [ws])).rows[0]!.next_check_at;
    await discover(db, ws, now + 1000, cal);
    const afterRepeat = (await db.query<{ next_check_at: string | null }>("select next_check_at from watches where workspace_id=$1", [ws])).rows;
    expect(afterRepeat).toHaveLength(1);
    expect(afterRepeat[0]!.next_check_at).toBe(afterSweep);

    // Reschedule: old watch stops, new occurrence watch is created.
    events = [makeEvent({ id: "google:acc:primary:evt1", start: start2, end: end2, title: "Launch sync" })];
    await discover(db, ws, now + 2000, cal);
    const afterMove = (await db.query<{ watch_key: string; state: string }>(
      "select watch_key, state from watches where workspace_id=$1 order by created_at",
      [ws],
    )).rows;
    expect(afterMove).toEqual([
      { watch_key: `cal:brief:${linkedEv.id}:${start1}`, state: "stopped" },
      { watch_key: `cal:brief:${linkedEv.id}:${start2}`, state: "active" },
    ]);

    // Cancellation: event disappears with no unavailable accounts -> active watch stops.
    events = [];
    await discover(db, ws, now + 3000, cal);
    const afterCancel = (await db.query<{ state: string }>("select state from watches where workspace_id=$1", [ws])).rows;
    expect(afterCancel.every((r) => r.state === "stopped")).toBe(true);
  });

  it("respects automatic-start settings, disabled modules, paused watches, and avoids historical flood", async () => {
    const ws = await freshWorkspace(db);
    const now = Date.now() + 60_000;
    const yesterday = new Date(now - 86_400_000).toISOString().slice(0, 10);

    // Finance invoice overdue, but finance wake is OFF by default.
    await db.query(
      `insert into finance_invoices(workspace_id, id, number, status, bill_to, due_date, currency, created_by)
       values($1, 'inv_1', 'INV-100', 'sent', 'Acme', $2, 'USD', 'human:u')`,
      [ws, yesterday],
    );
    await discover(db, ws, now);
    expect((await db.query("select id from watches where workspace_id=$1", [ws])).rowCount).toBe(0);

    // Enable finance auto-start -> watch is created.
    await enableAutoStart(ws, ["finance"]);
    await discover(db, ws, now);
    const invWatch = (await db.query<{ id: string; watch_key: string; state: string }>(
      "select id, watch_key, state from watches where workspace_id=$1",
      [ws],
    )).rows;
    expect(invWatch).toHaveLength(1);
    expect(invWatch[0]!.watch_key).toBe(`fin:overdue:inv_1:${yesterday}`);

    // Pause the watch -> discover must not reset or reactivate it.
    await db.query("update watches set state='paused', next_check_at=null where workspace_id=$1 and id=$2", [ws, invWatch[0]!.id]);
    await discover(db, ws, now + 1000);
    const paused = (await db.query<{ state: string; next_check_at: Date | null }>(
      "select state, next_check_at from watches where workspace_id=$1 and id=$2",
      [ws, invWatch[0]!.id],
    )).rows[0]!;
    expect(paused).toEqual({ state: "paused", next_check_at: null });

    // Resume and then mark invoice paid -> active overdue watch is stopped.
    await db.query("update watches set state='active' where workspace_id=$1 and id=$2", [ws, invWatch[0]!.id]);
    await db.query("update finance_invoices set status='paid', paid_at=now() where workspace_id=$1 and id='inv_1'", [ws]);
    await discover(db, ws, now + 2000);
    const stopped = (await db.query<{ state: string }>(
      "select state from watches where workspace_id=$1 and id=$2",
      [ws, invWatch[0]!.id],
    )).rows[0]!;
    expect(stopped.state).toBe("stopped");

    // Pre-migration historical invoice is ignored (no historical flood).
    await db.query(
      `insert into finance_invoices(workspace_id, id, number, status, bill_to, due_date, currency, created_by, updated_at)
       values($1, 'inv_old', 'INV-001', 'sent', 'Old Co', $2, 'USD', 'human:u', '2020-01-01T00:00:00Z')`,
      [ws, yesterday],
    );
    await discover(db, ws, now + 3000);
    expect((await db.query("select id from watches where workspace_id=$1 and watch_key like 'fin:overdue:inv_old:%'", [ws])).rowCount).toBe(0);
  });

  it("discovers CRM closing deals, project milestone/delivery slips, and human task/dependency risks without agent feedback", async () => {
    const ws = await freshWorkspace(db);
    await enableAutoStart(ws, ["crm", "projects"]);
    const now = Date.now() + 60_000;
    const today = new Date(now).toISOString().slice(0, 10);

    // CRM deal closing today.
    await db.query(
      `insert into crm_deals(workspace_id, id, title, stage, expected_close, created_by)
       values($1, 'dl_1', 'Northwind renewal', 'negotiation', $2, 'human:u')`,
      [ws, today],
    );

    // Project milestone due today + phase task slipping past milestone.
    await db.query(
      `insert into projects(workspace_id, id, name, status, created_by)
       values($1, 'prj_1', 'Website launch', 'active', 'human:u')`,
      [ws],
    );
    await db.query(
      `insert into project_milestones(workspace_id, id, project_id, title, due_date)
       values($1, 'mil_1', 'prj_1', 'Go live', $2)`,
      [ws, today],
    );
    await db.query(
      `insert into tasks(workspace_id, id, title, due_at, created_by)
       values
         ($1, 'tsk_slip', 'Supplier handoff', $2, 'human:u'),
         ($1, 'tsk_agent', 'Agent note', $3, 'agent:r/talon'),
         ($1, 'tsk_blocked', 'Final QA', $3, 'human:u')`,
      [ws, new Date(now + 48 * 60 * 60_000), new Date(now + 2 * 60 * 60_000)],
    );
    await db.query(
      `insert into project_task_phases(workspace_id, project_id, task_id, milestone_id)
       values($1, 'prj_1', 'tsk_slip', 'mil_1')`,
      [ws],
    );
    await db.query(
      `insert into task_dependencies(workspace_id, blocker_id, blocked_id)
       values($1, 'tsk_slip', 'tsk_blocked')`,
      [ws],
    );

    await discover(db, ws, now);

    const keys = (await db.query<{ watch_key: string }>(
      "select watch_key from watches where workspace_id=$1 and state='active' order by watch_key",
      [ws],
    )).rows.map((r) => r.watch_key);

    expect(keys.some((k) => k.startsWith("crm:deal:close:dl_1:"))).toBe(true);
    expect(keys.some((k) => k.startsWith("proj:milestone:mil_1:"))).toBe(true);
    expect(keys.some((k) => k.startsWith("proj:slip:mil_1:tsk_slip:"))).toBe(true);
    expect(keys.some((k) => k.startsWith("task:due:tsk_blocked:"))).toBe(true);
    expect(keys.some((k) => k.startsWith("task:dep:tsk_blocked:tsk_slip:"))).toBe(true);
    // Agent-created task must not trigger a feedback watch.
    expect(keys.some((k) => k.includes("tsk_agent"))).toBe(false);

    // Completing blocker, milestone, and closing deal stops their active watches.
    await db.query("update tasks set status='done', completed_at=now() where workspace_id=$1 and id='tsk_slip'", [ws]);
    await db.query("update project_milestones set done_at=now() where workspace_id=$1 and id='mil_1'", [ws]);
    await db.query("update crm_deals set stage='won', closed_at=now() where workspace_id=$1 and id='dl_1'", [ws]);
    await discover(db, ws, now + 5000);

    const remaining = (await db.query<{ watch_key: string }>(
      "select watch_key from watches where workspace_id=$1 and state='active'",
      [ws],
    )).rows.map((r) => r.watch_key);
    expect(remaining.some((k) => k.startsWith("crm:deal:"))).toBe(false);
    expect(remaining.some((k) => k.startsWith("proj:milestone:"))).toBe(false);
    expect(remaining.some((k) => k.startsWith("proj:slip:"))).toBe(false);
    expect(remaining.some((k) => k.startsWith("task:dep:tsk_blocked:tsk_slip:"))).toBe(false);
  });

  it("blocks already-scheduled auto-discovered watches and pending work when module wake is turned off", async () => {
    const ws = await freshWorkspace(db);
    await enableAutoStart(ws, ["finance", "crm"]);
    const now = Date.now() + 60_000;
    const yesterday = new Date(now - 86_400_000).toISOString().slice(0, 10);
    const today = new Date(now).toISOString().slice(0, 10);

    await db.query(
      `insert into finance_invoices(workspace_id, id, number, status, bill_to, due_date, currency, created_by)
       values($1, 'inv_wake', 'INV-200', 'sent', 'Beta', $2, 'USD', 'human:u')`,
      [ws, yesterday],
    );
    await db.query(
      `insert into crm_deals(workspace_id, id, title, stage, expected_close, created_by)
       values($1, 'dl_wake', 'Beta deal', 'proposal', $2, 'human:u')`,
      [ws, today],
    );
    await discover(db, ws, now);
    expect((await db.query("select id from watches where workspace_id=$1 and source='finance' and state='active'", [ws])).rowCount).toBe(1);
    expect((await db.query("select id from watches where workspace_id=$1 and source='crm' and state='active'", [ws])).rowCount).toBe(1);

    // Turn off finance wake (module stays enabled) BEFORE sweep runs.
    await db.query("update workspace_modules set config='{\"wake\":false}'::jsonb where workspace_id=$1 and module_id='finance'", [ws]);

    const op = inboxOps(db);
    const human = { workspaceId: ws, actor: "human:u", role: "owner" as const };
    const agent = { workspaceId: ws, actor: "agent:r/talon", role: "agent" as const };
    const wake = vi.fn(async () => ({ session: "chat-wake" }));
    const rt = { get: () => ({ health: { state: "up" }, adapter: { wake } }) } as unknown as RuntimeRegistry;
    const waker = new Waker(db, rt, 10);
    const checks = new WatchChecks(db, op.svc, async () => ({ snapshot: {} }), (w) => waker.checks(w), () => now);

    // watch_list hides the disabled-wake finance watch while keeping CRM visible.
    const listed = await op.platform.runner.run<{ watches: { source: string }[] }>(human, "watch_list", {});
    expect(listed.watches.map((w) => w.source)).toEqual(["crm"]);

    // Sweep must NOT fire the already-scheduled finance watch, while CRM still fires.
    await checks.sweep(ws);
    await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(1));
    const finWork = await db.query(
      `select p.id from watch_work p join watches w on w.workspace_id=p.workspace_id and w.id=p.watch_id
       where p.workspace_id=$1 and w.source='finance'`,
      [ws],
    );
    expect(finWork.rowCount).toBe(0);

    // Even if a pending watch_work row already existed for CRM, turning off CRM wake stops Waker and workspace_pending.
    waker.onTurn(ws, "chat-wake", "started");
    waker.onTurn(ws, "chat-wake", "ended", "ok");
    const crmWatch = (await db.query<{ id: string; revision: number }>("select id, revision from watches where workspace_id=$1 and source='crm'", [ws])).rows[0]!;
    await db.query(
      "insert into watch_work(workspace_id, id, watch_id, revision, reason, status) values ($1, 'wrk_crm_off', $2, $3, 'due', 'pending')",
      [ws, crmWatch.id, crmWatch.revision + 1],
    );
    await db.query("update watches set revision=$3 where workspace_id=$1 and id=$2", [ws, crmWatch.id, crmWatch.revision + 1]);
    await db.query("update workspace_modules set config='{\"wake\":false}'::jsonb where workspace_id=$1 and module_id='crm'", [ws]);

    await waker.checks(ws);
    await new Promise((r) => setTimeout(r, 40));
    expect(wake).toHaveBeenCalledTimes(1);
    expect((await db.query<{ status: string }>("select status from watch_work where workspace_id=$1 and id='wrk_crm_off'", [ws])).rows[0]!.status).toBe("pending");
    await db.query("update watch_work set status='running' where workspace_id=$1 and id='wrk_crm_off'", [ws]);
    const pend = await op.platform.runner.run<{ items: unknown[] }>(agent, "workspace_pending", {});
    expect(pend.items).toHaveLength(0);
    waker.stop();
  });

  it("stops task due-soon discovery when a reminder or explicit watch is added to the same task", async () => {
    const ws = await freshWorkspace(db);
    const op = inboxOps(db);
    const human = { workspaceId: ws, actor: "human:u", role: "owner" as const };
    const now = Date.now() + 60_000;
    const due = new Date(now + 2 * 60 * 60_000).toISOString();

    const task = (await op.platform.runner.run<{ task: { id: string; version: number } }>(human, "tasks_create", {
      title: "Send draft",
      due_at: due,
    })).task;
    await discover(db, ws, now);
    expect((await db.query("select id from watches where workspace_id=$1 and watch_key like $2 and state='active'", [ws, `task:due:${task.id}:%`])).rowCount).toBe(1);

    // Adding reminder_at stops the task:due watch so reminder_at and task:due never duplicate work.
    await op.platform.runner.run(human, "tasks_update", { task_id: task.id, expected_version: task.version, reminder_at: due });
    await discover(db, ws, now + 1000);
    expect((await db.query("select id from watches where workspace_id=$1 and watch_key like $2 and state='active'", [ws, `task:due:${task.id}:%`])).rowCount).toBe(0);
  });
});
