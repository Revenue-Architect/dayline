// Calendar (ADR-045): meetings and dated tasks on one grid; a meeting opens beside it with how to join and what it is linked to.
import { test, expect } from "@playwright/test";
import { Temporal } from "temporal-polyfill";
import { opReply, stubApi, task } from "./stub-api";

test("a meeting opens beside the calendar with Join, its links and the agent's prep", async ({ page }, info) => {
  const at = (h: number) => { const d = new Date(); d.setMinutes(0, 0, 0); d.setHours(h); return d.toISOString(); };
  const ev = (id: string, title: string, h: number, len: number) => ({
    id: `google:acc1:primary:${id}`, ref: `calendar:event:google:acc1:primary:${id}`, provider: "google" as const, calendarId: "primary", title,
    start: at(h), end: at(h + len), allDay: false, attendees: [{ email: "dana@acme.test", name: "Dana Lee" }, { email: "me@test.local", self: true }],
    organizer: null, location: "Room 4", url: "https://calendar.google.com/x", meetUrl: "https://meet.google.com/abc",
  });
  const events = [ev("e1", "Acme kickoff", 10, 1), ev("e2", "Design review", 13, 1.5), ev("e3", "1:1 with Sam", 15, 0.5)];
  const now = new Date().toISOString();
  const calls = await stubApi(page, [], {
    calendar: { client: { configured: true }, accounts: [{ id: "acc1", provider: "google", email: "owner@test.local", status: "ok", lastError: null, calendars: ["primary"] }], events },
    tasks: [task({ id: "t1", ref: "tasks:task:t1", title: "Send the Acme quote", notes: null, dueAt: at(16), status: "open", version: 1, assignee: "person", createdBy: "human:u1", createdAt: now, updatedAt: now, completedAt: null, priority: null, tags: [], parentId: null, externalRef: null, reminderAt: null, deletedAt: null })],
  });
  await page.route("**/ops/workspace_get_context", (route) => {
    const ref = (route.request().postDataJSON() as { ref: string }).ref;
    const e = events.find((x) => x.ref === ref);
    return opReply(route, "workspace_get_context", e
      ? { ref, found: true, title: e.title, summary: null, record: { ...e, description: { untrusted: true, text: "Agenda: scope and timeline" } }, linked: [{ ref: "notes:note:n1", kind: "related", direction: "in", title: "Kickoff notes" }] }
      : { ref, found: false, note: `${ref} does not exist, or its module is turned off` });
  });
  await page.goto(info.project.name === "phone" ? "/calendar" : "/calendar?view=week");
  await page.waitForTimeout(1500);
  // Ticking a task on the grid completes it and stays on the calendar.
  await page.getByRole("checkbox", { name: /Complete "Send the Acme quote"/ }).click();
  await expect.poll(() => page.url()).toContain("/calendar");
  await expect.poll(() => calls.some((c) => c.path.endsWith("/ops/tasks_update") && (c.body as { status?: string }).status === "done")).toBe(true);
  await page.locator(".dl-cal-meeting").first().click();
  await page.waitForTimeout(1200);
  await expect(page.getByRole("link", { name: /Join/ })).toHaveAttribute("href", "https://meet.google.com/abc");
  await expect(page.getByRole("complementary", { name: "Meeting" }).getByText("Kickoff notes")).toBeVisible();
  await expect(page.getByRole("button", { name: /Prep me for this meeting/ })).toBeVisible();
  await expect(page.getByText("Agenda: scope and timeline")).toBeVisible();
  await expect(page.locator(".dl-cal-task")).toHaveCount(1);
});

// Staging sweep 2026-11-30: a phone asked for the week squeezed seven days into about 40 px each. A phone shows three.
test("a phone opens a week link as three days and does not offer Week", async ({ page }, info) => {
  test.skip(info.project.name !== "phone", "phone width only");
  await stubApi(page, [], { calendar: { client: { configured: true }, accounts: [], events: [] } });
  await page.goto("/calendar?view=week&date=2027-03-10");
  await expect(page.getByRole("tab", { name: "3 days" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "Week" })).toHaveCount(0);
  // Three days from the date asked for: the 10th to the 12th, not the rest of that week.
  await expect(page.locator('[data-date="2027-03-12"]').first()).toBeVisible();
  await expect(page.locator('[data-date="2027-03-13"]')).toHaveCount(0);
});

// The planner (spec 2026-12-01 §3.3): drawing on empty time makes a planned task; resizing a block changes its length.
test("drawing on the grid creates a planned task, and resizing a block changes its estimate", async ({ page }, info) => {
  test.skip(info.project.name === "phone", "drawing and resizing need a pointer; the phone plans from the shelf");
  const tz = "America/Toronto";
  const today = Temporal.Now.plainDateISO(tz);
  const at = (h: number) => new Date(today.toPlainDateTime({ hour: h }).toZonedDateTime(tz).epochMilliseconds).toISOString();
  const wall = (iso: string) => new Date(iso).toLocaleTimeString("en-CA", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false });
  const calls = await stubApi(page, [], { tasks: [task({ id: "t1", title: "Write the proposal", plannedAt: at(9), estimateMinutes: 60 })] });
  await page.goto(`/calendar?view=day&date=${today.toString()}`);
  const block = page.locator(".dl-cal-task.is-planned");
  await expect(block).toBeVisible();

  // Draw from 11:00 to 12:00 on the empty column.
  const lane = (t: string) => page.locator(`[data-time="${t}"]`).last();
  const a = (await lane("11:00:00").boundingBox())!, b = (await lane("11:30:00").boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + 3);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 6 });
  await page.mouse.move(b.x + b.width / 2, b.y + b.height - 3, { steps: 4 });
  await page.mouse.up();
  const card = page.getByRole("dialog", { name: "New block" });
  await expect(card).toBeVisible();
  await card.getByRole("textbox").fill("Prepare the demo");
  await card.getByRole("textbox").press("Enter");
  await expect.poll(() => calls.find((c) => c.path.endsWith("/ops/tasks_create"))?.body).toMatchObject({ title: "Prepare the demo", estimate_minutes: 60 });
  const made = calls.find((c) => c.path.endsWith("/ops/tasks_create"))!.body as { planned_at: string; due_at?: string };
  expect(wall(made.planned_at)).toBe("11:00");
  expect(made.due_at).toBeUndefined();

  // Pull the 9:00 block's bottom edge down half an hour: 90 minutes, still at 9:00, and its deadline untouched.
  const box = (await block.boundingBox())!;
  const slot = (await lane("09:30:00").boundingBox())!.height;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height - 3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height - 3 + slot / 2, { steps: 4 });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height - 3 + slot, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/ops/tasks_update"))?.body).toMatchObject({ task_id: "t1", estimate_minutes: 90, planned_at: at(9) });
  expect((calls.find((c) => c.path.endsWith("/ops/tasks_update"))!.body as { due_at?: string }).due_at).toBeUndefined();
});

// Spec 2026-12-02 §5: no timed block narrower than about 96 px; what doesn't fit goes behind "+N more".
test("two overlapping meetings in a narrow week column show one block and +1; a wide one shows both", async ({ page }, info) => {
  test.skip(info.project.name === "phone", "a phone already shows one block and +N more");
  const at = (h: number) => { const d = new Date(); d.setMinutes(0, 0, 0); d.setHours(h); return d.toISOString(); };
  const ev = (id: string, title: string) => ({ id: `google:acc1:primary:${id}`, ref: `calendar:event:google:acc1:primary:${id}`, provider: "google" as const, calendarId: "primary", title,
    start: at(10), end: at(11), allDay: false, attendees: [], organizer: null, location: null, url: null, meetUrl: null });
  await stubApi(page, [], { calendar: { client: { configured: true }, accounts: [{ id: "acc1", provider: "google", email: "owner@test.local", status: "ok", lastError: null, calendars: ["primary"] }], events: [ev("e1", "Mortgage renewal call"), ev("e2", "Design review")] } });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/calendar?view=week");
  await expect(page.locator(".dl-cal-meeting")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "+1", exact: true })).toBeVisible();
  expect((await page.locator(".dl-cal-meeting").boundingBox())!.width).toBeGreaterThanOrEqual(80);
  // "+1" opens that day, where both sit side by side with their titles (Fable review).
  await page.getByRole("button", { name: "+1", exact: true }).click();
  await expect(page.locator(".dl-cal-meeting")).toHaveCount(2);
  await expect(page.getByText("Mortgage renewal call")).toBeVisible();
  await expect(page.getByText("Design review")).toBeVisible();
  await page.goto("/calendar?view=week");
  await page.setViewportSize({ width: 1920, height: 1080 });
  await expect(page.locator(".dl-cal-meeting")).toHaveCount(2);
  for (const b of await page.locator(".dl-cal-meeting").all()) expect((await b.boundingBox())!.width).toBeGreaterThanOrEqual(90);
});
