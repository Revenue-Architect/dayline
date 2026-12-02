// The Notes block editor (plan 2026-11-29, D1 to D7): Markdown stays the stored form.
import { expect, test, type Page } from "@playwright/test";
import type { Note } from "@dayline/contracts";
import { opReply, pushStream, stubApi, task as fixtureTask } from "./stub-api";
import { hasImage, sameMarkdown } from "../src/lib/markdown-fidelity";

const now = new Date().toISOString();
const TYPICAL = "# Plan\n\n- Send the SOW\n- Ask Obied\n\nSome **bold** text.\n";

/** A stateful note: the list and context read the current version, and each update is recorded and applied. */
async function noteServer(page: Page, start: Note, opts: { hold?: Promise<void>; conflict?: () => boolean } = {}) {
  let note = { ...start };
  const updates: Record<string, unknown>[] = [];
  await page.route("**/ops/notes_list", (r) => opReply(r, "notes_list", { notes: [note] }));
  await page.route("**/ops/workspace_get_context", (r) => opReply(r, "workspace_get_context", { ref: note.ref, found: true, title: note.title, summary: null, record: note, linked: [] }));
  await page.route("**/ops/notes_update", async (r) => {
    const body = r.request().postDataJSON() as Record<string, unknown> & { title?: string; body?: string; expected_version: number };
    updates.push(body);
    await opts.hold;
    if (opts.conflict?.() || body.expected_version !== note.version) return r.fulfill({ status: 409, json: { error: { code: "CONFLICT_STATE", message: "the note changed since you read it" } } });
    note = { ...note, title: body.title ?? note.title, body: body.body ?? note.body, version: note.version + 1 };
    return opReply(r, "notes_update", { note });
  });
  return { updates, set: (n: Partial<Note>) => { note = { ...note, ...n }; }, get: () => note };
}
const make = (body: string, title = "Call notes"): Note => ({ id: "n1", ref: "notes:note:n1", title, body, version: 1, createdBy: "human:u1", createdAt: now, updatedAt: now, deletedAt: null });
const editor = (page: Page) => page.getByRole("textbox", { name: /^Note: / });

test("a note opens in the editor without a write; a rename sends no body; an edit saves Markdown against its version", async ({ page }) => {
  await stubApi(page, []);
  const srv = await noteServer(page, make(TYPICAL));
  await page.goto("/notes?note=n1");
  await expect(editor(page)).toBeVisible();
  await page.waitForTimeout(500);
  expect(srv.updates).toHaveLength(0);
  await expect(page.getByRole("button", { name: /^Save/ })).toBeDisabled();

  await page.locator("#note-title").fill("Call notes: Dana");
  await expect(page.getByText("Unsaved changes")).toBeVisible();
  await page.getByRole("button", { name: /^Save/ }).click();
  await expect.poll(() => srv.updates.length).toBe(1);
  expect(srv.updates[0]).toMatchObject({ title: "Call notes: Dana", expected_version: 1 });
  expect("body" in srv.updates[0]!).toBe(false);

  await editor(page).getByText("Ask Obied").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" about the export");
  await expect(page.getByText("Unsaved changes")).toBeVisible();
  await page.keyboard.press("Control+s");
  await expect.poll(() => srv.updates.length).toBe(2);
  expect(srv.updates[1]).toMatchObject({ expected_version: 2, body: "# Plan\n\n* Send the SOW\n* Ask Obied about the export\n\nSome **bold** text.\n" });
});

// Codex audit 2026-11-29 (bug 1): typing during a save vanished. Newer typing stays unsaved and goes with the next save.
test("typing during a save stays unsaved and is sent against the returned version next", async ({ page }) => {
  await stubApi(page, []);
  let release!: () => void;
  const srv = await noteServer(page, make(TYPICAL), { hold: new Promise<void>((r) => { release = r; }) });
  await page.goto("/notes?note=n1");
  await editor(page).getByText("Ask Obied").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" first");
  // A mouse click on Save leaves the caret in the note, so typing carries straight on (QA Noor, 2026-11-29).
  await page.getByRole("button", { name: /^Save/ }).click();
  await page.keyboard.type(" second");
  release();
  await expect(page.getByRole("button", { name: /^Save/ })).toBeEnabled();
  await expect(page.getByText("Unsaved changes")).toBeVisible();
  await page.getByRole("button", { name: /^Save/ }).click();
  await expect.poll(() => srv.updates.length).toBe(2);
  expect(srv.updates[1]).toMatchObject({ expected_version: 2 });
  expect(String(srv.updates[1]!.body)).toContain("Ask Obied first second");
});

test("the agent's newer version replaces a clean editor without a write; a dirty editor keeps its draft through a conflict", async ({ page }) => {
  await stubApi(page, []);
  const srv = await noteServer(page, make(TYPICAL));
  await page.goto("/notes?note=n1");
  await expect(editor(page)).toBeVisible();
  srv.set({ body: "# Plan\n\n- Send the SOW today\n", version: 2 });
  await pushStream(page, "entity.changed", { module: "notes", ref: "notes:note:n1", verb: "notes.note.updated" });
  await expect(editor(page).getByText("Send the SOW today")).toBeVisible();
  expect(srv.updates).toHaveLength(0);

  await editor(page).getByText("Send the SOW today").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" by noon");
  srv.set({ body: "# Plan\n\n- The agent wrote this\n", version: 3 });
  await pushStream(page, "entity.changed", { module: "notes", ref: "notes:note:n1", verb: "notes.note.updated" });
  await page.waitForTimeout(500);
  await expect(editor(page).getByText("Send the SOW today by noon")).toBeVisible();
  await page.getByRole("button", { name: /^Save/ }).click();
  await expect(page.getByText(/This note changed while you were editing/)).toBeVisible();
  await expect(editor(page).getByText("Send the SOW today by noon")).toBeVisible();
});

test("a note the editor would change opens as text, through the real editor codec", async ({ page }) => {
  await stubApi(page, []);
  // The spike's loss: a list inside a quote loses its bullet in BlockNote's round trip.
  const edge = "> Dana said:\n>\n> - keep the 4th\n";
  const srv = await noteServer(page, make(edge));
  await page.goto("/notes?note=n1");
  await expect(page.getByText("This note uses Markdown the editor can't keep exactly, so it opens as text.")).toBeVisible();
  await expect(editor(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Edit as text" }).click();
  await expect(page.locator("#note-body")).toHaveValue(edge);
  expect(srv.updates).toHaveLength(0);
});

test("a note with an image opens as text, and the image is never requested", async ({ page }) => {
  await stubApi(page, []);
  const images: string[] = [];
  await page.route("https://example.com/**", (r) => { images.push(r.request().url()); return r.abort(); });
  const edge = "The plan:\n\n![diagram](https://example.com/a.png)\n";
  const srv = await noteServer(page, make(edge));
  await page.goto("/notes?note=n1");
  await expect(page.getByText("This note uses Markdown the editor can't keep exactly, so it opens as text.")).toBeVisible();
  await expect(editor(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Edit as text" }).click();
  await expect(page.locator("#note-body")).toHaveValue(edge);
  await page.waitForTimeout(300);
  expect(images).toEqual([]);
  expect(srv.updates).toHaveLength(0);
});

test("on a phone the slash menu works from the keyboard and gives focus back to the note", async ({ page }, info) => {
  test.skip(info.project.name !== "phone", "phone layout");
  await stubApi(page, []);
  await noteServer(page, make(TYPICAL));
  await page.goto("/notes?note=n1");
  await editor(page).getByText("Ask Obied").click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/");
  const menu = page.getByRole("option", { name: /^Heading 1 / });
  await expect(menu).toBeVisible();
  // Only blocks Markdown can keep (D7): no toggles, emoji or deep headings.
  await expect(page.getByRole("option", { name: /Toggle|Emoji|Heading 4/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(editor(page)).toBeFocused();
  await page.keyboard.type("/check");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Book the room");
  await expect(editor(page).locator('[data-content-type="checkListItem"]', { hasText: "Book the room" })).toBeVisible();
});

test("the fidelity check ignores spelling the parser erases and catches changes in meaning", () => {
  const same: [string, string][] = [
    ["- a\n- b\n", "* a\n* b\n"],
    ["---\n", "***\n"],
    ["| a | b |\n| - | - |\n| 1 | 2 |\n", "| a   | b   |\n| --- | --- |\n| 1   | 2   |\n"],
    ["```text\nconst x = 1;\n\n```\n", "```text\nconst x = 1;\n```\n"], // a blank line closing a code block (QA Sam)
  ];
  const different: [string, string][] = [
    ["- a\n\n* [ ] b\n", "* a\n* [ ] b\n"], // two lists (a new bullet marker starts one) became one
    ["> - keep\n", "> keep\n"], // the quoted list lost its bullet
    ["Text <span>x</span>\n", "Text x\n"], // inline HTML dropped
    ["A[^1]\n\n[^1]: note\n", "A[^1].\n"], // footnote lost
    ["1. a\n", "3. a\n"], // ordered start
    ["```\nx\n\ny\n```\n", "```\nx\ny\n```\n"], // a blank line inside the code still counts
  ];
  for (const [a, b] of same) expect(sameMarkdown(a, b), `${a} vs ${b}`).toBe(true);
  for (const [a, b] of different) expect(sameMarkdown(a, b), `${a} vs ${b}`).toBe(false);
  expect(hasImage("See ![d](https://x.test/a.png)\n")).toBe(true);
  expect(hasImage("No pictures here\n")).toBe(false);
});

test("lists typed in the editor, a bullet list then a check list, survive save and reopen in the editor", async ({ page }, info) => {
  test.skip(info.project.name === "phone", "desktop is enough for the codec");
  await stubApi(page, []);
  const srv = await noteServer(page, make(""));
  await page.goto("/notes?note=n1");
  await editor(page).click();
  await page.keyboard.type("- Send the SOW");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter"); // leave the bullet list
  await page.keyboard.type("[ ] Book the room");
  await page.keyboard.press("Control+s");
  await expect.poll(() => srv.updates.length).toBe(1);
  await page.reload();
  await expect(editor(page)).toBeVisible();
  await expect(editor(page).locator('[data-content-type="bulletListItem"]', { hasText: "Send the SOW" })).toBeVisible();
  await expect(editor(page).locator('[data-content-type="checkListItem"]', { hasText: "Book the room" })).toBeVisible();
});

// Codex review 2026-11-29: opening was an undoable edit, so Ctrl Z emptied the note and Save could store that.
test("undo right after opening a note leaves it as it opened", async ({ page }) => {
  await stubApi(page, []);
  const srv = await noteServer(page, make(TYPICAL));
  await page.goto("/notes?note=n1");
  await editor(page).getByText("Ask Obied").click();
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  await expect(editor(page).getByText("Ask Obied")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Save/ })).toBeDisabled();
  expect(srv.updates).toHaveLength(0);
});

// QA Noor 2026-11-29: a table from the slash menu was stored with an empty header row above what was typed.
test("a table from the slash menu stores its first row as the Markdown header", async ({ page }, info) => {
  test.skip(info.project.name === "phone", "desktop is enough for the codec");
  await stubApi(page, []);
  const srv = await noteServer(page, make(""));
  await page.goto("/notes?note=n1");
  await editor(page).click();
  await page.keyboard.type("/table");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Item");
  await page.keyboard.press("Tab");
  await page.keyboard.type("Owner");
  await page.keyboard.press("Tab");
  await page.keyboard.type("Status");
  await page.keyboard.press("Control+s");
  await expect.poll(() => srv.updates.length).toBe(1);
  const lines = String(srv.updates[0]!.body).trim().split("\n");
  expect(lines[0]!.replace(/\s+/g, " ")).toBe("| Item | Owner | Status |");
  expect(lines[1]).toMatch(/^\|\s*-+/);
  // Reopened, it is still a table in the editor, header first.
  await page.reload();
  await expect(editor(page).locator('[data-content-type="table"]').getByText("Owner")).toBeVisible();
});

// QA Vera 2026-11-29: the arrow keys couldn't leave a table at the end of a note.
test("the arrow keys leave a new table at the end of a note", async ({ page }, info) => {
  test.skip(info.project.name === "phone", "keyboard test on desktop");
  await stubApi(page, []);
  await noteServer(page, make(""));
  await page.goto("/notes?note=n1");
  await editor(page).click();
  await page.keyboard.type("/table");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Name");
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.type("After the table");
  await expect(editor(page).locator('[data-content-type="paragraph"]', { hasText: "After the table" })).toBeVisible();
});

// Codex review 2026-11-29: Markdown keeps no paragraph after a closing table, so a reopened note trapped the keys again.
test("a note that ends in a table opens with a way out of it", async ({ page }, info) => {
  test.skip(info.project.name === "phone", "keyboard test on desktop");
  await stubApi(page, []);
  await noteServer(page, make("Plan:\n\n| Who | What |\n| --- | --- |\n| Sam | SOW |\n"));
  await page.goto("/notes?note=n1");
  await editor(page).locator('[data-content-type="table"]').getByText("Sam").click();
  for (let i = 0; i < 2; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.type("After");
  await expect(editor(page).locator('[data-content-type="paragraph"]', { hasText: "After" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Save/ })).toBeEnabled();
});

test("leaving a note with unsaved edits inside the app asks first: Cancel keeps the draft, Leave goes (Haiku QA Sam)", async ({ page, isMobile }) => {
  await stubApi(page, []);
  const srv = await noteServer(page, make(TYPICAL));
  // Into the note through the app, so Back is an in-app step the router blocks (Codex review).
  await page.goto("/");
  await expect(page.locator("main.workspace")).toBeVisible();
  // Phones reach Notes through More.
  if (!isMobile) await page.locator("#main-nav").getByRole("link", { name: "Notes" }).first().click();
  else { await page.getByRole("button", { name: "More" }).click(); await page.getByRole("link", { name: "Notes" }).last().click(); }
  await page.getByRole("button", { name: /Call notes/ }).first().click();
  await expect(editor(page)).toBeVisible();
  await page.locator("#note-title").fill("Call notes: draft");
  await expect(page.getByText("Unsaved changes")).toBeVisible();
  const asked: { type: string; message: string }[] = [];
  page.once("dialog", (d) => { asked.push({ type: d.type(), message: d.message() }); void d.dismiss(); });
  await page.goBack();
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toEqual({ type: "confirm", message: "Leave without saving? Your unsaved changes will be lost." });
  await expect(page).toHaveURL(/note=n1/);
  await expect(page.locator("#note-title")).toHaveValue("Call notes: draft");
  // Trash (beside the list on desktop) swaps the editor out without navigating: it asks too.
  if (!isMobile) {
    page.once("dialog", (d) => { asked.push({ type: d.type(), message: d.message() }); void d.dismiss(); });
    await page.getByRole("button", { name: "Trash", exact: true }).click();
    await expect.poll(() => asked.length).toBe(2);
    await expect(page.locator("#note-title")).toHaveValue("Call notes: draft");
  }
  page.once("dialog", (d) => void d.accept());
  await page.locator("#main-nav").getByRole("link", { name: "Today" }).first().click();
  await expect(page).not.toHaveURL(/note=n1/);
  expect(srv.updates).toHaveLength(0);
});

test("a note's linked chips follow a renamed record without a reload (Haiku QA Lena)", async ({ page }) => {
  await stubApi(page, []);
  let title = "Send the SOW";
  const note = make(TYPICAL);
  await page.route("**/ops/notes_list", (r) => opReply(r, "notes_list", { notes: [note] }));
  await page.route("**/ops/workspace_get_context", (r) => opReply(r, "workspace_get_context", { ref: note.ref, found: true, title: note.title, summary: null, record: note, linked: [{ ref: "crm:deal:d1", kind: "about", direction: "out", title }] }));
  await page.goto("/notes?note=n1");
  await expect(editor(page)).toBeVisible();
  await expect(page.getByRole("link", { name: "Send the SOW", exact: true })).toBeVisible();
  title = "Send the signed SOW";
  await pushStream(page, "entity.changed", { module: "crm", ref: "crm:deal:d1", verb: "update" });
  await expect(page.getByRole("link", { name: "Send the signed SOW", exact: true })).toBeVisible();
});

test("opening a linked task under a note with unsaved edits doesn't ask: nothing is hidden (Fable review)", async ({ page }) => {
  const now2 = new Date().toISOString();
  const task = fixtureTask({ id: "t1", ref: "tasks:task:t1", title: "Send the SOW", notes: null, dueAt: null, dueAllDay: false, status: "open", assignee: "person", version: 1, createdBy: "human:u1", createdAt: now2, updatedAt: now2, completedAt: null, priority: null, tags: [], parentId: null, owner: null, externalRef: null, reminderAt: null, deletedAt: null });
  await stubApi(page, [], { tasks: [task] });
  await noteServer(page, make(TYPICAL));
  await page.goto("/notes?note=n1");
  await expect(editor(page)).toBeVisible();
  await page.locator("#note-title").fill("Call notes: draft");
  const asked: string[] = [];
  page.on("dialog", (d) => { asked.push(d.message()); void d.dismiss(); });
  await page.getByRole("button", { name: "Send the SOW", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Task: Send the SOW" })).toBeVisible();
  expect(asked).toHaveLength(0);
  await expect(page.locator("#note-title")).toHaveValue("Call notes: draft");
});

test("a linked task opens inside its note and the note grows with it, then folds back (founder, 2026-11-30)", async ({ page }) => {
  // It opened as a 766 px card over a 555 px note, hanging 628 px below it, and the page scrolled the note away (spec §3).
  const now2 = new Date().toISOString();
  const task = fixtureTask({ id: "t1", ref: "tasks:task:t1", title: "Send the SOW", notes: null, dueAt: null, dueAllDay: false, status: "open", assignee: "person", version: 1, createdBy: "human:u1", createdAt: now2, updatedAt: now2, completedAt: null, priority: null, tags: [], parentId: null, owner: null, externalRef: null, reminderAt: null, deletedAt: null });
  await stubApi(page, [], { tasks: [task] });
  await noteServer(page, make(TYPICAL));
  await page.goto("/notes?note=n1");
  await expect(editor(page)).toBeVisible();
  const section = page.locator("section[aria-labelledby=linked-tasks]");
  const before = (await section.boundingBox())!;
  const row = page.locator("[data-task-row=t1]");
  await row.scrollIntoViewIfNeeded();
  const { height: rowH, y: rowY } = (await row.boundingBox())!;
  await page.getByRole("button", { name: "Send the SOW", exact: true }).click();
  const card = page.getByRole("dialog", { name: "Task: Send the SOW" });
  await expect(card).toBeVisible();
  // At rest: the box has stopped moving (a fixed wait landed mid-flight under a loaded run).
  await expect.poll(async () => { const a = (await section.boundingBox())!.height; await page.waitForTimeout(150); return Math.abs((await section.boundingBox())!.height - a); }, { timeout: 5000 }).toBeLessThan(0.5);
  const open = (await section.boundingBox())!;
  const c = (await card.boundingBox())!;
  // The section (and so the note box around it) grew by the card's height less the row's, and holds the card.
  expect(Math.abs(open.height - before.height - (c.height - 6 - rowH))).toBeLessThanOrEqual(2);
  expect(c.y + c.height).toBeLessThanOrEqual(open.y + open.height + 1);
  // Nothing scrolled the note away: the card opens where the row was.
  expect(Math.abs(c.y + 6 - rowY)).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");
  await expect(card).toBeHidden();
  await page.waitForTimeout(400);
  expect(Math.abs((await section.boundingBox())!.height - before.height)).toBeLessThanOrEqual(1);
});

test("a link to a note that's gone says so (Haiku QA Lena)", async ({ page }) => {
  await stubApi(page, []);
  await page.route("**/ops/notes_list", (r) => opReply(r, "notes_list", { notes: [make(TYPICAL)] }));
  await page.route("**/ops/workspace_get_context", (r) => opReply(r, "workspace_get_context", { ref: "notes:note:gone", found: false, note: "notes:note:gone does not exist, or its module is turned off" }));
  await page.goto("/notes?note=gone");
  await expect(page.getByText("This note isn't here any more.")).toBeVisible();
});

// ADR-061: what the agent wrote is read first; the person's own note opens in the editor as before.
test("a note the agent wrote opens to read in sections, and Edit opens the editor", async ({ page }) => {
  await stubApi(page, []);
  const srv = await noteServer(page, { ...make("# Call notes\n\n## Who\n\nMara signs.\n\n## Next\n\nSend the SOW."), createdBy: "agent:talon" });
  await page.goto("/notes?note=n1");
  await expect(page.getByText("Written by your agent")).toBeVisible();
  await expect(page.locator(".dl-tile h3")).toHaveText(["Who", "Next"]); // the heading that repeats the title is gone
  await expect(editor(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(editor(page)).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.locator(".dl-tile")).toHaveCount(2);
  expect(srv.updates).toHaveLength(0);
});
