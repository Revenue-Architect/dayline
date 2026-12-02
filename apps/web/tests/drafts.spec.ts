import { expect, test } from "@playwright/test";
import type { View } from "@dayline/contracts";
import { pushStream, stubApi } from "./stub-api";

const now = new Date().toISOString();

// Codex audit 2026-11-29: Save sent the dashboard's current version, not the one the draft was copied from.
test("a dashboard draft is saved against the version it started from", async ({ page }) => {
  const view: View = { id: "viw_1", ref: "views:view:viw_1", title: "Mine", program: 'root = Stack([h])\nh = Heading("Old")', pinned: false, version: 1, createdBy: "human:u1", createdAt: now, updatedAt: now };
  const views = [view];
  await stubApi(page, [], { views });
  const sent: { expected_version: number }[] = [];
  await page.route("**/ops/views_update", (r) => { sent.push(r.request().postDataJSON()); return r.fulfill({ status: 409, json: { error: { code: "CONFLICT_STATE", message: "Changed meanwhile" } } }); });
  await page.goto("/views?view=viw_1");
  await page.getByText("Advanced: edit the program").click();
  const editor = page.getByLabel("Dashboard program (OpenUI Lang)");
  await editor.fill('root = Stack([h])\nh = Heading("Mine")');
  // The agent saves a newer program while the editor is open.
  views[0] = { ...view, program: 'root = Stack([h])\nh = Heading("Agent")', version: 2 };
  await pushStream(page, "entity.changed", { module: "views", ref: view.ref, verb: "views.view.updated" });
  await expect(page.getByRole("heading", { name: "Agent" })).toBeVisible();
  await page.getByRole("button", { name: "Save the program", exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]!.expected_version).toBe(1);
  await expect(editor).toHaveValue('root = Stack([h])\nh = Heading("Mine")');
});
