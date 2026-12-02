import { expect, test, type Page } from "@playwright/test";
import { card, pushStream, stubApi } from "./stub-api";
import { company, deal, person } from "./stub-crm";

const acme = company({ id: "co1", name: "Acme" });
const renewal = deal({ id: "d1", title: "Acme renewal", stage: "proposal", amount: "12000.00", amountValue: 12000, currency: "USD", companyId: "co1", companyName: "Acme" });
const euro = deal({ id: "d2", title: "Berlin pilot", stage: "lead", amount: "5000.00", amountValue: 5000, currency: "EUR" });

test("a new deal with a new company from + New opens its record", async ({ page }) => {
  const calls = await stubApi(page, [], { crm: { deals: [renewal], companies: [acme] } });
  await page.goto("/crm");
  await page.locator(".page-head .new").getByRole("button").first().click();
  const form = page.getByRole("dialog", { name: "New deal" });
  await form.getByLabel("Title").fill("Globex onboarding");
  await form.getByLabel("Amount").fill("8000");
  await form.getByLabel("Company").fill("Globex");
  await form.getByRole("button", { name: "Add deal" }).click();
  await expect(page).toHaveURL(/\/crm\?tab=deals&record=deal%3Adl_new/);
  await expect(page.getByRole("heading", { name: "Globex onboarding" })).toBeVisible();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/crm_deal_create"))?.body).toMatchObject({ title: "Globex onboarding", amount: "8000", currency: "USD", company_name: "Globex" });
});

test("CRM's pill makes what the tab shows: + New company adds a company and opens it; a taken domain offers the one that has it (founder, 2026-11-30)", async ({ page }) => {
  const calls = await stubApi(page, [], { crm: { deals: [renewal], companies: [company({ id: "co1", name: "Acme", domain: "acme.com" })] } });
  await page.goto("/crm?tab=companies");
  const pill = page.locator(".page-head .new").getByRole("button").first();
  await expect(pill).toHaveAccessibleName("New company");
  await pill.click();
  const form = page.getByRole("dialog", { name: "New company" });
  await form.getByLabel("Name").fill("Acme two");
  await form.getByLabel("Domain").fill("acme.com");
  await form.getByRole("button", { name: "Add company" }).click();
  await form.getByRole("button", { name: "Open it" }).click();
  await expect(page).toHaveURL(/record=company%3Aco1/);
  await pill.click();
  await form.getByLabel("Domain").fill("globex.com");
  await form.getByLabel("Name").fill("Globex");
  await form.getByRole("button", { name: "Add company" }).click();
  await expect(page).toHaveURL(/record=company%3Aco_new/);
  await expect(page.getByRole("heading", { name: "Globex" })).toBeVisible();
  expect(calls.filter((c) => c.path.endsWith("/crm_company_create")).at(-1)?.body).toMatchObject({ name: "Globex", domain: "globex.com" });
  // The other tabs name theirs.
  await page.getByRole("tab", { name: "People" }).click();
  await expect(page.locator(".page-head .new").getByRole("button").first()).toHaveAccessibleName("New person");
});

test("every create offers Undo, which sends the matching delete with the version the create returned (founder, 2026-11-30)", async ({ page }) => {
  test.setTimeout(60_000); // three creates and three undos, on three pages
  const calls = await stubApi(page, [], { crm: { deals: [renewal], companies: [acme] } });
  const undo = async () => { await page.getByRole("button", { name: "Undo", exact: true }).click(); await expect(page.getByText("Moved to trash")).toBeVisible(); };
  // A task, from quick add on Tasks.
  await page.goto("/tasks");
  await page.getByPlaceholder("Add a task").fill("Call Dana");
  await page.getByPlaceholder("Add a task").press("Enter");
  await expect(page.getByText("Task added")).toBeVisible();
  await undo();
  expect(calls.find((c) => c.path.endsWith("/ops/tasks_delete"))?.body).toMatchObject({ task_id: "t_new", expected_version: 1 });
  // A note, from the pill on Notes.
  await page.goto("/notes");
  await page.getByRole("button", { name: "New note", exact: true }).click();
  await page.getByRole("dialog", { name: "New note" }).getByLabel("Title").fill("Kickoff");
  await page.getByRole("dialog", { name: "New note" }).getByRole("button", { name: "Add note" }).click();
  await undo();
  expect(calls.find((c) => c.path.endsWith("/ops/notes_delete"))?.body).toMatchObject({ note_id: "n_new", expected_version: 1 });
  // A person, from the pill on CRM › People.
  await page.goto("/crm?tab=people");
  await page.getByRole("button", { name: "New person", exact: true }).click();
  await page.getByRole("dialog", { name: "New person" }).getByLabel("Name").fill("Lena Park");
  await page.getByRole("dialog", { name: "New person" }).getByRole("button", { name: "Add person" }).click();
  await undo();
  expect(calls.find((c) => c.path.endsWith("/crm_delete"))?.body).toMatchObject({ ref: expect.stringMatching(/^crm:person:pe_new/), expected_version: 1 });
});

test("New project is one card in two steps, creates nothing until the details are saved, and Undo removes it (founder, 2026-11-30)", async ({ page }) => {
  const calls = await stubApi(page, []);
  await page.goto("/projects");
  await page.getByRole("button", { name: "New project", exact: true }).click();
  const step1 = page.getByRole("dialog", { name: "New project", exact: true });
  await step1.getByLabel("Project name").fill("Website relaunch");
  // One card on every frame from the name to the details: never two different steps at once.
  const counts = await page.evaluate(async () => {
    document.querySelector<HTMLButtonElement>(".new-card--name:not([inert]) button[type=submit]")!.click();
    const out: number[] = [];
    for (let i = 0; i < 30; i++) { await new Promise(requestAnimationFrame); out.push(new Set([...document.querySelectorAll(".dl-morph-card:not([inert])")].map((e) => e.getAttribute("aria-label"))).size); }
    return out;
  });
  expect(Math.max(...counts)).toBeLessThanOrEqual(1); // FluidKit's flying copy of the same card is not a second card
  const step2 = page.getByRole("dialog", { name: "New project: details" });
  await expect(step2).toBeVisible();
  expect(calls.some((c) => c.path.endsWith("/projects_create"))).toBe(false); // Q2: nothing exists yet
  await expect(step2.getByLabel("Project name")).toHaveValue("Website relaunch");
  await step2.getByLabel("Target").fill("2027-03-01");
  await step2.getByLabel("First phases, one per line").fill("Kickoff\nDesign");
  await step2.getByRole("button", { name: "Create project" }).click();
  await expect(page).toHaveURL(/project=pr_new/);
  expect(calls.filter((c) => c.path.endsWith("/projects_create"))).toHaveLength(1);
  expect(calls.find((c) => c.path.endsWith("/projects_create"))?.body).toMatchObject({ name: "Website relaunch", status: "active", target_date: "2027-03-01", milestones: [{ title: "Kickoff" }, { title: "Design" }] });
  await expect(page.locator("[data-widget=project-tiles]")).toContainText("Kickoff");
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByText("Moved to trash")).toBeVisible();
  expect(calls.find((c) => c.path.endsWith("/projects_delete"))?.body).toMatchObject({ project_id: expect.stringMatching(/^pr_new/), expected_version: 1 });
});

test("New invoice takes bill-to and currency, then lines with a subtotal, and creates one draft; Undo deletes it (founder, 2026-11-30)", async ({ page }) => {
  const calls = await stubApi(page, []);
  await page.goto("/finance");
  await page.getByRole("button", { name: "New invoice", exact: true }).click();
  const step1 = page.getByRole("dialog", { name: "New invoice", exact: true });
  await step1.getByLabel("Bill to").fill("Northwind");
  await expect(step1.getByLabel("Currency")).toHaveValue("USD"); // USD for everything (founder, 2026-11-30)
  await step1.getByLabel("Currency").fill("cad");
  await step1.getByRole("button", { name: "Next" }).click();
  const step2 = page.getByRole("dialog", { name: "New invoice: details" });
  await step2.getByLabel("Line 1 description").fill("Discovery workshop");
  await step2.getByLabel("Line 1 quantity").fill("2");
  await step2.getByLabel("Line 1 price").fill("600");
  await expect(step2).toContainText("1,200.00");
  await step2.getByLabel("Tax %").fill("13");
  expect(calls.some((c) => c.path.endsWith("/finance_invoice_create"))).toBe(false);
  await step2.getByRole("button", { name: "Create draft" }).click();
  await expect(page).toHaveURL(/invoice=inv_new/);
  expect(calls.find((c) => c.path.endsWith("/finance_invoice_create"))?.body).toMatchObject({ bill_to: "Northwind", currency: "CAD", tax_rate: "0.13", lines: [{ description: "Discovery workshop", quantity: "2", unit_price: "600" }] });
  await expect(page.locator("[data-widget=invoice-tiles]")).toContainText("1,200.00");
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByText("Removed", { exact: true })).toBeVisible();
  expect(calls.find((c) => c.path.endsWith("/finance_invoice_delete"))?.body).toMatchObject({ invoice_id: expect.stringMatching(/^inv_new/), expected_version: 1 });

  // The next invoice starts on USD again, not on the CAD just used.
  await page.getByRole("button", { name: "New invoice", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "New invoice", exact: true }).getByLabel("Currency")).toHaveValue("USD");
});

test("a deal moves stage from its row", async ({ page }) => {
  const calls = await stubApi(page, [], { crm: { deals: [renewal], companies: [acme] } });
  await page.goto("/crm");
  await page.getByRole("button", { name: "Stage: Proposal. Move Acme renewal" }).click();
  await page.getByRole("button", { name: "Negotiation" }).click();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/crm_deal_update"))?.body).toMatchObject({ deal_id: "d1", expected_version: 1, stage: "negotiation" });
  // The same toast and Undo as the stepper and the Board (spec 2026-12-02 §1.6).
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => calls.filter((c) => c.path.endsWith("/crm_deal_update")).map((c) => (c.body as { stage?: string }).stage)).toEqual(["negotiation", "proposal"]);
});

// Spec 2026-12-02 §3d: on a phone the stepper rests on a step's edge at every stage; no step is cut at the left.
test("the stage stepper never cuts a step at its left edge on a phone", async ({ page }, info) => {
  test.skip(info.project.name !== "phone", "the stepper scrolls on a phone");
  for (const stage of ["lead", "qualified", "proposal", "negotiation", "won"] as const) {
    await stubApi(page, [], { crm: { deals: [deal({ id: "d9", title: "Acme renewal", stage })] } });
    await page.goto("/crm?tab=deals&record=deal:d9");
    const track = page.locator(".dl-stepper").first();
    await expect(track).toBeVisible();
    await page.waitForTimeout(150);
    const cut = await track.evaluate((el) => {
      const left = el.getBoundingClientRect().left;
      return [...el.querySelectorAll("li")].some((li) => { const r = li.getBoundingClientRect(); return r.left < left - 1 && r.right > left + 1; });
    });
    expect(cut, stage).toBe(false);
  }
});

// Spec 2026-12-02 §1: a delete says so with Undo; a removed activity comes back; a link to a trashed record offers Restore.
test("deleting a record, removing a logged call and opening a trashed record each offer the way back", async ({ page }) => {
  const dana = person({ id: "pe1", name: "Dana Reyes" });
  const calls = await stubApi(page, [], { crm: { people: [dana], timeline: { "crm:person:pe1": [{ ref: "crm:activity:a1", type: "crm:activity", title: "Talked rollout.", summary: null, at: "2026-11-20T15:00:00.000Z", via: [], activityKind: "call" }] } } });
  await page.goto("/crm?tab=people&record=person:pe1");
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.getByText("Talked rollout.")).toBeVisible();
  await timeline.getByRole("button", { name: /Remove/ }).first().click();
  await expect(page.getByText("Call removed")).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/crm_log_activity"))?.body).toMatchObject({ about: "crm:person:pe1", kind: "call", summary: "Talked rollout.", occurred_at: "2026-11-20T15:00:00.000Z" });
  await expect(timeline.getByText("Talked rollout.")).toBeVisible();
  // Delete: the confirm card, then the toast with Undo, which restores with the version the delete returned.
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText('"Dana Reyes" moved to trash')).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/crm_restore"))?.body).toMatchObject({ ref: "crm:person:pe1", expected_version: 2 });
  // Trashed again, then opened from a link: Restore brings it back.
  await expect(page.getByText("Restored").first()).toBeVisible();
  await page.goto("/crm?tab=people&record=person:pe1");
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText('"Dana Reyes" moved to trash')).toBeVisible();
  await page.goto("/crm?tab=people&record=person:pe1");
  await expect(page.getByText('"Dana Reyes" is in trash.')).toBeVisible();
  await page.getByRole("button", { name: "Restore" }).click();
  await expect.poll(() => calls.filter((c) => c.path.endsWith("/crm_restore")).length).toBe(2);
});

test("a next step is added from the record, shows on the timeline, and is completed from its check", async ({ page }) => {
  const calls = await stubApi(page, [], { crm: { deals: [renewal], companies: [acme] } });
  await page.goto("/crm?tab=deals&record=deal:d1");
  await page.getByRole("button", { name: "Add next step" }).click();
  const step = page.getByRole("region", { name: "Next step" });
  await step.getByLabel("Task").fill("Send the renewal quote");
  await step.getByRole("button", { name: "Add next step" }).click();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/tasks_create"))?.body).toMatchObject({ title: "Send the renewal quote", links: [{ ref: "crm:deal:d1", kind: "about" }] });
  await expect(page.getByRole("region", { name: "Timeline" }).getByText("Send the renewal quote")).toBeVisible();
  await page.getByRole("checkbox", { name: 'Complete "Send the renewal quote"' }).click();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/tasks_update"))?.body).toMatchObject({ status: "done", expected_version: 1 });
  await expect(page.getByRole("button", { name: "Add next step" })).toBeVisible();
});

test("a card about a deal opens the deal, and the Assistant knows which one", async ({ page, isMobile }) => {
  test.skip(isMobile, "the Assistant column is the desktop layout");
  await stubApi(page, [card({ id: "c1", kind: "followup", title: "Chase the Acme renewal", links: [{ ref: "crm:deal:d1", kind: "about", meta: { title: "Acme renewal" } }] as never })], { agent: true, crm: { deals: [renewal], companies: [acme] } });
  await page.goto("/inbox?view=all&card=c1");
  await page.getByRole("link", { name: /Acme renewal/ }).first().click();
  await expect(page).toHaveURL(/\/crm\?tab=deals&record=deal%3Ad1/);
  await expect(page.getByRole("heading", { name: "Acme renewal" })).toBeVisible();
  await page.locator("button[aria-controls=assistant-drawer]:visible").click();
  await expect(page.locator("#assistant-drawer").getByText("Looking at: Acme renewal")).toBeVisible();
});

test("the Deals tab shows the live pipeline per currency, and saves it as a dashboard", async ({ page }) => {
  const calls = await stubApi(page, [], { crm: { deals: [renewal, euro], companies: [acme] } });
  await page.goto("/crm");
  const pipe = page.getByRole("region", { name: "Pipeline" });
  // Open value is money in its own currency, never summed across currencies (it was a raw "12000.00").
  await expect(pipe.getByText("$12,000.00")).toBeVisible();
  await expect(pipe.getByText("€5,000.00")).toBeVisible();
  // A stage move updates the live pipeline without leaving the tab.
  await expect(pipe).toContainText(/Won in 90 days\s*0(?!\d)/);
  await page.getByRole("button", { name: "Stage: Proposal. Move Acme renewal" }).click();
  await page.getByRole("button", { name: "Won" }).click();
  await expect(pipe).toContainText(/Won in 90 days\s*1(?!\d)/);
  await page.getByRole("button", { name: "Save as dashboard" }).click();
  await expect(page).toHaveURL(/\/views\?view=v_new/);
  expect(calls.find((c) => c.path.endsWith("/views_create"))?.body).toMatchObject({ title: "Pipeline" });
  // The saved dashboard opens by id and renders the same live data.
  await expect(page.getByText("€5,000.00").first()).toBeVisible();
});

test("Link item adds a note to the record's timeline, and a meeting opens its page in Dayline", async ({ page }) => {
  const calls = await stubApi(page, [], {
    search: [{ ref: "notes:note:n9", title: "Pricing call notes", snippet: null, updatedAt: new Date().toISOString(), module: "notes" }],
    crm: {
      deals: [renewal], companies: [acme], titles: { "notes:note:n9": "Pricing call notes" },
      timeline: { "crm:deal:d1": [
        { ref: "calendar:event:google:a:c:e1", type: "calendar:event", title: "Renewal review", summary: null, at: new Date().toISOString(), via: [], start: new Date().toISOString(), url: "https://calendar.example/e1" },
        { ref: "calendar:event:google:a:c:e2", type: "calendar:event", title: "Internal prep", summary: null, at: new Date().toISOString(), via: [], start: new Date().toISOString() },
      ] },
    },
  });
  await page.goto("/crm?tab=deals&record=deal:d1");
  await page.getByRole("button", { name: "Link item" }).click();
  await page.getByRole("textbox", { name: /Search tasks, people and deals|Search tasks, notes/ }).fill("pricing");
  await page.getByRole("button", { name: /Pricing call notes/ }).click();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/workspace_link"))?.body).toMatchObject({ from: "crm:deal:d1", to: "notes:note:n9" });
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline.getByText("Pricing call notes")).toBeVisible();
  // A linked meeting opens its own page in Dayline (ADR-045), with or without a Google link.
  await timeline.getByRole("button", { name: /Renewal review/ }).click();
  await timeline.getByRole("button", { name: /Internal prep/ }).click();
  await expect(timeline.getByRole("button", { name: "Open event" })).toHaveCount(2);
  await timeline.getByRole("button", { name: "Open event" }).first().click();
  await expect.poll(() => page.url()).toContain("/calendar?event=");
});

test("with Tasks off, a record has no next step", async ({ page }) => {
  await stubApi(page, [], { off: ["tasks"], crm: { deals: [renewal], companies: [acme], tasksOff: true } });
  await page.goto("/crm?tab=deals&record=deal:d1");
  await expect(page.getByRole("heading", { name: "Acme renewal" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Next step" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Pipeline" }).getByText("No next step")).toHaveCount(0);
});

test("on a phone, a deal link lands on the record, not on the pipeline", async ({ page, isMobile }) => {
  test.skip(!isMobile, "the narrow layout");
  await stubApi(page, [], { crm: { deals: [renewal, euro], companies: [acme] } });
  await page.goto("/crm?tab=deals&record=deal:d1");
  await expect(page.locator(".crm .detail-wrap").getByRole("heading", { name: "Acme renewal" })).toBeInViewport();
  await expect(page.getByRole("region", { name: "Pipeline" })).toBeHidden();
});

test("people and companies list on their tabs, and a company shows its people", async ({ page }) => {
  await stubApi(page, [], { crm: { companies: [acme], people: [person({ id: "p1", name: "Dana Rivers", jobTitle: "COO", companyId: "co1", companyName: "Acme" })] } });
  await page.goto("/crm?tab=people");
  await expect(page.getByRole("button", { name: /Dana Rivers/ })).toBeVisible();
  await page.goto("/crm?tab=companies&record=company:co1");
  await expect(page.getByRole("region", { name: "People" }).getByText("Dana Rivers")).toBeVisible();
});

test("a next step completed elsewhere, and Tasks turned off, update an open deal live", async ({ page }) => {
  const off: string[] = [];
  const withStep = { ...renewal, nextStep: { ref: "tasks:task:t7", title: "Call Dana", dueAt: null, dueAllDay: false, version: 3 } };
  await stubApi(page, [], { off, crm: { deals: [withStep], companies: [acme] } });
  await page.goto("/crm?tab=deals&record=deal:d1");
  const step = page.getByRole("region", { name: "Next step" });
  await expect(step.getByText("Call Dana")).toBeVisible();
  // Another tab (or the agent) completes it: the record refreshes from the live event alone.
  await page.evaluate(() => fetch("/api/w/ws1/ops/tasks_update", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ task_id: "t7", expected_version: 3, status: "done" }) }));
  await pushStream(page, "entity.changed", { module: "tasks", ref: "tasks:task:t7", verb: "tasks.task.completed" });
  await expect(step.getByRole("button", { name: "Add next step" })).toBeVisible();
  // Tasks is switched off in Settings elsewhere: the Next step section goes.
  off.push("tasks");
  await pushStream(page, "modules.changed", {});
  await expect(page.getByRole("region", { name: "Next step" })).toHaveCount(0);
});

test("an archived card on the timeline unfolds with its summary", async ({ page }) => {
  await stubApi(page, [], { crm: {
    deals: [renewal], companies: [acme],
    timeline: { "crm:deal:d1": [{ ref: "inbox:card:old1", type: "inbox:card", title: "Quote sent", summary: null, at: new Date().toISOString(), via: [], state: "archived" }] },
    contexts: { "inbox:card:old1": { title: "Quote sent", summary: "Sent the 2027 quote to Dana." } },
  } });
  await page.goto("/crm?tab=deals&record=deal:d1");
  const timeline = page.getByRole("region", { name: "Timeline" });
  await timeline.getByRole("button", { name: /Quote sent/ }).click();
  await expect(timeline.getByText("Sent the 2027 quote to Dana.")).toBeVisible();
});

test("on a phone, the Deals list reads and moves a deal", async ({ page, isMobile }) => {
  test.skip(!isMobile, "the narrow layout");
  await stubApi(page, [], { crm: { deals: [renewal, euro], companies: [acme] } });
  await page.goto("/crm");
  await page.getByRole("button", { name: "Pipeline" }).click(); // fold it so the list is in view
  const row = page.getByRole("button", { name: /Acme renewal/ }).first();
  await row.scrollIntoViewIfNeeded();
  await expect(row).toBeInViewport();
  await expect(page.getByRole("button", { name: "Stage: Proposal. Move Acme renewal" })).toBeInViewport();
});

test("a link to a deal brings its record into view below the pipeline (Haiku QA Lena)", async ({ page, isMobile }) => {
  test.skip(isMobile, "the phone hides the pipeline while a record is open");
  await stubApi(page, [card({ id: "c1", kind: "followup", title: "Chase the Acme renewal", links: [{ ref: "crm:deal:d1", kind: "about", meta: { title: "Acme renewal" } }] as never })], { crm: { deals: [renewal, euro], companies: [acme] } });
  await page.setViewportSize({ width: 1280, height: 420 });
  await page.goto("/inbox?view=all&card=c1");
  await page.getByRole("link", { name: /Acme renewal/ }).first().click();
  await expect(page).toHaveURL(/record=deal%3Ad1/);
  // The pipeline loads after the record and grows above it: the record must still be in view after that.
  await expect(page.getByText("Open value by stage")).toBeAttached();
  await page.waitForTimeout(800);
  await expect(page.locator(".crm .detail-wrap").getByRole("heading", { name: "Acme renewal" })).toBeInViewport();
});

test("an empty pipeline says so once, with no green tick for deals that don't exist (unslop review)", async ({ page }) => {
  await stubApi(page, [], { crm: {} });
  await page.goto("/crm");
  const pipeline = page.getByRole("region", { name: "Pipeline" });
  await expect(pipeline.getByText(/No open deals\./)).toBeVisible();
  await expect(pipeline.getByText("Every open deal has one")).toHaveCount(0);
});

// The Deals board (spec 2026-12-01 §3.1, K3): drag to Lost moves the deal at once, the card asks why, Undo puts it back.
/** The pipeline above the board loads a moment later and moves it down: a drop counts where the pointer is, so wait for it. */
const boardStill = async (page: Page) => {
  await page.waitForFunction(() => {
  const w = window as unknown as { __y?: number; __n?: number };
  const y = document.querySelector(".dl-board")?.getBoundingClientRect().top ?? -1;
  w.__n = y >= 0 && y === w.__y && document.querySelector(".crm-pipeline-wrap [data-widget]") ? (w.__n ?? 0) + 1 : 0;
  w.__y = y;
  return w.__n > 3;
  }, undefined, { polling: 100 });
  await page.locator(".dl-board").evaluate((e) => e.scrollIntoView({ block: "center", behavior: "instant" }));
};

test("dropping a card on Lost moves it, shows the reason chips on that card, and Undo puts it back", async ({ page }, info) => {
  test.skip(info.project.name === "phone", "the board needs 760 px of list; a phone moves deals with the stage stepper");
  const calls = await stubApi(page, [], { crm: { deals: [renewal, euro], companies: [acme] } });
  await page.addInitScript(() => localStorage.setItem("dayline.crm.dealView", "board"));
  await page.goto("/crm");
  const proposal = page.getByRole("region", { name: "Proposal" });
  const card = proposal.locator("[data-deal='d1']");
  await expect(card).toBeVisible();
  await boardStill(page);
  const from = (await card.boundingBox())!;
  const lost = (await page.locator("[data-drop='lost']").boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(from.x + from.width / 2 + ((lost.x + lost.width / 2) - (from.x + from.width / 2)) * i / 12, from.y + from.height / 2 + ((lost.y + 40) - (from.y + from.height / 2)) * i / 12);
  await page.mouse.up();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/crm_deal_update"))?.body).toMatchObject({ deal_id: "d1", stage: "lost" });
  const chips = page.getByRole("group", { name: "Why was Acme renewal lost?" });
  await expect(chips).toBeVisible();
  await expect(chips.getByRole("button", { name: "Price" })).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => calls.filter((c) => c.path.endsWith("/crm_deal_update")).map((c) => (c.body as { stage?: string }).stage)).toEqual(["lost", "proposal"]);
  // Undo puts the card back as it was: no reason left to ask for (Fable review).
  await expect(chips).toHaveCount(0);
  await expect(proposal.locator("[data-deal='d1']")).toBeVisible();
});

// Final visual QA 2026-12-01: a quick drag let go over Qualified landed two columns on; where the pointer lets go decides.
test("a quick drag lands on the column under the pointer, not one a flick would coast to", async ({ page }, info) => {
  test.skip(info.project.name === "phone", "the board needs 760 px of list; a phone moves deals with the stage stepper");
  const calls = await stubApi(page, [], { crm: { deals: [renewal, euro], companies: [acme] } });
  await page.addInitScript(() => localStorage.setItem("dayline.crm.dealView", "board"));
  await page.goto("/crm");
  const card = page.getByRole("region", { name: "Proposal" }).locator("[data-deal='d1']");
  await expect(card).toBeVisible();
  await boardStill(page);
  const from = (await card.boundingBox())!;
  const to = (await page.getByRole("region", { name: "Qualified" }).boundingBox())!;
  const [x0, y0, x1] = [from.x + from.width / 2, from.y + from.height / 2, to.x + to.width / 2];
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  for (let i = 1; i <= 3; i++) await page.mouse.move(x0 + (x1 - x0) * i / 3, y0);
  await page.mouse.up();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/crm_deal_update"))?.body).toMatchObject({ deal_id: "d1", stage: "qualified" });
});

// Spec 2026-12-02 §1.9: a Restore the server refuses says why, in the pane.
test("a refused Restore shows the server's reason", async ({ page }) => {
  const dana = person({ id: "pe2", name: "Dana Reyes", email: "dana@acme.test" });
  dana.deletedAt = "2026-12-01T00:00:00.000Z";
  await stubApi(page, [], { crm: { people: [dana] } });
  await page.route("**/ops/crm_restore", (r) => r.fulfill({ status: 409, json: { error: { code: "CONFLICT_STATE", message: "A live person already has that email." } } }));
  await page.goto("/crm?tab=people&record=person:pe2");
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText("A live person already has that email.")).toBeVisible();
});

test("a deal opened from the board with the keyboard takes the focus, and Back gives it to its card; a card let go below the board stays put (Codex QA 2026-12-02)", async ({ page }, info) => {
  test.skip(info.project.name === "phone", "the board needs the width");
  await page.setViewportSize({ width: 1500, height: 900 });
  await page.addInitScript(() => { try { localStorage.setItem("dayline.crm.dealView", "board"); } catch { /* blocked */ } });
  const calls = await stubApi(page, [], { crm: { deals: [deal({ id: "d1", title: "Harbor", stage: "lead" }), deal({ id: "d2", title: "Acme", stage: "qualified" })] } });
  await page.goto("/crm?tab=deals");
  if (await page.getByRole("tab", { name: "Board" }).count()) await page.getByRole("tab", { name: "Board" }).click();
  const c = page.locator('[data-deal="d1"]');
  const button = c.getByRole("button");
  await button.focus();
  await page.keyboard.press("Enter");
  const back = page.locator(".back-narrow");
  await expect(back).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(button).toBeFocused();
  await boardStill(page);
  const from = (await c.boundingBox())!, to = (await page.locator('[data-drop="qualified"]').boundingBox())!, board = (await page.locator(".dl-board").boundingBox())!;
  await page.mouse.move(from.x + 40, from.y + 20);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, board.y + board.height + 80, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(500);
  expect(calls.filter((x) => x.path.endsWith("/crm_deal_update"))).toEqual([]);
  await expect(page.locator('[data-drop="lead"] [data-deal="d1"]')).toBeVisible();
});
