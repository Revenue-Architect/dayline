// Visual pass: signs in to a Dayline and walks every screen at desktop and phone sizes with the
// installed Chrome, saving a screenshot per step and a per-frame motion trace of key transitions
// (position, size and opacity on every animation frame), so jumps and flicker can be found.
// Usage (from apps/web): DAYLINE_URL=… DAYLINE_EMAIL=… DAYLINE_PASS=… OUT=<folder> node scripts/visual-pass.mjs
// The password comes from the environment only; it is never written anywhere.
import { chromium, devices } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BASE = process.env.DAYLINE_URL; const EMAIL = process.env.DAYLINE_EMAIL; const PASS = process.env.DAYLINE_PASS;
const OUT = process.env.OUT ?? "visual-pass"; const CHAT = process.env.CHAT !== "0";
if (!BASE || !EMAIL || !PASS) throw new Error("set DAYLINE_URL, DAYLINE_EMAIL and DAYLINE_PASS");
mkdirSync(OUT, { recursive: true });
const notes = [];
const note = (s) => { notes.push(s); console.log(s); };

/** Per-frame trace of the elements matching `sel` while `act` runs: rect and opacity on every rAF. */
async function trace(page, name, sel, act, frames = 40) {
  await page.evaluate(({ sel, frames }) => {
    window.__trace = [];
    let n = 0;
    const tick = () => {
      const els = [...document.querySelectorAll(sel)];
      window.__trace.push(els.map((e) => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), o: +getComputedStyle(e).opacity }; }));
      if (++n < frames) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, { sel, frames });
  await act();
  await page.waitForTimeout(frames * 20);
  const t = await page.evaluate(() => window.__trace);
  writeFileSync(join(OUT, `trace-${name}.json`), JSON.stringify(t));
  // Flag: an element appearing at full size/opacity in one frame (pop), big jumps, opacity going back up and down.
  const issues = [];
  for (let i = 1; i < t.length; i++) {
    const a = t[i - 1][0], b = t[i][0];
    if (!a || !b) continue;
    const jump = Math.hypot(b.x - a.x, b.y - a.y);
    if (jump > 60) issues.push(`frame ${i}: moved ${Math.round(jump)}px in one frame`);
    if (Math.abs(b.w - a.w) > 120 || Math.abs(b.h - a.h) > 120) issues.push(`frame ${i}: size jumped ${a.w}x${a.h} → ${b.w}x${b.h}`);
  }
  const op = t.map((f) => f[0]?.o).filter((v) => v !== undefined);
  for (let i = 2; i < op.length; i++) if ((op[i] - op[i - 1]) * (op[i - 1] - op[i - 2]) < -0.0001 && Math.abs(op[i] - op[i - 1]) > 0.08) issues.push(`frame ${i}: opacity reversed (${op[i - 2].toFixed(2)} → ${op[i - 1].toFixed(2)} → ${op[i].toFixed(2)})`);
  note(`motion ${name}: ${t.filter((f) => f.length).length}/${t.length} frames with the element; ${issues.length ? issues.slice(0, 4).join("; ") : "smooth"}`);
}

async function shot(page, name) { await page.waitForTimeout(350); await page.screenshot({ path: join(OUT, `${name}.png`), fullPage: false }); }

async function signIn(page) {
  await page.goto(BASE);
  await page.waitForSelector("#email", { timeout: 20000 });
  await shot(page, "00-sign-in");
  await page.fill("#email", EMAIL);
  await page.fill("#pw", PASS);
  await page.click("button[type=submit]");
  await page.waitForSelector("nav[aria-label=Main]", { timeout: 20000 });
}

async function walk(label, ctxOpts) {
  const browser = await chromium.launch({ channel: "chrome" });
  const ctx = await browser.newContext({ ...ctxOpts, serviceWorkers: "block" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("response", (r) => { if (r.status() >= 400 && r.url().startsWith(BASE)) errors.push(`${r.status()} ${new URL(r.url()).pathname}`); });
  const p = (n) => `${label}-${n}`;
  const phone = !!ctxOpts.isMobile;

  await signIn(page);
  await shot(page, p("01-today"));

  // Inbox: every view and every card.
  await page.goto(`${BASE}/inbox?view=all`); await page.waitForSelector("[role=option]", { timeout: 15000 });
  await shot(page, p("02-inbox-all"));
  const titles = await page.locator("[role=listbox][aria-label=Cards] [role=option]").evaluateAll((els) => els.map((e) => e.textContent?.trim().slice(0, 60)));
  note(`${label}: ${titles.length} open cards`);
  for (let i = 0; i < titles.length; i++) {
    if (phone) { await page.goto(`${BASE}/inbox?view=all`); await page.waitForSelector("[role=option]"); }
    const opt = page.locator("[role=listbox][aria-label=Cards] [role=option]").nth(i);
    if (i === 1) await trace(page, `${label}-card-switch`, ".detail, #card-title", () => opt.click(), 30);
    else await opt.click();
    await shot(page, p(`03-card-${i + 1}`));
  }
  for (const v of ["needs_me", "ready", "archive"]) { await page.goto(`${BASE}/inbox?view=${v}`); await shot(page, p(`04-inbox-${v}`)); }

  // Snooze popover and the dismiss reason card, on the first card.
  await page.goto(`${BASE}/inbox?view=all`); await page.waitForSelector("[role=option]");
  await page.locator("[role=option]").first().click();
  const snooze = page.getByRole("button", { name: /^Snooze/ }).first();
  if (await snooze.count()) {
    await trace(page, `${label}-snooze-open`, ".morphlet-card, [role=dialog]", () => snooze.click(), 40);
    await shot(page, p("05-snooze-open"));
    await page.keyboard.press("Escape"); await page.waitForTimeout(500);
  }
  const dismiss = page.getByRole("button", { name: /^Dismiss/ }).first();
  if (await dismiss.count()) { await dismiss.click(); await shot(page, p("06-dismiss-open")); await page.keyboard.press("Escape"); await page.waitForTimeout(400); }

  // Tasks, Notes, Settings (phone: through More).
  const go = async (path, name) => {
    if (phone && path !== "/chat") {
      await page.getByRole("navigation", { name: "Main" }).getByRole("button", { name: "More" }).click();
      await shot(page, p(`${name}-more`));
      await page.getByRole("link", { name: path === "/tasks" ? "Tasks" : path === "/notes" ? "Notes" : "Settings" }).click();
      await page.waitForURL(`**${path}*`, { timeout: 8000 }).catch(() => note(`${label}: More → ${path} did not navigate`));
    } else await page.goto(`${BASE}${path}`);
    await shot(page, p(name));
  };
  await go("/tasks", "07-tasks");
  const firstTask = page.locator("main button.block").first();
  if (await firstTask.count()) { await firstTask.click(); await shot(page, p("07b-task-selected")); }
  await go("/notes", "08-notes");
  const longNote = page.getByRole("button", { name: /A very long note title/ });
  if (await longNote.count()) { await longNote.click(); await shot(page, p("08b-note-long")); }
  const kickoff = page.getByRole("button", { name: /Northwind kickoff/ });
  if (await kickoff.count()) { await kickoff.click(); await shot(page, p("08c-note-kickoff")); }
  await go("/settings", "09-settings");
  await page.mouse.wheel(0, 1200); await shot(page, p("09b-settings-lower"));

  // The Assistant, with a card as context.
  await page.goto(`${BASE}/inbox?view=all`); await page.waitForSelector("[role=option]");
  await page.locator("[role=option]").first().click();
  await trace(page, `${label}-assistant-open`, "#assistant-drawer", () => page.locator("button[aria-controls=assistant-drawer]").click(), 40);
  await shot(page, p("10-assistant"));

  // Chat with the real agent (one short turn), then the tool pills.
  if (CHAT) {
    await page.goto(`${BASE}/chat`);
    await page.waitForTimeout(1500);
    await shot(page, p("11-chat"));
    const box = page.locator("textarea[aria-label='Message your agent']");
    if (await box.count()) {
      await box.fill("/"); await shot(page, p("11b-slash-menu")); await box.fill("");
      if (!phone) {
        await box.fill("Visual-pass test: list my open Dayline tasks using your Dayline tools, in one short sentence.");
        await box.press("Enter");
        await page.waitForSelector(".msg.assistant .bubble", { timeout: 120000 }).catch(() => note(`${label}: no agent reply within 2 minutes`));
        await page.waitForTimeout(8000);
        await shot(page, p("11c-chat-reply"));
      }
    } else note(`${label}: chat composer not shown (agent not connected?)`);
  }

  writeFileSync(join(OUT, `${label}-errors.txt`), errors.join("\n"));
  note(`${label}: ${errors.length} console/network errors`);
  await browser.close();
}

await walk("desktop", { viewport: { width: 1440, height: 900 } });
await walk("phone", { ...devices["Pixel 7"] });
writeFileSync(join(OUT, "notes.txt"), notes.join("\n"));
