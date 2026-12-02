import { test } from "@playwright/test";
import { mkdirSync, renameSync } from "node:fs";
import { card, stubApi, task } from "./stub-api";

/**
 * Records Dayline's morphs as video for the reanimate comparison (.reanimate/, not committed).
 * Off by default. Run: `$env:REANIMATE=1; pnpm --filter @dayline/web exec playwright test reanimate-capture`
 */
test.skip(!process.env.REANIMATE, "set REANIMATE=1 to record");
const OUT = "../../.reanimate/dayline";

test("record New menu, task form and task card", async ({ browser }, info) => {
  test.setTimeout(90_000);
  const phone = info.project.name === "phone";
  const vp = phone ? { width: 412, height: 839 } : { width: 1280, height: 800 };
  const dir = `${OUT}/${info.project.name}`;
  mkdirSync(dir, { recursive: true });
  const ctx = await browser.newContext({ baseURL: info.project.use.baseURL, serviceWorkers: "block", viewport: vp, isMobile: phone, hasTouch: phone, recordVideo: { dir, size: vp } });
  const page = await ctx.newPage();
  const now = new Date().toISOString();
  await stubApi(page, [card({ id: "r1", kind: "report", title: "Weekly pipeline" })], { agent: true, tasks: [task({ id: "t1", ref: "tasks:task:t1", title: "Send Dana the migration timeline", notes: "She asked for dates by phase.", dueAt: null, status: "open", assignee: "person", version: 1, createdBy: "human:u1", createdAt: now, updatedAt: now, completedAt: null })] });
  await page.goto("/");
  await page.getByRole("heading", { name: "Today" }).waitFor();
  await page.waitForTimeout(800);
  const mark = async (label: string) => page.evaluate((l) => console.log("MARK", l, performance.now()), label);
  console.log('step new'); await page.getByRole("button", { name: "New" }).click(); await page.waitForTimeout(900);
  console.log('step task'); await page.getByRole("dialog", { name: "New" }).getByRole("button", { name: "Task", exact: true }).click(); await page.waitForTimeout(900);
  await page.locator("[role=dialog]:not([inert]) button", { hasText: /^Cancel$/ }).click(); await page.waitForTimeout(900);
  console.log('step row'); await page.getByRole("button", { name: "Send Dana the migration timeline", exact: true }).click(); await page.waitForTimeout(900);
  await page.locator("[role=dialog]:not([inert]) button", { hasText: /^Cancel$/ }).click(); await page.waitForTimeout(900);
  if (!phone) { await page.locator("button[aria-controls=assistant-drawer]:visible").click(); await page.waitForTimeout(900); await page.getByRole("button", { name: "Close assistant" }).click(); await page.waitForTimeout(900); }
  void mark;
  const v = page.video()!;
  await ctx.close();
  renameSync(await v.path(), `${dir}/now.webm`);
});

test("record popovers: Snooze, Dismiss, model picker, More", async ({ browser }, info) => {
  test.setTimeout(90_000);
  const phone = info.project.name === "phone";
  const vp = phone ? { width: 412, height: 839 } : { width: 1280, height: 800 };
  const dir = `${OUT}/${info.project.name}`;
  mkdirSync(dir, { recursive: true });
  const ctx = await browser.newContext({ baseURL: info.project.use.baseURL, serviceWorkers: "block", viewport: vp, isMobile: phone, hasTouch: phone, recordVideo: { dir, size: vp } });
  const page = await ctx.newPage();
  await stubApi(page, [card({ id: "c1", kind: "followup", title: "Check in with Sam about the job post", summary: "No reply since Monday." })], { agent: true, parity: true });
  await page.goto("/inbox?view=all&card=c1");
  await page.getByRole("heading", { name: "Check in with Sam about the job post" }).waitFor();
  await page.waitForTimeout(700);
  const pause = () => page.waitForTimeout(900);
  await page.getByRole("button", { name: /Snooze/ }).click(); await pause();
  await page.keyboard.press("Escape"); await pause();
  await page.getByRole("button", { name: /^Dismiss/ }).click(); await pause();
  await page.keyboard.press("Escape"); await pause();
  await page.goto("/chat"); await page.getByRole("combobox", { name: "Message your agent" }).waitFor(); await page.waitForTimeout(600);
  await page.getByRole("button", { name: /^Model:/ }).click(); await pause();
  await page.keyboard.press("Escape"); await pause();
  if (phone) { await page.getByRole("button", { name: "More" }).click(); await pause(); await page.keyboard.press("Escape"); await pause(); }
  const v = page.video()!;
  await ctx.close();
  renameSync(await v.path(), `${dir}/popovers.webm`);
});
