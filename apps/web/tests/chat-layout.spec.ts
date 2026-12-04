// Founder, 2026-11-30: the conversations list scrolled sideways, opening a tool added a sideways scrollbar and the
// card was cut off by the chat's edge, the Chat screen scrolled as a whole beside the conversation, and text ran
// outside the "Looking at" pill and short calendar cards. One check per report.
import { expect, test } from "@playwright/test";
import { stubApi } from "./stub-api";

const long = "Prepare the quarterly review deck for the Northwind account with the renewal numbers and the support response times";
// Hours on the workspace's own today (America/Toronto in the stub): in the hours after UTC midnight the runner's date is a day ahead.
const TZ = "America/Toronto";
const wall = (ms: number) => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(ms).map((x) => [x.type, x.value])); return Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!); };
const at = (h: number, m = 0) => { const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date()); const guess = Date.parse(`${ymd}T00:00:00Z`) + (h * 60 + m) * 60_000; return new Date(guess - (wall(guess) - guess)).toISOString(); };
const calendar = (events: { id: string; title: string; start: string; end: string }[]) => ({
  client: { configured: true }, accounts: [{ id: "acc1", provider: "google" as const, email: "o@test.local", status: "ok" as const, lastError: null, calendars: ["primary"] }],
  events: events.map((e) => ({ ...e, id: `google:acc1:primary:${e.id}`, ref: `calendar:event:google:acc1:primary:${e.id}`, provider: "google" as const, calendarId: "primary", allDay: false, attendees: [], organizer: null, location: null, url: null, meetUrl: null })),
});
const sideways = (el: Element) => { const e = el as HTMLElement; return e.scrollWidth - e.clientWidth; };

test("Chat never scrolls sideways or as a whole, and a tool call unfolds in place inside the conversation", async ({ page }) => {
  const sessions = Array.from({ length: 12 }, (_, i) => ({ id: `s${i + 1}`, title: i % 2 ? long : `Chat ${i + 1}`, lastActivityAt: new Date().toISOString(), preview: long }));
  await stubApi(page, [], { agent: true, parity: true, sessions });
  const history = Array.from({ length: 8 }, (_, i) => i % 2
    ? { id: `m${i}`, role: "assistant", text: "Answer. ".repeat(60), ts: Date.now(), tools: [{ toolId: `t${i}`, name: "mcp_dayline__workspace_search", input: { query: "x".repeat(300) }, output: { results: ["y".repeat(300)] } }] }
    : { id: `m${i}`, role: "user", text: long, ts: Date.now() });
  await page.route("**/history**", (r) => r.fulfill({ json: { items: history } }));
  await page.goto("/chat");
  await expect(page.locator(".msg").first()).toBeVisible();
  const list = page.locator(".chat-list");
  if (await list.isVisible()) expect(await list.evaluate(sideways)).toBeLessThanOrEqual(0);
  // A tool's line shows its whole name when there is room (QA: it was always 6 px short).
  expect(await page.locator(".tool-line .truncate").first().evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);
  await page.getByRole("button", { name: /^Searched the workspace$/ }).last().click();
  const card = page.getByRole("region", { name: /Tool call/ }).last();
  // It unfolds in the conversation, not as a floating card (founder, 2026-11-30).
  await expect(page.getByRole("dialog", { name: /Tool call/ })).toHaveCount(0);
  await expect(card).toBeVisible();
  await page.waitForTimeout(500);
  const scroll = page.locator(".chat-scroll");
  expect(await scroll.evaluate(sideways)).toBeLessThanOrEqual(0);
  const s = (await scroll.boundingBox())!, c = (await card.boundingBox())!;
  expect(c.x).toBeGreaterThanOrEqual(s.x - 1);
  expect(c.x + c.width).toBeLessThanOrEqual(s.x + s.width + 1);
  // Only the conversation and the history scroll, never the page around them.
  expect(await page.locator(".page-body").evaluate((e) => e.scrollHeight - e.clientHeight + e.scrollTop)).toBeLessThanOrEqual(0);
});

test("text stays inside its pill: the Assistant's context and a short calendar card", async ({ page }, info) => {
  await stubApi(page, [], { agent: true, calendar: calendar([{ id: "e1", title: long, start: at(10), end: at(11) }, { id: "e2", title: long, start: at(13), end: at(13, 15) }]) });
  await page.goto(info.project.name === "phone" ? "/calendar?view=day" : "/calendar?view=week");
  const cards = page.locator(".dl-cal-meeting");
  await expect(cards).toHaveCount(2);
  for (const el of await cards.all()) {
    const box = (await el.boundingBox())!;
    for (const part of await el.locator(".dl-cal-title, .dl-cal-time").all()) {
      const b = await part.boundingBox();
      if (b && b.width > 0) expect(b.y + b.height, "calendar text inside its card").toBeLessThanOrEqual(box.y + box.height + 1);
    }
  }
  // A short meeting keeps its name: the time gives way first in a narrow card (QA: the title got 28 px).
  expect((await cards.nth(1).locator(".dl-cal-title").boundingBox())!.width).toBeGreaterThan(60);
  await cards.first().click();
  await page.getByRole("button", { name: "Assistant" }).first().click();
  const chip = page.locator(".ctx-chip");
  await expect(chip).toBeVisible();
  const chipBox = (await chip.boundingBox())!, text = (await chip.locator(".ctx-chip-text").boundingBox())!;
  expect(text.y + text.height).toBeLessThanOrEqual(chipBox.y + chipBox.height + 1);
  expect(text.x + text.width).toBeLessThanOrEqual(chipBox.x + chipBox.width + 1);
});

test("a turn's many tool calls fold into one line that opens in place, saying how many failed (founder, 2026-11-30)", async ({ page }) => {
  // Staging showed 76 tool lines stacked one after another.
  await stubApi(page, [], { agent: true });
  const tools = Array.from({ length: 12 }, (_, i) => ({ toolId: `t${i}`, name: i % 3 ? "mcp_dayline__inbox_get" : "Bash", input: { i }, ...(i === 4 || i === 9 ? { error: "denied" } : { output: { ok: i } }) }));
  await page.route("**/history**", (r) => r.fulfill({ json: { items: [{ id: "m1", role: "user", text: "Tidy my inbox", ts: Date.now() }, { id: "m2", role: "assistant", text: "Done.", ts: Date.now(), tools }] } }));
  await page.goto("/chat");
  const group = page.getByRole("button", { name: /Used 12 tools/ });
  await expect(group).toBeVisible();
  await expect(group).toContainText("2 failed");
  await expect(group).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("button", { name: /^(Read an Inbox card|Couldn't read an Inbox card|Used Bash|Failed: Bash)$/ })).toHaveCount(0);
  await group.click();
  await expect(page.getByRole("button", { name: /^(Read an Inbox card|Couldn't read an Inbox card|Used Bash|Failed: Bash)$/ })).toHaveCount(12);
  await page.getByRole("button", { name: /^Failed: Bash$/ }).first().click();
  await expect(page.getByRole("region", { name: /Tool call/ }).first()).toContainText("denied");
});