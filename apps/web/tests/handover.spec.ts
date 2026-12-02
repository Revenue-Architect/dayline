// A task given to the agent says where it is, and its result is easy to find (ADR-060).
import { expect, test } from "@playwright/test";
import type { TaskAgentState } from "@dayline/contracts";
import { card, pushStream, stubApi, task } from "./stub-api";

const agentTask = (id: string, state: TaskAgentState["state"], more: Partial<TaskAgentState> = {}) =>
  task({ id, title: `The ${state} one`, assignee: "agent", status: state === "done" ? "done" : "open", completedAt: state === "done" ? new Date().toISOString() : null, agent: { state, seconds: null, cardId: null, ...more } });

test("each task the agent has says where it is, with one way on when it is stuck", async ({ page }) => {
  const calls = await stubApi(page, [], { agent: true, tasks: [agentTask("t1", "waiting"), agentTask("t2", "working"), agentTask("t3", "paused"), agentTask("t4", "stopped"), agentTask("t5", "done", { seconds: 44, cardId: "c1" })] });
  await page.goto("/tasks");
  await expect(page.getByText("With your agent · starting")).toBeVisible();
  await expect(page.getByText("Your agent is working on it")).toBeVisible();
  await expect(page.getByText("Your agent paused")).toBeVisible();
  await expect(page.getByText("Your agent stopped before finishing")).toBeVisible();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/ops/tasks_start_agent"))?.body).toMatchObject({ task_id: "t4" });
  await expect(page.getByText("Done by your agent in 44 s")).toBeVisible();
  await page.getByRole("link", { name: "Open result" }).click();
  await expect(page).toHaveURL(/\/inbox\?.*card=c1/);
});

test("an unreachable agent is said on the task, and that it starts when it's back", async ({ page }) => {
  await stubApi(page, [], { tasks: [agentTask("t1", "waiting")] });
  await page.goto("/tasks");
  await expect(page.getByText("Your agent is offline. It starts when it's back.")).toBeVisible();
});

test("giving a task to the agent says so, and Undo takes it back before it starts", async ({ page }) => {
  const mine = task({ id: "t1", title: "Compare the two venues", version: 3 });
  const calls = await stubApi(page, [], { agent: true, tasks: [mine] });
  await page.route("**/ops/tasks_update", (r) => {
    const body = r.request().postDataJSON() as Record<string, unknown>;
    calls.push({ method: "POST", path: new URL(r.request().url()).pathname, body });
    return r.fulfill({ json: { task: { ...mine, assignee: body.assignee, version: Number(body.expected_version) + 1 } } });
  });
  await page.goto("/tasks");
  await page.getByRole("button", { name: "Compare the two venues", exact: true }).click();
  const form = page.getByRole("dialog", { name: "Task: Compare the two venues" });
  await form.getByRole("switch", { name: "Give it to my agent" }).click();
  await form.getByRole("button", { name: "Give to agent" }).click();
  await expect(page.getByText("Given to your agent")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => calls.filter((c) => c.path.endsWith("/ops/tasks_update")).map((c) => [c.body.assignee, c.body.expected_version])).toEqual([["agent", 3], ["person", 4]]);
});

test("a finished task is said once, and Ready counts it until it is looked at", async ({ page }) => {
  const old = card({ id: "c0", kind: "report", title: "Last week's report", writtenAt: new Date(Date.now() - 86_400_000).toISOString() });
  const cards = [old];
  await stubApi(page, cards, { agent: true });
  await page.route((u) => u.pathname.endsWith("/ws1/inbox"), (r) => r.fulfill({ json: { cards: [...cards].reverse(), nextCursor: null } }));
  await page.goto("/inbox?view=all");
  await expect(page.getByRole("button", { name: /Last week's report/ }).or(page.getByRole("option", { name: /Last week's report/ })).first()).toBeVisible();
  await expect(page.getByRole("tab", { name: /Ready/ })).not.toContainText("new");

  const done = card({ id: "c1", kind: "report", title: "Venue comparison: The Foundry wins on price", dedupeKey: "task-done:t1", links: [{ ref: "notes:note:n1", kind: "produced", meta: { title: "Venue comparison" } }] });
  cards.push(done);
  await pushStream(page, "card.upserted", done as never);
  await pushStream(page, "agent.run", { state: "ok", refs: ["tasks:task:t1"], finished: [{ ref: "tasks:task:t1", title: "Compare the venues", at: "2026-12-02T15:00:00.000Z", cardId: "c1" }] });
  await pushStream(page, "agent.run", { state: "ended", refs: ["tasks:task:t1"], finished: [{ ref: "tasks:task:t1", title: "Compare the venues", at: "2026-12-02T15:00:00.000Z", cardId: "c1" }] }); // the run's own end
  await expect(page.getByText("Your agent finished")).toHaveCount(1);
  await expect(page.getByRole("tab", { name: /Ready/ })).toContainText("1 new");
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(/view=ready.*card=c1/);
  await expect(page.getByRole("group", { name: "Result" })).toContainText("Venue comparison");
  await page.goto("/inbox?view=all");
  await expect(page.getByRole("tab", { name: /Ready/ })).not.toContainText("new");
});

test("an open task says where the agent is too, and its subtasks do", async ({ page }) => {
  const sub = { ...agentTask("s1", "working"), title: "Ask for quotes", parentId: "t1" };
  const calls = await stubApi(page, [], { agent: true, tasks: [{ ...agentTask("t1", "paused"), subtasks: [sub] }] });
  await page.goto("/tasks?task=t1");
  const form = page.getByRole("dialog", { name: "Task: The paused one" });
  await expect(form.getByRole("list", { name: "Subtasks" })).toContainText("Your agent is working on it");
  await form.getByRole("button", { name: "Continue" }).click();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/ops/tasks_start_agent"))?.body).toMatchObject({ task_id: "t1" });
});

test("on a phone, opening one result from its notification leaves the other one new", async ({ page, isMobile }) => {
  test.skip(!isMobile, "one column only");
  const cards = [1, 2].map((n) => card({ id: `c${n}`, kind: "report", title: `Report ${n}`, writtenAt: new Date(Date.now() - n * 1000).toISOString() }));
  await page.addInitScript(() => { try { localStorage.setItem("dayline.readySeen:ws1", "1"); } catch { /* blocked */ } });
  await stubApi(page, cards, { agent: true });
  const seen = () => page.evaluate(() => localStorage.getItem("dayline.readySeen:ws1"));
  await page.goto("/inbox?view=ready&card=c1");
  await expect(page.getByRole("heading", { name: "Report 1" }).first()).toBeVisible();
  expect(await seen()).toBe("1");
  await page.goto("/inbox?view=ready");
  await expect.poll(seen).not.toBe("1");
});

test("what the agent still needs is a list, with a way to answer", async ({ page }) => {
  await stubApi(page, [card({ id: "c1", kind: "draft", title: "Harbor timeline", body: { format: "markdown", content: "The dates for Monday.", missing: ["Your sign-off name"] } as never })], { agent: true });
  await page.goto("/inbox?view=all&card=c1");
  const needed = page.getByRole("note").filter({ hasText: "Needed from you" });
  await expect(needed.getByRole("listitem")).toHaveText(["Your sign-off name"]);
  await expect(needed.getByRole("button", { name: "Tell your agent" })).toBeVisible();
});

test("Settings says in one place when the agent starts by itself; a task given to it has no switch", async ({ page }) => {
  await stubApi(page, [], { agent: true });
  await page.goto("/settings");
  const list = page.getByRole("region", { name: "Starts on its own when" });
  await expect(list.getByRole("switch")).toHaveCount(4);
  await expect(list.getByRole("switch", { name: "I save a note" })).toBeVisible();
  await expect(list).toContainText("A task you give your agent always starts it.");
});

test("ticking a task from its open card keeps what was typed, and Undo gives back its time (Codex QA 2026-12-02)", async ({ page }) => {
  const mine = task({ id: "t1", title: "Write the proposal", version: 3, plannedAt: new Date(Date.now() + 3_600_000).toISOString(), estimateMinutes: 60, actualMinutes: null });
  const calls = await stubApi(page, [], { tasks: [mine] });
  await page.route("**/ops/tasks_update", (r) => {
    const body = r.request().postDataJSON() as Record<string, unknown>;
    calls.push({ method: "POST", path: new URL(r.request().url()).pathname, body });
    return r.fulfill({ json: { task: { ...mine, status: body.status, version: Number(body.expected_version) + 1 } } });
  });
  await page.goto("/tasks?task=t1");
  const form = page.getByRole("dialog", { name: "Task: Write the proposal" });
  await form.getByLabel("Notes").fill("Ask Dana about the budget first.");
  await form.getByRole("checkbox", { name: 'Complete "Write the proposal"' }).click();
  const updates = () => calls.filter((c) => c.path.endsWith("/ops/tasks_update")).map((c) => c.body);
  await expect.poll(() => updates()[0]).toMatchObject({ task_id: "t1", status: "done", notes: "Ask Dana about the budget first.", expected_version: 3 });
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => updates()[1]).toMatchObject({ status: "open", actual_minutes: null });
});
