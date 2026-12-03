import { expect, test } from "@playwright/test";
import type { CalendarEvent, Task } from "@dayline/contracts";
import { card, opReply, pushStream, stubApi, swipe, task as fixtureTask } from "./stub-api";

const draft = card({
  id: "d1", kind: "draft", title: "Reply to Maya about the quote",
  body: { format: "markdown", content: "Maya asked about B2B setup.", editable: { fields: [{ name: "body", label: "Email reply", type: "markdown", value: "Hi Maya, yes." }] } } as never,
});
const report = card({ id: "r1", kind: "report", title: "Weekly pipeline" });

test.describe("phone", () => {
  test.skip(({ isMobile }) => !isMobile, "swipe triage is phone-only");

  test("a swipe holds the action for the undo window, and Undo sends nothing", async ({ page }) => {
    const calls = await stubApi(page, [draft, report]);
    await page.goto("/inbox?view=all");
    await swipe(page, page.getByRole("option", { name: /Weekly pipeline/ }), "right");
    const toastText = page.getByText("Marked done", { exact: true });
    await expect(toastText).toBeVisible();
    // Held on the toast past the five seconds: the deadline is the toast's own, so nothing goes out.
    await toastText.hover();
    await page.waitForTimeout(6000);
    expect(calls).toHaveLength(0);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(page.getByRole("option", { name: /Weekly pipeline/ })).toBeVisible();
    await page.waitForTimeout(4500);
    expect(calls).toHaveLength(0);
  });

  test("a swiped draft sends the person's edit, then approves it", async ({ page }) => {
    const calls = await stubApi(page, [draft, report]);
    await page.goto("/inbox?view=all&card=d1");
    await page.getByLabel("Email reply").fill("Hi Maya, yes, and a third price list is a small add-on.");
    // On a phone the open card replaces the list; back to the list, then swipe.
    await page.getByRole("button", { name: "Inbox", exact: true }).click();
    await swipe(page, page.getByRole("option", { name: /Reply to Maya/ }), "right");
    await expect.poll(() => calls.length, { timeout: 9000 }).toBe(2);
    expect(calls[0]).toMatchObject({ path: "/api/w/ws1/ops/inbox_edit_draft", body: { card_id: "d1", fields: { body: "Hi Maya, yes, and a third price list is a small add-on." }, expected_version: 1 } });
    expect(calls[1]).toMatchObject({ path: "/api/w/ws1/ops/inbox_act", body: { card_id: "d1", action: "approve", expected_version: 2 } });
  });
});

test.describe("phone layout", () => {
  // Spec 2026-12-02 §4: the bottom bar steps aside only while the phone keyboard is up (the page shorter, a field focused).
  test("the viewport resizes for the keyboard, and the bottom bar steps aside while it is up", async ({ page }) => {
    await stubApi(page, [], { agent: true, parity: true, sessions: [{ id: "s1", title: "Test chat", lastActivityAt: new Date().toISOString(), preview: null }] });
    await page.goto("/chat");
    expect(await page.locator('meta[name="viewport"]').getAttribute("content")).toContain("interactive-widget=resizes-content");
    const size = page.viewportSize()!;
    await page.getByRole("combobox", { name: "Message your agent" }).focus();
    await expect(page.locator(".rail")).toHaveCSS("opacity", "1");
    await page.setViewportSize({ width: size.width, height: size.height - 300 });
    await expect(page.locator(".rail")).toHaveCSS("opacity", "0");
    await page.setViewportSize(size);
    await expect(page.locator(".rail")).toHaveCSS("opacity", "1");
  });

  test.skip(({ isMobile }) => !isMobile, "phone layout");

  test("a proposal is never approved by a swipe: the person must open it first (ADR-019)", async ({ page }) => {
    const proposal = card({ id: "p1", kind: "approval", title: "Send the revised quote to Priya", onApprove: { session: "new", instruction: "Send the email as written.", payload_fields: [] } });
    const calls = await stubApi(page, [proposal]);
    await page.goto("/inbox?view=all");
    await swipe(page, page.getByRole("option", { name: /revised quote/ }), "right");
    await page.waitForTimeout(6500); // past the undo window
    expect(calls.filter((c) => c.body.action === "approve")).toHaveLength(0);
    await expect(page.getByRole("option", { name: /revised quote/ })).toBeVisible();
  });

  test("the chat picker renames and deletes chats in its one card (live pass finding 3)", async ({ page }) => {
    const now = new Date().toISOString();
    const calls = await stubApi(page, [], { agent: true, parity: true, sessions: [
      { id: "s1", title: "Test chat", lastActivityAt: now, preview: null },
      { id: "s2", title: "Backup chat", lastActivityAt: now, preview: null },
    ] });
    await page.goto("/chat");
    const picker = page.locator(".chat-switch").getByRole("button", { name: /Test chat/ });
    const card = page.getByRole("dialog", { name: "Conversations" });
    const vw = page.viewportSize()!.width;
    await picker.click();
    const more = card.getByRole("button", { name: "Chat actions for Test chat" });
    const box = (await more.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x + box.width).toBeLessThanOrEqual(vw);
    // Rename, cancelled: nothing sent.
    await more.click();
    await card.getByRole("button", { name: "Rename" }).click();
    const input = card.getByRole("textbox", { name: "Chat title" });
    await expect(input).toBeFocused();
    await input.fill("Aborted");
    await card.getByRole("button", { name: "Cancel" }).click();
    await expect(card).toBeHidden();
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
    // Rename, saved.
    await picker.click();
    await card.getByRole("button", { name: "Chat actions for Test chat" }).click();
    await card.getByRole("button", { name: "Rename" }).click();
    await input.fill("Q4 Planning");
    await input.press("Enter");
    await expect.poll(() => calls.find((c) => c.method === "PATCH")).toMatchObject({ path: "/api/w/ws1/chat/sessions/s1", body: { title: "Q4 Planning" } });
    await expect(page.locator(".chat-switch").getByRole("button", { name: /Q4 Planning/ })).toBeVisible();
    // Delete asks first in the same card; Cancel sends nothing, Delete removes it and switches to the next chat.
    const picker2 = page.locator(".chat-switch").getByRole("button", { name: /Q4 Planning/ });
    await picker2.click();
    await card.getByRole("button", { name: "Chat actions for Q4 Planning" }).click();
    await card.getByRole("button", { name: "Delete" }).click();
    await expect(card).toContainText("deletes the chat in your agent too");
    await card.getByRole("button", { name: "Cancel" }).click();
    await expect(card).toBeHidden();
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    await picker2.click();
    await card.getByRole("button", { name: "Chat actions for Q4 Planning" }).click();
    await card.getByRole("button", { name: "Delete" }).click();
    await card.getByRole("button", { name: "Delete" }).click();
    await expect.poll(() => calls.find((c) => c.method === "DELETE")?.path).toBe("/api/w/ws1/chat/sessions/s1");
    await expect(page.locator(".chat-switch").getByRole("button", { name: /Backup chat/ })).toBeVisible();
    await page.locator(".chat-switch").getByRole("button", { name: /Backup chat/ }).click();
    await expect(card.getByText("Q4 Planning")).toHaveCount(0);
  });

  test("the bottom bar fits the screen, and More opens the other places", async ({ page }) => {
    await stubApi(page, []);
    await page.goto("/");
    const bar = page.getByRole("navigation", { name: "Main" });
    const box = (await bar.boundingBox())!;
    const width = page.viewportSize()!.width;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    for (const item of await bar.locator(".nav-item:visible").all()) {
      const b = (await item.boundingBox())!;
      expect(b.x + b.width, await item.innerText()).toBeLessThanOrEqual(width);
      expect(b.height).toBeGreaterThanOrEqual(44);
    }
    await bar.getByRole("button", { name: "More" }).click();
    await page.getByRole("link", { name: "Settings" }).click();
    await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  });

  test("an opened card is on screen, with a way back to the list", async ({ page }) => {
    await stubApi(page, [draft, report]);
    await page.goto("/inbox?view=all&card=r1");
    await expect(page.getByRole("heading", { name: "Weekly pipeline" })).toBeInViewport();
    await expect(page.getByRole("listbox", { name: "Cards" })).toBeHidden();
    await page.getByRole("button", { name: "Inbox", exact: true }).click();
    await expect(page.getByRole("option", { name: /Weekly pipeline/ })).toBeVisible();
  });

  test("the Chat composer stays above the glass bar", async ({ page }) => {
    await stubApi(page, [], { agent: true });
    await page.goto("/chat");
    const send = page.getByRole("button", { name: "Send" });
    await expect(send).toBeVisible();
    const s = (await send.boundingBox())!;
    const bar = (await page.locator("nav.rail").boundingBox())!;
    expect(s.y + s.height).toBeLessThanOrEqual(bar.y);
  });

  test("the Assistant sheet is modal: the page behind is inert, Escape closes it and focus returns", async ({ page }) => {
    await stubApi(page, [report]);
    await page.goto("/inbox?view=all");
    const btn = page.locator("button[aria-controls=assistant-drawer]:visible");
    await btn.click();
    const sheet = page.getByRole("dialog", { name: "Assistant" });
    await expect(sheet).toBeVisible();
    await expect(page.locator("main.workspace")).toHaveAttribute("inert", "");
    await expect(page.getByRole("button", { name: "Close assistant" })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    expect(await page.evaluate(() => !!document.activeElement?.closest("main.workspace, nav.rail"))).toBe(false);
    await page.keyboard.press("Escape");
    await expect(page.locator("#assistant-drawer")).toHaveCount(0);
    await expect(btn).toBeFocused();
  });

  test("Today Agenda fits a phone screen with no horizontal scroll", async ({ page }) => {
    const ev: CalendarEvent = {
      id: "google:acc1:primary:ev1",
      ref: "calendar:event:google:acc1:primary:ev1",
      provider: "google",
      calendarId: "primary",
      title: "Northwind quarterly review and contract renewal discussion",
      start: "2026-11-28T15:00:00.000Z",
      end: "2026-11-28T16:00:00.000Z",
      allDay: false,
      attendees: [],
      organizer: null,
      location: "Conference Room B · https://meet.example/northwind-review",
      url: null,
    };
    const briefing = card({
      id: "b1",
      kind: "briefing",
      title: "Briefing: Northwind quarterly review",
      links: [{ ref: ev.ref, kind: "about", meta: null }],
    });
    await stubApi(page, [briefing], {
      calendar: {
        client: { configured: true, clientId: "cid-1234567890.apps.googleusercontent.com" },
        accounts: [{ id: "acc1", provider: "google", email: "owner@test.local", status: "ok", lastError: null, calendars: ["primary"] }],
        events: [ev],
      },
    });
    await page.goto("/");
    const agenda = page.locator("section[aria-labelledby='agenda']");
    await expect(agenda).toBeVisible();
    await expect(agenda.getByText(ev.title)).toBeVisible();
    await expect(agenda.getByRole("link", { name: briefing.title })).toBeVisible();
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && (document.querySelector(".page-body")?.scrollWidth ?? 0) <= (document.querySelector(".page-body")?.clientWidth ?? window.innerWidth));
    expect(fits).toBe(true);
  });
});

test("a generated card body renders with Dayline's components; its buttons run operations or send the agent a request", async ({ page }) => {
  const program = [
    "root = Stack([h, f, actions])",
    "h = Heading(\"Acme renewal\")",
    "f = Facts([Fact(\"Due\", \"Friday\"), Fact(\"Value\", \"$12k\")])",
    "actions = Row([done, ask, bogus, evil])",
    "done = ActionButton(\"Mark done\", \"tasks_update\", {task_id: \"tsk_1\", expected_version: 2, status: \"done\"})",
    "ask = AskButton(\"Draft the email\", \"Draft the renewal email to Acme\")",
    "bogus = Script(\"alert(1)\")",
    "evil = ActionButton(\"Approve it\", \"../inbox/g1/actions\", {action: \"approve\", expected_version: 1})",
  ].join("\n");
  const calls = await stubApi(page, [card({ id: "g1", kind: "report", title: "Acme renewal", summary: "Due Friday", body: { format: "openui", content: program } })], { agent: true });
  await page.goto("/inbox?view=all&card=g1");
  const detail = page.locator("#inbox-panel");
  await expect(detail.getByRole("heading", { name: "Acme renewal", level: 3 })).toBeVisible();
  await expect(detail.getByText("$12k")).toBeVisible();
  // The button says what it changes, from the manifest, not only the agent's label.
  await expect(detail.getByText("Tasks: update")).toBeVisible();
  // Unknown components are dropped: nothing of them renders.
  const gen = detail.locator(".dl-genui");
  await expect(gen).not.toContainText("alert");
  // A button naming anything but a Dayline operation never renders (Neon review, finding 1).
  await expect(gen.getByRole("button", { name: "Approve it" })).toHaveCount(0);
  await gen.getByRole("button", { name: "Mark done" }).click();
  await expect(gen.getByRole("button", { name: "Done" })).toBeVisible();
  expect(calls.find((c) => c.path.endsWith("/ops/tasks_update"))?.body).toMatchObject({ task_id: "tsk_1", expected_version: 2, status: "done" });
  // Ask goes to the agent at once (founder, 2026-11-28): the Assistant opens and sends it, once, with this card as
  // context, in the Assistant's own chat (not the person's other conversation).
  await gen.getByRole("button", { name: "Draft the email" }).click();
  await expect(gen.getByRole("button", { name: "Sent to your agent" })).toBeDisabled();
  await expect(page.locator("#assistant-drawer")).toBeVisible();
  await expect.poll(() => calls.filter((c) => c.path.endsWith("/turns")).length).toBe(1);
  const turn = calls.find((c) => c.path.endsWith("/turns"))!;
  expect(turn.path).toContain("/chat/sessions/s2/turns");
  expect(turn.body).toMatchObject({ text: "Draft the renewal email to Acme", context: { selected: { kind: "inbox:card", id: "g1" } } });
  expect(calls.find((c) => c.path.endsWith("/chat/sessions") && c.method === "POST")?.body).toMatchObject({ title: "Assistant" });
  await expect(page.locator("#assistant-drawer textarea")).toHaveValue("");
});

test("a record's agent command sends its instruction and the record's title, never its id; the record travels in the context block (founder, 2026-11-30)", async ({ page }) => {
  const calls = await stubApi(page, [card({ id: "g1", kind: "report", title: "Mail sync is failing", summary: "3 accounts" })], { agent: true });
  await page.goto("/inbox?view=all&card=g1");
  await page.locator("#inbox-panel").getByRole("button", { name: "Ask why" }).click();
  await expect.poll(() => calls.filter((c) => c.path.endsWith("/turns")).length).toBe(1);
  const turn = calls.find((c) => c.path.endsWith("/turns"))!;
  const text = (turn.body as { text: string }).text;
  expect(text).not.toContain("Record:");
  expect(text).not.toContain("inbox:card");
  expect(text).toMatch(/\n\nAbout: Mail sync is failing$/);
  expect(turn.body).toMatchObject({ text: expect.stringMatching(/^Why did you publish this card\?/), context: { selected: { kind: "inbox:card", id: "g1", title: "Mail sync is failing" } } });
});

test("a report says when the agent wrote it; a draft doesn't (unslop follow-up, 2026-11-30)", async ({ page }) => {
  await stubApi(page, [
    card({ id: "rp", kind: "report", title: "Pipeline this week", writtenAt: "2026-11-30T14:14:00.000Z" }),
    card({ id: "dr", kind: "draft", title: "Reply to Dana" }),
  ]);
  await page.goto("/inbox?view=all&card=rp");
  await expect(page.locator("#inbox-panel").getByText(/^As of /)).toBeVisible();
  await page.goto("/inbox?view=all&card=dr");
  await expect(page.locator("#inbox-panel").getByRole("heading", { name: "Reply to Dana" })).toBeVisible();
  await expect(page.locator("#inbox-panel").getByText(/^As of /)).toHaveCount(0);
});

test("the Done list shows how each card ended, dated by when it ended; the open card says it too (founder, 2026-11-30)", async ({ page }) => {
  const day = 86_400_000, ago = (d: number) => new Date(Date.now() - d * day).toISOString();
  await stubApi(page, [
    card({ id: "r1", kind: "approval", title: "Support rota", state: "archived", resolution: "approved", resolvedAt: ago(9), updatedAt: ago(0) }),
    card({ id: "r2", kind: "approval", title: "Refund 1042", state: "resolved", resolution: "denied", resolvedAt: ago(1) }),
    card({ id: "r3", kind: "followup", title: "Vendor invoice", state: "resolved", resolution: "dismissed", resolvedAt: ago(1) }),
  ]);
  await page.goto("/inbox?view=archive");
  for (const [title, word] of [["Support rota", "Approved"], ["Refund 1042", "Denied"], ["Vendor invoice", "Dismissed"]]) {
    await expect(page.getByRole("option", { name: new RegExp(title!) })).toContainText(word!);
  }
  // Archived today, finished nine days ago: the row gives the finish.
  await expect(page.getByRole("option", { name: /Support rota/ })).toContainText("9 days ago");
  await page.goto("/inbox?view=archive&card=r2");
  await expect(page.getByRole("article", { name: "Refund 1042" }).locator("[data-outcome='denied']")).toHaveText("Denied");
});

test("Today shows a row of numbers that need a look only when there are some, each opening its page (founder, 2026-11-30, Q9)", async ({ page }) => {
  await stubApi(page, []);
  let overdue = 2;
  await page.route("**/ops/finance_summary", (r) => opReply(r, "finance_summary", {
    currencies: [{ currency: "USD", outstanding: { amount: "4200.00", amountValue: 4200 }, overdue: { amount: overdue ? "1400.00" : "0.00", amountValue: overdue ? 1400 : 0 }, paidThisMonth: { amount: "0.00", amountValue: 0 }, expensesThisMonth: { amount: "0.00", amountValue: 0 } }],
    drafts: 0, overdueCount: overdue,
  } as never));
  await page.goto("/");
  const row = page.getByRole("region", { name: "Needs a look" });
  await expect(row.getByRole("link", { name: /Overdue invoices\s*2/ })).toBeVisible();
  await expect(row).toContainText("$1,400.00");
  // A quiet day: nothing above zero, no row at all.
  overdue = 0;
  await page.reload();
  await expect(page.getByRole("heading", { name: "Today", level: 1 })).toBeVisible();
  await expect(page.getByRole("region", { name: "Needs a look" })).toHaveCount(0);
});

test("the date jump beside the week opens another day, and Back to today returns", async ({ page }) => {
  await stubApi(page, []);
  await page.goto("/");
  const week = page.getByRole("navigation", { name: "Choose a day" });
  await expect(week.getByRole("button", { name: "Back to today" })).toHaveCount(0);
  await week.getByRole("button", { name: "Go to date" }).focus();
  await page.keyboard.press("Enter"); // the keyboard opens the native picker; a tap lands on the field itself
  await week.locator("input[type=date]").fill("2031-03-12"); // a Wednesday
  await expect(page.getByRole("heading", { name: "Wednesday", level: 1 })).toBeVisible();
  await week.getByRole("button", { name: "Back to today" }).click();
  await expect(page.getByRole("heading", { name: "Today", level: 1 })).toBeVisible();
});

test("OpenUI's own components render: charts, a form whose button runs a Dayline operation, remote images held back, and a Query never writes", async ({ page }) => {
  const program = [
    "root = Stack([h, line, pie, form, img, bad])",
    "h = CardHeader(\"Pipeline\", \"This week\")",
    "line = LineChart([\"Mon\", \"Tue\", \"Wed\"], [Series(\"Deals\", [2, 4, 3])], \"natural\")",
    "pie = PieChart([\"Won\", \"Lost\"], [3, 1], \"donut\")",
    "form = Form(\"t\", Buttons([go]), [field])",
    "field = FormControl(\"Title\", Input(\"title\", \"New task\", \"text\", {required: true}, $title))",
    "add = Mutation(\"tasks_create\", {title: $title})",
    "go = Button(\"Add task\", @Run(add), \"primary\")",
    "img = ImageBlock(\"https://evil.test/px.png\", \"tracking pixel\")",
    // A chat block isn't checked by the server: the browser still never runs a write from a Query.
    "sneaky = Query(\"tasks_delete\", {task_id: \"tsk_1\", expected_version: 1}, {})",
    "bad = TextContent(\"\" + sneaky.ok)",
  ].join("\n");
  const calls = await stubApi(page, [card({ id: "o1", kind: "report", title: "Pipeline", summary: "3 open deals", body: { format: "openui", content: program } })], { agent: true });
  await page.goto("/inbox?view=all&card=o1");
  const gen = page.locator("#inbox-panel .dl-genui");
  await expect(gen.getByText("Pipeline", { exact: true })).toBeVisible();
  await expect.poll(() => gen.locator("svg").count()).toBeGreaterThanOrEqual(2);
  await expect(gen.getByText("(image not shown: tracking pixel)")).toBeVisible();
  await expect(page.locator("img[src*='evil.test']")).toHaveCount(0);
  await gen.getByPlaceholder("New task").fill("Call Dana");
  // The button says what it changes, from the Mutation it runs (ADR-031).
  await expect(gen.getByText("Tasks: create")).toBeVisible();
  await gen.getByRole("button", { name: "Add task" }).click();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/ops/tasks_create"))?.body).toMatchObject({ title: "Call Dana" });
  expect(calls.filter((c) => c.path.endsWith("/ops/tasks_delete"))).toHaveLength(0);
  // The card can be kept as a dashboard.
  await expect(page.getByRole("button", { name: "Save as dashboard" })).toBeVisible();
});

test("a Query whose operation name is built at run time never runs a write (Gemini QA M3e, blocker 1)", async ({ page }) => {
  const program = [
    'root = Stack([t])',
    'q = Query("notes_" + "create", {title: "Injected", body: "x"}, {})',
    'm = Mutation("notes_create", {title: "x", body: "y"})',
    't = TextContent("" + q.ok)',
  ].join("\n");
  const calls = await stubApi(page, [card({ id: "d1", kind: "report", title: "Dyn", summary: "s", body: { format: "openui", content: program } })]);
  await page.goto("/inbox?view=all&card=d1");
  await expect(page.getByRole("heading", { name: "Dyn" })).toBeVisible();
  await page.waitForTimeout(1500);
  expect(calls.filter((c) => c.path.endsWith("/ops/notes_create"))).toHaveLength(0);
});

test("a pinned dashboard shows on Today with live data, and opens on its own page", async ({ page }) => {
  const now = new Date().toISOString();
  const task = (id: string, title: string) => fixtureTask({ id, ref: `tasks:task:${id}`, title, notes: null, dueAt: null, status: "open", assignee: "person", version: 1, createdBy: "human:u1", createdAt: now, updatedAt: now, completedAt: null, priority: null, tags: [], parentId: null, owner: null, externalRef: null, reminderAt: null, deletedAt: null });
  const program = ["root = Stack([n])", "q = Query(\"tasks_list\", {status: \"open\", limit: 50}, {tasks: []})", "n = TextContent(\"Open: \" + @Count(q.tasks), \"large-heavy\")"].join("\n");
  const view = { id: "viw_1", ref: "views:view:viw_1", title: "My open tasks", program, pinned: true, version: 1, createdBy: "agent:talon", createdAt: now, updatedAt: now };
  await stubApi(page, [], { tasks: [task("t1", "One"), task("t2", "Two")], views: [view] });
  await page.goto("/");
  const pinned = page.getByRole("article", { name: "My open tasks" });
  await expect(pinned.getByText("Open: 2")).toBeVisible();
  await pinned.getByRole("link", { name: "My open tasks" }).click();
  await expect(page).toHaveURL(/\/views\?view=viw_1/);
  await expect(page.getByRole("heading", { name: "My open tasks", level: 2 })).toBeVisible();
  await expect(page.getByText("Open: 2")).toBeVisible();
  await expect(page.getByRole("button", { name: "Unpin" })).toBeVisible();
});

test("an MCP App widget runs sandboxed in a card: it gets the tool's result and its button calls its own server through Dayline", async ({ page }) => {
  const program = ["root = Stack([h, app])", "h = Heading(\"Counter\")", "app = McpApp(\"Demo\", \"count_tasks_widget\", {n: 4})"].join("\n");
  const calls = await stubApi(page, [card({ id: "a1", kind: "report", title: "Counter", summary: "A widget", body: { format: "openui", content: program } })]);
  const widget = `<!doctype html><html><body><div>Demo counter</div><div id="n">…</div><button id="b">Add one</button><div id="origin"></div><script>
let id=0;const wait=new Map();const send=(m)=>parent.postMessage(m,"*");
const req=(method,params)=>new Promise((res,rej)=>{const i=++id;wait.set(i,{res,rej});send({jsonrpc:"2.0",id:i,method,params});});
const show=(r)=>{document.getElementById("n").textContent=r.structuredContent.count;};
window.addEventListener("message",(e)=>{const m=e.data;if(!m||m.jsonrpc!=="2.0")return;
 if(m.id!==undefined&&wait.has(m.id)){const w=wait.get(m.id);wait.delete(m.id);m.error?w.rej(m.error):w.res(m.result);return;}
 if(m.method==="ui/notifications/tool-result")show(m.params);});
document.getElementById("origin").textContent="origin:"+self.origin+" cookie:"+(()=>{try{return document.cookie}catch(e){return "blocked"}})();
req("ui/initialize",{appInfo:{name:"demo",version:"1"},appCapabilities:{},protocolVersion:"2026-01-26"}).then(()=>send({jsonrpc:"2.0",method:"ui/notifications/initialized",params:{}}));
document.getElementById("b").onclick=()=>{req("tools/call",{name:"add_one",arguments:{n:Number(document.getElementById("n").textContent)}}).then(show);};
</script></body></html>`;
  let n = 0;
  await page.route("**/api/w/ws1/mcp-apps/Demo/tools", (r) => r.fulfill({ json: { tools: [{ name: "count_tasks_widget", description: null, resourceUri: "ui://demo/counter" }] } }));
  await page.route("**/api/w/ws1/mcp-apps/Demo/call", async (r) => {
    const body = r.request().postDataJSON() as { name: string; arguments: { n: number } };
    calls.push({ method: "POST", path: r.request().url(), body });
    n = body.name === "add_one" ? body.arguments.n + 1 : body.arguments.n;
    return r.fulfill({ json: { content: [{ type: "text", text: String(n) }], structuredContent: { count: n } } });
  });
  await page.route("**/api/w/ws1/mcp-apps/Demo/frame", (r) => r.fulfill({ json: { src: "/mcp-frame/t1" } }));
  await page.route("**/mcp-frame/t1", (r) => r.fulfill({ body: widget, headers: { "content-type": "text/html", "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; sandbox allow-scripts" } }));
  await page.goto("/inbox?view=all&card=a1");
  const frame = page.frameLocator("iframe[title='Demo: count_tasks_widget']");
  await expect(frame.locator("#n")).toHaveText("4");
  // Sandboxed: an opaque origin, no Dayline cookies.
  await expect(frame.locator("#origin")).toContainText("origin:null");
  await expect(page.locator("iframe[title='Demo: count_tasks_widget']")).toHaveAttribute("sandbox", "allow-scripts");
  await frame.getByRole("button", { name: "Add one" }).click();
  await expect(frame.locator("#n")).toHaveText("5");
  expect(calls.filter((c) => c.path.endsWith("/mcp-apps/Demo/call")).map((c) => (c.body as { name: string }).name)).toEqual(["count_tasks_widget", "add_one"]);
});

test("agent Markdown shows no remote images, only their description", async ({ page }) => {
  await stubApi(page, [card({ id: "m1", kind: "report", title: "Report", summary: "s", body: { format: "markdown", content: "Done.\n\n![tracking pixel](https://evil.test/px.png?leak=1)" } })]);
  await page.goto("/inbox?view=all&card=m1");
  await expect(page.locator("#inbox-panel").getByText("(image not shown: tracking pixel)")).toBeVisible();
  await expect(page.locator("#inbox-panel img[src*='evil.test']")).toHaveCount(0);
});

test.describe("desktop", () => {
  test.skip(({ isMobile }) => !!isMobile, "desktop layout");

  test("the Assistant is its own column beside the workspace, not on top of it", async ({ page }) => {
    // An "Assistant" conversation, as on a real install: its pane scrolls to its last message as it opens.
    await stubApi(page, [draft], { agent: true, sessions: [{ id: "sa", title: "Assistant", lastActivityAt: new Date().toISOString() }] });
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.goto("/inbox?view=all");
    await page.locator("button[aria-controls=assistant-drawer]:visible").click();
    const drawer = page.locator("#assistant-drawer");
    // Sample every frame while it enters: it never reaches into the workspace, and its left edge leads with the
    // 10 px gap from the first frame (the chat's scroll-to-end once shifted it sideways; founder, 2026-11-28).
    const frames = await page.evaluate(async () => {
      const slot = document.querySelector(".drawer-slot")!, w = document.querySelector("main.workspace")!;
      const out: { overlap: number; gap: number | null; scrollLeft: number }[] = [];
      for (let i = 0; i < 30; i++) {
        const d = document.getElementById("assistant-drawer");
        const wr = w.getBoundingClientRect().right;
        out.push({ overlap: wr - slot.getBoundingClientRect().left, gap: d ? d.getBoundingClientRect().left - wr : null, scrollLeft: slot.scrollLeft });
        await new Promise(requestAnimationFrame);
      }
      return out;
    });
    for (const f of frames) {
      expect(f.overlap).toBeLessThanOrEqual(0);
      expect(f.scrollLeft).toBe(0);
      if (f.gap !== null) expect(Math.abs(f.gap - 10)).toBeLessThanOrEqual(1);
    }
    await expect.poll(() => page.evaluate(() => document.querySelector(".shell")!.getAnimations().length)).toBe(0);
    await expect(drawer).not.toHaveCSS("position", "fixed");
    // Closing returns focus to the rail button.
    await page.getByRole("button", { name: "Close assistant" }).click();
    await expect(drawer).toHaveCount(0);
    await expect(page.locator("button[aria-controls=assistant-drawer]:visible")).toBeFocused();
  });

  test("the Inbox picks its one- or two-column layout when the Assistant starts moving, not mid-slide", async ({ page }) => {
    // At 900 px the workspace is about 826 px wide and about 486 px with the Assistant open, so it crosses the
    // 560 px narrow width halfway through the slide (review, 2026-11-28: the layout switched mid-slide).
    await stubApi(page, [report]);
    await page.setViewportSize({ width: 900, height: 700 });
    await page.goto("/inbox?view=all&card=r1");
    await expect(page.getByRole("heading", { name: report.title })).toBeVisible();
    const sample = () => page.evaluate(async () => {
      [...document.querySelectorAll<HTMLElement>("button[aria-controls=assistant-drawer]")].find((b) => b.offsetParent !== null)!.click();
      const out: string[] = [];
      for (let i = 0; i < 30; i++) {
        await new Promise(requestAnimationFrame);
        out.push(getComputedStyle(document.querySelector(".list-col")!).display);
      }
      return out;
    });
    await expect(page.locator(".list-col")).toBeVisible();
    expect(new Set(await sample())).toEqual(new Set(["none"])); // opening: one column from the first frame
    await expect.poll(() => page.evaluate(() => document.querySelector(".shell")!.getAnimations().length)).toBe(0);
    expect(new Set(await sample())).toEqual(new Set(["flex"])); // closing: two columns from the first frame
  });

  test("+ New grows from its own corner: the card's top and right edges never wander while it opens", async ({ page }) => {
    // FluidKit's default springs sent the shape's center ahead of its size, so the card slid 31 px down
    // and back as it opened (founder, 2026-11-28: "a weird jump when they get opened").
    await stubApi(page, []);
    await page.goto("/");
    // Measured once the web font is in, or the pill's width shifts by a pixel under load. `document.fonts.ready`
    // alone is not enough: it can resolve before the face starts loading, and a font that lands after the click
    // moves the opening card's right edge by up to 1.09 px (the pill's width change).
    const pillButton = page.getByRole("button", { name: "New" });
    await pillButton.evaluate(async (el) => {
      const cs = getComputedStyle(el);
      await document.fonts.load(`${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`);
    });
    const pill = (await pillButton.boundingBox())!;
    const frames = await page.evaluate(async () => {
      (document.querySelector(".new-pill") as HTMLElement).click();
      const out: { top: number; right: number }[] = [];
      for (let i = 0; i < 30; i++) {
        await new Promise(requestAnimationFrame);
        const c = document.querySelector<HTMLElement>(".dl-morph-card:not([inert])");
        if (c) { const r = c.getBoundingClientRect(); out.push({ top: r.top, right: r.right }); }
      }
      return out;
    });
    expect(frames.length).toBeGreaterThan(10);
    for (const f of frames) {
      expect(Math.abs(f.top - pill.y)).toBeLessThanOrEqual(1);
      expect(Math.abs(f.right - (pill.x + pill.width))).toBeLessThanOrEqual(1);
    }
  });

  test("+ New task stays put: the pill names its thing and '+', 'New' and 'task' land where they were (founder, 2026-11-30)", async ({ page }) => {
    // They flew about 340 px to the card's far corner and "task", with no twin in the pill, faded in on its own (spec §2).
    await stubApi(page, []);
    await page.goto("/tasks");
    const pill = page.getByRole("button", { name: "New task" });
    await pill.evaluate(async (el) => { const cs = getComputedStyle(el); await document.fonts.load(`${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`); });
    const moved = await page.evaluate(async () => {
      const names = ["new-plus", "new-word", "item-task"];
      const at = (scope: Element) => Object.fromEntries(names.map((n) => { const r = scope.querySelector(`[data-fk-match="${n}"]`)!.getBoundingClientRect(); return [n, { x: r.x, y: r.y }]; }));
      const pillEl = document.querySelector<HTMLElement>(".new-pill")!;
      const start = at(pillEl);
      pillEl.click();
      for (let i = 0; i < 40; i++) await new Promise(requestAnimationFrame);
      const end = at(document.querySelector(".new-card--form:not([inert])")!);
      return Math.max(...names.map((n) => Math.hypot(end[n]!.x - start[n]!.x, end[n]!.y - start[n]!.y)));
    });
    expect(moved).toBeLessThanOrEqual(12);
    await expect(page.getByRole("dialog", { name: "New task" }).getByLabel("Task")).toBeFocused();
  });

  test("Dismiss opens a reason card; a chosen reason is sent with the dismissal", async ({ page }) => {
    const calls = await stubApi(page, [report]);
    await page.goto("/inbox?view=all&card=r1");
    await page.getByRole("button", { name: /Dismiss/ }).click();
    await expect(page.getByRole("dialog", { name: "Dismiss this card" })).toBeVisible();
    await page.getByRole("button", { name: "Already handled" }).click();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]!.body).toMatchObject({ action: "dismiss", reason: "Already handled" });
  });

  test("D in the open Dismiss card dismisses without a reason", async ({ page }) => {
    const calls = await stubApi(page, [report]);
    await page.goto("/inbox?view=all&card=r1");
    await page.getByRole("button", { name: /Dismiss/ }).click();
    await expect(page.getByRole("dialog", { name: "Dismiss this card" })).toBeVisible();
    await page.keyboard.press("d");
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]!.body.reason).toBeUndefined();
  });

  test("triage keys only act on the Inbox: not with Ctrl, not from the rail", async ({ page }) => {
    const calls = await stubApi(page, [draft]);
    await page.goto("/inbox?view=all&card=d1");
    await expect(page.getByRole("heading", { name: /Reply to Maya/ })).toBeVisible();
    await page.keyboard.press("Control+a");
    await page.locator("button[aria-controls=assistant-drawer]:visible").focus();
    await page.keyboard.press("a");
    await page.keyboard.press("d");
    await page.waitForTimeout(400);
    expect(calls).toHaveLength(0);
  });

  test("D dismisses at once, without the reason card", async ({ page }) => {
    const calls = await stubApi(page, [report]);
    await page.goto("/inbox?view=all&card=r1");
    await expect(page.getByRole("heading", { name: "Weekly pipeline" })).toBeVisible();
    await page.keyboard.press("d");
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]!.body).toMatchObject({ action: "dismiss" });
    expect(calls[0]!.body.reason).toBeUndefined();
    await expect(page.locator(".morphlet-card")).toHaveCount(0);
  });

  test("a selected task is what the Assistant is looking at", async ({ page }) => {
    const now = new Date().toISOString();
    const task: Task = fixtureTask({ id: "tsk_1", ref: "tasks:task:tsk_1", title: "Send Dana the timeline", notes: null, dueAt: null, status: "open", assignee: "person", version: 1, createdBy: "agent:test", createdAt: now, updatedAt: now, completedAt: null });
    await stubApi(page, [], { agent: true, tasks: [task] });
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.goto("/tasks");
    // Opening a task selects it while its card is open; closing the card drops ?task= (unslop follow-up, 2026-11-30).
    const taskCard = page.getByRole("dialog", { name: "Task: Send Dana the timeline" });
    await page.getByRole("button", { name: "Send Dana the timeline", exact: true }).click();
    await expect(taskCard).toBeVisible();
    await expect(page).toHaveURL(/task=tsk_1/);
    await page.locator("button[aria-controls=assistant-drawer]:visible").click();
    await expect(page.locator("#assistant-drawer").getByText("Looking at: Send Dana the timeline")).toBeVisible();
    await taskCard.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(taskCard).toBeHidden();
    await expect(page).not.toHaveURL(/task=/);
  });

  test("a task opens into its card and saves its edits there", async ({ page }) => {
    const now = new Date().toISOString();
    const task: Task = fixtureTask({ id: "tsk_1", ref: "tasks:task:tsk_1", title: "Send Dana the timeline", notes: null, dueAt: null, status: "open", assignee: "person", version: 3, createdBy: "human:u1", createdAt: now, updatedAt: now, completedAt: null });
    const calls = await stubApi(page, [], { tasks: [task] });
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.goto("/tasks");
    // The row grows into its card in place; focus lands in the title it flew into.
    const taskCard = page.getByRole("dialog", { name: "Task: Send Dana the timeline" });
    await page.getByRole("button", { name: "Send Dana the timeline", exact: true }).click();
    await expect(taskCard).toBeVisible();
    await expect(taskCard.getByLabel("Task", { exact: true })).toBeFocused();
    await taskCard.getByLabel("Task", { exact: true }).fill("Send Dana the migration timeline");
    await taskCard.getByRole("switch", { name: "Give it to my agent" }).click();
    await taskCard.getByRole("button", { name: "Give to agent" }).click();
    await expect(taskCard).toBeHidden();
    const save = calls.find((c) => c.path.endsWith("/ops/tasks_update"));
    expect(save?.body).toMatchObject({ task_id: "tsk_1", expected_version: 3, title: "Send Dana the migration timeline", assignee: "agent" });
  });

  // Spec 2026-12-02 §2a: an open task can be set to wait on another; a new one has no Blocked by.
  test("an open task's Blocked by finds a task, saves it as a blocker, and takes it off again", async ({ page }) => {
    const now = new Date().toISOString();
    const task: Task = fixtureTask({ id: "tsk_1", ref: "tasks:task:tsk_1", title: "Send the contract", notes: null, dueAt: null, status: "open", assignee: "person", version: 3, createdBy: "human:u1", createdAt: now, updatedAt: now, completedAt: null });
    const calls = await stubApi(page, [], { tasks: [task], search: [{ ref: "tasks:task:tsk_9", title: "Legal review", snippet: null, updatedAt: now, module: "tasks" }, { ref: "tasks:task:tsk_1", title: "Send the contract", snippet: null, updatedAt: now, module: "tasks" }] });
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.goto("/tasks");
    const taskCard = page.getByRole("dialog", { name: "Task: Send the contract" });
    await page.getByRole("button", { name: "Send the contract", exact: true }).click();
    await taskCard.getByRole("button", { name: /^Blocked by/ }).click();
    await taskCard.getByLabel("Find a task that blocks this").fill("le");
    await expect(taskCard.getByRole("button", { name: "Legal review" })).toBeVisible();
    // Enter picks the first match; it never saves and closes the card (Fable review).
    await taskCard.getByLabel("Find a task that blocks this").press("Enter");
    await expect(taskCard).toBeVisible();
    await expect(taskCard.getByRole("button", { name: "Remove blocker Legal review" })).toBeVisible();
    await taskCard.getByRole("button", { name: "Save" }).click();
    await expect.poll(() => calls.find((c) => c.path.endsWith("/ops/tasks_update"))?.body).toMatchObject({ task_id: "tsk_1", blocked_by_add: ["tsk_9"] });
    // A new task's form has no Blocked by.
    await page.getByRole("button", { name: "New task", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "New task" }).getByRole("button", { name: /^Blocked by/ })).toHaveCount(0);
  });

  test("+ New on Today grows into a menu, reshapes into the task form, and adds the task", async ({ page }) => {
    const calls = await stubApi(page, []);
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.goto("/");
    const menu = page.getByRole("dialog", { name: "New", exact: true });
    const form = page.getByRole("dialog", { name: "New task" });
    await page.getByRole("button", { name: "New", exact: true }).click();
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("button", { name: "Task", exact: true })).toBeFocused();
    await menu.getByRole("button", { name: "Task", exact: true }).click();
    // The same card reshapes: the menu goes, the form takes its place, focus is in the title.
    await expect(form).toBeVisible();
    await expect(menu).toHaveAttribute("inert", ""); // away: transparent, out of focus and presses
    await expect(form.getByLabel("Task", { exact: true })).toBeFocused();
    await form.getByLabel("Task", { exact: true }).fill("Book the offsite venue");
    await form.getByRole("button", { name: "Add task" }).click();
    await expect(form).toHaveAttribute("inert", "");
    await expect.poll(() => calls.find((c) => c.path.endsWith("/ops/tasks_create"))?.body.title).toBe("Book the offsite venue");
    // Escape closes an open card and hands focus back to the button.
    await page.getByRole("button", { name: "New", exact: true }).click();
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveAttribute("inert", "");
    await expect(page.getByRole("button", { name: "New", exact: true })).toBeFocused();
  });

  test("New note saves nothing until something is written (founder report, 2026-11-28)", async ({ page }) => {
    const calls = await stubApi(page, []);
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.goto("/notes");
    const noteCard = page.getByRole("dialog", { name: "New note" });
    await page.getByRole("button", { name: "New note", exact: true }).click();
    await expect(noteCard).toBeVisible();
    await expect(noteCard.getByRole("button", { name: "Add note" })).toBeDisabled();
    await noteCard.getByRole("button", { name: "Cancel" }).click();
    await expect(noteCard).toBeHidden();
    await expect(page.getByRole("button", { name: "New note", exact: true })).toBeFocused();
    expect(calls.filter((c) => c.path.endsWith("/ops/notes_create"))).toHaveLength(0);
  });

  test("the composer offers the runtime's own commands, files and model when the runtime declares them", async ({ page }) => {
    const calls = await stubApi(page, [], { agent: true, parity: true });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/chat");
    const box = page.getByRole("combobox", { name: "Message your agent" });
    await box.fill("/");
    const menu = page.getByRole("listbox", { name: "Commands" });
    await expect(menu.getByRole("option")).toHaveText([/\/status/, /\/usage/]); // operator-only commands are not offered
    await box.press("ArrowDown");
    await box.press("Enter");
    await expect(box).toHaveValue("/usage ");
    await expect(page.getByRole("button", { name: "Attach" })).toBeVisible();
    await page.getByRole("button", { name: /Model: DeepSeek Flash · medium/ }).click();
    await page.getByRole("button", { name: "high" }).click();
    await expect.poll(() => calls.find((c) => c.path.endsWith("/model"))?.body).toEqual({ effort: "high" });
  });

  test("without the declared operations, the composer shows none of those controls", async ({ page }) => {
    await stubApi(page, [], { agent: true });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/chat");
    await page.getByRole("textbox", { name: "Message your agent" }).fill("/");
    await expect(page.getByRole("listbox", { name: "Commands" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Attach" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Model:/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Chat actions for/ })).toHaveCount(0);
  });

  test.describe("installable app", () => {
    test.use({ serviceWorkers: "allow" });
    test("Dayline installs as an app: manifest, icons, a service worker, and a notifications switch", async ({ page, request }) => {
    // Nothing loads from another host (a dev tool once pulled a script from a CDN into the page).
    const foreign: string[] = [];
    page.on("request", (r) => { const u = new URL(r.url()); if (!["127.0.0.1", "localhost"].includes(u.hostname) && u.protocol.startsWith("http")) foreign.push(r.url()); });
    const manifest = await (await request.get("/manifest.webmanifest")).json();
    expect(manifest).toMatchObject({ name: "Dayline", display: "standalone", start_url: "/" });
    for (const icon of manifest.icons) expect((await request.get(icon.src)).status()).toBe(200);
    expect(manifest.icons.map((i: { sizes: string }) => i.sizes)).toEqual(expect.arrayContaining(["192x192", "512x512"]));
    await stubApi(page, []);
    await page.goto("/settings");
    // The worker takes control, and the API is never served from its cache.
    await expect.poll(() => page.evaluate(async () => !!(await navigator.serviceWorker.ready).active)).toBe(true);
    await page.reload();
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    const card = page.getByText("Notifications on this device").locator("xpath=ancestor::*[@data-slot='card'][1]");
    await expect(card.getByRole("switch", { name: "Notify me on this device" })).not.toBeChecked();
    const cached = await page.evaluate(async () => {
      const paths: string[] = [];
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const req of await cache.keys()) paths.push(new URL(req.url).pathname);
      }
      return paths;
    });
    expect(cached.filter((p) => p.startsWith("/api/") || p.startsWith("/mcp"))).toEqual([]);
    expect(cached).toContain("/");
    expect(foreign).toEqual([]);
  });
  });

  test("Settings shows your agent and pairs a Talon on another machine from its link (spec §8.1)", async ({ page }) => {
  const calls = await stubApi(page, [], { agent: true });
  await page.goto("/settings");
  const agent = page.getByText("Your agent", { exact: true }).locator("xpath=ancestor::*[@data-slot='card'][1]");
  await expect(agent.getByRole("status")).toContainText("Connected");
  await expect(agent).toContainText("On this server");
  await expect(agent).toContainText("Dayline's own"); await expect(agent).toContainText("dayline-ws1");
  await expect(agent).toContainText("deepseek-flash · openai-agents");
  const system = page.getByText("System health", { exact: true }).locator("xpath=ancestor::*[@data-slot='card'][1]");
  await expect(system).toContainText("0.1.0-test");
  await expect(system).toContainText("5 migrations · 0005_card_notified");
  await agent.getByRole("button", { name: "Pair a Talon elsewhere" }).click();
  await agent.getByLabel("Pairing link").fill("https://laptop.example.ts.net:19880/pair?grant=abc");
  await agent.getByRole("button", { name: "Pair", exact: true }).click();
  await expect(agent.getByRole("button", { name: "Let Talon post to your Inbox" })).toBeVisible();
  expect(calls.filter((c) => c.path.endsWith("/runtime/connect")).map((c) => c.body)).toEqual([{ mode: "pair", link: "https://laptop.example.ts.net:19880/pair?grant=abc" }]);
  });

  test("a request to an agent that isn't there comes back on its button, not lost", async ({ page }) => {
  const program = ["root = Stack([ask])", "ask = AskButton(\"Draft the email\", \"Draft the renewal email to Acme\")"].join("\n");
  const calls = await stubApi(page, [card({ id: "g2", kind: "report", title: "Acme renewal", summary: "Due Friday", body: { format: "openui", content: program } })]);
  await page.goto("/inbox?view=all&card=g2");
  const gen = page.locator("#inbox-panel .dl-genui");
  await gen.getByRole("button", { name: "Draft the email" }).click();
  await expect(gen.getByRole("alert")).toHaveText("Not sent: No agent is connected yet.");
  await expect(gen.getByRole("button", { name: "Draft the email" })).toBeEnabled();
  expect(calls.some((c) => c.path.endsWith("/turns"))).toBe(false);
});

test("works on a plain http page, where randomUUID and the Clipboard API don't exist", async ({ page }) => {
    // A self-hosted Dayline on a LAN is http; the browser then has no crypto.randomUUID or navigator.clipboard.
    await page.addInitScript(() => {
      Object.defineProperty(Crypto.prototype, "randomUUID", { value: undefined, configurable: true });
      Object.defineProperty(Navigator.prototype, "clipboard", { get: () => undefined, configurable: true });
    });
    const calls = await stubApi(page, [report]);
    await page.goto("/inbox?view=all&card=r1");
    await page.locator("#inbox-panel").click({ position: { x: 5, y: 5 } });
    await page.keyboard.press("d");
    await expect.poll(() => calls.find((c) => c.path.endsWith("/ops/inbox_act"))?.body.idempotency_key).toMatch(/^[0-9a-f]{32}$/);
    await page.goto("/tasks");
    await page.locator("#new-task").fill("Call the bank");
    await page.getByRole("button", { name: "Add" }).click();
    await expect.poll(() => calls.find((c) => c.path.endsWith("/ops/tasks_create"))?.body.title).toBe("Call the bank");
  });

  test("navigation follows the modules that are on", async ({ page }) => {
    await stubApi(page, [], { off: ["notes"] });
    await page.goto("/");
    const nav = page.getByRole("navigation", { name: "Main" });
    await expect(nav.getByRole("link", { name: "Tasks" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Notes" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible(); // Today's Tasks section
  });

  test("A on an unknown outcome asks for the check and retries, never approves again", async ({ page }) => {
    const calls = await stubApi(page, [card({ id: "u1", kind: "approval", title: "Send the recap", executionOutcome: "unknown", onApprove: { session: "new", instruction: "Send it", payload_fields: [] } })]);
    const dialogs: string[] = [];
    page.on("dialog", (d) => { dialogs.push(d.message()); void d.dismiss(); });
    await page.goto("/inbox?view=all&card=u1");
    await expect(page.getByRole("heading", { name: "Send the recap" })).toBeVisible();
    // A asks first, in a card grown from the Retry button (no browser dialog); Cancel sends nothing.
    const ask = page.getByRole("alertdialog", { name: "Retry" });
    await page.keyboard.press("a");
    await expect(ask).toContainText("Did you check the external system? Retry will run the action again.");
    await ask.getByRole("button", { name: "Cancel" }).click();
    await page.waitForTimeout(300);
    expect(calls).toHaveLength(0);
    await page.keyboard.press("a");
    await ask.getByRole("button", { name: "Retry" }).click();
    await expect.poll(() => calls.length).toBe(1);
    expect(dialogs).toHaveLength(0);
    expect(calls[0]!.body).toMatchObject({ action: "retry", confirm_checked: true });
    await expect(page.getByRole("button", { name: /Dismiss/ })).toHaveCount(0);
  });

  test("declared card actions: open_chat opens the Assistant with card context and sends nothing; open_url links to the first web link", async ({ page }) => {
    const withActions = card({
      id: "act1",
      kind: "draft",
      title: "Follow up on renewal",
      links: [
        { ref: "tasks:task:tsk_1", kind: "related", meta: { title: "Renewal task" } },
        { url: "https://mail.example/thread/42", kind: "source", title: "Gmail thread" },
      ],
      actions: [
        { id: "a1", label: "Send reply", kind: "approve" },
        { id: "a2", label: "Discuss in chat", kind: "open_chat" },
        { id: "a3", label: "Open thread", kind: "open_url" },
      ],
    });
    const noWebLink = card({
      id: "act2",
      kind: "report",
      title: "Internal summary",
      links: [{ ref: "tasks:task:tsk_2", kind: "related", meta: null }],
      actions: [
        { id: "b1", label: "Got it", kind: "done" },
        { id: "b2", label: "Open source", kind: "open_url" },
      ],
    });
    const calls = await stubApi(page, [withActions, noWebLink], { agent: true });
    await page.setViewportSize({ width: 1200, height: 800 });
    // Land without ?card= in the URL: open_chat must still attach this card as context.
    await page.goto("/inbox?view=all");

    const actionRow = page.locator(".detail-actions");
    await expect(actionRow.getByRole("button", { name: /Send reply/ })).toBeVisible();
    const urlLink = actionRow.getByRole("link", { name: "Open thread" });
    await expect(urlLink).toHaveAttribute("href", "https://mail.example/thread/42");
    await expect(urlLink).toHaveAttribute("target", "_blank");
    await expect(urlLink).toHaveAttribute("rel", "noopener noreferrer");

    await actionRow.getByRole("button", { name: "Discuss in chat" }).click();
    const drawer = page.locator("#assistant-drawer");
    await expect(drawer).toBeVisible();
    await expect(drawer.getByText("Looking at: Follow up on renewal")).toBeVisible();
    await expect(page).toHaveURL(/card=act1/);
    await page.waitForTimeout(300);
    expect(calls.filter((c) => c.path.endsWith("/turns") || (c.path.endsWith("/chat/sessions") && c.method === "POST"))).toHaveLength(0);

    // Card without a web link: open_url does not render, and declared done label is used.
    await page.getByRole("option", { name: /Internal summary/ }).click();
    await expect(actionRow.getByRole("button", { name: "Got it" })).toBeVisible();
    await expect(actionRow.getByRole("link", { name: "Open source" })).toHaveCount(0);
  });

  test("a kind in the address narrows the Inbox list, and its chip clears it", async ({ page }) => {
    const alertCard = card({ id: "al1", kind: "alert", title: "Calendar token expired" });
    await stubApi(page, [draft, report, alertCard]);
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.goto("/inbox?view=all&kind=draft");

    const options = page.getByRole("listbox", { name: "Cards" }).getByRole("option");
    await expect(options).toHaveCount(1);
    await expect(options.first()).toContainText("Reply to Maya");

    await page.getByRole("button", { name: "Draft" }).click();
    await expect(page).not.toHaveURL(/kind=/);
    await expect(options).toHaveCount(3);
  });

  test("Show more loads the next page when nextCursor is set", async ({ page }) => {
    const extra = card({ id: "a3", kind: "alert", title: "Third card" });
    await stubApi(page, [draft, report, extra], { pageSize: 2 });
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.goto("/inbox?view=all");

    const options = page.getByRole("listbox", { name: "Cards" }).getByRole("option");
    await expect(options).toHaveCount(2);
    const showMore = page.getByRole("button", { name: "Show more" });
    await expect(showMore).toBeVisible();
    await showMore.click();
    await expect(options).toHaveCount(3);
    await expect(showMore).toHaveCount(0);
  });

  test("Chat session rename sends PATCH and updates the list; delete asks first and sends DELETE", async ({ page }) => {
    const now = new Date().toISOString();
    const calls = await stubApi(page, [], {
      agent: true,
      parity: true,
      sessions: [
        { id: "s1", title: "Test chat", lastActivityAt: now, preview: null },
        { id: "s2", title: "Backup chat", lastActivityAt: now, preview: null },
      ],
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/chat");

    const sidebar = page.getByRole("complementary", { name: "Conversations" });
    await expect(sidebar.getByRole("button", { name: /^Test chat/ })).toBeVisible();

    // Rename: Escape cancels without PATCH; Enter saves and updates the list at once.
    await sidebar.getByRole("button", { name: "Chat actions for Test chat" }).click();
    await page.getByRole("dialog", { name: "Actions for Test chat" }).getByRole("button", { name: "Rename" }).click();
    const titleInput = sidebar.getByRole("textbox", { name: "Chat title" });
    await expect(titleInput).toBeFocused();
    await titleInput.fill("Aborted");
    await titleInput.press("Escape");
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);

    await sidebar.getByRole("button", { name: "Chat actions for Test chat" }).click();
    await page.getByRole("dialog", { name: "Actions for Test chat" }).getByRole("button", { name: "Rename" }).click();
    await titleInput.fill("Q4 Planning");
    await titleInput.press("Enter");
    await expect(sidebar.getByRole("button", { name: /^Q4 Planning/ })).toBeVisible();
    await expect.poll(() => calls.find((c) => c.method === "PATCH")).toMatchObject({
      method: "PATCH",
      path: "/api/w/ws1/chat/sessions/s1",
      body: { title: "Q4 Planning" },
    });

    // Delete: asks first (says deleted in your agent too), Cancel sends nothing, Delete sends DELETE and selects next chat.
    await sidebar.getByRole("button", { name: "Chat actions for Q4 Planning" }).click();
    const dialog = page.getByRole("dialog", { name: "Actions for Q4 Planning" });
    await dialog.getByRole("button", { name: "Delete" }).click();
    await expect(dialog.getByText(/deletes the chat in your agent too/)).toBeVisible();
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    await dialog.getByRole("button", { name: "Delete" }).click();

    await expect.poll(() => calls.find((c) => c.method === "DELETE")).toMatchObject({
      method: "DELETE",
      path: "/api/w/ws1/chat/sessions/s1",
    });
    await expect(sidebar.getByRole("button", { name: /^Q4 Planning/ })).toHaveCount(0);
    await expect(sidebar.locator(".chat-row.active")).toContainText("Backup chat");
  });

  test("live reasoning is collapsed by default and expands; sending while streaming queues and Cancel clears the queue", async ({ page }) => {
    const calls = await stubApi(page, [], { agent: true, parity: true });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/chat");
    const composer = page.getByRole("combobox", { name: "Message your agent" });
    await expect(composer).toBeVisible();

    await pushStream(page, "turn.started", { sessionId: "s1" });
    await pushStream(page, "turn.reasoning", { sessionId: "s1", text: "Checking calendar availability for Friday." });

    const thinkingBtn = page.getByRole("button", { name: "Thinking" });
    await expect(thinkingBtn).toBeVisible();
    await expect(thinkingBtn).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByText("Checking calendar availability for Friday.")).toBeHidden();

    // Streamed reply begins: reasoning label switches from "Thinking" to "Thought"; expanding shows reasoning text.
    await pushStream(page, "turn.delta", { sessionId: "s1", text: "Friday afternoon looks open." });
    const thoughtBtn = page.getByRole("button", { name: "Thought" });
    await expect(thoughtBtn).toBeVisible();
    await thoughtBtn.click();
    await expect(thoughtBtn).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByText("Checking calendar availability for Friday.")).toBeVisible();
    await expect(page.getByText("Friday afternoon looks open.")).toBeVisible();

    // While streaming, send button becomes Queue alongside Stop; submitting queues instead of sending a turn.
    await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
    await composer.fill("Also check Monday morning");
    await page.getByRole("button", { name: "Queue" }).click();
    await expect(composer).toHaveValue("");
    await expect(page.getByText("Queued: Also check Monday morning")).toBeVisible();
    expect(calls.filter((c) => c.path.endsWith("/turns"))).toHaveLength(0);
    await expect.poll(() => calls.filter((c) => c.path.endsWith("/queue")).length).toBe(1);
    expect(calls.find((c) => c.path.endsWith("/queue"))).toMatchObject({
      method: "POST",
      path: "/api/w/ws1/chat/sessions/s1/queue",
      body: { text: "Also check Monday morning" },
    });

    // Second queue replaces the first; Cancel sends an empty queue and removes the note.
    await composer.fill("Actually check Tuesday instead");
    await page.getByRole("button", { name: "Queue" }).click();
    await expect(page.getByText("Queued: Actually check Tuesday instead")).toBeVisible();
    await expect(page.getByText("Queued: Also check Monday morning")).toHaveCount(0);

    // Queue once more to verify Cancel clears it, and another queue clears when the next turn starts.
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByText(/Queued:/)).toHaveCount(0);
    await expect.poll(() => calls.filter((c) => c.path.endsWith("/queue")).at(-1)?.body).toEqual({ text: "" });

    await composer.fill("Follow up next");
    await page.getByRole("button", { name: "Queue" }).click();
    await expect(page.getByText("Queued: Follow up next")).toBeVisible();
    await pushStream(page, "turn.ended", { sessionId: "s1", status: "ok" });
    await pushStream(page, "turn.started", { sessionId: "s1" });
    await expect(page.getByText(/Queued:/)).toHaveCount(0);
  });

  test("Settings Calendar card saves the OAuth client without showing the secret again, and Connect navigates to redirectUrl", async ({ page }) => {
    const calls = await stubApi(page, [], {
      calendar: {
        client: { configured: false, clientId: null, redirectUri: "http://127.0.0.1:5173/api/oauth/google/callback" },
        accounts: [],
        startRedirectUrl: "/inbox?view=all",
      },
    });
    await page.goto("/settings");
    const cal = page.locator("[data-slot='card-title']").filter({ hasText: /^Calendar$/ }).locator("xpath=ancestor::*[@data-slot='card'][1]");
    await expect(cal).toBeVisible();
    await cal.getByRole("button", { name: "Connect Google Calendar" }).click(); // the form waits until asked for
    await expect(cal).toContainText("http://127.0.0.1:5173/api/oauth/google/callback");
    await expect(cal.getByRole("button", { name: "Copy authorized redirect uri" })).toBeVisible();
    await expect(cal.getByLabel("Client secret")).toHaveAttribute("type", "password");

    await cal.getByLabel("Client ID").fill("1234567890.apps.googleusercontent.com");
    await cal.getByLabel("Client secret").fill("super-secret-value");
    await cal.getByRole("button", { name: "Save client" }).click();

    await expect(cal.getByRole("button", { name: "Connect Google Calendar" })).toBeVisible();
    await expect(cal).not.toContainText("super-secret-value");
    await expect(cal.getByRole("button", { name: "Change client" })).toBeVisible();
    await expect(cal.locator("input")).toHaveCount(0);
    expect(calls.find((c) => c.path.endsWith("/integrations/google/client"))).toMatchObject({
      method: "PUT",
      body: { client_id: "1234567890.apps.googleusercontent.com", client_secret: "super-secret-value" },
    });

    // Change client reopens the form without the old secret.
    await cal.getByRole("button", { name: "Change client" }).click();
    await expect(cal.getByLabel("Client ID")).toHaveValue("1234567890.apps.googleusercontent.com");
    await expect(cal.getByLabel("Client secret")).toHaveValue("");
    await cal.getByRole("button", { name: "Cancel" }).click();

    // Connect calls POST start and navigates to the returned URL.
    await cal.getByRole("button", { name: "Connect Google Calendar" }).click();
    await expect(page).toHaveURL(/\/inbox\?view=all/);
    expect(calls.some((c) => c.method === "POST" && c.path.endsWith("/integrations/google/start"))).toBe(true);
  });

  test("Settings Calendar card manages connected accounts, calendars, reauth status, and Disconnect", async ({ page }) => {
    const calls = await stubApi(page, [], {
      calendar: {
        client: { configured: true, clientId: "1234567890.apps.googleusercontent.com" },
        accounts: [
          { id: "acc1", provider: "google", email: "owner@example.com", status: "ok", lastError: null, calendars: ["cal_main"] },
          { id: "acc2", provider: "google", email: "expired@example.com", status: "reauth_required", lastError: null, calendars: ["primary"] },
          { id: "acc3", provider: "google", email: "broken@example.com", status: "error", lastError: "Google returned 503", calendars: ["primary"] },
        ],
        calendars: {
          acc1: [
            { id: "cal_main", summary: "Main calendar", primary: true },
            { id: "cal_team", summary: "Team events", primary: false },
          ],
        },
      },
    });
    const dialogs: string[] = [];
    page.on("dialog", (d) => { dialogs.push(d.message()); void d.dismiss(); });

    await page.goto("/settings");
    const cal = page.locator("[data-slot='card-title']").filter({ hasText: /^Calendar$/ }).locator("xpath=ancestor::*[@data-slot='card'][1]");
    await expect(cal).toContainText("owner@example.com");
    await expect(cal).toContainText("Google needs you to sign in again");
    await expect(cal.getByRole("button", { name: "Reconnect" })).toBeVisible();
    await expect(cal).toContainText("Google returned 503");

    // At least one calendar must stay on: the only enabled switch starts disabled.
    const mainSwitch = cal.getByRole("switch", { name: "Main calendar" });
    const teamSwitch = cal.getByRole("switch", { name: "Team events" });
    await expect(mainSwitch).toBeChecked();
    await expect(mainSwitch).toBeDisabled();
    await expect(teamSwitch).not.toBeChecked();

    await teamSwitch.click();
    await expect.poll(() => calls.find((c) => c.method === "PUT" && c.path.endsWith("/integrations/acc1/calendars"))?.body).toEqual({
      calendars: ["cal_main", "cal_team"],
    });
    await expect(teamSwitch).toBeChecked();
    await expect(mainSwitch).toBeEnabled();

    // Disconnect asks first, in a card grown from the button (no browser dialog): cancelling sends nothing.
    const ask = cal.getByRole("alertdialog", { name: "Disconnect" });
    await cal.getByRole("button", { name: "Disconnect" }).first().click();
    await expect(ask).toContainText("Disconnect Google Calendar? Dayline stops reading it; nothing in Google changes.");
    await ask.getByRole("button", { name: "Cancel" }).click();
    await expect(ask).toBeHidden();
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    expect(dialogs).toHaveLength(0);

    await cal.getByRole("button", { name: "Disconnect" }).first().click();
    await ask.getByRole("button", { name: "Disconnect" }).click();
    await expect.poll(() => calls.find((c) => c.method === "DELETE" && c.path.endsWith("/integrations/acc1"))).toBeTruthy();
    await expect(cal).not.toContainText("owner@example.com");
  });

  test("Settings shows one-time callback alerts for ?calendar=connected and ?calendar=error and removes the query param", async ({ page }) => {
    await stubApi(page, [], {
      calendar: { client: { configured: true, clientId: "1234567890.apps.googleusercontent.com" }, accounts: [] },
    });
    await page.goto("/settings?calendar=connected");
    const cal = page.locator("[data-slot='card-title']").filter({ hasText: /^Calendar$/ }).locator("xpath=ancestor::*[@data-slot='card'][1]");
    await expect(cal.getByRole("status")).toContainText("Google Calendar connected.");
    await expect(page).toHaveURL(/\/settings$/);

    await page.goto("/settings?calendar=error&reason=Access%20denied");
    await expect(cal.getByRole("alert")).toContainText("Access denied");
    await expect(page).toHaveURL(/\/settings$/);
  });

  test("Today Agenda shows events that open their meeting page, a linked briefing card, and Calendar in the rail (ADR-045)", async ({ page }) => {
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
      location: "Room 4B",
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
      calendar: {
        client: { configured: true, clientId: "1234567890.apps.googleusercontent.com" },
        accounts: [{ id: "acc1", provider: "google", email: "owner@example.com", status: "ok", lastError: null, calendars: ["primary"] }],
        events: [ev1, ev2],
      },
    });
    await page.goto("/");

    const nav = page.getByRole("navigation", { name: "Main" });
    await expect(nav.getByRole("link", { name: "Calendar" })).toHaveCount(1);

    const agenda = page.locator("section[aria-labelledby='agenda']");
    await expect(agenda).toBeVisible();
    await expect(agenda).toContainText("Northwind quarterly review");
    await expect(agenda).toContainText("Room 4B");
    await expect(agenda).toContainText("10:00");
    await expect(agenda).toContainText("11:00");
    await expect(agenda).toContainText("All day");
    await expect(agenda).toContainText("Company offsite");
    await expect(agenda.getByRole("link", { name: "Northwind quarterly review", exact: true })).toHaveAttribute("href", /^\/calendar\?event=google(%3A|:)acc1(%3A|:)primary(%3A|:)ev1$/);
    const link = agenda.getByRole("link", { name: "Briefing: Northwind quarterly review" });
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute("href", "/inbox?view=all&card=b1");
  });

  test("Today Agenda shows reconnect alert when an account is unavailable, never an empty day", async ({ page }) => {
    await stubApi(page, [], {
      calendar: {
        client: { configured: true, clientId: "1234567890.apps.googleusercontent.com" },
        accounts: [{ id: "acc1", provider: "google", email: "owner@example.com", status: "reauth_required", lastError: null, calendars: ["primary"] }],
        events: [],
        unavailable: [{ account: "acc1", email: "owner@example.com", reason: "reauth_required", message: "Token expired" }],
      },
    });
    await page.goto("/");
    const agenda = page.locator("section[aria-labelledby='agenda']");
    await expect(agenda.getByRole("status")).toContainText("Reconnect Google Calendar to see your agenda");
    await expect(agenda.getByRole("link", { name: "Reconnect Google Calendar" })).toHaveAttribute("href", "/settings");
    await expect(agenda).not.toContainText("Nothing on your calendar today.");
  });

  test("Today Agenda shows calm empty line when connected with no events, and hides everywhere when module is off", async ({ page }) => {
    await stubApi(page, [], {
      calendar: {
        client: { configured: true, clientId: "1234567890.apps.googleusercontent.com" },
        accounts: [{ id: "acc1", provider: "google", email: "owner@example.com", status: "ok", lastError: null, calendars: ["primary"] }],
        events: [],
        unavailable: [],
      },
    });
    await page.goto("/");
    await expect(page.locator("section[aria-labelledby='agenda']")).toContainText("Nothing on your calendar today.");

    // Module off: neither Settings Calendar card nor Today Agenda appears.
    const calls = await stubApi(page, [], {
      off: ["calendar"],
      calendar: {
        client: { configured: true, clientId: "1234567890.apps.googleusercontent.com" },
        accounts: [{ id: "acc1", provider: "google", email: "owner@example.com", status: "ok", lastError: null, calendars: ["primary"] }],
        events: [],
      },
    });
    await page.goto("/settings");
    await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
    await expect(page.locator("[data-slot='card-title']").filter({ hasText: /^Calendar$/ })).toHaveCount(0);

    await page.goto("/");
    await expect(page.getByText("Nothing waiting on you today.")).toBeVisible();
    await expect(page.locator("section[aria-labelledby='agenda']")).toHaveCount(0);
    expect(calls.some((c) => c.path.endsWith("/ops/calendar_list_events"))).toBe(false);
  });
});
