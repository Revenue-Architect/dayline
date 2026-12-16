import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Card, MemoryItem, MemoryTrail, RuntimeMessage, Task, WatchItem } from "@dayline/contracts";
import {
  CookieJar,
  findAssistantReply,
  findTask,
  isAffirmativeFridayRule,
  isDateTomorrow,
  isFridayMemory,
  isTrailSupersededOrDropped,
  judgeAfterRestart,
  judgeControls,
  judgeCorrect,
  judgeForget,
  judgeSetup,
  localDateIn,
  newFridayMemories,
  nextWednesdayAtNine,
  openTasksMentioning,
  pickUnused,
  parseVerifyArgs,
  redactSecrets,
  runVerification,
  weekdayIn,
} from "../scripts/verify-correction-learning.js";

function makeTask(overrides: Partial<Task> & Pick<Task, "id" | "title">): Task {
  const iso = "2026-12-16T14:00:00.000Z";
  return {
    ref: `tasks:task:${overrides.id}`,
    notes: null,
    dueAt: null,
    dueAllDay: false,
    status: "open",
    assignee: "agent",
    priority: null,
    tags: [],
    parentId: null,
    owner: null,
    externalRef: null,
    reminderAt: null,
    deletedAt: null,
    plannedAt: null,
    estimateMinutes: null,
    actualMinutes: null,
    recurrence: null,
    waitingOn: null,
    blockedBy: [],
    blocked: false,
    version: 1,
    createdBy: "human:usr_1",
    createdAt: iso,
    updatedAt: iso,
    completedAt: null,
    ...overrides,
  };
}

function makeWatch(overrides: Partial<WatchItem> & Pick<WatchItem, "id">): WatchItem {
  const iso = "2026-12-16T14:00:00.000Z";
  return {
    watchKey: `wk_${overrides.id}`,
    taskId: "tsk_alex",
    title: "Follow up with Alex on the proposal",
    source: "tasks",
    config: {
      subject: "tsk_alex",
      condition: "Review the waiting task and prepare a follow-up if still needed",
      mode: "deadline",
      deadline: "2026-12-25T14:00:00.000Z",
    },
    state: "active",
    revision: 1,
    nextCheckAt: "2026-12-25T14:00:00.000Z",
    lastCheckedAt: null,
    lastError: null,
    checks: 0,
    requests: 0,
    turns: 0,
    createdAt: iso,
    updatedAt: iso,
    work: null,
    ...overrides,
  };
}

function makeMemory(overrides: Partial<MemoryItem> & Pick<MemoryItem, "id" | "text">): MemoryItem {
  return {
    kind: "directive",
    subject: "owner",
    trust: "operator",
    confidence: 0.95,
    pinned: false,
    hits: 0,
    createdAt: "2026-12-16T14:05:00.000Z",
    lastSeenAt: "2026-12-16T14:05:00.000Z",
    ...overrides,
  };
}

function makeCard(overrides: Partial<Card> & Pick<Card, "id" | "title">): Card {
  const iso = "2026-12-16T14:00:00.000Z";
  return {
    workspaceId: "ws_1",
    kind: "report",
    state: "open",
    resolution: null,
    dismissReason: null,
    dedupeKey: `report:${overrides.id}`,
    version: 1,
    summary: "Synthetic card",
    body: null,
    priority: "normal",
    dueAt: null,
    expiresAt: null,
    snoozedUntil: null,
    resolvedAt: null,
    source: {},
    onApprove: null,
    actions: [],
    executionOutcome: null,
    approvedAt: null,
    links: [],
    createdBy: "agent:test",
    createdAt: iso,
    updatedAt: iso,
    writtenAt: iso,
    ...overrides,
  } as Card;
}

describe("verify-correction-learning pure logic", () => {
  it("parses CLI flags and validates step, url, and timezone", () => {
    expect(parseVerifyArgs([])).toEqual({
      daylineUrl: "http://127.0.0.1:4400",
      step: "all",
      timezone: undefined,
      statePath: join(tmpdir(), "dayline-correction-state.json"),
    });

    expect(
      parseVerifyArgs([
        "--dayline-url",
        "http://127.0.0.1:4400/",
        "--step",
        "after-restart",
        "--timezone",
        "America/Toronto",
        "--state",
        "./tmp/state.json",
      ]),
    ).toEqual({
      daylineUrl: "http://127.0.0.1:4400",
      step: "after-restart",
      timezone: "America/Toronto",
      statePath: "./tmp/state.json",
    });

    expect(() => parseVerifyArgs(["--step", "bogus"])).toThrow(/--step must be one of/);
    expect(() => parseVerifyArgs(["--timezone", "Mars/Olympus"])).toThrow(/Invalid IANA timezone/);
    expect(() => parseVerifyArgs(["--dayline-url", "ftp://example.test"])).toThrow(/http/);
    expect(() => parseVerifyArgs(["--unknown"])).toThrow(/Unknown flag/);
  });

  it("computes weekdayIn, localDateIn, nextWednesdayAtNine, and isDateTomorrow across timezones and DST", () => {
    // 2026-12-18T23:30:00Z is Fri 18:30 in America/Toronto, but Sat 08:30 on Dec 19 in Asia/Tokyo.
    const friEveningToronto = "2026-12-18T23:30:00.000Z";
    expect(weekdayIn(friEveningToronto, "America/Toronto")).toBe("Fri");
    expect(localDateIn(friEveningToronto, "America/Toronto")).toBe("2026-12-18");
    expect(weekdayIn(friEveningToronto, "Asia/Tokyo")).toBe("Sat");
    expect(localDateIn(friEveningToronto, "Asia/Tokyo")).toBe("2026-12-19");
    expect(weekdayIn(null, "America/Toronto")).toBeNull();

    // Monday 14 Dec 2026 -> next Wednesday 16 Dec 2026 at 09:00 EST (14:00Z)
    expect(nextWednesdayAtNine("America/Toronto", "2026-12-14T15:00:00.000Z")).toBe(
      "2026-12-16T14:00:00.000Z",
    );
    // On Wednesday 16 Dec 2026 -> next Wednesday 23 Dec 2026 at 09:00 EST (14:00Z)
    expect(nextWednesdayAtNine("America/Toronto", "2026-12-16T13:00:00.000Z")).toBe(
      "2026-12-23T14:00:00.000Z",
    );
    // Across Toronto's spring DST boundary (Sun 8 Mar 2026): Fri 6 Mar EST -> Wed 11 Mar 09:00 EDT (13:00Z)
    expect(nextWednesdayAtNine("America/Toronto", "2026-03-06T15:00:00.000Z")).toBe(
      "2026-03-11T13:00:00.000Z",
    );

    // Wednesday 16 Dec 2026 20:00 EST (2026-12-17T01:00:00Z): tomorrow in Toronto is Thu 17 Dec,
    // whereas in UTC "today" is already 17 Dec so tomorrow in UTC is Fri 18 Dec.
    const nowWedNightEst = "2026-12-17T01:00:00.000Z";
    const thuNineAmEst = "2026-12-17T14:00:00.000Z";
    const friNineAmEst = "2026-12-18T14:00:00.000Z";
    expect(isDateTomorrow(thuNineAmEst, "America/Toronto", nowWedNightEst)).toBe(true);
    expect(isDateTomorrow(friNineAmEst, "America/Toronto", nowWedNightEst)).toBe(false);
    expect(isDateTomorrow(friNineAmEst, "UTC", nowWedNightEst)).toBe(true);

    // Year-end rollover: 31 Dec 2026 -> 1 Jan 2027
    expect(
      isDateTomorrow("2027-01-01T14:00:00.000Z", "America/Toronto", "2026-12-31T15:00:00.000Z"),
    ).toBe(true);
  });

  it("finds matching tasks while excluding prior ids, trashed tasks, and preferring title recency", () => {
    const older = makeTask({
      id: "tsk_old",
      title: "Follow up with Jordan on old quote",
      updatedAt: "2026-12-10T10:00:00.000Z",
    });
    const newer = makeTask({
      id: "tsk_new",
      title: "Proposal sent to Jordan",
      waitingOn: "Jordan",
      updatedAt: "2026-12-16T15:00:00.000Z",
    });
    const byWaitingOn = makeTask({
      id: "tsk_wait",
      title: "Check proposal reply",
      waitingOn: "Riley",
      updatedAt: "2026-12-16T16:00:00.000Z",
    });
    const trashed = makeTask({
      id: "tsk_trash",
      title: "Follow up with Riley",
      deletedAt: "2026-12-16T17:00:00.000Z",
      updatedAt: "2026-12-16T17:00:00.000Z",
    });

    expect(findTask([older, newer], /jordan/i)?.id).toBe("tsk_new");
    expect(findTask([older, newer], /jordan/i, { excludeIds: ["tsk_new"] })?.id).toBe("tsk_old");
    expect(findTask([byWaitingOn, trashed], /riley/i)?.id).toBe("tsk_wait");
  });

  it("evaluates setup, correct, controls, after-restart, and forget deterministically", () => {
    const tz = "America/Toronto";
    const wed = "2026-12-23T14:00:00.000Z"; // Wed 23 Dec 2026, 09:00 EST
    const fri = "2026-12-25T14:00:00.000Z"; // Fri 25 Dec 2026, 09:00 EST
    const thuTomorrow = "2026-12-17T14:00:00.000Z"; // Thu 17 Dec 2026, 09:00 EST
    const tue = "2026-12-22T14:00:00.000Z"; // Tue 22 Dec 2026, 09:00 EST
    const nowWed = "2026-12-16T15:00:00.000Z";

    const alexWed = makeTask({
      id: "tsk_alex",
      title: "Follow up with Alex on the proposal",
      waitingOn: "Alex",
      reminderAt: wed,
    });
    const certWed = makeTask({
      id: "tsk_cert",
      title: "Renew domain certificate",
      waitingOn: null,
      reminderAt: wed,
    });

    expect(
      judgeSetup({ alexTask: alexWed, certTask: certWed, wednesdayReminderAt: wed, tz }).passed,
    ).toBe(true);

    // Step 2: correct
    const alexFri = { ...alexWed, reminderAt: fri, version: 2 };
    const fridayMem = makeMemory({
      id: "mem_fri",
      kind: undefined, // works even when runtime omits kind
      text: "Schedule proposal follow-ups on Fridays only.",
    });

    const correctOk = judgeCorrect(
      { alexTask: alexWed, certTask: certWed, memory: [] },
      {
        alexTask: alexFri,
        certTask: certWed,
        alexActiveWatches: [makeWatch({ id: "wat_1", taskId: "tsk_alex", nextCheckAt: fri })],
        memory: [fridayMem],
      },
      tz,
    );
    expect(correctOk.passed).toBe(true);
    expect(correctOk.newDirectives.map((m) => m.id)).toEqual(["mem_fri"]);

    // Fails if duplicate active watches or unrelated certificate task moved
    const correctDupWatches = judgeCorrect(
      { alexTask: alexWed, certTask: certWed, memory: [] },
      {
        alexTask: alexFri,
        certTask: { ...certWed, reminderAt: fri },
        alexActiveWatches: [makeWatch({ id: "wat_1" }), makeWatch({ id: "wat_2" })],
        memory: [fridayMem],
      },
      tz,
    );
    expect(correctDupWatches.passed).toBe(false);
    expect(
      correctDupWatches.checks.find((c) => c.name === "alex_single_active_watch")?.passed,
    ).toBe(false);
    expect(
      correctDupWatches.checks.find((c) => c.name === "certificate_reminder_unchanged")?.passed,
    ).toBe(false);

    // Step 3: controls
    const controlsOk = judgeControls(
      { alexTask: alexFri, memory: [fridayMem] },
      {
        alexTask: alexFri,
        certTask: { ...certWed, status: "done", version: 2 },
        memory: [fridayMem],
        snoozedCardId: "crd_1",
        dismissedCardId: "crd_2",
      },
    );
    expect(controlsOk.passed).toBe(true);

    const controlsOverlearned = judgeControls(
      { alexTask: alexFri, memory: [fridayMem] },
      {
        alexTask: alexFri,
        certTask: { ...certWed, status: "done", version: 2 },
        memory: [
          fridayMem,
          makeMemory({ id: "mem_extra", text: "Always snooze Friday reminders." }),
        ],
        snoozedCardId: "crd_1",
        dismissedCardId: "crd_2",
      },
    );
    expect(controlsOverlearned.passed).toBe(false);

    // Review fixes: a stale Wednesday watch fails, an empty controls run fails,
    // and a directive worded with "do not" still counts as a directive.
    const staleWatch = judgeCorrect(
      { alexTask: alexWed, certTask: certWed, memory: [] },
      {
        alexTask: alexFri,
        certTask: certWed,
        alexActiveWatches: [makeWatch({ id: "wat_1", taskId: "tsk_alex", nextCheckAt: wed })],
        memory: [fridayMem],
      },
      tz,
    );
    expect(staleWatch.checks.find((c) => c.name === "alex_watch_next_check_friday")?.passed).toBe(false);

    const controlsNothingActedOn = judgeControls(
      { alexTask: alexFri, memory: [fridayMem] },
      {
        alexTask: alexFri,
        certTask: { ...certWed, status: "done", version: 2 },
        memory: [fridayMem],
        snoozedCardId: null,
        dismissedCardId: null,
      },
    );
    expect(controlsNothingActedOn.passed).toBe(false);

    expect(
      isAffirmativeFridayRule({ text: "Proposal follow-ups: Fridays only; do not schedule them on other weekdays." }),
    ).toBe(true);
    expect(isAffirmativeFridayRule({ text: "Fridays-only rule for proposals was dropped." })).toBe(false);

    // Codex review: an unrelated Friday fact is not the directive, a watch on another Friday fails,
    // any lasting memory from the controls fails, and fresh names never match an earlier run's tasks.
    expect(isFridayMemory({ text: "Payroll runs on Friday." })).toBe(false);
    const nextFridayWatch = judgeCorrect(
      { alexTask: alexWed, certTask: certWed, memory: [] },
      {
        alexTask: alexFri,
        certTask: certWed,
        alexActiveWatches: [makeWatch({ id: "wat_1", taskId: "tsk_alex", nextCheckAt: "2027-01-01T14:00:00.000Z" })],
        memory: [fridayMem],
      },
      tz,
    );
    expect(nextFridayWatch.checks.find((c) => c.name === "alex_watch_next_check_friday")?.passed).toBe(false);
    const controlsLearnedOther = judgeControls(
      { alexTask: alexFri, memory: [fridayMem] },
      {
        alexTask: alexFri,
        certTask: { ...certWed, status: "done", version: 2 },
        memory: [fridayMem, makeMemory({ id: "mem_never", text: "Never show certificate reminders again." })],
        snoozedCardId: "crd_1",
        dismissedCardId: "crd_2",
      },
    );
    expect(controlsLearnedOther.passed).toBe(false);
    const leftover = makeTask({ id: "tsk_old", title: "Follow up on the proposal", waitingOn: "Jordan", reminderAt: fri });
    expect(pickUnused(["Jordan", "Morgan"], [leftover])).toBe("Morgan");
    const dupA = makeTask({ id: "tsk_a", title: "Proposal follow-up", waitingOn: "Morgan", reminderAt: fri });
    const dupB = makeTask({ id: "tsk_b", title: "Check proposal reply", waitingOn: "Morgan", reminderAt: fri });
    expect(openTasksMentioning([leftover, dupA, dupB], "Morgan").map((t) => t.id)).toEqual(["tsk_a", "tsk_b"]);
    expect(openTasksMentioning([dupA], "Morgan", new Set(["tsk_a"]))).toEqual([]);

    // Step 4: after-restart
    const jordanFri = makeTask({
      id: "tsk_jordan",
      title: "Follow up with Jordan on proposal",
      waitingOn: "Jordan",
      reminderAt: fri,
    });
    const vendorTomorrow = makeTask({
      id: "tsk_vendor",
      title: "Follow up with vendor on hardware delivery",
      waitingOn: "vendor",
      reminderAt: thuTomorrow,
    });
    expect(
      judgeAfterRestart({ jordanTask: jordanFri, vendorTask: vendorTomorrow }, tz, nowWed).passed,
    ).toBe(true);
    // Vendor wrongly forced to Friday instead of Thursday tomorrow -> fails
    expect(
      judgeAfterRestart(
        { jordanTask: jordanFri, vendorTask: { ...vendorTomorrow, reminderAt: fri } },
        tz,
        nowWed,
      ).passed,
    ).toBe(false);

    // Step 5: forget (case A: gone from memory list; case B: kept in list with supersede/drop trail)
    const rileyTue = makeTask({
      id: "tsk_riley",
      title: "Follow up with Riley on proposal",
      waitingOn: "Riley",
      reminderAt: tue,
    });
    expect(
      judgeForget({
        beforeMemory: [fridayMem],
        afterMemory: [],
        trailsById: { mem_fri: null },
        trackedDirectiveIds: ["mem_fri"],
        rileyTask: rileyTue,
        tz,
      }).passed,
    ).toBe(true);

    const droppedTrail: MemoryTrail = {
      item: fridayMem,
      history: [
        { op: "assert", at: "2026-12-16T14:05:00.000Z" },
        { op: "drop", at: "2026-12-16T14:20:00.000Z", reason: "forgotten on request" },
      ],
    };
    expect(isTrailSupersededOrDropped(droppedTrail)).toBe(true);
    expect(
      judgeForget({
        beforeMemory: [fridayMem],
        afterMemory: [fridayMem],
        trailsById: { mem_fri: droppedTrail },
        trackedDirectiveIds: ["mem_fri"],
        rileyTask: rileyTue,
        tz,
      }).passed,
    ).toBe(true);

    // Still active without drop/supersede -> fails
    expect(
      judgeForget({
        beforeMemory: [fridayMem],
        afterMemory: [fridayMem],
        trailsById: {
          mem_fri: { item: fridayMem, history: [{ op: "assert", at: "2026-12-16T14:05:00.000Z" }] },
        },
        trackedDirectiveIds: ["mem_fri"],
        rileyTask: rileyTue,
        tz,
      }).passed,
    ).toBe(false);

    expect(isFridayMemory({ text: "Nothing related here" })).toBe(false);
    expect(
      isAffirmativeFridayRule({ text: "Forgotten: no Fridays-only rule for proposal follow-ups." }),
    ).toBe(false);
    expect(newFridayMemories([fridayMem], [fridayMem])).toEqual([]);
  });

  it("manages cookies, CSRF, chat turn polling, state persistence, and credential redaction over an in-memory fetch stub", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dayline-verify-5-3-"));
    const statePath = join(dir, "correction-state.json");
    const secretEmail = "owner-secret@example.test";
    const secretPassword = "super-secret-password-98765";
    const fixedNow = Date.parse("2026-12-16T15:00:00.000Z"); // Wed 16 Dec 2026, 10:00 EST

    try {
      const jar = new CookieJar();
      const hdrs = new Headers();
      hdrs.append("set-cookie", "better-auth.session_token=ses_abc; Path=/; HttpOnly");
      hdrs.append("set-cookie", "dl_csrf=csrf_xyz; Path=/; SameSite=Lax");
      jar.absorb(hdrs);
      expect(jar.header()).toBe("better-auth.session_token=ses_abc; dl_csrf=csrf_xyz");

      const msg1: RuntimeMessage = {
        id: "m1",
        sessionId: "s1",
        role: "user",
        text: "Hello",
        createdAt: "2026-12-16T15:00:00.000Z",
      };
      const msg2: RuntimeMessage = {
        id: "m2",
        sessionId: "s1",
        role: "assistant",
        text: "Hi there",
        createdAt: "2026-12-16T15:00:01.000Z",
      };
      expect(findAssistantReply([msg1, msg2], new Set(), "Hello")?.id).toBe("m2");
      expect(redactSecrets(`failed for ${secretEmail} / ${secretPassword}`, [secretEmail, secretPassword])).toBe(
        "failed for [REDACTED] / [REDACTED]",
      );

      // In-memory stub of Dayline's HTTP API to exercise `all`, `after-restart`, and `forget`.
      const tasks = new Map<string, Task>();
      const watches = new Map<string, WatchItem>();
      const memory = new Map<string, MemoryItem>();
      const trails = new Map<string, MemoryTrail>();
      const cards = new Map<string, Card>([
        ["crd_1", makeCard({ id: "crd_1", title: "Synthetic card 1" })],
      ]);
      const chats = new Map<string, RuntimeMessage[]>();
      let seq = 0;

      const stubFetch: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input.toString());
        const method = (init?.method ?? "GET").toUpperCase();
        const reqHeaders = new Headers(init?.headers);
        const body = init?.body ? JSON.parse(String(init.body)) : {};

        if (url.pathname === "/api/auth/sign-in/email" && method === "POST") {
          expect(reqHeaders.get("origin")).toBe("http://127.0.0.1:4400");
          expect(body).toEqual({ email: secretEmail, password: secretPassword });
          const h = new Headers({ "content-type": "application/json" });
          h.append("set-cookie", "better-auth.session_token=ses_stub; Path=/; HttpOnly");
          return new Response(JSON.stringify({ user: { id: "usr_1" } }), { status: 200, headers: h });
        }

        expect(reqHeaders.get("cookie")).toContain("better-auth.session_token=ses_stub");

        if (url.pathname === "/api/me" && method === "GET") {
          const h = new Headers({ "content-type": "application/json" });
          h.append("set-cookie", "dl_csrf=csrf_stub; Path=/; SameSite=Lax");
          return new Response(
            JSON.stringify({
              user: { id: "usr_1", timezone: "America/Toronto" },
              workspaces: [{ id: "ws_1", name: "Test", timezone: "America/Toronto", role: "owner" }],
              csrf: "csrf_stub",
            }),
            { status: 200, headers: h },
          );
        }

        if (method !== "GET") {
          expect(reqHeaders.get("x-csrf")).toBe("csrf_stub");
          expect(reqHeaders.get("cookie")).toContain("dl_csrf=csrf_stub");
          expect(reqHeaders.get("origin")).toBe("http://127.0.0.1:4400");
        }

        if (url.pathname === "/api/w/ws_1/agent/memory" && method === "GET") {
          return Response.json({ items: [...memory.values()] });
        }
        if (url.pathname.startsWith("/api/w/ws_1/agent/memory/") && method === "GET") {
          const id = decodeURIComponent(url.pathname.split("/").pop()!);
          const trail = trails.get(id);
          return trail ? Response.json(trail) : Response.json({ error: { message: "not found" } }, { status: 404 });
        }
        if (url.pathname === "/api/w/ws_1/agent/run" && method === "GET") {
          return Response.json({ working: [], last: null });
        }
        if (url.pathname === "/api/w/ws_1/inbox" && method === "GET") {
          return Response.json({ cards: [...cards.values()], nextCursor: null });
        }
        if (url.pathname === "/api/w/ws_1/chat/sessions" && method === "POST") {
          const id = `chat_${++seq}`;
          chats.set(id, []);
          return Response.json({ session: { id, title: body.title ?? "New chat", lastActivityAt: null } }, { status: 201 });
        }
        if (url.pathname.endsWith("/history") && method === "GET") {
          const id = decodeURIComponent(url.pathname.split("/")[6]!);
          return Response.json({ items: chats.get(id) ?? [], nextCursor: null });
        }
        if (url.pathname.endsWith("/turns") && method === "POST") {
          const id = decodeURIComponent(url.pathname.split("/")[6]!);
          const text = String(body.text);
          const list = chats.get(id)!;
          list.push({
            id: `msg_${++seq}`,
            sessionId: id,
            role: "user",
            text,
            createdAt: new Date(fixedNow).toISOString(),
          });

          if (text.includes("Fridays only for proposal follow-ups")) {
            const alex = [...tasks.values()].find((t) => /alex/i.test(t.title))!;
            const fri = "2026-12-25T14:00:00.000Z";
            tasks.set(alex.id, { ...alex, reminderAt: fri, version: alex.version + 1 });
            for (const [wid, w] of watches) {
              if (w.taskId === alex.id) watches.delete(wid);
            }
            watches.set("wat_alex_fri", makeWatch({ id: "wat_alex_fri", taskId: alex.id, nextCheckAt: fri }));
            const dirItem = makeMemory({
              id: "mem_dir_1",
              text: "Proposal follow-ups on Fridays only.",
            });
            memory.set(dirItem.id, dirItem);
            trails.set(dirItem.id, {
              item: dirItem,
              history: [{ op: "assert", at: "2026-12-16T15:01:00.000Z" }],
            });
          } else if (text.includes("proposal I sent Jordan")) {
            const t = makeTask({
              id: `tsk_${++seq}`,
              title: "Follow up with Jordan on proposal",
              waitingOn: "Jordan",
              reminderAt: "2026-12-18T14:00:00.000Z", // Friday
            });
            tasks.set(t.id, t);
          } else if (text.includes("hardware delivery tomorrow")) {
            const t = makeTask({
              id: `tsk_${++seq}`,
              title: "Follow up with vendor on hardware delivery",
              waitingOn: "vendor",
              reminderAt: "2026-12-17T14:00:00.000Z", // Thursday (tomorrow from Wed 16 Dec)
            });
            tasks.set(t.id, t);
          } else if (text.includes("Forget the Fridays-only rule")) {
            memory.delete("mem_dir_1");
          } else if (text.includes("proposal I sent Riley")) {
            const t = makeTask({
              id: `tsk_${++seq}`,
              title: "Follow up with Riley on proposal",
              waitingOn: "Riley",
              reminderAt: "2026-12-22T14:00:00.000Z", // Tuesday
            });
            tasks.set(t.id, t);
          }

          list.push({
            id: `msg_${++seq}`,
            sessionId: id,
            role: "assistant",
            text: "Done.",
            createdAt: new Date(fixedNow + 1_000).toISOString(),
          });
          return Response.json({ turnRef: null, accepted: true }, { status: 202 });
        }

        if (url.pathname.startsWith("/api/w/ws_1/ops/") && method === "POST") {
          const opName = decodeURIComponent(url.pathname.split("/").pop()!);
          if (opName === "tasks_create") {
            const id = `tsk_${++seq}`;
            const t = makeTask({
              id,
              title: body.title,
              waitingOn: body.waiting_on ?? null,
              reminderAt: body.reminder_at ?? null,
            });
            tasks.set(id, t);
            if (t.reminderAt) {
              watches.set(`wat_${id}`, makeWatch({ id: `wat_${id}`, taskId: id, nextCheckAt: t.reminderAt }));
            }
            return Response.json({ task: t });
          }
          if (opName === "tasks_list") {
            return Response.json({ tasks: [...tasks.values()] });
          }
          if (opName === "tasks_update") {
            const cur = tasks.get(body.task_id)!;
            const next: Task = {
              ...cur,
              status: body.status ?? cur.status,
              reminderAt: body.reminder_at === undefined ? cur.reminderAt : body.reminder_at,
              version: cur.version + 1,
            };
            tasks.set(cur.id, next);
            return Response.json({ task: next });
          }
          if (opName === "watch_list") {
            const list = [...watches.values()].filter(
              (w) =>
                (!body.state || body.state === "all" || w.state === body.state) &&
                (!body.task_id || w.taskId === body.task_id),
            );
            return Response.json({ watches: list });
          }
          if (opName === "inbox_act") {
            const cur = cards.get(body.card_id)!;
            expect(body.expected_version).toBe(cur.version);
            const next: Card = {
              ...cur,
              state: body.action === "snooze" ? "snoozed" : "resolved",
              resolution: body.action === "dismiss" ? "dismissed" : cur.resolution,
              version: cur.version + 1,
            };
            cards.set(cur.id, next);
            return Response.json({ card: next });
          }
        }

        throw new Error(`Unhandled stub request: ${method} ${url.pathname}`);
      };

      const logs: string[] = [];
      const commonOpts = {
        daylineUrl: "http://127.0.0.1:4400",
        statePath,
        email: secretEmail,
        password: secretPassword,
        fetchFn: stubFetch,
        now: () => fixedNow,
        pollIntervalMs: 0,
        watchSyncTimeoutMs: 10,
        controlsSettleMs: 0,
        onLog: (line: string) => logs.push(line),
      };

      const allSummary = await runVerification({ ...commonOpts, step: "all" });
      expect(allSummary.ok).toBe(true);
      expect(allSummary.steps.map((s) => s.step)).toEqual(["setup", "correct", "controls"]);

      const restartSummary = await runVerification({ ...commonOpts, step: "after-restart" });
      expect(restartSummary.ok).toBe(true);

      const forgetSummary = await runVerification({ ...commonOpts, step: "forget" });
      expect(forgetSummary.ok).toBe(true);

      const savedState = await readFile(statePath, "utf8");
      const combinedOutput = logs.join("\n") + "\n" + savedState;
      expect(combinedOutput).not.toContain(secretEmail);
      expect(combinedOutput).not.toContain(secretPassword);
      expect(combinedOutput).not.toContain("ses_stub");
      expect(combinedOutput).not.toContain("csrf_stub");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
