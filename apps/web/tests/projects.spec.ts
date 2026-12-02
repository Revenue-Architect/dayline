// Projects depth (spec 2026-12-01 §3.2): phases with their tasks, and carrying open work forward when a phase completes.
import { expect, test } from "@playwright/test";
import { stubApi } from "./stub-api";
import { phase, planTask, project } from "./stub-work";

test("completing a phase with open tasks moves them to the next phase, and Undo returns them", async ({ page }) => {
  const design = phase({ id: "m1", title: "Design", position: 0, startDate: "2026-12-01", dueDate: "2026-12-11" });
  const build = phase({ id: "m2", title: "Build", position: 1, startDate: "2026-12-14", dueDate: "2027-01-15" });
  const calls = await stubApi(page, [], {
    work: {
      projects: [project({ id: "p1", name: "Acme site", targetDate: "2027-01-22", milestones: [design, build] })],
      planTasks: [planTask({ id: "t1", title: "Wireframes", milestoneId: "m1" }), planTask({ id: "t2", title: "Moodboard", milestoneId: "m1", status: "done" })],
    },
  });
  await page.goto("/projects?project=p1");
  const plan = page.getByRole("region", { name: "Plan" });
  await expect(plan.getByText("Wireframes")).toBeVisible();
  await plan.getByRole("checkbox", { name: 'Complete "Design"' }).click();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/projects_phase_assign"))?.body).toMatchObject({ project_id: "p1", milestone_id: "m2", task_ids: ["t1"] });
  await expect(page.getByText("1 open task moved to Build")).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => calls.filter((c) => c.path.endsWith("/projects_phase_assign")).map((c) => (c.body as { milestone_id: string }).milestone_id)).toEqual(["m2", "m1"]);
  // Undo reopens the phase too, so its tasks aren't left in a done phase (final QA).
  expect(calls.filter((c) => c.path.endsWith("/projects_milestone_update")).map((c) => (c.body as { done?: boolean }).done)).toEqual([true, false]);
});

// Spec 2026-12-02 §2b: Reorder swaps each phase's controls for Up and Down.
test("Reorder moves a phase down with its arrow, and Done brings the row back", async ({ page }) => {
  const a = phase({ id: "m1", title: "Alpha", position: 0 }), b = phase({ id: "m2", title: "Beta", position: 1 }), c = phase({ id: "m3", title: "Gamma", position: 2 });
  const calls = await stubApi(page, [], { work: { projects: [project({ id: "p1", name: "Acme site", milestones: [a, b, c] })], planTasks: [] } });
  await page.goto("/projects?project=p1");
  const plan = page.getByRole("region", { name: "Plan" });
  await plan.getByRole("button", { name: "Reorder" }).click();
  await expect(plan.getByRole("button", { name: 'Move "Alpha" up' })).toBeDisabled();
  await plan.getByRole("button", { name: 'Move "Alpha" down' }).focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => calls.find((x) => x.path.endsWith("/projects_milestone_update"))?.body).toMatchObject({ milestone_id: "m1", position: 1 });
  // The arrow pressed keeps focus, so Enter again moves it further (Fable review).
  await expect(plan.getByRole("button", { name: 'Move "Alpha" down' })).toBeFocused();
  await expect.poll(async () => (await plan.getByRole("button", { name: /^Move ".*" up$/ }).evaluateAll((els) => els.map((e) => e.getAttribute("aria-label"))))).toEqual(['Move "Beta" up', 'Move "Alpha" up', 'Move "Gamma" up']);
  await plan.getByRole("button", { name: "Done" }).click();
  await expect(plan.getByRole("button", { name: 'Move "Alpha" up' })).toHaveCount(0);
});

test("removing a phase offers Undo, which makes it again in its place with its tasks (Codex QA 2026-12-02)", async ({ page }) => {
  const a = phase({ id: "m1", title: "Design", position: 0, startDate: "2026-12-01", dueDate: "2026-12-11" }), b = phase({ id: "m2", title: "Build", position: 1 });
  const calls = await stubApi(page, [], { work: { projects: [project({ id: "p1", name: "Acme site", milestones: [a, b] })], planTasks: [planTask({ id: "t1", title: "Wireframes", milestoneId: "m1" })] } });
  await page.goto("/projects?project=p1");
  const plan = page.getByRole("region", { name: "Plan" });
  await plan.getByRole("button", { name: 'Remove phase "Design"' }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByText('"Design" removed')).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/projects_milestone_add"))?.body).toMatchObject({ project_id: "p1", title: "Design", start_date: "2026-12-01", due_date: "2026-12-11" });
  await expect.poll(() => calls.find((c) => c.path.endsWith("/projects_phase_assign"))?.body).toMatchObject({ task_ids: ["t1"] });
  await expect.poll(() => calls.find((c) => c.path.endsWith("/projects_milestone_update"))?.body).toMatchObject({ position: 0 });
});
