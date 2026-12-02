// Renders the PWA icons from public/icons/*.svg with the installed Chrome. Run: node scripts/icons.mjs
import { chromium } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../public/icons", import.meta.url));
const browser = await chromium.launch({ channel: "chrome" });
const page = await browser.newPage();
for (const [src, out, size] of [["icon.svg", "icon-192.png", 192], ["icon.svg", "icon-512.png", 512], ["maskable.svg", "maskable-512.png", 512], ["icon.svg", "apple-touch-icon.png", 180]]) {
  const svg = readFileSync(`${dir}/${src}`, "utf8");
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace("<svg ", `<svg width="${size}" height="${size}" `)}</body></html>`);
  await page.screenshot({ path: `${dir}/${out}`, omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
}
await browser.close();
console.log("icons written to", dir);
