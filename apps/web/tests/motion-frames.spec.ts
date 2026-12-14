import { test, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { card, stubApi, task } from "./stub-api";

/**
 * Frame-by-frame motion capture for reviews (docs/08-ui-system.md §4). Uses Chrome's screencast, so
 * the frames are what the browser actually painted, at real speed, with real timestamps; nothing is
 * slowed or faked. Each surface becomes a contact sheet in test-results/frames/<project>/<surface>.png.
 * For numbers (when a surface settles), pair it with a rAF trace of the element's box.
 *
 * Off by default. Run: `$env:FRAMES=1; pnpm --filter @dayline/web exec playwright test motion-frames`
 */
test.skip(!process.env.FRAMES, "set FRAMES=1 to capture motion frames");

async function capture(page: Page, name: string, act: () => Promise<void>, { ms = 600, clip }: { ms?: number; clip?: { x: number; y: number; width: number; height: number } } = {}) {
  const cdp = await page.context().newCDPSession(page);
  const frames: { t: number; data: string }[] = [];
  cdp.on("Page.screencastFrame", (f) => { frames.push({ t: f.metadata.timestamp ?? 0, data: f.data }); void cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }); });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 80, everyNthFrame: 1 });
  await page.waitForTimeout(150);
  const before = frames.length;
  const t0 = Date.now() / 1000;
  await act();
  await page.waitForTimeout(ms);
  await cdp.send("Page.stopScreencast");
  const shots = frames.slice(Math.max(0, before - 1));
  const vp = page.viewportSize()!;
  const c = clip ?? { x: 0, y: 0, width: vp.width, height: vp.height };
  const dir = `test-results/frames/${test.info().project.name}`;
  mkdirSync(dir, { recursive: true });
  const sheet = await page.context().newPage();
  await sheet.setViewportSize({ width: 1400, height: 900 });
  // Crop each frame to the clip with CSS (object-view-box) and label it with ms since the action.
  await sheet.setContent(`<body style="margin:0;background:#222;font:12px system-ui;color:#ddd">
    <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:6px;padding:6px">
      ${shots.map((s, i) => `<figure style="margin:0"><img style="width:100%;display:block;aspect-ratio:${c.width}/${c.height};object-fit:cover;object-view-box:inset(${c.y}px ${vp.width - c.x - c.width}px ${vp.height - c.y - c.height}px ${c.x}px)" src="data:image/jpeg;base64,${s.data}"><figcaption>${name} · ${i} · ${Math.round((s.t - t0) * 1000)} ms</figcaption></figure>`).join("")}
    </div></body>`);
  writeFileSync(`${dir}/${name}.png`, await sheet.screenshot({ fullPage: true }));
  await sheet.close();
}

test("gallery surfaces", async ({ page }) => {
  await page.goto("/ui.html");
  const vp = page.viewportSize()!;
  const snooze = page.locator("#root button[aria-haspopup=dialog]").first();
  await snooze.scrollIntoViewIfNeeded();
  const b = (await snooze.boundingBox())!;
  const phone = test.info().project.name === "phone";
  const around = phone ? undefined : { x: Math.max(0, b.x - 40), y: Math.max(0, b.y - 40), width: 420, height: 260 };
  await capture(page, "snooze-open", () => snooze.click(), { clip: around });
  await capture(page, "snooze-close", () => page.keyboard.press("Escape"), { clip: around });

  const morph = page.getByTestId("morph-button");
  await morph.scrollIntoViewIfNeeded();
  const mb = (await morph.boundingBox())!;
  await capture(page, "morph-button", () => morph.click(), { ms: 400, clip: { x: Math.max(0, mb.x - 20), y: mb.y - 20, width: Math.min(360, vp.width - mb.x + 20), height: mb.height + 40 } });

  const tabs = page.getByRole("tablist", { name: "Example views" });
  await tabs.scrollIntoViewIfNeeded();
  const tb = (await tabs.boundingBox())!;
  await capture(page, "tabs-indicator", () => page.getByRole("tab", { name: "All open" }).click(), { ms: 400, clip: { x: tb.x - 10, y: tb.y - 10, width: tb.width + 20, height: tb.height + 20 } });

  await page.getByRole("button", { name: "Show an undo toast" }).scrollIntoViewIfNeeded();
  await capture(page, "toast-enter", () => page.getByRole("button", { name: "Show an undo toast" }).click(), { ms: 500, clip: { x: 0, y: vp.height - 140, width: vp.width, height: 140 } });
});

test("assistant drawer in the real shell", async ({ page }) => {
  test.skip(test.info().project.name === "phone", "desktop shell");
  await stubApi(page, [card({ id: "r1", kind: "report", title: "Weekly pipeline", summary: "Northwind stalled for 9 days" })]);
  await page.setViewportSize({ width: 1200, height: 760 });
  await page.goto("/inbox?view=all");
  await page.getByRole("heading", { name: "Inbox" }).waitFor();
  const btn = page.locator("button[aria-controls=assistant-drawer]:visible");
  await capture(page, "drawer-open", () => btn.click(), { ms: 500 });
  await capture(page, "drawer-close", () => btn.click(), { ms: 400 });
});

test("assistant sheet on a phone", async ({ page }) => {
  test.skip(test.info().project.name !== "phone", "phone sheet");
  await stubApi(page, [card({ id: "r1", kind: "report", title: "Weekly pipeline", summary: "Northwind stalled for 9 days" })]);
  await page.goto("/inbox?view=all");
  await page.getByRole("heading", { name: "Inbox" }).waitFor();
  const btn = page.locator("button[aria-controls=assistant-drawer]:visible");
  await capture(page, "sheet-open", () => btn.click(), { ms: 500 });
  await capture(page, "sheet-close", () => page.getByRole("button", { name: "Close assistant" }).click(), { ms: 400 });
});

test("new menu reshapes into a form, and a task opens into its card", async ({ page }) => {
  const now = new Date().toISOString();
  await stubApi(page, [card({ id: "r1", kind: "report", title: "Weekly pipeline", summary: "Northwind stalled for 9 days" })], {
    tasks: [task({ id: "t1", ref: "tasks:task:t1", title: "Send Dana the migration timeline", notes: "She asked for dates by phase.", dueAt: null, status: "open", assignee: "person", version: 1, createdBy: "human:u1", createdAt: now, updatedAt: now, completedAt: null })],
  });
  await page.goto("/");
  await page.getByRole("heading", { name: "Today" }).waitFor();
  const newBtn = page.getByRole("button", { name: "New" });
  await capture(page, "new-menu", () => newBtn.click(), { ms: 500 });
  await capture(page, "new-task-form", () => page.getByRole("dialog", { name: "New", exact: true }).getByRole("button", { name: "Task", exact: true }).click(), { ms: 600 });
  await capture(page, "new-close", () => page.getByRole("button", { name: "Cancel" }).click(), { ms: 500 });
  await page.goto("/tasks");
  await page.getByRole("heading", { name: "Tasks" }).waitFor();
  await capture(page, "task-open", () => page.getByRole("button", { name: "Send Dana the migration timeline" }).click(), { ms: 600 });
  await capture(page, "task-close", () => page.getByRole("button", { name: "Cancel", exact: true }).click(), { ms: 500 });
});
