import { beforeAll, describe, expect, test } from "vitest";
import type { OpMap } from "@dayline/contracts";
import type { Db } from "../src/db/pool.js";
import { newId } from "../src/core/ids.js";
import { Links } from "../src/core/links.js";
import { gatherReaders, OperationRunner, type OpScope, type ServerModule } from "../src/core/operations.js";
import { workspaceModule } from "../src/modules/workspace/module.js";
import type { WatchDeps } from "../src/modules/workspace/watch-ops.js";
import { freshWorkspace, testDb } from "./helpers.js";

function makeRunner(db: Db, deps?: WatchDeps) {
  const mods: ServerModule[] = [
    { manifest: { id: "apps", title: "Apps", summary: "MCP Apps", dependsOn: [], core: false, entities: [], events: [] }, operations: [] },
    { manifest: { id: "integrations", title: "Integrations", summary: "Composio", dependsOn: [], core: false, entities: [], events: [] }, operations: [] },
  ];
  const links = new Links(() => mods);
  const runner = new OperationRunner(db, mods);
  mods.push(workspaceModule(db, () => mods, links, () => runner, () => gatherReaders(() => mods), deps));
  return {
    run: <N extends keyof OpMap>(scope: OpScope, name: N, input: OpMap[N]["input"]) =>
      runner.run<OpMap[N]["output"]>(scope, name, input),
  };
}

describe("watch operations", () => {
  let db: Db;

  beforeAll(async () => {
    db = await testDb();
  });

  test("watch_sources discovers local, digest, mcp_app_servers, composio, and filters disabled modules", async () => {
    const ws = await freshWorkspace(db);
    await db.query(
      "insert into mcp_app_servers(workspace_id, id, label, url, created_by) values ($1, $2, 'Mail MCP', 'https://mcp.example.test', 'human:u1')",
      [ws, newId("mas")],
    );
    const deps: WatchDeps = {
      integrations: {
        status: async () => ({
          configured: true,
          accounts: [{ id: "acc_gmail_1", toolkit: "gmail", status: "ACTIVE", alias: "alex@example.test", createdAt: new Date().toISOString() }],
        }),
      },
    };
    const { run } = makeRunner(db, deps);
    const human: OpScope = { workspaceId: ws, actor: "human:u1", role: "owner" };

    const res = await run(human, "watch_sources", {});
    expect(res.sources.map((s) => s.source)).toEqual(["local", "digest", "mcp", "composio"]);
    const mcp = res.sources.find((s) => s.source === "mcp")!;
    expect(mcp.available).toBe(true);
    expect(mcp.serverId).toBeTruthy();
    const comp = res.sources.find((s) => s.source === "composio")!;
    expect(comp.available).toBe(true);
    expect(comp.accountId).toBe("acc_gmail_1");
    expect(comp.tools).toEqual(["GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "GMAIL_FETCH_EMAILS"]);

    // Disable apps module -> mcp source is filtered out.
    await db.query("insert into workspace_modules(workspace_id, module_id, enabled) values ($1, 'apps', false)", [ws]);
    const res2 = await run(human, "watch_sources", {});
    expect(res2.sources.some((s) => s.source === "mcp")).toBe(false);
  });

  test("watch_upsert creates, deduplicates by watch_key, and invalidates work on meaningful edit", async () => {
    const ws = await freshWorkspace(db);
    const { run } = makeRunner(db);
    const human: OpScope = { workspaceId: ws, actor: "human:u1", role: "owner" };

    const created = await run(human, "watch_upsert", {
      title: "Alex's proposal",
      source: "local",
      config: { subject: "Proposal thread 42", condition: "Follow up Friday if no reply", mode: "deadline", deadline: "2026-12-18T14:00:00Z", intervalMinutes: 60 },
    });
    expect(created.created).toBe(true);
    expect(created.watch.id).toMatch(/^wat_/);
    expect(created.watch.revision).toBe(1);
    expect(created.watch.state).toBe("active");

    // Repeated request with identical key returns same watch without incrementing revision.
    const dup = await run(human, "watch_upsert", {
      title: "Alex's proposal",
      source: "local",
      config: { subject: "Proposal thread 42", condition: "Follow up Friday if no reply", mode: "deadline", deadline: "2026-12-18T14:00:00Z", intervalMinutes: 60 },
    });
    expect(dup.created).toBe(false);
    expect(dup.watch.id).toBe(created.watch.id);
    expect(dup.watch.revision).toBe(1);

    // Seed an active lease and running work, then perform a meaningful edit.
    await db.query("update watches set lease_id='lease_1', lease_until=now() + interval '5 minutes' where workspace_id=$1 and id=$2", [ws, created.watch.id]);
    await db.query(
      "insert into watch_work(workspace_id, id, watch_id, revision, reason, evidence, status, run_id) values ($1, 'wwk_1', $2, 1, 'due', '{}'::jsonb, 'running', 'run_1')",
      [ws, created.watch.id],
    );

    const edited = await run(human, "watch_upsert", {
      id: created.watch.id,
      expected_revision: 1,
      title: "Alex's proposal (revised)",
      source: "local",
      config: { subject: "Proposal thread 42", condition: "Follow up Monday if no reply", mode: "deadline", deadline: "2026-12-21T14:00:00Z", intervalMinutes: 60 },
    });
    expect(edited.watch.revision).toBe(2);

    const wRow = (await db.query<{ lease_id: string | null }>("select lease_id from watches where workspace_id=$1 and id=$2", [ws, created.watch.id])).rows[0]!;
    expect(wRow.lease_id).toBeNull();
    const wwRow = (await db.query<{ status: string }>("select status from watch_work where workspace_id=$1 and id='wwk_1'", [ws])).rows[0]!;
    expect(wwRow.status).toBe("superseded");
  });

  test("watch_set_state handles pause, replay, resume, retry for attention, and stop", async () => {
    const ws = await freshWorkspace(db);
    const { run } = makeRunner(db);
    const human: OpScope = { workspaceId: ws, actor: "human:u1", role: "owner" };

    await db.query(
      "insert into tasks(workspace_id, id, title, status, created_by) values ($1, 'tsk_123', 'Follow up with vendor', 'open', 'human:u1')",
      [ws],
    );

    const { watch } = await run(human, "watch_upsert", {
      title: "Daily digest",
      source: "digest",
      config: { subject: "Morning brief", condition: "Summarize open commitments", mode: "continuous", intervalMinutes: 1440 },
    });

    const paused = await run(human, "watch_set_state", { id: watch.id, expected_revision: 1, action: "pause" });
    expect(paused.watch.state).toBe("paused");
    expect(paused.watch.revision).toBe(2);

    // Replay of pause is ignored cleanly.
    const replay = await run(human, "watch_set_state", { id: watch.id, expected_revision: 1, action: "pause" });
    expect(replay.watch.state).toBe("paused");
    expect(replay.watch.revision).toBe(2);

    const resumed = await run(human, "watch_set_state", { id: watch.id, expected_revision: 2, action: "resume" });
    expect(resumed.watch.state).toBe("active");
    expect(resumed.watch.revision).toBe(3);

    // Insert attention work and retry it: reuses same work id & revision, resets status to pending.
    await db.query(
      "insert into watch_work(workspace_id, id, watch_id, revision, reason, evidence, status, run_id) values ($1, 'wwk_att', $2, 3, 'no outcome', '{\"note\":\"timed out\"}'::jsonb, 'attention', 'run_old')",
      [ws, watch.id],
    );
    const retried = await run(human, "watch_set_state", { id: watch.id, expected_revision: 3, action: "retry" });
    expect(retried.watch.revision).toBe(3);
    expect(retried.watch.work?.id).toBe("wwk_att");
    expect(retried.watch.work?.status).toBe("pending");

    const stopped = await run(human, "watch_set_state", { id: watch.id, expected_revision: 3, action: "stop" });
    expect(stopped.watch.state).toBe("stopped");
    expect(stopped.watch.revision).toBe(4);
  });

  test("workspace_pending returns running work and workspace_finish validates revisions and running state", async () => {
    const ws = await freshWorkspace(db);
    const { run } = makeRunner(db);
    const human: OpScope = { workspaceId: ws, actor: "human:u1", role: "owner" };
    const agent: OpScope = { workspaceId: ws, actor: "agent:a1", role: "agent" };

    await db.query(
      "insert into tasks(workspace_id, id, title, status, created_by) values ($1, 'tsk_123', 'Follow up with vendor', 'open', 'human:u1')",
      [ws],
    );

    const { watch } = await run(human, "watch_upsert", {
      task_id: "tsk_123",
      title: "Vendor reply",
      source: "local",
      config: { subject: "Thread 42", condition: "Check for reply", mode: "continuous", intervalMinutes: 15 },
    });

    await db.query(
      "insert into watch_work(workspace_id, id, watch_id, revision, reason, evidence, status, run_id) values ($1, 'wwk_run', $2, 1, 'reply_received', '{\"messageId\":\"m10\"}'::jsonb, 'running', 'run_9')",
      [ws, watch.id],
    );

    const pending = await run(agent, "workspace_pending", {});
    expect(pending.items).toHaveLength(1);
    expect(pending.items[0]!.work_id).toBe("wwk_run");
    expect(pending.items[0]!.task_id).toBe("tsk_123");
    expect(pending.items[0]!.revision).toBe(1);
    expect(pending.instructions).toContain("workspace_finish");
    expect(pending.instructions).toContain("task_id");

    // Wrong revision fails with CONFLICT.
    await expect(
      run(agent, "workspace_finish", { work_id: "wwk_run", expected_revision: 2, outcome: "done" }),
    ).rejects.toThrow(/Revision mismatch/);

    // Correct revision succeeds.
    const nextAt = "2026-12-19T14:00:00Z";
    const finished = await run(agent, "workspace_finish", {
      work_id: "wwk_run",
      expected_revision: 1,
      outcome: "waiting",
      reason: "Drafted follow-up, waiting for Friday",
      result_refs: ["inbox:card:crd_1"],
      next_check_at: nextAt,
    });
    expect(finished.ok).toBe(true);
    expect(finished.outcome).toBe("waiting");
    expect(new Date(finished.next_check_at!).toISOString()).toBe("2026-12-19T14:00:00.000Z");

    // Finishing again fails because status is no longer 'running'.
    await expect(
      run(agent, "workspace_finish", { work_id: "wwk_run", expected_revision: 1, outcome: "done" }),
    ).rejects.toThrow(/expected 'running'/);
  });

  test("watch_list includes arbitrary automated sources with costs and lastError", async () => {
    const ws = await freshWorkspace(db);
    const { run } = makeRunner(db);
    const human: OpScope = { workspaceId: ws, actor: "human:u1", role: "owner" };

    await db.query(
      `insert into watches(workspace_id, id, watch_key, title, source, config, state, revision, last_error, checks, requests, turns)
       values ($1, 'wat_auto1', 'auto_key_1', 'Thursday review', 'calendar_auto', '{"subject":"Review","condition":"Meeting moves","mode":"continuous","intervalMinutes":15}'::jsonb, 'active', 1, 'temporary timeout', 12, 4, 1)`,
      [ws],
    );

    const listed = await run(human, "watch_list", {});
    expect(listed.watches).toHaveLength(1);
    expect(listed.watches[0]!.source).toBe("calendar_auto");
    expect(listed.watches[0]!.lastError).toBe("temporary timeout");
    expect(listed.watches[0]!.checks).toBe(12);
    expect(listed.watches[0]!.requests).toBe(4);
    expect(listed.watches[0]!.turns).toBe(1);
    expect(listed.watches[0]!.webhook).toBeUndefined();
  });

  test("watch_list aggregates webhook deliveries from watch_events without double-counting replays", async () => {
    const ws = await freshWorkspace(db);
    const { run } = makeRunner(db);
    const human: OpScope = { workspaceId: ws, actor: "human:u1", role: "owner" };

    const { watch: hookWatch } = await run(human, "watch_upsert", {
      title: "Webhook watch",
      source: "local",
      config: { subject: "evt-subject", condition: "React to webhook", delivery: "webhook", mode: "deadline", intervalMinutes: 60 },
    });
    const { watch: regularWatch } = await run(human, "watch_upsert", {
      title: "Regular watch",
      source: "local",
      config: { subject: "reg-subject", condition: "Check later", mode: "deadline", deadline: "2026-12-20T14:00:00Z", intervalMinutes: 60 },
    });

    const before = await run(human, "watch_list", {});
    expect(before.watches.find((w) => w.id === hookWatch.id)?.webhook).toEqual({
      deliveries: 0,
      firstReceivedAt: null,
      lastReceivedAt: null,
    });
    expect(before.watches.find((w) => w.id === regularWatch.id)?.webhook).toBeUndefined();

    const firstAt = "2026-12-16T10:00:00.000Z";
    const secondAt = "2026-12-16T12:30:00.000Z";
    await db.query(
      "insert into watch_events(workspace_id, watch_id, event_id, received_at) values ($1, $2, 'e1', $3), ($1, $2, 'e2', $4)",
      [ws, hookWatch.id, firstAt, secondAt],
    );
    await db.query(
      "insert into watch_events(workspace_id, watch_id, event_id, received_at) values ($1, $2, 'e1', '2026-12-16T13:00:00.000Z') on conflict do nothing",
      [ws, hookWatch.id],
    );

    const after = await run(human, "watch_list", {});
    expect(after.watches.find((w) => w.id === hookWatch.id)?.webhook).toEqual({
      deliveries: 2,
      firstReceivedAt: firstAt,
      lastReceivedAt: secondAt,
    });
  });

  test("external webhook watches schedule immediate baseline check even with mode deadline and future deadline", async () => {
    const ws = await freshWorkspace(db);
    const { run } = makeRunner(db);
    const human: OpScope = { workspaceId: ws, actor: "human:u1", role: "owner" };
    const futureDeadline = new Date(Date.now() + 48 * 3_600_000).toISOString();

    const beforeMs = Date.now();
    const { watch: mcpHook } = await run(human, "watch_upsert", {
      title: "MCP webhook deadline",
      source: "mcp",
      config: { serverId: "srv_1", tool: "read_thread", subject: "thread-1", condition: "Follow up", delivery: "webhook", mode: "deadline", deadline: futureDeadline, intervalMinutes: 15 },
    });
    const { watch: compHook } = await run(human, "watch_upsert", {
      title: "Composio webhook deadline",
      source: "composio",
      config: { accountId: "acc_1", tool: "GMAIL_FETCH_MESSAGE_BY_THREAD_ID", subject: "thread-2", condition: "Follow up", delivery: "webhook", mode: "deadline", deadline: futureDeadline, intervalMinutes: 15 },
    });
    const { watch: mcpDeadlineOnly } = await run(human, "watch_upsert", {
      title: "MCP auto deadline",
      source: "mcp",
      config: { serverId: "srv_1", tool: "read_thread", subject: "thread-3", condition: "Follow up", delivery: "auto", mode: "deadline", deadline: futureDeadline, intervalMinutes: 15 },
    });
    const afterMs = Date.now();

    for (const w of [mcpHook, compHook]) {
      expect(w.nextCheckAt).toBeTruthy();
      const scheduledMs = Date.parse(w.nextCheckAt!);
      expect(scheduledMs).toBeGreaterThanOrEqual(beforeMs - 1_000);
      expect(scheduledMs).toBeLessThanOrEqual(afterMs + 5_000);
      expect(scheduledMs).toBeLessThan(Date.parse(futureDeadline));
    }
    expect(Date.parse(mcpDeadlineOnly.nextCheckAt!)).toBe(Date.parse(futureDeadline));
  });
});
