import { expect, test } from "@playwright/test";
import { card, stubApi, task } from "./stub-api";

test("a slow quick add leaves the next task and its date in the input", async ({ page }) => {
  await stubApi(page, []);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/ops/tasks_create", async (route) => { await hold; await route.fallback(); });
  await page.goto("/tasks");
  const input = page.getByRole("textbox", { name: "New task", exact: true });
  await input.fill("Call Jordan");
  const sent = page.waitForRequest("**/ops/tasks_create");
  await input.press("Enter");
  await sent;
  await input.fill("Book follow-up tomorrow");
  release();
  await expect(page.getByText("Task added", { exact: true })).toBeVisible();
  expect(await input.inputValue()).toBe("Book follow-up tomorrow");
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await expect(page.getByRole("button", { name: "Book follow-up", exact: true })).toBeVisible();
});

test("Today counts a task due today once even when it has a reminder", async ({ page }) => {
  let reads = 0;
  page.on("request", (r) => { if (r.url().endsWith("/inbox?view=ready")) reads++; });
  const now = new Date().toISOString();
  await stubApi(page, [], { tasks: [task({ id: "t1", title: "Check quote", dueAt: now, dueAllDay: true, reminderAt: now })] });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Check quote", exact: true })).toBeVisible();
  await expect(page.getByText("1 task due today")).toBeVisible();
  await expect(page.getByText(/Nothing (waiting|due)/)).toHaveCount(0);
  expect(reads).toBe(1);
});

test("finishing eight reports leaves the ninth in Ready and offers a way to read it", async ({ page }) => {
  const reports = Array.from({ length: 9 }, (_, i) => card({ id: "r" + i, kind: "report", title: "Report " + (i + 1) }));
  await stubApi(page, reports);
  await page.goto("/");
  await page.getByRole("button", { name: "Read it" }).click();
  const folder = page.getByRole("dialog", { name: "Read it" });
  await expect(folder.locator(".tw-row")).toHaveCount(8);
  await folder.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByRole("link", { name: "Open Ready" }).click();
  await expect(page.getByRole("option")).toHaveCount(1);
  await expect(page.getByRole("option")).toContainText("Report 9");
});

test("a missing card link explains what happened even in an empty Inbox", async ({ page }) => {
  await stubApi(page, []);
  await page.route("**/inbox/crd_missing", (r) => r.fulfill({ status: 404, json: { error: { message: "card not found" } } }));
  await page.goto("/inbox?view=all&card=crd_missing");
  await expect(page.getByText("This card is no longer available.")).toBeVisible();
  await expect(page.getByText("No cards here yet.")).toHaveCount(0);
});

test("a failed Inbox read never tells the owner they are clear", async ({ page }) => {
  await stubApi(page, []);
  await page.route("**/inbox?*", (route) => route.fulfill({ status: 400, json: { error: { message: "Read failed" } } }));
  await page.goto("/");
  await expect(page.getByText(/Couldn't load the Inbox/)).toBeVisible();
  await expect(page.getByText("You're clear.")).toHaveCount(0);
  await page.goto("/inbox");
  await expect(page.getByText(/Couldn't load the Inbox/)).toBeVisible();
  await expect(page.getByText("Nothing needs you right now.")).toHaveCount(0);
});

test("Markdown import names oversized files and sends only complete notes", async ({ page }) => {
  await stubApi(page, []);
  const bodies: string[] = [];
  page.on("request", (r) => { if (r.url().endsWith("/ops/notes_create")) bodies.push(r.postDataJSON().body); });
  await page.goto("/notes");
  await page.getByRole("button", { name: "Import Markdown" }).click();
  const md = (name: string, body: string) => ({ name, mimeType: "text/markdown", buffer: Buffer.from(body) });
  const full = "a".repeat(99_996) + " end";
  await page.getByLabel("Choose Markdown files").setInputFiles([md("large.md", full + "!"), md("within.md", full)]);
  await expect(page.getByText(/large.md.*100,000/)).toBeVisible();
  await page.getByRole("button", { name: "Import 1 note", exact: true }).click();
  await expect(page.getByText(/Imported 1 note/)).toBeVisible();
  expect(bodies).toEqual([full]);
});
