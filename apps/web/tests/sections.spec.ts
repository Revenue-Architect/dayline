// What the agent wrote, drawn in sections (ADR-061): nothing is lost or moved, and each part takes the shape of its content.
import { expect, test, type Page } from "@playwright/test";
import { card, stubApi } from "./stub-api";

async function show(page: Page, content: string, kind: "report" | "draft" = "report") {
  await stubApi(page, [card({ id: "c1", kind, title: "Harbor plan", body: { format: "markdown", content } as never })]);
  await page.goto("/inbox?view=all&card=c1");
  const body = page.locator(".is-sectioned");
  await expect(body).toBeVisible();
  return body;
}
const words = (s: string) => s.replace(/[#*|>\-_:`]/g, " ").replace(/^\s*\d+\.\s/gm, " ").toLowerCase().split(/\s+/).filter(Boolean);

test("every word stays, in order, in tiles cut at labels, headings and rules", async ({ page }) => {
  const md = `Opening words first.

**The read:** customer-facing work has shipped; iOS is next.

## Who decides

Mara signs. Ask *before* Friday.

---

After the rule, with \`code\` and a [link](https://example.com) to read.

**Open with**

1. Who signs?
2. Which job first?

**Deal**

- **Budget:** $40,000
- **Term:** 90 days`;
  const body = await show(page, md);
  await expect(body.locator(".dl-tile")).toHaveCount(5);
  expect(words(await body.evaluate((el) => { const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); const out: string[] = []; while (w.nextNode()) out.push(w.currentNode.textContent!); return out.join(" "); })))
    .toEqual(words(md.replace("(https://example.com)", "").replace(/[[\]]/g, "")));
  await expect(body.locator(".dl-tile").first()).toContainText("Customer-facing work");
  await expect(body.locator(".dl-steps > li")).toHaveText(["Who signs?", "Which job first?"]);
  await expect(body.locator(".dl-facts dt")).toHaveText(["Budget", "Term"]);
});

test("dated rows in order are a timeline; any other table stays a table", async ({ page }) => {
  const body = await show(page, "**Dates**\n\n| When | What | Who |\n| --- | --- | --- |\n| Mon 30 Nov | Starts | us |\n| Fri 4 Dec | Live | both |\n\n**People**\n\n| Name | Role |\n| --- | --- |\n| Mara | VP |\n| Dana | Lead |\n\n**Not in order**\n\n| When | What |\n| --- | --- |\n| Dec 12, 2026 | Cutover |\n| Nov 30, 2026 | Start |\n| Dec 4, 2026 | Live |");
  await expect(body.locator(".dl-timeline > li")).toHaveCount(2);
  await expect(body.locator(".dl-timeline > li").first()).toContainText("Mon 30 Nov");
  await expect(body.getByRole("table")).toHaveCount(2);
});

test("a label over an image alone keeps the image's description", async ({ page }) => {
  const body = await show(page, "**Floor plan**\n\nTwo rooms.\n\n**Sketch:** ![The back entrance](https://example.com/a.png)");
  await expect(body).toContainText("The back entrance");
});

test("a plain body has no tiles", async ({ page }) => {
  const body = await show(page, "Just one paragraph, with **bold** in it.\n\nAnd another.");
  await expect(body.locator(".dl-tile")).toHaveCount(0);
  await expect(body.getByText("And another.")).toBeVisible();
});

test("a draft's message is one tile, and Copy takes the message alone", async ({ page, isMobile }) => {
  test.skip(isMobile, "clipboard permission is the desktop project's");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const body = await show(page, "**To:** Dana **Subject:** Harbor timeline\n\n---\n\nHi Dana,\n\n**One thing:** we start Monday.\n\n```\nnpm test\n```\n\nThanks,\n\n---\n\n**Why these dates:** the certificate.", "draft");
  const message = body.locator(".dl-tile[data-message]");
  await expect(message.locator(".dl-facts dd")).toHaveText(["Dana", "Harbor timeline"]);
  await message.getByRole("button", { name: "Copy the message" }).click();
  await expect(message.getByRole("button", { name: "Copied" })).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied.replace(/\r/g, "").split(/\n+/)).toEqual(["Hi Dana,", "One thing: we start Monday.", "npm test", "Thanks,"]);
});

test("Copy works on plain http, where there is no clipboard API (Codex QA 2026-12-02)", async ({ page }) => {
  await page.addInitScript(() => { Object.defineProperty(Navigator.prototype, "clipboard", { get: () => undefined }); });
  const body = await show(page, "**To:** Dana **Subject:** Dates\n\n---\n\nWe start Monday.", "draft");
  await body.getByRole("button", { name: "Copy the message" }).click();
  await expect(body.getByRole("button", { name: "Copied" })).toBeVisible();
});
