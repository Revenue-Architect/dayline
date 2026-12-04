import { expect, test } from "@playwright/test";
import { stubApi, task } from "./stub-api";

/**
 * Founder, 2026-11-30: opening a task, "the title seems to stutter or jump". It flew as two different texts
 * (14/500 wrapping in the row, 17/700 truncated in the card), travelled 37 px sideways, and the page scrolled
 * 150 px after the card landed (spec 2026-11-30 §1). Now the header is the row's own line: on every frame each visible
 * copy of the title is where the row's title is, and nothing moves after the card lands. The room the card needs is
 * made during the flight, on its spring: the row glides up in one movement, never a snap before the first frame
 * (founder, 2026-12-04: "a weird drop").
 */
test("an opening task keeps its title still on every frame, short or wrapping, and nothing moves once it lands", async ({ page }) => {
  const titles = ["Send Dana the migration timeline", "A much longer task title that keeps going so it wraps onto a second line in the row and in the card alike"];
  await stubApi(page, [], { tasks: titles.map((title, i) => task({ id: `t${i}`, title })) });
  await page.goto("/tasks");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  for (const title of titles) {
    await expect(page.getByRole("button", { name: title, exact: true })).toBeVisible();
    // The title's own face, loaded before measuring: `document.fonts.ready` can resolve before it starts loading under
    // load, and a face that lands mid-flight changes the copies' width (the "+ New" corner test found the same).
    await page.getByRole("button", { name: title, exact: true }).evaluate(async (el) => {
      const cs = getComputedStyle(el);
      for (const w of [cs.fontWeight, "400", "600", "700"]) await document.fonts.load(`${w} ${cs.fontSize} ${cs.fontFamily}`);
    });
    const trace = await page.evaluate(async (title) => {
      const rowPiece = [...document.querySelectorAll<HTMLElement>("[data-task-row] [data-fk-match=title]")].find((e) => e.textContent === title)!;
      rowPiece.closest("button")!.click();
      const frames: { dx: number; dy: number; dw: number; dh: number }[][] = [];
      const rowYs: number[] = [];
      for (let i = 0; i < 50; i++) {
        await new Promise(requestAnimationFrame);
        // The row stays laid out under the card, so its title is the reference on each frame.
        const at = rowPiece.getBoundingClientRect();
        rowYs.push(at.y);
        frames.push([...document.querySelectorAll<HTMLElement>("[data-fk-match=title]")]
          .filter((e) => e !== rowPiece && e.textContent?.startsWith(title) && e.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && Number(getComputedStyle(e).opacity) > 0.05)
          .map((e) => { const r = e.getBoundingClientRect(); return { dx: r.x - at.x, dy: r.y - at.y, dw: r.width - at.width, dh: r.height - at.height }; }));
      }
      const piece = document.querySelector<HTMLElement>(".task-card:not([inert]) [data-fk-match=title]")!;
      const landed = piece.getBoundingClientRect().y;
      await new Promise((r) => setTimeout(r, 400));
      const steps = rowYs.slice(1).map((y, i) => y - rowYs[i]!);
      return { frames, rowMoved: rowYs[0]! - rowYs[rowYs.length - 1]!, steps, drift: piece.getBoundingClientRect().y - landed };
    }, title);
    const copies = trace.frames.flat();
    expect(copies.length, title).toBeGreaterThan(0);
    const off = trace.frames.flatMap((f, i) => f.map((c) => ({ i, ...c }))).filter((c) => Math.max(Math.abs(c.dx), Math.abs(c.dy), Math.abs(c.dw), Math.abs(c.dh)) > 1.5);
    expect(off, `${title}: ${JSON.stringify(off.slice(0, 4))}`).toHaveLength(0);
    // One glide up, if any: never down, never most of the way in one frame.
    expect(trace.steps.filter((d) => d > 0.5), `${title}: ${trace.steps}`).toHaveLength(0);
    if (trace.rowMoved > 0) expect(Math.max(...trace.steps.map((d) => -d)), `${title}: ${trace.steps}`).toBeLessThan(trace.rowMoved / 2);
    expect(trace.drift, title).toBe(0);
    await page.keyboard.press("Escape");
    await expect(page.locator(".task-card:not([inert])")).toHaveCount(0);
  }
});

// Founder, 2026-11-30: an opening task "shouldnt be on top of the others, it should push them down as it opens like accordian".
test("an opening task pushes the rows below it down instead of covering them, and they come back when it folds", async ({ page }) => {
  await stubApi(page, [], { tasks: [task({ id: "a1", title: "First task" }), task({ id: "a2", title: "Second task" })] });
  await page.goto("/tasks");
  const second = page.locator("[data-task-row=a2]");
  await expect(second).toBeVisible();
  const before = (await second.boundingBox())!.y;
  await page.getByRole("button", { name: "First task", exact: true }).click();
  const card = page.getByRole("dialog", { name: "Task: First task" });
  await expect(card).toBeVisible();
  await page.waitForTimeout(500);
  const c = (await card.boundingBox())!, after = (await second.boundingBox())!.y;
  expect(after).toBeGreaterThanOrEqual(c.y + c.height - 1); // below the card, not under it
  await page.keyboard.press("Escape");
  await expect(card).toBeHidden();
  await expect.poll(async () => Math.round((await second.boundingBox())!.y)).toBe(Math.round(before));
});
/**
 * docs/08-ui-system.md §2: a popover is ONE shape that grows from its trigger and folds back into it
 * (FluidKit Morph via useMorphCard, founder's references 2026-11-28). While it is open the trigger is
 * set aside (inert, the shape has taken its place); when it folds away the trigger is back, with focus.
 */
test("snooze popover is one shape that grows from its trigger and folds back", async ({ page }) => {
  await page.goto("/ui.html");
  const trigger = page.locator("#root button[aria-haspopup=dialog]").first();
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Snooze until" });
  await expect(dialog).toBeVisible();
  await expect(page.locator(".dl-pop:not([inert])")).toHaveCount(1);
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(trigger).toHaveAttribute("inert", "");
  await page.keyboard.press("Escape");
  await expect(page.locator(".dl-pop:not([inert])")).toHaveCount(0);
  await expect(trigger).not.toHaveAttribute("inert", "");
  await expect(trigger).toBeFocused();
});

test("choosing a menu item closes the card", async ({ page }) => {
  await page.goto("/ui.html");
  await page.getByRole("button", { name: "Snooze" }).click();
  await page.getByRole("button", { name: /Tomorrow morning/ }).click();
  await expect(page.locator(".dl-pop:not([inert])")).toHaveCount(0);
});

test("the morph button keeps one button and its width through its states", async ({ page }) => {
  await page.goto("/ui.html");
  // Measured once the web font is in: under load it arrived between the two measurements (a 1.25 px flake).
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const button = page.getByTestId("morph-button");
  const before = await button.boundingBox();
  await button.click();
  await expect(button).toHaveAttribute("data-state", "working");
  await expect(page.getByTestId("morph-button")).toHaveCount(1);
  const during = await button.boundingBox();
  expect(during?.width).toBe(before?.width);
  await expect(button).toHaveAttribute("data-state", "idle", { timeout: 4000 });
});

test("the grow-from panel mounts from its button and unmounts after folding back", async ({ page }) => {
  await page.goto("/ui.html");
  const trigger = page.getByTestId("grow-trigger");
  await trigger.click();
  await expect(page.getByTestId("grow-panel")).toBeVisible();
  await trigger.click();
  await expect(page.getByTestId("grow-panel")).toHaveCount(0);
});

test("the grow-from panel turns around mid-flight without jumping, in both directions", async ({ page }) => {
  await page.goto("/ui.html");
  const trigger = page.getByTestId("grow-trigger");
  const panel = page.getByTestId("grow-panel");
  // The sample, the press and the next sample happen in the page in one go, so the test measures the turn itself,
  // not the harness's click latency (it flaked under load when Playwright's click landed late).
  const turn = (atLeast = 0) => page.evaluate(async (atLeast) => {
    const el = document.querySelector<HTMLElement>("[data-testid=grow-panel]")!;
    const a = el.getAnimations()[0]!;
    // Far enough into the flight that the turn has room to show, however long the frames run.
    const length = Number(a.effect?.getComputedTiming().duration) || 300;
    while (Number(a.currentTime) < atLeast * length && a.playState === "running") await new Promise(requestAnimationFrame);
    const before = Number(a.currentTime);
    const t0 = performance.now();
    document.querySelector<HTMLElement>("[data-testid=grow-trigger]")!.click();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const b = el.getAnimations()[0];
    // The animation moves at speed 1 either way, so it can't travel further than the time that passed (frames run
    // long under load); a restart would jump to the start or end instead.
    const slack = performance.now() - t0 + 1;
    return b ? { before, rate: b.playbackRate, t: Number(b.currentTime), same: a === b, slack } : null;
  }, atLeast);
  // Open in the page too, so the flight is still under way when the turn comes (Playwright's click ran past it).
  const opening = await page.evaluate(async () => {
    document.querySelector<HTMLElement>("[data-testid=grow-trigger]")!.click();
    for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
    return document.querySelector<HTMLElement>("[data-testid=grow-panel]")?.getAnimations()[0]?.playbackRate;
  });
  expect(opening).toBe(1);
  // Close mid-flight: the same animation turns around from where it was.
  const closing = await turn(0.6);
  expect(closing?.rate).toBe(-1);
  expect(closing?.same).toBe(true);
  expect(closing!.t).toBeGreaterThan(0);
  expect(closing!.t).toBeLessThanOrEqual(closing!.before + closing!.slack);
  // And open again before it has folded away: the same flight, turned around twice, from where the close got to.
  const reopening = await turn();
  expect(reopening?.rate).toBe(1);
  expect(reopening?.same).toBe(true);
  expect(reopening!.t).toBeGreaterThanOrEqual(reopening!.before - reopening!.slack);
  expect(reopening!.before).toBeLessThanOrEqual(closing!.t + 1);
  await expect.poll(() => panel.evaluate((el) => el.getAnimations().length), { timeout: 2000 }).toBe(0);
  await expect(panel).toBeVisible();
  await trigger.click();
  await expect(panel).toHaveCount(0, { timeout: 2000 });
});

test("a row swiped right follows the pointer, commits, and Undo brings it back", async ({ page }) => {
  await page.goto("/ui.html");
  const row = page.getByRole("button", { name: /Reply to Maya/ });
  await row.scrollIntoViewIfNeeded();
  const b = (await row.boundingBox())!;
  const y = b.y + b.height / 2;
  await page.mouse.move(b.x + 30, y);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) { await page.mouse.move(b.x + 30 + i * 40, y, { steps: 2 }); await page.waitForTimeout(16); }
  expect(parseFloat(await row.evaluate((el) => el.parentElement!.style.translate))).toBeGreaterThan(100);
  await page.mouse.up();
  await expect(row).toHaveCount(0);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByRole("button", { name: /Reply to Maya/ })).toBeVisible();
});

test("a task opened low on the page is brought into view whole, not left below the fold (persona QA, 2026-11-30)", async ({ page }) => {
  await stubApi(page, [], { tasks: Array.from({ length: 14 }, (_, i) => task({ id: `t${i}`, title: `Task number ${i + 1}`, notes: "Notes" })) });
  await page.goto("/tasks");
  await expect(page.locator("[data-task-row=t0]")).toBeVisible();
  // The lowest row still on screen: its card would open past the bottom edge.
  const low = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-task-row]")].filter((r) => r.getBoundingClientRect().bottom < innerHeight - 100).at(-1)!.dataset.taskRow!);
  await page.locator(`[data-task-row=${low}] button[data-morph-return]`).click();
  const card = page.getByRole("dialog", { name: `Task: Task number ${Number(low.slice(1)) + 1}` });
  await expect(card).toBeVisible();
  // Whole when it fits; a card taller than the page shows from its top (it never scrolls past the row's own top).
  await page.waitForTimeout(700);
  const at = await card.evaluate((c) => {
    const area = document.querySelector(".page-body")!.getBoundingClientRect();
    const bar = document.getElementById("main-nav")!.getBoundingClientRect();
    const floor = Math.min(area.bottom, bar.top > innerHeight / 2 ? bar.top : innerHeight);
    const r = c.getBoundingClientRect();
    return { topIn: r.top >= area.top - 1, fits: r.bottom <= floor + 1, nearTop: r.top <= area.top + 24 };
  });
  expect(at.topIn).toBe(true);
  expect(at.fits || at.nearTop).toBe(true);
});

test("an open + New card blurs the page behind it, never the rail or the top bar, and clears when it folds (founder, 2026-11-30)", async ({ page }) => {
  await stubApi(page, [], { tasks: [task({ id: "a1", title: "First task" })] });
  await page.goto("/tasks");
  await page.getByRole("button", { name: "First task", exact: true }).waitFor();
  const blur = (sel: string) => page.locator(sel).first().evaluate((e) => getComputedStyle(e).filter);
  await page.getByRole("button", { name: /New task/ }).first().click();
  await expect.poll(() => blur(".page-body")).toContain("blur");
  expect(await blur("#main-nav")).toBe("none");
  expect(await blur(".topbar")).toBe("none");
  await page.keyboard.press("Escape");
  await expect.poll(() => blur(".page-body")).toBe("none");
});

// Founder, 2026-12-04: a task card "doesn't just smoothly expand, there's a weird drop in between". Its contents were
// centred on the growing shape (they slid down inside it as it grew), and a fold near the end of the page dropped the
// page 79 px once the card was gone. Now the contents ride the card's top edge, and the page comes down with the fold.
test("a task card's contents stay on its top edge as it grows, and a fold at the end of the page lands without a drop", async ({ page }) => {
  await stubApi(page, [], { tasks: Array.from({ length: 8 }, (_, i) => task({ id: `d${i}`, title: `Task ${i}`, notes: "Some notes." })) });
  await page.goto("/tasks");
  const title = "Task 6";
  await expect(page.getByRole("button", { name: title, exact: true })).toBeVisible();
  const open = await page.evaluate(async (title) => {
    const btn = [...document.querySelectorAll<HTMLElement>("[data-task-row] button[aria-haspopup]")].find((b) => b.textContent === title)!;
    const scene = btn.closest(".dl-morph-scene")!;
    btn.click();
    const gaps: number[] = [];
    for (let i = 0; i < 40; i++) {
      await new Promise(requestAnimationFrame);
      // The card itself (FluidKit flies it in place, clipped to the shape), not its copies inside the shape.
      const card = scene.querySelector<HTMLElement>(":scope > .task-card")!;
      const shape = [...scene.children].find((e) => e.hasAttribute("data-fk-part") && (e as HTMLElement).style.width) as HTMLElement | undefined;
      const label = card.querySelector("label");
      if (shape && label && Number(getComputedStyle(card).opacity) > 0.2) gaps.push(label.getBoundingClientRect().top - shape.getBoundingClientRect().top);
    }
    return gaps;
  }, title);
  expect(open.length).toBeGreaterThan(3);
  // The first label keeps its distance from the card's top edge (the 1.06 scale-in moves it a few px at most).
  expect(Math.max(...open) - Math.min(...open), String(open)).toBeLessThan(6);
  // To the very end of the page, so the fold has to bring the page down.
  await page.evaluate(() => { const s = document.querySelector<HTMLElement>(".page-body")!; s.scrollTop = s.scrollHeight; });
  const rowYs = await page.evaluate(async (title) => {
    const btn = [...document.querySelectorAll<HTMLElement>(".task-card:not([inert]) button")].find((b) => b.textContent === "Cancel")!;
    const row = document.querySelector<HTMLElement>("[data-task-row=d6]")!;
    btn.click();
    const ys: number[] = [];
    for (let i = 0; i < 60; i++) { await new Promise(requestAnimationFrame); ys.push(row.getBoundingClientRect().top); }
    return ys;
  }, title);
  const steps = rowYs.slice(1).map((y, i) => Math.abs(y - rowYs[i]!));
  const total = Math.abs(rowYs[rowYs.length - 1]! - rowYs[0]!);
  if (total > 0) expect(Math.max(...steps), String(rowYs)).toBeLessThan(Math.max(20, total / 2));
});
