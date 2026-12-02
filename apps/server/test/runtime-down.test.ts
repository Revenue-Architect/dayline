import { describe, it, expect, beforeAll } from "vitest";
import { testDb, freshWorkspace, inboxOps } from "./helpers.js";
import { RuntimeDownAlert } from "../src/modules/inbox/runtime-down.js";
import { RUNTIME_DOWN_KEY } from "../src/core/notify.js";
import type { Db } from "../src/db/pool.js";

let db: Db;
beforeAll(async () => { db = await testDb(); });

const human = (ws: string) => ({ workspaceId: ws, actor: "human:usr_test", role: "owner" as const });

async function countDownCards(ws: string): Promise<number> {
  const r = await db.query<{ n: number }>(
    "select count(*)::int as n from cards where workspace_id=$1 and dedupe_key=$2",
    [ws, RUNTIME_DOWN_KEY],
  );
  return r.rows[0]!.n;
}

describe("RuntimeDownAlert", () => {
  it("stays quiet at 29 minutes down and raises one open urgent alert card at 31 minutes", async () => {
    const ws = await freshWorkspace(db);
    const { svc: inbox, ...op } = inboxOps(db);
    const alert = new RuntimeDownAlert(inbox, op.platform.runner, ws, "America/Toronto");
    const t0 = Date.parse("2026-11-27T14:00:00Z");

    await alert.check({ downSince: t0, type: "talon" }, t0 + 29 * 60_000);
    expect(await inbox.get(ws, { dedupeKey: RUNTIME_DOWN_KEY })).toBeNull();
    expect(await countDownCards(ws)).toBe(0);

    await alert.check({ downSince: t0, type: "talon" }, t0 + 31 * 60_000);
    const card = await inbox.get(ws, { dedupeKey: RUNTIME_DOWN_KEY });
    expect(card).toMatchObject({
      state: "open",
      kind: "alert",
      priority: "urgent",
      title: "Your agent is unreachable",
    });
    expect(card!.summary).toMatch(/^Dayline hasn't been able to reach your agent since .+\. Background work is paused until it is back\.$/);
    expect(await countDownCards(ws)).toBe(1);
  });

  it("does not raise a new card when dismissed during the same outage", async () => {
    const ws = await freshWorkspace(db);
    const { svc: inbox, ...op } = inboxOps(db);
    const alert = new RuntimeDownAlert(inbox, op.platform.runner, ws, "America/Toronto");
    const t0 = Date.parse("2026-11-27T14:00:00Z");

    await alert.check({ downSince: t0, type: "talon" }, t0 + 31 * 60_000);
    const card = (await inbox.get(ws, { dedupeKey: RUNTIME_DOWN_KEY }))!;
    await op.act(human(ws), card.id, {
      action: "dismiss",
      expected_version: card.version,
      idempotency_key: "idem-dismiss-outage-1",
    });

    for (const mins of [32, 33, 45, 90]) {
      await alert.check({ downSince: t0, type: "talon" }, t0 + mins * 60_000);
    }

    expect(await countDownCards(ws)).toBe(1);
    expect((await inbox.list(ws, { view: "all" })).cards).toHaveLength(0);
    expect((await inbox.get(ws, { cardId: card.id }))!.resolution).toBe("dismissed");
  });

  it("resolves an open card when the runtime recovers and leaves a dismissed card untouched", async () => {
    const { svc: inbox, ...op } = inboxOps(db);
    const t0 = Date.parse("2026-11-27T14:00:00Z");

    const wsOpen = await freshWorkspace(db);
    const alertOpen = new RuntimeDownAlert(inbox, op.platform.runner, wsOpen, "America/Toronto");
    await alertOpen.check({ downSince: t0, type: "talon" }, t0 + 31 * 60_000);
    const openCard = (await inbox.get(wsOpen, { dedupeKey: RUNTIME_DOWN_KEY }))!;
    await alertOpen.check({ downSince: null, type: "talon" }, t0 + 35 * 60_000);
    const resolved = (await inbox.get(wsOpen, { cardId: openCard.id }))!;
    expect(resolved).toMatchObject({ state: "resolved", resolution: "done" });

    const wsDismissed = await freshWorkspace(db);
    const alertDismissed = new RuntimeDownAlert(inbox, op.platform.runner, wsDismissed, "America/Toronto");
    await alertDismissed.check({ downSince: t0, type: "talon" }, t0 + 31 * 60_000);
    const c = (await inbox.get(wsDismissed, { dedupeKey: RUNTIME_DOWN_KEY }))!;
    const dismissed = await op.act(human(wsDismissed), c.id, {
      action: "dismiss",
      expected_version: c.version,
      idempotency_key: "idem-dismiss-recover",
    });
    await alertDismissed.check({ downSince: null, type: "talon" }, t0 + 35 * 60_000);
    const after = (await inbox.get(wsDismissed, { cardId: c.id }))!;
    expect(after).toMatchObject({ state: "resolved", resolution: "dismissed", version: dismissed.version });
    expect(await countDownCards(wsDismissed)).toBe(1);
  });

  it("raises a new card on a new outage within 24 hours of the previous one", async () => {
    const ws = await freshWorkspace(db);
    const { svc: inbox, ...op } = inboxOps(db);
    const alert = new RuntimeDownAlert(inbox, op.platform.runner, ws, "America/Toronto");
    const t0 = Date.parse("2026-11-27T14:00:00Z");

    await alert.check({ downSince: t0, type: "talon" }, t0 + 31 * 60_000);
    const first = (await inbox.get(ws, { dedupeKey: RUNTIME_DOWN_KEY }))!;
    await op.act(human(ws), first.id, {
      action: "dismiss",
      expected_version: first.version,
      idempotency_key: "idem-dismiss-first",
    });
    await alert.check({ downSince: null, type: "talon" }, t0 + 40 * 60_000);

    // Two hours later (within the 24h alert suppression window), a fresh outage lasts 31 minutes.
    const t1 = t0 + 2 * 3600_000;
    await alert.check({ downSince: t1, type: "talon" }, t1 + 31 * 60_000);

    expect(await countDownCards(ws)).toBe(2);
    const { cards: live } = await inbox.list(ws, { view: "all" });
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ state: "open", kind: "alert", priority: "urgent" });
    expect(live[0]!.id).not.toBe(first.id);
  });
});
