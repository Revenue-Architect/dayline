// Dark mode (plan 2026-11-29, option A): a light frame around a dark workspace, chosen per browser.
import { expect, test, type Page } from "@playwright/test";
import type { Note } from "@dayline/contracts";
import { card, opReply, stubApi } from "./stub-api";
import { deal } from "./stub-crm";

const now = new Date().toISOString();
const bg = (page: Page, sel: string) => page.locator(sel).first().evaluate((el) => getComputedStyle(el).backgroundColor);
const theme = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme);
/** Relative luminance of a computed colour (alpha ignored): light fills are well above 0.5, dark ones well below 0.1. */
const lum = (c: string) => {
  const hex = c.match(/^#([\da-f]{2})([\da-f]{2})([\da-f]{2})/i);
  const parts = hex ? hex.slice(1, 4).map((h) => String(parseInt(h, 16))) : (c.match(/[\d.]+/g) ?? []);
  const [r, g, b] = parts.slice(0, 3).map((v) => { const x = Number(v) / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};

test("first paint: a saved choice that disagrees with the device is in place before the app runs", async ({ page }) => {
  await stubApi(page, []);
  await page.emulateMedia({ colorScheme: "light" });
  await page.addInitScript(() => localStorage.setItem("dayline.theme", "dark"));
  // Hold the app module: only theme-init.js has run when we look.
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  await page.route("**/src/main.tsx", async (r) => { await held; await r.continue(); });
  await page.goto("/", { waitUntil: "commit" });
  await expect.poll(() => theme(page)).toBe("dark");
  expect(await page.evaluate(() => [document.documentElement.style.backgroundColor, document.querySelector('meta[name="theme-color"]')?.getAttribute("content"), !!document.querySelector(".shell")]))
    .toEqual(["rgb(241, 241, 238)", "#f1f1ee", false]);
  release();
  // The held module compiles only now on a cold dev server.
  await expect(page.locator("main.workspace")).toBeVisible({ timeout: 20_000 });
  expect(await theme(page)).toBe("dark");
});

test("System follows the device live; Light or Dark ignores it and survives a reload; System follows again", async ({ page }) => {
  await stubApi(page, []);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/settings");
  await expect(page.locator("main.workspace")).toBeVisible();
  expect(await theme(page)).toBe("dark");
  // Option A: the workspace goes dark, the frame stays light.
  expect(await bg(page, "main.workspace")).toBe("rgb(23, 24, 26)");
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe("rgb(241, 241, 238)");

  await page.emulateMedia({ colorScheme: "light" });
  await expect.poll(() => theme(page)).toBe("light");

  const appearance = page.getByRole("radiogroup", { name: "Theme" });
  await appearance.getByRole("radio", { name: "Dark" }).click();
  await expect.poll(() => theme(page)).toBe("dark");
  await page.reload();
  await expect(page.locator("main.workspace")).toBeVisible();
  expect(await theme(page)).toBe("dark");
  await expect(appearance.getByRole("radio", { name: "Dark" })).toBeChecked();
  // An explicit choice ignores the device changing under it (the change is seen: the media query flips).
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(() => page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches)).toBe(true);
  await page.emulateMedia({ colorScheme: "light" });
  await expect.poll(() => page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches)).toBe(false);
  await page.waitForTimeout(200);
  expect(await theme(page)).toBe("dark");
  await expect(appearance.getByRole("radio", { name: "Dark" })).toBeChecked();

  await appearance.getByRole("radio", { name: "System" }).click();
  await expect.poll(() => theme(page)).toBe("light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(() => theme(page)).toBe("dark");
  expect(await page.evaluate(() => localStorage.getItem("dayline.theme"))).toBeNull();
});

test("frame and workspace: the Assistant is dark with the workspace; the top bar, gap or phone glass stays light", async ({ page, isMobile }) => {
  await stubApi(page, [], { agent: true });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  await page.locator("button[aria-controls=assistant-drawer]:visible").click();
  await expect(page.locator("#assistant-drawer")).toBeVisible();
  expect(lum(await bg(page, "#assistant-drawer"))).toBeLessThan(0.05);
  expect(lum(await bg(page, "main.workspace"))).toBeLessThan(0.05);
  // The frame around them (the body shows through the gaps) is the warm light shell.
  expect(lum(await page.evaluate(() => getComputedStyle(document.body).backgroundColor))).toBeGreaterThan(0.8);
  if (isMobile) {
    // The phone bar is FluidKit glass: in dark mode it takes the light glass, so it reads as part of the frame.
    await page.keyboard.press("Escape");
    const bar = page.locator("#main-nav");
    await expect(bar).toHaveAttribute("data-theme", "light");
    const fill = await bar.evaluate((el) => { const s = getComputedStyle(el); return s.getPropertyValue("--lb-fill-light").trim() || s.backgroundColor; });
    expect(lum(fill)).toBeGreaterThan(0.5);
  } else {
    expect(lum(await page.evaluate(() => getComputedStyle(document.querySelector(".topbar")!).color))).toBeLessThan(0.05);
  }
});

test("the Notes editor follows the theme", async ({ page }) => {
  await stubApi(page, []);
  const note: Note = { id: "n1", ref: "notes:note:n1", title: "Plan", body: "# Plan\n\n- one\n", version: 1, createdBy: "agent:talon", createdAt: now, updatedAt: now, deletedAt: null };
  await page.route("**/ops/notes_list", (r) => opReply(r, "notes_list", { notes: [note] }));
  await page.route("**/ops/workspace_get_context", (r) => opReply(r, "workspace_get_context", { ref: note.ref, found: true, title: note.title, summary: null, record: note, linked: [] }));
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/notes?note=n1");
  const editor = page.getByRole("textbox", { name: /^Note: / });
  await expect(editor).toBeVisible();
  await expect(page.locator(".bn-container")).toHaveAttribute("data-color-scheme", "dark");
  expect(await editor.evaluate((el) => getComputedStyle(el).color)).toBe("rgb(236, 236, 234)");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator(".bn-container")).toHaveAttribute("data-color-scheme", "light");
});

test("OpenUI charts take the dark palette and change with the theme", async ({ page }) => {
  const program = ["root = Stack([line])", "line = LineChart([\"Mon\", \"Tue\", \"Wed\"], [Series(\"Deals\", [2, 4, 3])], \"natural\")"].join("\n");
  await stubApi(page, [card({ id: "o1", kind: "report", title: "Pipeline", summary: "3 open deals", body: { format: "openui", content: program } })], { agent: true });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/inbox?view=all&card=o1");
  const gen = page.locator("#inbox-panel .dl-genui");
  const strokes = () => gen.locator("svg path[stroke]").evaluateAll((els) => els.map((e) => e.getAttribute("stroke")?.toLowerCase()));
  const DARK = ["#d47f9f", "#9a9a95", "#bdbdb7", "#ff5f4a", "#8796ed", "#71c895", "#e4ba5e"];
  const LIGHT = ["#b0567a", "#4f63c8", "#ff5039", "#181818", "#8f8f89", "#2f7d4f", "#b68c2a"];
  const series = async (palette: string[]) => (await strokes()).filter((s) => s && palette.includes(s)).length;
  await expect.poll(() => series(DARK)).toBeGreaterThan(0);
  await page.emulateMedia({ colorScheme: "light" });
  await expect.poll(() => series(LIGHT)).toBeGreaterThan(0);
  expect(await series(DARK)).toBe(0);
});

test("an MCP App gets the host theme when it starts and when it changes", async ({ page }) => {
  const program = ["root = Stack([app])", "app = McpApp(\"Demo\", \"themed\", {})"].join("\n");
  await stubApi(page, [card({ id: "a1", kind: "report", title: "Themed", summary: "A widget", body: { format: "openui", content: program } })])
  const widget = `<!doctype html><html><body><div id="t">…</div><script>
let id=0;const wait=new Map();const send=(m)=>parent.postMessage(m,"*");
const req=(method,params)=>new Promise((res)=>{const i=++id;wait.set(i,res);send({jsonrpc:"2.0",id:i,method,params});});
const show=(t)=>{document.getElementById("t").textContent="theme:"+t;};
window.addEventListener("message",(e)=>{const m=e.data;if(!m||m.jsonrpc!=="2.0")return;
 if(m.id!==undefined&&wait.has(m.id)){const w=wait.get(m.id);wait.delete(m.id);w(m.result);return;}
 if(m.method==="ui/notifications/host-context-changed")show(m.params.theme);});
req("ui/initialize",{appInfo:{name:"demo",version:"1"},appCapabilities:{},protocolVersion:"2026-01-26"}).then((r)=>{show(r.hostContext&&r.hostContext.theme);send({jsonrpc:"2.0",method:"ui/notifications/initialized",params:{}});});
</script></body></html>`;
  await page.route("**/api/w/ws1/mcp-apps/Demo/tools", (r) => r.fulfill({ json: { tools: [{ name: "themed", description: null, resourceUri: "ui://demo/themed" }] } }));
  await page.route("**/api/w/ws1/mcp-apps/Demo/call", (r) => r.fulfill({ json: { content: [{ type: "text", text: "ok" }] } }));
  await page.route("**/api/w/ws1/mcp-apps/Demo/frame", (r) => r.fulfill({ json: { src: "/mcp-frame/t2" } }));
  await page.route("**/mcp-frame/t2", (r) => r.fulfill({ body: widget, headers: { "content-type": "text/html", "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; sandbox allow-scripts" } }));
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/inbox?view=all&card=a1");
  const frame = page.frameLocator("iframe[title='Demo: themed']");
  await expect(frame.locator("#t")).toHaveText("theme:dark");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(frame.locator("#t")).toHaveText("theme:light");
});

test("the shipped Dayline widget takes the host's theme, follows it live, and is light when the host sends none", async ({ page }) => {
  // A same-origin host page around the real widget (widget.html), answering the MCP Apps handshake itself.
  const host = `<!doctype html><html><body><iframe id="w" src="/widget.html" style="width:600px;height:400px"></iframe><script>
const w=document.getElementById("w");const theme=new URLSearchParams(location.search).get("theme");
window.addEventListener("message",(e)=>{const m=e.data;if(!m||m.jsonrpc!=="2.0"||m.id===undefined||!m.method)return;
 const result=m.method==="ui/initialize"?{protocolVersion:"2026-01-26",hostInfo:{name:"test",version:"1"},hostCapabilities:{},hostContext:theme?{theme}:{}}:{};
 w.contentWindow.postMessage({jsonrpc:"2.0",id:m.id,result},"*");});
window.sendTheme=(t)=>w.contentWindow.postMessage({jsonrpc:"2.0",method:"ui/notifications/host-context-changed",params:{theme:t}},"*");
</script></body></html>`;
  await page.route("**/theme-host.html*", (r) => r.fulfill({ body: host, headers: { "content-type": "text/html" } }));
  const widgetTheme = () => page.frameLocator("#w").locator("html").getAttribute("data-theme");
  // The device as the widget sees it: each flip is waited for, so a leaked device listener would have fired.
  const deviceIs = (dark: boolean) => expect.poll(() => page.frameLocator("#w").locator("html").evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches)).toBe(dark);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/theme-host.html?theme=dark");
  await expect.poll(widgetTheme, { timeout: 20_000 }).toBe("dark");
  await page.evaluate(() => (window as unknown as { sendTheme: (t: string) => void }).sendTheme("light"));
  await expect.poll(widgetTheme).toBe("light");
  await page.evaluate(() => (window as unknown as { sendTheme: (t: string) => void }).sendTheme("dark"));
  await expect.poll(widgetTheme).toBe("dark");
  // The device changing never overrides the host's choice.
  await page.emulateMedia({ colorScheme: "light" });
  await deviceIs(false);
  await page.waitForTimeout(300);
  expect(await widgetTheme()).toBe("dark");
  // No theme from the host: light, even on a dark device.
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/theme-host.html");
  await expect.poll(() => page.frameLocator("#w").locator("html").evaluate(() => document.readyState)).toBe("complete");
  await page.waitForTimeout(500);
  expect(await widgetTheme()).toBe("light");
  await page.emulateMedia({ colorScheme: "light" });
  await deviceIs(false);
  await page.emulateMedia({ colorScheme: "dark" });
  await deviceIs(true);
  await page.waitForTimeout(300);
  expect(await widgetTheme()).toBe("light");
});

test("a page has exactly one lead tile, and it takes the frame's colour in each theme (identity kit, spec 2026-12-01 §4.3)", async ({ page }) => {
  await stubApi(page, [], { crm: { deals: [deal({ id: "d1", title: "Acme renewal", stage: "proposal", amount: "12000.00", amountValue: 12000, currency: "USD" })] } });
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/crm");
    const lead = page.locator(".dl-stat-strip[data-lead] > :first-child");
    await expect(lead).toHaveCount(1);
    await expect(lead).toContainText("Open value");
    const [tile, frame] = await Promise.all([lead.evaluate((el) => getComputedStyle(el).backgroundColor), page.evaluate(() => getComputedStyle(document.body).backgroundColor)]);
    expect(tile).toBe(frame);
    expect(lum(tile)).toBe(scheme === "light" ? lum("#101012") : lum("#f1f1ee"));
  }
});
