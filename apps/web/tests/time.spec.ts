import { expect, test } from "@playwright/test";
import { opReply, stubApi, task as fixtureTask } from "./stub-api";

// Codex audit 2026-11-29: the task form turned Toronto's skipped 02:30 into 01:30, and saving a task whose
// time was the second 01:30 of a fall-back night moved that time an hour earlier.
test("the task form across DST: a skipped time moves forward, an untouched time keeps its instant", async ({ page }) => {
  const now = new Date().toISOString();
  const secondOneThirty = "2026-11-01T06:30:00.000Z"; // 01:30 EST, after the clocks went back (workspace: America/Toronto)
  const task = fixtureTask({ id: "tsk_1", ref: "tasks:task:tsk_1", title: "Night job", notes: null, dueAt: secondOneThirty, reminderAt: secondOneThirty, status: "open", assignee: "person", version: 1, createdBy: "human:u1", createdAt: now, updatedAt: now, completedAt: null, priority: null, tags: [], parentId: null });
  await stubApi(page, [], { tasks: [task] });
  const sent: Record<string, unknown>[] = [];
  await page.route("**/ops/tasks_update", (r) => { sent.push(r.request().postDataJSON()); return opReply(r, "tasks_update", { task: { ...task, version: 2 } }); });
  await page.goto("/tasks");
  await page.getByRole("button", { name: "Night job", exact: true }).click();
  const card = page.getByRole("dialog", { name: "Task: Night job" });
  await card.getByLabel("Due", { exact: true }).fill("2026-03-08T02:30");
  await card.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]!.due_at).toBe("2026-03-08T07:30:00.000Z"); // 03:30 EDT
  expect(sent[0]!.reminder_at).toBe(secondOneThirty);
});
