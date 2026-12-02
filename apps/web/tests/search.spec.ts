import { expect, test } from "@playwright/test";
import { stubApi } from "./stub-api";

test("universal search: Ctrl K finds a record, and creates a note from what was typed", async ({ page }) => {
  const calls = await stubApi(page, [], { search: [{ ref: "tasks:task:t1", title: "Renew the SSL certificate", snippet: "staging cert", updatedAt: new Date().toISOString(), module: "tasks" }] });
  await page.goto("/inbox");
  await expect(page.getByRole("button", { name: /Search, or create anything/ })).toBeVisible();
  await page.keyboard.press("Control+k");
  const input = page.getByRole("combobox", { name: /Search, or create anything/ }).or(page.getByPlaceholder("Search, or create anything…")).first();
  await expect(input).toBeFocused();
  await input.fill("ssl");
  await expect(page.getByRole("option", { name: /Renew the SSL certificate/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /New note: ssl/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /Ask your agent: ssl/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /Renew the SSL certificate/ })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("option", { name: /New note: ssl/ }).click();
  await expect(page).toHaveURL(/\/notes\?note=n_new/);
  expect(calls.find((c) => c.path.endsWith("/ops/notes_create"))?.body).toMatchObject({ title: "ssl" });
});

test("search's Go to list opens the Agent panel in Chat (2026-12-01)", async ({ page }) => {
  await stubApi(page, []);
  await page.goto("/inbox");
  await page.getByRole("button", { name: /Search, or create anything/ }).first().click();
  const input = page.getByPlaceholder("Search, or create anything…").first();
  await input.fill("age");
  await page.getByRole("option", { name: "Agent", exact: true }).click();
  await expect(page).toHaveURL(/\/chat\?.*agent=overview/);
  await expect(page.locator("#agent-drawer")).toBeVisible();
});

test("the Assistant button sits at the top left on wider screens", async ({ page, isMobile }) => {
  test.skip(isMobile, "phones keep the Assistant in the bottom bar");
  await stubApi(page, [], { agent: true });
  await page.goto("/inbox");
  const btn = page.locator(".topbar").getByRole("button", { name: "Assistant" });
  await btn.click();
  await expect(page.locator("#assistant-drawer")).toBeVisible();
  await expect(btn).toHaveAttribute("aria-pressed", "true");
});

test("the navigation hides and shows from the top left, and the choice is remembered", async ({ page, isMobile }) => {
  test.skip(isMobile, "phones keep the bottom bar");
  await stubApi(page, [], { agent: true });
  await page.goto("/inbox");
  const nav = page.locator("#main-nav");
  await page.getByRole("button", { name: "Hide navigation" }).click();
  await expect(nav).toHaveAttribute("inert", "");
  await expect(page.locator(".shell")).toHaveClass(/rail-closed/);
  await page.reload();
  await expect(page.getByRole("button", { name: "Show navigation" })).toHaveAttribute("aria-expanded", "false");
  await page.getByRole("button", { name: "Show navigation" }).click();
  await expect(nav).not.toHaveAttribute("inert", "");
  await expect(nav.getByRole("link", { name: "Inbox" })).toBeVisible();
});

test("typing on after picking a row starts from the first row again (Codex check 2026-12-02)", async ({ page }) => {
  await stubApi(page, []);
  await page.goto("/inbox");
  await page.getByRole("button", { name: /Search, or create anything/ }).first().click();
  const input = page.getByPlaceholder("Search, or create anything…").last();
  await input.fill("zebra");
  const ask = page.getByRole("option", { name: /Ask your agent/ });
  await expect(ask).toBeVisible();
  await page.keyboard.press("End");
  await expect(ask).toHaveAttribute("aria-selected", "true");
  await page.keyboard.type("s");
  await expect(page.getByRole("option", { name: /New task: zebras/ })).toHaveAttribute("aria-selected", "true");
});

test("typing a command prefix in search runs that command with the name after the colon", async ({ page }) => {
  const calls = await stubApi(page, []);
  await page.goto("/inbox");
  await expect(page.getByRole("button", { name: /Search, or create anything/ })).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(page.getByPlaceholder("Search, or create anything…").last()).toBeFocused();
  await page.keyboard.type("New note: Pilot call notes");
  await expect(page.getByRole("option", { name: /New note: Pilot call notes/ })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect.poll(() => calls.find((c) => c.path.endsWith("/ops/notes_create"))?.body).toMatchObject({ title: "Pilot call notes" });
});
