// Chat gaps doc (2026-11-30): the two defects, reply actions (slice 1) and a link for each chat (slice 3).
import { expect, test } from "@playwright/test";
import { pushStream, stubApi } from "./stub-api";

const long = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "assistant" : "user", text: `Message ${i}. ` + "Words to read. ".repeat(40), createdAt: new Date().toISOString() }));

test("reading back while a reply streams stays put, and Latest brings you back", async ({ page }) => {
  await stubApi(page, [], { agent: true });
  await page.route("**/history**", (r) => r.fulfill({ json: { items: long(16) } }));
  await page.goto("/chat");
  const scroll = page.locator(".chat-scroll");
  await expect(page.locator(".msg").first()).toBeAttached();
  await expect.poll(() => scroll.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight)).toBeLessThan(5);
  await scroll.evaluate((e) => { e.scrollTop = 200; e.dispatchEvent(new Event("scroll")); });
  await pushStream(page, "turn.started", { sessionId: "s1" });
  for (let i = 0; i < 5; i++) await pushStream(page, "turn.delta", { sessionId: "s1", text: "More words arriving. ".repeat(10) });
  await page.waitForTimeout(300);
  expect(await scroll.evaluate((e) => e.scrollTop)).toBe(200); // it jumped to the bottom on every word
  await page.getByRole("button", { name: "Latest" }).click();
  await expect.poll(() => scroll.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight)).toBeLessThan(5);
  await expect(page.getByRole("button", { name: "Latest" })).toHaveCount(0);
});

test("Enter in the Assistant while a reply runs queues the message (it did nothing)", async ({ page }) => {
  const calls = await stubApi(page, [], { agent: true, parity: true, sessions: [{ id: "s2", title: "Assistant", lastActivityAt: new Date().toISOString() }] });
  await page.goto("/");
  await page.getByRole("button", { name: "Assistant" }).first().click();
  const box = page.locator("#assistant-drawer").getByRole("combobox", { name: "Message your agent" });
  await expect(box).toBeVisible();
  await pushStream(page, "turn.started", { sessionId: "s2" });
  await pushStream(page, "turn.delta", { sessionId: "s2", text: "Working on it." });
  await box.fill("Also check Monday");
  await box.press("Enter");
  await expect(page.locator("#assistant-drawer").getByText("Queued: Also check Monday")).toBeVisible();
  await expect.poll(() => calls.some((c) => c.path.endsWith("/chat/sessions/s2/queue"))).toBe(true);
});

test("a reply can be copied or asked again, and shows its time on hover", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const calls = await stubApi(page, [], { agent: true });
  await page.route("**/history**", (r) => r.fulfill({ json: { items: [
    { id: "u1", role: "user", text: "What is due Friday?", createdAt: "2026-11-30T15:00:00.000Z" },
    { id: "a1", role: "assistant", text: "The Acme quote.\n\n```\nnpm run build\n```", createdAt: "2026-11-30T15:00:05.000Z" },
  ] } }));
  await page.goto("/chat");
  const reply = page.locator(".msg.assistant").first();
  await expect(reply).toHaveAttribute("title", /Nov/);
  await reply.hover();
  await reply.getByRole("button", { name: "Copy reply" }).click();
  await expect(reply.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("The Acme quote.");
  await reply.locator(".dl-code").hover();
  await reply.getByRole("button", { name: "Copy code" }).click();
  expect((await page.evaluate(() => navigator.clipboard.readText())).trim()).toBe("npm run build");
  await reply.getByRole("button", { name: "Ask again" }).click();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/turns"))?.body).toMatchObject({ text: "What is due Friday?" });
});

test("a chat has its own link: the URL names it, search finds it, and the Assistant opens its chat full size", async ({ page }, info) => {
  const sessions = [{ id: "s1", title: "Pricing for Acme", lastActivityAt: new Date().toISOString() }, { id: "s2", title: "Assistant", lastActivityAt: new Date().toISOString() }];
  await stubApi(page, [], { agent: true, sessions });
  await page.goto("/chat?c=s2");
  await expect(page).toHaveURL(/c=s2/);
  if (info.project.name !== "phone") await expect(page.locator(".chat-row.active")).toContainText("Assistant");
  await page.goto("/");
  await page.getByRole("button", { name: /Search, or create anything/ }).click();
  await page.getByPlaceholder("Search, or create anything…").last().fill("acme");
  // Enter opens the chat it shows, never a new task of that name (Codex QA 2026-12-02).
  await expect(page.getByRole("option", { name: /Pricing for Acme/ })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/chat\?c=s1/);
  await page.goto("/");
  await page.getByRole("button", { name: "Assistant" }).first().click();
  await page.locator("#assistant-drawer").getByRole("link", { name: "Open in Chat" }).click();
  await expect(page).toHaveURL(/\/chat\?c=s2/);
});

test("conversations the agent started by itself fold under Background (unslop review: eight identical rows)", async ({ page }, info) => {
  test.skip(info.project.name === "phone", "the history list is the desktop's side column");
  const now = new Date().toISOString();
  await stubApi(page, [], { agent: true, sessions: [
    { id: "s1", title: "Pricing for Acme", lastActivityAt: now },
    { id: "w1", title: "Dayline: something changed in your workspace.", lastActivityAt: now },
    { id: "w2", title: "Dayline: something changed in your workspace.", lastActivityAt: now },
  ] });
  await page.goto("/chat?c=s1");
  const list = page.getByRole("complementary", { name: "Conversations" });
  await expect(list.getByText("Background · 2")).toBeVisible();
  await expect(list.locator("details.chat-background")).not.toHaveAttribute("open", "");
  await expect(list.locator(".chat-day:not(.chat-background)").getByText("Dayline: something changed")).toHaveCount(0);
});
