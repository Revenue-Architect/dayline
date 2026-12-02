// Quick add (plan 2026-11-29 D9) and all-day tasks (D2).
import { expect, test } from "@playwright/test";
import { Temporal } from "temporal-polyfill";
import type { Task } from "@dayline/contracts";
import { stubApi } from "./stub-api";
import { parseQuickAdd } from "../src/lib/quick-add";
import { dueText } from "../src/lib/time";

// The stub records a create once per handler it passes through; one idempotency key is one create.
const creates = (calls: { path: string; body: unknown }[], op = "tasks_create") => {
  const seen = new Map<string, Record<string, unknown>>();
  for (const c of calls) if (c.path.endsWith(`/ops/${op}`)) seen.set(String((c.body as { idempotency_key?: string }).idempotency_key), c.body as Record<string, unknown>);
  return [...seen.values()];
};

// The browser's zone is not the workspace's: dates must come out in the workspace's zone regardless. Set for this
// file only: left set, it leaked into later files in the same worker and moved their "today" into Tokyo's
// tomorrow (calendar.spec failed in full runs after 10:00 UTC).
// (Deleting TZ doesn't make Node re-read the system zone, so the zone in effect is restored by name.)
const zoneBefore = Intl.DateTimeFormat().resolvedOptions().timeZone;
test.beforeAll(() => { process.env.TZ = "Asia/Tokyo"; });
test.afterAll(() => { process.env.TZ = zoneBefore; });
const tz = "America/Toronto";
const at = (wall: string) => new Date(Temporal.ZonedDateTime.from(`${wall}[${tz}]`).epochMilliseconds).toISOString();

test("quick add reads dates in the workspace's zone, keeps repeats and plain numbers as text, and handles DST", () => {
  const now = Date.parse("2026-11-29T15:00:00Z"); // Sun 29 Nov, 10:00 in Toronto
  const cases: [string, string | null, string | null, boolean | null][] = [
    ["Call Sam tomorrow 3pm", "Call Sam", "2026-11-30T15:00", false],
    ["Send Dana the SOW by Thursday", "Send Dana the SOW", "2026-12-03T00:00", true],
    ["Renew cert next friday", "Renew cert", "2026-12-04T00:00", true],
    ["Book flights for March 3", "Book flights", "2027-03-03T00:00", true],
    ["Email Mo at 9", "Email Mo", "2026-11-30T09:00", false],
    ["Call back tonight", "Call back", "2026-11-29T22:00", false],
    ["Meet at Mon 30 Nov 2pm", "Meet", "2026-11-30T14:00", false],
    ["Plan Q1 offsite", null, null, null],
    ["Read chapter 5", null, null, null],
    ["Fix the 2 broken links", null, null, null],
    ["Order 3 chairs", null, null, null],
    ["Due diligence tomorrow", "Due diligence", "2026-11-30T00:00", true],
    ["Vacation from Monday to Friday", null, null, null],
    ["tomorrow", null, null, null],
  ];
  for (const [text, title, wall, allDay] of cases) {
    const q = parseQuickAdd(text, tz, now);
    expect(q && [q.title, q.dueAt, q.allDay], text).toEqual(title === null ? null : [title, at(wall!), allDay]);
  }
  // A repeat sets its rule, with the first occurrence as the due date (spec 2026-12-01 §3.3).
  expect(parseQuickAdd("Water plants every monday", tz, now)).toMatchObject({ title: "Water plants", dueAt: at("2026-11-30T00:00"), allDay: true, recurrence: "FREQ=WEEKLY;BYDAY=MO" });
  expect(parseQuickAdd("Water plants every other Monday", tz, now)?.recurrence).toBe("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO");
  expect(parseQuickAdd("Each week on Friday water plants", tz, now)).toMatchObject({ title: "water plants", dueAt: at("2026-12-04T00:00"), recurrence: "FREQ=WEEKLY" });
  // "in 2 hours" is elapsed time, even across the fall-back hour.
  expect(parseQuickAdd("Check the build in 2 hours", tz, Date.parse("2026-11-01T05:30:00Z"))?.dueAt).toBe("2026-11-01T07:30:00.000Z");
  // With the browser in Toronto too, "in 1 hour" from 01:30 EST on the spring-forward night is 03:30 EDT, one
  // elapsed hour (chrono's own arithmetic used the browser clock and slipped an hour; Codex review).
  process.env.TZ = "America/Toronto";
  expect(parseQuickAdd("Check it in 1 hour", tz, Date.parse("2026-03-08T06:30:00Z"))?.dueAt).toBe("2026-03-08T07:30:00.000Z");
  process.env.TZ = "Asia/Tokyo";
  // 02:30 on the spring-forward night doesn't exist: it moves to 03:30 EDT.
  expect(parseQuickAdd("Standup March 8 at 2:30am", tz, Date.parse("2026-03-01T15:00:00Z"))?.dueAt).toBe("2026-03-08T07:30:00.000Z");
});

test("the Tasks inline add shows the date it read, sends it, and can keep the words as text", async ({ page }) => {
  const calls = await stubApi(page, []);
  await page.goto("/tasks");
  const field = page.locator("#new-task");
  await field.fill("Call Sam tomorrow 3pm");
  await expect(page.locator("#new-task-due")).toContainText("Due");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect.poll(() => creates(calls).length).toBe(1);
  const sent = creates(calls)[0]!;
  const tomorrow = Temporal.Now.plainDateISO(tz).add({ days: 1 }).toString();
  expect([sent.title, sent.due_at, sent.due_all_day, sent.assignee]).toEqual(["Call Sam", at(`${tomorrow}T15:00`), false, "person"]);

  await field.fill("Renew cert next friday");
  await page.getByRole("button", { name: 'Keep "next friday" in the title' }).click();
  await expect(page.locator("#new-task-due")).toHaveCount(0);
  // Keeping one phrase as text doesn't hide a different date typed next (QA Theo, 2026-11-29).
  await field.fill("Renew cert friday");
  await expect(page.locator("#new-task-due")).toBeVisible();
  await field.fill("Renew cert next friday");
  await expect(page.locator("#new-task-due")).toHaveCount(0);
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect.poll(() => creates(calls).length).toBe(2);
  const literal = creates(calls)[1]!;
  expect([literal.title, literal.due_at]).toEqual(["Renew cert next friday", undefined]);
});

test("the palette offers a task with the date it read, and one without a date", async ({ page }) => {
  const calls = await stubApi(page, []);
  await page.goto("/");
  await page.getByRole("button", { name: /Search, or create anything/ }).click();
  await page.getByPlaceholder("Search, or create anything…").fill("Send Dana the SOW by Thursday");
  await expect(page.getByRole("option", { name: /New task: Send Dana the SOW/ })).toContainText(/Thu/);
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("option", { name: /New task without a date/ })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect.poll(() => creates(calls).length).toBe(1);
  const sent = creates(calls)[0]!;
  expect([sent.title, sent.due_at]).toEqual(["Send Dana the SOW by Thursday", undefined]);
  await expect(page).toHaveURL(/\/tasks\?task=t_new/);
  // It lands on the new task, opened (a link to a task opens its card).
  await expect(page.getByRole("dialog", { name: "Task: Send Dana the SOW by Thursday" })).toBeVisible();
});

test("an all-day task shows its day without a time, isn't overdue on its day, and drags day to day", async ({ page }, info) => {
  test.skip(info.project.name === "phone", "drag is checked on the desktop grid");
  const now = new Date().toISOString();
  const today = Temporal.Now.plainDateISO(tz).toString();
  const task = (id: string, title: string, date: string) => ({ id, ref: `tasks:task:${id}`, title, notes: null, dueAt: at(`${date}T00:00`), dueAllDay: true, status: "open", assignee: "person", version: 1, createdBy: "human:u1", createdAt: now, updatedAt: now, completedAt: null, priority: null, tags: [], parentId: null, owner: null, externalRef: null, reminderAt: null, deletedAt: null, plannedAt: null, estimateMinutes: null, actualMinutes: null, recurrence: null, waitingOn: null, blockedBy: [], blocked: false }) as Task;
  const calls = await stubApi(page, [], { tasks: [task("t1", "Send the SOW", today), task("t2", "Book the venue", "2027-03-13")] });
  await page.goto("/tasks");
  await expect(page.getByText(/^Due today$/)).toBeVisible();
  await expect(page.locator(".text-danger-ink", { hasText: "Due" })).toHaveCount(0);
  // Calendar, the week of Toronto's 2027 spring-forward: Sat 13 → Sun 14 March, a day the clocks change.
  await page.goto("/calendar?view=week&date=2027-03-13");
  const ev = page.locator(".dl-cal-task", { hasText: "Book the venue" });
  await expect(ev).toBeVisible();
  // The week view has three rows of day cells: the header, the all-day row, then the time grid.
  const target = page.locator('[data-date="2027-03-14"]').nth(1);
  const from = (await ev.boundingBox())!, to = (await target.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2, { steps: 4 });
  await page.mouse.move(to.x + to.width / 2, to.y + Math.min(to.height / 2, 12), { steps: 12 });
  await page.mouse.up();
  await expect.poll(() => creates(calls, "tasks_update").length).toBe(1);
  const sent = creates(calls, "tasks_update")[0]!;
  expect([sent.due_at, sent.due_all_day]).toEqual(["2027-03-14T05:00:00.000Z", true]);
});

// QA Theo 2026-11-29: Today counted 7 overdue tasks but listed 6.
test("Today lists every overdue task, however many", async ({ page }) => {
  const now = new Date().toISOString();
  const yesterday = new Date(Date.now() - 86_400_000).toISOString();
  const tasks = Array.from({ length: 8 }, (_, i) => ({ id: `o${i}`, ref: `tasks:task:o${i}`, title: `Overdue ${i + 1}`, notes: null, dueAt: yesterday, dueAllDay: false, status: "open", assignee: "person", version: 1, createdBy: "human:u1", createdAt: now, updatedAt: now, completedAt: null, priority: null, tags: [], parentId: null, owner: null, externalRef: null, reminderAt: null, deletedAt: null, plannedAt: null, estimateMinutes: null, actualMinutes: null, recurrence: null, waitingOn: null, blockedBy: [], blocked: false }) as Task);
  await stubApi(page, [], { tasks });
  await page.goto("/");
  await expect(page.getByText("8 overdue tasks")).toBeVisible();
  for (let i = 1; i <= 8; i++) await expect(page.getByRole("button", { name: `Overdue ${i}`, exact: true })).toBeVisible();
});

// Three testers (2026-11-29): a link to a task landed on its row but didn't open it.
test("a link to a task opens its card once", async ({ page }) => {
  const now = new Date().toISOString();
  const t = { id: "t1", ref: "tasks:task:t1", title: "Send the SOW", notes: null, dueAt: null, dueAllDay: false, status: "open", assignee: "person", version: 1, createdBy: "human:u1", createdAt: now, updatedAt: now, completedAt: null, priority: null, tags: [], parentId: null, owner: null, externalRef: null, reminderAt: null, deletedAt: null, plannedAt: null, estimateMinutes: null, actualMinutes: null, recurrence: null, waitingOn: null, blockedBy: [], blocked: false } as Task;
  await stubApi(page, [], { tasks: [t] });
  await page.goto("/tasks?task=t1");
  const card = page.getByRole("dialog", { name: "Task: Send the SOW" });
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(card).toBeHidden();
  await page.waitForTimeout(600);
  await expect(card).toBeHidden();
});

// QA Vera 2026-11-29: a timed task due tomorrow said only "Due tomorrow".
test("tomorrow 2-3pm plans a one-hour block, and tomorrow alone still sets a due date (spec 2026-12-01 §3.3)", () => {
  const now = Date.parse("2026-11-29T15:00:00Z"); // Sun 29 Nov, 10:00 in Toronto
  expect(parseQuickAdd("Write proposal tomorrow 2-3pm", tz, now)).toMatchObject({ title: "Write proposal", dueAt: null, plannedAt: at("2026-11-30T14:00"), estimateMinutes: 60 });
  expect(parseQuickAdd("Write proposal tomorrow 2pm 45m", tz, now)).toMatchObject({ title: "Write proposal", dueAt: null, plannedAt: at("2026-11-30T14:00"), estimateMinutes: 45 });
  const due = parseQuickAdd("Write proposal tomorrow", tz, now);
  expect(due).toMatchObject({ title: "Write proposal", dueAt: at("2026-11-30T00:00"), allDay: true });
  expect(due?.plannedAt).toBeUndefined();
});

test("a timed due in the coming week names its day and time", () => {
  const now = Date.parse("2026-11-29T15:00:00Z");
  const time = new Intl.DateTimeFormat(undefined, { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(new Date("2026-11-30T20:00:00.000Z"));
  const tomorrow = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(1, "day");
  expect(dueText("2026-11-30T20:00:00.000Z", false, tz, now)).toBe(`${tomorrow}, ${time}`);
  expect(dueText("2026-11-30T05:00:00.000Z", true, tz, now)).toBe(tomorrow);
});

// Codex review 2026-11-29: from the Tasks page, picking a task in search selected it but didn't open it.
test("picking a task in search while on Tasks opens its card", async ({ page }) => {
  const now = new Date().toISOString();
  const t = (id: string, title: string) => ({ id, ref: `tasks:task:${id}`, title, notes: null, dueAt: null, dueAllDay: false, status: "open", assignee: "person", version: 1, createdBy: "human:u1", createdAt: now, updatedAt: now, completedAt: null, priority: null, tags: [], parentId: null, owner: null, externalRef: null, reminderAt: null, deletedAt: null, plannedAt: null, estimateMinutes: null, actualMinutes: null, recurrence: null, waitingOn: null, blockedBy: [], blocked: false }) as Task;
  await stubApi(page, [], { tasks: [t("t1", "Send the SOW"), t("t2", "Book the room")], search: [{ ref: "tasks:task:t2", title: "Book the room", snippet: null, updatedAt: now, module: "tasks" }] });
  await page.goto("/tasks");
  await expect(page.getByRole("button", { name: "Book the room", exact: true })).toBeVisible();
  await page.keyboard.press("Control+k");
  await page.getByPlaceholder("Search, or create anything…").fill("Book");
  await page.getByRole("option", { name: /Book the room/ }).first().click();
  const card = page.getByRole("dialog", { name: "Task: Book the room" });
  await expect(card).toBeVisible();
  // Closed, then picked again in search: the same task opens again (Codex review: the URL hadn't changed).
  await card.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(card).toBeHidden();
  await page.keyboard.press("Control+k");
  await page.getByPlaceholder("Search, or create anything…").fill("Book");
  await page.getByRole("option", { name: /Book the room/ }).first().click();
  await expect(card).toBeVisible();
});

// Codex review 2026-11-29: editing a task, then picking the same task in search (Ctrl K) lost the edit.
test("picking the open task in search keeps its unsaved edits", async ({ page }) => {
  const now = new Date().toISOString();
  const t = { id: "t1", ref: "tasks:task:t1", title: "Book the room", notes: null, dueAt: null, dueAllDay: false, status: "open", assignee: "person", version: 1, createdBy: "human:u1", createdAt: now, updatedAt: now, completedAt: null, priority: null, tags: [], parentId: null, owner: null, externalRef: null, reminderAt: null, deletedAt: null, plannedAt: null, estimateMinutes: null, actualMinutes: null, recurrence: null, waitingOn: null, blockedBy: [], blocked: false } as Task;
  await stubApi(page, [], { tasks: [t], search: [{ ref: "tasks:task:t1", title: "Book the room", snippet: null, updatedAt: now, module: "tasks" }] });
  await page.goto("/tasks");
  await page.getByRole("button", { name: "Book the room", exact: true }).click();
  const card = page.getByRole("dialog", { name: "Task: Book the room" });
  await card.getByLabel("Task", { exact: true }).fill("Book the big room");
  await page.keyboard.press("Control+k");
  await page.getByPlaceholder("Search, or create anything…").fill("Book");
  const entry = () => page.evaluate(() => (history.state as { __TSR_key?: string } | null)?.__TSR_key ?? "");
  const before = await entry();
  await page.getByRole("option", { name: /Book the room/ }).first().click();
  // Search's navigation (a new history entry) has landed before checking (Codex review).
  await expect.poll(entry).not.toBe(before);
  await expect(page.getByPlaceholder("Search, or create anything…")).toBeHidden();
  await expect(card).toBeVisible();
  await expect(card.getByLabel("Task", { exact: true })).toHaveValue("Book the big room");
});

test("picking a different task in search asks before it drops the open card's unsaved edits (Haiku QA Theo)", async ({ page }) => {
  const now = new Date().toISOString();
  const mk = (id: string, title: string) => ({ id, ref: `tasks:task:${id}`, title, notes: null, dueAt: null, dueAllDay: false, status: "open", assignee: "person", version: 1, createdBy: "human:u1", createdAt: now, updatedAt: now, completedAt: null, priority: null, tags: [], parentId: null, owner: null, externalRef: null, reminderAt: null, deletedAt: null, plannedAt: null, estimateMinutes: null, actualMinutes: null, recurrence: null, waitingOn: null, blockedBy: [], blocked: false }) as Task;
  await stubApi(page, [], { tasks: [mk("t1", "Book the room"), mk("t2", "Order lunch")], search: [{ ref: "tasks:task:t2", title: "Order lunch", snippet: null, updatedAt: now, module: "tasks" }] });
  await page.goto("/tasks");
  await page.getByRole("button", { name: "Book the room", exact: true }).click();
  const card = page.getByRole("dialog", { name: "Task: Book the room" });
  await card.getByLabel("Task", { exact: true }).fill("Book the big room");
  const asked: string[] = [];
  page.once("dialog", (d) => { asked.push(d.message()); void d.dismiss(); });
  await page.keyboard.press("Control+k");
  await page.getByPlaceholder("Search, or create anything…").fill("Order");
  await page.getByRole("option", { name: /Order lunch/ }).first().click();
  await expect.poll(() => asked.length).toBe(1);
  await expect(page).toHaveURL(/task=t1/);
  await expect(card).toBeVisible();
  await expect(card.getByLabel("Task", { exact: true })).toHaveValue("Book the big room");
  // A press outside or Escape doesn't fold a card with unsaved edits either; Cancel is the way to discard.
  await page.keyboard.press("Escape");
  await page.locator("main.workspace h1").first().click({ force: true });
  await expect(card).toBeVisible();
  await expect(card.getByLabel("Task", { exact: true })).toHaveValue("Book the big room");
  // Trash hides the list without navigating: it asks too (Codex review).
  page.once("dialog", (d) => { asked.push(d.message()); void d.dismiss(); });
  // (In this short list the open card covers the button, so the press goes to the button itself.)
  await page.getByRole("button", { name: "Trash", exact: true }).evaluate((b: HTMLElement) => b.click());
  await expect.poll(() => asked.length).toBe(2);
  await expect(card.getByLabel("Task", { exact: true })).toHaveValue("Book the big room");
});

test("a yes covers one exit, never an editor that stays open with its edits (independent review)", async () => {
  const asked: string[] = [];
  let answer = true;
  (globalThis as unknown as { window: { confirm: (m: string) => boolean } }).window = { confirm: (m) => { asked.push(m); return answer; } };
  const { setDraft, confirmDiscard } = await import("../src/lib/drafts");
  expect(confirmDiscard()).toBe(true);
  expect(asked).toHaveLength(0);
  setDraft("task:a", true);
  answer = false;
  expect(confirmDiscard()).toBe(false);
  answer = true;
  expect(confirmDiscard()).toBe(true);
  // The same exit passing a second guard right away isn't asked again.
  expect(confirmDiscard()).toBe(true);
  expect(asked).toHaveLength(2);
  // The editor stayed open and dirty: a later exit asks again.
  await new Promise((r) => setTimeout(r, 1100));
  answer = false;
  expect(confirmDiscard()).toBe(false);
  expect(asked).toHaveLength(3);
  setDraft("task:a", false);
  expect(confirmDiscard()).toBe(true);
});

test("a range in a named zone is that instant, and every weekday said on a Saturday starts on Monday (Codex QA 2026-12-02)", () => {
  const sat = Date.parse("2026-10-31T15:00:00Z"); // Sat 31 Oct, 11:00 in Toronto; the clocks go back that night
  expect(parseQuickAdd("Call Lee tomorrow 2-3pm PST", tz, sat)).toMatchObject({ title: "Call Lee", plannedAt: "2026-11-01T22:00:00.000Z", estimateMinutes: 60 });
  expect(parseQuickAdd("Publish digest every weekday", tz, sat)).toMatchObject({ dueAt: at("2026-11-02T00:00"), allDay: true });
  expect(parseQuickAdd("Review tomorrow 2pm 45m every Thursday", tz, sat)).toBeNull();
});

test("a link to a task that's gone says so (Haiku QA Lena)", async ({ page }) => {
  await stubApi(page, [], { tasks: [] });
  await page.goto("/tasks?task=tsk_gone");
  await expect(page.getByText("This task isn't here any more. It may be in trash.")).toBeVisible();
});
