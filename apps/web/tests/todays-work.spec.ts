// Today's work (docs/plans/2026-11-30-todays-work-deck-brainstorm.md): the cards that need you, one at a time, each
// drawn from its own facts, one action that grows into a sheet over a blurred page, then the next, then "All done".
import { expect, test, type Page } from "@playwright/test";
import type { Card } from "@dayline/contracts";
import { card, stubApi, type Call } from "./stub-api";

const day = (d: number, h: number, m = 0) => { const x = new Date(); x.setDate(x.getDate() + d); x.setHours(h, m, 0, 0); return x.toISOString(); };
const slots = [{ value: "tue", label: "Tue 10:00", at: day(1, 10), detail: "30 min" }, { value: "wed", label: "Wed 2:30 PM", at: day(2, 14, 30) }, { value: "thu", label: "Thu 9:30", at: day(3, 9, 30) }];
const CARDS: Card[] = [
  card({ id: "c1", kind: "approval", title: "Pick a time with Maya", summary: "Maya wants 30 minutes this week.", actions: [{ id: "a", label: "Send invite", kind: "approve" }],
    body: { format: "markdown", content: "", editable: { fields: [{ name: "time", label: "Time", type: "choice", value: "tue", options: slots }], recipients: ["Maya Chen-Whitfield"] } },
    onApprove: { session: "new", instruction: "Send Maya the invite at the picked time.", payload_fields: ["time"] } }),
  card({ id: "c2", kind: "alert", title: "Thursday has a clash", summary: "Design review and Dentist overlap from 3:00 to 3:30.", dueAt: day(3, 15),
    links: [{ ref: "calendar:event:g:review", kind: "clash", meta: { title: "Design review" } }, { ref: "calendar:event:g:dentist", kind: "clash", meta: { title: "Dentist" } }] }),
  card({ id: "c3", kind: "draft", title: "Reply to Priya about the quote", summary: "She asked for the revised total.", actions: [{ id: "a", label: "Send", kind: "approve" }],
    body: { format: "markdown", content: "", editable: { fields: [{ name: "body", label: "Email", type: "markdown", value: "Hi Priya, the revised total is $4,200 with the extra workshop day." }], recipients: ["Priya"] } },
    onApprove: { session: "new", instruction: "Send the reply to Priya.", payload_fields: ["body"] } }),
  card({ id: "r1", kind: "briefing", title: "Acme prep", summary: "Three points for Monday." }),
  card({ id: "r2", kind: "report", title: "Weekly numbers", summary: "Revenue up 9%." }),
];
const EVENTS = [
  { id: "g:review", ref: "calendar:event:g:review", provider: "google", calendarId: "c", title: "Design review", start: day(3, 15), end: day(3, 16), allDay: false, attendees: [], organizer: null, location: null, url: null, meetUrl: null },
  { id: "g:dentist", ref: "calendar:event:g:dentist", provider: "google", calendarId: "c", title: "Dentist", start: day(3, 15), end: day(3, 16), allDay: false, attendees: [], organizer: null, location: null, url: null, meetUrl: null },
];

async function deck(page: Page) {
  const calls = await stubApi(page, CARDS.map((c) => ({ ...c })), { agent: true, calendar: { events: EVENTS as never, accounts: [{ id: "acc1", provider: "google", email: "me@x", status: "ok", lastError: null, calendars: ["c"] }] } });
  await page.route("**/api/w/ws1/agent/status", (r) => r.fulfill({ json: { profile: { type: "talon" }, health: { state: "up", latencyMs: 3, version: "v1" }, heartbeat: { enabled: true, intervalMinutes: 60, minIntervalMinutes: 5 }, nextWake: { at: new Date(Date.now() + 2 * 3_600_000).toISOString(), reason: "due" }, running: [], lastRun: null, lastError: null, logRead: true } }));
  return calls;
}
const acts = (calls: Call[]) => calls.filter((c) => c.path.endsWith("/inbox_act") || c.path.endsWith("/inbox_edit_draft")).map((c) => [c.path.split("/").pop(), c.body.card_id, c.body.action ?? c.body.fields]);

test("one decision at a time: pick a time in the sheet, the page blurs behind it, the pick is approved, the next comes in", async ({ page }) => {
  const calls = await deck(page);
  await page.goto("/");
  const tw = page.locator("section.tw");
  await expect(tw.getByRole("heading", { name: "Today's work" })).toBeVisible();
  await expect(tw.getByText("Start with a time to pick")).toBeVisible();
  await expect(tw.getByText("1 of 4", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Needs you" })).toHaveCount(0); // the list is behind "See all as a list"
  await tw.getByRole("button", { name: "Pick a time with Maya" }).click();
  const sheet = page.getByRole("dialog", { name: "Pick a time with Maya" });
  await expect(sheet).toBeVisible();
  await expect.poll(() => tw.locator(".tw-head").evaluate((e) => getComputedStyle(e).filter)).toContain("blur");
  expect(await page.locator("#main-nav").evaluate((e) => getComputedStyle(e).filter)).toBe("none");
  await sheet.getByRole("radio", { name: /Wed 2:30 PM/ }).click();
  await expect(sheet.getByRole("button", { name: "Send invite: Wed 2:30 PM" })).toBeVisible();
  await sheet.getByRole("button", { name: "Send invite: Wed 2:30 PM" }).click();
  await expect.poll(() => acts(calls)).toEqual([["inbox_edit_draft", "c1", { time: "wed" }], ["inbox_act", "c1", "approve"]]);
  await expect(tw.getByText("Thursday has a clash").first()).toBeVisible();
  await expect(tw.getByText("2 of 4", { exact: true })).toBeVisible();
  await expect.poll(() => tw.locator(".tw-head").evaluate((e) => getComputedStyle(e).filter)).toBe("none");
});

test("the clash is drawn from the two events, a draft can be edited before sending, and the reading folder settles every card in it", async ({ page }) => {
  const calls = await deck(page);
  await page.goto("/");
  const tw = page.locator("section.tw");
  await tw.getByRole("tab", { name: /Thursday has a clash/ }).click();
  await expect(tw.locator(".tw-slot-wrap.is-current .tw-ev")).toHaveCount(2);
  await page.keyboard.press("ArrowRight");
  await expect(tw.getByText("Then a draft to send")).toBeVisible();
  await tw.getByRole("button", { name: "Review the draft" }).click();
  const sheet = page.getByRole("dialog", { name: "Review the draft" });
  await sheet.getByRole("textbox").fill("Hi Priya, it's $4,200.");
  await sheet.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => acts(calls)).toEqual([["inbox_edit_draft", "c3", { body: "Hi Priya, it's $4,200." }], ["inbox_act", "c3", "approve"]]);
  await expect(tw.getByText("Last, 2 things to read")).toBeVisible();
  await tw.getByRole("button", { name: "Read it" }).click();
  const read = page.getByRole("dialog", { name: "Read it" });
  await expect(read.getByRole("link", { name: /Acme prep/ })).toBeVisible();
  await read.getByRole("button", { name: "Done", exact: true }).click();
  await expect.poll(() => acts(calls).slice(2).sort()).toEqual([["inbox_act", "r1", "done"], ["inbox_act", "r2", "done"]]);
  // Undo brings back every card in it (Codex QA 2026-12-02: the folder had none).
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => acts(calls).slice(4).sort()).toEqual([["inbox_act", "r1", "reopen"], ["inbox_act", "r2", "reopen"]]);
});

test("on a phone, A on the Inbox list doesn't approve the first card behind it (Codex check 2026-12-02)", async ({ page, isMobile }) => {
  test.skip(!isMobile, "one column only");
  const calls = await stubApi(page, [{ ...CARDS[0]! }], { agent: true });
  await page.goto("/inbox?view=all");
  await expect(page.getByText("Pick a time with Maya").first()).toBeVisible();
  await page.keyboard.press("a");
  await page.waitForTimeout(400);
  expect(acts(calls)).toEqual([]);
});

test("Done and Dismiss in an open Inbox card can be undone (Codex QA 2026-12-02)", async ({ page }) => {
  const calls = await stubApi(page, [{ ...CARDS[3]! }], { agent: true });
  await page.goto("/inbox?view=all&card=r1");
  await page.getByRole("button", { name: /^Done/ }).last().click();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => acts(calls)).toEqual([["inbox_act", "r1", "done"], ["inbox_act", "r1", "reopen"]]);
});

test("the last one done shows the end and when the agent looks again; the list is one tap away and remembered", async ({ page }) => {
  await stubApi(page, [{ ...CARDS[2]! }], { agent: true });
  await page.route("**/api/w/ws1/agent/status", (r) => r.fulfill({ json: { profile: { type: "talon" }, health: null, heartbeat: null, nextWake: { at: null, reason: "off" }, running: [], lastRun: null, lastError: null, logRead: false } }));
  await page.goto("/");
  const tw = page.locator("section.tw");
  await tw.getByRole("button", { name: "Review the draft" }).click();
  await page.getByRole("dialog", { name: "Review the draft" }).getByRole("button", { name: "Send", exact: true }).click();
  await expect(tw.getByRole("heading", { name: "All done" })).toBeVisible();
  await expect(tw.getByText("Nothing else needs you")).toBeVisible();
  await expect(tw.getByText("Your agent checks in when you ask.")).toBeVisible();
  await tw.getByRole("button", { name: "See all as a list" }).click();
  await expect(page.getByRole("heading", { name: "Needs you" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Needs you" })).toBeVisible();
  await expect(page.locator("section.tw")).toHaveCount(0);
});

test("the Inbox shows a pick-one field as its options, and approving sends the pick (Fable QA: it was a text box)", async ({ page }) => {
  const calls = await stubApi(page, [{ ...CARDS[0]! }], { agent: true });
  await page.goto("/inbox?view=needs_me&card=c1");
  const group = page.getByRole("group", { name: "Time" });
  await expect(group.getByRole("radio")).toHaveCount(3);
  await group.getByRole("radio", { name: /Wed 2:30 PM/ }).check();
  await page.getByRole("button", { name: /Send invite/ }).first().click();
  await expect.poll(() => acts(calls)).toEqual([["inbox_edit_draft", "c1", { time: "wed" }], ["inbox_act", "c1", "approve"]]);
});

test("a card that says what is missing waits for it, and hands the gap to the agent unsent (unslop review)", async ({ page }) => {
  const draft = { ...CARDS[2]!, body: { ...CARDS[2]!.body!, missing: ["Priya's email address"] } };
  const calls = await stubApi(page, [draft], { agent: true });
  await page.goto("/");
  await page.locator("section.tw").getByRole("button", { name: "Review the draft" }).click();
  const sheet = page.getByRole("dialog", { name: "Review the draft" });
  await expect(sheet.getByRole("button", { name: "Waiting for Priya's email address" })).toBeDisabled();
  await sheet.getByRole("button", { name: "Tell your agent" }).click();
  await expect(page.locator("#assistant-drawer").getByLabel("Message your agent")).toHaveValue(/Priya's email address: /);
  expect(acts(calls)).toEqual([]);
});

test("on a phone the sheet's links are 44 px to tap, and Close takes a tap just outside its drawing (unslop follow-up)", async ({ page, isMobile }) => {
  test.skip(!isMobile, "touch screens only");
  await stubApi(page, [{ ...CARDS[2]! }], { agent: true });
  await page.goto("/");
  await page.locator("section.tw").getByRole("button", { name: "Review the draft" }).click();
  const sheet = page.getByRole("dialog", { name: "Review the draft" });
  for (const name of ["Not now", "Dismiss", "Open in Inbox"]) {
    const box = (await sheet.getByRole(name === "Open in Inbox" ? "link" : "button", { name, exact: true }).boundingBox())!;
    expect(box.height, name).toBeGreaterThanOrEqual(44);
  }
  // Measured once the sheet has landed: 4 px left of the drawn button is still the button.
  const close = sheet.getByRole("button", { name: "Close" });
  const probe = async (dx: number) => { const x = (await close.boundingBox())!; return page.evaluate(([cx, cy]) => { const e = document.elementFromPoint(cx!, cy!); return `${e?.closest("button")?.getAttribute("aria-label")}|${e?.tagName}.${e?.className}`; }, [x.x + dx, x.y + x.height / 2]); };
  await expect.poll(() => probe(16)).toMatch(/^Close\|/);
  await expect.poll(() => probe(-4)).toMatch(/^Close\|/);
});

test("in the Inbox too, a card waiting for something can't be approved by button or the A key (Fable QA)", async ({ page }) => {
  const draft = { ...CARDS[2]!, body: { ...CARDS[2]!.body!, missing: ["Priya's email address"] } };
  const calls = await stubApi(page, [draft], { agent: true });
  await page.goto("/inbox?view=needs_me&card=c3");
  await expect(page.getByRole("button", { name: "Waiting for Priya's email address" })).toBeDisabled();
  await page.locator("#inbox-panel").focus();
  await page.keyboard.press("a");
  await page.waitForTimeout(300);
  expect(acts(calls)).toEqual([]);
});

// Codex QA 2026-12-02: the sheet showed the first choice only, and approving sent the others unseen.
test("a day plan shows a choice for each task, and approving sends every pick", async ({ page }) => {
  const opts = (a: string, b: string) => [{ value: a, label: a }, { value: b, label: b }];
  const calls = await stubApi(page, [card({ id: "c1", kind: "approval", title: "Plan your afternoon", actions: [{ id: "a", label: "Plan it", kind: "approve" }],
    body: { format: "markdown", content: "", editable: { fields: [
      { name: "t1", label: "Write the proposal", type: "choice", value: "1:00 PM", options: opts("1:00 PM", "2:00 PM") },
      { name: "t2", label: "Call the printer", type: "choice", value: "3:00 PM", options: opts("3:00 PM", "4:00 PM") }] } },
    onApprove: { session: "new", instruction: "Plan the tasks at the picked times.", payload_fields: ["t1", "t2"] } })], { agent: true });
  await page.goto("/");
  await page.locator("section.tw").getByRole("button", { name: "Plan your afternoon" }).click();
  const sheet = page.getByRole("dialog", { name: "Plan your afternoon" });
  await expect(sheet.getByRole("radiogroup")).toHaveCount(2);
  await sheet.getByRole("radiogroup", { name: "Call the printer" }).getByRole("radio", { name: "4:00 PM" }).click();
  await sheet.getByRole("button", { name: "Plan it" }).click();
  await expect.poll(() => acts(calls)).toEqual([["inbox_edit_draft", "c1", { t1: "1:00 PM", t2: "4:00 PM" }], ["inbox_act", "c1", "approve"]]);
});

test("in the Inbox a clash with new times is approved, not just marked done (Codex QA 2026-12-02)", async ({ page }) => {
  const calls = await stubApi(page, [card({ id: "c1", kind: "alert", title: "Thursday has a clash", actions: [{ id: "a", label: "Move it", kind: "approve" }],
    body: { format: "markdown", content: "", editable: { fields: [{ name: "time", label: "New time", type: "choice", value: "tue", options: slots }] } },
    onApprove: { session: "new", instruction: "Move the review to the picked time.", payload_fields: ["time"] } })], { agent: true });
  await page.goto("/inbox?view=all&card=c1");
  await page.getByRole("button", { name: /^Move it/ }).click();
  await expect.poll(() => acts(calls)).toEqual([["inbox_act", "c1", "approve"]]);
});

test("a clash with new times names its meetings in the sheet, and a move to another day leaves the grid and is named under it", async ({ page }) => {
  const times = [{ value: "keep", label: "Keep it", at: day(3, 15) }, { value: "same", label: "Same day, 5 PM", at: day(3, 17) }, { value: "next", label: "Fri 10:00", at: day(4, 10) }];
  await stubApi(page, [card({ id: "c1", kind: "alert", title: "Thursday has a clash", actions: [{ id: "a", label: "Move it", kind: "approve" }], dueAt: day(3, 15),
    links: [{ ref: "calendar:event:g:review", kind: "clash", meta: { title: "Design review" } }, { ref: "calendar:event:g:dentist", kind: "clash", meta: { title: "Dentist" } }],
    body: { format: "markdown", content: "", editable: { fields: [{ name: "time", label: "New time", type: "choice", value: "keep", options: times }] } },
    onApprove: { session: "new", instruction: "Move the dentist to the picked time.", payload_fields: ["time"] } })],
  { agent: true, calendar: { events: EVENTS as never, accounts: [{ id: "acc1", provider: "google", email: "me@x", status: "ok", lastError: null, calendars: ["c"] }] } });
  await page.goto("/");
  const tw = page.locator("section.tw");
  // The drawing is described inside the step's panel.
  await expect(tw.getByRole("tabpanel").getByRole("img", { name: /Design review at .* overlaps Dentist at/ })).toBeVisible();
  await tw.getByRole("button", { name: "Fix the clash" }).click();
  const sheet = page.getByRole("dialog", { name: "Fix the clash" });
  await expect(sheet.getByRole("link", { name: "Design review" })).toBeVisible();
  await expect(sheet.getByRole("link", { name: "Dentist" })).toBeVisible();
  // A move the same day slides the block on the grid and keeps its new time.
  await sheet.getByRole("radio", { name: /Same day/ }).click();
  await expect(tw.locator(".tw-slot-wrap.is-current .tw-ev.is-moved small")).toBeVisible();
  await expect(tw.locator(".tw-slot-wrap.is-current [role=img]")).toHaveAttribute("aria-label", /overlaps Dentist at .*\. Dentist moves to \d/);
  await sheet.getByRole("radio", { name: /Fri 10:00/ }).click();
  await expect(tw.locator(".tw-slot-wrap.is-current .tw-day-away")).toContainText("Dentist");
  await expect(tw.locator(".tw-slot-wrap.is-current .tw-ev.is-gone")).toHaveCount(1);
  await expect(tw.locator(".tw-slot-wrap.is-current [role=img]")).toHaveAttribute("aria-label", /Dentist moves to \w+, \w+ \d+ at \d/); // the page behind the sheet is inert
});
