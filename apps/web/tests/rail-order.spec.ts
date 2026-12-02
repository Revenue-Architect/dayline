// Founder, 2026-11-30: "let the navbar tabs be draggable to easily reposition them however we want", and
// "not be able to move Today or Inbox".
import { expect, test } from "@playwright/test";
import { stubApi } from "./stub-api";

const order = (page: import("@playwright/test").Page) => page.locator("#main-nav [data-place]").evaluateAll((els) => els.map((e) => e.getAttribute("data-place")));
const drag = async (page: import("@playwright/test").Page, from: string, to: string) => {
  const a = (await page.locator(`#main-nav [data-place=${from}]`).boundingBox())!, b = (await page.locator(`#main-nav [data-place=${to}]`).boundingBox())!;
  await page.mouse.move(a.x + 30, a.y + a.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(a.x + 30, a.y + a.height / 2 + ((b.y - a.y) * i) / 10, { steps: 2 });
  await page.mouse.up();
};

test("rail tabs drag to a new place, Today and Inbox keep theirs, the order is remembered, and a drag opens nothing", async ({ page }, info) => {
  test.skip(info.project.name === "phone", "the rail is for tablet and desktop; phones have the bottom bar");
  await stubApi(page, []);
  await page.goto("/");
  await expect(page.locator("#main-nav [data-place=notes]")).toBeVisible();
  const before = await order(page);
  expect(before.slice(0, 2)).toEqual(["today", "inbox"]);
  const rest = before.slice(2);
  // Notes dragged to the very top lands in the first slot it may take: after Today and Inbox.
  await drag(page, "notes", "today");
  const expected = ["today", "inbox", "notes", ...rest.filter((x) => x !== "notes")];
  await expect.poll(() => order(page)).toEqual(expected);
  await expect(page).toHaveURL(/\/$/); // the drag did not open Notes
  await page.reload();
  await expect.poll(() => order(page)).toEqual(expected);
  // Today and Inbox do not move.
  await drag(page, "today", expected.at(-1)!);
  await drag(page, "inbox", expected.at(-1)!);
  expect((await order(page)).slice(0, 2)).toEqual(["today", "inbox"]);
  // From the keyboard: Alt+Down moves the focused tab one place; Alt+Up can't take it above Inbox.
  await page.locator("#main-nav [data-place=notes]").focus();
  await page.keyboard.press("Alt+ArrowDown");
  await expect.poll(async () => (await order(page)).slice(2, 4)).toEqual([expected[3], "notes"]);
  await page.keyboard.press("Alt+ArrowUp");
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(async () => (await order(page)).slice(0, 3)).toEqual(["today", "inbox", "notes"]);
  await expect(page.locator("#main-nav [data-place=notes]")).toBeFocused();
});