import { test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import type { CalendarEvent, Task } from "@dayline/contracts";
import { card, pushStream, stubApi, task as fixtureTask } from "./stub-api";

/**
 * A person's typical paths through Dayline, captured step by step at desktop and phone size for a UX
 * review (docs/reviews/2026-11-28-ux-journeys.md). Realistic synthetic data; asserts nothing.
 * Off by default. Run: `$env:JOURNEYS=1; pnpm --filter @dayline/web exec playwright test journeys`
 * Screenshots: test-results/journeys/<project>/.
 */
test.skip(!process.env.JOURNEYS, "set JOURNEYS=1 to capture the journeys");

const shot = async (page: Page, name: string) => {
  const dir = `test-results/journeys/${test.info().project.name}`;
  mkdirSync(dir, { recursive: true });
  await page.waitForTimeout(450);
  await page.screenshot({ path: `${dir}/${name}.png` });
};
const isPhone = () => test.info().project.name === "phone";
const at = (h: number, m = 0) => { const d = new Date(); d.setHours(h, m, 0, 0); return d.toISOString(); };
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

const CARDS = [
  card({ id: "c1", kind: "draft", title: "Reply to Maya about the Q4 quote", summary: "She asked whether B2B setup is included.", priority: "high", updatedAt: ago(20),
    body: { format: "markdown", content: "Maya asked whether the quote includes B2B setup.", editable: { fields: [{ name: "body", label: "Email reply", type: "markdown", value: "Hi Maya,\n\nYes, the quote includes B2B setup and two training sessions.\n\nBest,\nthe founder" }] } } as never }),
  card({ id: "c2", kind: "approval", title: "Send the revised SOW to Alex", summary: "Seat count 40, total $18,400 a year.", priority: "urgent", dueAt: at(15), updatedAt: ago(45) }),
  card({ id: "c3", kind: "briefing", title: "Prep: Northwind quarterly review", summary: "Dana and Raj attending; renewal is the main topic.", updatedAt: ago(60),
    links: [{ ref: "calendar:event:google:acc_1:primary:ev1", kind: "about", meta: null }] }),
  card({ id: "c4", kind: "commitment", title: "You promised Alex the updated SOW by Thursday", summary: "From yesterday's call notes.", dueAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), updatedAt: ago(90) }),
  card({ id: "c5", kind: "report", title: "Weekly pipeline", summary: "Three deals moved; Northwind stalled at proposal for 9 days.", updatedAt: ago(180) }),
  card({ id: "c6", kind: "followup", title: "Check in with Sam about the job post", summary: "No reply since Monday.", updatedAt: ago(240) }),
];
const TASKS: Task[] = [
  fixtureTask({ id: "t1", ref: "tasks:task:t1", title: "Send Dana the migration timeline", notes: null, dueAt: at(17), status: "open", assignee: "person", version: 1, createdBy: "human:u1", createdAt: ago(300), updatedAt: ago(300), completedAt: null }),
  fixtureTask({ id: "t2", ref: "tasks:task:t2", title: "Research three shared-calendar tools", notes: null, dueAt: null, status: "open", assignee: "agent", version: 1, createdBy: "human:u1", createdAt: ago(200), updatedAt: ago(200), completedAt: null }),
  fixtureTask({ id: "t3", ref: "tasks:task:t3", title: "Renew the staging certificate", notes: null, dueAt: ago(600), status: "open", assignee: "person", version: 1, createdBy: "agent:talon", createdAt: ago(900), updatedAt: ago(900), completedAt: null }),
];
const EVENTS: CalendarEvent[] = [
  { id: "google:acc_1:primary:ev0", ref: "calendar:event:google:acc_1:primary:ev0", provider: "google", calendarId: "primary", title: "Team stand-up", start: at(9, 30), end: at(9, 45), allDay: false, attendees: [], organizer: null, location: "Google Meet", url: null },
  { id: "google:acc_1:primary:ev1", ref: "calendar:event:google:acc_1:primary:ev1", provider: "google", calendarId: "primary", title: "Northwind quarterly review", start: at(14), end: at(15), allDay: false, attendees: [], organizer: null, location: "Room 4B", url: null },
];
const CAL = { client: { configured: true, clientId: "123.apps.googleusercontent.com" }, accounts: [{ id: "acc_1", provider: "google" as const, email: "owner@example.com", status: "ok" as const, lastError: null, calendars: ["primary"] }], events: EVENTS };
const SESSIONS = [
  { id: "s1", title: "Northwind renewal plan", lastActivityAt: ago(30), preview: "Drafted the renewal email and a pricing note." },
  { id: "s2", title: "Weekly review", lastActivityAt: ago(1440), preview: "Three wins, two slips." },
];
const setup = (page: Page) => stubApi(page, CARDS, { agent: true, parity: true, tasks: TASKS, sessions: SESSIONS, calendar: CAL });

test("J1 morning check: Today, open what needs me, approve or snooze, back", async ({ page }) => {
  await setup(page);
  await page.goto("/");
  await shot(page, "j1-1-today");
  await page.getByRole("link", { name: /Send the revised SOW to Alex/ }).first().click();
  await shot(page, "j1-2-card-open");
  await page.getByRole("button", { name: /Snooze/ }).first().click();
  await shot(page, "j1-3-snooze-open");
  await page.keyboard.press("Escape");
  await page.goto("/");
  await page.mouse.wheel(0, 900);
  await shot(page, "j1-4-today-scrolled");
});

test("J2 inbox triage: views, filter, an approval, Done", async ({ page }) => {
  await setup(page);
  await page.goto("/inbox?view=needs_me");
  await shot(page, "j2-1-needs-you");
  await page.goto("/inbox?view=all&card=c2");
  await shot(page, "j2-2-approval-open");
  await page.goto("/inbox?view=ready");
  await shot(page, "j2-3-ready");
  await page.goto("/inbox?view=archive");
  await shot(page, "j2-4-done-empty");
});

test("J3 edit a draft before approving", async ({ page }) => {
  await setup(page);
  await page.goto("/inbox?view=all&card=c1");
  await shot(page, "j3-1-draft");
});

test("J4 ask the agent about a card", async ({ page }) => {
  await setup(page);
  await page.goto("/inbox?view=all&card=c5");
  await page.getByRole("button", { name: "Assistant" }).first().click();
  await shot(page, "j4-1-assistant-with-card");
  const box = page.getByRole("combobox", { name: "Message your agent" }).last();
  await box.fill("Why did Northwind stall?");
  await shot(page, "j4-2-typed");
});

test("J5 tasks and notes", async ({ page }) => {
  await setup(page);
  if (!isPhone()) {
    await page.goto("/tasks");
    await shot(page, "j5-1-tasks");
    await page.goto("/notes");
    await shot(page, "j5-2-notes-empty");
  } else {
    await page.goto("/tasks");
    await shot(page, "j5-1-tasks");
  }
});

test("J6 chat: list, a reply streaming, commands", async ({ page }) => {
  await setup(page);
  await page.goto("/chat");
  await shot(page, "j6-1-chat");
  await pushStream(page, "turn.started", { sessionId: "s1" });
  await pushStream(page, "turn.delta", { sessionId: "s1", text: "Northwind stalled because procurement asked for a security review. I can draft the answers from last year's questionnaire." });
  await shot(page, "j6-2-streaming");
  await pushStream(page, "turn.ended", { sessionId: "s1", status: "ok" });
  await page.getByRole("combobox", { name: "Message your agent" }).fill("/");
  await shot(page, "j6-3-commands");
});

test("J7 settings", async ({ page }) => {
  await setup(page);
  await page.goto("/settings");
  await shot(page, "j7-1-settings");
});
