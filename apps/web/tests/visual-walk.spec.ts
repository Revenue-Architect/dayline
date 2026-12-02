import { test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import type { CalendarEvent } from "@dayline/contracts";
import { card, pushStream, stubApi } from "./stub-api";

/**
 * Screenshots of the in-between states the tests pass through (menus open, a reply streaming, a queued
 * follow-up, the pairing form), at desktop and phone size, for a visual review. Asserts nothing.
 * Off by default. Run: `$env:VISUAL_WALK=1; pnpm --filter @dayline/web exec playwright test visual-walk`
 * Screenshots: test-results/walk/<project>/.
 */
test.skip(!process.env.VISUAL_WALK, "set VISUAL_WALK=1 to capture the visual walk");

const shot = async (page: Page, name: string) => {
  const dir = `test-results/walk/${test.info().project.name}`;
  mkdirSync(dir, { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${dir}/${name}.png` });
};
const now = () => new Date().toISOString();

test("walk: Inbox kind filter and declared card actions", async ({ page }) => {
  await stubApi(page, [
    card({ id: "c1", kind: "draft", title: "Reply to Maya about the quote", summary: "Maya asked about B2B setup.", actions: [{ id: "a1", label: "Discuss", kind: "open_chat" }, { id: "a2", label: "Open the thread", kind: "open_url" }], links: [{ url: "https://mail.example.com/t/1", kind: "source", title: "Thread" }] }),
    card({ id: "c2", kind: "report", title: "Weekly pipeline", summary: "Three deals moved." }),
    card({ id: "c3", kind: "alert", title: "Calendar token expired", priority: "urgent" }),
  ], { agent: true });
  await page.goto("/inbox?view=all&card=c1");
  await shot(page, "01-inbox-card-actions");
  await page.goto("/inbox?view=all"); // on a phone the header tools give way to an open card
  await page.getByRole("button", { name: "Filter by kind" }).click();
  await shot(page, "02-inbox-kind-filter-open");
});

test("walk: Chat menu, rename, reasoning and a queued follow-up", async ({ page }) => {
  await stubApi(page, [], { agent: true, parity: true, sessions: [{ id: "s1", title: "Northwind kickoff", lastActivityAt: now(), preview: null }, { id: "s2", title: "Pipeline review", lastActivityAt: now(), preview: null }] });
  await page.goto("/chat");
  const isPhone = test.info().project.name === "phone";
  if (!isPhone) {
    await page.getByRole("button", { name: "Chat actions for Northwind kickoff" }).click();
    await shot(page, "03-chat-menu-open");
    await page.getByRole("button", { name: "Rename" }).click();
    const title = page.getByRole("textbox", { name: "Chat title" });
    await title.waitFor();
    await shot(page, "04-chat-rename");
    await title.press("Escape");
    await page.getByRole("button", { name: "Chat actions for Northwind kickoff" }).click();
    await page.getByRole("button", { name: "Delete" }).click();
    await page.getByText(/deletes the chat in your agent too/).waitFor();
    await shot(page, "04b-chat-delete-confirm");
    await page.getByRole("button", { name: "Cancel" }).click();
  }
  await pushStream(page, "turn.started", { sessionId: "s1" });
  await pushStream(page, "turn.reasoning", { sessionId: "s1", text: "Checking calendar availability for Friday, then the Northwind thread." });
  await shot(page, "05-chat-thinking");
  await pushStream(page, "turn.delta", { sessionId: "s1", text: "Friday afternoon looks open. I'll draft the invite." });
  await page.getByRole("button", { name: "Thought" }).click();
  await shot(page, "06-chat-thought-expanded");
  await page.getByRole("combobox", { name: "Message your agent" }).fill("Also check Monday morning");
  await page.getByRole("button", { name: "Queue" }).click();
  await shot(page, "07-chat-queued");
});

test("walk: Settings agent, pairing form and system health", async ({ page }) => {
  await stubApi(page, [], { agent: true });
  await page.goto("/settings");
  await shot(page, "08-settings-agent");
  await page.getByRole("button", { name: "Pair a Talon on another machine" }).click();
  await shot(page, "09-settings-pair-form");
  await page.getByRole("button", { name: "Enter the details instead" }).click();
  await shot(page, "10-settings-pair-manual");
  await page.getByText("System health", { exact: true }).scrollIntoViewIfNeeded();
  await shot(page, "11-settings-system-health");
});

test("walk: Settings Calendar card (setup and connected)", async ({ page }) => {
  await stubApi(page, [], {
    agent: true,
    calendar: { client: { configured: false, clientId: null }, accounts: [] },
  });
  await page.goto("/settings");
  const cal = page.locator("[data-slot='card-title']").filter({ hasText: /^Calendar$/ }).locator("xpath=ancestor::*[@data-slot='card'][1]");
  await cal.scrollIntoViewIfNeeded();
  await shot(page, "12-settings-calendar-setup");

  await stubApi(page, [], {
    agent: true,
    calendar: {
      client: { configured: true, clientId: "1234567890.apps.googleusercontent.com" },
      accounts: [
        { id: "acc1", provider: "google", email: "owner@example.com", status: "ok", lastError: null, calendars: ["cal_main"] },
        { id: "acc2", provider: "google", email: "second@example.com", status: "reauth_required", lastError: null, calendars: ["primary"] },
      ],
      calendars: {
        acc1: [
          { id: "cal_main", summary: "Main calendar", primary: true },
          { id: "cal_team", summary: "Team events", primary: false },
        ],
      },
    },
  });
  await page.goto("/settings?calendar=connected");
  await cal.scrollIntoViewIfNeeded();
  await shot(page, "13-settings-calendar-connected");
});

test("walk: Today Agenda with briefing and unavailable notice", async ({ page }) => {
  const ev1: CalendarEvent = {
    id: "google:acc1:primary:ev1",
    ref: "calendar:event:google:acc1:primary:ev1",
    provider: "google",
    calendarId: "primary",
    title: "Northwind quarterly review",
    start: "2026-11-28T15:00:00.000Z",
    end: "2026-11-28T16:00:00.000Z",
    allDay: false,
    attendees: [],
    organizer: null,
    location: "Room 4B · Google Meet",
    url: null,
  };
  const ev2: CalendarEvent = {
    id: "google:acc1:primary:ev2",
    ref: "calendar:event:google:acc1:primary:ev2",
    provider: "google",
    calendarId: "primary",
    title: "Company offsite",
    start: "2026-11-28T05:00:00.000Z",
    end: "2026-11-29T05:00:00.000Z",
    allDay: true,
    startDate: "2026-11-28",
    endDate: "2026-11-29",
    attendees: [],
    organizer: null,
    location: null,
    url: null,
  };
  const briefing = card({
    id: "b1",
    kind: "briefing",
    title: "Briefing: Northwind quarterly review",
    links: [{ ref: ev1.ref, kind: "about", meta: null }],
  });
  await stubApi(page, [briefing], {
    agent: true,
    calendar: {
      client: { configured: true, clientId: "1234567890.apps.googleusercontent.com" },
      accounts: [{ id: "acc1", provider: "google", email: "owner@example.com", status: "ok", lastError: null, calendars: ["primary"] }],
      events: [ev1, ev2],
    },
  });
  await page.goto("/");
  await shot(page, "14-today-agenda");

  await stubApi(page, [], {
    agent: true,
    calendar: {
      client: { configured: true, clientId: "1234567890.apps.googleusercontent.com" },
      accounts: [{ id: "acc1", provider: "google", email: "owner@example.com", status: "reauth_required", lastError: null, calendars: ["primary"] }],
      events: [],
      unavailable: [{ account: "acc1", email: "owner@example.com", reason: "reauth_required", message: "Token expired" }],
    },
  });
  await page.goto("/");
  await shot(page, "15-today-agenda-unavailable");
});
