// The Agent panel (docs/plans/2026-11-30-talon-skills-memory-activity-heartbeat.md; in Chat since
// docs/plans/2026-12-01-agent-panel-in-chat.md): overview and heartbeat, skills, memory and activity, each following
// what the runtime declares.
import { expect, test, type Page } from "@playwright/test";
import { atLocal } from "../src/lib/time";
import { stubApi, type Call } from "./stub-api";

const min = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
const CAPS = [
  { id: "chat.sessions", version: 1, ops: ["list"] },
  { id: "chat.messaging", version: 1, ops: ["send"] },
  { id: "heartbeat", version: 1, ops: ["config.read", "config.write"], limits: { minIntervalMinutes: 5 } },
  { id: "skills", version: 1, ops: ["list", "toggle", "get"] },
  { id: "memory", version: 1, ops: ["list", "search", "why"] },
  { id: "activity", version: 1, ops: ["list", "runs", "transcript"] },
  { id: "profile", version: 1, ops: ["get"] },
];

async function agent(page: Page) {
  const calls = await stubApi(page, [], { agent: true });
  let heartbeat = { enabled: true, intervalMinutes: 60, minIntervalMinutes: 5, uptimeMs: 3 * 3_600_000 };
  let skills = [{ id: "invoice-chaser", name: "invoice-chaser", description: "Chase unpaid invoices politely", enabled: true }, { id: "weekly-review", name: "weekly-review", description: "Sum up the week on Fridays", enabled: false }];
  let watches = [
    {
      id: "wat_1",
      watchKey: "wk_1",
      taskId: null,
      title: "Alex's proposal",
      source: "local",
      config: { subject: "Proposal thread 42", condition: "Check for a reply Friday at 9 AM", mode: "deadline", intervalMinutes: 60 },
      state: "active",
      revision: 1,
      nextCheckAt: new Date(Date.now() + 3_600_000).toISOString() as string | null,
      lastCheckedAt: min(10) as string | null,
      lastError: null,
      checks: 4,
      requests: 2,
      turns: 0,
      createdAt: min(120),
      updatedAt: min(10),
      work: null,
    },
  ];
  await page.route("**/api/w/ws1/ops/*", async (r) => {
    const req = r.request();
    const opName = decodeURIComponent(new URL(req.url()).pathname.split("/").pop() ?? "");
    const body = req.postDataJSON?.() ?? {};
    calls.push({ method: req.method(), path: new URL(req.url()).pathname, body });
    if (opName === "watch_list") {
      const filtered = body.state && body.state !== "all" ? watches.filter((w) => w.state === body.state) : watches;
      return r.fulfill({ json: { watches: filtered } });
    }
    if (opName === "watch_sources") {
      return r.fulfill({
        json: {
          sources: [
            { source: "local", label: "Local reminder / deadline", available: true, modes: ["deadline"], defaultIntervalMinutes: 60, questions: ["Check at deadline"], requiredArgs: ["subject", "condition"] },
            { source: "digest", label: "Daily digest", available: true, modes: ["continuous"], defaultIntervalMinutes: 1440, questions: ["Daily summary"], requiredArgs: ["subject", "condition"] },
          ],
        },
      });
    }
    if (opName === "watch_upsert") {
      if (body.id) {
        watches = watches.map((w) => (w.id === body.id ? { ...w, title: body.title, source: body.source, config: body.config, revision: w.revision + 1 } : w));
        return r.fulfill({ json: { watch: watches.find((w) => w.id === body.id), created: false } });
      }
      const created = {
        id: `wat_${watches.length + 1}`,
        watchKey: `wk_${watches.length + 1}`,
        taskId: null,
        title: body.title,
        source: body.source,
        config: body.config,
        state: "active",
        revision: 1,
        nextCheckAt: body.config.delivery === "webhook" ? null : new Date(Date.now() + 900_000).toISOString(),
        lastCheckedAt: null,
        lastError: null,
        checks: 0,
        requests: 0,
        turns: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        work: null,
        ...(body.config.delivery === "webhook"
          ? { webhook: { deliveries: 0, firstReceivedAt: null, lastReceivedAt: null } }
          : {}),
      };
      watches = [created, ...watches];
      return r.fulfill({ json: { watch: created, created: true } });
    }
    if (opName === "watch_set_state") {
      const nextState = body.action === "pause" ? "paused" : body.action === "resume" ? "active" : "stopped";
      watches = watches.map((w) => (w.id === body.id ? { ...w, state: nextState, revision: w.revision + 1 } : w));
      return r.fulfill({ json: { watch: watches.find((w) => w.id === body.id) } });
    }
    return r.fallback();
  });
  const failed = { id: "r1", kind: "heartbeat", label: "Heartbeat #21", startedAt: min(90), endedAt: min(88), status: "failed", error: "fetch failed" };
  const ok = { id: "r2", kind: "dream", label: "Memory consolidation", startedAt: min(40), endedAt: min(38), status: "ok", transcript: "dreams/dream-1.md" };
  await page.route("**/api/w/ws1/runtime", (r) => r.fulfill({ json: { configured: true, type: "talon", health: { state: "up", latencyMs: 5, version: "bridge-v1" }, capabilities: CAPS, connection: null, canConnectLocal: true } }));
  await page.route("**/api/w/ws1/agent/**", async (r) => {
    const req = r.request(); const path = new URL(req.url()).pathname.replace("/api/w/ws1/agent", ""); const body = req.postDataJSON?.() ?? {};
    calls.push({ method: req.method(), path: new URL(req.url()).pathname + new URL(req.url()).search, body });
    if (path === "/status") return r.fulfill({ json: { profile: { type: "talon", name: "Kai", model: "deepseek-flash", backend: "openai-agents" }, health: { state: "up", latencyMs: 5, version: "bridge-v1" }, heartbeat, nextWake: heartbeat.enabled ? { at: new Date(Date.now() + 20 * 60_000).toISOString(), reason: "due" } : { at: null, reason: "off" }, running: [], lastRun: ok, lastError: { at: min(88), text: "fetch failed", source: "heartbeat" }, logRead: true } });
    if (path === "/heartbeat") { heartbeat = { ...heartbeat, ...body }; return r.fulfill({ json: { heartbeat } }); }
    if (path === "/skills") return r.fulfill({ json: { skills } });
    if (path.endsWith("/toggle")) { const id = decodeURIComponent(path.split("/")[2]!); skills = skills.map((s) => (s.id === id ? { ...s, enabled: body.enabled } : s)); return r.fulfill({ json: { ok: true } }); }
    if (path.startsWith("/skills/")) return r.fulfill({ json: { skill: { ...skills[0], body: "## When\nAn invoice is 7 days late.", files: ["template.md"] } } });
    if (path === "/memory") return r.fulfill({ json: { items: [{ id: "7", text: "Prefers meetings before noon", kind: "fact", subject: "owner", trust: "operator", confidence: 0.9, pinned: true, hits: 3, createdAt: min(3000), lastSeenAt: min(600) }] } });
    if (path === "/memory/7") return r.fulfill({ json: { item: {}, history: [{ op: "assert", at: min(3000) }, { op: "supersede", at: min(1000), reason: "corrected by you" }] } });
    if (path === "/activity") return r.fulfill({ json: { runs: [ok, failed], entries: [{ id: "e2", at: min(88), level: "error", source: "heartbeat", text: "fetch failed", detail: "OpenAIAgentsOneShotError: fetch failed\n    at runOneShotAgent" }, { id: "e1b", at: min(95), level: "error", source: "heartbeat", text: "fetch failed" }, { id: "e1", at: min(90), level: "info", source: "heartbeat", text: "Triggering heartbeat #21" }] } });
    if (path === "/activity/transcript") return r.fulfill({ json: { text: "# Dream\nMerged 3 memories." } });
    return r.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "no" } } });
  });
  return calls;
}
const panel = (page: Page) => page.locator("#agent-drawer");
const sent = (calls: Call[], path: string) => calls.filter((c) => c.method !== "GET" && c.path.includes(path));

test("the overview names the agent and its state, and the heartbeat switches off with Undo", async ({ page }) => {
  const calls = await agent(page);
  await page.goto("/chat?agent=overview");
  await expect(panel(page).getByRole("heading", { name: "Kai" })).toBeVisible();
  await expect(panel(page).getByText("Healthy")).toBeVisible();
  await expect(panel(page).getByText("deepseek-flash · openai-agents")).toBeVisible();
  await expect(panel(page).getByText("Next in 20 minutes")).toBeVisible();
  await panel(page).getByRole("switch", { name: "Heartbeat" }).click();
  await expect.poll(() => sent(calls, "/agent/heartbeat").map((c) => c.body)).toEqual([{ enabled: false }]);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => sent(calls, "/agent/heartbeat").map((c) => c.body)).toEqual([{ enabled: false }, { enabled: true }]);
  await panel(page).getByRole("button", { name: /fetch failed/ }).click();
  await expect(page).toHaveURL(/agent=activity/);
});

test("a skill turns off with Undo, and opens in place to show its text", async ({ page }) => {
  const calls = await agent(page);
  await page.goto("/chat?agent=skills");
  await expect(panel(page).getByText("2 skills, 1 on")).toBeVisible();
  await panel(page).getByRole("switch", { name: "invoice-chaser on" }).click();
  await expect(page.getByText("invoice-chaser off from the next message")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => sent(calls, "/toggle").map((c) => c.body)).toEqual([{ enabled: false }, { enabled: true }]);
  await panel(page).getByRole("button", { name: /invoice-chaser Chase unpaid/ }).click();
  await expect(panel(page).getByText("An invoice is 7 days late.")).toBeVisible();
  await expect(panel(page).getByText("Bundled: template.md")).toBeVisible();
});

test("memory is searched, says why something is remembered, and hands corrections to the agent unsent", async ({ page }) => {
  const calls = await agent(page);
  await page.goto("/chat?agent=memory");
  await panel(page).getByRole("textbox", { name: "Search what your agent knows" }).fill("noon");
  await expect.poll(() => calls.some((c) => c.path.includes("/agent/memory?q=noon"))).toBe(true);
  await panel(page).getByRole("button", { name: /Prefers meetings before noon/ }).click();
  await expect(panel(page).getByText("You told the agent")).toBeVisible();
  await expect(panel(page).getByText(/Replaced .*corrected by you/)).toBeVisible();
  await panel(page).getByRole("button", { name: "Ask your agent to forget or correct this" }).click();
  await expect(page.locator("#assistant-drawer").getByLabel("Message your agent")).toHaveValue(/forget or correct this memory: "Prefers meetings before noon"/);
  expect(calls.some((c) => c.path.endsWith("/turns"))).toBe(false);
});

test("activity lists background runs with a failed one marked, opens a transcript, and shows the log on request", async ({ page }) => {
  await agent(page);
  await page.goto("/chat?agent=activity");
  await expect(panel(page).getByText("Failed", { exact: true })).toBeVisible();
  await panel(page).getByRole("button", { name: /Memory consolidation/ }).click();
  await expect(panel(page).getByText(/Memory finished after 2 min/)).toBeVisible();
  await panel(page).getByRole("button", { name: "Show the full transcript" }).click();
  await expect(panel(page).getByText("Merged 3 memories.")).toBeVisible();
  await panel(page).getByRole("button", { name: "Show log" }).click();
  await expect(panel(page).getByLabel("2 times")).toBeVisible(); // the same line twice is one row with a count (persona QA)
  await panel(page).getByRole("button", { name: /heartbeat · fetch failed/ }).click();
  await expect(panel(page).getByText("at runOneShotAgent")).toBeVisible();
});

test("a member has no Activity tab and can't flip a skill: the log and switches are owners' and admins' (Fable QA)", async ({ page }) => {
  await agent(page);
  await page.route("**/api/me", (r) => r.fulfill({ json: { user: { id: "u2", email: "member@test.local", name: "Member", timezone: null }, workspaces: [{ id: "ws1", name: "Test", timezone: "America/Toronto", role: "member" }], csrf: "t" } }));
  await page.goto("/chat?agent=skills");
  await expect(panel(page).getByText("Only owners and admins can turn skills on or off.")).toBeVisible();
  await expect(panel(page).getByRole("switch")).toHaveCount(0);
  await expect(panel(page).getByRole("tab", { name: "Activity" })).toHaveCount(0);
});

test("the tabs are one Tab stop and the arrow keys move between them (a11y QA, 2026-11-30)", async ({ page }) => {
  await agent(page);
  await page.goto("/chat?agent=overview");
  const overview = page.getByRole("tab", { name: "Overview" });
  await expect(overview).toHaveAttribute("tabindex", "0");
  await expect(panel(page).getByRole("tab", { name: "Skills" })).toHaveAttribute("tabindex", "-1");
  await overview.focus();
  await page.keyboard.press("ArrowRight");
  await expect(panel(page).getByRole("tab", { name: "Skills" })).toBeFocused();
  await expect(page).toHaveURL(/agent=skills/);
  await page.keyboard.press("End");
  await expect(panel(page).getByRole("tab", { name: "Activity" })).toBeFocused();
});

test("the Agent opens from Chat as a panel, and an old /agent link lands in it (2026-12-01)", async ({ page }) => {
  await agent(page);
  await page.goto("/chat");
  const btn = page.locator("button[aria-controls=agent-drawer]:visible");
  await btn.click();
  await expect(panel(page).getByRole("heading", { name: "Kai" })).toBeVisible();
  await expect(btn).toHaveAttribute("aria-pressed", "true");
  await expect(page).toHaveURL(/agent=overview/);
  await panel(page).getByRole("button", { name: "Close agent" }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(page).not.toHaveURL(/agent=/);
  await expect(btn).toBeFocused();
  await page.goto("/agent?tab=skills&item=invoice-chaser");
  await expect(page).toHaveURL(/\/chat\?.*agent=skills/);
  await expect(panel(page).getByText("An invoice is 7 days late.")).toBeVisible();
});

test("watching lists responsibilities, expands details, pauses/resumes, and creates a watch", async ({ page }) => {
  const calls = await agent(page);
  await page.goto("/chat?agent=overview");
  const watching = panel(page).getByRole("region", { name: "Watching" });
  await expect(watching.getByText("Alex's proposal")).toBeVisible();
  await watching.getByRole("button", { name: /Alex's proposal/ }).click();
  await expect(watching.getByText("Check for a reply Friday at 9 AM")).toBeVisible();
  await watching.getByRole("button", { name: "Pause", exact: true }).click();
  await expect.poll(() => sent(calls, "/ops/watch_set_state").map((c) => c.body)).toEqual([{ id: "wat_1", expected_revision: 1, action: "pause" }]);
  await watching.getByRole("button", { name: "New watch" }).click();
  await watching.getByLabel("Title").fill("Vendor quote");
  await watching.getByLabel("Subject").fill("Quote email");
  await watching.getByLabel("Condition").fill("Reply by Tuesday");
  await watching.getByRole("button", { name: "Create watch" }).click();
  await expect(watching.getByText("Vendor quote")).toBeVisible();
});

test("webhook delivery waits for a sender and exposes its setup on the watch", async ({ page }, info) => {
  const calls = await agent(page);
  await page.route("**/watches/*/hook", r=>r.fulfill({json:{url:"https://example.test/api/watch-events/ws1/wat_2",token:"test",subject:"42"}}));
  await page.goto("/chat?agent=overview");
  const section = panel(page).getByRole("region", {name:"Watching"});
  await section.getByRole("button",{name:"New watch"}).click();
  await section.getByLabel("Title").fill("Message received");
  await section.getByLabel("Subject").fill("42");
  await section.getByLabel("Condition").fill("Draft a response");
  await section.getByLabel("Start on webhook events").check();
  await section.getByRole("button",{name:"Create watch"}).click();
  const rowBtn = section.getByRole("button", { name: /Message received/ });
  await expect(rowBtn).toBeVisible();
  await expect(rowBtn).toContainText("Waiting for first webhook event");
  await rowBtn.click();
  await expect(section.getByText("Copy token")).toBeVisible();
  await expect(section.getByText("Waiting for first webhook event")).toHaveCount(2);
  expect(sent(calls,"/ops/watch_upsert")[0]?.body).toMatchObject({config:{delivery:"webhook"}});
  await section.getByText("Copy URL").scrollIntoViewIfNeeded();
  expect(await section.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);

  const futureDeadline = new Date(Date.now() + 3_600_000).toISOString();
  let receivedAt: string | null = null;
  let webhook = { deliveries: 0, firstReceivedAt: null as string | null, lastReceivedAt: null as string | null };
  await page.route("**/api/w/ws1/ops/watch_list", (r) =>
    r.fulfill({
      json: {
        watches: [
          {
            id: "wat_2",
            watchKey: "wk_2",
            taskId: null,
            title: "Message received",
            source: "local",
            config: { subject: "42", condition: "Draft a response", delivery: "webhook", mode: "deadline", deadline: futureDeadline, intervalMinutes: 15 },
            state: "active",
            revision: 2,
            nextCheckAt: futureDeadline,
            lastCheckedAt: receivedAt,
            lastError: null,
            checks: webhook.deliveries,
            requests: 0,
            turns: 0,
            createdAt: min(10),
            updatedAt: receivedAt ?? min(10),
            work: null,
            webhook,
          },
        ],
      },
    }),
  );
  await section.getByRole("button", { name: "Active", exact: true }).click();
  await expect(rowBtn).toContainText(/Next check/);
  await expect(rowBtn).not.toContainText("Waiting for first webhook event");
  await expect(section.getByText("Waiting for first webhook event")).toHaveCount(1);

  receivedAt = min(5);
  webhook = { deliveries: 1, firstReceivedAt: receivedAt, lastReceivedAt: receivedAt };
  await page.reload();
  await expect(rowBtn).toContainText(/Next check/);
  await rowBtn.click();
  await expect(section.getByText("Waiting for first webhook event")).toHaveCount(0);
  await expect(rowBtn).toContainText(/Next check/);
  await expect(section.getByText(/Webhook received \d+ minutes ago/)).toHaveCount(1);
  await expect(section.getByText("1 delivery")).toBeVisible();
  await section.getByText("Copy URL").scrollIntoViewIfNeeded();
  expect(await section.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  if(process.env.VISUAL) await page.screenshot({path:info.outputPath("webhook.png")});
});

test("a watch on a subscribed MCP resource says when it is live and when it is polling until reconnected", async ({ page }) => {
  await agent(page);
  let subscription: "live" | "fallback" = "live";
  const nextCheckAt = new Date(Date.now() + 15 * 60_000).toISOString();
  await page.route("**/api/w/ws1/ops/watch_list", (r) => r.fulfill({ json: { watches: [{
    id: "wat_3", watchKey: "wk_3", taskId: null, title: "Proposal status", source: "mcp",
    config: { serverId: "mas_1", resourceUri: "resource://demo/proposal/42", fields: ["status"], subject: "42", condition: "Prepare a reply", mode: "continuous", intervalMinutes: 15 },
    state: "active", revision: 1, nextCheckAt: subscription === "live" ? null : nextCheckAt, lastCheckedAt: min(30), lastError: null,
    checks: 1, requests: 1, turns: 0, createdAt: min(60), updatedAt: min(30), work: null, subscription,
  }] } }));
  await page.goto("/chat?agent=overview");
  const row = panel(page).getByRole("region", { name: "Watching" }).getByRole("button", { name: /Proposal status/ });
  await expect(row).toContainText("Live updates");
  subscription = "fallback";
  await page.reload();
  await expect(row).toContainText(/Reconnecting live updates\. Next check/);
});

test("follow-through says where ongoing work is kept, from what the runtime declares", async ({ page }) => {
  await agent(page);
  await page.goto("/chat?agent=overview");
  const facts = panel(page).locator(".agent-facts");
  await expect(facts).toContainText("Follow-through");
  await expect(facts).toContainText("Dayline tasks");
  await page.route("**/api/w/ws1/runtime", (r) => r.fulfill({ json: { configured: true, type: "talon", health: { state: "up", latencyMs: 5, version: "bridge-v1" },
    capabilities: [...CAPS, { id: "goals", version: 1, ops: ["background_update"] }], connection: null, canConnectLocal: true } }));
  await page.reload();
  await expect(facts).toContainText("Native runtime goals");
  await expect(facts).not.toContainText("Dayline tasks");
});

test("a watch scheduled several days ahead shows the concrete Friday day and time and follow-up deadline", async ({ page }) => {
  await agent(page);
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/Toronto", weekday: "short" }).format(new Date()),
  );
  const delta = (5 - dow + 7) % 7;
  const friday = atLocal("America/Toronto", delta < 3 ? delta + 7 : delta, 9);
  let subscription: "fallback" | "live" | undefined;
  await page.route("**/api/w/ws1/ops/watch_list", (r) => r.fulfill({ json: { watches: [{
    id: "wat_fri", watchKey: "wk_fri", taskId: null, title: "Alex's proposal", source: "local",
    config: { subject: "Proposal thread 42", condition: "Follow up if no reply", mode: "deadline", intervalMinutes: 60, deadline: friday },
    state: "active", revision: 2, nextCheckAt: friday, lastCheckedAt: min(10), lastError: null,
    checks: 1, requests: 0, turns: 0, createdAt: min(120), updatedAt: min(10), work: null,
    ...(subscription ? { subscription } : {}),
  }] } }));

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/chat?agent=overview");
  const fridayText = await page.evaluate(
    (iso) => new Intl.DateTimeFormat(undefined, { timeZone: "America/Toronto", weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(iso)),
    friday,
  );
  expect(fridayText).toMatch(/^Fri\b.*9:00/);

  const section = panel(page).getByRole("region", { name: "Watching" });
  const row = section.getByRole("button", { name: /Alex's proposal/ });
  await expect(row).toContainText(`Next check ${fridayText}`);
  await row.click();
  await expect(section.getByText(`Deadline ${fridayText}`)).toBeVisible();
  expect(await section.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);

  subscription = "fallback";
  await page.reload();
  await expect(row).toContainText(`Reconnecting live updates. Next check ${fridayText}`);
  subscription = "live";
  await page.reload();
  await expect(row).toContainText(`Live updates. Next check ${fridayText}`);
  subscription = undefined;

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/chat?agent=overview");
  await expect(row).toContainText(`Next check ${fridayText}`);
  await row.click();
  await expect(section.getByText(`Deadline ${fridayText}`)).toBeVisible();
  expect(await section.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
});
