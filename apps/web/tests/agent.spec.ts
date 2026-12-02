// The Agent panel (docs/plans/2026-11-30-talon-skills-memory-activity-heartbeat.md; in Chat since
// docs/plans/2026-12-01-agent-panel-in-chat.md): overview and heartbeat, skills, memory and activity, each following
// what the runtime declares.
import { expect, test, type Page } from "@playwright/test";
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
